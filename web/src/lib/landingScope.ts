// The landing's shared scope chip — the PR design's own model: ONE chip
// between the inline finder (`PrSelector` variant="inline") and the PR
// dashboard (`PrBrowser.tsx`), not two independently-stateful ones. Both
// components read/write this store, so an explicit scope change in either
// is visible in the other on the SAME render, not just after a reload.
//
// The ⌘K dialog variant is a different surface with a different intent
// ("jump into a PR" vs "browse") and keeps its own local `useState` — this
// store is deliberately `inline`-only.
//
// Persistence (surviving a relaunch) still goes through the existing
// `finderScope.inline` slot in `lib/uiState.ts`'s `GlobalUiState` —
// `loadRememberedScope("inline")` / `rememberScope("inline", …)` — this
// store is only the LIVE, in-session half.

import { create } from "zustand";
import type { FinderScope } from "@purr/api-types";

interface LandingScopeState {
  /** null means "not explicitly chosen yet" — the derived initial scope
   * (boot repo, last-active recent, or global) still applies. */
  chosen: FinderScope | null;
}

const useLandingScopeStore = create<LandingScopeState>(() => ({ chosen: null }));

/** The shared chip's explicitly-chosen scope, or null before any choice. */
export const useLandingScope = (): FinderScope | null =>
  useLandingScopeStore((state) => state.chosen);

/** Records an explicit choice, shared instantly by every subscriber. */
export const setLandingScope = (scope: FinderScope | null): void => {
  useLandingScopeStore.setState({ chosen: scope });
};

/** Test-only: drops any explicit choice, so each test starts from the
 * derived initial scope again — mirrors `resetUi`'s reasoning in store.ts. */
export const resetLandingScope = (): void => {
  useLandingScopeStore.setState({ chosen: null });
};
