// What the page keeps in the browser between loads, and the names it keeps
// it under.

/**
 * localStorage, shared by the browser's tabs, or sessionStorage, this tab's
 * own. Either may throw where storage is blocked.
 */
export type Store = () => Storage;
export const browserStore: Store = () => localStorage;
export const tabStore: Store = () => sessionStorage;

export function load(key: string, store = browserStore): string {
  try {
    return store().getItem(key) ?? '';
  } catch {
    return '';
  }
}

export function save(key: string, value: string, store = browserStore): void {
  try {
    store().setItem(key, value);
  } catch {
    /* private mode: the seat just won't survive a reload */
  }
}

export function forget(key: string, store = browserStore): void {
  try {
    store().removeItem(key);
  } catch {
    /* private mode: nothing was kept */
  }
}

// ------------------------------------------------------- kept for a game ---

/** The secret that takes this page's seat in a game back. */
export const tokenKey = (id: string) => `hexagame:token:${id}`;
/** The highest move count seen for a game, kept across reloads. */
export const movesKey = (id: string) => `hexagame:moves:${id}`;
/** Marks a tab that keeps its own seat, so a reload looks in sessionStorage. */
export const tabKey = (id: string) => `hexagame:tab:${id}`;
/**
 * The name of the player whose seat is saved, for offering that seat by name
 * after a spent rejoin link, and for the form that returns the player by name
 * once another browser holds the seat.
 */
export const nameKey = (id: string) => `hexagame:name:${id}`;
/**
 * One-time codes the lobby's button issued for tabs it opened, space-separated,
 * and not yet spent by the tab. Kept where every tab of the browser sees
 * them, so only the tab the button opened becomes a tab for another player.
 */
export const newTabsKey = (id: string) => `hexagame:newtabs:${id}`;
/**
 * Set where the browser has opened a tab for another player in a game, or
 * taken another seat in it with a rejoin link. Its tabs in that game then
 * share the device, and each covers the table when it goes out of view.
 */
export const sharedKey = (id: string) => `hexagame:shared:${id}`;

// --------------------------------------------------- kept for every game ---

/**
 * The name the form suggests, the last one typed. It's kept where the seat
 * is, so a tab for another player neither suggests nor replaces the name of
 * the browser's player.
 */
export const formNameKey = 'hexagame:name';
/**
 * The kinds of Action Card whose description the player has closed. Kept in
 * the browser, so it holds for later games too.
 */
export const collapsedCardsKey = 'hexagame:collapsed-cards';
/**
 * The server release this tab last reloaded itself for, so it never does so
 * twice for the same one. Kept by the tab.
 */
export const reloadedForKey = 'hexagame:reloaded-for';
/**
 * A create or join that was under way when the page reloaded itself for a new
 * release, for the new page to carry on with. Kept by the tab.
 */
export const resumeKey = 'hexagame:resume';
