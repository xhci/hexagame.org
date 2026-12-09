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
// When the wait ends, the same runs backwards from as far as it had come, and
// a button pressed again before that is over takes up from there. The page is
// drawn whole again whenever anything changes, so each drawing of the button
// says how far along its fade is, and how far its ring has turned, and
// neither starts over.

import { esc } from './html.ts';
import { type AnsweredMove, type PendingMove, ui } from './state.ts';

/** How long the buttons that must wait for an answer look as they did before. */
export const WAIT_SHOWN_MS = 300;

/** How long a button's words and its ring take to change places: `sending-swap` in the stylesheet. */
export const SWAP_MS = 250;

/**
 * A button's `data-` attributes other than `data-act`, which say which of
 * several it is. Where it is one of a list that a move can change, they say
 * what it is for as well as its place: a button drawn later in that place,
 * for another, is not the one that was pressed.
 */
type ButtonData = Record<string, string | number | null | undefined>;

/**
 * The `data-` attributes moveButton gives a button to say how it is drawn
 * while a move waits. They say nothing of which button it is.
 */
const DRAWN_AS = new Set(['sending', 'sent', 'waits']);

/**
 * Names a button by its `data-` attributes, `act` among them. The page gives
 * it a pressed button's `dataset`, and the button's drawing the same values.
 */
export function buttonKey(data: ButtonData): string {
  return Object.keys(data)
    .filter(name => !DRAWN_AS.has(name))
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
 * How far the ring of the button `answered` was made with still showed at
 * `time`, in ms of the fade, as it faded back: 0 once it had gone.
 */
function ringLeft(answered: AnsweredMove, time: number): number {
  return Math.max(answered.shown - (time - answered.ended), 0);
}

/**
 * Where the fade and the turn of the button named `key` start, for a move made
 * with it at `at` (PendingMove). A button whose ring is still fading back from
 * its last move takes up from where that has got to, so neither starts over.
 */
export function ringFrom(key: string, at: number): Pick<PendingMove, 'swap' | 'turn'> {
  const { answered } = ui;
  const left = answered?.button === key ? ringLeft(answered, at) : 0;
  return answered && left ? { swap: at - left, turn: answered.turn } : { swap: at, turn: at };
}

/** The wait for `pending` ended at `ended`: what its button needs to fade back. */
export function answeredMove(pending: PendingMove, ended: number): AnsweredMove {
  return { button: pending.button, shown: Math.min(ended - pending.swap, SWAP_MS), turn: pending.turn, ended };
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
 * turned, each as a negative delay for the stylesheet's animations.
 */
export function moveButton(act: string, button: MoveButton): string {
  const { label, busy, can = true, data = {}, classes, ariaLabel, busyAriaLabel, attributes } = button;
  const { pending, answered } = ui;
  const now = Date.now();
  const key = buttonKey({ act, ...data });
  const sending = pending?.button === key;
  // The fade back runs as the same fade backwards, from as far as the ring had
  // come in when the wait ended.
  const left = !sending && answered?.button === key ? ringLeft(answered, now) : 0;
  const sent = !!answered && left > 0;
  const spoken = sending && busy ? (busyAriaLabel ?? busy) : ariaLabel;
  let state = can ? '' : ' disabled';
  const style: string[] = [];
  if (sending) {
    state = ' disabled data-sending';
    style.push(`--swap:${pending.swap - now}ms`, `--turn:${pending.turn - now}ms`);
  } else if (pending && can) {
    state = ' disabled data-waits';
    style.push(`animation-delay:${WAIT_SHOWN_MS - (now - pending.at)}ms`);
  }
  if (sent) {
    state += ' data-sent';
    style.push(`--swap:${left - SWAP_MS}ms`, `--turn:${answered.turn - now}ms`);
  }
  const named = Object.entries(data)
    .map(([name, value]) => ` data-${name}="${esc(String(value))}"`)
    .join('');
  const shownLabel = (sending || sent) && busy ? `<span class="sending-label">${label}</span>` : label;
  return (
    `<button${classes ? ` class="${classes}"` : ''}${spoken ? ` aria-label="${spoken}"` : ''}` +
    `${attributes ? ` ${attributes}` : ''} data-act="${act}"${named}` +
    `${state}${style.length ? ` style="${style.join(';')}"` : ''}>${shownLabel}</button>`
  );
}
