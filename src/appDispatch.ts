import type { GitHub } from "./github.ts";
import type { Connectivity } from "./connectivity.ts";
import { createViewedSync, type ViewedSync } from "./viewedSync.ts";
import { createBaseChangeDeps, createMergedHeadCache, type BaseChangeDeps } from "./baseChange.ts";
import type { OutboxSyncResult } from "@purr/api-types";
import { createCache, registerAccountScoped, type Cache, type DisposerScope } from "./cache.ts";
import type { Account } from "./account/account.ts";
import type { SharedReview, ViewerReview } from "./prLayers.ts";
import type { ChangeKey } from "./providers/dispatch.ts";

/** One running branch write's hold on a PR's `mergesInFlight` key; the object is its token. */
export interface MergeHold {
  /** The account the write posts as: only that account's change frees the key. */
  writer: Account;
}

/** The viewer-independent dispatch state: one per server, whichever client serves a PR. */
export interface SharedDispatch {
  /** The viewer-independent part of each PR's last adopted review, keyed by `legacyKey`. */
  sharedReviews: Cache<string, SharedReview>;
  mergedHeadCache: Cache<string, string>;
  /**
   * The PRs whose merge (or other branch write) this process is running, by `legacyKey`, each
   * with its run's hold: the double-submit guard. One map for every identity; the server
   * frees a key on its writer's account change (the map is not account-scoped here).
   */
  mergesInFlight: Map<string, MergeHold>;
  getLastSync(): OutboxSyncResult | null;
  setLastSync(r: OutboxSyncResult | null): void;
  stop(): void;
}

/** One client's dispatch: its viewer state, plus the shared state by reference. */
export interface AppDispatchState extends Omit<SharedDispatch, "stop"> {
  viewedSync: ViewedSync;
  baseChangeDeps: BaseChangeDeps;
  /** The viewer's part of each PR's last adopted review, keyed by `legacyKey`. */
  viewerReviews: Cache<string, ViewerReview>;
  /** When the viewer last discarded a pending review here, by PR (`reviewKey`). */
  pendingDiscards: Map<ChangeKey, number>;
  /** The shared dispatch this one was built with, for another client's dispatch to share. */
  shared: SharedDispatch;
  stop: () => void;
}

/** The two review caches: a stored review is served only when both parts are present. */
export type ReviewCaches = Pick<AppDispatchState, "sharedReviews" | "viewerReviews">;

export const createSharedDispatch = ({
  account,
  scope,
}: {
  account: Account;
  scope: DisposerScope;
}): SharedDispatch => {
  const sharedReviews = createCache<string, SharedReview>(
    {
      name: "sharedReviews",
      invalidation: { on: "shared" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 100,
    },
    { account, scope },
    (k) => k,
  );
  const mergedHeadCache = createMergedHeadCache({ account, scope });
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: active merge operations in flight
  const mergesInFlight = new Map<string, MergeHold>();
  let lastSync: OutboxSyncResult | null = null;

  return {
    sharedReviews,
    mergedHeadCache,
    mergesInFlight,
    getLastSync: () => lastSync,
    setLastSync: (r) => {
      lastSync = r;
    },
    stop: () => {
      mergesInFlight.clear();
      sharedReviews.dispose();
    },
  };
};

/** Without `shared`, the dispatch gets its own shared dispatch, stopped with it. */
export const createAppDispatchState = ({
  github,
  connectivity,
  account,
  scope,
  shared: given,
  owns,
}: {
  github: GitHub;
  connectivity: Connectivity;
  account: Account;
  scope: DisposerScope;
  shared?: SharedDispatch;
  /** Whether this process holds a PR's ownership lock, by PR key (`HostOwners.holds`). */
  owns: (key: string) => boolean;
}): AppDispatchState => {
  const shared = given ?? createSharedDispatch({ account, scope });
  const baseChangeDeps = createBaseChangeDeps({
    github,
    connectivity,
    account,
    scope,
    mergedHeadCache: shared.mergedHeadCache,
  });
  const viewedSync = createViewedSync({ github, account, scope, owns });
  const viewerReviews = createCache<string, ViewerReview>(
    {
      name: "viewerReviews",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 100,
    },
    { account, scope },
    (k) => k,
  );
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: pending comment discards by ID
  const pendingDiscards = new Map<ChangeKey, number>();

  const reset = () => {
    viewedSync.stop();
    viewerReviews.clear();
    pendingDiscards.clear();
  };

  const unregisterScoped = registerAccountScoped(account, scope, {
    name: "appDispatch",
    reset,
  });

  const stop = () => {
    unregisterScoped();
    reset();
    if (given === undefined) shared.stop();
    viewerReviews.dispose();
    dispatchByGitHub.delete(github);
  };

  return {
    viewedSync,
    baseChangeDeps,
    mergedHeadCache: shared.mergedHeadCache,
    sharedReviews: shared.sharedReviews,
    viewerReviews,
    pendingDiscards,
    mergesInFlight: shared.mergesInFlight,
    getLastSync: () => shared.getLastSync(),
    setLastSync: (r) => shared.setLastSync(r),
    shared,
    stop,
  };
};

// oxlint-disable-next-line purr/no-adhoc-state -- registry: dispatch by github client
const dispatchByGitHub = new WeakMap<GitHub, AppDispatchState>();

/** The client's dispatch, built on first use (see `createAppDispatchState` for `shared`). */
export const getOrCreateAppDispatch = (
  github: GitHub,
  connectivity: Connectivity,
  extra: {
    account?: Account;
    scope?: DisposerScope;
    shared?: SharedDispatch;
    /** Whether this process holds a PR's ownership lock, by PR key (`HostOwners.holds`). */
    owns: (key: string) => boolean;
  },
): AppDispatchState => {
  const existing = dispatchByGitHub.get(github);
  if (existing) {
    // A dispatch holds its shared dispatch's caches by reference.
    if (extra.shared !== undefined && extra.shared.sharedReviews !== existing.sharedReviews) {
      throw new Error("dispatch already built with another shared dispatch");
    }
    return existing;
  }
  const state = createAppDispatchState({
    github,
    connectivity,
    account: extra.account ?? github.account,
    scope: extra.scope ?? github.scope,
    shared: extra.shared,
    owns: extra.owns,
  });
  dispatchByGitHub.set(github, state);
  return state;
};
