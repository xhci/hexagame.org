// What the list of players counts.

import { pieceCount, type GameView } from '../../shared/game.ts';

/**
 * Points from the Achievement Cards still in the viewer's own hand. A view
 * holds no other player's unplayed cards, so this is only ever the
 * viewer's own, and `players[you].points` leaves it out.
 */
export function hiddenPoints(v: Pick<GameView, 'progressCards'>): number {
  return v.progressCards.filter(c => c.kind === 'achievement' && !c.revealed).length;
}

/** Where a player's Points come from, in Points. They add up to the player's `points`. */
export interface PointSources {
  outposts: number;
  towns: number;
  pathway: number;
  force: number;
  achievements: number;
}

export function pointSources(v: GameView, player: number): PointSources {
  return {
    outposts: pieceCount(v, player, 'outpost'),
    towns: pieceCount(v, player, 'town') * 2,
    pathway: v.pathwayHolder === player ? 2 : 0,
    force: v.forceHolder === player ? 2 : 0,
    achievements: v.players[player].played.filter(c => c === 'achievement').length,
  };
}
