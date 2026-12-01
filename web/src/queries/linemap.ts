import { prApiPath } from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import { useCallback, useMemo } from "react";
import {
  useQueries,
  type DefaultError,
  type NotifyOnChangeProps,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { LineMapPayload, PrRefPayload } from "@purr/api-types";
import type { BlobRef } from "../lib/threadPlacement.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { lineMapDisabledKey, lineMapKey } from "./keys.ts";
import { useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

export type LineMapLookup = (from: BlobRef, to: BlobRef) => LineMapPayload | "failed" | undefined;

export const lineMapQuery = (
  pr: PrRefPayload,
  snapshotId: string,
  from: BlobRef,
  to: BlobRef,
): QueryDef<LineMapPayload, DefaultError, ReturnType<typeof lineMapKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    placement: true,
    route: "GET linemap",
    snapshotId,
    queryKey: lineMapKey(pr, snapshotId, from, to),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: () => {
      const params = new URLSearchParams({
        from: from.rev,
        fromPath: from.path,
        to: to.rev,
        toPath: to.path,
      });
      return snapshotApi<LineMapPayload>(pr, `${prApiPath(pr)}/linemap?${params}`, snapshotId);
    },
  });

const SNAPSHOT_DISABLED_OPTIONS = { enabled: false } as const;
const LINEMAP_NOTIFY_PROPS: NotifyOnChangeProps = ["data", "isError"];
const EMPTY_LINEMAP_RECORD: Record<string, LineMapPayload | "failed"> = {};

const lineMapDisabledQueryOptions = {
  queryKey: lineMapDisabledKey(),
  enabled: false,
  notifyOnChangeProps: LINEMAP_NOTIFY_PROPS,
  staleTime: Number.POSITIVE_INFINITY,
  queryFn: (): Promise<LineMapPayload> => Promise.reject(new Error("no linemap")),
};

export const fetchLineMap = (
  ref: PrRefPayload,
  snapshotId: string,
  from: BlobRef,
  to: BlobRef,
): Promise<LineMapPayload> => {
  if (!to) return Promise.reject(new Error("to is required"));
  return queryClient.fetchQuery({ ...lineMapQuery(ref, snapshotId, from, to), staleTime: 0 });
};

export const useLineMaps = (
  requests: readonly { from: BlobRef; to: BlobRef }[],
  enabled: boolean = true,
): LineMapLookup => {
  const pr = useUi((state) => state.pr);
  const snapshotId = useSnapshotId(pr, SNAPSHOT_DISABLED_OPTIONS);
  const hasIdentity = pr !== null && snapshotId !== undefined;

  const queries = useMemo(
    () =>
      requests.map(({ from, to }) => {
        if (!hasIdentity) {
          return lineMapDisabledQueryOptions;
        }
        const query = lineMapQuery(pr, snapshotId, from, to);
        return {
          ...query,
          enabled: enabled && hasIdentity,
          notifyOnChangeProps: LINEMAP_NOTIFY_PROPS,
        };
      }),
    [requests, hasIdentity, pr?.owner, pr?.repo, pr?.number, snapshotId, enabled],
  );

  const combine = useCallback(
    (results: UseQueryResult<LineMapPayload>[]) => {
      if (requests.length === 0) return EMPTY_LINEMAP_RECORD;
      const record: Record<string, LineMapPayload | "failed"> = {};
      requests.forEach(({ from, to }, index) => {
        const result = results[index];
        const value = result?.data ?? (result?.isError ? "failed" : undefined);
        if (value) record[`${from.rev}\0${from.path}\0${to.rev}\0${to.path}`] = value;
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
    () => (from: BlobRef, to: BlobRef) =>
      lookupRecord[`${from.rev}\0${from.path}\0${to.rev}\0${to.path}`],
    [lookupRecord],
  );
};
