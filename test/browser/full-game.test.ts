// npm run test:browser
//
// One whole game in real browsers, against the built server (dist/server.js):
// three players, each in a browser of their own, from the landing page to
// "You win!". Every move is a click or a choice on a page, as a player would
// make it. What the players do is decided by player.ts, from the view the
// server sent their page.
//
// The server's dice are fixed (DICE_SEED), so the game is the same one every
// time, and ../full-game.test.ts plays it against the rules alone.
//
// Needs Playwright's Chromium: npx playwright install --only-shell chromium
// A failed run leaves a picture of each page in test-results/. With
// KEEP_PICTURES=1 a run that passes does too.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { type Browser, type BrowserContext, type Locator, type Page, chromium } from 'playwright';
import { testServer } from '../../scripts/test-server.mjs';
import {
  type GameView,
  type PieceKind,
  CARD_NAMES,
  NAME_MAX,
  PIECE_LIMITS,
  RESOURCES,
  WIN_POINTS,
  emptyHand,
  piecesLeft,
} from '../../shared/game.ts';
import { applyPatch } from '../../shared/patch.ts';
import { movedSpots } from '../../web/src/recent-pieces.ts';
import {
  mostWanted,
  offerShortfalls,
  offersMoved,
  tradeNumberProblem,
  tradeProblem,
  tradeShortfall,
} from '../../web/src/trade.ts';
import { type Played, type Table, PLAYERS, SEED, STEPS, playGame } from './game.ts';

/**
 * A desktop, a window too narrow for the left column, and a phone: the
 * stylesheet's three layouts. Ada's name is as long as a name can be, and
 * wide, so every page shows one that its narrowest places have no room for.
 */
const SEATS = [
  { name: `Ada ${'W'.repeat(NAME_MAX - 4)}`, viewport: { width: 1280, height: 800 } },
  { name: 'Ben', viewport: { width: 900, height: 700 } },
  { name: 'Cy', viewport: { width: 390, height: 844 } },
];

/** The seat on the phone, whose board must stay where it is down the page all game. */
const PHONE = 2;

/**
 * The page ignores a click on an offer's button for half a second after the
 * offers move, so that a double-click can't answer twice. A player who has
 * read the offer is past that; so is this, with a little to spare.
 */
const OFFERS_SETTLE_MS = 600;

/**
 * A click on a corner or an edge does nothing for half a second after the
 * page's last click put a piece down there or took one up, so that a
 * double-click can't undo itself. A player who means to click there again is
 * past that; so is this.
 */
const PIECE_SETTLE_MS = 600;

/**
 * A button that has just made a move does nothing for half a second, so that
 * the second click of a double-click can't make it again once the answer has
 * come. A player who means to press it again, for a second trade with the
 * supply or a second card, is past that; so is this.
 */
const BUTTON_SETTLE_MS = 600;

/**
 * A click on the board does nothing for half a second after the board takes
 * the lobby's place, so that the second click of a double-click on Start
 * can't place an Outpost. A player who means to place one is past that; so is
 * this.
 */
const BOARD_SETTLE_MS = 600;

/** How long a move may take to come back from the server and reach every page. */
const MOVE_TIMEOUT_MS = 10_000;

/** After this many turns the first player reloads their page, and must be back in their seat. */
const RELOAD_AFTER_TURN = 10;

/** Where a failed run leaves a picture of each page. CI keeps them. */
const FAILURE_DIRECTORY = 'test-results';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** One player's browser, and the view the server has sent it. */
interface Seat {
  name: string;
  page: Page;
  /** The page's view, rebuilt here from the messages the page has handled. */
  view: GameView | null;
  /** When this seat's offer buttons last moved. */
  offersMovedAt: number;
  /** When a piece last came or went at each corner and edge, as 'corner 12' or 'link 30'. */
  spotsMovedAt: Map<string, number>;
  /** When each button that can be pressed again was last pressed, by its name here. */
  pressedAt: Map<string, number>;
}

const server = await testServer({ DICE_SEED: String(SEED) });
let browser: Browser;
const seats: Seat[] = [];

/** Anything a page logged as an error (a refused script or connection is logged so), or threw. */
const pageErrors: string[] = [];

/** Refusals from the server. The players only make moves the rules allow, so there are none. */
const refusals: string[] = [];

before(async () => {
  await server.start();
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await server.dispose();
});

/** A browser of its own for one player: nothing stored is shared with the others. */
async function openSeat({ name, viewport }: (typeof SEATS)[number]): Promise<Seat> {
  const context: BrowserContext = await browser.newContext({ viewport });
  // The page keeps its view to itself. Each message it gets from the server
  // is noted here as well, in the same step in which the page handles it, so
  // whatever has been read from this list is already on the screen.
  await context.addInitScript(() => {
    const frames: string[] = ((window as any).__frames = []);
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        this.addEventListener('message', event => frames.push(event.data));
      }
    };
  });
  const page = await context.newPage();
  page.on('pageerror', error => pageErrors.push(`${name}: ${error}`));
  page.on('console', message => {
    if (message.type() === 'error') pageErrors.push(`${name}: ${message.text()}`);
  });
  const seat: Seat = { name, page, view: null, offersMovedAt: 0, spotsMovedAt: new Map(), pressedAt: new Map() };
  seats.push(seat);
  return seat;
}

/** Brings a seat's view up to what its page has handled. */
async function sync(seat: Seat): Promise<void> {
  const frames: string[] = await seat.page.evaluate(() => (window as any).__frames?.splice(0) ?? []);
  for (const frame of frames) {
    const message = JSON.parse(frame);
    if (message.type === 'error') refusals.push(`${seat.name}: ${message.message}`);
    const next: GameView | null =
      message.type === 'state'
        ? message.state
        : message.type === 'update' && message.changes && seat.view
          ? applyPatch(seat.view, message.changes)
          : seat.view;
    if (next !== seat.view && offersMoved(seat.view, next!)) seat.offersMovedAt = Date.now();
    if (next !== seat.view) {
      for (const spot of movedSpots(seat.view, next!)) seat.spotsMovedAt.set(spot, Date.now());
    }
    seat.view = next;
  }
}

/** Waits until a seat's page has a view of which `done` is true. */
async function until(seat: Seat, done: (view: GameView) => boolean, what: string): Promise<GameView> {
  for (const deadline = Date.now() + MOVE_TIMEOUT_MS; ; await sleep(5)) {
    await sync(seat);
    assert.deepEqual(refusals, [], 'the server refused a move');
    if (seat.view && done(seat.view)) return seat.view;
    assert.ok(Date.now() < deadline, `${seat.name}'s page never showed ${what}`);
  }
}

/** The number of moves the game has had, which every page's view carries. */
let moves = 0;

/** How far down its page the phone's board was when the game started, once it has. */
let boardStart: number | null = null;

/**
 * Checks that the phone's board is where it was when the game started. On a
 * phone the page scrolls, so anything that came or went above the board would
 * move it under the player's finger: a prompt, an offer, the turn passing.
 */
async function checkPhoneBoard(): Promise<void> {
  const at = await seats[PHONE].page.evaluate(() => {
    const board = document.querySelector('.board-wrap');
    return board ? Math.round(board.getBoundingClientRect().top + window.scrollY) : null;
  });
  if (at === null) return;
  boardStart ??= at;
  assert.equal(at, boardStart, `where the board is on the phone's page after ${moves} moves`);
}

/**
 * Does something on a player's page that is one move of the game, and waits
 * until every page has it.
 */
async function move(player: number, what: string, onPage: (page: Page) => Promise<void>): Promise<void> {
  const seat = seats[player];
  await onPage(seat.page);
  moves = (await until(seat, view => (view.moves ?? 0) > moves, what)).moves!;
  for (const other of seats) await until(other, view => (view.moves ?? 0) >= moves, what);
  await checkPhoneBoard();
  if (seats.some(other => other.view!.offers.length)) await checkRedNotes();
}

/** How many red notes about missing cards the pages have shown. */
let redNotes = 0;

/**
 * Checks that each page shows in red the notes about missing cards its view
 * calls for, and nothing else.
 */
async function checkRedNotes(): Promise<void> {
  for (const seat of seats) {
    const view = seat.view!;
    const red = await seat.page.evaluate(() =>
      Array.from(document.querySelectorAll('.offer-note.shortfall'), note => note.textContent!).sort(),
    );
    assert.deepEqual(
      red,
      view.offers.flatMap(offer => offerShortfalls(view, offer)).sort(),
      `${seat.name}'s red notes after ${moves} moves`,
    );
    redNotes += red.length;
  }
}

/** Waits out the half second in which a seat's offer buttons take no click. */
async function offersSettled(player: number): Promise<void> {
  await sleep(Math.max(0, seats[player].offersMovedAt + OFFERS_SETTLE_MS - Date.now()));
}

/** Presses a button that can be pressed again, once the half second in which the page ignores that is past. */
async function pressAgain(player: number, name: string, press: () => Promise<void>): Promise<void> {
  const { pressedAt } = seats[player];
  await sleep(Math.max(0, (pressedAt.get(name) ?? 0) + BUTTON_SETTLE_MS - Date.now()));
  await press();
  pressedAt.set(name, Date.now());
}

/**
 * Clicks a corner or an edge, once the half second in which the page ignores a
 * click there is past.
 */
async function clickSpot(player: number, kind: 'corner' | 'link', index: number): Promise<void> {
  const movedAt = seats[player].spotsMovedAt.get(`${kind} ${index}`);
  if (movedAt !== undefined) await sleep(Math.max(0, movedAt + PIECE_SETTLE_MS - Date.now()));
  await spot(seats[player].page, kind, index).click();
}

/** A corner, an edge or a tile of the board. The click lands on its middle. */
const spot = (page: Page, kind: 'corner' | 'link' | 'tile', index: number) => page.locator(`[data-${kind}="${index}"]`);

const button = (within: Page | Locator, name: string | RegExp) => within.getByRole('button', { name, exact: true });

/**
 * Gives a list of one of a page's forms the focus, as it has while a player
 * chooses from it, and marks it so that `checkHeld` knows it again. Returns
 * what the list shows.
 */
async function hold(list: Locator): Promise<string> {
  await list.focus();
  return list.evaluate((element: HTMLSelectElement) => {
    (element as any).held = true;
    return element.value;
  });
}

/**
 * Checks that a list is still the one `hold` marked, has the focus still, and
 * shows `value`. A browser closes a list that is taken off the page, and a
 * phone's may open one that is given the focus. So a list that the page
 * replaced while a player had it open would close under their finger, and
 * might come up again by itself.
 */
async function checkHeld(list: Locator, value: string, when: string): Promise<void> {
  const { name, ...held } = await list.evaluate((element: HTMLSelectElement) => ({
    // A list inside its label, as the Raider's is, has no aria-label of its own.
    name: element.getAttribute('aria-label') ?? `#${element.id}`,
    kept: (element as any).held === true,
    focused: document.activeElement === element,
    value: element.value,
  }));
  assert.deepEqual(held, { kept: true, focused: true, value }, `the list ${name} ${when}`);
}

/** Chooses from a list as a player does, and checks that the page drawn for the choice left the list where it was. */
async function choose(list: Locator, value: string): Promise<void> {
  await hold(list);
  await list.selectOption(value);
  await checkHeld(list, value, `once ${value} was chosen from it`);
}

/**
 * Checks that all of something is where its player can see it: on the screen,
 * inside whatever scrolls around it, and above the bar a phone keeps at the
 * bottom of its screen. What opens out of view looks to its player like a
 * button that did nothing.
 */
async function checkInView(part: Locator, what: string): Promise<void> {
  const hidden = await part.evaluate(element => {
    const { top, bottom } = element.getBoundingClientRect();
    let from = 0;
    let to = window.innerHeight;
    for (let around = element.parentElement; around; around = around.parentElement) {
      if (!/auto|scroll/.test(getComputedStyle(around).overflowY)) continue;
      const edges = around.getBoundingClientRect();
      from = Math.max(from, edges.top);
      to = Math.min(to, edges.bottom);
    }
    const bar = document.querySelector('.phone .dock');
    if (bar && getComputedStyle(bar).position === 'sticky') to = Math.min(to, bar.getBoundingClientRect().top);
    return Math.round(Math.max(0, from - top) + Math.max(0, bottom - to));
  });
  assert.equal(hidden, 0, `how many pixels of ${what} are out of view`);
}

/**
 * Scrolls a phone's page until a button is as low on the screen as it can be
 * pressed: just above the bar. There is then no room under it, and what it
 * opens there is out of view until the page brings it up. Clicking the button
 * where it happened to be would leave that to chance.
 */
async function lowOnScreen(pressed: Locator): Promise<void> {
  await pressed.evaluate(element => {
    const bar = document.querySelector('.phone .dock');
    if (!bar || getComputedStyle(bar).position !== 'sticky') return;
    window.scrollBy(0, element.getBoundingClientRect().bottom - bar.getBoundingClientRect().top + 4);
  });
}

/** How many times a page has shown a number its player asked for that no hand could pay any more. */
let pastWanted = 0;

/** How many times a player has taken out a number they offered once the last of its cards was gone. */
let heldEmptied = 0;

/**
 * Checks a list of the offer form from which a player chose to ask for `most`,
 * once the hands they could trade with have changed. It is the list it was. It
 * offers what those hands could pay now. A number past that is still the one
 * it shows, marked, and the form says in red why the offer can't be posted.
 */
async function checkWanted(seat: Seat, list: Locator, most: number): Promise<void> {
  const view = seat.view!;
  const now = mostWanted(view);
  await checkHeld(list, String(most), 'once the hands it is limited by changed');
  assert.deepEqual(
    await list.evaluate((element: HTMLSelectElement) => Array.from(element.options, option => option.text)),
    [...Array.from({ length: now + 1 }, (_, n) => String(n)), ...(most > now ? [String(most)] : [])],
    `what ${seat.name}'s page lets them ask for after ${moves} moves`,
  );
  const asked = { ...emptyHand(), clay: most };
  assert.deepEqual(
    await seat.page.locator('#trade-feedback').evaluate(note => [note.textContent, note.className === 'shortfall']),
    [tradeProblem(view, emptyHand(), asked), tradeShortfall(view, emptyHand(), asked)],
    `why ${seat.name} can't post an offer after ${moves} moves, and whether it is in red`,
  );
  if (most > now) {
    assert.ok(await button(seat.page, /^(Post|Replace your) offer$/).isDisabled());
    // The list shows the number crossed out, and says why.
    assert.equal(await list.evaluate(element => getComputedStyle(element).textDecorationLine), 'line-through');
    assert.equal(await list.getAttribute('title'), tradeNumberProblem(view, 'want', 'clay', emptyHand(), asked));
    pastWanted++;
  }
}

/** What a player's page shows of the game, to hold against the view the server sent it. */
function shown(page: Page) {
  return page.evaluate(() => {
    const texts = (selector: string) =>
      Array.from(document.querySelectorAll(selector), element => element.textContent!.trim());
    return {
      title: document.title,
      turn: texts('.turn-title')[0] ?? null,
      names: texts('.scoreboard li:not(.scoreboard-head) .name'),
      points: texts('.scoreboard li:not(.scoreboard-head) .points > b').map(Number),
      hand: texts('.my-resources-panel .chip > b').map(Number),
      toPlace: texts('.pieces-left .piece > b').map(Number),
      outposts: document.querySelectorAll('.corner.owned').length,
      paths: document.querySelectorAll('.link.owned').length,
      // The most the offer form lets the player ask for, of each resource.
      wanted: Array.from(
        document.querySelectorAll<HTMLSelectElement>('select[data-draft="want"]'),
        list => list.options.length - 1,
      ),
      // The resources the offer form won't let the player give. A list that has
      // the focus stays one that can be opened until the page is drawn without
      // it, so one with nothing left to choose counts.
      locked: Array.from(
        document.querySelectorAll<HTMLSelectElement>('select[data-draft="give"]'),
        list => list.disabled || (list === document.activeElement && list.options.length === 1),
      ),
      // A refusal, a lost connection, moves the server lost, a page from another release.
      trouble: texts('.notice, .conn, .lost-moves'),
      // Nothing on the page is wider than the window.
      overflows: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
}

/** Checks every page against its player's view. Called when nothing is on its way. */
async function checkPages(): Promise<void> {
  for (const seat of seats) {
    const view = seat.view!;
    const active = view.players[view.active ?? view.winner!];
    assert.deepEqual(
      await shown(seat.page),
      {
        title: `${seat.name} · Hexagame`,
        turn: view.phase === 'over' ? null : view.active === view.you ? 'Your turn' : `${active.name}’s turn`,
        names: view.players.map(player => player.name),
        points: view.players.map(player => player.points),
        hand: RESOURCES.map(resource => view.hand[resource]),
        toPlace: (Object.keys(PIECE_LIMITS) as PieceKind[]).map(kind => piecesLeft(view, view.you, kind)),
        outposts: view.corners.filter(corner => corner.owner !== null).length,
        paths: view.links.filter(link => link.owner !== null).length,
        wanted: view.phase === 'play' ? RESOURCES.map(() => mostWanted(view)) : [],
        // With nothing chosen in the form, the ones the player has none of.
        locked: view.phase === 'play' ? RESOURCES.map(resource => !view.hand[resource]) : [],
        trouble: [],
        overflows: false,
      },
      `${seat.name}'s page after ${moves} moves`,
    );
  }
}

/**
 * Takes the page of the player in seat `leaving` off the game and brings it
 * back, as a dropped connection does. `check` runs while the player in seat
 * `watching` has been shown that they are away, and again once that player
 * has been shown that they are back.
 */
async function awayAndBack(watching: number, leaving: number, check: (when: string) => Promise<void>): Promise<void> {
  const seat = seats[leaving];
  const address = seat.page.url();
  await seat.page.goto('about:blank');
  await until(seats[watching], view => !view.players[leaving].connected, `${seat.name} away`);
  await check(`while ${seat.name} was away`);
  seat.view = null;
  await seat.page.goto(address);
  await until(seat, view => (view.moves ?? 0) === moves, `the game, back in ${seat.name}'s seat`);
  await until(seats[watching], view => view.players[leaving].connected, `${seat.name} back`);
  await check(`once ${seat.name} was back`);
}

/**
 * Whether a player has held the list of whom the Raider steals from, with
 * another than its first chosen, while another player left and came back.
 */
let raidListHeld = false;

/** The players' moves, made on their pages. */
const table: Table = {
  view: async player => seats[player].view!,

  placeOutpost: (player, corner) => move(player, 'the starting Outpost', () => clickSpot(player, 'corner', corner)),
  placePath: (player, link) => move(player, 'the starting Path', () => clickSpot(player, 'link', link)),
  pickUpOutpost: player => move(player, 'the Outpost picked up', page => button(page, 'Pick up Outpost').click()),
  roll: player => move(player, 'the roll', page => button(page, 'Roll dice').click()),

  async endTurn(player) {
    await move(player, 'the turn ended', page => button(page, 'End turn').click());
    await checkPages();
  },

  discard: (player, cards) =>
    move(player, 'the discard', async page => {
      for (const resource of RESOURCES) {
        if (cards[resource]) await choose(page.getByLabel(`${resource} to discard`), String(cards[resource]));
      }
      await button(page, /^Discard \d+ cards$/).click();
    }),

  moveRaider: (player, tile, victim) =>
    move(player, 'the Raider moved', async page => {
      await spot(page, 'tile', tile).click();
      if (victim !== undefined) {
        const list = page.locator('#victim');
        await choose(list, String(victim));
        // The first time a player chooses another than the first, another player
        // leaves and comes back while the list is held. The page is drawn again
        // for each, and the list stays as it is, with the player chosen.
        if (!raidListHeld && (await list.locator('option').first().getAttribute('value')) !== String(victim)) {
          raidListHeld = true;
          await awayAndBack(player, (player + 1) % seats.length, when => checkHeld(list, String(victim), when));
        }
      }
      await button(page, victim === undefined ? 'Move the Raider' : 'Move and steal').click();
    }),

  async build(player, step) {
    // Another player is asking for as many cards as this one holds when the building takes some.
    const asking = seats[(player + 1) % seats.length];
    const list = asking.page.getByLabel('Request clay', { exact: true });
    const most = mostWanted(asking.view!);
    await choose(list, String(most));
    // The builder is offering all it holds of a resource the building takes.
    const spent = step.do === 'upgrade' ? 'grain' : 'clay';
    const offered = seats[player].page.getByLabel(`Give ${spent}`, { exact: true });
    // None to offer when a Progress Card pays for the Path.
    const had = seats[player].view!.hand[spent];
    if (had) await choose(offered, String(had));
    await move(player, `the ${step.do}`, async page => {
      // A click builds. One on an Outpost built this turn opens its panel instead,
      // to choose between a Town and picking it up.
      await (step.do === 'path' ? clickSpot(player, 'link', step.link) : clickSpot(player, 'corner', step.corner));
      const panel = page.locator('.selection-panel');
      if (step.do === 'upgrade' && (await panel.count())) await button(panel, 'Upgrade to Town').click();
    });
    // The building that wins the game takes the form off every page.
    if (asking.view!.phase !== 'play') return;
    await checkWanted(asking, list, most);
    await choose(list, '0');
    // The builder takes that number out. With none of the resource left the
    // list has nothing to choose, and is still not shut under its player.
    if (!had) return;
    await choose(offered, '0');
    assert.ok(!(await offered.isDisabled()), 'the list its player has just chosen from');
    if (!seats[player].view!.hand[spent]) heldEmptied++;
  },

  pickUp: (player, step) =>
    move(player, `the ${step.do} picked up`, async page => {
      // A click on a piece placed this turn picks it up, or turns a Town back
      // into an Outpost. One on an Outpost that could also become a Town opens
      // its panel instead.
      await (step.do === 'path' ? clickSpot(player, 'link', step.link) : clickSpot(player, 'corner', step.corner));
      const panel = page.locator('.selection-panel');
      if (await panel.count()) await button(panel, 'Pick up Outpost').click();
    }),

  supply: (player, { rate, give, get }) =>
    move(player, 'the supply trade', async page => {
      await choose(page.getByLabel(`Give resource at ${rate}:1`), give);
      await choose(page.getByLabel(`Receive resource at ${rate}:1`), get);
      await pressAgain(player, `supply ${rate}`, () => button(page, `Trade ${rate} ${give} for 1 ${get}`).click());
    }),

  async offer(player, give, want) {
    // The other players each have a list of their own form open as the offer reaches their page:
    // one that gives, or one that asks where its player has none to give, since that list can't be opened.
    const lists = seats
      .filter((_, other) => other !== player)
      .map(seat => seat.page.getByLabel(`${seat.view!.hand[give] ? 'Give' : 'Request'} ${give}`, { exact: true }));
    const before: string[] = [];
    for (const list of lists) before.push(await hold(list));
    await move(player, 'the offer', async page => {
      await choose(page.getByLabel(`Give ${give}`, { exact: true }), '1');
      await choose(page.getByLabel(`Request ${want}`, { exact: true }), '1');
      // What is on one side of the offer can't be chosen on the other.
      assert.ok(await page.getByLabel(`Request ${give}`, { exact: true }).isDisabled());
      assert.ok(await page.getByLabel(`Give ${want}`, { exact: true }).isDisabled());
      await button(page, 'Post offer').click();
    });
    for (const [i, list] of lists.entries()) await checkHeld(list, before[i], 'once another player’s offer came');
  },

  async withdraw(player) {
    await offersSettled(player);
    await move(player, 'the offer withdrawn', page => button(page, 'Withdraw').click());
  },

  async answer(player, _offer, accept) {
    await offersSettled(player);
    await move(player, 'the answer', page =>
      button(page.locator('.trade-prompt'), accept ? 'Accept' : 'Reject').click(),
    );
  },

  async trade(player, _offer, partner) {
    await offersSettled(player);
    await move(player, 'the trade', page => button(page, `Trade with ${seats[partner].name}`).click());
  },

  buyCard: player =>
    move(player, 'the Progress Card', page =>
      pressAgain(player, 'buyProgress', () => button(page, /^Draw card · \d+ left$/).click()),
    ),

  playCard: (player, { kind, resource, resources }) =>
    move(player, `the ${CARD_NAMES[kind]} played`, async page => {
      const play = button(page, `Play ${CARD_NAMES[kind]}`);
      if (kind === 'cavalry' || kind === 'freePaths') return play.click();
      await lowOnScreen(play);
      await play.click();
      const options = page.locator('.card-options');
      // What the card asks opens under the cards, and is brought to where the player sees it.
      await checkInView(options, `what ${CARD_NAMES[kind]} asks, once its Play button was pressed`);
      assert.ok(await options.evaluate(element => element === document.activeElement), 'it has the focus');
      if (kind === 'seizure') await options.getByLabel('Choose one resource type').selectOption(resource);
      else {
        for (const [slot, chosen] of resources.entries()) {
          const list = options.locator('.resource-picker').nth(slot);
          // Heard on the list itself, so after the page has heard it on the way down.
          const opened = list.evaluate(
            element =>
              new Promise<void>(resolve => element.addEventListener('toggle', () => resolve(), { once: true })),
          );
          await list.locator('summary').click();
          await opened;
          await checkInView(list, `the list for resource ${slot + 1}, once it was opened`);
          await options.locator(`[data-slot="${slot}"][data-resource="${chosen}"]`).click();
        }
      }
      await button(options, 'Play').click();
    }),
};

/**
 * From the landing page to a started game: one player creates it, the others
 * follow its invite link.
 */
async function sitDown(): Promise<void> {
  // One after another, so that the seats are in the order the players join in.
  for (const seat of SEATS) await openSeat(seat);
  const [ada, ben, cy] = seats;
  await ada.page.goto(server.origin);
  await ada.page.getByLabel('Your name').fill(ada.name);
  await button(ada.page, 'Create game').click();
  await ada.page.getByRole('heading', { name: 'Waiting for players' }).waitFor();
  assert.ok(await button(ada.page, 'Needs 2 more players to start').isDisabled());
  const invite = await ada.page.getByLabel('Invite link').inputValue();

  for (const seat of [ben, cy]) {
    await seat.page.goto(invite);
    await seat.page.getByLabel('Your name').fill(seat.name);
    await button(seat.page, 'Join game').click();
    await seat.page.getByRole('heading', { name: 'Waiting for players' }).waitFor();
  }
  for (const seat of seats) await until(seat, view => view.players.length === PLAYERS, 'all three players');

  // Ben takes a color, and the others see that it is taken.
  await move(1, 'Ben’s color', page => page.getByRole('button', { name: 'Lavender' }).click());
  assert.equal(await ben.page.getByRole('button', { name: 'Lavender' }).getAttribute('aria-pressed'), 'true');
  assert.ok(await ada.page.getByRole('button', { name: 'Lavender taken' }).isDisabled());

  // Any player can start the game: Cy does, on the phone.
  await move(2, 'the game started', page => button(page, 'Start game').click());
  await sleep(BOARD_SETTLE_MS);
  await checkPages();
}

/** The first player loads the page again, and is back in their seat with the game as it stands. */
async function reload(): Promise<void> {
  const seat = seats[0];
  seat.view = null;
  await seat.page.reload();
  await until(seat, view => (view.moves ?? 0) === moves, 'the game after a reload');
  await seat.page.locator('.board').waitFor();
  await checkPages();
}

/** Leaves a picture of every page as it is now, where it can be looked at afterwards. */
async function keepPictures(): Promise<void> {
  mkdirSync(FAILURE_DIRECTORY, { recursive: true });
  for (const seat of seats) {
    await seat.page
      .screenshot({ path: `${FAILURE_DIRECTORY}/full-game-${seat.name}.png`, fullPage: true })
      .catch(() => {});
  }
}

test('three players in three browsers play a whole game against the built server', { timeout: 240_000 }, async () => {
  let played: Played;
  try {
    await sitDown();
    played = await playGame(table, async turns => {
      if (turns === RELOAD_AFTER_TURN) await reload();
    });
    await checkPages();

    // The game is over on every page, and each says who won.
    const winner = seats[played.winner];
    for (const seat of seats) {
      const banner = seat.page.locator('.victory-banner');
      assert.equal(
        await banner.getByRole('heading').textContent(),
        seat === winner ? 'You win!' : `${winner.name} wins!`,
      );
      assert.match(
        (await banner.textContent())!,
        new RegExp(`${seat.view!.players[played.winner].points} points · Winning total: ${WIN_POINTS}`),
      );
      assert.equal(await seat.page.locator('.turn-controls').count(), 0);
    }
    // The game had each kind of step, so each was made on a page.
    assert.deepEqual(
      STEPS.filter(step => !played.steps[step]),
      [],
    );
    assert.ok(redNotes > 0, 'no page showed a red note, so none was checked');
    assert.ok(pastWanted > 0, 'no page showed a number past what could be asked for, so none was checked');
    assert.ok(heldEmptied > 0, 'no player emptied a list for a resource they had run out of, so none was checked');
    assert.ok(raidListHeld, 'no player chose another than the first to steal from, so no such list was held');
    assert.deepEqual(pageErrors, [], 'a page logged an error');
    assert.deepEqual(refusals, [], 'the server refused a move');
  } catch (error) {
    await keepPictures();
    throw error;
  }
  if (process.env.KEEP_PICTURES) await keepPictures();
  const steps = STEPS.map(step => `${played.steps[step]} ${step}`).join(', ');
  console.log(`${seats[played.winner].name} won after ${played.turns} turns and ${moves} moves: ${steps}`);
});
