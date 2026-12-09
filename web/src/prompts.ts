// The steps of a game that have instructions or controls of their own, at the
// top of the side column: placing the starting pieces, discarding after a 7,
// moving the Raider, and answering trade offers.

import {
  type GameView,
  type Offer,
  type Resource,
  OFFER_TTL_MS,
  RESOURCES,
  awaitsAnswer,
  handSize,
  hasResources,
  raidVictims,
} from '../../shared/game.ts';
import { andList, esc, resourceMarks } from './html.ts';
import { RESOURCE_COLOR, TERRAIN } from './palette.ts';
import { moveButton } from './sending.ts';
import { draft, ui } from './state.ts';
import { offerNeedsYou, offerShortfalls, tradingOpen } from './trade.ts';

/**
 * A step that has instructions or controls of its own, in the side column:
 * placing starting pieces, discarding, moving the Raider. Its heading names
 * the step as the turn panel does. It has one of three looks. 'plain' only
 * reports. 'yours' is this player's step of their own turn, outlined like
 * their turn panel. 'blocking' is a step that stops the game for everyone
 * until this player takes it, filled in the warning color. The last two say
 * why the player's last action was refused, and one with an `id` takes the
 * focus.
 */
function prompt(
  kind: 'setup' | 'discard' | 'raider',
  heading: string,
  body: string,
  look: 'plain' | 'yours' | 'blocking',
  id = '',
): string {
  const needsYou = look !== 'plain';
  const role = id ? `id="${id}" tabindex="-1"` : needsYou ? '' : 'role="status"';
  const classes = `prompt ${kind}-prompt${needsYou ? ' needs-you' : ''}${look === 'blocking' ? ' blocking' : ''}`;
  const refusal = needsYou && ui.notice ? `<div class="notice">${esc(ui.notice)}</div>` : '';
  return `<section ${role} class="${classes}" aria-labelledby="${kind}-heading">
    <h2 id="${kind}-heading">${heading}</h2>${body}${refusal}</section>`;
}

/** Whether a prompt is waiting for this player. It then shows the notice, beside the action it is about. */
export function promptNeedsYou(v: GameView): boolean {
  const mine = v.active === v.you;
  if (v.phase === 'setup') return mine;
  return v.phase === 'play' && (!!v.discards[v.you] || (v.mustRaid && mine && !v.discards.some(Boolean)));
}

// ----------------------------------------------------------------- setup ---

/** The step of a setup turn, as the turn panel and the setup prompt name it. */
export function setupStepName(v: GameView): string {
  const mine = v.active === v.you;
  if (typeof v.setupLink === 'number') return mine ? 'End your turn' : 'About to end turn';
  if (v.setupCorner !== null) return mine ? 'Place a Path' : 'Placing a Path';
  return mine ? 'Place an Outpost' : 'Placing an Outpost';
}

/** How to place the starting pieces, or which round of setup the others are in. */
export function setupPrompt(v: GameView): string {
  if (v.phase !== 'setup') return '';
  const round = v.setupStep < v.players.length ? 1 : 2;
  if (v.active !== v.you) {
    const rule =
      round === 1
        ? 'Each player places an Outpost and a Path beside it. Round 2 goes in reverse order.'
        : 'Reverse order. An Outpost placed in this round gives its player a card from each tile beside it.';
    return prompt('setup', `Setup · round ${round} of 2`, `<p>${rule}</p>`, 'plain');
  }
  const firstPiece =
    round === 1
      ? 'Both starting pieces are free, and you can move them until you end your turn.'
      : 'You get a card from each tile beside it.';
  const how =
    typeof v.setupLink === 'number'
      ? 'Happy with both? Press End turn. To move a piece, click it on the board; ' +
        'picking up the Outpost takes its Path too.'
      : v.setupCorner !== null
        ? 'Click a highlighted edge beside your new Outpost. To move the Outpost, click it to pick it up.'
        : `Click a highlighted corner on the board. ${firstPiece}`;
  // The space between the two is for a phone, which runs them together on one line.
  const body =
    `<p>${how}</p> ` +
    `<p class="prompt-note">Setup · round ${round} of 2${round === 2 ? ' · reverse order' : ''}</p>` +
    (ui.pending ? '<p role="status">Sending your move…</p>' : '');
  return prompt('setup', setupStepName(v), body, 'yours');
}

// ----------------------------------------------------- discarding on a 7 ---

/** How far the player is with choosing the cards to give up, and whether the choice can be sent. */
export function discardProgress(v: GameView): { text: string; valid: boolean } {
  const required = v.discards[v.you];
  const selected = handSize(draft.discard);
  const valid = selected === required && RESOURCES.every(r => draft.discard[r] <= v.hand[r]);
  const remaining = required - selected;
  const todo = remaining > 0 ? `Choose ${remaining} more` : remaining < 0 ? `Remove ${-remaining}` : 'Ready to discard';
  return { valid, text: `${selected} of ${required} selected · ${todo}` };
}

/** The most of a resource the player can still choose to give up. */
export function discardLimit(v: GameView, resource: Resource): number {
  const otherSelected = handSize(draft.discard) - draft.discard[resource];
  return Math.max(0, Math.min(v.hand[resource], v.discards[v.you] - otherSelected));
}

export function discardPrompt(v: GameView): string {
  if (v.phase !== 'play' || !v.discards.some(Boolean)) return '';
  const required = v.discards[v.you];
  if (!required) {
    const names = v.players.filter((_, i) => v.discards[i]).map(p => esc(p.name));
    const waiting = `<p><strong>${andList(names)}</strong> must discard before the Raider moves.</p>`;
    return prompt('discard', 'Waiting for discards', waiting, 'plain');
  }
  const progress = discardProgress(v);
  const amounts = RESOURCES.map(r => {
    const limit = discardLimit(v, r);
    const options = Array.from(
      { length: limit + 1 },
      (_, n) => `<option value="${n}" ${n === draft.discard[r] ? 'selected' : ''}>${n}</option>`,
    ).join('');
    const none = limit === 0 ? 'disabled' : '';
    return (
      `<label class="qty" style="--c:${RESOURCE_COLOR[r]}"><span class="discard-resource">${r}</span>` +
      `<span>${v.hand[r]} held</span>` +
      `<select aria-label="${r} to discard" data-draft="discard" data-resource="${r}" ${none}>` +
      `${options}</select></label>`
    );
  }).join('');
  const button = moveButton('discard', {
    label: `Discard ${required} cards`,
    busy: 'Discarding…',
    can: progress.valid,
    classes: 'primary',
  });
  const body = `<p role="alert">A 7 was rolled. Return ${required} cards to the supply.</p>
    <div class="qtys">${amounts}</div>
    <p id="discard-progress" role="status" aria-live="polite">${progress.text}</p>
    <div class="prompt-actions">${button}</div>`;
  return prompt('discard', `Discard ${required} cards`, body, 'blocking', 'required-discard');
}

// ------------------------------------------------------------ the Raider ---

/**
 * Whom the Raider steals from at `tile`: the player chosen from the list, or
 * the first it offers until one is. Null when no other player has a piece
 * beside the tile.
 */
export function raidVictim(v: GameView, tile: number): number | null {
  const victims = raidVictims(v, tile, v.you);
  return ui.raidVictim !== null && victims.includes(ui.raidVictim) ? ui.raidVictim : (victims[0] ?? null);
}

/** Where the Raider goes and whom it steals from. While another player moves it, the turn panel says so. */
export function raiderPrompt(v: GameView): string {
  if (v.phase !== 'play' || !v.mustRaid || v.discards.some(Boolean) || v.active !== v.you) return '';
  const tile = ui.raidDestination;
  const destination = tile === null ? null : v.tiles[tile];
  if (tile === null || !destination) {
    const how =
      '<p role="alert">Click a tile on the board to move the Raider there. ' +
      'That tile produces nothing while the Raider is on it.</p>';
    return prompt('raider', 'Move the Raider', how, 'blocking', 'required-raider');
  }
  const victims = raidVictims(v, tile, v.you);
  const cards = (n: number) => `${n} card${n === 1 ? '' : 's'}`;
  const where = `${TERRAIN[destination.terrain].name}${destination.die === null ? '' : ` · ${destination.die}`}`;
  // While the move is on its way, the list shows whom it names and can't be changed.
  const moving = ui.pending?.message.action === 'raider' ? ui.pending.message : null;
  const busy = moving ? 'disabled' : '';
  const chosen = moving ? moving.victim : raidVictim(v, tile);
  const options = victims
    .map(
      p =>
        `<option value="${p}"${p === chosen ? ' selected' : ''}>` +
        `${esc(v.players[p].name)} (${cards(v.players[p].cards)})</option>`,
    )
    .join('');
  // Marked as a form's list, so the page is drawn again around it while it has the focus.
  const theft = victims.length
    ? `<label>Steal a random card from<select id="victim" data-draft="victim" ${busy}>${options}</select></label>`
    : '<p>No other player has an Outpost or Town beside this tile, so no card is stolen.</p>';
  const buttons =
    moveButton('confirmRaid', {
      label: victims.length ? 'Move and steal' : 'Move the Raider',
      busy: 'Moving…',
      classes: 'primary',
    }) + `<button data-act="cancelRaid" ${busy}>Cancel</button>`;
  const note = 'Nothing moves until you press the button. Click another tile to choose it instead.';
  const body = `<div class="raider-confirmation" role="alertdialog" aria-label="Confirm Raider move" tabindex="-1">
    <p><strong>To ${where}</strong></p>
    ${theft}
    <div class="prompt-actions">${buttons}</div>
    <p class="prompt-note">${note}</p></div>`;
  return prompt('raider', 'Move the Raider', body, 'blocking', 'required-raider');
}

// ---------------------------------------------------------- trade offers ---

/**
 * A bar that drains over an offer's 60 seconds. Its animation runs the
 * whole lifetime of the offer, started part-way through, so re-rendering
 * never resets it.
 */
export function offerTimer(offer: Offer): string {
  if (offer.expiresAt === undefined) return '';
  const left = Math.max(0, offer.expiresAt - (Date.now() + ui.clockOffset));
  const run = `animation-duration:${OFFER_TTL_MS}ms;animation-delay:${left - OFFER_TTL_MS}ms`;
  return `<span class="offer-timer" title="Closes in ${Math.ceil(left / 1000)} s" style="${run}"></span>`;
}

/** Under an offer: who has answered it, where it is the player's own, and the buttons that answer or withdraw it. */
function offerAnswers(v: GameView, offer: Offer): string {
  const name = (i: number) => esc(v.players[i].name);
  const own = offer.from === v.you;
  const open = tradingOpen(v);
  const note = (text: string) => `<p class="offer-note">${text}</p>`;
  const actions = (buttons: string) => `<div class="offer-actions">${buttons}</div>`;
  const withdraw = (label: string, busy: string) => moveButton('cancelOffer', { label, busy, can: open });
  const reject = (label: string) =>
    moveButton('reject', { label, busy: 'Rejecting…', can: open, data: { offer: offer.id } });
  // Who lacks the cards, in red just above the buttons.
  const shortfalls = offerShortfalls(v, offer)
    .map(text => `<p class="offer-note shortfall">${esc(text)}</p>`)
    .join('');

  if (own && offer.from === v.turn) {
    // The active player's own offer: each of the others' answers, and a button to trade with one who accepted.
    const canGive = hasResources(v.hand, offer.give);
    const answers = v.players.map((p, i) => {
      if (i === v.you) return '';
      const accepted = offer.accepted?.includes(i);
      const answer = accepted ? 'Accepted' : offer.rejected?.includes(i) ? 'Rejected' : 'Waiting…';
      const trade = accepted
        ? moveButton('trade', {
            label: `Trade with ${name(i)}`,
            busy: 'Trading…',
            can: open && canGive && p.cards >= handSize(offer.want),
            data: { offer: offer.id, player: i },
            classes: 'primary',
          })
        : '';
      return (
        `<li class="${accepted ? 'accepted' : ''}"><span><b>${name(i)}</b> <small>${answer}</small></span>` +
        `${trade}</li>`
      );
    });
    return (
      `<ul class="offer-answers">${answers.join('')}</ul>` +
      shortfalls +
      actions(offer.accepted ? withdraw('Reject all', 'Rejecting…') : withdraw('Withdraw', 'Withdrawing…'))
    );
  }
  if (own) {
    return note(`Waiting for ${name(v.turn)}.`) + shortfalls + actions(withdraw('Withdraw', 'Withdrawing…'));
  }
  if (awaitsAnswer(v, offer, v.you)) {
    const canPay = hasResources(v.hand, offer.want);
    // Accepting the active player's offer is an answer; the active player accepting one makes the trade.
    const canGive = v.active !== v.you || v.players[offer.from].cards >= handSize(offer.give);
    const accept = moveButton('accept', {
      label: 'Accept',
      busy: 'Accepting…',
      can: open && canPay && canGive,
      data: { offer: offer.id },
      classes: 'primary',
    });
    return shortfalls + actions(accept + reject('Reject'));
  }
  if (offer.accepted?.includes(v.you)) {
    const waiting = note(`You accepted. ${name(offer.from)} chooses whom to trade with.`);
    return waiting + shortfalls + actions(reject('Reject instead'));
  }
  if (offer.rejected?.includes(v.you)) return note('You rejected this, or ran out of time.');
  return note(`Only ${name(v.turn)} can accept this.`);
}

/** One offer and what the player can do about it. */
function offerItem(v: GameView, offer: Offer): string {
  const who = offer.from === v.you ? 'You offer' : `<b>${esc(v.players[offer.from].name)}</b> offers`;
  const terms = `${who} ${resourceMarks(offer.give, ',')} for ${resourceMarks(offer.want, ',')}`;
  return `<li><p class="offer-terms">${terms}</p>${offerAnswers(v, offer)}${offerTimer(offer)}</li>`;
}

/** Every open offer, those that wait for this player first. */
export function tradePrompt(v: GameView): string {
  if (v.phase !== 'play' || !v.offers.length) return '';
  const waiting = v.offers.filter(o => offerNeedsYou(v, o));
  const offers = [...waiting, ...v.offers.filter(o => !waiting.includes(o))];
  const heading = `<h2>Trade offers<span role="status">${waiting.length ? ' · Your move' : ''}</span></h2>`;
  return `<section class="trade-prompt ${waiting.length ? 'needs-you' : ''}" aria-label="Trade offers">${heading}
    <ul class="offers">${offers.map(o => offerItem(v, o)).join('')}</ul></section>`;
}
