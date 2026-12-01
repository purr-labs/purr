import { prApiPath } from "@purr/api-types";
import { previousGithubData, useAccountRevision } from "./account.ts";
import { useActivePrRevision } from "./acting.ts";
import { queryClient } from "../queryClient.ts";
import { useCallback, useMemo } from "react";
import {
  useQueries,
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type {
  DependencyChangeItem,
  DependencyChangesPayload,
  DependencyInsightPayload,
  DependencyScreenPayload,
  DependencyScreenRequestItem,
  PrRefPayload,
} from "@purr/api-types";
import { api } from "../api.ts";
import type { ScreenState } from "../lib/fileAnnotations.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import {
  canonicalScope,
  dependencyChangesDisabledKey,
  dependencyChangesKey,
  dependencyInsightDisabledKey,
  dependencyInsightKey,
  dependencyScreenBatchKey,
} from "./keys.ts";
import { useRoutedPr, useSession, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

export const fetchDependencyChanges = (
  ref: PrRefPayload,
  scope?: string,
): Promise<DependencyChangesPayload> =>
  api<DependencyChangesPayload>(
    `${prApiPath(ref)}/dependencies?scope=${encodeURIComponent(scope || "head")}`,
  );

export const dependencyChangesQuery = (
  ref: PrRefPayload,
  snapshotId: string,
  scope?: string,
  base?: string,
  head?: string,
): QueryDef<DependencyChangesPayload, DefaultError, ReturnType<typeof dependencyChangesKey>> => {
  const scopeKey = canonicalScope(scope);
  return defineQuery({
    class: "resolution",
    account: "github",
    route: "GET dependencies",
    snapshotId,
    queryKey: dependencyChangesKey(ref, snapshotId, scopeKey, base, head),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: () =>
      snapshotApi<DependencyChangesPayload>(
        ref,
        `${prApiPath(ref)}/dependencies?scope=${encodeURIComponent(scopeKey)}`,
        snapshotId,
      ),
  });
};

const dependencyChangesDisabledQueryOptions = {
  queryKey: dependencyChangesDisabledKey(),
  enabled: false,
  staleTime: Number.POSITIVE_INFINITY,
  queryFn: (): Promise<DependencyChangesPayload> =>
    Promise.reject(new Error("no dependency changes")),
};

export const useDependencyChanges = (
  scope?: string,
  options?: { snapshotId?: string },
): UseQueryResult<DependencyChangesPayload> => {
  const pr = useRoutedPr();
  const session = useSession().data;
  const snapshotIdFromHook = useSnapshotId(options?.snapshotId !== undefined ? null : pr, {
    enabled: false,
  });
  const snapshotId = options?.snapshotId ?? session?.snapshotId ?? snapshotIdFromHook;
  const show = useUi((state) => state.showDependencyInsights);
  const targetScope = scope || "head";
  const base = session?.base ?? "";
  const head = session?.head ?? "";
  const hasIdentity = pr !== null && snapshotId !== undefined && session !== undefined;

  const client = useQueryClient();
  const account = useActivePrRevision(pr);
  const queryOptions = useMemo(() => {
    if (!hasIdentity) return dependencyChangesDisabledQueryOptions;
    const query = dependencyChangesQuery(pr, snapshotId, targetScope, base, head);
    return {
      ...query,
      placeholderData: () => previousGithubData<DependencyChangesPayload>(client, query.queryKey),
      enabled: show && account !== undefined,
    };
  }, [hasIdentity, pr, snapshotId, targetScope, base, head, show, client, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(queryOptions as UseQueryOptions<DependencyChangesPayload>);
};

export const fetchDependencyInsight = (
  ref: PrRefPayload,
  lookup: NonNullable<DependencyChangeItem["lookup"]>,
  previousLookup?: DependencyChangeItem["previousLookup"],
  fresh?: boolean,
): Promise<DependencyInsightPayload> => {
  const params = new URLSearchParams({
    ecosystem: lookup.ecosystem,
    name: lookup.name,
    version: lookup.version ?? "",
    range: lookup.range,
  });
  if (lookup.pin) {
    params.set("pin", lookup.pin);
  }
  if (previousLookup?.version) {
    params.set("previousVersion", previousLookup.version);
  }
  if (previousLookup?.range) {
    params.set("previousRange", previousLookup.range);
  }
  if (fresh) params.set("fresh", "1");
  return api<DependencyInsightPayload>(`${prApiPath(ref)}/dependency-insight?${params.toString()}`);
};

export const dependencyInsightQuery = (
  lookup: NonNullable<DependencyChangeItem["lookup"]>,
  previousLookup?: DependencyChangeItem["previousLookup"],
  options?: { ref?: PrRefPayload | null; fresh?: boolean },
): QueryDef<DependencyInsightPayload, DefaultError, ReturnType<typeof dependencyInsightKey>> =>
  // oxlint-disable-next-line @tanstack/query/exhaustive-deps -- insight is per dependency lookup, independent of the PR
  defineQuery({
    class: "on-demand",
    account: "github",
    queryKey: dependencyInsightKey(lookup, previousLookup),
    staleTime: 10 * 60 * 1000,
    retry: false,
    queryFn: () => {
      if (!options?.ref) {
        throw new Error("PR reference required for dependency insight query");
      }
      return fetchDependencyInsight(options.ref, lookup, previousLookup, options.fresh);
    },
  });

const dependencyInsightDisabledQueryOptions = {
  queryKey: dependencyInsightDisabledKey(),
  enabled: false,
  staleTime: 10 * 60 * 1000,
  queryFn: (): Promise<DependencyInsightPayload> =>
    Promise.reject(new Error("no dependency insight")),
};

export const useDependencyInsight = (
  lookup: DependencyChangeItem["lookup"],
  previousLookup?: DependencyChangeItem["previousLookup"],
  options?: { enabled?: boolean },
): UseQueryResult<DependencyInsightPayload> => {
  const pr = useRoutedPr();
  const show = useUi((state) => state.showDependencyInsights);
  const enabled = pr !== null && lookup !== null && show && (options?.enabled ?? true);

  const client = useQueryClient();
  const account = useAccountRevision();
  const queryOptions = useMemo(() => {
    if (!lookup || !pr) return dependencyInsightDisabledQueryOptions;
    const query = dependencyInsightQuery(lookup, previousLookup, { ref: pr });
    return {
      ...query,
      enabled,
      placeholderData: () => previousGithubData<DependencyInsightPayload>(client, query.queryKey),
    };
  }, [lookup, previousLookup, pr, enabled, client, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(queryOptions as UseQueryOptions<DependencyInsightPayload>);
};

export const retryDependencyInsight = (
  ref: PrRefPayload,
  lookup: NonNullable<DependencyChangeItem["lookup"]>,
  previousLookup?: DependencyChangeItem["previousLookup"],
): Promise<DependencyInsightPayload> =>
  queryClient.fetchQuery({
    ...dependencyInsightQuery(lookup, previousLookup, { ref, fresh: true }),
    staleTime: 0,
  });

export const DEPENDENCY_SCREEN_BATCH_SIZE = 100;

export const chunkDependencyScreenItems = (
  items: readonly DependencyChangeItem[],
): DependencyChangeItem[][] => {
  const lockfileItems = items.filter((i) => i.origin === "lockfile" && i.lookup !== null);
  const chunks: DependencyChangeItem[][] = [];
  for (let i = 0; i < lockfileItems.length; i += DEPENDENCY_SCREEN_BATCH_SIZE) {
    chunks.push(lockfileItems.slice(i, i + DEPENDENCY_SCREEN_BATCH_SIZE));
  }
  return chunks;
};

export interface DependencyScreensResult {
  screenState: (item: DependencyChangeItem) => ScreenState;
}

const DEPENDENCY_SCREEN_STALE_TIME_MS = 10 * 60 * 1000;
const UNSCREENED_ITEM: ScreenState = { screen: null, pending: false, failed: false };

export const fetchDependencyScreenBatch = (
  ref: PrRefPayload,
  items: readonly DependencyScreenRequestItem[],
): Promise<DependencyScreenPayload> =>
  api<DependencyScreenPayload>(`${prApiPath(ref)}/dependency-screen`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items }),
  });

export const dependencyScreenBatchQuery = (
  pr: PrRefPayload | null,
  batch: readonly DependencyChangeItem[],
): QueryDef<DependencyScreenPayload, DefaultError, ReturnType<typeof dependencyScreenBatchKey>> =>
  defineQuery({
    class: "on-demand",
    account: "github",
    queryKey: dependencyScreenBatchKey(pr, batch),
    staleTime: DEPENDENCY_SCREEN_STALE_TIME_MS,
    retry: false,
    refetchOnMount: true,
    queryFn: () => {
      if (!pr) {
        throw new Error("PR reference required for dependency screen query");
      }
      const request: DependencyScreenRequestItem[] = batch.map((item) => ({
        lookup: item.lookup!,
        previousLookup: item.previousLookup,
      }));
      return fetchDependencyScreenBatch(pr, request);
    },
  });

export const useDependencyScreens = (
  items: readonly DependencyChangeItem[] | undefined,
): DependencyScreensResult => {
  const pr = useRoutedPr();
  const client = useQueryClient();
  const account = useActivePrRevision(pr);
  const show = useUi((state) => state.showDependencyInsights);
  const enabled = pr !== null && show && account !== undefined;

  const batches = useMemo(() => (items ? chunkDependencyScreenItems(items) : []), [items]);

  const combine = useCallback(
    (results: readonly UseQueryResult<DependencyScreenPayload>[]): Record<string, ScreenState> => {
      const record: Record<string, ScreenState> = {};
      for (let b = 0; b < batches.length; b++) {
        const batch = batches[b]!;
        const res = results[b];
        const hasData = res?.data !== undefined;
        const pending = !hasData && res?.fetchStatus === "fetching";
        const failed = Boolean(res?.isError);
        for (let i = 0; i < batch.length; i++) {
          const item = batch[i]!;
          const screen = res?.data?.screens[i] ?? null;
          record[item.id] = { screen, pending, failed };
        }
      }
      return record;
    },
    [batches],
  );

  const queries = useMemo(
    () =>
      batches.map((batch) => {
        const def = dependencyScreenBatchQuery(pr, batch);
        return {
          ...def,
          enabled,
          placeholderData: () => previousGithubData<DependencyScreenPayload>(client, def.queryKey),
        };
      }),
    [batches, pr, enabled, client, account],
  );

  const itemStates = useQueries({
    queries,
    combine,
  });

  const screenState = useCallback(
    (item: DependencyChangeItem): ScreenState => itemStates[item.id] ?? UNSCREENED_ITEM,
    [itemStates],
  );

  return useMemo(() => ({ screenState }), [screenState]);
};
