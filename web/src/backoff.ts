// Reconnect delays: exponential backoff with full jitter. After a server
// restart every client loses its socket at the same moment; a random delay
// spreads their reconnects out instead of having them all arrive together,
// and again on every retry.

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_CAP_MS = 30_000;

export interface Backoff {
  /** The delay before the next attempt: random, from 0 up to a ceiling that doubles each time. */
  next(): number;
  /** Starts over from the base, after a connection succeeds. */
  reset(): void;
}

export function backoff(base = RECONNECT_BASE_MS, cap = RECONNECT_CAP_MS, random: () => number = Math.random): Backoff {
  let ceiling = base;
  return {
    next() {
      const delay = Math.floor(random() * ceiling);
      ceiling = Math.min(ceiling * 2, cap);
      return delay;
    },
    reset() {
      ceiling = base;
    },
  };
}
