// Applies the color-vision preference to the document (`data-color-vision`)
// and persists it — the DOM/store half of lib/colorVision.ts's pure
// resolution, structured exactly like theme.ts/theme.ts's split. The
// initial `data-color-vision` is also set synchronously by an inline
// snippet in index.html — before any module (this one included) even
// loads — so there is no flash on first paint; `initColorVision`
// re-derives the same value (a no-op in the common case).
//
// The pref is persisted in the durable ui-state store like every other one
// (see lib/uiState.ts), and — like the theme, and for the same reason — is ALSO
// mirrored to localStorage: the inline snippet runs before any fetch could
// resolve, so it needs a synchronous local copy. The server value is the truth,
// and `initColorVision` re-mirrors it, which is what repairs the mirror after a
// relaunch on a new port (where localStorage is empty).

import { create } from "zustand";

import { isColorVisionPref, type ColorVisionPref } from "./lib/colorVision.ts";
import { persistGlobal, readGlobal } from "./lib/uiState.ts";

export const COLOR_VISION_STORAGE_KEY = "purr.colorVision";

/** The mirror, for the pre-paint snippet only — never the source of truth. */
const mirrorPref = (pref: ColorVisionPref): void => {
  try {
    if (localStorage.getItem(COLOR_VISION_STORAGE_KEY) === pref) return;
    localStorage.setItem(COLOR_VISION_STORAGE_KEY, pref);
  } catch {
    // A blocked/full localStorage costs a first-paint flash, nothing else.
  }
};

/**
 * The persisted pref: the ui-state store first, then the localStorage mirror
 * (all a first boot on a brand new port has until the mirror is rewritten),
 * then "default".
 */
const readStoredPref = (): ColorVisionPref => {
  const stored = readGlobal().colorVision;
  if (stored) return stored;
  const mirrored =
    typeof localStorage !== "undefined" ? localStorage.getItem(COLOR_VISION_STORAGE_KEY) : null;
  return mirrored && isColorVisionPref(mirrored) ? mirrored : "default";
};

interface ColorVisionState {
  pref: ColorVisionPref;
}

// Static default only — reading storage happens in `initColorVision`, not
// at module load, so importing this module has no side effects (same
// reasoning as `useTheme` in theme.ts).
export const useColorVision = create<ColorVisionState>(() => ({ pref: "default" }));

const applyDom = (pref: ColorVisionPref): void => {
  document.documentElement.dataset.colorVision = pref;
};

/**
 * Applies the stored color-vision pref. Call once, before the app renders —
 * same timing as `initTheme`.
 */
export const initColorVision = (): void => {
  const pref = readStoredPref();
  useColorVision.setState({ pref });
  applyDom(pref);
  // Re-mirror unconditionally: on a relaunch the server has the pref and
  // localStorage (a fresh origin) does not, so this is the write that makes the
  // NEXT load paint the right palette before first paint.
  mirrorPref(pref);
};

export const setColorVisionPref = (pref: ColorVisionPref): void => {
  persistGlobal({ colorVision: pref });
  mirrorPref(pref);
  useColorVision.setState({ pref });
  applyDom(pref);
};
