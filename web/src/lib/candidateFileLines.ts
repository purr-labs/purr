// The lines of a file a definition lookup points into, as the peek and Trace
// flow show them, and the preload that has them ready before they are shown.
import type { Side } from "@purr/api-types";
import { useCallback, useMemo } from "react";

import { useBlob, useConsumerSession, type HighlightSide } from "../queries.ts";
import { useUi } from "../store.ts";
import { fileInScope } from "./files.ts";
import type { SessionWithRanges } from "./scope.ts";
import { useBlobHighlight, usePreloadBlobHighlight } from "./useBlobHighlight.ts";

const BACKGROUND_HIGHLIGHT = { priority: "background" } as const;

/** Where the token looked up was read. */
export interface CandidateOrigin {
  commit: string;
  side: Side;
  surface: "diff" | "blob" | "commit";
  repoPath?: string;
}

/**
 * The side whose highlighting shows `path` for a lookup from `origin`. Only a
 * PR diff's RIGHT side names the scope file's blob: on `LEFT`, and on a blob
 * or commit surface (another revision than the scope's), `blob` is `""`, so
 * `useBlobHighlight` never mismatches it (F7).
 */
const candidateSide = (
  { commit, side, surface }: CandidateOrigin,
  path: string,
  session: SessionWithRanges | undefined,
  scope: string,
): HighlightSide => {
  const scopeFile =
    session && side === "RIGHT" && surface === "diff" ? fileInScope(session, scope, path) : null;
  return { blob: scopeFile?.blob ?? "", rev: commit, path };
};

/** The repository candidates are in: the origin's, else the commit tab's, else the PR's. */
const useCandidateRepoPath = (): ((origin: CandidateOrigin) => string) => {
  const prRepoPath = useUi((state) => state.pr?.repoPath);
  const tabRepoPath = useUi((state) => state.activeCommit?.repoPath);
  return useCallback(
    (origin) => origin.repoPath || tabRepoPath || prRepoPath || "",
    [prRepoPath, tabRepoPath],
  );
};

/**
 * Resolves syntax-highlighted HTML lines (or plain-text fallback lines) for a
 * file at `origin.commit` through the standard `useBlobHighlight` and
 * `useBlob` queries.
 */
export const useCandidateFileLines = (
  origin: CandidateOrigin,
  path: string,
  enabled = true,
  explicitBlob?: string | null,
): { htmlLines: readonly string[] | null; plainLines: readonly string[] | null } => {
  const { commit, side, surface } = origin;
  const scope = useUi((state) => state.scope);
  const session = useConsumerSession();
  const repoPath = useCandidateRepoPath()(origin);
  const repoRef = useMemo(() => (repoPath ? { repoPath } : undefined), [repoPath]);

  const highlightSide = useMemo(() => {
    if (!enabled) return null;
    const shown = candidateSide({ commit, side, surface }, path, session, scope);
    return explicitBlob ? { ...shown, blob: explicitBlob } : shown;
  }, [enabled, explicitBlob, commit, side, surface, path, session, scope]);
  const htmlLines = useBlobHighlight(highlightSide, repoRef, BACKGROUND_HIGHLIGHT);

  const blob = useBlob(repoPath, path, commit, enabled && htmlLines === null);

  return {
    htmlLines,
    plainLines: blob.data && !blob.data.tooLarge ? blob.data.lines : null,
  };
};

/** Fetches the highlighting `useCandidateFileLines` will ask for, and holds it until released. */
export const usePreloadCandidateFileLines = (): ((
  origin: CandidateOrigin,
  path: string,
) => (() => void) | null) => {
  const scope = useUi((state) => state.scope);
  const session = useConsumerSession();
  const repoPathOf = useCandidateRepoPath();
  const preload = usePreloadBlobHighlight();
  return useCallback(
    (origin, path) => {
      const repoPath = repoPathOf(origin);
      return preload(
        candidateSide(origin, path, session, scope),
        repoPath ? { repoPath } : undefined,
      );
    },
    [preload, repoPathOf, scope, session],
  );
};
