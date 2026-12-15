import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { DefinitionPayload, PrLocated } from "@purr/api-types";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import {
  definitionDisabledKey,
  definitionKey,
  repoDefinitionKey,
  repoParentParam,
  type DefinitionParams,
} from "./keys.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { useRoutedPr, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { isPrRepo, type ReadScope } from "../lib/prRef.ts";
import { commitTabScope, useReadScope } from "../lib/readScope.tsx";

export type DefinitionQueryKey =
  | ReturnType<typeof definitionKey>
  | ReturnType<typeof repoDefinitionKey>
  | ReturnType<typeof definitionDisabledKey>;

const definitionSearchParams = (p: DefinitionParams): URLSearchParams =>
  new URLSearchParams({
    rev: p.commit,
    side: p.side ?? "RIGHT",
    path: p.path,
    line: String(p.line),
    column: String(p.column),
  });

const fetchDefinition = (
  ref: PrLocated,
  snapshotId: string,
  p: DefinitionParams,
  signal?: AbortSignal,
): Promise<DefinitionPayload> => {
  const params = definitionSearchParams(p);
  if (p.scope && p.scope !== "head") {
    params.set("scope", p.scope);
  }
  return snapshotApi<DefinitionPayload>(
    ref,
    `${prApiPath(ref)}/definition?${params.toString()}`,
    snapshotId,
    { signal },
  );
};

export const definitionQuery = (
  ref: PrLocated,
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

/**
 * A definition lookup outside a PR session (a commit tab, or a file at a
 * revision of another repository): the repository route, which answers
 * `prStatus` for the commit diff named by `diffOid` (and `parent`).
 */
export const repoDefinitionQuery = (
  scope: ReadScope,
  repoPath: string,
  p: DefinitionParams,
): QueryDef<DefinitionPayload, DefaultError, DefinitionQueryKey> =>
  defineQuery<DefinitionPayload, DefinitionQueryKey>({
    class: "snapshot",
    account: "local",
    queryKey: repoDefinitionKey(scope, repoPath, p),
    retry: false,
    staleTime: (query) => (query.state.data?.transient ? 0 : Infinity),
    refetchOnMount: (query) => Boolean(query.state.data?.transient),
    queryFn: ({ signal }) => {
      const params = definitionSearchParams(p);
      if (p.diffOid) params.set("diffOid", p.diffOid);
      const parent = repoParentParam(p.parent);
      if (parent) params.set("parent", parent);
      return scopedRepoApi<DefinitionPayload>(scope, repoPath, `/definition?${params.toString()}`, {
        signal,
      });
    },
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
  const ctxScope = useReadScope();
  const pr = useRoutedPr();
  const activeCommit = useUi((state) => state.activeCommit);
  const scope = activeCommit !== null ? commitTabScope(activeCommit) : ctxScope;
  const snapshotIdFromHook = useSnapshotId(options?.snapshotId !== undefined ? null : pr, {
    enabled: false,
  });
  const snapshotId = options?.snapshotId ?? snapshotIdFromHook;
  // The PR route answers for the PR's own repository while a PR is shown; a
  // commit tab, or a file of another repository, asks the repository route.
  const prRoute =
    activeCommit === null &&
    pr !== null &&
    snapshotId !== undefined &&
    (!p?.repoPath || isPrRepo(pr, p?.repoPath));
  const repoPath = p?.repoPath || activeCommit?.repoPath || "";

  const queryOptions = useMemo((): UseQueryOptions<
    DefinitionPayload,
    DefaultError,
    DefinitionPayload,
    DefinitionQueryKey
  > => {
    if (p === null) return definitionDisabledQuery();
    const enabled = p.path.length > 0 && p.line >= 1 && p.column >= 0;
    if (prRoute) return { ...definitionQuery(pr, snapshotId, p), enabled };
    if (repoPath) return { ...repoDefinitionQuery(scope, repoPath, p), enabled };
    return definitionDisabledQuery();
  }, [p, prRoute, pr, snapshotId, scope, repoPath]);

  return useQuery(queryOptions);
};
