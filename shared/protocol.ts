// What goes over the WebSocket at /ws, both ways: what a client sends, what
// the server answers, and the codes its refusals carry. The page is one such
// client; a program can be another.
//
// The build makes the published API spec (/api/) from these types and the
// ones they use, so their comments are its descriptions: write them for
// someone writing a program. scripts/api/ says how, and adds what types
// can't say: what each message is for, with examples.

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
 * meaning. Each is listed with what it means, which the API spec shows.
 */
export const ERROR_MEANINGS = {
  refused: 'The rules don’t allow that move now. The message says why.',
  malformed: 'The message wasn’t a JSON object.',
  notSeated: 'Only `create` and `join` are answered before the connection has a seat.',
  nameMissing: 'The name was empty once cleaned.',
  nameTaken: 'Another player in the game has the name.',
  gameStarted: 'The game has left its lobby, so nobody new can sit down.',
  gameFull: 'Every seat is taken by a person.',
  gameGone: 'The game has expired and been deleted, or never existed.',
  seatMoved: 'Another connection took this seat with its token, and this one has lost it.',
  rejoinGone: 'The rejoin code was used already, or its player came back.',
  gameNotOver: '`playAgain` was sent before the game ended.',
  creatingTooFast: 'This network has started too many games lately. Wait a minute.',
  creatingPaused: 'The server is busy, and new games wait. Try again in a few minutes.',
  joiningPaused: 'The server is busy, and new seats wait. Try again in a few minutes.',
  noNewGamesHere: 'The game’s server is winding down, so `playAgain` can’t open a lobby there.',
  gameElsewhere: 'The game is kept by another of the machine’s processes. Take a ticket that names it (`&game=`).',
} as const;
/** What kind of refusal an error is. A code keeps its meaning; new ones may come. */
export type ErrorCode = keyof typeof ERROR_MEANINGS;
export const ERROR_CODES = Object.keys(ERROR_MEANINGS) as ErrorCode[];

/** A game's ID, as in its link. */
export type GameId = string;

/** A seat's token, or an away player's rejoin code: whoever holds it can take the seat. */
export type Secret = string;

/**
 * A player's name. The server takes out control characters and `<` and `>`,
 * shortens runs of spaces to one, and keeps the first 20 characters. What is
 * left must not be empty, and nobody else in the game may have it, in any
 * case.
 */
export type Name = string;

/** The server's clock, in epoch milliseconds, to count offers down by. */
export type Now = number;

/** What caused an update: who did what. */
export interface UpdateEvent {
  /** The seat that did it, or -1 when the server did, such as closing an offer that ran out. */
  player: number;
  /** An action's name, or `join`, `leave` (a connection closed), `expire` (an offer ran out) or `playAgain`. */
  action: string;
}

/**
 * What a client can send. `program` says the seat is played by a program and
 * not a person; everyone at the game is shown that. It is said again with
 * every `join`, since a seat can change hands.
 */
export type ClientMessage =
  | {
      action: 'create';
      name: Name;
      /** The seat is played by a program. Send it with every `create` and `join`. */
      program?: boolean;
    }
  | {
      action: 'join';
      gameId: GameId;
      /** A new seat's name. */
      name?: Name;
      /** The seat this token holds, taken back, even from another connection. */
      token?: Secret;
      /** The code in an away player's rejoin link, which seats you in their place. */
      rejoin?: Secret;
      /** With `rejoin`: the token you already hold in the game, if any, which you then keep. */
      held?: Secret;
      /** The seat is played by a program. Send it with every `create` and `join`. */
      program?: boolean;
    }
  | { action: 'playAgain' }
  | { action: 'sync' }
  | Action;

/** What the server sends. */
export type ServerMessage =
  | {
      type: 'joined';
      gameId: GameId;
      /** The seat's token. Keep it to come back to the seat; don't share it. */
      token: Secret;
      /** The version of these messages. */
      protocol: typeof PROTOCOL_VERSION;
    }
  | {
      type: 'state';
      /** Always 0: the next update is 1. */
      seq: 0;
      now: Now;
      state: GameView;
      /** The move that brought it. One sent for a seat taken, or for `sync`, has none. */
      event?: UpdateEvent;
    }
  | {
      type: 'update';
      /**
       * One more than the last one received. If one is skipped, send `sync`.
       * @minimum 1
       */
      seq: number;
      now: Now;
      event: UpdateEvent;
      /** How the view changed. Absent when nothing your seat sees did. */
      changes?: Patch;
    }
  | {
      type: 'error';
      code: ErrorCode;
      /** Why, in words for a person. They may change. */
      message: string;
    };
