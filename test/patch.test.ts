import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyPatch, diff, merge } from '../shared/patch.ts';

/** Asserts the patch reproduces `after` and returns it for inspection. */
function roundTrip(before: unknown, after: unknown) {
  const frozen = JSON.stringify(before);
  const patch = diff(before, after);
  assert.deepEqual(patch ? applyPatch(before, patch) : before, after);
  assert.equal(JSON.stringify(before), frozen, 'the original is left untouched');
  // Patches travel as JSON.
  if (patch) assert.deepEqual(applyPatch(before, JSON.parse(JSON.stringify(patch))), after);
  return patch;
}

test('equal values need no patch', () => {
  assert.equal(roundTrip({ a: [1, { b: null }], c: 'x' }, { a: [1, { b: null }], c: 'x' }), null);
  assert.equal(roundTrip([], []), null);
});

test('only the changed parts of nested objects and lists are sent', () => {
  const before = {
    phase: 'setup',
    corners: [
      { owner: null, town: false },
      { owner: null, town: false },
    ],
    hand: { clay: 1, rock: 0 },
  };
  const after = {
    phase: 'setup',
    corners: [
      { owner: null, town: false },
      { owner: 2, town: false },
    ],
    hand: { clay: 0, rock: 0 },
  };
  assert.deepEqual(roundTrip(before, after), {
    at: { corners: { at: { 1: { at: { owner: { set: 2 } } } } }, hand: { at: { clay: { set: 0 } } } },
  });
});

test('added, removed and retyped keys', () => {
  assert.deepEqual(roundTrip({ give: { clay: 1 } }, { give: { rock: 2 } }), {
    at: { give: { at: { rock: { set: 2 } }, drop: ['clay'] } },
  });
  assert.deepEqual(roundTrip({ rolled: null }, { rolled: [3, 4] }), { at: { rolled: { set: [3, 4] } } });
  assert.deepEqual(roundTrip({ rolled: [3, 4] }, { rolled: null }), { at: { rolled: { set: null } } });
});

test('a log that grows, and one that is trimmed at the front', () => {
  assert.deepEqual(roundTrip(['a', 'b'], ['a', 'b', 'c']), { shift: 0, push: ['c'] });
  assert.deepEqual(roundTrip(['a', 'b', 'c'], ['b', 'c', 'd', 'e']), { shift: 1, push: ['d', 'e'] });
  assert.deepEqual(roundTrip(['a', 'a', 'a'], ['a', 'a', 'a', 'a']), { shift: 0, push: ['a'] });
  roundTrip([], ['a']);
  roundTrip(['a'], []);
  roundTrip([0, 3, 0], [0, 0, 0]);
  roundTrip(['a', 'b'], ['x', 'y']);
});

test('lists of objects that change length are replaced', () => {
  const offer = { id: 1, from: 0, give: { clay: 1 }, want: { rock: 1 } };
  assert.deepEqual(roundTrip({ offers: [] }, { offers: [offer] }), { at: { offers: { set: [offer] } } });
  roundTrip({ offers: [offer] }, { offers: [] });
});

test('patches of two halves of an object merge into the patch of the whole', () => {
  const before = { board: [1, 2], turn: 0, gone: 1, hand: { clay: 1 }, secret: 'x' };
  const after = { board: [1, 3], turn: 0, hand: { clay: 2 } };
  const split = ({ hand, secret, ...shared }: any) => [shared, { hand, secret }];
  const [sharedBefore, privateBefore] = split(before);
  const [sharedAfter, privateAfter] = split(after);
  const patch = merge(diff(sharedBefore, sharedAfter), diff(privateBefore, privateAfter));
  assert.deepEqual(patch, diff(before, after));
  assert.deepEqual(applyPatch(before, patch!), after);

  const half = diff({ a: 1 }, { a: 2 });
  assert.deepEqual(merge(half, null), half);
  assert.deepEqual(merge(null, half), half);
  assert.equal(merge(null, null), null);
});
