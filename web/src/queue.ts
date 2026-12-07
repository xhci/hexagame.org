// The page's place in the server's waiting line (backend/queue.ts): it takes
// a ticket, asks now and then how far the ticket is from the front, and gives
// it back when the page stops waiting.
//
// Each request has a time limit. A request on a stalled connection gives no
// error for minutes, and whatever waits on it waits as long. Running out of
// time is a failure like any other, and each request here is tried again
// after one: by the caller (connection.ts) for a ticket, at the next check
// for a place in line. The next request then has twice as long, so that a
// server or a connection that is only slow is heard in the end.

import {
  LINE_CHECK_FAR_MS,
  LINE_CHECK_NEAR_MS,
  LINE_NEAR_FRONT,
  type LineKind,
  type LineStatus,
} from '../../shared/admission.ts';

/** How long a request to the server may take before the page gives up on it. */
export const REQUEST_TIMEOUT_MS = 10_000;
/** How many times over that doubles, as request after request runs out of time: up to 80 seconds. */
const MOST_DOUBLINGS = 3;

/**
 * A signal that ends a request after `ms`, where the browser has one (all
 * do since 2022). Where it hasn't, the request has the browser's own limit.
 */
function timeLimit(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

export interface QueuePosition<T> {
  kind: LineKind;
  ticket: string;
  position: number;
  checkAgainMs: number;
  message: T;
}

interface Attempt<T> extends QueuePosition<T> {
  /** The seat a return is for: its token, or the code from a rejoin link. */
  seat?: { gameId: string; token: string } | { gameId: string; rejoin: string };
  /**
   * The game a join or a return is for. It goes in the request's address,
   * where a proxy can read it without opening the body, so that a server made
   * of several processes can send the request to the one that holds the game.
   * A create is for no game yet.
   */
  game?: string;
  checking: boolean;
  checkedAt: number;
  keepalive?: boolean;
}

interface Options<T> {
  changed: () => void;
  admitted: (position: QueuePosition<T>) => void;
  failed: (kind: LineKind, error: unknown) => void;
  /**
   * Called with the release the server said it is on, each time a ticket is
   * taken and before anything is done with it. Returning true means the page
   * is reloading for that release: the ticket is given back and nothing more
   * happens.
   */
  release?: (release: unknown, position: QueuePosition<T>) => boolean;
  fetch?: typeof fetch;
  now?: () => number;
  random?: () => number;
  schedule?: (run: () => void, ms: number) => () => void;
  /** Makes the signal that ends a request after `ms` (timeLimit). */
  timeLimit?: (ms: number) => AbortSignal | undefined;
}

export class QueueRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** Owns one queue attempt, its polling timer, and any requests still in flight. */
export class QueueClient<T> {
  private attempt: Attempt<T> | null = null;
  private cancelTimer: (() => void) | undefined;
  private returnRequests: Promise<void> | undefined;
  /** How many requests in a row have run out of time. */
  private slow = 0;
  private readonly options: Required<Options<T>>;

  constructor(options: Options<T>) {
    this.options = {
      fetch: (...args) => fetch(...args),
      now: Date.now,
      random: Math.random,
      release: () => false,
      schedule: (run, ms) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
      timeLimit,
      ...options,
    };
  }

  get state(): Readonly<QueuePosition<T>> | null {
    return this.attempt;
  }

  async enter(kind: LineKind, message: T, seat?: Attempt<T>['seat'], game?: string): Promise<void> {
    this.cancel();
    const attempt: Attempt<T> = {
      kind,
      message,
      seat,
      // A return's seat says which game it is in, so a return can't go without.
      game: game ?? seat?.gameId,
      ticket: '',
      position: 0,
      checkAgainMs: LINE_CHECK_NEAR_MS,
      checking: false,
      checkedAt: 0,
    };
    this.attempt = attempt;
    this.options.changed();
    return kind === 'return' ? this.serializeReturn(() => this.requestTicket(attempt)) : this.requestTicket(attempt);
  }

  /**
   * The time limit of the next request: REQUEST_TIMEOUT_MS, doubled for each
   * request before it that ran out of time.
   */
  private limit(): AbortSignal | undefined {
    return this.options.timeLimit(REQUEST_TIMEOUT_MS * 2 ** Math.min(this.slow, MOST_DOUBLINGS));
  }

  private async requestTicket(attempt: Attempt<T>): Promise<void> {
    // A replacement can itself be canceled while waiting for return cleanup.
    if (this.attempt !== attempt) return;
    const { kind, seat, game } = attempt;
    const limit = this.limit();
    // A return's request is ended when its time runs out. The server keeps
    // one ticket for a seat however often it is asked, so none is left over,
    // and the next return waits for this request to end (serializeReturn).
    //
    // A create's or a join's is not ended: the server may already have made
    // its ticket, a new one each time, and one that nobody holds would stay
    // in the line and count against its address until it lapsed. So when the
    // time runs out the attempt fails, for the caller to try again, and the
    // request goes on: whatever ticket it brings is given back below.
    const ended = kind === 'return';
    let over = false;
    if (!ended) {
      limit?.addEventListener(
        'abort',
        () => {
          if (over || this.attempt !== attempt) return;
          this.slow++;
          this.fail(attempt, limit.reason);
        },
        { once: true },
      );
    }
    try {
      const response = await this.options.fetch(
        `/queue?kind=${kind}${game ? `&game=${encodeURIComponent(game)}` : ''}`,
        {
          method: 'POST',
          cache: 'no-store',
          headers: seat ? { 'content-type': 'application/json' } : undefined,
          body: seat ? JSON.stringify(seat) : undefined,
          signal: ended ? limit : undefined,
        },
      );
      const body = await response.json();
      over = true;
      if (this.attempt !== attempt) {
        // A POST that was canceled, or took too long, can still create a ticket. Give that ticket back.
        if (response.ok && body.ticket) await this.release(body.ticket, attempt.keepalive);
        return;
      }
      this.slow = 0;
      if (!response.ok) {
        throw new QueueRequestError(body.error ?? 'The server is busy. Try again in a few minutes.', response.status);
      }
      attempt.ticket = body.ticket;
      if (this.options.release(body.release, attempt)) {
        // As on leaving the page: the request to give the ticket back outlives it.
        this.cancel(true);
        return;
      }
      this.receive(attempt, body);
    } catch (error) {
      over = true;
      if (this.attempt === attempt && ended && limit?.aborted) this.slow++;
      this.fail(attempt, error);
    }
  }

  /** The request for `attempt`'s ticket has failed. The caller hears, unless the attempt was canceled first. */
  private fail(attempt: Attempt<T>, error: unknown): void {
    if (this.attempt !== attempt) return;
    this.attempt = null;
    this.options.failed(attempt.kind, error);
    this.options.changed();
  }

  leave(keepalive = false): void {
    this.cancel(keepalive);
    this.options.changed();
  }

  /** A visible tab checks promptly, unless it just checked. */
  checkIfDue(): void {
    if (this.attempt && this.options.now() - this.attempt.checkedAt > 5000) void this.check();
  }

  async check(): Promise<void> {
    const attempt = this.attempt;
    if (!attempt?.ticket || attempt.checking) return;
    this.cancelTimer?.();
    attempt.checking = true;
    attempt.checkedAt = this.options.now();
    const limit = this.limit();
    try {
      const response = await this.options.fetch(`/queue/${attempt.ticket}`, { cache: 'no-store', signal: limit });
      if (this.attempt !== attempt) return;
      if (response.status === 404) {
        // The server restarted or forgot this ticket. Retake it with the same intent.
        attempt.ticket = '';
        await this.enter(attempt.kind, attempt.message, attempt.seat, attempt.game);
        return;
      }
      if (!response.ok) throw new Error();
      const status: LineStatus = await response.json();
      if (this.attempt !== attempt) return;
      this.slow = 0;
      this.receive(attempt, status);
    } catch {
      if (this.attempt !== attempt) return;
      if (limit?.aborted) this.slow++;
      this.schedule(attempt, LINE_CHECK_NEAR_MS);
    } finally {
      attempt.checking = false;
    }
  }

  private receive(attempt: Attempt<T>, status: LineStatus): void {
    if ('go' in status) {
      this.cancelTimer?.();
      this.attempt = null;
      this.options.admitted(attempt);
    } else {
      attempt.position = status.position;
      // Older servers may omit the polling hint during a deploy.
      attempt.checkAgainMs =
        status.checkAgainMs ?? (status.position <= LINE_NEAR_FRONT ? LINE_CHECK_NEAR_MS : LINE_CHECK_FAR_MS);
      this.schedule(attempt, attempt.checkAgainMs);
    }
    this.options.changed();
  }

  private schedule(attempt: Attempt<T>, ms: number): void {
    this.cancelTimer?.();
    this.cancelTimer = this.options.schedule(
      () => {
        if (this.attempt === attempt) void this.check();
      },
      ms * (0.8 + this.options.random() * 0.4),
    );
  }

  private cancel(keepalive = false): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    const attempt = this.attempt;
    this.attempt = null;
    if (!attempt) return;
    attempt.keepalive = keepalive;
    if (attempt.ticket) {
      const release = () => this.release(attempt.ticket, keepalive);
      if (attempt.kind === 'return') void this.serializeReturn(release);
      else void release();
    }
  }

  /** The server reuses return tickets by seat: finish cleanup before asking again. */
  private serializeReturn(run: () => Promise<void>): Promise<void> {
    const request = this.returnRequests ? this.returnRequests.then(run) : run();
    // Keep the chain usable even if a callback throws.
    const settled = request.catch(() => {});
    this.returnRequests = settled;
    void settled.then(() => {
      if (this.returnRequests === settled) this.returnRequests = undefined;
    });
    return request;
  }

  private async release(ticket: string, keepalive = false): Promise<void> {
    try {
      // A return waits for this before it asks for its next ticket (serializeReturn), so it
      // must end. On the way out of the page nothing waits, and the request is left to finish.
      await this.options.fetch(`/queue/${ticket}`, {
        method: 'DELETE',
        keepalive,
        signal: keepalive ? undefined : this.options.timeLimit(REQUEST_TIMEOUT_MS),
      });
    } catch {
      /* An unreachable server will eventually expire the ticket. */
    }
  }
}
