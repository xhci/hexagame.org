import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { TRY_AGAIN_LATER, GAME_IDLE, JOIN_TIMEOUT, type LineStatus } from '../shared/admission.ts';
import {
  type AwaySeats,
  GAME_GONE,
  GAME_STARTED,
  MAX_PLAYERS,
  NAME_TAKEN,
  PLAYER_HERE,
  REJOIN_GONE,
  RESOURCES,
  SEAT_GONE,
  addPlayer,
  applyAction,
  cornerOpen,
  newGame,
  viewFor,
} from '../shared/game.ts';
import { seededDice } from '../backend/dice.ts';
import { diff } from '../shared/patch.ts';

// Run the actual client entry point. Only browser boundaries are replaced:
// sockets, HTTP, time, storage and the small DOM surface used by the lobby.
const bundled = await build({
  entryPoints: [fileURLToPath(new URL('../web/src/main.ts', import.meta.url))],
  bundle: true,
  write: false,
  format: 'iife',
});

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * The request that takes a ticket. A join and a return name their game in the
 * address; a create has none yet. Every page here is at `#g=game`.
 */
const ticketFor = (kind: 'create' | 'join' | 'return') =>
  kind === 'create' ? '/queue?kind=create' : `/queue?kind=${kind}&game=game`;

function browser(
  kind: 'create' | 'join' | 'return' | 'rejoin' = 'create',
  hash = kind === 'rejoin' ? '#g=game&r=code' : kind !== 'create' ? '#g=game' : '',
  /**
   * What localStorage (shared by the browser's tabs) and sessionStorage (this
   * tab's) hold when the page loads.
   */
  saved: { browser?: [string, string][]; tab?: [string, string][] } = {},
  /**
   * The release this page was built as and the one the server says it is on
   * (neither, unless given), and whether the tab's storage refuses writes.
   */
  release: { page?: string; server?: string; tabBlocked?: boolean } = {},
  /** Whether the tab is in view. A page out of view doesn't ask the server what it is pausing. */
  visible = false,
) {
  const sockets: Socket[] = [];
  const listeners = new Map<string, (event: any) => void>();
  /** The document's own listeners: whether the tab is in view. */
  const documentListeners = new Map<string, (event: any) => void>();
  /** The window's width, as the page's one media query sees it. */
  /** One of the questions the page asks about its window, and what tells the page the answer changed. */
  const media = () => {
    const query = {
      matches: false,
      changed: () => {},
      addEventListener(_: string, listener: () => void) {
        query.changed = listener;
      },
    };
    return query;
  };
  /**
   * Too narrow for a left column (under 1100px); a phone (up to 740px), which
   * is also that; and a phone held upright, tall enough to keep a bar at the
   * bottom of its screen.
   */
  const narrow = media();
  const phone = media();
  const docked = media();
  const windowQueries: Record<string, ReturnType<typeof media>> = {
    '(max-width: 1099px)': narrow,
    '(max-width: 740px)': phone,
    '(max-width: 740px) and (min-height: 500px)': docked,
  };
  /** Where the page has scrolled its window to, each as the arguments it gave. */
  const scrolledTo: unknown[][] = [];
  const storage = new Map<string, string>(
    saved.browser ?? (kind === 'return' ? [['hexagame:token:game', 'secret']] : []),
  );
  const tabStorage = new Map<string, string>(saved.tab ?? []);
  const requests: string[] = [];
  const bodies: (string | undefined)[] = [];
  const urls: string[] = [];
  /** Addresses the page opened in new tabs. */
  const opened: string[] = [];
  const timers = new Map<number, { at: number; run: () => void }>();
  /** The page's clock stands still at the time it was loaded, until a test moves it on. */
  const loaded = Date.now();
  let time = 0,
    nextTimer = 0,
    skipped = 0,
    /** How far the page's performance.now() has moved on: as its clock, but never back. */
    ran = 0,
    reloads = 0;
  let queueStatus: LineStatus = { ticket: 'ticket', go: true, reservedForMs: 20_000 };
  let queueHttpStatus = 200;
  /** What a refusal of a queue request says. */
  let queueError = 'Queue request refused.';
  /** What the server says of the page's game when asked what it is pausing, if it says anything. */
  let gameSeats: AwaySeats | undefined;
  /** Whether the server says it no longer has the page's game. */
  let gameIsGone = false;
  /** The HTTP status of the answer to that question. */
  let statusHttpStatus = 200;
  /** What is in the name form's box when it is sent. */
  let typed = 'Ada';
  /** Whether requests for a place in line go unanswered, as on a stalled connection. */
  let queueStalled = false;
  /** Every page drawn, in turn, for what showed only for a moment. */
  const drawn: string[] = [];
  const app = {
    get innerHTML() {
      return drawn.at(-1) ?? '';
    },
    set innerHTML(html: string) {
      drawn.push(html);
    },
    addEventListener: (name: string, listener: (event: any) => void) => listeners.set(name, listener),
    querySelector: (_selector: string): any => null,
    querySelectorAll: (_selector: string): any[] => [],
    classList: { toggle() {} },
  };
  class Socket {
    static OPEN = 1;
    readyState = 0;
    sent: any[] = [];
    url: string;
    onopen!: () => void;
    onclose!: (event: { code: number }) => void;
    onmessage!: (event: { data: string }) => void;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    send(data: string) {
      this.sent.push(JSON.parse(data));
    }
    open() {
      this.readyState = 1;
      this.onopen();
    }
    close(code = 1000) {
      this.readyState = 3;
      this.onclose({ code });
    }
    receive(message: object) {
      this.onmessage({ data: JSON.stringify(message) });
    }
  }
  const setTimeout = (run: () => void, ms: number) => {
    timers.set(++nextTimer, { at: time + ms, run });
    return nextTimer;
  };
  const document = {
    getElementById: () => app,
    // The page writes here how much of a phone's screen the bar at its bottom covers.
    documentElement: { style: {} as Record<string, string> },
    activeElement: null,
    visibilityState: visible ? 'visible' : 'hidden',
    addEventListener: (name: string, listener: (event: any) => void) => documentListeners.set(name, listener),
    querySelector: (selector: string) =>
      release.page && selector === 'meta[name="hexagame-release"]' ? { content: release.page } : null,
  };
  const context = createContext({
    URLSearchParams,
    performance: { now: () => ran },
    Date: { now: () => loaded + skipped },
    Math: Object.assign(Object.create(Math), { random: () => 0.5 }),
    document,
    location: {
      protocol: 'http:',
      host: 'localhost',
      hash,
      pathname: '/',
      origin: 'http://localhost',
      reload: () => {
        reloads++;
      },
    },
    history: { replaceState: (_: unknown, __: string, url: string) => urls.push(url) },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    sessionStorage: {
      getItem: (key: string) => tabStorage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (release.tabBlocked) throw new Error('The quota has been exceeded.');
        tabStorage.set(key, value);
      },
      removeItem: (key: string) => tabStorage.delete(key),
    },
    FormData: class {
      get() {
        return typed;
      }
    },
    // Anything else the page asks about its window, such as whether to move less, is not so.
    matchMedia: (query: string) => windowQueries[query] ?? media(),
    WebSocket: Socket,
    setTimeout,
    clearTimeout: (id: number) => timers.delete(id),
    window: {
      setTimeout,
      scrollTo: (...where: unknown[]) => {
        scrolledTo.push(JSON.parse(JSON.stringify(where)));
      },
      addEventListener: (name: string, listener: (event: any) => void) => listeners.set(name, listener),
      open: (url: string) => {
        opened.push(url);
        return null;
      },
    },
    fetch: async (url: string, init?: RequestInit) => {
      requests.push(url);
      bodies.push(init?.body as string | undefined);
      const asksStatus = url === '/status' || url.startsWith('/status?');
      const status = asksStatus ? statusHttpStatus : queueHttpStatus;
      if (!asksStatus && queueStalled) return new Promise(() => {});
      if (status === 0) throw new TypeError('Load failed'); // Safari's wording for an unreachable server
      // As the server does: only the answer to taking a ticket says the release.
      const taken =
        init?.method === 'POST' && release.server ? { ...queueStatus, release: release.server } : queueStatus;
      return {
        ok: status === 200,
        status,
        json: async () =>
          status !== 200
            ? { error: queueError }
            : asksStatus
              ? {
                  creating: true,
                  joining: true,
                  ...(gameSeats && { game: gameSeats }),
                  ...(gameIsGone && { gone: true }),
                }
              : taken,
      };
    },
  });
  runInContext(bundled.outputFiles[0].text, context);

  function nextTimerRuns(): void {
    const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
    assert.ok(next, 'a retry or poll is scheduled');
    timers.delete(next[0]);
    time = next[1].at;
    next[1].run();
  }
  return {
    app,
    drawn,
    sockets,
    requests,
    bodies,
    storage,
    tabStorage,
    urls,
    opened,
    /** How many times the page has reloaded itself. */
    get reloads() {
      return reloads;
    },
    waitInLine() {
      queueStatus = { ticket: 'ticket', position: 1, checkAgainMs: 15_000 };
    },
    /**
     * Answers queue requests with this HTTP status, or fails them as
     * unreachable with 0. A refusal says `error`.
     */
    failQueue(status: number, error = 'Queue request refused.') {
      queueHttpStatus = status;
      queueError = error;
    },
    /**
     * From here on the server says this of the page's game: whether it has
     * started, and who is away from it. The page hears it when it next asks.
     */
    seats(started: boolean, ...away: string[]) {
      gameSeats = { started, away: away.map((name, color) => ({ name, color })) };
    },
    /** From here on the server says it has no such game as the page's. The page hears it when it next asks. */
    gone() {
      gameSeats = undefined;
      gameIsGone = true;
    },
    /** Puts this in the name form's box, for the next time the form is sent. */
    type(name: string) {
      typed = name;
    },
    /** The part of the address after its `#` changes under the page, as when a link is pasted over it. */
    pasteLink() {
      listeners.get('hashchange')!({});
    },
    /** Answers the question of what is paused, and about the page's game, with this HTTP status. */
    answerStatus(status: number) {
      statusHttpStatus = status;
    },
    /** Presses the button for one of the players who are away, to return as them. */
    returnAs(name: string) {
      return this.click('returnAs', { dataset: { act: 'returnAs', name }, disabled: false, textContent: name });
    },
    /** Leaves requests for a place in line unanswered from here on. */
    stallQueue() {
      queueStalled = true;
    },
    /** Clicks a spot on the board. */
    tap(kind: 'corner' | 'link' | 'tile', index: number) {
      listeners.get('click')!({
        target: {
          closest: (selector: string) =>
            selector.includes('[data-corner]') ? { dataset: { [kind]: String(index) } } : null,
        },
      });
    },
    /** Chooses `value` from one of the page's lists, which has these data attributes. */
    choose(dataset: Record<string, string>, value: string) {
      listeners.get('input')!({ target: { dataset, value } });
    },
    leavePage() {
      listeners.get('pagehide')!({ persisted: false });
    },
    /** Opens or closes one of the page's `<details>`, as a click on its summary does. */
    toggle(details: object) {
      listeners.get('toggle')!({ target: details });
    },
    /** How much of the bottom of the screen the page has told the browser its bar covers, or '' for none. */
    get underBar(): string {
      return document.documentElement.style.scrollPaddingBottom ?? '';
    },
    /** The tab goes out of view, as when another tab is chosen, or comes back into it. */
    look(to: 'away' | 'back') {
      document.visibilityState = to === 'away' ? 'hidden' : 'visible';
      documentListeners.get('visibilitychange')!({});
    },
    /**
     * Makes the window too narrow for a left column, a phone's (upright, or on
     * its side and too short for a bar at the bottom), or wide enough for
     * every column.
     */
    resize(to: 'phone' | 'phone on its side' | 'narrow' | 'wide') {
      narrow.matches = to !== 'wide';
      phone.matches = to.startsWith('phone');
      docked.matches = to === 'phone';
      narrow.changed();
      phone.changed();
    },
    scrolledTo,
    nextTimerRuns,
    /** The time by the page's clock. */
    now: () => loaded + skipped,
    /**
     * Moves the page's clock on, without running timers. Less than 0 sets it
     * back, as a system clock can be set: performance.now() goes on as it was.
     */
    later(ms: number) {
      skipped += ms;
      ran += Math.max(0, ms);
    },
    /** Runs every timer due in the next `ms`, in turn, then moves the page's clock on by `ms`. */
    async runFor(ms: number): Promise<void> {
      const until = time + ms;
      while ([...timers.values()].some(timer => timer.at <= until)) {
        nextTimerRuns();
        await flush();
      }
      time = until;
      skipped += ms;
      ran += ms;
    },
    /** Runs the next timer and returns how long it waited. */
    async step(): Promise<number> {
      const started = time;
      nextTimerRuns();
      await flush();
      return time - started;
    },
    /** Sends the name form the page shows: its own kind's, unless the page has come to show another. */
    async submit(form: string = kind) {
      listeners.get('submit')!({ preventDefault() {}, target: { dataset: { form } } });
      await flush();
    },
    /** Clicks a `data-act` button and returns it, to be clicked again. */
    async click(
      act: string,
      button: { dataset: Record<string, string>; disabled: boolean; textContent: string } = {
        dataset: { act },
        disabled: false,
        textContent: '',
      },
    ) {
      listeners.get('click')!({
        target: { closest: (selector: string) => (selector === 'button[data-act]' ? button : null) },
      });
      await flush();
      return button;
    },
    async admit() {
      queueStatus = { ticket: 'ticket', go: true, reservedForMs: 20_000 };
      nextTimerRuns();
      await flush();
    },
    async retry(): Promise<number> {
      const started = time,
        count = sockets.length;
      for (let i = 0; i < 20 && sockets.length === count; i++) {
        nextTimerRuns();
        await flush();
      }
      assert.equal(sockets.length, count + 1, 'the retry opens a socket');
      return time - started;
    },
    joined(socket: Socket, token = 'secret', name = 'Ada') {
      const state = newGame('game');
      addPlayer(state, name, token);
      socket.receive({ type: 'joined', gameId: state.id, token });
      socket.receive({ type: 'state', seq: 0, state: viewFor(state, 0) });
    },
  };
}

for (const kind of ['create', 'join'] as const) {
  test(`${kind} requests admission before opening a socket even when status is open`, async () => {
    const page = browser(kind);
    assert.equal(page.sockets.length, 0, 'idle visitors hold no socket');
    await page.submit();
    assert.ok(page.requests.includes(ticketFor(kind)));
    assert.equal(page.sockets.length, 1);
    assert.match(page.sockets[0].url, /\?ticket=ticket$/);
    page.sockets[0].open();
    assert.equal(page.sockets[0].sent.length, 1);
    assert.equal(page.sockets[0].sent[0].action, kind);
    await page.submit();
    assert.equal(page.sockets.length, 1, 'a second submit cannot replace an unacknowledged attempt');
    assert.equal(page.sockets[0].sent.length, 1);
    page.joined(page.sockets[0]);
    assert.match(page.app.innerHTML, /Waiting for players/);
  });

  test(`${kind} waits without a socket, then joins with its ticket`, async () => {
    const page = browser(kind);
    page.waitInLine();
    await page.submit();
    assert.equal(page.sockets.length, 0);
    assert.match(page.app.innerHTML, /number 1 in line/);
    assert.match(page.app.innerHTML, /data-act="leaveLine">Leave the line</);
    assert.doesNotMatch(page.app.innerHTML, /class="conn"/, 'said once, in the form');
    await page.admit();
    const socket = page.sockets[0];
    socket.open();
    assert.equal(socket.sent[0].action, kind);
    page.joined(socket);
    assert.match(page.app.innerHTML, /Waiting for players/);
    assert.doesNotMatch(page.app.innerHTML, /Start a new game/);
  });

  test(`${kind} retakes admission and resends after a lapsed ticket (${TRY_AGAIN_LATER})`, async () => {
    const page = browser(kind);
    await page.submit();
    page.sockets[0].open();
    const original = page.sockets[0].sent[0];
    page.sockets[0].close(TRY_AGAIN_LATER);
    assert.doesNotMatch(page.app.innerHTML, /full/, 'a lapsed ticket is not a full server');
    assert.equal(await page.retry(), 500, 'the reconnect delay, not the capacity delay');
    assert.equal(page.requests.filter(url => url === ticketFor(kind)).length, 2);
    page.sockets[1].open();
    assert.deepEqual(page.sockets[1].sent, [original]);
    page.joined(page.sockets[1]);
    assert.match(page.app.innerHTML, /Waiting for players/);
  });

  test(`${kind} retakes admission and resends after a handshake the server refused`, async () => {
    const page = browser(kind);
    await page.submit();
    // A browser is told nothing of a refused handshake but that the socket closed without opening.
    page.sockets[0].close(1006);
    assert.deepEqual(page.sockets[0].sent, [], 'nothing was sent on it');
    assert.doesNotMatch(page.app.innerHTML, /full|closed before your seat/, 'not a full server, and not a failure');
    assert.equal(await page.retry(), 500, 'the reconnect delay, as after a lapsed ticket');
    assert.equal(page.requests.filter(url => url === ticketFor(kind)).length, 2);
    page.sockets[1].open();
    assert.equal(page.sockets[1].sent[0].action, kind);
    page.joined(page.sockets[1]);
    assert.match(page.app.innerHTML, /Waiting for players/);
  });

  for (const [status, text] of [
    [429, /too many connections from your network/],
    [503, /The server is full right now/],
  ] as const) {
    test(`${kind} waits out a capacity refusal (${status}) instead of failing, and can cancel`, async () => {
      const page = browser(kind);
      page.failQueue(status);
      await page.submit();
      assert.match(page.app.innerHTML, text);
      assert.doesNotMatch(page.app.innerHTML, /Queue request refused/);
      assert.match(page.app.innerHTML, /data-act="leaveLine">Cancel</);
      page.failQueue(200);
      assert.equal(await page.retry(), 2500, 'the capacity delay');
      page.sockets[0].open();
      assert.equal(page.sockets[0].sent[0].action, kind);
      assert.doesNotMatch(page.app.innerHTML, /leaveLine/, 'no cancelling once the submission is sent');
    });
  }

  test(`${kind} retries an unreachable server without showing the browser's error`, async () => {
    const page = browser(kind);
    page.failQueue(0);
    await page.submit();
    assert.match(page.app.innerHTML, /Connecting to the server/);
    assert.doesNotMatch(page.app.innerHTML, /Load failed|full/);
    page.failQueue(200);
    assert.equal(await page.retry(), 500);
  });

  test(`${kind} let straight in goes from the form to the lobby with nothing coming and going between`, async () => {
    const page = browser(kind);
    const before = page.drawn.length;
    await page.submit();
    page.sockets[0].open();
    page.joined(page.sockets[0]);
    assert.match(page.app.innerHTML, /Waiting for players/);
    const sinceClick = page.drawn.slice(before);
    const waiting = sinceClick.findIndex(html => /Waiting…/.test(html));
    assert.ok(waiting >= 0, 'the form shows the wait');
    for (const html of sinceClick.slice(waiting, -1)) {
      assert.match(html, /Waiting…/, 'the form, waiting, until the lobby');
      assert.doesNotMatch(html, /leaveLine/, 'no button that would make the form grow, then shrink back');
      assert.doesNotMatch(html, /class="conn"/, 'the form says how it is going, and the title nothing');
    }
  });

  test(`${kind} offers to give up a first request that goes unanswered for a while`, async () => {
    const page = browser(kind);
    page.stallQueue();
    await page.submit();
    assert.match(page.app.innerHTML, /Waiting…/);
    assert.doesNotMatch(page.app.innerHTML, /leaveLine/, 'not at once');
    assert.equal(await page.step(), 2000);
    assert.match(page.app.innerHTML, /data-act="leaveLine">Cancel</);
    await page.click('leaveLine');
    assert.doesNotMatch(page.app.innerHTML, /Waiting…|leaveLine/, 'the form is back as it was');
  });

  test(`${kind} offers to give up a socket that takes a while to open, before anything is sent on it`, async () => {
    const page = browser(kind);
    await page.submit();
    const socket = page.sockets[0];
    assert.doesNotMatch(page.app.innerHTML, /leaveLine/, 'not at once');
    assert.equal(await page.step(), 2000);
    assert.match(page.app.innerHTML, /data-act="leaveLine">Cancel</);
    await page.click('leaveLine');
    assert.equal(socket.readyState, 3, 'the socket is let go');
    assert.deepEqual(socket.sent, [], 'with nothing sent on it');
    assert.doesNotMatch(page.app.innerHTML, /Waiting…|leaveLine/, 'the form is back as it was');
  });

  test(`${kind} keeps its way out of a wait through each try that follows`, async () => {
    const page = browser(kind);
    page.failQueue(503);
    await page.submit();
    const firstRefusal = page.drawn.length - 1;
    // The second try is turned away too, then the third is let in.
    for (let i = 0; i < 20 && page.requests.filter(url => url === ticketFor(kind)).length < 2; i++) await page.step();
    assert.equal(page.requests.filter(url => url === ticketFor(kind)).length, 2, 'a second try');
    assert.match(page.app.innerHTML, /data-act="leaveLine">Cancel</, 'turned away again, with Cancel still there');
    page.failQueue(200);
    await page.retry();
    const waiting = page.drawn.slice(firstRefusal).filter(html => /data-form/.test(html));
    assert.ok(waiting.length >= 3, 'a refusal, a try, a refusal and a try');
    for (const html of waiting.slice(0, -1)) {
      assert.match(html, /data-act="leaveLine">Cancel</);
      assert.match(html, /The server is full right now/, 'said through each try, until an answer changes it');
    }
    page.sockets[0].open();
    assert.doesNotMatch(page.app.innerHTML, /leaveLine/, 'no cancelling once the submission is sent');
  });
}

test('joining resets both backoffs and retries request return admission with the acknowledged seat', async () => {
  const page = browser();
  await page.submit();
  // A drop before open cannot have sent the submission, so it is safe to retry.
  page.failQueue(429);
  page.sockets[0].close(1006);
  assert.equal(await page.step(), 500, 'reconnect delay, then the line refuses');
  assert.equal(await page.step(), 2500, 'capacity delay');
  page.failQueue(200);
  assert.equal(await page.step(), 5000, 'capacity delay, doubled');
  // A refused socket opens too; only a seat acknowledgement resets the delays.
  page.sockets[1].open();
  page.sockets[1].close(TRY_AGAIN_LATER);
  assert.equal(await page.retry(), 1000);
  page.sockets[2].open();
  page.joined(page.sockets[2]);
  page.sockets[2].close(1006);
  assert.equal(await page.retry(), 500);
  assert.equal(page.requests.at(-1), ticketFor('return'));
  assert.deepEqual(JSON.parse(page.bodies.at(-1)!), { gameId: 'game', token: 'secret' });
  page.sockets[3].open();
  assert.deepEqual(page.sockets[3].sent, [{ action: 'join', gameId: 'game', token: 'secret' }]);
  page.failQueue(429);
  page.sockets[3].close(1006);
  assert.equal(await page.step(), 1000);
  page.failQueue(200);
  assert.equal(await page.retry(), 2500, 'the capacity delay started over too');
  page.sockets[4].open();
  assert.deepEqual(page.sockets[4].sent, [{ action: 'join', gameId: 'game', token: 'secret' }]);
});

test('reload with a saved seat requests return admission before opening a socket', async () => {
  const page = browser('return');
  assert.equal(page.sockets.length, 0);
  await flush();
  assert.equal(page.requests[0], ticketFor('return'));
  assert.deepEqual(JSON.parse(page.bodies[0]!), { gameId: 'game', token: 'secret' });
  assert.match(page.app.innerHTML, /Rejoining your game/);
  assert.doesNotMatch(page.app.innerHTML, /class="conn"/, 'said once, in the card');
  page.sockets[0].open();
  assert.deepEqual(page.sockets[0].sent, [{ action: 'join', gameId: 'game', token: 'secret' }]);
});

test('a connection the server let go of for an idle game stays closed until the player goes back', async () => {
  const page = browser('return');
  await flush();
  page.sockets[0].open();
  page.joined(page.sockets[0]);
  assert.match(page.app.innerHTML, /Waiting for players/);
  page.sockets[0].close(GAME_IDLE);
  assert.match(page.app.innerHTML, /Nothing has happened in this game for 30 minutes/);
  assert.match(page.app.innerHTML, /data-act="backToGame">Back to the game</);
  assert.throws(() => page.nextTimerRuns(), /a retry or poll is scheduled/, 'nothing reconnects by itself');
  await flush();
  assert.equal(page.sockets.length, 1);
  assert.equal(page.requests.length, 1);

  await page.click('backToGame');
  assert.equal(page.requests.at(-1), ticketFor('return'), 'going back waits in line as a returning player');
  assert.equal(page.sockets.length, 2);
  page.sockets[1].open();
  assert.deepEqual(page.sockets[1].sent, [{ action: 'join', gameId: 'game', token: 'secret' }]);
  assert.doesNotMatch(page.app.innerHTML, /Nothing has happened/);
  page.joined(page.sockets[1]);
  assert.match(page.app.innerHTML, /Waiting for players/);
});

test('an ambiguous disconnect ends the attempt without duplicating a create', async () => {
  const page = browser();
  await page.submit();
  page.sockets[0].open();
  page.sockets[0].close(1006);
  page.nextTimerRuns(); // status polling must not reconnect
  await flush();
  assert.equal(page.sockets.length, 1);
  assert.match(page.app.innerHTML, /before your seat was confirmed/);
  await page.submit();
  assert.equal(page.sockets.length, 2, 'the player can explicitly try again');
});

test('a name the server would keep nothing of is refused at the form, before any wait in line', async () => {
  // Spaces pass the form's own check, and the server takes these other characters out of a name.
  for (const kind of ['create', 'join'] as const) {
    for (const name of [' ', '<>', '\u200b \u202e']) {
      const page = browser(kind);
      page.type(name);
      await page.submit();
      assert.match(page.app.innerHTML, /class="notice">Choose a name first\.</, JSON.stringify(name));
      assert.match(page.app.innerHTML, new RegExp(`data-form="${kind}"`), 'the form is still there to fill in');
      assert.equal(page.requests.length, 0, 'nothing is asked of the server');
      assert.equal(page.sockets.length, 0);

      page.type('Ada');
      await page.submit();
      assert.ok(page.requests.includes(ticketFor(kind)));
      assert.doesNotMatch(page.app.innerHTML, /Choose a name first/);
    }
  }
});

test('a link pasted over the address of an open page starts the page again from the link', async () => {
  // Only the part after the `#` changes, so the browser loads nothing by itself.
  for (const kind of ['create', 'join', 'return'] as const) {
    const page = browser(kind);
    await flush();
    assert.equal(page.reloads, 0);
    page.pasteLink();
    assert.equal(page.reloads, 1, kind);
  }
});

test('non-admission errors still end the attempt', async () => {
  const page = browser('join');
  await page.submit();
  page.sockets[0].open();
  page.sockets[0].receive({ type: 'error', message: 'This game is full.' });
  await flush();
  assert.match(page.app.innerHTML, /This game is full/);
  assert.match(page.app.innerHTML, /Start a new game/);
  assert.equal(page.requests.filter(url => url.startsWith('/queue')).length, 1);
});

test('old socket events cannot affect a replacement attempt', async () => {
  const page = browser();
  await page.submit();
  const old = page.sockets[0];
  old.open();
  old.close(TRY_AGAIN_LATER);
  await page.retry();
  const current = page.sockets[1];
  current.open();
  old.open();
  old.receive({ type: 'error', message: 'This game is full.' });
  page.joined(old);
  old.close(1006);
  assert.equal(old.sent.length, 1);
  assert.equal(page.storage.has('hexagame:token:game'), false);
  page.joined(current);
  assert.match(page.app.innerHTML, /Waiting for players/);
  assert.doesNotMatch(page.app.innerHTML, /This game is full/);
});

test('page exit cancels retries and ignores stale socket events', async () => {
  const page = browser();
  await page.submit();
  page.sockets[0].open();
  page.sockets[0].close(TRY_AGAIN_LATER);
  page.leavePage();
  page.nextTimerRuns(); // remaining status timer
  await flush();
  page.sockets[0].open();
  assert.equal(page.sockets.length, 1);
  assert.equal(page.requests.filter(url => url.startsWith('/queue')).length, 1);
  assert.equal(page.sockets[0].sent.length, 1);
});

test('admission arriving after page exit releases its ticket without opening a socket', async () => {
  const page = browser();
  const submission = page.submit();
  page.leavePage();
  await submission;
  assert.equal(page.sockets.length, 0);
  assert.ok(page.requests.includes('/queue/ticket'));
});

test('seat timeout stops automatic retries', async () => {
  const page = browser();
  await page.submit();
  page.sockets[0].open();
  page.sockets[0].close(JOIN_TIMEOUT);
  page.nextTimerRuns();
  await flush();
  assert.equal(page.sockets.length, 1);
  await page.submit();
  assert.equal(page.sockets.length, 2);
});

test('transient return admission failures retry, but a permanent refusal stops', async () => {
  const page = browser('return');
  await flush();
  page.sockets[0].open();
  page.joined(page.sockets[0]);
  page.sockets[0].close(1006);
  page.failQueue(0);
  assert.equal(await page.step(), 500);
  assert.match(page.app.innerHTML, /connecting…/);
  assert.doesNotMatch(page.app.innerHTML, /full|Load failed/, 'an unreachable server is not called full');
  assert.equal(await page.step(), 1000, 'and is retried on the reconnect delay');
  page.failQueue(503);
  await page.step();
  assert.equal(page.sockets.length, 1);
  assert.match(page.app.innerHTML, /server full, retrying/);
  page.failQueue(429);
  await page.step();
  assert.match(page.app.innerHTML, /too many connections/);
  page.failQueue(403); // not about the seat: a proxy that changes Origin, say
  await page.step();
  assert.equal(page.sockets.length, 1);
  assert.match(page.app.innerHTML, /Queue request refused/);
  assert.equal(page.storage.has('hexagame:token:game'), true, 'the seat token is kept');
});

test('a seat the server no longer holds is forgotten', async () => {
  const page = browser('return');
  await flush();
  page.sockets[0].open();
  page.joined(page.sockets[0]);
  assert.equal(page.storage.get('hexagame:name:game'), 'Ada');
  page.sockets[0].close(1006);
  page.failQueue(410);
  await page.step();
  assert.equal(page.sockets.length, 1);
  assert.match(page.app.innerHTML, /Queue request refused/);
  assert.equal(page.storage.has('hexagame:token:game'), false);
  assert.equal(page.storage.has('hexagame:name:game'), false, 'nor is its player’s name kept');
});

/** The browser holds Ada's seat in the game. */
const adaSeat: [string, string][] = [
  ['hexagame:token:game', 'secret'],
  ['hexagame:name:game', 'Ada'],
];

/** The buttons the page shows for the players who are away, each as the name it would return as. */
const awayButtons = (html: string) => [...html.matchAll(/data-act="returnAs" data-name="([^"]*)"/g)].map(m => m[1]);

test('a seat that another browser has taken back gives way to the seats of the players who are away', async () => {
  const page = browser('return', '#g=game', { browser: adaSeat });
  await flush();
  page.sockets[0].open();
  page.joined(page.sockets[0]);
  assert.match(page.app.innerHTML, /Waiting for players/);
  // The connection drops, and by the time the page asks to come back its player has returned
  // from another browser: this one's token is no longer the seat's.
  page.sockets[0].close(1006);
  page.failQueue(410, SEAT_GONE);
  await page.step();
  assert.equal(page.storage.has('hexagame:token:game'), false, 'the token is no use, and is forgotten');
  assert.equal(page.storage.has('hexagame:name:game'), false);
  assert.match(page.app.innerHTML, /no longer holds your seat/, 'the server’s words are on the page');
  assert.doesNotMatch(page.app.innerHTML, /Waiting for players/);

  // The game has started, and the other browser has since gone: Ada is away, and offered.
  page.seats(true, 'Ada', 'Bo');
  page.look('back');
  await flush();
  assert.match(page.app.innerHTML, /This game has already started/);
  assert.match(page.app.innerHTML, /no longer holds your seat/, 'still said');
  assert.deepEqual(awayButtons(page.app.innerHTML), ['Ada', 'Bo']);
  assert.doesNotMatch(page.app.innerHTML, /data-form/, 'nobody new joins it, so there is no name to give');

  page.failQueue(200);
  await page.returnAs('Ada');
  assert.equal(page.requests.at(-1), ticketFor('join'), 'the link alone is no proof of a seat: it waits as a join');
  page.sockets[1].open();
  assert.deepEqual(page.sockets[1].sent, [{ action: 'join', gameId: 'game', returnAs: 'Ada' }]);
  page.joined(page.sockets[1], 'new', 'Ada');
  assert.equal(page.storage.get('hexagame:token:game'), 'new');
  assert.equal(page.storage.get('hexagame:name:game'), 'Ada');
  assert.match(page.app.innerHTML, /Waiting for players/);
});

test('a page that comes back to a game that has expired says so, whatever it came back with', async () => {
  /** Loads a page whose first try to come back is cut short, and whose second is told the game is gone. */
  const comeBack = async (...page: Parameters<typeof browser>) => {
    const loaded = browser(...page);
    await flush();
    loaded.sockets[0].close(1006);
    loaded.failQueue(410, GAME_GONE);
    await loaded.step();
    assert.equal(loaded.sockets.length, 1, 'no second socket');
    return loaded;
  };
  const seat = await comeBack('return', '#g=game', { browser: adaSeat });
  assert.match(seat.app.innerHTML, /This game has expired/);
  assert.doesNotMatch(seat.app.innerHTML, /data-form/, 'there is nothing to give a name to');
  assert.equal(seat.storage.has('hexagame:token:game'), false);
  assert.equal(seat.storage.has('hexagame:name:game'), false);

  const link = await comeBack('rejoin');
  assert.match(link.app.innerHTML, /This game no longer exists/);
  assert.match(link.app.innerHTML, /Start a new game/);
  assert.doesNotMatch(link.app.innerHTML, /rejoin link no longer works|data-form/);

  // The link's game is gone, and the seat the browser held in it with it.
  const both = await comeBack('return', '#g=game&r=code', { browser: adaSeat });
  assert.match(both.app.innerHTML, /This game has expired/);
  assert.doesNotMatch(both.app.innerHTML, /returnHere/);
  assert.equal(both.storage.has('hexagame:token:game'), false);
});

test('the link of a game the server no longer has says so, in place of a form to join it by', async () => {
  const page = browser('join');
  assert.match(page.app.innerHTML, />Join game</, 'until the server says, the page takes it for an invite');
  page.gone();
  page.look('back');
  await flush();
  assert.ok(page.requests.includes('/status?game=game'));
  assert.match(page.app.innerHTML, /This game no longer exists/);
  assert.match(page.app.innerHTML, /Start a new game/);
  assert.doesNotMatch(page.app.innerHTML, /data-form|Join game/);
  assert.equal(page.sockets.length, 0);

  // An attempt to join that is under way hears it from the server itself, where it is going.
  const waiting = browser('join');
  waiting.waitInLine();
  await waiting.submit();
  waiting.gone();
  waiting.look('back');
  await flush();
  assert.ok(waiting.requests.includes('/status?game=game'));
  assert.match(waiting.app.innerHTML, /number 1 in line/);
  assert.doesNotMatch(waiting.app.innerHTML, /This game no longer exists/);
});

test('the link of a game that has started offers the seats of the players who are away, and no name form', async () => {
  const page = browser('join');
  assert.match(page.app.innerHTML, />Join game</, 'until the server says, the page takes it for an invite');
  page.seats(true, 'Bo', 'A<da');
  page.look('back');
  await flush();
  assert.ok(page.requests.includes('/status?game=game'));
  assert.match(page.app.innerHTML, /This game has already started/);
  assert.match(page.app.innerHTML, /choose your player to return to your seat/);
  assert.deepEqual(awayButtons(page.app.innerHTML), ['Bo', 'A&lt;da'], 'each name made safe for the page');
  assert.doesNotMatch(page.app.innerHTML, /data-form|Join game/);
  assert.match(page.app.innerHTML, /Start a new game/);

  // While the choice is on its way no other can be made, and a wait can be given up.
  page.waitInLine();
  await page.returnAs('Bo');
  assert.match(page.app.innerHTML, /number 1 in line to join this game/);
  assert.match(page.app.innerHTML, /data-act="leaveLine">Leave the line</);
  assert.equal(page.app.innerHTML.match(/data-act="returnAs"[^>]* disabled>/g)?.length, 2);
  await page.returnAs('A<da');
  assert.equal(page.requests.filter(url => url === ticketFor('join')).length, 1, 'a second press starts nothing');
  // The page's next timer may be the one that asks who is away, which it does more often now.
  await page.admit();
  for (let i = 0; i < 5 && !page.sockets.length; i++) await page.step();
  page.sockets[0].open();
  assert.deepEqual(page.sockets[0].sent, [{ action: 'join', gameId: 'game', returnAs: 'Bo' }]);

  // Bo came back elsewhere first: the page says so, and offers who is away now.
  page.seats(true, 'A<da');
  page.sockets[0].receive({ type: 'error', message: PLAYER_HERE });
  await flush();
  assert.match(page.app.innerHTML, /in the game right now/);
  assert.equal(page.sockets[0].readyState, 3, 'no connection is held open for nothing');
  assert.deepEqual(awayButtons(page.app.innerHTML), ['A&lt;da']);
  assert.doesNotMatch(page.app.innerHTML, /disabled/);

  await page.returnAs('A<da');
  page.sockets[1].open();
  assert.deepEqual(page.sockets[1].sent, [{ action: 'join', gameId: 'game', returnAs: 'A<da' }]);
  page.joined(page.sockets[1], 'back', 'A<da');
  assert.equal(page.storage.get('hexagame:token:game'), 'back');
  assert.doesNotMatch(page.app.innerHTML, /returnAs/);

  // With every player in the game, the page says why it offers nobody.
  const full = browser('join');
  full.seats(true);
  full.look('back');
  await flush();
  assert.match(full.app.innerHTML, /Every player is in it right now/);
  assert.deepEqual(awayButtons(full.app.innerHTML), []);
  // The player may be closing the game where they left it open: the page soon asks again.
  full.seats(true, 'Ada');
  full.later(8000);
  assert.equal(await full.step(), 8000, 'sooner than an invite asks what is paused');
  assert.deepEqual(awayButtons(full.app.innerHTML), ['Ada']);
});

test('a question about its game turned away for asking too often leaves the page as it was until one gets through', async () => {
  const page = browser('join');
  page.seats(true, 'Ada', 'Bo');
  page.look('back');
  await flush();
  assert.deepEqual(awayButtons(page.app.innerHTML), ['Ada', 'Bo']);
  const shown = page.app.innerHTML;
  const asked = () => page.requests.filter(url => url === '/status?game=game').length;
  const before = asked();

  // The network has asked too often: the answer is a refusal, which the page doesn't take for
  // a game nobody is away from, or one that isn't there.
  page.answerStatus(429);
  page.seats(true, 'Bo');
  page.later(8000);
  await page.step();
  assert.equal(asked(), before + 1, 'it asked again');
  assert.equal(page.app.innerHTML, shown, 'and nothing on the page moved');

  page.answerStatus(200);
  page.later(8000);
  await page.step();
  assert.deepEqual(awayButtons(page.app.innerHTML), ['Bo'], 'the next answer that gets through is shown');
});

test('a join that finds its game started gives way to the seats of the players who are away', async () => {
  // The page was out of view, so it never asked, or the game started while the name was typed.
  const page = browser('join');
  await page.submit();
  page.sockets[0].open();
  page.seats(true, 'Bo');
  page.sockets[0].receive({ type: 'error', message: GAME_STARTED });
  assert.match(page.app.innerHTML, /This game has already started/, 'at once, before the server says who is away');
  assert.doesNotMatch(page.app.innerHTML, /data-form|class="notice"/, 'said once, and not as something gone wrong');
  assert.equal(page.sockets[0].readyState, 3);
  await flush();
  assert.deepEqual(awayButtons(page.app.innerHTML), ['Bo']);
});

test('a lobby’s link offers the seats of its players who are away under the name form', async () => {
  const page = browser('join');
  page.seats(false);
  page.look('back');
  await flush();
  assert.match(page.app.innerHTML, />Join game</);
  assert.doesNotMatch(page.app.innerHTML, /returnAs|Already in this game/, 'nothing while nobody is away');

  // A name that is taken is asked for again, as ever. It may be that of a player who is away,
  // who is then offered: the page asks again each time it is refused.
  await page.submit();
  page.sockets[0].open();
  page.seats(false, 'Ada');
  page.sockets[0].receive({ type: 'error', message: NAME_TAKEN });
  await flush();
  assert.match(page.app.innerHTML, /already has that name/);
  assert.match(page.app.innerHTML, /data-form="join"/);
  assert.match(page.app.innerHTML, /Already in this game\? Return to your seat as:/);
  assert.deepEqual(awayButtons(page.app.innerHTML), ['Ada']);

  await page.returnAs('Ada');
  assert.match(page.app.innerHTML, /Waiting…/, 'the form says how it is going');
  page.sockets[1].open();
  assert.deepEqual(page.sockets[1].sent, [{ action: 'join', gameId: 'game', returnAs: 'Ada' }]);
  page.joined(page.sockets[1], 'back', 'Ada');
  assert.equal(page.storage.get('hexagame:token:game'), 'back');
  assert.match(page.app.innerHTML, /Waiting for players/);
});

test('a choice of player under way when the page reloaded for a release is carried on with', async () => {
  const intent = { kind: 'join', message: { action: 'join', gameId: 'game', returnAs: 'Bo' } };
  const page = browser('join', undefined, { tab: [['hexagame:resume', JSON.stringify({ at: Date.now(), intent })]] });
  await flush();
  assert.equal(page.requests[0], ticketFor('join'));
  page.sockets[0].open();
  assert.deepEqual(page.sockets[0].sent, [intent.message]);
  // One for another game is not.
  const other = { ...intent, message: { ...intent.message, gameId: 'another' } };
  const stale = browser('join', undefined, {
    tab: [['hexagame:resume', JSON.stringify({ at: Date.now(), intent: other })]],
  });
  await flush();
  assert.equal(stale.sockets.length, 0);
});

test('a rejoin link from another browser returns through the line, then keeps the new token', async () => {
  const page = browser('rejoin');
  assert.doesNotMatch(page.app.innerHTML, /Join game/, 'no name form: the link names the seat');
  await flush();
  assert.equal(page.requests[0], ticketFor('return'));
  assert.deepEqual(JSON.parse(page.bodies[0]!), { gameId: 'game', rejoin: 'code' });
  page.sockets[0].open();
  assert.deepEqual(page.sockets[0].sent, [{ action: 'join', gameId: 'game', rejoin: 'code' }]);
  page.joined(page.sockets[0]);
  assert.equal(page.storage.get('hexagame:token:game'), 'secret');
  assert.deepEqual(page.urls, ['#g=game'], 'the spent code leaves the address bar');
  // A dropped connection comes back with the token, not the spent code.
  page.sockets[0].close(1006);
  await page.retry();
  assert.deepEqual(JSON.parse(page.bodies.at(-1)!), { gameId: 'game', token: 'secret' });
});

test('a rejoin link where the browser holds another seat takes the linked seat, kept to this tab', async () => {
  const page = browser('return', '#g=game&r=code', { browser: adaSeat });
  await flush();
  assert.deepEqual(
    JSON.parse(page.bodies[0]!),
    { gameId: 'game', rejoin: 'code' },
    'the line isn’t told the browser’s token',
  );
  page.sockets[0].open();
  assert.deepEqual(
    page.sockets[0].sent[0],
    { action: 'join', gameId: 'game', rejoin: 'code', held: 'secret' },
    'the game is, to say whose seat it is',
  );
  page.sockets[0].receive({ type: 'joined', gameId: 'game', token: 'bo' });
  // Settled by the token alone, before any view, since the address has lost the code.
  assert.equal(page.tabStorage.get('hexagame:token:game'), 'bo');
  assert.equal(page.tabStorage.get('hexagame:tab:game'), '1', 'a reload comes back to this tab’s seat');
  assert.equal(page.storage.get('hexagame:token:game'), 'secret', 'the other seat is left alone');
  assert.deepEqual(page.urls, ['#g=game'], 'the address stays a plain invite');
  page.sockets[0].receive({
    type: 'state',
    seq: 0,
    state: (() => {
      const s = newGame('game');
      addPlayer(s, 'Bo', 'bo');
      return viewFor(s, 0);
    })(),
  });
  assert.equal(page.tabStorage.get('hexagame:name:game'), 'Bo');
  assert.equal(page.storage.get('hexagame:name:game'), 'Ada');

  const reloaded = browser('return', '#g=game', { browser: adaSeat, tab: [...page.tabStorage] });
  await flush();
  assert.deepEqual(JSON.parse(reloaded.bodies[0]!), { gameId: 'game', token: 'bo' }, 'not the browser’s seat');
});

test('a rejoin link for the browser’s own seat keeps its token where every tab looks', async () => {
  const page = browser('return', '#g=game&r=code', { browser: adaSeat });
  await flush();
  page.sockets[0].open();
  page.joined(page.sockets[0], 'secret', 'Ada');
  assert.equal(page.storage.get('hexagame:token:game'), 'secret', 'the server kept the token the browser held');
  assert.equal(page.tabStorage.has('hexagame:token:game'), false);
  assert.equal(page.tabStorage.has('hexagame:tab:game'), false, 'the tab holds no seat of its own');
  page.sockets[0].close(1006);
  await page.retry();
  assert.deepEqual(JSON.parse(page.bodies.at(-1)!), { gameId: 'game', token: 'secret' });
});

test('a rejoin link where the browser holds no seat keeps the seat where every tab looks', async () => {
  const page = browser('rejoin');
  await flush();
  page.sockets[0].open();
  assert.deepEqual(page.sockets[0].sent[0], { action: 'join', gameId: 'game', rejoin: 'code' });
  page.joined(page.sockets[0], 'bo', 'Bo');
  assert.equal(page.storage.get('hexagame:token:game'), 'bo');
  assert.equal(page.tabStorage.size, 0);
});

test('a tab=new address whose code the browser didn’t issue, or already spent, keeps the browser’s seat', async () => {
  // A reload of a tab that was open already, or the address pasted or sent elsewhere.
  const page = browser('return', '#g=game&tab=new&n=i', { browser: [...adaSeat, ['hexagame:newtabs:game', 'other']] });
  await flush();
  assert.deepEqual(page.urls, ['#g=game']);
  assert.equal(page.tabStorage.has('hexagame:tab:game'), false);
  assert.deepEqual(JSON.parse(page.bodies[0]!), { gameId: 'game', token: 'secret' });
});

test('an expired game takes every seat the browser and the tab held in it', async () => {
  const page = browser('return', '#g=game', {
    browser: [...adaSeat, ['hexagame:newtabs:game', 'i']],
    tab: [
      ['hexagame:tab:game', '1'],
      ['hexagame:token:game', 'bo'],
      ['hexagame:name:game', 'Bo'],
    ],
  });
  await flush();
  page.sockets[0].open();
  page.sockets[0].receive({ type: 'error', message: GAME_GONE });
  assert.match(page.app.innerHTML, /This game has expired/);
  assert.equal(page.tabStorage.size, 0);
  assert.equal(page.storage.has('hexagame:token:game'), false);
  assert.equal(page.storage.has('hexagame:name:game'), false);
  assert.equal(page.storage.has('hexagame:newtabs:game'), false, 'nor are codes for tabs that never opened kept');
});

test('a tab for another player joins with a name and keeps its seat to itself', async () => {
  const page = browser('join', '#g=game&tab=new&n=i', {
    browser: [...adaSeat, ['hexagame:name', 'Ada Lovelace'], ['hexagame:newtabs:game', 'other i']],
    tab: [
      ['hexagame:token:game', 'inherited'],
      ['hexagame:name', 'Ada Lovelace'],
    ],
  });
  assert.equal(page.tabStorage.has('hexagame:token:game'), false, 'a seat copied from the opener is dropped');
  assert.equal(page.tabStorage.get('hexagame:tab:game'), '1');
  assert.equal(
    page.storage.get('hexagame:newtabs:game'),
    'other',
    'the code is spent, so a reload or a copy is not a new tab',
  );
  assert.deepEqual(page.urls, ['#g=game'], 'a copied address is a plain invite');
  assert.equal(page.sockets.length, 0, 'the browser’s own seat is not taken back');
  assert.match(page.app.innerHTML, /Join game/);
  assert.doesNotMatch(page.app.innerHTML, /Ada Lovelace/, 'the form doesn’t suggest the browser’s player’s name');
  await page.submit();
  assert.equal(page.storage.get('hexagame:name'), 'Ada Lovelace', 'nor replace it');
  page.sockets[0].open();
  assert.equal(page.sockets[0].sent[0].action, 'join');
  page.joined(page.sockets[0], 'bo', 'Bo');
  assert.equal(page.tabStorage.get('hexagame:token:game'), 'bo');
  assert.equal(page.tabStorage.get('hexagame:name:game'), 'Bo');
  assert.equal(page.storage.get('hexagame:token:game'), 'secret');
  assert.equal(page.storage.get('hexagame:name:game'), 'Ada', 'the browser’s seat keeps its name');
  assert.equal(page.urls.at(-1), '#g=game');
  page.sockets[0].close(1006);
  await page.retry();
  assert.deepEqual(JSON.parse(page.bodies.at(-1)!), { gameId: 'game', token: 'bo' });
});

test('a tab that holds its own seat returns to it, not to the browser’s', async () => {
  const page = browser('return', '#g=game', {
    browser: adaSeat,
    tab: [
      ['hexagame:tab:game', '1'],
      ['hexagame:token:game', 'bo'],
    ],
  });
  await flush();
  assert.deepEqual(JSON.parse(page.bodies[0]!), { gameId: 'game', token: 'bo' });
});

test('a tab for another player that reloads before joining still keeps off the browser’s seat', async () => {
  const page = browser('join', '#g=game', { browser: adaSeat, tab: [['hexagame:tab:game', '1']] });
  await flush();
  assert.equal(page.sockets.length, 0);
  assert.match(page.app.innerHTML, /Join game/);
});

test('a rejoin link that fails where the browser holds a seat offers that seat by name, and keeps it', async () => {
  const line = browser('return', '#g=game&r=code', { browser: adaSeat });
  await flush();
  line.sockets[0].close(1006);
  line.failQueue(410);
  await line.step();
  assert.deepEqual(JSON.parse(line.bodies.at(-1)!), { gameId: 'game', rejoin: 'code' });
  assert.equal(line.storage.get('hexagame:token:game'), 'secret', 'a spent link doesn’t cost the browser its seat');
  assert.equal(line.sockets.length, 1, 'the saved seat isn’t taken without asking: another tab may hold it');
  assert.match(line.app.innerHTML, /data-act="returnHere">Back to the game as Ada</);
  line.failQueue(200);
  await line.click('returnHere');
  assert.deepEqual(JSON.parse(line.bodies.at(-1)!), { gameId: 'game', token: 'secret' });
  line.sockets[0].open();
  line.joined(line.sockets[0]);
  assert.equal(line.storage.get('hexagame:token:game'), 'secret');
  assert.equal(line.tabStorage.size, 0, 'the seat is the browser’s, not this tab’s');

  const game = browser('return', '#g=game&r=code', { browser: adaSeat });
  await flush();
  game.sockets[0].open();
  game.sockets[0].receive({ type: 'error', message: REJOIN_GONE });
  assert.match(game.app.innerHTML, /rejoin link no longer works/);
  assert.match(game.app.innerHTML, /Back to the game as Ada/);
  assert.equal(game.storage.get('hexagame:token:game'), 'secret');
});

test('a rejoin link refused for any reason but a spent link doesn’t offer the browser’s seat', async () => {
  const page = browser('return', '#g=game&r=code', { browser: adaSeat });
  await flush();
  page.sockets[0].close(1006);
  page.failQueue(403);
  await page.step();
  assert.deepEqual(JSON.parse(page.bodies.at(-1)!), { gameId: 'game', rejoin: 'code' });
  assert.match(page.app.innerHTML, /Queue request refused/);
  assert.doesNotMatch(
    page.app.innerHTML,
    /returnHere/,
    'the link may still work, and the browser’s seat may be someone else’s',
  );
  assert.equal(page.storage.get('hexagame:token:game'), 'secret');
});

test('the lobby offers a tab for another player until the game is full', async () => {
  const page = browser('create');
  await page.submit();
  page.sockets[0].open();
  page.joined(page.sockets[0]);
  assert.match(
    page.app.innerHTML,
    /<h3>Invite players<\/h3>.*More than one person on this device\?.*data-act="newTab">\+ Open a tab for another player<\/button>.*<h3>Players/s,
    'a second way to invite, under the link',
  );
  assert.doesNotMatch(page.app.innerHTML, /tab=new/, 'no address to copy that would seat another device in one tab');
  await page.click('newTab');
  assert.deepEqual(page.opened, ['http://localhost/#g=game&tab=new&n=i']);
  assert.equal(page.storage.get('hexagame:newtabs:game'), 'i', 'the code the new tab spends');

  const full = newGame('game');
  for (let i = 0; i < MAX_PLAYERS; i++) addPlayer(full, ['Ada', 'Bo', 'Cy', 'Di', 'Ed', 'Flo'][i], `token${i}`);
  page.sockets[0].receive({ type: 'state', seq: 1, state: viewFor(full, 0) });
  assert.match(page.app.innerHTML, /Waiting for players/);
  assert.doesNotMatch(page.app.innerHTML, /newTab/, 'a full game has no seat for another tab');
  assert.match(
    page.app.innerHTML,
    /class="same-device full"/,
    'its space is kept, so the start button stays where it was',
  );
});

test('the lobby boxes the seats a game needs to start, and says how many bots would fill them', async () => {
  const page = browser('create');
  await page.submit();
  const socket = page.sockets[0];
  socket.open();
  page.joined(socket);
  const lobby = newGame('game');
  addPlayer(lobby, 'Ada', 'tokenAda');
  const rng = seededDice(1);
  let seq = 0;
  const show = () => {
    socket.receive({ type: 'state', seq: ++seq, state: viewFor(lobby, 0) });
    return page.app.innerHTML;
  };
  /**
   * The seats in the box, the seats after it, the line over the add-bot button,
   * and the start button's words.
   */
  const parts = (html: string) => {
    const [, label, needed, optional] =
      html.match(
        /<div class="needed[^"]*"[^>]*><p class="needed-label"[^>]*>(.*?)<\/p><ul class="players">(.*?)<\/ul><\/div><ul class="players optional">(.*?)<\/ul>/s,
      ) ?? assert.fail('no box of needed seats');
    const count = (list: string) => list.match(/<li/g)?.length ?? 0;
    const open = (list: string) => list.match(/class="open-seat"/g)?.length ?? 0;
    return {
      ready: /class="needed ready"/.test(html),
      label: label.replace(/<svg.*<\/svg>/, ''),
      needed: [count(needed), open(needed)],
      optional: [count(optional), open(optional), optional.match(/<small>optional<\/small>/g)?.length ?? 0],
      hint: html.match(/<div class="add-bot"><p class="hint">(.*?)<\/p>/)![1],
      start: html.match(/data-act="start"[^>]*>(.*?)<\/button>/)![1],
    };
  };

  assert.deepEqual(parts(show()), {
    ready: false,
    label: '3 needed to start',
    needed: [3, 2],
    optional: [1, 1, 1],
    hint: 'Just you? Add 2 bots to start, or invite others.',
    start: 'Needs 2 more players to start',
  });
  applyAction(lobby, 0, { action: 'addBot' }, rng);
  assert.deepEqual(parts(show()), {
    ready: false,
    label: '3 needed to start',
    needed: [3, 1],
    optional: [1, 1, 1],
    hint: 'Just you? Add a bot to start, or invite others.',
    start: 'Needs 1 more player to start',
  });
  applyAction(lobby, 0, { action: 'addBot' }, rng);
  assert.deepEqual(parts(show()), {
    ready: true,
    label: 'Ready to start',
    needed: [3, 0],
    optional: [1, 1, 1],
    hint: 'One seat is still open, for a person or a bot.',
    start: 'Start game',
  });
  applyAction(lobby, 0, { action: 'addBot' }, rng);
  assert.deepEqual(parts(show()), {
    ready: true,
    label: 'Ready to start',
    needed: [3, 0],
    optional: [1, 0, 0],
    hint: 'Every seat is taken. A person can take a bot’s.',
    start: 'Start game',
  });

  // Two people still need a third; with three, bots aren't needed, and the line says why.
  const people = newGame('game');
  for (const name of ['Ada', 'Bo']) addPlayer(people, name, `token${name}`);
  socket.receive({ type: 'state', seq: ++seq, state: viewFor(people, 0) });
  assert.equal(parts(page.app.innerHTML).hint, 'Two of you? Add a bot to start, or invite others.');
  addPlayer(people, 'Cy', 'tokenCy');
  socket.receive({ type: 'state', seq: ++seq, state: viewFor(people, 0) });
  assert.equal(parts(page.app.innerHTML).hint, 'Bots fill in when fewer than 3 people are playing.');
});

/** Seats three players and starts the game. */
function startedGame(id: string): ReturnType<typeof newGame> {
  const state = newGame(id);
  for (const name of ['Ada', 'Bo', 'Cy']) addPlayer(state, name, `token${name}`);
  applyAction(state, 0, { action: 'start' }, () => 0.5);
  return state;
}

/**
 * Gives Ada an Outpost and two Paths on from it. Returns the open corner at
 * their end, where she can build an Outpost.
 */
function roomForOutpost(game: ReturnType<typeof newGame>): number {
  const from = (corner: number) => game.links.filter(l => l.owner === null && (l.a === corner || l.b === corner));
  const other = (link: { a: number; b: number }, corner: number) => (link.a === corner ? link.b : link.a);
  for (let home = 0; home < game.corners.length; home++) {
    if (!cornerOpen(game, home)) continue;
    for (const first of from(home)) {
      for (const second of from(other(first, home)).filter(l => l !== first)) {
        const end = other(second, other(first, home));
        if (!cornerOpen(game, end)) continue;
        game.corners[home].owner = 0;
        first.owner = second.owner = 0;
        return end;
      }
    }
  }
  throw new Error('no room for an Outpost');
}

/**
 * Builds Ada an Outpost at the end of `roomForOutpost`, which she can pick up
 * this turn. The game is in play, on her turn after the roll, and she has the
 * cards for it. Returns its corner.
 */
function buildOutpost(game: ReturnType<typeof newGame>): number {
  const corner = roomForOutpost(game);
  applyAction(game, 0, { action: 'build', corner }, () => 0.5);
  return corner;
}

/**
 * A page at a game's table whose parts scroll. Each redraw makes new parts, at
 * the top, as a browser does; a part is found by its class or id while the
 * page's HTML has it. The side columns show 500 pixels, and anything looked for
 * inside them is 100 tall and starts 50 below the top of its column's contents.
 * A phone's table has no columns: there the board is wherever `boardAt` put its
 * top, the bar at the bottom of the screen is 90 tall with what is on top of
 * it, and `broughtUp` names what the page scrolled to.
 */
async function tablePage() {
  const page = browser('create');
  let html = '';
  let parts = new Map<string, any>();
  let boardTop = 0;
  const broughtUp: string[] = [];
  Object.defineProperty(page.app, 'innerHTML', {
    get: () => html,
    set: (next: string) => {
      html = next;
      parts = new Map();
    },
  });
  const part = (selector: string): any => {
    if (selector.startsWith('.sidebars ')) return inColumn(selector.slice('.sidebars '.length));
    const name = /^([.#])([\w-]+)$/.exec(selector);
    const there = name && new RegExp(`${name[1] === '.' ? 'class' : 'id'}="(?:[^"]* )?${name[2]}[" ]`).test(html);
    if (!there) return null;
    if (!parts.has(selector)) {
      parts.set(selector, {
        scrollTop: 0,
        offsetHeight: 90,
        // Scrolling to a prompt or card moves the column it is in.
        scrollIntoView: () => {
          broughtUp.push(selector);
          const columns = part('.sidebars');
          if (columns) columns.scrollTop = 777;
        },
        focus() {},
        // A side column moves with .sidebars, which is the one that scrolls in a medium window.
        getBoundingClientRect: () => {
          if (selector === '.board-wrap') return { top: boardTop, bottom: boardTop + 300 };
          const top = selector === '.sidebars' ? 0 : -part('.sidebars').scrollTop;
          return { top, bottom: top + 500 };
        },
      });
    }
    return parts.get(selector)!;
  };
  const inColumn = (selector: string) => {
    // A phone's table has no columns for anything to be in.
    if (!html.includes('class="sidebars"')) return null;
    const at = html.search(new RegExp(`class="(?:[^"]* )?${selector.slice(1)}[" ]`));
    if (at < 0) return null;
    const column = part(at < html.indexOf('class="personal-sidebar"') ? '.public-sidebar' : '.personal-sidebar');
    return {
      closest: (outer: string) => (outer === 'aside' ? column : part(outer)),
      getBoundingClientRect: () => {
        const top = column.getBoundingClientRect().top + 50 - column.scrollTop;
        return { top, bottom: top + 100 };
      },
    };
  };
  page.app.querySelector = part;
  await page.submit();
  const socket = page.sockets[0];
  socket.open();
  // Seated, with no view yet: the first `show` brings the table, as when a
  // page comes back to a game. A lobby shown first would be a game starting,
  // whose board takes no click for half a second.
  socket.receive({ type: 'joined', gameId: 'game', token: 'secret' });
  let seq = 0,
    last: ReturnType<typeof viewFor> | null = null;
  const seen = (state: ReturnType<typeof newGame>, you: number) => (last = structuredClone(viewFor(state, you)));
  return {
    page,
    socket,
    show: (state: ReturnType<typeof newGame>, you = 0) =>
      socket.receive({ type: 'state', seq: ++seq, state: seen(state, you) }),
    /**
     * Sends what changed since the last view, as the server does after a move:
     * `event` says who made it.
     */
    update: (state: ReturnType<typeof newGame>, event: { player: number; action: string }, you = 0) => {
      const before = last;
      socket.receive({ type: 'update', seq: ++seq, event, changes: diff(before, seen(state, you)) ?? undefined });
    },
    scroll: (selector: string, top: number) => {
      part(selector)!.scrollTop = top;
    },
    top: (selector: string) => part(selector)!.scrollTop,
    /** Puts the top of the board this far below the top of the screen, or above it if negative. */
    boardAt: (top: number) => {
      boardTop = top;
    },
    broughtUp,
  };
}

test('an update leaves each part of the table scrolled where it was', async () => {
  const table = await tablePage();
  const game = startedGame('game');
  table.show(game);
  const scrollers = ['.sidebars', '.public-sidebar', '.personal-sidebar', '.log'];
  scrollers.forEach((selector, i) => table.scroll(selector, 100 + i));
  const before = table.page.app.innerHTML;
  game.log.push('Bo did something.');
  table.show(game);
  assert.notEqual(table.page.app.innerHTML, before, 'the table was redrawn');
  scrollers.forEach((selector, i) => assert.equal(table.top(selector), 100 + i, selector));
});

test('a refusal is scrolled to in its column only, and only when it is out of view', async () => {
  const table = await tablePage();
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 1 });
  table.show(game);
  const refuse = () => table.socket.receive({ type: 'error', message: 'Refused.' });

  // A wide window: each column scrolls by itself.
  for (const selector of ['.public-sidebar', '.personal-sidebar', '.log']) table.scroll(selector, 300);
  refuse();
  assert.equal(table.top('.personal-sidebar'), 50, 'just far enough');
  assert.equal(table.top('.public-sidebar'), 300);
  assert.equal(table.top('.log'), 300);
  table.scroll('.personal-sidebar', 20);
  refuse();
  assert.equal(table.top('.personal-sidebar'), 20, 'already in view');

  // A medium window: both scroll together.
  table.scroll('.personal-sidebar', 0);
  table.scroll('.sidebars', 300);
  refuse();
  assert.equal(table.top('.sidebars'), 50);
  assert.equal(table.top('.personal-sidebar'), 0);
});

test('the thief and the victim are shown what the Raider took, once', async () => {
  for (const you of [0, 1]) {
    const table = await tablePage();
    const game = startedGame('game');
    Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 4], mustRaid: true });
    game.players[1].hand.rock = 1;
    table.show(game, you);
    table.scroll('.sidebars', 0);
    table.scroll('.personal-sidebar', 300);
    table.scroll('.public-sidebar', 300);
    game.players[1].hand.rock = 0;
    game.players[0].hand.rock = 1;
    Object.assign(game, { mustRaid: false, raider: game.raider === 0 ? 1 : 0 });
    table.show(game, you);
    assert.match(table.page.app.innerHTML, /class="resource-loss"/);
    assert.equal(table.top('.personal-sidebar'), 50);
    assert.equal(table.top('.public-sidebar'), 300);
    table.scroll('.personal-sidebar', 300);
    table.show(game, you);
    assert.equal(table.top('.personal-sidebar'), 300, 'once only');
  }
});

test('the player chosen for the Raider to steal from stays chosen when an update arrives', async () => {
  const table = await tablePage();
  const { page, socket } = table;
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 4], mustRaid: true });
  // Bo and Cy each have an Outpost beside a tile, and both are at the table.
  const beside = (tile: number) => game.corners.filter(c => c.tiles.includes(tile));
  const tile = game.tiles.findIndex((_, i) => i !== game.raider && beside(i).length >= 2);
  const [bo, cy] = beside(tile);
  bo.owner = 1;
  cy.owner = 2;
  game.players[1].conn = 'bo';
  game.players[2].conn = 'cy';
  table.show(game);
  /** The player the list of whom to steal from shows as chosen. */
  const chosen = () => {
    const list = /<select id="victim"[^>]*>(.*?)<\/select>/s.exec(page.app.innerHTML);
    assert.ok(list, 'the list is on the page');
    return /<option value="(\d+)" selected>/.exec(list[1])?.[1] ?? 'none';
  };

  page.tap('tile', tile);
  assert.equal(chosen(), '1', 'the first, Bo, until another is chosen');
  page.choose({ draft: 'victim' }, '2');
  // Bo's connection drops, and comes back: the page is drawn again for each.
  Object.assign(game.players[1], { conn: null, rejoin: 'code' });
  table.show(game);
  assert.equal(chosen(), '2', 'Cy, while Bo is away');
  Object.assign(game.players[1], { conn: 'bo', rejoin: undefined });
  table.show(game);
  assert.equal(chosen(), '2', 'Cy, once Bo is back');
  await page.click('confirmRaid');
  assert.deepEqual(socket.sent.at(-1), { action: 'raider', tile, victim: 2 });
  /** Whether the list can't be changed. */
  const locked = () => /<select id="victim"[^>]*\bdisabled\b/.test(page.app.innerHTML);
  assert.ok(locked(), 'the list is locked while the move is on its way');

  // A move the server refuses leaves the choice as it was.
  socket.receive({ type: 'error', message: 'Refused.' });
  assert.equal(chosen(), '2', 'after a refusal');
  assert.ok(!locked(), 'the list can be changed again after a refusal');
  // Cancelled, the Raider's next tile starts from its first player again.
  await page.click('cancelRaid');
  page.tap('tile', tile);
  assert.equal(chosen(), '1', 'after Cancel');
  page.choose({ draft: 'victim' }, '2');
  const other = game.tiles.findIndex((_, i) => i !== game.raider && i !== tile);
  assert.ok(other >= 0, 'the board has another tile for the Raider');
  page.tap('tile', other);
  page.tap('tile', tile);
  assert.equal(chosen(), '1', 'after another tile was chosen');
});

test('a player is shown their next setup step, and the others are left where they are', async () => {
  const game = startedGame('game');
  const first = viewFor(game, 0).active!;
  const other = (first + 1) % 3;
  const mine = await tablePage();
  const theirs = await tablePage();
  const show = () => {
    mine.show(game, first);
    theirs.show(game, other);
  };
  show();
  for (const table of [mine, theirs]) table.scroll('.public-sidebar', 300);
  show();
  assert.equal(mine.top('.public-sidebar'), 300, 'no new step');
  const corner = game.corners.findIndex((_, i) => cornerOpen(game, i));
  applyAction(game, first, { action: 'place', corner }, () => 0.5);
  show();
  assert.equal(mine.top('.public-sidebar'), 50, 'the Path is next');
  assert.equal(theirs.top('.public-sidebar'), 300);
  mine.scroll('.public-sidebar', 300);
  const link = game.links.findIndex(l => l.a === corner || l.b === corner);
  applyAction(game, first, { action: 'link', link }, () => 0.5);
  show();
  assert.equal(mine.top('.public-sidebar'), 50, 'ending the turn is next');
  assert.equal(theirs.top('.public-sidebar'), 300);
  mine.scroll('.public-sidebar', 300);
  applyAction(game, first, { action: 'end' }, () => 0.5);
  show();
  assert.equal(mine.top('.public-sidebar'), 300, 'the turn has passed');
  assert.equal(theirs.top('.public-sidebar'), 50, 'their turn');
});

test('the reference cards are in the shared column, or above the log where there is no left column', async () => {
  const table = await tablePage();
  table.show(startedGame('game'));
  const order = () =>
    [
      'class="personal-sidebar"',
      'aria-label="Shared supply"',
      'aria-label="Building costs"',
      'aria-label="Points"',
      'class="compact-details log-panel"',
    ].map(mark => {
      const html = table.page.app.innerHTML;
      assert.equal(html.split(mark).length, 2, `${mark} is on the page once`);
      return html.indexOf(mark);
    });
  const sorted = (places: number[]) => places.every((at, i) => i === 0 || places[i - 1] < at);
  const [personal, ...cards] = order();
  assert.ok(sorted([...cards.slice(0, 3), personal]), 'in a wide window, the shared column has them');
  table.page.resize('narrow');
  assert.ok(sorted(order()), 'in a narrow one, they are the last things before the log');
  assert.match(
    table.page.app.innerHTML,
    /<\/section><details class="compact-details log-panel"/,
    'with nothing between Points and the log',
  );
  table.page.resize('wide');
  assert.deepEqual(order(), [personal, ...cards], 'and they go back');
});

test('a double-click that places a setup piece does not pick it up again', async () => {
  const game = startedGame('game');
  const first = viewFor(game, 0).active!;
  const table = await tablePage();
  const sent = () =>
    table.page.sockets[0].sent
      .map((m: { action: string }) => m.action)
      .filter((a: string) => ['place', 'link', 'pickup'].includes(a));
  table.show(game, first);
  const corner = game.corners.findIndex((_, i) => cornerOpen(game, i));
  const link = game.links.findIndex(l => l.a === corner || l.b === corner);
  for (const [kind, index, action] of [
    ['corner', corner, { action: 'place', corner }],
    ['link', link, { action: 'link', link }],
  ] as const) {
    const before = sent().length;
    table.page.tap(kind, index);
    applyAction(game, first, action, () => 0.5);
    table.update(game, { player: first, action: action.action }, first);
    table.page.tap(kind, index);
    assert.deepEqual(
      sent().slice(before),
      [action.action],
      'the second click, after the piece has appeared, does nothing',
    );
    table.page.later(600);
    table.page.tap(kind, index);
    assert.deepEqual(sent().slice(before), [action.action, 'pickup'], 'a later click picks it up');
    // Here the server answers it without picking anything up.
    table.update(game, { player: first, action: 'pickup' }, first);
  }
});

test('a double-click on Pick up takes back one setup piece, though the answer makes it the button for the other', async () => {
  const game = startedGame('game');
  const first = viewFor(game, 0).active!;
  const corner = game.corners.findIndex((_, i) => cornerOpen(game, i));
  const link = game.links.findIndex(l => l.a === corner || l.b === corner);
  applyAction(game, first, { action: 'place', corner }, () => 0.5);
  applyAction(game, first, { action: 'link', link }, () => 0.5);
  const table = await tablePage();
  const { page, socket } = table;
  const press = pressOn(page);
  const pickups = () => socket.sent.filter((m: { action: string }) => m.action === 'pickup');
  table.show(game, first);

  await press('pickup', { kind: 'link', index: String(link) });
  applyAction(game, first, { action: 'pickup', link }, () => 0.5);
  table.update(game, { player: first, action: 'pickup' }, first);
  assert.match(page.app.innerHTML, new RegExp(`data-act="pickup" data-kind="corner" data-index="${corner}">`));
  await press('pickup', { kind: 'corner', index: String(corner) });
  assert.deepEqual(pickups(), [{ action: 'pickup', link }], 'the second click leaves the Outpost where it is');
  page.later(600);
  await press('pickup', { kind: 'corner', index: String(corner) });
  assert.deepEqual(
    pickups(),
    [
      { action: 'pickup', link },
      { action: 'pickup', corner },
    ],
    'a later click takes it',
  );
});

test('in play, a click builds at once, and a later click on the piece picks it up, as in setup', async () => {
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 2] });
  for (const resource of RESOURCES) game.players[0].hand[resource] = 9;
  const outpost = buildOutpost(game);
  // Built on an earlier turn.
  Object.assign(game, { builds: [], beforeBuilds: null });
  const table = await tablePage();
  const sent = () =>
    table.page.sockets[0].sent.filter((m: { action: string }) =>
      ['link', 'build', 'upgrade', 'pickup'].includes(m.action),
    );
  table.show(game);
  const link = game.links.findIndex(l => l.owner === null && (l.a === outpost || l.b === outpost));
  table.page.tap('link', link);
  table.page.tap('link', link);
  assert.deepEqual(sent(), [{ action: 'link', link }], 'a double-click builds one Path');
  assert.doesNotMatch(table.page.app.innerHTML, /selection-panel/, 'with no panel');
  applyAction(game, 0, { action: 'link', link }, () => 0.5);
  table.update(game, { player: 0, action: 'link' });
  table.page.tap('link', link);
  assert.equal(sent().length, 1, 'a click just after the Path appears does nothing');
  table.page.later(600);
  table.page.tap('link', link);
  assert.deepEqual(sent().at(-1), { action: 'pickup', link }, 'a later one picks it up');
  applyAction(game, 0, { action: 'pickup', link }, () => 0.5);
  table.update(game, { player: 0, action: 'pickup' });

  table.page.tap('corner', outpost);
  assert.deepEqual(
    sent().at(-1),
    { action: 'upgrade', corner: outpost },
    'an Outpost from an earlier turn becomes a Town at once',
  );
  applyAction(game, 0, { action: 'upgrade', corner: outpost }, () => 0.5);
  table.update(game, { player: 0, action: 'upgrade' });
  table.page.later(600);
  table.page.tap('corner', outpost);
  assert.deepEqual(sent().at(-1), { action: 'pickup', corner: outpost }, 'and a click on the Town turns it back');
  assert.doesNotMatch(table.page.app.innerHTML, /selection-panel/);
  applyAction(game, 0, { action: 'pickup', corner: outpost }, () => 0.5);

  const corner = roomForOutpost(game);
  table.update(game, { player: 0, action: 'pickup' });
  table.page.tap('corner', corner);
  assert.deepEqual(sent().at(-1), { action: 'build', corner }, 'an open corner gets an Outpost at once');
  assert.doesNotMatch(table.page.app.innerHTML, /selection-panel/);
});

test('in play, a click on a piece placed this turn opens its panel where there is a choice or a wait', async () => {
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 2] });
  for (const resource of RESOURCES) game.players[0].hand[resource] = 9;
  const outpost = buildOutpost(game);
  const table = await tablePage();
  const html = () => table.page.app.innerHTML;
  const sent = () =>
    table.page.sockets[0].sent.filter((m: { action: string }) =>
      ['link', 'build', 'upgrade', 'pickup'].includes(m.action),
    );
  table.show(game);
  table.page.tap('corner', outpost);
  assert.match(html(), /class="selection-panel"/, 'an Outpost built this turn, with the cards for a Town');
  assert.match(html(), /data-act="upgrade">Upgrade to Town</);
  assert.match(html(), new RegExp(`data-index="${outpost}">Pick up Outpost<`), 'or to pick it up');
  assert.deepEqual(sent(), [], 'the click sends nothing');
  table.page.tap('tile', 0);
  assert.doesNotMatch(html(), /selection-panel/, 'a click on a tile lets go of it');
  table.page.tap('corner', outpost);
  await table.page.click('upgrade');
  assert.deepEqual(sent(), [{ action: 'upgrade', corner: outpost }], 'the panel’s button makes it a Town');
  applyAction(game, 0, { action: 'upgrade', corner: outpost }, () => 0.5);

  // A Path from the Town, and one on from it, which needs the first.
  const near = game.links.findIndex(l => l.owner === null && (l.a === outpost || l.b === outpost));
  const middle = game.links[near].a === outpost ? game.links[near].b : game.links[near].a;
  const far = game.links.findIndex(
    l => l.owner === null && l !== game.links[near] && (l.a === middle || l.b === middle),
  );
  applyAction(game, 0, { action: 'link', link: near }, () => 0.5);
  applyAction(game, 0, { action: 'link', link: far }, () => 0.5);
  table.update(game, { player: 0, action: 'upgrade' });
  table.page.later(600);
  table.page.tap('link', near);
  assert.match(
    html(),
    /Pick up the piece that depends on it first\./,
    'the panel says why the first can’t be picked up',
  );
  assert.equal(sent().length, 1, 'and the click sends nothing');
  table.page.tap('link', far);
  assert.deepEqual(sent().at(-1), { action: 'pickup', link: far }, 'the one on from it can be');
});

test('in play, a double-click that picks a piece up does not put it back', async () => {
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 2] });
  for (const resource of RESOURCES) game.players[0].hand[resource] = 9;
  const outpost = buildOutpost(game);
  // The Outpost was built on an earlier turn, the Path on this one.
  Object.assign(game, { builds: [], beforeBuilds: null });
  const link = game.links.findIndex(l => l.owner === null && (l.a === outpost || l.b === outpost));
  applyAction(game, 0, { action: 'link', link }, () => 0.5);
  const table = await tablePage();
  const sent = () =>
    table.page.sockets[0].sent.filter((m: { action: string }) =>
      ['link', 'build', 'upgrade', 'pickup'].includes(m.action),
    );
  table.show(game);

  table.page.tap('link', link);
  applyAction(game, 0, { action: 'pickup', link }, () => 0.5);
  table.update(game, { player: 0, action: 'pickup' });
  table.page.tap('link', link);
  assert.deepEqual(
    sent(),
    [{ action: 'pickup', link }],
    'the second click, after the Path is gone, does not build it again',
  );
  table.page.later(600);
  table.page.tap('link', link);
  assert.deepEqual(sent().at(-1), { action: 'link', link }, 'a later click does');
  // Here the server answers it without building anything.
  table.update(game, { player: 0, action: 'link' });

  // A click turns a Town built this turn back into an Outpost, which the second
  // click must not upgrade again.
  table.page.tap('corner', outpost);
  applyAction(game, 0, { action: 'upgrade', corner: outpost }, () => 0.5);
  table.update(game, { player: 0, action: 'upgrade' });
  table.page.later(600);
  table.page.tap('corner', outpost);
  applyAction(game, 0, { action: 'pickup', corner: outpost }, () => 0.5);
  table.update(game, { player: 0, action: 'pickup' });
  table.page.tap('corner', outpost);
  assert.deepEqual(
    sent().slice(-2),
    [
      { action: 'upgrade', corner: outpost },
      { action: 'pickup', corner: outpost },
    ],
    'the Town stays turned back',
  );
});

test('in play, a double-click that builds an Outpost does not open its panel, though a Town could go on it', async () => {
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 2] });
  for (const resource of RESOURCES) game.players[0].hand[resource] = 9;
  const corner = roomForOutpost(game);
  const table = await tablePage();
  const html = () => table.page.app.innerHTML;
  const sent = () =>
    table.page.sockets[0].sent.filter((m: { action: string }) =>
      ['link', 'build', 'upgrade', 'pickup'].includes(m.action),
    );
  table.show(game);
  table.page.tap('corner', corner);
  applyAction(game, 0, { action: 'build', corner }, () => 0.5);
  table.update(game, { player: 0, action: 'build' });
  table.page.tap('corner', corner);
  assert.doesNotMatch(html(), /selection-panel/, 'the second click, after the Outpost appears, does nothing');
  assert.deepEqual(sent(), [{ action: 'build', corner }]);
  table.page.later(600);
  table.page.tap('corner', corner);
  assert.match(html(), /class="selection-panel"/, 'a later click opens its panel');
});

test('in play, a second click waits for the answer to the first, not for whatever arrives first', async () => {
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 2] });
  for (const resource of RESOURCES) game.players[0].hand[resource] = 9;
  game.players[1].hand.rock = 1;
  const corner = roomForOutpost(game);
  const table = await tablePage();
  const html = () => table.page.app.innerHTML;
  const sent = () =>
    table.page.sockets[0].sent.filter((m: { action: string }) =>
      ['link', 'build', 'upgrade', 'pickup'].includes(m.action),
    );
  table.show(game);
  table.page.tap('corner', corner);
  // Bo's offer reaches the server just before the Outpost does.
  applyAction(game, 1, { action: 'offer', give: { rock: 1 }, want: { grain: 1 } }, () => 0.5);
  table.update(game, { player: 1, action: 'offer' });
  table.page.tap('corner', corner);
  assert.deepEqual(sent(), [{ action: 'build', corner }], 'the second click, on the board as it was, sends nothing');

  applyAction(game, 0, { action: 'build', corner }, () => 0.5);
  table.update(game, { player: 0, action: 'build' });
  table.page.tap('corner', corner);
  assert.doesNotMatch(html(), /selection-panel/, 'after the answer, the second click of a double-click does nothing');
  table.page.later(600);
  table.page.tap('corner', corner);
  assert.match(html(), /class="selection-panel"/, 'and a later one opens the panel');
});

test('the turn panel says whose turn it is, then the step', async () => {
  const table = await tablePage();
  const game = startedGame('game');
  const lines = (change: Partial<typeof game>) => {
    Object.assign(
      game,
      { phase: 'play', turn: 0, rolled: null, mustRaid: false, discards: [0, 0, 0], freePaths: 0 },
      change,
    );
    table.show(game);
    const [, title, step] = /class="turn-title">(.*?)<\/span><span class="turn-phase">(.*?)<\/span>/s.exec(
      table.page.app.innerHTML,
    )!;
    return [title, step];
  };
  // Another player's name sits in a span of its own, which sets it apart.
  const bos = '<span class="turn-name">Bo</span><span>’s turn</span>';
  assert.deepEqual(lines({}), ['Your turn', 'Roll dice']);
  assert.deepEqual(lines({ rolled: [2, 3] }), ['Your turn', 'Action phase']);
  assert.deepEqual(lines({ rolled: [3, 4], mustRaid: true }), ['Your turn', 'Move the Raider']);
  assert.deepEqual(lines({ rolled: [3, 4], mustRaid: true, discards: [3, 0, 0] }), ['Your turn', 'Discard 3 cards']);
  assert.deepEqual(lines({ rolled: [3, 4], mustRaid: true, discards: [0, 2, 0] }), [
    'Your turn',
    'Waiting for discards',
  ]);
  assert.deepEqual(lines({ rolled: [2, 3], freePaths: 2 }), ['Your turn', 'Place 2 free Paths']);
  assert.deepEqual(lines({ rolled: [2, 3], freePaths: 1 }), ['Your turn', 'Place 1 free Path']);
  assert.deepEqual(lines({ turn: 1 }), [bos, 'About to roll']);
  assert.deepEqual(lines({ turn: 1, rolled: [2, 3] }), [bos, 'Action phase']);
  assert.deepEqual(lines({ turn: 1, rolled: [3, 4], mustRaid: true }), [bos, 'Moving the Raider']);
  assert.deepEqual(lines({ turn: 1, rolled: [3, 4], mustRaid: true, discards: [3, 0, 0] }), [bos, 'Discard 3 cards']);
  assert.deepEqual(lines({ turn: 1, rolled: [2, 3], freePaths: 2 }), [bos, 'Placing free Paths']);
});

test('scrolling to a new prompt wins over the kept scroll position', async () => {
  const table = await tablePage();
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 1, rolled: [3, 4], mustRaid: true });
  table.show(game);
  table.scroll('.sidebars', 300);
  game.discards = [4, 0, 0];
  table.show(game);
  assert.equal(table.top('.sidebars'), 777, 'the discard prompt is scrolled to');
  table.scroll('.sidebars', 300);
  table.show(game);
  assert.equal(table.top('.sidebars'), 300, 'once only');
});

test('scrolling to a new prompt wins over a theft that comes with it', async () => {
  const table = await tablePage();
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 1, rolled: [3, 2] });
  game.players[0].hand.rock = 9;
  table.show(game);
  table.scroll('.sidebars', 300);
  // Missed while away: Bo's Resource Seizure, then a 7 on the next turn.
  game.players[0].hand.rock = 8;
  game.players[1].hand.rock = 1;
  game.players[1].progressCards.push({ kind: 'seizure', revealed: true, bought: 1 });
  Object.assign(game, { turn: 2, rolled: [3, 4], mustRaid: true, discards: [4, 0, 0] });
  table.show(game);
  assert.match(table.page.app.innerHTML, /class="resource-loss"/);
  assert.equal(table.top('.sidebars'), 777);
});

test('the panel for a selected spot is scrolled to when it appears, at a click or at a later update', async () => {
  const table = await tablePage();
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 2] });
  for (const resource of RESOURCES) game.players[0].hand[resource] = 9;
  // Outposts built this turn, with the cards for a Town: a click on one opens its panel.
  const corner = buildOutpost(game);
  const another = buildOutpost(game);
  table.show(game);
  table.page.tap('corner', corner);
  assert.match(table.page.app.innerHTML, /selection-panel/);
  // A supply trade settles them and spends the cards: the spot stays chosen, but
  // there is nothing to do with it.
  const hand = { ...game.players[0].hand };
  const builds = game.builds;
  for (const resource of RESOURCES) game.players[0].hand[resource] = 0;
  game.builds = [];
  table.show(game);
  assert.doesNotMatch(table.page.app.innerHTML, /selection-panel/, 'nothing to pay with');
  table.scroll('.personal-sidebar', 300);
  game.players[0].hand = hand;
  table.show(game);
  assert.match(table.page.app.innerHTML, /selection-panel/);
  assert.equal(table.top('.personal-sidebar'), 50, 'the cards bring the panel back');
  table.scroll('.personal-sidebar', 300);
  table.show(game);
  assert.equal(table.top('.personal-sidebar'), 300, 'once only');
  game.builds = builds;
  table.show(game);

  table.page.tap('corner', corner);
  assert.equal(table.top('.personal-sidebar'), 300, 'deselected');
  table.page.tap('corner', corner);
  assert.equal(table.top('.personal-sidebar'), 50, 'a click brings the panel');
  table.scroll('.personal-sidebar', 300);
  table.page.tap('corner', another);
  assert.equal(table.top('.personal-sidebar'), 50, 'and so does a click on another spot');
});

test('only a spot a click acts on takes the click, and shows a hand', async () => {
  const table = await tablePage();
  const game = startedGame('game');
  const corner = game.corners.findIndex((_, i) => cornerOpen(game, i));
  game.corners[corner].owner = 0;
  const html = () => table.page.app.innerHTML;
  const clickable = () =>
    [...html().matchAll(/class="([^"]*\bclickable\b[^"]*)" data-(tile|corner|link)="(\d+)"/g)].map(
      ([, , kind, index]) => `${kind} ${index}`,
    );
  const tapped = (kind: 'corner' | 'link' | 'tile', index: number) => {
    table.page.tap(kind, index);
    return /class="[^"]*\bselected\b[^"]*" data-/.test(html());
  };

  Object.assign(game, { phase: 'play', turn: 0, rolled: null });
  table.show(game);
  assert.deepEqual(clickable(), [], 'before the roll, nothing');
  assert.equal(tapped('corner', corner), false, 'and a click on the Outpost does nothing');
  assert.equal(tapped('tile', 0), false, 'nor on a tile');

  game.rolled = [3, 2];
  table.show(game);
  assert.deepEqual(clickable(), [], 'after it, with nothing to pay with, still nothing');
  for (const resource of RESOURCES) game.players[0].hand[resource] = 5;
  table.show(game);
  assert.ok(clickable().includes(`corner ${corner}`), 'with the cards, the Outpost to upgrade');
  assert.ok(!clickable().some(spot => spot.startsWith('tile')), 'but no tile');
  assert.equal(tapped('tile', 0), false);
  assert.equal(tapped('corner', corner), false, 'a click on the Outpost selects nothing');
  assert.equal(table.page.sockets[0].sent.at(-1).action, 'upgrade', 'but makes it a Town');
  assert.doesNotMatch(html(), /selection-panel/);

  Object.assign(game, { rolled: [3, 4], mustRaid: true });
  table.show(game);
  const tiles = clickable().filter(spot => spot.startsWith('tile'));
  assert.equal(tiles.length, game.tiles.length - 1, 'moving the Raider, every tile but its own');
  assert.ok(!tiles.includes(`tile ${game.raider}`));

  Object.assign(game, { turn: 1, rolled: [2, 3], mustRaid: false });
  table.show(game);
  assert.deepEqual(clickable(), [], 'on another player’s turn, nothing');
});

test('a scroll position is not carried into another game, seat or page', async () => {
  const table = await tablePage();
  const game = startedGame('game');
  table.show(game);
  table.scroll('.sidebars', 300);
  table.show(game, 1);
  assert.equal(table.top('.sidebars'), 0, 'another seat');
  table.scroll('.sidebars', 300);
  table.show(startedGame('other'), 1);
  assert.equal(table.top('.sidebars'), 0, 'another game');

  table.scroll('.sidebars', 300);
  const lobby = newGame('other');
  for (const name of ['Ada', 'Bo', 'Cy']) addPlayer(lobby, name, `token${name}`);
  table.show(lobby, 1);
  assert.match(table.page.app.innerHTML, /Waiting for players/);
  table.show(startedGame('other'), 1);
  assert.equal(table.top('.sidebars'), 0, 'back from another page');
});

test('a table starts at the top of the page, and an update leaves the page where it is', async () => {
  const table = await tablePage();
  assert.deepEqual(table.page.scrolledTo, [], 'the lobby is left as it is scrolled');
  const game = startedGame('game');
  table.show(game);
  assert.deepEqual(table.page.scrolledTo, [[0, 0]], 'which the table would otherwise keep');
  game.log.push('Bo did something.');
  table.show(game);
  assert.equal(table.page.scrolledTo.length, 1, 'an update');
  table.show(game, 1);
  assert.equal(table.page.scrolledTo.length, 2, 'another seat');
  table.show(startedGame('other'), 1);
  assert.equal(table.page.scrolledTo.length, 3, 'another game');
});

/** Where each of `marks` is in the page's HTML. Each is there once. */
function places(html: string, marks: string[]): number[] {
  return marks.map(mark => {
    assert.equal(html.split(mark).length, 2, `${mark} is on the page once`);
    return html.indexOf(mark);
  });
}

const inOrder = (at: number[]) => at.every((place, i) => i === 0 || at[i - 1] < place);

test('a phone has the players and the board first, then a bar with the hand and the turn, then the rest', async () => {
  const table = await tablePage();
  const game = startedGame('game');
  table.show(game);
  table.page.resize('phone');
  const html = () => table.page.app.innerHTML;
  assert.ok(
    inOrder(
      places(html(), [
        'class="table phone"',
        'aria-label="Players"',
        'class="board-wrap"',
        'class="dock-sheets"',
        'aria-labelledby="setup-heading"',
        'class="dock-bar',
        'class="my-resources-panel"',
        'aria-label="Turn controls"',
        'class="below"',
        'class="pieces-left"',
        'aria-label="Shared supply"',
        'aria-label="Building costs"',
        'aria-label="Points"',
        'class="compact-details log-panel"',
        'class="theme-slot"',
      ]),
    ),
  );
  assert.doesNotMatch(html(), /sidebar/, 'it has no columns');
  assert.match(html(), /^<h1 class="visually-hidden">Hexagame<\/h1><div class="table phone">/, 'nor anything above');

  // An away player's row says so, and the button for their rejoin link is under the board.
  const players = () => /aria-label="Players">(.*?)<\/section>/s.exec(html())![1];
  assert.doesNotMatch(html(), /rejoin-link/, 'nobody is away');
  Object.assign(game.players[1], { conn: null, rejoin: 'code' });
  table.show(game);
  assert.match(players(), /<em>away<\/em>/);
  assert.doesNotMatch(players(), /rejoin-link/, 'a row has no room for the button');
  assert.ok(
    inOrder(places(html(), ['class="below"', 'class="rejoin-links"', 'data-act="copyRejoin"', 'class="pieces-left"'])),
  );

  // In play, the cards and the trades are under the board too, and the bar says whose turn it is.
  Object.assign(game, { phase: 'play', turn: 1, rolled: [2, 3] });
  table.show(game);
  assert.ok(
    inOrder(
      places(html(), [
        'class="board-wrap"',
        'class="dock-sheets"',
        'class="dock-bar',
        'class="below"',
        'aria-label="Your Progress Cards"',
        'aria-label="Offer a player trade"',
        'class="supply-options"',
        'aria-label="Shared supply"',
      ]),
    ),
  );
  assert.match(html(), /<div class="dock-sheets"><\/div>/, 'with nothing waiting, nothing is on top of the bar');

  table.page.resize('wide');
  assert.match(html(), /class="personal-sidebar"/, 'a wider window has its columns back');
  assert.doesNotMatch(html(), /class="dock/);
  assert.match(players(), /data-act="copyRejoin"/, 'and the button in the away player’s row');
  assert.doesNotMatch(html(), /class="rejoin-links"/);
});

test('on a phone, what waits for the player and what the page has to say are on top of the bar', async () => {
  const table = await tablePage();
  table.page.resize('phone');
  const game = startedGame('game');
  /** What is on top of the bar. */
  const sheets = () => /<div class="dock-sheets">(.*?)<\/div><div class="dock-bar/s.exec(table.page.app.innerHTML)![1];
  const play = (change: Partial<typeof game>) => {
    Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 4], mustRaid: false, discards: [0, 0, 0] }, change);
    table.show(game);
    return sheets();
  };
  for (const player of game.players) player.hand.rock = 8;
  assert.match(play({ mustRaid: true, discards: [4, 4, 4] }), /id="required-discard"/);
  assert.match(play({ mustRaid: true, discards: [0, 4, 0] }), /Waiting for discards/, 'while others discard');
  assert.match(play({ mustRaid: true }), /id="required-raider"/);
  table.socket.receive({ type: 'error', message: 'Refused.' });
  assert.match(sheets(), /id="required-raider".*class="notice">Refused\./s, 'a refusal, in the prompt it is about');
  assert.equal(play({}), '', 'nothing, once nothing waits');
  table.socket.receive({ type: 'error', message: 'Refused.' });
  assert.match(sheets(), /^<div class="notice" role="alert">Refused\.<\/div>$/, 'a refusal with no prompt to be in');

  // What the Raider took, then an offer to answer.
  play({ turn: 1, mustRaid: true });
  game.players[0].hand.rock = 7;
  game.players[1].hand.rock = 9;
  assert.match(play({ turn: 1, raider: game.raider === 0 ? 1 : 0 }), /^<p class="resource-loss" role="status">/);
  game.players[0].hand.clay = 1;
  applyAction(game, 1, { action: 'offer', give: { rock: 1 }, want: { clay: 1 } }, Math.random);
  table.show(game);
  assert.match(sheets(), /class="resource-loss".*class="trade-prompt needs-you"/s, 'under the news, nearest the bar');

  // An offer the player accepted stays there. One they rejected is under the board, where it covers nothing.
  const underBoard = () => /<aside class="below"[^>]*>(.*?)<\/aside>/s.exec(table.page.app.innerHTML)![1];
  applyAction(game, 0, { action: 'accept', offer: game.offers[0].id }, Math.random);
  table.show(game);
  assert.match(sheets(), /class="trade-prompt "/, 'accepted');
  applyAction(game, 0, { action: 'reject', offer: game.offers[0].id }, Math.random);
  table.show(game);
  assert.doesNotMatch(sheets(), /trade-prompt/, 'rejected');
  assert.match(underBoard(), /^<section class="trade-prompt "/, 'the first thing under the board');

  // The result takes the place of the turn, which the bar no longer has.
  Object.assign(game, { phase: 'over', winner: 1, offers: [] });
  table.show(game);
  assert.match(sheets(), /class="victory-banner"/);
  assert.doesNotMatch(table.page.app.innerHTML, /aria-label="Turn controls"/);

  // Nothing of it is above the table, where it would move the board: not even the connection's state.
  table.socket.close(1006);
  assert.match(sheets(), /^<span class="conn">connecting…<\/span>/);
  assert.doesNotMatch(table.page.app.innerHTML, /<header>/);
  table.page.resize('wide');
  assert.match(
    table.page.app.innerHTML,
    /<header><span class="conn">connecting…<\/span><\/header>/,
    'as it is elsewhere',
  );
});

test('on a phone the page moves only to bring back the board for a move to make on it', async () => {
  const table = await tablePage();
  table.page.resize('phone');
  const game = startedGame('game');
  const play = (change: Partial<typeof game>) => {
    Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 4], mustRaid: false, discards: [0, 0, 0] }, change);
    table.show(game);
  };
  for (const player of game.players) player.hand.rock = 8;
  play({ turn: 1 });
  /** How often the page has gone back to its top since the table was first drawn. */
  const glides = () => table.page.scrolledTo.slice(1);
  const toBoard = [{ top: 0, behavior: 'smooth' }];

  // The player is reading the log, with the board off the top of the screen.
  table.boardAt(-400);
  play({ mustRaid: true, discards: [4, 0, 0] });
  assert.deepEqual(table.broughtUp, [], 'a discard is on top of the bar, in view already');
  assert.deepEqual(glides(), [], 'and is not made on the board');
  play({ mustRaid: true });
  assert.deepEqual(glides(), [toBoard], 'the Raider is moved on the board');
  play({ mustRaid: true });
  assert.deepEqual(glides(), [toBoard], 'once for the step');
  play({ freePaths: 2 });
  assert.deepEqual(glides(), [toBoard, toBoard], 'free Paths are built on it');
  play({ freePaths: 1 });
  assert.deepEqual(glides(), [toBoard, toBoard], 'the second is the same step');
  play({ turn: 1, mustRaid: true });
  assert.deepEqual(glides(), [toBoard, toBoard], 'another player’s move asks nothing of this one');

  // With the board on the screen the page stays where it is, the list of players scrolled away or not.
  table.boardAt(60);
  play({ mustRaid: true });
  assert.deepEqual(glides(), [toBoard, toBoard]);
  assert.deepEqual(table.broughtUp, []);

  // On its side a phone has no bar at the bottom: what waits is under the board, and is scrolled to.
  table.page.resize('phone on its side');
  table.boardAt(-400);
  play({});
  play({ mustRaid: true });
  assert.deepEqual(table.broughtUp, ['#required-raider']);
  assert.deepEqual(glides(), [toBoard, toBoard], 'so the board is not');
});

test('what an Action Card asks is scrolled to as it opens, and on a phone stops above the bar', async () => {
  const table = await tablePage();
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 2], turnNumber: 4 });
  game.players[0].progressCards.push({ kind: 'discovery', revealed: false, bought: 1 });
  const play = () =>
    table.page.click('playCard', { dataset: { act: 'playCard', card: '0' }, disabled: false, textContent: '' });
  table.show(game);
  // The card is new to the page, which scrolled to it as to one just drawn.
  table.broughtUp.length = 0;
  assert.equal(table.page.underBar, '', 'a window with columns has no bar over its page');

  // The choices open under the cards, where the window may end: unseen, the button seems to do nothing.
  await play();
  assert.match(table.page.app.innerHTML, /Choose two resources from the supply/);
  assert.deepEqual(table.broughtUp, ['.card-options']);
  game.log.push('Bo did something.');
  table.show(game);
  assert.match(table.page.app.innerHTML, /Choose two resources from the supply/);
  assert.deepEqual(table.broughtUp, ['.card-options'], 'once, as they open');

  // Each of Resource Discovery's lists opens downwards, and is scrolled to as it does.
  let lists = 0;
  const list = (open: boolean, name: string) => ({
    isConnected: true,
    open,
    dataset: {},
    classList: { contains: (asked: string) => asked === name },
    scrollIntoView: () => lists++,
  });
  table.page.toggle(list(true, 'resource-picker'));
  assert.equal(lists, 1);
  table.page.toggle(list(false, 'resource-picker'));
  table.page.toggle(list(true, 'compact-details'));
  assert.equal(lists, 1, 'not as it closes, and not another part of the page that opens');

  // A phone's bar lies over the bottom of its page. The browser is told how
  // much of the screen that is, so what is scrolled to stops above the bar.
  table.page.resize('phone');
  assert.equal(table.page.underBar, '90px');
  await play();
  assert.deepEqual(table.broughtUp, ['.card-options', '.card-options']);
  // On its side a phone has no bar at the bottom of its screen.
  table.page.resize('phone on its side');
  assert.equal(table.page.underBar, '');
});

test('a double-click on the start button sends one start, and a refusal brings the button back', async () => {
  const page = browser('create');
  await page.submit();
  const socket = page.sockets[0];
  socket.open();
  page.joined(socket);
  const lobby = newGame('game');
  for (const name of ['Ada', 'Bo', 'Cy']) addPlayer(lobby, name, `token${name}`);
  socket.receive({ type: 'state', seq: 1, state: viewFor(lobby, 0) });
  const starts = () => socket.sent.filter((message: { action: string }) => message.action === 'start').length;

  await page.click('start');
  assert.match(
    page.app.innerHTML,
    /aria-label="Starting…" data-act="start" disabled data-sending style="[^"]*"><span class="sending-label">Start game</,
    'the button says so at once',
  );
  assert.match(
    page.app.innerHTML,
    /data-act="numbers" data-numbers="random" disabled data-waits/,
    'and the numbers can’t change once the start is sent: the server would refuse it after the start',
  );
  await page.click('start');
  assert.equal(starts(), 1, 'the second click sends nothing');

  socket.receive({ type: 'error', message: 'Refused.' });
  assert.match(page.app.innerHTML, /data-act="start">Start game/, 'it can be tried again');
});

test('a double-click on Start places nothing on the board that its answer brings under the pointer', async () => {
  const lobby = newGame('game');
  for (const name of ['Ada', 'Bo', 'Cy']) addPlayer(lobby, name, `token${name}`);
  const game = structuredClone(lobby);
  applyAction(game, 0, { action: 'start' }, () => 0.5);
  // The page is the first player's, who can place an Outpost with one click.
  const first = viewFor(game, 0).active!;
  const table = await tablePage();
  const { page, socket } = table;
  const moves = () =>
    socket.sent.map((m: { action: string }) => m.action).filter((a: string) => !['create', 'join'].includes(a));
  table.show(lobby, first);

  await page.click('start');
  table.update(game, { player: first, action: 'start' }, first);
  assert.match(page.app.innerHTML, /<svg class="board" /);
  const corner = game.corners.findIndex((_, i) => cornerOpen(game, i));
  page.tap('corner', corner);
  assert.deepEqual(moves(), ['start'], 'the second click lands on the board, and places nothing');
  page.later(600);
  page.tap('corner', corner);
  assert.deepEqual(moves(), ['start', 'place'], 'a later click does');
});

test('a clock set back after the game starts holds up no click on the board', async () => {
  const lobby = newGame('game');
  for (const name of ['Ada', 'Bo', 'Cy']) addPlayer(lobby, name, `token${name}`);
  const game = structuredClone(lobby);
  applyAction(game, 0, { action: 'start' }, () => 0.5);
  const first = viewFor(game, 0).active!;
  const table = await tablePage();
  const { page, socket } = table;
  const places = () => socket.sent.filter((m: { action: string }) => m.action === 'place');
  table.show(lobby, first);

  await page.click('start');
  table.update(game, { player: first, action: 'start' }, first);
  page.later(60_000);
  page.later(-120_000); // a minute into setup, the clock is set back two minutes
  const corner = game.corners.findIndex((_, i) => cornerOpen(game, i));
  page.tap('corner', corner);
  assert.deepEqual(places(), [{ action: 'place', corner }]);
});

test('a double-click on Reject rejects one offer, not the one that moves up into its place', async () => {
  const page = browser('create');
  await page.submit();
  const socket = page.sockets[0];
  socket.open();
  page.joined(socket);
  const game = newGame('game');
  for (const name of ['Ada', 'Bo', 'Cy']) addPlayer(game, name, `token${name}`);
  applyAction(game, 0, { action: 'start' }, () => 0.5);
  Object.assign(game, { phase: 'play', turn: 0, rolled: [1, 1] });
  for (const player of [1, 2]) {
    game.players[player].hand.timber = 1;
    applyAction(game, player, { action: 'offer', give: { timber: 1 }, want: { clay: 1 } }, Math.random);
  }
  const [first, second] = game.offers.map(o => o.id);
  let shown = structuredClone(viewFor(game, 0));
  const show = (n: number) =>
    socket.receive({ type: 'state', seq: n, state: (shown = structuredClone(viewFor(game, 0))) });
  /** The server's answer to Ada's move, with what it changed. */
  const answer = (n: number, action: string) => {
    const before = shown;
    shown = structuredClone(viewFor(game, 0));
    socket.receive({ type: 'update', seq: n, event: { player: 0, action }, changes: diff(before, shown) ?? undefined });
  };
  const reject = (offer: number) => ({
    dataset: { act: 'reject', offer: String(offer) },
    disabled: false,
    textContent: '',
  });
  const sent = () =>
    socket.sent.filter((m: { action: string }) => m.action === 'reject').map((m: { offer: number }) => m.offer);
  show(1);
  assert.match(page.app.innerHTML, /data-act="reject"/);
  await page.click('reject', reject(first));
  assert.deepEqual(sent(), [], 'nor does one just as offers appear, meant for what they covered');
  page.later(600);

  const button = await page.click('reject', reject(first));
  await page.click('reject', button);
  assert.deepEqual(sent(), [first], 'a second press before the answer sends nothing');

  applyAction(game, 0, { action: 'reject', offer: first }, Math.random);
  answer(2, 'reject');
  await page.click('reject', reject(second));
  assert.deepEqual(sent(), [first], 'nor does one just after the list moves');

  page.later(600);
  await page.click('reject', reject(second));
  assert.deepEqual(sent(), [first, second], 'the other offer can be rejected after that');
});

test('a double-click on Accept accepts, and does not go on to reject instead', async () => {
  const page = browser('create');
  await page.submit();
  const socket = page.sockets[0];
  socket.open();
  page.joined(socket);
  const game = newGame('game');
  for (const name of ['Bo', 'Ada', 'Cy']) addPlayer(game, name, `token${name}`);
  applyAction(game, 0, { action: 'start' }, () => 0.5);
  Object.assign(game, { phase: 'play', turn: 0, rolled: [1, 1] });
  game.players[0].hand.clay = 1;
  game.players[1].hand.timber = 1;
  let shown = structuredClone(viewFor(game, 1));
  const show = (n: number, seat: number) =>
    socket.receive({ type: 'state', seq: n, state: (shown = structuredClone(viewFor(game, seat))) });
  /** The server's answer to Ada's move, with what it changed. */
  const answer = (n: number, action: string) => {
    const before = shown;
    shown = structuredClone(viewFor(game, 1));
    socket.receive({ type: 'update', seq: n, event: { player: 1, action }, changes: diff(before, shown) ?? undefined });
  };
  const press = (act: string, data: Record<string, string> = {}) =>
    page.click(act, {
      dataset: { act, offer: String(game.offers[0].id), ...data },
      disabled: false,
      textContent: '',
    });
  const sent = () =>
    socket.sent
      .map((m: { action: string }) => m.action)
      .filter((a: string) => ['accept', 'reject', 'trade', 'cancelOffer'].includes(a));
  show(1, 1);
  applyAction(game, 0, { action: 'offer', give: { clay: 1 }, want: { timber: 1 } }, Math.random);
  show(2, 1);
  assert.match(page.app.innerHTML, /trade-prompt needs-you/);
  page.later(600);
  await press('accept');
  applyAction(game, 1, { action: 'accept', offer: game.offers[0].id }, Math.random);
  answer(3, 'accept');
  assert.match(page.app.innerHTML, /You accepted/);
  await press('reject');
  assert.deepEqual(sent(), ['accept']);
  page.later(600);
  await press('reject');
  assert.deepEqual(sent(), ['accept', 'reject'], 'they may still change their mind');
  // The server answers it, changing nothing here: the test leaves the offer accepted.
  answer(4, 'reject');

  // Its maker sees who has answered, and whom to trade with.
  show(5, 0);
  page.later(600);
  assert.match(page.app.innerHTML, /Trade with Ada/);
  assert.match(page.app.innerHTML, /Waiting…/);
  assert.match(page.app.innerHTML, /Reject all/);
  await press('trade', { player: '1' });
  assert.deepEqual(JSON.parse(JSON.stringify(socket.sent.at(-1))), {
    action: 'trade',
    offer: game.offers[0].id,
    player: 1,
  });
});

test('a spent rejoin link ends with the server’s message, from the line or from the game', async () => {
  const line = browser('rejoin');
  await flush();
  line.sockets[0].close(1006);
  line.failQueue(410);
  await line.step();
  assert.equal(line.sockets.length, 1, 'no second socket');
  assert.match(line.app.innerHTML, /Queue request refused/);
  assert.match(line.app.innerHTML, /Start a new game/);

  const game = browser('rejoin');
  await flush();
  game.sockets[0].open();
  game.sockets[0].receive({ type: 'error', message: REJOIN_GONE });
  assert.match(game.app.innerHTML, /rejoin link no longer works/);
  assert.match(game.app.innerHTML, /Start a new game/);
  assert.equal(game.storage.size, 0, 'nothing is saved');
});

// ---- a page left open across a release ----

test('a page from another release reloads itself as it returns to its seat, and the new page is let in', async () => {
  const old = browser('return', '#g=game', {}, { page: 'aaa111', server: 'bbb222' });
  await flush();
  assert.equal(old.reloads, 1);
  assert.equal(old.sockets.length, 0, 'the old page never connects');
  assert.deepEqual(old.requests, [ticketFor('return'), '/queue/ticket'], 'it gives back the ticket it took');
  assert.equal(old.tabStorage.get('hexagame:reloaded-for'), 'bbb222');
  assert.equal(old.tabStorage.has('hexagame:resume'), false, 'a saved seat needs nothing carried over');

  const fresh = browser(
    'return',
    '#g=game',
    { browser: [...old.storage], tab: [...old.tabStorage] },
    { page: 'bbb222', server: 'bbb222' },
  );
  await flush();
  assert.equal(fresh.reloads, 0);
  assert.equal(fresh.sockets.length, 1);
  fresh.sockets[0].open();
  assert.deepEqual(fresh.sockets[0].sent, [{ action: 'join', gameId: 'game', token: 'secret' }]);
  fresh.joined(fresh.sockets[0]);
  assert.doesNotMatch(fresh.app.innerHTML, /out of date/);
});

for (const kind of ['create', 'join'] as const) {
  test(`a ${kind} made from a page of another release carries on after the page reloads itself`, async () => {
    const old = browser(kind, undefined, {}, { page: 'aaa111', server: 'bbb222' });
    await old.submit();
    assert.equal(old.reloads, 1);
    assert.equal(old.sockets.length, 0);
    assert.ok(old.requests.includes('/queue/ticket'), 'the ticket is given back');

    const fresh = browser(
      kind,
      undefined,
      { browser: [...old.storage], tab: [...old.tabStorage] },
      { page: 'bbb222', server: 'bbb222' },
    );
    await flush();
    assert.deepEqual(fresh.requests, [ticketFor(kind)], 'with no second click');
    assert.equal(fresh.tabStorage.has('hexagame:resume'), false, 'it is carried on with once');
    fresh.sockets[0].open();
    assert.deepEqual(fresh.sockets[0].sent, [
      kind === 'create' ? { action: 'create', name: 'Ada' } : { action: 'join', gameId: 'game', name: 'Ada' },
    ]);
    fresh.joined(fresh.sockets[0]);
    assert.match(fresh.app.innerHTML, /Waiting for players/);

    // Loaded once more in a tab with no seat, the page has nothing left to carry on with.
    const again = browser(
      kind,
      undefined,
      { browser: [], tab: [...fresh.tabStorage] },
      { page: 'bbb222', server: 'bbb222' },
    );
    await flush();
    assert.deepEqual(
      again.requests.filter(url => url.startsWith('/queue')),
      [],
    );
  });
}

test('a page that reloaded for a release and is still not on it does not reload again, and says so', async () => {
  const page = browser(
    'return',
    '#g=game',
    { browser: [['hexagame:token:game', 'secret']], tab: [['hexagame:reloaded-for', 'bbb222']] },
    { page: 'aaa111', server: 'bbb222' },
  );
  await flush();
  assert.equal(page.reloads, 0);
  assert.equal(page.sockets.length, 1, 'it carries on as it is');
  page.sockets[0].open();
  page.joined(page.sockets[0]);
  assert.match(page.app.innerHTML, /This page is out of date[^<]*<button data-reload>Reload it<\/button>/);
});

test('a later release than the one a page reloaded for reloads it again', async () => {
  const page = browser(
    'return',
    '#g=game',
    { browser: [['hexagame:token:game', 'secret']], tab: [['hexagame:reloaded-for', 'bbb222']] },
    { page: 'bbb222', server: 'ccc333' },
  );
  await flush();
  assert.equal(page.reloads, 1);
  assert.equal(page.tabStorage.get('hexagame:reloaded-for'), 'ccc333');
});

test('a page that cannot remember reloading does not reload, since nothing would stop it doing so again', async () => {
  const page = browser('return', '#g=game', {}, { page: 'aaa111', server: 'bbb222', tabBlocked: true });
  await flush();
  assert.equal(page.reloads, 0);
  assert.equal(page.sockets.length, 1);
  page.sockets[0].open();
  page.joined(page.sockets[0]);
  assert.match(page.app.innerHTML, /This page is out of date/);
});

test("a server that names the page's own release, or none, leaves the page alone", async () => {
  for (const release of [{ page: 'aaa111', server: 'aaa111' }, { page: 'aaa111' }, { server: 'bbb222' }]) {
    const page = browser('return', '#g=game', {}, release);
    await flush();
    assert.equal(page.reloads, 0);
    assert.equal(page.sockets.length, 1);
    page.sockets[0].open();
    page.joined(page.sockets[0]);
    assert.doesNotMatch(page.app.innerHTML, /out of date/);
  }
});

test('a create or join left over from a reload is dropped when it is old, or for another game', async () => {
  const stash = (intent: object, at = Date.now()): [string, string][] => [
    ['hexagame:resume', JSON.stringify({ at, intent })],
  ];
  const create = { kind: 'create', message: { action: 'create', name: 'Ada' } };
  const cases: ['create' | 'join', [string, string][]][] = [
    ['create', stash(create, Date.now() - 5 * 60_000)],
    ['join', stash({ kind: 'join', message: { action: 'join', gameId: 'another', name: 'Ada' } })],
    ['join', stash(create)],
    ['create', stash({ kind: 'return', message: { action: 'join', gameId: 'game', token: 'stolen' } })],
    ['create', [['hexagame:resume', '{"at":']]],
  ];
  for (const [kind, tab] of cases) {
    const page = browser(kind, undefined, { tab });
    await flush();
    assert.deepEqual(
      page.requests.filter(url => url.startsWith('/queue')),
      [],
      JSON.stringify(tab),
    );
    assert.equal(page.sockets.length, 0);
    assert.equal(page.tabStorage.has('hexagame:resume'), false, 'and is not kept');
    assert.match(page.app.innerHTML, kind === 'create' ? /Create game/ : /Join game/);
  }
});

// ---- requests that name their game ----

test('a join, a return and a rejoin name their game in the address, and a create names none', async () => {
  const create = browser('create');
  await create.submit();
  assert.deepEqual(
    create.requests.filter(url => url.startsWith('/queue')),
    ['/queue?kind=create'],
  );
  assert.equal(create.bodies[create.requests.indexOf('/queue?kind=create')], undefined);

  const join = browser('join', '#g=k7m2p9xwtz');
  await join.submit();
  assert.deepEqual(
    join.requests.filter(url => url.startsWith('/queue')),
    ['/queue?kind=join&game=k7m2p9xwtz'],
  );

  const back = browser('return', '#g=k7m2p9xwtz', { browser: [['hexagame:token:k7m2p9xwtz', 'secret']] });
  await flush();
  assert.deepEqual(back.requests, ['/queue?kind=return&game=k7m2p9xwtz']);
  assert.deepEqual(
    JSON.parse(back.bodies[0]!),
    { gameId: 'k7m2p9xwtz', token: 'secret' },
    'the seat still goes in the body, never the address',
  );

  const rejoin = browser('rejoin', '#g=k7m2p9xwtz&r=code');
  await flush();
  assert.deepEqual(rejoin.requests, ['/queue?kind=return&game=k7m2p9xwtz']);
  assert.deepEqual(JSON.parse(rejoin.bodies[0]!), { gameId: 'k7m2p9xwtz', rejoin: 'code' });
});

test('a game ID from the address is escaped before it goes into a request', async () => {
  const page = browser('join', '#g=a%26b%3Dc%20d%2F%3F');
  await page.submit();
  assert.deepEqual(
    page.requests.filter(url => url.startsWith('/queue')),
    ['/queue?kind=join&game=a%26b%3Dc%20d%2F%3F'],
  );
});

test('a ticket retaken after it lapsed, or after the server forgot it, still names the game', async () => {
  const page = browser('join');
  await page.submit();
  page.sockets[0].open();
  page.sockets[0].close(TRY_AGAIN_LATER);
  await page.retry();
  assert.deepEqual(
    page.requests.filter(url => url.startsWith('/queue?')),
    ['/queue?kind=join&game=game', '/queue?kind=join&game=game'],
  );

  // The server forgets the ticket of a page that is waiting in line: its next check finds none.
  const inLine = browser('join');
  inLine.waitInLine();
  await inLine.submit();
  inLine.failQueue(404);
  await inLine.step();
  assert.deepEqual(
    inLine.requests.filter(url => url.startsWith('/queue')),
    ['/queue?kind=join&game=game', '/queue/ticket', '/queue?kind=join&game=game'],
  );
});

test('an invite link asks what is paused for its own game, and the landing page for none', async () => {
  const landing = browser('create', '', {}, {}, true);
  await flush();
  assert.deepEqual(landing.requests, ['/status']);
  assert.match(landing.app.innerHTML, /Create game/);

  const invite = browser('join', '#g=k7m2p9xwtz', {}, {}, true);
  await flush();
  assert.deepEqual(invite.requests, ['/status?game=k7m2p9xwtz']);
  assert.match(invite.app.innerHTML, /Join game/);
});

// ---- several game processes on one machine ----

test("a page told its game's process is restarting tries again soon, and does not say the server is full", async () => {
  const page = browser('return');
  await flush();
  page.sockets[0].open();
  page.joined(page.sockets[0]);
  // The process restarts: the socket drops, and the proxy sends the page's next
  // request to another process.
  page.sockets[0].close(1006);
  page.failQueue(502);
  assert.equal(await page.step(), 500);
  assert.equal(page.sockets.length, 1);
  assert.match(page.app.innerHTML, /connecting…/);
  assert.doesNotMatch(page.app.innerHTML, /full|Queue request refused/);
  assert.equal(await page.step(), 1000, 'the delay for a dropped connection, not the one for a full server');
  assert.equal(page.storage.get('hexagame:token:game'), 'secret');
  page.failQueue(200);
  await page.retry();
  page.sockets[1].open();
  assert.deepEqual(page.sockets[1].sent, [{ action: 'join', gameId: 'game', token: 'secret' }]);
});

test("a page told it is out of date keeps its seat and stops, with the server's words", async () => {
  const page = browser('return');
  await flush();
  page.sockets[0].open();
  page.joined(page.sockets[0]);
  page.sockets[0].close(1006);
  page.failQueue(409);
  await page.step();
  assert.equal(page.sockets.length, 1);
  assert.match(page.app.innerHTML, /Queue request refused\./, 'what the server said, shown as it is');
  assert.equal(page.storage.get('hexagame:token:game'), 'secret', 'only "gone" makes a page forget its seat');
  assert.throws(() => page.nextTimerRuns(), /a retry or poll is scheduled/, 'trying again would get the same answer');
});

test('a join refused over the socket as out of date leaves a seat the browser holds alone', async () => {
  const page = browser('join', '#g=game', { browser: [['hexagame:name', 'Ada']] });
  await page.submit();
  page.sockets[0].open();
  page.sockets[0].receive({ type: 'error', message: 'This page is out of date. Reload it to carry on.' });
  assert.match(page.app.innerHTML, /This page is out of date\. Reload it to carry on\./);
  assert.doesNotMatch(page.app.innerHTML, /expired/);
});

// ------------------------------------------ the cover on a shared device ---

/**
 * A game in play, Ada's, Bo's and Cy's, with `turn` the player whose turn it is
 * and three rock in Bo's hand.
 */
function gameInPlay(turn = 1): ReturnType<typeof newGame> {
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn });
  game.players[1].hand.rock = 3;
  return game;
}

/** A tab the lobby's button opened, in view, as it opens, and seated as Bo, the second player. */
async function bosTab() {
  const page = browser(
    'join',
    '#g=game&tab=new&n=i',
    { browser: [...adaSeat, ['hexagame:newtabs:game', 'i']] },
    {},
    true,
  );
  await page.submit();
  const socket = page.sockets[0];
  socket.open();
  page.joined(socket, 'tokenBo', 'Bo');
  let seq = 0;
  return {
    page,
    show: (game: ReturnType<typeof newGame>) => socket.receive({ type: 'state', seq: ++seq, state: viewFor(game, 1) }),
  };
}

/** What the cover must never show: the hand, the cards, the board, the log or the trade forms. */
function assertNothingPrivate(html: string): void {
  for (const part of [
    /Your resources/,
    /Progress Cards/,
    /class="board"/,
    /Game log/,
    /Player trades/,
    /Supply trades/,
    /rock/,
    /held/,
  ]) {
    assert.doesNotMatch(html, part);
  }
}

test('a tab for another player covers its table as it goes out of view, and shows it again at a click', async () => {
  const { page, show } = await bosTab();
  const game = gameInPlay();
  show(game);
  assert.match(page.app.innerHTML, /Your resources/);
  page.look('away');
  // Already covered while out of view, so nothing shows for an instant on its return.
  assert.match(page.app.innerHTML, /<h2 id="cover-heading">.*Bo’s tab<\/h2>/);
  assert.match(page.app.innerHTML, /<p>Your turn · Roll dice<\/p>/, 'whose turn it is, which every player sees');
  assert.match(page.app.innerHTML, /<p class="cover-why">Pass this device to Bo\.<\/p>/);
  assert.match(page.app.innerHTML, /data-act="uncover" aria-describedby="cover-status">Show Bo’s hand</);
  assertNothingPrivate(page.app.innerHTML);
  page.look('back');
  assert.match(page.app.innerHTML, /Bo’s tab/, 'still covered once it is back in view');
  game.log.push('Bo received 1 rock.');
  show(game);
  assert.match(page.app.innerHTML, /Bo’s tab/, 'an update leaves the cover on');
  assertNothingPrivate(page.app.innerHTML);
  await page.click('uncover');
  assert.match(page.app.innerHTML, /Your resources/);
  assert.match(page.app.innerHTML, /Bo received 1 rock\./);
  assert.doesNotMatch(page.app.innerHTML, /hand-cover/);
  page.look('away');
  assert.match(page.app.innerHTML, /Bo’s tab/, 'and covered again the next time');
});

test('a double-click on the cover’s button places nothing on the board it shows', async () => {
  const { page, show } = await bosTab();
  const game = startedGame('game');
  assert.equal(viewFor(game, 1).active, 1, 'Bo places the first Outpost, with one click');
  show(game);
  page.later(600); // the game started a while ago
  page.look('away');
  page.look('back');
  assert.match(page.app.innerHTML, /id="cover-heading"/);
  const places = () => page.sockets[0].sent.filter((m: { action: string }) => m.action === 'place');
  const corner = game.corners.findIndex((_, i) => cornerOpen(game, i));

  await page.click('uncover');
  assert.match(page.app.innerHTML, /<svg class="board" /);
  page.tap('corner', corner);
  assert.deepEqual(places(), [], 'the second click lands on the board, and places nothing');
  page.later(600);
  page.tap('corner', corner);
  assert.deepEqual(places(), [{ action: 'place', corner }], 'a later click does');
});

test('the tab that opened a tab for another player covers its table too, but not its lobby', async () => {
  const page = browser('create');
  await page.submit();
  const socket = page.sockets[0];
  socket.open();
  page.joined(socket);
  await page.click('newTab');
  assert.equal(page.storage.get('hexagame:shared:game'), '1', 'the browser’s tabs in this game now share the device');
  page.look('away');
  assert.match(page.app.innerHTML, /Waiting for players/, 'the lobby has nothing to hide');
  page.look('back');
  const game = gameInPlay(0);
  socket.receive({ type: 'state', seq: 1, state: viewFor(game, 0) });
  assert.doesNotMatch(page.app.innerHTML, /hand-cover/, 'a game started in front of its player isn’t covered');
  page.look('away');
  assert.match(page.app.innerHTML, /Ada’s tab/);
  assertNothingPrivate(page.app.innerHTML);
  page.look('back');
  await page.click('uncover');
  assert.match(page.app.innerHTML, /Your resources/);
});

test('a game that starts while a shared tab is out of view comes back covered', async () => {
  const { page, show } = await bosTab();
  page.look('away');
  assert.match(page.app.innerHTML, /Waiting for players/);
  show(gameInPlay());
  assert.match(page.app.innerHTML, /Bo’s tab/);
  page.look('back');
  assert.match(page.app.innerHTML, /Bo’s tab/);
});

test('a tab on a device of its own never covers, nor does one whose browser shares another game', async () => {
  const page = browser('return', '#g=game', { browser: [...adaSeat, ['hexagame:shared:other', '1']] });
  await flush();
  page.sockets[0].open();
  page.joined(page.sockets[0]);
  page.sockets[0].receive({ type: 'state', seq: 1, state: viewFor(gameInPlay(0), 0) });
  page.look('away');
  assert.match(page.app.innerHTML, /Your resources/);
  page.look('back');
  assert.match(page.app.innerHTML, /Your resources/);
  assert.doesNotMatch(page.app.innerHTML, /hand-cover|uncover/);
});

test('a rejoin link that seats another player beside the browser’s own marks the device as shared', async () => {
  const page = browser('return', '#g=game&r=code', { browser: adaSeat });
  await flush();
  page.sockets[0].open();
  page.sockets[0].receive({ type: 'joined', gameId: 'game', token: 'tokenBo' });
  assert.equal(page.storage.get('hexagame:shared:game'), '1', 'so the tab with the browser’s own seat covers too');
  page.sockets[0].receive({ type: 'state', seq: 0, state: viewFor(gameInPlay(), 1) });
  page.look('away');
  assert.match(page.app.innerHTML, /Bo’s tab/);

  const own = browser('return', '#g=game&r=code', { browser: adaSeat });
  await flush();
  own.sockets[0].open();
  own.joined(own.sockets[0], 'secret', 'Ada');
  assert.equal(own.storage.has('hexagame:shared:game'), false, 'a link for the browser’s own seat shares nothing');
});

test('the cover says what waits for its player, without their hand', async () => {
  const { page, show } = await bosTab();
  const game = gameInPlay(0);
  game.players[1].hand = { clay: 2, timber: 2, fiber: 2, grain: 0, rock: 2 };
  Object.assign(game, { rolled: [3, 4], discards: [0, 4, 0], mustRaid: true });
  show(game);
  page.look('away');
  const html = page.app.innerHTML;
  assert.match(
    html,
    /class="card hand-cover needs-you blocking"/,
    'a discard is filled in the warning color, as its prompt is',
  );
  assert.match(html, /<p>Ada’s turn · Discard 4 cards<\/p>/);
  assert.match(html, /<div class="cover-status" id="cover-status">/, 'which describes the button, which has the focus');
  assert.doesNotMatch(html, /role="status"/, 'not a live region, which a redraw would put on the page anew');
  assertNothingPrivate(html);

  Object.assign(game, { discards: [0, 0, 0], mustRaid: false });
  game.offers = [{ id: 1, from: 0, give: { clay: 1 }, want: { rock: 1 }, expiresAt: page.now() + 30_000 }];
  show(game);
  assert.match(page.app.innerHTML, /class="card hand-cover needs-you"/);
  assert.match(
    page.app.innerHTML,
    /<li data-offer="1"><b>Ada<\/b> offers you a trade<span class="offer-timer" title="Closes in 30 s"/,
    'with the time left to answer',
  );
  assert.doesNotMatch(page.app.innerHTML, /data-act="accept"/, 'answered once the table shows');
  assertNothingPrivate(page.app.innerHTML);

  Object.assign(game, { turn: 1 });
  game.offers = [
    { id: 2, from: 1, give: { rock: 1 }, want: { clay: 1 }, expiresAt: page.now() + 30_000, accepted: [0, 2] },
  ];
  show(game);
  assert.match(
    page.app.innerHTML,
    /<li data-offer="2"><b>Ada and Cy<\/b> accepted your offer<span class="offer-timer"/,
  );
  assertNothingPrivate(page.app.innerHTML);

  Object.assign(game, { turn: 2, rolled: null });
  game.offers = [];
  show(game);
  assert.match(page.app.innerHTML, /class="card hand-cover"/, 'nothing waits for Bo');
  assert.match(page.app.innerHTML, /<p>Cy’s turn · About to roll<\/p>/);
});

test('an expired game forgets that the browser shared its device in it', async () => {
  const page = browser('return', '#g=game', { browser: [...adaSeat, ['hexagame:shared:game', '1']] });
  await flush();
  page.sockets[0].open();
  page.sockets[0].receive({ type: 'error', message: GAME_GONE });
  assert.equal(page.storage.has('hexagame:shared:game'), false);
});

test('a shared tab that loads, out of view or in view, is covered, and keeps the cover while it rejoins', async () => {
  // Reloaded out of view for a new release, or loaded again by a browser that
  // discarded it, as someone switches to it.
  for (const visible of [false, true]) {
    const page = browser(
      'return',
      '#g=game',
      {
        browser: adaSeat,
        tab: [
          ['hexagame:tab:game', '1'],
          ['hexagame:token:game', 'tokenBo'],
        ],
      },
      {},
      visible,
    );
    await flush();
    if (!visible) page.look('back');
    assert.match(page.app.innerHTML, /Rejoining your game/, 'its table may be next');
    page.sockets[0].open();
    page.sockets[0].receive({ type: 'joined', gameId: 'game', token: 'tokenBo' });
    page.sockets[0].receive({ type: 'state', seq: 0, state: viewFor(gameInPlay(), 1) });
    assert.match(page.app.innerHTML, /Bo’s tab/, visible ? 'loaded in view' : 'loaded out of view');
    assertNothingPrivate(page.app.innerHTML);
  }
  // The browser's own seat, in a browser that shares the game.
  const own = browser('return', '#g=game', { browser: [...adaSeat, ['hexagame:shared:game', '1']] }, {}, true);
  await flush();
  own.sockets[0].open();
  own.joined(own.sockets[0]);
  assert.match(own.app.innerHTML, /Waiting for players/, 'the lobby has nothing to hide');
  own.sockets[0].receive({ type: 'state', seq: 1, state: viewFor(gameInPlay(0), 0) });
  assert.match(
    own.app.innerHTML,
    /Your resources/,
    'and having been seen in view, it drops the cover, so a game started in front of its player isn’t covered',
  );
});

test('Play again takes a shared device into the next game, so the tab with the browser’s own seat covers there too', async () => {
  const page = browser('return', '#g=game', { browser: [...adaSeat, ['hexagame:shared:game', '1']] }, {}, true);
  await flush();
  page.sockets[0].open();
  const game = startedGame('game');
  Object.assign(game, { phase: 'over', winner: 2, nextGame: { id: 'next', by: 2 } });
  page.sockets[0].receive({ type: 'joined', gameId: 'game', token: 'secret' });
  page.sockets[0].receive({ type: 'state', seq: 0, state: viewFor(game, 0) });
  assert.match(page.app.innerHTML, /Ada’s tab/);
  await page.click('uncover');
  // Cy pressed Play again; Ada joins the lobby Cy opened.
  await page.click('joinNext');
  assert.equal(page.storage.get('hexagame:shared:next'), '1');
  page.sockets[1].open();
  const lobby = newGame('next');
  for (const name of ['Cy', 'Ada', 'Bo']) addPlayer(lobby, name, `token${name}`);
  page.sockets[1].receive({ type: 'joined', gameId: 'next', token: 'tokenAda' });
  page.sockets[1].receive({ type: 'state', seq: 0, state: viewFor(lobby, 1) });
  assert.match(page.app.innerHTML, /Waiting for players/);
  page.look('away');
  applyAction(lobby, 0, { action: 'start' }, () => 0.5);
  page.sockets[1].receive({ type: 'state', seq: 1, state: viewFor(lobby, 1) });
  assert.match(page.app.innerHTML, /Ada’s tab/);
  assertNothingPrivate(page.app.innerHTML);
});

test('a cover put on at the join form comes off there, so a game started in front of its player isn’t covered', async () => {
  const page = browser(
    'join',
    '#g=game&tab=new&n=i',
    { browser: [...adaSeat, ['hexagame:newtabs:game', 'i']] },
    {},
    true,
  );
  // Someone switches back to the tab that opened it, and here again, before Bo joins.
  page.look('away');
  page.look('back');
  await page.submit();
  page.sockets[0].open();
  page.joined(page.sockets[0], 'tokenBo', 'Bo');
  page.sockets[0].receive({ type: 'state', seq: 1, state: viewFor(gameInPlay(), 1) });
  assert.match(page.app.innerHTML, /Your resources/);
  assert.doesNotMatch(page.app.innerHTML, /hand-cover/);
});

test('what updates under the cover would bring into view is brought into view once it comes off', async () => {
  const table = await tablePage();
  table.page.storage.set('hexagame:shared:game', '1');
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 4], mustRaid: true });
  game.players[1].hand.rock = 1;
  table.show(game, 1);
  table.scroll('.sidebars', 0);
  table.scroll('.personal-sidebar', 300);
  table.scroll('.public-sidebar', 300);
  table.page.look('away');
  // Ada moves the Raider and takes Bo's rock, then builds: news for Bo, then an update with none.
  game.players[1].hand.rock = 0;
  game.players[0].hand.rock = 1;
  Object.assign(game, { mustRaid: false, raider: game.raider === 0 ? 1 : 0 });
  table.show(game, 1);
  game.log.push('Ada built a Path.');
  table.show(game, 1);
  table.page.look('back');
  assert.match(table.page.app.innerHTML, /Bo’s tab/);
  await table.page.click('uncover');
  assert.match(table.page.app.innerHTML, /class="resource-loss"/);
  assert.equal(table.top('.personal-sidebar'), 50, 'the theft, brought into view');
  assert.equal(table.top('.public-sidebar'), 300, 'the other column, where it was');
});

test('an update that changes nothing on the cover leaves it on the page, offer bar and all', async () => {
  const { page, show } = await bosTab();
  const game = gameInPlay(0);
  game.offers = [{ id: 1, from: 0, give: { clay: 1 }, want: { rock: 1 }, expiresAt: page.now() + 30_000 }];
  show(game);
  page.look('away');
  let html = page.app.innerHTML,
    draws = 0;
  Object.defineProperty(page.app, 'innerHTML', {
    get: () => html,
    set: (next: string) => {
      html = next;
      draws++;
    },
  });
  page.later(1000);
  game.log.push('Cy built a Path.');
  show(game);
  assert.equal(draws, 0, 'a second later, the bar would be drawn a second further on, but it runs on where it is');
  // Ada posts again: a new offer, with its own 60 seconds.
  game.offers = [{ id: 2, from: 0, give: { clay: 1 }, want: { rock: 1 }, expiresAt: page.now() + 60_000 }];
  show(game);
  assert.equal(draws, 1);
  Object.assign(game, { turn: 1 });
  game.offers = [];
  show(game);
  assert.equal(draws, 2);
  assert.match(html, /<p>Your turn · Roll dice<\/p>/);
});

/** A game in play where it is Ada's turn, she has rolled, and she has nine of every resource. */
function adasTurn(): ReturnType<typeof newGame> {
  const game = startedGame('game');
  Object.assign(game, { phase: 'play', turn: 0, rolled: [3, 2] });
  for (const resource of RESOURCES) game.players[0].hand[resource] = 9;
  return game;
}

/** Presses a button that makes a move, with what its `data-` attributes say beside `act`. */
const pressOn =
  (page: ReturnType<typeof browser>) =>
  (act: string, data: Record<string, string> = {}) =>
    page.click(act, { dataset: { act, ...data }, disabled: false, textContent: '' });

test('each button that makes a move says so while the move is on its way, and the rest wait', async () => {
  const game = adasTurn();
  game.rolled = null;
  const table = await tablePage();
  const { page } = table;
  const html = () => page.app.innerHTML;
  const press = pressOn(page);
  const sent = () => table.socket.sent.filter((m: { action: string }) => !['create', 'join'].includes(m.action));
  /** The server makes the move and says so. */
  const answer = (action: Parameters<typeof applyAction>[2]) => {
    applyAction(game, 0, action, () => 0.5);
    table.update(game, { player: 0, action: action.action });
  };
  table.show(game);

  await press('roll');
  assert.match(
    html(),
    /aria-label="Rolling…" data-act="roll" disabled data-sending style="[^"]*"><span class="sending-label">Roll dice<\/span><\/button>/,
    'its words stay, unseen, so that it keeps its size, and a screen reader is told what it is doing',
  );
  assert.match(html(), /data-act="end" disabled>End turn</, 'a button that could not be pressed anyway is as it was');
  answer({ action: 'roll' });
  assert.match(html(), /data-act="roll" disabled>Roll dice</);

  await press('supply', { rate: '4' });
  const trading =
    /aria-label="Trading 4 \w+ for 1 \w+…" data-act="supply" data-rate="4" disabled data-sending style="[^"]*">/;
  assert.match(html(), trading);
  assert.match(html(), /data-act="buyProgress" disabled data-waits [^>]*>Draw card/);
  assert.match(html(), /data-act="end" disabled data-waits style="animation-delay:300ms">End turn</);
  await press('end');
  await press('buyProgress');
  assert.equal(sent().length, 2, 'no other move is sent while one waits');

  // Another player's move is no answer to Ada's.
  game.offers = [];
  table.update(game, { player: 1, action: 'reject' });
  assert.match(html(), trading);
  page.later(200);
  table.update(game, { player: 1, action: 'reject' });
  assert.match(
    html(),
    /data-act="end" disabled data-waits style="animation-delay:100ms">/,
    'a button drawn again dims when it would have, not 300 ms later',
  );
  assert.match(
    html(),
    /data-act="supply" data-rate="4" disabled data-sending style="--sent:-200ms">/,
    'and the one pressed, drawn again, goes on fading and turning from where it was',
  );

  const { give, get } = sent().at(-1);
  answer({ action: 'supply', give, get });
  assert.match(html(), /data-act="supply" data-rate="4">Trade</, 'once answered, its words are back at once');

  await press('buyProgress');
  assert.match(
    html(),
    /aria-label="Drawing…" data-act="buyProgress" disabled data-sending style="[^"]*"><span class="sending-label">Draw card/,
  );
  assert.match(html(), /data-act="supply" data-rate="4" disabled data-waits [^>]*>Trade</);
  answer({ action: 'buyProgress' });
  assert.match(html(), /data-act="buyProgress">Draw card/);

  await press('end');
  assert.match(
    html(),
    /aria-label="Ending…" data-act="end" disabled data-sending style="[^"]*"><span class="sending-label">End turn</,
  );
  answer({ action: 'end' });
  assert.doesNotMatch(html(), /data-sending|data-waits/);
  assert.deepEqual(
    sent().map((move: { action: string }) => move.action),
    ['roll', 'supply', 'buyProgress', 'end'],
  );
});

test('a clock set back while a move is on its way starts neither its ring nor the others’ wait over', async () => {
  const game = adasTurn();
  const table = await tablePage();
  const { page } = table;
  const html = () => page.app.innerHTML;
  table.show(game);

  await pressOn(page)('supply', { rate: '4' });
  page.later(200);
  page.later(-1000);
  table.update(game, { player: 1, action: 'reject' });
  assert.match(
    html(),
    /data-act="supply" data-rate="4" disabled data-sending style="--sent:-200ms">/,
    'the move is as far on its way as it was',
  );
  assert.match(html(), /data-act="end" disabled data-waits style="animation-delay:100ms">/);
});

test('a click that builds draws the piece on its spot at once, and the board takes no other until it is there', async () => {
  const game = adasTurn();
  const corner = roomForOutpost(game);
  const table = await tablePage();
  const { page } = table;
  const html = () => page.app.innerHTML;
  const sent = () => table.socket.sent.filter((m: { action: string }) => !['create', 'join'].includes(m.action));
  /** What the board draws on the corner. */
  const spot = () => new RegExp(`<g class="([^"]*)" data-corner="${corner}">(.*?)</g>`).exec(html())!.slice(1);
  table.show(game);
  assert.match(spot()[0], /^corner hint clickable$/);
  assert.doesNotMatch(spot()[1], /class="piece"/);
  assert.match(html(), /<svg class="board" /);

  page.tap('corner', corner);
  assert.match(spot()[0], /^corner hint clickable sending$/);
  assert.match(
    spot()[1],
    /<path class="piece" fill="#[0-9a-f]+" d="/,
    'the Outpost to come, which the style sheet pulses',
  );
  assert.match(html(), /<svg class="board waiting" /);
  assert.match(html(), /data-act="end" disabled data-waits /, 'the buttons wait too');
  const free = game.links.findIndex(link => link.owner === null && (link.a === corner || link.b === corner));
  page.tap('link', free);
  page.tap('corner', corner);
  assert.deepEqual(sent(), [{ action: 'build', corner }]);

  applyAction(game, 0, { action: 'build', corner }, () => 0.5);
  table.update(game, { player: 0, action: 'build' });
  assert.match(spot()[0], /^corner owned\b(?!.*sending)/);
  assert.match(html(), /<svg class="board" /);

  // A refusal takes the piece off again.
  page.later(600);
  page.tap('link', free);
  const edge = () => new RegExp(`<g class="([^"]*)" data-link="${free}">(.*?)</g>`).exec(html())!.slice(1);
  assert.match(edge()[0], /sending/);
  assert.match(edge()[1], /class="road"/);
  table.socket.receive({ type: 'error', message: 'Refused.' });
  assert.doesNotMatch(edge()[0], /sending/);
  assert.doesNotMatch(edge()[1], /class="road"/);
});

test('a move with no answer in ten seconds makes the page connect again, and the view it gets back says whether it was made', async () => {
  const game = adasTurn();
  const table = await tablePage();
  const { page, socket } = table;
  const html = () => page.app.innerHTML;
  const press = pressOn(page);
  const moves = (on: { sent: { action: string }[] }) =>
    on.sent.map(m => m.action).filter(a => !['create', 'join', 'sync'].includes(a));
  table.show(game);

  await press('buyProgress');
  assert.match(html(), /data-act="buyProgress" disabled data-sending style="[^"]*">/);
  // The page's other timers (here, one for each resource the hand gained) run in turn until the wait ends.
  let waited = 0;
  for (let i = 0; i < 10 && socket.readyState !== 3; i++) waited += await page.step();
  assert.equal(waited, 10_000);
  // The page's clock moves on with them, so no press from here is a double-click's second.
  page.later(waited);
  assert.equal(socket.readyState, 3, 'the page lets go of the connection, which may still hold the move');
  assert.match(html(), /class="conn">connecting…</, 'and connects again, as after a drop');
  await press('buyProgress');
  assert.deepEqual(moves(socket), ['buyProgress'], 'and the move can’t be made again until it is back');

  // The first move's answer turns up late on the old connection: the page no longer listens to it.
  applyAction(game, 0, { action: 'buyProgress' }, () => 0.5);
  const before = html();
  table.update(game, { player: 0, action: 'buyProgress' });
  assert.equal(html(), before);

  await page.retry();
  const again = page.sockets[1];
  again.open();
  assert.deepEqual(again.sent, [{ action: 'join', gameId: 'game', token: 'secret' }], 'it takes its seat back');
  again.receive({ type: 'joined', gameId: 'game', token: 'secret' });
  again.receive({ type: 'state', seq: 0, state: viewFor(game, 0) });
  assert.match(html(), /Your Progress Cards · 1 in hand/, 'the view shows the move was made');
  assert.match(html(), /data-act="buyProgress">Draw card/, 'the button is back');
  await press('buyProgress');
  assert.deepEqual(moves(again), ['buyProgress']);
});

test('a whole view asked for that hasn’t come in ten seconds makes the page connect again, as an unanswered move does', async () => {
  const game = adasTurn();
  const table = await tablePage();
  const { page, socket } = table;
  const press = pressOn(page);
  const moves = (on: { sent: { action: string }[] }) =>
    on.sent.map(m => m.action).filter(a => !['create', 'join', 'sync'].includes(a));
  table.show(game);

  // An update is missed, with no move on its way to time the wait for the view asked for.
  socket.receive({ type: 'update', seq: 99, event: { player: 1, action: 'reject' } });
  assert.deepEqual(socket.sent.at(-1), { action: 'sync' });
  await press('buyProgress');
  assert.deepEqual(moves(socket), [], 'no move goes out before the view is in');
  let waited = 0;
  for (let i = 0; i < 10 && socket.readyState !== 3; i++) waited += await page.step();
  assert.equal(waited, 10_000);
  page.later(waited);
  assert.equal(socket.readyState, 3, 'the page lets go of the connection');

  await page.retry();
  const again = page.sockets[1];
  again.open();
  assert.deepEqual(again.sent, [{ action: 'join', gameId: 'game', token: 'secret' }], 'it takes its seat back');
  again.receive({ type: 'joined', gameId: 'game', token: 'secret' });
  again.receive({ type: 'state', seq: 0, state: viewFor(game, 0) });
  await press('buyProgress');
  assert.deepEqual(moves(again), ['buyProgress'], 'and its buttons work again');
  // A view that came in time ends the wait: the page keeps its connection.
  again.receive({ type: 'update', seq: 99, event: { player: 1, action: 'reject' } });
  applyAction(game, 0, { action: 'buyProgress' }, () => 0.5);
  again.receive({ type: 'state', seq: 0, state: viewFor(game, 0) });
  await page.runFor(15_000);
  assert.notEqual(again.readyState, 3);
  assert.equal(page.sockets.length, 2);
});

test('a Play again with no answer in ten seconds makes the page connect again, and its button is back', async () => {
  const game = adasTurn();
  Object.assign(game, { phase: 'over', winner: 0 });
  const table = await tablePage();
  const { page, socket } = table;
  const html = () => page.app.innerHTML;
  table.show(game);

  await page.click('playAgain');
  assert.deepEqual(socket.sent.at(-1), { action: 'playAgain' });
  assert.match(html(), /data-act="playAgain" disabled>Opening a lobby…</);
  let waited = 0;
  for (let i = 0; i < 10 && socket.readyState !== 3; i++) waited += await page.step();
  assert.equal(waited, 10_000);
  assert.equal(socket.readyState, 3, 'the page lets go of the connection, which may still hold what it asked');

  await page.retry();
  const again = page.sockets[1];
  again.open();
  again.receive({ type: 'joined', gameId: 'game', token: 'secret' });
  // The lobby was not opened: the button is there to ask again.
  again.receive({ type: 'state', seq: 0, state: viewFor(game, 0) });
  assert.match(html(), /data-act="playAgain" >Play again</);
  await page.click('playAgain');
  assert.deepEqual(again.sent.at(-1), { action: 'playAgain' });
});

test('a move on its way when the connection drops waits no longer, and none is sent while there is no connection', async () => {
  const game = adasTurn();
  const table = await tablePage();
  const { page } = table;
  const html = () => page.app.innerHTML;
  const press = pressOn(page);
  table.show(game);

  await press('buyProgress');
  assert.match(html(), /data-sending/);
  table.socket.close(1006);
  assert.doesNotMatch(html(), /data-sending|data-waits/, 'the view the page comes back with says whether it was made');
  await press('buyProgress');
  assert.doesNotMatch(html(), /data-sending/, 'with no connection to go out on, the move isn’t made');
  assert.deepEqual(
    table.socket.sent.filter((m: { action: string }) => m.action === 'buyProgress'),
    [{ action: 'buyProgress' }],
  );
});

test('a move on its way as its game ends holds nothing in the next game’s lobby, nor drops its connection', async () => {
  const page = browser('return');
  await flush();
  const first = page.sockets[0];
  first.open();
  const game = adasTurn();
  first.receive({ type: 'joined', gameId: 'game', token: 'secret' });
  first.receive({ type: 'state', seq: 0, state: viewFor(game, 0) });
  const html = () => page.app.innerHTML;
  const press = pressOn(page);
  await press('buyProgress');
  assert.match(html(), /data-act="buyProgress" disabled data-sending style="[^"]*"><span class="sending-label">/);
  // Before its answer comes, the game ends, and Cy opens the next one. Ada joins it.
  Object.assign(game, { phase: 'over', winner: 2, nextGame: { id: 'next', by: 2 } });
  first.receive({ type: 'state', seq: 0, event: { player: 2, action: 'playAgain' }, state: viewFor(game, 0) });
  await page.click('joinNext');
  const socket = page.sockets[1];
  socket.open();
  const lobby = newGame('next');
  for (const name of ['Cy', 'Ada']) addPlayer(lobby, name, `token${name}`);
  socket.receive({ type: 'joined', gameId: 'next', token: 'tokenAda' });
  // As the server sends a newcomer its view: whole, and brought by the join.
  socket.receive({ type: 'state', seq: 0, event: { player: 1, action: 'join' }, state: viewFor(lobby, 1) });
  assert.match(html(), /Waiting for players/);
  assert.doesNotMatch(html(), /data-sending|data-waits/, 'the lobby’s buttons can be pressed');
  await press('color', { color: '2' });
  assert.deepEqual(socket.sent.at(-1), { action: 'color', color: 2 });
  const before = viewFor(lobby, 1);
  applyAction(lobby, 1, { action: 'color', color: 2 }, () => 0.5);
  socket.receive({
    type: 'update',
    seq: 1,
    event: { player: 1, action: 'color' },
    changes: diff(before, viewFor(lobby, 1)) ?? undefined,
  });
  assert.doesNotMatch(html(), /data-sending|data-waits/);
  // Past the time the draw would have had to wait for its answer.
  await page.runFor(15_000);
  assert.notEqual(socket.readyState, 3, 'the lobby’s connection stays');
  assert.equal(page.sockets.length, 2, 'and the page opens no other');
});

/**
 * A lobby page for Ada in the third seat, after Bo and a bot, with a bot after
 * her, and the lobby. `show` sends her whole view: with no `event` as the
 * server's answer to a `sync`, and with the move that brought it after a
 * Remove seats her again. `answer` sends what changed, as the server does
 * after a move.
 */
async function lobbyPage() {
  const page = browser('create');
  await page.submit();
  const socket = page.sockets[0];
  socket.open();
  page.joined(socket);
  const lobby = newGame('game');
  addPlayer(lobby, 'Bo', 'tokenBo');
  applyAction(lobby, 0, { action: 'addBot' }, () => 0.5);
  addPlayer(lobby, 'Ada', 'secret');
  applyAction(lobby, 0, { action: 'addBot' }, () => 0.5);
  const ada = () => lobby.players.findIndex(p => p.token === 'secret');
  let seq = 0;
  let shown = structuredClone(viewFor(lobby, ada()));
  socket.receive({ type: 'state', seq, state: shown });
  return {
    page,
    socket,
    lobby,
    ada,
    show(event?: { player: number; action: string }) {
      seq = 0;
      shown = structuredClone(viewFor(lobby, ada()));
      socket.receive({ type: 'state', seq, event, state: shown });
    },
    answer(player: number, action: string) {
      const before = shown;
      shown = structuredClone(viewFor(lobby, ada()));
      socket.receive({
        type: 'update',
        seq: ++seq,
        event: { player, action },
        changes: diff(before, shown) ?? undefined,
      });
    },
    syncs: () => socket.sent.filter((m: { action: string }) => m.action === 'sync').length,
    moves: () =>
      socket.sent
        .map((m: { action: string }) => m.action)
        .filter((a: string) => !['create', 'join', 'sync'].includes(a)),
  };
}

test('a Remove that seats the player again is answered by the whole view that comes with it', async () => {
  const { page, lobby, ada, show, syncs, moves } = await lobbyPage();
  const html = () => page.app.innerHTML;
  const press = pressOn(page);

  await press('removeBot', { name: 'Bot Ada' });
  assert.match(
    html(),
    /data-act="removeBot" data-name="Bot Ada" disabled data-sending style="[^"]*"><span class="sending-label">/,
  );
  assert.match(html(), /aria-label="Removing Bot Ada…" data-act="removeBot" data-name="Bot Ada" disabled data-sending/);
  // The bot was ahead of Ada, so the server seats her again and sends her
  // whole view, which says it was her move, from the seat she has now.
  applyAction(lobby, 2, { action: 'removeBot', player: 1 }, () => 0.5);
  show({ player: ada(), action: 'removeBot' });
  assert.doesNotMatch(html(), /data-sending|data-waits/);
  assert.equal(syncs(), 0, 'with no need to ask for another');
  page.later(600);
  await press('removeBot', { name: 'Bot Bea' });
  assert.deepEqual(moves(), ['removeBot', 'removeBot']);
});

test('a whole view that another player’s Remove brings does not answer the move on its way', async () => {
  const { page, lobby, ada, show, answer, moves } = await lobbyPage();
  const html = () => page.app.innerHTML;
  const press = pressOn(page);

  await press('start');
  // Before the server reads Ada's start, Bo removes the bot ahead of her. That
  // seats her again, and brings her whole view, which says it was Bo's move.
  applyAction(lobby, 0, { action: 'removeBot', player: 1 }, () => 0.5);
  show({ player: 0, action: 'removeBot' });
  assert.match(
    html(),
    /data-act="start" disabled data-sending style="[^"]*"><span class="sending-label">/,
    'her start is still on its way',
  );
  page.later(600);
  await press('start');
  assert.deepEqual(moves(), ['start'], 'so a second press sends no second start, which would be refused');

  // The server reads it, and answers it from the seat she has now. (The test
  // leaves the lobby as it is.)
  answer(ada(), 'start');
  assert.doesNotMatch(html(), /data-sending|data-waits/);
});

test('a move waits for the whole view the page asked for, even when another comes first', async () => {
  const { page, socket, lobby, show, syncs, moves } = await lobbyPage();
  const press = pressOn(page);

  // An update is missed, so the page asks for Ada's whole view.
  socket.receive({ type: 'update', seq: 99, event: { player: 0, action: 'color' } });
  assert.equal(syncs(), 1);
  // Before it comes, Bo removes the bot ahead of her, which brings her whole view too.
  applyAction(lobby, 0, { action: 'removeBot', player: 1 }, () => 0.5);
  show({ player: 0, action: 'removeBot' });
  await press('addBot');
  assert.deepEqual(moves(), [], 'the view asked for would come before its answer, and end its wait');
  show();
  await press('addBot');
  assert.deepEqual(moves(), ['addBot']);
});

test('a double-click on Remove or + Add a bot removes or adds one bot, however soon the answer comes', async () => {
  const { page, lobby, ada, answer, moves } = await lobbyPage();
  const press = pressOn(page);

  await press('removeBot', { name: 'Bot Bea' });
  applyAction(lobby, ada(), { action: 'removeBot', player: 3 }, () => 0.5);
  answer(ada(), 'removeBot');
  await press('removeBot', { name: 'Bot Ada' });
  assert.deepEqual(moves(), ['removeBot'], 'the second click, after the answer, removes no other bot');

  page.later(600);
  await press('addBot');
  applyAction(lobby, ada(), { action: 'addBot' }, () => 0.5);
  answer(ada(), 'addBot');
  await press('addBot');
  assert.deepEqual(moves(), ['removeBot', 'addBot'], 'nor adds a second bot');
  page.later(600);
  await press('removeBot', { name: 'Bot Cy' });
  assert.deepEqual(moves(), ['removeBot', 'addBot', 'removeBot'], 'a later click does');
});

test('a Remove names the bot on its button, which another player’s Remove may move up a seat before it is read', async () => {
  const { page, socket, lobby, ada } = await lobbyPage();
  assert.deepEqual(
    lobby.players.map(p => p.name),
    ['Bo', 'Bot Ada', 'Ada', 'Bot Bea'],
  );
  await pressOn(page)('removeBot', { name: 'Bot Bea' });
  const sent = socket.sent.at(-1);
  assert.deepEqual(sent, { action: 'removeBot', player: 3, name: 'Bot Bea' });
  // Bo removes the bot ahead of it before the server reads Ada's: Bot Bea moves up to seat 2.
  applyAction(lobby, 0, { action: 'removeBot', player: 1, name: 'Bot Ada' }, () => 0.5);
  applyAction(lobby, ada(), sent as Parameters<typeof applyAction>[2], () => 0.5);
  assert.deepEqual(
    lobby.players.map(p => p.name),
    ['Bo', 'Ada'],
  );
});

test('the Remove that says its move is on its way is its bot’s, whichever seat another player’s Remove moves it to', async () => {
  const { page, lobby, ada, show, answer } = await lobbyPage();
  const html = () => page.app.innerHTML;
  await pressOn(page)('removeBot', { name: 'Bot Bea' });
  // Before the server reads it, Bo removes the bot ahead of Ada and Bot Bea,
  // which seats Ada again and brings her whole view.
  applyAction(lobby, 0, { action: 'removeBot', player: 1, name: 'Bot Ada' }, () => 0.5);
  show({ player: 0, action: 'removeBot' });
  assert.deepEqual(
    lobby.players.map(p => p.name),
    ['Bo', 'Ada', 'Bot Bea'],
  );
  assert.match(
    html(),
    /aria-label="Removing Bot Bea…" data-act="removeBot" data-name="Bot Bea" disabled data-sending style="[^"]*"><span class="sending-label">Remove</,
    'Bot Bea’s button says so from its new seat',
  );
  assert.equal(html().match(/data-sending/g)?.length, 1, 'and no other button does');
  applyAction(lobby, ada(), { action: 'removeBot', player: 3, name: 'Bot Bea' }, () => 0.5);
  answer(ada(), 'removeBot');
  assert.doesNotMatch(html(), /data-sending|data-waits/);
});

test('an update missed while a move is on its way: the view the page asks for answers it, and no move goes before', async () => {
  const game = adasTurn();
  const table = await tablePage();
  const { page, socket } = table;
  const html = () => page.app.innerHTML;
  const press = pressOn(page);
  const syncs = () => socket.sent.filter((m: { action: string }) => m.action === 'sync').length;
  const moves = () =>
    socket.sent.map((m: { action: string }) => m.action).filter((a: string) => !['create', 'join', 'sync'].includes(a));
  table.show(game);

  // No move goes out while the page waits for a whole view: that view would come first and end its wait.
  socket.receive({ type: 'update', seq: 99, event: { player: 1, action: 'reject' } });
  assert.equal(syncs(), 1);
  await press('buyProgress');
  assert.deepEqual(moves(), []);
  table.show(game);

  await press('buyProgress');
  socket.receive({ type: 'update', seq: 99, event: { player: 0, action: 'buyProgress' } });
  assert.equal(syncs(), 2, 'the update missed may have been the answer');
  assert.match(html(), /data-sending/);
  applyAction(game, 0, { action: 'buyProgress' }, () => 0.5);
  table.show(game);
  assert.doesNotMatch(html(), /data-sending|data-waits/, 'the view asked for after the move holds its answer');

  // Another player's update is missed, and then the move is refused. That
  // answers the move, but the view asked for is still to come, and a move
  // sent now would take it as its answer.
  page.later(600); // not the second click of a double-click
  await press('buyProgress');
  socket.receive({ type: 'update', seq: 99, event: { player: 1, action: 'reject' } });
  assert.equal(syncs(), 3);
  socket.receive({ type: 'error', message: 'Refused.' });
  assert.match(html(), /Refused\./);
  await press('supply', { rate: '4' });
  assert.deepEqual(moves(), ['buyProgress', 'buyProgress'], 'so no move goes out until it is in');
  table.show(game);
  await press('supply', { rate: '4' });
  assert.deepEqual(moves(), ['buyProgress', 'buyProgress', 'supply']);
});

test('an update of the player’s own answers only the move it is for', async () => {
  const game = adasTurn();
  const table = await tablePage();
  const { page } = table;
  const html = () => page.app.innerHTML;
  const press = pressOn(page);
  table.show(game);

  await press('supply', { rate: '4' });
  assert.match(html(), /aria-label="Trading 4 \w+ for 1 \w+…" data-act="supply" data-rate="4" disabled data-sending/);
  table.update(game, { player: 0, action: 'buyProgress' });
  assert.match(
    html(),
    /data-act="supply" data-rate="4" disabled data-sending style="[^"]*"><span class="sending-label">/,
  );
  table.update(game, { player: 0, action: 'supply' });
  assert.match(html(), /aria-label="Trade 4 \w+ for 1 \w+" data-act="supply" data-rate="4">Trade</);
});

test('a move the page can’t send leaves what was chosen on the page', async () => {
  const game = adasTurn();
  const outpost = buildOutpost(game);
  const table = await tablePage();
  const { page, socket } = table;
  const html = () => page.app.innerHTML;
  table.show(game);
  page.tap('corner', outpost);
  assert.match(html(), /class="selection-panel"/);
  socket.close(1006);
  await page.click('upgrade');
  // The page is drawn again as it tries to connect.
  await page.step();
  assert.match(html(), /class="selection-panel"/, 'the panel stays, and its button can be pressed again once back');
  assert.ok(!socket.sent.some((m: { action: string }) => m.action === 'upgrade'));
});

test('a double-click on Draw card or a supply trade makes one move, however soon the answer comes', async () => {
  const game = adasTurn();
  const table = await tablePage();
  const { page } = table;
  const html = () => page.app.innerHTML;
  const press = pressOn(page);
  const moves = () =>
    table.socket.sent
      .map((m: { action: string }) => m.action)
      .filter((a: string) => ['buyProgress', 'supply'].includes(a));
  /** The server makes the move and says so. */
  const answer = (action: Parameters<typeof applyAction>[2]) => {
    applyAction(game, 0, action, () => 0.5);
    table.update(game, { player: 0, action: action.action });
  };
  table.show(game);

  // The answer comes between the two clicks, and leaves the button to be pressed again.
  await press('buyProgress');
  answer({ action: 'buyProgress' });
  assert.match(html(), /data-act="buyProgress">Draw card/);
  await press('buyProgress');
  assert.deepEqual(moves(), ['buyProgress'], 'the second click draws no second card');

  await press('supply', { rate: '4' });
  const { give, get } = table.socket.sent.at(-1);
  answer({ action: 'supply', give, get });
  assert.match(html(), /data-act="supply" data-rate="4">Trade</);
  await press('supply', { rate: '4' });
  assert.deepEqual(moves(), ['buyProgress', 'supply'], 'nor makes a second trade');

  page.later(600);
  await press('supply', { rate: '4' });
  assert.deepEqual(moves(), ['buyProgress', 'supply', 'supply'], 'a later click does');
});

test('once Resource Seizure or Discovery is played, its choices and Cancel wait for the answer', async () => {
  const game = adasTurn();
  game.turnNumber = 4;
  game.players[0].progressCards.push(
    { kind: 'seizure', revealed: false, bought: 1 },
    { kind: 'discovery', revealed: false, bought: 1 },
  );
  const table = await tablePage();
  const { page } = table;
  const html = () => page.app.innerHTML;
  const press = pressOn(page);
  table.show(game);

  await press('playCard', { card: '0' });
  assert.match(html(), /<select data-draft="seizure">/);
  assert.match(html(), /<button data-act="cancelCard">Cancel</);
  await press('confirmCard');
  assert.match(html(), /data-act="confirmCard" disabled data-sending style="[^"]*"><span class="sending-label">/);
  assert.match(html(), /<select data-draft="seizure" disabled>/, 'the resource it takes can’t be changed');
  assert.match(html(), /<button data-act="cancelCard" disabled>Cancel</, 'nor can it be cancelled: it will be played');
  // A refusal gives them back.
  table.socket.receive({ type: 'error', message: 'Refused.' });
  assert.match(html(), /<select data-draft="seizure">/);
  assert.match(html(), /<button data-act="cancelCard">Cancel</);

  await press('cancelCard');
  await press('playCard', { card: '1' });
  await press('chooseDiscovery', { slot: '0', resource: 'timber' });
  await press('chooseDiscovery', { slot: '1', resource: 'clay' });
  assert.match(html(), /data-act="chooseDiscovery" data-slot="0" data-resource="grain" >/);
  page.later(600); // not the second click of the Play above
  await press('confirmCard');
  assert.match(html(), /data-act="confirmCard" disabled data-sending style="[^"]*"><span class="sending-label">/);
  assert.doesNotMatch(html(), /data-act="chooseDiscovery" [^>]*" >/, 'no resource can be chosen instead');
  assert.match(html(), /<button data-act="cancelCard" disabled>Cancel</);
  const played = table.socket.sent.filter((m: { action: string }) => m.action === 'playCard');
  assert.deepEqual(
    played.map((m: { card: number }) => m.card),
    [0, 1],
  );
  assert.equal(played[1].resources.timber, 1, 'with the resources chosen before it was sent');
  assert.equal(played[1].resources.clay, 1);
});

test('an offer on its way keeps the form as sent, locked, until its answer: a refusal leaves it, a posting clears it', async () => {
  const game = adasTurn();
  // Someone has something to trade with Ada.
  game.players[1].hand.clay = 3;
  const table = await tablePage();
  const { page, socket } = table;
  const press = pressOn(page);
  /** One of the form's lists: whether it is locked, and the number chosen in it. */
  const list = (label: string) => {
    const [, attributes, options] = new RegExp(`<select aria-label="${label}"([^>]*)>(.*?)</select>`).exec(
      page.app.innerHTML,
    )!;
    return { locked: attributes.includes(' disabled'), chosen: /value="(\d+)" selected/.exec(options)![1] };
  };
  table.show(game);
  page.choose({ draft: 'give', resource: 'timber' }, '2');
  page.choose({ draft: 'want', resource: 'clay' }, '1');

  await press('offer');
  assert.match(page.app.innerHTML, /data-act="offer" disabled data-sending style="[^"]*"><span class="sending-label">/);
  const { give, want } = socket.sent.at(-1);
  assert.deepEqual([give.timber, want.clay], [2, 1]);
  assert.deepEqual(list('Give timber'), { locked: true, chosen: '2' }, 'the form shows what is on its way');
  assert.deepEqual(list('Request clay'), { locked: true, chosen: '1' });

  socket.receive({ type: 'error', message: 'Refused.' });
  assert.deepEqual(list('Give timber'), { locked: false, chosen: '2' }, 'a refusal leaves the offer to be put right');
  assert.deepEqual(list('Request clay'), { locked: false, chosen: '1' });

  page.later(600);
  await press('offer');
  assert.equal(socket.sent.filter((m: { action: string }) => m.action === 'offer').length, 2);
  applyAction(game, 0, { action: 'offer', give, want }, () => 0.5);
  table.update(game, { player: 0, action: 'offer' });
  assert.deepEqual(list('Give timber'), { locked: false, chosen: '0' }, 'a posted offer clears the form');
  assert.deepEqual(list('Request clay'), { locked: false, chosen: '0' });
});

test('a list of the offer form with nothing to choose can’t be opened, and says why', async () => {
  const game = adasTurn();
  game.players[0].hand.rock = 0;
  game.players[1].hand.clay = 3;
  const table = await tablePage();
  const { page } = table;
  /** One of the form's lists: whether it can be opened, and what it says of itself if not. */
  const list = (label: string) => {
    const [, attributes] = new RegExp(`<select aria-label="${label}"([^>]*)>`).exec(page.app.innerHTML)!;
    return { locked: attributes.includes(' disabled'), why: /title="([^"]*)"/.exec(attributes)?.[1] ?? '' };
  };
  table.show(game);
  assert.deepEqual(list('Give rock'), { locked: true, why: 'You have no rock.' });
  assert.deepEqual(list('Give timber'), { locked: false, why: '' });
  assert.deepEqual(list('Request timber'), { locked: false, why: '' });
  page.choose({ draft: 'give', resource: 'timber' }, '2');
  assert.deepEqual(list('Request timber'), { locked: true, why: 'You’re giving timber.' });
  page.choose({ draft: 'want', resource: 'clay' }, '1');
  assert.deepEqual(list('Give clay'), { locked: true, why: 'You’re asking for clay.' });
  page.choose({ draft: 'give', resource: 'timber' }, '0');
  assert.deepEqual(list('Request timber'), { locked: false, why: '' });
});

test('a number whose cards are gone stays in its list, marked, and the list says why', async () => {
  const game = adasTurn();
  game.players[1].hand.clay = 3;
  const table = await tablePage();
  const { page } = table;
  /** One of the form's lists: whether it is marked, what it says of itself, and the number it shows. */
  const list = (label: string) => {
    const [, classes, attributes, options] = new RegExp(
      `<label class="([^"]*)"[^>]*><select aria-label="${label}"([^>]*)>(.*?)</select>`,
    ).exec(page.app.innerHTML)!;
    return {
      marked: / past$/.test(classes) && !attributes.includes(' disabled'),
      why: /title="([^"]*)"/.exec(attributes)?.[1] ?? '',
      shown: /<option [^>]*selected[^>]*>([^<]*)</.exec(options)![1],
    };
  };
  table.show(game);
  page.choose({ draft: 'give', resource: 'timber' }, '2');
  page.choose({ draft: 'want', resource: 'clay' }, '3');
  assert.deepEqual(list('Give timber'), { marked: false, why: '', shown: '2' });
  assert.deepEqual(list('Request clay'), { marked: false, why: '', shown: '3' });

  // Ada is left one timber, and the only hand with cards is left two.
  game.players[0].hand.timber = 1;
  game.players[1].hand.clay = 2;
  table.show(game);
  assert.deepEqual(list('Give timber'), { marked: true, why: 'You have only 1 timber.', shown: '2' });
  assert.deepEqual(list('Request clay'), {
    marked: true,
    why: 'No one you can trade with has that many cards.',
    shown: '3',
  });
  assert.match(page.app.innerHTML, /data-act="offer" disabled>/);

  page.choose({ draft: 'give', resource: 'timber' }, '1');
  page.choose({ draft: 'want', resource: 'clay' }, '2');
  assert.deepEqual(list('Give timber'), { marked: false, why: '', shown: '1' });
  assert.deepEqual(list('Request clay'), { marked: false, why: '', shown: '2' });
  assert.match(page.app.innerHTML, /data-act="offer">/);
});

test('an offer whose answer is lost with its connection stays in the form until the view back says it was posted', async () => {
  const game = adasTurn();
  game.players[1].hand.clay = 3;
  const table = await tablePage();
  const { page } = table;
  const press = pressOn(page);
  /** What the form holds: timber given, clay asked for. */
  const form = () =>
    ['Give timber', 'Request clay'].map(label => {
      const [, options] = new RegExp(`<select aria-label="${label}"[^>]*>(.*?)</select>`).exec(page.app.innerHTML)!;
      return /value="(\d+)" selected/.exec(options)![1];
    });
  const socket = () => page.sockets.at(-1)!;
  /** The page takes its seat again, and gets the game as it stands. */
  const back = async () => {
    await page.retry();
    socket().open();
    socket().receive({ type: 'joined', gameId: 'game', token: 'secret' });
    socket().receive({ type: 'state', seq: 0, state: viewFor(game, 0) });
    page.later(600);
  };
  const offer = (give: string, want: string) => {
    page.choose({ draft: 'give', resource: 'timber' }, give);
    page.choose({ draft: 'want', resource: 'clay' }, want);
    return press('offer');
  };
  table.show(game);

  // The connection drops before the server reads the offer.
  await offer('2', '1');
  socket().close(1006);
  await back();
  assert.deepEqual(form(), ['2', '1'], 'an offer that was never posted is there to post again');

  // The server posts it, and the connection stalls before the answer comes.
  await press('offer');
  const sent = socket().sent.at(-1);
  applyAction(game, 0, { action: 'offer', give: sent.give, want: sent.want }, () => 0.5);
  for (let i = 0; i < 10 && socket().readyState !== 3; i++) page.later(await page.step());
  assert.equal(socket().readyState, 3, 'the page lets go of the stalled connection');
  assert.deepEqual(form(), ['2', '1'], 'until the view comes back, the form keeps the offer');
  await back();
  assert.deepEqual(form(), ['0', '0'], 'a posted offer clears the form, as its answer would have');

  // Posted again, but the player changes the form while the page is away.
  await offer('1', '2');
  const again = socket().sent.at(-1);
  applyAction(game, 0, { action: 'offer', give: again.give, want: again.want }, () => 0.5);
  socket().close(1006);
  page.choose({ draft: 'give', resource: 'timber' }, '3');
  await back();
  assert.deepEqual(form(), ['3', '2'], 'what the player has changed since is kept');
});

test('a clock set back after a bot is added holds up no later Remove', async () => {
  const { page, lobby, ada, show, answer, moves } = await lobbyPage();
  const press = pressOn(page);
  // Bo removes the bot behind Ada, which leaves a seat for one more.
  applyAction(lobby, 0, { action: 'removeBot', player: 3 }, () => 0.5);
  show({ player: 0, action: 'removeBot' });

  await press('addBot');
  applyAction(lobby, ada(), { action: 'addBot' }, () => 0.5);
  answer(ada(), 'addBot');
  page.later(60_000);
  page.later(-120_000); // a minute later, the clock is set back two minutes
  await press('removeBot', { name: lobby.players[3].name });
  assert.deepEqual(moves(), ['addBot', 'removeBot']);
});

test('a clock set back after a setup piece is placed holds up no later click on it', async () => {
  const game = startedGame('game');
  const first = viewFor(game, 0).active!;
  const table = await tablePage();
  const sent = () =>
    table.page.sockets[0].sent
      .map((m: { action: string }) => m.action)
      .filter((a: string) => ['place', 'pickup'].includes(a));
  table.show(game, first);
  const corner = game.corners.findIndex((_, i) => cornerOpen(game, i));
  table.page.tap('corner', corner);
  applyAction(game, first, { action: 'place', corner }, () => 0.5);
  table.update(game, { player: first, action: 'place' }, first);
  table.page.later(60_000);
  table.page.later(-120_000); // a minute later, the clock is set back two minutes
  table.page.tap('corner', corner);
  assert.deepEqual(sent(), ['place', 'pickup']);
});

test('a clock set back after offers appear holds up no later Reject', async () => {
  const page = browser('create');
  await page.submit();
  const socket = page.sockets[0];
  socket.open();
  page.joined(socket);
  const game = newGame('game');
  for (const name of ['Ada', 'Bo', 'Cy']) addPlayer(game, name, `token${name}`);
  applyAction(game, 0, { action: 'start' }, () => 0.5);
  Object.assign(game, { phase: 'play', turn: 0, rolled: [1, 1] });
  game.players[1].hand.timber = 1;
  applyAction(game, 1, { action: 'offer', give: { timber: 1 }, want: { clay: 1 } }, Math.random);
  const offer = game.offers[0].id;
  socket.receive({ type: 'state', seq: 1, state: structuredClone(viewFor(game, 0)) });
  page.later(60_000);
  page.later(-120_000); // a minute later, the clock is set back two minutes
  await page.click('reject', { dataset: { act: 'reject', offer: String(offer) }, disabled: false, textContent: '' });
  const sent = socket.sent.filter((m: { action: string }) => m.action === 'reject');
  assert.deepEqual(sent, [{ action: 'reject', offer }]);
});

test('a clock set back between the two clicks of a double-click lets no second move through', async () => {
  const game = adasTurn();
  const table = await tablePage();
  const press = pressOn(table.page);
  const draws = () => table.socket.sent.filter((m: { action: string }) => m.action === 'buyProgress');
  table.show(game);

  await press('buyProgress');
  applyAction(game, 0, { action: 'buyProgress' }, () => 0.5);
  table.update(game, { player: 0, action: 'buyProgress' });
  table.page.later(-120_000); // the clock is set back two minutes
  await press('buyProgress');
  assert.equal(draws().length, 1, 'the second click draws no second card');
});
