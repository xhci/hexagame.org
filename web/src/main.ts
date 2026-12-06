import { ConnectionClient, type ConnectionIntent } from './connection.ts';
import { QueueRequestError } from './queue.ts';
import { normalizeSupplyTrade, offerNeedsYou, offerNews, offerShortfalls, offersMoved, tradeAmountLimit, tradeProblem, tradeShortfall, tradingOpen } from './trade.ts';
import { resourceWarning } from './resource-events.ts';
import { RECENT_FADE_MS, RECENT_MS, movedSpots, recentPieces, type RecentPiece } from './recent-pieces.ts';
import { FALLBACK_SEED, sampleView } from './sample-board.ts';
import { IDLE_GAME_MS, LINE_CHECK_FAR_MS } from '../../shared/admission.ts';
import { releaseAction } from '../../shared/release.ts';
// Inline rather than <img>, so style.css can color it for the theme.
import logo from '../favicon.svg' with { type: 'text' };
// Hexagame browser client: one WebSocket, one view object kept in step with
// the server, and a full re-render whenever either changes.
//
// The client only ever sends actions. The server sends the whole view when we
// take a seat (and when we ask with `sync`), then numbered updates carrying
// just what changed.

import {
  type GameView,
  type Hand,
  type Offer,
  type Resource,
  type Terrain,
  type Tile,
  OUTPOST_COST,
  PATH_COST,
  TOWN_COST,
  MIN_PLAYERS,
  MAX_PLAYERS,
  BOT_PEOPLE_LIMIT,
  botProblem,
  peopleIn,
  OFFER_TTL_MS,
  awaitsAnswer,
  FINISHED_TTL_SECONDS,
  GAME_GONE,
  NAME_TAKEN,
  REJOIN_GONE,
  SEAT_MOVED,
  IDLE_TTL_SECONDS,
  RESOURCES,
  supplyRate,
  PROGRESS_COST,
  CARD_NAMES,
  WIN_POINTS,
  YIELD,
  handSize,
  hasResources,
  hasPiece,
  piecesLeft,
  PIECE_LIMITS,
  pendingActionProblem,
  raidVictims,
  canBuildOutpost,
  canBuildLink,
  canPickUp,
  pickable,
  cornerOpen,
  emptyHand,
  tilePoint,
  type NumberLayout,
} from '../../shared/game.ts';
import { applyPatch } from '../../shared/patch.ts';
import { hiddenPoints, pointSources, type PointSources } from './scoreboard.ts';

const PLAYER_COLORS = ['#c8433b', '#286fbe', '#e98b25', '#9d7fc4'];
const PLAYER_COLOR_NAMES = ['Red', 'Blue', 'Orange', 'Lavender'];
const TERRAIN: Record<Terrain, { name: string; color: string }> = {
  clayHills: { name: 'Clay Hills', color: '#c98c5a' },
  timberlands: { name: 'Timberlands', color: '#587a49' },
  fiberMeadows: { name: 'Fiber Meadows', color: '#afd17b' },
  grainFields: { name: 'Grain Fields', color: '#e5c45d' },
  rockyHighlands: { name: 'Rocky Highlands', color: '#a6a8ac' },
  barrenLand: { name: 'Barren Land', color: '#cfb998' },
};
const RESOURCE_COLOR: Record<Resource, string> = {
  clay: TERRAIN.clayHills.color, timber: TERRAIN.timberlands.color, fiber: TERRAIN.fiberMeadows.color,
  grain: TERRAIN.grainFields.color, rock: TERRAIN.rockyHighlands.color,
};
const HEX = 44;

const app = document.getElementById('app')!;
/** The title in index.html, read once before any game renames the tab. */
const FRONT_TITLE = document.title;
// One theme picker, kept across redraws: in the page corner before a
// game starts, in the table's own cell during play.
const themePicker = document.querySelector<HTMLElement>('.theme-picker');
/**
 * A window too narrow for a left column (the stylesheet's three columns start
 * at 1100px). There the cards that are only read go above the game log.
 */
const noLeftColumn = matchMedia('(max-width: 1099px)');
const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
let view: GameView | null = null;
/** Number of the last update applied to `view`; null while waiting for a full view. */
let seq: number | null = null;
/** The server's clock minus ours, in milliseconds, so offers count down on the server's time. */
let clockOffset = 0;
const hashParams = new URLSearchParams(location.hash.slice(1));
let gameId = hashParams.get('g') ?? '';
/** From a rejoin link (`#g=<id>&r=<code>`) someone copied for this player while they were away. */
let rejoinCode = hashParams.get('r') ?? '';
/**
 * This tab keeps its seat to itself, in sessionStorage, so another tab in the
 * same browser can hold another seat. Set by the lobby's link for
 * another player (`&tab=new`), and kept across reloads by a mark in
 * sessionStorage, not in the address, so a copied address is a plain invite.
 */
let ownTab = false;
/** A rejoin link failed where the browser holds a seat: the page offers that seat instead. */
let rejoinRefused = false;
/** This page asked to open a new lobby from the finished game and hasn't heard back. */
let playAgainAsked = false;
/** Why the server wouldn't open one, for the banner. */
let playAgainRefused = '';
type Pick = { kind: 'tile' | 'corner' | 'link'; index: number };
let selected: Pick | null = null;
/** A piece placed or picked up by a click is on its way to the server: another click waits for the answer. */
let placementPending = false;
/** The moves that answer such a click. Another player's move, or an offer of this player's, doesn't. */
const PLACEMENTS = ['place', 'link', 'build', 'upgrade', 'pickup', 'end'];
let selectedCard: number | null = null;
let discoveryChoices: [Resource | '', Resource | ''] = ['', ''];
let drawnCardIndex: number | null = null;
const resourceGains: Partial<Record<Resource, { amount: number; expires: number }>> = {};
function trackResourceGains(previous: GameView | null, next: GameView): void {
  if (!previous || previous.id !== next.id || previous.you !== next.you) {
    for (const resource of RESOURCES) delete resourceGains[resource];
    return;
  }
  for (const resource of RESOURCES) {
    const amount = next.hand[resource] - previous.hand[resource];
    if (amount === 0) continue;
    const expires = Date.now() + 10000;
    const recent = resourceGains[resource];
    resourceGains[resource] = { amount: amount + (recent && recent.expires > Date.now() && Math.sign(recent.amount) === Math.sign(amount) ? recent.amount : 0), expires };
    window.setTimeout(() => {
      if (resourceGains[resource]?.expires !== expires) return;
      delete resourceGains[resource];
      const chip = app.querySelector(`[data-resource-gain="${resource}"]`);
      chip?.classList.remove('resource-received', 'resource-spent');
      chip?.querySelector('.resource-gain')?.remove();
    }, 10000);
  }
}
/** Pieces the other players have just placed, marked on the board for a few seconds. */
let recent: RecentPiece[] = [];
const expandedPanels = new Set<string>(['offer', 'played', 'log']);
let raidDestination: number | null = null;
let pendingRaid = false;
let notice = '';
/** When the offers' buttons last moved, so that another may be under the pointer. */
let offersMovedAt = 0;
/** Long enough to cover the second click of a double-click. */
const OFFERS_MOVED_MS = 500;
/**
 * Where the answer to this player's last placing click put down or took up a
 * piece, and when. For half a second a click there is the second click of a
 * double-click, and does nothing, so it can't undo the first.
 */
let moved: { spots: string[]; at: number } = { spots: [], at: 0 };
/** Cards just taken from you, or that you took, by a raid or Resource Seizure; kept until the turn moves on. */
let theftMessage = '';
/** What the next render puts in a side column for this player to see: a refusal, a theft, their next setup step, or a spot's panel. */
type News = '' | '.notice' | '.resource-loss' | '.setup-prompt' | '.trade-prompt' | '.selection-panel';
let news: News = '';
/** Set when the server comes back with fewer moves than we saw; kept until play moves past them. */
let lostMoves: { message: string; until: number } | null = null;
let fatal = '';
/** The game we were in has expired; how it had ended up, for the message ('unknown' after a reload, with no board to tell). */
let expired: 'idle' | 'finished' | 'unknown' | null = null;
/** Another tab or window has taken our seat (SEAT_MOVED); this page has stopped. */
let movedAway = false;
/** The server let our connection go because nobody had changed the game for a while (GAME_IDLE); this takes the seat back. */
let idleReturn: ConnectionIntent | null = null;
/** Display hints only: every submission requests admission regardless of these. */
let creatingPaused = false;
let joiningPaused = false;
const STATUS_POLL_MS = 30_000;
let statusTimer = 0;
let statusAskedAt = 0;
// Trade form drafts survive re-renders.
const draft = { give: emptyHand(), want: emptyHand(), discard: emptyHand(), seizure: 'clay' as Resource, supplyTrades: Object.fromEntries([2, 3, 4].map(rate => [rate, { give: 'clay', get: 'timber' }])) as Record<number, { give: Resource; get: Resource }> };

const esc = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const tokenKey = (id: string) => `hexagame:token:${id}`;
/** The highest move count seen for a game, kept across reloads. */
const movesKey = (id: string) => `hexagame:moves:${id}`;
/** localStorage, shared by the browser's tabs, or sessionStorage, this tab's own. Either may throw where storage is blocked. */
type Store = () => Storage;
const browserStore: Store = () => localStorage;
const tabStore: Store = () => sessionStorage;
const load = (key: string, store = browserStore) => {
  try {
    return store().getItem(key) ?? '';
  } catch {
    return '';
  }
};
const save = (key: string, value: string, store = browserStore) => {
  try {
    store().setItem(key, value);
  } catch {
    /* private mode: the seat just won't survive a reload */
  }
};
const forget = (key: string, store = browserStore) => {
  try {
    store().removeItem(key);
  } catch {
    /* private mode: nothing was kept */
  }
};
/** The kinds of Action Card whose description the player has closed. Kept in the browser, so it holds for later games too. */
const collapsedCardsKey = 'hexagame:collapsed-cards';
const collapsedCards = new Set(load(collapsedCardsKey).split(',').filter(Boolean));
/** This page's release, which the build wrote into index.html (shared/release.ts). */
const ownRelease = document.querySelector<HTMLMetaElement>('meta[name="hexagame-release"]')?.content ?? '';
/** The server release this tab last reloaded itself for, so it never does so twice for the same one. Kept by the tab. */
const reloadedForKey = 'hexagame:reloaded-for';
/** A create or join that was under way when the page reloaded itself for a new release, for the new page to carry on with. Kept by the tab. */
const resumeKey = 'hexagame:resume';
/** How long such a create or join is still worth carrying on with. A reload takes a second or two. */
const RESUME_MS = 60_000;
/** The server is on another release and reloading didn't bring it, or couldn't be tried: the page says so. */
let outdated = false;
/** Marks a tab that keeps its own seat, so a reload looks in sessionStorage. */
const tabKey = (id: string) => `hexagame:tab:${id}`;
/** The name of the player whose seat is saved, for offering that seat by name after a spent rejoin link. */
const nameKey = (id: string) => `hexagame:name:${id}`;
/**
 * The name the form suggests, the last one typed. It's kept where the seat
 * is, so a tab for another player neither suggests nor replaces the name of
 * the browser's player.
 */
const formNameKey = 'hexagame:name';
/** Where this page keeps its seat token. */
const seatStore = () => (ownTab ? tabStore : browserStore);
/**
 * One-time codes the lobby's button issued for tabs it opened, space-separated,
 * and not yet spent by the tab. Kept where every tab of the browser sees
 * them, so only the tab the button opened becomes a tab for another player.
 */
const newTabsKey = (id: string) => `hexagame:newtabs:${id}`;
/**
 * Set where the browser has opened a tab for another player in a game, or
 * taken another seat in it with a rejoin link. Its tabs in that
 * game then share the device, and each covers the table when it goes out of
 * view.
 */
const sharedKey = (id: string) => `hexagame:shared:${id}`;
/** Whether this tab shares its device with another player's tab. */
const sharesDevice = () => !!gameId && (ownTab || !!load(sharedKey(gameId)));
/**
 * The table is covered until this tab's player asks to see it again. Set as the tab goes out of view, and as a
 * shared tab loads.
 */
let covered = false;
/** Puts the table's parts back where they were scrolled when the cover went on. */
let coveredScroll: (() => void) | null = null;
/** What updates put in a side column for this player while the table was covered, brought into view once it is back. */
const coveredNews = new Set<News>();
/** The order those are brought into view in: the last wins a column they share, so a theft is last. */
const COVERED_NEWS_ORDER = ['.selection-panel', '.notice', '.trade-prompt', '.setup-prompt', '.resource-loss'] as const;
/** Whether the page shows the cover, and the markup it was last given, so an update that changes nothing on the cover leaves it there. */
let coverDrawn = false;
let drawnHtml = '';
if (gameId && hashParams.get('tab') === 'new') {
  // `tab=new&n=<code>` makes a tab for another player once: the tab the
  // button opened spends the code. Any other load of that address (a reload,
  // or the address pasted or sent anywhere else) is an ordinary invite.
  const code = hashParams.get('n') ?? '';
  const issued = load(newTabsKey(gameId)).split(' ').filter(Boolean);
  if (code && issued.includes(code)) {
    save(newTabsKey(gameId), issued.filter((c) => c !== code).join(' '));
    // A new tab may inherit its opener's sessionStorage, and with it a seat
    // that's already in use. A tab for another player starts with none.
    forget(tokenKey(gameId), tabStore);
    forget(nameKey(gameId), tabStore);
    forget(formNameKey, tabStore);
    save(tabKey(gameId), '1', tabStore);
    ownTab = true;
  }
  history.replaceState(null, '', `#g=${gameId}`);
}
if (gameId && load(tabKey(gameId), tabStore)) ownTab = true;
// A shared tab is covered as it loads too. It may load out of view, reloaded
// for a new release, or in view, when a browser that discarded it loads it
// again as someone switches to it. A page that turns out to need no cover
// drops it (dropUnneededCover).
if (sharesDevice()) covered = true;

function say(message: object): void {
  connection.send(message);
}

/**
 * Compares the game's move count with the highest we've seen. Lower means
 * the server restarted without the last few moves (they never reached its
 * disk); the board shown is the server's, so say what happened.
 */
function checkLostMoves(next: GameView): void {
  const moves = next.moves ?? 0;
  const seen = Math.max(Number(load(movesKey(next.id))) || 0, view?.id === next.id ? view.moves ?? 0 : 0);
  if (moves < seen) {
    const lost = seen - moves;
    lostMoves = {
      message: `The server restarted and lost the last ${lost === 1 ? 'move' : `${lost} moves`}. The board shows where play picks up again.`,
      until: Math.max(seen, lostMoves?.until ?? 0),
    };
  } else if (lostMoves && (view?.id !== next.id || moves >= lostMoves.until)) lostMoves = null;
  if (moves !== seen) save(movesKey(next.id), String(moves));
}

/** The step of setup this player is at, or '' when it isn't theirs to take. */
function setupStep(v: GameView | null): string {
  return v && v.phase === 'setup' && v.active === v.you ? `${v.id}/${v.setupStep}/${v.setupCorner}/${v.setupLink ?? null}` : '';
}

/**
 * Takes a new view from the server and settles the UI state that depends on it.
 * `answer` says whether it is the server's answer to this player's own move, or
 * may be: a whole view holds every move made so far.
 */
function receive(next: GameView, answer: boolean): void {
  if (placementPending && answer) {
    placementPending = false;
    moved = { spots: movedSpots(view, next), at: Date.now() };
  }
  const hadDiscard = !!view?.discards[view.you];
  const previousProgress = view && view.id === next.id ? view.progressCards.length : null;
  const warning = resourceWarning(view, next);
  const step = setupStep(next);
  news = warning ? '.resource-loss' : step && step !== setupStep(view) ? '.setup-prompt' : offerNews(view, next) ? '.trade-prompt' : '';
  if (warning) theftMessage = warning;
  else if (!view || view.id !== next.id || view.you !== next.you || view.active !== next.active) theftMessage = '';
  trackResourceGains(view, next);
  recent = recentPieces(recent, view, next, performance.now());
  checkLostMoves(next);
  if (offersMoved(view, next)) offersMovedAt = Date.now();
  view = next;
  normalizeSupplyDrafts(next);
  if (!next.mustRaid || next.active !== next.you) raidDestination = null;
  if (previousProgress !== null && next.progressCards.length > previousProgress) drawnCardIndex = next.progressCards.length - 1;
  if (!hadDiscard && next.discards[next.you]) draft.discard = emptyHand();
  if (!next.discards[next.you]) draft.discard = emptyHand();
  if (selectedCard !== null && (next.phase !== 'play' || next.active !== next.you || next.actionPlayed || next.progressCards[selectedCard]?.revealed)) selectedCard = null;
  notice = '';
  if (!next.mustRaid) pendingRaid = false;
}

const connection = new ConnectionClient({
  url: wsUrl,
  changed: render,
  interrupted: () => {
    seq = null; // rejoining brings a fresh full view
    placementPending = false;
    playAgainAsked = false;
    playAgainRefused = ''; // it may not hold by the time we're back
  },
  release: (serverRelease, intent) => {
    const action = releaseAction(ownRelease, serverRelease, load(reloadedForKey, tabStore));
    if (action === 'stale') outdated = true;
    if (action !== 'reload') return false;
    save(reloadedForKey, serverRelease as string, tabStore);
    // With nowhere to remember it, nothing would stop a second reload, and a third.
    if (load(reloadedForKey, tabStore) !== serverRelease) {
      outdated = true;
      return false;
    }
    // A saved seat brings the new page back to its game by itself. A create or
    // a join has only what was typed, so the new page is handed it.
    if (intent.kind !== 'return') save(resumeKey, JSON.stringify({ at: Date.now(), intent }), tabStore);
    location.reload();
    return true;
  },
  failed: (intent, error) => {
    notice = error.message;
    if (intent.kind === 'return') {
      // Only a 410 says the seat or link is gone; any other refusal leaves the
      // link standing, so it doesn't offer the browser's other seat.
      const gone = error instanceof QueueRequestError && error.status === 410;
      if (gone && 'token' in intent.message) {
        forget(tokenKey(intent.message.gameId), seatStore());
        forget(nameKey(intent.message.gameId), seatStore());
      }
      if (gone && 'rejoin' in intent.message) refuseRejoin();
      view = null;
      fatal = notice;
      notice = '';
    }
    render();
  },
  idle: (intent) => {
    idleReturn = intent;
    notice = '';
  },
  message: (message) => {
    if (typeof message.now === 'number') clockOffset = message.now - Date.now();
    if (message.type === 'joined') {
      clearTimeout(statusTimer);
      // Play again moved this connection to the lobby it opened. A tab with a
      // seat of its own keeps that one to itself too.
      playAgainAsked = false;
      playAgainRefused = '';
      if (ownTab && gameId && message.gameId !== gameId) save(tabKey(message.gameId), '1', tabStore);
      gameId = message.gameId;
      // A rejoin link sent the token this page held. The server keeps it only
      // when the link was for that seat; a new one means the link took
      // someone else's seat, which stays with this tab so the browser's own
      // seat is left alone.
      if (rejoinCode && !ownTab) {
        const held = load(tokenKey(gameId));
        if (held && held !== message.token) {
          ownTab = true;
          save(tabKey(gameId), '1', tabStore);
          // The browser's own seat is played in another tab on this device.
          save(sharedKey(gameId), '1');
        }
      }
      save(tokenKey(gameId), message.token, seatStore());
      // The rejoin code is spent: from here on the saved token brings this browser back.
      rejoinCode = '';
      history.replaceState(null, '', `#g=${gameId}`);
    } else if (message.type === 'state') {
      seq = message.seq;
      receive(message.state, true);
      rememberName(message.state);
    } else if (message.type === 'update') {
      if (seq === null) return; // a full view is on its way
      if (!view || message.seq !== seq + 1) {
        // We missed something: stop applying updates and fetch the whole view.
        seq = null;
        say({ action: 'sync' });
        return;
      }
      seq = message.seq;
      // In play the others' moves arrive all the time; only this player's own
      // placing move answers their click.
      const own = message.event?.player === view.you && PLACEMENTS.includes(message.event.action);
      receive(message.changes ? applyPatch(view, message.changes) : view, own);
    } else if (message.type === 'error') {
      pendingRaid = false;
      placementPending = false;
      if (message.message === GAME_GONE) {
        // A game we sat in (open now, or reclaimable after a reload) has expired;
        // otherwise this is a dead invite link.
        if (view) expired = view.phase === 'over' ? 'finished' : 'idle';
        else if (gameId && load(tokenKey(gameId), seatStore())) expired = 'unknown';
        if (gameId) {
          // Every seat this browser holds in the game is gone with it.
          for (const store of [browserStore, tabStore]) {
            forget(tokenKey(gameId), store);
            forget(nameKey(gameId), store);
          }
          forget(tabKey(gameId), tabStore);
          forget(newTabsKey(gameId));
          forget(sharedKey(gameId));
          forget(movesKey(gameId));
        }
        fatal = message.message;
        view = null;
        notice = '';
        lostMoves = null;
        connection.stop();
        render();
        return;
      }
      if (message.message === SEAT_MOVED) {
        // Another tab took this seat with our token. Stop here: reconnecting
        // would take it back, and the two tabs would trade it for ever.
        movedAway = true;
        view = null;
        notice = '';
        connection.stop();
        render();
        return;
      }
      if (playAgainAsked) {
        // The banner says why, beside the button.
        playAgainAsked = false;
        playAgainRefused = message.message;
        render();
        return;
      }
      if (message.message === REJOIN_GONE) refuseRejoin();
      // A taken name is put right on the join form; anything else before we have a game ends the attempt.
      if (!view && message.message !== NAME_TAKEN) fatal = message.message;
      else notice = message.message;
      // A create or join refused before we have a game (a dead link, a full
      // lobby): don't hold a connection open for nothing.
      if (!view) {
        connection.stop();
        void refreshStatus();
      }
    }
    // Another player's click opened the lobby just before ours: join theirs.
    if (playAgainAsked && view?.phase === 'over' && view.nextGame) return joinNextGame();
    if (message.type === 'error') news = '.notice';
    render();
  },
});

// A page in the back-forward cache may return, so it keeps its attempt.
window.addEventListener('pagehide', (event) => {
  if (!event.persisted) connection.stop(true);
});

/** Where we are in line, for the page. */
function lineText(): string {
  const line = connection.line;
  if (!line?.position) return '';
  const place = `You’re number ${line.position} in line`;
  const goal = line.kind === 'return' ? 'to get back into your game' : line.kind === 'join' ? 'to join this game' : 'to start a game';
  const every = line.checkAgainMs >= LINE_CHECK_FAR_MS ? 'about once a minute' : `about every ${Math.round(line.checkAgainMs / 1000)} seconds`;
  return `${place} ${goal}. You’ll get in automatically. Keep this page open. Your place in line updates ${every}.`;
}

/** What to tell someone who was turned away, if they were. */
function turnedAwayText(): string {
  if (connection.refusal === 'full') return 'The server is full right now.';
  if (connection.refusal === 'address') return 'There are too many connections from your network right now.';
  return '';
}

/**
 * How this page gets back into its game without a name: a rejoin link, which
 * names the seat to take, or else the seat token saved for this page. A rejoin
 * link also carries the token this page holds, if any, so the server can tell
 * whether the link is for that seat and keep its token.
 */
function returnIntent(): ConnectionIntent | null {
  if (!gameId) return null;
  const token = load(tokenKey(gameId), seatStore());
  if (rejoinCode) return { kind: 'return', message: { action: 'join', gameId, rejoin: rejoinCode, ...(token ? { held: token } : {}) } };
  if (token) return { kind: 'return', message: { action: 'join', gameId, token } };
  return null;
}

/**
 * The create or join this tab was making when it reloaded itself for a new
 * release, if that was just now and it still fits this page: a join is for
 * the game in the address. It is used once.
 */
function resumeIntent(): ConnectionIntent | null {
  const saved = load(resumeKey, tabStore);
  forget(resumeKey, tabStore);
  if (!saved) return null;
  try {
    const { at, intent } = JSON.parse(saved);
    const message = intent?.message;
    if (typeof at !== 'number' || Math.abs(Date.now() - at) > RESUME_MS || typeof message?.name !== 'string') return null;
    if (intent.kind === 'create' && !gameId) return { kind: 'create', message: { action: 'create', name: message.name } };
    if (intent.kind === 'join' && gameId && message.gameId === gameId) return { kind: 'join', message: { action: 'join', gameId, name: message.name } };
  } catch {
    /* not ours, or cut short: there is nothing to carry on with */
  }
  return null;
}

/**
 * A rejoin link didn't work. The page doesn't fall back to a seat this browser
 * holds on its own, since another tab may be playing in it, but it offers it.
 */
function refuseRejoin(): void {
  rejoinCode = '';
  rejoinRefused = true;
}

/**
 * Leaves the finished game for the lobby a player opened from it, and joins
 * that like an invite, through the line, under the name this player had. If the name is taken there, the join form asks for
 * another. A seat this browser already holds there is returned to instead.
 */
function joinNextGame(): void {
  const next = view?.phase === 'over' ? view.nextGame : undefined;
  if (!view || !next) return;
  const name = view.players[view.you].name;
  const { nextToken } = view;
  connection.stop();
  playAgainAsked = false;
  playAgainRefused = '';
  // A tab with a seat of its own keeps its seat in the lobby to itself too.
  if (ownTab) save(tabKey(next.id), '1', tabStore);
  // A browser that shares its device here shares it there, so the tab with
  // its own seat still covers.
  if (sharesDevice()) save(sharedKey(next.id), '1');
  // This player opened the lobby, but the page never heard the answer that
  // gave it the seat's token there: the finished game's view had it kept.
  if (nextToken && !load(tokenKey(next.id), seatStore())) save(tokenKey(next.id), nextToken, seatStore());
  save(formNameKey, name, seatStore());
  gameId = next.id;
  rejoinCode = '';
  view = null;
  seq = null;
  selected = null;
  notice = '';
  lostMoves = null;
  history.replaceState(null, '', `#g=${gameId}`);
  connection.start(returnIntent() ?? { kind: 'join', message: { action: 'join', gameId, name } });
  render();
}

/** Saves the seat's player's name, for offering the seat by name after a spent rejoin link. */
function rememberName(next: GameView): void {
  const name = next.players[next.you].name;
  if (load(nameKey(next.id), seatStore()) !== name) save(nameKey(next.id), name, seatStore());
}

/** The game's invite link. */
const inviteLink = () => `${location.origin}${location.pathname}#g=${gameId}`;

/** A link that brings an away player back to their seat from any browser. */
const rejoinLink = (code: string) => `${inviteLink()}&r=${encodeURIComponent(code)}`;

/** Rejoin codes whose links the browser wouldn't copy, shown in a box to copy by hand instead. */
const shownRejoins = new Set<string>();

/** Beside an away player: a button that copies the link that brings them back. `label` is shorter in the list of players, where a row is one line. */
function rejoinButton(p: GameView['players'][number], i: number, you: number, label = 'Copy rejoin link'): string {
  if (p.connected || !p.rejoin || i === you) return '';
  const about = `Send this link to ${esc(p.name)}. It returns them to their seat from any browser.`;
  if (shownRejoins.has(p.rejoin)) return `<input class="link rejoin-link" readonly data-rejoin="${i}" value="${esc(rejoinLink(p.rejoin))}" aria-label="Rejoin link for ${esc(p.name)}" title="${about}">`;
  return `<button class="rejoin-link" data-act="copyRejoin" data-player="${i}" title="${about}">${label}</button>`;
}

/** Copies a link and says so on the button. Where the browser won't, `refused` shows it to copy by hand. */
function copyLink(button: HTMLButtonElement, link: string, refused: () => void): void {
  if (!navigator.clipboard) return refused();
  navigator.clipboard.writeText(link).then(() => { button.textContent = 'Copied'; }, refused);
}

/** Selects the text of a link box, ready to copy. */
function selectLink(input: HTMLInputElement | null): void {
  input?.focus();
  input?.select();
}

/** Whether the page is showing the name form (the landing page or an invite link), which is what /status is for. */
function showingNameForm(): boolean {
  return !view && !fatal && !returnIntent();
}

/** Asks the server what it is pausing, for the name form. */
async function refreshStatus(): Promise<void> {
  try {
    // An invite link asks about its own game, so that a server made of several
    // processes answers for the one that holds it.
    const response = await fetch(gameId ? `/status?game=${encodeURIComponent(gameId)}` : '/status', { cache: 'no-store' });
    if (!response.ok) return;
    const { creating, joining } = await response.json();
    if (creatingPaused === !creating && joiningPaused === !joining) return;
    creatingPaused = !creating;
    joiningPaused = !joining;
    render();
  } catch {
    // Unreachable: offer the form anyway, and the socket's retries will show it.
  }
}

/** Keeps the name form's view of /status current, so Create or Join comes back on its own. */
function pollStatus(): void {
  clearTimeout(statusTimer);
  if (!showingNameForm()) return;
  // Coming back to the tab asks again, but not if we just did.
  if (document.visibilityState === 'visible' && Date.now() - statusAskedAt > 5000) {
    statusAskedAt = Date.now();
    void refreshStatus();
  }
  statusTimer = window.setTimeout(pollStatus, STATUS_POLL_MS * (0.75 + Math.random() / 2));
}
/**
 * In view, a cover with nothing to hide comes off: on the lobby or the join
 * form, so a table that follows them comes in front of its player. "Rejoining
 * your game…" keeps it, since the table may be next.
 */
function dropUnneededCover(): void {
  if (covered && document.visibilityState === 'visible' && (view ? view.phase === 'lobby' : !returnIntent())) covered = false;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    // Covered as the tab goes out of view, not as it comes back, so the
    // player's hand never shows for an instant to whoever holds the device
    // next.
    if (!covered && sharesDevice()) {
      coveredScroll = keepScroll();
      covered = true;
      render();
    }
    return;
  }
  dropUnneededCover();
  pollStatus();
  // Our turn may have come while the tab was hidden and its timers slowed.
  connection.checkQueue();
});

// ------------------------------------------------------------- rendering ---

/**
 * Lattice coordinates (see shared/game.ts) to SVG units. The lattice lays tiles out flat-top in
 * columns; this turns it a quarter turn so they show pointy-top in rows of 3-4-5-4-3.
 */
function px(x: number, y: number): [number, number] {
  return [-((HEX * Math.sqrt(3)) / 2) * y, (HEX / 2) * x];
}

function hexPoints(tile: Tile, size: number): string {
  const [cx, cy] = px(...tilePoint(tile));
  return Array.from({ length: 6 }, (_, i) => {
    const a = (Math.PI / 3) * i + Math.PI / 6;
    return `${(cx + size * Math.cos(a)).toFixed(1)},${(cy + size * Math.sin(a)).toFixed(1)}`;
  }).join(' ');
}

interface Move {
  action: string;
  label: string;
  cost?: Partial<Hand>;
  affordable: boolean;
}

/** What the viewing player could do with a board element right now, if anything. */
function moveFor(v: GameView, pick: Pick): Move | null {
  if (v.active !== v.you) return null;
  const can = (cost: Partial<Hand>) => hasResources(v.hand, cost);
  const { kind, index } = pick;
  if (v.phase === 'setup') {
    if (v.setupCorner === null) return kind === 'corner' && cornerOpen(v, index)
      ? { action: 'place', label: 'Place starting Outpost here', affordable: true } : null;
    // Both pieces are down: nothing more to place until the turn ends.
    if (typeof v.setupLink === 'number') return null;
    const l = kind === 'link' ? v.links[index] : null;
    return l && l.owner === null && (l.a === v.setupCorner || l.b === v.setupCorner)
      ? { action: 'link', label: 'Place starting Path here', affordable: true } : null;
  }
  if (v.phase !== 'play' || v.discards.some(Boolean)) return null;
  if (v.mustRaid) return kind === 'tile' && v.raider !== index
    ? { action: 'raider', label: 'Move Raider and resolve theft', affordable: true } : null;
  if (!v.rolled && !v.freePaths) return null;
  if (kind === 'link' && canBuildLink(v, index, v.you) && hasPiece(v, v.you, 'path')) {
    return { action: 'link', label: v.freePaths ? 'Build free Path' : 'Build Path', cost: v.freePaths ? undefined : PATH_COST, affordable: !!v.freePaths || can(PATH_COST) };
  }
  if (v.freePaths) return null;
  if (kind === 'corner') {
    const corner = v.corners[index];
    if (canBuildOutpost(v, index, v.you) && hasPiece(v, v.you, 'outpost')) {
      return { action: 'build', label: 'Build Outpost', cost: OUTPOST_COST, affordable: can(OUTPOST_COST) };
    }
    if (corner.owner === v.you && !corner.town && hasPiece(v, v.you, 'town')) {
      return { action: 'upgrade', label: 'Upgrade to Town', cost: TOWN_COST, affordable: can(TOWN_COST) };
    }
  }
  return null;
}

/** Whether the viewing player can pick this piece up again. */
function canTakeBack(v: GameView, { kind, index }: Pick): boolean {
  return v.active === v.you && kind !== 'tile' && canPickUp(v, v.you, kind, index);
}

/**
 * Whether a click on this spot or piece does anything: places or builds a piece the
 * player can pay for, picks up one placed this turn or opens its panel, or chooses
 * the Raider's tile. Only these show a hand under the pointer; a click on anything
 * else only lets go of the spot selected.
 */
function clickable(v: GameView, pick: Pick): boolean {
  if (moveFor(v, pick)?.affordable) return true;
  if (pick.kind === 'tile' || v.active !== v.you) return false;
  return v.phase === 'setup' ? canTakeBack(v, pick) : v.phase === 'play' && pickable(v, pick.kind, pick.index);
}

/**
 * Whether a click on a piece placed this turn opens its panel, where a click on
 * one otherwise picks it up: an Outpost the player could also pay to make a
 * Town, so they choose which, or a piece one placed since depends on, so the
 * panel says why it can't be picked up yet.
 */
function asksFirst(v: GameView, pick: Pick): boolean {
  if (v.phase !== 'play' || v.active !== v.you || pick.kind === 'tile' || !pickable(v, pick.kind, pick.index)) return false;
  return !canTakeBack(v, pick) || !!moveFor(v, pick)?.affordable;
}

function pickUpLabel(v: GameView, { kind, index }: Pick): string {
  if (kind === 'link') return 'Pick up Path';
  return v.corners[index].town ? 'Turn back into an Outpost' : 'Pick up Outpost';
}

/**
 * A step that has instructions or controls of its own, in the side column:
 * placing starting pieces, discarding, moving the Raider. Its heading names
 * the step as the turn panel does. It has one of three looks. 'plain' only
 * reports. 'yours' is this player's step of their own turn, outlined like
 * their turn panel. 'blocking' is a step that stops the game for everyone
 * until this player takes it, filled in the warning color. The last two say
 * why the player's last action was refused, and one with an `id` takes the
 * focus.
 */
function prompt(kind: 'setup' | 'discard' | 'raider', heading: string, body: string, look: 'plain' | 'yours' | 'blocking', id = ''): string {
  const needsYou = look !== 'plain';
  return `<section ${id ? `id="${id}" tabindex="-1"` : needsYou ? '' : 'role="status"'} class="prompt ${kind}-prompt${needsYou ? ' needs-you' : ''}${look === 'blocking' ? ' blocking' : ''}" aria-labelledby="${kind}-heading">
    <h2 id="${kind}-heading">${heading}</h2>${body}${needsYou && notice ? `<div class="notice">${esc(notice)}</div>` : ''}</section>`;
}

/** Whether a prompt is waiting for this player. It then shows the notice, beside the action it is about. */
function promptNeedsYou(v: GameView): boolean {
  const mine = v.active === v.you;
  return v.phase === 'setup' ? mine : v.phase === 'play' && (!!v.discards[v.you] || (v.mustRaid && mine && !v.discards.some(Boolean)));
}

/** The step of a setup turn, as the turn panel and the setup prompt name it. */
function setupStepName(v: GameView): string {
  const mine = v.active === v.you;
  if (typeof v.setupLink === 'number') return mine ? 'End your turn' : 'About to end turn';
  if (v.setupCorner !== null) return mine ? 'Place a Path' : 'Placing a Path';
  return mine ? 'Place an Outpost' : 'Placing an Outpost';
}

/** How to place the starting pieces, or which round of setup the others are in. */
function setupPrompt(v: GameView): string {
  if (v.phase !== 'setup') return '';
  const round = v.setupStep < v.players.length ? 1 : 2;
  if (v.active !== v.you) {
    return prompt('setup', `Setup · round ${round} of 2`, `<p>${round === 1
      ? 'Each player places an Outpost and a Path beside it. Round 2 goes in reverse order.'
      : 'Reverse order. An Outpost placed in this round gives its player a card from each tile beside it.'}</p>`, 'plain');
  }
  const how = typeof v.setupLink === 'number'
    ? 'Happy with both? Press End turn. To move a piece, click it on the board; picking up the Outpost takes its Path too.'
    : v.setupCorner !== null
      ? 'Click a highlighted edge beside your new Outpost. To move the Outpost, click it to pick it up.'
      : `Click a highlighted corner on the board. ${round === 1 ? 'Both starting pieces are free, and you can move them until you end your turn.' : 'You get a card from each tile beside it.'}`;
  return prompt('setup', setupStepName(v), `<p>${how}</p><p class="prompt-note">Setup · round ${round} of 2${round === 2 ? ' · reverse order' : ''}</p>${placementPending ? '<p role="status">Sending your move…</p>' : ''}`, 'yours');
}

function classes(v: GameView, pick: Pick, base: string): string {
  const move = moveFor(v, pick);
  const chosen = selected?.kind === pick.kind && selected.index === pick.index;
  return [base, move?.affordable ? 'hint' : '', clickable(v, pick) ? 'clickable' : '', canTakeBack(v, pick) ? 'takeback' : '', chosen ? 'selected' : ''].filter(Boolean).join(' ');
}

/**
 * What goes under a piece: its own shape again, which the style sheet draws wider. A selected
 * piece gets a dark line round it. One its player can still pick up
 * gets the line and a shadow. Every other piece gets a fainter shadow,
 * closer in.
 */
function underPiece(pieceClasses: string, shape: (attributes: string) => string): string {
  const names = pieceClasses.split(' ');
  const pickUp = names.includes('takeback');
  return shape(pickUp ? 'class="piece-shadow"' : 'class="piece-shadow settled"') + (pickUp || names.includes('selected') ? shape('class="piece-keyline"') : '');
}

function boardSvg(v: GameView, label = 'Game board'): string {
  const parts: string[] = [];
  // Fit the board and all Trading Post labels, leaving a small safe margin.
  const bounds = v.corners.map(c => px(c.x, c.y));
  // The number on the dice in the turn panel, marked on its tiles while the dice show it.
  const rolledNumber = v.phase === 'play' && v.rolled ? v.rolled[0] + v.rolled[1] : null;
  // The Raider's labels go over the marks around pieces just placed, which would hide them.
  const raiderLabels: string[] = [];

  v.tiles.forEach((tile, i) => {
    const [cx, cy] = px(...tilePoint(tile));
    parts.push(`<g class="${classes(v, { kind: 'tile', index: i }, 'tile land')}" data-tile="${i}">`);
    parts.push(`<polygon points="${hexPoints(tile, HEX - 1)}" fill="${TERRAIN[tile.terrain].color}"/>`);
    if (tile.die !== null) {
      const probability = 6 - Math.abs(7 - tile.die);
      const frequent = tile.die === 6 || tile.die === 8;
      const rolled = tile.die === rolledNumber;
      const label = `${tile.die}: ${probability} chances in 36${rolled ? ', rolled this turn' : ''}`;
      // One small hexagon for each chance in 36, pointing up like the tiles.
      const hexes = Array.from({ length: probability }, (_, n) => {
        const hx = cx + (n - (probability - 1) / 2) * 4.3, hy = cy + 9;
        const points = Array.from({ length: 6 }, (_, k) => {
          const a = (Math.PI / 3) * k + Math.PI / 6;
          return `${(hx + 1.7 * Math.cos(a)).toFixed(2)},${(hy + 1.7 * Math.sin(a)).toFixed(2)}`;
        }).join(' ');
        return `<polygon points="${points}"/>`;
      }).join('');
      parts.push(
        `<g class="production-token${frequent ? ' frequent' : ''}${rolled ? ' rolled' : ''}" role="img" aria-label="${label}">` +
          `<title>${label}</title>` +
          `<rect class="die" x="${cx - 14}" y="${cy - 15}" width="28" height="30" rx="6"/>` +
          `<text class="die-text" x="${cx}" y="${cy + 2}">${tile.die}</text>` +
          `<g class="probability-hexes">${hexes}</g></g>`,
      );
    }
    if (v.mustRaid && raidDestination === i) {
      parts.push(`<g class="raider-preview"><polygon points="${hexPoints(tile, HEX - 5)}"/></g>`);
      raiderLabels.push(`<g class="raider-preview"><text x="${cx}" y="${cy + 27}">Raider preview</text></g>`);
    }
    if (v.raider === i) {
      parts.push(`<polygon class="raider" points="${hexPoints(tile, HEX - 1)}"/>`);
      raiderLabels.push(`<text class="raider-text" x="${cx}" y="${cy + 28}">Raider</text>`);
    }
    parts.push('</g>');
  });

  // Corners whose Paths need the room: a wide corner target would cover their visible ends.
  const crowded = new Set<number>(), roadEnds = new Set<number>();

  // Marks around the pieces just placed go over the
  // tiles and under every piece and target. Each is the piece's own shape drawn wider, three
  // times: a pulse that spreads as it lands, a dark edge, and a gold outline. All of one layer
  // is drawn before the next, so the marks of an Outpost and its Path join into one.
  // Each redraw picks the animations up where they were, on a clock that can't be set back.
  const now = performance.now();
  const halos = new Map(recent.filter(r => now - r.placedAt < RECENT_MS).map(r => [`${r.kind} ${r.index}`, r.placedAt - now]));
  const underPieces = parts.length;
  const haloLayers: Record<'ripple' | 'edge' | 'glow', string[]> = { ripple: [], edge: [], glow: [] };
  const halo = (key: string, shape: (attributes: string) => string) => {
    const since = halos.get(key);
    if (since === undefined) return;
    const fade = `style="animation-duration:${RECENT_FADE_MS}ms;animation-delay:${since + RECENT_MS - RECENT_FADE_MS}ms"`;
    haloLayers.ripple.push(shape(`class="recent-ripple" style="animation-delay:${since}ms"`));
    haloLayers.edge.push(shape(`class="recent-edge" ${fade}`));
    haloLayers.glow.push(shape(`class="recent-glow" ${fade}`));
  };

  // Keep visible Paths clear of junctions without shrinking their hit areas.
  v.links.forEach((link, i) => {
    if (moveFor(v, { kind: 'link', index: i })) crowded.add(link.a).add(link.b);
    if (link.owner !== null) roadEnds.add(link.a).add(link.b);
    const [x1, y1] = px(v.corners[link.a].x, v.corners[link.a].y);
    const [x2, y2] = px(v.corners[link.b].x, v.corners[link.b].y);
    const length = Math.hypot(x2 - x1, y2 - y1);
    // Allow for each building's silhouette, its border, and the rounded road cap. A free
    // corner an Outpost can go on shows a dot, which the Path or its mark stops short of.
    const clearance = (index: number) => {
      const corner = v.corners[index];
      if (corner.owner !== null) return corner.town ? 21 : 18;
      return moveFor(v, { kind: 'corner', index }) ? 13 : 7;
    };
    const startInset = clearance(link.a);
    const endInset = clearance(link.b);
    const ux = (x2 - x1) / length, uy = (y2 - y1) / length;
    const line = `x1="${(x1 + ux * startInset).toFixed(1)}" y1="${(y1 + uy * startInset).toFixed(1)}" x2="${(x2 - ux * endInset).toFixed(1)}" y2="${(y2 - uy * endInset).toFixed(1)}"`;
    // A hit area up to 32 units wide makes edges easy to click. It tapers to a point at each
    // junction along the bisector with the neighbouring edges, so no two edges' areas overlap
    // and a click always goes to the nearest edge. Corners render above it.
    const taper = 16 / Math.sqrt(3);
    const nx = -uy * 16, ny = ux * 16;
    const ax = x1 + ux * taper, ay = y1 + uy * taper, bx = x2 - ux * taper, by = y2 - uy * taper;
    const hitPoints = [[x1, y1], [ax + nx, ay + ny], [bx + nx, by + ny], [x2, y2], [bx - nx, by - ny], [ax - nx, ay - ny]]
      .map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const owned = link.owner !== null;
    halo(`link ${i}`, attributes => `<line ${attributes} ${line}/>`);
    const linkClasses = classes(v, { kind: 'link', index: i }, owned ? 'link owned' : 'link');
    parts.push(
      `<g class="${linkClasses}" data-link="${i}">` +
        `<polygon class="edge-hit" points="${hitPoints}"/>` +
        (owned ? `${underPiece(linkClasses, attributes => `<line ${attributes} ${line}/>`)}<line class="road-edge" ${line}/><line class="road" ${line} stroke="${PLAYER_COLORS[v.players[link.owner!].color]}"/>` : `<line class="placement-outline" ${line}/><line class="mark" ${line}/>`) +
        '</g>',
    );
  });

  // Each post connects to its two eligible intersections, behind the pieces.
  v.posts.forEach(post => {
    const a = v.corners[post.corners[0]], b = v.corners[post.corners[1]];
    const [ax, ay] = px(a.x, a.y), [bx, by] = px(b.x, b.y);
    const cx = (ax + bx) / 2, cy = (ay + by) / 2;
    // Push the badge straight out from the coast edge (not radially from the board centre),
    // so it sits between its two corners and both connectors show as a V.
    const edge = Math.hypot(bx - ax, by - ay);
    let nx = (ay - by) / edge, ny = (bx - ax) / edge;
    if (nx * cx + ny * cy < 0) { nx = -nx; ny = -ny; }
    const x = cx + nx * 46, y = cy + ny * 46;
    bounds.push([x - 33, y - 10], [x + 33, y + 10]);
    const label = post.resource ? `2:1 ${post.resource}` : '3:1 any';
    parts.push(`<g class="post">`);
    for (const corner of [a, b]) {
      const [tx, ty] = px(corner.x, corner.y);
      parts.push(`<line class="post-connector" x1="${tx}" y1="${ty}" x2="${x}" y2="${y}"/>`);
    }
    parts.push(`<rect class="post-badge" x="${x - 33}" y="${y - 10}" width="66" height="20" rx="6"/><text x="${x}" y="${y + 3.5}" text-anchor="middle">${label}</text></g>`);
  });

  // Corners last, so Outposts sit on top of Paths.
  v.corners.forEach((corner, i) => {
    const [cx, cy] = px(corner.x, corner.y);
    const x = cx.toFixed(1);
    const y = cy.toFixed(1);
    const silhouette = corner.town
      ? `M${cx - 11},${cy + 9} v-11 l11,-9 l11,9 v11 z`
      : `M${cx - 9},${cy + 7} l9,-15 l9,15 z`;
    if (corner.owner !== null) halo(`corner ${i}`, attributes => `<path ${attributes} d="${silhouette}"/>`);
    const cornerClasses = classes(v, { kind: 'corner', index: i }, corner.owner === null ? 'corner' : 'corner owned');
    parts.push(`<g class="${cornerClasses}" data-corner="${i}">`);
    const post = v.posts.find(post => post.corners.includes(i));
    if (post) {
      parts.push(`<title>Trading Post: ${post.resource ? `2 ${post.resource}` : '3 of any one resource'} for 1 other resource. Build an Outpost or Town here to use it.</title>`);
    }
    // A free corner is a generous target unless a Path beside it is what the player is
    // after: then it shrinks to its own dot, which ends just short of where the Path's line begins.
    const tight = corner.owner === null &&
      (crowded.has(i) || roadEnds.has(i) && !moveFor(v, { kind: 'corner', index: i }));
    parts.push(`<circle class="hit" cx="${x}" cy="${y}" r="${tight ? 6 : 17}"/>`);
    if (corner.owner === null) {
      parts.push(`<circle class="mark" cx="${x}" cy="${y}" r="5"/>`);
    } else {
      const color = PLAYER_COLORS[v.players[corner.owner].color];
      parts.push(`${underPiece(cornerClasses, attributes => `<path ${attributes} d="${silhouette}"/>`)}<path class="piece" fill="${color}" d="${silhouette}"/>`);
    }
    parts.push('</g>');
  });

  parts.splice(underPieces, 0, ...haloLayers.ripple, ...haloLayers.edge, ...haloLayers.glow, ...raiderLabels);

  const left = Math.min(...bounds.map(([x]) => x)) - 14;
  const top = Math.min(...bounds.map(([, y]) => y)) - 14;
  const width = Math.max(...bounds.map(([x]) => x)) + 14 - left;
  const height = Math.max(...bounds.map(([, y]) => y)) + 14 - top;
  // Blurs a settled piece's shadow. The region is the whole board, in
  // board units: one sized to each shape would have no width under an upright Path and draw nothing.
  const blur = `<defs><filter id="settled-shadow" filterUnits="userSpaceOnUse" x="${left}" y="${top}" width="${width}" height="${height}"><feGaussianBlur stdDeviation="1.2"/></filter></defs>`;
  return `<svg class="board" viewBox="${left} ${top} ${width} ${height}" role="img" aria-label="${label}">${blur}${parts.join('')}</svg>`;
}

function discardProgress(v: GameView): { text: string; valid: boolean } {
  const required = v.discards[v.you];
  const selected = handSize(draft.discard);
  const valid = selected === required && RESOURCES.every(r => draft.discard[r] <= v.hand[r]);
  const remaining = required - selected;
  return { valid, text: `${selected} of ${required} selected · ${remaining > 0 ? `Choose ${remaining} more` : remaining < 0 ? `Remove ${-remaining}` : 'Ready to discard'}` };
}

function discardLimit(v: GameView, resource: Resource): number {
  const otherSelected = handSize(draft.discard) - draft.discard[resource];
  return Math.max(0, Math.min(v.hand[resource], v.discards[v.you] - otherSelected));
}

function discardPrompt(v: GameView): string {
  if (v.phase !== 'play' || !v.discards.some(Boolean)) return '';
  const required = v.discards[v.you];
  if (!required) {
    const names = v.players.filter((_, i) => v.discards[i]).map(p => esc(p.name));
    return prompt('discard', 'Waiting for discards', `<p><strong>${andList(names)}</strong> must discard before the Raider moves.</p>`, 'plain');
  }
  const progress = discardProgress(v);
  return prompt('discard', `Discard ${required} cards`, `<p role="alert">A 7 was rolled. Return ${required} cards to the supply.</p>
    <div class="qtys">${RESOURCES.map(r => `<label class="qty" style="--c:${RESOURCE_COLOR[r]}"><span class="discard-resource">${r}</span><span>${v.hand[r]} held</span><select aria-label="${r} to discard" data-draft="discard" data-resource="${r}" ${discardLimit(v, r) === 0 ? 'disabled' : ''}>${Array.from({ length: discardLimit(v, r) + 1 }, (_, n) => `<option value="${n}" ${n === draft.discard[r] ? 'selected' : ''}>${n}</option>`).join('')}</select></label>`).join('')}</div>
    <p id="discard-progress" role="status" aria-live="polite">${progress.text}</p>
    <div class="prompt-actions"><button class="primary" data-act="discard" ${progress.valid ? '' : 'disabled'}>Discard ${required} cards</button></div>`, 'blocking', 'required-discard');
}

/** Where the Raider goes and whom it steals from. While another player moves it, the turn panel says so. */
function raiderPrompt(v: GameView): string {
  if (v.phase !== 'play' || !v.mustRaid || v.discards.some(Boolean) || v.active !== v.you) return '';
  const tile = raidDestination;
  const destination = tile === null ? null : v.tiles[tile];
  if (tile === null || !destination) {
    return prompt('raider', 'Move the Raider', '<p role="alert">Click a tile on the board to move the Raider there. That tile produces nothing while the Raider is on it.</p>', 'blocking', 'required-raider');
  }
  const victims = raidVictims(v, tile, v.you);
  const cards = (n: number) => `${n} card${n === 1 ? '' : 's'}`;
  return prompt('raider', 'Move the Raider', `<div class="raider-confirmation" role="alertdialog" aria-label="Confirm Raider move" tabindex="-1">
    <p><strong>To ${TERRAIN[destination.terrain].name}${destination.die === null ? '' : ` · ${destination.die}`}</strong></p>
    ${victims.length
      ? `<label>Steal a random card from<select id="victim">${victims.map(p => `<option value="${p}">${esc(v.players[p].name)} (${cards(v.players[p].cards)})</option>`).join('')}</select></label>`
      : '<p>No other player has an Outpost or Town beside this tile, so no card is stolen.</p>'}
    <div class="prompt-actions"><button class="primary" data-act="confirmRaid" ${pendingRaid ? 'disabled' : ''}>${pendingRaid ? 'Moving…' : victims.length ? 'Move and steal' : 'Move the Raider'}</button><button data-act="cancelRaid" ${pendingRaid ? 'disabled' : ''}>Cancel</button></div>
    <p class="prompt-note">Nothing moves until you press the button. Click another tile to choose it instead.</p></div>`, 'blocking', 'required-raider');
}

/**
 * A bar that drains over an offer's 60 seconds. Its animation runs the
 * whole lifetime of the offer, started part-way through, so re-rendering
 * never resets it.
 */
function offerTimer(offer: Offer): string {
  if (offer.expiresAt === undefined) return '';
  const left = Math.max(0, offer.expiresAt - (Date.now() + clockOffset));
  return `<span class="offer-timer" title="Closes in ${Math.ceil(left / 1000)} s" style="animation-duration:${OFFER_TTL_MS}ms;animation-delay:${left - OFFER_TTL_MS}ms"></span>`;
}

/** Names joined as a sentence says them: "Ada", "Ada and Bo", "Ada, Bo and Cy". */
function andList(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
}

/** One offer and what the player can do about it. */
function offerItem(v: GameView, offer: Offer): string {
  const name = (i: number) => esc(v.players[i].name);
  const own = offer.from === v.you;
  const open = tradingOpen(v);
  const disabled = (can: boolean) => (open && can ? '' : 'disabled');
  const timer = offerTimer(offer);
  const terms = `<p class="offer-terms">${own ? 'You offer' : `<b>${name(offer.from)}</b> offers`} ${resourceMarks(offer.give, ',')} for ${resourceMarks(offer.want, ',')}</p>`;
  const reject = (label: string) => `<button data-act="reject" data-offer="${offer.id}" ${disabled(true)}>${label}</button>`;
  // Who lacks the cards, in red just above the buttons.
  const shortfalls = offerShortfalls(v, offer).map(note => `<p class="offer-note shortfall">${esc(note)}</p>`).join('');
  let rest = '';
  if (own && offer.from === v.turn) {
    const canGive = hasResources(v.hand, offer.give);
    rest = `<ul class="offer-answers">${v.players.map((p, i) => {
      if (i === v.you) return '';
      const accepted = offer.accepted?.includes(i);
      const answer = accepted ? 'Accepted' : offer.rejected?.includes(i) ? 'Rejected' : 'Waiting…';
      return `<li class="${accepted ? 'accepted' : ''}"><span><b>${name(i)}</b> <small>${answer}</small></span>` +
        (accepted ? `<button class="primary" data-act="trade" data-offer="${offer.id}" data-player="${i}" ${disabled(canGive && p.cards >= handSize(offer.want))}>Trade with ${name(i)}</button>` : '') + '</li>';
    }).join('')}</ul>` +
      shortfalls +
      `<div class="offer-actions"><button data-act="cancelOffer" ${disabled(true)}>${offer.accepted ? 'Reject all' : 'Withdraw'}</button></div>`;
  } else if (own) {
    rest = `<p class="offer-note">Waiting for ${name(v.turn)}.</p>${shortfalls}<div class="offer-actions"><button data-act="cancelOffer" ${disabled(true)}>Withdraw</button></div>`;
  } else if (awaitsAnswer(v, offer, v.you)) {
    const canPay = hasResources(v.hand, offer.want);
    // Accepting the active player's offer is an answer; the active player accepting one makes the trade.
    const canGive = v.active !== v.you || v.players[offer.from].cards >= handSize(offer.give);
    rest = shortfalls +
      `<div class="offer-actions"><button class="primary" data-act="accept" data-offer="${offer.id}" ${disabled(canPay && canGive)}>Accept</button>${reject('Reject')}</div>`;
  } else if (offer.accepted?.includes(v.you)) {
    rest = `<p class="offer-note">You accepted. ${name(offer.from)} chooses whom to trade with.</p>${shortfalls}<div class="offer-actions">${reject('Reject instead')}</div>`;
  } else if (offer.rejected?.includes(v.you)) {
    rest = '<p class="offer-note">You rejected this, or ran out of time.</p>';
  } else rest = `<p class="offer-note">Only ${name(v.turn)} can accept this.</p>`;
  return `<li>${terms}${rest}${timer}</li>`;
}

/** Every open offer, those that wait for this player first. */
function tradePrompt(v: GameView): string {
  if (v.phase !== 'play' || !v.offers.length) return '';
  const waiting = v.offers.filter(o => offerNeedsYou(v, o));
  const offers = [...waiting, ...v.offers.filter(o => !waiting.includes(o))];
  return `<section class="trade-prompt ${waiting.length ? 'needs-you' : ''}" aria-label="Trade offers"><h2>Trade offers<span role="status">${waiting.length ? ' · Your move' : ''}</span></h2>
    <ul class="offers">${offers.map(o => offerItem(v, o)).join('')}</ul></section>`;
}

function chip(resource: Resource, count: number): string {
  return `<span class="chip" style="--c:${RESOURCE_COLOR[resource]}"><b>${count}</b> ${resource}</span>`;
}

function bundleInputs(v: GameView, side: 'give' | 'want'): string {
  return RESOURCES.map(r => {
    const value = draft[side][r];
    const limit = tradeAmountLimit(v, side, r, draft.give, draft.want);
    const options = Array.from({ length: limit + 1 }, (_, n) => `<option style="background-color:${RESOURCE_COLOR[r]};color:#172925" value="${n}" ${n === value ? 'selected' : ''}>${n}</option>`).join('');
    return `<label class="qty" style="--c:${RESOURCE_COLOR[r]}"><select aria-label="${side === 'give' ? 'Give' : 'Request'} ${r}" data-draft="${side}" data-resource="${r}">${options}${value > limit ? `<option value="${value}" selected disabled>${value} (unavailable)</option>` : ''}</select></label>`;
  }).join('');
}

function normalizeSupplyDrafts(v: GameView): void {
  for (const rate of [2, 3, 4]) draft.supplyTrades[rate] = normalizeSupplyTrade(v, rate, draft.supplyTrades[rate]);
}

function discoveryBundle(): Hand {
  const bundle = emptyHand();
  for (const choice of discoveryChoices) if (choice) bundle[choice]++;
  return bundle;
}

function resourceOptions(chosen: Resource): string {
  return RESOURCES.map((r) => `<option value="${r}"${r === chosen ? ' selected' : ''}>${r}</option>`).join('');
}

function discoveryValid(v: GameView): boolean {
  return discoveryChoices.every(Boolean) && hasResources(v.supply, discoveryBundle());
}

function progressPanel(v: GameView): string {
  if (v.phase !== 'play' && v.phase !== 'over') return '';
  const myTurn = v.active === v.you;
  const clear = pendingActionProblem(v) === null;
  const free = myTurn && tradingOpen(v);
  const descriptions = {
    cavalry: 'Move Raider; steal 1 resource.',
    seizure: 'Take all of one resource type.',
    freePaths: 'Build 2 free Paths.',
    discovery: 'Take any 2 resources.',
    achievement: '1 Point · Auto-reveals to win.',
  };
  const hidden = v.progressCards.filter(c => !c.revealed).length;
  const out = [`<section class="progress-hand" aria-label="Your Progress Cards"><h2>Your Progress Cards · ${hidden} in hand</h2>`];
  if (!hidden) out.push('<p class="empty-hand">No unplayed cards.</p>');
  // Why no Action Card can be played just now. It is the same for every card, so it is said once.
  const blocked = !myTurn ? 'Playable on your turn' : v.actionPlayed ? 'You already played an Action Card this turn' :
    !clear ? 'Finish the pending action first' : '';
  const unplayedKinds = [...new Set(v.progressCards.filter(c => !c.revealed).map(c => c.kind))]
    .sort((a, b) => Number(a === 'achievement') - Number(b === 'achievement'));
  if (blocked && v.phase === 'play' && unplayedKinds.some(kind => kind !== 'achievement')) out.push(`<p class="card-status">${blocked}</p>`);
  out.push('<div class="progress-card-grid">');
  unplayedKinds.forEach(kind => {
    const copies = v.progressCards.map((card, index) => ({ card, index })).filter(({ card }) => !card.revealed && card.kind === kind);
    const { card: c, index: i } = copies.find(({ card }) => card.bought !== v.turnNumber) ?? copies[0];
    const justDrawn = copies.some(({ index }) => index === drawnCardIndex);
    const displayId = justDrawn ? drawnCardIndex : i;
    const name = `${CARD_NAMES[kind]}${copies.length > 1 ? ` ×${copies.length}` : ''}`;
    const tags = justDrawn ? '<span class="card-tag">Just drawn</span>' : '';
    if (kind === 'achievement') {
      out.push(`<article id="progress-card-${displayId}" data-card-kind="achievement" class="progress-card point-card" tabindex="-1" title="${descriptions.achievement}"><h3>${name}</h3>${tags}<span class="card-worth">${copies.length} ${copies.length === 1 ? 'Point' : 'Points'} · hidden</span></article>`);
      return;
    }
    const waits = v.phase === 'play' && c.bought === v.turnNumber;
    const reason = waits ? 'Drawn this turn · playable on your next turn' : blocked;
    out.push(`<article id="progress-card-${displayId}" data-card-kind="${kind}" class="progress-card" tabindex="-1"><details data-card-toggle="${kind}" ${collapsedCards.has(kind) ? '' : 'open'}><summary><h3>${name}</h3>${tags}${waits ? '<span class="card-tag">Next turn</span>' : ''}</summary><p class="progress-description">${descriptions[kind]}</p></details>`);
    if (v.phase === 'play') out.push(`<button class="primary" data-act="playCard" aria-label="Play ${CARD_NAMES[kind]}" data-card="${i}" ${reason ? `disabled title="${reason}"` : ''}>Play</button>`);
    out.push('</article>');
  });
  out.push('</div>');
  const played = v.progressCards.filter(c => c.revealed);
  if (played.length) out.push(`<details class="revealed-hand" data-panel="played-cards" ${expandedPanels.has('played-cards') ? 'open' : ''}><summary>Played / revealed · ${played.length}</summary><ul class="revealed-card-list">${[...new Set(played.map(c => c.kind))].map(kind => { const count = played.filter(card => card.kind === kind).length; return `<li class="revealed-card" data-card-kind="${kind}" title="${descriptions[kind]}">${CARD_NAMES[kind]}${count > 1 ? ` ×${count}` : ''}${kind === 'achievement' ? ` · ${count} ${count === 1 ? 'Point' : 'Points'}` : ''}</li>`; }).join('')}</ul></details>`);
  if (selectedCard !== null) {
    const card = v.progressCards[selectedCard];
    if (card?.kind === 'seizure' || card?.kind === 'discovery') {
      out.push(`<div class="trade-form card-options"><h3>Play ${CARD_NAMES[card.kind]}</h3>`);
      if (card.kind === 'seizure') out.push(`<label>Choose one resource type<select data-draft="seizure">${resourceOptions(draft.seizure)}</select></label>`);
      else out.push(`<p>Choose two resources from the supply.</p><div class="discovery-choices">${discoveryChoices.map((chosen, index) => `<div><span class="resource-picker-label" id="resource-label-${index}">Resource ${index + 1}</span><details class="resource-picker"><summary aria-labelledby="resource-label-${index} resource-choice-${index}"><span id="resource-choice-${index}">${chosen ? `<i style="background:${RESOURCE_COLOR[chosen]}" aria-hidden="true"></i>${chosen}` : 'Choose resource'}</span></summary><div class="resource-picker-options">${RESOURCES.map(r => {
        const available = v.supply[r] - (discoveryChoices[1 - index] === r ? 1 : 0);
        return `<button type="button" data-act="chooseDiscovery" data-slot="${index}" data-resource="${r}" ${available <= 0 ? 'disabled' : ''}><i style="background:${RESOURCE_COLOR[r]}" aria-hidden="true"></i><span>${r}</span><small>${Math.max(0, available)} available</small></button>`;
      }).join('')}</div></details></div>`).join('')}</div>`);
      const validChoice = card.kind !== 'discovery' || discoveryValid(v);
      out.push(`<div class="row"><button class="primary" data-act="confirmCard" ${validChoice ? '' : 'disabled'}>Play</button><button data-act="cancelCard">Cancel</button></div></div>`);
    }
  }
  out.push(`<div class="draw-progress"><button data-act="buyProgress" ${free && v.deckCount && hasResources(v.hand, PROGRESS_COST) ? '' : 'disabled'}>Draw card · ${v.deckCount} left</button></div></section>`);
  return out.join('');
}

/** What is happening in the turn, as the turn panel's second line says it. */
function turnStep(v: GameView): string {
  const mine = v.active === v.you;
  return v.phase === 'setup' ? setupStepName(v)
    : v.discards.some(Boolean) ? (v.discards[v.you] ? `Discard ${v.discards[v.you]} cards` : 'Waiting for discards')
    : v.mustRaid ? (mine ? 'Move the Raider' : 'Moving the Raider')
    : v.freePaths ? (mine ? `Place ${v.freePaths} free Path${v.freePaths === 1 ? '' : 's'}` : 'Placing free Paths')
    : !v.rolled ? (mine ? 'Roll dice' : 'About to roll')
    : 'Action phase';
}

/** The turn panel's two lines: whose turn it is, and what is happening in it. Each fits on one line. */
function turnStatus(v: GameView): string {
  const mine = v.active === v.you;
  const title = mine ? 'Your turn' : `<span class="turn-name">${esc(v.players[v.active!].name)}</span><span>’s turn</span>`;
  return `<span class="turn-title">${title}</span><span class="turn-phase">${turnStep(v)}</span>`;
}

/**
 * What a tab that shares its device shows in place of the table, from when it
 * goes out of view until its player asks for the table again: whose tab it
 * is, whose turn, and what waits for this player, with the time left on an
 * offer. All of it is what every player is shown; nothing comes from the
 * player's hand, cards or log.
 */
function coverCard(v: GameView): string {
  const me = v.players[v.you];
  const name = esc(me.name);
  const playerName = (i: number) => esc(v.players[i].name);
  const status = v.phase === 'over'
    ? `Game complete${v.winner === null ? '' : ` · ${v.winner === v.you ? 'You win' : `${playerName(v.winner)} wins`}`}`
    : `${v.active === v.you ? 'Your turn' : `${playerName(v.active!)}’s turn`} · ${turnStep(v)}`;
  const offers = v.phase === 'play' ? v.offers.filter(o => offerNeedsYou(v, o)) : [];
  // The offer's number tells a new offer from the one it replaced, whose bar would run on (render).
  const waits = offers.map(o => `<li data-offer="${o.id}">${o.from === v.you
    ? `<b>${andList(o.accepted!.map(playerName))}</b> accepted your offer`
    : `<b>${playerName(o.from)}</b> offers you a trade`}${offerTimer(o)}</li>`).join('');
  const blocking = v.phase === 'play' && !!v.discards[v.you];
  const needsYou = blocking || offers.length > 0 || v.phase !== 'over' && v.active === v.you;
  return `<section class="card hand-cover${needsYou ? ' needs-you' : ''}${blocking ? ' blocking' : ''}" style="--player-color:${PLAYER_COLORS[me.color]}" aria-labelledby="cover-heading">` +
    `<h2 id="cover-heading"><span class="dot" aria-hidden="true"></span>${name}’s tab</h2>` +
    // Not a live region, which a redraw would put on the page anew: the button, which has the focus, is described by it.
    `<div class="cover-status" id="cover-status"><p>${status}</p>${waits ? `<ul class="cover-waits">${waits}</ul>` : ''}</div>` +
    `<p class="cover-why">Pass this device to ${name}.</p>` +
    `<button class="primary" data-act="uncover" aria-describedby="cover-status">Show ${name}’s hand</button></section>`;
}

/**
 * Whose turn it is, its step, and the buttons that move the turn on, in setup
 * as in play. A setup turn has no dice:
 * their place shows the two starting pieces, and the place of "Roll dice" has
 * the button that picks up the piece placed last.
 */
function turnControls(v: GameView): string {
  if (v.phase !== 'play' && v.phase !== 'setup') return '';
  const myTurn = v.active === v.you;
  const playerColor = PLAYER_COLORS[v.players[v.active!].color];
  let marks: string;
  let actions: string;
  if (v.phase === 'setup') {
    const outpost = v.setupCorner !== null;
    const path = typeof v.setupLink === 'number';
    const busy = placementPending;
    const last = path ? 'Path' : 'Outpost';
    marks = `<span class="dice setup-pieces" role="img" aria-label="Outpost ${outpost ? 'placed' : 'not placed yet'}, Path ${path ? 'placed' : 'not placed yet'}">` +
      `<b class="${outpost ? 'placed' : ''}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4,19 L12,5 L20,19 Z"/></svg></b>` +
      `<b class="${path ? 'placed' : ''}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="9.5" width="19" height="5" rx="2.5" transform="rotate(-30 12 12)"/></svg></b></span>`;
    actions = `<button data-act="pickup" data-kind="${path ? 'link' : 'corner'}" data-index="${path ? v.setupLink : v.setupCorner}" aria-label="Pick up ${last}" ${myTurn && outpost && !busy ? '' : 'disabled'}>Pick up<span class="piece-name"> ${last}</span></button>` +
      `<button class="${myTurn && path ? 'primary' : ''}" data-act="end" ${myTurn && path && !busy ? '' : 'disabled'}>End turn</button>`;
  } else {
    const canRoll = myTurn && !v.rolled && pendingActionProblem(v) === null;
    const canEnd = myTurn && tradingOpen(v);
    marks = v.rolled
      ? `<span class="dice" aria-label="Rolled ${v.rolled[0]} and ${v.rolled[1]}"><b>${v.rolled[0]}</b><b>${v.rolled[1]}</b></span>`
      : '<span class="dice dice-pending" aria-label="Not rolled yet"><b>–</b><b>–</b></span>';
    actions = `<button class="${canRoll ? 'primary' : ''}" data-act="roll" ${canRoll ? '' : 'disabled'}>Roll dice</button><button class="${canEnd ? 'primary' : ''}" data-act="end" ${canEnd ? '' : 'disabled'}>End turn</button>`;
  }
  return `<section class="turn-controls ${myTurn ? 'my-turn' : ''}${v.phase === 'setup' ? ' setup-turn' : ''}" style="--turn-color:${playerColor}" aria-label="Turn controls">
    <div class="turn-head"><p class="turn-status" role="status"><span class="turn-player-dot" aria-hidden="true"></span><span class="turn-text">${turnStatus(v)}</span></p><div class="turn-dice">${marks}</div></div>
    <div class="turn-actions">${actions}</div>
  </section>`;
}

function victoryBanner(v: GameView): string {
  if (v.phase !== 'over' || v.winner === null) return '';
  const winner = v.players[v.winner];
  return `<section class="victory-banner" role="status" style="--winner-color:${PLAYER_COLORS[winner.color]}"><span class="victory-label">Game complete</span><h2>${v.winner === v.you ? 'You win!' : `${esc(winner.name)} wins!`}</h2><p><strong>${winner.points} points</strong> · Winning total: ${WIN_POINTS}</p>${playAgain(v)}</section>`;
}

/**
 * Under the result: Play again, which opens one new lobby for these players.
 * Once someone has, it says who, and its button joins that lobby.
 */
function playAgain(v: GameView): string {
  const next = v.nextGame;
  if (next) {
    const who = next.by === v.you ? 'You' : esc(v.players[next.by]?.name ?? 'A player');
    return `<div class="play-again"><span>${who} opened a new lobby</span><button class="primary" data-act="joinNext">Join</button></div>`;
  }
  const refused = playAgainRefused ? `<p class="notice" role="alert">${esc(playAgainRefused)} <a href="${location.pathname}">Start a new game</a></p>` : '';
  // Only a connected page can ask, so while it reconnects the button says so.
  const reconnecting = connection.phase !== 'connected';
  const label = playAgainAsked ? 'Opening a lobby…' : reconnecting ? 'Reconnecting…' : 'Play again';
  return `<div class="play-again"><button class="primary" data-act="playAgain" ${playAgainAsked || reconnecting ? 'disabled' : ''}>${label}</button></div>${refused}`;
}

/** One column of the list of players: its heading, its label where the rows are stacked, and what each player has. */
interface PlayerColumn { head: string; short: string; value: (player: number) => number; about: (n: number, player: number) => string; holder?: (player: number) => boolean }

/** During a game: what each player holds. Once it is over: where their Points came from. */
function playerColumns(v: GameView): PlayerColumn[] {
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  if (v.phase === 'over') {
    const from = (key: keyof PointSources, head: string, short: string, about: string): PlayerColumn =>
      ({ head, short, value: p => pointSources(v, p)[key], about: n => `${plural(n, 'Point')} from ${about}` });
    return [
      from('outposts', 'Outposts', 'outposts', 'Outposts, 1 each'),
      from('towns', 'Towns', 'towns', 'Towns, 2 each'),
      from('pathway', 'Pathway', 'pathway', 'Longest Pathway'),
      from('force', 'Force', 'force', 'Strongest Force'),
      from('achievements', 'Achievements', 'achiev.', 'Achievement Cards, 1 each'),
    ];
  }
  return [
    { head: 'Cards', short: 'cards', value: p => v.players[p].cards, about: n => plural(n, 'resource card') },
    { head: 'Pathway', short: 'pathway', value: p => v.players[p].pathway, holder: p => v.pathwayHolder === p,
      about: (n, p) => `Longest pathway: ${plural(n, 'Path')}${v.pathwayHolder === p ? ' · holds Longest Pathway, 2 Points' : ''}` },
    { head: 'Cavalry', short: 'cavalry', value: p => v.players[p].cavalry, holder: p => v.forceHolder === p,
      about: (n, p) => `${plural(n, 'Cavalry Card')} played${v.forceHolder === p ? ' · holds Strongest Force, 2 Points' : ''}` },
    { head: 'Progress', short: 'progress', value: p => v.players[p].progressCount, about: n => `${plural(n, 'unplayed Progress Card')}` },
  ];
}

/** "+1" beside the viewer's own Points: what their unplayed Achievement Cards are worth, which no one else is shown. */
function secretPoints(n: number): string {
  if (!n) return '';
  const about = `${n} hidden ${n === 1 ? 'Point' : 'Points'} from Achievement Cards in your hand. Only you see ${n === 1 ? 'it' : 'them'}, and ${n === 1 ? 'it counts' : 'they count'} toward winning.`;
  return `<span class="secret-points" title="${about}">+${n}<span class="visually-hidden"> hidden, shown only to you</span></span>`;
}

function playersPanel(v: GameView): string {
  const columns = playerColumns(v);
  const hidden = hiddenPoints(v);
  const out: string[] = [];
  out.push(`<section class="shared-panel player-panel" aria-label="Players"><ul class="scoreboard ${v.phase === 'over' ? 'final' : ''}" style="--stats:${columns.length};--gaps:${columns.length - 1}">`);
  out.push(`<li class="scoreboard-head" aria-hidden="true"><span>Player</span><span class="stats">${columns.map(c => `<span>${c.head}</span>`).join('')}</span><span>Points</span></li>`);
  v.players.forEach((p, i) => {
    // A bot is never connected, and never away.
    const tags = [i === v.you ? 'you' : '', v.winner === i ? 'Winner' : '', p.bot ? 'bot' : p.connected ? '' : 'away'].filter(Boolean);
    const mine = i === v.you ? hidden : 0;
    const stats = columns.map(c => {
      const n = c.value(i);
      const holds = c.holder?.(i) ?? false;
      // Only the Achievements column of a finished game has the viewer's hidden cards to add.
      const secret = c.head === 'Achievements' ? secretPoints(mine) : '';
      return `<span class="stat ${holds ? 'holder' : ''} ${n || secret ? '' : 'none'}" title="${c.about(n, i)}"><span class="count"><b>${n}</b>${secret}</span><small> ${c.short}${holds ? `<span class="visually-hidden">, ${c.head === 'Pathway' ? 'Longest Pathway' : 'Strongest Force'}</span>` : ''}</small></span>`;
    }).join('');
    out.push(
      `<li class="${v.active === i ? 'active' : ''} ${v.winner === i ? 'winner' : ''}" ${v.active === i ? 'aria-current="true"' : ''} style="--player-color:${PLAYER_COLORS[p.color]}">` +
        `<span class="who"><span class="dot"></span><span class="name" title="${esc(p.name)}">${esc(p.name)}</span>${tags.map(t => `<em>${t}</em>`).join('')}${rejoinButton(p, i, v.you, 'Rejoin link')}</span>` +
        `<span class="stats">${stats}</span>` +
        `<span class="points" title="Points. ${WIN_POINTS} win."><b>${p.points}</b><small>/${WIN_POINTS}<span class="visually-hidden"> Points</span></small>${secretPoints(mine)}</span></li>`,
    );
  });
  out.push('</ul></section>');

  return out.join('');
}

/** Shared supply, Building costs and Points: read, never acted on. */
function referenceCards(v: GameView): string {
  return sharedSupplyPanel(v) + costsPanel() + pointsPanel();
}

function sharedSupplyPanel(v: GameView): string {
  return `<section class="shared-panel" aria-label="Shared supply"><h2>Shared supply</h2><div class="chips">${RESOURCES.map(r => chip(r, v.supply[r])).join('')}</div></section>`;
}

function resourcesPanel(v: GameView): string {
  return `<section class="my-resources-panel"><h2>Your resources</h2><div class="chips">${RESOURCES.map(r => {
    const gain = resourceGains[r];
    const amount = gain && gain.expires > Date.now() ? gain.amount : 0;
    return `<span class="chip${amount > 0 ? ' resource-received' : amount < 0 ? ' resource-spent' : ''}" data-resource-gain="${r}" style="--c:${RESOURCE_COLOR[r]}"><b>${v.hand[r]}</b> ${r}${amount ? `<span class="resource-gain" role="status" aria-label="${amount > 0 ? 'Received' : 'Used or lost'} ${Math.abs(amount)} ${r}">${amount > 0 ? '+' : '−'}${Math.abs(amount)}</span>` : ''}</span>`;
  }).join('')}</div>${piecesLeftRow(v)}${theftMessage ? `<p class="resource-loss" role="status">${esc(theftMessage)}</p>` : ''}</section>`;
}

/** The viewer's own pieces not yet on the board, under their resources. */
function piecesLeftRow(v: GameView): string {
  const kinds: [keyof typeof PIECE_LIMITS, string, string][] = [
    ['path', 'Path', ''],
    ['outpost', 'Outpost', ' Upgrading one to a Town gives it back.'],
    ['town', 'Town', ''],
  ];
  return `<p class="pieces-left"><span class="pieces-label">To place</span>${kinds.map(([kind, name, atNone]) => {
    const n = piecesLeft(v, v.you, kind);
    const about = n ? `${n} of your ${PIECE_LIMITS[kind]} ${name}s left to place.` : `All ${PIECE_LIMITS[kind]} of your ${name}s are on the board.${atNone}`;
    return `<span class="piece${n ? '' : ' none'}" title="${about}"><b>${n}</b> ${name}${n === 1 ? '' : 's'}</span>`;
  }).join('')}</p>`;
}

/** Each resource in a bundle with its count and a square of its color. */
function resourceMarks(bundle: Partial<Hand>, separator = ''): string {
  return RESOURCES.filter(r => bundle[r]).map((r, i, all) => `<span class="cost-resource"><i style="background:${RESOURCE_COLOR[r]}" aria-hidden="true"></i>${bundle[r]} ${r}${i < all.length - 1 ? separator : ''}</span>`).join(' ');
}

function costsPanel(): string {
  const costs: [string, Partial<Hand>][] = [
    ['Path', PATH_COST],
    ['Outpost', OUTPOST_COST],
    ['Town upgrade', TOWN_COST],
    ['Progress Card', PROGRESS_COST],
  ];
  // A column for each resource, so a resource is in the same place in every row.
  const heads = RESOURCES.map(r => `<th scope="col">${r}</th>`).join('');
  const cell = (cost: Partial<Hand>, r: Resource) => (cost[r] ? `<td><i style="background:${RESOURCE_COLOR[r]}" aria-hidden="true"></i>${cost[r]}</td>` : '<td></td>');
  return `<section class="costs-panel" aria-label="Building costs"><h2>Building costs</h2><table><thead><tr><td></td>${heads}</tr></thead><tbody>${costs.map(([name, cost]) => `<tr><th scope="row">${name}</th>${RESOURCES.map(r => cell(cost, r)).join('')}</tr>`).join('')}</tbody></table></section>`;
}

function pointsPanel(): string {
  const rows: [string, number][] = [
    ['Outpost', 1],
    ['Town', 2],
    ['Longest Pathway', 2],
    ['Strongest Force', 2],
    ['Achievement Card', 1],
  ];
  return `<section class="points-panel" aria-label="Points"><h2>Points</h2><dl>${rows.map(([name, points]) => `<div><dt>${name}</dt><dd>${points} ${points === 1 ? 'point' : 'points'}</dd></div>`).join('')}</dl><p>First to ${WIN_POINTS} on their own turn wins.</p></section>`;
}

function sidebar(v: GameView): string {
  const myTurn = v.active === v.you;
  const playing = v.phase === 'play';
  const free = myTurn && tradingOpen(v);
  const out: string[] = [];

  // A prompt that waits for this player shows the notice itself.
  if (notice && !promptNeedsYou(v)) out.push(`<div class="notice" role="alert">${esc(notice)}</div>`);


  out.push(resourcesPanel(v));


  if (selected) {
    const move = moveFor(v, selected);
    const ownerOf = (owner: number | null) => (owner === null ? '' : esc(v.players[owner].name));
    let title: string;
    let facts: string[];
    let production = '';
    if (selected.kind === 'tile') {
      const tile = v.tiles[selected.index];
      const resource = YIELD[tile.terrain];
      title = TERRAIN[tile.terrain].name;
      facts = [resource ? `yields ${resource} on a ${tile.die}` : 'yields nothing', v.raider === selected.index ? 'Raider' : ''];
    } else if (selected.kind === 'corner') {
      const corner = v.corners[selected.index];
      const yields = RESOURCES.map(resource => ({ resource, rolls: corner.tiles.filter(t => YIELD[v.tiles[t].terrain] === resource).map(t => v.tiles[t].die) })).filter(item => item.rolls.length);
      production = yields.length ? `<div class="corner-production"><span class="production-label">Produces on rolls</span><div class="production-resources">${yields.map(({ resource, rolls }) => `<span class="production-resource" style="--c:${RESOURCE_COLOR[resource]}"><i aria-hidden="true"></i>${resource}<strong>${rolls.join(', ')}</strong></span>`).join('')}</div></div>` : '<p>No resource production.</p>';
      title = corner.owner === null ? 'Tile corner' : `${corner.town ? 'Town' : 'Outpost'} of ${ownerOf(corner.owner)}`;
      const post = v.posts.find(post => post.corners.includes(selected!.index));
      facts = [
        post ? `Trading Post: trade ${post.resource ? `2 ${post.resource}` : '3 of any one resource'} for 1 other resource with your Outpost or Town here` : '',
        corner.owner === null && !cornerOpen(v, selected.index) ? 'Too close to another structure.' : '',
      ];
    } else {
      const link = v.links[selected.index];
      title = link.owner === null ? 'Path' : `Path of ${ownerOf(link.owner)}`;
      facts = [link.owner === null ? 'No path yet' : ''];
    }
    const building = move?.affordable && move.action !== 'raider' ? move : null;
    const built = v.phase === 'play' && myTurn && selected.kind !== 'tile' && pickable(v, selected.kind, selected.index);
    if (v.phase !== 'setup' && (building || built)) out.push(
      `<section class="selection-panel"><h2>${title}</h2>${production}${facts.filter(Boolean).map(fact => `<p>${fact}</p>`).join('')}` +
        (building ? `<button class="primary" data-act="${building.action}">${building.label}</button>${building.cost ? `<div class="build-cost">${resourceMarks(building.cost)}</div>` : ''}` : '') +
        (built ? `<button data-act="pickup" data-kind="${selected.kind}" data-index="${selected.index}" ${canTakeBack(v, selected) ? '' : 'disabled'}>${pickUpLabel(v, selected)}</button>${canTakeBack(v, selected) ? '' : '<p>Pick up the piece that depends on it first.</p>'}` : '') +
        '</section>',
    );
  }

  if (myTurn && playing && v.builds?.length && !(selected && selected.kind !== 'tile' && pickable(v, selected.kind, selected.index))) {
    out.push('<p class="takeback-hint">Changed your mind? Click a piece you just placed to pick it up. Trading, Progress Cards and ending your turn make it permanent.</p>');
  }

  if (playing) {
    out.push(`<section><h2>Player trades</h2>${myTurn ? '' : `<p class="trade-context">It’s <b>${esc(v.players[v.turn].name)}</b>’s turn, so you can only trade with them.</p>`}`);
    const offerProblem = tradeProblem(v, draft.give, draft.want);
    const canOffer = !offerProblem;
    out.push(
      `<div class="trade-form" aria-label="Offer a player trade"><h3>Make an offer</h3><div class="trade-grid"><span></span>${RESOURCES.map(r => `<span class="trade-resource">${r}</span>`).join('')}` +
        `<span class="trade-side">Give</span>${bundleInputs(v, 'give')}<span class="trade-side">Want</span>${bundleInputs(v, 'want')}</div>` +
        `<p id="trade-feedback" role="status"${tradeShortfall(v, draft.give) ? ' class="shortfall"' : ''}>${offerProblem}</p><button data-act="offer" ${canOffer ? '' : 'disabled'}>${v.offers.some(o => o.from === v.you) ? 'Replace your offer' : 'Post offer'}</button></div>` +
        `</section><section class="supply-options"><h2>Supply trades</h2>${[4, 3, 2].map(rate => {
          const eligible = RESOURCES.filter(r => supplyRate(v, v.you, r) === rate);
          if (!eligible.length) return '';
          const trade = draft.supplyTrades[rate];
          const { give, get } = trade;
          const available = free && v.hand[give] >= rate && v.supply[get] > 0;
          const giveOptions = eligible.map(r => `<option style="background-color:${RESOURCE_COLOR[r]};color:#172925" value="${r}" ${r === give ? 'selected' : ''} ${v.hand[r] < rate ? 'disabled' : ''}>${r} (${v.hand[r]} held)</option>`).join('');
          const getOptions = RESOURCES.filter(r => r !== give).map(r => `<option style="background-color:${RESOURCE_COLOR[r]};color:#172925" value="${r}" ${r === get ? 'selected' : ''} ${v.supply[r] ? '' : 'disabled'}>${r}${v.supply[r] ? '' : ' (empty)'}</option>`).join('');
          return `<div class="supply-option${rate < 4 ? ' discounted' : ''}"><div class="supply-offer"><strong>${rate}:1 ${rate < 4 ? 'Trading Post' : 'Supply trade'}</strong><span>${eligible.join(', ')}</span></div><div class="row"><label>Give ${rate}<select class="resource-select" style="--c:${RESOURCE_COLOR[give]}" aria-label="Give resource at ${rate}:1" data-draft="supplyGive" data-resource="${rate}">${giveOptions}</select></label><label>Get 1<select class="resource-select" style="--c:${RESOURCE_COLOR[get]}" aria-label="Receive resource at ${rate}:1" data-draft="supplyGet" data-resource="${rate}">${getOptions}</select></label><button data-act="supply" data-rate="${rate}" aria-label="Trade ${rate} ${give} for 1 ${get}" ${available ? '' : 'disabled'}>Trade</button></div></div>`;
        }).join('')}</section>`,
    );
  }

  if (noLeftColumn.matches) out.push(referenceCards(v));
  out.push(`<details class="compact-details log-panel" data-panel="log" ${expandedPanels.has('log') ? 'open' : ''}><summary>Game log</summary><ol class="log">${[...v.log].reverse().map((l) => `<li>${esc(l)}</li>`).join('')}</ol></details>`);
  return out.join('');
}

/** The picture's markup, made once per load, so the page keeps one board while it re-renders. */
let samplePicture = '';
/**
 * A board partway through a game, under the landing page's form, with a line on
 * how the game is played. It is the game's own
 * board, drawn from a made-up position, and nothing on it can be clicked.
 */
function sampleBoard(): string {
  if (samplePicture) return samplePicture;
  let board: GameView;
  // A seed that makes no position costs only variety: show the board from one the test checks.
  try { board = sampleView(); } catch { board = sampleView(FALLBACK_SEED); }
  samplePicture =
    `<figure class="sample"><div class="board-wrap">${boardSvg(board, 'An example board partway through a four-player game: numbered terrain tiles with Outposts, Towns and Paths in four colors')}</div>` +
    `<figcaption>Tiles pay out resources when their number is rolled. Spend them on Paths, Outposts and Towns, trade for what you’re short of, and be first to ${WIN_POINTS} points.</figcaption></figure>`;
  return samplePicture;
}

/** Under the homepage's picture: where the game's code is, with GitHub's mark. */
const SOURCE_LINK =
  `<p class="source-link"><a href="https://github.com/xhci/hexagame.org">` +
  `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>` +
  `GitHub</a></p>`;

/** `hint` is a line under the button, shown while the form has no status to report. */
function nameForm(button: string, act: string, hint = ''): string {
  const inLine = !!connection.line?.position;
  let status = '';
  let disabled = false;
  if (connection.busy) {
    status = inLine ? lineText() : connection.refusal ? `${turnedAwayText()} Retrying…` : 'Connecting to the server…';
    disabled = true;
    button = 'Waiting…';
  } else if (act === 'create' && creatingPaused) {
    status = 'The server is busy, so new games are paused. Get in line and you’ll start as soon as there’s room.';
    button = 'Get in line';
  } else if (act === 'join' && joiningPaused) {
    status = 'The server is busy, so new players are waiting to join games. Get in line and you’ll join as soon as there’s room.';
    button = 'Get in line';
  }
  return (
    `<form class="card" data-form="${act}"><label>Your name` +
    `<input name="name" maxlength="20" required autofocus value="${esc(load(formNameKey, seatStore()))}"></label>` +
    `<button class="primary" ${disabled ? 'disabled' : ''}>${button}</button>` +
    (status ? `<p class="form-status" role="status">${esc(status)}</p>` : hint ? `<p class="form-hint">${hint}</p>` : '') +
    // Not once connected: a submission already sent may still be acted on.
    (connection.phase === 'waiting' || connection.phase === 'retrying'
      ? `<button type="button" data-act="leaveLine">${inLine ? 'Leave the line' : 'Cancel'}</button>` : '') +
    // A refusal the status line already explains isn't repeated as a notice.
    `${notice && !status ? `<div class="notice">${esc(notice)}</div>` : ''}</form>`
  );
}

/** The parts of the game's table that scroll by themselves, at one window size or another. */
const SCROLLERS = ['.trade-prompt', '.sidebars', '.public-sidebar', '.personal-sidebar', '.log'];
/** The game and seat whose table is on the page, or '' while something else is. */
let tableShown = '';

/** Notes how far each part of the table is scrolled, and returns what puts that back once the table is rebuilt. */
function keepScroll(): () => void {
  const kept = SCROLLERS.flatMap((selector) => {
    const part = app.querySelector<HTMLElement>(selector);
    return part?.scrollTop ? [{ selector, top: part.scrollTop }] : [];
  });
  return () => {
    for (const { selector, top } of kept) {
      const part = app.querySelector<HTMLElement>(selector);
      if (part) part.scrollTop = top;
    }
  };
}

/**
 * Brings what has just been put in a side column for this player into view
 * there. A phone has no scrolling columns, and its page is left where it is.
 */
function reveal(selector: string): void {
  const shown = app.querySelector<HTMLElement>(`.sidebars ${selector}`);
  if (!shown) return;
  for (const column of [shown.closest('aside')!, shown.closest('.sidebars')!]) {
    const { top, bottom } = shown.getBoundingClientRect();
    const edges = column.getBoundingClientRect();
    if (top < edges.top) column.scrollTop += top - edges.top;
    else if (bottom > edges.bottom) column.scrollTop += bottom - edges.bottom;
  }
}

/** A page's markup without where each offer's bar is in its countdown, which differs every time the bar is drawn. */
const withoutTimers = (html: string) => html.replace(/<span class="offer-timer"[^>]*>/g, '');

function render(): void {
  const line = connection.line;
  // Keep focus and caret when the sidebar is rebuilt mid-typing.
  const focused = document.activeElement as HTMLInputElement | null;
  const focusKey = focused?.dataset?.draft ? `[data-draft="${focused.dataset.draft}"][data-resource="${focused.dataset.resource}"]` : '';
  // The landing page re-renders when the connection or /status changes; keep what's been typed.
  const nameInput = app.querySelector<HTMLInputElement>('input[name="name"]');
  const typedName = nameInput?.value;
  const nameFocused = !!nameInput && nameInput === focused;
  const pickerFocused = !!themePicker && themePicker.contains(focused);
  dropUnneededCover();

  let body: string;
  /** Whether the cover is in the table's place. */
  let coverOn = false;
  if (expired) {
    const hours = IDLE_TTL_SECONDS / 3600;
    const idle = `${hours} hour${hours === 1 ? '' : 's'} with no moves`;
    const finished = `${FINISHED_TTL_SECONDS / 60} minutes after someone wins`;
    const why = expired === 'finished'
      ? `Finished games are cleared ${finished}.`
      : expired === 'idle'
        ? `Games are cleared after ${idle}, and this one sat idle too long.`
        : `Games are cleared ${finished}, or after ${idle}.`;
    body = `<div class="card expired" role="alert"><h2>This game has expired</h2><p>${esc(why)}</p><a class="button primary" href="${location.pathname}">Start a new game</a></div>`;
  } else if (movedAway) {
    // Loading the page again rejoins with the same token, which takes the seat back.
    body = `<div class="card" role="alert"><p>${esc(SEAT_MOVED)}</p><button class="button primary" data-reload>Play here instead</button></div>`;
  } else if (idleReturn) {
    // The board is kept underneath, so going back shows it straight away, as after any dropped connection.
    body = `<div class="card" role="alert"><p>Nothing has happened in this game for ${IDLE_GAME_MS / 60_000} minutes, so this page stopped following it. The other players see you as away until you come back.</p><button class="button primary" data-act="backToGame">Back to the game</button></div>`;
  } else if (fatal) {
    // A rejoin link that failed where the browser holds a seat: offer that seat, by name, since another tab may be playing in it.
    const seated = rejoinRefused && gameId && load(tokenKey(gameId), seatStore());
    const seatName = seated ? load(nameKey(gameId), seatStore()) : '';
    const back = seated ? `<button class="button primary" data-act="returnHere">${seatName ? `Back to the game as ${esc(seatName)}` : 'Back to this browser’s seat'}</button> ` : '';
    body = `<div class="card"><p>${esc(fatal)}</p>${back}<a class="button${seated ? '' : ' primary'}" href="${location.pathname}">Start a new game</a></div>`;
  } else if (!view) {
    if (returnIntent()) body = `<div class="card"><p>${line?.position ? `The server is full right now. ${esc(lineText())}` : connection.refusal ? `${turnedAwayText()} You’ll rejoin your game as soon as there’s room…` : 'Rejoining your game…'}</p></div>`;
    else if (gameId) body = `<p class="lede">You’ve been invited to a game.</p>${nameForm('Join game', 'join', 'No sign-up needed.')}${sampleBoard()}`;
    else body = `<p class="lede">A hex-tile game of Outposts, Towns, Paths, and trade for up to ${MAX_PLAYERS} players.</p>${nameForm('Create game', 'create', 'No sign-up. Create a game, then share its link.')}${sampleBoard()}${SOURCE_LINK}`;
  } else if (view.phase === 'lobby') {
    // Three groups, each under its own heading: who to invite, who is seated
    // (with the seats still open), and your color; then starting.
    const players = view.players;
    const mine = players[view.you];
    const missing = MIN_PLAYERS - players.length;
    const open = MAX_PLAYERS - players.length;
    // A person who comes can take a bot's seat, so a lobby full of bots still has room.
    const room = open > 0 || players.some(p => p.bot);
    const seat = (i: number) => {
      const p = players[i];
      if (!p) return `<li class="open-seat"><span class="dot"></span><span class="name">Open seat</span>${i < MIN_PLAYERS ? '' : '<small>optional</small>'}</li>`;
      return `<li><span class="dot" style="background:${PLAYER_COLORS[p.color]}"></span><span class="name">${esc(p.name)}${i === view!.you ? ' <em>you</em>' : ''}${p.bot ? ' <em>bot</em>' : p.connected ? '' : ' <em>away</em>'}</span>` +
        (p.bot ? `<button class="remove-bot" data-act="removeBot" data-player="${i}" aria-label="Remove ${esc(p.name)}">Remove</button>` : rejoinButton(p, i, view!.you)) + '</li>';
    };
    const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => seat(from + k)).join('');
    // A game is for up to MAX_PLAYERS, and starts with MIN_PLAYERS, people or
    // bots. The seats it needs are boxed together, under a label that
    // says when they are all taken; the others are marked optional.
    const ready = missing <= 0;
    const check = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.5 5 9l4.5-6"/></svg>';
    const seats =
      `<div class="needed${ready ? ' ready' : ''}" role="group" aria-labelledby="needed-to-start">` +
      `<p class="needed-label" id="needed-to-start">${ready ? `${check}Ready to start` : `${MIN_PLAYERS} needed to start`}</p>` +
      `<ul class="players">${rows(0, MIN_PLAYERS)}</ul></div>` +
      `<ul class="players optional">${rows(MIN_PLAYERS, MAX_PLAYERS)}</ul>`;
    // Bots fill in for one or two people. The button stays, disabled
    // and saying why, so nothing below it moves when a third person joins.
    // Until the game can start, the line over it says how many bots would let it.
    const people = peopleIn(view);
    const who = people === 1 ? 'Just you? ' : people === 2 ? 'Two of you? ' : '';
    const botNote = people >= BOT_PEOPLE_LIMIT ? `Bots fill in when fewer than ${BOT_PEOPLE_LIMIT} people are playing.`
      // Full with fewer than BOT_PEOPLE_LIMIT people means bots hold seats, and a person who comes takes one.
      : open <= 0 ? 'Every seat is taken. A person can take a bot’s.'
      : missing > 0 ? `${who}Add ${missing === 1 ? 'a bot' : `${missing} bots`} to start, or invite others.`
      : `${open === 1 ? 'One seat is' : `${open} seats are`} still open, for a person or a bot.`;
    const addBot = `<div class="add-bot"><p class="hint">${botNote}</p><button class="secondary" ${botProblem(view) ? 'disabled' : 'data-act="addBot"'}>+ Add a bot</button></div>`;
    const colors = PLAYER_COLOR_NAMES.map((name, color) => {
      const holder = players.find((p, i) => i !== view!.you && p.colorChosen && p.color === color);
      const yours = mine.color === color;
      // A color you haven't chosen is only lent to you, and stays clickable so you can keep it.
      const disabled = !!holder || (yours && mine.colorChosen);
      return `<button class="swatch" data-act="color" data-color="${color}" aria-pressed="${yours}" ${disabled ? 'disabled' : ''}${holder ? ` title="${esc(holder.name)} has this color"` : ''}><span class="dot" style="background:${PLAYER_COLORS[color]}"></span>${name}${holder ? ' <small>taken</small>' : ''}</button>`;
    }).join('');
    // Any player can change how the numbers are laid out, as anyone can start.
    const layout = view.numbers ?? 'standard';
    const numberChoice = (value: NumberLayout, name: string, about: string) =>
      `<button class="choice" data-act="numbers" data-numbers="${value}" aria-pressed="${layout === value}"><strong>${name}</strong><small>${about}</small></button>`;
    const numbers = numberChoice('standard', 'Standard', 'In a set order, spiralling in from a corner') +
      numberChoice('random', 'Random', 'Any order, but no 6 or 8 beside another');
    // The start button names only the players the game still needs: bots can
    // be all of them, so a range up to a full table no longer says much. Any player can start it.
    const more = `${missing} more player${missing === 1 ? '' : 's'}`;
    body =
      `<div class="card lobby"><h2>Waiting for players</h2>` +
      `<section><h3>Invite players</h3>` +
      `<div class="row"><input class="link" readonly value="${esc(inviteLink())}" aria-label="Invite link"><button data-act="copy">Copy</button></div>` +
      `<p class="hint">The link stops working when the game ends, or after a few hours unused.</p>` +
      // The other way to invite, for someone here. A full lobby hides it
      // but keeps its space: the start button must not jump up to where a color was.
      `<div class="same-device${room ? '' : ' full'}"><p class="hint">More than one person on this device?</p><button class="secondary" ${room ? 'data-act="newTab"' : 'disabled'}>+ Open a tab for another player</button></div></section>` +
      `<section><h3>Players <span class="count">${players.length} of ${MAX_PLAYERS}</span></h3>${seats}${addBot}</section>` +
      `<section><h3>Your color${mine.colorChosen ? '' : ' <span class="count">not chosen yet</span>'}</h3><div class="swatches">${colors}</div></section>` +
      `<section><h3>Production numbers <span class="count">any player can change</span></h3><div class="choices">${numbers}</div></section>` +
      `<button class="primary" data-act="start" ${missing > 0 ? 'disabled' : ''}>${missing > 0 ? `Needs ${more} to start` : 'Start game'}</button>` +
      (notice ? `<div class="notice">${esc(notice)}</div>` : '') +
      '</div>';
  } else if (covered) {
    // Not drawn under the cover but left out, so nothing from the hand is on the page at all.
    coverOn = true;
    body = coverCard(view);
  } else {
    body = `<div class="table"><div class="sidebars"><aside class="public-sidebar" aria-label="Shared game information">${discardPrompt(view)}${setupPrompt(view)}${raiderPrompt(view)}${tradePrompt(view)}${progressPanel(view)}${noLeftColumn.matches ? '' : referenceCards(view)}</aside><aside class="personal-sidebar" aria-label="Your hand and actions">${sidebar(view)}</aside></div><div class="turn-bar">${victoryBanner(view)}${turnControls(view)}${playersPanel(view)}</div><div class="board-area"><div class="board-wrap">${boardSvg(view)}</div></div><div class="theme-slot"></div></div>`;
  }

  const gameOpen = !!view && view.phase !== 'lobby';
  // Another game's table, or another seat's, starts from its top.
  const table = gameOpen ? `${view!.id}/${view!.you}` : '';
  if (table !== tableShown) coveredScroll = null;
  // Out from under the cover, the table is scrolled as it was when the cover went on.
  const restoreScroll = table && table === tableShown && !coverOn ? coveredScroll ?? keepScroll() : null;
  if (!coverOn) coveredScroll = null;
  tableShown = table;
  app.classList.toggle('game-open', gameOpen);
  // The player's name tells one player's tab from another's.
  // Off a game, the page's own title, which search engines show.
  document.title = view ? `${view.players[view.you].name} · Hexagame` : FRONT_TITLE;
  const setupEnd = '.setup-turn [data-act="end"]:enabled';
  const setupEndWasOpen = !!app.querySelector(setupEnd);
  const discardWasVisible = !!app.querySelector('#required-discard');
  const raiderWasVisible = !!app.querySelector('#required-raider');
  const panelWasVisible = !!app.querySelector('.selection-panel');
  const coverWasOn = coverDrawn;
  const status = connection.busy ? `<span class="conn">${line?.position ? `in line: #${line.position}` : connection.refusal === 'full' ? 'server full, retrying…' : connection.refusal ? 'too many connections, retrying…' : 'connecting…'}</span>` : '';
  // During play the board gets the header's room: the name is kept for
  // screen readers only, and the header shows just a connection status.
  const html =
    (gameOpen
      ? `<h1 class="visually-hidden">Hexagame</h1>${status ? `<header>${status}</header>` : ''}`
      : `<header><h1>${logo}Hexagame</h1>${status}</header>`) +
    // Reloading for the server's release didn't bring it. Loading the page again is still the fix.
    (outdated ? '<p class="notice outdated" role="status">This page is out of date and may not work properly. <button data-reload>Reload it</button></p>' : '') +
    `${view && lostMoves ? `<p class="lost-moves" role="status">${esc(lostMoves.message)}</p>` : ''}${body}`;
  // An update that changes nothing on the cover leaves it on the page, so its
  // button keeps the focus and an offer's bar runs on.
  if (!(coverOn && coverWasOn && withoutTimers(html) === withoutTimers(drawnHtml))) {
    app.innerHTML = html;
    drawnHtml = html;
  }
  coverDrawn = coverOn;
  if (themePicker) {
    const slot = app.querySelector('.theme-slot');
    if (slot) slot.append(themePicker);
    else if (themePicker.parentElement !== document.body) document.body.prepend(themePicker);
    if (pickerFocused) themePicker.querySelector('select')?.focus({ preventScroll: true });
  }
  if (coverOn) {
    // What an update would bring into view, and a new prompt or card would
    // scroll to, waits for the table. Each update's is kept, not only the last.
    if (news) coveredNews.add(news);
    news = '';
    // The button takes the focus as the cover goes on, so a key can take it
    // off, and keeps it when the cover is drawn again.
    const button = app.querySelector<HTMLElement>('[data-act="uncover"]');
    if (button && button !== document.activeElement && !pickerFocused && (!coverWasOn || focused?.dataset?.act === 'uncover')) button.focus({ preventScroll: true });
    return;
  }
  // Before the calls below that scroll to a card or a prompt on purpose.
  restoreScroll?.();
  for (const selector of COVERED_NEWS_ORDER) if (coveredNews.has(selector)) reveal(selector);
  coveredNews.clear();
  if (news) reveal(news);
  // A selected spot's panel may come with a later update, such as the roll.
  else if (restoreScroll && !panelWasVisible && !coverWasOn) reveal('.selection-panel');
  news = '';
  if (focusKey) (app.querySelector(focusKey) as HTMLInputElement | null)?.focus({ preventScroll: true });
  const nextName = app.querySelector<HTMLInputElement>('input[name="name"]');
  if (nextName && typedName !== undefined) {
    nextName.value = typedName;
    if (nameFocused) nextName.focus();
  }
  if (drawnCardIndex !== null) {
    const card = app.querySelector<HTMLElement>(`#progress-card-${drawnCardIndex}`);
    if (card) { card.scrollIntoView({ block: 'center' }); card.focus({ preventScroll: true }); }
    drawnCardIndex = null;
  }
  if (!setupEndWasOpen) {
    // On a phone the turn panel is above the board: show that the turn still has to be ended.
    app.querySelector<HTMLElement>(setupEnd)?.closest('.turn-controls')!.scrollIntoView({ block: 'nearest' });
  }
  if (!discardWasVisible) {
    const prompt = app.querySelector<HTMLElement>('#required-discard');
    if (prompt) { prompt.scrollIntoView({ block: 'start' }); prompt.focus({ preventScroll: true }); }
  }
  if (!raiderWasVisible && !app.querySelector('#required-discard')) {
    const prompt = app.querySelector<HTMLElement>('#required-raider');
    if (prompt) { prompt.scrollIntoView({ block: 'start' }); prompt.focus({ preventScroll: true }); }
  }
}

// ---------------------------------------------------------------- events ---

function pickUp(kind: 'corner' | 'link', index: number): void {
  placementPending = true;
  selected = null;
  say({ action: 'pickup', [kind]: index });
  render();
}

app.addEventListener('toggle', (event) => {
  const details = event.target as HTMLDetailsElement;
  if (!details.isConnected) return;
  const cardKind = details.dataset.cardToggle;
  if (cardKind) {
    if (details.open) collapsedCards.delete(cardKind);
    else collapsedCards.add(cardKind);
    save(collapsedCardsKey, [...collapsedCards].join(','));
    return;
  }
  if (!details.dataset.panel) return;
  if (details.open) expandedPanels.add(details.dataset.panel);
  else expandedPanels.delete(details.dataset.panel);
}, true);

app.addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.target as HTMLFormElement;
  const name = (new FormData(form).get('name') as string).trim();
  save(formNameKey, name, seatStore());
  if (connection.phase !== 'idle') return;
  const intent: ConnectionIntent = form.dataset.form === 'join'
    ? { kind: 'join', message: { action: 'join', gameId, name } }
    : { kind: 'create', message: { action: 'create', name } };
  notice = '';
  connection.start(intent);
});

app.addEventListener('input', (event) => {
  const input = event.target as HTMLInputElement | HTMLSelectElement;
  const key = input.dataset.draft;
  if (key === 'give' || key === 'want' || key === 'discard') {
    const resource = input.dataset.resource as Resource;
    const limit = view && (key === 'give' || key === 'want') ? tradeAmountLimit(view, key, resource, draft.give, draft.want) : key === 'discard' && view ? discardLimit(view, resource) : 99;
    draft[key][resource] = Math.max(0, Math.min(limit, Math.floor(Number(input.value)) || 0));
    if (key === 'give' || key === 'want') render();
    if (key === 'discard' && view) render();
  } else if (key === 'supplyGive' || key === 'supplyGet') {
    draft.supplyTrades[Number(input.dataset.resource)][key === 'supplyGive' ? 'give' : 'get'] = input.value as Resource;
    if (view) normalizeSupplyDrafts(view);
    render();
  } else if (key === 'seizure') {
    draft.seizure = input.value as Resource;
  }
});

app.addEventListener('click', (event) => {
  const target = event.target as Element;
  if (target.closest('[data-reload]')) return location.reload();
  // Corners and edges sit on top of tiles, so the most specific element wins.
  const hit = target.closest<SVGGElement>('[data-corner], [data-link], [data-tile]');
  if (hit) {
    const kind = hit.dataset.corner ? 'corner' : hit.dataset.link ? 'link' : 'tile';
    const index = Number(hit.dataset[kind]);
    if (!view) return;
    // A click on a spot that does nothing only lets go of the one selected.
    if (!clickable(view, { kind, index })) {
      if (selected) { selected = null; render(); }
      return;
    }
    if (view?.phase === 'play' && view.active === view.you && view.mustRaid && !view.discards.some(Boolean) && kind === 'tile') {
      if (pendingRaid || index === view.raider) return;
      raidDestination = index;
      selected = null;
      render();
      const confirmation = app.querySelector<HTMLElement>('.raider-confirmation');
      confirmation?.scrollIntoView({ block: 'nearest' });
      confirmation?.focus({ preventScroll: true });
      return;
    }
    // The second click of a double-click, where the first put down or took up a
    // piece, would undo it, or open the panel of the Outpost it built.
    if (Date.now() - moved.at < OFFERS_MOVED_MS && moved.spots.includes(`${kind} ${index}`)) return;
    // In setup and in play alike, a click places or builds a piece, and a click on
    // one placed this turn picks it up.
    if (!asksFirst(view, { kind, index })) {
      if (placementPending || connection.busy) return;
      if (kind !== 'tile' && canTakeBack(view, { kind, index })) {
        pickUp(kind, index);
        return;
      }
      const move = moveFor(view, { kind, index });
      if (move?.affordable) {
        placementPending = true;
        selected = null;
        say({ action: move.action, [kind]: index });
        render();
        return;
      }
    }
    selected = selected?.kind === kind && selected.index === index ? null : { kind, index };
    news = '.selection-panel';
    render();
    return;
  }
  const button = target.closest<HTMLButtonElement>('button[data-act]');
  if (!button || button.disabled) return;
  const act = button.dataset.act!;
  switch (act) {
    case 'chooseDiscovery': {
      const slot = Number(button.dataset.slot);
      const resource = button.dataset.resource as Resource;
      if (!view || (slot !== 0 && slot !== 1) || !RESOURCES.includes(resource) || view.supply[resource] <= (discoveryChoices[1 - slot] === resource ? 1 : 0)) return;
      discoveryChoices[slot] = resource;
      render();
      app.querySelectorAll<HTMLElement>('.resource-picker summary')[slot]?.focus();
      return;
    }
    case 'leaveLine': connection.stop(); return;
    case 'uncover': covered = false; render(); return;
    case 'playAgain':
      if (view?.phase !== 'over' || connection.phase !== 'connected') return;
      // Someone opened the lobby already: this joins it.
      if (view.nextGame) return joinNextGame();
      playAgainAsked = true;
      playAgainRefused = '';
      say({ action: 'playAgain' });
      render();
      return;
    case 'joinNext': joinNextGame(); return;
    case 'backToGame': {
      // After the server let go of an idle game's connection: the seat is still ours.
      const intent = idleReturn;
      idleReturn = null;
      if (intent && connection.phase === 'idle') connection.start(intent);
      render();
      return;
    }
    case 'returnHere': {
      // After a rejoin link that didn't work, the player chose the seat this browser holds.
      const intent = returnIntent();
      if (!intent) return;
      fatal = '';
      rejoinRefused = false;
      connection.start(intent);
      render();
      return;
    }
    case 'newTab': {
      // A button, not a link, with a code only the tab it opens can spend, so
      // the address seats nobody in one tab if it is copied or reloaded.
      const code = Math.random().toString(36).slice(2);
      save(newTabsKey(gameId), `${load(newTabsKey(gameId))} ${code}`.trim());
      // From now on this browser's tabs in the game share the device.
      save(sharedKey(gameId), '1');
      // No features string: in some browsers any, even `noopener`, opens a
      // popup window instead of a tab. The opener is cut off here instead.
      const tab = window.open(`${inviteLink()}&tab=new&n=${code}`, '_blank');
      if (tab) tab.opener = null;
      return;
    }
    case 'start':
      // A double-click must not send a second start, which would be refused. The next render brings the button back if it is still needed.
      button.disabled = true; button.textContent = 'Starting…'; say({ action: act });
      // Nor may the numbers change once the start is sent: the server would refuse it after the start.
      app.querySelectorAll<HTMLButtonElement>('[data-act="numbers"]').forEach(choice => { choice.disabled = true; });
      return;
    case 'color': say({ action: 'color', color: Number(button.dataset.color) }); return;
    case 'addBot':
    case 'removeBot':
      // A double-click must not add a second bot, or remove the bot that moves up into this seat. The next render brings the buttons back.
      app.querySelectorAll<HTMLButtonElement>('[data-act="addBot"], [data-act="removeBot"]').forEach(b => { b.disabled = true; });
      say(act === 'addBot' ? { action: 'addBot' } : { action: 'removeBot', player: Number(button.dataset.player) });
      return;
    case 'numbers': say({ action: 'numbers', numbers: button.dataset.numbers as NumberLayout }); return;
    case 'copy':
      copyLink(button, inviteLink(), () => selectLink(app.querySelector('input.link')));
      return;
    case 'copyRejoin': {
      const player = Number(button.dataset.player);
      const code = view?.players[player]?.rejoin;
      if (code) copyLink(button, rejoinLink(code), () => {
        shownRejoins.add(code);
        render();
        selectLink(app.querySelector(`input[data-rejoin="${player}"]`));
      });
      return;
    }
    case 'place':
    case 'link':
    case 'build':
    case 'upgrade': {
      if (!view || view.active !== view.you || !selected) return;
      const placement = moveFor(view, selected);
      if (!placement?.affordable || placement.action !== act || placementPending) return;
      placementPending = true;
      say({ action: act, [selected.kind]: selected.index });
      selected = null;
      return;
    }
    case 'pickup': {
      const { kind, index } = button.dataset;
      if (placementPending || connection.busy) return;
      if (kind === 'corner' || kind === 'link') pickUp(kind, Number(index));
      return;
    }
    case 'end':
      if (view?.phase === 'setup') {
        if (placementPending || connection.busy) return;
        placementPending = true;
        selected = null;
      }
      say({ action: 'end' });
      if (view?.phase === 'setup') render();
      return;
    case 'cancelRaid': raidDestination = null; render(); return;
    case 'confirmRaid': {
      const victim = app.querySelector<HTMLSelectElement>('#victim');
      if (raidDestination !== null && view && !pendingRaid) {
        pendingRaid = true;
        say({ action: 'raider', tile: raidDestination, ...(victim ? { victim: Number(victim.value) } : {}) });
      }
      render(); return;
    }
    case 'discard':
      if (view && discardProgress(view).valid) { button.disabled = true; button.textContent = 'Discarding…'; say({ action: act, resources: draft.discard }); }
      return;
    case 'playCard': {
      const card = Number(button.dataset.card);
      const kind = view?.progressCards[card]?.kind;
      if (kind === 'seizure' || kind === 'discovery') {
        selectedCard = card;
        discoveryChoices = ['', ''];
        notice = '';
        render();
      } else {
        selectedCard = null;
        say({ action: 'playCard', card });
      }
      return;
    }
    case 'confirmCard':
      if (view && selectedCard !== null && view.progressCards[selectedCard]?.kind === 'discovery' && !discoveryValid(view)) return;
      if (selectedCard !== null) say({ action: 'playCard', card: selectedCard, resource: draft.seizure, resources: discoveryBundle() });
      return;
    case 'cancelCard': selectedCard = null; render(); return;
    case 'offer':
      if (!view || tradeProblem(view, draft.give, draft.want)) return;
      say({ action: 'offer', give: draft.give, want: draft.want });
      draft.give = emptyHand();
      draft.want = emptyHand();
      return;
    case 'accept':
    case 'reject':
    case 'trade':
    case 'cancelOffer':
      // A rejection and a trade are final. The second click of a double-click must not be
      // sent again, or land on a button that has moved under it, nor may a tap meant for
      // what a new offer has just covered.
      if (Date.now() - offersMovedAt < OFFERS_MOVED_MS) return;
      button.disabled = true;
      say({ action: act, ...(act === 'cancelOffer' ? {} : { offer: Number(button.dataset.offer) }), ...(act === 'trade' ? { player: Number(button.dataset.player) } : {}) });
      return;
    case 'supply': {
      const { give, get } = draft.supplyTrades[Number(button.dataset.rate)];
      say({ action: 'supply', give, get });
      return;
    }
    default:
      say({ action: act }); // roll
  }
});

// Crossing the width where the left column ends moves the reference cards.
noLeftColumn.addEventListener('change', render);
render();
// A saved seat starts return admission now. Landing pages and invite links
// wait for a form submission, so idle visitors hold no ticket or connection.
// A rejoin link counts as a saved seat, so it is let in as a return.
// A page that reloaded itself for a new release in the middle of a create or a
// join carries on with it, so the reload costs the player nothing.
const returning = returnIntent();
const resumed = resumeIntent();
if (returning) connection.start(returning);
else if (resumed) connection.start(resumed);
else pollStatus();
