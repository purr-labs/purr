import { prApiPath } from "@purr/api-types";
import { previousGithubData } from "./account.ts";
import { useActivePrRevision } from "./acting.ts";
import { useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { CommitChecksPayload, PrRefPayload } from "@purr/api-types";
import { defineQuery, type QueryDef } from "./define.ts";
import { commitChecksDisabledKey, commitChecksKey } from "./keys.ts";
import { useRoutedPr, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

export const commitChecksQuery = (
  ref: PrRefPayload,
  snapshotId: string,
): QueryDef<CommitChecksPayload, DefaultError, ReturnType<typeof commitChecksKey>> =>
  defineQuery({
    class: "snapshot",
    account: "github",
    route: "GET commit-checks",
    snapshotId,
    queryKey: commitChecksKey(ref, snapshotId),
    queryFn: (): Promise<CommitChecksPayload> =>
      snapshotApi<CommitChecksPayload>(ref, `${prApiPath(ref)}/commit-checks`, snapshotId),
  });

const commitChecksDisabledQueryOptions = {
  queryKey: commitChecksDisabledKey(),
  enabled: false,
  staleTime: Number.POSITIVE_INFINITY,
  queryFn: (): Promise<CommitChecksPayload> => Promise.reject(new Error("no commit checks")),
};

export const useCommitChecks = (options?: {
  snapshotId?: string;
}): UseQueryResult<CommitChecksPayload> => {
  const pr = useRoutedPr();
  const snapshotIdFromHook = useSnapshotId(options?.snapshotId !== undefined ? null : pr, {
    enabled: false,
  });
  const snapshotId = options?.snapshotId ?? snapshotIdFromHook;
  const hasIdentity = pr !== null && snapshotId !== undefined;

  const client = useQueryClient();
  const account = useActivePrRevision(pr);
  const queryOptions = useMemo(() => {
    if (!hasIdentity) return commitChecksDisabledQueryOptions;
    const query = commitChecksQuery(pr, snapshotId);
    return {
      ...query,
      placeholderData: () => previousGithubData<CommitChecksPayload>(client, query.queryKey),
      enabled: account !== undefined,
    };
  }, [hasIdentity, pr, snapshotId, client, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(queryOptions as UseQueryOptions<CommitChecksPayload>);
};
