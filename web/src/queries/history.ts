import { useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { HistoryPayload, PrRefPayload } from "@purr/api-types";
import { prPath } from "../lib/prRef.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { historyDisabledKey, historyKey } from "./keys.ts";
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
      return snapshotApi<HistoryPayload>(pr, `${prPath(pr)}/history?${params}`, snapshotId);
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
  const pr = useUi((state) => state.pr);
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const hasInputs = pr !== null && path !== null && rev !== null;
  const hasIdentity = hasInputs && snapshotId !== undefined;
  const options = useMemo(() => {
    if (!hasIdentity) {
      return historyDisabledQueryOptions;
    }
    const query = historyQuery(pr, snapshotId, path, rev);
    return {
      ...query,
      enabled: enabled && hasIdentity,
    };
  }, [hasIdentity, pr, snapshotId, path, rev, enabled]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<HistoryPayload>);
  useArmClonePoll(query.data?.history === "shallow", query.dataUpdatedAt);
  return query;
};
