// SQLite storage for games, using Node's built-in driver.
//
// The server is a single process and node:sqlite is synchronous, so every
// read-modify-write in the service runs to completion without interleaving:
// no optimistic locking or retries are needed. For speed the database runs in
// WAL mode with synchronous=NORMAL (commits append to the log without an
// fsync each; a power cut can lose the last moments of play but cannot
// corrupt the file) and every query is a statement prepared once at startup.
//
// Once a game starts, about half of its state never changes again: the tiles,
// the trading posts, where each corner is and which corners each link joins.
// That part (the "layout") is written once to its own column and kept parsed
// in memory.
//
// A move changes little of the rest, and writing a game's row is the
// expensive write: the row is bigger than a database page, so SQLite rewrites
// about seven pages for it. So most saves of a started game write only what
// changed: one small row added to the end of the `changes` table. The game's
// row is written whole only now and then, and it says which changes it
// already holds (`base`). The game as saved is its row with the later changes
// applied in order.
//
//   - A save is whole when the game's row is WHOLE_SAVE_SECONDS behind, when
//     the game is in the lobby or over, the first time this process saves the
//     game, and whenever a change would not rebuild the saved game exactly.
//   - `foldChanges`, called every few seconds, writes whole the games that
//     went quiet with changes outstanding, and deletes changes older than
//     CHANGES_KEPT_SECONDS. So the table stays a few minutes long.
//   - Starting up and closing both leave every game's row whole.
//
// Every save, of either kind, is committed before `saveGame` returns, as
// before: killing the process loses no move.
//
// The saved form of each recently used game is kept in memory as JSON, with
// its layout, so a load reads nothing from the database. It is a cache, not
// the source of truth, with one exception: a game with changes not yet in its
// row is held (`unfolded`) until they are, however many games are cached.
// The cache holds at most `maxLayouts` games, and when it is full the least
// recently used one is dropped. A game is also dropped as soon as it
// finishes, and when the sweep deletes its row. A dropped game is read back
// from the database the next time it is loaded.

import { hash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { LRUCache } from 'lru-cache';
import {
  trimGameHistory,
  type Corner,
  type GameState,
  type Link,
  type Tile,
  type TradingPost,
} from '../shared/game.ts';
import { applyPatch, diff, type Patch } from '../shared/patch.ts';
import { DATABASE_BUSY_TIMEOUT_MS, MAX_CACHED_LAYOUTS } from './limits.ts';
import type { Store } from './service.ts';

/**
 * Whether the database file at `path` holds a game that has not expired at
 * `now` (epoch seconds). It only reads, and may be asked while a server has
 * the file open. A file that is not there, or has no games table yet, holds
 * none. One that cannot be read is taken to hold some: the question is asked
 * to decide whether a process may be stopped, and the safe mistake is to
 * keep it.
 */
export function holdsGames(path: string, now: number): boolean {
  if (!existsSync(path)) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${DATABASE_BUSY_TIMEOUT_MS}`);
    return db.prepare('SELECT 1 FROM games WHERE expires_at > ? LIMIT 1').get(now) !== undefined;
  } catch (error) {
    return !/no such table/.test((error as Error).message);
  } finally {
    db?.close();
  }
}

/**
 * A started game's row is written whole once it is this many seconds behind
 * the game. Until then a save adds a change. Longer means fewer of the big
 * writes, and more changes to apply if the process is killed. It is also how
 * far `expires_at` in a row can be behind the game's real expiry, for the two
 * minutes until `foldChanges` brings the row up to date.
 */
export const WHOLE_SAVE_SECONDS = 60;
/**
 * `foldChanges` deletes changes older than this. Longer than
 * WHOLE_SAVE_SECONDS, so a game in play has written its row whole by itself
 * before its changes are due, and only games that went quiet are left to fold.
 */
export const CHANGES_KEPT_SECONDS = 120;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS games (
    id         TEXT PRIMARY KEY,
    state      TEXT NOT NULL,     -- the GameState as JSON, without the layout once there is one
    expires_at INTEGER NOT NULL,  -- epoch seconds
    layout     TEXT,              -- the fixed part of a started game's board as JSON
    base       INTEGER NOT NULL DEFAULT 0,  -- changes numbered up to this are already in state
    stamp      TEXT               -- a hash of state, when a whole save of a started game wrote it
  ) STRICT;
  CREATE INDEX IF NOT EXISTS games_expires_at ON games (expires_at);
  -- What each save since a game's row was last written changed, oldest first.
  -- Only ever added to at the end and deleted from the start, so a save
  -- writes one page that the next saves share. No index: only the start-up
  -- reads it, all of it.
  CREATE TABLE IF NOT EXISTS changes (
    n          INTEGER PRIMARY KEY,
    game       TEXT NOT NULL,
    expires_at INTEGER NOT NULL,  -- the game's expiry as of this change
    change     TEXT NOT NULL      -- a Patch (shared/patch.ts) of the game's saved state, as JSON
  ) STRICT;
`;

/** Columns added to `games` since it was first made, for a database from before them. */
const ADDED_COLUMNS = { base: 'INTEGER NOT NULL DEFAULT 0', stamp: 'TEXT' };

/** What a row's `stamp` holds for `state`. */
const stampOf = (state: string): string => hash('sha256', state, 'base64url');

/** The part of a started game's board that never changes. */
interface Layout {
  tiles: Tile[];
  posts: TradingPost[];
  corners: Pick<Corner, 'x' | 'y' | 'tiles'>[];
  links: Pick<Link, 'a' | 'b'>[];
}

/** A started game as saved: the layout is replaced by what was built on it. */
type Saved = Omit<GameState, 'tiles' | 'posts' | 'corners' | 'links'> & {
  /** Who owns each corner, in corner order. */
  owners: (number | null)[];
  /** The corners that hold a town. */
  towns: number[];
  /** Who owns each link, in link order. */
  links: (number | null)[];
};

function layoutOf(state: GameState): Layout {
  return {
    tiles: state.tiles,
    posts: state.posts,
    corners: state.corners.map(({ x, y, tiles }) => ({ x, y, tiles })),
    links: state.links.map(({ a, b }) => ({ a, b })),
  };
}

function withoutLayout(state: GameState): Saved {
  const { tiles, posts, corners, links, ...rest } = state;
  return {
    ...rest,
    owners: corners.map(corner => corner.owner),
    towns: corners.flatMap((corner, i) => (corner.town ? [i] : [])),
    links: links.map(link => link.owner),
  };
}

/** Rebuilds the game. Its tiles, posts and corner tile lists are the layout's own. */
function withLayout(saved: Saved, layout: Layout): GameState {
  const { owners, towns, links, ...rest } = saved;
  const corners = layout.corners.map(({ x, y, tiles }, i) => ({ x, y, tiles, owner: owners[i], town: false }));
  for (const i of towns) corners[i].town = true;
  return {
    ...rest,
    tiles: layout.tiles,
    posts: layout.posts,
    corners,
    links: layout.links.map(({ a, b }, i) => ({ a, b, owner: links[i] })),
  };
}

function rename(object: Record<string, unknown>, names: Record<string, string>): void {
  for (const [from, to] of Object.entries(names)) {
    if (!(from in object)) continue;
    object[to] = object[from];
    delete object[from];
  }
}

/**
 * Gives a game saved under older names the current ones. There have been two
 * sets: chain, patrol and special, then Connection, and path for a run of
 * them. Every game saved under either has `freeConnections`, which tells an
 * old game, and each rename acts only on a key that is there. Its log lines
 * take the current words too. A game is deleted 48 hours after its last save
 * (IDLE_TTL_SECONDS), so this can go once every game has been saved by a
 * release that writes the current names.
 */
function withNewNames<T extends GameState | Saved>(saved: T): T {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a game saved under names the types no longer have
  const game = saved as Record<string, any>;
  if (!('freeConnections' in game)) return saved;
  const cardKind = (old: string) => (old === 'patrol' ? 'cavalry' : old === 'connections' ? 'freePaths' : old);
  const holder = { chainHolder: 'pathwayHolder', pathHolder: 'pathwayHolder', freeConnections: 'freePaths' };
  rename(game, { ...holder, patrolHolder: 'forceHolder', chains: 'pathways', paths: 'pathways' });
  if (game.beforeBuilds) rename(game.beforeBuilds, holder);
  for (const build of game.builds ?? []) {
    if (build.kind === 'connection') build.kind = 'path';
  }
  game.deck = game.deck.map(cardKind);
  for (const player of game.players) {
    rename(player, { specials: 'progressCards', patrols: 'cavalry' });
    for (const card of player.progressCards) card.kind = cardKind(card.kind);
  }
  if (Array.isArray(game.log)) game.log = game.log.map(logLine);
  return saved;
}

/** A line of the log with the words of older names (see withNewNames). */
function logLine(line: string): string {
  return line
    .replace(/\bConnections\b/g, 'Paths')
    .replace(/\bConnection\b/g, 'Path')
    .replace(/\bSpecial Card(s?)\b/g, 'Progress Card$1');
}

/** Layouts are shared by every copy of a game handed out, so nothing may change them. */
function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
  return value;
}

/** A started game as this process holds it between saves. */
interface Held {
  layout: Layout;
  /** The game's saved state as JSON: its row with every later change applied. */
  text: string;
  /** When the game expires, as of its last save. */
  expiresAt: number;
  /** The expiry in the game's row, or 0 until this process has written the row whole. */
  rowExpiresAt: number;
  /** The number of the oldest change that is not in the game's row, or 0 when the row is whole. */
  pending: number;
}

export class SqliteStore implements Store {
  /** Recently used started games. */
  private readonly recent: LRUCache<string, Held>;
  /**
   * The games with changes that are not in their rows, oldest such change
   * first. Kept apart from `recent` because these must not be dropped: no
   * index says which changes are a game's, so a game dropped here could not
   * be read back.
   */
  private readonly unfolded = new Map<string, Held>();
  /** Games whose layout column has been written, cached or not. */
  private readonly layoutWritten = new Set<string>();
  /**
   * The number of the last change written. The row that holds it is never
   * deleted, so a new process counts on from it and no number is used twice.
   */
  private lastChange = 0;
  /** What `lastChange` was at each recent call of foldChanges, oldest first. */
  private readonly marks: { at: number; change: number }[] = [];

  private readonly db: DatabaseSync;
  private readonly selectGame: StatementSync;
  private readonly insertGameRow: StatementSync;
  private readonly updateGame: StatementSync;
  private readonly updateLayout: StatementSync;
  private readonly insertChange: StatementSync;
  private readonly deleteChanges: StatementSync;
  private readonly deleteExpiredGames: StatementSync;

  /**
   * `path` is a file, or ':memory:' for a throwaway database. `maxLayouts`
   * caps how many games are kept in memory. Changes left by a process that
   * was killed are applied to their games' rows before this returns.
   */
  constructor(path: string, maxLayouts = MAX_CACHED_LAYOUTS) {
    this.recent = new LRUCache({ max: maxLayouts });
    if (path !== ':memory:') {
      // The file holds the token of every seat, so only the user the server
      // runs as may read it. SQLite gives the files it keeps beside it the
      // same permissions. A directory or a file already there keeps its own.
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // Never opened if it exists: closing it again here would drop the locks
      // SQLite holds on it, had this process opened it before.
      if (!existsSync(path)) closeSync(openSync(path, 'wx', 0o600));
    }
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA auto_vacuum = INCREMENTAL;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = ${DATABASE_BUSY_TIMEOUT_MS};
      PRAGMA temp_store = MEMORY;
    `);
    this.db.exec(SCHEMA);
    const columns = new Set(
      this.db
        .prepare('PRAGMA table_info(games)')
        .all()
        .map(column => column.name),
    );
    for (const [name, type] of Object.entries(ADDED_COLUMNS)) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE games ADD COLUMN ${name} ${type}`);
    }
    this.selectGame = this.db.prepare('SELECT state, expires_at, layout FROM games WHERE id = ? AND expires_at > ?');
    this.insertGameRow = this.db.prepare(
      'INSERT INTO games (id, state, expires_at, base) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
    );
    this.updateGame = this.db.prepare('UPDATE games SET state = ?, expires_at = ?, base = ?, stamp = ? WHERE id = ?');
    this.updateLayout = this.db.prepare('UPDATE games SET layout = ? WHERE id = ?');
    this.insertChange = this.db.prepare('INSERT INTO changes (n, game, expires_at, change) VALUES (?, ?, ?, ?)');
    // Never the last change: see `lastChange`.
    this.deleteChanges = this.db.prepare('DELETE FROM changes WHERE n <= ? AND n < ?');
    this.deleteExpiredGames = this.db.prepare('DELETE FROM games WHERE expires_at <= ? RETURNING id');
    this.recover();
  }

  getGame(id: string, now: number): GameState | null {
    // A hit makes the game the most recently used.
    let held = this.recent.get(id);
    if (!held && (held = this.unfolded.get(id))) this.recent.set(id, held);
    if (held) return held.expiresAt > now ? withLayout(JSON.parse(held.text), held.layout) : null;
    // Not held, so its row is whole: a game with changes outstanding is in `unfolded`.
    const row = this.selectGame.get(id, now);
    if (!row) return null;
    const saved: GameState | Saved = withNewNames(JSON.parse(row.state as string));
    // Games in the lobby are stored whole, and are not kept in memory.
    if ('tiles' in saved) return saved;
    this.layoutWritten.add(id);
    const layout = freeze<Layout>(JSON.parse(row.layout as string));
    this.recent.set(id, {
      layout,
      text: JSON.stringify(saved),
      expiresAt: row.expires_at as number,
      rowExpiresAt: 0,
      pending: 0,
    });
    return withLayout(saved, layout);
  }

  /** Whether the game is in memory, without counting as a use. For tests and measurements. */
  hasCachedLayout(id: string): boolean {
    return this.recent.has(id);
  }

  insertGame(state: GameState, expiresAt: number): boolean {
    trimGameHistory(state);
    // Stored whole; the first save moves the layout out, if there is one. No
    // change written so far is this game's, even if an earlier game had its ID.
    return this.insertGameRow.run(state.id, JSON.stringify(state), expiresAt, this.lastChange).changes === 1;
  }

  saveGame(state: GameState, expiresAt: number): void {
    trimGameHistory(state);
    const id = state.id;
    if (!state.tiles.length) {
      this.updateGame.run(JSON.stringify(state), expiresAt, this.lastChange, null, id);
      return;
    }
    let layout: Layout | undefined;
    if (!this.layoutWritten.has(id)) {
      // The first save since the board was generated. The layout goes in
      // first: until the state below is saved without it, it is not needed.
      const text = JSON.stringify(layoutOf(state));
      if (!this.updateLayout.run(text, id).changes) return;
      this.layoutWritten.add(id);
      layout = freeze<Layout>(JSON.parse(text));
    }
    const saved = withoutLayout(state);
    const text = JSON.stringify(saved);
    const held = this.recent.get(id) ?? this.unfolded.get(id);
    const over = state.phase === 'over';
    if (held && !over && this.addChange(id, held, saved, text, expiresAt)) return;
    this.writeWhole(id, text, expiresAt);
    if (over) {
      // A finished game is rarely loaded again; its row stays until it expires.
      this.recent.delete(id);
      this.unfolded.delete(id);
    } else if (held) {
      this.wholeNow(id, held, text, expiresAt);
    } else if (layout) {
      this.recent.set(id, { layout, text, expiresAt, rowExpiresAt: expiresAt, pending: 0 });
    }
  }

  /**
   * Saves the game as a change to what is held of it. Returns false, having
   * written nothing, when the save has to be whole instead: the row is too
   * far behind, nothing changed but the expiry, the change is not much
   * smaller than the game, or applying it does not give the saved game back
   * exactly. That last check is what makes a change safe to rely on: a game
   * rebuilt from its row and its changes is, character for character, the
   * game that was saved.
   */
  private addChange(id: string, held: Held, saved: Saved, text: string, expiresAt: number): boolean {
    // An expiry is the time of its save plus a fixed span while a game is not
    // over, so the difference between two is the time between their saves.
    const behind = expiresAt - held.rowExpiresAt;
    if (!held.rowExpiresAt || behind < 0 || behind >= WHOLE_SAVE_SECONDS) return false;
    const before = JSON.parse(held.text);
    const change = diff(before, saved);
    if (!change) return false;
    const changeText = JSON.stringify(change);
    if (changeText.length * 2 > text.length) return false;
    // Applied as the start-up would apply it: read back from its JSON.
    if (JSON.stringify(applyPatch(before, JSON.parse(changeText) as Patch)) !== text) return false;
    const n = this.lastChange + 1;
    this.insertChange.run(n, id, expiresAt, changeText);
    this.lastChange = n;
    held.text = text;
    held.expiresAt = expiresAt;
    if (!held.pending) {
      held.pending = n;
      this.unfolded.set(id, held);
    }
    return true;
  }

  /** Writes a started game's row whole. Every change written so far is then in it, or is not its own. */
  private writeWhole(id: string, text: string, expiresAt: number): void {
    this.updateGame.run(text, expiresAt, this.lastChange, stampOf(text), id);
  }

  /** Records that the game's row now holds `text`, and so all of the game. */
  private wholeNow(id: string, held: Held, text: string, expiresAt: number): void {
    held.text = text;
    held.expiresAt = held.rowExpiresAt = expiresAt;
    held.pending = 0;
    this.unfolded.delete(id);
  }

  /**
   * Deletes the changes made more than CHANGES_KEPT_SECONDS before `now`
   * (epoch seconds), after writing whole each game that still needs one of
   * them. Meant to be called every few seconds: it learns how old a change
   * is from its own earlier calls, so the first calls delete nothing.
   */
  foldChanges(now: number): void {
    this.marks.push({ at: now, change: this.lastChange });
    let upTo = 0;
    while (this.marks.length && this.marks[0].at <= now - CHANGES_KEPT_SECONDS) {
      upTo = this.marks.shift()!.change;
    }
    if (upTo) this.fold(upTo);
  }

  /**
   * Writes whole each game with a change numbered `upTo` or lower
   * outstanding, then deletes those changes.
   */
  private fold(upTo: number): void {
    const due: [string, Held][] = [];
    for (const entry of this.unfolded) {
      if (entry[1].pending > upTo) break; // the rest are newer: see `unfolded`
      due.push(entry);
    }
    // All or nothing: a change is deleted only once no game needs it.
    this.transaction(() => {
      for (const [id, held] of due) this.writeWhole(id, held.text, held.expiresAt);
      this.deleteChanges.run(upTo, this.lastChange);
    });
    for (const [id, held] of due) this.wholeNow(id, held, held.text, held.expiresAt);
  }

  private transaction(run: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      run();
      this.db.exec('COMMIT');
    } catch (error) {
      // SQLite has already rolled some failures back itself.
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Applies the changes a killed process left to their games' rows, and
   * deletes them, so that every row is whole before the first game is loaded.
   *
   * A change is applied only to the row it was made for: one whose `stamp`
   * is the hash of its state. A release from before changes writes the state
   * and leaves the stamp, so if one ran in between and saved the game, the
   * game's changes are from a past it no longer has, and they are left out.
   */
  private recover(): void {
    this.lastChange = (this.db.prepare('SELECT max(n) AS n FROM changes').get()!.n as number | null) ?? 0;
    if (!this.lastChange) return;
    const changes = new Map<string, { n: number; expiresAt: number; change: string }[]>();
    for (const row of this.db.prepare('SELECT n, game, expires_at, change FROM changes ORDER BY n').iterate()) {
      const game = row.game as string;
      if (!changes.has(game)) changes.set(game, []);
      changes.get(game)!.push({
        n: row.n as number,
        expiresAt: row.expires_at as number,
        change: row.change as string,
      });
    }
    const selectRow = this.db.prepare('SELECT state, base, stamp FROM games WHERE id = ?');
    const updateBase = this.db.prepare('UPDATE games SET base = ? WHERE id = ?');
    let games = 0;
    this.transaction(() => {
      for (const [id, all] of changes) {
        const row = selectRow.get(id);
        const later = row ? all.filter(({ n }) => n > (row.base as number)) : [];
        if (!later.length) continue;
        let text = row!.state as string;
        let expiresAt = 0;
        if (row!.stamp === stampOf(text)) {
          let saved = JSON.parse(text);
          try {
            for (const { change, expiresAt: at } of later) {
              saved = applyPatch(saved, JSON.parse(change) as Patch);
              // Kept only after each change that applied.
              text = JSON.stringify(saved);
              expiresAt = at;
            }
          } catch (error) {
            console.error(
              `Game ${id}: a saved change could not be applied, so the game is as it was before that change.`,
              error,
            );
          }
        } else {
          console.error(
            `Game ${id}: saved changes left out (${later.length}), ` +
              'because its row was written since by a release that keeps none.',
          );
        }
        // Either way these changes are done with, and are about to be deleted.
        if (expiresAt) {
          this.writeWhole(id, text, expiresAt);
          games++;
        } else {
          updateBase.run(this.lastChange, id);
        }
      }
      this.deleteChanges.run(this.lastChange, this.lastChange);
    });
    if (games) console.log(`Applied the saved changes of ${games} games`);
  }

  /** Deletes games whose expiry has passed. Returns their IDs. */
  deleteExpired(now: number): string[] {
    // A row's expiry is behind its game's while changes are outstanding. It
    // is at most a minute behind, and foldChanges catches it up long before
    // it matters, but no game is deleted on the word of a row that is behind.
    for (const [id, held] of this.unfolded) {
      if (held.rowExpiresAt > now || held.expiresAt <= now) continue;
      this.writeWhole(id, held.text, held.expiresAt);
      this.wholeNow(id, held, held.text, held.expiresAt);
    }
    const ids = this.deleteExpiredGames.all(now).map(row => row.id as string);
    for (const id of ids) {
      this.recent.delete(id);
      this.unfolded.delete(id);
      this.layoutWritten.delete(id);
    }
    return ids;
  }

  /**
   * Gives disk space left by deleted games back to the filesystem, at most
   * `maxPages` pages of the database file per call so that one call can't
   * hold up play, and shrinks the write-ahead log to nothing. Returns how
   * many pages were freed. Between calls, SQLite reuses free pages itself.
   */
  reclaimSpace(maxPages: number): number {
    const before = this.db.prepare('PRAGMA freelist_count').get()!.freelist_count as number;
    // PRAGMA arguments can't be bound, and a count of 0 or less would mean all of them.
    const pages = Math.floor(maxPages);
    if (before > 0 && pages > 0) this.db.prepare(`PRAGMA incremental_vacuum(${pages})`).all();
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return before - (this.db.prepare('PRAGMA freelist_count').get()!.freelist_count as number);
  }

  /**
   * Closes the database with every game's row whole and no change
   * outstanding, so that a release from before changes reads each game as it
   * was left.
   */
  close(): void {
    try {
      this.fold(this.lastChange);
    } catch (error) {
      // The changes stay where they are, and the next start applies them.
      console.error(error);
    }
    this.db.exec('PRAGMA optimize');
    this.db.close();
  }
}
