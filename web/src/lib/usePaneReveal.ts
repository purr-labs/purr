// Carries out `RevealRequest`s for a diff panel — shared by single-file
// `DiffPane` and `FolderDiff` so section expansion, non-placeholder diff
// readiness, `reader.release()`, scroll positioning, and `ackRequest` have
// a single owner.

import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { ackRequest, LANDING_DEADLINE_MS } from "../navTransaction.ts";
import { diffKey } from "../queries.ts";
import { effectiveContext, toast, useUi } from "../store.ts";
import { queryLineElement } from "./panels.ts";
import type { PlaceKeeper } from "./placeKeeper.ts";
import { whenPresent } from "./whenPresent.ts";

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
    if (!revealRequest || !active || revealRequest.scroll === "expand") return undefined;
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
      const st = useUi.getState();
      if (st.pr !== null) {
        const key = diffKey(
          st.pr,
          snapshotId,
          st.scope,
          targetPath,
          effectiveContext(st),
          st.hideWhitespace,
        );
        const qState = queryClient.getQueryState(key);
        const ready =
          queryClient.getQueryData(key) !== undefined &&
          !(qState?.isInvalidated && qState.fetchStatus === "fetching");
        if (!ready) return null;
      }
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
