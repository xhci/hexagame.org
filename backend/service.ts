// Transport-agnostic game service: turns WebSocket messages into state
// changes and broadcasts. backend/server.ts drives it with real sockets and
// the SQLite store; the tests drive it with a fake network.
//
// Clients send actions and never state. In return a client gets its whole
// view only when it takes a seat (create, join, reconnect, Play again) or asks for it
// with `sync`; every later change arrives as a numbered `update` holding just
// the parts of that view that changed.
//
// The server keeps no copy of what each client holds. Every saved change is
// broadcast, so a client's view always matches the game as it was before the
// latest change, and an update is the diff between the views of the game
// before and after it.
//
// Everything here is synchronous. The server is one process, so a message is
// handled start to finish before the next one is looked at, and two players'
// moves can never interleave.

import { randomBytes } from 'node:crypto';
import {
  type Action,
  type AwaySeats,
  type GameState,
  type NumberLayout,
  type Player,
  type Rng,
  FINISHED_TTL_SECONDS,
  GAME_GONE,
  GAME_NOT_OVER,
  GAME_STARTED,
  GameError,
  IDLE_TTL_SECONDS,
  NAME_TAKEN,
  NOT_PLAYING,
  PLAYER_HERE,
  REJOIN_GONE,
  SEAT_MOVED,
  addPlayer,
  applyAction,
  awaySeats,
  cleanName,
  cloneGame,
  expireOffers,
  nameTaken,
  newGame,
  nextOfferExpiry,
  privateView,
  seatNamed,
  seatProblem,
  sharedView,
  viewFor,
} from '../shared/game.ts';
import { diff, merge } from '../shared/patch.ts';
import {
  CREATING_PAUSED,
  CREATING_TOO_FAST,
  GAME_IDLE,
  IDLE_GAME_MS,
  JOIN_TIMEOUT,
  JOINING_PAUSED,
  NO_NEW_GAMES_HERE,
  PAGE_OUT_OF_DATE,
} from '../shared/admission.ts';
import { botMove, botsToAsk, fallbackMove } from './bot.ts';
import { fairDice } from './dice.ts';
import {
  type Processes,
  elsewhere,
  GAME_ID_RANDOM,
  markOf,
  ONE_PROCESS,
  PROCESS_MARKS,
  takesNewGames,
} from './process.ts';

const CREATE_ATTEMPTS = 6;
/**
 * How long a bot takes over each move, so that the people at the table can
 * see what it does. A bot's turn of a roll, a build and its end takes about
 * three of these.
 */
export const BOT_MOVE_MS = 1_000;
/**
 * The longest a bot waits to move while the game keeps changing. Each change
 * starts its pause again, so a player who kept making offers could otherwise
 * keep a bot from ever moving.
 */
export const BOT_PATIENCE_MS = 5 * BOT_MOVE_MS;
/** How soon a bot that is waiting for answers to its own offer looks again. */
const BOT_WAIT_MS = 2_000;
export {
  CREATING_PAUSED,
  CREATING_TOO_FAST,
  FINISHED_TTL_SECONDS,
  GAME_GONE,
  GAME_NOT_OVER,
  GAME_STARTED,
  IDLE_TTL_SECONDS,
  JOINING_PAUSED,
  NO_NEW_GAMES_HERE,
  NOT_PLAYING,
  PLAYER_HERE,
  REJOIN_GONE,
  SEAT_MOVED,
};

/**
 * What the server will let a connection start while it's busy (each defaults
 * to always), and how it closes a connection the game has let go of.
 */
export interface Limits {
  /**
   * Whether this connection's network may start another game, or has started
   * too many lately. Asked before `canCreate`; asking spends nothing.
   */
  hasCreateBudget?: (connectionId: string) => boolean;
  /** Spends one of the network's new games. Called only once nothing else can refuse the create. */
  spendCreateBudget?: (connectionId: string) => void;
  /** Whether this connection may create a new game now. */
  canCreate?: (connectionId: string) => boolean;
  /**
   * Whether this connection, already at a finished game, may open a new one
   * from it with Play again. It came in through the line for that game, so
   * it has no pass for a new one: this asks whether new games are open to
   * everyone now. Asked after `hasCreateBudget`; asking spends nothing.
   */
  canCreateFromGame?: (connectionId: string) => boolean;
  /**
   * Whether this connection may take a new seat in a game now, or return to
   * one with nothing but the game's link. Returning to a seat you hold, with
   * its token or a rejoin link, is always allowed.
   */
  canTakeNewSeat?: (connectionId: string) => boolean;
  /** Which of the machine's game processes this is (backend/process.ts). Defaults to the only one. */
  processes?: Processes;
  /**
   * Closes a connection with a WebSocket close code, after any message
   * already sent to it. Called once the connection has no seat left, or none
   * worth holding open (closeIdle), or asks to join a game that doesn't
   * exist. Defaults to doing nothing.
   */
  close?: (connectionId: string, code: number, reason: string) => void;
}

/** The time in epoch milliseconds, for trade offers. Tests pass their own. */
export type Clock = () => number;

export interface Store {
  /** Returns null for games that don't exist or have expired. */
  getGame(id: string, now: number): GameState | null;
  /** Saves a new game. Returns false if its ID is already taken. */
  insertGame(state: GameState, expiresAt: number): boolean;
  /** Overwrites an existing game. */
  saveGame(state: GameState, expiresAt: number): void;
}

/** Delivers a message to a connection, if it is still open. */
export type Send = (connectionId: string, payload: unknown) => void;

interface Seat {
  gameId: string;
  player: number;
  /** When this connection took the seat, in epoch milliseconds. */
  since: number;
}

/** A client's message, parsed. Whatever reads a part of it checks that part. */
type Message = Record<string, unknown>;

/** What caused an update: who did what. Details stay in the view changes. */
export interface UpdateEvent {
  /** -1 when the server itself made the change, such as withdrawing an expired offer. */
  player: number;
  action: string;
}

/** A seat token or rejoin code: 128 random bits. */
const secret = () => randomBytes(16).toString('hex');

/**
 * Gives a seat a new token and returns it, for a player who comes back
 * without the old one. The browser they left can no longer take the seat
 * back, nor may the one that has it now take the seat in the lobby this
 * player opened from here.
 */
function newToken(player: Player): string {
  delete player.nextToken;
  return (player.token = secret());
}

/**
 * A new game's ID: the mark of the process that makes it, then 10 random
 * characters from an unambiguous alphabet (about 49 bits, unguessable enough
 * for a link that lives a few days).
 */
function newGameId(mark: string): string {
  return mark + Array.from(randomBytes(GAME_ID_RANDOM), b => PROCESS_MARKS[b % PROCESS_MARKS.length]).join('');
}

function expiry(state: GameState, now: number): number {
  return now + (state.phase === 'over' ? FINISHED_TTL_SECONDS : IDLE_TTL_SECONDS);
}

function parseMessage(body: string): Message {
  let message: Message;
  try {
    message = JSON.parse(body);
  } catch {
    throw new GameError('Malformed message.');
  }
  if (!message || typeof message !== 'object') throw new GameError('Malformed message.');
  return message;
}

export class GameService {
  /** Which seat each open connection is sitting in. */
  private readonly seats = new Map<string, Seat>();
  /** The number of the last update sent to each connection that holds a full view. */
  private readonly synced = new Map<string, number>();
  /**
   * When each game's next trade offer runs out, for games whose offers this
   * process has seen. A game saved with offers before a restart isn't here;
   * its offers expire with the next change to it instead.
   */
  private readonly offerDeadlines = new Map<string, number>();
  /**
   * When a player last changed each game, in epoch milliseconds: a create, a
   * new seat, or an action. Only games someone is at are kept (closeIdle).
   */
  private readonly lastPlayed = new Map<string, number>();
  /**
   * When each game's bots are next asked for a move, for games where a bot
   * may have one. Kept in memory only: after a restart a game's bots wake
   * when a player comes back to it or makes a move.
   */
  private readonly botsDue = new Map<string, number>();
  /**
   * Since when each game's bots have been waiting to move, for the games in
   * `botsDue` that a change put there: the pause starts again with each
   * change, but not past BOT_PATIENCE_MS from this.
   */
  private readonly botsWaiting = new Map<string, number>();

  private readonly store: Store;
  private readonly send: Send;
  private readonly hasCreateBudget: (connectionId: string) => boolean;
  private readonly spendCreateBudget: (connectionId: string) => void;
  private readonly canCreate: (connectionId: string) => boolean;
  private readonly canCreateFromGame: (connectionId: string) => boolean;
  private readonly canTakeNewSeat: (connectionId: string) => boolean;
  private readonly close: (connectionId: string, code: number, reason: string) => void;
  private readonly clock: Clock;
  /** The game's chance (backend/dice.ts). */
  private readonly rng: Rng;
  private readonly processes: Processes;

  constructor(store: Store, send: Send, limits: Limits = {}, clock: Clock = Date.now, rng: Rng = fairDice) {
    this.processes = limits.processes ?? ONE_PROCESS;
    this.store = store;
    this.send = send;
    this.clock = clock;
    this.rng = rng;
    this.hasCreateBudget = limits.hasCreateBudget ?? (() => true);
    this.spendCreateBudget = limits.spendCreateBudget ?? (() => {});
    this.canCreate = limits.canCreate ?? (() => true);
    this.canCreateFromGame = limits.canCreateFromGame ?? (() => true);
    this.canTakeNewSeat = limits.canTakeNewSeat ?? (() => true);
    this.close = limits.close ?? (() => {});
  }

  /** Handles one message from a client. `now` is in epoch seconds. */
  handleMessage(connectionId: string, body: string, now: number): void {
    try {
      const message = parseMessage(body);
      switch (message.action) {
        case 'create':
          this.create(connectionId, message, now);
          break;
        case 'playAgain':
          this.playAgain(connectionId, now);
          break;
        case 'join':
          this.join(connectionId, message, now);
          break;
        case 'sync':
          this.sync(connectionId, now);
          break;
        default:
          // Anything else is a move in the game the connection is seated at.
          this.act(connectionId, message, now);
      }
    } catch (error) {
      if (!(error instanceof GameError)) throw error;
      // Our own game expired before the sweep got to it: tell everyone at it
      // now (this connection included) rather than waiting for the sweep.
      const seat = this.seats.get(connectionId);
      if (error.message === GAME_GONE && seat && !this.store.getGame(seat.gameId, now)) {
        this.gamesDeleted([seat.gameId]);
        return;
      }
      this.send(connectionId, { type: 'error', message: error.message });
      // It asked to join a game that isn't there. Our page hangs up when told
      // so. Anyone testing made-up IDs would stay and ask for the next, so
      // each ID costs them a connection, and with it a ticket from the line.
      if (error.message === GAME_GONE) this.close(connectionId, JOIN_TIMEOUT, 'No such game');
    }
  }

  /** `create`: opens a new lobby with the sender in its first seat. */
  private create(connectionId: string, message: Message, now: number): void {
    const name = cleanName(message.name);
    // Every game is kept for days, so a network gets only so many.
    // Before canCreate, so a refusal here doesn't spend a pass from the line.
    if (!this.hasCreateBudget(connectionId)) throw new GameError(CREATING_TOO_FAST);
    // After validating: asking may spend a pass from the line.
    if (!this.canCreate(connectionId)) throw new GameError(CREATING_PAUSED);
    // Only now, so a create refused because the server is busy costs the network nothing.
    this.spendCreateBudget(connectionId);
    const token = secret();
    const state = this.newLobby(connectionId, name, token, 'standard', now);
    this.sit(connectionId, { gameId: state.id, player: 0 }, now);
    this.lastPlayed.set(state.id, this.clock());
    this.send(connectionId, { type: 'joined', gameId: state.id, token });
    this.sendFull(connectionId, state, 0);
  }

  /**
   * `playAgain`: from a finished game, one player opens a new lobby with the
   * same production numbers and takes its first seat under the same name. The
   * others are told, and join it through the line like any invite; nobody
   * else is moved.
   */
  private playAgain(connectionId: string, now: number): void {
    const seat = this.seatOf(connectionId);
    const token = secret();
    let lobby = null as GameState | null;
    const { before, state } = this.update(seat.gameId, now, game => {
      if (game.phase !== 'over') throw new GameError(GAME_NOT_OVER);
      // Checked and set in this one update, so two clicks never open two
      // lobbies. The later click changes nothing: its page is told of
      // the lobby the first opened, and joins it.
      if (game.nextGame) return;
      // The proxy sends an emptying process no new games, and one it
      // made here would keep it running after the rest have ended.
      if (!takesNewGames(this.processes)) throw new GameError(NO_NEW_GAMES_HERE);
      // As for `create`: the network's budget, then the pause, and only then spend.
      if (!this.hasCreateBudget(connectionId)) throw new GameError(CREATING_TOO_FAST);
      if (!this.canCreateFromGame(connectionId)) throw new GameError(CREATING_PAUSED);
      const player = game.players[seat.player];
      // Saved below, once this game records it: saved first, a lobby
      // would be left with no way in should this game's save fail.
      lobby = this.lobbyFor(connectionId, player.name, token, game.numbers ?? 'standard');
      game.nextGame = { id: lobby.id, by: seat.player };
      // Should the connection drop before the answer below arrives, the
      // page comes back here without the lobby's token: its view here
      // gives it back.
      player.nextToken = token;
      // The connection moves to the lobby, so its player is away from here.
      player.conn = null;
    });
    if (lobby) {
      let saved = false;
      try {
        saved = this.store.insertGame(lobby, expiry(lobby, now));
      } finally {
        // Its ID was taken, or the save failed: this game forgets the
        // lobby, and the player is back at it.
        if (!saved) {
          this.update(seat.gameId, now, game => {
            delete game.nextGame;
            delete game.players[seat.player].nextToken;
            game.players[seat.player].conn = connectionId;
          });
        }
      }
      if (!saved) throw new GameError('Could not create a game. Try again.');
      // Only now, so a Play again that opened nothing costs the network nothing.
      this.spendCreateBudget(connectionId);
      // Its seat here was given up in the update above, so there is nothing to leave.
      this.seats.set(connectionId, { gameId: lobby.id, player: 0, since: this.clock() });
      // A player made the lobby, and changed the finished game by
      // recording it: those still there stay to hear of it.
      this.lastPlayed.set(lobby.id, this.clock());
      this.lastPlayed.set(seat.gameId, this.clock());
      this.send(connectionId, { type: 'joined', gameId: lobby.id, token });
      this.sendFull(connectionId, lobby, 0);
    }
    this.broadcast(before, state, { player: seat.player, action: 'playAgain' });
  }

  /**
   * `join`: seats the sender in a game. A token brings a player back to the
   * seat it belongs to, and a rejoin code to the seat of a player who is
   * away. A browser that has lost its token says which of the players who
   * are away it returns as (`returnAs`). Anyone else gives a name, and takes
   * a new seat under it while the game is still a lobby.
   */
  private join(connectionId: string, message: Message, now: number): void {
    // Not `String(...)`: that throws on some values JSON can carry.
    const gameId = typeof message.gameId === 'string' ? message.gameId : '';
    const token = typeof message.token === 'string' ? message.token : '';
    const rejoin = typeof message.rejoin === 'string' ? message.rejoin : '';
    /** With a rejoin code: the token the browser opening the link already holds in this game, if any. */
    const heldToken = typeof message.held === 'string' ? message.held : '';
    /** The name of the player the sender returns as, chosen from those who are away (awaySeats). */
    const returnAs = typeof message.returnAs === 'string' ? message.returnAs : '';
    // The game is in another of this machine's processes. Only a page from
    // before requests named their game gets this far, and "gone" would
    // make it forget a seat it still holds.
    if (elsewhere(this.processes, gameId)) throw new GameError(PAGE_OUT_OF_DATE);
    let seatToken = token;
    let player = -1;
    let added = false;
    let displaced: string | null = null;
    const { before, state } = this.update(gameId, now, game => {
      // A known token reclaims its seat; otherwise take a new one.
      player = token ? game.players.findIndex(p => p.token === token) : -1;
      const held = this.seats.get(connectionId);
      if (player < 0 && rejoin) {
        // A rejoin link someone copied for an away player, opened in any
        // browser. It never takes a seat from a player who is here.
        player = game.players.findIndex(p => p.rejoin === rejoin);
        if (player < 0 || game.players[player].conn !== null) throw new GameError(REJOIN_GONE);
        // A new token, so the browser the player left can't take the
        // seat back, unless this is that browser: holding the token
        // shows it, and it keeps the token its other tabs look for.
        const same = heldToken && heldToken === game.players[player].token;
        seatToken = same ? heldToken : newToken(game.players[player]);
      } else if (player < 0 && held?.gameId === gameId) {
        // Already seated here: it keeps that seat. Otherwise one
        // connection could fill a lobby by joining under new names.
        player = held.player;
        seatToken = game.players[player].token;
      } else if (player < 0 && returnAs) {
        // A player coming back in a browser without their token: another
        // device, or one whose storage was cleared. The game's link showed
        // them who is away, and they chose themselves. Whoever has the
        // link can take the seat of a player who is away, as whoever has
        // a rejoin link can, and like one this never takes a seat from a
        // player who is here.
        player = seatNamed(game, returnAs);
        if (player < 0) throw new GameError(NOT_PLAYING);
        if (game.players[player].conn !== null) throw new GameError(PLAYER_HERE);
        // The link is no proof of a seat, so this connection waits its
        // turn as a newcomer does. Asked last, as for a new seat.
        if (!this.canTakeNewSeat(connectionId)) throw new GameError(JOINING_PAUSED);
        // A new token, as for a rejoin link opened in another browser.
        seatToken = newToken(game.players[player]);
      } else if (player < 0) {
        const name = cleanName(message.name);
        const problem = seatProblem(game);
        if (problem) throw new GameError(problem);
        if (nameTaken(game, name)) throw new GameError(NAME_TAKEN);
        // Returning players get the last of the room; newcomers wait.
        // Asked last, once the seat can be taken: asking may spend a pass from the line.
        if (!this.canTakeNewSeat(connectionId)) throw new GameError(JOINING_PAUSED);
        seatToken = secret();
        player = addPlayer(game, name, seatToken);
        added = true;
      }
      // A link copied during one absence doesn't work in the next.
      game.players[player].rejoin = secret();
      // `load` has cleared any connection that is gone, so this one is live.
      const sitting = game.players[player].conn;
      if (sitting !== connectionId) displaced = sitting;
      game.players[player].conn = connectionId;
    });
    // One seat, one connection: the one that held it (another tab,
    // usually) is told and unseated, so it can no longer act or sit
    // there hearing nothing.
    if (displaced !== null) {
      this.seats.delete(displaced);
      this.synced.delete(displaced);
      this.send(displaced, { type: 'error', message: SEAT_MOVED });
      this.close(displaced, JOIN_TIMEOUT, 'Seat taken by another connection');
    }
    this.sit(connectionId, { gameId, player }, now);
    // A newcomer changes the game; a player coming back to their seat doesn't.
    if (added) this.lastPlayed.set(gameId, this.clock());
    this.send(connectionId, { type: 'joined', gameId, token: seatToken });
    // The newcomer gets the whole view; everyone else gets the change.
    this.synced.delete(connectionId);
    this.broadcast(before, state, { player, action: 'join' });
  }

  /** `sync`: the client lost track (a gap in update numbers), so it is sent its whole view again. */
  private sync(connectionId: string, now: number): void {
    const seat = this.seatOf(connectionId);
    const state = this.load(seat.gameId, now);
    if (!state) throw new GameError(GAME_GONE);
    this.sendFull(connectionId, state, seat.player);
  }

  /** Any other message: a move in the sender's game, which the rules accept or refuse. */
  private act(connectionId: string, message: Message, now: number): void {
    const seat = this.seatOf(connectionId);
    const { before, state } = this.update(seat.gameId, now, (game, ms) => {
      applyAction(game, seat.player, message as Action, this.rng, ms);
    });
    this.lastPlayed.set(seat.gameId, this.clock());
    // A bot taken out of the lobby moves the seats after it up one.
    if (state.players.length < before.players.length) this.reseat(seat.gameId, state);
    const player = this.seats.get(connectionId)?.player ?? seat.player;
    this.broadcast(before, state, { player, action: String(message.action) });
  }

  /** The seat a connection holds. Throws if it has none. */
  private seatOf(connectionId: string): Seat {
    const seat = this.seats.get(connectionId);
    if (!seat) throw new GameError('Join a game first.');
    return seat;
  }

  /**
   * Tells everyone still seated in these just-deleted games that the game is
   * gone, and unseats them, so an open tab doesn't keep showing a dead board.
   */
  gamesDeleted(gameIds: string[]): void {
    if (!gameIds.length) return;
    const gone = new Set(gameIds);
    for (const [connectionId, seat] of this.seats) {
      if (!gone.has(seat.gameId)) continue;
      this.seats.delete(connectionId);
      this.synced.delete(connectionId);
      this.send(connectionId, { type: 'error', message: GAME_GONE });
      this.close(connectionId, JOIN_TIMEOUT, 'Game gone');
    }
    for (const gameId of gameIds) {
      this.offerDeadlines.delete(gameId);
      this.lastPlayed.delete(gameId);
      this.botsDue.delete(gameId);
      this.botsWaiting.delete(gameId);
    }
  }

  /**
   * Closes the connections at games no player has changed for `idleMs`,
   * except any that took their seat within that time. Each player is marked
   * away and keeps their seat. Called by the server's sweep.
   */
  closeIdle(now: number, idleMs = IDLE_GAME_MS): void {
    const before = this.clock() - idleMs;
    const idle: string[] = [];
    const atGames = new Set<string>();
    for (const [connectionId, seat] of this.seats) {
      atGames.add(seat.gameId);
      if (Math.max(seat.since, this.lastPlayed.get(seat.gameId) ?? 0) <= before) idle.push(connectionId);
    }
    // A game nobody is at is forgotten. After a restart none are known, so
    // each connection's time counts from when it took its seat.
    for (const gameId of this.lastPlayed.keys()) {
      if (!atGames.has(gameId)) this.lastPlayed.delete(gameId);
    }
    // All closed first, so that the players marked away one by one below
    // aren't announced to sockets that are already closing.
    const reason = `Nothing has happened in this game for ${idleMs / 60_000} minutes`;
    for (const connectionId of idle) this.close(connectionId, GAME_IDLE, reason);
    for (const connectionId of idle) this.handleDisconnect(connectionId, now);
  }

  /**
   * Closes trade offers that have run out of time and tells the players.
   * Called often by the server; cheap when no offer is due.
   */
  expireOffers(now: number): void {
    const ms = this.clock();
    for (const [gameId, deadline] of this.offerDeadlines) {
      if (deadline > ms) continue;
      try {
        // Loading and saving expires the offers that are due.
        const { before, state } = this.update(gameId, now, () => {});
        this.broadcast(before, state, { player: -1, action: 'expire' });
      } catch (error) {
        if (!(error instanceof GameError)) throw error;
        this.offerDeadlines.delete(gameId); // the game itself is gone
      }
    }
  }

  /**
   * Plays one bot move in each game whose bots are due, and tells the
   * players as if the bot had sent it. Called often by the server; cheap
   * when no game is due.
   */
  playBots(now: number): void {
    const ms = this.clock();
    let failure: unknown = null;
    for (const [gameId, due] of [...this.botsDue]) {
      if (due > ms) continue;
      this.botsDue.delete(gameId);
      this.botsWaiting.delete(gameId);
      // One game's trouble must not stop the bots of the others.
      try {
        this.playBot(gameId, now);
      } catch (error) {
        if (!(error instanceof GameError)) failure ??= error; // a GameError: the game itself is gone
      }
    }
    if (failure) throw failure;
  }

  /** How many games have bots waiting to move. For tests and measurements. */
  gamesWithBotsDue(): number {
    return this.botsDue.size;
  }

  /** The bots of this game that may have a move to make now, the one the game waits on first. */
  private botsOf(state: GameState): number[] {
    return botsToAsk(state);
  }

  /**
   * Puts a game on the bots' clock if one of its bots may have a move to
   * make, or takes it off. Each change starts the pause again, so a bot
   * moves a whole BOT_MOVE_MS after the last thing that happened: it never
   * answers an offer a moment after it appears. Changes that keep coming
   * hold it up for BOT_PATIENCE_MS at most, and then it moves between them.
   */
  private wakeBots(state: GameState): void {
    if (!this.botsOf(state).length) {
      this.botsDue.delete(state.id);
      this.botsWaiting.delete(state.id);
      return;
    }
    const ms = this.clock();
    const since = this.botsWaiting.get(state.id) ?? ms;
    this.botsWaiting.set(state.id, since);
    this.botsDue.set(state.id, Math.min(ms + BOT_MOVE_MS, since + BOT_PATIENCE_MS));
  }

  /** Makes the first move one of the game's bots has, and if none has one, decides when to ask again. */
  private playBot(gameId: string, now: number): void {
    const state = this.load(gameId, now);
    if (!state) throw new GameError(GAME_GONE);
    const ms = this.clock();
    // As `update` will, so that the bots see the offers that are still open.
    expireOffers(state, ms);
    for (const bot of this.botsOf(state)) {
      const view = viewFor(state, bot);
      const action = botMove(view, ms);
      if (!action) continue;
      if (this.moveBot(gameId, bot, action, now)) return;
      // The rules and the bot disagree: a bug, but the game must not wait on it.
      const fallback = fallbackMove(view);
      const next = fallback ? `falling back to ${JSON.stringify(fallback)}` : 'it has nothing else to do';
      console.error(`Game ${gameId}: bot ${bot} sent ${JSON.stringify(action)}, which was refused; ${next}.`);
      if (fallback && this.moveBot(gameId, bot, fallback, now)) return;
    }
    // No bot moved. One waiting for answers to its own offer looks again
    // soon, to take it back; anything else waits for the next change to the game.
    if (state.phase === 'play' && state.offers.some(o => state.players[o.from].bot)) {
      this.botsDue.set(gameId, ms + BOT_WAIT_MS);
    }
  }

  /** Applies a bot's move and tells the players. Returns false, changing nothing, if the rules refuse it. */
  private moveBot(gameId: string, bot: number, action: Action, now: number): boolean {
    let moved: { before: GameState; state: GameState };
    try {
      moved = this.update(gameId, now, (game, ms) => applyAction(game, bot, action, this.rng, ms));
    } catch (error) {
      if (!(error instanceof GameError) || error.message === GAME_GONE) throw error;
      return false;
    }
    // A move the game accepts is a change, whoever makes it.
    this.lastPlayed.set(gameId, this.clock());
    this.broadcast(moved.before, moved.state, { player: bot, action: action.action });
    return true;
  }

  /**
   * After seats were taken out of a game, gives each connection at it the
   * seat its player is in now, and a whole view, since `you` changed.
   */
  private reseat(gameId: string, state: GameState): void {
    for (const [connectionId, seat] of this.seats) {
      if (seat.gameId !== gameId) continue;
      const player = state.players.findIndex(p => p.conn === connectionId);
      if (player < 0 || player === seat.player) continue;
      seat.player = player;
      this.synced.delete(connectionId);
    }
  }

  /** Whether game `gameId` exists and has not expired, for telling a seat that is gone from a game that is. */
  hasGame(gameId: string, now: number): boolean {
    return !!this.store.getGame(gameId, now);
  }

  /**
   * Whether game `gameId` has started and who is away from it, for its link
   * opened in a browser that holds no seat in it. Null if there is no such game.
   */
  awaySeats(gameId: string, now: number): AwaySeats | null {
    const state = this.load(gameId, now);
    return state && awaySeats(state);
  }

  /** Whether `token` holds a seat in game `gameId`, for players asking to wait in line to return to it. */
  holdsSeat(gameId: string, token: string, now: number): boolean {
    return !!token && !!this.store.getGame(gameId, now)?.players.some(p => p.token === token);
  }

  /**
   * Whether `rejoin` is the rejoin code of a player who is away from game
   * `gameId`, for a rejoin link waiting in line.
   */
  canRejoin(gameId: string, rejoin: string, now: number): boolean {
    return !!rejoin && !!this.load(gameId, now)?.players.some(p => p.rejoin === rejoin && p.conn === null);
  }

  /**
   * Loads a game. A saved connection that isn't seated here is from before a
   * restart and is gone, so that player is away; the next save records it.
   * Every connection that sets a player's `conn` takes the seat straight
   * after, and leaving it clears `conn`, so this sees every live one.
   */
  private load(gameId: string, now: number): GameState | null {
    const state = this.store.getGame(gameId, now);
    for (const player of state?.players ?? []) {
      if (player.conn !== null && !this.seats.has(player.conn)) player.conn = null;
    }
    return state;
  }

  /** Whether this connection has created or joined a game. */
  isSeated(connectionId: string): boolean {
    return this.seats.has(connectionId);
  }

  /** Marks the player behind a closed connection as away. */
  handleDisconnect(connectionId: string, now: number): void {
    const seat = this.seats.get(connectionId);
    if (!seat) return;
    try {
      // Still seated while leaving, or loading the game would already count it gone.
      this.leave(connectionId, seat, now);
    } finally {
      this.seats.delete(connectionId);
      this.synced.delete(connectionId);
    }
  }

  /**
   * Makes a game in the lobby phase with this connection in its one seat, and
   * saves it. Throws if no free ID turns up.
   */
  private newLobby(connectionId: string, name: string, token: string, numbers: NumberLayout, now: number): GameState {
    // Collisions are astronomically unlikely, but retrying is free.
    for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt++) {
      const state = this.lobbyFor(connectionId, name, token, numbers);
      if (this.store.insertGame(state, expiry(state, now))) return state;
    }
    throw new GameError('Could not create a game. Try again.');
  }

  /** A game in the lobby phase with this connection in its one seat, not saved yet. */
  private lobbyFor(connectionId: string, name: string, token: string, numbers: NumberLayout): GameState {
    const state = newGame(newGameId(markOf(this.processes)));
    state.numbers = numbers;
    addPlayer(state, name, token);
    state.players[0].conn = connectionId;
    state.players[0].rejoin = secret();
    return state;
  }

  /**
   * Loads the game, closes offers that have run out of time, applies
   * `change` and saves it. If `change` throws, nothing is saved. Returns the
   * game as it was and as it is now. `change` gets the time in milliseconds.
   */
  private update(
    gameId: string,
    now: number,
    change: (state: GameState, ms: number) => void,
  ): { before: GameState; state: GameState } {
    const state = this.load(gameId, now);
    if (!state) throw new GameError(GAME_GONE);
    const before = cloneGame(state);
    const ms = this.clock();
    expireOffers(state, ms);
    change(state, ms);
    this.store.saveGame(state, expiry(state, now));
    const deadline = nextOfferExpiry(state);
    if (deadline === null) this.offerDeadlines.delete(gameId);
    else this.offerDeadlines.set(gameId, deadline);
    this.wakeBots(state);
    return { before, state };
  }

  /** Records the connection's seat, vacating any other seat it held before. */
  private sit(connectionId: string, seat: Omit<Seat, 'since'>, now: number): void {
    const previous = this.seats.get(connectionId);
    const same = previous && previous.gameId === seat.gameId && previous.player === seat.player;
    // Joining again on the same socket keeps its time, or it would never be idle.
    this.seats.set(connectionId, { ...seat, since: same ? previous.since : this.clock() });
    if (previous && !same) this.leave(connectionId, previous, now);
  }

  private leave(connectionId: string, seat: Seat, now: number): void {
    const state = this.load(seat.gameId, now);
    const player = state?.players[seat.player];
    // The player may already have reconnected on a newer connection.
    if (!state || player?.conn !== connectionId) return;
    const before = cloneGame(state);
    player.conn = null;
    this.store.saveGame(state, expiry(state, now));
    this.broadcast(before, state, { player: seat.player, action: 'leave' });
  }

  /**
   * Sends a connection its whole view and restarts its update numbering. One
   * that a change brings says which (`event`), as an update would: the page
   * tells by it whether this is the answer to its own move, or another
   * player's move that changed its seat before its own was read. One asked
   * for (`sync`), or for a game just made (`create`, `playAgain`), has none.
   */
  private sendFull(connectionId: string, state: GameState, player: number, event?: UpdateEvent): void {
    this.synced.set(connectionId, 0);
    // `now` lets the client count down offers on the server's clock.
    this.send(connectionId, { type: 'state', seq: 0, now: this.clock(), event, state: viewFor(state, player) });
  }

  /**
   * Tells every seated connection how its view changed between `before` and
   * `state`. A connection that holds no view yet gets the whole of it.
   */
  private broadcast(before: GameState, state: GameState, event: UpdateEvent): void {
    // Most of a view is the same for every player: diff that part once.
    const shared = diff(sharedView(before), sharedView(state));
    const now = this.clock();
    state.players.forEach((player, i) => {
      if (!player.conn) return;
      const seq = this.synced.get(player.conn);
      if (seq === undefined || !before.players[i]) {
        this.sendFull(player.conn, state, i, event);
        return;
      }
      // Sent even when nothing visible changed, so the client that acted
      // always hears back.
      const changes = merge(shared, diff(privateView(before, i), privateView(state, i))) ?? undefined;
      this.synced.set(player.conn, seq + 1);
      this.send(player.conn, { type: 'update', seq: seq + 1, now, event, changes });
    });
  }
}
