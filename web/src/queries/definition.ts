import { DEFINITIONS_BLOCK_LINES, prApiPath } from "@purr/api-types";
import { useCallback, useMemo } from "react";
import {
  hashKey,
  useQuery,
  useQueryClient,
  type DefaultError,
  type Query,
  type QueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { DefinitionPayload, DefinitionsPayload, PrLocated } from "@purr/api-types";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { fetchHeld, holdAnswer } from "./hold.ts";
import {
  definitionDisabledKey,
  definitionKey,
  definitionsKey,
  repoDefinitionKey,
  repoDefinitionsKey,
  keyArea,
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

/** `shownSince`, on the page's clock, is when the file came in front of the reader. */
const linesOf = ({ from }: DefinitionsParams, shownSince: number): Record<string, number> => ({
  from,
  to: from + DEFINITIONS_BLOCK_LINES - 1,
  shownFor: Math.round(performance.now() - shownSince),
});

export const definitionQuery = (
  ref: PrLocated,
  snapshotId: string,
  p: DefinitionParams,
  initialData?: () => DefinitionPayload | undefined,
): QueryDef<DefinitionPayload, DefaultError, DefinitionQueryKey> =>
  defineQuery<DefinitionPayload, DefinitionQueryKey>({
    class: "snapshot",
    account: "local",
    route: "GET definition",
    snapshotId,
    queryKey: definitionKey(ref, snapshotId, p),
    ...(initialData ? { initialData } : {}),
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
  initialData?: () => DefinitionPayload | undefined,
): QueryDef<DefinitionPayload, DefaultError, DefinitionQueryKey> =>
  defineQuery<DefinitionPayload, DefinitionQueryKey>({
    class: "snapshot",
    account: "local",
    queryKey: repoDefinitionKey(scope, repoPath, p),
    ...(initialData ? { initialData } : {}),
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

/* oxlint-disable @tanstack/query/exhaustive-deps -- shownSince says when to start, not what to answer */
/** The definitions of the functions used in a block of a file's lines; a click's query starts from them. */
export const definitionsQuery = (
  ref: PrLocated,
  snapshotId: string,
  p: DefinitionsParams,
  shownSince: number,
): QueryDef<DefinitionsPayload, DefaultError, ReturnType<typeof definitionsKey>> =>
  defineQuery<DefinitionsPayload, ReturnType<typeof definitionsKey>>({
    class: "snapshot",
    account: "local",
    route: "GET definitions",
    snapshotId,
    queryKey: definitionsKey(ref, snapshotId, p),
    retry: false,
    // Stale only once invalidated.
    refetchOnMount: true,
    queryFn: ({ signal }) =>
      snapshotApi<DefinitionsPayload>(
        ref,
        `${prApiPath(ref)}/definitions?${prParams(p, linesOf(p, shownSince))}`,
        snapshotId,
        { signal },
      ),
  });

/** `definitionsQuery` outside a PR session. */
export const repoDefinitionsQuery = (
  scope: ReadScope,
  repoPath: string,
  p: DefinitionsParams,
  shownSince: number,
): QueryDef<DefinitionsPayload, DefaultError, ReturnType<typeof repoDefinitionsKey>> =>
  defineQuery<DefinitionsPayload, ReturnType<typeof repoDefinitionsKey>>({
    class: "snapshot",
    account: "local",
    queryKey: repoDefinitionsKey(scope, repoPath, p),
    retry: false,
    refetchOnMount: true,
    queryFn: ({ signal }) =>
      scopedRepoApi<DefinitionsPayload>(
        scope,
        repoPath,
        `/definitions?${repoParams(p, linesOf(p, shownSince))}`,
        { signal },
      ),
  });

/* oxlint-enable @tanstack/query/exhaustive-deps */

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

/** The first line of the block `line` is in. */
export const blockStartOf = (line: number): number => line - ((line - 1) % DEFINITIONS_BLOCK_LINES);

const blockKeyFor = (route: DefinitionRoute, p: DefinitionsParams) =>
  route.kind === "pr"
    ? definitionsKey(route.pr, route.snapshotId, p)
    : repoDefinitionsKey(route.scope, route.repoPath, p);

/** What a block already fetched says of a position in it. */
const answerInBlock = (
  client: QueryClient,
  route: DefinitionRoute,
  { line, column, ...file }: DefinitionParams,
): DefinitionPayload | undefined => {
  const queryKey = blockKeyFor(route, { ...file, from: blockStartOf(line) });
  const state = client.getQueryState<DefinitionsPayload>(queryKey);
  if (!state?.data || state.isInvalidated) return undefined;
  return state.data.answers.find(({ at }) => at.some(([l, c]) => l === line && c === column))
    ?.definition;
};

/** Which query answers a lookup where the caller is, starting from its block's answer if there is one. */
const useDefinitionQueryFor = (
  overrideSnapshotId?: string,
): ((p: DefinitionParams) => DefinitionQueryDef | null) => {
  const queryClient = useQueryClient();
  const routeOf = useDefinitionRoute(overrideSnapshotId);
  return useCallback(
    (p) => {
      if (p.path.length === 0 || p.line < 1 || p.column < 0) return null;
      const route = routeOf(p.repoPath);
      if (route === null) return null;
      const known = () => answerInBlock(queryClient, route, p);
      return route.kind === "pr"
        ? definitionQuery(route.pr, route.snapshotId, p, known)
        : repoDefinitionQuery(route.scope, route.repoPath, p, known);
    },
    [queryClient, routeOf],
  );
};

export interface DefinitionsBlock {
  /** Names the block: the same lines of the same file, wherever they are shown. */
  id: string;
  /** Whether its answers are in the cache. One refused is not, but `fetch` asks for it no more. */
  done: () => boolean;
  /** Settles with the request, or once `signal` aborts: it is then cancelled unless wanted elsewhere. */
  fetch: (signal: AbortSignal) => Promise<void>;
}

const SHOWN_CODE_AREAS: readonly unknown[] = ["diff", "commitDiff", "blob", "highlight", "symbols"];

/**
 * Whether anyone waits for this read: one made ahead in bulk has no observer. A
 * ⌘-hover holds its reads as a component does, and its click comes before these.
 */
const isAwaitedCode = (query: Query): boolean =>
  query.state.fetchStatus === "fetching" &&
  SHOWN_CODE_AREAS.includes(keyArea(query.queryKey)) &&
  query.isActive();

export interface AwaitedCode {
  /** Whether code a reader waits for, its colour or its marks are on their way. */
  isLoading: () => boolean;
  /** Calls `onStart` when such a read starts, and `onEnd` when one may have ended. */
  watch: (onStart: () => void, onEnd: () => void) => () => void;
}

/**
 * The code a reader waits for: definitions looked up meanwhile would take the
 * server's time from it.
 */
export const useAwaitedCode = (): AwaitedCode => {
  const queryClient = useQueryClient();
  return useMemo(() => {
    const cache = queryClient.getQueryCache();
    return {
      isLoading: () => cache.getAll().some(isAwaitedCode),
      watch: (onStart, onEnd) =>
        cache.subscribe(({ type, query }) => {
          // The rest say nothing of what is on its way.
          if (!/^(?:updated|removed|observerAdded|observerRemoved)$/.test(type)) return;
          if (!SHOWN_CODE_AREAS.includes(keyArea(query.queryKey))) return;
          if (isAwaitedCode(query)) onStart();
          else onEnd();
        }),
    };
  }, [queryClient]);
};

/** Fetches the definitions of a block of lines, which `useDefinition` starts from, before any is shown. */
export const useDefinitionsBlock = (): ((
  p: DefinitionsParams,
  shownSince: number,
) => DefinitionsBlock | null) => {
  const queryClient = useQueryClient();
  const routeOf = useDefinitionRoute();
  return useCallback(
    (p, shownSince) => {
      const route = routeOf(p.repoPath);
      if (route === null) return null;
      const queryKey = blockKeyFor(route, p);
      return {
        id: hashKey(queryKey),
        done: () => {
          const state = queryClient.getQueryState(queryKey);
          return state?.data !== undefined && !state.isInvalidated;
        },
        fetch: (signal) =>
          route.kind === "pr"
            ? fetchHeld(
                queryClient,
                definitionsQuery(route.pr, route.snapshotId, p, shownSince),
                signal,
              )
            : fetchHeld(
                queryClient,
                repoDefinitionsQuery(route.scope, route.repoPath, p, shownSince),
                signal,
              ),
      };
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
