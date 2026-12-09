// The buttons that send a move, and what they show while the page waits for
// the server's answer to one.
//
// An answer takes a few hundredths of a second on a good connection and
// seconds on a poor one. So once a move is made, no button sends another until
// the answer comes, and the one it was made with shows a ring once its words
// have faded (below). The others look as they did for the first WAIT_SHOWN_MS
// and only then dim, so that an answer that comes quickly, as nearly all do,
// makes nothing on the page flicker.
//
// The button pressed says so with a turning ring in place of its words, and
// keeps its size. "Rolling…" with a ring beside it is seldom the width of
// "Roll dice", so a button that showed that grew or shrank, and moved what
// was beside it. A screen reader is told the words instead.
//
// The words and the ring take 250 ms to change places (`sending-swap` in the
// stylesheet). The words hold for the first 60 ms, so that an answer that
// comes in a few hundredths of a second changes nothing, then fade out, and
// the ring fades in after them. When the answer comes, the words are back at
// once. The page is drawn whole again whenever anything changes, so each
// drawing of the button says how long its move has been on its way, and
// neither the fade nor the ring's turn starts over.

import { esc } from './html.ts';
import { ui } from './state.ts';

/** How long the buttons that must wait for an answer look as they did before. */
export const WAIT_SHOWN_MS = 300;

/** A button's `data-` attributes other than `data-act`, which say which of several it is. */
type ButtonData = Record<string, string | number | null | undefined>;

/**
 * Names a button by its `data-` attributes, `act` among them. The page gives
 * it a pressed button's `dataset`, and the button's drawing the same values.
 */
export function buttonKey(data: ButtonData): string {
  return Object.keys(data)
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
 * A button that sends the move `act` when it is pressed. While a move is on
 * its way it can't be pressed: `data-sending` marks the one the move was
 * made with, and `data-waits` the others that could be pressed if not for
 * that, with how long each has still to look as it did. The one the move was
 * made with keeps `label` in `.sending-label`, faded out, so that it stays
 * the size it was. `--sent` is how long ago its move was made, as a negative
 * delay for the stylesheet's fade and turn.
 */
export function moveButton(act: string, button: MoveButton): string {
  const { label, busy, can = true, data = {}, classes, ariaLabel, busyAriaLabel, attributes } = button;
  const { pending } = ui;
  const sending = pending?.button === buttonKey({ act, ...data });
  const spoken = sending && busy ? (busyAriaLabel ?? busy) : ariaLabel;
  let state = can ? '' : ' disabled';
  if (pending) {
    // How long ago the move was made. A clock set back since makes that now, not later.
    const since = Math.max(0, Date.now() - pending.at);
    if (sending) state = ` disabled data-sending style="--sent:${-since}ms"`;
    else if (can) state = ` disabled data-waits style="animation-delay:${WAIT_SHOWN_MS - since}ms"`;
  }
  const named = Object.entries(data)
    .map(([name, value]) => ` data-${name}="${esc(String(value))}"`)
    .join('');
  return (
    `<button${classes ? ` class="${classes}"` : ''}${spoken ? ` aria-label="${spoken}"` : ''}` +
    `${attributes ? ` ${attributes}` : ''} data-act="${act}"${named}` +
    `${state}>${sending && busy ? `<span class="sending-label">${label}</span>` : label}</button>`
  );
}
