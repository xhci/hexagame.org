// The page's way into a game and its connection to it: a place in the
// server's waiting line (queue.ts), then one WebSocket, and the retries when
// either is refused, dropped, or stalled. A poor connection often fails
// without saying so: the browser reports nothing for minutes. So a step
// that is safe to take again has a time limit, and running out of it counts
// as a drop.

import { QueueClient, QueueRequestError } from './queue.ts';
import { backoff } from './backoff.ts';
import { GAME_IDLE, JOIN_TIMEOUT, TRY_AGAIN_LATER } from '../../shared/admission.ts';

export type ConnectionIntent =
  | { kind: 'create'; message: { action: 'create'; name: string } }
  | { kind: 'join'; message: { action: 'join'; gameId: string; name: string } }
  | {
      kind: 'return';
      message:
        | { action: 'join'; gameId: string; token: string }
        | { action: 'join'; gameId: string; rejoin: string; held?: string };
    };

/**
 * How long a new socket has to open, and how long a return then has to be
 * given its seat. One that takes longer has stalled, and another attempt may
 * get through at once. Each time one does take longer, the next has twice as
 * long, so that a connection that is only slow gets there in the end.
 */
export const SEAT_WAIT_MS = 15_000;
/** How many times over that doubles: up to two minutes. */
const MOST_DOUBLINGS = 3;

type Refusal = '' | 'full' | 'address';
type State =
  | { phase: 'idle' }
  | { phase: 'waiting'; intent: ConnectionIntent }
  | { phase: 'retrying'; intent: ConnectionIntent; refusal: Refusal }
  | { phase: 'connecting' | 'joining' | 'connected'; intent: ConnectionIntent; socket: WebSocket };

interface Options {
  url: string;
  changed: () => void;
  // Whatever the server sent, as JSON gave it: the page says what it takes it to be.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  message: (message: any) => void;
  interrupted: () => void;
  /** The attempt has ended. The error's message is meant for the player. */
  failed: (intent: ConnectionIntent, error: Error) => void;
  /**
   * The server let go of the connection because nobody had changed the game
   * for a while (GAME_IDLE). Nothing reconnects by itself; starting `intent`
   * takes the seat back.
   */
  idle: (intent: ConnectionIntent) => void;
  /**
   * The server closed the connection for good (JOIN_TIMEOUT): its seat went
   * elsewhere, or it was never given one. Nothing reconnects by itself.
   */
  ended?: () => void;
  /**
   * The server said which release it is on, as it does with every ticket.
   * Returning true means the page is reloading for it, so the attempt stops
   * here: no socket is opened and the ticket is given back.
   */
  release?: (release: unknown, intent: ConnectionIntent) => boolean;
}

/** Owns admission, the socket, and retries for one create, join, or return. */
export class ConnectionClient {
  private current: State = { phase: 'idle' };
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private seatTimer: ReturnType<typeof setTimeout> | undefined;
  /** How many sockets in a row ran out of time before they were seated. */
  private stalls = 0;
  private readonly reconnect = backoff();
  private readonly busyBackoff = backoff(5000, 60_000);
  private readonly queue: QueueClient<ConnectionIntent>;
  private readonly options: Options;

  constructor(options: Options) {
    this.options = options;
    this.queue = new QueueClient({
      changed: options.changed,
      release: (release, { message: intent }) => {
        if (!options.release?.(release, intent)) return false;
        this.current = { phase: 'idle' };
        return true;
      },
      admitted: ({ ticket, message: intent }) => {
        if (this.current.phase === 'waiting' && this.current.intent === intent) this.connect(intent, ticket);
      },
      failed: (_, error) => {
        if (this.current.phase !== 'waiting') return;
        const { intent } = this.current;
        // Our server always answers the line in JSON, so anything else (no
        // answer, or one of the proxy's 408/502/503/504 pages) is an outage.
        // Outages and overload are waited out; any other refusal is final.
        if (error instanceof QueueRequestError && error.status !== 429 && error.status < 500) {
          this.stop();
          options.failed(intent, error);
        } else {
          const status = error instanceof QueueRequestError ? error.status : 0;
          this.retry(intent, status === 429 ? 'address' : status === 503 ? 'full' : '');
        }
      },
    });
  }

  get phase(): State['phase'] {
    return this.current.phase;
  }

  get busy(): boolean {
    return this.phase !== 'idle' && this.phase !== 'connected';
  }

  get refusal(): Refusal {
    return this.current.phase === 'retrying' ? this.current.refusal : '';
  }

  get line() {
    return this.queue.state;
  }

  private get socket(): WebSocket | null {
    return 'socket' in this.current ? this.current.socket : null;
  }

  start(intent: ConnectionIntent): void {
    this.stop();
    this.requestAdmission(intent);
  }

  stop(keepalive = false): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    clearTimeout(this.seatTimer);
    const socket = this.socket;
    this.current = { phase: 'idle' };
    // Invalidate callbacks before closing: even a synchronous close must be stale.
    socket?.close();
    this.queue.leave(keepalive);
  }

  checkQueue(): void {
    this.queue.checkIfDue();
  }

  send(message: object): void {
    if (this.current.phase === 'connected') this.current.socket.send(JSON.stringify(message));
  }

  /**
   * Gives up on a seated socket that has stopped answering, though the
   * browser still calls it open, and takes the seat again on a new one. The
   * page hears `interrupted`, as after any drop.
   */
  reopen(): void {
    if (this.current.phase !== 'connected') return;
    const { socket, intent } = this.current;
    // As in `stop`: its callbacks are stale before it closes.
    this.current = { phase: 'idle' };
    socket.close();
    this.options.interrupted();
    this.retry(intent, '');
  }

  private requestAdmission(intent: ConnectionIntent): void {
    this.current = { phase: 'waiting', intent };
    let seat: { gameId: string; token: string } | { gameId: string; rejoin: string } | undefined;
    if (intent.kind === 'return') {
      const { message } = intent;
      seat =
        'token' in message
          ? { gameId: message.gameId, token: message.token }
          : { gameId: message.gameId, rejoin: message.rejoin };
    }
    // A join and a return say which game they are for; a create has none yet.
    void this.queue.enter(intent.kind, intent, seat, intent.kind === 'create' ? undefined : intent.message.gameId);
  }

  private connect(intent: ConnectionIntent, ticket: string): void {
    const socket = new WebSocket(`${this.options.url}?ticket=${encodeURIComponent(ticket)}`);
    this.current = { phase: 'connecting', intent, socket };
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.current = { phase: 'joining', intent, socket };
      socket.send(JSON.stringify(intent.message));
      // The time so far went on opening the socket. A return has as long again
      // to be seated, and is safe to make again if it isn't. A create or a
      // join is not given up on: the server may be about to make it, and a
      // page that had stopped listening would leave a game or a seat with
      // nobody in it. The server closes the socket itself if it gives no seat.
      if (intent.kind === 'return') giveUpInTime();
      else clearTimeout(this.seatTimer);
      this.options.changed();
    };
    socket.onmessage = event => {
      if (this.socket !== socket) return;
      const message = JSON.parse(event.data);
      // The server has answered, so the socket has not stalled. If the answer
      // is a refusal, the server closes the socket, and that ends the attempt.
      clearTimeout(this.seatTimer);
      if (message.type === 'joined') {
        // A refused socket can open too. Only a seat acknowledgement resets
        // backoff and replaces the submission with safe return credentials.
        this.reconnect.reset();
        this.busyBackoff.reset();
        this.stalls = 0;
        this.current = {
          phase: 'connected',
          socket,
          intent: { kind: 'return', message: { action: 'join', gameId: message.gameId, token: message.token } },
        };
      }
      this.options.message(message);
    };
    /** The socket has closed with `code`, or run out of time, which is no code at all. */
    const closed = (code: number) => {
      if (this.socket !== socket || !('intent' in this.current)) return;
      clearTimeout(this.seatTimer);
      const state = this.current;
      const intent = state.intent;
      this.current = { phase: 'idle' };
      this.options.interrupted();
      if (code === JOIN_TIMEOUT) {
        this.options.ended?.();
        this.options.changed();
        return;
      }
      if (code === GAME_IDLE) {
        this.options.idle(intent);
        this.options.changed();
        return;
      }
      // TRY_AGAIN_LATER means the ticket was missing or had lapsed, before the
      // server read anything, so the submission is safe to send again.
      if (code === TRY_AGAIN_LATER || intent.kind === 'return' || state.phase === 'connecting') {
        this.retry(intent, '');
      } else {
        // A submission may have succeeded before its reply was lost. Replaying
        // it could create a second game or seat, so let the player decide.
        this.options.failed(intent, new Error('The connection closed before your seat was confirmed. Try again.'));
        this.options.changed();
      }
    };
    socket.onclose = event => closed(event.code);
    /** Gives up on the socket if nothing has stopped this wait by the time it is over. */
    const giveUpInTime = () => {
      clearTimeout(this.seatTimer);
      this.seatTimer = setTimeout(
        () => {
          if (this.socket !== socket || this.current.phase === 'connected') return;
          this.stalls++;
          // Handled here, not when the browser reports the close: on a stalled
          // connection that can be as long in coming as the seat was.
          closed(0);
          socket.close();
        },
        SEAT_WAIT_MS * 2 ** Math.min(this.stalls, MOST_DOUBLINGS),
      );
    };
    giveUpInTime();
  }

  private retry(intent: ConnectionIntent, refusal: Refusal): void {
    const state: State = { phase: 'retrying', intent, refusal };
    this.current = state;
    this.retryTimer = setTimeout(
      () => {
        if (this.current !== state) return;
        this.retryTimer = undefined;
        this.requestAdmission(intent);
      },
      refusal ? this.busyBackoff.next() : this.reconnect.next(),
    );
    this.options.changed();
  }
}
