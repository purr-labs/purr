import { prApiPath } from "@purr/api-types";
import { useContext, useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { HistoryPayload, PrRefPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { historyDisabledKey, historyKey, repoHistoryKey } from "./keys.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { useArmClonePoll } from "./lineHistory.ts";

export const historyQuery = (
  pr: PrRefPayload,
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
  owner: string,
  repo: string,
  path: string,
  rev: string,
): QueryDef<HistoryPayload, DefaultError, ReturnType<typeof repoHistoryKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    historyDependent: true,
    queryKey: repoHistoryKey(owner, repo, path, rev),
    queryFn: () => {
      const params = new URLSearchParams({ path, rev });
      return api<HistoryPayload>(
        `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/history?${params}`,
      );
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
    commitTarget !== null &&
    commitTarget.owner !== "" &&
    commitTarget.repo !== "" &&
    path !== null &&
    rev !== null;
  const hasPrIdentity =
    commitTarget === null &&
    pr !== null &&
    path !== null &&
    rev !== null &&
    snapshotId !== undefined;

  const commitOwner = commitTarget?.owner ?? "";
  const commitRepo = commitTarget?.repo ?? "";

  const options = useMemo(() => {
    if (hasCommitIdentity && path !== null && rev !== null) {
      return {
        ...repoHistoryQuery(commitOwner, commitRepo, path, rev),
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
    commitOwner,
    commitRepo,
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
  owner: string,
  repo: string,
  path: string | null,
  rev: string | null,
  enabled: boolean = true,
): UseQueryResult<HistoryPayload> => {
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const hasInputs = Boolean(owner && repo && path && rev);
  const options = useMemo(() => {
    if (hasInputs && path !== null && rev !== null) {
      return {
        ...repoHistoryQuery(owner, repo, path, rev),
        enabled: enabled && hasInputs,
      };
    }
    return historyDisabledQueryOptions;
  }, [hasInputs, owner, repo, path, rev, enabled]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<HistoryPayload>);
  const samePrRepo = activeCommit === null && pr !== null && pr.owner === owner && pr.repo === repo;
  useArmClonePoll(samePrRepo && query.data?.history === "shallow", query.dataUpdatedAt);
  return query;
};
