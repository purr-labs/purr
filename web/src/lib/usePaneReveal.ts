// Carries out `RevealRequest`s for a diff panel — shared by single-file
// `DiffPane` and `FolderDiff` so section expansion, non-placeholder diff
// readiness, `reader.release()`, scroll positioning, and `ackRequest` have
// a single owner.

import { useEffect, useRef } from "react";
import { useIsFetching, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";

import { ackRequest, LANDING_DEADLINE_MS } from "../navTransaction.ts";
import { diffKey, rangeViewsKey } from "../queries.ts";
import { isFetchedScope } from "./scope.ts";
import { effectiveContext, toast, useUi } from "../store.ts";
import { queryLineElement } from "./panels.ts";
import type { PlaceKeeper } from "./placeKeeper.ts";
import { whenPresent } from "./whenPresent.ts";

/** `path`'s diff query key for the current scope and context (null outside a PR). */
const currentDiffKey = (
  st: ReturnType<typeof useUi.getState>,
  snapshotId: string,
  path: string,
): readonly unknown[] | null =>
  st.pr === null
    ? null
    : diffKey(st.pr, snapshotId, st.scope, path, effectiveContext(st), st.hideWhitespace);

const NO_KEY: readonly unknown[] = ["no-view"];

/**
 * Whether the view a landing reads is fetching, as a subscription: `path`'s
 * diff (the one `isDiffReady` checks) or, for a fetched scope, its range
 * view, whose revisions placement numbers threads by. What waits on it
 * re-renders when a fetch ends, even one that returned the same data.
 */
export const useViewFetching = (snapshotId: string, path: string): boolean => {
  const diff = useUi(useShallow((st) => currentDiffKey(st, snapshotId, path)));
  const range = useUi(
    useShallow((st) =>
      st.pr !== null && isFetchedScope(st.scope)
        ? [...rangeViewsKey(st.pr, snapshotId), st.scope]
        : null,
    ),
  );
  const diffFetching = useIsFetching({ queryKey: diff ?? NO_KEY, exact: true });
  const rangeFetching = useIsFetching({ queryKey: range ?? NO_KEY });
  return diffFetching + rangeFetching > 0;
};

/**
 * Whether `path`'s diff for the CURRENT scope and context is in hand and not
 * being replaced: what a landing must wait for, so it never answers from the
 * rows of the view it is leaving (a scope switch, a widened context).
 */
export const isDiffReady = (
  queryClient: QueryClient,
  snapshotId: string,
  path: string,
): boolean => {
  const key = currentDiffKey(useUi.getState(), snapshotId, path);
  if (key === null) return true;
  const qState = queryClient.getQueryState(key);
  return (
    queryClient.getQueryData(key) !== undefined &&
    !(qState?.isInvalidated && qState.fetchStatus === "fetching")
  );
};

export interface UsePaneRevealOptions {
  panelId: string;
  active: boolean;
  enabled?: boolean;
  mode: "single-file" | "folder";
  path: string | null;
  snapshotId: string;
  keeper: PlaceKeeper;
  readerRelease?: () => void;
  getTargetRoot: (targetPath: string) => Element | null;
  onExpandSection?: (targetPath: string) => void;
}

export const usePaneReveal = ({
  panelId,
  active,
  enabled = true,
  mode,
  path,
  snapshotId,
  keeper,
  readerRelease,
  getTargetRoot,
  onExpandSection,
}: UsePaneRevealOptions): void => {
  const queryClient = useQueryClient();
  const getTargetRootRef = useRef(getTargetRoot);
  getTargetRootRef.current = getTargetRoot;
  const readerReleaseRef = useRef(readerRelease);
  readerReleaseRef.current = readerRelease;
  const onExpandRef = useRef(onExpandSection);
  onExpandRef.current = onExpandSection;
  const isFolder = mode === "folder";

  const revealRequest = useUi((state) => {
    if (!enabled) return null;
    const request = state.revealRequest;
    if (!request || request.panelId !== panelId) return null;
    if (!isFolder && request.path !== path) return null;
    return request;
  });

  useEffect(() => {
    if (revealRequest && onExpandRef.current) {
      onExpandRef.current(revealRequest.path);
    }
  }, [revealRequest]);

  useEffect(() => {
    // A thread landing waits for the pane to place it (`ThreadLanding` in DiffPane),
    // which turns it into a line or file-start request.
    if (
      !revealRequest ||
      !active ||
      revealRequest.scroll === "expand" ||
      revealRequest.scroll === "thread"
    ) {
      return undefined;
    }
    const { id, path: targetPath, scroll, target: targetKey } = revealRequest;

    if (scroll === "file-start" && !isFolder) {
      readerReleaseRef.current?.();
      keeper.scrollPaneTo(0);
      ackRequest(id, true);
      return undefined;
    }

    if (scroll === "line" && !targetKey) {
      ackRequest(id, false);
      return undefined;
    }

    const find = (): Element | null => {
      const root = getTargetRootRef.current(targetPath);
      if (!root) return null;
      if (scroll === "file-start") return root;
      if (!isDiffReady(queryClient, snapshotId, targetPath)) return null;
      return queryLineElement(root, targetKey!, null);
    };

    return whenPresent(find, LANDING_DEADLINE_MS, (element) => {
      if (element) {
        readerReleaseRef.current?.();
        keeper.revealInPane(element, { block: scroll === "file-start" ? "start" : "center" });
        ackRequest(id, true);
      } else {
        if (scroll === "line") toast("Target line not visible");
        ackRequest(id, false);
      }
    });
  }, [revealRequest, active, isFolder, snapshotId, keeper, queryClient]);
};
