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
import type { CheckAnnotationsPayload, PrRefPayload } from "@purr/api-types";
import { defineQuery, type QueryDef } from "./define.ts";
import { checkAnnotationsDisabledKey, checkAnnotationsKey } from "./keys.ts";
import { useRoutedPr, useSession, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

export const fetchCheckAnnotations = (
  ref: PrRefPayload,
  scope: string = "head",
  snapshotId?: string,
): Promise<CheckAnnotationsPayload> =>
  snapshotApi<CheckAnnotationsPayload>(
    ref,
    `${prApiPath(ref)}/annotations?scope=${encodeURIComponent(scope || "head")}`,
    snapshotId,
  );

export const checkAnnotationsQuery = (
  ref: PrRefPayload,
  snapshotId: string,
  scope: string = "head",
): QueryDef<CheckAnnotationsPayload, DefaultError, ReturnType<typeof checkAnnotationsKey>> => {
  const targetScope = scope || "head";
  return defineQuery({
    class: "on-demand",
    account: "github",
    recoverOnReconnect: true,
    route: "GET annotations",
    snapshotId,
    queryKey: checkAnnotationsKey(ref, snapshotId, targetScope),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: () =>
      snapshotApi<CheckAnnotationsPayload>(
        ref,
        `${prApiPath(ref)}/annotations?scope=${encodeURIComponent(targetScope)}`,
        snapshotId,
      ),
  });
};

const checkAnnotationsDisabledQueryOptions = (scope: string = "head") => ({
  queryKey: checkAnnotationsDisabledKey(scope),
  enabled: false,
  staleTime: Number.POSITIVE_INFINITY,
  queryFn: (): Promise<CheckAnnotationsPayload> =>
    Promise.reject(new Error("no check annotations")),
});

export const useCheckAnnotations = (
  scope: string = "head",
  options?: { snapshotId?: string },
): UseQueryResult<CheckAnnotationsPayload> => {
  const pr = useRoutedPr();
  const session = useSession().data;
  const snapshotIdFromHook = useSnapshotId(options?.snapshotId !== undefined ? null : pr, {
    enabled: false,
  });
  const snapshotId = options?.snapshotId ?? session?.snapshotId ?? snapshotIdFromHook;
  const targetScope = scope || "head";
  const hasIdentity = pr !== null && snapshotId !== undefined && session !== undefined;

  const client = useQueryClient();
  const account = useActivePrRevision(pr);
  const queryOptions = useMemo(() => {
    if (!hasIdentity) return checkAnnotationsDisabledQueryOptions(targetScope);
    const query = checkAnnotationsQuery(pr, snapshotId, targetScope);
    return {
      ...query,
      placeholderData: () => previousGithubData<CheckAnnotationsPayload>(client, query.queryKey),
      enabled: account !== undefined,
    };
  }, [hasIdentity, pr, snapshotId, targetScope, client, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(queryOptions as UseQueryOptions<CheckAnnotationsPayload>);
};
