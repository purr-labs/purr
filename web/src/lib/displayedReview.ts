// The review on the screen. A push, or the search for moved code, replaces what is cached before
// React has drawn it, so a tick made in between must be read against this: it reviews what the
// reader saw, never what came since.

import type { MovedSinceReview } from "@purr/api-types";

import type { PrTab } from "./prRef.ts";
import type { SessionWithRanges } from "./scope.ts";

type Tab = Pick<PrTab, "locator">;

interface Displayed {
  session: SessionWithRanges;
  /** The moves whose marker All changes shows (`shownMoves`). */
  moves: readonly MovedSinceReview[];
}

let displayed: (Displayed & { prTab: string }) | null = null;

/** Says that this is what `pr`'s review shows, until the returned call or the next one. */
export const displayReview = ({ locator }: Tab, review: Displayed): (() => void) => {
  const shown = { prTab: locator, ...review };
  displayed = shown;
  return () => {
    if (displayed === shown) displayed = null;
  };
};

/** `pr`'s review as last drawn, or null when it is not on the screen. */
export const displayedReview = ({ locator }: Tab): Displayed | null =>
  displayed?.prTab === locator ? displayed : null;
