// The one "view moved" reaction (design 2026-09-29 §1). A fetched view (range
// or since) and a merge commit's view carry the server's resolution token;
// whenever new data for a scope arrives with a different token than the last
// one seen, everything the client derived from the old resolution is
// refreshed in place, whatever brought the new data (an event, a reconnect, a
// session refetch, a push). The token is the server's answer to "did it
// move"; nothing here compares fields.
import type { Query, QueryClient } from "@tanstack/react-query";
import type { CommitView, RangeViewPayload, SessionPayload } from "@purr/api-types";

/** Row decorations computed against a resolution: reset, never shown on new rows. */
const DECORATIONS = new Set(["marks", "moves", "comment-anchor", "move-compare"]);

const ofScope = (queryKey: readonly unknown[], prKey: string, scope: string): boolean =>
  queryKey.includes(prKey) && queryKey.includes(scope);

/**
 * A scope's resolution moved: its per-file diffs are invalidated (each stays
 * on screen until its refetch lands, so the reader's place survives), the bulk
 * seed cache is removed (never on screen; a stale seed would fill sections
 * not yet rendered with the old diff), the shape is invalidated (folder
 * estimates re-measure), and decorations are reset. The view and the session
 * are never touched: they are what just changed.
 */
export const refreshMovedScope = (client: QueryClient, prKey: string, scope: string): void => {
  const derived = (query: Query): boolean =>
    (query.queryKey[0] === "diff" || query.queryKey[0] === "shape") &&
    ofScope(query.queryKey, prKey, scope);
  // A fetch nobody observes that was asked under the old resolution would
  // land as fresh data (clearing the invalidation below): cancel it, then
  // mark it stale once it has reverted. An observed one is refetched by the
  // invalidation itself, which cancels it first.
  for (const query of client
    .getQueryCache()
    .findAll({ predicate: derived, fetchStatus: "fetching" })) {
    if (query.getObserversCount() > 0) continue;
    void query.cancel({ revert: true }).then(() => query.invalidate());
  }
  void client.invalidateQueries({ predicate: derived });
  client.removeQueries({
    predicate: (query) =>
      query.queryKey[0] === "diff-bulk" && ofScope(query.queryKey, prKey, scope),
  });
  void client.resetQueries({
    predicate: (query) =>
      typeof query.queryKey[0] === "string" &&
      DECORATIONS.has(query.queryKey[0]) &&
      ofScope(query.queryKey, prKey, scope),
  });
};

/**
 * Installs the reaction on `client`'s query cache; returns its uninstall.
 * `onMoved(prKey, scope)` runs after the refresh (the app re-applies the
 * active scope's file selection there, since the file set may have changed).
 */
export const installViewReaction = (
  client: QueryClient,
  onMoved: (prKey: string, scope: string) => void = () => {},
): (() => void) => {
  const lastSeen = new Map<string, string>();
  const see = (
    prKey: string,
    scope: string,
    resolution: string | undefined,
    record = false,
  ): void => {
    if (resolution === undefined) return;
    const key = `${prKey}\u0000${scope}`;
    const previous = lastSeen.get(key);
    lastSeen.set(key, resolution);
    // First sight only records: the view just loaded, nothing was derived yet.
    if (record || previous === undefined || previous === resolution) return;
    refreshMovedScope(client, prKey, scope);
    onMoved(prKey, scope);
  };
  const seeQuery = (query: Query, record: boolean): void => {
    const { queryKey, state } = query;
    const [kind, prKey] = queryKey;
    if (typeof prKey !== "string" || state.data === undefined) return;
    if (kind === "range" && typeof queryKey[2] === "string") {
      see(prKey, queryKey[2], client.getQueryData<RangeViewPayload>(queryKey)?.resolution, record);
    } else if (kind === "session" && queryKey.length === 2) {
      const commits: readonly CommitView[] =
        client.getQueryData<SessionPayload>(queryKey)?.commits ?? [];
      for (const commit of commits) see(prKey, commit.oid, commit.resolution, record);
    }
  };
  // What the cache already holds is what everything derived so far was
  // derived from (a remount mid-session, or a refetch in flight).
  for (const query of client.getQueryCache().getAll()) seeQuery(query, true);
  return client.getQueryCache().subscribe((event) => {
    if (event.type === "updated") seeQuery(event.query, false);
  });
};
