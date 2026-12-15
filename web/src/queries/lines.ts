import { prApiPath } from "@purr/api-types";
import { useCallback, useContext, useMemo } from "react";
import {
  useQueries,
  type DefaultError,
  type NotifyOnChangeProps,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BlobLinesPayload, PrLocated } from "@purr/api-types";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { blobLinesDisabledKey, blobLinesKey, repoBlobLinesKey } from "./keys.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { type ReadScope } from "../lib/prRef.ts";
import { commitTabScope } from "../lib/readScope.tsx";

export interface BlobLinesRequest {
  rev: string;
  path: string;
  from: number;
  to: number;
}

export type BlobLinesState =
  | { status: "loading" }
  | { status: "failed" }
  /** Waiting on the network (offline): not failed, but not on its way either. */
  | { status: "paused" }
  | { status: "loaded"; payload: BlobLinesPayload };

const LINES_LOADING: BlobLinesState = { status: "loading" };

/** Not here yet, whether on its way or waiting on the network: what most readers wait on. */
export const isLinesPending = (state: BlobLinesState): boolean =>
  state.status === "loading" || state.status === "paused";

export const blobLinesQuery = (
  pr: PrLocated,
  snapshotId: string,
  rev: string,
  path: string,
  from: number,
  to: number,
): QueryDef<BlobLinesPayload, DefaultError, ReturnType<typeof blobLinesKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    placement: true,
    route: "GET lines",
    snapshotId,
    queryKey: blobLinesKey(pr, snapshotId, rev, path, from, to),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: () => {
      const params = new URLSearchParams({ rev, path, from: String(from), to: String(to) });
      return snapshotApi<BlobLinesPayload>(pr, `${prApiPath(pr)}/lines?${params}`, snapshotId);
    },
  });

export const repoBlobLinesQuery = (
  scope: ReadScope,
  repoPath: string,
  rev: string,
  path: string,
  from: number,
  to: number,
): QueryDef<BlobLinesPayload, DefaultError, ReturnType<typeof repoBlobLinesKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    placement: true,
    queryKey: repoBlobLinesKey(scope, repoPath, rev, path, from, to),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: () => {
      const params = new URLSearchParams({ rev, path, from: String(from), to: String(to) });
      return scopedRepoApi<BlobLinesPayload>(scope, repoPath, `/lines?${params}`);
    },
  });

const SNAPSHOT_DISABLED_OPTIONS = { enabled: false } as const;
const LINES_NOTIFY_PROPS: NotifyOnChangeProps = ["data", "isError", "fetchStatus"];
const EMPTY_LINES_RECORD: Record<string, BlobLinesState> = {};

const blobLinesDisabledQueryOptions = {
  queryKey: blobLinesDisabledKey(),
  enabled: false,
  notifyOnChangeProps: LINES_NOTIFY_PROPS,
  staleTime: Number.POSITIVE_INFINITY,
  queryFn: (): Promise<BlobLinesPayload> => Promise.reject(new Error("no lines")),
};

export const useBlobLines = (
  requests: readonly BlobLinesRequest[],
  enabled: boolean = true,
): ((request: BlobLinesRequest) => BlobLinesState) => {
  const surface = useContext(DiffSurfaceContext);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitTarget = surface.kind === "commit" ? surface : activeCommit;
  const pr = useUi((state) => state.pr);
  const snapshotId = useSnapshotId(pr, SNAPSHOT_DISABLED_OPTIONS);
  const hasCommitIdentity = commitTarget !== null && commitTarget.repoPath !== "";
  const hasPrIdentity = commitTarget === null && pr !== null && snapshotId !== undefined;
  const hasIdentity = hasCommitIdentity || hasPrIdentity;

  const commitRepoPath = commitTarget?.repoPath ?? "";
  const commitScope = commitTabScope(commitTarget);

  const queries = useMemo(
    () =>
      requests.map(({ rev, path, from, to }) => {
        if (hasCommitIdentity) {
          const query = repoBlobLinesQuery(commitScope, commitRepoPath, rev, path, from, to);
          return {
            ...query,
            enabled: enabled && hasCommitIdentity,
            notifyOnChangeProps: LINES_NOTIFY_PROPS,
          };
        }
        if (hasPrIdentity && pr !== null && snapshotId !== undefined) {
          const query = blobLinesQuery(pr, snapshotId, rev, path, from, to);
          return {
            ...query,
            enabled: enabled && hasPrIdentity,
            notifyOnChangeProps: LINES_NOTIFY_PROPS,
          };
        }
        return blobLinesDisabledQueryOptions;
      }),
    [requests, hasCommitIdentity, commitRepoPath, hasPrIdentity, pr?.locator, snapshotId, enabled],
  );

  const combine = useCallback(
    (results: UseQueryResult<BlobLinesPayload>[]) => {
      if (requests.length === 0) return EMPTY_LINES_RECORD;
      const record: Record<string, BlobLinesState> = {};
      requests.forEach(({ rev, path, from, to }, index) => {
        const result = results[index];
        const state: BlobLinesState | null = result?.data
          ? { status: "loaded", payload: result.data }
          : result?.isError
            ? { status: "failed" }
            : result?.fetchStatus === "paused"
              ? { status: "paused" }
              : null;
        if (state) record[`${rev}\0${path}\0${from}\0${to}`] = state;
      });
      return record;
    },
    [requests],
  );

  const lookupRecord = useQueries({
    queries,
    combine,
    subscribed: enabled && hasIdentity && queries.length > 0,
  });

  return useMemo(
    () =>
      ({ rev, path, from, to }: BlobLinesRequest) =>
        lookupRecord[`${rev}\0${path}\0${from}\0${to}`] ?? LINES_LOADING,
    [lookupRecord],
  );
};
