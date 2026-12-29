import { DEFINITIONS_BLOCK_LINES, prApiPath } from "@purr/api-types";
import { useCallback, useMemo } from "react";
import {
  hashKey,
  useQuery,
  useQueryClient,
  type DefaultError,
  type QueryClient,
  type QueryKey,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { DefinitionPayload, DefinitionsPayload, PrLocated } from "@purr/api-types";
import { useUi } from "../store.ts";
import { captureAccountFence } from "./clientEpoch.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { holdAnswer } from "./hold.ts";
import {
  definitionDisabledKey,
  definitionKey,
  definitionsKey,
  prKey,
  repoDefinitionKey,
  repoDefinitionsKey,
  repoParentParam,
  type DefinitionParams,
  type DefinitionsParams,
} from "./keys.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { useRoutedPr, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { isPrRepo, type ReadScope } from "../lib/prRef.ts";
import { useCodeReadScope } from "../lib/readScope.tsx";

export type DefinitionQueryKey =
  | ReturnType<typeof definitionKey>
  | ReturnType<typeof repoDefinitionKey>
  | ReturnType<typeof definitionDisabledKey>;

/** The side of a file both routes read, and `at`, where in it. */
const fileParams = (
  p: Pick<DefinitionParams, "commit" | "side" | "path">,
  at: Record<string, number>,
): URLSearchParams => {
  const params = new URLSearchParams({
    rev: p.commit,
    side: p.side ?? "RIGHT",
    path: p.path,
  });
  for (const [name, value] of Object.entries(at)) params.set(name, String(value));
  return params;
};

const prParams = (p: DefinitionParams | DefinitionsParams, at: Record<string, number>): string => {
  const params = fileParams(p, at);
  if (p.scope && p.scope !== "head") params.set("scope", p.scope);
  return params.toString();
};

const repoParams = (
  p: DefinitionParams | DefinitionsParams,
  at: Record<string, number>,
): string => {
  const params = fileParams(p, at);
  if (p.diffOid) params.set("diffOid", p.diffOid);
  const parent = repoParentParam(p.parent);
  if (parent) params.set("parent", parent);
  return params.toString();
};

const positionOf = ({ line, column }: DefinitionParams): Record<string, number> => ({
  line,
  column,
});

const linesOf = ({ from }: DefinitionsParams): Record<string, number> => ({
  from,
  to: from + DEFINITIONS_BLOCK_LINES - 1,
});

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
    queryFn: ({ signal }) =>
      snapshotApi<DefinitionPayload>(
        ref,
        `${prApiPath(ref)}/definition?${prParams(p, positionOf(p))}`,
        snapshotId,
        { signal },
      ),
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
    queryFn: ({ signal }) =>
      scopedRepoApi<DefinitionPayload>(
        scope,
        repoPath,
        `/definition?${repoParams(p, positionOf(p))}`,
        { signal },
      ),
  });

/**
 * Fetches a block's answers and puts each where a click at its position reads
 * it. What is kept for the block itself is only that they were asked for.
 */
const fetchDefinitions = async (
  client: QueryClient,
  fetchBlock: () => Promise<DefinitionsPayload>,
  keyAt: (line: number, column: number) => QueryKey,
  pr: PrLocated | undefined,
): Promise<true> => {
  const current = captureAccountFence(pr === undefined ? undefined : prKey(pr));
  const { answers } = await fetchBlock();
  if (!current()) throw new Error("the account changed");
  for (const { at, definition } of answers) {
    for (const [line, column] of at) {
      // One already there is a click's own.
      client.setQueryData<DefinitionPayload>(keyAt(line, column), (held) => held ?? definition);
    }
  }
  return true;
};

/** The definitions of the functions used in a block of a file's lines, into `definitionQuery`'s cache. */
export const definitionsQuery = (
  ref: PrLocated,
  snapshotId: string,
  p: DefinitionsParams,
): QueryDef<true, DefaultError, ReturnType<typeof definitionsKey>> =>
  defineQuery<true, ReturnType<typeof definitionsKey>>({
    class: "snapshot",
    account: "local",
    route: "GET definitions",
    snapshotId,
    queryKey: definitionsKey(ref, snapshotId, p),
    retry: false,
    queryFn: ({ client, signal }) =>
      fetchDefinitions(
        client,
        () =>
          snapshotApi<DefinitionsPayload>(
            ref,
            `${prApiPath(ref)}/definitions?${prParams(p, linesOf(p))}`,
            snapshotId,
            { signal },
          ),
        (line, column) => definitionKey(ref, snapshotId, { ...p, line, column }),
        ref,
      ),
  });

/** `definitionsQuery` outside a PR session, into `repoDefinitionQuery`'s cache. */
export const repoDefinitionsQuery = (
  scope: ReadScope,
  repoPath: string,
  p: DefinitionsParams,
): QueryDef<true, DefaultError, ReturnType<typeof repoDefinitionsKey>> =>
  defineQuery<true, ReturnType<typeof repoDefinitionsKey>>({
    class: "snapshot",
    account: "local",
    queryKey: repoDefinitionsKey(scope, repoPath, p),
    retry: false,
    queryFn: ({ client, signal }) =>
      fetchDefinitions(
        client,
        () =>
          scopedRepoApi<DefinitionsPayload>(
            scope,
            repoPath,
            `/definitions?${repoParams(p, linesOf(p))}`,
            { signal },
          ),
        (line, column) => repoDefinitionKey(scope, repoPath, { ...p, line, column }),
        scope.kind === "pr" ? scope.pr : undefined,
      ),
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

type DefinitionQueryDef = QueryDef<DefinitionPayload, DefaultError, DefinitionQueryKey>;

type DefinitionRoute =
  | { kind: "pr"; pr: PrLocated; snapshotId: string }
  | { kind: "repo"; scope: ReadScope; repoPath: string };

/** Who answers for a file where the caller is: the PR's route, or a repository's. */
const useDefinitionRoute = (
  overrideSnapshotId?: string,
): ((fileRepoPath: string | undefined) => DefinitionRoute | null) => {
  const scope = useCodeReadScope();
  const pr = useRoutedPr();
  const activeCommit = useUi((state) => state.activeCommit);
  const snapshotIdFromHook = useSnapshotId(overrideSnapshotId !== undefined ? null : pr, {
    enabled: false,
  });
  const snapshotId = overrideSnapshotId ?? snapshotIdFromHook;

  return useCallback(
    (fileRepoPath) => {
      // The PR route answers for the PR's own repository while a PR is shown; a
      // commit tab, or a file of another repository, asks the repository route.
      if (
        activeCommit === null &&
        pr !== null &&
        snapshotId !== undefined &&
        (!fileRepoPath || isPrRepo(pr, fileRepoPath))
      ) {
        return { kind: "pr", pr, snapshotId };
      }
      const repoPath = fileRepoPath || activeCommit?.repoPath || "";
      return repoPath ? { kind: "repo", scope, repoPath } : null;
    },
    [activeCommit, pr, snapshotId, scope],
  );
};

/** Which query answers a lookup where the caller is. */
const useDefinitionQueryFor = (
  overrideSnapshotId?: string,
): ((p: DefinitionParams) => DefinitionQueryDef | null) => {
  const routeOf = useDefinitionRoute(overrideSnapshotId);
  return useCallback(
    (p) => {
      if (p.path.length === 0 || p.line < 1 || p.column < 0) return null;
      const route = routeOf(p.repoPath);
      if (route === null) return null;
      return route.kind === "pr"
        ? definitionQuery(route.pr, route.snapshotId, p)
        : repoDefinitionQuery(route.scope, route.repoPath, p);
    },
    [routeOf],
  );
};

export interface DefinitionsBlock {
  /** Names the block: the same lines of the same file, wherever they are shown. */
  id: string;
  /** Whether it needs no asking: answered or refused. */
  done: () => boolean;
  fetch: () => Promise<unknown>;
}

/** Fetches a block of lines' definitions into the cache `useDefinition` reads, before any is shown. */
export const useDefinitionsBlock = (): ((p: DefinitionsParams) => DefinitionsBlock | null) => {
  const queryClient = useQueryClient();
  const routeOf = useDefinitionRoute();
  return useCallback(
    (p) => {
      const route = routeOf(p.repoPath);
      if (route === null) return null;
      const blockOf = (queryKey: QueryKey, fetch: () => Promise<unknown>): DefinitionsBlock => ({
        id: hashKey(queryKey),
        done: () => {
          const state = queryClient.getQueryState(queryKey);
          return state !== undefined && !state.isInvalidated && state.status !== "pending";
        },
        fetch,
      });
      if (route.kind === "pr") {
        const def = definitionsQuery(route.pr, route.snapshotId, p);
        return blockOf(def.queryKey, () => queryClient.fetchQuery(def));
      }
      const def = repoDefinitionsQuery(route.scope, route.repoPath, p);
      return blockOf(def.queryKey, () => queryClient.fetchQuery(def));
    },
    [queryClient, routeOf],
  );
};

export const useDefinition = (
  p: DefinitionParams | null,
  options?: { snapshotId?: string },
): UseQueryResult<DefinitionPayload> => {
  const queryFor = useDefinitionQueryFor(options?.snapshotId);
  const def = useMemo(() => (p && queryFor(p)) ?? definitionDisabledQuery(), [p, queryFor]);
  return useQuery(def);
};

/**
 * Fetches a lookup's answer into the cache `useDefinition` reads, before it is
 * shown, and holds it until the returned release (see `holdAnswer`).
 */
export const usePreloadDefinition = (): ((
  p: DefinitionParams,
  onAnswer: (answer: DefinitionPayload) => void,
) => (() => void) | null) => {
  const queryClient = useQueryClient();
  const queryFor = useDefinitionQueryFor();
  return useCallback(
    (p, onAnswer) => {
      const def = queryFor(p);
      return def && holdAnswer(queryClient, def, onAnswer);
    },
    [queryClient, queryFor],
  );
};
