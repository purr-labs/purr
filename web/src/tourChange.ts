// Following a demo tour's change to the one that replaced it. A tour change is opened by a ref
// this window learned (an offer, or the change a reset answered), and the server may have made
// another in its place since: then that tab's session is refused as no longer served, and the
// change the landing data offers now is opened instead. Where each opens is decided as it opens,
// after every wait, from what is shown then.

import { useEffect } from "react";
import { useQueries } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";
import { openPr, openPrBackground } from "./actions.ts";
import { ApiError } from "./api.ts";
import type { PrTab } from "./lib/prRef.ts";
import { bootQuery } from "./queries/boot.ts";
import { sessionQuery } from "./queries/session.ts";
import { queryClient } from "./queryClient.ts";
import { closeTab, endTourFollows, followTourChange, useUi } from "./store.ts";

/** Whether `locator`'s review is what the user sees: its tab, and no commit tab opened over it. */
export const reviewShown = (locator: string): boolean => {
  const { activeCommit, pr } = useUi.getState();
  return activeCommit === null && pr?.locator === locator;
};

/** What the user sees, as a value two moments compare: the tab shown and a commit tab over it. */
const shownView = (): string => {
  const { activeCommit, pr } = useUi.getState();
  return JSON.stringify([pr?.locator ?? null, activeCommit]);
};

/** The tour change the landing data offers now, read afresh, other than `replaced`. */
export const currentTourChange = async (replaced: string): Promise<PrTab | undefined> =>
  (await queryClient.fetchQuery({ ...bootQuery(), staleTime: 0 })).localChanges.find(
    (offer) => offer.tour && offer.ref.locator !== replaced,
  )?.ref;

/**
 * Opens tour change `ref`, in the foreground or the background, and follows it until its session
 * first answers (`useTourFollow`).
 */
export const openTourChange = (ref: PrTab, foreground: boolean): void => {
  if (foreground) openPr(ref);
  else openPrBackground(ref);
  followTourChange(ref.locator);
};

/**
 * Opens `next` in place of tour change `old`, in the foreground when `foreground`, and closes
 * `old`'s tab unless it is still the active one (a commit tab opened over it is shown, so it
 * stays, showing its change gone).
 */
export const replaceTourChange = (old: PrTab, next: PrTab, foreground: boolean): void => {
  openTourChange(next, foreground);
  if (useUi.getState().pr?.locator !== old.locator) closeTab(old);
};

/**
 * A followed tour change refused as no longer served: its tab, which has nothing to show, is
 * closed at once, the landing data read again, and the change it offers now opened in its place.
 * In the foreground only when the refused one's review was shown and the view (the tab shown and
 * any commit tab over it) is the same after the read as right after the refused tab closed;
 * changes between those two moments that end where they started are not seen.
 */
const followRefused = (refused: PrTab): void => {
  const shown = reviewShown(refused.locator);
  closeTab(refused);
  const left = shownView();
  void currentTourChange(refused.locator).then(
    (next) => {
      if (next !== undefined) replaceTourChange(refused, next, shown && shownView() === left);
    },
    // Unreachable: what is shown stays, and the landing offers what it holds, to try again.
    () => {},
  );
};

/** How a followed tour change's session first answered: refused as no longer served, or otherwise. */
type FollowOutcome = "refused" | "answered" | null;

/** A followed tab's session as its observer reads it: an answer, a refusal, or nothing yet. */
const outcomeOf = (result: { data?: unknown; isError: boolean; error: unknown }): FollowOutcome => {
  if (result.data !== undefined) return "answered";
  if (!result.isError) return null;
  return result.error instanceof ApiError && result.error.code === "unserved-change"
    ? "refused"
    : "answered";
};

const outcomesOf = (results: readonly Parameters<typeof outcomeOf>[0][]): FollowOutcome[] =>
  results.map(outcomeOf);

/**
 * Follows each followed tour change (`tourFollowed`) through the first answer of its session, in
 * the foreground or not: its tab's session is observed with no fetch of its own, so an answer that
 * arrives after another tab was shown is still taken. One the server refuses as no longer served
 * is followed to the change offered now (`followRefused`); any other answer ends the follow, as
 * does closing its tab. Called before the session error escape, so a refused tour change is closed
 * before that escape would report it.
 */
export const useTourFollow = (): void => {
  // Selected narrowly: the app shell renders again for a followed change's tab only, never for
  // other tabs opening and closing.
  const followed = useUi(
    useShallow((state) => state.tabs.filter((tab) => state.tourFollowed.includes(tab.locator))),
  );
  const closed = useUi(
    useShallow((state) =>
      state.tourFollowed.filter((locator) => !state.tabs.some((tab) => tab.locator === locator)),
    ),
  );
  const outcomes = useQueries({
    queries: followed.map((tab) => ({ ...sessionQuery(tab), enabled: false })),
    combine: outcomesOf,
  });
  useEffect(() => {
    if (closed.length > 0) endTourFollows((locator) => closed.includes(locator));
  }, [closed]);
  useEffect(() => {
    followed.forEach((tab, index) => {
      const outcome = outcomes[index];
      if (outcome === null || outcome === undefined) return;
      endTourFollows((locator) => locator === tab.locator);
      if (outcome === "refused") followRefused(tab);
    });
  }, [followed, outcomes]);
};
