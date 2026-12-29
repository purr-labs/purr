// Following a demo tour's change to the one that replaced it. A tour change is opened by a ref
// this window learned (an offer, or the change a reset answered), and the server may have made
// another in its place since: then that tab's session is refused as no longer served, and the
// change the landing data offers now for the same demo scenario is opened instead (each
// scenario's change is replaced on its own, so another scenario's offer is never its
// replacement). Where each opens is decided as it opens, after every wait, from what is shown
// then.

import { useEffect } from "react";
import { useQueries } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";
import { openPr, openPrBackground } from "./actions.ts";
import { ApiError } from "./api.ts";
import type { PrTab } from "./lib/prRef.ts";
import { launchQuery } from "./queries/launch.ts";
import { sessionQuery } from "./queries/session.ts";
import { queryClient } from "./queryClient.ts";
import { closeTab, endTourFollows, followTourChange, useUi, type TourFollow } from "./store.ts";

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

/**
 * The tour change the landing data offers now for demo scenario `scenario` (null: a tour offer
 * that names none), read afresh, other than `replaced`.
 */
export const currentTourChange = async (
  scenario: string | null,
  replaced: string,
): Promise<PrTab | undefined> =>
  (await queryClient.fetchQuery({ ...launchQuery(), staleTime: 0 })).localChanges.find(
    (offer) =>
      offer.tour && (offer.scenario?.id ?? null) === scenario && offer.ref.locator !== replaced,
  )?.ref;

/**
 * Opens tour change `ref` of demo scenario `scenario`, in the foreground or the background, and
 * follows it until its session first answers (`useTourFollow`).
 */
export const openTourChange = (ref: PrTab, foreground: boolean, scenario: string | null): void => {
  if (foreground) openPr(ref);
  else openPrBackground(ref);
  followTourChange(ref.locator, scenario);
};

/**
 * Opens `next` in place of tour change `old`, both of demo scenario `scenario`, in the foreground
 * when `foreground`, and closes `old`'s tab unless it is still the active one (a commit tab opened
 * over it is shown, so it stays, showing its change gone).
 */
export const replaceTourChange = (
  old: PrTab,
  next: PrTab,
  foreground: boolean,
  scenario: string | null,
): void => {
  openTourChange(next, foreground, scenario);
  if (useUi.getState().pr?.locator !== old.locator) closeTab(old);
};

/**
 * A followed tour change of demo scenario `scenario` refused as no longer served: its tab, which
 * has nothing to show, is closed at once, the landing data read again, and the change it offers
 * now for that scenario opened in its place.
 * In the foreground only when the refused one's review was shown and the view (the tab shown and
 * any commit tab over it) is the same after the read as right after the refused tab closed;
 * changes between those two moments that end where they started are not seen.
 */
const followRefused = (refused: PrTab, scenario: string | null): void => {
  const shown = reviewShown(refused.locator);
  closeTab(refused);
  const left = shownView();
  void currentTourChange(scenario, refused.locator).then(
    (next) => {
      if (next !== undefined) {
        replaceTourChange(refused, next, shown && shownView() === left, scenario);
      }
    },
    // Unreachable: what is shown stays, and the landing offers what it holds, to try again.
    () => {},
  );
};

const followOf = (followed: readonly TourFollow[], locator: string): TourFollow | undefined =>
  followed.find((follow) => follow.locator === locator);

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
    useShallow((state) =>
      state.tabs.filter((tab) => followOf(state.tourFollowed, tab.locator) !== undefined),
    ),
  );
  const closed = useUi(
    useShallow((state) =>
      state.tourFollowed
        .map((follow) => follow.locator)
        .filter((locator) => !state.tabs.some((tab) => tab.locator === locator)),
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
      const follow = followOf(useUi.getState().tourFollowed, tab.locator);
      endTourFollows((locator) => locator === tab.locator);
      if (outcome === "refused" && follow !== undefined) followRefused(tab, follow.scenario);
    });
  }, [followed, outcomes]);
};
