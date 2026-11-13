import { useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { DefinitionPayload, PrRefPayload } from "@purr/api-types";
import { prPath } from "../lib/prRef.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { definitionDisabledKey, definitionKey, type DefinitionParams } from "./keys.ts";
import { useRoutedPr, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

export type DefinitionQueryKey =
  | ReturnType<typeof definitionKey>
  | ReturnType<typeof definitionDisabledKey>;

const fetchDefinition = (
  ref: PrRefPayload,
  snapshotId: string,
  p: DefinitionParams,
  signal?: AbortSignal,
): Promise<DefinitionPayload> => {
  const params = new URLSearchParams({
    rev: p.commit,
    side: p.side ?? "RIGHT",
    path: p.path,
    line: String(p.line),
    column: String(p.column),
  });
  if (p.scope && p.scope !== "head") {
    params.set("scope", p.scope);
  }
  return snapshotApi<DefinitionPayload>(
    ref,
    `${prPath(ref)}/definition?${params.toString()}`,
    snapshotId,
    { signal },
  );
};

export const definitionQuery = (
  ref: PrRefPayload,
  snapshotId: string,
  p: DefinitionParams,
): QueryDef<DefinitionPayload, DefaultError, DefinitionQueryKey> =>
  defineQuery<DefinitionPayload, DefinitionQueryKey>({
    class: "snapshot",
    account: "local",
    route: "GET definition",
    snapshotId,
    queryKey: definitionKey(ref, snapshotId, p),
    retry: false,
    staleTime: (query) => (query.state.data?.transient ? 0 : Infinity),
    refetchOnMount: (query) => Boolean(query.state.data?.transient),
    queryFn: ({ signal }) => fetchDefinition(ref, snapshotId, p, signal),
  });

export const definitionDisabledQuery = (): QueryDef<
  DefinitionPayload,
  DefaultError,
  DefinitionQueryKey
> =>
  defineQuery<DefinitionPayload, DefinitionQueryKey>({
    class: "snapshot",
    account: "local",
    queryKey: definitionDisabledKey(),
    enabled: false,
    queryFn: (): Promise<DefinitionPayload> =>
      Promise.reject(new Error("no definition lookup available")),
  });

export const useDefinition = (
  p: DefinitionParams | null,
  options?: { snapshotId?: string },
): UseQueryResult<DefinitionPayload> => {
  const pr = useRoutedPr();
  const snapshotIdFromHook = useSnapshotId(options?.snapshotId !== undefined ? null : pr, {
    enabled: false,
  });
  const snapshotId = options?.snapshotId ?? snapshotIdFromHook;
  const hasIdentity = pr !== null && snapshotId !== undefined && p !== null;

  const queryOptions = useMemo((): UseQueryOptions<
    DefinitionPayload,
    DefaultError,
    DefinitionPayload,
    DefinitionQueryKey
  > => {
    if (!hasIdentity) return definitionDisabledQuery();
    return {
      ...definitionQuery(pr, snapshotId, p),
      enabled: p.path.length > 0 && p.line >= 1 && p.column >= 0,
    };
  }, [hasIdentity, pr, snapshotId, p]);

  return useQuery(queryOptions);
};
