// HTTP routes with explicit dependencies, usable without starting the server.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { LINE_KINDS, PAGE_OUT_OF_DATE, type LineKind } from '../shared/admission.ts';
import { type AwaySeats, GAME_GONE, REJOIN_GONE, SEAT_GONE } from '../shared/game.ts';
import { clientAddress, requestUrl, sameOrigin, type AddressRateLimit } from './connections.ts';
import { MAX_REQUEST_BODY_BYTES } from './limits.ts';
import { isTicket } from './process.ts';
import type { AdmissionQueue } from './queue.ts';
import { serveAsset, type Asset } from './static-site.ts';

export interface HttpDependencies {
  assets: ReadonlyMap<string, Asset>;
  queue: Pick<AdmissionQueue, 'enter' | 'check' | 'leave'>;
  /** Requests to the line, and questions about a game (GET /status?game=), from one address. */
  queueRequests: Pick<AddressRateLimit, 'take'>;
  ticketRequests: Pick<AddressRateLimit, 'has' | 'take'>;
  /** Whether the game exists and has not expired. Asked only of a return that was refused, to say why. */
  hasGame: (gameId: string) => boolean;
  holdsSeat: (gameId: string, token: string) => boolean;
  /** Whether `rejoin` is the rejoin code of a player who is away from the game. */
  canRejoin: (gameId: string, rejoin: string) => boolean;
  /**
   * Whether a game belongs to another of this machine's processes
   * (backend/process.ts). It may exist there, so nothing here may say it is
   * gone. Defaults to never: one process has every game.
   */
  elsewhere?: (gameId: string) => boolean;
  status: () => { creating: boolean; joining: boolean };
  /**
   * Whether a game has started and who is away from it, for /status asked
   * from the game's link. Null if this server has no such game.
   */
  awaySeats: (gameId: string) => AwaySeats | null;
  /**
   * The release of the page this server serves, sent with every ticket so a
   * page from another release can reload itself. Undefined if the site
   * doesn't say.
   */
  release?: string;
  onError: (error: unknown) => void;
}

/** A request failure must not end the process or leave a response unfinished. */
export function createHttpHandler(dependencies: HttpDependencies) {
  return (request: IncomingMessage, response: ServerResponse): void => {
    void serve(request, response, dependencies).catch(error => {
      dependencies.onError(error);
      if (response.headersSent) response.destroy();
      else json(response, 500, { error: 'Something went wrong.' });
    });
  };
}

/** Answers with a small JSON body that must not be cached. */
function json(response: ServerResponse, status: number, value: unknown): void {
  response
    .writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    .end(JSON.stringify(value));
}

/** Turns away a request from an address that has made too many lately. */
function tooMany(response: ServerResponse): void {
  json(response, 429, { error: 'Too many requests from your network. Wait a minute and try again.' });
}

/** Reads a small JSON request body, or null if it's missing, too big or not JSON. */
async function readJson(
  request: IncomingMessage,
  maxBytes = MAX_REQUEST_BODY_BYTES,
): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * The string a request body holds under `key`, or '' if it holds none there.
 * Not `String(...)`: that throws on some values JSON can carry.
 */
function text(body: Record<string, unknown> | null, key: string): string {
  const value = body?.[key];
  return typeof value === 'string' ? value : '';
}

/**
 * The line (see backend/queue.ts):
 *   POST   /queue?kind=create|join|return   take a ticket; a return sends {gameId, token} for the
 *                                            seat it holds, or {gameId, rejoin} from a rejoin link.
 *                                            A join and a return also name their game in the
 *                                            address, `&game=<id>`, as GET /status does from an
 *                                            invite link. This server ignores it: it is there for a
 *                                            proxy to send the request to the process that holds
 *                                            the game.
 *   GET    /queue/<ticket>                  where it stands; refreshes it
 *   DELETE /queue/<ticket>                  give it up
 * Waiting: {ticket, position}. Your turn: {ticket, go: true, reservedForMs},
 * then connect to /ws?ticket=<ticket>. An unknown ticket is 404: take another.
 * The answer to a POST also carries `release`, the release of the page this
 * server serves: every connection starts with one, so that is where a page
 * left open across a deploy finds out.
 */
async function handleQueue(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  dependencies: HttpDependencies,
): Promise<void> {
  const { queue, queueRequests, ticketRequests, hasGame, holdsSeat, canRejoin, release } = dependencies;
  const { elsewhere = () => false } = dependencies;
  const address = clientAddress(request);
  if (!queueRequests.take(address)) return tooMany(response);
  const ticket = url.pathname.slice('/queue/'.length);
  if (url.pathname === '/queue' && request.method === 'POST') {
    const kind = url.searchParams.get('kind') as LineKind;
    if (!LINE_KINDS.includes(kind)) return json(response, 400, { error: 'kind must be create, join or return' });
    // Only a ticket given out, or a seat check that fails, spends the budget:
    // a refusal from the line mustn't slow a shared address coming back.
    if (!ticketRequests.has(address)) return tooMany(response);
    // Returns go to the front of the line and hold room while they wait, so
    // only someone who holds a seat may take one, and a seat gets one ticket.
    let seat: string | undefined;
    // The game a join or a return says it is for, in its address. A page from
    // before requests named their game sends none.
    const named = kind === 'create' ? null : url.searchParams.get('game');
    const body = kind === 'return' ? await readJson(request) : null;
    const gameId = text(body, 'gameId');
    if ((named !== null && elsewhere(named)) || (gameId && elsewhere(gameId))) {
      // The game is in another process, and a ticket from this one is no use
      // for it. A request that named its game was sent here because that
      // process is not answering, which a restart ends in seconds: the page
      // tries again as it does for any outage. One that didn't name its game
      // was sent to whichever process was least busy, and trying again would
      // go the same way: only reloading the page helps. Neither says the game
      // is gone, which would make the page forget its seat.
      if (named !== null) return json(response, 502, { error: 'That game’s server is restarting. Trying again.' });
      return json(response, 409, { error: PAGE_OUT_OF_DATE });
    }
    if (kind === 'return') {
      const token = text(body, 'token');
      const rejoin = text(body, 'rejoin');
      if (token ? !holdsSeat(gameId, token) : !canRejoin(gameId, rejoin)) {
        ticketRequests.take(address);
        // 410, not 403: a client forgets its seat only when it is really gone.
        // Its words say which is gone. With the game, the page has nothing
        // to offer. With only the seat, taken back from another browser,
        // the page offers the seats of the players who are away.
        const error = !hasGame(gameId) ? GAME_GONE : token ? SEAT_GONE : REJOIN_GONE;
        return json(response, 410, { error });
      }
      seat = token ? `${gameId}:${token}` : `${gameId}:rejoin:${rejoin}`;
    }
    const entered = queue.enter(kind, address, seat);
    if (entered === 'line-full') return json(response, 503, { error: 'The line is full. Try again in a few minutes.' });
    if (entered === 'too-many-from-address') {
      return json(response, 429, {
        error: 'Too many people on your network are connected or waiting. Try again in a few minutes.',
      });
    }
    ticketRequests.take(address);
    return json(response, 200, release ? { ...entered, release } : entered);
  }
  if (isTicket(ticket) && request.method === 'GET') {
    const status = queue.check(ticket);
    return status ? json(response, 200, status) : json(response, 404, { error: 'No such ticket.' });
  }
  if (isTicket(ticket) && request.method === 'DELETE') {
    queue.leave(ticket);
    response.writeHead(204, { 'cache-control': 'no-store' }).end();
    return;
  }
  json(response, 404, { error: 'Not found' });
}

async function serve(
  request: IncomingMessage,
  response: ServerResponse,
  dependencies: HttpDependencies,
): Promise<void> {
  const url = requestUrl(request.url);
  if (!url) {
    response.writeHead(400, { 'content-type': 'text/plain' }).end('Bad request');
    return;
  }
  const path = url.pathname;
  if (path === '/queue' || path.startsWith('/queue/')) {
    // The line is for our own pages: another site can't take tickets with its visitors' browsers.
    if (!sameOrigin(request)) return json(response, 403, { error: 'Forbidden' });
    await handleQueue(request, response, url, dependencies);
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD' }).end();
    return;
  }
  if (path === '/healthz') {
    response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('ok');
    return;
  }
  if (path === '/status') {
    // The landing page and invite links ask before offering "Create game" or
    // "Join game", without opening a WebSocket. Paused also while anyone is in
    // line for it, so newcomers queue behind them. A game's link names its
    // game, and is also told whether it has started and who is away from
    // it: a player back without their seat chooses themselves from those.
    // Whoever has the link learns those names, as they would by joining.
    //
    // That answer reads the game, and says whether there is one, so the
    // question counts against the address's requests to the line, whatever
    // the answer. Without a limit, anyone could test made-up IDs as fast as
    // the server answers, to find a game and take an away player's seat.
    // Only a GET of a game this process holds asks; a HEAD has no answer.
    const named = url.searchParams.get('game');
    const asked = named && request.method === 'GET' && !dependencies.elsewhere?.(named) ? named : null;
    // The page keeps what it last heard until a later question gets through.
    if (asked && !dependencies.queueRequests.take(clientAddress(request))) return tooMany(response);
    const game = asked ? dependencies.awaySeats(asked) : null;
    // `gone` for a game this process would hold and doesn't: its link then
    // says so, in place of a form to join it by. Never for a game that may
    // be in another process.
    const about = game ? { game } : asked ? { gone: true } : {};
    const body = JSON.stringify({ ...dependencies.status(), ...about });
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(request.method === 'HEAD' ? undefined : body);
    return;
  }
  serveAsset(request, response, path, dependencies.assets);
}
