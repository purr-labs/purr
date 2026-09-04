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
import { mirror, readStored } from "./lib/prepaintMirror.ts";
import { persistGlobal, readGlobal } from "./lib/uiState.ts";

export const COLOR_VISION_STORAGE_KEY = "purr.colorVision";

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
  const pref = readStored(
    readGlobal().colorVision,
    COLOR_VISION_STORAGE_KEY,
    isColorVisionPref,
    "default",
  );
  useColorVision.setState({ pref });
  applyDom(pref);
  // Re-mirror unconditionally: on a relaunch the server has the pref and
  // localStorage (a fresh origin) does not, so this is the write that makes the
  // NEXT load paint the right palette before first paint.
  mirror(COLOR_VISION_STORAGE_KEY, pref);
};

export const setColorVisionPref = (pref: ColorVisionPref): void => {
  persistGlobal({ colorVision: pref });
  mirror(COLOR_VISION_STORAGE_KEY, pref);
  useColorVision.setState({ pref });
  applyDom(pref);
};
