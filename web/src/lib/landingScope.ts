// The landing's shared scope chip — the PR design's own model: ONE chip,
// not a per-surface one. `PrBrowser.tsx` is its only consumer in the live
// app (the landing no longer embeds a `PrSelector` at all — see
// `Landing.tsx`'s own doc); `PrSelector`'s `inline` variant reads/writes the
// SAME store, kept for the finder's own keyboard-binding tests
// (`Help.test.tsx`, `PrSelector.test.tsx`) that render it directly, in
// isolation, rather than through the dashboard.
//
// The `dialog` variant (⌘K, the tab strip's +, or the landing toolbar's
// search button) is a different surface with a different intent ("jump into
// a PR" vs "browse") and keeps its own local `useState` — this store is
// deliberately `inline`-only.
//
// Persistence (surviving a relaunch) still goes through the existing
// `finderScope.inline` slot in `lib/uiState.ts`'s `GlobalUiState` —
// `useRememberedScope("inline")` / `rememberScope("inline", …)` — this
// store is only the LIVE, in-session half.

import { create } from "zustand";
import type { ScopePayload } from "@purr/api-types";

interface LandingScopeState {
  /** null means "not explicitly chosen yet" — the derived initial scope
   * (the started-in repo, last-active recent, or everything) still applies. */
  chosen: ScopePayload | null;
}

const useLandingScopeStore = create<LandingScopeState>(() => ({ chosen: null }));

/** The shared chip's explicitly-chosen scope, or null before any choice. */
export const useLandingScope = (): ScopePayload | null =>
  useLandingScopeStore((state) => state.chosen);

/** Records an explicit choice, shared instantly by every subscriber. */
export const setLandingScope = (scope: ScopePayload | null): void => {
  useLandingScopeStore.setState({ chosen: scope });
};

/** Test-only: drops any explicit choice, so each test starts from the
 * derived initial scope again — mirrors `resetUi`'s reasoning in store.ts. */
export const resetLandingScope = (): void => {
  useLandingScopeStore.setState({ chosen: null });
};
