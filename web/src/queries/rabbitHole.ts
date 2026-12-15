import { prApiPath } from "@purr/api-types";
import { useCallback, useMemo } from "react";
import {
  useQueries,
  useQuery,
  useQueryClient,
  type DefaultError,
  type Query,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { PrLocated, RabbitHolePayload } from "@purr/api-types";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import {
  rabbitHoleDisabledKey,
  rabbitHoleKey,
  repoParentParam,
  repoRabbitHoleKey,
  type RabbitHoleQueryParams,
} from "./keys.ts";
import { useRoutedPr, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";
import { scopedRepoApi } from "./repoRead.ts";
import { isPrRepo, type ReadScope } from "../lib/prRef.ts";
import { commitTabScope, useReadScope } from "../lib/readScope.tsx";

export type { RabbitHoleQueryParams } from "./keys.ts";

export type RabbitHoleQueryKey =
  | ReturnType<typeof rabbitHoleKey>
  | ReturnType<typeof repoRabbitHoleKey>
  | ReturnType<typeof rabbitHoleDisabledKey>;

const rabbitHoleSearchParams = (p: RabbitHoleQueryParams): URLSearchParams => {
  const params = new URLSearchParams({
    rev: p.commit,
    side: p.side ?? "RIGHT",
    path: p.path,
    line: String(p.line),
    column: String(p.column),
  });
  if (p.paramIndex !== undefined) params.set("paramIndex", String(p.paramIndex));
  if (p.memberName !== undefined) params.set("memberName", p.memberName);
  if (p.keywordName !== undefined) params.set("keywordName", p.keywordName);
  if (p.elementCarrier) params.set("elementCarrier", "1");
  if (p.transferLabel !== undefined) params.set("transferLabel", p.transferLabel);
  if (p.returnTo !== undefined) {
    params.set("returnToPath", p.returnTo.path);
    params.set("returnToLine", String(p.returnTo.line));
    params.set("returnToCol", String(p.returnTo.column));
    params.set("returnToCallee", p.returnTo.calleeName);
    if (p.returnTo.outerSymbol !== undefined) {
      params.set("returnToOuterSymbol", p.returnTo.outerSymbol);
    }
  }
  if (p.returnStack && p.returnStack.length > 0) {
    params.set("returnStack", JSON.stringify(p.returnStack));
  }
  if (p.maxCallsiteFiles !== undefined) params.set("maxCallsiteFiles", String(p.maxCallsiteFiles));
  if (p.maxCandidates !== undefined) params.set("maxCandidates", String(p.maxCandidates));
  if (p.deepBelow) params.set("deepBelow", "1");
  params.set("direction", p.direction ?? "down");
  if (p.includeBelow === false) params.set("includeBelow", "0");
  return params;
};

const fetchRabbitHole = (
  ref: PrLocated,
  snapshotId: string,
  p: RabbitHoleQueryParams,
  signal?: AbortSignal,
): Promise<RabbitHolePayload> => {
  const params = rabbitHoleSearchParams(p);
  if (p.scope && p.scope !== "head") {
    params.set("scope", p.scope);
  }
  return snapshotApi<RabbitHolePayload>(
    ref,
    `${prApiPath(ref)}/rabbit-hole?${params.toString()}`,
    snapshotId,
    { signal },
  );
};

export const rabbitHoleQuery = (
  ref: PrLocated,
  snapshotId: string,
  p: RabbitHoleQueryParams,
): QueryDef<RabbitHolePayload, DefaultError, RabbitHoleQueryKey> =>
  defineQuery<RabbitHolePayload, RabbitHoleQueryKey>({
    class: "snapshot",
    account: "local",
    route: "GET rabbit-hole",
    snapshotId,
    queryKey: rabbitHoleKey(ref, snapshotId, p),
    retry: false,
    staleTime: (query) => (query.state.data?.transient ? 0 : Infinity),
    refetchOnMount: (query) => Boolean(query.state.data?.transient),
    queryFn: ({ signal }) => fetchRabbitHole(ref, snapshotId, p, signal),
  });

export const repoRabbitHoleQuery = (
  scope: ReadScope,
  repoPath: string,
  p: RabbitHoleQueryParams,
): QueryDef<RabbitHolePayload, DefaultError, RabbitHoleQueryKey> =>
  defineQuery<RabbitHolePayload, RabbitHoleQueryKey>({
    class: "snapshot",
    account: "local",
    queryKey: repoRabbitHoleKey(scope, repoPath, p),
    retry: false,
    staleTime: (query) => (query.state.data?.transient ? 0 : Infinity),
    refetchOnMount: (query) => Boolean(query.state.data?.transient),
    queryFn: ({ signal }) => {
      const params = rabbitHoleSearchParams(p);
      if (p.diffOid) params.set("diffOid", p.diffOid);
      const parent = repoParentParam(p.parent);
      if (parent) params.set("parent", parent);
      return scopedRepoApi<RabbitHolePayload>(
        scope,
        repoPath,
        `/rabbit-hole?${params.toString()}`,
        {
          signal,
        },
      );
    },
  });

export const rabbitHoleDisabledQuery = (): QueryDef<
  RabbitHolePayload,
  DefaultError,
  RabbitHoleQueryKey
> =>
  defineQuery<RabbitHolePayload, RabbitHoleQueryKey>({
    class: "snapshot",
    account: "local",
    queryKey: rabbitHoleDisabledKey(),
    enabled: false,
    queryFn: (): Promise<RabbitHolePayload> =>
      Promise.reject(new Error("no rabbit hole lookup available")),
  });

/**
 * Both `rabbitHoleKey` and `repoRabbitHoleKey` append the 5 scan/view knobs
 * `[maxCallsiteFiles, maxCandidates, deepBelow, direction, includeBelow]` at the
 * tail of the tuple. Comparing everything before that tail preserves previous
 * data across direction flips, `Scan deeper`, and `Load all N` without ever
 * bleeding an old symbol's payload onto a newly opened target.
 */
const SCAN_TAIL_LENGTH = 5;

const isSameRabbitHoleTarget = (a: readonly unknown[], b: readonly unknown[]): boolean => {
  if (a.length !== b.length || a.length <= SCAN_TAIL_LENGTH) return false;
  const prefixLen = a.length - SCAN_TAIL_LENGTH;
  for (let i = 0; i < prefixLen; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const placeholderForSameTarget =
  (nextKey: RabbitHoleQueryKey) =>
  (
    previousData: RabbitHolePayload | undefined,
    previousQuery:
      | Query<RabbitHolePayload, DefaultError, RabbitHolePayload, RabbitHoleQueryKey>
      | undefined,
  ): RabbitHolePayload | undefined =>
    previousData !== undefined &&
    previousQuery !== undefined &&
    isSameRabbitHoleTarget(previousQuery.queryKey, nextKey)
      ? previousData
      : undefined;

const isValidRabbitHoleParams = (p: RabbitHoleQueryParams): boolean =>
  p.path.length > 0 && p.line >= 1 && p.column >= 0;

const useRabbitHoleRouteContext = (overrideSnapshotId?: string) => {
  const ctxScope = useReadScope();
  const pr = useRoutedPr();
  const activeCommit = useUi((state) => state.activeCommit);
  const scope = activeCommit !== null ? commitTabScope(activeCommit) : ctxScope;
  const snapshotIdFromHook = useSnapshotId(overrideSnapshotId !== undefined ? null : pr, {
    enabled: false,
  });
  const snapshotId = overrideSnapshotId ?? snapshotIdFromHook;

  const resolveQueryDef = useCallback(
    (
      p: RabbitHoleQueryParams,
    ): QueryDef<RabbitHolePayload, DefaultError, RabbitHoleQueryKey> | null => {
      const prRoute =
        activeCommit === null &&
        pr !== null &&
        snapshotId !== undefined &&
        (!p.repoPath || isPrRepo(pr, p.repoPath));
      if (prRoute) return rabbitHoleQuery(pr, snapshotId, p);
      const repoPath = p.repoPath || activeCommit?.repoPath || "";
      if (repoPath) return repoRabbitHoleQuery(scope, repoPath, p);
      return null;
    },
    [activeCommit, pr, snapshotId, scope],
  );

  return { resolveQueryDef };
};

export const useRabbitHole = (
  p: RabbitHoleQueryParams | null,
  options?: { snapshotId?: string; enabled?: boolean },
): UseQueryResult<RabbitHolePayload> => {
  const { resolveQueryDef } = useRabbitHoleRouteContext(options?.snapshotId);
  const optionEnabled = options?.enabled ?? true;

  const queryOptions = useMemo((): UseQueryOptions<
    RabbitHolePayload,
    DefaultError,
    RabbitHolePayload,
    RabbitHoleQueryKey
  > => {
    if (p === null) return rabbitHoleDisabledQuery();
    const def = resolveQueryDef(p);
    if (!def) return rabbitHoleDisabledQuery();
    const enabled = optionEnabled && isValidRabbitHoleParams(p);
    return {
      ...def,
      enabled,
      placeholderData: placeholderForSameTarget(def.queryKey),
    };
  }, [p, resolveQueryDef, optionEnabled]);

  return useQuery(queryOptions);
};

export interface RabbitHoleBranchState {
  data: RabbitHolePayload | undefined;
  isPending: boolean;
  isBelowPending?: boolean;
  isBelowError?: boolean;
  isError: boolean;
  refetch: () => void;
}

interface RawRabbitHoleBranchEntry {
  data: RabbitHolePayload | undefined;
  isPending: boolean;
  isFetching: boolean;
  isPlaceholderData: boolean;
  isError: boolean;
  enabled: boolean;
  refetch: () => void;
}

const EMPTY_RABBIT_HOLE_BRANCHES: ReadonlyMap<string, RabbitHoleBranchState> = new Map();
const EMPTY_RABBIT_HOLE_BRANCH_SPECS: ReadonlyArray<{
  id: string;
  params: RabbitHoleQueryParams;
  enabled?: boolean;
}> = [];
const NOOP_REFETCH = (): void => {};

export const mergeScopeWithBelow = (
  fastData: RabbitHolePayload | undefined,
  fullData: RabbitHolePayload | undefined,
): RabbitHolePayload | undefined => fullData ?? fastData;

const useRabbitHoleBranchEntries = (
  branches: ReadonlyArray<{ id: string; params: RabbitHoleQueryParams; enabled?: boolean }>,
  options?: { snapshotId?: string },
): ReadonlyMap<string, RawRabbitHoleBranchEntry> => {
  const { resolveQueryDef } = useRabbitHoleRouteContext(options?.snapshotId);

  const queries = useMemo(
    () =>
      branches.map(({ params: p, enabled: branchEnabled }) => {
        const def = resolveQueryDef(p);
        if (!def) return rabbitHoleDisabledQuery();
        const enabled = (branchEnabled ?? true) && isValidRabbitHoleParams(p);
        return {
          ...def,
          enabled,
          placeholderData: placeholderForSameTarget(def.queryKey),
        };
      }),
    [branches, resolveQueryDef],
  );

  const combine = useCallback(
    (
      results: readonly UseQueryResult<RabbitHolePayload>[],
    ): ReadonlyMap<string, RawRabbitHoleBranchEntry> => {
      if (branches.length === 0) return new Map();
      const map = new Map<string, RawRabbitHoleBranchEntry>();
      for (let i = 0; i < branches.length; i++) {
        const branch = branches[i]!;
        const result = results[i];
        const query = queries[i];
        map.set(branch.id, {
          data: result?.data,
          isPending: result ? result.isPending : true,
          isFetching: result ? result.isFetching : false,
          isPlaceholderData: result ? result.isPlaceholderData : false,
          isError: result ? result.isError : false,
          enabled: Boolean(query && query.enabled !== false),
          refetch: result
            ? () => {
                void result.refetch();
              }
            : NOOP_REFETCH,
        });
      }
      return map;
    },
    [branches, queries],
  );

  return useQueries({ queries, combine });
};

export const useRabbitHoleBranches = (
  branches: ReadonlyArray<{ id: string; params: RabbitHoleQueryParams; enabled?: boolean }>,
  options?: { snapshotId?: string },
): ReadonlyMap<string, RabbitHoleBranchState> => {
  const entries = useRabbitHoleBranchEntries(branches, options);
  return useMemo(() => {
    if (entries.size === 0) return EMPTY_RABBIT_HOLE_BRANCHES;
    const map = new Map<string, RabbitHoleBranchState>();
    for (const [id, entry] of entries) {
      map.set(id, {
        data: entry.data,
        isPending: entry.isPending,
        isError: entry.isError,
        refetch: entry.refetch,
      });
    }
    return map;
  }, [entries]);
};

export const usePrefetchRabbitHole = (): ((params: RabbitHoleQueryParams) => void) => {
  const queryClient = useQueryClient();
  const { resolveQueryDef } = useRabbitHoleRouteContext();

  return useCallback(
    (p: RabbitHoleQueryParams): void => {
      if (!isValidRabbitHoleParams(p)) return;
      const def = resolveQueryDef(p);
      if (!def) return;
      const state = queryClient.getQueryState(def.queryKey);
      if (state?.data !== undefined || state?.fetchStatus === "fetching") return;

      if (p.includeBelow === false) {
        const fullDef = resolveQueryDef({ ...p, includeBelow: true });
        if (fullDef && queryClient.getQueryState(fullDef.queryKey)?.data !== undefined) return;
      }

      void queryClient.prefetchQuery(def);
    },
    [queryClient, resolveQueryDef],
  );
};

export interface TwoPhaseRabbitHoleState {
  data: RabbitHolePayload | undefined;
  isPending: boolean;
  isBelowPending?: boolean;
  isBelowError?: boolean;
  isError: boolean;
  refetch: () => void;
}

const combineTwoPhaseState = ({
  canReview,
  fastData,
  fastIsPending,
  fastIsFetching,
  fastIsPlaceholderData,
  fastIsError,
  fastEnabled,
  fastRefetch,
  fullData,
  fullIsPending,
  fullIsFetching,
  fullIsPlaceholderData,
  fullIsError,
  fullEnabled,
  fullRefetch,
}: {
  canReview: boolean;
  fastData: RabbitHolePayload | undefined;
  fastIsPending: boolean;
  fastIsFetching: boolean;
  fastIsPlaceholderData: boolean;
  fastIsError: boolean;
  fastEnabled: boolean;
  fastRefetch: () => void;
  fullData: RabbitHolePayload | undefined;
  fullIsPending: boolean;
  fullIsFetching: boolean;
  fullIsPlaceholderData: boolean;
  fullIsError: boolean;
  fullEnabled: boolean;
  fullRefetch: () => void;
}): TwoPhaseRabbitHoleState => {
  const fastHasRealData = fastData !== undefined && !fastIsPlaceholderData;
  const fullHasRealData = fullData !== undefined && !fullIsPlaceholderData;
  const data = fullHasRealData ? fullData : fastHasRealData ? fastData : (fullData ?? fastData);

  const fastActivePending = fastEnabled && !fastHasRealData && (fastIsPending || fastIsFetching);
  const fullActivePending = fullEnabled && !fullHasRealData && (fullIsPending || fullIsFetching);

  const isPending =
    !fullHasRealData && !fastHasRealData && (fastActivePending || fullActivePending);
  const isBelowPending =
    canReview &&
    !fullHasRealData &&
    fullEnabled &&
    (fullIsPending || fullIsFetching) &&
    !fullIsError;
  const isBelowError =
    canReview &&
    fastHasRealData &&
    !fullHasRealData &&
    fullEnabled &&
    fullIsError &&
    !fullIsFetching;
  const isError =
    !fullHasRealData &&
    !fastHasRealData &&
    !isPending &&
    (fastIsError || (canReview && fullEnabled && fullIsError));

  const refetch = (): void => {
    if (fullEnabled) {
      fullRefetch();
    } else if (fastEnabled) {
      fastRefetch();
    }
  };

  return { data, isPending, isBelowPending, isBelowError, isError, refetch };
};

export const useTwoPhaseRabbitHole = (
  baseParams: RabbitHoleQueryParams | null,
  options?: { snapshotId?: string; canReview?: boolean },
): TwoPhaseRabbitHoleState => {
  const canReview = options?.canReview ?? true;
  const queryClient = useQueryClient();
  const { resolveQueryDef } = useRabbitHoleRouteContext(options?.snapshotId);

  const fullParams = useMemo(
    () => (baseParams && canReview ? { ...baseParams, includeBelow: true } : null),
    [baseParams, canReview],
  );
  const fastParams = useMemo(
    () => (baseParams ? { ...baseParams, includeBelow: false } : null),
    [baseParams],
  );

  const fullDef = useMemo(
    () => (fullParams ? resolveQueryDef(fullParams) : null),
    [fullParams, resolveQueryDef],
  );
  const fullCached = Boolean(
    fullDef && queryClient.getQueryState(fullDef.queryKey)?.data !== undefined,
  );
  const fastEnabled = fastParams !== null && isValidRabbitHoleParams(fastParams) && !fullCached;

  const fastResult = useRabbitHole(fastParams, {
    snapshotId: options?.snapshotId,
    enabled: fastEnabled,
  });
  const fastHasRealData = fastResult.data !== undefined && !fastResult.isPlaceholderData;
  const fullEnabled =
    canReview &&
    fullParams !== null &&
    isValidRabbitHoleParams(fullParams) &&
    (fullCached || fastHasRealData);

  const fullResult = useRabbitHole(fullParams, {
    snapshotId: options?.snapshotId,
    enabled: fullEnabled,
  });

  const refetchFast = useCallback(() => {
    void fastResult.refetch();
  }, [fastResult.refetch]);
  const refetchFull = useCallback(() => {
    void fullResult.refetch();
  }, [fullResult.refetch]);

  return useMemo(
    () =>
      combineTwoPhaseState({
        canReview,
        fastData: fastResult.data,
        fastIsPending: fastResult.isPending,
        fastIsFetching: fastResult.isFetching,
        fastIsPlaceholderData: fastResult.isPlaceholderData,
        fastIsError: fastResult.isError,
        fastEnabled,
        fastRefetch: refetchFast,
        fullData: fullResult.data,
        fullIsPending: fullResult.isPending,
        fullIsFetching: fullResult.isFetching,
        fullIsPlaceholderData: fullResult.isPlaceholderData,
        fullIsError: fullResult.isError,
        fullEnabled,
        fullRefetch: refetchFull,
      }),
    [
      canReview,
      fastResult.data,
      fastResult.isPending,
      fastResult.isFetching,
      fastResult.isPlaceholderData,
      fastResult.isError,
      fastEnabled,
      refetchFast,
      fullResult.data,
      fullResult.isPending,
      fullResult.isFetching,
      fullResult.isPlaceholderData,
      fullResult.isError,
      fullEnabled,
      refetchFull,
    ],
  );
};

export const useTwoPhaseRabbitHoleBranches = (
  branches: ReadonlyArray<{ id: string; params: RabbitHoleQueryParams }>,
  options?: { snapshotId?: string; canReview?: boolean },
): ReadonlyMap<string, RabbitHoleBranchState> => {
  const canReview = options?.canReview ?? true;
  const queryClient = useQueryClient();
  const { resolveQueryDef } = useRabbitHoleRouteContext(options?.snapshotId);

  const fullCachedIds = useMemo(() => {
    const set = new Set<string>();
    if (!canReview) return set;
    for (const b of branches) {
      const def = resolveQueryDef({ ...b.params, includeBelow: true });
      if (def && queryClient.getQueryState(def.queryKey)?.data !== undefined) {
        set.add(b.id);
      }
    }
    return set;
  }, [branches, canReview, queryClient, resolveQueryDef]);

  const fastSpecs = useMemo(
    () =>
      branches.map((b) => ({
        id: b.id,
        params: { ...b.params, includeBelow: false },
        enabled: !fullCachedIds.has(b.id),
      })),
    [branches, fullCachedIds],
  );
  const fastEntries = useRabbitHoleBranchEntries(fastSpecs, { snapshotId: options?.snapshotId });

  const fullSpecs = useMemo(
    () =>
      canReview
        ? branches.map((b) => {
            const fast = fastEntries.get(b.id);
            const fastHasRealData = fast?.data !== undefined && !fast.isPlaceholderData;
            return {
              id: b.id,
              params: { ...b.params, includeBelow: true },
              enabled: fullCachedIds.has(b.id) || fastHasRealData,
            };
          })
        : EMPTY_RABBIT_HOLE_BRANCH_SPECS,
    [canReview, branches, fastEntries, fullCachedIds],
  );
  const fullEntries = useRabbitHoleBranchEntries(fullSpecs, { snapshotId: options?.snapshotId });

  return useMemo(() => {
    if (branches.length === 0) return EMPTY_RABBIT_HOLE_BRANCHES;
    const map = new Map<string, RabbitHoleBranchState>();
    for (const branch of branches) {
      const fast = fastEntries.get(branch.id);
      const full = fullEntries.get(branch.id);
      map.set(
        branch.id,
        combineTwoPhaseState({
          canReview,
          fastData: fast?.data,
          fastIsPending: fast?.isPending ?? true,
          fastIsFetching: fast?.isFetching ?? false,
          fastIsPlaceholderData: fast?.isPlaceholderData ?? false,
          fastIsError: fast?.isError ?? false,
          fastEnabled: fast?.enabled ?? false,
          fastRefetch: fast?.refetch ?? NOOP_REFETCH,
          fullData: full?.data,
          fullIsPending: full?.isPending ?? true,
          fullIsFetching: full?.isFetching ?? false,
          fullIsPlaceholderData: full?.isPlaceholderData ?? false,
          fullIsError: full?.isError ?? false,
          fullEnabled: full?.enabled ?? false,
          fullRefetch: full?.refetch ?? NOOP_REFETCH,
        }),
      );
    }
    return map;
  }, [branches, fastEntries, fullEntries, canReview]);
};
