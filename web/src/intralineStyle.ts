// Applies the intraline emphasis style preference to the document
// (`data-intraline`) and persists it — the DOM/store half of
// lib/intralineStyle.ts's pure resolution, structured like colorVision.ts.
// The initial `data-intraline` is also set synchronously by an inline
// snippet in index.html — before any module loads — so there is no flash on
// first paint; `initIntralineStyle` re-derives the same value.
//
// Like `theme` and `colorVision`, the pref is persisted in the durable
// ui-state store (see lib/uiState.ts) and mirrored to localStorage for the
// pre-paint snippet.

import { create } from "zustand";

import { isIntralineStylePref, type IntralineStylePref } from "./lib/intralineStyle.ts";
import { mirror, readStored } from "./lib/prepaintMirror.ts";
import { persistGlobal, readGlobal } from "./lib/uiState.ts";

export const INTRALINE_STYLE_STORAGE_KEY = "purr.intralineStyle";

interface IntralineStyleState {
  pref: IntralineStylePref;
}

// Static default only — reading storage happens in `initIntralineStyle`, not
// at module load, so importing this module has no side effects.
export const useIntralineStyle = create<IntralineStyleState>(() => ({ pref: "background" }));

const applyDom = (pref: IntralineStylePref): void => {
  document.documentElement.dataset.intraline = pref;
};

/**
 * Applies the stored intraline style pref. Call once, before the app renders —
 * same timing as `initTheme` and `initColorVision`.
 */
export const initIntralineStyle = (): void => {
  const pref = readStored(
    readGlobal().intralineStyle,
    INTRALINE_STYLE_STORAGE_KEY,
    isIntralineStylePref,
    "background",
  );
  useIntralineStyle.setState({ pref });
  applyDom(pref);
  // Re-mirror unconditionally: on a relaunch the server has the pref and
  // localStorage (a fresh origin) does not, so this is the write that makes the
  // NEXT load paint the right style before first paint.
  mirror(INTRALINE_STYLE_STORAGE_KEY, pref);
};

export const setIntralineStylePref = (pref: IntralineStylePref): void => {
  persistGlobal({ intralineStyle: pref });
  mirror(INTRALINE_STYLE_STORAGE_KEY, pref);
  useIntralineStyle.setState({ pref });
  applyDom(pref);
};
