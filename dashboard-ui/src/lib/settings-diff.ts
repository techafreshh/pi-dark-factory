const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

interface Diff {
  changed: boolean;
  value?: unknown;
}

/** Deep diff for the Settings editor. The daemon deep-merges objects and
 *  replaces arrays/null, so a deleted nested key must be sent as an explicit
 *  null or the stored value survives the save. Unchanged keys are omitted so
 *  a save only touches what the operator edited. */
function diffValue(base: unknown, next: unknown, hadBase: boolean, hasNext: boolean): Diff {
  if (!hasNext) return hadBase ? { changed: true, value: null } : { changed: false };
  if (!hadBase) return { changed: true, value: next };
  if (!isPlainObject(base) || !isPlainObject(next))
    return JSON.stringify(base) === JSON.stringify(next) ? { changed: false } : { changed: true, value: next };
  const out: Record<string, unknown> = {};
  let changed = false;
  for (const k of new Set([...Object.keys(base), ...Object.keys(next)])) {
    const d = diffValue(
      base[k],
      next[k],
      Object.prototype.hasOwnProperty.call(base, k),
      Object.prototype.hasOwnProperty.call(next, k)
    );
    if (d.changed) {
      out[k] = d.value;
      changed = true;
    }
  }
  return changed ? { changed: true, value: out } : { changed: false };
}

/** The patch to POST for `next` against `original`, limited to `keys`. */
export function settingsDiff(
  original: Record<string, unknown>,
  next: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const key of keys) {
    const d = diffValue(
      original[key],
      next[key],
      Object.prototype.hasOwnProperty.call(original, key),
      Object.prototype.hasOwnProperty.call(next, key)
    );
    if (d.changed) patch[key] = d.value;
  }
  return patch;
}
