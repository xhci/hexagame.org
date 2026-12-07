// The player's Progress Cards: those in hand with what each does, those
// played, the choices an Action Card asks for, and the button that draws one.

import {
  type CardKind,
  type GameView,
  type Hand,
  type Resource,
  CARD_NAMES,
  PROGRESS_COST,
  RESOURCES,
  cardWaitsForRoll,
  emptyHand,
  hasResources,
  pendingActionProblem,
} from '../../shared/game.ts';
import { RESOURCE_COLOR } from './palette.ts';
import { draft, ui } from './state.ts';
import { tradingOpen } from './trade.ts';

const DESCRIPTIONS: Record<CardKind, string> = {
  cavalry: 'Move Raider; steal 1 resource.',
  seizure: 'Take all of one resource type.',
  freePaths: 'Build 2 free Paths.',
  discovery: 'Take any 2 resources.',
  achievement: '1 Point · Auto-reveals to win.',
};

/** The two resources chosen for Resource Discovery, as a bundle. */
export function discoveryBundle(): Hand {
  const bundle = emptyHand();
  for (const choice of ui.discoveryChoices) {
    if (choice) bundle[choice]++;
  }
  return bundle;
}

/** Whether both resources are chosen and the supply has them. */
export function discoveryValid(v: GameView): boolean {
  return ui.discoveryChoices.every(Boolean) && hasResources(v.supply, discoveryBundle());
}

function resourceOptions(chosen: Resource): string {
  return RESOURCES.map(r => `<option value="${r}"${r === chosen ? ' selected' : ''}>${r}</option>`).join('');
}

/** The unplayed cards of one kind, as one card with their number. `blocked` says why none can be played now. */
function unplayedCard(v: GameView, kind: CardKind, blocked: string): string {
  const copies = v.progressCards
    .map((card, index) => ({ card, index }))
    .filter(({ card }) => !card.revealed && card.kind === kind);
  // The copy its button plays: one that wasn't drawn this turn, if there is one.
  const { card: c, index: i } = copies.find(({ card }) => card.bought !== v.turnNumber) ?? copies[0];
  const justDrawn = copies.some(({ index }) => index === ui.drawnCardIndex);
  const displayId = justDrawn ? ui.drawnCardIndex : i;
  const name = `${CARD_NAMES[kind]}${copies.length > 1 ? ` ×${copies.length}` : ''}`;
  const tags = justDrawn ? '<span class="card-tag">Just drawn</span>' : '';
  if (kind === 'achievement') {
    const worth = `${copies.length} ${copies.length === 1 ? 'Point' : 'Points'} · hidden`;
    return (
      `<article id="progress-card-${displayId}" data-card-kind="achievement" class="progress-card point-card"` +
      ` tabindex="-1" title="${DESCRIPTIONS.achievement}"><h3>${name}</h3>${tags}` +
      `<span class="card-worth">${worth}</span></article>`
    );
  }
  const waits = v.phase === 'play' && c.bought === v.turnNumber;
  // With nothing else in the way, a card that places pieces still waits for the roll, as every piece does.
  const afterRoll = !waits && !blocked && v.phase === 'play' && cardWaitsForRoll(v, kind);
  const reason = waits
    ? 'Drawn this turn · playable on your next turn'
    : afterRoll
      ? 'Places pieces · playable after you roll'
      : blocked;
  const wait = waits ? 'Next turn' : afterRoll ? 'After roll' : '';
  const unplayable = reason ? `disabled title="${reason}"` : '';
  const play =
    v.phase === 'play'
      ? `<button class="primary" data-act="playCard" aria-label="Play ${CARD_NAMES[kind]}" data-card="${i}" ` +
        `${unplayable}>Play</button>`
      : '';
  return (
    `<article id="progress-card-${displayId}" data-card-kind="${kind}" class="progress-card" tabindex="-1">` +
    `<details data-card-toggle="${kind}" ${ui.collapsedCards.has(kind) ? '' : 'open'}>` +
    `<summary><h3>${name}</h3>${tags}${wait ? `<span class="card-tag">${wait}</span>` : ''}</summary>` +
    `<p class="progress-description">${DESCRIPTIONS[kind]}</p></details>` +
    play +
    '</article>'
  );
}

/** The cards the player has played or shown, under a heading that opens and closes. */
function playedCards(v: GameView): string {
  const played = v.progressCards.filter(c => c.revealed);
  if (!played.length) return '';
  const items = [...new Set(played.map(c => c.kind))].map(kind => {
    const count = played.filter(card => card.kind === kind).length;
    const copies = count > 1 ? ` ×${count}` : '';
    const worth = kind === 'achievement' ? ` · ${count} ${count === 1 ? 'Point' : 'Points'}` : '';
    return (
      `<li class="revealed-card" data-card-kind="${kind}" title="${DESCRIPTIONS[kind]}">` +
      `${CARD_NAMES[kind]}${copies}${worth}</li>`
    );
  });
  return (
    `<details class="revealed-hand" data-panel="played-cards" ${ui.expandedPanels.has('played-cards') ? 'open' : ''}>` +
    `<summary>Played / revealed · ${played.length}</summary>` +
    `<ul class="revealed-card-list">${items.join('')}</ul></details>`
  );
}

/** One of Resource Discovery's two choices: the resource chosen, and the list to choose it from. */
function discoveryPicker(v: GameView, index: number): string {
  const chosen = ui.discoveryChoices[index];
  const shown = chosen
    ? `<i style="background:${RESOURCE_COLOR[chosen]}" aria-hidden="true"></i>${chosen}`
    : 'Choose resource';
  const options = RESOURCES.map(r => {
    // The other choice may already have taken the supply's last one.
    const available = v.supply[r] - (ui.discoveryChoices[1 - index] === r ? 1 : 0);
    const gone = available <= 0 ? 'disabled' : '';
    return (
      `<button type="button" data-act="chooseDiscovery" data-slot="${index}" data-resource="${r}" ${gone}>` +
      `<i style="background:${RESOURCE_COLOR[r]}" aria-hidden="true"></i><span>${r}</span>` +
      `<small>${Math.max(0, available)} available</small></button>`
    );
  }).join('');
  return (
    `<div><span class="resource-picker-label" id="resource-label-${index}">Resource ${index + 1}</span>` +
    '<details class="resource-picker">' +
    `<summary aria-labelledby="resource-label-${index} resource-choice-${index}">` +
    `<span id="resource-choice-${index}">${shown}</span></summary>` +
    `<div class="resource-picker-options">${options}</div></details></div>`
  );
}

/** What Resource Seizure or Resource Discovery asks before it is played, once its Play button is pressed. */
function cardChoices(v: GameView): string {
  if (ui.selectedCard === null) return '';
  const card = v.progressCards[ui.selectedCard];
  if (card?.kind !== 'seizure' && card?.kind !== 'discovery') return '';
  const pickers = ui.discoveryChoices.map((_, index) => discoveryPicker(v, index)).join('');
  const choices =
    card.kind === 'seizure'
      ? `<label>Choose one resource type<select data-draft="seizure">${resourceOptions(draft.seizure)}</select></label>`
      : `<p>Choose two resources from the supply.</p><div class="discovery-choices">${pickers}</div>`;
  const validChoice = card.kind !== 'discovery' || discoveryValid(v);
  return (
    `<div class="trade-form card-options"><h3>Play ${CARD_NAMES[card.kind]}</h3>` +
    choices +
    `<div class="row"><button class="primary" data-act="confirmCard" ${validChoice ? '' : 'disabled'}>Play</button>` +
    '<button data-act="cancelCard">Cancel</button></div></div>'
  );
}

export function progressPanel(v: GameView): string {
  if (v.phase !== 'play' && v.phase !== 'over') return '';
  const myTurn = v.active === v.you;
  const clear = pendingActionProblem(v) === null;
  const free = myTurn && tradingOpen(v);
  const unplayed = v.progressCards.filter(c => !c.revealed);
  // Why no Action Card can be played just now. It is the same for every card, so it is said once.
  const blocked = !myTurn
    ? 'Playable on your turn'
    : v.actionPlayed
      ? 'You already played an Action Card this turn'
      : !clear
        ? 'Finish the pending action first'
        : '';
  // One card for each kind in hand, Achievement Cards last.
  const unplayedKinds = [...new Set(unplayed.map(c => c.kind))].sort(
    (a, b) => Number(a === 'achievement') - Number(b === 'achievement'),
  );
  const sayBlocked = blocked && v.phase === 'play' && unplayedKinds.some(kind => kind !== 'achievement');
  const canDraw = free && v.deckCount && hasResources(v.hand, PROGRESS_COST);
  return [
    '<section class="progress-hand" aria-label="Your Progress Cards">',
    `<h2>Your Progress Cards · ${unplayed.length} in hand</h2>`,
    unplayed.length ? '' : '<p class="empty-hand">No unplayed cards.</p>',
    sayBlocked ? `<p class="card-status">${blocked}</p>` : '',
    '<div class="progress-card-grid">',
    ...unplayedKinds.map(kind => unplayedCard(v, kind, blocked)),
    '</div>',
    playedCards(v),
    cardChoices(v),
    '<div class="draw-progress">',
    `<button data-act="buyProgress" ${canDraw ? '' : 'disabled'}>Draw card · ${v.deckCount} left</button>`,
    '</div></section>',
  ].join('');
}
