import { useCallback, useMemo } from "react";
import {
  useQueries,
  type DefaultError,
  type NotifyOnChangeProps,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { BlobLinesPayload, PrRefPayload } from "@purr/api-types";
import { prPath } from "../lib/prRef.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { blobLinesDisabledKey, blobLinesKey } from "./keys.ts";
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
      return snapshotApi<BlobLinesPayload>(pr, `${prPath(pr)}/lines?${params}`, snapshotId);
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
  const pr = useUi((state) => state.pr);
  const snapshotId = useSnapshotId(pr, SNAPSHOT_DISABLED_OPTIONS);
  const hasIdentity = pr !== null && snapshotId !== undefined;

  const queries = useMemo(
    () =>
      requests.map(({ rev, path, from, to }) => {
        if (!hasIdentity) {
          return blobLinesDisabledQueryOptions;
        }
        const query = blobLinesQuery(pr, snapshotId, rev, path, from, to);
        return {
          ...query,
          enabled: enabled && hasIdentity,
          notifyOnChangeProps: LINES_NOTIFY_PROPS,
        };
      }),
    [requests, hasIdentity, pr?.owner, pr?.repo, pr?.number, snapshotId, enabled],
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
