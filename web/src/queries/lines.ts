import { prApiPath } from "@purr/api-types";
import { useCallback, useContext, useMemo } from "react";
import {
  useQueries,
  type DefaultError,
  type NotifyOnChangeProps,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BlobLinesPayload, PrRefPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { blobLinesDisabledKey, blobLinesKey, repoBlobLinesKey } from "./keys.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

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
  pr: PrRefPayload,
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
  owner: string,
  repo: string,
  rev: string,
  path: string,
  from: number,
  to: number,
): QueryDef<BlobLinesPayload, DefaultError, ReturnType<typeof repoBlobLinesKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    placement: true,
    queryKey: repoBlobLinesKey(owner, repo, rev, path, from, to),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: () => {
      const params = new URLSearchParams({ rev, path, from: String(from), to: String(to) });
      return api<BlobLinesPayload>(
        `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/lines?${params}`,
      );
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
  const hasCommitIdentity =
    commitTarget !== null && commitTarget.owner !== "" && commitTarget.repo !== "";
  const hasPrIdentity = commitTarget === null && pr !== null && snapshotId !== undefined;
  const hasIdentity = hasCommitIdentity || hasPrIdentity;

  const commitOwner = commitTarget?.owner ?? "";
  const commitRepo = commitTarget?.repo ?? "";

  const queries = useMemo(
    () =>
      requests.map(({ rev, path, from, to }) => {
        if (hasCommitIdentity) {
          const query = repoBlobLinesQuery(commitOwner, commitRepo, rev, path, from, to);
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
    [
      requests,
      hasCommitIdentity,
      commitOwner,
      commitRepo,
      hasPrIdentity,
      pr?.owner,
      pr?.repo,
      pr?.number,
      snapshotId,
      enabled,
    ],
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
