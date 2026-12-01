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

import type { GitHub } from "./github.ts";
import type { SyncStatusPayload } from "@purr/api-types";
import { registerAccountScoped, type DisposerScope } from "./cache.ts";
import {
  AccountChangedError,
  isSamePrincipal,
  type Account,
  type Principal,
} from "./account/account.ts";
import { withWriteLease } from "./writeLease.ts";

/** One file's desired Viewed state, pushed because its head-status flipped. */
export interface ViewedChange {
  path: string;
  reviewed: boolean;
  principal?: Principal | null;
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
  /** Principal known when this intent was queued (null if unverified/no identity known). */
  principal: Principal | null;
}

interface PrSyncState {
  /** Per-path chains, keyed by path. Never pruned (see the module-level note below). */
  paths: Map<string, PathState>;
  /** Paths with a queued-or-in-flight intent — i.e. any live chain, per the sync-status contract. */
  pending: Set<string>;
  /** path -> desired reviewed state, for paths whose last (non-superseded) push attempt failed. */
  failed: Map<string, boolean>;
  /** path -> desired reviewed state and intent owner, debounce-buffered but not yet dispatched (still "pending"). */
  buffered: Map<string, { reviewed: boolean; principal: Principal | null }>;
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
  batchDone: { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } | null;
  /** In-flight batchDone currently being dispatched. */
  inFlightDone: {
    promise: Promise<void>;
    resolve: () => void;
    reject: (err: Error) => void;
  } | null;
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
  /**
   * Set when a direct switch to another signed-in identity dropped this PR's pushes (spec
   * §5: "Choose another" drops the deferred pushes): the identity the next refresh's
   * `syncViewed` is owed to. Unlike a stale skip, the PR did not change upstream, so it is
   * not reported as one.
   */
  owedTo: Principal | null;
  /** Set by `forget`: the PR's chains stop at their next turn instead of pushing again. */
  forgotten: boolean;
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
  github?: GitHub;
  account?: Account;
  scope?: DisposerScope;
}

const isStale = (state: PrSyncState): boolean => state.staleEpoch > state.reconciledEpoch;

/** A post-refresh reconciliation is owed: a stale skip, or pushes an identity switch dropped. */
const owesReconcile = (state: PrSyncState): boolean => isStale(state) || state.owedTo !== null;

/**
 * Whether a switch to the signed-in identity `next` leaves `state` owing it a Viewed sync:
 * it dropped intents queued for a known, different identity, or `next` is already owed one.
 * `stop()` never asks on a sign-out, so whoever signs in later gets no bulk push (spec §5).
 */
const owedOnSwitch = (state: PrSyncState, next: Principal): boolean => {
  if (state.owedTo !== null) return isSamePrincipal(state.owedTo, next);
  const dropped = [
    ...[...state.pending].map((path) => state.paths.get(path)?.principal ?? null),
    ...[...state.buffered.values()].map((item) => item.principal),
  ];
  return dropped.some((owner) => owner !== null && !isSamePrincipal(owner, next));
};

export const createViewedSync = (options: ViewedSyncOptions = {}) => {
  const account = options.account ?? options.github?.account;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: viewed sync state by PR key
  const statesByKey = new Map<string, PrSyncState>();

  const currentOrLastKnownPrincipal = (): Principal | null => {
    if (!account) return null;
    const st = account.state();
    if (st.kind === "signed-in") return st.principal;
    return account.lastKnownPrincipal() ?? null;
  };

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
        inFlightDone: null,
        dispatchChain: Promise.resolve(),
        staleEpoch: 0,
        reconciledEpoch: 0,
        reconciling: false,
        owedTo: null,
        forgotten: false,
      };
      statesByKey.set(key, state);
    }
    return state;
  };

  let slotGen = 0;
  let activePushes = 0;
  const pushWaiters: {
    state: PrSyncState;
    resolve: (gen: number) => void;
    reject: (err: Error) => void;
  }[] = [];

  const acquireSlot = (state: PrSyncState): Promise<number> => {
    if (activePushes < CONCURRENCY) {
      activePushes++;
      return Promise.resolve(slotGen);
    }
    const promise = new Promise<number>((resolve, reject) =>
      pushWaiters.push({ state, resolve, reject }),
    );
    promise.catch(() => {});
    return promise;
  };

  const releaseSlot = (gen: number): void => {
    if (gen !== slotGen) {
      // The push was acquired in a previous generation before stop();
      // do not decrement the current generation's active counter.
      return;
    }
    const next = pushWaiters.shift();
    if (next) next.resolve(slotGen);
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
      if (state.forgotten) return;
      const generation = pathState.generation;
      const intent = pathState.latest;
      const epoch = state.staleEpoch;
      const intentPrincipal = pathState.principal;
      const slot = await acquireSlot(state);
      try {
        if (account && options.github) {
          const ok = await withWriteLease(account, options.github, intentPrincipal, async (gh) => {
            const pusher = push === defaultPusher ? gh.setViewed : push;
            await pusher(pullRequestId, path, intent);
            return true;
          });
          if (!ok) {
            state.pending.delete(path);
            return;
          }
        } else if (account) {
          if (account.state().kind === "unverified") {
            await account.whenWritable();
          }
          if (!account.canWrite()) {
            state.pending.delete(path);
            return;
          }
          const cur = account.state();
          const currentPrincipal = cur.kind === "signed-in" ? cur.principal : null;
          if (intentPrincipal !== null && !isSamePrincipal(intentPrincipal, currentPrincipal)) {
            state.pending.delete(path);
            return;
          }
          await push(pullRequestId, path, intent);
        } else {
          await push(pullRequestId, path, intent);
        }
        if (pathState.generation === generation) {
          state.failed.delete(path);
          pathState.confirmed = intent;
        }
      } catch (err: unknown) {
        if (err instanceof AccountChangedError || (account && !account.canWrite())) {
          state.pending.delete(path);
          return;
        }
        if (pathState.generation === generation && state.staleEpoch === epoch) {
          state.failed.set(path, intent);
        }
      } finally {
        releaseSlot(slot);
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
    principal: Principal | null = currentOrLastKnownPrincipal(),
  ): Promise<void> => {
    const existing = state.paths.get(path);
    if (existing) {
      existing.generation += 1;
      existing.latest = reviewed;
      existing.principal = principal;
      if (state.pending.has(path)) return existing.settled;
    }
    const pathState: PathState = existing ?? {
      generation: 0,
      latest: reviewed,
      settled: Promise.resolve(),
      principal,
    };
    state.paths.set(path, pathState);
    state.pending.add(path);
    state.failed.delete(path);
    pathState.settled = drive(state, pullRequestId, path, pathState, push);
    return pathState.settled;
  };

  const defaultPusher: ViewedPusher | undefined = options.github?.setViewed;

  const pushViewedChanges = async (
    key: string,
    pullRequestId: string,
    changes: ViewedChange[],
    push: ViewedPusher | undefined = defaultPusher,
  ): Promise<void> => {
    if (!push) {
      throw new Error("pushViewedChanges requires a ViewedPusher or configured GitHub client");
    }
    const state = stateFor(key);
    const changedPaths = new Set(changes.map((change) => change.path));
    const waits: Promise<void>[] = [];
    for (const [path, reviewed] of state.failed) {
      if (!changedPaths.has(path)) {
        const principal = state.paths.get(path)?.principal ?? currentOrLastKnownPrincipal();
        waits.push(enqueue(state, pullRequestId, path, reviewed, push, principal));
      }
    }
    for (const { path, reviewed, principal } of changes) {
      waits.push(
        enqueue(
          state,
          pullRequestId,
          path,
          reviewed,
          push,
          principal ?? currentOrLastKnownPrincipal(),
        ),
      );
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
    const batch = [...state.buffered].map(([path, item]) => ({
      path,
      reviewed: item.reviewed,
      principal: item.principal,
    }));
    state.buffered.clear();
    state.batchOptions = null;
    const done = state.batchDone;
    state.batchDone = null;
    state.inFlightDone = done;
    let settled: Promise<void> | undefined;
    const link = state.dispatchChain.then(async () => {
      let headMatches = true;
      try {
        headMatches = (await batchOpts.fetchHeadOid()) === batchOpts.sessionHeadOid;
      } catch {
        // Unverifiable (gh offline/rate-limited): push anyway
      }
      if (state.forgotten) return;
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
    state.inFlightDone = null;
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
    const principal = currentOrLastKnownPrincipal();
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
      state.buffered.set(path, { reviewed, principal });
    }
    state.batchOptions = opts;
    if (!state.batchDone) {
      let resolve!: () => void;
      let reject!: (err: Error) => void;
      const promise = new Promise<void>((r, rj) => {
        resolve = r;
        reject = rj;
      });
      promise.catch(() => {});
      state.batchDone = { promise, resolve, reject };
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
    return state ? owesReconcile(state) : false;
  };

  const hasPendingUnmark = (key: string, path: string): boolean => {
    const state = statesByKey.get(key);
    if (!state) return false;
    if (state.buffered.get(path)?.reviewed === false) return true;
    if (state.failed.get(path) === false) return true;
    if (state.pending.has(path) && state.paths.get(path)?.latest === false) return true;
    return false;
  };

  /** `reconcile` answering `skipped` sent nothing (no writable lease), so everything stays owed. */
  const reconcileAfterRefresh = async (
    key: string,
    reconcile: () => Promise<{ skipped?: boolean } | void>,
  ): Promise<void> => {
    const state = statesByKey.get(key);
    if (!state || !owesReconcile(state) || state.reconciling) return;
    const epoch = state.staleEpoch;
    state.reconciling = true;
    try {
      const result = await reconcile();
      if (!result?.skipped) {
        state.reconciledEpoch = Math.max(state.reconciledEpoch, epoch);
        // Only `stop()` sets it, on a fresh state, so no newer drop can be lost here.
        state.owedTo = null;
      }
    } catch {
      // Everything stays owed
    } finally {
      state.reconciling = false;
    }
  };

  /**
   * Drops every queued and in-flight push (an account change: the old identity's lease can
   * no longer send them). On a direct switch to another identity, a PR whose pushes were
   * dropped owes the next refresh a Viewed sync for that identity; its marks stay in local
   * reading progress (spec §5). Runs twice per change (the scoped reset, then the server's
   * onChange); the second run keeps what the first marked.
   */
  const stop = (): void => {
    slotGen++;
    const st = account?.state();
    const next = st?.kind === "signed-in" ? st.principal : null;
    const owed: string[] = [];
    for (const [key, state] of statesByKey) {
      if (next !== null && owedOnSwitch(state, next)) owed.push(key);
      if (state.batchTimer) {
        clearTimeout(state.batchTimer);
        state.batchTimer = null;
      }
      state.batchDone?.reject(new AccountChangedError("account changed"));
      state.batchDone = null;
      state.inFlightDone?.reject(new AccountChangedError("account changed"));
      state.inFlightDone = null;
    }
    for (const waiter of pushWaiters) {
      waiter.reject(new AccountChangedError("account changed"));
    }
    pushWaiters.length = 0;
    statesByKey.clear();
    activePushes = 0;
    if (next !== null) for (const key of owed) stateFor(key).owedTo = next;
  };

  /**
   * Drops one PR's queued and in-flight pushes (it moved to another identity): their waiters
   * reject with `AccountChangedError`, a push already sent settles, and its chain stops there.
   * Other PRs' pushes are left alone.
   */
  const forget = (key: string): void => {
    const state = statesByKey.get(key);
    if (!state) return;
    statesByKey.delete(key);
    state.forgotten = true;
    if (state.batchTimer) {
      clearTimeout(state.batchTimer);
      state.batchTimer = null;
    }
    state.batchDone?.reject(new AccountChangedError("account changed"));
    state.batchDone = null;
    state.inFlightDone?.reject(new AccountChangedError("account changed"));
    state.inFlightDone = null;
    for (let i = pushWaiters.length - 1; i >= 0; i--) {
      const waiter = pushWaiters[i]!;
      if (waiter.state !== state) continue;
      pushWaiters.splice(i, 1);
      waiter.reject(new AccountChangedError("account changed"));
    }
  };

  const resetForTests = (): void => {
    stop();
    statesByKey.clear();
  };

  if (account && options.scope) {
    registerAccountScoped(account, options.scope, {
      name: "viewedSync",
      reset: stop,
    });
  }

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
        principal: null,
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
    forget,
    recordConfirmed,
    resetForTests,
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

export const reconcileAfterRefresh = (
  key: string,
  reconcile: () => Promise<{ skipped?: boolean } | void>,
): Promise<void> => defaultViewedSync.reconcileAfterRefresh(key, reconcile);

export const stop = (): void => defaultViewedSync.stop();

export const recordConfirmed = (key: string, path: string, viewed: boolean): void =>
  defaultViewedSync.recordConfirmed(key, path, viewed);

export const resetForTests = (): void => defaultViewedSync.resetForTests();
