// Where the game's chance comes from: the board's layout, the order of the
// Progress Card deck, who goes first, every roll and every theft. The rules
// (shared/game.ts) ask for each number; this file decides what answers.
//
// Environment:
//   DICE_SEED  a whole number from 0 to 4294967295. With it, the same moves
//              always meet the same board and the same rolls, which is what
//              a test that plays a whole game needs. Anyone who knows the
//              number can work out every roll to come, so a server started
//              with NODE_ENV=production refuses it. Default: unset, and every
//              number comes from the operating system.

import { randomInt } from 'node:crypto';
import type { Rng } from '../shared/game.ts';

/** The operating system's randomness: nobody can work out the next roll. */
export const fairDice: Rng = () => randomInt(0, 2 ** 32) / 2 ** 32;

/**
 * Numbers that follow from `seed` alone (mulberry32). They are spread evenly
 * enough for a game, and are no secret from anyone who knows the seed.
 */
export function seededDice(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** The dice a server started with this environment uses, and the seed if it has one. */
export function diceFor(env: Record<string, string | undefined>): { rng: Rng; seed: number | null } {
  const raw = env.DICE_SEED;
  if (raw === undefined || raw === '') return { rng: fairDice, seed: null };
  if (env.NODE_ENV === 'production') {
    throw new Error(
      'DICE_SEED makes every roll predictable, so a server with NODE_ENV=production does not start with it. Unset it.',
    );
  }
  // Digits only. `Number` alone takes a blank for 0, which would fix the dice of a server set one by mistake.
  const seed = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(seed) || seed >= 2 ** 32) {
    throw new Error(`DICE_SEED must be a whole number from 0 to ${2 ** 32 - 1}, not "${raw}".`);
  }
  return { rng: seededDice(seed), seed };
}
