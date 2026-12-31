// The line people wait in while the server is busy.
//
// When there's no room for what someone wants to do (start a game, take a
// seat from an invite link, or get back into a game they're in), the browser
// takes a ticket over plain HTTP and asks where it stands: every 15 seconds or
// so near the front, once a minute further back. How near counts as near
// depends on how fast the line is moving (see NEAR_FRONT_MINUTES), and
// whether its kind is paused. Waiting costs a small object here, not a
// WebSocket: at roughly 55 KB per connection (about 29 KB in the proxy and
// 25 KB here), a line held open on sockets would use up the very memory the
// limits are there to protect.
//
// Tickets are let in in order, most urgent kind first (players returning to a
// seat, then invitees, then new games), each kind first come first served.
// Letting a ticket in reserves room for it. The browser finds out on its next
// check, so the reservation's short clock starts only when the browser is
// told; it connects with the ticket, and the reservation is spent. A browser
// whose check doesn't come when it was due (a background tab, or one that has
// gone) loses the room but not its place: the ticket goes back to the front
// and stands aside, nobody waits behind it, and it is let in again when it
// next asks. Tickets nobody asks about for a while are dropped, so a closed
// tab doesn't hold a place.
//
// The line lives in memory, so a restart empties it: browsers that find their
// ticket gone simply take a new one.

import { randomBytes } from 'node:crypto';
import {
  LINE_CHECK_FAR_MS,
  LINE_CHECK_NEAR_MS,
  LINE_KINDS,
  LINE_NEAR_FRONT,
  type LineKind,
  type LineStatus,
} from '../shared/admission.ts';
import { LINE_MAX_LENGTH, RESERVATION_MS, STALE_TICKET_MS } from './limits.ts';
import { PROCESS_MARKS } from './process.ts';

export interface QueueOptions {
  /**
   * Open connections up to which each kind may be let in now. While a kind
   * is paused this should be its resume level, so the line doesn't let people
   * straight past the pause.
   */
  limit: (kind: LineKind) => number;
  /** Open connections now. */
  connections: () => number;
  /** Open connections now from a client address. */
  connectionsFrom: (address: string) => number;
  /** Connections plus tickets allowed from one address. */
  maxPerAddress: number;
  /**
   * Tickets allowed from one address, waiting or let in. A ticket let in holds
   * room without a connection behind it, so an address gets far fewer of them
   * than connections: otherwise a few dozen addresses could reserve every
   * slot with nothing but HTTP requests. Defaults to `maxPerAddress`.
   */
  maxTicketsPerAddress?: number;
  /** Tickets allowed in line at once, all kinds together. */
  maxLength?: number;
  /** How long a ticket has to connect once it has been told it's in. */
  reservationMs?: number;
  /** A waiting ticket nobody has asked about for this long is dropped. */
  staleMs?: number;
  /** Clock in milliseconds; tests pass their own. */
  now?: () => number;
  /**
   * What every ticket starts with: the mark of the process whose line this
   * is, so a proxy can send a check on a ticket, and the socket that spends
   * it, to the process that gave it out (backend/process.ts). Defaults to
   * the first process's.
   */
  mark?: string;
}

type TicketState =
  | { phase: 'waiting'; position: number }
  | { phase: 'aside'; position: number }
  | { phase: 'held'; until: number }
  | { phase: 'reserved'; until: number };

interface Ticket {
  id: string;
  kind: LineKind;
  address: string;
  /** The seat a returning player holds, so one seat gets only one ticket. */
  seat: string | null;
  seenAt: number;
  /** How soon it was last told to check again. */
  checkMs: number;
  state: TicketState;
}

interface Line {
  /** All live tickets stay in arrival order, including those holding room. */
  tickets: Map<string, Ticket>;
  /** Tickets with a place number: waiting or standing aside. */
  queued: number;
  /** Waiting tickets only: aside tickets never block admission. */
  active: number;
}

/** Why a ticket couldn't be taken. */
export type Refusal = 'line-full' | 'too-many-from-address';

/** How often the whole line is swept and numbered, at most. Asking is cheap in between. */
const SETTLE_EVERY_MS = 500;
/**
 * Beyond the first LINE_NEAR_FRONT places (which always check often), a place
 * is near the front if, at the pace of the last minute, it could be let in
 * within this many minutes. A once-a-minute check comes up to 72 seconds
 * apart with jitter, so anyone the line could reach before then checks often:
 * otherwise room let in for them sits unused until they ask.
 */
const NEAR_FRONT_MINUTES = 1.5;
const PACE_WINDOW_MS = 60_000;

export class AdmissionQueue {
  private readonly options: Required<QueueOptions>;
  private readonly lines: Record<LineKind, Line> = {
    return: { tickets: new Map(), queued: 0, active: 0 },
    join: { tickets: new Map(), queued: 0, active: 0 },
    create: { tickets: new Map(), queued: 0, active: 0 },
  };
  private reserved = 0;
  private readonly perAddress = new Map<string, number>();
  /** The ticket each seat holds, for tickets taken to return to one. */
  private readonly bySeat = new Map<string, string>();
  private settledAt = -Infinity;
  /**
   * When waiting tickets were let in, oldest first, from admittedHead on: those
   * before it have aged out of PACE_WINDOW_MS. Tickets let in without waiting
   * aren't counted: they say nothing about how fast the line moves.
   */
  private admittedAt: number[] = [];
  private admittedHead = 0;
  /** Places the line could reach before a once-a-minute check, at the last settle's pace. */
  private reach = 0;
  /**
   * For each kind, how many more slots must free up, beyond its place, before
   * a ticket of that kind can be let in: nonzero while it, or a kind still
   * waiting ahead of it, is paused below the connections in use. As of the
   * last settle.
   */
  private pausedBy: Record<LineKind, number> = { return: 0, join: 0, create: 0 };

  constructor(options: QueueOptions) {
    this.options = {
      maxLength: LINE_MAX_LENGTH,
      reservationMs: RESERVATION_MS,
      staleMs: STALE_TICKET_MS,
      now: Date.now,
      maxTicketsPerAddress: options.maxPerAddress,
      ...options,
      mark: options.mark ?? PROCESS_MARKS[0],
    };
  }

  /**
   * Takes a ticket for `kind`, or says why not. It may be let in at once if
   * there's room. `seat` identifies the seat a returning player holds: asking
   * again for the same seat gets the same ticket, so one seat can't fill the line.
   *
   * This doesn't sweep the whole line (settle does that at most every
   * SETTLE_EVERY_MS), so taking tickets fast stays cheap however long the line is.
   */
  enter(kind: LineKind, address: string, seat?: string): LineStatus | Refusal {
    this.settle(false);
    const existing = seat === undefined ? undefined : this.bySeat.get(seat);
    if (existing) return this.check(existing)!;
    if (this.length() >= this.options.maxLength) return 'line-full';
    if (this.ticketsFrom(address) >= this.options.maxTicketsPerAddress) return 'too-many-from-address';
    if (this.ticketsFrom(address) + this.options.connectionsFrom(address) >= this.options.maxPerAddress) {
      return 'too-many-from-address';
    }
    const admitted = this.hasPriority(kind) && this.room(kind) > 0;
    const ticket: Ticket = {
      id: this.options.mark + randomBytes(16).toString('hex'),
      kind,
      address,
      seat: seat ?? null,
      seenAt: this.options.now(),
      checkMs: LINE_CHECK_NEAR_MS,
      state: admitted
        ? { phase: 'reserved', until: this.options.now() + this.options.reservationMs }
        : {
            phase: 'waiting',
            position:
              1 + LINE_KINDS.slice(0, LINE_KINDS.indexOf(kind) + 1).reduce((sum, k) => sum + this.lines[k].queued, 0),
          },
    };
    this.lines[kind].tickets.set(ticket.id, ticket);
    this.count(ticket, 1);
    this.perAddress.set(address, this.ticketsFrom(address) + 1);
    if (seat !== undefined) this.bySeat.set(seat, ticket.id);
    return this.status(ticket);
  }

  /** Tickets held from a client address, waiting or let in. */
  ticketsFrom(address: string): number {
    return this.perAddress.get(address) ?? 0;
  }

  /** Where a ticket stands, or null if it's unknown (expired, spent, or from before a restart). */
  check(id: string): LineStatus | null {
    this.settle(false);
    const ticket = this.find(id);
    if (!ticket) return null;
    ticket.seenAt = this.options.now();
    if (ticket.state.phase === 'aside') {
      // Back from standing aside, and still at the front: let in now if there's room.
      this.transition(ticket, { phase: 'waiting', position: ticket.state.position });
      this.settle(true);
    }
    return this.status(ticket);
  }

  /** Gives up a ticket, waiting or let in. */
  leave(id: string): void {
    const ticket = this.find(id);
    if (ticket) this.drop(ticket);
  }

  /**
   * Spends a ticket that has been let in, returning what it was for, or null
   * if it hasn't been let in (or doesn't exist). The caller has room for it:
   * the reservation counted against every limit until now.
   */
  redeem(id: string): LineKind | null {
    if (!this.admitted(id)) return null;
    const ticket = this.find(id)!;
    this.drop(ticket);
    return ticket.kind;
  }

  /**
   * Whether a ticket has been let in, so that redeem would spend it. Asking
   * spends nothing, and doesn't count as the holder asking where it stands.
   */
  admitted(id: string): boolean {
    this.settle(false);
    const phase = this.find(id)?.state.phase;
    return phase === 'held' || phase === 'reserved';
  }

  /**
   * Whether someone not in line may do `kind` now: only if nobody is waiting
   * for it or for anything more urgent. Applies to new tickets too; room is checked separately.
   */
  hasPriority(kind: LineKind): boolean {
    this.settle(false);
    for (const k of LINE_KINDS) {
      if (this.lines[k].active) return false;
      if (k === kind) return true;
    }
    return true;
  }

  /** Tickets still waiting for room, all kinds: the people in line. */
  waiting(): number {
    this.settle(false);
    return LINE_KINDS.reduce((sum, k) => sum + this.lines[k].queued, 0);
  }

  /** Tickets waiting or let in, all kinds. */
  length(): number {
    return LINE_KINDS.reduce((sum, k) => sum + this.lines[k].tickets.size, 0);
  }

  /** What to tell the ticket's holder. Telling them they're in starts their reservation's clock. */
  private status(ticket: Ticket): LineStatus {
    if (ticket.state.phase === 'held') {
      this.transition(ticket, { phase: 'reserved', until: this.options.now() + this.options.reservationMs });
    }
    const { state, id, kind } = ticket;
    if (state.phase === 'reserved' || state.phase === 'held') {
      return { ticket: id, go: true, reservedForMs: Math.max(0, state.until - this.options.now()) };
    }
    const near = state.position <= LINE_NEAR_FRONT || state.position + this.pausedBy[kind] <= this.reach;
    ticket.checkMs = near ? LINE_CHECK_NEAR_MS : LINE_CHECK_FAR_MS;
    return { ticket: id, position: state.position, checkAgainMs: ticket.checkMs };
  }

  private find(id: string): Ticket | undefined {
    for (const kind of LINE_KINDS) {
      const ticket = this.lines[kind].tickets.get(id);
      if (ticket) return ticket;
    }
  }

  /** All state changes update the cached counts in one place. */
  private transition(ticket: Ticket, state: TicketState): void {
    this.count(ticket, -1);
    ticket.state = state;
    this.count(ticket, 1);
  }

  private count(ticket: Ticket, delta: number): void {
    const line = this.lines[ticket.kind];
    switch (ticket.state.phase) {
      case 'waiting':
        line.active += delta;
        line.queued += delta;
        break;
      case 'aside':
        line.queued += delta;
        break;
      case 'held':
      case 'reserved':
        this.reserved += delta;
        break;
    }
  }

  private drop(ticket: Ticket): void {
    this.lines[ticket.kind].tickets.delete(ticket.id);
    this.count(ticket, -1);
    if (ticket.seat !== null) this.bySeat.delete(ticket.seat);
    const count = this.ticketsFrom(ticket.address) - 1;
    if (count > 0) this.perAddress.set(ticket.address, count);
    else this.perAddress.delete(ticket.address);
  }

  /** Room for `kind` now, counting reservations as connections. */
  private room(kind: LineKind): number {
    return this.options.limit(kind) - this.options.connections() - this.reserved;
  }

  /**
   * Drops stale tickets and lapsed reservations, takes room back from tickets
   * that didn't ask when they were due, lets in whoever there's room for, and
   * renumbers the line. The full pass runs at most every SETTLE_EVERY_MS
   * unless `force`d, so a long line polled often stays cheap.
   */
  private settle(force: boolean): void {
    const now = this.options.now();
    if (!force && now - this.settledAt < SETTLE_EVERY_MS) return;
    this.settledAt = now;
    this.expire(now);
    this.admit(now);
    this.updatePolling(now);
    this.numberPositions();
  }

  private expire(now: number): void {
    for (const kind of LINE_KINDS) {
      for (const ticket of this.lines[kind].tickets.values()) {
        const state = ticket.state;
        const stale = state.phase === 'reserved' ? state.until < now : now - ticket.seenAt > this.options.staleMs;
        if (stale) {
          this.drop(ticket);
        } else if (state.phase === 'held' && state.until < now) {
          // Give back unused room without moving the ticket in arrival order.
          this.transition(ticket, { phase: 'aside', position: 0 });
        }
      }
    }
  }

  private admit(now: number): void {
    // Most urgent first, and nobody goes ahead of a ticket still waiting: a
    // paused kind's limit can drop below a less urgent kind's (its resume
    // level), and room for the less urgent kind mustn't let it jump the line.
    for (const kind of LINE_KINDS) {
      for (const ticket of this.lines[kind].tickets.values()) {
        if (ticket.state.phase !== 'waiting') continue;
        if (this.room(kind) <= 0) break;
        // Room is held from now; the 20 seconds start when the holder is
        // told. If its next check doesn't come when due, give or take those
        // 20 seconds, the room is taken back.
        this.transition(ticket, {
          phase: 'held',
          until: Math.max(now, ticket.seenAt + ticket.checkMs) + this.options.reservationMs,
        });
        this.admittedAt.push(now);
      }
      if (this.lines[kind].active) break;
    }
  }

  private updatePolling(now: number): void {
    while (this.admittedHead < this.admittedAt.length && now - this.admittedAt[this.admittedHead] > PACE_WINDOW_MS) {
      this.admittedHead++;
    }
    if (this.admittedHead > 1024 && this.admittedHead * 2 > this.admittedAt.length) {
      this.admittedAt = this.admittedAt.slice(this.admittedHead);
      this.admittedHead = 0;
    }
    const admitted = this.admittedAt.length - this.admittedHead;
    this.reach = Math.ceil((admitted * NEAR_FRONT_MINUTES * 60_000) / PACE_WINDOW_MS);
    // A paused kind moves only once connections fall below its resume level,
    // so the pace of the kinds ahead of it says little about when it will.
    const used = this.options.connections() + this.reserved;
    let ahead = 0;
    let heldBack = 0; // by a kind still waiting ahead
    for (const kind of LINE_KINDS) {
      this.pausedBy[kind] = Math.max(heldBack, used - this.options.limit(kind) - ahead);
      if (this.lines[kind].queued) heldBack = this.pausedBy[kind];
      ahead += this.lines[kind].queued;
    }
  }

  private numberPositions(): void {
    let position = 0;
    for (const kind of LINE_KINDS) {
      for (const ticket of this.lines[kind].tickets.values()) {
        if (ticket.state.phase === 'waiting' || ticket.state.phase === 'aside') ticket.state.position = ++position;
      }
    }
  }
}
