// The cards that are read and never acted on: the shared supply, what each
// thing costs to build, and what is worth Points. A wide window has them in
// its left column; a narrow one puts them above the game log.

import {
  type GameView,
  type Hand,
  type Resource,
  OUTPOST_COST,
  PATH_COST,
  PROGRESS_COST,
  RESOURCES,
  TOWN_COST,
  WIN_POINTS,
} from '../../shared/game.ts';
import { chip } from './html.ts';
import { RESOURCE_COLOR } from './palette.ts';

const COSTS: [string, Partial<Hand>][] = [
  ['Path', PATH_COST],
  ['Outpost', OUTPOST_COST],
  ['Town upgrade', TOWN_COST],
  ['Progress Card', PROGRESS_COST],
];

const POINTS: [string, number][] = [
  ['Outpost', 1],
  ['Town', 2],
  ['Longest Pathway', 2],
  ['Strongest Force', 2],
  ['Achievement Card', 1],
];

function sharedSupplyPanel(v: GameView): string {
  const chips = RESOURCES.map(r => chip(r, v.supply[r])).join('');
  return (
    '<section class="shared-panel" aria-label="Shared supply"><h2>Shared supply</h2>' +
    `<div class="chips">${chips}</div></section>`
  );
}

function costsPanel(): string {
  // A column for each resource, so a resource is in the same place in every row.
  const heads = RESOURCES.map(r => `<th scope="col">${r}</th>`).join('');
  const cell = (cost: Partial<Hand>, r: Resource) =>
    cost[r] ? `<td><i style="background:${RESOURCE_COLOR[r]}" aria-hidden="true"></i>${cost[r]}</td>` : '<td></td>';
  const rows = COSTS.map(
    ([name, cost]) => `<tr><th scope="row">${name}</th>${RESOURCES.map(r => cell(cost, r)).join('')}</tr>`,
  ).join('');
  return (
    '<section class="costs-panel" aria-label="Building costs"><h2>Building costs</h2>' +
    `<table><thead><tr><td></td>${heads}</tr></thead><tbody>${rows}</tbody></table></section>`
  );
}

function pointsPanel(): string {
  const rows = POINTS.map(
    ([name, points]) => `<div><dt>${name}</dt><dd>${points} ${points === 1 ? 'point' : 'points'}</dd></div>`,
  ).join('');
  return (
    `<section class="points-panel" aria-label="Points"><h2>Points</h2><dl>${rows}</dl>` +
    `<p>First to ${WIN_POINTS} on their own turn wins.</p></section>`
  );
}

/** Shared supply, Building costs and Points. */
export function referenceCards(v: GameView): string {
  return sharedSupplyPanel(v) + costsPanel() + pointsPanel();
}
