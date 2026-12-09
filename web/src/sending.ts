// The buttons that send a move, and what they show while the page waits for
// the server's answer to one.
//
// An answer takes a few hundredths of a second on a good connection and
// seconds on a poor one. So the button a move was made with says at once that
// the move is on its way, and until the answer comes no button sends another.
// Those others look as they did for the first WAIT_SHOWN_MS and only then
// dim, so that an answer that comes quickly, as nearly all do, makes nothing
// on the page flicker.
//
// The button pressed says so with a turning ring in place of its words, and
// keeps its size. "Rolling…" with a ring beside it is seldom the width of
// "Roll dice", so a button that showed that grew or shrank, and moved what
// was beside it. A screen reader is told the words instead.
//
// The words and the ring take SWAP_MS to change places. The words hold for
// its first quarter, so that an answer that comes in a few hundredths of a
// second changes nothing, then fade out, and the ring fades in after them.
// When the wait ends, the same runs backwards from as far as it had come.
// The page is drawn whole again whenever anything changes, so each drawing
// of the button says how far along its fade is, and how far its ring has
// turned, and neither starts over.

import type { AnsweredMove } from './state.ts';
import { ui } from './state.ts';

/** How long the buttons that must wait for an answer look as they did before. */
export const WAIT_SHOWN_MS = 300;

/**
 * How long a button's words and its ring take to change places. Each drawing
 * of the button gives it to the stylesheet's `sending-swap` animations, as
 * `--swap-length`.
 */
export const SWAP_MS = 250;

/** A button's `data-` attributes other than `data-act`, which say which of several it is. */
type ButtonData = Record<string, string | number | null | undefined>;

/**
 * The `data-` attributes moveButton draws to say what a button is doing, not
 * which it is. A button drawn again a moment after its move, with `data-sent`,
 * is still the button the move was made with.
 */
const DOING = new Set(['sending', 'sent', 'waits']);

/**
 * Names a button by its `data-` attributes, `act` among them. The page gives
 * it a pressed button's `dataset`, and the button's drawing the same values.
 */
export function buttonKey(data: ButtonData): string {
  return Object.keys(data)
    .filter(name => !DOING.has(name))
    .sort()
    .map(name => `${name}=${data[name]}`)
    .join('&');
}

export interface MoveButton {
  /** What is inside it, as markup. */
  label: string;
  /**
   * What a screen reader says it is doing while its own move is on its way,
   * when a ring is in the place of `label`. A button without keeps `label` in
   * view, and the stylesheet must give its ring a place that covers none of it.
   */
  busy?: string;
  /** Whether the rules would let the move be made now. */
  can?: boolean;
  data?: ButtonData;
  classes?: string;
  /** What a screen reader says for it in place of `label`, where that needs more words. */
  ariaLabel?: string;
  /**
   * What a screen reader says in place of `ariaLabel` while its own move is on
   * its way. Without it, `busy`: an `ariaLabel` that stayed would hide that.
   */
  busyAriaLabel?: string;
  /** Any other attributes, as markup. */
  attributes?: string;
}

/**
 * How far in a button's ring still is as it fades back into its words after
 * its move's wait ended, in ms of the fade: as far as it had come by then,
 * less the time since. 0 once it is gone, and when the clock has been set
 * back to before the wait ended.
 */
export function fadeLeft(move: AnsweredMove, now: number): number {
  const since = now - move.ended;
  return since < 0 ? 0 : Math.max(0, Math.min(move.ended - move.swapAt, SWAP_MS) - since);
}

/**
 * Of the moves whose wait has ended, the one made with the button `key`,
 * whose `aria-label` is `label` ('' for none). The key alone may name another
 * button by now: the Remove of the bot that has moved up into the seat of the
 * one removed.
 */
function answeredWith(key: string, label: string): AnsweredMove | undefined {
  return ui.answered.find(move => move.button === key && move.label === label);
}

/**
 * When a move made `now` with the button `key`, whose `aria-label` is
 * `label`, begins its fade into its ring (`swapAt`) and its ring's turn
 * (`turnAt`). A button still fading back from its last move carries on from
 * as far as it has got, so that its ring doesn't vanish and its words flash
 * back.
 */
export function fadeFrom(key: string, label: string, now: number): { swapAt: number; turnAt: number } {
  const back = answeredWith(key, label);
  const left = back ? fadeLeft(back, now) : 0;
  return back && left > 0 ? { swapAt: now - left, turnAt: back.turnAt } : { swapAt: now, turnAt: now };
}

/**
 * A button that sends the move `act` when it is pressed. While a move is on
 * its way it can't be pressed: `data-sending` marks the one the move was
 * made with, and `data-waits` the others that could be pressed if not for
 * that, with how long each has still to look as it did. The one the move was
 * made with keeps `label` in `.sending-label`, faded out, so that it stays
 * the size it was. `data-sent` marks it again for a moment after the wait
 * ends, as its ring fades back into its words.
 *
 * `--swap` is how far along the fade is and `--turn` how far the ring has
 * turned, each as a negative delay for the stylesheet's animations. A clock
 * set back counts as no time gone.
 */
export function moveButton(act: string, button: MoveButton): string {
  const { label, busy, can = true, data = {}, classes, ariaLabel, busyAriaLabel, attributes } = button;
  const { pending } = ui;
  const now = Date.now();
  /** How long ago `at` was, as a negative delay. */
  const ago = (at: number) => `${Math.min(0, at - now)}ms`;
  const key = buttonKey({ act, ...data });
  const sending = pending?.button === key;
  const back = sending ? undefined : answeredWith(key, ariaLabel ?? '');
  // How far in its ring still is: the fade back runs as the same fade
  // backwards, from there.
  const left = back ? fadeLeft(back, now) : 0;
  const sent = left > 0;
  const spoken = sending && busy ? (busyAriaLabel ?? busy) : ariaLabel;
  let state = can ? '' : ' disabled';
  const style: string[] = [];
  if (sending) {
    state = ' disabled data-sending';
    style.push(`--swap:${ago(pending.swapAt)}`, `--turn:${ago(pending.turnAt)}`);
  } else if (pending && can) {
    state = ' disabled data-waits';
    style.push(`animation-delay:${WAIT_SHOWN_MS - Math.max(0, now - pending.at)}ms`);
  }
  if (back && sent) {
    state += ' data-sent';
    style.push(`--swap:${left - SWAP_MS}ms`, `--turn:${ago(back.turnAt)}`);
  }
  if (sending || sent) style.push(`--swap-length:${SWAP_MS}ms`);
  const named = Object.entries(data)
    .map(([name, value]) => ` data-${name}="${value}"`)
    .join('');
  const shownLabel = (sending || sent) && busy ? `<span class="sending-label">${label}</span>` : label;
  return (
    `<button${classes ? ` class="${classes}"` : ''}${spoken ? ` aria-label="${spoken}"` : ''}` +
    `${attributes ? ` ${attributes}` : ''} data-act="${act}"${named}` +
    `${state}${style.length ? ` style="${style.join(';')}"` : ''}>${shownLabel}</button>`
  );
}
