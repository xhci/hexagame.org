import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diceFor, fairDice, seededDice } from '../backend/dice.ts';
import { addPlayer, applyAction, newGame } from '../shared/game.ts';

/** A game of three, started with these dice: its board, deck and first player. */
function started(rng: () => number) {
  const game = newGame('game');
  for (const name of ['Ada', 'Ben', 'Cy']) addPlayer(game, name, name);
  applyAction(game, 0, { action: 'start' }, rng);
  return { tiles: game.tiles, posts: game.posts, deck: game.deck, firstPlayer: game.firstPlayer };
}

test('without DICE_SEED the dice are the operating system’s', () => {
  assert.deepEqual(diceFor({}), { rng: fairDice, seed: null });
  assert.deepEqual(diceFor({ DICE_SEED: '', NODE_ENV: 'production' }), { rng: fairDice, seed: null });
});

test('the same seed gives the same board, deck and first player, and another seed gives others', () => {
  const dice = (seed: string) => diceFor({ DICE_SEED: seed }).rng;
  assert.deepEqual(started(dice('7')), started(dice('7')));
  assert.notDeepEqual(started(dice('7')), started(dice('8')));
  assert.equal(diceFor({ DICE_SEED: '7' }).seed, 7);
});

test('seeded numbers are spread over 0 to 1, never reaching 1', () => {
  const rng = seededDice(1);
  const faces = [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 6000; i++) {
    const n = rng();
    assert.ok(n >= 0 && n < 1);
    faces[Math.floor(n * 6)]++;
  }
  // 1,000 of each face is expected. A face this far out would be a broken generator, not bad luck.
  for (const count of faces) assert.ok(count > 850 && count < 1150, `faces came up ${faces}`);
});

test('a production server refuses a seed', () => {
  // Whoever runs the server for real sets NODE_ENV=production: the refusal is only as good as that.
  assert.throws(() => diceFor({ DICE_SEED: '7', NODE_ENV: 'production' }), /does not start/);
});

test('a seed that is not a whole number in range is refused', () => {
  // A blank is a number to `Number`, and so are these other spellings: a seed is digits and nothing else.
  for (const seed of ['dice', '1.5', '-1', String(2 ** 32), ' ', '\t', ' 7 ', '0x10', '1e3']) {
    assert.throws(() => diceFor({ DICE_SEED: seed }), /DICE_SEED must be a whole number/);
  }
});
