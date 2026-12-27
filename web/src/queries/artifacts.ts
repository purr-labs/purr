import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  useIsFetching,
  useQueries,
  useQuery,
  useQueryClient,
  type DefaultError,
  type Query,
  type QueryKey,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  ARTIFACT_VERSION_GONE_CODE,
  type ArtifactContentPayload,
  type ArtifactsPayload,
  type PrLocated,
} from "@purr/api-types";
import { ApiError, apiContent, api, type ContentIncarnation } from "../api.ts";
import { previousGithubData } from "./account.ts";
import { invalidateArtifactLists } from "./artifactLists.ts";
import { useActivePrRevision, usePrIncarnation } from "./acting.ts";
import { defineQuery, isTerminalError, type QueryDef } from "./define.ts";
import {
  artifactContentKey,
  artifactsDisabledKey,
  artifactsKey,
  artifactsNewestKey,
  artifactsPrefix,
  keyArea,
  prOfKey,
} from "./keys.ts";
import { largeDiffGate } from "../lib/largeDiff.ts";
import { effectiveContext, useUi } from "../store.ts";
import { diffQuery, paneDiffPath } from "./diff.ts";
import { useCachedSession, useCapability, useRoutedPr } from "./session.ts";

export { invalidateArtifactLists };

/** How often a visible PR's artifact lists are read again (spec §5.3). */
export const ARTIFACTS_POLL_INTERVAL_MS = 60_000;

/** Poll while the last answer was not a terminal refusal, as `checksQuery` does. */
export const pollUnlessTerminal = (q: {
  options?: { meta?: unknown };
  state: { error: unknown };
}): number | false => {
  const meta = q.options?.meta;
  const terminalFn =
    typeof meta === "object" &&
    meta !== null &&
    "terminal" in meta &&
    typeof meta.terminal === "function"
      ? meta.terminal
      : isTerminalError;
  if (q.state.error !== null && terminalFn(q.state.error)) return false;
  return ARTIFACTS_POLL_INTERVAL_MS;
};

/** The PR's artifacts at its displayed head: the newest version of each (the tab's badge). */
export const artifactsNewestQuery = (
  ref: PrLocated,
): QueryDef<ArtifactsPayload, DefaultError, ReturnType<typeof artifactsNewestKey>> =>
  defineQuery({
    class: "live",
    account: "github",
    recoverOnReconnect: true,
    queryKey: artifactsNewestKey(ref),
    refetchInterval: pollUnlessTerminal,
    queryFn: ({ signal }) =>
      api<ArtifactsPayload>(`${prApiPath(ref)}/artifacts/newest`, { signal }),
  });

/** The PR's artifacts judged against the commit `scope` names (the Artifacts tab). */
export const artifactsQuery = (
  ref: PrLocated,
  scope: string,
): QueryDef<ArtifactsPayload, DefaultError, ReturnType<typeof artifactsKey>> =>
  defineQuery({
    class: "live",
    account: "github",
    recoverOnReconnect: true,
    queryKey: artifactsKey(ref, scope),
    refetchInterval: pollUnlessTerminal,
    queryFn: ({ signal }) =>
      api<ArtifactsPayload>(
        `${prApiPath(ref)}/artifacts?scope=${encodeURIComponent(scope || "head")}`,
        { signal },
      ),
  });

/**
 * One artifact version's content. A version is immutable, so it is keyed by (key, fingerprint)
 * and never read again; the scope only names the binding the read goes under. A version gone
 * upstream makes the lists stale, so they name what is there now.
 */
export const artifactContentQuery = (
  ref: PrLocated,
  scope: string,
  key: string,
  fingerprint: string,
  incarnation: string | null,
): QueryDef<
  ArtifactContentPayload & ContentIncarnation,
  DefaultError,
  ReturnType<typeof artifactContentKey>
> =>
  // The scope names only the binding the read goes under; the bytes of a version are the same
  // under any scope, so it is not part of the key.
  // oxlint-disable-next-line @tanstack/query/exhaustive-deps
  defineQuery({
    class: "resolution",
    account: "github",
    queryKey: artifactContentKey(ref, key, fingerprint, incarnation),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ signal }) => {
      try {
        return await apiContent<ArtifactContentPayload>(
          `${prApiPath(ref)}/artifacts/${encodeURIComponent(key)}/content?fingerprint=${encodeURIComponent(fingerprint)}&scope=${encodeURIComponent(scope || "head")}`,
          { signal },
        );
      } catch (error) {
        if (error instanceof ApiError && error.code === ARTIFACT_VERSION_GONE_CODE) {
          void invalidateArtifactLists(ref);
        }
        throw error;
      }
    },
  });

/** The URL of an HTML artifact's frame document, from the content answer's `previewToken`. */
export const artifactFrameUrl = (ref: PrLocated, previewToken: string): string =>
  `${prApiPath(ref)}/artifact-frame/${previewToken}`;

const disabledOptions = {
  queryKey: artifactsDisabledKey(),
  enabled: false,
  staleTime: 0,
  queryFn: (): Promise<never> => Promise.reject(new Error("no PR open")),
};

/**
 * Observes `def(pr)` for the routed PR, once its acting answer is known, its session says its
 * provider serves artifacts, and `enabled` holds. Without the capability nothing is asked: the
 * client derives `unsupported` itself (spec §5.3), so every consumer (the tab, its badge, the
 * Conversation card) inherits the gate.
 * It is read once the shown diffs have answered (`diffDone`, from `useShownDiffsSettled`), and
 * stays enabled once it has settled (TanStack's `enabled` callback on its own query): a list keeps
 * polling and taking invalidations while a later file's diff loads, and a read that failed for
 * good is not asked again when the diff changes. A new key (another scope, another version) is
 * pending again, so it waits for the diffs.
 * `keepPrevious` shows the observer's last answer for the same PR while a new key loads
 * (TanStack's keep-previous-data placeholder), so a scope step doesn't empty what is shown.
 */
const useRoutedArtifacts = <T extends object, K extends QueryKey>(
  def: (pr: PrLocated) => QueryDef<T, DefaultError, K>,
  enabled: boolean,
  diffDone: boolean,
  keepPrevious = false,
): UseQueryResult<T> => {
  const pr = useRoutedPr();
  const client = useQueryClient();
  const account = useActivePrRevision(pr);
  const offered = useCapability("artifacts");
  const options = useMemo(() => {
    if (!pr) return disabledOptions;
    const query = def(pr);
    const base = enabled && offered && account !== undefined;
    return {
      ...query,
      enabled: base ? (q: Query<T>) => q.state.status !== "pending" || diffDone : false,
      placeholderData: (previous: T | undefined, previousQuery?: { queryKey: QueryKey }) =>
        previousGithubData<T>(client, query.queryKey) ??
        (keepPrevious &&
        previousQuery !== undefined &&
        prOfKey(previousQuery.queryKey) === prOfKey(query.queryKey)
          ? previous
          : undefined),
    };
  }, [pr, client, account, offered, enabled, diffDone, def, keepPrevious]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<T>);
};

/** Every observed diff has answered: data for its own key (not the last key's), or an error. */
const allDiffsSettled = (results: readonly UseQueryResult[]): boolean =>
  results.every((result) => result.isError || (result.isSuccess && !result.isPlaceholderData));

/**
 * Artifacts' gate on the diff (spec §7: nothing from artifacts on the diff's critical path): true
 * once every diff the PR's panes read for their views has answered, data or an error. It is a
 * dependent query, as TanStack's docs show: it observes those diffs with the panes' own options
 * (`paneDiffPath`, the same key), so it shares their requests and sees a new key (a step, a
 * Refresh's snapshot, a context or whitespace change, a replaced pending diff) as pending until
 * it answers.
 *
 * - Every diff panel counts, not only the active one: a step or a Refresh replaces all of them at
 *   once. dockview keeps a hidden tab's panel mounted, so each already reads its diff. A blob
 *   panel, an empty one, a folder (its sections load as they near the viewport) and a file behind
 *   "Load diff" read none, so they never hold it. Two panels on one file are one observer.
 * - Waits while the view is not resolved: no routed PR, not booted (the first file not chosen
 *   yet), or the session unknown. A session without a snapshot id reads under "unbound", as the
 *   panes do.
 */
const useShownDiffsSettled = (pr: PrLocated | null): boolean => {
  const booted = useUi((state) => state.booted);
  const session = useCachedSession(pr);
  const panels = useUi((state) => state.panels.panels);
  const scope = useUi((state) => state.scope);
  const context = useUi(effectiveContext);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const loaded = useUi((state) => state.loadedLargeDiffs);
  const resolved = pr !== null && booted && session !== undefined;
  const queries = useMemo(() => {
    if (!resolved) return [];
    const snapshotId = session.snapshotId ?? "unbound";
    const gated = (path: string) => largeDiffGate(session, scope, path, loaded).collapsed;
    const paths = new Set(panels.map((panel) => paneDiffPath(panel, gated)));
    paths.delete(null);
    return [...paths].map((path) =>
      diffQuery(pr, snapshotId, scope, path!, context, hideWhitespace),
    );
  }, [resolved, pr, session, panels, scope, context, hideWhitespace, loaded]);
  const settled = useQueries({ queries, combine: allDiffsSettled });
  return resolved && settled;
};

/** `artifactsNewestQuery` read only when no list is held: no poll, and no read again on mount or focus. */
const artifactsHeldQuery: typeof artifactsNewestQuery = (ref) => ({
  ...artifactsNewestQuery(ref),
  refetchInterval: false,
  refetchOnMount: false,
  refetchOnWindowFocus: false,
});

/**
 * Discovery: read only once the shown diffs have answered (`useShownDiffsSettled`).
 * `keepFresh: false` is for a view that must not ask GitHub for a list it holds.
 */
export const useArtifactsNewest = ({
  keepFresh = true,
}: { keepFresh?: boolean } = {}): UseQueryResult<ArtifactsPayload> =>
  useRoutedArtifacts(
    keepFresh ? artifactsNewestQuery : artifactsHeldQuery,
    true,
    useShownDiffsSettled(useRoutedPr()),
  );

/**
 * `enabled` is whether the Artifacts tab is showing: the list is read only then. While a new
 * scope's list loads, the last scope's answer stands in, so the open reader stays mounted with its
 * scroll and Show all (CLAUDE.md scroll preservation) until the new list names its row.
 */
export const useArtifacts = (scope: string, enabled: boolean): UseQueryResult<ArtifactsPayload> => {
  const def = useMemo(() => (pr: PrLocated) => artifactsQuery(pr, scope), [scope]);
  // Read once the scope's diffs have answered (`useShownDiffsSettled`); until then a cached
  // answer, or the last scope's as a placeholder, stands in (the panel marks a placeholder stale:
  // the list aria-busy, its relations muted, though the disabled query is not fetching).
  const diffDone = useShownDiffsSettled(useRoutedPr());
  return useRoutedArtifacts(def, enabled, diffDone, true);
};

export const useArtifactContent = (
  scope: string,
  key: string,
  fingerprint: string,
): UseQueryResult<ArtifactContentPayload & ContentIncarnation> => {
  const pr = useRoutedPr();
  // The preview token is bound to the PR's binding incarnation: a new one is a new key, so the
  // version is read again and mints its token again (nothing else drops a cached answer when a
  // rebind keeps the account's revision). Not read until the incarnation is known.
  const incarnation = usePrIncarnation(pr);
  const def = useMemo(
    () => (ref: PrLocated) =>
      artifactContentQuery(ref, scope, key, fingerprint, incarnation ?? null),
    [scope, key, fingerprint, incarnation],
  );
  // Read once the shown diffs in the session's current snapshot have answered
  // (`useShownDiffsSettled`); a cached version still shows.
  const diffDone = useShownDiffsSettled(pr);
  return useRoutedArtifacts(def, incarnation !== undefined, diffDone);
};

/** Whether either of the routed PR's artifact lists is being read (after version-gone, say). */
export const useArtifactListsFetching = (): boolean => {
  const pr = useRoutedPr();
  return (
    useIsFetching({
      queryKey: pr ? artifactsPrefix(pr) : artifactsDisabledKey(),
      predicate: (query) => keyArea(query.queryKey) === "artifacts",
    }) > 0
  );
};
