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

const isStale = (state: PrSyncState): boolean => state.staleEpoch > state.reconciledEpoch;

/**
 * The `GET .../sync-status` payload: what's in flight or failed, for the
 * failure toast. A debounce-buffered path that hasn't dispatched yet counts
 * as pending — the client's post-toggle check must not read "settled" out of
 * a batch that is merely waiting out its window. `staleEpoch` lets the
 * client toast once per stale episode even when it never observes the
 * cleared window between two episodes.
 */
export const syncStatus = (key: string): SyncStatusPayload => {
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

/**
 * A small global cap on concurrent `gh` invocations across every path and
 * PR — gentle on gh's rate limit for a big bulk mark. Independent of the
 * per-path chaining above, which is about correctness (never two in-flight
 * pushes for the same path), not throughput.
 */
const CONCURRENCY = 3;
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

/**
 * Drives one path's chain: pushes `pathState.latest`, then — only if no
 * newer intent superseded it while it was in flight (`generation` still
 * matches) — records the outcome and, if nothing more is queued, marks the
 * path no longer pending. If a newer intent did arrive, the just-settled
 * push's outcome (success or failure) is discarded entirely, and the loop
 * pushes the newer intent instead — so a stale failure never resurrects a
 * superseded intent, and the last-dispatched push is always the last one
 * GitHub sees.
 */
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
      // The epoch check keeps a push dispatched BEFORE a stale drop from
      // resurrecting its old-head verdict into the retry map by failing
      // AFTER it — the drop cleared `failed` precisely because those
      // verdicts are stale, and the next healthy batch must not re-push one.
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
    // A newer intent arrived mid-flight: loop and push it, discarding this
    // round's outcome (`generation` no longer matches, so nothing above recorded it).
  }
};

/**
 * Queues `reviewed` as `path`'s latest intent and returns a promise that
 * resolves once the chain has driven it to a settled push. If a chain is
 * already live for `path`, this only updates its intent/generation — the
 * live `drive` loop picks up the change once its current push settles.
 */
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

/**
 * Pushes `changes` (paths whose head-level reviewed status just flipped) to
 * GitHub, merged with any paths left over from a previous failed push for
 * this PR — the retry-on-next-change behavior. A path in both sets takes the
 * newer intent from `changes`. Resolves once every enqueued path's chain has
 * settled; never rejects — a failure is recorded (unless later superseded)
 * and tried again on the next call, so callers can fire this off unawaited.
 */
export const pushViewedChanges = async (
  key: string,
  pullRequestId: string,
  changes: ViewedChange[],
  push: ViewedPusher = github.setViewed,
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

/* -------------------------------------------- debounce + stale-head guard
 *
 * purr's LOCAL reviewed state is blob-keyed and inherently stale-safe: the
 * user marks the exact content they saw. The GitHub Viewed push is not —
 * its verdicts were computed against the SESSION's head, and if the PR
 * gained commits upstream since that session was built, pushing would mark
 * a path Viewed whose current content the user never saw. So batches are
 * debounced per PR (rapid j-r-j-r marks coalesce into one batch) and the
 * PR's current head is verified ONCE per batch before dispatch. A moved
 * head drops the whole batch — retrying would push the same stale verdicts
 * — records the PR as stale-skipped, and clears any failed-retry paths (the
 * same stale verdicts). The post-refresh reconciliation below converges
 * GitHub to the truth computed against the new head.
 */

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

const dispatchBatch = async (
  state: PrSyncState,
  key: string,
  pullRequestId: string,
  options: QueueViewedOptions,
): Promise<void> => {
  state.batchTimer = null;
  const batch = [...state.buffered].map(([path, reviewed]) => ({ path, reviewed }));
  state.buffered.clear();
  state.batchOptions = null;
  // Marks arriving from here on start a NEW batch (own window, own verification).
  const done = state.batchDone;
  state.batchDone = null;
  // Assigned inside the chain link, which `await link` below strictly happens-after.
  let settled: Promise<void> | undefined;
  // Verification + enqueue ride the per-PR dispatch chain (see its field
  // comment): the fetch is awaited BETWEEN taking the buffer and enqueueing,
  // and without the chain two batches' fetches could resolve out of order,
  // enqueueing an older intent after the newer one that superseded it.
  const link = state.dispatchChain.then(async () => {
    let headMatches = true;
    try {
      headMatches = (await options.fetchHeadOid()) === options.sessionHeadOid;
    } catch {
      // Unverifiable (gh offline/rate-limited): push anyway — the guard is
      // best-effort on top of the previously-unguarded behavior, and if gh is
      // truly down the pushes themselves fail into the normal failed-retry path.
    }
    if (headMatches) {
      // Enqueues every path synchronously; the settle is awaited later,
      // OUTSIDE the chain — the next batch must wait for this enqueue, not
      // for GitHub.
      settled = pushViewedChanges(key, pullRequestId, batch, options.push);
    } else {
      // The PR moved upstream: every buffered verdict — and every failed-retry
      // verdict, computed against the same session head — is stale. Drop them
      // all rather than retry; the local blob-keyed state stays correct, the
      // refresh badge (poller sees headMoved) tells the user, and the
      // post-refresh reconciliation pushes truth against the new head.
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

/**
 * The server's entry point for implicit Viewed pushes: buffers `changes`
 * into the PR's debounced batch (a newer intent for a path already buffered
 * replaces it) and (re)arms the trailing window. A session rebuild
 * mid-window (`sessionHeadOid` differing from the buffer's) flushes the old
 * buffer first, verified against ITS OWN head — old-session verdicts must
 * never be validated by the new session's head. Resolves once the batch
 * containing these changes has settled — dispatched through
 * `pushViewedChanges` after the head check, or dropped stale. Never rejects.
 */
export const queueViewedChanges = (
  key: string,
  pullRequestId: string,
  changes: ViewedChange[],
  options: QueueViewedOptions,
): Promise<void> => {
  const state = stateFor(key);
  if (state.batchOptions && state.batchOptions.sessionHeadOid !== options.sessionHeadOid) {
    if (state.batchTimer) clearTimeout(state.batchTimer);
    // Takes the buffer and its `batchDone` synchronously, so the code below
    // starts a fresh batch; the flushed batch's dispatch rides the chain
    // ahead of the new one's.
    void dispatchBatch(state, key, pullRequestId, state.batchOptions);
  }
  for (const { path, reviewed } of changes) {
    if (options.skipIfAlreadyPushed && reviewed) {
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
  state.batchOptions = options;
  if (!state.batchDone) {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    state.batchDone = { promise, resolve };
  }
  if (state.batchTimer) clearTimeout(state.batchTimer);
  state.batchTimer = setTimeout(() => {
    void dispatchBatch(state, key, pullRequestId, options);
  }, options.debounceMs ?? defaultDebounceMs());
  return state.batchDone.promise;
};

/** Whether a stale-skip (or a failed/overtaken reconciliation) has left GitHub's Viewed state diverged. */
export const needsReconcile = (key: string): boolean => {
  const state = statesByKey.get(key);
  return state ? isStale(state) : false;
};

/**
 * True when `path` has a buffered, in-flight, or failed unmark intent that
 * has not yet landed on GitHub. Remote "VIEWED" must not resurrect it.
 */
export const hasPendingUnmark = (key: string, path: string): boolean => {
  const state = statesByKey.get(key);
  if (!state) return false;
  if (state.buffered.get(path) === false) return true;
  if (state.failed.get(path) === false) return true;
  if (state.pending.has(path) && state.paths.get(path)?.latest === false) return true;
  return false;
};

/**
 * Runs `reconcile` (the server passes `review.syncViewed` against the
 * just-rebuilt session) if — and only if — this PR owes one: a batch was
 * stale-dropped and no reconciliation has converged GitHub since. Success
 * marks reconciled only up to the epoch observed when the run STARTED — a
 * new stale episode beginning mid-reconcile survives it, owed to the next
 * refresh. Failure keeps everything owed. An in-flight guard keeps a double
 * refresh from double-firing. Never rejects — the refresh route fires this
 * off unawaited.
 */
export const reconcileAfterRefresh = async (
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
    // Everything stays owed: the next refresh runs the reconciliation instead.
  } finally {
    state.reconciling = false;
  }
};

/**
 * Cancels every pending debounced batch and drops all tracked state. Called when a
 * server closes: a debounce timer that outlives its server fires `gh` calls against
 * whatever environment the next server installed, which is both wrong and, in tests,
 * a cross-test flake.
 */
export const stop = (): void => {
  for (const state of statesByKey.values()) {
    if (state.batchTimer) clearTimeout(state.batchTimer);
    state.batchDone?.resolve();
  }
  statesByKey.clear();
  activePushes = 0;
  pushWaiters.length = 0;
};

/**
 * Records that a direct push to GitHub successfully set `path` to `viewed`.
 * `syncViewed` writes GitHub directly (outside the push queue) and records
 * the confirmed state here; this bypass is deliberate and existing behaviour.
 */
export const recordConfirmed = (key: string, path: string, viewed: boolean): void => {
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

/** Test-only alias for {@link stop}, so tests don't leak between PR keys. */
export const resetForTests = stop;
