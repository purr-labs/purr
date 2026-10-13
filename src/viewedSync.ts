// Implicit per-path pushes of purr's blob-keyed reviewed verdict onto
// GitHub's native "Viewed" checkboxes. The server fires this off a reviewed
// toggle's request path without awaiting it — a `gh` GraphQL round-trip must
// never delay that response. Failures are tracked per PR (`PrRef` key, see
// `sessions.refKey`) and retried the next time that PR's reviewed state
// changes, per the spec's "failures are non-blocking: toast + retry on next
// change" rule.
//
// Every path drives at most one push at a time (a per-path "chain"). A new
// intent for a path that already has a push in flight never dispatches a
// second, overlapping push — it just updates that path's latest intent and
// bumps its generation; the in-flight push's outcome is accepted only if no
// newer intent arrived while it was flying (checked by generation), and
// dispatch loops again with the newest intent until one settles with its
// generation still current. That is what keeps a fast mark-then-unmark of
// the same path from racing on GitHub (the older push landing after the
// newer one) and keeps a stale failure from resurrecting an already-
// superseded intent.

import * as github from "./github.ts";
import type { SyncStatusPayload } from "@purr/api-types";

/** One file's desired Viewed state, pushed because its head-status flipped. */
export interface ViewedChange {
  path: string;
  reviewed: boolean;
}

/** Injectable so tests can record calls and simulate `gh` failures. */
export type ViewedPusher = (pullRequestId: string, path: string, viewed: boolean) => Promise<void>;

/** One path's chain: the intent actually being (or about to be) pushed, and its generation. */
interface PathState {
  /** Bumped every time a new intent supersedes whatever the active drive loop last read. */
  generation: number;
  /** The most recently requested reviewed state — what the drive loop will push next. */
  latest: boolean;
  /** Resolves once the chain has driven `latest` all the way to a settled, non-superseded push. */
  settled: Promise<void>;
  /** The latest state successfully pushed to GitHub, recorded only when the push lands and its generation is still current. */
  confirmed?: boolean;
}

interface PrSyncState {
  /** Per-path chains, keyed by path. Never pruned (see the module-level note below). */
  paths: Map<string, PathState>;
  /** Paths with a queued-or-in-flight intent — i.e. any live chain, per the sync-status contract. */
  pending: Set<string>;
  /** path -> desired reviewed state, for paths whose last (non-superseded) push attempt failed. */
  failed: Map<string, boolean>;
  /** path -> desired reviewed state, debounce-buffered but not yet dispatched (still "pending"). */
  buffered: Map<string, boolean>;
  /**
   * The options the CURRENT buffer's intents were queued under. A batch
   * never mixes session heads: a queue call arriving with a different
   * `sessionHeadOid` (the session was rebuilt mid-window) flushes the old
   * buffer first, so every intent is verified against the head its verdict
   * was actually computed from.
   */
  batchOptions: QueueViewedOptions | null;
  /** The trailing debounce timer for the buffered batch, when one is armed. */
  batchTimer: ReturnType<typeof setTimeout> | null;
  /** Resolves once the currently-buffered batch has been dispatched (or stale-dropped). */
  batchDone: { promise: Promise<void>; resolve: () => void } | null;
  /**
   * Serializes batch dispatch (head verification + enqueue) per PR: batch
   * N+1's verification awaits batch N's ENQUEUE — not its pushes — so two
   * batches' verifications can never race their enqueues out of call order
   * (an older mark landing after a newer unmark would flip GitHub against
   * the user's final intent). Never rejects.
   */
  dispatchChain: Promise<void>;
  /**
   * Counts stale-dropped batches (GitHub's head no longer matched the
   * session's). `staleEpoch > reconciledEpoch` means a post-refresh
   * `syncViewed` reconciliation is owed; a settling push from before the
   * drop compares its dispatch-time epoch against this to keep its stale
   * failure out of the retry map.
   */
  staleEpoch: number;
  /** The highest `staleEpoch` a successful reconciliation has converged GitHub up to. */
  reconciledEpoch: number;
  /** True while a reconciliation is in flight, so a second refresh can't double-fire it. */
  reconciling: boolean;
}

const CONCURRENCY = 3;

/** ~500ms: long enough to coalesce a fast mark-advance-mark flow, short enough to feel immediate. */
const DEFAULT_DEBOUNCE_MS = 500;

const defaultDebounceMs = (): number => {
  const raw = process.env.PURR_VIEWED_DEBOUNCE_MS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DEBOUNCE_MS;
};

export interface QueueViewedOptions {
  /** The head oid the session's verdicts were computed against. */
  sessionHeadOid: string;
  /** GitHub's CURRENT head oid — poller-fresh when possible, a direct `gh` call otherwise. */
  fetchHeadOid: () => Promise<string>;
  /**
   * Drops paths that are already `true` in `confirmed` without pending or
   * failed attempts. Used by the whitespace mode flip so it doesn't push
   * redundant `true`s; manual writes ignore this so a user's checkbox click
   * always corrects GitHub.
   */
  skipIfAlreadyPushed?: boolean;
  /** Injectable pusher, as on `pushViewedChanges`. */
  push?: ViewedPusher;
  /** The debounce window; injectable so tests don't wait out 500ms. */
  debounceMs?: number;
}

export interface ViewedSyncOptions {
  github?: github.GitHub;
}

const isStale = (state: PrSyncState): boolean => state.staleEpoch > state.reconciledEpoch;

export const createViewedSync = (options: ViewedSyncOptions = {}) => {
  const statesByKey = new Map<string, PrSyncState>();

  const stateFor = (key: string): PrSyncState => {
    let state = statesByKey.get(key);
    if (!state) {
      state = {
        paths: new Map(),
        pending: new Set(),
        failed: new Map(),
        buffered: new Map(),
        batchOptions: null,
        batchTimer: null,
        batchDone: null,
        dispatchChain: Promise.resolve(),
        staleEpoch: 0,
        reconciledEpoch: 0,
        reconciling: false,
      };
      statesByKey.set(key, state);
    }
    return state;
  };

  let activePushes = 0;
  const pushWaiters: (() => void)[] = [];

  const acquireSlot = (): Promise<void> => {
    if (activePushes < CONCURRENCY) {
      activePushes++;
      return Promise.resolve();
    }
    return new Promise((resolve) => pushWaiters.push(resolve));
  };

  const releaseSlot = (): void => {
    const next = pushWaiters.shift();
    if (next) next();
    else activePushes--;
  };

  const drive = async (
    state: PrSyncState,
    pullRequestId: string,
    path: string,
    pathState: PathState,
    push: ViewedPusher,
  ): Promise<void> => {
    for (;;) {
      const generation = pathState.generation;
      const intent = pathState.latest;
      const epoch = state.staleEpoch;
      await acquireSlot();
      try {
        await push(pullRequestId, path, intent);
        if (pathState.generation === generation) {
          state.failed.delete(path);
          pathState.confirmed = intent;
        }
      } catch {
        if (pathState.generation === generation && state.staleEpoch === epoch) {
          state.failed.set(path, intent);
        }
      } finally {
        releaseSlot();
      }
      if (pathState.generation === generation) {
        state.pending.delete(path);
        return;
      }
    }
  };

  const enqueue = (
    state: PrSyncState,
    pullRequestId: string,
    path: string,
    reviewed: boolean,
    push: ViewedPusher,
  ): Promise<void> => {
    const existing = state.paths.get(path);
    if (existing) {
      existing.generation += 1;
      existing.latest = reviewed;
      if (state.pending.has(path)) return existing.settled;
    }
    const pathState: PathState = existing ?? {
      generation: 0,
      latest: reviewed,
      settled: Promise.resolve(),
    };
    state.paths.set(path, pathState);
    state.pending.add(path);
    state.failed.delete(path);
    pathState.settled = drive(state, pullRequestId, path, pathState, push);
    return pathState.settled;
  };

  const defaultPusher: ViewedPusher = options.github ? options.github.setViewed : github.setViewed;

  const pushViewedChanges = async (
    key: string,
    pullRequestId: string,
    changes: ViewedChange[],
    push: ViewedPusher = defaultPusher,
  ): Promise<void> => {
    const state = stateFor(key);
    const changedPaths = new Set(changes.map((change) => change.path));
    const waits: Promise<void>[] = [];
    for (const [path, reviewed] of state.failed) {
      if (!changedPaths.has(path)) waits.push(enqueue(state, pullRequestId, path, reviewed, push));
    }
    for (const { path, reviewed } of changes) {
      waits.push(enqueue(state, pullRequestId, path, reviewed, push));
    }
    await Promise.all(waits);
  };

  const dispatchBatch = async (
    state: PrSyncState,
    key: string,
    pullRequestId: string,
    batchOpts: QueueViewedOptions,
  ): Promise<void> => {
    state.batchTimer = null;
    const batch = [...state.buffered].map(([path, reviewed]) => ({ path, reviewed }));
    state.buffered.clear();
    state.batchOptions = null;
    const done = state.batchDone;
    state.batchDone = null;
    let settled: Promise<void> | undefined;
    const link = state.dispatchChain.then(async () => {
      let headMatches = true;
      try {
        headMatches = (await batchOpts.fetchHeadOid()) === batchOpts.sessionHeadOid;
      } catch {
        // Unverifiable (gh offline/rate-limited): push anyway
      }
      if (headMatches) {
        settled = pushViewedChanges(key, pullRequestId, batch, batchOpts.push);
      } else {
        state.failed.clear();
        for (const pState of state.paths.values()) pState.confirmed = undefined;
        state.staleEpoch += 1;
      }
    });
    state.dispatchChain = link;
    await link;
    if (settled) await settled;
    done?.resolve();
  };

  const queueViewedChanges = (
    key: string,
    pullRequestId: string,
    changes: ViewedChange[],
    opts: QueueViewedOptions,
  ): Promise<void> => {
    const state = stateFor(key);
    if (state.batchOptions && state.batchOptions.sessionHeadOid !== opts.sessionHeadOid) {
      if (state.batchTimer) clearTimeout(state.batchTimer);
      void dispatchBatch(state, key, pullRequestId, state.batchOptions);
    }
    for (const { path, reviewed } of changes) {
      if (opts.skipIfAlreadyPushed && reviewed) {
        const pathState = state.paths.get(path);
        if (
          pathState &&
          pathState.confirmed === true &&
          !state.pending.has(path) &&
          !state.failed.has(path)
        ) {
          continue;
        }
      }
      state.buffered.set(path, reviewed);
    }
    state.batchOptions = opts;
    if (!state.batchDone) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      state.batchDone = { promise, resolve };
    }
    if (state.batchTimer) clearTimeout(state.batchTimer);
    state.batchTimer = setTimeout(() => {
      void dispatchBatch(state, key, pullRequestId, opts);
    }, opts.debounceMs ?? defaultDebounceMs());
    return state.batchDone.promise;
  };

  const syncStatus = (key: string): SyncStatusPayload => {
    const state = statesByKey.get(key);
    return state
      ? {
          pending: [...new Set([...state.pending, ...state.buffered.keys()])],
          failed: [...state.failed.keys()],
          staleSkipped: isStale(state),
          staleEpoch: state.staleEpoch,
        }
      : { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 };
  };

  const needsReconcile = (key: string): boolean => {
    const state = statesByKey.get(key);
    return state ? isStale(state) : false;
  };

  const hasPendingUnmark = (key: string, path: string): boolean => {
    const state = statesByKey.get(key);
    if (!state) return false;
    if (state.buffered.get(path) === false) return true;
    if (state.failed.get(path) === false) return true;
    if (state.pending.has(path) && state.paths.get(path)?.latest === false) return true;
    return false;
  };

  const reconcileAfterRefresh = async (
    key: string,
    reconcile: () => Promise<void>,
  ): Promise<void> => {
    const state = statesByKey.get(key);
    if (!state || !isStale(state) || state.reconciling) return;
    const epoch = state.staleEpoch;
    state.reconciling = true;
    try {
      await reconcile();
      state.reconciledEpoch = Math.max(state.reconciledEpoch, epoch);
    } catch {
      // Everything stays owed
    } finally {
      state.reconciling = false;
    }
  };

  const stop = (): void => {
    for (const state of statesByKey.values()) {
      if (state.batchTimer) clearTimeout(state.batchTimer);
      state.batchDone?.resolve();
    }
    statesByKey.clear();
    activePushes = 0;
    pushWaiters.length = 0;
  };

  const recordConfirmed = (key: string, path: string, viewed: boolean): void => {
    const state = stateFor(key);
    const pathState = state.paths.get(path);
    if (pathState) {
      pathState.confirmed = viewed;
    } else {
      state.paths.set(path, {
        generation: 0,
        latest: viewed,
        settled: Promise.resolve(),
        confirmed: viewed,
      });
    }
  };

  return {
    syncStatus,
    pushViewedChanges,
    queueViewedChanges,
    needsReconcile,
    hasPendingUnmark,
    reconcileAfterRefresh,
    stop,
    recordConfirmed,
    resetForTests: stop,
  };
};

export type ViewedSync = ReturnType<typeof createViewedSync>;

export const defaultViewedSync = createViewedSync();

export const syncStatus = (key: string): SyncStatusPayload => defaultViewedSync.syncStatus(key);

export const pushViewedChanges = (
  key: string,
  pullRequestId: string,
  changes: ViewedChange[],
  push?: ViewedPusher,
): Promise<void> => defaultViewedSync.pushViewedChanges(key, pullRequestId, changes, push);

export const queueViewedChanges = (
  key: string,
  pullRequestId: string,
  changes: ViewedChange[],
  options: QueueViewedOptions,
): Promise<void> => defaultViewedSync.queueViewedChanges(key, pullRequestId, changes, options);

export const needsReconcile = (key: string): boolean => defaultViewedSync.needsReconcile(key);

export const hasPendingUnmark = (key: string, path: string): boolean =>
  defaultViewedSync.hasPendingUnmark(key, path);

export const reconcileAfterRefresh = (key: string, reconcile: () => Promise<void>): Promise<void> =>
  defaultViewedSync.reconcileAfterRefresh(key, reconcile);

export const stop = (): void => defaultViewedSync.stop();

export const recordConfirmed = (key: string, path: string, viewed: boolean): void =>
  defaultViewedSync.recordConfirmed(key, path, viewed);

export const resetForTests = stop;
