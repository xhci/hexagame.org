// The position in the picture on the landing page: a new board on each load,
// a few rounds into a four-player game. Nobody plays it. It is made by the
// rules' own checks, so it is a position a real game could reach.

import {
  type GameState,
  type GameView,
  MAX_PLAYERS,
  PIECE_LIMITS,
  addPlayer,
  canBuildLink,
  canBuildOutpost,
  cornerOpen,
  generateBoard,
  newGame,
  pieceCount,
  pips,
  viewFor,
} from '../../shared/game.ts';

/** A seed the test checks, for the page to fall back on if a random one makes no position. */
export const FALLBACK_SEED = 7;
/** Turns each player has had after placing their starting pieces. */
const ROUNDS = 5;
/** Outposts each player has turned into Towns, by seat. */
const TOWNS = [1, 0, 1, 1];

/** How often a corner pays out: its tiles' chances in 36, added up. */
function chances(s: GameState, corner: number): number {
  return s.corners[corner].tiles.reduce((sum, t) => sum + pips(s.tiles[t].die), 0);
}

/** The item that scores highest, the earliest of equals, or -1 when there is none. */
function best(count: number, allowed: (i: number) => boolean, score: (i: number) => number): number {
  let found = -1;
  for (let i = 0; i < count; i++) {
    if (allowed(i) && (found < 0 || score(i) > score(found))) found = i;
  }
  return found;
}

/** A Path is worth the best corner it leads to that an Outpost could still go on. */
function reach(s: GameState, link: number, player: number): number {
  const { a, b } = s.links[link];
  return Math.max(
    ...[a, b].map(end => {
      if (s.links.some(l => l.owner === player && (l.a === end || l.b === end))) return 0;
      if (cornerOpen(s, end)) return 100 + chances(s, end);
      // One more Path away.
      const beyond = s.links
        .filter(l => l.a === end || l.b === end)
        .map(l => (l.a === end ? l.b : l.a))
        .filter(c => cornerOpen(s, c));
      return s.corners[end].owner === null ? Math.max(0, ...beyond.map(c => chances(s, c))) : 0;
    }),
  );
}

/** The position made from `seed`: the same seed, the same position. */
export function sampleState(seed: number): GameState {
  const rng = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const s = newGame('sample');
  for (let p = 0; p < MAX_PLAYERS; p++) addPlayer(s, `Player ${p + 1}`, '');
  // Random numbers, the lobby's other choice, so the picture isn't the spiral
  // every game starts with by default.
  s.numbers = 'random';
  Object.assign(s, generateBoard(rng, s.numbers));
  const path = (p: number, from?: number) => {
    const link = best(
      s.links.length,
      i =>
        from === undefined
          ? canBuildLink(s, i, p)
          : s.links[i].owner === null && (s.links[i].a === from || s.links[i].b === from),
      i => reach(s, i, p),
    );
    if (link >= 0 && pieceCount(s, p, 'path') < PIECE_LIMITS.path) s.links[link].owner = p;
  };
  // Starting pieces, in the order the game takes them: round the table and back.
  for (const p of [0, 1, 2, 3, 3, 2, 1, 0]) {
    const corner = best(
      s.corners.length,
      i => cornerOpen(s, i),
      i => chances(s, i),
    );
    s.corners[corner].owner = p;
    path(p, corner);
  }
  for (let round = 0; round < ROUNDS; round++) {
    for (let p = 0; p < MAX_PLAYERS; p++) {
      const corner = best(
        s.corners.length,
        i => canBuildOutpost(s, i, p),
        i => chances(s, i),
      );
      if (corner >= 0 && pieceCount(s, p, 'outpost') < PIECE_LIMITS.outpost) s.corners[corner].owner = p;
      else path(p);
    }
  }
  TOWNS.forEach((towns, p) => {
    for (let n = 0; n < towns; n++) {
      const corner = best(
        s.corners.length,
        i => s.corners[i].owner === p && !s.corners[i].town,
        i => chances(s, i),
      );
      if (corner >= 0) s.corners[corner].town = true;
    }
  });
  // The Raider sits where it hurts most: the busiest tile with a building on it.
  const built = (t: number) => s.corners.filter(c => c.tiles.includes(t) && c.owner !== null).length;
  s.raider = best(
    s.tiles.length,
    t => built(t) > 0 && s.tiles[t].die !== null,
    t => 10 * pips(s.tiles[t].die) + built(t),
  );
  s.phase = 'play';
  s.turn = 1;
  return s;
}

/**
 * A position from a seed picked at random, as the player who is not on turn
 * sees it, so nothing on the board can be played.
 */
export function sampleView(seed = Math.floor(Math.random() * 2 ** 32)): GameView {
  return viewFor(sampleState(seed), 0);
}
