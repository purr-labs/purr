// The one "view moved" reaction (design 2026-09-29 §1). A fetched view (range
// or since) and a merge commit's view carry the server's resolution token;
// whenever new data for a scope arrives with a different token than the last
// one seen, everything the client derived from the old resolution is
// refreshed in place, whatever brought the new data (an event, a reconnect, a
// session refetch, a push). The token is the server's answer to "did it
// move"; nothing here compares fields.
import type { CommitView } from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import { onTabOpen } from "../store.ts";
import {
  keyArea,
  keyPr,
  keyScope,
  keySnapshotId,
  keyWhitespace,
  marksKey,
  prKey as formatPrKey,
  rangeViewQuery,
  searchPrefix,
} from "../queries.ts";
import { sessionQuery } from "../queries/session.ts";
import { getClientEpoch } from "../queries/clientEpoch.ts";
import { parsePrRefKey } from "./prRef.ts";

/**
 * A scope's resolution moved: its per-file diffs are invalidated (each stays
 * on screen until its refetch lands, so the reader's place survives), the bulk
 * seed cache is removed (never on screen; a stale seed would fill sections
 * not yet rendered with the old diff), the shape is invalidated (folder
 * estimates re-measure), and decorations are reset. The view and the session
 * are never touched: they are what just changed.
 */
export const refreshMovedScope = (prKey: string, scope: string, snapshotId?: string): void => {
  const queries = (family: string) =>
    queryClient.getQueryCache().findAll({
      predicate: (query) =>
        keyArea(query.queryKey) === family &&
        keyPr(query.queryKey) === prKey &&
        (keyScope(query.queryKey) === scope || query.queryKey.includes(scope)),
    });
  // An unobserved in-flight read for the old resolution must be cancelled
  // before it is marked stale. Observed queries refetch through invalidation.
  for (const family of ["diff", "shape", "symbols"] as const) {
    for (const query of queries(family)) {
      if (query.state.fetchStatus === "fetching" && query.getObserversCount() === 0) {
        void queryClient
          .cancelQueries({ queryKey: query.queryKey })
          .then(() =>
            queryClient.invalidateQueries({ queryKey: query.queryKey, refetchType: "none" }),
          );
      }
      void queryClient.invalidateQueries({ queryKey: query.queryKey });
    }
  }
  for (const query of queries("diff-bulk")) queryClient.removeQueries({ queryKey: query.queryKey });
  for (const family of ["moves", "comment-anchor", "move-compare"] as const) {
    for (const query of queries(family))
      void queryClient.resetQueries({ queryKey: query.queryKey });
  }
  const ref = parsePrRefKey(prKey);
  if (ref) {
    const session = queryClient.getQueryData(sessionQuery(ref).queryKey);
    const effectiveSnapshotId = snapshotId ?? session?.snapshotId ?? "unbound";
    void queryClient.invalidateQueries({
      queryKey: rangeViewQuery(ref, effectiveSnapshotId, scope, "shown").queryKey,
      exact: true,
      refetchType: "none",
    });
    void queryClient.invalidateQueries({
      queryKey: rangeViewQuery(ref, effectiveSnapshotId, scope, "hidden").queryKey,
      exact: true,
      refetchType: "none",
    });
    void queryClient.resetQueries({ queryKey: marksKey(ref, effectiveSnapshotId, scope, "shown") });
    void queryClient.resetQueries({
      queryKey: marksKey(ref, effectiveSnapshotId, scope, "hidden"),
    });
    void queryClient.invalidateQueries({ queryKey: searchPrefix(ref) });
  }
};

interface ViewReactionState {
  lastSeen: Map<string, string>;
  tombstones: Map<string, number>;
  openTokens: Map<string, number>;
  dropTab: (prKeyStr: string) => void;
  openTab: (prKeyStr: string) => void;
  dispose: () => void;
}

let activeViewReaction: ViewReactionState | undefined;

export const dropViewReactionTab = (prKeyStr: string): void => {
  activeViewReaction?.dropTab(prKeyStr);
};

export const openViewReactionTab = (prKeyStr: string): void => {
  activeViewReaction?.openTab(prKeyStr);
};

export const debugViewReaction = (
  prKeyStr: string,
): { lastSeenCount: number; hasTombstone: boolean; tombstoneEpoch: number | null } => {
  const state = activeViewReaction;
  if (!state) {
    return { lastSeenCount: 0, hasTombstone: false, tombstoneEpoch: null };
  }
  let lastSeenCount = 0;
  for (const key of state.lastSeen.keys()) {
    if (key.startsWith(`${prKeyStr}\u0000`)) {
      lastSeenCount++;
    }
  }
  const hasTombstone = state.tombstones.has(prKeyStr);
  return {
    lastSeenCount,
    hasTombstone,
    tombstoneEpoch: hasTombstone ? getClientEpoch() : null,
  };
};

/**
 * Installs the reaction on the query cache; returns its uninstall.
 * `onMoved(prKey, scope)` runs after the refresh (the app re-applies the
 * active scope's file selection there, since the file set may have changed).
 */
export const installViewReaction = (
  onMoved: (prKey: string, scope: string) => void = () => {},
): (() => void) => {
  activeViewReaction?.dispose();
  const lastSeen = new Map<string, string>();
  const tombstones = new Map<string, number>();
  const openTokens = new Map<string, number>();

  const openTabHandler = (prKeyStr: string): void => {
    const nextToken = (openTokens.get(prKeyStr) ?? 0) + 1;
    openTokens.set(prKeyStr, nextToken);
    tombstones.delete(prKeyStr);
  };

  const dropTabHandler = (prKeyStr: string): void => {
    for (const key of lastSeen.keys()) {
      if (key.startsWith(`${prKeyStr}\u0000`)) {
        lastSeen.delete(key);
      }
    }
    const currentToken = openTokens.get(prKeyStr) ?? 0;
    tombstones.set(prKeyStr, currentToken);
  };

  const unsubTabOpen = onTabOpen((openedPr) => {
    openTabHandler(formatPrKey(openedPr));
  });

  const see = (
    prKeyStr: string,
    snapshotId: string,
    scope: string,
    resolution: string | undefined,
    record = false,
  ): void => {
    if (resolution === undefined) return;
    const tombstoneToken = tombstones.get(prKeyStr);
    const currentToken = openTokens.get(prKeyStr) ?? 0;
    if (tombstoneToken !== undefined && currentToken <= tombstoneToken) {
      return;
    }
    // Scope-wide: a resolution change is one event for the scope, whichever
    // whitespace variant reveals it, because its effects span every variant.
    const key = `${prKeyStr}\u0000${snapshotId}\u0000${scope}`;
    const previous = lastSeen.get(key);
    lastSeen.set(key, resolution);
    // First sight only records: the view just loaded, nothing was derived yet.
    if (record || previous === undefined || previous === resolution) return;
    const ref = parsePrRefKey(prKeyStr);
    const session = ref ? queryClient.getQueryData(sessionQuery(ref).queryKey) : undefined;
    const currentPin = session?.snapshotId ?? "unbound";
    if (snapshotId !== currentPin) return;
    refreshMovedScope(prKeyStr, scope, snapshotId);
    onMoved(prKeyStr, scope);
  };
  const seeKey = (queryKey: readonly unknown[], record: boolean): void => {
    const area = keyArea(queryKey);
    const prKeyVal = keyPr(queryKey);
    if (!area || !prKeyVal) return;
    const pr = parsePrRefKey(prKeyVal);
    if (!pr) return;
    if (area === "range") {
      const scope = keyScope(queryKey);
      const snapshotId = keySnapshotId(queryKey) ?? "unbound";
      const ws = keyWhitespace(queryKey) ?? "shown";
      if (typeof scope === "string") {
        const def = rangeViewQuery(pr, snapshotId, scope, ws);
        const view = queryClient.getQueryData(def.queryKey);
        see(prKeyVal, snapshotId, scope, view?.resolution, record);
      }
    } else if (area === "session") {
      const session = queryClient.getQueryData(sessionQuery(pr).queryKey);
      const snapshotId = session?.snapshotId ?? "unbound";
      const commits: readonly CommitView[] = session?.commits ?? [];
      for (const commit of commits) {
        see(prKeyVal, snapshotId, commit.oid, commit.resolution, record);
      }
    }
  };

  for (const query of queryClient.getQueryCache().getAll()) seeKey(query.queryKey, true);
  const unsubCache = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success") {
      seeKey(event.query.queryKey, false);
    }
  });

  const dispose = (): void => {
    unsubCache();
    unsubTabOpen();
    if (activeViewReaction === state) activeViewReaction = undefined;
  };

  const state: ViewReactionState = {
    lastSeen,
    tombstones,
    openTokens,
    dropTab: dropTabHandler,
    openTab: openTabHandler,
    dispose,
  };
  activeViewReaction = state;

  return dispose;
};
