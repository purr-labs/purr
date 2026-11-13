import type { GitHub } from "./github.ts";
import type { Connectivity } from "./connectivity.ts";
import { createViewedSync, type ViewedSync } from "./viewedSync.ts";
import { createBaseChangeDeps, type BaseChangeDeps } from "./baseChange.ts";
import type { OutboxSyncResult, ReviewPayload } from "@purr/api-types";
import { createCache, registerAccountScoped, type Cache, type DisposerScope } from "./cache.ts";
import type { Account } from "./account/account.ts";

export interface AppDispatchState {
  viewedSync: ViewedSync;
  baseChangeDeps: BaseChangeDeps;
  mergedHeadCache?: Cache<string, string>;
  lastReviewPayloads: Cache<string, ReviewPayload>;
  pendingDiscards: Map<string, number>;
  mergesInFlight: Set<string>;
  getLastSync: () => OutboxSyncResult | null;
  setLastSync: (result: OutboxSyncResult | null) => void;
  stop: () => void;
}

export const createAppDispatchState = ({
  github,
  connectivity,
  account,
  scope,
}: {
  github: GitHub;
  connectivity: Connectivity;
  account: Account;
  scope: DisposerScope;
}): AppDispatchState => {
  const baseChangeDeps = createBaseChangeDeps({
    github,
    connectivity,
    account,
    scope,
  });
  const mergedHeadCache = baseChangeDeps.mergedHeadCache;
  const viewedSync = createViewedSync({ github, account, scope });
  const lastReviewPayloads = createCache<string, ReviewPayload>(
    {
      name: "lastReviewPayloads",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 100,
    },
    { account, scope },
    (k) => k,
  );
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: pending comment discards by ID
  const pendingDiscards = new Map<string, number>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: active merge operations in flight
  const mergesInFlight = new Set<string>();
  let lastSync: OutboxSyncResult | null = null;

  const reset = () => {
    viewedSync.stop();
    lastReviewPayloads.clear();
    pendingDiscards.clear();
    mergesInFlight.clear();
  };

  const unregisterScoped = registerAccountScoped(account, scope, {
    name: "appDispatch",
    reset,
  });

  const stop = () => {
    unregisterScoped();
    reset();
    lastReviewPayloads.dispose();
    dispatchByGitHub.delete(github);
  };

  return {
    viewedSync,
    baseChangeDeps,
    mergedHeadCache,
    lastReviewPayloads,
    pendingDiscards,
    mergesInFlight,
    getLastSync: () => lastSync,
    setLastSync: (r) => {
      lastSync = r;
    },
    stop,
  };
};

// oxlint-disable-next-line purr/no-adhoc-state -- registry: dispatch by github client
const dispatchByGitHub = new WeakMap<GitHub, AppDispatchState>();

export const getOrCreateAppDispatch = (
  github: GitHub,
  connectivity: Connectivity,
  extra?: { account?: Account; scope?: DisposerScope },
): AppDispatchState => {
  let existing = dispatchByGitHub.get(github);
  if (!existing) {
    const account = extra?.account ?? github.account;
    const scope = extra?.scope ?? github.scope;
    existing = createAppDispatchState({
      github,
      connectivity,
      account,
      scope,
    });
    dispatchByGitHub.set(github, existing);
  }
  return existing;
};
