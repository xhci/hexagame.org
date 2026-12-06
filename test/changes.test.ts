// Saving a move as a change to the game, not as the whole game.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { seededDice } from '../backend/dice.ts';
import { FINISHED_TTL_SECONDS, GameService, IDLE_TTL_SECONDS, REJOIN_GONE } from '../backend/service.ts';
import { CHANGES_KEPT_SECONDS, SqliteStore, WHOLE_SAVE_SECONDS } from '../backend/sqlite-store.ts';
import {
  type Action,
  type GameState,
  type GameView,
  type NumberLayout,
  NUMBER_LAYOUTS,
  OUTPOST_COST,
  PATH_COST,
  PROGRESS_COST,
  RESOURCES,
  TOWN_COST,
  addPlayer,
  applyAction,
  canBuildLink,
  canBuildOutpost,
  cornerOpen,
  hasPiece,
  newGame,
  raidVictims,
  viewFor,
} from '../shared/game.ts';
import { applyPatch } from '../shared/patch.ts';

function withTempDatabase<T>(run: (path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'hexagame-'));
  const done = () => rmSync(dir, { recursive: true, force: true });
  let result: T;
  try {
    result = run(join(dir, 'games.db'));
  } catch (error) {
    done();
    throw error;
  }
  if (result instanceof Promise) return result.finally(done) as T;
  done();
  return result;
}

/** A three-player game with its board, saved once: its row is whole and its layout written. */
function startedGame(store: SqliteStore, id: string, expiresAt: number): GameState {
  const state = newGame(id);
  for (const name of ['Ada', 'Bo', 'Cy']) addPlayer(state, name, `token-${name}`);
  store.insertGame(state, expiresAt);
  applyAction(state, 0, { action: 'start' }, Math.random);
  // The count of moves is there from the start, as it is in a game started through the service.
  state.moves = 0;
  store.saveGame(state, expiresAt);
  return state;
}

/** Saves one more move of the game, as the service would: loaded, changed, saved. */
function move(store: SqliteStore, id: string, expiresAt: number): GameState {
  const game = store.getGame(id, 0)!;
  game.moves = (game.moves ?? 0) + 1;
  game.log.push(`Move ${game.moves}`);
  game.players[game.moves % 3].hand.clay++;
  store.saveGame(game, expiresAt);
  return game;
}

/** What is in the database file, read by a connection of its own. */
function onDisk(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      rows: db
        .prepare('SELECT id, state, expires_at, base FROM games ORDER BY id')
        .all()
        .map(row => ({
          id: row.id as string,
          state: JSON.parse(row.state as string),
          expiresAt: row.expires_at as number,
          base: row.base as number,
        })),
      changes: db
        .prepare('SELECT n, game, change FROM changes ORDER BY n')
        .all()
        .map(row => ({
          n: row.n as number,
          game: row.game as string,
          change: JSON.parse(row.change as string),
        })),
    };
  } finally {
    db.close();
  }
}

/**
 * The games as a process started now would find them, had the one that has
 * the database open been killed this instant: a store over a copy of the
 * files as they are.
 */
function afterAKill<T>(path: string, read: (store: SqliteStore) => T): T {
  return withTempDatabase(copy => {
    for (const suffix of ['', '-wal']) {
      if (existsSync(path + suffix)) copyFileSync(path + suffix, copy + suffix);
    }
    const store = new SqliteStore(copy);
    try {
      return read(store);
    } finally {
      store.close();
    }
  });
}

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));

test("a move in a started game is saved as a change, and the game's row is not written", () => {
  withTempDatabase(path => {
    const store = new SqliteStore(path);
    startedGame(store, 'one', 5000);
    const row = onDisk(path).rows[0];
    assert.equal(onDisk(path).changes.length, 0);

    const first = move(store, 'one', 5001);
    const second = move(store, 'one', 5002);
    const disk = onDisk(path);
    assert.deepEqual(disk.rows[0], row, 'the row is as the whole save left it');
    assert.deepEqual(
      disk.changes.map(change => change.game),
      ['one', 'one'],
    );
    // A change holds what the move changed and no more.
    assert.ok(JSON.stringify(disk.changes[1].change).length < 200);
    assert.deepEqual(applyPatch(applyPatch(row.state, disk.changes[0].change), disk.changes[1].change).log.slice(-2), [
      'Move 1',
      'Move 2',
    ]);

    // Loaded here, and by a process that starts after this one was killed, it is
    // the game that was saved.
    assert.deepEqual(store.getGame('one', 0), json(second));
    assert.notDeepEqual(json(first), json(second));
    assert.deepEqual(
      afterAKill(path, next => next.getGame('one', 0)),
      json(second),
    );
    store.close();
  });
});

test("a game's row is written whole once it is a minute behind, when the game ends, and when nothing but the expiry changed", () => {
  withTempDatabase(path => {
    const store = new SqliteStore(path);
    startedGame(store, 'one', 5000);
    for (let seconds = 1; seconds < WHOLE_SAVE_SECONDS; seconds += 10) move(store, 'one', 5000 + seconds);
    assert.equal(onDisk(path).rows[0].expiresAt, 5000);
    assert.equal(onDisk(path).changes.length, 6);

    const whole = move(store, 'one', 5000 + WHOLE_SAVE_SECONDS);
    let disk = onDisk(path);
    assert.equal(disk.changes.length, 6, 'no change was added');
    assert.equal(disk.rows[0].expiresAt, 5000 + WHOLE_SAVE_SECONDS);
    assert.equal(disk.rows[0].state.moves, whole.moves);
    assert.equal(disk.rows[0].base, 6, 'and the row says the six changes are in it');

    // Nothing changed: there is no change to save, but the game's expiry moved.
    store.saveGame(store.getGame('one', 0)!, 5090);
    assert.equal(onDisk(path).rows[0].expiresAt, 5090);

    // The end of a game brings its expiry nearer, which a row may not be behind on.
    move(store, 'one', 5091);
    const over = store.getGame('one', 0)!;
    over.phase = 'over';
    store.saveGame(over, 5092 - 1000);
    disk = onDisk(path);
    assert.equal(disk.changes.length, 7);
    assert.deepEqual([disk.rows[0].state.phase, disk.rows[0].expiresAt, disk.rows[0].base], ['over', 4092, 7]);
    assert.deepEqual(store.getGame('one', 0), json(over));
    store.close();
  });
});

test('a save that a change would not rebuild exactly is written whole', () => {
  withTempDatabase(path => {
    const store = new SqliteStore(path);
    startedGame(store, 'one', 5000);
    move(store, 'one', 5001);
    assert.equal(onDisk(path).changes.length, 1);

    // A key the game did not have: the saved game has it among its other
    // keys, and a change would add it after them all.
    const game = store.getGame('one', 0)!;
    assert.equal(game.pathways, undefined);
    game.pathways = [1, 0, 0];
    store.saveGame(game, 5002);
    const disk = onDisk(path);
    assert.equal(disk.changes.length, 1);
    assert.deepEqual(disk.rows[0].state.pathways, [1, 0, 0]);
    assert.deepEqual(store.getGame('one', 0), json(game));

    // Once the row has the key, a move is a change again.
    move(store, 'one', 5003);
    assert.equal(onDisk(path).changes.length, 2);
    store.close();
  });
});

test('changes are deleted after two minutes, once a game that went quiet has been written whole', () => {
  withTempDatabase(path => {
    const store = new SqliteStore(path);
    let now = 10_000;
    const expiry = () => now + IDLE_TTL_SECONDS;
    startedGame(store, 'quiet', expiry());
    startedGame(store, 'busy', expiry());
    const quiet = move(store, 'quiet', expiry());
    move(store, 'busy', expiry());
    store.foldChanges(now);

    // The busy game goes on, a move every 5 seconds. The quiet one makes no more.
    let busy!: GameState;
    const wholeRows = () =>
      onDisk(path)
        .rows.filter(row => row.state.moves === store.getGame(row.id, 0)!.moves)
        .map(row => row.id);
    for (let step = 0; step < CHANGES_KEPT_SECONDS / 5 - 1; step++) {
      now += 5;
      move(store, 'busy', expiry());
      store.foldChanges(now);
      assert.equal(onDisk(path).changes[0].n, 1, 'nothing is deleted before it is two minutes old');
    }
    assert.equal(
      onDisk(path).rows.find(row => row.id === 'quiet')!.state.moves ?? 0,
      0,
      "the quiet game's row is still behind it",
    );

    now += 5;
    busy = move(store, 'busy', expiry());
    store.foldChanges(now);
    const disk = onDisk(path);
    assert.ok(disk.changes[0].n > 2, 'the two changes of the first moment are gone');
    assert.equal(
      disk.rows.find(row => row.id === 'quiet')!.state.moves,
      1,
      "and the quiet game's row was brought up to date first",
    );
    assert.equal(
      disk.rows.find(row => row.id === 'quiet')!.expiresAt,
      10_000 + IDLE_TTL_SECONDS,
      'with the expiry of its last move',
    );
    assert.ok(wholeRows().includes('quiet'));

    // The table does not grow: with a move every 5 seconds it holds two minutes
    // of them, give or take.
    for (let step = 0; step < 200; step++) {
      now += 5;
      busy = move(store, 'busy', expiry());
      store.foldChanges(now);
    }
    assert.ok(onDisk(path).changes.length <= CHANGES_KEPT_SECONDS / 5 + 2);
    assert.deepEqual(store.getGame('quiet', 0), json(quiet));
    assert.deepEqual(store.getGame('busy', 0), json(busy));
    assert.deepEqual(
      afterAKill(path, next => [next.getGame('quiet', 0), next.getGame('busy', 0)]),
      [json(quiet), json(busy)],
    );
    store.close();
  });
});

test('closing leaves every row whole, so a release from before changes reads each game as it was left', () => {
  withTempDatabase(path => {
    let store = new SqliteStore(path);
    startedGame(store, 'one', 5000);
    startedGame(store, 'two', 5000);
    move(store, 'one', 5001);
    const one = move(store, 'one', 5002);
    const two = move(store, 'two', 5003);
    assert.equal(onDisk(path).rows[0].state.moves ?? 0, 0);
    store.close();

    // That release reads `state` and `layout` and nothing else.
    const disk = onDisk(path);
    assert.deepEqual(
      disk.rows.map(row => [row.id, row.state.moves, row.expiresAt]),
      [
        ['one', 2, 5002],
        ['two', 1, 5003],
      ],
    );
    assert.deepEqual(disk.rows[0].state.log, one.log);
    // One change is always kept, so that the next process counts on from its number.
    assert.deepEqual(
      disk.changes.map(change => change.n),
      [3],
    );

    store = new SqliteStore(path);
    assert.deepEqual(store.getGame('one', 0), json(one));
    assert.deepEqual(store.getGame('two', 0), json(two));
    // The change that was kept is nobody's, and numbers go on from it.
    move(store, 'two', 5004);
    const again = move(store, 'two', 5005);
    assert.deepEqual(
      onDisk(path).changes.map(change => change.n),
      [3, 4],
    );
    assert.deepEqual(
      afterAKill(path, next => next.getGame('two', 0)),
      json(again),
    );
    store.close();
  });
});

test('changes are left out of a game that a release from before changes has saved since', () => {
  withTempDatabase(path => {
    let store = new SqliteStore(path);
    startedGame(store, 'theirs', 5000);
    startedGame(store, 'ours', 5000);
    move(store, 'theirs', 5001);
    move(store, 'theirs', 5002);
    const ours = move(store, 'ours', 5003);
    // Killed: the store is never closed, and the changes are still in the table.
    assert.equal(onDisk(path).changes.length, 3);

    // The older release starts, sees the game as its row has it, and saves a move of its own.
    const older = new DatabaseSync(path);
    const state = JSON.parse(older.prepare('SELECT state FROM games WHERE id = ?').get('theirs')!.state as string);
    assert.equal(state.moves ?? 0, 0);
    state.moves = 1;
    state.log.push('A move the older release saved');
    older.prepare('UPDATE games SET state = ?, expires_at = ? WHERE id = ?').run(JSON.stringify(state), 6000, 'theirs');
    older.close();

    // This release again. The two changes were made to a game that no longer exists.
    const errors: unknown[][] = [];
    const error = console.error;
    console.error = (...args) => void errors.push(args);
    try {
      store = new SqliteStore(path);
    } finally {
      console.error = error;
    }
    assert.equal(errors.length, 1);
    assert.match(String(errors[0][0]), /Game theirs: saved changes left out \(2\)/);
    const theirs = store.getGame('theirs', 0)!;
    assert.equal(theirs.moves, 1);
    assert.equal(theirs.log.at(-1), 'A move the older release saved');
    // The game the older release never touched has its move.
    assert.deepEqual(store.getGame('ours', 0), json(ours));
    store.close();
    // And they stay left out.
    store = new SqliteStore(path);
    assert.equal(store.getGame('theirs', 0)!.moves, 1);
    store.close();
  });
});

test('a database from before changes is opened as it is, and its games are saved whole at first', () => {
  withTempDatabase(path => {
    // The table as it was, with a started game in it.
    const maker = new SqliteStore(join(path, '..', 'maker.db'));
    const made = startedGame(maker, 'old', 5000);
    maker.close();
    const from = new DatabaseSync(join(path, '..', 'maker.db'));
    const row = from.prepare('SELECT state, layout FROM games').get()!;
    from.close();
    const before = new DatabaseSync(path);
    before.exec(`
      PRAGMA auto_vacuum = INCREMENTAL;
      PRAGMA journal_mode = WAL;
      CREATE TABLE games (id TEXT PRIMARY KEY, state TEXT NOT NULL, expires_at INTEGER NOT NULL, layout TEXT) STRICT;
      CREATE INDEX games_expires_at ON games (expires_at);
    `);
    before
      .prepare('INSERT INTO games (id, state, expires_at, layout) VALUES (?, ?, ?, ?)')
      .run('old', row.state, 5000, row.layout);
    before.close();

    const store = new SqliteStore(path);
    assert.deepEqual(store.getGame('old', 0), json(made));
    const first = move(store, 'old', 5001);
    assert.equal(onDisk(path).changes.length, 0, 'the first save of a game this process has not written is whole');
    assert.equal(onDisk(path).rows[0].state.moves, 1);
    const second = move(store, 'old', 5002);
    assert.equal(onDisk(path).changes.length, 1);
    assert.notDeepEqual(json(first), json(second));
    assert.deepEqual(
      afterAKill(path, next => next.getGame('old', 0)),
      json(second),
    );
    store.close();
  });
});

test("no game is refused or deleted because its row's expiry is behind", () => {
  withTempDatabase(path => {
    const store = new SqliteStore(path);
    startedGame(store, 'one', 1000 + IDLE_TTL_SECONDS);
    const last = move(store, 'one', 1030 + IDLE_TTL_SECONDS);
    assert.equal(onDisk(path).rows[0].expiresAt, 1000 + IDLE_TTL_SECONDS);

    // The row's expiry has passed and the game's has not. Nothing has folded the change in.
    const now = 1010 + IDLE_TTL_SECONDS;
    assert.deepEqual(store.getGame('one', now), json(last));
    assert.deepEqual(store.deleteExpired(now), []);
    assert.equal(onDisk(path).rows[0].expiresAt, 1030 + IDLE_TTL_SECONDS);
    assert.deepEqual(store.getGame('one', now), json(last));

    assert.equal(store.getGame('one', 1030 + IDLE_TTL_SECONDS), null);
    assert.deepEqual(store.deleteExpired(1030 + IDLE_TTL_SECONDS), ['one']);
    store.close();
  });
});

test('a game made with the ID of a deleted one takes none of its changes', () => {
  withTempDatabase(path => {
    let store = new SqliteStore(path);
    startedGame(store, 'again', 100);
    move(store, 'again', 101);
    move(store, 'again', 102);
    assert.deepEqual(store.deleteExpired(102), ['again']);
    assert.equal(onDisk(path).changes.length, 2, 'its changes are still in the table');

    const second = startedGame(store, 'again', 5000);
    assert.deepEqual(store.getGame('again', 0), json(second));
    assert.deepEqual(
      afterAKill(path, next => next.getGame('again', 0)),
      json(second),
    );
    const moved = move(store, 'again', 5001);
    // Killed and started again, with the old game's changes still there.
    store = new SqliteStore(path);
    assert.deepEqual(store.getGame('again', 0), json(moved));
    store.close();
  });
});

test('with room for one game in memory, games with changes outstanding are still held and saved right', () => {
  withTempDatabase(path => {
    const store = new SqliteStore(path, 1);
    const games = ['a', 'b', 'c'];
    for (const id of games) startedGame(store, id, 5000);
    const last = new Map<string, GameState>();
    // Two moves of each game in turn. The first is of a game that was dropped,
    // and is whole. From the second on the game has a change outstanding, and
    // is held however little room there is.
    for (let step = 1; step <= 30; step++) {
      for (const id of games) {
        move(store, id, 5000 + step);
        last.set(id, move(store, id, 5000 + step));
        assert.equal(store.hasCachedLayout(id), true);
      }
      assert.deepEqual(
        games.map(id => store.hasCachedLayout(id)),
        [false, false, true],
      );
    }
    assert.ok(onDisk(path).changes.length > 150, `${onDisk(path).changes.length} changes`);
    for (const id of games) assert.deepEqual(store.getGame(id, 0), json(last.get(id)));
    assert.deepEqual(
      afterAKill(path, next => games.map(id => next.getGame(id, 0))),
      games.map(id => json(last.get(id))),
    );
    store.close();
  });
});

test('a process killed while it saves loses no move it had reported', async () => {
  await withTempDatabase(async path => {
    const child = spawn(
      process.execPath,
      [new URL('./fixtures/save-until-killed.ts', import.meta.url).pathname, path],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let reported = 0;
    let text = '';
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', () => resolve());
      child.stdout.on('data', (chunk: Buffer) => {
        text += chunk;
        const lines = text.split('\n');
        text = lines.pop()!;
        if (lines.length) reported = Number(lines.at(-1));
        // No warning: in the middle of whatever it is doing.
        if (reported >= 500) child.kill('SIGKILL');
      });
    });
    assert.equal(child.signalCode, 'SIGKILL');
    assert.ok(reported >= 500);
    assert.ok(onDisk(path).changes.length > 1, 'it was saving changes when it died');

    const store = new SqliteStore(path);
    const game = store.getGame('killed', 0)!;
    // It may have saved a move it had no time to report. Never the other way round.
    assert.ok(game.moves! >= reported, `${game.moves} moves found, ${reported} reported`);
    assert.equal(game.log.at(-1), `Move ${game.moves}`);
    assert.equal(game.log.at(-2), `Move ${game.moves! - 1}`);
    store.close();
  });
});

test('a player who re-joins is sent the whole game: by token, by rejoin link, and by a process started after a kill', () => {
  withTempDatabase(path => {
    let now = 1000;
    /** A service over the store, with what each connection holds and was last sent. */
    const network = (store: SqliteStore) => {
      const views = new Map<string, GameView>();
      const last = new Map<string, any>();
      const service = new GameService(store, (connection, payload) => {
        const message = json(payload as any);
        last.set(`${connection} ${message.type}`, message);
        if (message.type === 'state') views.set(connection, message.state);
        if (message.type === 'update' && message.changes) {
          views.set(connection, applyPatch(views.get(connection)!, message.changes));
        }
      });
      return {
        service,
        views,
        last,
        say: (connection: string, message: object) => service.handleMessage(connection, JSON.stringify(message), now),
      };
    };
    let store = new SqliteStore(path);
    let net = network(store);
    net.say('a', { action: 'create', name: 'Ada' });
    const { gameId, token: tokenA } = net.last.get('a joined');
    net.say('b', { action: 'join', gameId, name: 'Bo' });
    const tokenB = net.last.get('b joined').token;
    net.say('c', { action: 'join', gameId, name: 'Cy' });
    net.say('a', { action: 'start' });
    // Three setup turns, so the game has moves that are changes and not yet in its row.
    for (let turn = 0; turn < 3; turn++) {
      const view = net.views.get('a')!;
      const seat = ['a', 'b', 'c'][view.active!];
      const corner = view.corners.findIndex((_, i) => cornerOpen(view as unknown as GameState, i));
      net.say(seat, { action: 'place', corner });
      net.say(seat, { action: 'link', link: view.links.findIndex(link => link.a === corner || link.b === corner) });
      net.say(seat, { action: 'end' });
      now += 3;
    }
    /** What the saved game gives the player in `seat`: the whole view a `state` message carries. */
    const whole = (seat: number) => json(viewFor(store.getGame(gameId, now)!, seat));
    const row = onDisk(path).rows[0];
    let changes = onDisk(path).changes.length;
    assert.ok(changes > 3);

    // Bo's connection drops, and Bo comes back with the seat's token.
    net.service.handleDisconnect('b', now);
    now += 2;
    net.say('b2', { action: 'join', gameId, token: tokenB });
    assert.deepEqual(net.last.get('b2 state').state, whole(1), 'the one who re-joins is sent all of it');
    assert.equal(net.last.get('b2 update'), undefined);
    assert.deepEqual(net.views.get('a'), whole(0), 'and the others only that Bo is back');
    assert.equal(net.views.get('a')!.players[1].connected, true);
    // The leave and the re-join were each saved as a change. The row was not written.
    assert.equal(onDisk(path).changes.length, changes + 2);
    assert.deepEqual(onDisk(path).rows[0], row);
    changes += 2;

    // Cy leaves, and Cy's rejoin link is opened in another browser.
    net.service.handleDisconnect('c', now);
    now += 2;
    const link = net.views.get('a')!.players[2].rejoin;
    net.say('c2', { action: 'join', gameId, rejoin: link });
    const tokenC = net.last.get('c2 joined').token;
    assert.deepEqual(net.last.get('c2 state').state, whole(2));
    net.say('c3', { action: 'join', gameId, rejoin: link });
    assert.equal(net.last.get('c3 error').message, REJOIN_GONE);
    assert.equal(onDisk(path).changes.length, changes + 2);

    // The process is killed: the store is never closed. A new one starts, and everyone comes back.
    const left = store.getGame(gameId, now)!;
    assert.ok(onDisk(path).rows[0].state.moves < left.moves!, 'the row was behind the game when it died');
    now += 5;
    store = new SqliteStore(path);
    net = network(store);
    for (const [seat, token] of [tokenA, tokenB, tokenC].entries()) {
      const connection = `back${seat}`;
      net.say(connection, { action: 'join', gameId, token });
      assert.equal(net.last.get(`${connection} state`).state.moves, left.moves);
      assert.equal(net.last.get(`${connection} state`).state.you, seat);
    }
    for (const seat of [0, 1, 2]) assert.deepEqual(net.views.get(`back${seat}`), whole(seat));
    // The game is as it was left, but for who is connected and the rejoin codes that go with that.
    const seats = (game: GameState) => game.players.map(({ conn, rejoin, ...rest }) => rest);
    const found = store.getGame(gameId, now)!;
    assert.deepEqual({ ...found, players: seats(found) }, json({ ...left, players: seats(left) }));
    // A link from before the kill is as dead as it was.
    net.say('late', { action: 'join', gameId, rejoin: link });
    assert.equal(net.last.get('late error').message, REJOIN_GONE);
    store.close();
  });
});

// ------------------------------------------------- a whole game of bots ---

/**
 * The games the bots play follow from this number. Every run plays the same
 * games unless BOT_GAMES_SEED gives another, and the test's name says which,
 * so a failure can be played again.
 */
const BOT_GAMES_SEED = process.env.BOT_GAMES_SEED || '20261203';

/** The seed as a number. A wrong one fails the tests that play, not every test in this file. */
function botGamesSeed(): number {
  const seed = Number(BOT_GAMES_SEED);
  if (!Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32) {
    throw new Error(`BOT_GAMES_SEED must be a whole number from 0 to ${2 ** 32 - 1}, not "${BOT_GAMES_SEED}".`);
  }
  return seed;
}

/**
 * How the bot games lay out their production numbers: standard, unless
 * BOT_GAMES_NUMBERS says random. `npm run fuzz -- --numbers random` sets it.
 */
const BOT_GAMES_NUMBERS = process.env.BOT_GAMES_NUMBERS || 'standard';

/** The layout, checked. A wrong one fails the tests that play, not every test in this file. */
function botGamesNumbers(): NumberLayout {
  if (!(NUMBER_LAYOUTS as readonly string[]).includes(BOT_GAMES_NUMBERS)) {
    throw new Error(`BOT_GAMES_NUMBERS must be ${NUMBER_LAYOUTS.join(' or ')}, not "${BOT_GAMES_NUMBERS}".`);
  }
  return BOT_GAMES_NUMBERS as NumberLayout;
}

/**
 * A legal move for the player whose view this is, chosen at random among the
 * kinds of move open to them, or null.
 */
function chooseMove(v: GameView, random: () => number): Action | null {
  const me = v.you;
  const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
  const has = (cost: Partial<Record<(typeof RESOURCES)[number], number>>) =>
    RESOURCES.every(r => v.hand[r] >= (cost[r] ?? 0));
  const indexes = <T>(items: T[], keep: (item: T, i: number) => boolean) =>
    items.map((item, i) => (keep(item, i) ? i : -1)).filter(i => i >= 0);
  if (v.phase === 'setup') {
    if (v.active !== me) return null;
    if (v.setupCorner === null) {
      return {
        action: 'place',
        corner: pick(indexes(v.corners, (_, i) => cornerOpen(v as unknown as GameState, i))),
      };
    }
    if (typeof v.setupLink === 'number') return { action: 'end' };
    return {
      action: 'link',
      link: pick(indexes(v.links, l => l.owner === null && (l.a === v.setupCorner || l.b === v.setupCorner))),
    };
  }
  if (v.phase !== 'play') return null;
  if (v.discards[me]) {
    const resources: Record<string, number> = {};
    const hand = { ...v.hand };
    for (let i = 0; i < v.discards[me]; i++) {
      const r = RESOURCES.reduce((a, b) => (hand[b] > hand[a] ? b : a));
      hand[r]--;
      resources[r] = (resources[r] ?? 0) + 1;
    }
    return { action: 'discard', resources };
  }
  if (v.active !== me) return null;
  const state = v as unknown as GameState;
  const links = () => indexes(v.links, (_, i) => canBuildLink(state, i, me));
  if (v.freePaths) return { action: 'link', link: pick(links()) };
  if (v.mustRaid) {
    if (v.discards.some(Boolean)) return null;
    const tile = pick(indexes(v.tiles, (_, i) => i !== v.raider));
    const victims = raidVictims(state, tile, me);
    return victims.length ? { action: 'raider', tile, victim: pick(victims) } : { action: 'raider', tile };
  }
  if (!v.rolled) return { action: 'roll' };
  // Only a move the rules allow: a refused one saves nothing, and is asked again and again.
  if (has(TOWN_COST) && hasPiece(state, me, 'town')) {
    const own = indexes(v.corners, c => c.owner === me && !c.town);
    if (own.length) return { action: 'upgrade', corner: pick(own) };
  }
  if (has(OUTPOST_COST) && hasPiece(state, me, 'outpost')) {
    const spots = indexes(v.corners, (_, i) => canBuildOutpost(state, i, me));
    if (spots.length) return { action: 'build', corner: pick(spots) };
  }
  if (has(PATH_COST) && hasPiece(state, me, 'path')) {
    const spots = links();
    if (spots.length) return { action: 'link', link: pick(spots) };
  }
  if (has(PROGRESS_COST) && v.deckCount) return { action: 'buyProgress' };
  // Now and then something that leaves an offer on the table, for the clock to withdraw.
  const give = RESOURCES.find(r => v.hand[r] > 0);
  if (give && random() < 0.15) {
    return { action: 'offer', give: { [give]: 1 }, want: { [RESOURCES.find(r => r !== give)!]: 1 } };
  }
  return { action: 'end' };
}

// With room for every game in memory, and for two of the three, so that games
// are dropped and read back.
for (const room of [2000, 2]) {
  test(`through whole games of bots, every save loads back as it was saved, here and after a kill (room for ${room} games, BOT_GAMES_SEED=${BOT_GAMES_SEED} BOT_GAMES_NUMBERS=${BOT_GAMES_NUMBERS})`, () => {
    withTempDatabase(path => {
      // The bots' choices and the game's dice both follow from the seed, each from its own,
      // so that the dice don't draw the same numbers as the bots.
      const seed = botGamesSeed() + room;
      const numbers = botGamesNumbers();
      const random = seededDice(seed);
      const dice = seededDice(seed ^ 0x9e3779b9);
      const store = new SqliteStore(path, room);
      const views = new Map<string, { seq: number; view: GameView }>();
      /** What the server refused in answer to the message being handled. */
      let refused: string[] = [];
      let ms = 1_000_000_000;
      const now = () => Math.floor(ms / 1000);
      const service = new GameService(
        store,
        (connection, payload) => {
          const message = json(payload as any);
          if (message.type === 'error') refused.push(`${connection}: ${message.message}`);
          if (message.type === 'state') views.set(connection, { seq: message.seq, view: message.state });
          if (message.type === 'update') {
            const held = views.get(connection)!;
            assert.equal(message.seq, held.seq + 1);
            views.set(connection, {
              seq: message.seq,
              view: message.changes ? applyPatch(held.view, message.changes) : held.view,
            });
          }
        },
        {},
        () => ms,
        dice,
      );
      /**
       * Hands the server a bot's message. The bots send only what the rules
       * allow, so a refusal is an error: the rules and the server disagree, or
       * the server threw a GameError it should not have.
       */
      const say = (connection: string, message: object) => {
        refused = [];
        service.handleMessage(connection, JSON.stringify(message), now());
        assert.deepEqual(refused, [], `the server refused ${JSON.stringify(message)}`);
      };

      const games = ['a', 'b', 'c'].map(name => {
        const seats = [0, 1, 2, 3].map(seat => `${name}${seat}`);
        say(seats[0], { action: 'create', name: 'Ada' });
        const gameId = views.get(seats[0])!.view.id;
        for (const [i, seat] of seats.entries()) {
          if (i) say(seat, { action: 'join', gameId, name: `Bot ${i}` });
        }
        if (numbers !== 'standard') say(seats[0], { action: 'numbers', numbers });
        say(seats[0], { action: 'start' });
        assert.equal(views.get(seats[0])!.view.numbers, numbers);
        return { gameId, seats };
      });

      /**
       * When each finished game was last saved: it is refused 15 minutes later,
       * and the sweep deletes it.
       */
      const finished = new Map<string, number>();
      /**
       * Every player's view is what the saved game gives: of the game just
       * acted in, or of them all, and then a process started after a kill
       * would load the same games too.
       */
      const check = (all: boolean, acted?: string) => {
        const live = games.filter(
          ({ gameId }) => !finished.has(gameId) || now() < finished.get(gameId)! + FINISHED_TTL_SECONDS,
        );
        for (const { gameId, seats } of live) {
          if (!all && gameId !== acted) continue;
          const saved = store.getGame(gameId, now())!;
          for (const [i, seat] of seats.entries()) {
            if (views.has(seat)) assert.deepEqual(views.get(seat)!.view, json(viewFor(saved, i)));
          }
        }
        for (const { gameId } of games) {
          if (!live.some(game => game.gameId === gameId)) assert.equal(store.getGame(gameId, now()), null);
        }
        if (!all) return;
        const here = games.map(({ gameId }) => store.getGame(gameId, now()));
        assert.deepEqual(
          afterAKill(path, next => games.map(({ gameId }) => next.getGame(gameId, now()))),
          here,
        );
      };

      let sent = 0;
      let over = 0;
      for (let step = 0; step < 6000 && over < games.length; step++) {
        // A move every 3 seconds or so in each game: a row is written whole every 20 moves or so.
        ms += 250;
        const { gameId, seats } = games[step % games.length];
        const seat = Math.floor(random() * seats.length);
        const connection = seats[seat];
        if (finished.has(gameId)) continue;
        if (random() < 0.01) {
          // A player leaves and comes back on a new connection, which saves the
          // game twice without a move.
          const { token } = store.getGame(gameId, now())!.players[seat];
          service.handleDisconnect(connection, now());
          views.delete(connection);
          seats[seat] = `${connection}+`;
          say(seats[seat], { action: 'join', gameId, token });
        } else {
          const action = chooseMove(views.get(connection)!.view, random);
          if (!action) continue;
          say(connection, action);
          sent++;
          if (views.get(connection)!.view.phase === 'over') {
            finished.set(gameId, now());
            over++;
          }
        }
        service.expireOffers(now());
        if (step % 7 === 0) store.foldChanges(now());
        if (step % 60 === 0) service.gamesDeleted(store.deleteExpired(now()));
        check(step % 150 === 0, gameId);
      }
      check(true);
      // The newest change is never deleted, so its number is how many there have been.
      const changesSaved = onDisk(path).changes.at(-1)!.n;
      assert.ok(sent > 1000, `${sent} moves`);
      if (room > games.length) {
        assert.ok(changesSaved > sent * 0.8, `${changesSaved} of ${sent} moves were saved as changes`);
      }
      assert.ok(onDisk(path).changes.length < 400, 'and the old ones were deleted');

      // Closed, every row is whole: what an older release would read is each game as it was left.
      const left = new Map(games.map(({ gameId }) => [gameId, store.getGame(gameId, now())]));
      store.close();
      const closed = onDisk(path);
      assert.equal(closed.changes.length, 1);
      for (const row of closed.rows) {
        const game = left.get(row.id);
        if (!game) continue;
        assert.equal(row.state.moves, game.moves);
        assert.deepEqual(row.state.log, game.log);
        assert.deepEqual(row.state.players, json(game.players));
      }
    });
  });
}
