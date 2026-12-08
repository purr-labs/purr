import { prApiPath } from "@purr/api-types";
import { useContext, useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { HistoryPayload, PrLocated } from "@purr/api-types";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { historyDisabledKey, historyKey, repoHistoryKey } from "./keys.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { useArmClonePoll } from "./lineHistory.ts";
import { isPrRepo, type ReadScope } from "../lib/prRef.ts";
import { commitTabScope, useReadScope } from "../lib/readScope.tsx";

export const historyQuery = (
  pr: PrLocated,
  snapshotId: string,
  path: string,
  rev: string,
): QueryDef<HistoryPayload, DefaultError, ReturnType<typeof historyKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    historyDependent: true,
    route: "GET history",
    snapshotId,
    queryKey: historyKey(pr, snapshotId, path, rev),
    queryFn: () => {
      const params = new URLSearchParams({ path, rev });
      return snapshotApi<HistoryPayload>(pr, `${prApiPath(pr)}/history?${params}`, snapshotId);
    },
  });

export const repoHistoryQuery = (
  scope: ReadScope,
  repoPath: string,
  path: string,
  rev: string,
): QueryDef<HistoryPayload, DefaultError, ReturnType<typeof repoHistoryKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    historyDependent: true,
    queryKey: repoHistoryKey(scope, repoPath, path, rev),
    queryFn: () => {
      const params = new URLSearchParams({ path, rev });
      return scopedRepoApi<HistoryPayload>(scope, repoPath, `/history?${params}`);
    },
  });

const historyDisabledQueryOptions = {
  queryKey: historyDisabledKey(),
  enabled: false,
  staleTime: Number.POSITIVE_INFINITY,
  queryFn: (): Promise<HistoryPayload> => Promise.reject(new Error("no history")),
};

/** The Blame panel's file-history list, up to `rev` (the scope's head-side rev). */
export const useHistory = (
  path: string | null,
  rev: string | null,
  enabled: boolean,
): UseQueryResult<HistoryPayload> => {
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const pr = useUi((state) => state.pr);
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const hasCommitIdentity =
    commitTarget !== null && commitTarget.repoPath !== "" && path !== null && rev !== null;
  const hasPrIdentity =
    commitTarget === null &&
    pr !== null &&
    path !== null &&
    rev !== null &&
    snapshotId !== undefined;

  const commitRepoPath = commitTarget?.repoPath ?? "";
  const commitScope = commitTabScope(commitTarget);

  const options = useMemo(() => {
    if (hasCommitIdentity && path !== null && rev !== null) {
      return {
        ...repoHistoryQuery(commitScope, commitRepoPath, path, rev),
        enabled: enabled && hasCommitIdentity,
      };
    }
    if (hasPrIdentity && pr !== null && snapshotId !== undefined && path !== null && rev !== null) {
      return {
        ...historyQuery(pr, snapshotId, path, rev),
        enabled: enabled && hasPrIdentity,
      };
    }
    return historyDisabledQueryOptions;
  }, [
    hasCommitIdentity,
    commitScope,
    commitRepoPath,
    hasPrIdentity,
    pr,
    snapshotId,
    path,
    rev,
    enabled,
  ]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<HistoryPayload>);
  useArmClonePoll(query.data?.history === "shallow", query.dataUpdatedAt);
  return query;
};

/**
 * Repository-scoped file history (`git log --follow` up to `rev`), usable for
 * unchanged files and arbitrary historical revisions (e.g. `BlobPane`).
 */
export const useRepoHistory = (
  repoPath: string,
  path: string | null,
  rev: string | null,
  enabled: boolean = true,
): UseQueryResult<HistoryPayload> => {
  const scope = useReadScope();
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const hasInputs = Boolean(repoPath && path && rev);
  const options = useMemo(() => {
    if (hasInputs && path !== null && rev !== null) {
      return {
        ...repoHistoryQuery(scope, repoPath, path, rev),
        enabled: enabled && hasInputs,
      };
    }
    return historyDisabledQueryOptions;
  }, [hasInputs, scope, repoPath, path, rev, enabled]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<HistoryPayload>);
  const samePrRepo = activeCommit === null && isPrRepo(pr, repoPath);
  useArmClonePoll(samePrRepo && query.data?.history === "shallow", query.dataUpdatedAt);
  return query;
};
