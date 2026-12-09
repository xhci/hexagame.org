// What a click on the board would do for the player looking at it. The
// board's drawing asks, to show what can be clicked; so do the side panel and
// the click itself.

import {
  type GameView,
  type Hand,
  OUTPOST_COST,
  PATH_COST,
  TOWN_COST,
  canBuildLink,
  canBuildOutpost,
  canPickUp,
  cornerOpen,
  hasPiece,
  hasResources,
  pickable,
} from '../../shared/game.ts';
import type { Spot } from './state.ts';

export interface Move {
  action: string;
  label: string;
  /** What its button in the side panel says to a screen reader while the move is on its way. */
  busy?: string;
  cost?: Partial<Hand>;
  affordable: boolean;
}

/** What the viewing player could do with a board element right now, if anything. */
export function moveFor(v: GameView, spot: Spot): Move | null {
  if (v.active !== v.you) return null;
  const can = (cost: Partial<Hand>) => hasResources(v.hand, cost);
  const { kind, index } = spot;
  if (v.phase === 'setup') {
    if (v.setupCorner === null) {
      return kind === 'corner' && cornerOpen(v, index)
        ? { action: 'place', label: 'Place starting Outpost here', affordable: true }
        : null;
    }
    // Both pieces are down: nothing more to place until the turn ends.
    if (typeof v.setupLink === 'number') return null;
    const l = kind === 'link' ? v.links[index] : null;
    return l && l.owner === null && (l.a === v.setupCorner || l.b === v.setupCorner)
      ? { action: 'link', label: 'Place starting Path here', affordable: true }
      : null;
  }
  if (v.phase !== 'play' || v.discards.some(Boolean)) return null;
  if (v.mustRaid) {
    return kind === 'tile' && v.raider !== index
      ? { action: 'raider', label: 'Move Raider and resolve theft', affordable: true }
      : null;
  }
  if (!v.rolled && !v.freePaths) return null;
  if (kind === 'link' && canBuildLink(v, index, v.you) && hasPiece(v, v.you, 'path')) {
    return {
      action: 'link',
      label: v.freePaths ? 'Build free Path' : 'Build Path',
      busy: v.freePaths ? 'Building free Path…' : 'Building Path…',
      cost: v.freePaths ? undefined : PATH_COST,
      affordable: !!v.freePaths || can(PATH_COST),
    };
  }
  if (v.freePaths) return null;
  if (kind === 'corner') {
    const corner = v.corners[index];
    if (canBuildOutpost(v, index, v.you) && hasPiece(v, v.you, 'outpost')) {
      return {
        action: 'build',
        label: 'Build Outpost',
        busy: 'Building Outpost…',
        cost: OUTPOST_COST,
        affordable: can(OUTPOST_COST),
      };
    }
    if (corner.owner === v.you && !corner.town && hasPiece(v, v.you, 'town')) {
      return {
        action: 'upgrade',
        label: 'Upgrade to Town',
        busy: 'Upgrading to Town…',
        cost: TOWN_COST,
        affordable: can(TOWN_COST),
      };
    }
  }
  return null;
}

/** Whether the viewing player can pick this piece up again. */
export function canTakeBack(v: GameView, { kind, index }: Spot): boolean {
  return v.active === v.you && kind !== 'tile' && canPickUp(v, v.you, kind, index);
}

/**
 * Whether a click on this spot or piece does anything: places or builds a piece the
 * player can pay for, picks up one placed this turn or opens its panel, or chooses
 * the Raider's tile. Only these show a hand under the pointer; a click on anything
 * else only lets go of the spot selected.
 */
export function clickable(v: GameView, spot: Spot): boolean {
  if (moveFor(v, spot)?.affordable) return true;
  if (spot.kind === 'tile' || v.active !== v.you) return false;
  return v.phase === 'setup' ? canTakeBack(v, spot) : v.phase === 'play' && pickable(v, spot.kind, spot.index);
}

/**
 * Whether a click on a piece placed this turn opens its panel, where a click on
 * one otherwise picks it up: an Outpost the player could also pay to make a
 * Town, so they choose which, or a piece one placed since depends on, so the
 * panel says why it can't be picked up yet.
 */
export function asksFirst(v: GameView, spot: Spot): boolean {
  const mine = v.phase === 'play' && v.active === v.you;
  if (!mine || spot.kind === 'tile' || !pickable(v, spot.kind, spot.index)) return false;
  return !canTakeBack(v, spot) || !!moveFor(v, spot)?.affordable;
}

export function pickUpLabel(v: GameView, { kind, index }: Spot): string {
  if (kind === 'link') return 'Pick up Path';
  return v.corners[index].town ? 'Turn back into an Outpost' : 'Pick up Outpost';
}

/** What the button of `pickUpLabel` says to a screen reader while its move is on its way. */
export function pickingUpLabel(v: GameView, { kind, index }: Spot): string {
  if (kind === 'link') return 'Picking up Path…';
  return v.corners[index].town ? 'Turning back into an Outpost…' : 'Picking up Outpost…';
}
