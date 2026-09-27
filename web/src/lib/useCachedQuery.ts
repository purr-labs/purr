// Reading react-query's cache WITHOUT becoming an observer of it.
//
// ---------------------------------------------------------------------------
// WHY THIS EXISTS, and why `useQuery({ enabled: false })` must never be used
// for it: a Query's `queryFn` is SHARED, and the last observer to set its
// options owns it.
//
// `QueryObserver.setOptions` (query-core 5.102.8, verified in the shipped
// build) ends with `this.#currentQuery.setOptions(this.options)`, and
// `Query.setOptions` is `this.options = { ...defaults, ...options }`. React
// Query calls `observer.setOptions` on every commit of the component that owns
// the observer. So a "cache-only" observer — `enabled: false` plus a rejecting
// `queryFn` sentinel — installs ITS `queryFn` onto the shared Query every time
// its own component re-renders, for reasons that have nothing to do with that
// query.
//
// What that broke here, concretely: `PrTabs` re-renders whenever a tab's
// identity snapshot changes (the boot batch, a session landing, the 30s
// activity poll). Each of those commits pointed the SHARED `["connectivity"]`
// query at a `queryFn` that only rejects. The next
// `invalidateQueries(connectivityKey)` — which `OfflineIndicator` fires on
// every browser online/offline event — then made ZERO requests and drove that
// query to `error`: a stuck offline chip, merge-box gating stuck,
// `CONNECTIVITY_DEPENDENT_KEYS` never refreshed, and this layer's own reconnect
// retry never firing. Worst in the session-loading/session-error views, where
// the cache-only reader is the only observer there is.
//
// So: no observer, no options, no `queryFn`. This hook subscribes to the query
// CACHE and reads state out of it, which cannot write anything back.
// ---------------------------------------------------------------------------

import { useCallback, useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";

/** What a cache-only reader gets: exactly the facts every caller here uses. */
export interface CachedQuery<T> {
  data: T | undefined;
  /** 0 when this query has never had data — the same convention
   * `queryClient.getQueryState(key)?.dataUpdatedAt` gives. */
  dataUpdatedAt: number;
  /** True when the query's LAST outcome was a failure — the tab card's
   * "couldn't load" line depends on telling that apart from "never fetched". */
  isError: boolean;
}

const EMPTY: CachedQuery<never> = { data: undefined, dataUpdatedAt: 0, isError: false };

const read = <T>(client: QueryClient, key: readonly unknown[]): CachedQuery<T> => {
  const state = client.getQueryState<T>(key);
  if (!state) return EMPTY;
  return {
    data: state.data,
    dataUpdatedAt: state.dataUpdatedAt,
    isError: state.status === "error",
  };
};

/**
 * A stable snapshot signature for `keys` — a PRIMITIVE, so
 * `useSyncExternalStore` compares it by value and re-renders only on a real
 * change. (Returning the state objects themselves would allocate on every store
 * event and loop forever.)
 *
 * `dataUpdateCount`/`errorUpdateCount` are in it, not just the timestamps: a
 * write can land at an UNCHANGED `dataUpdatedAt` — `setQueryData(key, value, {
 * updatedAt })` with an explicit stamp is exactly that, and this repo's own
 * fixtures pass one to make "which source is newer" deterministic. A
 * timestamp-only signature silently misses those, which is a reader that shows
 * stale data for reasons no call site can see. `fetchStatus` rides along so a
 * caller that renders "refreshing" off a cache-only read stays honest too.
 */
const signatureOf = (client: QueryClient, keys: readonly (readonly unknown[])[]): string =>
  keys
    .map((key) => {
      const state = client.getQueryState(key);
      if (!state) return "-";
      return [
        state.dataUpdatedAt,
        state.dataUpdateCount,
        state.errorUpdatedAt,
        state.errorUpdateCount,
        state.status,
        state.fetchStatus,
      ].join("/");
    })
    .join("|");

/**
 * Every key's cached state, reactively, registering NO observer (see the
 * header). `keys` may change length between renders — that is the whole point
 * for a tab strip.
 *
 * Deliberately subscribed to the WHOLE cache rather than filtered by query
 * hash: the signature comparison is what decides whether anything this caller
 * cares about moved, and a hash filter would have to cope with a query that
 * does not exist yet (the common case for a tab whose session has never been
 * fetched).
 */
/** The cache events that can change a signature: a query's own state
 * (`updated`) or its existence. Observers joining and leaving (every useQuery
 * mount and unmount, dozens per folder section mid-scroll) cannot, and
 * re-deriving every reader's signature for each of them was pure churn. */
const STATE_EVENTS: ReadonlySet<string> = new Set(["added", "removed", "updated"]);

/** The cache subscription, memoized on the client alone: `useSyncExternalStore`
 * unsubscribes and resubscribes whenever this function's identity changes, and a
 * fresh closure per render meant three subscribe/unsubscribe pairs per commit of
 * `PrTabs` — for a subscription whose behaviour never varies. */
const useCacheSubscribe = (client: QueryClient): ((onChange: () => void) => () => void) =>
  useCallback(
    (onChange: () => void) =>
      client.getQueryCache().subscribe((event) => {
        if (STATE_EVENTS.has(event.type)) onChange();
      }),
    [client],
  );

export const useCachedQueries = <T>(keys: readonly (readonly unknown[])[]): CachedQuery<T>[] => {
  const client = useQueryClient();
  const subscribe = useCacheSubscribe(client);
  // The subscription's only job is to re-render on a real change; the values
  // themselves are always read fresh below.
  useSyncExternalStore(
    subscribe,
    () => signatureOf(client, keys),
    () => signatureOf(client, keys),
  );
  return keys.map((key) => read<T>(client, key));
};

/** One key's cached state, reactively and observer-free. */
export const useCachedQuery = <T>(key: readonly unknown[]): CachedQuery<T> => {
  const client = useQueryClient();
  const subscribe = useCacheSubscribe(client);
  useSyncExternalStore(
    subscribe,
    () => signatureOf(client, [key]),
    () => signatureOf(client, [key]),
  );
  return read<T>(client, key);
};
