// The colors the page draws with, and the names it shows beside them.
// style.css has the rest: these are the ones the script puts into markup.

import type { Resource, Terrain } from '../../shared/game.ts';

/** A player's color, by the number the game gives their seat. */
export const PLAYER_COLORS = ['#c8433b', '#286fbe', '#e98b25', '#9d7fc4'];
export const PLAYER_COLOR_NAMES = ['Red', 'Blue', 'Orange', 'Lavender'];

export const TERRAIN: Record<Terrain, { name: string; color: string }> = {
  clayHills: { name: 'Clay Hills', color: '#c98c5a' },
  timberlands: { name: 'Timberlands', color: '#587a49' },
  fiberMeadows: { name: 'Fiber Meadows', color: '#afd17b' },
  grainFields: { name: 'Grain Fields', color: '#e5c45d' },
  rockyHighlands: { name: 'Rocky Highlands', color: '#a6a8ac' },
  barrenLand: { name: 'Barren Land', color: '#cfb998' },
};

/** A resource has the color of the terrain that yields it. */
export const RESOURCE_COLOR: Record<Resource, string> = {
  clay: TERRAIN.clayHills.color,
  timber: TERRAIN.timberlands.color,
  fiber: TERRAIN.fiberMeadows.color,
  grain: TERRAIN.grainFields.color,
  rock: TERRAIN.rockyHighlands.color,
};
