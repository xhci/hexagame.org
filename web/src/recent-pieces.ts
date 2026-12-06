// Which pieces the other players have just placed, for the board to mark, and
// which spots a move has just changed.

import type { GameView } from '../../shared/game.ts';

/** How long another player's new piece stays marked on the board. The fade is part of it. */
export const RECENT_MS = 13000;
/** How long the mark takes to fade out, at the end of that time. */
export const RECENT_FADE_MS = 4000;

export interface RecentPiece {
  kind: 'corner' | 'link';
  index: number;
  placedAt: number;
}

type Pieces = Pick<GameView, 'id' | 'you' | 'corners' | 'links'>;

/**
 * The other players' pieces to mark after `next` arrives: those still marked
 * from before, and those that weren't on the board in `previous`. With no
 * earlier view of this game and seat to compare with (a page load), nothing is
 * new. A Town is a new piece. One that comes off the board loses its mark.
 */
export function recentPieces(recent: RecentPiece[], previous: Pieces | null, next: Pieces, now: number): RecentPiece[] {
  if (!previous || previous.id !== next.id || previous.you !== next.you) return [];
  const piece = (v: Pieces, kind: RecentPiece['kind'], index: number): string | null => {
    const place = kind === 'corner' ? v.corners[index] : v.links[index];
    return place && place.owner !== null ? `${place.owner}${'town' in place && place.town ? ' town' : ''}` : null;
  };
  const marked = recent.filter(
    ({ kind, index, placedAt }) =>
      now - placedAt < RECENT_MS && piece(previous, kind, index) === piece(next, kind, index),
  );
  for (const kind of ['corner', 'link'] as const) {
    (kind === 'corner' ? next.corners : next.links).forEach(({ owner }, index) => {
      if (owner === null || owner === next.you) return;
      const before = piece(previous, kind, index);
      const after = piece(next, kind, index);
      // A Town turned back into an Outpost is not a new piece.
      if (after !== before && before !== `${owner} town`) marked.push({ kind, index, placedAt: now });
    });
  }
  return marked;
}

/**
 * The corners and edges where a piece was put down or taken up between two
 * views of a game, as 'corner 12' or 'link 30'. A Town and a Town turned back
 * count. None without an earlier view of the same game.
 */
export function movedSpots(previous: Pieces | null, next: Pieces): string[] {
  if (!previous || previous.id !== next.id) return [];
  return [
    ...next.corners.flatMap((corner, i) =>
      corner.owner !== previous.corners[i]?.owner || corner.town !== previous.corners[i]?.town ? [`corner ${i}`] : [],
    ),
    ...next.links.flatMap((link, i) => (link.owner !== previous.links[i]?.owner ? [`link ${i}`] : [])),
  ];
}
