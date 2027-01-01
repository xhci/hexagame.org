// Limits on WebSocket connections, kept apart from server.ts so the tests can
// run them against a real socket without starting the whole server.

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WebSocket, WebSocketServer } from 'ws';
import { LRUCache } from 'lru-cache';
import { JOIN_TIMEOUT, TRY_AGAIN_LATER } from '../shared/admission.ts';
import { MAX_RATE_LIMITED_ADDRESSES, TURN_AWAY_TIMEOUT_MS } from './limits.ts';

export { JOIN_TIMEOUT, TRY_AGAIN_LATER };

/**
 * The URL a request asks for, or null if its target can't be parsed. Node
 * accepts targets that `new URL` throws on (`//` is one), and a throw in a
 * request listener takes the whole process down.
 */
export function requestUrl(target: string | undefined): URL | null {
  try {
    return new URL(target ?? '/', 'http://localhost');
  } catch {
    return null;
  }
}

/**
 * Whether a request could have come from our own pages. Browsers put the
 * page's origin on every WebSocket handshake and every cross-site POST, and a
 * page can't change it, so one that names another site is another site's
 * script using its visitor's browser (and address) as a client. Our own pages
 * are whichever host the request was sent to, so nothing needs configuring:
 * the proxy passes Host on unchanged.
 *
 * A request with no Origin isn't from a browser page (a load test, curl, a
 * health check) and is let through: this stops other sites borrowing their
 * visitors, not clients written to connect.
 */
export function sameOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === request.headers.host?.toLowerCase();
  } catch {
    return false; // "null" (a sandboxed frame or a local file), or junk
  }
}

/** Answers an upgrade request with a plain HTTP status and closes the socket. */
function refuse(socket: Duplex, status: 400 | 403 | 429 | 503, reason: string): void {
  // Node takes its own 'error' listener off the socket before it emits
  // 'upgrade'. If the client has reset the connection, the write below fails,
  // and an 'error' with no listener takes the whole process down.
  socket.on('error', () => socket.destroy());
  socket.once('finish', () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\n` +
      `Content-Length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`,
  );
}

/** Closes a socket we've decided not to let in, and makes sure it goes. */
function turnAway(ws: WebSocket, code: number, reason: string): void {
  // A bad frame from the client before it goes would otherwise be an
  // 'error' with no listener, which takes the whole process down.
  ws.on('error', () => ws.terminate());
  closeFirmly(ws, code, reason);
}

/**
 * Closes a socket, and cuts it off if the client hasn't finished closing it
 * within TURN_AWAY_TIMEOUT_MS. Without that, a client that never answers
 * would hold the socket for as long again as ws waits by itself (30 seconds).
 * A socket already closing or closed is left alone.
 */
export function closeFirmly(ws: WebSocket, code: number, reason: string): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.close(code, reason);
  setTimeout(() => ws.terminate(), TURN_AWAY_TIMEOUT_MS).unref();
}

/** What the line says about the ticket an upgrade request carries. */
export interface Tickets {
  /**
   * Whether the request carries a ticket the line has let in. Asked before
   * the handshake, and spends nothing.
   */
  admitted: (request: IncomingMessage) => boolean;
  /** Spends that ticket. False if it can no longer be spent. */
  redeem: (request: IncomingMessage) => boolean;
}

/**
 * Accepts WebSockets at `path` only if the request carries a ticket the line
 * has let in, and spends it. The queue has already checked capacity and
 * address limits and reserved the slot. Without one, the socket closes with
 * TRY_AGAIN_LATER after the handshake, so even older clients that connect
 * directly know to request admission.
 *
 * A socket closed that way is counted in `unadmitted` until it has gone, and
 * while its address, or the server, has as many of those as it may, the
 * handshake is refused instead. A browser can't read the status of a refused
 * handshake, but our page has sent nothing on a socket that never opened, and
 * asks for admission again as it does after TRY_AGAIN_LATER.
 */
export function upgradeHandler(wss: WebSocketServer, path: string, tickets: Tickets, unadmitted: UnadmittedSockets) {
  return (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const pathname = (request.url ?? '/').split('?')[0];
    // Same answer ws gives for a path it does not serve.
    if (pathname !== path) return refuse(socket, 400, 'Bad Request');
    // A plain refusal, not a close code: another site's page is owed no explanation.
    if (!sameOrigin(request)) return refuse(socket, 403, 'Forbidden');
    const address = clientAddress(request);
    // Asked before the handshake, so that a socket there is no room to turn
    // away never becomes a WebSocket. One with a good ticket is not counted
    // here: the line has counted it already.
    const ticketed = tickets.admitted(request);
    if (!ticketed) {
      const full = unadmitted.full(address);
      if (full === 'address') return refuse(socket, 429, 'Too Many Requests');
      if (full === 'server') return refuse(socket, 503, 'Service Unavailable');
      // From here, not from the handshake: one that fails holds the socket too.
      unadmitted.hold(address, socket);
    }
    wss.handleUpgrade(request, socket, head, ws => {
      // Only once the handshake has succeeded: a ticket spent on one that
      // fails would lose its holder their place in line.
      if (ticketed && tickets.redeem(request)) {
        wss.emit('connection', ws, request);
        return;
      }
      // A ticket can lapse between the two questions. Its socket is counted
      // even past the limits: it has opened, so only the close code tells its
      // page what happened, and there are no more of these than tickets.
      if (ticketed) unadmitted.hold(address, socket);
      turnAway(ws, TRY_AGAIN_LATER, 'Admission ticket required');
    });
  };
}

/**
 * The address a connection comes from, for the per-address limit.
 *
 * Behind a proxy on the same machine every connection reaches us from
 * loopback, so for those we take the last X-Forwarded-For entry: the address
 * the proxy itself saw. Whether a proxy replaces a client-supplied header or
 * appends to it, the peer it saw comes last, so a client can't choose this
 * value. A connection from anywhere else is taken at its word: its own
 * address, header ignored.
 *
 * IPv6 addresses are grouped by /48. A /64 is what one phone or one home
 * network picks addresses from, but homes are commonly handed a /56 (256 of
 * them) and a free tunnel broker hands out a /48 (65,536), so a /64 limit is
 * no limit. A /48 is what one site is given.
 */
export function clientAddress(request: IncomingMessage): string {
  const peer = request.socket.remoteAddress ?? '';
  let address = peer;
  if (isLoopback(peer)) {
    const forwarded = request.headers['x-forwarded-for'];
    const last = String(Array.isArray(forwarded) ? forwarded.at(-1) : (forwarded ?? ''))
      .split(',')
      .at(-1)
      ?.trim();
    if (last) address = last;
  }
  return addressKey(address);
}

function isLoopback(address: string): boolean {
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.');
}

/** An IPv4 address as is; an IPv6 address as its /48. */
export function addressKey(address: string): string {
  const bare = address.split('%')[0]; // drop an IPv6 zone
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(bare)) return bare.slice(7);
  if (!bare.includes(':')) return bare;
  const [head, tail] = bare.split('::');
  const front = head ? head.split(':') : [];
  const back = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups =
    tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back];
  return `${groups
    .slice(0, 3)
    .map(g => (parseInt(g, 16) || 0).toString(16))
    .join(':')}::/48`;
}

/** How many connections each client address has. */
export class AddressCounts {
  private readonly counts = new Map<string, number>();

  add(address: string): void {
    this.counts.set(address, (this.counts.get(address) ?? 0) + 1);
  }

  remove(address: string): void {
    const count = (this.counts.get(address) ?? 0) - 1;
    if (count > 0) this.counts.set(address, count);
    else this.counts.delete(address);
  }

  get(address: string): number {
    return this.counts.get(address) ?? 0;
  }
}

/**
 * The sockets being turned away: those that came without a ticket the line
 * had let in, each from its handshake until it has closed. No other limit
 * counts them, so only so many may be open from one client address, and only
 * so many in all (MAX_UNADMITTED_PER_ADDRESS and MAX_UNADMITTED in limits.ts).
 */
export class UnadmittedSockets {
  private readonly addresses = new AddressCounts();
  private readonly maxPerAddress: number;
  private readonly max: number;
  private open = 0;

  constructor(maxPerAddress: number, max: number) {
    this.maxPerAddress = maxPerAddress;
    this.max = max;
  }

  /**
   * Whose limit another socket from `address` would pass: the address's own,
   * or the server's. Null if there is room for it.
   */
  full(address: string): 'address' | 'server' | null {
    if (this.addresses.get(address) >= this.maxPerAddress) return 'address';
    return this.open >= this.max ? 'server' : null;
  }

  /** Counts `socket` against `address` until the socket has closed. */
  hold(address: string, socket: Duplex): void {
    this.addresses.add(address);
    this.open++;
    socket.once('close', () => {
      this.addresses.remove(address);
      this.open--;
    });
  }

  /** How many are open, from every address. */
  get total(): number {
    return this.open;
  }

  /** How many are open from a client address. */
  from(address: string): number {
    return this.addresses.get(address);
  }
}

/**
 * Closes `socket` with JOIN_TIMEOUT unless it has created or joined a game
 * within `timeoutMs`. Our client only connects to do one of those, so a
 * socket that just sits there is someone else's, and would otherwise hold a
 * slot for good: any WebSocket client answers our heartbeat pings.
 */
export function requireSeat(socket: WebSocket, seated: () => boolean, timeoutMs: number): void {
  const timer = setTimeout(() => {
    if (socket.readyState === socket.OPEN && !seated()) socket.close(JOIN_TIMEOUT, 'Join a game first');
  }, timeoutMs);
  timer.unref();
  socket.once('close', () => clearTimeout(timer));
}

/**
 * Something that pauses under load: creating games, or taking new seats.
 * It closes once `pauseAt` connections are open and opens again only when
 * fewer than `resumeBelow` are, so that it doesn't flick on and off as
 * players come and go around one number.
 */
export class LoadGate {
  private readonly pauseAt: number;
  private readonly resumeBelow: number;
  private isOpen = true;

  constructor(pauseAt: number, resumeBelow: number) {
    if (!(resumeBelow < pauseAt)) {
      throw new Error(`The resume level (${resumeBelow}) must be below the pause level (${pauseAt}).`);
    }
    this.pauseAt = pauseAt;
    this.resumeBelow = resumeBelow;
  }

  /** Call with the number of open connections whenever it changes. */
  update(connections: number): void {
    if (this.isOpen && connections >= this.pauseAt) this.isOpen = false;
    else if (!this.isOpen && connections < this.resumeBelow) this.isOpen = true;
  }

  get open(): boolean {
    return this.isOpen;
  }
}

/**
 * A token bucket: up to `burst` at once, refilled at `perSecond`. `clock`
 * returns seconds and is there for the tests.
 */
export class RateLimit {
  private readonly perSecond: number;
  private readonly burst: number;
  private readonly clock: () => number;
  private tokens: number;
  private last: number;

  constructor(perSecond: number, burst: number, clock: () => number = () => performance.now() / 1000) {
    this.perSecond = perSecond;
    this.burst = burst;
    this.clock = clock;
    this.tokens = burst;
    this.last = clock();
  }

  /** Whether there is a token to spend. */
  has(): boolean {
    const now = this.clock();
    this.tokens = Math.min(this.burst, this.tokens + (now - this.last) * this.perSecond);
    this.last = now;
    return this.tokens >= 1;
  }

  /** Spends one token if there is one. */
  take(): boolean {
    if (!this.has()) return false;
    this.tokens -= 1;
    return true;
  }
}

/**
 * A RateLimit for each client address. Only so many addresses are remembered;
 * the least recently used is forgotten and starts afresh, which takes far
 * more addresses than one network holds.
 */
export class AddressRateLimit {
  private readonly limits: LRUCache<string, RateLimit>;
  private readonly perSecond: number;
  private readonly burst: number;
  private readonly clock: (() => number) | undefined;

  constructor(perSecond: number, burst: number, maxAddresses = MAX_RATE_LIMITED_ADDRESSES, clock?: () => number) {
    this.limits = new LRUCache({ max: maxAddresses });
    this.perSecond = perSecond;
    this.burst = burst;
    this.clock = clock;
  }

  /** Whether `address` has a token to spend. */
  has(address: string): boolean {
    return this.limit(address).has();
  }

  /** Spends one of `address`'s tokens if it has one. */
  take(address: string): boolean {
    return this.limit(address).take();
  }

  private limit(address: string): RateLimit {
    let limit = this.limits.get(address);
    if (!limit) this.limits.set(address, (limit = new RateLimit(this.perSecond, this.burst, this.clock)));
    return limit;
  }
}

/**
 * Sends `data` unless the socket already has more than `maxBuffered` bytes
 * waiting to go out. Such a client has stopped reading, so it is dropped
 * instead; it reconnects and reclaims its seat like any other dropped client.
 * Returns false if the socket was dropped.
 */
export function sendOrDrop(socket: WebSocket, data: string, maxBuffered: number): boolean {
  if (socket.bufferedAmount > maxBuffered) {
    socket.terminate();
    return false;
  }
  socket.send(data);
  return true;
}
