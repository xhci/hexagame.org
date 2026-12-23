import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { holdsGames, SqliteStore } from '../backend/sqlite-store.ts';
import { addPlayer, applyAction, cloneGame, type GameState, newGame } from '../shared/game.ts';

test('persists only the last 100 history entries, including legacy history', () => {
  const store = new SqliteStore(':memory:');
  const state = newGame('history');
  state.log = Array.from({ length: 200 }, (_, i) => `Event ${i}`);
  state.logRecipients = { 99: 0, 100: 1, 199: 2 };
  assert.equal(store.insertGame(state, 1000), true);
  const saved = store.getGame('history', 0)!;
  assert.equal(saved.log.length, 100);
  assert.equal(saved.log[0], 'Event 100');
  assert.equal(saved.log[99], 'Event 199');
  assert.deepEqual(saved.logRecipients, { 0: 1, 99: 2 });
});

test('a new database is readable only by its own user, and one already there keeps its permissions', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hexagame-'));
  const mode = (...path: string[]) => (statSync(join(directory, ...path)).mode & 0o777).toString(8);
  try {
    const store = new SqliteStore(join(directory, 'data', 'games.db'));
    store.insertGame(newGame('game'), 1000);
    assert.deepEqual(
      ['.', 'games.db', 'games.db-wal', 'games.db-shm'].map(name => mode('data', name)),
      ['700', '600', '600', '600'],
    );
    store.close();

    chmodSync(join(directory, 'data', 'games.db'), 0o640);
    const again = new SqliteStore(join(directory, 'data', 'games.db'));
    assert.ok(again.getGame('game', 0), 'with the games it had');
    assert.equal(mode('data', 'games.db'), '640');
    again.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an existing game is never overwritten by an insert', () => {
  const store = new SqliteStore(':memory:');
  const first = newGame('same');
  addPlayer(first, 'Ada', 'token');
  assert.equal(store.insertGame(first, 1000), true);
  assert.equal(store.insertGame(newGame('same'), 1000), false);
  assert.equal(store.getGame('same', 0)!.players.length, 1);
});

test('expired games are refused on read and removed by the sweep', () => {
  const store = new SqliteStore(':memory:');
  store.insertGame(newGame('old'), 100);
  store.insertGame(newGame('new'), 200);
  assert.ok(store.getGame('old', 99));
  assert.equal(store.getGame('old', 100), null);
  assert.equal(store.deleteExpired(150).length, 1);
  assert.ok(store.getGame('new', 150));
  assert.equal(store.getGame('old', 0), null);
});

test('a database file can be asked whether it holds a game still in play, while a server has it open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hexagame-'));
  try {
    const path = join(dir, 'games.db');
    assert.equal(holdsGames(path, 0), false, 'no file, no games');
    const store = new SqliteStore(path);
    assert.equal(holdsGames(path, 0), false, 'a file with no game in it');
    store.insertGame(newGame('one'), 200);
    // Asked from outside while the store is open, as the deploy asks of a running process.
    assert.equal(holdsGames(path, 199), true);
    assert.equal(holdsGames(path, 200), false, 'a game that has expired is not held, swept or not');
    store.close();
    assert.equal(holdsGames(path, 199), true, 'and after the server has stopped');
    // A file that is not a database cannot be read. The process is kept, not stopped.
    const other = join(dir, 'other.db');
    writeFileSync(other, 'not a database, and long enough to be read as one: '.repeat(40));
    assert.equal(holdsGames(other, 0), true);
    // Asking changes nothing: the file is opened to read only.
    const before = readFileSync(path);
    holdsGames(path, 0);
    assert.deepEqual(readFileSync(path), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('games survive a restart as they were saved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hexagame-'));
  try {
    const path = join(dir, 'nested', 'games.db');
    let store = new SqliteStore(path);
    const state = newGame('kept');
    addPlayer(state, 'Ada', 'token-a');
    addPlayer(state, 'Bo', 'token-b');
    state.players[0].conn = 'connection-from-the-old-process';
    store.insertGame(state, 1000);
    store.close();

    store = new SqliteStore(path);
    const loaded = store.getGame('kept', 0)!;
    assert.deepEqual(
      loaded.players.map(p => p.name),
      ['Ada', 'Bo'],
    );
    // The service, not the store, decides that an old connection is gone.
    assert.deepEqual(
      loaded.players.map(p => p.conn),
      ['connection-from-the-old-process', null],
    );
    assert.equal(loaded.players[0].token, 'token-a');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A three-player game with a board, one outpost, one town and one link. */
function startedGame(id: string): GameState {
  const state = newGame(id);
  for (const name of ['Ada', 'Bo', 'Cy']) addPlayer(state, name, `token-${name}`);
  applyAction(state, 0, { action: 'start' }, Math.random);
  state.corners[3].owner = 1;
  state.corners[7].owner = 2;
  state.corners[7].town = true;
  state.links[5].owner = 1;
  return state;
}

function withTempDatabase(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'hexagame-'));
  try {
    run(join(dir, 'games.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a started game is saved without its layout and loads back the same', () => {
  withTempDatabase(path => {
    let store = new SqliteStore(path);
    store.insertGame(newGame('split'), 1000);
    const state = startedGame('split');
    const expected = structuredClone(state);
    store.saveGame(state, 1000);
    assert.deepEqual(store.getGame('split', 0), expected);

    // Later saves change only what was built.
    const next = store.getGame('split', 0)!;
    next.corners[3].town = true;
    next.links[9].owner = 0;
    store.saveGame(next, 1000);
    expected.corners[3].town = true;
    expected.links[9].owner = 0;
    assert.deepEqual(store.getGame('split', 0), expected);
    store.close();

    const db = new DatabaseSync(path);
    const row = db.prepare('SELECT state, layout FROM games').get()!;
    db.close();
    assert.ok(!('tiles' in JSON.parse(row.state as string)));
    assert.deepEqual(JSON.parse(row.layout as string).tiles, expected.tiles);

    // A new process has to read the layout back from the database.
    store = new SqliteStore(path);
    assert.deepEqual(store.getGame('split', 0), expected);
    store.close();
  });
});

test('copies of a loaded game share its layout, which cannot be changed', () => {
  const store = new SqliteStore(':memory:');
  store.insertGame(newGame('shared'), 1000);
  store.saveGame(startedGame('shared'), 1000);
  const first = store.getGame('shared', 0)!;
  const second = store.getGame('shared', 0)!;
  assert.equal(first.tiles, second.tiles);
  assert.throws(() => {
    first.tiles[0].die = 12;
  }, TypeError);
  assert.throws(() => {
    first.corners[0].tiles.push(1);
  }, TypeError);

  // What is built on the layout belongs to each copy.
  first.corners[0].owner = 0;
  assert.equal(second.corners[0].owner, null);
  const copy = cloneGame(first);
  copy.corners[0].owner = 2;
  copy.players[0].hand.clay = 9;
  assert.equal(first.corners[0].owner, 0);
  assert.equal(first.players[0].hand.clay, 0);
  assert.equal(copy.tiles, first.tiles);
  assert.deepEqual(copy, { ...first, corners: copy.corners, players: copy.players });
});

test('space left by deleted games is given back, a limited amount at a time', () => {
  withTempDatabase(path => {
    const store = new SqliteStore(path);
    for (let i = 0; i < 300; i++) {
      store.insertGame(newGame(`old-${i}`), 100);
      store.saveGame(startedGame(`old-${i}`), 100);
    }
    store.insertGame(newGame('kept'), 1000);
    store.reclaimSpace(0);
    const full = statSync(path).size;
    assert.equal(store.deleteExpired(100).length, 300);

    const first = store.reclaimSpace(10);
    assert.equal(first, 10);
    const rest = store.reclaimSpace(1_000_000);
    assert.ok(rest > 100);
    assert.equal(store.reclaimSpace(1_000_000), 0);
    assert.ok(statSync(path).size < full / 4);
    assert.equal(statSync(`${path}-wal`).size, 0);
    assert.ok(store.getGame('kept', 0));
    store.close();
  });
});

test('the sweep forgets the layouts of the games it deletes', () => {
  const store = new SqliteStore(':memory:');
  store.insertGame(newGame('reused'), 100);
  const first = startedGame('reused');
  store.saveGame(first, 100);
  assert.equal(store.deleteExpired(100).length, 1);

  store.insertGame(newGame('reused'), 1000);
  const second = startedGame('reused');
  store.saveGame(second, 1000);
  assert.deepEqual(store.getGame('reused', 0), structuredClone(second));
});

/**
 * Rows as two earlier releases saved them (test/fixtures, made by those releases'
 * own code; `written_by` says which). Each has a free Path owed and a Path
 * built this turn. The chain era also has its old card names and a log line that
 * says "Special Card".
 */
for (const { file, holder } of [
  { file: 'saved-game-chains.json', holder: 'chainHolder' },
  { file: 'saved-game-paths.json', holder: 'pathHolder' },
]) {
  test(`a game saved by an earlier release (${file}) loads with the current names`, () => {
    withTempDatabase(path => {
      let store = new SqliteStore(path);
      store.insertGame(newGame('lobby'), 1000);
      const lobby = structuredClone(store.getGame('lobby', 0));
      store.close();

      const row = JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8')) as {
        state: string;
        layout: string;
      };
      assert.match(row.state, new RegExp(`"${holder}"`));
      assert.match(row.state, /"freeConnections"/);
      const db = new DatabaseSync(path);
      const id = (JSON.parse(row.state) as { id: string }).id;
      db.prepare('INSERT INTO games (id, state, expires_at, layout) VALUES (?, ?, ?, ?)').run(
        id,
        row.state,
        2000,
        row.layout,
      );
      db.close();

      store = new SqliteStore(path);
      const game = store.getGame(id, 1000)!;
      assert.equal(game.freePaths, 1);
      assert.deepEqual(game.pathways, [1, 1, 1]);
      assert.equal(game.pathwayHolder, null);
      assert.deepEqual(game.builds, [{ kind: 'path', index: 0, paid: false }]);
      assert.deepEqual(game.beforeBuilds, { pathwayHolder: null, freePaths: 2 });
      assert.deepEqual(game.deck, ['cavalry', 'freePaths', 'achievement']);
      assert.deepEqual(
        game.players[0].progressCards.map(c => c.kind),
        ['cavalry', 'freePaths', 'achievement'],
      );
      assert.equal(game.players[0].cavalry, 3);
      // The log is part of the saved game, so its lines take the current words too.
      assert.ok(game.log.includes('Ada built a Path.'));
      assert.equal(
        game.log.some(line => /Connection|Special/.test(line)),
        false,
      );
      assert.deepEqual(store.getGame('lobby', 0), lobby);

      // Saved again, it is written with the current names only.
      store.saveGame(game, 1000);
      store.close();
      const after = new DatabaseSync(path);
      const saved = after.prepare('SELECT state FROM games WHERE id = ?').get(id)!.state as string;
      after.close();
      assert.doesNotMatch(
        saved,
        /chain|patrol|specials|freeConnections|connection|Connection|Special|pathHolder|"paths"/,
      );
      assert.match(saved, /"pathwayHolder":null/);
    });
  });
}
