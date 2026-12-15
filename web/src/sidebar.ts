// The player's own column: their resources and the pieces they have left,
// the panel for a spot chosen on the board, the forms that trade with a
// player and with the supply, and the game log. A phone has no column: it
// takes the same parts one by one and puts each where it has room.

import {
  type GameView,
  type PieceKind,
  type Resource,
  PIECE_LIMITS,
  RESOURCES,
  YIELD,
  cornerOpen,
  pickable,
  piecesLeft,
  supplyRate,
} from '../../shared/game.ts';
import { esc, resourceMarks } from './html.ts';
import { canTakeBack, moveFor, pickUpLabel, pickingUpLabel } from './moves.ts';
import { RESOURCE_COLOR, TERRAIN } from './palette.ts';
import { promptNeedsYou } from './prompts.ts';
import { referenceCards } from './reference-cards.ts';
import { moveButton } from './sending.ts';
import { type Spot, draft, ui } from './state.ts';
import {
  tradeAmountLimit,
  tradeListLock,
  tradeNumberProblem,
  tradeProblem,
  tradeShortfall,
  tradingOpen,
} from './trade.ts';

// ------------------------------------------------------ resources, pieces ---

const PIECES: [kind: PieceKind, name: string, atNone: string][] = [
  ['path', 'Path', ''],
  ['outpost', 'Outpost', ' Upgrading one to a Town gives it back.'],
  ['town', 'Town', ''],
];

/** The player's hand, with what each resource just gained or lost beside it for a few seconds. */
function handChips(v: GameView): string {
  return RESOURCES.map(r => {
    const gain = ui.resourceGains[r];
    const amount = gain && gain.expires > Date.now() ? gain.amount : 0;
    const change = amount > 0 ? ' resource-received' : amount < 0 ? ' resource-spent' : '';
    const said = `${amount > 0 ? 'Received' : 'Used or lost'} ${Math.abs(amount)} ${r}`;
    const sign = amount > 0 ? '+' : '−';
    const badge = amount
      ? `<span class="resource-gain" role="status" aria-label="${said}">${sign}${Math.abs(amount)}</span>`
      : '';
    return (
      `<span class="chip${change}" data-resource-gain="${r}" style="--c:${RESOURCE_COLOR[r]}">` +
      `<b>${v.hand[r]}</b> ${r}${badge}</span>`
    );
  }).join('');
}

/** What a raid or Resource Seizure took from the player or gave them, or '' when there is nothing to say. */
export function theftNote(): string {
  return ui.theftMessage ? `<p class="resource-loss" role="status">${esc(ui.theftMessage)}</p>` : '';
}

/**
 * The player's resources. With `alone`, only those: a phone keeps the hand in
 * view at the bottom of its screen, and has the pieces left and the news of
 * a theft elsewhere.
 */
export function resourcesPanel(v: GameView, alone = false): string {
  return (
    `<section class="my-resources-panel"><h2>Your resources</h2><div class="chips">${handChips(v)}</div>` +
    (alone ? '' : piecesLeftRow(v) + theftNote()) +
    '</section>'
  );
}

/** The viewer's own pieces not yet on the board, under their resources. */
export function piecesLeftRow(v: GameView): string {
  const pieces = PIECES.map(([kind, name, atNone]) => {
    const n = piecesLeft(v, v.you, kind);
    const limit = PIECE_LIMITS[kind];
    const about = n
      ? `${n} of your ${limit} ${name}s left to place.`
      : `All ${limit} of your ${name}s are on the board.${atNone}`;
    return `<span class="piece${n ? '' : ' none'}" title="${about}"><b>${n}</b> ${name}${n === 1 ? '' : 's'}</span>`;
  }).join('');
  return `<p class="pieces-left"><span class="pieces-label">To place</span>${pieces}</p>`;
}

// ------------------------------------------------------- the chosen spot ---

/** What a spot is, for its panel: a heading, what a corner produces, and lines of text (empty ones are left out). */
interface SpotFacts {
  title: string;
  production?: string;
  facts: string[];
}

function describeSpot(v: GameView, { kind, index }: Spot): SpotFacts {
  const ownerOf = (owner: number) => esc(v.players[owner].name);
  if (kind === 'tile') {
    const tile = v.tiles[index];
    const resource = YIELD[tile.terrain];
    return {
      title: TERRAIN[tile.terrain].name,
      facts: [resource ? `yields ${resource} on a ${tile.die}` : 'yields nothing', v.raider === index ? 'Raider' : ''],
    };
  }
  if (kind === 'link') {
    const link = v.links[index];
    return {
      title: link.owner === null ? 'Path' : `Path of ${ownerOf(link.owner)}`,
      facts: [link.owner === null ? 'No path yet' : ''],
    };
  }
  const corner = v.corners[index];
  const post = v.posts.find(post => post.corners.includes(index));
  const rate = post?.resource ? `2 ${post.resource}` : '3 of any one resource';
  return {
    title: corner.owner === null ? 'Tile corner' : `${corner.town ? 'Town' : 'Outpost'} of ${ownerOf(corner.owner)}`,
    production: cornerProduction(v, index),
    facts: [
      post ? `Trading Post: trade ${rate} for 1 other resource with your Outpost or Town here` : '',
      corner.owner === null && !cornerOpen(v, index) ? 'Too close to another structure.' : '',
    ],
  };
}

/** The resources a corner's tiles yield, each with the rolls that pay it. */
function cornerProduction(v: GameView, index: number): string {
  const tiles = v.corners[index].tiles;
  const yields = RESOURCES.map(resource => ({
    resource,
    rolls: tiles.filter(t => YIELD[v.tiles[t].terrain] === resource).map(t => v.tiles[t].die),
  })).filter(item => item.rolls.length);
  if (!yields.length) return '<p>No resource production.</p>';
  const resources = yields
    .map(
      ({ resource, rolls }) =>
        `<span class="production-resource" style="--c:${RESOURCE_COLOR[resource]}"><i aria-hidden="true"></i>` +
        `${resource}<strong>${rolls.join(', ')}</strong></span>`,
    )
    .join('');
  return (
    '<div class="corner-production"><span class="production-label">Produces on rolls</span>' +
    `<div class="production-resources">${resources}</div></div>`
  );
}

/** Whether the chosen spot holds a piece this player placed this turn. */
function selectedOwnPiece(v: GameView): boolean {
  const spot = ui.selected;
  return !!spot && spot.kind !== 'tile' && pickable(v, spot.kind, spot.index);
}

/**
 * The panel for the spot chosen on the board, shown when there is something
 * to do there: build on it, or pick up the piece placed on it this turn.
 */
export function selectionPanel(v: GameView): string {
  const spot = ui.selected;
  if (!spot || v.phase === 'setup') return '';
  const move = moveFor(v, spot);
  const building = move?.affordable && move.action !== 'raider' ? move : null;
  const built = v.phase === 'play' && v.active === v.you && selectedOwnPiece(v);
  if (!building && !built) return '';
  const { title, production = '', facts } = describeSpot(v, spot);
  let build = '';
  if (building) {
    const cost = building.cost ? `<div class="build-cost">${resourceMarks(building.cost)}</div>` : '';
    build = moveButton(building.action, { label: building.label, busy: building.busy, classes: 'primary' }) + cost;
  }
  let pickUp = '';
  if (built) {
    const free = canTakeBack(v, spot);
    pickUp =
      moveButton('pickup', {
        label: pickUpLabel(v, spot),
        busy: pickingUpLabel(v, spot),
        can: free,
        data: { kind: spot.kind, index: spot.index },
      }) + (free ? '' : '<p>Pick up the piece that depends on it first.</p>');
  }
  return (
    `<section class="selection-panel"><h2>${title}</h2>${production}` +
    facts
      .filter(Boolean)
      .map(fact => `<p>${fact}</p>`)
      .join('') +
    build +
    pickUp +
    '</section>'
  );
}

/** A reminder that a piece placed this turn can be picked up, unless the panel for one is open. */
export function takeBackHint(v: GameView): string {
  if (v.phase !== 'play' || v.active !== v.you || !v.builds?.length || selectedOwnPiece(v)) return '';
  return (
    '<p class="takeback-hint">Changed your mind? Click a piece you just placed to pick it up. ' +
    'Trading, Progress Cards and ending your turn make it permanent.</p>'
  );
}

// ------------------------------------------------------------------ trades ---

/** An option's colors, its resource's, which the list shows it in. */
const optionColors = (r: Resource) => `style="background-color:${RESOURCE_COLOR[r]};color:#172925"`;

/**
 * One row of the offer form: for each resource, a list of how many to give or
 * to ask for. While the offer is on its way, they show what it asks and can't
 * be changed: the form keeps it until its answer, for a refusal to leave it.
 * A list with nothing to choose can't be opened either, and says why to a
 * pointer over it and to a screen reader (`tradeListLock`). The list that has
 * the focus stays open until the page is drawn without it (`ui.heldList`).
 * A number that can't be had any more stays, crossed and in the error colors,
 * and its list says why the same way (`tradeNumberProblem`).
 */
function bundleInputs(v: GameView, side: 'give' | 'want'): string {
  const sending = ui.pending?.message.action === 'offer';
  return RESOURCES.map(r => {
    const value = draft[side][r];
    const limit = tradeAmountLimit(v, side, r, draft.give, draft.want);
    const why = ui.heldList === `${side} ${r}` ? '' : tradeListLock(v, side, r, draft.give, draft.want);
    const locked = sending || why ? ' disabled' : '';
    const past = tradeNumberProblem(v, side, r, draft.give, draft.want);
    const hint = why || past ? ` title="${why || past}"` : '';
    const options = Array.from(
      { length: limit + 1 },
      (_, n) => `<option ${optionColors(r)} value="${n}" ${n === value ? 'selected' : ''}>${n}</option>`,
    ).join('');
    // A number chosen earlier that can no longer be had stays, marked, until the player changes it.
    // The closed list has room for the number and no more, so the stylesheet marks it (`.past`).
    const stale = past
      ? `<option value="${value}" selected disabled aria-label="${value}, unavailable">${value}</option>`
      : '';
    return (
      `<label class="qty${why ? ' empty' : ''}${past ? ' past' : ''}"${hint} style="--c:${RESOURCE_COLOR[r]}">` +
      `<select aria-label="${side === 'give' ? 'Give' : 'Request'} ${r}"${hint} data-draft="${side}" data-resource="${r}"${locked}>` +
      `${options}${stale}</select></label>`
    );
  }).join('');
}

/** The form that offers a trade to the other players. */
function playerTrades(v: GameView): string {
  const context =
    v.active === v.you
      ? ''
      : `<p class="trade-context">It’s <b>${esc(v.players[v.turn].name)}</b>’s turn, ` +
        'so you can only trade with them.</p>';
  const problem = tradeProblem(v, draft.give, draft.want);
  const heads = RESOURCES.map(r => `<span class="trade-resource">${r}</span>`).join('');
  const shortfall = tradeShortfall(v, draft.give, draft.want) ? ' class="shortfall"' : '';
  const label = v.offers.some(o => o.from === v.you) ? 'Replace your offer' : 'Post offer';
  return (
    `<section><h2>Player trades</h2>${context}` +
    '<div class="trade-form" aria-label="Offer a player trade"><h3>Make an offer</h3>' +
    `<div class="trade-grid"><span></span>${heads}` +
    `<span class="trade-side">Give</span>${bundleInputs(v, 'give')}` +
    `<span class="trade-side">Want</span>${bundleInputs(v, 'want')}</div>` +
    `<p id="trade-feedback" role="status"${shortfall}>${problem}</p>` +
    `${moveButton('offer', { label, busy: 'Posting…', can: !problem })}</div>` +
    '</section>'
  );
}

/** The trade with the supply at one rate, if any of the player's resources trade at it. */
function supplyOption(v: GameView, rate: number): string {
  const eligible = RESOURCES.filter(r => supplyRate(v, v.you, r) === rate);
  if (!eligible.length) return '';
  const { give, get } = draft.supplyTrades[rate];
  const available = v.active === v.you && tradingOpen(v) && v.hand[give] >= rate && v.supply[get] > 0;
  const giveOptions = eligible
    .map(
      r =>
        `<option ${optionColors(r)} value="${r}" ${r === give ? 'selected' : ''} ${v.hand[r] < rate ? 'disabled' : ''}>` +
        `${r} (${v.hand[r]} held)</option>`,
    )
    .join('');
  const getOptions = RESOURCES.filter(r => r !== give)
    .map(
      r =>
        `<option ${optionColors(r)} value="${r}" ${r === get ? 'selected' : ''} ${v.supply[r] ? '' : 'disabled'}>` +
        `${r}${v.supply[r] ? '' : ' (empty)'}</option>`,
    )
    .join('');
  const select = (said: string, chosen: Resource, key: 'supplyGive' | 'supplyGet', options: string) =>
    `<select class="resource-select" style="--c:${RESOURCE_COLOR[chosen]}" aria-label="${said} resource at ${rate}:1"` +
    ` data-draft="${key}" data-resource="${rate}">${options}</select>`;
  return (
    `<div class="supply-option${rate < 4 ? ' discounted' : ''}">` +
    `<div class="supply-offer"><strong>${rate}:1 ${rate < 4 ? 'Trading Post' : 'Supply trade'}</strong>` +
    `<span>${eligible.join(', ')}</span></div>` +
    '<div class="row">' +
    `<label>Give ${rate}${select('Give', give, 'supplyGive', giveOptions)}</label>` +
    `<label>Get 1${select('Receive', get, 'supplyGet', getOptions)}</label>` +
    moveButton('supply', {
      label: 'Trade',
      busy: 'Trading…',
      can: available,
      data: { rate },
      ariaLabel: `Trade ${rate} ${give} for 1 ${get}`,
      busyAriaLabel: `Trading ${rate} ${give} for 1 ${get}…`,
    }) +
    '</div></div>'
  );
}

function supplyTrades(v: GameView): string {
  const options = [4, 3, 2].map(rate => supplyOption(v, rate)).join('');
  return `<section class="supply-options"><h2>Supply trades</h2>${options}</section>`;
}

// ----------------------------------------------------------------- the log ---

export function gameLog(v: GameView): string {
  const lines = [...v.log]
    .reverse()
    .map(line => `<li>${esc(line)}</li>`)
    .join('');
  return (
    `<details class="compact-details log-panel" data-panel="log" ${ui.expandedPanels.has('log') ? 'open' : ''}>` +
    `<summary>Game log</summary><ol class="log">${lines}</ol></details>`
  );
}

/** Why the player's last action was refused, unless a prompt that waits for them says it. */
export function refusalNotice(v: GameView): string {
  return ui.notice && !promptNeedsYou(v) ? `<div class="notice" role="alert">${esc(ui.notice)}</div>` : '';
}

/** The forms that trade with a player and with the supply. A game has them once it is in play. */
export function tradeForms(v: GameView): string {
  return v.phase === 'play' ? playerTrades(v) + supplyTrades(v) : '';
}

/** `narrow` says the window has no left column, so the cards that are only read go here, above the log. */
export function sidebar(v: GameView, narrow: boolean): string {
  return (
    refusalNotice(v) +
    resourcesPanel(v) +
    selectionPanel(v) +
    takeBackHint(v) +
    tradeForms(v) +
    (narrow ? referenceCards(v) : '') +
    gameLog(v)
  );
}
