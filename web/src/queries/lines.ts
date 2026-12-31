import { prApiPath } from "@purr/api-types";
import { useCallback, useContext, useMemo, useRef } from "react";
import {
  useQueries,
  useQuery,
  type DefaultError,
  type NotifyOnChangeProps,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BlobLinesPayload, PrLocated, SearchResponse, SearchResult } from "@purr/api-types";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { blobLinesDisabledKey, blobLinesKey, repoBlobLinesKey } from "./keys.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { useSessionRepo, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { prReadScope, type ReadScope } from "../lib/prRef.ts";
import { commitTabScope } from "../lib/readScope.tsx";
import { resultSource } from "../lib/searchResults.ts";

export interface BlobLinesRequest {
  rev: string;
  path: string;
  from: number;
  to: number;
}

export type BlobLinesState =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "loaded"; payload: BlobLinesPayload };

const LINES_LOADING: BlobLinesState = { status: "loading" };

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
const LINES_NOTIFY_PROPS: NotifyOnChangeProps = ["data", "isError"];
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

/**
 * Lines of any file of the repository at a revision of the open pull request, whose own route
 * answers only for the files it changes. `isCurrent`: whether that revision is one of the snapshot
 * there is now. Else what was read before stays: the new one may not answer for it.
 */
export const useLinesAt = (
  { rev, path, from, to }: BlobLinesRequest,
  { isInChange, isCurrent }: { isInChange: boolean; isCurrent: boolean },
): UseQueryResult<BlobLinesPayload> => {
  const pr = useUi((state) => state.pr);
  const snapshotNow = useSnapshotId(pr, SNAPSHOT_DISABLED_OPTIONS);
  const readIn = useRef(snapshotNow);
  if (isCurrent) readIn.current = snapshotNow;
  const snapshotId = readIn.current;
  const repo = useSessionRepo(pr);
  const options = useMemo(() => {
    if (pr === null) return blobLinesDisabledQueryOptions;
    if (isInChange) {
      return snapshotId === undefined
        ? blobLinesDisabledQueryOptions
        : blobLinesQuery(pr, snapshotId, rev, path, from, to);
    }
    return repo === undefined
      ? blobLinesDisabledQueryOptions
      : repoBlobLinesQuery(prReadScope(pr), repo, rev, path, from, to);
  }, [pr, snapshotId, repo, isInChange, rev, path, from, to]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<BlobLinesPayload>);
};

/**
 * Lines around a result, at the searched revision and the path of the result's side. In a commit
 * tab: always the repository's route, in the commit's read scope. In a PR: the repository's for a
 * whole-tree result outside the diff, which the PR's route refuses, else the PR's.
 */
export const useResultLines = (
  result: SearchResult | null,
  revs: SearchResponse["revs"] | null,
  radius: number,
): BlobLinesState => {
  const activeCommit = useUi((state) => state.activeCommit);
  const pr = useUi((state) => state.pr);
  const snapshotId = useSnapshotId(pr, SNAPSHOT_DISABLED_OPTIONS);
  const prRepo = useSessionRepo(pr);

  const options = useMemo(() => {
    if (result === null || revs === null) return blobLinesDisabledQueryOptions;
    const { rev, path } = resultSource(result, revs);
    const from = Math.max(1, result.line - radius);
    const to = result.line + radius;
    const repoLines = (scope: ReadScope, repoPath: string) => ({
      ...repoBlobLinesQuery(scope, repoPath, rev, path, from, to),
      notifyOnChangeProps: LINES_NOTIFY_PROPS,
    });
    if (activeCommit !== null)
      return repoLines(commitTabScope(activeCommit), activeCommit.repoPath);
    if (pr === null) return blobLinesDisabledQueryOptions;
    if (result.kind === "repo" && result.inDiff !== true) {
      return prRepo === undefined
        ? blobLinesDisabledQueryOptions
        : repoLines(prReadScope(pr), prRepo);
    }
    if (snapshotId === undefined) return blobLinesDisabledQueryOptions;
    return {
      ...blobLinesQuery(pr, snapshotId, rev, path, from, to),
      notifyOnChangeProps: LINES_NOTIFY_PROPS,
    };
  }, [result, revs, radius, activeCommit, pr, prRepo, snapshotId]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const { data, isError } = useQuery(options as UseQueryOptions<BlobLinesPayload>);
  return useMemo(
    () =>
      data ? { status: "loaded", payload: data } : isError ? { status: "failed" } : LINES_LOADING,
    [data, isError],
  );
};
