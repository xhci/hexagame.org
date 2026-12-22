import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  CREATING_PAUSED,
  CREATING_TOO_FAST,
  FINISHED_TTL_SECONDS,
  GAME_GONE,
  GAME_NOT_OVER,
  GameService,
  IDLE_TTL_SECONDS,
  JOINING_PAUSED,
  GAME_STARTED,
  NO_NEW_GAMES_HERE,
  NOT_PLAYING,
  PLAYER_HERE,
  REJOIN_GONE,
  SEAT_MOVED,
  type Limits,
} from '../backend/service.ts';
import { SqliteStore } from '../backend/sqlite-store.ts';
import { type GameView, NAME_TAKEN, newGame, type NumberLayout, OFFER_TTL_MS, viewFor } from '../shared/game.ts';
import { GAME_IDLE, IDLE_GAME_MS, JOIN_TIMEOUT, PAGE_OUT_OF_DATE } from '../shared/admission.ts';
import { applyPatch } from '../shared/patch.ts';

/**
 * A fake network: records what each connection received and, like the real
 * client, keeps each connection's view up to date from those messages.
 */
function harness(limits?: Limits, store = new SqliteStore(':memory:')) {
  const inbox = new Map<string, any[]>();
  const views = new Map<string, { seq: number; view: GameView }>();
  /**
   * Connections the service closed, in order, with the type of the last message each
   * had been sent.
   */
  const closed: { connection: string; code: number; after: string | undefined }[] = [];
  const close = (connection: string, code: number) =>
    closed.push({ connection, code, after: inbox.get(connection)?.at(-1)?.type });
  let now = 1000;
  let ms = now * 1000;
  const service = new GameService(
    store,
    (connection, payload) => {
      // Messages cross the wire as JSON.
      const message = JSON.parse(JSON.stringify(payload));
      if (!inbox.has(connection)) inbox.set(connection, []);
      inbox.get(connection)!.push(message);
      if (message.type === 'state') views.set(connection, { seq: message.seq, view: message.state });
      if (message.type === 'update') {
        const held = views.get(connection)!;
        assert.equal(message.seq, held.seq + 1, 'updates arrive in order with no gaps');
        views.set(connection, {
          seq: message.seq,
          view: message.changes ? applyPatch(held.view, message.changes) : held.view,
        });
      }
    },
    { ...limits, close },
    () => ms,
  );
  return {
    store,
    service,
    closed,
    advance: (seconds: number) => ((ms += seconds * 1000), (now += seconds)),
    /** Moves only the millisecond clock that times trade offers. */
    tick: (milliseconds: number) => (ms += milliseconds),
    now: () => now,
    say: (connection: string, message: object) => service.handleMessage(connection, JSON.stringify(message), now),
    raw: (connection: string, body: string) => service.handleMessage(connection, body, now),
    drop: (connection: string) => service.handleDisconnect(connection, now),
    count: (connection: string) => inbox.get(connection)?.length ?? 0,
    last: (connection: string, type: string) => (inbox.get(connection) ?? []).filter(m => m.type === type).at(-1),
    types: (connection: string): string[] => (inbox.get(connection) ?? []).map(m => m.type),
    view: (connection: string): GameView => views.get(connection)!.view,
    /** The view this connection would get if it started from scratch. */
    truth: (connection: string): GameView => {
      const { id, you } = views.get(connection)!.view;
      return JSON.parse(JSON.stringify(viewFor(store.getGame(id, now)!, you)));
    },
  };
}

test('while new games are paused, create is refused but joining and returning still work', () => {
  let creating = true;
  const net = harness({ canCreate: () => creating });
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId, token } = net.last('c1', 'joined');

  creating = false;
  net.say('c9', { action: 'create', name: 'Zed' });
  assert.equal(net.last('c9', 'error').message, CREATING_PAUSED);
  assert.equal(net.last('c9', 'joined'), undefined);

  // An invite link still fills the lobby.
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  assert.equal(net.view('c2').you, 1);

  // A dropped player reclaims their seat with their token.
  net.drop('c1');
  net.say('c1b', { action: 'join', gameId, token });
  assert.equal(net.view('c1b').you, 0);
  assert.deepEqual(
    net.view('c1b').players.map(p => p.name),
    ['Ada', 'Bo'],
  );

  creating = true;
  net.say('c9', { action: 'create', name: 'Zed' });
  assert.ok(net.last('c9', 'joined'), 'creating works again once resumed');
});

test('in the last of the reserve, only players returning to their seats get in', () => {
  let newSeats = true;
  const net = harness({ canCreate: () => false, canTakeNewSeat: () => newSeats });
  // A game from before the server got busy.
  const quiet = harness();
  quiet.say('c1', { action: 'create', name: 'Ada' });
  const { gameId, token } = quiet.last('c1', 'joined');
  const game = quiet.store.getGame(gameId, quiet.now())!;
  net.store.insertGame(game, net.now() + 3600);

  newSeats = false;
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  assert.equal(net.last('c2', 'error').message, JOINING_PAUSED);
  assert.equal(net.last('c2', 'joined'), undefined);
  assert.equal(net.store.getGame(gameId, net.now())!.players.length, 1, 'no seat was added');

  // A stale or wrong token needs a new seat, so it waits too.
  net.say('c3', { action: 'join', gameId, token: 'not-a-real-token', name: 'Cy' });
  assert.equal(net.last('c3', 'error').message, JOINING_PAUSED);

  // The player who holds the seat gets straight back in.
  net.say('c1b', { action: 'join', gameId, token });
  assert.equal(net.view('c1b').you, 0);

  newSeats = true;
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  assert.equal(net.view('c2').you, 1, 'newcomers get in again once there is room');
});

test('create, join by link, and start', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  assert.match(gameId, /^a[a-z2-9]{10}$/, "the first process's mark, then the 10 random characters");

  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  assert.deepEqual(
    net.view('c1').players.map(p => p.name),
    ['Ada', 'Bo'],
  );
  assert.equal(net.view('c2').you, 1);

  net.say('c2', { action: 'start' });
  assert.match(net.last('c2', 'error').message, /at least 3 players/);
  net.say('c-extra', { action: 'join', gameId, name: 'Extra' });
  // Any player can start it, not only the one who created it.
  net.say('c2', { action: 'start' });
  assert.equal(net.view('c1').phase, 'setup');
  assert.equal(net.view('c2').phase, 'setup');

  // Someone who pressed Start just after is refused, and nothing is dealt again.
  const { moves } = net.view('c1');
  net.say('c1', { action: 'start' });
  assert.match(net.last('c1', 'error').message, /already started/);
  assert.equal(net.view('c1').moves, moves);

  net.say('c3', { action: 'join', gameId, name: 'Cy' });
  assert.equal(net.last('c3', 'error').message, GAME_STARTED, 'nobody new sits down once it has started');
  net.say('c4', { action: 'join', gameId: 'nope', name: 'Cy' });
  assert.match(net.last('c4', 'error').message, /no longer exists/);
});

test('a player reclaims their seat with their token after a disconnect', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  const { token } = net.last('c2', 'joined');
  net.say('c-extra', { action: 'join', gameId, name: 'Extra' });
  net.say('c1', { action: 'start' });

  net.drop('c2');
  assert.equal(net.view('c1').players[1].connected, false);

  net.say('c9', { action: 'join', gameId, token, name: 'ignored' });
  assert.equal(net.view('c9').you, 1);
  assert.equal(net.view('c1').players[1].connected, true);
  assert.equal(net.view('c1').players.length, 3);

  // The old connection closing late must not mark the player away again.
  net.drop('c2');
  assert.equal(net.view('c1').players[1].connected, true);
});

test('bad input gets an error, not a crash', () => {
  const net = harness();
  net.raw('c1', 'not json');
  assert.match(net.last('c1', 'error').message, /Malformed/);
  net.say('c1', { action: 'roll' });
  assert.match(net.last('c1', 'error').message, /Join a game/);
  net.say('c1', { action: 'create', name: '   ' });
  assert.match(net.last('c1', 'error').message, /name/);
});

test('games expire when idle and soon after they finish', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  const created = net.now();
  assert.ok(net.store.getGame(gameId, created + IDLE_TTL_SECONDS - 1));
  assert.equal(net.store.getGame(gameId, created + IDLE_TTL_SECONDS), null);

  // Activity pushes the deadline back.
  net.advance(100);
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  assert.ok(net.store.getGame(gameId, net.now() + IDLE_TTL_SECONDS - 1));
  assert.equal(net.store.getGame(gameId, net.now() + IDLE_TTL_SECONDS), null);

  // A finished game gets a short deadline on its next write.
  const state = net.store.getGame(gameId, net.now())!;
  state.phase = 'over';
  net.store.saveGame(state, net.now() + IDLE_TTL_SECONDS);
  net.drop('c2');
  assert.ok(net.store.getGame(gameId, net.now() + FINISHED_TTL_SECONDS - 1));

  // Past the deadline the game is unreachable, and the sweep removes it.
  net.advance(FINISHED_TTL_SECONDS);
  net.say('c3', { action: 'join', gameId, name: 'Cy' });
  assert.match(net.last('c3', 'error').message, /no longer exists/);
  assert.equal(net.store.deleteExpired(net.now()).length, 1);
  assert.equal(net.store.deleteExpired(net.now()).length, 0);
});

test('players still at a game hear when the sweep deletes it', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  net.say('c3', { action: 'create', name: 'Cy' }); // another game, still live

  // A move just before the deadline keeps the other game alive.
  net.advance(IDLE_TTL_SECONDS - 1);
  net.say('c3', { action: 'color', color: 0 });
  net.advance(1);
  net.service.gamesDeleted(net.store.deleteExpired(net.now()));

  for (const c of ['c1', 'c2']) {
    assert.equal(net.last(c, 'error').message, GAME_GONE);
    assert.equal(net.service.isSeated(c), false);
  }
  assert.equal(net.last('c3', 'error'), undefined);
  assert.equal(net.service.isSeated('c3'), true);
  // Closing the tab afterwards finds nothing to save.
  assert.doesNotThrow(() => net.drop('c1'));
});

test('a game nobody changes for 30 minutes has its connections closed, and each player keeps their seat', () => {
  const net = harness();
  const minutes = (n: number) => net.advance(n * 60);
  const idle = () => {
    net.service.closeIdle(net.now());
    return net.closed.filter(c => c.code === GAME_IDLE).map(c => c.connection);
  };
  assert.equal(IDLE_GAME_MS, 30 * 60_000);
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId, token } = net.last('c1', 'joined');
  minutes(20);
  net.say('c2', { action: 'join', gameId, name: 'Bo' }); // a newcomer changes the game

  minutes(29);
  assert.deepEqual(idle(), []);
  net.say('c2', { action: 'color', color: 2 }); // so does a move
  minutes(29);
  net.say('c1', { action: 'roll' }); // a refused one doesn't
  assert.ok(net.last('c1', 'error'));
  assert.deepEqual(idle(), []);
  // Ada's connection drops and she comes back: her own time starts again, Bo's doesn't.
  net.drop('c1');
  net.say('c1b', { action: 'join', gameId, token });
  minutes(1);
  assert.deepEqual(idle(), ['c2']);
  assert.equal(net.service.isSeated('c2'), false);
  const game = net.store.getGame(gameId, net.now())!;
  assert.equal(game.players[1].conn, null, 'Bo is away');
  assert.equal(game.players[0].conn, 'c1b');
  assert.equal(net.view('c1b').players[1].connected, false, 'and Ada is told so');
  assert.equal(net.types('c2').includes('error'), false, 'Bo is told by the close code alone');

  minutes(29);
  assert.deepEqual(idle(), ['c2', 'c1b']);
  assert.deepEqual(
    net.store.getGame(gameId, net.now())!.players.map(p => p.conn),
    [null, null],
  );
  // The server's close event finds nobody left to mark away.
  assert.doesNotThrow(() => net.drop('c1b'));

  // Both seats are kept: a player who comes back gets 30 minutes from then.
  net.say('c2b', { action: 'join', gameId, token: net.last('c2', 'joined').token });
  assert.equal(net.view('c2b').you, 1);
  minutes(29);
  assert.deepEqual(idle(), ['c2', 'c1b']);
  minutes(1);
  assert.deepEqual(idle(), ['c2', 'c1b', 'c2b']);
});

test('joining its own seat again on the same socket does not restart its idle time', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId, token } = net.last('c1', 'joined');
  net.advance(29 * 60);
  net.say('c1', { action: 'join', gameId, token });
  assert.equal(net.last('c1', 'joined').token, token);
  net.advance(60);
  net.service.closeIdle(net.now());
  assert.deepEqual(
    net.closed.map(c => [c.connection, c.code]),
    [['c1', GAME_IDLE]],
  );
});

test('a connection that loses its seat is closed after it is told why', () => {
  const net = harness();
  net.say('tab1', { action: 'create', name: 'Ada' });
  const { gameId, token } = net.last('tab1', 'joined');
  net.say('tab2', { action: 'join', gameId, token });
  assert.deepEqual(
    net.closed,
    [{ connection: 'tab1', code: JOIN_TIMEOUT, after: 'error' }],
    'another tab took the seat',
  );
  assert.equal(net.last('tab1', 'error').message, SEAT_MOVED);

  net.advance(IDLE_TTL_SECONDS);
  net.service.gamesDeleted(net.store.deleteExpired(net.now()));
  assert.deepEqual(net.closed.at(-1), { connection: 'tab2', code: JOIN_TIMEOUT, after: 'error' }, 'the game is gone');
  assert.equal(net.last('tab2', 'error').message, GAME_GONE);
  assert.equal(net.closed.length, 2);
});

test('a connection that asks to join a game that does not exist is told so and closed, whether it has a seat or not', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  for (const [connection, message] of [
    ['c2', { action: 'join', gameId: 'made up', name: 'Eve' }],
    ['c3', { action: 'join', gameId: 'made up', token: 'a token' }],
    ['c4', { action: 'join', gameId: 'made up', rejoin: 'a code' }],
    ['c5', { action: 'join', gameId: 'made up', returnAs: 'Ada' }],
    ['c1', { action: 'join', gameId: 'made up', name: 'Ada' }],
  ] as const) {
    net.say(connection, message);
    assert.equal(net.last(connection, 'error').message, GAME_GONE, JSON.stringify(message));
    assert.deepEqual(net.closed.at(-1), { connection, code: JOIN_TIMEOUT, after: 'error' }, JSON.stringify(message));
  }
  assert.equal(net.closed.length, 5);

  // A join refused for another reason can be put right on the same connection.
  net.say('c6', { action: 'join', gameId, name: 'Ada' });
  assert.equal(net.last('c6', 'error').message, NAME_TAKEN);
  net.say('c6', { action: 'join', gameId, name: 'Bo' });
  assert.equal(net.view('c6').you, 1);
  assert.equal(net.closed.length, 5);
});

test('acting in an expired game unseats everyone at it before the sweep runs', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  net.say('c2', { action: 'join', gameId, name: 'Bo' });

  net.advance(IDLE_TTL_SECONDS);
  net.say('c1', { action: 'color', color: 0 });

  for (const c of ['c1', 'c2']) {
    assert.equal(net.last(c, 'error').message, GAME_GONE);
    assert.equal(net.service.isSeated(c), false);
  }
  // The sweep that follows finds nobody left to tell.
  net.service.gamesDeleted(net.store.deleteExpired(net.now()));
  assert.equal(net.types('c1').filter(t => t === 'error').length, 1);
});

test('a rejected move changes nothing', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  const before = JSON.stringify(net.store.getGame(gameId, net.now()));
  net.say('c1', { action: 'start' });
  assert.ok(net.last('c1', 'error'));
  assert.equal(JSON.stringify(net.store.getGame(gameId, net.now())), before);
});

test('a connection that moves to another game leaves its old seat', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const first = net.last('c1', 'joined').gameId;
  net.say('c2', { action: 'join', gameId: first, name: 'Bo' });

  net.say('c2', { action: 'create', name: 'Bo' });
  const second = net.last('c2', 'joined').gameId;
  assert.notEqual(second, first);
  assert.equal(net.view('c1').players[1].connected, false);
  assert.equal(net.view('c2').id, second);

  // Moves in the first game no longer reach the connection that left.
  const received = net.count('c2');
  net.say('c1', { action: 'color', color: 2 });
  assert.equal(net.count('c2'), received);

  // Closing it only affects the game it is in now.
  net.drop('c2');
  assert.equal(net.store.getGame(second, net.now())!.players[0].conn, null);
});

test('the whole view is sent once; after that only what changed', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  net.say('c3', { action: 'join', gameId, name: 'Cy' });
  net.say('c1', { action: 'color', color: 2 });
  net.say('c1', { action: 'start' });

  // One full view each, on taking a seat; everything after is an update.
  assert.deepEqual(net.types('c1'), ['joined', 'state', 'update', 'update', 'update', 'update']);
  assert.deepEqual(net.types('c3'), ['joined', 'state', 'update', 'update']);
  assert.equal(net.last('c1', 'state').seq, 0);
  assert.deepEqual(net.last('c2', 'update').event, { player: 0, action: 'start' });

  // Play out the setup round; each placement is a small update.
  for (let step = 0; step < 6; step++) {
    const view = net.view('c1');
    const connection = `c${view.active! + 1}`;
    const corner = view.corners.findIndex(
      (c, i) =>
        c.owner === null &&
        view.links.every(l => (l.a !== i && l.b !== i) || view.corners[l.a === i ? l.b : l.a].owner === null),
    );
    net.say(connection, { action: 'place', corner });
    const update = net.last('c2', 'update');
    assert.deepEqual(update.event, { player: view.active, action: 'place' });
    // A full view is about 7.5 KB. A placement that pays out three resources is over 400 bytes,
    // so the cap is relative.
    assert.ok(
      JSON.stringify(update).length < JSON.stringify(net.view('c2')).length / 10,
      'a placement is not a full view',
    );
    assert.equal(update.changes.at.tiles, undefined);
    net.say(connection, { action: 'link', link: view.links.findIndex(l => l.a === corner || l.b === corner) });
    net.say(connection, { action: 'end' });
  }
  assert.equal(net.view('c1').phase, 'play');

  // The patched views match what a fresh client would be sent, private parts included.
  for (const connection of ['c1', 'c2', 'c3']) assert.deepEqual(net.view(connection), net.truth(connection));
  // Each connection holds its own seat's hand. Two hands can be equal on some boards,
  // so compare with the saved game, not each other.
  const saved = net.store.getGame(gameId, net.now())!;
  ['c1', 'c2', 'c3'].forEach((connection, seat) =>
    assert.deepEqual(net.view(connection).hand, saved.players[seat].hand),
  );
});

test('sync resends the whole view and restarts the numbering', () => {
  const net = harness();
  net.say('c0', { action: 'sync' });
  assert.match(net.last('c0', 'error').message, /Join a game/);

  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  assert.equal(net.last('c1', 'update').seq, 1);

  const received = net.count('c2');
  net.say('c1', { action: 'sync' });
  assert.deepEqual(net.types('c1').slice(-1), ['state']);
  assert.equal(net.last('c1', 'state').seq, 0);
  assert.deepEqual(net.last('c1', 'state').state, net.truth('c1'));
  assert.equal(net.count('c2'), received, 'nobody else hears about it');

  net.say('c2', { action: 'color', color: 0 });
  assert.equal(net.last('c1', 'update').seq, 1);
  assert.deepEqual(net.view('c1'), net.truth('c1'));
});

test('a reconnecting player gets the whole view; the others get an update', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  const { token } = net.last('c2', 'joined');
  net.drop('c2');
  assert.deepEqual(net.last('c1', 'update').event, { player: 1, action: 'leave' });

  net.say('c9', { action: 'join', gameId, token });
  assert.deepEqual(net.types('c9'), ['joined', 'state']);
  assert.deepEqual(net.last('c1', 'update').changes, {
    at: { players: { at: { 1: { at: { connected: { set: true }, rejoin: { set: null } } } } } },
  });
});

test('a pass from the line is asked for only once the create or join can go ahead', () => {
  let asked = 0;
  const net = harness({ canCreate: () => (asked++, true), canTakeNewSeat: () => (asked++, true) });
  net.say('c1', { action: 'create', name: '<>' });
  assert.equal(net.last('c1', 'error').message, 'Choose a name first.');
  assert.equal(asked, 0, 'a bad name does not use up the pass');

  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId, token } = net.last('c1', 'joined');
  for (const [i, name] of ['Bo', 'Cy', 'Di'].entries()) net.say(`c${i + 2}`, { action: 'join', gameId, name });
  asked = 0;
  net.say('c9', { action: 'join', gameId, name: 'Ed' });
  assert.equal(net.last('c9', 'error').message, 'This game is full.');
  net.say('c9', { action: 'join', gameId, name: '' });
  assert.equal(asked, 0, 'nor does a full game or a bad name');

  assert.equal(net.service.holdsSeat(gameId, token, net.now()), true);
  assert.equal(net.service.holdsSeat(gameId, 'not-a-real-token', net.now()), false);
  assert.equal(net.service.holdsSeat(gameId, '', net.now()), false);
  assert.equal(net.service.holdsSeat('nope', token, net.now()), false);
  assert.equal(net.service.hasGame(gameId, net.now()), true);
  assert.equal(net.service.hasGame('nope', net.now()), false);
  assert.equal(net.service.hasGame(gameId, net.now() + IDLE_TTL_SECONDS), false, 'nor is one that has expired there');
});

test('after a restart, players who have not come back are away and get nothing', () => {
  const store = new SqliteStore(':memory:');
  const received: [string, any][] = [];
  const record = (connection: string, payload: unknown) =>
    received.push([connection, JSON.parse(JSON.stringify(payload))]);
  const now = 1000;
  const say = (service: GameService, connection: string, message: object) =>
    service.handleMessage(connection, JSON.stringify(message), now);

  const before = new GameService(store, record);
  say(before, 'old-1', { action: 'create', name: 'Ada' });
  const { gameId, token: ada } = received.find(([c, m]) => c === 'old-1' && m.type === 'joined')![1];
  say(before, 'old-2', { action: 'join', gameId, name: 'Bo' });
  const bo = received.filter(([c, m]) => c === 'old-2' && m.type === 'joined').at(-1)![1].token;
  say(before, 'old-3', { action: 'join', gameId, name: 'Cy' });

  // A new process: the saved game still names the old connections.
  const after = new GameService(store, record);
  received.length = 0;
  say(after, 'new-1', { action: 'join', gameId, token: ada });
  const state = received.find(([c, m]) => c === 'new-1' && m.type === 'state')![1].state;
  assert.deepEqual(
    state.players.map((p: any) => p.connected),
    [true, false, false],
  );

  say(after, 'new-2', { action: 'join', gameId, token: bo });
  say(after, 'new-1', { action: 'sync' });
  const synced = received.filter(([c, m]) => c === 'new-1' && m.type === 'state').at(-1)![1].state;
  assert.deepEqual(
    synced.players.map((p: any) => p.connected),
    [true, true, false],
  );

  assert.deepEqual(
    received.filter(([c]) => c.startsWith('old-')),
    [],
    'nothing is sent to connections from before',
  );
  // Nothing is kept for them either: only live connections are tracked.
  assert.deepEqual([...(after as any).synced.keys()].sort(), ['new-1', 'new-2']);
  // The cleared connection is saved, so it stays cleared.
  assert.deepEqual(
    store.getGame(gameId, now)!.players.map(p => p.conn),
    ['new-1', 'new-2', null],
  );
});

test('a network that has started too many games is told to wait, without spending a pass', () => {
  let budget = 1;
  let passesAsked = 0;
  const net = harness({
    hasCreateBudget: () => budget > 0,
    spendCreateBudget: () => void budget--,
    canCreate: () => (passesAsked++, true),
  });
  net.say('c1', { action: 'create', name: 'Ada' });
  assert.ok(net.last('c1', 'joined'));
  net.say('c2', { action: 'create', name: 'Bo' });
  assert.equal(net.last('c2', 'error').message, CREATING_TOO_FAST);
  assert.equal(net.last('c2', 'joined'), undefined);
  assert.equal(passesAsked, 1, 'the refused create never asked for a pass');
  // Joining isn't a new game, so it still works.
  net.say('c2', { action: 'join', gameId: net.last('c1', 'joined').gameId, name: 'Bo' });
  assert.ok(net.last('c2', 'joined'));
});

/** Three seated players in the Action Phase of Ada's turn, Ada with clay and Bo with timber. */
function trading() {
  const net = harness();
  net.say('a', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('a', 'joined');
  net.say('b', { action: 'join', gameId, name: 'Bo' });
  net.say('c', { action: 'join', gameId, name: 'Cy' });
  const state = net.store.getGame(gameId, net.now())!;
  Object.assign(state, { phase: 'play', rolled: [2, 3], discards: [0, 0, 0], turn: 0 });
  state.players[0].hand.clay = 2;
  state.players[1].hand.timber = 2;
  net.store.saveGame(state, net.now() + 3600);
  net.say('a', { action: 'sync' });
  net.say('b', { action: 'sync' });
  net.say('c', { action: 'sync' });
  return { net, gameId };
}

test('a trade offer is withdrawn for everyone once its time runs out', () => {
  const { net } = trading();
  net.say('a', { action: 'offer', give: { clay: 1 }, want: { timber: 1 } });
  const [offer] = net.view('b').offers;
  assert.equal(
    offer.expiresAt! - net.last('b', 'update').now,
    OFFER_TTL_MS,
    'clients get the deadline and the server clock',
  );

  net.tick(OFFER_TTL_MS - 1);
  net.service.expireOffers(net.now());
  assert.equal(net.view('b').offers.length, 1, 'not yet');

  net.tick(1);
  net.service.expireOffers(net.now());
  for (const c of ['a', 'b', 'c']) {
    assert.deepEqual(net.view(c).offers, [], `${c} sees it gone`);
    assert.deepEqual(net.view(c), net.truth(c));
    assert.deepEqual(net.last(c, 'update').event, { player: -1, action: 'expire' });
  }
  const sent = net.count('b');
  net.service.expireOffers(net.now());
  assert.equal(net.count('b'), sent, 'nothing more is sent once no offer is due');
});

test('an expired offer cannot be accepted, even before the sweep runs', () => {
  const { net } = trading();
  net.say('a', { action: 'offer', give: { clay: 1 }, want: { timber: 1 } });
  const [offer] = net.view('b').offers;
  net.tick(OFFER_TTL_MS);
  net.say('b', { action: 'accept', offer: offer.id });
  assert.match(net.last('b', 'error').message, /current offer/);
  assert.equal(net.truth('b').hand.timber, 2, 'no trade happened');
});

test('rejections reach every player, and the last one withdraws the offer', () => {
  const { net } = trading();
  net.say('a', { action: 'offer', give: { clay: 1 }, want: { timber: 1 } });
  const [offer] = net.view('b').offers;
  net.say('c', { action: 'reject', offer: offer.id });
  assert.deepEqual(net.view('a').offers[0].rejected, [2]);
  assert.equal(net.view('a').offers[0].expiresAt, offer.expiresAt, 'the clock keeps running');
  net.say('b', { action: 'reject', offer: offer.id });
  for (const c of ['a', 'b', 'c']) {
    assert.deepEqual(net.view(c).offers, [], `${c} sees it gone`);
    assert.deepEqual(net.view(c), net.truth(c));
  }
});

test('an accepted offer outlives its clock, and its maker completes the trade', () => {
  const { net } = trading();
  net.say('a', { action: 'offer', give: { clay: 1 }, want: { timber: 1 } });
  const { id } = net.view('b').offers[0];
  net.say('b', { action: 'accept', offer: id });
  assert.deepEqual(net.view('a').offers[0].accepted, [1]);
  net.tick(OFFER_TTL_MS);
  net.service.expireOffers(net.now());
  for (const c of ['a', 'b', 'c']) {
    assert.deepEqual(net.view(c).offers[0].rejected, [2], `${c} sees who ran out of time`);
    assert.equal(net.view(c).offers[0].expiresAt, undefined);
    assert.deepEqual(net.view(c), net.truth(c));
  }
  const sent = net.count('b');
  net.tick(OFFER_TTL_MS);
  net.service.expireOffers(net.now());
  assert.equal(net.count('b'), sent, 'nothing more is due');
  net.say('a', { action: 'trade', offer: id, player: 1 });
  assert.equal(net.view('b').hand.clay, 1);
  assert.equal(net.view('a').hand.timber, 1);
  for (const c of ['a', 'b', 'c']) assert.deepEqual(net.view(c), net.truth(c));
});

test('posting a new offer restarts the clock for that player', () => {
  const { net } = trading();
  net.say('a', { action: 'offer', give: { clay: 1 }, want: { timber: 1 } });
  net.tick(OFFER_TTL_MS / 2);
  net.say('a', { action: 'offer', give: { clay: 2 }, want: { timber: 1 } });
  net.tick(OFFER_TTL_MS / 2);
  net.service.expireOffers(net.now());
  assert.equal(net.view('b').offers.length, 1, 'the replacement is still up');
  net.tick(OFFER_TTL_MS / 2);
  net.service.expireOffers(net.now());
  assert.equal(net.view('b').offers.length, 0);
});

test('moves are counted, and a restart that lost saves comes back with a lower count', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId, token } = net.last('c1', 'joined');
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  // Joining isn't a move; a refused action isn't either.
  assert.equal(net.view('c1').moves ?? 0, 0);
  net.say('c1', { action: 'color', color: 9 });
  assert.equal(net.view('c1').moves ?? 0, 0);

  net.say('c1', { action: 'color', color: 0 });
  const kept = net.store.getGame(gameId, net.now())!; // what reached the disk
  net.say('c2', { action: 'color', color: 1 });
  assert.equal(net.view('c1').moves, 2);
  assert.equal(net.view('c2').moves, 2);

  // The power goes out before the second move is on disk, and the server
  // restarts: a new service over a store holding only the first move.
  net.store.saveGame(kept, net.now() + IDLE_TTL_SECONDS);
  let rejoined: any;
  const restarted = new GameService(net.store, (_c, payload: any) => {
    if (payload.type === 'state') rejoined = payload.state;
  });
  restarted.handleMessage('c1b', JSON.stringify({ action: 'join', gameId, token }), net.now());
  assert.equal(rejoined.moves, 1, 'the rejoining client sees fewer moves than the 2 it saw');
});

test('a name already taken in the game is refused without using up a pass, and another name gets the seat', () => {
  let asked = 0;
  const net = harness({ canTakeNewSeat: () => (asked++, true) });
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');

  net.say('c2', { action: 'join', gameId, name: 'ada\u200B' });
  assert.equal(net.last('c2', 'error').message, 'Someone in this game already has that name. Choose another.');
  assert.equal(asked, 0);

  net.say('c2', { action: 'join', gameId, name: 'Grace' });
  assert.deepEqual(net.types('c2'), ['error', 'joined', 'state']);
  assert.equal(asked, 1);
});

test('a create refused because the server is busy doesn’t spend one of the network’s new games', () => {
  let budget = 1;
  let creating = false;
  const net = harness({
    hasCreateBudget: () => budget > 0,
    spendCreateBudget: () => void budget--,
    canCreate: () => creating,
  });
  net.say('c1', { action: 'create', name: 'Ada' });
  assert.equal(net.last('c1', 'error').message, CREATING_PAUSED);
  assert.equal(budget, 1, 'the refusal cost nothing');
  net.say('c1', { action: 'create', name: '' });
  assert.equal(budget, 1, 'nor does a create with no name');

  creating = true;
  net.say('c1', { action: 'create', name: 'Ada' });
  assert.ok(net.last('c1', 'joined'));
  assert.equal(budget, 0, 'the game that was made did');
});

test('a gameId or name that isn’t a string gets an error, not an exception', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  // `String` throws on each of these.
  for (const junk of [{ toString: 1 }, { toString: null, valueOf: null }, [{ toString: 1 }]]) {
    assert.doesNotThrow(() => net.say('c2', { action: 'join', gameId: junk, name: 'Bo' }));
    assert.equal(net.last('c2', 'error').message, GAME_GONE);
    assert.doesNotThrow(() => net.say('c2', { action: 'join', gameId, name: junk }));
    assert.equal(net.last('c2', 'error').message, 'Choose a name first.');
    assert.doesNotThrow(() => net.say('c3', { action: 'create', name: junk }));
    assert.equal(net.last('c3', 'error').message, 'Choose a name first.');
    assert.doesNotThrow(() => net.say('c1', { action: junk }));
    assert.equal(net.last('c1', 'error').message, 'Unknown action.');
  }
  assert.equal(net.view('c1').players.length, 1, 'and nobody was seated');
});

test('a second connection that takes a seat with its token displaces the first, which is told and can no longer act', () => {
  const net = harness();
  net.say('tab1', { action: 'create', name: 'Ada' });
  const { gameId, token } = net.last('tab1', 'joined');
  net.say('c2', { action: 'join', gameId, name: 'Bo' });

  net.say('tab2', { action: 'join', gameId, token });
  assert.equal(net.last('tab2', 'state').state.you, 0, 'the new tab has the seat');
  assert.equal(net.last('tab1', 'error').message, SEAT_MOVED, 'and the old one is told');
  assert.equal(net.service.isSeated('tab1'), false);
  assert.equal(net.last('c2', 'update').changes?.players, undefined, 'the others see no one leave or arrive');

  const heard = net.count('tab1');
  net.say('tab1', { action: 'color', color: 2 });
  assert.equal(net.last('tab1', 'error').message, 'Join a game first.', 'the old tab can no longer act');
  assert.equal(net.truth('tab2').players[0].color, net.view('tab2').players[0].color);
  net.say('tab2', { action: 'color', color: 3 });
  assert.equal(net.count('tab1'), heard + 1, 'and hears nothing of the game after that');

  // Closing the old tab doesn't mark the player away.
  net.drop('tab1');
  assert.equal(net.store.getGame(gameId, net.now())!.players[0].conn, 'tab2');
  // The old tab can take the seat back the same way.
  net.say('tab1', { action: 'join', gameId, token });
  assert.equal(net.last('tab2', 'error').message, SEAT_MOVED);
  assert.deepEqual(net.view('tab1'), net.truth('tab1'));
});

test('one connection can’t take a second seat in a game by joining again under a new name', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  const { token } = net.last('c2', 'joined');

  for (const name of ['Cy', 'Di', 'Ed']) net.say('c2', { action: 'join', gameId, name });
  const players = net.store.getGame(gameId, net.now())!.players;
  assert.deepEqual(
    players.map(p => p.name),
    ['Ada', 'Bo'],
    'no seats were added',
  );
  assert.equal(players[1].conn, 'c2', 'and it still holds its own');
  assert.equal(net.last('c2', 'joined').token, token, 'under the same token');
  assert.deepEqual(net.view('c2'), net.truth('c2'));

  // There is still room for someone else.
  net.say('c3', { action: 'join', gameId, name: 'Cy' });
  assert.equal(net.last('c3', 'state').state.you, 2);
});

/** A started game of three, with Bo's connection dropped: Bo is away. */
function gameWithBoAway() {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  const { token } = net.last('c2', 'joined');
  net.say('c3', { action: 'join', gameId, name: 'Cy' });
  net.say('c1', { action: 'start' });
  assert.equal(net.view('c2').players[1].rejoin, null, 'nobody gets a link for a player who is here');
  net.drop('c2');
  const code = net.view('c1').players[1].rejoin!;
  assert.match(code, /^[0-9a-f]{32}$/, 'the others get a link for Bo once Bo is away');
  return { net, gameId, token, code };
}

test('a rejoin link returns an away player to their seat from another browser, after the game has started', () => {
  const { net, gameId, token, code } = gameWithBoAway();
  assert.equal(net.view('c3').players[1].rejoin, code, 'every player sees the same link');
  assert.equal(net.service.canRejoin(gameId, code, net.now()), true);

  net.say('phone', { action: 'join', gameId, rejoin: code });
  const joined = net.last('phone', 'joined');
  assert.equal(net.last('phone', 'state').state.you, 1, 'the new browser has Bo’s seat');
  assert.notEqual(joined.token, token, 'under a new token');
  assert.equal(net.view('c1').players[1].connected, true);
  assert.equal(net.view('c1').players[1].rejoin, null, 'and the link is gone for the others');
  assert.deepEqual(net.view('c1'), net.truth('c1'));

  // The browser Bo left can no longer take the seat back.
  assert.equal(net.service.holdsSeat(gameId, token, net.now()), false);
  assert.equal(net.service.holdsSeat(gameId, joined.token, net.now()), true);

  // The link is spent, even once Bo is away again: that absence gets a new one.
  net.say('tablet', { action: 'join', gameId, rejoin: code });
  assert.equal(net.last('tablet', 'error').message, REJOIN_GONE);
  net.drop('phone');
  const next = net.view('c1').players[1].rejoin!;
  assert.notEqual(next, code);
  assert.equal(net.service.canRejoin(gameId, code, net.now()), false);
  net.say('tablet', { action: 'join', gameId, rejoin: code });
  assert.equal(net.last('tablet', 'error').message, REJOIN_GONE);
  net.say('tablet', { action: 'join', gameId, rejoin: next });
  assert.equal(net.last('tablet', 'state').state.you, 1);
});

test('a rejoin link opened in the browser that holds the seat keeps its token; with another seat’s token it gets a new one', () => {
  const { net, gameId, token, code } = gameWithBoAway();
  const ada = net.last('c1', 'joined').token;
  net.say('shared', { action: 'join', gameId, rejoin: code, held: ada });
  const other = net.last('shared', 'joined');
  assert.equal(net.last('shared', 'state').state.you, 1, 'the link takes Bo’s seat, not Ada’s');
  assert.notEqual(other.token, token);
  assert.notEqual(other.token, ada);
  assert.equal(net.service.holdsSeat(gameId, token, net.now()), false, 'Bo’s old browser can no longer take it back');
  assert.equal(net.view('c1').you, 0, 'Ada keeps her seat');

  net.drop('shared');
  const next = net.view('c1').players[1].rejoin!;
  net.say('same', { action: 'join', gameId, rejoin: next, held: other.token });
  assert.equal(net.last('same', 'joined').token, other.token, 'holding the token shows this is the browser Bo left');
  assert.equal(net.last('same', 'state').state.you, 1);
  assert.equal(net.service.holdsSeat(gameId, other.token, net.now()), true);

  net.drop('same');
  const third = net.view('c1').players[1].rejoin!;
  net.say('stranger', { action: 'join', gameId, rejoin: third, held: 42 });
  assert.notEqual(net.last('stranger', 'joined').token, other.token, 'anything else gets a new token');
});

test('a rejoin link never takes the seat of a player who is back, and a returning token spends it', () => {
  const { net, gameId, token, code } = gameWithBoAway();
  net.say('c2', { action: 'join', gameId, token });
  assert.equal(net.service.canRejoin(gameId, code, net.now()), false);
  net.say('other', { action: 'join', gameId, rejoin: code });
  assert.equal(net.last('other', 'error').message, REJOIN_GONE);
  assert.equal(net.service.isSeated('other'), false);
  assert.equal(net.store.getGame(gameId, net.now())!.players[1].conn, 'c2', 'Bo keeps the seat');
  assert.equal(net.last('c2', 'error'), undefined, 'and is not disturbed');

  for (const rejoin of ['', 'not-a-code', 42]) {
    net.say('other', { action: 'join', gameId, rejoin });
    assert.ok(net.last('other', 'error'), `a rejoin of ${JSON.stringify(rejoin)} gets an error`);
    assert.equal(net.service.isSeated('other'), false);
  }
  assert.equal(net.service.canRejoin(gameId, '', net.now()), false);
  assert.equal(net.service.canRejoin('nope', code, net.now()), false);
});

test('a player whose browser lost its token returns to a started game by choosing themselves from those who are away', () => {
  const { net, gameId, token } = gameWithBoAway();
  const { players, log, moves } = net.view('c1');

  // What the game's link is told, in a browser that holds nothing: Bo is the one who is away.
  assert.deepEqual(net.service.awaySeats(gameId, net.now()), {
    started: true,
    away: [{ name: 'Bo', color: players[1].color }],
  });
  assert.equal(net.service.awaySeats('nope', net.now()), null);

  net.say('phone', { action: 'join', gameId, returnAs: 'Bo' });
  const joined = net.last('phone', 'joined');
  assert.equal(net.last('phone', 'state').state.you, 1, 'the browser has Bo’s seat');
  assert.notEqual(joined.token, token, 'under a new token, as a rejoin link gives');
  assert.equal(net.service.holdsSeat(gameId, token, net.now()), false, 'the browser Bo left can’t take it back');
  assert.equal(net.service.holdsSeat(gameId, joined.token, net.now()), true);
  assert.deepEqual(net.view('phone'), net.truth('phone'));
  assert.deepEqual(net.service.awaySeats(gameId, net.now()), { started: true, away: [] }, 'and nobody is away');

  // To the others Bo is back, and nothing else has changed: no seat, no line of the log, no move.
  assert.deepEqual(net.view('c1').players, [players[0], { ...players[1], connected: true, rejoin: null }, players[2]]);
  assert.deepEqual(net.view('c1').log, log);
  assert.equal(net.view('c1').moves, moves);
  assert.deepEqual(net.view('c1'), net.truth('c1'));

  // The seat is Bo's to play from there, and to come back to with the new token.
  net.drop('phone');
  net.say('phone2', { action: 'join', gameId, token: joined.token });
  assert.equal(net.last('phone2', 'state').state.you, 1);
});

test('nobody returns as a player who is there, as a bot, or as one the game doesn’t have, and a name returns nobody', () => {
  const { net, gameId, token } = gameWithBoAway();
  const game = () => net.store.getGame(gameId, net.now())!;

  // Ada is in the game: whoever chooses her is not her.
  const heard = net.count('c1');
  net.say('other', { action: 'join', gameId, returnAs: 'Ada' });
  assert.equal(net.last('other', 'error').message, PLAYER_HERE);
  assert.equal(net.service.isSeated('other'), false);
  assert.equal(game().players[0].conn, 'c1', 'Ada keeps the seat');
  assert.equal(net.count('c1'), heard, 'and hears nothing of it');

  net.say('other', { action: 'join', gameId, returnAs: 'Di' });
  assert.equal(net.last('other', 'error').message, NOT_PLAYING);
  for (const returnAs of ['', 42, null, { toString: 1 }]) {
    assert.doesNotThrow(() => net.say('other', { action: 'join', gameId, returnAs }));
    assert.equal(net.last('other', 'error').message, 'Choose a name first.', 'nothing chosen is a join with no name');
  }

  // A name typed into the form asks for a new seat, whoever's it is: the seat is chosen, not guessed at.
  for (const name of ['Bo', 'Di']) {
    net.say('other', { action: 'join', gameId, name });
    assert.equal(net.last('other', 'error').message, GAME_STARTED);
  }
  assert.equal(net.service.isSeated('other'), false);
  assert.equal(game().players.length, 3);
  assert.equal(game().players[1].conn, null, 'Bo is still away');
  assert.equal(net.service.holdsSeat(gameId, token, net.now()), true, 'with the token Bo left with');

  // A bot is never away, and its seat is the server's.
  const bots = harness();
  bots.say('c1', { action: 'create', name: 'Ada' });
  const lobby = bots.last('c1', 'joined').gameId;
  bots.say('c1', { action: 'addBot' });
  bots.say('c1', { action: 'addBot' });
  const bot = bots.view('c1').players[1];
  assert.equal(bot.bot, true);
  bots.say('c1', { action: 'start' });
  bots.drop('c1');
  assert.deepEqual(
    bots.service.awaySeats(lobby, bots.now())!.away.map(p => p.name),
    ['Ada'],
    'only the person is offered',
  );
  bots.say('other', { action: 'join', gameId: lobby, returnAs: bot.name });
  assert.equal(bots.last('other', 'error').message, NOT_PLAYING);
  assert.equal(bots.service.isSeated('other'), false);
  // With nobody but bots left at the table, the game's link is the player's only way back.
  bots.say('other', { action: 'join', gameId: lobby, returnAs: 'Ada' });
  assert.equal(bots.last('other', 'state').state.you, 0);
});

test('in a lobby a player who is away is returned as too, while a name there only takes a new seat', () => {
  const net = harness();
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  for (const [i, name] of ['Bo', 'Cy', 'Di'].entries()) net.say(`c${i + 2}`, { action: 'join', gameId, name });
  const { token } = net.last('c2', 'joined');
  const { color } = net.view('c1').players[1];
  assert.deepEqual(net.service.awaySeats(gameId, net.now()), { started: false, away: [] });

  // Bo opened the link where it was sent, then again in a browser of their own. Under another
  // name Bo would leave a seat nobody is in, for the game to wait on once it starts.
  net.drop('c2');
  assert.deepEqual(net.service.awaySeats(gameId, net.now()), { started: false, away: [{ name: 'Bo', color }] });
  // Another Bo may be the one who opens the link: a name is never taken for a player coming back.
  net.say('phone', { action: 'join', gameId, name: 'Bo' });
  assert.equal(net.last('phone', 'error').message, 'This game is full.');
  assert.equal(net.service.holdsSeat(gameId, token, net.now()), true, 'the seat is still its own player’s');

  net.say('phone', { action: 'join', gameId, returnAs: 'Bo' });
  assert.equal(net.last('phone', 'state').state.you, 1, 'the seat Bo had, though the lobby is full');
  assert.deepEqual(
    net.view('c1').players.map(p => [p.name, p.connected]),
    [
      ['Ada', true],
      ['Bo', true],
      ['Cy', true],
      ['Di', true],
    ],
  );
  assert.equal(net.view('c1').players[1].color, color);
  assert.equal(net.service.holdsSeat(gameId, token, net.now()), false);
  assert.deepEqual(net.view('c1'), net.truth('c1'));

  // With room in the lobby, the name of a player who is away is taken, as any player's is.
  const roomy = harness();
  roomy.say('c1', { action: 'create', name: 'Ada' });
  const lobby = roomy.last('c1', 'joined').gameId;
  roomy.say('c2', { action: 'join', gameId: lobby, name: 'Bo' });
  roomy.drop('c1');
  roomy.say('c3', { action: 'join', gameId: lobby, name: 'Ada' });
  assert.equal(roomy.last('c3', 'error').message, NAME_TAKEN);
  roomy.say('c3', { action: 'join', gameId: lobby, name: 'Ada L' });
  assert.equal(roomy.last('c3', 'state').state.you, 2);
});

test('a return from the game’s link alone waits its turn as a newcomer does, and is asked for its pass only once the seat can be had', () => {
  let newSeats = false;
  let asked = 0;
  const net = harness({ canTakeNewSeat: () => (asked++, newSeats) });
  // A game from before the server got busy, with Bo away from it.
  const { net: quiet, gameId, token } = gameWithBoAway();
  net.store.insertGame(quiet.store.getGame(gameId, quiet.now())!, net.now() + 3600);

  for (const returnAs of ['Di', 'Bo']) net.say('phone', { action: 'join', gameId, returnAs });
  assert.equal(net.last('phone', 'error').message, JOINING_PAUSED);
  assert.equal(asked, 1, 'a choice that returns nobody uses up no pass');
  assert.equal(net.service.isSeated('phone'), false);
  assert.equal(net.service.holdsSeat(gameId, token, net.now()), true, 'and the seat keeps its token');

  // The browser that holds the seat's token never waits.
  net.say('c2', { action: 'join', gameId, token });
  assert.equal(net.last('c2', 'state').state.you, 1);
  assert.equal(asked, 1);
  net.drop('c2');

  newSeats = true;
  net.say('phone', { action: 'join', gameId, returnAs: 'Bo' });
  assert.equal(net.last('phone', 'state').state.you, 1);
  assert.equal(asked, 2);
});

// ---- several game processes on one machine ----

test("a process marks the games it makes, and never says another process's game is gone", () => {
  // The third of four processes.
  const net = harness({ processes: { own: 2, count: 4 } });
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  assert.match(gameId, /^c[a-z2-9]{10}$/);
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  assert.equal(net.view('c2').you, 1, 'its own games work as ever');

  // A game with another process's mark may be alive there. "Gone" would make the page
  // forget its seat.
  for (const [connection, message] of [
    ['c3', { action: 'join', gameId: 'bk7m2p9xwtz', name: 'Cy' }],
    ['c4', { action: 'join', gameId: 'bk7m2p9xwtz', token: 'a seat held there' }],
    ['c5', { action: 'join', gameId: 'ak7m2p9xwtz', rejoin: 'a code from there' }],
    ['c6', { action: 'join', gameId: 'k7m2p9xwtz', name: 'Di' }],
  ] as const) {
    net.say(connection, message);
    assert.deepEqual(
      net.last(connection, 'error'),
      { type: 'error', message: PAGE_OUT_OF_DATE },
      JSON.stringify(message),
    );
    assert.equal(net.service.isSeated(connection), false);
  }

  // No process here could hold these: its own mark with an ID it never made,
  // a mark no process has, and something that is no ID at all.
  for (const [connection, unknown] of [
    ['c7', 'ck7m2p9xwtz'],
    ['c8', 'ek7m2p9xwtz'],
    ['c9', 'nope'],
  ] as const) {
    net.say(connection, { action: 'join', gameId: unknown, name: 'Eve' });
    assert.equal(net.last(connection, 'error').message, GAME_GONE, unknown);
  }
});

test("with one process, a game from before IDs were marked is its own, and any other mark is nobody's", () => {
  const net = harness();
  // As a release before this one made it: ten characters and no mark.
  net.store.insertGame(newGame('k7m2p9xwtz'), net.now() + 3600);
  net.say('c1', { action: 'join', gameId: 'k7m2p9xwtz', name: 'Ada' });
  assert.equal(net.view('c1').you, 0);
  net.say('c2', { action: 'join', gameId: 'bk7m2p9xwtz', name: 'Bo' });
  assert.equal(net.last('c2', 'error').message, GAME_GONE, 'there is no second process for it to be in');
});

// ---- Play again ----

/**
 * Ada, Bo and Cy (connections c1 to c3) start a game with these numbers, and
 * Ada wins it. Returns its ID.
 */
function finishedGame(net: ReturnType<typeof harness>, numbers: NumberLayout = 'random'): string {
  net.say('c1', { action: 'create', name: 'Ada' });
  const { gameId } = net.last('c1', 'joined');
  net.say('c2', { action: 'join', gameId, name: 'Bo' });
  net.say('c3', { action: 'join', gameId, name: 'Cy' });
  net.say('c1', { action: 'numbers', numbers });
  net.say('c1', { action: 'start' });
  // Playing to a win takes hundreds of moves: end it as a win does.
  const state = net.store.getGame(gameId, net.now())!;
  state.phase = 'over';
  state.winner = 0;
  net.store.saveGame(state, net.now() + FINISHED_TTL_SECONDS);
  for (const c of ['c1', 'c2', 'c3']) net.say(c, { action: 'sync' });
  assert.equal(net.view('c2').phase, 'over');
  assert.equal(net.view('c2').nextGame, undefined);
  return gameId;
}

/** How many games the store holds, counted by deleting every one: only at the end of a test. */
const gamesLeft = (net: ReturnType<typeof harness>) => net.store.deleteExpired(net.now() + IDLE_TTL_SECONDS + 1).length;

test('Play again opens a lobby with the same numbers, seats its player under the same name, and tells the rest', () => {
  const net = harness();
  const gameId = finishedGame(net, 'random');
  net.say('c2', { action: 'playAgain' });

  const { gameId: lobbyId, token } = net.last('c2', 'joined');
  assert.notEqual(lobbyId, gameId);
  const lobby = net.view('c2');
  assert.equal(lobby.id, lobbyId);
  assert.equal(lobby.phase, 'lobby');
  assert.equal(lobby.numbers, 'random', "the finished game's numbers");
  assert.deepEqual(
    lobby.players.map(p => p.name),
    ['Bo'],
  );
  assert.equal(lobby.you, 0);
  assert.equal(lobby.players[0].colorChosen, false, 'colors start afresh');
  assert.ok(net.service.holdsSeat(lobbyId, token, net.now()));
  assert.deepEqual(lobby, net.truth('c2'));

  // Everyone still at the finished game hears of the lobby, and that Bo has gone to it.
  for (const c of ['c1', 'c3']) {
    assert.deepEqual(net.view(c).nextGame, { id: lobbyId, by: 1 });
    assert.equal(net.view(c).players[1].connected, false);
    assert.deepEqual(net.view(c), net.truth(c));
    assert.equal(net.last(c, 'joined').gameId, gameId, 'nobody else is moved');
  }
  assert.deepEqual(net.store.getGame(gameId, net.now())!.nextGame, { id: lobbyId, by: 1 });

  // It is a lobby like any other: its numbers can still be changed.
  net.say('c2', { action: 'numbers', numbers: 'standard' });
  assert.equal(net.view('c2').numbers, 'standard');
  assert.equal(net.view('c1').nextGame?.id, lobbyId, 'and the finished game hears nothing of it');
});

test('Play again once the lobby is open opens no other: that player joins it under their name like any invite', () => {
  const net = harness();
  const gameId = finishedGame(net, 'standard');
  net.say('c1', { action: 'playAgain' });
  const lobbyId = net.last('c1', 'joined').gameId;
  assert.equal(net.view('c1').numbers, 'standard');

  const heard = net.count('c3');
  net.say('c3', { action: 'playAgain' });
  assert.equal(net.count('c3'), heard + 1, 'the player who clicked hears back');
  assert.equal(net.last('c3', 'error'), undefined);
  assert.equal(net.last('c3', 'joined').gameId, gameId, 'still at the finished game');
  assert.deepEqual(net.view('c3').nextGame, { id: lobbyId, by: 0 });

  // Its page joins the lobby through the line, on a new connection, with the name it had.
  net.drop('c3');
  net.say('c3b', { action: 'join', gameId: lobbyId, name: 'Cy' });
  assert.deepEqual(
    net.view('c3b').players.map(p => p.name),
    ['Ada', 'Cy'],
  );
  assert.deepEqual(
    net.view('c1').players.map(p => p.name),
    ['Ada', 'Cy'],
  );
  // A name that's taken there is refused as for any join, and the page asks for another.
  net.say('c2b', { action: 'join', gameId: lobbyId, name: 'ADA' });
  assert.equal(net.last('c2b', 'error').message, NAME_TAKEN);
  assert.equal(gamesLeft(net), 2, 'the finished game and one lobby');
});

test('a page that missed the answer to its Play again gets its lobby seat back from the finished game, and a rejoin link for that seat does not', () => {
  const net = harness();
  const gameId = finishedGame(net);
  const finishedToken = net.store.getGame(gameId, net.now())!.players[0].token;
  net.say('c1', { action: 'playAgain' });
  const { gameId: lobbyId, token } = net.last('c1', 'joined');
  // The connection drops before the answer reaches the page, which holds only its token for the
  // finished game.
  net.drop('c1');
  net.say('c1b', { action: 'join', gameId, token: finishedToken });
  assert.deepEqual(net.view('c1b').nextGame, { id: lobbyId, by: 0 });
  assert.equal(net.view('c1b').nextToken, token);
  assert.deepEqual(net.view('c1b'), net.truth('c1b'));
  for (const c of ['c2', 'c3']) assert.equal(net.view(c).nextToken, undefined, "only the opener's view has it");

  // With it the page returns to its seat in the lobby, rather than being asked for another name.
  net.say('c1c', { action: 'join', gameId: lobbyId, token: net.view('c1b').nextToken });
  assert.equal(net.view('c1c').you, 0);
  assert.deepEqual(
    net.view('c1c').players.map(p => [p.name, p.connected]),
    [['Ada', true]],
  );

  // Someone else opening a rejoin link for Ada's seat in the finished game gets no key to her
  // seat in the lobby.
  net.drop('c1b');
  const code = net.view('c2').players[0].rejoin!;
  net.say('c9', { action: 'join', gameId, rejoin: code });
  assert.equal(net.view('c9').you, 0);
  assert.equal(net.view('c9').nextToken, undefined);
  assert.equal(net.store.getGame(gameId, net.now())!.players[0].nextToken, undefined);
  assert.equal(net.view('c1c').players[0].connected, true, 'Ada keeps her seat in the lobby');
});

test('a player is returned as to a finished game too, without the key to the lobby they opened from it', () => {
  const net = harness();
  const gameId = finishedGame(net);
  net.say('c1', { action: 'playAgain' });
  const lobbyId = net.last('c1', 'joined').gameId;
  assert.ok(net.store.getGame(gameId, net.now())!.players[0].nextToken);

  // Ada is in the lobby, and so away from the finished game. Whoever chooses her there may
  // not be her.
  net.say('c9', { action: 'join', gameId, returnAs: 'Ada' });
  assert.equal(net.view('c9').you, 0);
  assert.equal(net.view('c9').phase, 'over');
  assert.deepEqual(net.view('c9').nextGame, { id: lobbyId, by: 0 });
  assert.equal(net.view('c9').nextToken, undefined);
  assert.equal(net.store.getGame(gameId, net.now())!.players[0].nextToken, undefined);
  assert.equal(net.view('c1').players[0].connected, true, 'Ada keeps her seat in the lobby');
});

test('two Play again clicks at once open one lobby', () => {
  const net = harness();
  const gameId = finishedGame(net);
  // Both arrive before either page has heard back.
  net.say('c1', { action: 'playAgain' });
  net.say('c2', { action: 'playAgain' });
  net.say('c3', { action: 'playAgain' });

  const lobbyId = net.last('c1', 'joined').gameId;
  assert.notEqual(lobbyId, gameId);
  for (const c of ['c2', 'c3']) {
    assert.equal(net.last(c, 'joined').gameId, gameId);
    assert.equal(net.last(c, 'error'), undefined);
    assert.deepEqual(net.view(c).nextGame, { id: lobbyId, by: 0 });
    assert.deepEqual(net.view(c), net.truth(c));
  }
  assert.deepEqual(
    net.view('c1').players.map(p => p.name),
    ['Ada'],
  );
  assert.equal(gamesLeft(net), 2, 'the finished game and one lobby');
});

test('Play again is refused, opening nothing and spending nothing, when the network has started too many games or new games are paused', () => {
  let budget = true;
  let open = true;
  let passes = true;
  let spent = 0;
  const net = harness({
    hasCreateBudget: () => budget,
    spendCreateBudget: () => void spent++,
    canCreateFromGame: () => open,
    canCreate: () => passes,
  });
  const gameId = finishedGame(net);
  spent = 0;
  // The player came in through the line for the finished game, and holds no pass for another.
  passes = false;

  const unchanged = () => {
    assert.equal(net.last('c1', 'joined').gameId, gameId);
    assert.equal(net.view('c1').id, gameId);
    assert.equal(net.view('c1').players[0].connected, true);
    assert.equal(net.store.getGame(gameId, net.now())!.nextGame, undefined);
    assert.equal(net.view('c2').nextGame, undefined);
    assert.equal(spent, 0);
  };
  budget = false;
  net.say('c1', { action: 'playAgain' });
  assert.equal(net.last('c1', 'error').message, CREATING_TOO_FAST);
  unchanged();

  budget = true;
  open = false;
  net.say('c1', { action: 'playAgain' });
  assert.equal(net.last('c1', 'error').message, CREATING_PAUSED);
  unchanged();

  open = true;
  net.say('c1', { action: 'playAgain' });
  assert.notEqual(net.last('c1', 'joined').gameId, gameId);
  assert.equal(spent, 1, "a lobby opened spends one of the network's new games");
});

test('a Play again whose lobby cannot be saved leaves the finished game as it was, and spends nothing', () => {
  let spent = 0;
  let refuse = false;
  const store = new SqliteStore(':memory:');
  const insert = store.insertGame.bind(store);
  store.insertGame = (state, expiresAt) => (refuse ? false : insert(state, expiresAt));
  const net = harness({ spendCreateBudget: () => void spent++ }, store);
  const gameId = finishedGame(net);
  spent = 0;
  refuse = true;
  net.say('c1', { action: 'playAgain' });
  assert.equal(net.last('c1', 'error').message, 'Could not create a game. Try again.');
  assert.equal(spent, 0);
  const game = net.store.getGame(gameId, net.now())!;
  assert.equal(game.nextGame, undefined);
  assert.equal(game.players[0].nextToken, undefined);
  assert.equal(net.view('c2').nextGame, undefined, 'the others heard of no lobby');
  assert.equal(net.view('c2').players[0].connected, true);

  // The next press opens one.
  refuse = false;
  net.say('c1', { action: 'playAgain' });
  assert.notEqual(net.last('c1', 'joined').gameId, gameId);
  assert.equal(spent, 1);
  assert.equal(gamesLeft(net), 2, 'the finished game and one lobby');
});

test('Play again is refused in a process that is emptying, before the game is over, and to a connection with no seat', () => {
  // The second of two processes, on a machine now given cores for one: it plays its games out
  // and takes no new ones.
  const net = harness({ processes: { own: 1, count: 2, active: 1 } });
  const gameId = finishedGame(net);
  net.say('c1', { action: 'playAgain' });
  assert.equal(net.last('c1', 'error').message, NO_NEW_GAMES_HERE);
  assert.equal(net.store.getGame(gameId, net.now())!.nextGame, undefined);
  assert.equal(net.view('c1').players[0].connected, true);
  assert.equal(gamesLeft(net), 1);

  const fresh = harness();
  fresh.say('c1', { action: 'create', name: 'Ada' });
  fresh.say('c1', { action: 'playAgain' });
  assert.equal(fresh.last('c1', 'error').message, GAME_NOT_OVER);
  fresh.say('c9', { action: 'playAgain' });
  assert.equal(fresh.last('c9', 'error').message, 'Join a game first.');
  assert.equal(gamesLeft(fresh), 1);
});

test('a finished game saved before Play again existed loads, and opens a lobby with standard numbers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hexagame-'));
  try {
    const path = join(dir, 'games.db');
    new SqliteStore(path).close();
    // A row as an earlier release wrote it (test/fixtures), with no `numbers` and no `nextGame`,
    // ended by Ada's win.
    const row = JSON.parse(readFileSync(new URL('./fixtures/saved-game-paths.json', import.meta.url), 'utf8')) as {
      state: string;
      layout: string;
    };
    const old = JSON.parse(row.state);
    assert.equal('numbers' in old || 'nextGame' in old, false);
    Object.assign(old, { phase: 'over', winner: 0, offers: [] });
    const db = new DatabaseSync(path);
    db.prepare('INSERT INTO games (id, state, expires_at, layout) VALUES (?, ?, ?, ?)').run(
      old.id,
      JSON.stringify(old),
      5000,
      row.layout,
    );
    db.close();

    const store = new SqliteStore(path);
    const net = harness(undefined, store);
    net.say('c1', { action: 'join', gameId: old.id, token: old.players[0].token });
    net.say('c2', { action: 'join', gameId: old.id, token: old.players[1].token });
    assert.equal(net.view('c2').phase, 'over');
    assert.equal(net.view('c2').nextGame, undefined);

    net.say('c1', { action: 'playAgain' });
    const lobbyId = net.last('c1', 'joined').gameId;
    assert.equal(net.view('c1').numbers, 'standard');
    assert.deepEqual(
      net.view('c1').players.map(p => p.name),
      [old.players[0].name],
    );
    assert.deepEqual(net.view('c2').nextGame, { id: lobbyId, by: 0 });
    assert.deepEqual(net.view('c2'), net.truth('c2'));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
