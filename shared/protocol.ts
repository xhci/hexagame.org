// What goes over the WebSocket at /ws, both ways: what a client sends, what
// the server answers, and the codes its refusals carry. The page is one such
// client; a program can be another. web/api/asyncapi.yaml describes the same
// messages for people writing one, and test/api-spec.test.ts keeps the two in
// step.

import type { Action, GameView } from './game.ts';
import type { Patch } from './patch.ts';

/**
 * The version of these messages, sent with every `joined`. It goes up when a
 * message a client already handles changes its shape or meaning, so that a
 * program written for one version can tell it is talking to another. Adding
 * a message, a field or an error code doesn't change it: clients ignore what
 * they don't know.
 */
export const PROTOCOL_VERSION = 1;

/**
 * What kind of refusal an error is, so that a client can act on it without
 * reading its words, which may change. Once given out, a code keeps its
 * meaning.
 */
export const ERROR_CODES = [
  /** The rules don't allow that move now. The message says why. */
  'refused',
  /** The message wasn't a JSON object. */
  'malformed',
  /** Only `create` and `join` are answered before the connection has a seat. */
  'notSeated',
  /** The name was empty once cleaned. */
  'nameMissing',
  /** Another player in the game has the name. */
  'nameTaken',
  /** The game has left its lobby, so nobody new can sit down. */
  'gameStarted',
  /** Every seat is taken by a person. */
  'gameFull',
  /** The game has expired and been deleted, or never existed. */
  'gameGone',
  /** Another connection took this seat with its token, and this one has lost it. */
  'seatMoved',
  /** The rejoin code was used already, or its player came back. */
  'rejoinGone',
  /** Play again was asked of a game that hasn't ended. */
  'gameNotOver',
  /** This network has started too many games lately. Wait a minute. */
  'creatingTooFast',
  /** The server is busy, and new games wait. Try again in a few minutes. */
  'creatingPaused',
  /** The server is busy, and new seats wait. Try again in a few minutes. */
  'joiningPaused',
  /** The game's server is winding down, so Play again can't open a lobby there. */
  'noNewGamesHere',
  /** The game is kept by another of the machine's processes. Take a ticket that names it. */
  'gameElsewhere',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** What caused an update: who did what. `player` is -1 when the server did, such as closing an offer that ran out. */
export interface UpdateEvent {
  player: number;
  /** An action's name, or `join`, `leave`, `expire` or `playAgain`. */
  action: string;
}

/**
 * What a client can send. `program` says the seat is played by a program and
 * not a person; everyone at the game is shown that. It is said again with
 * every `join`, since a seat can change hands.
 */
export type ClientMessage =
  | { action: 'create'; name: string; program?: boolean }
  | {
      action: 'join';
      gameId: string;
      /** A new seat's name. */
      name?: string;
      /** The seat this token belongs to, taken back. */
      token?: string;
      /** The seat of the away player whose rejoin code this is. */
      rejoin?: string;
      /** With `rejoin`: the token this client already holds in the game, if any, which it then keeps. */
      held?: string;
      program?: boolean;
    }
  | { action: 'playAgain' }
  | { action: 'sync' }
  | Action;

/** What the server sends. */
export type ServerMessage =
  /** A seat is this connection's. Its whole view follows. */
  | { type: 'joined'; gameId: string; token: string; protocol: number }
  /** The whole view, from `seq` 0. `event` is the move that brought it; none on one asked for. */
  | { type: 'state'; seq: number; now: number; state: GameView; event?: UpdateEvent }
  /** What changed since `seq` - 1. Without `changes`, nothing this seat sees did. */
  | { type: 'update'; seq: number; now: number; event: UpdateEvent; changes?: Patch }
  | { type: 'error'; code: ErrorCode; message: string };
