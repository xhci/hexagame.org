// How the server lets people in when it's busy, shared so the browser can
// tell the cases apart. The HTTP requests' bodies are typed here too, for the
// server, the page and the published API spec (scripts/api/).
//
// Browsers can't see the HTTP status of a refused WebSocket upgrade, so the
// server accepts the socket and closes it with one of the close codes below.
// When it is busy it pauses new games first, then new seats, keeping the last
// of the room for players returning to a game in progress; anyone paused can
// wait in line (see backend/queue.ts) and is let in in order as room frees.

import type { GameId, Secret } from './protocol.ts';

/** Admission is required: missing, waiting, expired, or spent ticket (standard "Try Again Later"). */
export const TRY_AGAIN_LATER = 1013;
/**
 * The socket holds no seat: it didn't create or join a game in time, or it
 * lost its seat because its game is gone or another tab took it. Don't retry
 * until the player acts.
 */
export const JOIN_TIMEOUT = 4001;
/**
 * No player has changed the socket's game for IDLE_GAME_MS, so the server let
 * the socket go. The seat is kept. Don't retry until the player acts. 4002 is
 * skipped: it once meant an address limit.
 */
export const GAME_IDLE = 4003;
/** How long a game can go with no player changing it before the server lets go of the sockets at it. */
export const IDLE_GAME_MS = 30 * 60_000;

/** The socket sent messages faster than any player could (standard "Policy Violation"). */
export const TOO_MANY_MESSAGES = 1008;

/**
 * Sent when `create` or Play again is refused because this network has
 * started too many games lately.
 */
export const CREATING_TOO_FAST = 'Too many new games from your network. Wait a minute and try again.';
/** Sent when `create` or Play again is refused because the server is busy. */
export const CREATING_PAUSED = 'New games are paused while the server is busy. Try again in a few minutes.';
/** Sent when a `join` that needs a new seat is refused because the server is busy. */
export const JOINING_PAUSED =
  'The server is busy, so new players can’t join games right now. Try again in a few minutes.';

/**
 * Sent when Play again is refused because the game's process is emptying: it
 * takes no new games, and plays on only until its games end. The banner
 * links to the home page beside it.
 */
export const NO_NEW_GAMES_HERE = 'This game’s server is winding down, so it can’t open a new lobby.';

/**
 * Sent to a page that asks about a game in a way only a page from before
 * games were spread over several processes would. It keeps its seat, and
 * loading the page again gets it back in.
 */
export const PAGE_OUT_OF_DATE = 'This page is out of date. Reload it to carry on.';

/**
 * What someone in line is waiting to do, most urgent first: get back to a
 * seat they hold, take a new seat from an invite link, or start a new game.
 */
export type LineKind = 'return' | 'join' | 'create';
export const LINE_KINDS: readonly LineKind[] = ['return', 'join', 'create'];

/** Places at the front that always check every LINE_CHECK_NEAR_MS, however slowly the line moves. */
export const LINE_NEAR_FRONT = 10;
/** How soon a ticket near the front of the line should be checked again. */
export const LINE_CHECK_NEAR_MS = 15_000;
/** How soon a ticket further back should be checked again. */
export const LINE_CHECK_FAR_MS = 60_000;

/** A place in line, for one WebSocket. */
export type Ticket = string;

/**
 * The server's answer about a place in line: still waiting, or your turn.
 * Waiting, check again in about `checkAgainMs` (LINE_CHECK_NEAR_MS or
 * LINE_CHECK_FAR_MS): sooner when the line is moving fast enough to reach you
 * before a slower check would. Your turn, connect to `/ws?ticket=` with the
 * ticket within `reservedForMs`.
 */
export type LineStatus =
  | {
      ticket: Ticket;
      /**
       * Your place in line, 1 at the front.
       * @minimum 1
       */
      position: number;
      checkAgainMs: number;
    }
  | { ticket: Ticket; go: true; reservedForMs: number };

/**
 * The answer to taking a ticket: where it stands, and the release of the page
 * this server serves, so that a page from another release can reload.
 */
export type TicketAnswer = LineStatus & { release?: string };

/** The seat a `return` ticket is for: the one a token holds, or an away player's, by their rejoin code. */
export type ReturnRequest = { gameId: GameId; token: Secret } | { gameId: GameId; rejoin: Secret };

/** Whether a new game, and a new seat, would be let in now without waiting in line. */
export interface ServerStatus {
  creating: boolean;
  joining: boolean;
}

/** An HTTP request refused: what went wrong, in words for a person. */
export interface HttpRefusal {
  error: string;
}
