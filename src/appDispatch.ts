import type { GitHub } from "./github.ts";
import type { Connectivity } from "./connectivity.ts";
import { createViewedSync, type ViewedSync, defaultViewedSync } from "./viewedSync.ts";
import { createBaseChangeDeps, type BaseChangeDeps, defaultBaseChangeDeps } from "./baseChange.ts";
import type { OutboxSyncResult, ReviewPayload } from "@purr/api-types";

export interface AppDispatchState {
  viewedSync: ViewedSync;
  baseChangeDeps: BaseChangeDeps;
  mergedHeadCache: Map<string, string>;
  lastReviewPayloads: Map<string, ReviewPayload>;
  pendingDiscards: Map<string, number>;
  mergesInFlight: Set<string>;
  getLastSync: () => OutboxSyncResult | null;
  setLastSync: (result: OutboxSyncResult | null) => void;
  stop: () => void;
}

export const createAppDispatchState = ({
  github,
  connectivity,
}: {
  github?: GitHub;
  connectivity?: Connectivity;
} = {}): AppDispatchState => {
  const mergedHeadCache = new Map<string, string>();
  const baseChangeDeps = createBaseChangeDeps({ github, connectivity, mergedHeadCache });
  const viewedSync = createViewedSync({ github });
  const lastReviewPayloads = new Map<string, ReviewPayload>();
  const pendingDiscards = new Map<string, number>();
  const mergesInFlight = new Set<string>();
  let lastSync: OutboxSyncResult | null = null;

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
    stop: () => {
      viewedSync.stop();
      lastReviewPayloads.clear();
      pendingDiscards.clear();
      mergesInFlight.clear();
    },
  };
};

const dispatchByGitHub = new WeakMap<GitHub, AppDispatchState>();

let defaultLastSync: OutboxSyncResult | null = null;

export const defaultAppDispatch: AppDispatchState = {
  viewedSync: defaultViewedSync,
  baseChangeDeps: defaultBaseChangeDeps,
  mergedHeadCache: defaultBaseChangeDeps.mergedHeadCache ?? new Map(),
  lastReviewPayloads: new Map(),
  pendingDiscards: new Map(),
  mergesInFlight: new Set(),
  getLastSync: () => defaultLastSync,
  setLastSync: (r) => {
    defaultLastSync = r;
  },
  stop: () => {
    defaultViewedSync.stop();
  },
};

export const resetAppDispatchForTests = (): void => {
  defaultLastSync = null;
  defaultAppDispatch.lastReviewPayloads.clear();
  defaultAppDispatch.pendingDiscards.clear();
  defaultAppDispatch.mergesInFlight.clear();
};

export const getOrCreateAppDispatch = (
  github?: GitHub,
  connectivity?: Connectivity,
): AppDispatchState => {
  if (!github) return defaultAppDispatch;
  let dispatch = dispatchByGitHub.get(github);
  if (!dispatch) {
    dispatch = createAppDispatchState({ github, connectivity });
    dispatchByGitHub.set(github, dispatch);
  }
  return dispatch;
};
