// The links players send each other: the invite to a game, and the one that
// brings an away player back to their seat.

import type { GameView } from '../../shared/game.ts';
import { esc } from './html.ts';
import { ui } from './state.ts';

/** The game's invite link. */
export const inviteLink = () => `${location.origin}${location.pathname}#g=${ui.gameId}`;

/** A link that brings an away player back to their seat from any browser. */
export const rejoinLink = (code: string) => `${inviteLink()}&r=${encodeURIComponent(code)}`;

/**
 * Beside an away player: a button that copies the link that brings them back.
 * `label` is shorter in the list of players, where a row is one line.
 */
export function rejoinButton(
  p: GameView['players'][number],
  i: number,
  you: number,
  label = 'Copy rejoin link',
): string {
  if (p.connected || !p.rejoin || i === you) return '';
  const about = `Send this link to ${esc(p.name)}. It returns them to their seat from any browser.`;
  if (ui.shownRejoins.has(p.rejoin)) {
    return (
      `<input class="link rejoin-link" readonly data-rejoin="${i}" value="${esc(rejoinLink(p.rejoin))}"` +
      ` aria-label="Rejoin link for ${esc(p.name)}" title="${about}">`
    );
  }
  return `<button class="rejoin-link" data-act="copyRejoin" data-player="${i}" title="${about}">${label}</button>`;
}
