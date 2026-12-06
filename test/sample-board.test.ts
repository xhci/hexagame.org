import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_PLAYERS, PIECE_LIMITS, TOKEN_SEQUENCE, pieceCount, redNumbersApart } from '../shared/game.ts';
import { FALLBACK_SEED, sampleState, sampleView } from '../web/src/sample-board.ts';

/**
 * Seeds the test tries: a spread of them, the same on every run, as the page picks any;
 * and the one it falls back on.
 */
const SEEDS = [...Array.from({ length: 300 }, (_, i) => Math.imul(i + 1, 2654435761) >>> 0), FALLBACK_SEED];

test('the landing page’s board is a position a game could reach, whatever the seed', () => {
  for (const seed of SEEDS) {
    try {
      checkPosition(seed);
    } catch (e) {
      throw new Error(`seed ${seed}: ${(e as Error).message}`, { cause: e });
    }
  }
});

function checkPosition(seed: number) {
  const s = sampleState(seed);
  assert.equal(s.players.length, MAX_PLAYERS);
  assert.equal(s.tiles.length, 19);
  const neighbours = (c: number) => s.links.filter(l => l.a === c || l.b === c).map(l => (l.a === c ? l.b : l.a));
  s.corners.forEach((corner, c) => {
    if (corner.owner === null) return assert.equal(corner.town, false);
    // No two buildings on neighbouring corners.
    for (const n of neighbours(c)) assert.equal(s.corners[n].owner, null, `corners ${c} and ${n}`);
  });
  for (let p = 0; p < MAX_PLAYERS; p++) {
    for (const kind of ['path', 'outpost', 'town'] as const) {
      assert.ok(pieceCount(s, p, kind) <= PIECE_LIMITS[kind], `${kind}s of player ${p}`);
    }
    assert.ok(pieceCount(s, p, 'outpost') + pieceCount(s, p, 'town') >= 2, `player ${p} has their starting pieces`);
    assert.ok(pieceCount(s, p, 'path') >= 2, `player ${p} has their starting Paths`);
    // Every Path can be walked to from one of its owner's buildings along their own Paths,
    // through no corner another player has built on.
    const reached = new Set(s.corners.flatMap((corner, c) => (corner.owner === p ? [c] : [])));
    const mine = s.links.filter(l => l.owner === p);
    for (let grew = true; grew;) {
      grew = false;
      for (const l of mine) {
        for (const [from, to] of [
          [l.a, l.b],
          [l.b, l.a],
        ]) {
          if (reached.has(from) && !reached.has(to) && [null, p].includes(s.corners[from].owner)) {
            reached.add(to);
            grew = true;
          }
        }
      }
    }
    for (const l of mine) {
      assert.ok(reached.has(l.a) && reached.has(l.b), `a Path of player ${p} between corners ${l.a} and ${l.b}`);
    }
  }
  assert.ok(
    s.corners.some(c => c.town),
    'a Town is on the board',
  );
  assert.ok(s.raider !== null && s.tiles[s.raider].die !== null, 'the Raider has left the Barren Land');
  // Random numbers: the usual 18, no 6 or 8 beside another.
  assert.equal(s.numbers, 'random');
  assert.deepEqual(s.tiles.flatMap(t => t.die ?? []).sort(), [...TOKEN_SEQUENCE].sort());
  assert.ok(redNumbersApart(s.tiles));
}

test('one seed always makes the same board, and other seeds make others', () => {
  assert.deepEqual(sampleState(SEEDS[0]), sampleState(SEEDS[0]));
  const layouts = new Set(SEEDS.slice(0, 20).map(seed => JSON.stringify(sampleState(seed).tiles)));
  assert.ok(layouts.size > 1, 'different seeds lay out different boards');
});

test('nothing on the landing page’s board is the viewer’s to play', () => {
  for (const v of [sampleView(SEEDS[1]), sampleView(SEEDS[2])]) {
    assert.equal(v.phase, 'play');
    assert.notEqual(v.active, v.you);
  }
});
