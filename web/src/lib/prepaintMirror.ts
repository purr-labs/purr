// The localStorage half of a "pre-paint" pref — shared by every module that
// has one (theme.ts's pref and its two family picks, colorVision.ts's
// pref). `index.html`'s inline snippet sets `data-theme`/`data-theme-family`/
// `data-color-vision` before any module loads, and it can only do that from
// a synchronous `localStorage` read — it cannot await the `GET /api/ui-state`
// that holds the real value (lib/uiState.ts). So each of these prefs keeps a
// localStorage mirror beside its real home in the ui-state store, and both
// halves of that mirror — the guarded write, and the "store, then mirror,
// then fallback" read-back chain — are identical across every one of them,
// so they live here once instead of once per module.

/**
 * Writes `value` under `key` for the pre-paint snippet's sake only — never
 * the source of truth. Skips a write that wouldn't change anything, and
 * swallows a blocked/full localStorage: the cost of either failing is a
 * first-paint flash on the NEXT boot, nothing else.
 */
export const mirror = (key: string, value: string): void => {
  try {
    if (localStorage.getItem(key) === value) return;
    localStorage.setItem(key, value);
  } catch {
    // A blocked/full localStorage costs a first-paint flash, nothing else.
  }
};

/**
 * The fallback chain every pre-paint pref reads through: the ui-state
 * store's own value first (`stored`, already validated by the caller — this
 * is the truth), then the localStorage mirror (all a first boot on a
 * brand-new port has until the mirror is rewritten), then `fallback`. A
 * missing `localStorage` (jsdom without it, an ancient/locked-down browser)
 * or a `getItem` that throws (blocked storage) are both treated as "no
 * mirror" rather than propagating.
 */
export const readStored = <T extends string>(
  stored: T | undefined,
  key: string,
  guard: (value: string) => value is T,
  fallback: T,
): T => {
  if (stored) return stored;
  let mirrored: string | null = null;
  try {
    mirrored = typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    mirrored = null;
  }
  return mirrored !== null && guard(mirrored) ? mirrored : fallback;
};
