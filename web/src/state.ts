// What the page knows and what its player has chosen on it: everything that
// changes while the page is open, in one object. main.ts changes it, as the
// server and the player say; the files that draw the page only read it.

import type { GameView, Resource } from '../../shared/game.ts';
import type { ConnectionIntent } from './connection.ts';
import type { RecentPiece } from './recent-pieces.ts';
import { emptyHand } from '../../shared/game.ts';
import { browserStore, collapsedCardsKey, load, tabStore } from './storage.ts';

/** A place on the board that can be clicked. */
export interface Spot {
  kind: 'tile' | 'corner' | 'link';
  index: number;
}

/**
 * A move the player has made that the server has not answered yet. The page
 * waits for the answer to one before it sends another (main.ts, sendMove).
 */
export interface PendingMove {
  /** The move as it was sent. */
  message: { action: string; [part: string]: unknown };
  /** The button it was made with, as sending.ts names one, so that the button can say so. */
  button: string;
  /** The corner, edge or tile it was made on, if it was made on one, which the board marks. */
  spot: Spot | null;
  /** When the player made it. */
  at: number;
  /**
   * When its button's words would have begun to fade into its ring, had they
   * started from nothing, and when its ring began to turn (sending.ts,
   * ringFrom). Both are `at`, unless the button was pressed again while its
   * ring was still fading back from its last move: then they take up from
   * where that had got to.
   */
  swap: number;
  turn: number;
}

/** A move whose wait has ended: answered, refused, or let go of. */
export interface AnsweredMove {
  /** The button it was made with, as sending.ts names one. */
  button: string;
  /** How far, in ms of the fade, its button's ring had come in when the wait ended. */
  shown: number;
  /** When its ring began to turn. */
  turn: number;
  /** When its wait ended. */
  ended: number;
}

/**
 * What the next render puts in a side column for this player to see: a
 * refusal, a theft, their next setup step, or a spot's panel.
 */
export type News = '' | '.notice' | '.resource-loss' | '.setup-prompt' | '.trade-prompt' | '.selection-panel';

/** What the address says after its `#`: the game, and what kind of link brought the page here. */
export const address = new URLSearchParams(location.hash.slice(1));

export const ui = {
  // The game, and this page's seat in it.

  /** The game as the server last sent it to this player, or null while the page has none. */
  view: null as GameView | null,
  /** Number of the last update applied to `view`; null while waiting for a full view. */
  seq: null as number | null,
  /** The server's clock minus ours, in milliseconds, so offers count down on the server's time. */
  clockOffset: 0,
  gameId: address.get('g') ?? '',
  /** From a rejoin link (`#g=<id>&r=<code>`) someone copied for this player while they were away. */
  rejoinCode: address.get('r') ?? '',
  /**
   * This tab keeps its seat to itself, in sessionStorage, so another tab in the
   * same browser can hold another seat. Set by the lobby's link for
   * another player (`&tab=new`), and kept across reloads by a mark in
   * sessionStorage, not in the address, so a copied address is a plain invite.
   */
  ownTab: false,

  // What the player has chosen on the board and in the panels.

  selected: null as Spot | null,
  /** The move that is on its way to the server. Another waits for its answer. */
  pending: null as PendingMove | null,
  /**
   * The last move that was on its way, and when its wait ended, so that its
   * button can bring its words back gently (sending.ts). Null once they are
   * back.
   */
  answered: null as AnsweredMove | null,
  /** The Action Card whose choices are open: Resource Seizure's resource, or Resource Discovery's two. */
  selectedCard: null as number | null,
  discoveryChoices: ['', ''] as [Resource | '', Resource | ''],
  /** The Progress Card just taken, which the next render brings into view. */
  drawnCardIndex: null as number | null,
  /** The tile chosen for the Raider, until the move is confirmed. */
  raidDestination: null as number | null,
  /**
   * The player chosen from the list of those the Raider can steal from at that
   * tile, until the move is confirmed. Null until one is chosen: the list then
   * shows its first.
   */
  raidVictim: null as number | null,
  /** The panels the player has open, and the kinds of Action Card whose description they have closed. */
  expandedPanels: new Set<string>(['offer', 'played', 'log']),
  collapsedCards: new Set(load(collapsedCardsKey).split(',').filter(Boolean)),
  /** Rejoin codes whose links the browser wouldn't copy, shown in a box to copy by hand instead. */
  shownRejoins: new Set<string>(),

  // What the page has to tell the player.

  /** What last went wrong, in the server's words or the connection's. The next view from the server clears it. */
  notice: '',
  /** Cards just taken from you, or that you took, by a raid or Resource Seizure; kept until the turn moves on. */
  theftMessage: '',
  news: '' as News,
  /** Set when the server comes back with fewer moves than we saw; kept until play moves past them. */
  lostMoves: null as { message: string; until: number } | null,
  /** Cards gained or spent in the last few seconds, shown beside each resource. */
  resourceGains: {} as Partial<Record<Resource, { amount: number; expires: number }>>,
  /** Pieces the other players have just placed, marked on the board for a few seconds. */
  recent: [] as RecentPiece[],

  // Guards against the second click of a double-click.

  /** When the offers' buttons last moved, so that another may be under the pointer. */
  offersMovedAt: 0,
  /**
   * When the player last pressed "+ Add a bot" or a bot's Remove. The answer
   * can come before the second click of a double-click, which would then add
   * a second bot, or remove the bot that has moved up into the seat.
   */
  seatsPressedAt: 0,
  /**
   * The button the player's last move was made with, as sending.ts names
   * one, and when. The answer can come before the second click of a
   * double-click, and leave the button to be pressed again, as Draw card and
   * a supply trade are: that click does nothing, so it makes no second move.
   */
  lastMove: { button: '', at: 0 },
  /**
   * Where the answer to this player's last placing click put down or took up a
   * piece, and when. For half a second a click there is the second click of a
   * double-click, and does nothing, so it can't undo the first.
   */
  moved: { spots: [] as string[], at: 0 },

  // Why the page shows something other than a game.

  /** What ended the attempt to get into a game. */
  fatal: '',
  /**
   * The game we were in has expired; how it had ended up, for the message
   * ('unknown' after a reload, with no board to tell).
   */
  expired: null as 'idle' | 'finished' | 'unknown' | null,
  /** Another tab or window has taken our seat (SEAT_MOVED); this page has stopped. */
  movedAway: false,
  /**
   * The server let our connection go because nobody had changed the game for a
   * while (GAME_IDLE); this takes the seat back.
   */
  idleReturn: null as ConnectionIntent | null,
  /** A rejoin link failed where the browser holds a seat: the page offers that seat instead. */
  rejoinRefused: false,
  /** The server is on another release and reloading didn't bring it, or couldn't be tried: the page says so. */
  outdated: false,

  // Play again, once a game is over.

  /** This page asked to open a new lobby from the finished game and hasn't heard back. */
  playAgainAsked: false,
  /** Why the server wouldn't open one, for the banner. */
  playAgainRefused: '',

  // What the server is pausing, for the name form.

  /** Display hints only: every submission requests admission regardless of these. */
  creatingPaused: false,
  joiningPaused: false,
  statusTimer: 0,
  statusAskedAt: 0,

  // The cover over the table, in a tab that shares its device with another player's.

  /**
   * The table is covered until this tab's player asks to see it again. Set as
   * the tab goes out of view, and as a shared tab loads.
   */
  covered: false,
  /** Puts the table's parts back where they were scrolled when the cover went on. */
  coveredScroll: null as (() => void) | null,
  /**
   * What updates put in a side column for this player while the table was
   * covered, brought into view once it is back.
   */
  coveredNews: new Set<News>(),
  /**
   * Whether the page shows the cover, and the markup it was last given, so an
   * update that changes nothing on the cover leaves it there.
   */
  coverDrawn: false,
  drawnHtml: '',
  /** The game and seat whose table is on the page, or '' while something else is. */
  tableShown: '',
  /** The step on the board that the table last drawn asked of its player (main.ts, boardStep), or ''. */
  boardStepShown: '',
};

/** What the player has filled in on the forms. Drafts survive re-renders. */
export const draft = {
  give: emptyHand(),
  want: emptyHand(),
  discard: emptyHand(),
  seizure: 'clay' as Resource,
  /** For each rate the supply trades at, the trade last chosen. */
  supplyTrades: Object.fromEntries([2, 3, 4].map(rate => [rate, { give: 'clay', get: 'timber' }])) as Record<
    number,
    { give: Resource; get: Resource }
  >,
};

/** Where this page keeps its seat token. */
export const seatStore = () => (ui.ownTab ? tabStore : browserStore);
