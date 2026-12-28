// The session on the screen. A push replaces the cached one before React has drawn it, so a tick
// made in between must be read against this: it reviews what the reader saw, never what came since.

import { useLayoutEffect } from "react";

import type { PrTab } from "./prRef.ts";
import type { SessionWithRanges } from "./scope.ts";

let displayed: { prTab: string; session: SessionWithRanges } | null = null;

/** Says that `session` is what `pr`'s review shows, until the returned call or the next one. */
export const displaySession = (
  { locator }: Pick<PrTab, "locator">,
  session: SessionWithRanges,
): (() => void) => {
  const shown = { prTab: locator, session };
  displayed = shown;
  return () => {
    if (displayed === shown) displayed = null;
  };
};

/** `pr`'s session as last drawn, or undefined when its review is not on the screen. */
export const displayedSession = ({
  locator,
}: Pick<PrTab, "locator">): SessionWithRanges | undefined =>
  displayed?.prTab === locator ? displayed.session : undefined;

/** Keeps `session` as the displayed one of `pr` from each commit that draws it. */
export const useDisplayedSession = (
  pr: PrTab | null,
  session: SessionWithRanges | undefined,
): void => {
  useLayoutEffect(
    () => (pr !== null && session !== undefined ? displaySession(pr, session) : undefined),
    [pr, session],
  );
};
