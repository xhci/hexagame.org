import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { FINISHED_TTL_SECONDS, GameService, IDLE_TTL_SECONDS } from '../backend/service.ts';
import { SqliteStore } from '../backend/sqlite-store.ts';
import { type Action, applyAction, type GameState, type GameView, viewFor } from '../shared/game.ts';
import { applyPatch } from '../shared/patch.ts';

/** The fake network from service.test.ts, over a store with a small layout cache. */
function harness(maxLayouts: number, path = ':memory:') {
  const store = new SqliteStore(path, maxLayouts);
  const inbox = new Map<string, any[]>();
  const views = new Map<string, { seq: number; view: GameView }>();
  const service = new GameService(store, (connection, payload) => {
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
  });
  let now = 1000;
  const net = {
    store,
    advance: (seconds: number) => (now += seconds),
    now: () => now,
    say: (connection: string, message: object) => service.handleMessage(connection, JSON.stringify(message), now),
    last: (connection: string, type: string) => (inbox.get(connection) ?? []).filter(m => m.type === type).at(-1),
    view: (connection: string): GameView => views.get(connection)!.view,
    /** Creates a three-player game and starts it. Returns its ID and each seat's connection. */
    start(name: string): { gameId: string; conns: string[] } {
      const conns = [0, 1, 2].map(seat => `${name}${seat}`);
      net.say(conns[0], { action: 'create', name: 'Ada' });
      const { gameId } = net.last(conns[0], 'joined');
      net.say(conns[1], { action: 'join', gameId, name: 'Bo' });
      net.say(conns[2], { action: 'join', gameId, name: 'Cy' });
      net.say(conns[0], { action: 'start' });
      assert.equal(net.view(conns[0]).phase, 'setup');
      return { gameId, conns };
    },
  };
  return net;
}

/** The next legal setup placement for whoever's turn it is, from a client's view. */
function nextPlacement(view: GameView): { seat: number; action: Action } {
  const corner = view.corners.findIndex(
    (c, i) =>
      c.owner === null &&
      view.links.every(l => (l.a !== i && l.b !== i) || view.corners[l.a === i ? l.b : l.a].owner === null),
  );
  return { seat: view.active!, action: { action: 'place', corner } as Action };
}

/** Plays one setup turn: a placement, its link, and ending the turn. */
function setupStep(net: ReturnType<typeof harness>, conns: string[]): void {
  const view = net.view(conns[0]);
  const { seat, action } = nextPlacement(view);
  const corner = (action as { corner: number }).corner;
  net.say(conns[seat], action);
  net.say(conns[seat], { action: 'link', link: view.links.findIndex(l => l.a === corner || l.b === corner) });
  net.say(conns[seat], { action: 'end' });
}

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));

test('when full, the cache drops the game with the oldest action', () => {
  const net = harness(3);
  const a = net.start('a');
  const b = net.start('b');
  const c = net.start('c');
  // An action on the oldest game protects it; b now has the oldest action.
  setupStep(net, a.conns);
  const d = net.start('d');
  assert.equal(net.store.hasCachedLayout(b.gameId), false);
  for (const game of [a, c, d]) assert.equal(net.store.hasCachedLayout(game.gameId), true);

  // The dropped game is still valid and comes back on its next action.
  setupStep(net, b.conns);
  assert.equal(net.store.hasCachedLayout(b.gameId), true);
  assert.equal(net.store.hasCachedLayout(c.gameId), false, 'c was then the least recently used');
});

test('with room to spare, an idle game stays cached until it expires', () => {
  const net = harness(3);
  const a = net.start('a');
  const lastWrite = net.now();
  net.advance(IDLE_TTL_SECONDS - 60 * 60);
  const b = net.start('b');
  net.store.deleteExpired(net.now());
  assert.equal(net.store.hasCachedLayout(a.gameId), true, 'idle hours short of its expiry do not evict a game');

  net.advance(lastWrite + IDLE_TTL_SECONDS - 1 - net.now());
  net.store.deleteExpired(net.now());
  assert.equal(net.store.hasCachedLayout(a.gameId), true);
  net.say(a.conns[0], { action: 'sync' });
  assert.equal(net.last(a.conns[0], 'state').state.id, a.gameId);

  // IDLE_TTL_SECONDS after its last write the game is refused, and the sweep drops it.
  net.advance(1);
  net.say(a.conns[0], { action: 'sync' });
  assert.match(net.last(a.conns[0], 'error').message, /no longer exists/);
  assert.equal(net.store.deleteExpired(net.now()).length, 1);
  assert.equal(net.store.hasCachedLayout(a.gameId), false);
  assert.equal(net.store.hasCachedLayout(b.gameId), true);
});

test('a finished game leaves the cache at once and reloads on sync', () => {
  const net = harness(3);
  const { gameId, conns } = net.start('a');
  for (let step = 0; step < 6; step++) setupStep(net, conns);
  assert.equal(net.view(conns[0]).phase, 'play');

  // Give the player whose turn it is ten hidden points; revealing them wins.
  const game = net.store.getGame(gameId, net.now())!;
  const winner = game.turn;
  for (let i = 0; i < 10; i++) {
    game.players[winner].progressCards.push({ kind: 'achievement', bought: 0, revealed: false });
  }
  net.store.saveGame(game, net.now() + IDLE_TTL_SECONDS);
  const reference: GameState = structuredClone(net.store.getGame(gameId, net.now())!);
  applyAction(reference, winner, { action: 'reveal' } as Action, Math.random);
  assert.equal(reference.phase, 'over');

  net.say(conns[winner], { action: 'reveal' });
  const finished = net.now();
  assert.equal(net.view(conns[0]).phase, 'over');
  assert.equal(net.store.hasCachedLayout(gameId), false, 'evicted with the cache far from full');

  // A sync reloads the layout and sends what a never-evicted game would.
  for (const [seat, connection] of conns.entries()) {
    net.say(connection, { action: 'sync' });
    assert.deepEqual(net.last(connection, 'state').state, json(viewFor(reference, seat)));
  }
  assert.equal(net.store.hasCachedLayout(gameId), true);

  // The row lasts 15 minutes from the finish, then is refused and swept.
  net.advance(FINISHED_TTL_SECONDS - 1);
  net.say(conns[0], { action: 'sync' });
  assert.equal(net.last(conns[0], 'state').state.phase, 'over');
  net.advance(1);
  assert.equal(net.now(), finished + FINISHED_TTL_SECONDS);
  net.say(conns[0], { action: 'sync' });
  assert.match(net.last(conns[0], 'error').message, /no longer exists/);
  assert.equal(net.store.deleteExpired(net.now()).length, 1);
  assert.equal(net.store.hasCachedLayout(gameId), false);
});

test('an action on an evicted game gives the same views as one that was never evicted', () => {
  const net = harness(3);
  const a = net.start('a');
  setupStep(net, a.conns);
  const reference: GameState = structuredClone(net.store.getGame(a.gameId, net.now())!);
  for (const name of ['b', 'c', 'd']) net.start(name);
  assert.equal(net.store.hasCachedLayout(a.gameId), false);

  const { seat, action } = nextPlacement(net.view(a.conns[0]));
  applyAction(reference, seat, action, Math.random);
  net.say(a.conns[seat], action);
  assert.equal(net.store.hasCachedLayout(a.gameId), true);

  // Each client's patched view matches both a fresh load and the never-evicted copy.
  const saved = net.store.getGame(a.gameId, net.now())!;
  for (const [i, connection] of a.conns.entries()) {
    assert.deepEqual(net.view(connection), json(viewFor(saved, i)));
    assert.deepEqual(net.view(connection), json(viewFor(reference, i)));
  }
});

test('eviction never causes the layout column to be written again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hexagame-'));
  try {
    const path = join(dir, 'games.db');
    const net = harness(1, path);
    const watcher = new DatabaseSync(path);
    watcher.exec(`
      CREATE TABLE layout_writes (id TEXT);
      CREATE TRIGGER count_layout_writes AFTER UPDATE OF layout ON games
      BEGIN INSERT INTO layout_writes VALUES (NEW.id); END;
    `);
    const writes = () =>
      watcher
        .prepare('SELECT id FROM layout_writes ORDER BY rowid')
        .all()
        .map(row => row.id);

    const a = net.start('a');
    const b = net.start('b');
    assert.equal(net.store.hasCachedLayout(a.gameId), false);
    assert.deepEqual(writes(), [a.gameId, b.gameId]);

    // Each action reloads one game and evicts the other; neither layout is rewritten.
    setupStep(net, a.conns);
    setupStep(net, b.conns);
    setupStep(net, a.conns);
    assert.equal(net.store.hasCachedLayout(b.gameId), false);
    assert.deepEqual(writes(), [a.gameId, b.gameId]);

    // Nor when a game is evicted between its load and its save.
    const loaded = net.store.getGame(a.gameId, net.now())!;
    net.store.getGame(b.gameId, net.now());
    assert.equal(net.store.hasCachedLayout(a.gameId), false);
    net.store.saveGame(loaded, net.now() + IDLE_TTL_SECONDS);
    assert.deepEqual(writes(), [a.gameId, b.gameId]);
    watcher.close();
    net.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
