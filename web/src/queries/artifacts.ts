import { prApiPath } from "@purr/api-types";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  useIsFetching,
  useQuery,
  useQueryClient,
  type DefaultError,
  type QueryClient,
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
  diffPathOfKey,
  diffPrefix,
  diffScopeOfKey,
  keyArea,
  prKey,
  prOfKey,
} from "./keys.ts";
import { useShallow } from "zustand/react/shallow";
import { useUi } from "../store.ts";
import { useCapability, useRoutedPr, useSnapshotId } from "./session.ts";
import { shownDiffKey } from "./shownDiffKey.ts";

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
  const offered = useCapability("artifacts");
  const options = useMemo(() => {
    if (!pr) return disabledOptions;
    const query = def(pr);
    return {
      ...query,
      enabled: enabled && offered && account !== undefined,
      placeholderData: (previous: T | undefined, previousQuery?: { queryKey: QueryKey }) =>
        previousGithubData<T>(client, query.queryKey) ??
        (keepPrevious &&
        previousQuery !== undefined &&
        prOfKey(previousQuery.queryKey) === prOfKey(query.queryKey)
          ? previous
          : undefined),
    };
  }, [pr, client, account, offered, enabled, def, keepPrevious]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<T>);
};

/**
 * Whether the PR's diff (in `scope`, when given) has answered: `"settled"` when the shown file's
 * diff has settled (data or an error), `"quiet"` when no diff is pending that something fetches
 * or observes, else false. Only a pending diff blocks: a settled one (another folder section's, a
 * split panel's) does not, so a shown path with no diff query of its own (an empty view, a gated
 * large or generated file) opens once the pending ones settle. A pending diff that nothing
 * observes or fetches is not waited for. With `snapshotId`, only that snapshot's diffs count, so
 * an older snapshot's settled diff doesn't answer for the new one, and `shown` is the pane's own
 * diff key (`shownDiffKey`): another context's or whitespace mode's settled diff of the same file
 * doesn't answer for it.
 */
const diffAnswered = (
  client: QueryClient,
  pr: string,
  path: string | null,
  scope?: string,
  snapshotId?: string,
  shown?: QueryKey | null,
): "settled" | "quiet" | false => {
  const cache = client.getQueryCache();
  const diffs = cache
    .findAll({ queryKey: diffPrefix(pr, snapshotId) })
    .filter((query) => scope === undefined || diffScopeOfKey(query.queryKey) === scope);
  const settled =
    snapshotId === undefined
      ? diffs.some(
          (query) => diffPathOfKey(query.queryKey) === path && query.state.status !== "pending",
        )
      : shown != null &&
        (cache.find({ queryKey: shown, exact: true })?.state.status ?? "pending") !== "pending";
  if (settled) return "settled";
  return diffs.some(
    (query) =>
      query.state.status === "pending" &&
      (query.state.fetchStatus === "fetching" || query.getObserversCount() > 0),
  )
    ? false
    : "quiet";
};

/**
 * Artifacts' gate on the diff (spec §7: nothing from artifacts on the diff's critical path): false
 * until the routed PR's view has booted and its diff has answered, then true while the key it
 * latched for (below) stays the latest one asked: it holds one key at a time, so moving to another
 * PR (or, with `scope`, another scope) closes it until that key's diff answers.
 *
 * - Without `scope` (discovery: one `all` request after the diff's first paint) it latches per PR,
 *   so the newest list's poll and invalidations keep working through later scope steps.
 * - With `scope` (the scope list and the reader's content on a commit step) it latches per PR and
 *   scope, on that scope's diff: a cold step's list and 430 KB body otherwise arrive with the diff
 *   and their render and transfer delayed it ~20-25 ms (measured, `artifacts-commit-stepping`).
 *   A scope whose diff is cached opens at once, and a disabled query still shows what its key has
 *   cached, so a warm step shows its list and content with no delay.
 * - With `snapshotId` too (the reader's content) it latches per snapshot as well, on that
 *   snapshot's diff: a Refresh keeps the PR and scope, and a refreshed list naming a new version
 *   would otherwise start its body alongside the new snapshot's diff. The lists don't pass it
 *   and judge once (spec §7's stated exception: their small reads may overlap a Refresh's diff,
 *   or a diff that replaces a pending one, e.g. a context switch on a cold step). A quiet answer
 *   (no pending diff fetched or observed) is judged twice, the second time in the next commit's
 *   effect: the commit that names the new snapshot also renders the diff pane, whose `useQuery`
 *   creates the new diff then but subscribes (and starts it) only in its own effect, which may
 *   run after this one. By the next commit every effect of the first has run, so the new diff is
 *   fetching and is waited for, whatever the tree order; a view that requests no diff is still
 *   quiet and opens, one render later. A quiet answer the cache subscription sees is confirmed
 *   the same way: replacing a pending diff (a context switch before it answers) leaves the cache
 *   quiet for a moment, between TanStack reverting the old query and observing the new one.
 *
 * A diff that errors opens it too. Checked after commit (content's quiet answer a commit later).
 * A dependent query's `enabled`, as TanStack's docs show; the cache subscription is how TanStack's
 * own hooks (`useIsFetching`) watch it, as there is no hook for "some query under this prefix has
 * settled".
 */
const useDiffAnswered = (pr: PrLocated | null, scope?: string, snapshotId?: string): boolean => {
  const client = useQueryClient();
  const booted = useUi((state) => state.booted);
  const path = useUi((state) => state.path);
  const ref = pr === null ? null : prKey(pr);
  // With `snapshotId` (content): the diff key the pane reads for the shown path.
  const shown = useUi(
    useShallow((state) =>
      snapshotId === undefined || state.path === null
        ? null
        : shownDiffKey(state, snapshotId, state.path),
    ),
  );
  // What the gate latches for: the PR, or the PR and scope (and snapshot).
  const key =
    ref === null ? null : [ref, scope, snapshotId].filter((part) => part !== undefined).join("\n");
  // The PR whose diff has answered: the gate stays open for it, and closes for another.
  const [answeredFor, setAnsweredFor] = useState<string | null>(null);
  // With `snapshotId`: a quiet answer seen for a key, to judge again next commit. Each is a fresh
  // object, and the signal is the object itself: it confirms a quiet answer only in the first
  // effect run after it was set, then it is used up (`judgedQuiet`). A later run for another
  // reason (a file switch) that finds the cache quiet for a moment confirms afresh, a commit later.
  const [quietFor, setQuietFor] = useState<{ key: string } | null>(null);
  // The `quietFor` the effect last judged with: once judged, it confirms nothing more.
  const judgedQuiet = useRef<{ key: string } | null>(null);
  const open = key !== null && answeredFor === key;
  useEffect(() => {
    if (open || key === null || ref === null || !booted) return undefined;
    const answer = diffAnswered(client, ref, path, scope, snapshotId, shown);
    const confirming = quietFor !== judgedQuiet.current && quietFor?.key === key;
    judgedQuiet.current = quietFor;
    if (answer === "quiet" && snapshotId !== undefined && !confirming) {
      setQuietFor({ key });
      return undefined;
    }
    if (answer) {
      setAnsweredFor(key);
      return undefined;
    }
    return client.getQueryCache().subscribe(() => {
      const later = diffAnswered(client, ref, path, scope, snapshotId, shown);
      // A quiet moment here may be a pending diff being replaced (its old query reverted, the
      // new one not yet observed): content confirms it in the next commit, as above.
      if (later === "quiet" && snapshotId !== undefined) setQuietFor({ key });
      else if (later) setAnsweredFor(key);
    });
  }, [client, key, ref, booted, path, open, scope, snapshotId, shown, quietFor]);
  return open;
};

/** Discovery: read only once the diff has answered (`useDiffAnswered`), for every consumer. */
export const useArtifactsNewest = (): UseQueryResult<ArtifactsPayload> =>
  useRoutedArtifacts(artifactsNewestQuery, useDiffAnswered(useRoutedPr()));

/**
 * `enabled` is whether the Artifacts tab is showing: the list is read only then. While a new
 * scope's list loads, the last scope's answer stands in, so the open reader stays mounted with its
 * scroll and Show all (CLAUDE.md scroll preservation) until the new list names its row.
 */
export const useArtifacts = (scope: string, enabled: boolean): UseQueryResult<ArtifactsPayload> => {
  const def = useMemo(() => (pr: PrLocated) => artifactsQuery(pr, scope), [scope]);
  // Read once the scope's diff has answered (`useDiffAnswered`); until then a cached answer, or
  // the last scope's as a placeholder, stands in (the panel marks a placeholder stale: the list
  // aria-busy, its relations muted, though the disabled query is not fetching).
  const diffDone = useDiffAnswered(useRoutedPr(), scope);
  return useRoutedArtifacts(def, enabled && diffDone, true);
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
  // Read once the scope's diff in the session's current snapshot has answered
  // (`useDiffAnswered`); a cached version still shows.
  const snapshotId = useSnapshotId(pr, { enabled: false });
  const diffDone = useDiffAnswered(pr, scope, snapshotId);
  return useRoutedArtifacts(def, incarnation !== undefined && diffDone);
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
