import type { ChangedSinceReviewEntry, MarksPayload, MovedSinceReview } from "@purr/api-types";
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { shallow } from "zustand/vanilla/shallow";

import { shownMoves, withoutMoved } from "../lib/movedReview.ts";
import type { SessionWithRanges } from "../lib/scope.ts";
import { queryClient } from "../queryClient.ts";
import { showsSource, useUi, type UiState } from "../store.ts";
import { composedMarks, useMarks } from "./marks.ts";
import { movedSinceReviewQuery, useMovedSinceReview } from "./moves.ts";

const NONE: readonly MovedSinceReview[] = [];
const NO_ENTRIES: readonly ChangedSinceReviewEntry[] = [];

type View = Pick<
  UiState,
  "loadedLargeDiffs" | "markdownDiffMode" | "svgDiffMode" | "mermaidDiffMode"
>;

const viewOf = ({
  loadedLargeDiffs,
  markdownDiffMode,
  svgDiffMode,
  mermaidDiffMode,
}: View): View => ({ loadedLargeDiffs, markdownDiffMode, svgDiffMode, mermaidDiffMode });

interface Shown {
  marks: MarksPayload;
  moves: readonly MovedSinceReview[];
  view: View;
  shown: readonly MovedSinceReview[];
}

/** The last answer for each session: every pane, list and command asks the same. */
const last = new WeakMap<SessionWithRanges, Shown>();

const movesOf = (
  session: SessionWithRanges | null | undefined,
  marks: MarksPayload | undefined,
  moves: readonly MovedSinceReview[] | undefined,
  state: View,
): readonly MovedSinceReview[] => {
  if (!session || !marks || !moves || moves.length === 0) return NONE;
  const view = viewOf(state);
  const known = last.get(session);
  if (known?.marks === marks && known.moves === moves && shallow(known.view, view)) {
    return known.shown;
  }
  const found = shownMoves({
    session,
    marks,
    moves,
    loaded: view.loadedLargeDiffs,
    isSource: (path) => showsSource(view, path),
  });
  const shown = found.length > 0 ? found : NONE;
  last.set(session, { marks, moves, view, shown });
  return shown;
};

/** The moves whose marker shows in All changes (`shownMoves`), when that is the view. */
export const useShownMoves = (
  session: SessionWithRanges | undefined,
): readonly MovedSinceReview[] => {
  const isHead = useUi((state) => state.scope === "head");
  const isAsked = isHead && session !== undefined;
  const moves = useMovedSinceReview(undefined, { enabled: isAsked }).data?.moves;
  const { data: marks } = useMarks("head", {
    enabled: isAsked && moves !== undefined && moves.length > 0,
    session,
  });
  const view = useUi(useShallow(viewOf));
  return useMemo(
    () => (isHead ? movesOf(session, marks, moves, view) : NONE),
    [isHead, session, marks, moves, view],
  );
};

/**
 * What a push took from each file since its review, as All changes shows it: without what is asked
 * for at the place it moved to.
 */
export const useShownEntries = (
  session: SessionWithRanges | undefined,
): readonly ChangedSinceReviewEntry[] => {
  const entries = session?.summary.changedSinceReview ?? NO_ENTRIES;
  const moves = useShownMoves(entries.length > 0 ? session : undefined);
  return useMemo(() => withoutMoved(entries, moves), [entries, moves]);
};

/** The moves whose marker All changes shows, as it is now. */
export const shownMovesNow = (
  session: SessionWithRanges | null | undefined,
  state: UiState = useUi.getState(),
): readonly MovedSinceReview[] => {
  const { pr } = state;
  if (!pr || !session) return NONE;
  const moves = queryClient.getQueryData(
    movedSinceReviewQuery(pr, session.snapshotId ?? "unbound").queryKey,
  )?.moves;
  return moves && moves.length > 0
    ? movesOf(session, composedMarks(pr, "head"), moves, state)
    : NONE;
};

/** What All changes shows a push took from each file since its review, as it is now. */
export const shownEntriesNow = (
  session: SessionWithRanges | null | undefined,
  state?: UiState,
): readonly ChangedSinceReviewEntry[] =>
  withoutMoved(session?.summary.changedSinceReview ?? NO_ENTRIES, shownMovesNow(session, state));
