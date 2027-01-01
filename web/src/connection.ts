// The page's way into a game and its connection to it: a place in the
// server's waiting line (queue.ts), then one WebSocket, and the retries when
// either is refused or dropped.

import { QueueClient, QueueRequestError } from './queue.ts';
import { backoff } from './backoff.ts';
import { GAME_IDLE, JOIN_TIMEOUT, TRY_AGAIN_LATER } from '../../shared/admission.ts';

export type ConnectionIntent =
  | { kind: 'create'; message: { action: 'create'; name: string } }
  // A new seat under a name, or the seat of a player who is away, chosen from the game's link.
  | {
      kind: 'join';
      message: { action: 'join'; gameId: string; name: string } | { action: 'join'; gameId: string; returnAs: string };
    }
  | {
      kind: 'return';
      message:
        | { action: 'join'; gameId: string; token: string }
        | { action: 'join'; gameId: string; rejoin: string; held?: string };
    };

type Refusal = '' | 'full' | 'address';
/**
 * `refusal`: why the last try was turned away, kept while the next one waits
 * for its answer, so the page says the same until the answer changes it.
 */
type State =
  | { phase: 'idle' }
  | { phase: 'waiting' | 'retrying'; intent: ConnectionIntent; refusal: Refusal }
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
   * The server said which release it is on, as it does with every ticket.
   * Returning true means the page is reloading for it, so the attempt stops
   * here: no socket is opened and the ticket is given back.
   */
  release?: (release: unknown, intent: ConnectionIntent) => boolean;
}

/**
 * How long the first try may take to be let in and to open its socket before
 * the page offers to give the attempt up.
 */
const SLOW_ANSWER_MS = 2000;

/** Owns admission, the socket, and retries for one create, join, or return. */
export class ConnectionClient {
  private current: State = { phase: 'idle' };
  /** Whether this attempt has had to wait (`waited`). */
  private held = false;
  /** Until the first try's socket opens: it marks the attempt as held once that has taken a while. */
  private slowTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly reconnect = backoff();
  private readonly busyBackoff = backoff(5000, 60_000);
  private readonly queue: QueueClient<ConnectionIntent>;
  private readonly options: Options;

  constructor(options: Options) {
    this.options = options;
    this.queue = new QueueClient({
      changed: () => {
        if (this.queue.state?.position) this.hold();
        options.changed();
      },
      release: (release, { message: intent }) => {
        if (!options.release?.(release, intent)) return false;
        clearTimeout(this.slowTimer);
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
    return 'refusal' in this.current ? this.current.refusal : '';
  }

  get line() {
    return this.queue.state;
  }

  /**
   * Whether this attempt has had to wait: its first try took a while to be
   * let in and to open its socket, it has had a place in line, or it was
   * turned away or dropped and is trying again. It stays so through the
   * requests that try again, until the attempt is stopped or another starts.
   */
  get waited(): boolean {
    return this.held;
  }

  private get socket(): WebSocket | null {
    return 'socket' in this.current ? this.current.socket : null;
  }

  start(intent: ConnectionIntent): void {
    this.stop();
    this.requestAdmission(intent, '');
    this.slowTimer = setTimeout(() => {
      if (this.phase !== 'waiting' && this.phase !== 'connecting') return;
      this.hold();
      this.options.changed();
    }, SLOW_ANSWER_MS);
  }

  stop(keepalive = false): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    clearTimeout(this.slowTimer);
    const socket = this.socket;
    this.current = { phase: 'idle' };
    this.held = false;
    // Invalidate callbacks before closing: even a synchronous close must be stale.
    socket?.close();
    this.queue.leave(keepalive);
  }

  /**
   * Lets go of a connection the browser still calls open but that has stopped
   * answering, and takes the seat back on a new one, as after a drop. Nothing
   * the old one says from here on reaches the page. Whatever it still had on
   * its way to the server is either taken before the new one sits down, and
   * shows in the view that comes with it, or refused: the new one takes the
   * seat from it, and the server takes no move from a connection without one.
   */
  restart(): void {
    if (this.current.phase !== 'connected') return;
    const { socket, intent } = this.current;
    // Invalidate callbacks before closing: even a synchronous close must be stale.
    this.current = { phase: 'idle' };
    socket.close();
    this.options.interrupted();
    // After a pause, as after a drop: a server that stalled may have stalled for everyone.
    this.retry(intent, '');
  }

  checkQueue(): void {
    this.queue.checkIfDue();
  }

  send(message: object): void {
    if (this.current.phase === 'connected') this.current.socket.send(JSON.stringify(message));
  }

  /** Marks the attempt as one that has had to wait (`waited`). */
  private hold(): void {
    this.held = true;
    clearTimeout(this.slowTimer);
  }

  private requestAdmission(intent: ConnectionIntent, refusal: Refusal): void {
    this.current = { phase: 'waiting', intent, refusal };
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
      clearTimeout(this.slowTimer);
      this.current = { phase: 'joining', intent, socket };
      socket.send(JSON.stringify(intent.message));
      this.options.changed();
    };
    socket.onmessage = event => {
      if (this.socket !== socket) return;
      const message = JSON.parse(event.data);
      if (message.type === 'joined') {
        // A refused socket can open too. Only a seat acknowledgement resets
        // backoff and replaces the submission with safe return credentials.
        this.reconnect.reset();
        this.busyBackoff.reset();
        this.current = {
          phase: 'connected',
          socket,
          intent: { kind: 'return', message: { action: 'join', gameId: message.gameId, token: message.token } },
        };
      }
      this.options.message(message);
    };
    socket.onclose = event => {
      if (this.socket !== socket || !('intent' in this.current)) return;
      const state = this.current;
      const intent = state.intent;
      this.current = { phase: 'idle' };
      this.options.interrupted();
      if (event.code === JOIN_TIMEOUT) {
        this.options.changed();
        return;
      }
      if (event.code === GAME_IDLE) {
        this.options.idle(intent);
        this.options.changed();
        return;
      }
      // TRY_AGAIN_LATER means the ticket was missing or had lapsed, before the
      // server read anything, so the submission is safe to send again. A
      // socket that never opened sent nothing, so that is safe too. A
      // handshake the server refused looks like that from here: it refuses
      // one without a good ticket while it is already turning away as many
      // sockets as it may.
      if (event.code === TRY_AGAIN_LATER || intent.kind === 'return' || state.phase === 'connecting') {
        this.retry(intent, '');
      } else {
        // A submission may have succeeded before its reply was lost. Replaying
        // it could create a second game or seat, so let the player decide.
        this.options.failed(intent, new Error('The connection closed before your seat was confirmed. Try again.'));
        this.options.changed();
      }
    };
  }

  private retry(intent: ConnectionIntent, refusal: Refusal): void {
    const state: State = { phase: 'retrying', intent, refusal };
    this.current = state;
    this.hold();
    this.retryTimer = setTimeout(
      () => {
        if (this.current !== state) return;
        this.retryTimer = undefined;
        this.requestAdmission(intent, refusal);
      },
      refusal ? this.busyBackoff.next() : this.reconnect.next(),
    );
    this.options.changed();
  }
}
