import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  useIsFetching,
  useQuery,
  useQueryClient,
  type DefaultError,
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
import { queryClient } from "../queryClient.ts";
import { previousGithubData } from "./account.ts";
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
import { useRoutedPr } from "./session.ts";

/**
 * Marks the PR's two artifact lists stale (the newest list and every scope's), and only them: a
 * version's content never changes under its fingerprint, and a re-read of it here would loop
 * (version gone, lists stale, content read again, version gone). Content is re-read only when
 * the PR's binding moves (`adoptActing` marks every GitHub answer of the PR stale).
 */
export const invalidateArtifactLists = (ref: PrLocated): Promise<void> =>
  queryClient.invalidateQueries({
    queryKey: artifactsPrefix(ref),
    predicate: (query) => keyArea(query.queryKey) === "artifacts",
  });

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
 * Observes `def(pr)` for the routed PR, once its acting answer is known and `enabled` holds.
 * `keepPrevious` shows the observer's last answer for the same PR while a new key loads
 * (TanStack's keep-previous-data placeholder), so a scope step doesn't empty what is shown.
 */
const useRoutedArtifacts = <T extends object, K extends QueryKey>(
  def: (pr: PrLocated) => QueryDef<T, DefaultError, K>,
  enabled: boolean,
  keepPrevious = false,
): UseQueryResult<T> => {
  const pr = useRoutedPr();
  const client = useQueryClient();
  const account = useActivePrRevision(pr);
  const options = useMemo(() => {
    if (!pr) return disabledOptions;
    const query = def(pr);
    return {
      ...query,
      enabled: enabled && account !== undefined,
      placeholderData: (previous: T | undefined, previousQuery?: { queryKey: QueryKey }) =>
        previousGithubData<T>(client, query.queryKey) ??
        (keepPrevious &&
        previousQuery !== undefined &&
        prOfKey(previousQuery.queryKey) === prOfKey(query.queryKey)
          ? previous
          : undefined),
    };
  }, [pr, client, account, enabled, def, keepPrevious]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<T>);
};

export const useArtifactsNewest = (): UseQueryResult<ArtifactsPayload> =>
  useRoutedArtifacts(artifactsNewestQuery, true);

/**
 * `enabled` is whether the Artifacts tab is showing: the list is read only then. While a new
 * scope's list loads, the last scope's answer stands in, so the open reader stays mounted with its
 * scroll and Show all (CLAUDE.md scroll preservation) until the new list names its row.
 */
export const useArtifacts = (scope: string, enabled: boolean): UseQueryResult<ArtifactsPayload> => {
  const def = useMemo(() => (pr: PrLocated) => artifactsQuery(pr, scope), [scope]);
  return useRoutedArtifacts(def, enabled, true);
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
  return useRoutedArtifacts(def, incarnation !== undefined);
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
