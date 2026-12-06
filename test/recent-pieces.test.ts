import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPlayer, applyAction, newGame, viewFor, type GameState } from '../shared/game.ts';
import { RECENT_MS, movedSpots, recentPieces } from '../web/src/recent-pieces.ts';

function started(): GameState {
  const s = newGame('recent');
  for (const name of ['A', 'B', 'C']) addPlayer(s, name, name);
  applyAction(s, 0, { action: 'start' }, () => 0.5);
  return s;
}

const seen = (s: GameState, player: number) => viewFor(structuredClone(s), player);

test("the other players' new Outposts, Paths and Towns are marked, and a player's own are not", () => {
  const s = started();
  const before = [0, 1, 2].map(p => seen(s, p));
  s.corners[3].owner = 0;
  s.links[5].owner = 0;
  const marks = [0, 1, 2].map(p => recentPieces([], before[p], seen(s, p), 1000));
  assert.deepEqual(marks[0], []);
  assert.deepEqual(marks[1], [
    { kind: 'corner', index: 3, placedAt: 1000 },
    { kind: 'link', index: 5, placedAt: 1000 },
  ]);
  assert.deepEqual(marks[2], marks[1]);

  const outpost = seen(s, 1);
  s.corners[3].town = true;
  assert.deepEqual(recentPieces([], outpost, seen(s, 1), 2000), [{ kind: 'corner', index: 3, placedAt: 2000 }]);
});

test('a mark keeps its time through later updates and ends after RECENT_MS', () => {
  const s = started(),
    empty = seen(s, 1);
  s.corners[3].owner = 0;
  const one = seen(s, 1);
  const marks = recentPieces([], empty, one, 1000);
  s.corners[9].owner = 2;
  const two = seen(s, 1);
  assert.deepEqual(recentPieces(marks, one, two, 1000 + RECENT_MS - 1), [
    { kind: 'corner', index: 3, placedAt: 1000 },
    { kind: 'corner', index: 9, placedAt: 1000 + RECENT_MS - 1 },
  ]);
  assert.deepEqual(recentPieces(marks, one, two, 1000 + RECENT_MS), [
    { kind: 'corner', index: 9, placedAt: 1000 + RECENT_MS },
  ]);
});

test('a piece that comes off the board, or goes back to an Outpost, has no mark', () => {
  const s = started(),
    empty = seen(s, 1);
  s.corners[3].owner = 0;
  const placed = seen(s, 1);
  const marks = recentPieces([], empty, placed, 1000);
  assert.deepEqual(recentPieces(marks, placed, empty, 2000), []);
  s.corners[3].town = true;
  const town = seen(s, 1);
  const upgraded = recentPieces(marks, placed, town, 2000);
  assert.deepEqual(upgraded, [{ kind: 'corner', index: 3, placedAt: 2000 }]);
  assert.deepEqual(recentPieces(upgraded, town, placed, 3000), []);
});

test('a page load, the start of the game, another game and another seat mark nothing; an unchanged view keeps its marks', () => {
  const lobby = newGame('recent');
  for (const name of ['A', 'B', 'C']) addPlayer(lobby, name, name);
  const s = started(),
    empty = seen(s, 1);
  assert.deepEqual(recentPieces([], seen(lobby, 1), empty, 1000), []);
  s.corners[3].owner = 0;
  const placed = seen(s, 1);
  const marks = recentPieces([], empty, placed, 1000);
  assert.deepEqual(recentPieces([], null, placed, 1000), []);
  assert.deepEqual(recentPieces(marks, seen(s, 2), placed, 1000), []);
  assert.deepEqual(recentPieces(marks, { ...placed, id: 'other' }, placed, 1000), []);
  assert.deepEqual(recentPieces(marks, placed, placed, 2000), marks);
});

test('the places where a piece came or went are found, a Town and a Town turned back included', () => {
  const s = started(),
    empty = seen(s, 0);
  s.corners[3].owner = 0;
  s.links[5].owner = 0;
  const built = seen(s, 0);
  assert.deepEqual(movedSpots(empty, built), ['corner 3', 'link 5']);
  s.corners[3].town = true;
  const town = seen(s, 0);
  assert.deepEqual(movedSpots(built, town), ['corner 3']);
  s.corners[3].town = false;
  s.links[5].owner = null;
  assert.deepEqual(movedSpots(town, seen(s, 0)), ['corner 3', 'link 5']);
  assert.deepEqual(movedSpots(town, town), [], 'nothing moved');
  assert.deepEqual(movedSpots(null, town), [], 'a page load');
  assert.deepEqual(movedSpots({ ...empty, id: 'other' }, built), [], 'another game');
});
