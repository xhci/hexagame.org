// Hexagame browser client: one WebSocket, one view object kept in step with
// the server, and a full re-render whenever either changes.
//
// The client only ever sends actions. The server sends the whole view when we
// take a seat (and when we ask with `sync`), then numbered updates carrying
// just what changed.
//
// This file joins the parts. It starts the page from its address, takes what
// the server sends into `ui` (state.ts), draws the page from that, and turns
// clicks into actions. What each part of the page looks like is in the file
// named for it:
//
//   front.ts            the homepage, an invite, and the cards for a game that is gone
//   lobby.ts            the lobby
//   board-svg.ts        the board
//   prompts.ts          what waits for an answer: setup, discards, the Raider, trade offers
//   progress-cards.ts   the player's Progress Cards
//   turn.ts             the turn panel, the result, and the cover on a shared device
//   players-panel.ts    the list of players
//   sidebar.ts          the player's resources, the chosen spot, trades and the log
//   reference-cards.ts  the shared supply, building costs and Points
//
// A phone has the same parts in other places (phoneTable, below): the board
// under the list of players, the hand and the turn in a bar at the bottom of
// the screen, and whatever waits for the player on top of that bar.
//
// and under them: moves.ts (what a click on the board would do), redraw.ts
// (drawing the page again around a list the player is choosing from),
// links.ts, html.ts, palette.ts and storage.ts.

import {
  type AwaySeats,
  type GameView,
  type Hand,
  type NumberLayout,
  type Resource,
  GAME_GONE,
  GAME_STARTED,
  NAME_TAKEN,
  NOT_PLAYING,
  PLAYER_HERE,
  REJOIN_GONE,
  RESOURCES,
  SEAT_MOVED,
  cleanName,
  emptyHand,
} from '../../shared/game.ts';
import { type Patch, applyPatch } from '../../shared/patch.ts';
import { releaseAction } from '../../shared/release.ts';
// Inline rather than <img>, so style.css can color it for the theme.
import logo from '../favicon.svg' with { type: 'text' };
import { boardSvg } from './board-svg.ts';
import { type ConnectionIntent, ConnectionClient } from './connection.ts';
import {
  SOURCE_LINK,
  expiredCard,
  fatalCard,
  idleCard,
  invitePage,
  landingPage,
  movedAwayCard,
  rejoiningCard,
} from './front.ts';
import { esc } from './html.ts';
import { inviteLink, rejoinLink } from './links.ts';
import { lobbyCard } from './lobby.ts';
import { asksFirst, canTakeBack, clickable, moveFor } from './moves.ts';
import { playersPanel, rejoinLinks } from './players-panel.ts';
import { discoveryBundle, discoveryValid, progressPanel } from './progress-cards.ts';
import {
  discardLimit,
  discardProgress,
  discardPrompt,
  raidVictim,
  raiderPrompt,
  setupPrompt,
  tradePrompt,
} from './prompts.ts';
import { QueueRequestError } from './queue.ts';
import { movedSpots, recentPieces } from './recent-pieces.ts';
import { redrawAround } from './redraw.ts';
import { referenceCards } from './reference-cards.ts';
import { resourceWarning } from './resource-events.ts';
import { buttonKey } from './sending.ts';
import {
  gameLog,
  piecesLeftRow,
  refusalNotice,
  resourcesPanel,
  selectionPanel,
  sidebar,
  takeBackHint,
  theftNote,
  tradeForms,
} from './sidebar.ts';
import { type Spot, address, draft, seatStore, ui } from './state.ts';
import {
  browserStore,
  collapsedCardsKey,
  forget,
  formNameKey,
  load,
  movesKey,
  nameKey,
  newTabsKey,
  reloadedForKey,
  resumeKey,
  save,
  sharedKey,
  tabKey,
  tabStore,
  tokenKey,
} from './storage.ts';
import {
  normalizeSupplyTrade,
  offerNeedsYou,
  offerNews,
  offersMoved,
  tradeAmountLimit,
  tradeProblem,
} from './trade.ts';
import { coverCard, turnControls, victoryBanner } from './turn.ts';

// ---------------------------------------------------------------- the page ---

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
/**
 * A phone: a window too narrow for any column beside the board (the
 * stylesheet's one-column layout ends at 740px). Its table is `phoneTable`.
 */
const phone = matchMedia('(max-width: 740px)');
/**
 * A phone held upright, where the stylesheet keeps the hand, the turn and
 * whatever waits for the player at the bottom of the screen, always in view.
 * On its side the screen is too short for that, and they are under the board.
 */
const docked = matchMedia('(max-width: 740px) and (min-height: 500px)');
/** Whether the player has asked for less motion: the page then moves at once where it would glide. */
const lessMotion = matchMedia('(prefers-reduced-motion: reduce)');
const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
/** This page's release, which the build wrote into index.html (shared/release.ts). */
const ownRelease = document.querySelector<HTMLMetaElement>('meta[name="hexagame-release"]')?.content ?? '';

/**
 * The moves that put down or take up a piece. For a moment after the answer
 * to one, a click where it did so does nothing (`ui.moved`).
 */
const PLACEMENTS = ['place', 'link', 'build', 'upgrade', 'pickup', 'end'];
/**
 * How long a move waits for the server's answer before the page gives up on
 * the connection and makes a new one. An answer takes a few hundredths of a
 * second on a good connection, and seconds on a poor one.
 */
const ANSWER_WAIT_MS = 10_000;
/** Long enough to cover the second click of a double-click. */
const DOUBLE_CLICK_MS = 500;

/**
 * Whether `at`, a time by performance.now(), was less than DOUBLE_CLICK_MS
 * ago. That clock never goes back, as Date.now() does when the system clock
 * is set back, so a set-back clock neither holds up a click nor lets through
 * the second click of a double-click.
 */
function justNow(at: number): boolean {
  return performance.now() - at < DOUBLE_CLICK_MS;
}

/** How long a gain or a loss stays beside its resource. */
const GAIN_SHOWN_MS = 10_000;
const STATUS_POLL_MS = 30_000;
/**
 * How often the link of a game that has started asks who is away from it:
 * the player looking at it may be waiting for their own seat to come free,
 * as they close the game where they left it open.
 */
const AWAY_POLL_MS = 8_000;
/**
 * How long a create or join that a reload interrupted is still worth carrying
 * on with. A reload takes a second or two.
 */
const RESUME_MS = 60_000;
/** The order covered news is brought into view in: the last wins a column they share, so a theft is last. */
const COVERED_NEWS_ORDER = ['.selection-panel', '.notice', '.trade-prompt', '.setup-prompt', '.resource-loss'] as const;
/** The parts of the game's table that scroll by themselves, at one window size or another. */
const SCROLLERS = ['.trade-prompt', '.sidebars', '.public-sidebar', '.personal-sidebar', '.log'];

/**
 * The refusals of a join that leave the page at the game's link, for another
 * try: a name that is taken, a game that has started, where the page offers
 * the seats of the players who are away, and one of those seats whose player
 * is back, or isn't in the game.
 */
const TRY_AGAIN_AT_THE_LINK = [NAME_TAKEN, GAME_STARTED, NOT_PLAYING, PLAYER_HERE];

/** What the server sends over the socket (backend/service.ts). Any of it may carry the server's time. */
type ServerMessage = { now?: number } & (
  | { type: 'joined'; gameId: string; token: string }
  // `event`: the move that brought it, as an update's. None on one asked for.
  | { type: 'state'; seq: number; state: GameView; event?: { player: number; action: string } }
  | { type: 'update'; seq: number; changes?: Patch; event?: { player: number; action: string } }
  | { type: 'error'; message: string }
);

// ---------------------------------------------- starting from the address ---

/** Whether this tab shares its device with another player's tab. */
const sharesDevice = () => !!ui.gameId && (ui.ownTab || !!load(sharedKey(ui.gameId)));

if (ui.gameId && address.get('tab') === 'new') {
  // `tab=new&n=<code>` makes a tab for another player once: the tab the
  // button opened spends the code. Any other load of that address (a reload,
  // or the address pasted or sent anywhere else) is an ordinary invite.
  const code = address.get('n') ?? '';
  const issued = load(newTabsKey(ui.gameId)).split(' ').filter(Boolean);
  if (code && issued.includes(code)) {
    save(newTabsKey(ui.gameId), issued.filter(c => c !== code).join(' '));
    // A new tab may inherit its opener's sessionStorage, and with it a seat
    // that's already in use. A tab for another player starts with none.
    forget(tokenKey(ui.gameId), tabStore);
    forget(nameKey(ui.gameId), tabStore);
    forget(formNameKey, tabStore);
    save(tabKey(ui.gameId), '1', tabStore);
    ui.ownTab = true;
  }
  history.replaceState(null, '', `#g=${ui.gameId}`);
}
if (ui.gameId && load(tabKey(ui.gameId), tabStore)) ui.ownTab = true;
// The address is read once, as the page starts (state.ts). A link pasted over
// the address of a page that is open changes only what follows its `#`, which
// loads nothing: the page would go on as it was, and its form would open a
// game of its own in place of the one the link is to. So the page starts
// again from the link. What the page writes to its own address
// (history.replaceState) doesn't come here.
window.addEventListener('hashchange', () => location.reload());
// A shared tab is covered as it loads too. It may load out of view, reloaded
// for a new release, or in view, when a browser that discarded it loads it
// again as someone switches to it. A page that turns out to need no cover
// drops it (dropUnneededCover).
if (sharesDevice()) ui.covered = true;

// ------------------------------------------------ what the server tells us ---

function say(message: object): void {
  connection.send(message);
}

let answerTimer = 0;
/**
 * How many whole views the page has asked for (`sync`) and not had yet.
 * Another player's move can bring a whole view in between, when it changes
 * this player's seat, so `ui.seq` alone doesn't say the wait is over.
 */
let syncsAsked = 0;

/**
 * The wait for what the page has asked of the server that is not a move: a
 * whole view, or a lobby to play again in.
 */
let askTimer = 0;

/**
 * Starts the wait for the answer to something asked that is not a move. A
 * move has a wait of its own (sendMove); without one here, a connection that
 * stalled under either would leave the page holding every button for good.
 */
function awaitAsked(): void {
  clearTimeout(askTimer);
  askTimer = window.setTimeout(notAnswered, ANSWER_WAIT_MS);
}

/** Nothing has come for what was asked: as for a move (noAnswer), the page connects again. */
function notAnswered(): void {
  if (!syncsAsked && !ui.playAgainAsked) return;
  if (connection.phase === 'connected') connection.restart();
}

/**
 * Whether the page can send a move now: none is on its way, it has a
 * connection to send one on, and it isn't waiting for a whole view, which
 * would come before the move's answer and end its wait too soon.
 */
function canSend(): boolean {
  return !ui.pending && !!ui.view && ui.seq !== null && syncsAsked === 0 && connection.phase === 'connected';
}

/**
 * Makes one of the player's moves: sends it, and draws the page again, which
 * shows on the button or the spot it was made with that it is on its way
 * (sending.ts). No other move can be made until the server answers it. False,
 * with nothing done, when no move can be sent now (canSend): a handler that
 * changes the page for its move asks canSend first.
 */
function sendMove(
  message: { action: string; [part: string]: unknown },
  from: { button?: HTMLButtonElement; spot?: Spot } = {},
): boolean {
  if (!canSend()) return false;
  const { button, spot = null } = from;
  ui.pending = {
    message,
    // A click on the board is named as the button that makes the same move would be.
    button: buttonKey(button ? button.dataset : { act: message.action, ...spot }),
    spot,
    at: performance.now(),
  };
  ui.lastMove = { button: ui.pending.button, act: button?.dataset.act ?? '', at: performance.now() };
  say(message);
  clearTimeout(answerTimer);
  answerTimer = window.setTimeout(noAnswer, ANSWER_WAIT_MS);
  render();
  return true;
}

/** The move on its way has been answered, or won't be: the player can make another. */
function settle(): void {
  ui.pending = null;
  clearTimeout(answerTimer);
}

/**
 * An offer that went out on a connection lost before its answer came, and the
 * next offer number the page had seen by then: an offer of this player's from
 * that number on, in the view the page gets back, is this one (receive).
 */
let lostOffer: { game: string; since: number; give: Hand; want: Hand } | null = null;

/**
 * The move on its way won't be answered: its connection was lost, or is let
 * go for taking too long. It may have been made all the same. Most moves show
 * that in the view the page gets back. An offer also leaves the form filled
 * in, and posting it again would replace the one already up, with any answers
 * it had, so the form is kept for that view to settle (receive).
 */
function unanswered(): void {
  const { pending, view } = ui;
  if (pending?.message.action === 'offer' && view) {
    const { give, want } = pending.message;
    lostOffer = { game: view.id, since: view.nextOfferId, give: give as Hand, want: want as Hand };
  }
  settle();
}

/** Whether two bundles of resources hold the same amounts. */
function sameBundle(a: Partial<Hand>, b: Partial<Hand>): boolean {
  return RESOURCES.every(r => (a[r] ?? 0) === (b[r] ?? 0));
}

/**
 * The server hasn't answered the move in time. The connection may have
 * stalled with the move still on it, to be made when it moves again, so
 * letting the player make it again could make it twice. Instead the page
 * connects again (ConnectionClient.restart), as after a drop: the server
 * takes nothing more from the old connection once the new one has the seat,
 * and the view that comes with that shows whether the move was made.
 */
function noAnswer(): void {
  if (!ui.pending) return;
  unanswered();
  if (connection.phase === 'connected') connection.restart();
  else render();
}

/** Notes what each resource in the hand has just gained or lost, to show beside it for a few seconds. */
function trackResourceGains(previous: GameView | null, next: GameView): void {
  const gains = ui.resourceGains;
  if (!previous || previous.id !== next.id || previous.you !== next.you) {
    for (const resource of RESOURCES) delete gains[resource];
    return;
  }
  for (const resource of RESOURCES) {
    const amount = next.hand[resource] - previous.hand[resource];
    if (amount === 0) continue;
    const expires = Date.now() + GAIN_SHOWN_MS;
    // A change the same way while the last is still shown adds to it.
    const shown = gains[resource];
    const adds = !!shown && shown.expires > Date.now() && Math.sign(shown.amount) === Math.sign(amount);
    gains[resource] = { amount: amount + (adds ? shown!.amount : 0), expires };
    window.setTimeout(() => {
      if (gains[resource]?.expires !== expires) return;
      delete gains[resource];
      const chip = app.querySelector(`[data-resource-gain="${resource}"]`);
      chip?.classList.remove('resource-received', 'resource-spent');
      chip?.querySelector('.resource-gain')?.remove();
    }, GAIN_SHOWN_MS);
  }
}

/**
 * Compares the game's move count with the highest we've seen. Lower means
 * the server restarted without the last few moves (they never reached its
 * disk); the board shown is the server's, so say what happened.
 */
function checkLostMoves(next: GameView): void {
  const { view, lostMoves } = ui;
  const moves = next.moves ?? 0;
  const seen = Math.max(Number(load(movesKey(next.id))) || 0, view?.id === next.id ? (view.moves ?? 0) : 0);
  if (moves < seen) {
    const lost = seen - moves;
    ui.lostMoves = {
      message:
        `The server restarted and lost the last ${lost === 1 ? 'move' : `${lost} moves`}. ` +
        'The board shows where play picks up again.',
      until: Math.max(seen, lostMoves?.until ?? 0),
    };
  } else if (lostMoves && (view?.id !== next.id || moves >= lostMoves.until)) {
    ui.lostMoves = null;
  }
  if (moves !== seen) save(movesKey(next.id), String(moves));
}

/** The step of setup this player is at, or '' when it isn't theirs to take. */
function setupStep(v: GameView | null): string {
  if (!v || v.phase !== 'setup' || v.active !== v.you) return '';
  return `${v.id}/${v.setupStep}/${v.setupCorner}/${v.setupLink ?? null}`;
}

/** Reconciles the supply trades last chosen with the posts and supply in a new view. */
function normalizeSupplyDrafts(v: GameView): void {
  for (const rate of [2, 3, 4]) draft.supplyTrades[rate] = normalizeSupplyTrade(v, rate, draft.supplyTrades[rate]);
}

/**
 * Takes a new view from the server and settles the UI state that depends on it.
 * `answer` says whether it is the server's answer to this player's own move, or
 * may be: a whole view asked for holds every move made so far.
 */
function receive(next: GameView, answer: boolean): void {
  const previous = ui.view;
  const lost = lostOffer;
  if (lost) {
    // The first view after the connection was lost holds every move made on
    // it. If the offer is among them (open, or already taken or ended), the
    // form starts again, as when its answer comes, unless the player has
    // changed it since. If not, it is there to post again.
    lostOffer = null;
    const posted =
      lost.game === next.id &&
      [...next.offers, ...(next.recentOffers ?? [])].some(o => o.from === next.you && o.id >= lost.since);
    if (posted && sameBundle(draft.give, lost.give) && sameBundle(draft.want, lost.want)) {
      draft.give = emptyHand();
      draft.want = emptyHand();
    }
  }
  if (ui.pending && answer) {
    if (PLACEMENTS.includes(ui.pending.message.action)) {
      ui.moved = { spots: movedSpots(previous, next), at: performance.now() };
    }
    // The offer is posted: the form starts again for the next.
    if (ui.pending.message.action === 'offer') {
      draft.give = emptyHand();
      draft.want = emptyHand();
    }
    settle();
  }
  const hadDiscard = !!previous?.discards[previous.you];
  const previousProgress = previous && previous.id === next.id ? previous.progressCards.length : null;
  const warning = resourceWarning(previous, next);
  const step = setupStep(next);
  ui.news = warning
    ? '.resource-loss'
    : step && step !== setupStep(previous)
      ? '.setup-prompt'
      : offerNews(previous, next)
        ? '.trade-prompt'
        : '';
  const turnMoved =
    !previous || previous.id !== next.id || previous.you !== next.you || previous.active !== next.active;
  if (warning) ui.theftMessage = warning;
  else if (turnMoved) ui.theftMessage = '';
  trackResourceGains(previous, next);
  ui.recent = recentPieces(ui.recent, previous, next, performance.now());
  checkLostMoves(next);
  if (offersMoved(previous, next)) ui.offersMovedAt = performance.now();
  // The game has started: the board is drawn where the lobby was (clickSpot).
  if (previous?.id === next.id && previous.phase === 'lobby' && next.phase !== 'lobby')
    ui.boardShownAt = performance.now();
  ui.view = next;

  normalizeSupplyDrafts(next);
  if (!next.mustRaid || next.active !== next.you) {
    ui.raidDestination = null;
    ui.raidVictim = null;
  }
  if (previousProgress !== null && next.progressCards.length > previousProgress) {
    ui.drawnCardIndex = next.progressCards.length - 1;
  }
  // The discard form is empty whenever a discard is first asked for, and while none is.
  if (!hadDiscard || !next.discards[next.you]) draft.discard = emptyHand();
  if (ui.selectedCard !== null) {
    // The choices of an Action Card close once it can no longer be played.
    const playable =
      next.phase === 'play' &&
      next.active === next.you &&
      !next.actionPlayed &&
      !next.progressCards[ui.selectedCard]?.revealed;
    if (!playable) ui.selectedCard = null;
  }
  ui.notice = '';
}

/**
 * The server said which release it is on. A page from another release reloads
 * itself for it, once; true says it is doing so.
 */
function reloadForRelease(serverRelease: unknown, intent: ConnectionIntent): boolean {
  const action = releaseAction(ownRelease, serverRelease, load(reloadedForKey, tabStore));
  if (action === 'stale') ui.outdated = true;
  if (action !== 'reload') return false;
  save(reloadedForKey, serverRelease as string, tabStore);
  // With nowhere to remember it, nothing would stop a second reload, and a third.
  if (load(reloadedForKey, tabStore) !== serverRelease) {
    ui.outdated = true;
    return false;
  }
  // A saved seat brings the new page back to its game by itself. A create or
  // a join has only what was typed, so the new page is handed it.
  if (intent.kind !== 'return') save(resumeKey, JSON.stringify({ at: Date.now(), intent }), tabStore);
  location.reload();
  return true;
}

/** The attempt to get into a game has ended, and the server won't be asked again. */
function attemptFailed(intent: ConnectionIntent, error: Error): void {
  ui.notice = error.message;
  if (intent.kind === 'return') {
    // Only a 410 says the seat or link is gone; any other refusal leaves the
    // link standing, so it doesn't offer the browser's other seat.
    const gone = error instanceof QueueRequestError && error.status === 410;
    // Its words say when the game went with it.
    if (gone && error.message === GAME_GONE) return gameGone();
    if (gone && 'token' in intent.message) {
      // The game is there, and the seat is another browser's now: its player
      // came back there. What the game's link shows takes the page's place,
      // with the server's words: the seats of the players who are away,
      // this one among them once that browser has gone.
      forget(tokenKey(intent.message.gameId), seatStore());
      forget(nameKey(intent.message.gameId), seatStore());
      ui.view = null;
      pollStatus();
      render();
      return;
    }
    if (gone && 'rejoin' in intent.message) refuseRejoin();
    ui.view = null;
    ui.fatal = ui.notice;
    ui.notice = '';
  }
  render();
}

/** The server gave this page a seat: its token is kept where the seat belongs. */
function joined(gameId: string, token: string): void {
  clearTimeout(ui.statusTimer);
  // A seat comes with its whole view. A sync asked for on a connection the
  // page has since let go of will never be answered.
  syncsAsked = 0;
  // Play again moved this connection to the lobby it opened. A tab with a
  // seat of its own keeps that one to itself too.
  ui.playAgainAsked = false;
  ui.playAgainRefused = '';
  if (ui.ownTab && ui.gameId && gameId !== ui.gameId) save(tabKey(gameId), '1', tabStore);
  ui.gameId = gameId;
  // A rejoin link sent the token this page held. The server keeps it only
  // when the link was for that seat; a new one means the link took
  // someone else's seat, which stays with this tab so the browser's own
  // seat is left alone.
  if (ui.rejoinCode && !ui.ownTab) {
    const held = load(tokenKey(gameId));
    if (held && held !== token) {
      ui.ownTab = true;
      save(tabKey(gameId), '1', tabStore);
      // The browser's own seat is played in another tab on this device.
      save(sharedKey(gameId), '1');
    }
  }
  save(tokenKey(gameId), token, seatStore());
  // The rejoin code is spent: from here on the saved token brings this browser back.
  ui.rejoinCode = '';
  history.replaceState(null, '', `#g=${gameId}`);
}

/**
 * Applies a numbered update to the view. False if it wasn't applied: a whole
 * view is on its way, or an update was missed and the whole view is asked for.
 */
function applyUpdate(update: Extract<ServerMessage, { type: 'update' }>): boolean {
  const { view, seq } = ui;
  if (seq === null) return false;
  if (!view || update.seq !== seq + 1) {
    // We missed something: stop applying updates and fetch the whole view.
    // It may have been the answer to a move on its way: the view answers that.
    ui.seq = null;
    syncsAsked++;
    say({ action: 'sync' });
    awaitAsked();
    return false;
  }
  ui.seq = update.seq;
  receive(update.changes ? applyPatch(view, update.changes) : view, answers(update.event, view.you));
  return true;
}

/**
 * Whether the change the server says `event` brought is the answer to the
 * move on its way: that move, made by this player, in seat `you`. In play
 * the others' moves arrive all the time. The server makes one move at a
 * time, and answers it before it tells anyone of the next.
 */
function answers(event: { player: number; action: string } | undefined, you: number): boolean {
  const { pending } = ui;
  return !!pending && event?.player === you && event.action === pending.message.action;
}

/** The game has expired: every seat this browser holds in it is forgotten, and the page says so. */
function gameGone(): void {
  const { view, gameId } = ui;
  // A game we sat in (open now, or reclaimable after a reload) has expired;
  // otherwise this is a dead invite link.
  if (view) ui.expired = view.phase === 'over' ? 'finished' : 'idle';
  else if (gameId && load(tokenKey(gameId), seatStore())) ui.expired = 'unknown';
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
  ui.fatal = GAME_GONE;
  ui.view = null;
  ui.notice = '';
  ui.lostMoves = null;
  connection.stop();
  render();
}

/**
 * The server refused something, in `reason`'s words. True if the page has
 * already been drawn for it: the game is gone, the seat has moved, or Play
 * again was refused.
 */
function refused(reason: string): boolean {
  // A refusal answers the move on its way. If the page is waiting for a whole
  // view, no other move goes out until it comes (canSend).
  settle();
  if (reason === GAME_GONE) {
    gameGone();
    return true;
  }
  if (reason === SEAT_MOVED) {
    // Another tab took this seat with our token. Stop here: reconnecting
    // would take it back, and the two tabs would trade it for ever.
    ui.movedAway = true;
    ui.view = null;
    ui.notice = '';
    connection.stop();
    render();
    return true;
  }
  if (ui.playAgainAsked) {
    // The banner says why, beside the button.
    ui.playAgainAsked = false;
    ui.playAgainRefused = reason;
    render();
    return true;
  }
  if (reason === REJOIN_GONE) refuseRejoin();
  // What can be put right at the game's link leaves the page there; anything else before we have a game ends the attempt.
  if (!ui.view && !TRY_AGAIN_AT_THE_LINK.includes(reason)) ui.fatal = reason;
  // The page says a game has started in its own words, over the seats it offers.
  else if (!ui.view && reason === GAME_STARTED) ui.seats = { started: true, away: ui.seats?.away ?? [] };
  else ui.notice = reason;
  // A create or join refused before we have a game (a dead link, a full
  // lobby): don't hold a connection open for nothing.
  if (!ui.view) {
    connection.stop();
    void refreshStatus();
  }
  return false;
}

function serverSaid(message: ServerMessage): void {
  if (typeof message.now === 'number') ui.clockOffset = message.now - Date.now();
  if (message.type === 'joined') {
    joined(message.gameId, message.token);
    // The seat's whole view comes straight after (backend/service.ts). Drawn
    // in between, the page would show "Rejoining your game…" for a moment,
    // in place of the form, on its way to the lobby.
    return;
  }
  if (message.type === 'state') {
    const { event, state } = message;
    ui.seq = message.seq;
    // One asked for holds every move made so far, so it answers the move on
    // its way too, and so does one this player's own move brought. One that
    // another player's move brought, by changing this player's seat, may have
    // come before the server read the move on its way: that waits still.
    if (!event) syncsAsked = Math.max(0, syncsAsked - 1);
    receive(state, !event || answers(event, state.you));
    rememberName(state);
  } else if (message.type === 'update') {
    if (!applyUpdate(message)) return;
  } else if (message.type === 'error') {
    if (refused(message.message)) return;
  }
  // Another player's click opened the lobby just before ours: join theirs.
  if (ui.playAgainAsked && ui.view?.phase === 'over' && ui.view.nextGame) return joinNextGame();
  if (message.type === 'error') ui.news = '.notice';
  render();
}

const connection = new ConnectionClient({
  url: wsUrl,
  changed: render,
  interrupted: () => {
    ui.seq = null; // rejoining brings a fresh full view
    syncsAsked = 0; // which answers any asked for on the old connection
    // A move on its way may or may not have been made. The view the page gets
    // back with says which, and the player can make it again if it wasn't.
    unanswered();
    ui.playAgainAsked = false;
    ui.playAgainRefused = ''; // it may not hold by the time we're back
  },
  release: reloadForRelease,
  failed: attemptFailed,
  idle: intent => {
    ui.idleReturn = intent;
    ui.notice = '';
  },
  message: serverSaid,
});

// A page in the back-forward cache may return, so it keeps its attempt.
window.addEventListener('pagehide', event => {
  if (!event.persisted) connection.stop(true);
});

// ------------------------------------------- getting into a game, and back ---

/**
 * How this page gets back into its game without a name: a rejoin link, which
 * names the seat to take, or else the seat token saved for this page. A rejoin
 * link also carries the token this page holds, if any, so the server can tell
 * whether the link is for that seat and keep its token.
 */
function returnIntent(): ConnectionIntent | null {
  const { gameId, rejoinCode } = ui;
  if (!gameId) return null;
  const token = load(tokenKey(gameId), seatStore());
  if (rejoinCode) {
    const held = token ? { held: token } : {};
    return { kind: 'return', message: { action: 'join', gameId, rejoin: rejoinCode, ...held } };
  }
  if (token) return { kind: 'return', message: { action: 'join', gameId, token } };
  return null;
}

/**
 * The create or join this tab was making when it reloaded itself for a new
 * release, if that was just now and it still fits this page: a join is for
 * the game in the address. It is used once.
 */
function resumeIntent(): ConnectionIntent | null {
  const { gameId } = ui;
  const saved = load(resumeKey, tabStore);
  forget(resumeKey, tabStore);
  if (!saved) return null;
  try {
    const { at, intent } = JSON.parse(saved);
    const message = intent?.message;
    const stale = typeof at !== 'number' || Math.abs(Date.now() - at) > RESUME_MS;
    if (stale) return null;
    const forThisGame = intent.kind === 'join' && gameId && message?.gameId === gameId;
    // A seat chosen from those of the players who are away.
    if (forThisGame && typeof message.returnAs === 'string') {
      return { kind: 'join', message: { action: 'join', gameId, returnAs: message.returnAs } };
    }
    if (typeof message?.name !== 'string') return null;
    if (intent.kind === 'create' && !gameId) {
      return { kind: 'create', message: { action: 'create', name: message.name } };
    }
    if (forThisGame) return { kind: 'join', message: { action: 'join', gameId, name: message.name } };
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
  ui.rejoinCode = '';
  ui.rejoinRefused = true;
}

/**
 * Leaves the finished game for the lobby a player opened from it, and joins
 * that like an invite, through the line, under the name this player had. If
 * the name is taken there, the join form asks for another. A seat this
 * browser already holds there is returned to instead.
 */
function joinNextGame(): void {
  const { view } = ui;
  const next = view?.phase === 'over' ? view.nextGame : undefined;
  if (!view || !next) return;
  const name = view.players[view.you].name;
  const { nextToken } = view;
  // A move still on its way in the finished game gets no answer the page will
  // hear: the connection it went out on is let go here, with no `interrupted`.
  // Its wait ends now, or it would hold every button in the lobby until its
  // time ran out, and then drop the lobby's connection (noAnswer).
  settle();
  connection.stop();
  ui.playAgainAsked = false;
  ui.playAgainRefused = '';
  // A tab with a seat of its own keeps its seat in the lobby to itself too.
  if (ui.ownTab) save(tabKey(next.id), '1', tabStore);
  // A browser that shares its device here shares it there, so the tab with
  // its own seat still covers.
  if (sharesDevice()) save(sharedKey(next.id), '1');
  // This player opened the lobby, but the page never heard the answer that
  // gave it the seat's token there: the finished game's view had it kept.
  if (nextToken && !load(tokenKey(next.id), seatStore())) save(tokenKey(next.id), nextToken, seatStore());
  save(formNameKey, name, seatStore());
  ui.gameId = next.id;
  ui.rejoinCode = '';
  ui.seats = null;
  ui.view = null;
  ui.seq = null;
  ui.selected = null;
  ui.notice = '';
  ui.lostMoves = null;
  history.replaceState(null, '', `#g=${ui.gameId}`);
  connection.start(returnIntent() ?? { kind: 'join', message: { action: 'join', gameId: ui.gameId, name } });
  render();
}

/** Why the server would take nothing of this name (shared/game.ts, cleanName), in its words, or '' if it would. */
function nameProblem(name: string): string {
  try {
    cleanName(name);
    return '';
  } catch (error) {
    return (error as Error).message;
  }
}

/** Saves the seat's player's name (storage.ts, nameKey). */
function rememberName(next: GameView): void {
  const name = next.players[next.you].name;
  if (load(nameKey(next.id), seatStore()) !== name) save(nameKey(next.id), name, seatStore());
}

/**
 * Whether the page is showing the name form (the landing page or an invite
 * link), which is what /status is for.
 */
function showingNameForm(): boolean {
  return !ui.view && !ui.fatal && !returnIntent();
}

/** Asks the server what it is pausing, for the name form, and of a game's link, who is away from the game. */
async function refreshStatus(): Promise<void> {
  try {
    // An invite link asks about its own game, so that a server made of several
    // processes answers for the one that holds it.
    const { gameId } = ui;
    const url = gameId ? `/status?game=${encodeURIComponent(gameId)}` : '/status';
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) return;
    const { creating, joining, game, gone } = await response.json();
    // The link is to a game the server no longer has. Said now, in place of a
    // form whose player would wait in line to hear it. An attempt under way
    // hears it from the server itself.
    if (gone === true && gameId === ui.gameId && showingNameForm() && connection.phase === 'idle') return gameGone();
    // The answer says of its game whether it has started and who is away from it.
    const seats: AwaySeats | null =
      gameId === ui.gameId && game && Array.isArray(game.away) ? { started: !!game.started, away: game.away } : null;
    const same =
      ui.creatingPaused === !creating &&
      ui.joiningPaused === !joining &&
      JSON.stringify(seats) === JSON.stringify(ui.seats);
    if (same) return;
    ui.creatingPaused = !creating;
    ui.joiningPaused = !joining;
    const started = !!ui.seats?.started;
    ui.seats = seats;
    // A game that has started is asked about more often, from now on.
    if (started !== !!seats?.started) pollStatus();
    render();
  } catch {
    // Unreachable: offer the form anyway, and the socket's retries will show it.
  }
}

/**
 * Keeps the name form's view of /status current, so Create or Join comes back
 * on its own, and the seats of the players who are away follow who is.
 */
function pollStatus(): void {
  clearTimeout(ui.statusTimer);
  if (!showingNameForm()) return;
  // Coming back to the tab asks again, but not if we just did.
  if (document.visibilityState === 'visible' && Date.now() - ui.statusAskedAt > 5000) {
    ui.statusAskedAt = Date.now();
    void refreshStatus();
  }
  const every = ui.seats?.started ? AWAY_POLL_MS : STATUS_POLL_MS;
  ui.statusTimer = window.setTimeout(pollStatus, every * (0.75 + Math.random() / 2));
}

// --------------------------------------------- the cover on a shared device ---

/**
 * In view, a cover with nothing to hide comes off: on the lobby or the join
 * form, so a table that follows them comes in front of its player. "Rejoining
 * your game…" keeps it, since the table may be next.
 */
function dropUnneededCover(): void {
  if (!ui.covered || document.visibilityState !== 'visible') return;
  const nothingToHide = ui.view ? ui.view.phase === 'lobby' : !returnIntent();
  if (nothingToHide) ui.covered = false;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    // Covered as the tab goes out of view, not as it comes back, so the
    // player's hand never shows for an instant to whoever holds the device
    // next.
    if (!ui.covered && sharesDevice()) {
      ui.coveredScroll = keepScroll();
      ui.covered = true;
      render();
    }
    return;
  }
  dropUnneededCover();
  pollStatus();
  // Our turn may have come while the tab was hidden and its timers slowed.
  connection.checkQueue();
});

// --------------------------------------------------------------- rendering ---

/**
 * Notes how far each part of the table is scrolled, and returns what puts
 * that back once the table is rebuilt.
 */
function keepScroll(): () => void {
  const kept = SCROLLERS.flatMap(selector => {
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

/**
 * Scrolls a prompt or a card into view, if it is on the page, and gives it the
 * focus. With `shown`, it is in view already and the page stays where it is:
 * what a phone keeps at the bottom of its screen.
 */
function bringUp(element: HTMLElement | null, block: ScrollLogicalPosition, shown = false): void {
  if (!element) return;
  if (!shown) element.scrollIntoView({ block });
  element.focus({ preventScroll: true });
}

/**
 * The step of the player's own turn that is made on the board: a starting
 * piece to place, the Raider to move, a free Path to build. '' while their
 * next move is anywhere else, or isn't theirs.
 */
function boardStep(v: GameView): string {
  if (v.active !== v.you) return '';
  if (v.phase === 'setup') return setupStep(v);
  if (v.phase !== 'play' || v.discards.some(Boolean)) return '';
  return v.mustRaid ? 'raider' : v.freePaths ? 'free paths' : '';
}

/**
 * On a phone held upright, brings the board back when the player has scrolled
 * it off the top of the screen and their next move is on it. Nothing else
 * moves the page there but the player.
 */
function showBoard(): void {
  const board = app.querySelector<HTMLElement>('.board-wrap');
  if (!board || board.getBoundingClientRect().top >= 0) return;
  window.scrollTo({ top: 0, behavior: lessMotion.matches ? 'auto' : 'smooth' });
}

/**
 * A page's markup without where each offer's bar is in its countdown, which
 * differs every time the bar is drawn.
 */
const withoutTimers = (html: string) => html.replace(/<span class="offer-timer"[^>]*>/g, '');

/**
 * The connection's state, for the header, while the page is getting back into
 * the game it shows. Without one, the form or the card under the title says
 * how getting in is going, in its own words.
 */
function connectionStatus(): string {
  if (!connection.busy) return '';
  const position = connection.line?.position;
  const text = position
    ? `in line: #${position}`
    : connection.refusal === 'full'
      ? 'server full, retrying…'
      : connection.refusal
        ? 'too many connections, retrying…'
        : 'connecting…';
  return `<span class="conn">${text}</span>`;
}

/** The card that stands in for everything else once the page has stopped following a game, or '' if it hasn't. */
function stoppedCard(): string {
  if (ui.expired) return expiredCard(ui.expired);
  if (ui.movedAway) return movedAwayCard();
  if (ui.idleReturn) return idleCard();
  if (ui.fatal) return fatalCard();
  return '';
}

/** With no game on the page: the wait to get back into one, an invite's form, or the homepage. */
function frontPage(): string {
  if (returnIntent()) return rejoiningCard(connection);
  return ui.gameId ? invitePage(connection) : landingPage(connection);
}

/**
 * The game on a phone. The list of players and the board are at the top of
 * the page, and nothing above the board changes height, so the board stays
 * where it is whatever happens. The hand and the turn are a bar that stays at
 * the bottom of the screen. What waits for the player or has news for them
 * (a prompt, an offer, a chosen spot's panel, the result) sits on top of that
 * bar, over the page, and takes no room in it. Everything else is under the
 * board. `pageNews` is what a wider page says above its table.
 *
 * The open offers are on top of the bar only while one is the player's
 * business: one to answer, one they made, or one they accepted. Offers that
 * are none of those are the first thing under the board, where they cover
 * nothing.
 */
function phoneTable(v: GameView, pageNews: string): string {
  const news = pageNews + refusalNotice(v) + theftNote();
  const offers = tradePrompt(v);
  const offersUp = v.offers.some(o => o.from === v.you || o.accepted?.includes(v.you) || offerNeedsYou(v, o));
  const waiting = discardPrompt(v) + setupPrompt(v) + raiderPrompt(v) + (offersUp ? offers : '') + selectionPanel(v);
  const result = victoryBanner(v, connection.phase === 'connected');
  const myTurn = v.phase !== 'over' && v.active === v.you;
  return (
    '<div class="table phone">' +
    `<div class="turn-bar">${playersPanel(v, false)}</div>` +
    `<div class="board-area"><div class="board-wrap">${boardSvg(v)}</div></div>` +
    '<aside class="dock" aria-label="Your hand and turn">' +
    `<div class="dock-sheets">${news}${waiting}${result}</div>` +
    `<div class="dock-bar${myTurn ? ' my-turn' : ''}">${resourcesPanel(v, true)}${turnControls(v)}</div></aside>` +
    '<aside class="below" aria-label="Cards, trades and the game log">' +
    `${rejoinLinks(v)}${offersUp ? '' : offers}${piecesLeftRow(v)}${takeBackHint(v)}${progressPanel(v)}${tradeForms(v)}${referenceCards(v)}${gameLog(v)}</aside>` +
    `<div class="theme-slot">${SOURCE_LINK}</div></div>`
  );
}

/** The game: the prompts and cards every player may read, this player's own column, the turn, and the board. */
function gameTable(v: GameView): string {
  const prompts = discardPrompt(v) + setupPrompt(v) + raiderPrompt(v) + tradePrompt(v) + progressPanel(v);
  const narrow = noLeftColumn.matches;
  const turnBar = victoryBanner(v, connection.phase === 'connected') + turnControls(v) + playersPanel(v);
  return (
    '<div class="table"><div class="sidebars">' +
    '<aside class="public-sidebar" aria-label="Shared game information">' +
    `${prompts}${narrow ? '' : referenceCards(v)}</aside>` +
    `<aside class="personal-sidebar" aria-label="Your hand and actions">${sidebar(v, narrow)}</aside></div>` +
    `<div class="turn-bar">${turnBar}</div>` +
    `<div class="board-area"><div class="board-wrap">${boardSvg(v)}</div></div>` +
    `<div class="theme-slot">${SOURCE_LINK}</div></div>`
  );
}

function render(): void {
  // A list of one of the forms keeps the focus when the page is drawn again.
  const focused = document.activeElement as HTMLElement | null;
  const { draft: form, resource } = focused?.dataset ?? {};
  const focusKey = form ? `[data-draft="${form}"]${resource ? `[data-resource="${resource}"]` : ''}` : '';
  ui.heldList = (form === 'give' || form === 'want') && resource ? `${form} ${resource}` : '';
  // The landing page re-renders when the connection or /status changes; keep what's been typed.
  const nameInput = app.querySelector<HTMLInputElement>('input[name="name"]');
  const typedName = nameInput?.value;
  const nameFocused = !!nameInput && nameInput === focused;
  const pickerFocused = !!themePicker && themePicker.contains(focused);
  dropUnneededCover();

  const { view } = ui;
  const stopped = stoppedCard();
  const gameOpen = !!view && view.phase !== 'lobby';
  /**
   * Whether the cover is in the table's place. The table is not drawn under
   * it but left out, so nothing from the hand is on the page at all.
   */
  const coverOn = !stopped && gameOpen && ui.covered;
  /** Whether the page is a phone's table, which has what the page says above a table inside it. */
  const onPhone = !stopped && gameOpen && !coverOn && phone.matches;
  /** Whether that table's prompts are in view wherever the page is scrolled to. */
  const inView = onPhone && docked.matches;

  // Another game's table, or another seat's, starts from its top.
  const table = gameOpen ? `${view.id}/${view.you}` : '';
  const newTable = !!table && table !== ui.tableShown;
  if (table !== ui.tableShown) ui.coveredScroll = null;
  // Out from under the cover, the table is scrolled as it was when the cover went on.
  const restoreScroll = table && table === ui.tableShown && !coverOn ? (ui.coveredScroll ?? keepScroll()) : null;
  if (!coverOn) ui.coveredScroll = null;
  ui.tableShown = table;
  app.classList.toggle('game-open', gameOpen);
  // The player's name tells one player's tab from another's.
  // Off a game, the page's own title, which search engines show.
  document.title = view ? `${view.players[view.you].name} · Hexagame` : FRONT_TITLE;
  const setupEnd = '.setup-turn [data-act="end"]:enabled';
  const setupEndWasOpen = !!app.querySelector(setupEnd);
  const discardWasVisible = !!app.querySelector('#required-discard');
  const raiderWasVisible = !!app.querySelector('#required-raider');
  const panelWasVisible = !!app.querySelector('.selection-panel');
  const coverWasOn = ui.coverDrawn;

  const status = connectionStatus();
  // Reloading for the server's release didn't bring it. Loading the page again is still the fix.
  const outdated = ui.outdated
    ? '<p class="notice outdated" role="status">This page is out of date and may not work properly. ' +
      '<button data-reload>Reload it</button></p>'
    : '';
  const lostMoves = view && ui.lostMoves ? `<p class="lost-moves" role="status">${esc(ui.lostMoves.message)}</p>` : '';
  let html: string;
  if (onPhone) {
    // Nothing is above a phone's table, so nothing that comes and goes moves its board.
    html = '<h1 class="visually-hidden">Hexagame</h1>' + phoneTable(view, status + outdated + lostMoves);
  } else {
    let body: string;
    if (stopped) body = stopped;
    else if (!view) body = frontPage();
    else if (view.phase === 'lobby') body = lobbyCard(view);
    else body = coverOn ? coverCard(view) : gameTable(view);
    // During play the board gets the header's room: the name is kept for
    // screen readers only, and the header shows just a connection status.
    const header = gameOpen
      ? `<h1 class="visually-hidden">Hexagame</h1>${status ? `<header>${status}</header>` : ''}`
      : `<header><h1>${logo}Hexagame</h1>${view ? status : ''}</header>`;
    html = header + outdated + lostMoves + body;
  }
  // An update that changes nothing on the cover leaves it on the page, so its
  // button keeps the focus and an offer's bar runs on.
  if (!(coverOn && coverWasOn && withoutTimers(html) === withoutTimers(ui.drawnHtml))) {
    // The same table drawn again leaves a list the player is choosing from
    // on the page (redraw.ts). Anything else is drawn whole.
    const list = restoreScroll && focusKey && focused instanceof HTMLSelectElement ? focused : null;
    if (!(list && redrawAround(app, list, focusKey, html))) app.innerHTML = html;
    ui.drawnHtml = html;
  }
  ui.coverDrawn = coverOn;
  if (themePicker) {
    const slot = app.querySelector('.theme-slot');
    // The picker goes above the link, which is part of the slot's markup.
    if (slot) slot.prepend(themePicker);
    else if (themePicker.parentElement !== document.body) document.body.prepend(themePicker);
    if (pickerFocused) themePicker.querySelector('select')?.focus({ preventScroll: true });
  }
  // A phone's bar lies over the bottom of its page, with whatever is on top of
  // it. The browser is told how much of the screen that is, so what it scrolls
  // into view stops above the bar and not under it.
  const dock = inView ? app.querySelector<HTMLElement>('.dock') : null;
  document.documentElement.style.scrollPaddingBottom = dock ? `${dock.offsetHeight}px` : '';

  if (coverOn) {
    // What an update would bring into view, and a new prompt or card would
    // scroll to, waits for the table. Each update's is kept, not only the last.
    if (ui.news) ui.coveredNews.add(ui.news);
    ui.news = '';
    // The button takes the focus as the cover goes on, so a key can take it
    // off, and keeps it when the cover is drawn again.
    const button = app.querySelector<HTMLElement>('[data-act="uncover"]');
    if (
      button &&
      button !== document.activeElement &&
      !pickerFocused &&
      (!coverWasOn || focused?.dataset?.act === 'uncover')
    ) {
      button.focus({ preventScroll: true });
    }
    return;
  }

  // Before the calls below that scroll to a card or a prompt on purpose.
  restoreScroll?.();
  // The page itself too, which the lobby may have left scrolled.
  if (newTable) window.scrollTo(0, 0);
  const step = gameOpen ? boardStep(view) : '';
  if (inView && step && step !== ui.boardStepShown) showBoard();
  ui.boardStepShown = step;
  for (const selector of COVERED_NEWS_ORDER) {
    if (ui.coveredNews.has(selector)) reveal(selector);
  }
  ui.coveredNews.clear();
  if (ui.news) reveal(ui.news);
  // A selected spot's panel may come with a later update, such as the roll.
  else if (restoreScroll && !panelWasVisible && !coverWasOn) reveal('.selection-panel');
  ui.news = '';
  // Not a list that stayed on the page: it has the focus still, and a phone
  // may open a list that is given it.
  const refocused = focusKey ? app.querySelector<HTMLElement>(focusKey) : null;
  if (refocused !== document.activeElement) refocused?.focus({ preventScroll: true });
  const nextName = app.querySelector<HTMLInputElement>('input[name="name"]');
  if (nextName && typedName !== undefined) {
    nextName.value = typedName;
    if (nameFocused) nextName.focus();
  }
  if (ui.drawnCardIndex !== null) {
    bringUp(app.querySelector<HTMLElement>(`#progress-card-${ui.drawnCardIndex}`), 'center');
    ui.drawnCardIndex = null;
  }
  if (!setupEndWasOpen && !inView) {
    // Where the turn panel can be scrolled out of view: show that the turn still has to be ended.
    app.querySelector<HTMLElement>(setupEnd)?.closest('.turn-controls')!.scrollIntoView({ block: 'nearest' });
  }
  if (!discardWasVisible) bringUp(app.querySelector<HTMLElement>('#required-discard'), 'start', inView);
  if (!raiderWasVisible && !app.querySelector('#required-discard')) {
    bringUp(app.querySelector<HTMLElement>('#required-raider'), 'start', inView);
  }
}

// ------------------------------------------------------------------ events ---

function pickUp(kind: 'corner' | 'link', index: number, button?: HTMLButtonElement): void {
  if (!canSend()) return;
  ui.selected = null;
  sendMove({ action: 'pickup', [kind]: index }, { button, spot: { kind, index } });
}

/** Copies a link and says so on the button. Where the browser won't, `refused` shows it to copy by hand. */
function copyLink(button: HTMLButtonElement, link: string, refused: () => void): void {
  if (!navigator.clipboard) return refused();
  navigator.clipboard.writeText(link).then(() => {
    button.textContent = 'Copied';
  }, refused);
}

/** Selects the text of a link box, ready to copy. */
function selectLink(input: HTMLInputElement | null): void {
  input?.focus();
  input?.select();
}

app.addEventListener(
  'toggle',
  event => {
    const details = event.target as HTMLDetailsElement;
    if (!details.isConnected) return;
    const cardKind = details.dataset.cardToggle;
    if (cardKind) {
      if (details.open) ui.collapsedCards.delete(cardKind);
      else ui.collapsedCards.add(cardKind);
      save(collapsedCardsKey, [...ui.collapsedCards].join(','));
      return;
    }
    // One of Resource Discovery's lists opens downwards, where there may be no room for it.
    if (details.open && details.classList.contains('resource-picker')) {
      details.scrollIntoView({ block: 'nearest' });
      return;
    }
    const panel = details.dataset.panel;
    if (!panel) return;
    if (details.open) ui.expandedPanels.add(panel);
    else ui.expandedPanels.delete(panel);
  },
  true,
);

app.addEventListener('submit', event => {
  event.preventDefault();
  const form = event.target as HTMLFormElement;
  const name = (new FormData(form).get('name') as string).trim();
  save(formNameKey, name, seatStore());
  if (connection.phase !== 'idle') return;
  // The form's own check passes a name of spaces, and the server keeps
  // nothing of some others. Refused there, such a name ends the attempt, after
  // a wait in line for it: so it is refused here, with the form still up.
  const unusable = nameProblem(name);
  if (unusable) {
    ui.notice = unusable;
    render();
    return;
  }
  const intent: ConnectionIntent =
    form.dataset.form === 'join'
      ? { kind: 'join', message: { action: 'join', gameId: ui.gameId, name } }
      : { kind: 'create', message: { action: 'create', name } };
  ui.notice = '';
  connection.start(intent);
});

app.addEventListener('input', event => {
  const input = event.target as HTMLInputElement | HTMLSelectElement;
  const key = input.dataset.draft;
  const { view } = ui;
  if (key === 'give' || key === 'want' || key === 'discard') {
    const resource = input.dataset.resource as Resource;
    let limit = 99;
    if (view) {
      limit =
        key === 'discard'
          ? discardLimit(view, resource)
          : tradeAmountLimit(view, key, resource, draft.give, draft.want);
    }
    draft[key][resource] = Math.max(0, Math.min(limit, Math.floor(Number(input.value)) || 0));
    if (key !== 'discard' || view) render();
  } else if (key === 'supplyGive' || key === 'supplyGet') {
    const side = key === 'supplyGive' ? 'give' : 'get';
    draft.supplyTrades[Number(input.dataset.resource)][side] = input.value as Resource;
    if (view) normalizeSupplyDrafts(view);
    render();
  } else if (key === 'seizure') {
    draft.seizure = input.value as Resource;
  } else if (key === 'victim') {
    ui.raidVictim = Number(input.value);
  }
});

/**
 * A click on the board. Where one click is enough it places, builds or picks
 * up a piece; otherwise it chooses the spot, whose panel has the button.
 */
function clickSpot(spot: Spot): void {
  const { view } = ui;
  const { kind, index } = spot;
  if (!view) return;
  // The second click of a double-click on Start, or on the cover's button,
  // when the board has just been drawn in its place: in setup it would place
  // an Outpost the player never chose.
  if (justNow(ui.boardShownAt)) return;
  // A click on a spot that does nothing only lets go of the one selected.
  if (!clickable(view, spot)) {
    if (ui.selected) {
      ui.selected = null;
      render();
    }
    return;
  }
  const movingRaider =
    view.phase === 'play' && view.active === view.you && view.mustRaid && !view.discards.some(Boolean);
  if (movingRaider && kind === 'tile') {
    if (ui.pending || index === view.raider) return;
    // Another tile has its own list, which starts from its first player.
    if (index !== ui.raidDestination) ui.raidVictim = null;
    ui.raidDestination = index;
    ui.selected = null;
    render();
    bringUp(app.querySelector<HTMLElement>('.raider-confirmation'), 'nearest', docked.matches);
    return;
  }
  // The second click of a double-click, where the first put down or took up a
  // piece, would undo it, or open the panel of the Outpost it built.
  if (justNow(ui.moved.at) && ui.moved.spots.includes(`${kind} ${index}`)) return;
  // In setup and in play alike, a click places or builds a piece, and a click on
  // one placed this turn picks it up.
  if (!asksFirst(view, spot)) {
    if (!canSend()) return;
    if (kind !== 'tile' && canTakeBack(view, spot)) {
      pickUp(kind, index);
      return;
    }
    const move = moveFor(view, spot);
    if (move?.affordable) {
      ui.selected = null;
      sendMove({ action: move.action, [kind]: index }, { spot });
      return;
    }
  }
  const again = ui.selected?.kind === kind && ui.selected.index === index;
  ui.selected = again ? null : spot;
  ui.news = '.selection-panel';
  render();
}

/** "+ Open a tab for another player": opens the lobby's invite in a tab that will keep a seat of its own. */
function openTabForAnotherPlayer(): void {
  const { gameId } = ui;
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
}

/** A click on a button. Its `data-act` says what it does; one with no case of its own here is sent as it is. */
function press(button: HTMLButtonElement): void {
  const act = button.dataset.act!;
  const { view } = ui;
  // The second click of a double-click on a button that has just made a move.
  // Its answer may have come between the two clicks, and left the button to be
  // pressed again: Draw card, or a supply trade, would be made twice. In setup
  // it turns "Pick up Path" into "Pick up Outpost", which would take that too.
  const { lastMove } = ui;
  const again =
    buttonKey(button.dataset) === lastMove.button ||
    (act === 'pickup' && lastMove.act === 'pickup' && view?.phase === 'setup');
  if (justNow(lastMove.at) && again) return;
  switch (act) {
    // Getting into a game, and back into one.

    case 'leaveLine':
      connection.stop();
      return;
    case 'backToGame': {
      // After the server let go of an idle game's connection: the seat is still ours.
      const intent = ui.idleReturn;
      ui.idleReturn = null;
      if (intent && connection.phase === 'idle') connection.start(intent);
      render();
      return;
    }
    case 'returnAs': {
      // At the game's link, in a browser with no seat: the player chose themselves from those who are away.
      const returnAs = button.dataset.name;
      if (!returnAs || !ui.gameId || connection.phase !== 'idle') return;
      ui.notice = '';
      connection.start({ kind: 'join', message: { action: 'join', gameId: ui.gameId, returnAs } });
      render();
      return;
    }
    case 'returnHere': {
      // After a rejoin link that didn't work, the player chose the seat this browser holds.
      const intent = returnIntent();
      if (!intent) return;
      ui.fatal = '';
      ui.rejoinRefused = false;
      connection.start(intent);
      render();
      return;
    }
    case 'uncover':
      ui.covered = false;
      ui.boardShownAt = performance.now();
      render();
      return;

    // The lobby.

    case 'copy':
      copyLink(button, inviteLink(), () => selectLink(app.querySelector('input.link')));
      return;
    case 'copyRejoin': {
      const player = Number(button.dataset.player);
      const code = view?.players[player]?.rejoin;
      if (!code) return;
      copyLink(button, rejoinLink(code), () => {
        ui.shownRejoins.add(code);
        render();
        selectLink(app.querySelector(`input[data-rejoin="${player}"]`));
      });
      return;
    }
    case 'newTab':
      openTabForAnotherPlayer();
      return;
    // Until the server answers, no other move can be made (sendMove). So the
    // second click of a double-click sends no second start, and the numbers
    // can't change once the start is sent.
    case 'addBot':
    case 'removeBot': {
      // An answer can come before the second click of a double-click, which
      // would add a second bot, or remove the bot that moves up into the seat.
      if (justNow(ui.seatsPressedAt)) return;
      let move: { action: string; [part: string]: unknown } = { action: 'addBot' };
      if (act === 'removeBot') {
        // A Remove names the bot on its button: another player's Remove may move
        // it up a seat before the server reads this one. The seat it is in now
        // goes too, for a server that takes a bot by its seat.
        const { name } = button.dataset;
        const player = view?.players.findIndex(p => p.bot && p.name === name) ?? -1;
        if (player < 0) return;
        move = { action: 'removeBot', player, name };
      }
      if (sendMove(move, { button })) ui.seatsPressedAt = performance.now();
      return;
    }
    case 'color':
      sendMove({ action: 'color', color: Number(button.dataset.color) }, { button });
      return;
    case 'numbers':
      sendMove({ action: 'numbers', numbers: button.dataset.numbers as NumberLayout }, { button });
      return;
    case 'start':
      sendMove({ action: act }, { button });
      return;

    // Pieces.

    case 'place':
    case 'link':
    case 'build':
    case 'upgrade': {
      const spot = ui.selected;
      if (!view || view.active !== view.you || !spot) return;
      const placement = moveFor(view, spot);
      if (!placement?.affordable || placement.action !== act || !canSend()) return;
      // The panel closes, and the board marks the spot until the piece is on it.
      ui.selected = null;
      sendMove({ action: act, [spot.kind]: spot.index }, { spot });
      return;
    }
    case 'pickup': {
      const { kind, index } = button.dataset;
      if (kind === 'corner' || kind === 'link') pickUp(kind, Number(index), button);
      return;
    }
    case 'end':
      if (!canSend()) return;
      if (view?.phase === 'setup') ui.selected = null;
      sendMove({ action: 'end' }, { button });
      return;

    // The Raider and discards.

    case 'cancelRaid':
      ui.raidDestination = null;
      ui.raidVictim = null;
      render();
      return;
    case 'confirmRaid': {
      if (ui.raidDestination === null || !view) return;
      const victim = raidVictim(view, ui.raidDestination);
      sendMove({ action: 'raider', tile: ui.raidDestination, ...(victim === null ? {} : { victim }) }, { button });
      return;
    }
    case 'discard':
      if (!view || !discardProgress(view).valid) return;
      sendMove({ action: act, resources: { ...draft.discard } }, { button });
      return;

    // Progress Cards.

    case 'playCard': {
      const card = Number(button.dataset.card);
      const kind = view?.progressCards[card]?.kind;
      if (kind === 'seizure' || kind === 'discovery') {
        // These two ask what to take first.
        ui.selectedCard = card;
        ui.discoveryChoices = ['', ''];
        ui.notice = '';
        render();
        // The choices open under the cards, which may be past the end of the
        // window or under a phone's bar. Out of view, the button seems to do nothing.
        bringUp(app.querySelector<HTMLElement>('.card-options'), 'nearest');
      } else {
        if (!canSend()) return;
        ui.selectedCard = null;
        sendMove({ action: 'playCard', card }, { button });
      }
      return;
    }
    case 'chooseDiscovery': {
      const slot = Number(button.dataset.slot);
      const resource = button.dataset.resource as Resource;
      if (!view || (slot !== 0 && slot !== 1) || !RESOURCES.includes(resource)) return;
      // The other choice may have taken the supply's last one.
      if (view.supply[resource] <= (ui.discoveryChoices[1 - slot] === resource ? 1 : 0)) return;
      ui.discoveryChoices[slot] = resource;
      render();
      app.querySelectorAll<HTMLElement>('.resource-picker summary')[slot]?.focus();
      return;
    }
    case 'confirmCard': {
      const card = ui.selectedCard;
      if (card === null) return;
      if (view && view.progressCards[card]?.kind === 'discovery' && !discoveryValid(view)) return;
      sendMove({ action: 'playCard', card, resource: draft.seizure, resources: discoveryBundle() }, { button });
      return;
    }
    case 'cancelCard':
      ui.selectedCard = null;
      render();
      return;

    // Trades.

    case 'offer':
      if (!view || tradeProblem(view, draft.give, draft.want)) return;
      // The form keeps the offer until its answer (receive): a refusal leaves it to be put right.
      sendMove({ action: 'offer', give: { ...draft.give }, want: { ...draft.want } }, { button });
      return;
    case 'accept':
    case 'reject':
    case 'trade':
    case 'cancelOffer':
      // A rejection and a trade are final. The second click of a double-click must not be
      // sent again, or land on a button that has moved under it, nor may a tap meant for
      // what a new offer has just covered.
      if (justNow(ui.offersMovedAt)) return;
      sendMove(
        {
          action: act,
          ...(act === 'cancelOffer' ? {} : { offer: Number(button.dataset.offer) }),
          ...(act === 'trade' ? { player: Number(button.dataset.player) } : {}),
        },
        { button },
      );
      return;
    case 'supply': {
      const { give, get } = draft.supplyTrades[Number(button.dataset.rate)];
      sendMove({ action: 'supply', give, get }, { button });
      return;
    }

    // Once the game is over.

    case 'playAgain':
      if (view?.phase !== 'over' || connection.phase !== 'connected') return;
      // Someone opened the lobby already: this joins it.
      if (view.nextGame) return joinNextGame();
      ui.playAgainAsked = true;
      ui.playAgainRefused = '';
      say({ action: 'playAgain' });
      awaitAsked();
      render();
      return;
    case 'joinNext':
      joinNextGame();
      return;

    default:
      sendMove({ action: act }, { button }); // roll, buyProgress
  }
}

app.addEventListener('click', event => {
  const target = event.target as Element;
  if (target.closest('[data-reload]')) return location.reload();
  // Corners and edges sit on top of tiles, so the most specific element wins.
  const hit = target.closest<SVGGElement>('[data-corner], [data-link], [data-tile]');
  if (hit) {
    const kind = hit.dataset.corner ? 'corner' : hit.dataset.link ? 'link' : 'tile';
    return clickSpot({ kind, index: Number(hit.dataset[kind]) });
  }
  const button = target.closest<HTMLButtonElement>('button[data-act]');
  if (button && !button.disabled) press(button);
});

// ------------------------------------------------------------------- start ---

// Crossing the width where the left column ends moves the reference cards,
// and crossing the one where a phone's table starts changes the whole table.
noLeftColumn.addEventListener('change', render);
phone.addEventListener('change', render);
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
