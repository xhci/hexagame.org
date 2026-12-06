// Structural diffs between two JSON values. The server uses them to send each
// client only the parts of its view that an action changed; the client applies
// them to the view it already holds.

export type Patch =
  /** Replace the value. */
  | { set: unknown }
  /** Patch the named keys of an object, or indices of an array of unchanged length. */
  | { at: Record<string, Patch>; drop?: string[] }
  /** A list of primitives: remove `shift` items from the front, then append `push`. */
  | { shift: number; push: unknown[] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isPrimitive = (value: unknown) => typeof value !== 'object' || value === null;

/** Returns the patch that turns `before` into `after`, or null if they are equal. */
export function diff(before: unknown, after: unknown): Patch | null {
  if (before === after) return null;

  if (Array.isArray(before) && Array.isArray(after)) {
    // Logs grow at the end and are trimmed at the front.
    if (after.length && before.every(isPrimitive) && after.every(isPrimitive)) {
      const start = Math.max(0, before.length - after.length);
      for (let shift = start; shift < before.length; shift++) {
        if (before.slice(shift).every((item, i) => item === after[i])) {
          const push = after.slice(before.length - shift);
          return shift || push.length ? { shift, push } : null;
        }
      }
      return { set: after };
    }
    if (before.length !== after.length) return { set: after };
    return children(
      before.map((_, i) => String(i)),
      i => diff(before[Number(i)], after[Number(i)]),
    );
  }

  if (isObject(before) && isObject(after)) {
    const drop = Object.keys(before).filter(key => after[key] === undefined && before[key] !== undefined);
    const patch = children(
      Object.keys(after).filter(key => after[key] !== undefined),
      key => (before[key] === undefined ? { set: after[key] } : diff(before[key], after[key])),
    );
    if (!drop.length) return patch;
    return { at: patch?.at ?? {}, drop };
  }

  return { set: after };
}

/**
 * Combines the patches of two objects that have no keys in common into the
 * patch of the object holding both sets of keys.
 */
export function merge(a: Patch | null, b: Patch | null): Patch | null {
  if (!a || !b) return a ?? b;
  if (!('at' in a) || !('at' in b)) throw new Error('Only patches of objects can be merged.');
  const drop = [...(a.drop ?? []), ...(b.drop ?? [])];
  return drop.length ? { at: { ...a.at, ...b.at }, drop } : { at: { ...a.at, ...b.at } };
}

function children(keys: string[], patchFor: (key: string) => Patch | null): { at: Record<string, Patch> } | null {
  const at: Record<string, Patch> = {};
  for (const key of keys) {
    const patch = patchFor(key);
    if (patch) at[key] = patch;
  }
  return Object.keys(at).length ? { at } : null;
}

/** Returns `value` with `patch` applied. `value` itself is left untouched. */
export function applyPatch<T>(value: T, patch: Patch): T {
  if ('set' in patch) return patch.set as T;
  if ('push' in patch) return [...(value as unknown[]).slice(patch.shift), ...patch.push] as T;
  const copy = (Array.isArray(value) ? [...value] : { ...value }) as Record<string, unknown>;
  for (const [key, child] of Object.entries(patch.at)) copy[key] = applyPatch(copy[key], child);
  for (const key of patch.drop ?? []) delete copy[key];
  return copy as T;
}
