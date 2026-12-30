// The stop of a walkthrough as it is shown now, one coherent thing: the answer it is of, the
// versions and the whitespace setting that answer was laid out for, and the files the filter
// shows. Whatever writes, finds, moves or selects by a stop's lines asks here, and does nothing on
// null: between a push, or a change of setting, and the walkthrough laid out over it, the lines of
// a stop are not known for the rows there are.
import type { FileView, MarkChange, Walkthrough, WalkStop } from "@purr/api-types";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";

import { compilePathFilter, filesInScope, type ActiveFileFilter } from "./lib/files.ts";
import { sameMarksRevs } from "./lib/pendingReview.ts";
import { isAwaitingRows, reviewModel, subscribeReviewModels } from "./lib/reviewModels.ts";
import { scopeRevs, type SessionWithRanges } from "./lib/scope.ts";
import { stopFiles } from "./lib/sectionOrder.ts";
import { filesOnPage } from "./lib/walkGroup.ts";
import { isOfRevs, isSameStop, type ShownStop, type StopView } from "./lib/walkPart.ts";
import { ownerOf, stopAt } from "./lib/walkPath.ts";
import { walkStateIn } from "./lib/walkState.ts";
import { modeOf } from "./lib/whitespaceMode.ts";
import { cachedSession, useConsumerSession } from "./queries.ts";
import type { StopRef } from "./lib/panels.ts";
import { idNow, useShownWalk, useWalkthrough, walkthroughNow } from "./queries/walkthrough.ts";
import { queryClient } from "./queryClient.ts";
import { useUi, type UiState } from "./store.ts";

/** Whether the lines of `walk` are those of the versions `session` has of `scope`. */
export const isOfSession = (
  { revs }: Walkthrough,
  session: SessionWithRanges | undefined,
  scope: string,
): boolean => {
  if (session === undefined) return false;
  const { base, head } = scopeRevs(session, scope);
  return base !== null && sameMarksRevs({ base: revs.left, head: revs.right }, { base, head });
};

/** The walkthrough of what is on screen, for the versions and the setting there are now. */
export const walkNow = (): Walkthrough | null => {
  const { pr, scope } = useUi.getState();
  const walk = pr === null ? null : walkthroughNow();
  return pr !== null && walk !== null && isOfSession(walk, cachedSession(queryClient, pr), scope)
    ? walk
    : null;
};

/** The stop a panel (the active one, unless named) is on, shown or still loading. */
export const stopOfPanel = (panelId?: string): StopRef | undefined => {
  const { panels } = useUi.getState();
  return panels.panels.find(({ id }) => id === (panelId ?? panels.active))?.stop;
};

export const isOnStop = (panelId?: string): boolean => stopOfPanel(panelId) !== undefined;

/** Whether something a picture opened lies over the page of the active panel. */
export const isPageCovered = ({
  walkBeside,
  panels,
}: Pick<UiState, "walkBeside" | "panels">): boolean =>
  walkBeside !== null && walkBeside.panelId === panels.active;

/** The stop a panel (the active one, unless named) shows; null when it shows none now. */
export const shownStop = (panelId?: string): ShownStop | null => {
  const at = stopOfPanel(panelId);
  const walk = at === undefined ? null : walkNow();
  const stop = stopAt(walk, at);
  return walk === null || stop === null ? null : { walk, stop, ws: modeOf(useUi.getState()) };
};

/**
 * The stop that something kept is at, for whoever goes back there: a panel, a place, a scope. It is
 * there for as long as the walkthrough it is of has it, with that file in it, and else undefined:
 * then its file is shown alone. What is not read yet can still be there.
 */
export const stopNow = ({
  scope,
  path,
  stop: at,
}: {
  scope: string;
  path: string | null;
  stop?: StopRef | undefined;
}): StopRef | undefined => {
  const id = idNow(scope);
  if (at === undefined || id === undefined) return at;
  const walk = walkthroughNow(scope);
  if (id === at.walk && walk === null) return at;
  const stop = stopAt(walk, at);
  return stop !== null && (path === null || stop.files.some((file) => file.path === path))
    ? at
    : undefined;
};

/** What is said where `stopNow` left a stop for its file. */
export const NOT_IN_STOP = "This file is not in that stop any more, so it is shown on its own";

/** Whether `at`, which something was drawn or begun for, is still what there is to act on. */
export const isStopStillShown = (at: Pick<ShownStop, "walk" | "ws">): boolean =>
  at.ws === modeOf(useUi.getState()) && at.walk === walkNow();

/**
 * Whether the rows a panel (the active one, unless named) shows of `path` are those of `at`. Rows
 * from before stay on screen while others are read, and marking the file would mark those others.
 * So would it once those before are gone and the others are not there yet. True where there are no
 * rows to come: for a file without lines, or one that is folded or not opened.
 */
export const isShowingRowsOf = (at: ShownStop, path: string, panelId?: string): boolean => {
  const { panels, scope } = useUi.getState();
  const pane = panelId ?? panels.active;
  const model = reviewModel(pane, path) ?? reviewModel(undefined, path);
  if (model === undefined) return !isAwaitingRows(pane, path) && !isAwaitingRows(undefined, path);
  if (model.scope !== scope) return true;
  return Boolean(model.stop && isSameStop(model.stop, at));
};

/** `isShowingRowsOf`, as the rows come and go. */
export const useIsShowingRowsOf = (at: ShownStop, path: string, panelId?: string): boolean =>
  useSyncExternalStore(
    subscribeReviewModels,
    useCallback(() => isShowingRowsOf(at, path, panelId), [at, path, panelId]),
  );

/** Why something opened from a stop does not mark what it shows. */
export const NOT_OF_STOP = "Part of it is not in this stop. Open the file on its own to mark it";

/** Whether the reader opened the group that `at` is, for all of its files. */
export const isStopOpened = (
  ui: Pick<UiState, "walks" | "scope">,
  { walk, stop }: StopView,
): boolean => walkStateIn(ui, ui.scope, walk.id)?.opened.includes(stop.id) ?? false;

/** The paths of `stop` that are on its page, in its order there (`filesOnPage`). */
export const pathsOnPage = (
  stop: WalkStop,
  filter: ActiveFileFilter,
  isOpened: boolean,
): string[] => {
  const compiled = compilePathFilter(filter);
  const shown = stop.files.filter(({ path }) => compiled.test(path));
  return filesOnPage(stop, shown, isOpened).map(({ path }) => path);
};

/** The paths of `at` on its page now: also one that is in no diff of today. */
export const pathsOfStop = (at: StopView): string[] => {
  const ui = useUi.getState();
  return pathsOnPage(at.stop, ui.filter, isStopOpened(ui, at));
};

/** The files of `at` on its page, in its order; none while there is no stop to show. */
export const filesOfStop = (at: ShownStop | null): FileView[] => {
  const state = useUi.getState();
  const { pr, scope, filter } = state;
  const session = pr === null ? undefined : cachedSession(queryClient, pr);
  if (at === null || session === undefined) return [];
  return stopFiles(filesInScope(session, scope), filter, pathsOfStop(at));
};

/**
 * Whether `changes`, of the versions `revs`, are for lines a reader of `at` is shown: in files the
 * filter shows, and none of another stop. True without a stop, where files are shown whole.
 */
export const isOfShownStop = (
  at: ShownStop | null,
  changes: readonly MarkChange[],
  revs: { left: string; right: string },
): boolean => {
  if (at === null) return true;
  if (!isStopStillShown(at) || !isOfRevs(at, revs)) return false;
  const shown = new Set(filesOfStop(at).map(({ path }) => path));
  return changes.every(({ path, side, start, end }) => {
    if (!shown.has(path)) return false;
    const owner = ownerOf(at.walk, path);
    for (let line = start; line <= end; line++) {
      const stop = owner(side, line);
      if (stop !== null && stop.id !== at.stop.id) return false;
    }
    return true;
  });
};

/** The stop a document is of, and whether its lines can be marked: only while it is shown now. */
export interface DocumentStop extends ShownStop {
  readonly isCurrent: boolean;
}

/**
 * The stop that `named` is for the document that shows it, with the read it comes from. While another version
 * or setting is read, it is the one before, which goes with the rows from before.
 */
export const useDocumentStop = (
  named: StopRef,
): {
  at: DocumentStop | null;
  walk: Walkthrough | null;
  read: ReturnType<typeof useWalkthrough>;
} => {
  const read = useWalkthrough();
  const { walk, isPlaceholder } = useShownWalk();
  const scope = useUi((state) => state.scope);
  const session = useConsumerSession();
  const wanted = useUi(modeOf);
  const readFor = useRef(wanted);
  if (!isPlaceholder) readFor.current = wanted;
  const ws = readFor.current;
  const stop = stopAt(walk, named);
  const isCurrent =
    !isPlaceholder && walk !== null && isOfSession(walk, session ?? undefined, scope);
  const at = useMemo(
    () => (walk === null || stop === null ? null : { walk, stop, ws, isCurrent }),
    [walk, stop, ws, isCurrent],
  );
  return { at, walk, read };
};
