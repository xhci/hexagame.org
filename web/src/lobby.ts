// The lobby, where a game waits for its players. Three groups, each under its
// own heading: who to invite, who is seated (with the seats still open), and
// your color; then how the numbers are laid out, and the button that starts.

import {
  type GameView,
  type NumberLayout,
  BOT_PEOPLE_LIMIT,
  MAX_PLAYERS,
  MIN_PLAYERS,
  botProblem,
  peopleIn,
} from '../../shared/game.ts';
import { esc } from './html.ts';
import { inviteLink, rejoinButton } from './links.ts';
import { PLAYER_COLORS, PLAYER_COLOR_NAMES } from './palette.ts';
import { moveButton } from './sending.ts';
import { ui } from './state.ts';

const CHECK = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.5 5 9l4.5-6"/></svg>';

/** One seat of the list: the player in it, or that it is open. */
function seat(v: GameView, i: number): string {
  const p = v.players[i];
  if (!p) {
    const optional = i < MIN_PLAYERS ? '' : '<small>optional</small>';
    return `<li class="open-seat"><span class="dot"></span><span class="name">Open seat</span>${optional}</li>`;
  }
  const you = i === v.you ? ' <em>you</em>' : '';
  // A program that joined from outside is a bot to the people here, but it
  // can be away like a person, and only the server's own bots can be removed.
  const program = p.program ? ' <em>bot</em>' : '';
  const presence = p.bot ? ' <em>bot</em>' : program + (p.connected ? '' : ' <em>away</em>');
  // A Remove is for its bot, not its seat: another player's Remove can move
  // the bot up a seat while this one is on its way, and the button that says
  // so moves with it.
  const button = p.bot
    ? moveButton('removeBot', {
        label: 'Remove',
        busy: 'Removing…',
        data: { name: p.name },
        classes: 'remove-bot',
        ariaLabel: `Remove ${esc(p.name)}`,
        busyAriaLabel: `Removing ${esc(p.name)}…`,
      })
    : rejoinButton(p, i, v.you);
  return (
    `<li><span class="dot" style="background:${PLAYER_COLORS[p.color]}"></span>` +
    `<span class="name">${esc(p.name)}${you}${presence}</span>${button}</li>`
  );
}

/**
 * A game is for up to MAX_PLAYERS, and starts with MIN_PLAYERS, people or
 * bots. The seats it needs are boxed together, under a label that says when
 * they are all taken; the others are marked optional.
 */
function seats(v: GameView): string {
  const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => seat(v, from + k)).join('');
  const ready = v.players.length >= MIN_PLAYERS;
  const label = ready ? `${CHECK}Ready to start` : `${MIN_PLAYERS} needed to start`;
  return (
    `<div class="needed${ready ? ' ready' : ''}" role="group" aria-labelledby="needed-to-start">` +
    `<p class="needed-label" id="needed-to-start">${label}</p>` +
    `<ul class="players">${rows(0, MIN_PLAYERS)}</ul></div>` +
    `<ul class="players optional">${rows(MIN_PLAYERS, MAX_PLAYERS)}</ul>`
  );
}

/**
 * Bots fill in for one or two people. The button stays, disabled and saying
 * why, so nothing below it moves when a third person joins. Until the game
 * can start, the line over it says how many bots would let it.
 */
function addBot(v: GameView): string {
  const missing = MIN_PLAYERS - v.players.length;
  const open = MAX_PLAYERS - v.players.length;
  const people = peopleIn(v);
  const who = people === 1 ? 'Just you? ' : people === 2 ? 'Two of you? ' : '';
  const note =
    people >= BOT_PEOPLE_LIMIT
      ? `Bots fill in when fewer than ${BOT_PEOPLE_LIMIT} people are playing.`
      : // Full with fewer than BOT_PEOPLE_LIMIT people means bots hold seats, and a person who comes takes one.
        open <= 0
        ? 'Every seat is taken. A person can take a bot’s.'
        : missing > 0
          ? `${who}Add ${missing === 1 ? 'a bot' : `${missing} bots`} to start, or invite others.`
          : `${open === 1 ? 'One seat is' : `${open} seats are`} still open, for a person or a bot.`;
  const button = moveButton('addBot', {
    label: '+ Add a bot',
    busy: 'Adding…',
    can: !botProblem(v),
    classes: 'secondary',
  });
  return `<div class="add-bot"><p class="hint">${note}</p>${button}</div>`;
}

/** A button for each color, to choose your own. One another player has chosen says so. */
function swatches(v: GameView): string {
  const mine = v.players[v.you];
  return PLAYER_COLOR_NAMES.map((name, color) => {
    const holder = v.players.find((p, i) => i !== v.you && p.colorChosen && p.color === color);
    const yours = mine.color === color;
    // A color you haven't chosen is only lent to you, and stays clickable so you can keep it.
    const disabled = !!holder || (yours && mine.colorChosen);
    const title = holder ? ` title="${esc(holder.name)} has this color"` : '';
    return moveButton('color', {
      label:
        `<span class="dot" style="background:${PLAYER_COLORS[color]}"></span>${name}` +
        `${holder ? ' <small>taken</small>' : ''}`,
      can: !disabled,
      data: { color },
      classes: 'swatch',
      attributes: `aria-pressed="${yours}"${title}`,
    });
  }).join('');
}

/** Any player can change how the numbers are laid out, as anyone can start. */
function numberChoices(v: GameView): string {
  const layout = v.numbers ?? 'standard';
  const choice = (value: NumberLayout, name: string, about: string) =>
    moveButton('numbers', {
      label: `<strong>${name}</strong><small>${about}</small>`,
      data: { numbers: value },
      classes: 'choice',
      attributes: `aria-pressed="${layout === value}"`,
    });
  return (
    choice('standard', 'Standard', 'In a set order, spiralling in from a corner') +
    choice('random', 'Random', 'Any order, but no 6 or 8 beside another')
  );
}

export function lobbyCard(v: GameView): string {
  const players = v.players;
  const mine = players[v.you];
  const missing = MIN_PLAYERS - players.length;
  // A person who comes can take a bot's seat, so a lobby full of bots still has room.
  const room = players.length < MAX_PLAYERS || players.some(p => p.bot);
  // The start button names only the players the game still needs: bots can be
  // all of them, so a range up to a full table no longer says much. Any player
  // can start it.
  const start = missing > 0 ? `Needs ${missing} more player${missing === 1 ? '' : 's'} to start` : 'Start game';
  const chosen = mine.colorChosen ? '' : ' <span class="count">not chosen yet</span>';
  return (
    '<div class="card lobby"><h2>Waiting for players</h2>' +
    '<section><h3>Invite players</h3>' +
    `<div class="row"><input class="link" readonly value="${esc(inviteLink())}" aria-label="Invite link">` +
    '<button data-act="copy">Copy</button></div>' +
    '<p class="hint">The link stops working when the game ends, or after a few hours unused.</p>' +
    // The other way to invite, for someone here. A full lobby hides it but
    // keeps its space: the start button must not jump up to where a color was.
    `<div class="same-device${room ? '' : ' full'}"><p class="hint">More than one person on this device?</p>` +
    `<button class="secondary" ${room ? 'data-act="newTab"' : 'disabled'}>+ Open a tab for another player</button>` +
    '</div>' +
    '</section>' +
    `<section><h3>Players <span class="count">${players.length} of ${MAX_PLAYERS}</span></h3>` +
    `${seats(v)}${addBot(v)}</section>` +
    `<section><h3>Your color${chosen}</h3><div class="swatches">${swatches(v)}</div></section>` +
    '<section><h3>Production numbers <span class="count">any player can change</span></h3>' +
    `<div class="choices">${numberChoices(v)}</div></section>` +
    moveButton('start', { label: start, busy: 'Starting…', can: missing <= 0, classes: 'primary' }) +
    (ui.notice ? `<div class="notice">${esc(ui.notice)}</div>` : '') +
    '</div>'
  );
}
