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
}

interface PrSyncState {
  /** Per-path chains, keyed by path. Never pruned (see the module-level note below). */
  paths: Map<string, PathState>;
  /** Paths with a queued-or-in-flight intent — i.e. any live chain, per the sync-status contract. */
  pending: Set<string>;
  /** path -> desired reviewed state, for paths whose last (non-superseded) push attempt failed. */
  failed: Map<string, boolean>;
}

const statesByKey = new Map<string, PrSyncState>();

const stateFor = (key: string): PrSyncState => {
  let state = statesByKey.get(key);
  if (!state) {
    state = { paths: new Map(), pending: new Set(), failed: new Map() };
    statesByKey.set(key, state);
  }
  return state;
};

/** The `GET .../sync-status` payload: what's in flight or failed, for the failure toast. */
export const syncStatus = (key: string): SyncStatusPayload => {
  const state = statesByKey.get(key);
  return state
    ? { pending: [...state.pending], failed: [...state.failed.keys()] }
    : { pending: [], failed: [] };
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
    await acquireSlot();
    try {
      await push(pullRequestId, path, intent);
      if (pathState.generation === generation) state.failed.delete(path);
    } catch {
      if (pathState.generation === generation) state.failed.set(path, intent);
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
  push: ViewedPusher = github.setViewedAsync,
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

/** Test-only: drops all tracked state, so tests don't leak between PR keys. */
export const resetForTests = (): void => {
  statesByKey.clear();
  activePushes = 0;
  pushWaiters.length = 0;
};
