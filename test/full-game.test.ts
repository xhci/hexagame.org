import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seededDice } from '../backend/dice.ts';
import {
  type Action,
  type GameState,
  type NumberLayout,
  WIN_POINTS,
  addPlayer,
  applyAction,
  newGame,
  points,
  viewFor,
} from '../shared/game.ts';
import { type Played, type Table, PLAYERS, SEED, STEPS, playGame } from './browser/game.ts';

// The game the browser test plays (test/browser/full-game.test.ts), played
// here against the rules alone: same seed, same players, same moves. It takes
// milliseconds, so it runs with every other test.

/** A table with no pages: each move goes straight to the rules. */
function rulesTable(seed: number, numbers: NumberLayout = 'standard'): { table: Table; game: GameState } {
  const rng = seededDice(seed);
  const game = newGame('game');
  for (let i = 0; i < PLAYERS; i++) addPlayer(game, `Player ${i}`, `token ${i}`);
  const act = async (player: number, action: Action) => applyAction(game, player, action, rng, 0);
  if (numbers !== 'standard') applyAction(game, 0, { action: 'numbers', numbers }, rng, 0);
  // The browser's game is started by its last player.
  applyAction(game, PLAYERS - 1, { action: 'start' }, rng, 0);
  const table: Table = {
    view: async player => viewFor(game, player),
    placeOutpost: (player, corner) => act(player, { action: 'place', corner }),
    placePath: (player, link) => act(player, { action: 'link', link }),
    pickUpOutpost: (player, corner) => act(player, { action: 'pickup', corner }),
    roll: player => act(player, { action: 'roll' }),
    endTurn: player => act(player, { action: 'end' }),
    discard: (player, resources) => act(player, { action: 'discard', resources }),
    moveRaider: (player, tile, victim) =>
      act(player, {
        action: 'raider',
        tile,
        ...(victim === undefined ? {} : { victim }),
      }),
    build: (player, step) =>
      act(
        player,
        step.do === 'path'
          ? { action: 'link', link: step.link }
          : { action: step.do === 'outpost' ? 'build' : 'upgrade', corner: step.corner },
      ),
    pickUp: (player, step) =>
      act(
        player,
        step.do === 'path' ? { action: 'pickup', link: step.link } : { action: 'pickup', corner: step.corner },
      ),
    supply: (player, { give, get }) => act(player, { action: 'supply', give, get }),
    offer: (player, give, want) => act(player, { action: 'offer', give: { [give]: 1 }, want: { [want]: 1 } }),
    withdraw: player => act(player, { action: 'cancelOffer' }),
    answer: (player, offer, accept) => act(player, { action: accept ? 'accept' : 'reject', offer: offer.id }),
    trade: (player, offer, partner) => act(player, { action: 'trade', offer: offer.id, player: partner }),
    buyCard: player => act(player, { action: 'buyProgress' }),
    // What the page sends: the resource for a Resource Seizure, and one each of two for a
    // Resource Discovery.
    playCard: (player, { card, kind, resource, resources }) =>
      act(player, {
        action: 'playCard',
        card,
        ...(kind === 'seizure' ? { resource } : {}),
        ...(kind === 'discovery' ? { resources: { [resources[0]]: 1, [resources[1]]: 1 } } : {}),
      }),
  };
  return { table, game };
}

const missing = (played: Played) => STEPS.filter(step => !played.steps[step]);

test('the players of the browser test finish a game, whatever the seed', async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const { table, game } = rulesTable(seed);
    const played = await playGame(table);
    assert.equal(game.phase, 'over', `seed ${seed}`);
    assert.ok(points(game, played.winner, true) >= WIN_POINTS, `seed ${seed}`);
  }
});

test('the same players finish a game on a board with random numbers, whatever the seed', async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const { table, game } = rulesTable(seed, 'random');
    const played = await playGame(table);
    assert.equal(game.numbers, 'random', `seed ${seed}`);
    assert.equal(game.phase, 'over', `seed ${seed}`);
    assert.ok(points(game, played.winner, true) >= WIN_POINTS, `seed ${seed}`);
  }
});

test('the browser test’s seed gives a game with every kind of step', async () => {
  const played = await playGame(rulesTable(SEED).table);
  if (!missing(played).length) return;
  // A change to the rules or to the players has changed the game. Name seeds that still have it
  // all, shortest game first.
  const others: Played[] = [],
    seeds = new Map<Played, number>();
  for (let seed = 1; seed <= 400; seed++) {
    const other = await playGame(rulesTable(seed).table);
    if (!missing(other).length) {
      others.push(other);
      seeds.set(other, seed);
    }
  }
  const suggestions = others
    .sort((a, b) => a.turns - b.turns)
    .slice(0, 3)
    .map(other => `${seeds.get(other)} (${other.turns} turns)`);
  assert.fail(
    `With seed ${SEED} the game no longer has: ${missing(played).join(', ')}. ` +
      (suggestions.length
        ? `Set SEED in test/browser/game.ts to one of: ${suggestions.join(', ')}.`
        : 'No seed from 1 to 400 has them all.'),
  );
});
