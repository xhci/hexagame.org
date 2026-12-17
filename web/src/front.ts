// What the page shows while no game is on it: the landing page and an invite,
// each with the form that asks for a name; the wait to get back into a game;
// and the cards that say a game is gone, or that this page has stopped
// following it.

import { IDLE_GAME_MS, LINE_CHECK_FAR_MS } from '../../shared/admission.ts';
import {
  type AwaySeats,
  type GameView,
  FINISHED_TTL_SECONDS,
  IDLE_TTL_SECONDS,
  MAX_PLAYERS,
  NAME_MAX,
  SEAT_MOVED,
  WIN_POINTS,
} from '../../shared/game.ts';
import { boardSvg } from './board-svg.ts';
import type { ConnectionClient } from './connection.ts';
import { esc } from './html.ts';
import { PLAYER_COLORS } from './palette.ts';
import { FALLBACK_SEED, sampleView } from './sample-board.ts';
import { seatStore, ui } from './state.ts';
import { formNameKey, load, nameKey, tokenKey } from './storage.ts';

// ---------------------------------------------------------- the name form ---

/** Where we are in line, for the page. */
function lineText(connection: ConnectionClient): string {
  const line = connection.line;
  if (!line?.position) return '';
  const place = `You’re number ${line.position} in line`;
  const goal =
    line.kind === 'return'
      ? 'to get back into your game'
      : line.kind === 'join'
        ? 'to join this game'
        : 'to start a game';
  const every =
    line.checkAgainMs >= LINE_CHECK_FAR_MS
      ? 'about once a minute'
      : `about every ${Math.round(line.checkAgainMs / 1000)} seconds`;
  return `${place} ${goal}. You’ll get in automatically. Keep this page open. Your place in line updates ${every}.`;
}

/** What to tell someone who was turned away, if they were. */
function turnedAwayText(connection: ConnectionClient): string {
  if (connection.refusal === 'full') return 'The server is full right now.';
  if (connection.refusal === 'address') return 'There are too many connections from your network right now.';
  return '';
}

/** Why getting in is taking a while, if it is: a place in line, or a refusal being waited out. */
function waitText(connection: ConnectionClient): string {
  if (connection.line?.position) return lineText(connection);
  if (connection.refusal) return `${turnedAwayText(connection)} Retrying…`;
  return '';
}

/**
 * The form that creates a game or joins one. `button` is what its button says
 * while there is nothing to wait for, and `hint` a line under the button,
 * shown while the form has no status to report.
 */
function nameForm(connection: ConnectionClient, act: 'create' | 'join', button: string, hint: string): string {
  let status = '';
  let disabled = false;
  if (connection.busy) {
    status = waitText(connection) || 'Connecting to the server…';
    disabled = true;
    button = 'Waiting…';
  } else if (act === 'create' && ui.creatingPaused) {
    status = 'The server is busy, so new games are paused. Get in line and you’ll start as soon as there’s room.';
    button = 'Get in line';
  } else if (act === 'join' && ui.joiningPaused) {
    status =
      'The server is busy, so new players are waiting to join games. ' +
      'Get in line and you’ll join as soon as there’s room.';
    button = 'Get in line';
  }
  const under = status
    ? `<p class="form-status" role="status">${esc(status)}</p>`
    : hint
      ? `<p class="form-hint">${hint}</p>`
      : '';
  // A refusal the status line already explains isn't repeated as a notice.
  const notice = ui.notice && !status ? `<div class="notice">${esc(ui.notice)}</div>` : '';
  return (
    `<form class="card" data-form="${act}"><label>Your name` +
    `<input name="name" maxlength="${NAME_MAX}" required autofocus value="${esc(load(formNameKey, seatStore()))}"></label>` +
    `<button class="primary" ${disabled ? 'disabled' : ''}>${button}</button>` +
    under +
    leaveButton(connection) +
    notice +
    '</form>'
  );
}

/**
 * The button that gives up an attempt to get in, or '' while there is none
 * to give up. Only for a wait: a quick attempt is over before the button
 * could be read, and it would make the form grow and shrink back, moving
 * everything under it. Not once the socket is open: a submission sent on it
 * may still be acted on.
 */
function leaveButton(connection: ConnectionClient): string {
  const phase = connection.phase;
  const canLeave = connection.waited && (phase === 'waiting' || phase === 'retrying' || phase === 'connecting');
  if (!canLeave) return '';
  return `<button type="button" data-act="leaveLine">${connection.line?.position ? 'Leave the line' : 'Cancel'}</button>`;
}

// ------------------------------------------------- the seats to return to ---

/**
 * A button for each player who is away from the game, by name and color. A
 * player who has come back in a browser without their seat presses their own
 * (main.ts, returnAs).
 */
function awayButtons(connection: ConnectionClient, away: AwaySeats['away']): string {
  const disabled = connection.busy ? ' disabled' : '';
  const buttons = away.map(
    ({ name, color }) =>
      `<button type="button" class="return-as" data-act="returnAs" data-name="${esc(name)}"${disabled}>` +
      `<span class="dot" style="background:${PLAYER_COLORS[color] ?? 'transparent'}"></span>` +
      `<span class="name">${esc(name)}</span></button>`,
  );
  return `<div class="return-choices">${buttons.join('')}</div>`;
}

/**
 * Under a lobby's name form, while any of its players is away: their seats,
 * for one of them back without their own. The form over it says how an
 * attempt is going.
 */
function returnToLobby(connection: ConnectionClient, away: AwaySeats['away']): string {
  if (!away.length) return '';
  return (
    '<div class="card return-card"><p class="return-what">Already in this game? Return to your seat as:</p>' +
    `${awayButtons(connection, away)}</div>`
  );
}

/**
 * What the link of a game that has started shows: nobody new sits down in
 * it, so there is no name form, only the seats of the players who are away.
 */
function returnToGame(connection: ConnectionClient, away: AwaySeats['away']): string {
  const what = away.length
    ? 'If you were playing in it, choose your player to return to your seat.'
    : 'Every player is in it right now, and a seat can be returned to only while its player is away. ' +
      'If yours is open in another browser or tab, close it there. It will appear here.';
  const status = connection.busy ? waitText(connection) || 'Connecting to the server…' : '';
  // What went wrong comes first: it may be why the player's own seat isn't among those offered.
  const notice = ui.notice && !status ? `<div class="notice">${esc(ui.notice)}</div>` : '';
  return (
    `<div class="card return-card">${notice}<p class="return-what">${what}</p>` +
    (away.length ? awayButtons(connection, away) : '') +
    (status ? `<p class="form-status" role="status">${esc(status)}</p>` : '') +
    leaveButton(connection) +
    `<a class="button" href="${location.pathname}">Start a new game</a></div>`
  );
}

// ------------------------------------------------------- the sample board ---

/** The picture's markup, made once per load, so the page keeps one board while it re-renders. */
let samplePicture = '';

/**
 * A board partway through a game, under the landing page's form, with a line
 * on how the game is played. It is the game's own board, drawn from a made-up
 * position, and nothing on it can be clicked.
 */
function sampleBoard(): string {
  if (samplePicture) return samplePicture;
  let board: GameView;
  // A seed that makes no position costs only variety: show the board from one the test checks.
  try {
    board = sampleView();
  } catch {
    board = sampleView(FALLBACK_SEED);
  }
  const label =
    'An example board partway through a four-player game: ' +
    'numbered terrain tiles with Outposts, Towns and Paths in four colors';
  samplePicture =
    `<figure class="sample"><div class="board-wrap">${boardSvg(board, label)}</div>` +
    '<figcaption>Tiles pay out resources when their number is rolled. Spend them on Paths, Outposts and Towns, ' +
    `trade for what you’re short of, and be first to ${WIN_POINTS} points.</figcaption></figure>`;
  return samplePicture;
}

/** GitHub's mark, as the outline of a 16 by 16 icon. */
const GITHUB_MARK =
  'M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 ' +
  '0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 ' +
  '0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 ' +
  '0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 ' +
  '3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 ' +
  '1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 ' +
  '1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 ' +
  '3.58-8 8-8Z';

/** Where the game's code is, with GitHub's mark: under the homepage's picture, and on the board under the theme picker. */
export const SOURCE_LINK =
  `<p class="source-link"><a href="https://github.com/xhci/hexagame.org">` +
  `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">` +
  `<path fill="currentColor" d="${GITHUB_MARK}"/></svg>` +
  `GitHub</a></p>`;

// --------------------------------------------------------------- the pages ---

/** The homepage: what the game is, the form that creates one, and a picture of a board. */
export function landingPage(connection: ConnectionClient): string {
  return (
    `<p class="lede">A hex-tile game of Outposts, Towns, Paths, and trade for up to ${MAX_PLAYERS} players.</p>` +
    nameForm(connection, 'create', 'Create game', 'No sign-up. Create a game, then share its link.') +
    sampleBoard() +
    SOURCE_LINK
  );
}

/**
 * What a game's link opens in a browser that holds no seat in it. For a
 * lobby, the form that joins the game. A player back without their seat
 * finds it under the form, among those of the players who are away, and once
 * the game has started those seats are all the page offers.
 */
export function invitePage(connection: ConnectionClient): string {
  const away = ui.seats?.away ?? [];
  if (ui.seats?.started) {
    return '<p class="lede">This game has already started.</p>' + returnToGame(connection, away) + sampleBoard();
  }
  return (
    '<p class="lede">You’ve been invited to a game.</p>' +
    nameForm(connection, 'join', 'Join game', 'No sign-up needed.') +
    returnToLobby(connection, away) +
    sampleBoard()
  );
}

/**
 * While a page that holds a seat, or a rejoin link, gets back into its game.
 * A wait is explained under it in the words, and the look, of the name form's status line.
 */
export function rejoiningCard(connection: ConnectionClient): string {
  const wait = waitText(connection);
  return (
    '<div class="card rejoining" role="status"><p class="rejoining-what">Rejoining your game…</p>' +
    (wait ? `<p class="form-status">${esc(wait)}</p>` : '') +
    '</div>'
  );
}

/** The game this page was in is gone. `how` is how it had ended up, as far as the page knows. */
export function expiredCard(how: 'idle' | 'finished' | 'unknown'): string {
  const hours = IDLE_TTL_SECONDS / 3600;
  const idle = `${hours} hour${hours === 1 ? '' : 's'} with no moves`;
  const finished = `${FINISHED_TTL_SECONDS / 60} minutes after someone wins`;
  const why =
    how === 'finished'
      ? `Finished games are cleared ${finished}.`
      : how === 'idle'
        ? `Games are cleared after ${idle}, and this one sat idle too long.`
        : `Games are cleared ${finished}, or after ${idle}.`;
  return (
    `<div class="card expired" role="alert"><h2>This game has expired</h2><p>${esc(why)}</p>` +
    `<a class="button primary" href="${location.pathname}">Start a new game</a></div>`
  );
}

/**
 * Another tab or window has taken this page's seat. Loading the page again
 * rejoins with the same token, which takes the seat back.
 */
export function movedAwayCard(): string {
  return (
    `<div class="card" role="alert"><p>${esc(SEAT_MOVED)}</p>` +
    '<button class="button primary" data-reload>Play here instead</button></div>'
  );
}

/**
 * The server let this page's connection go, in a game nobody had changed for
 * a while. The board is kept underneath, so going back shows it straight
 * away, as after any dropped connection.
 */
export function idleCard(): string {
  return (
    `<div class="card" role="alert"><p>Nothing has happened in this game for ${IDLE_GAME_MS / 60_000} minutes, ` +
    'so this page stopped following it. The other players see you as away until you come back.</p>' +
    '<button class="button primary" data-act="backToGame">Back to the game</button></div>'
  );
}

/**
 * What ended the attempt to get into a game. After a rejoin link that failed
 * where the browser holds a seat, it offers that seat, by name, since another
 * tab may be playing in it.
 */
export function fatalCard(): string {
  const seated = ui.rejoinRefused && ui.gameId && load(tokenKey(ui.gameId), seatStore());
  const seatName = seated ? load(nameKey(ui.gameId), seatStore()) : '';
  const backLabel = seatName ? `Back to the game as ${esc(seatName)}` : 'Back to this browser’s seat';
  const back = seated ? `<button class="button primary" data-act="returnHere">${backLabel}</button> ` : '';
  return (
    `<div class="card"><p>${esc(ui.fatal)}</p>${back}` +
    `<a class="button${seated ? '' : ' primary'}" href="${location.pathname}">Start a new game</a></div>`
  );
}
