// The turn: whose it is and what step it is at, the buttons that move it on,
// the result once the game is over, and the cover that a tab on a shared
// device shows in the table's place.

import { type GameView, WIN_POINTS, pendingActionProblem } from '../../shared/game.ts';
import { andList, esc } from './html.ts';
import { PLAYER_COLORS } from './palette.ts';
import { offerTimer, setupStepName } from './prompts.ts';
import { moveButton } from './sending.ts';
import { ui } from './state.ts';
import { offerNeedsYou, tradingOpen } from './trade.ts';

/** What is happening in the turn, as the turn panel's second line says it. */
function turnStep(v: GameView): string {
  const mine = v.active === v.you;
  return v.phase === 'setup'
    ? setupStepName(v)
    : v.discards.some(Boolean)
      ? v.discards[v.you]
        ? `Discard ${v.discards[v.you]} cards`
        : 'Waiting for discards'
      : v.mustRaid
        ? mine
          ? 'Move the Raider'
          : 'Moving the Raider'
        : v.freePaths
          ? mine
            ? `Place ${v.freePaths} free Path${v.freePaths === 1 ? '' : 's'}`
            : 'Placing free Paths'
          : !v.rolled
            ? mine
              ? 'Roll dice'
              : 'About to roll'
            : 'Action phase';
}

/** The turn panel's two lines: whose turn it is, and what is happening in it. Each fits on one line. */
function turnStatus(v: GameView): string {
  const mine = v.active === v.you;
  const title = mine
    ? 'Your turn'
    : `<span class="turn-name">${esc(v.players[v.active!].name)}</span><span>’s turn</span>`;
  return `<span class="turn-title">${title}</span><span class="turn-phase">${turnStep(v)}</span>`;
}

// ---------------------------------------------------------- turn controls ---

/** What differs between a setup turn and a turn of play: the marks beside the status, and the buttons. */
interface TurnParts {
  marks: string;
  actions: string;
}

const OUTPOST_SHAPE = '<path d="M4,19 L12,5 L20,19 Z"/>';
const PATH_SHAPE = '<rect x="2.5" y="9.5" width="19" height="5" rx="2.5" transform="rotate(-30 12 12)"/>';

/** A starting piece in the place of a die, lit once the piece is on the board. */
function pieceMark(placed: boolean, shape: string): string {
  return `<b class="${placed ? 'placed' : ''}"><svg viewBox="0 0 24 24" aria-hidden="true">${shape}</svg></b>`;
}

function setupTurn(v: GameView, myTurn: boolean): TurnParts {
  const outpost = v.setupCorner !== null;
  const path = typeof v.setupLink === 'number';
  const last = path ? 'Path' : 'Outpost';
  const said = (placed: boolean) => (placed ? 'placed' : 'not placed yet');
  const marks =
    `<span class="dice setup-pieces" role="img" aria-label="Outpost ${said(outpost)}, Path ${said(path)}">` +
    pieceMark(outpost, OUTPOST_SHAPE) +
    pieceMark(path, PATH_SHAPE) +
    '</span>';
  const actions =
    moveButton('pickup', {
      label: `Pick up<span class="piece-name"> ${last}</span>`,
      busy: 'Picking up…',
      can: myTurn && outpost,
      data: { kind: path ? 'link' : 'corner', index: path ? v.setupLink : v.setupCorner },
      ariaLabel: `Pick up ${last}`,
      busyAriaLabel: `Picking up ${last}…`,
    }) +
    moveButton('end', {
      label: 'End turn',
      busy: 'Ending…',
      can: myTurn && path,
      classes: myTurn && path ? 'primary' : '',
    });
  return { marks, actions };
}

function playTurn(v: GameView, myTurn: boolean): TurnParts {
  const canRoll = myTurn && !v.rolled && pendingActionProblem(v) === null;
  const canEnd = myTurn && tradingOpen(v);
  const [first, second] = v.rolled ?? [];
  const marks = v.rolled
    ? `<span class="dice" aria-label="Rolled ${first} and ${second}"><b>${first}</b><b>${second}</b></span>`
    : '<span class="dice dice-pending" aria-label="Not rolled yet"><b>–</b><b>–</b></span>';
  const actions =
    moveButton('roll', { label: 'Roll dice', busy: 'Rolling…', can: canRoll, classes: canRoll ? 'primary' : '' }) +
    moveButton('end', { label: 'End turn', busy: 'Ending…', can: canEnd, classes: canEnd ? 'primary' : '' });
  return { marks, actions };
}

/**
 * Whose turn it is, its step, and the buttons that move the turn on, in setup
 * as in play. A setup turn has no dice: their place shows the two starting
 * pieces, and the place of "Roll dice" has the button that picks up the piece
 * placed last.
 */
export function turnControls(v: GameView): string {
  if (v.phase !== 'play' && v.phase !== 'setup') return '';
  const myTurn = v.active === v.you;
  const playerColor = PLAYER_COLORS[v.players[v.active!].color];
  const { marks, actions } = v.phase === 'setup' ? setupTurn(v, myTurn) : playTurn(v, myTurn);
  const classes = `turn-controls ${myTurn ? 'my-turn' : ''}${v.phase === 'setup' ? ' setup-turn' : ''}`;
  const status =
    '<p class="turn-status" role="status"><span class="turn-player-dot" aria-hidden="true"></span>' +
    `<span class="turn-text">${turnStatus(v)}</span></p>`;
  return `<section class="${classes}" style="--turn-color:${playerColor}" aria-label="Turn controls">
    <div class="turn-head">${status}<div class="turn-dice">${marks}</div></div>
    <div class="turn-actions">${actions}</div>
  </section>`;
}

// -------------------------------------------------------------- the result ---

/** Who won, over the turn panel's place. `connected` says whether the page can ask to play again. */
export function victoryBanner(v: GameView, connected: boolean): string {
  if (v.phase !== 'over' || v.winner === null) return '';
  const winner = v.players[v.winner];
  const headline = v.winner === v.you ? 'You win!' : `${esc(winner.name)} wins!`;
  return (
    `<section class="victory-banner" role="status" style="--winner-color:${PLAYER_COLORS[winner.color]}">` +
    `<span class="victory-label">Game complete</span><h2>${headline}</h2>` +
    `<p><strong>${winner.points} points</strong> · Winning total: ${WIN_POINTS}</p>` +
    playAgain(v, connected) +
    '</section>'
  );
}

/**
 * Under the result: Play again, which opens one new lobby for these players.
 * Once someone has, it says who, and its button joins that lobby.
 */
function playAgain(v: GameView, connected: boolean): string {
  const next = v.nextGame;
  if (next) {
    const who = next.by === v.you ? 'You' : esc(v.players[next.by]?.name ?? 'A player');
    return (
      `<div class="play-again"><span>${who} opened a new lobby</span>` +
      '<button class="primary" data-act="joinNext">Join</button></div>'
    );
  }
  const refused = ui.playAgainRefused
    ? `<p class="notice" role="alert">${esc(ui.playAgainRefused)} ` +
      `<a href="${location.pathname}">Start a new game</a></p>`
    : '';
  // Only a connected page can ask, so while it reconnects the button says so.
  const label = ui.playAgainAsked ? 'Opening a lobby…' : connected ? 'Play again' : 'Reconnecting…';
  const disabled = ui.playAgainAsked || !connected ? 'disabled' : '';
  return (
    `<div class="play-again"><button class="primary" data-act="playAgain" ${disabled}>${label}</button></div>` + refused
  );
}

// --------------------------------------------------------------- the cover ---

/**
 * What a tab that shares its device shows in place of the table, from when it
 * goes out of view until its player asks for the table again: whose tab it
 * is, whose turn, and what waits for this player, with the time left on an
 * offer. All of it is what every player is shown; nothing comes from the
 * player's hand, cards or log.
 */
export function coverCard(v: GameView): string {
  const me = v.players[v.you];
  const name = esc(me.name);
  const playerName = (i: number) => esc(v.players[i].name);
  let status: string;
  if (v.phase === 'over') {
    const result = v.winner === null ? '' : ` · ${v.winner === v.you ? 'You win' : `${playerName(v.winner)} wins`}`;
    status = `Game complete${result}`;
  } else {
    const whose = v.active === v.you ? 'Your turn' : `${playerName(v.active!)}’s turn`;
    status = `${whose} · ${turnStep(v)}`;
  }
  const offers = v.phase === 'play' ? v.offers.filter(o => offerNeedsYou(v, o)) : [];
  // The offer's number tells a new offer from the one it replaced, whose bar would run on (render).
  const waits = offers
    .map(o => {
      const what =
        o.from === v.you
          ? `<b>${andList(o.accepted!.map(playerName))}</b> accepted your offer`
          : `<b>${playerName(o.from)}</b> offers you a trade`;
      return `<li data-offer="${o.id}">${what}${offerTimer(o)}</li>`;
    })
    .join('');
  const waiting = waits ? `<ul class="cover-waits">${waits}</ul>` : '';
  const blocking = v.phase === 'play' && !!v.discards[v.you];
  const needsYou = blocking || offers.length > 0 || (v.phase !== 'over' && v.active === v.you);
  const classes = `card hand-cover${needsYou ? ' needs-you' : ''}${blocking ? ' blocking' : ''}`;
  return (
    `<section class="${classes}" style="--player-color:${PLAYER_COLORS[me.color]}" aria-labelledby="cover-heading">` +
    `<h2 id="cover-heading"><span class="dot" aria-hidden="true"></span>${name}’s tab</h2>` +
    // Not a live region, which a redraw would put on the page anew: the button,
    // which has the focus, is described by it.
    `<div class="cover-status" id="cover-status"><p>${status}</p>${waiting}</div>` +
    `<p class="cover-why">Pass this device to ${name}.</p>` +
    `<button class="primary" data-act="uncover" aria-describedby="cover-status">Show ${name}’s hand</button>` +
    '</section>'
  );
}
