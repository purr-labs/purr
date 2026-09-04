// Applies the color-vision preference to the document (`data-color-vision`)
// and persists it — the DOM/store half of lib/colorVision.ts's pure
// resolution, structured exactly like theme.ts/theme.ts's split. The
// initial `data-color-vision` is also set synchronously by an inline
// snippet in index.html — before any module (this one included) even
// loads — so there is no flash on first paint; `initColorVision`
// re-derives the same value (a no-op in the common case).
//
// TODO(uiState): a sibling change is adding server-side UI-state
// persistence (web/src/lib/uiState.ts, GET/PUT /api/ui-state) because the
// dev server's port is random per launch, so localStorage is lost on every
// relaunch. Until that lands, this persists exactly like theme.ts does
// today (localStorage here + the pre-paint mirror in index.html). Swapping
// to the server store is meant to be a single call each: replace the
// `localStorage.getItem`/`setItem` pair below with `uiState`'s read/write,
// keeping `applyDom`/the exported API unchanged.

import { create } from "zustand";

import { isColorVisionPref, type ColorVisionPref } from "./lib/colorVision.ts";

export const COLOR_VISION_STORAGE_KEY = "purr.colorVision";

const readStoredPref = (): ColorVisionPref => {
  const saved =
    typeof localStorage !== "undefined" ? localStorage.getItem(COLOR_VISION_STORAGE_KEY) : null;
  return saved && isColorVisionPref(saved) ? saved : "default";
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
};

export const setColorVisionPref = (pref: ColorVisionPref): void => {
  localStorage.setItem(COLOR_VISION_STORAGE_KEY, pref);
  useColorVision.setState({ pref });
  applyDom(pref);
};
