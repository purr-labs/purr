import type { PrActivityEvent } from "@purr/api-types";
import { AccountChangedError } from "../account/account.ts";
import type { CurrencyCheck } from "../cache.ts";
import type { PrRef } from "../sessions.ts";
import type { ObservationStore } from "./store.ts";
import {
  DEFAULT_QUEUE_BATCH_TIMEOUT_MS,
  queueIdentity,
  queueSummary,
  type CurrencyOf,
  type QueueObservation,
  type TrackedPr,
} from "./types.ts";
import { legacyKey } from "../providers/github/prKeys.ts";

export interface QueueObserverDeps {
  fetchQueueStatus?: (
    refs: PrRef[],
    signal?: AbortSignal,
  ) => Promise<Map<string, QueueObservation>>;
  queueBatchTimeoutMs?: number;
  queueExists?: (ref: PrRef, branch: string) => Promise<boolean>;
  log: (message: string) => void;
  /** A PR's own currency: each PR's observation in a batch is applied only while it checks. */
  currencyOf: CurrencyOf;
  /** The base-only currency: a full reset or stop, never one PR's or one account's change. */
  baseCurrency: () => CurrencyCheck;
  now: () => number;
  /** `ref` is skipped this tick: no account serves it, or that account is signed out. */
  skips: (ref: PrRef) => boolean;
  watchedStates: () => TrackedPr[];
  store: ObservationStore;
  getTracked: (key: string) => TrackedPr | undefined;
}

export interface QueueObserver {
  recordQueueTarget: (ref: PrRef, branch: string, exists: boolean) => void;
  queueTarget: (ref: PrRef) => boolean | null;
  triggerPromptQueue: () => void;
  triggerQueueTargetLookup: (state: TrackedPr, target: string) => void;
  queueTick: () => Promise<void>;
  /** The PRs (by ref key) of the queue batch and target lookups in flight. */
  inFlight: () => string[];
  start: (intervalMs: number) => void;
  stop: () => void;
  reset: () => void;
}

export const createQueueObserver = (deps: QueueObserverDeps): QueueObserver => {
  const now = deps.now;
  const queueBatchTimeoutMs = deps.queueBatchTimeoutMs ?? DEFAULT_QUEUE_BATCH_TIMEOUT_MS;
  const store = deps.store;

  let queueTimer: ReturnType<typeof setInterval> | null = null;
  let queueBatchStartedAt: number | null = null;
  let queueBatchGeneration = 0;
  let queueBatchErrored = false;
  let queueBatchAbort: AbortController | null = null;
  let queueBatchKeys: readonly string[] = [];
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 in-flight queue lookups
  const inFlightQueueLookups = new Map<string, object>();
  let promptQueuePending = false;
  let promptQueueFollowup = false;

  const recordQueueTarget = (ref: PrRef, branch: string, exists: boolean): void => {
    const key = legacyKey(ref);
    const state = deps.getTracked(key);
    if (!state) return;
    if (state.queueTargetFor === branch && state.queueTarget === exists) return;
    state.queueTargetFor = branch;
    state.queueTarget = exists;
  };

  const queueTarget = (ref: PrRef): boolean | null =>
    deps.getTracked(legacyKey(ref))?.queueTarget ?? null;

  const triggerQueueTargetLookup = (state: TrackedPr, target: string): void => {
    if (deps.queueExists === undefined || deps.skips(state.ref)) return;
    if (state.queueTargetFor === target) return;
    const key = legacyKey(state.ref);
    if (inFlightQueueLookups.has(key)) return;
    const flight = {};
    inFlightQueueLookups.set(key, flight);
    const currency = deps.currencyOf(state.ref);
    void (async () => {
      try {
        const exists = await deps.queueExists!(state.ref, target);
        if (currency.check()) {
          recordQueueTarget(state.ref, target, exists);
        }
      } catch {
        // Left unread: later batches ask again when target still differs
      } finally {
        if (inFlightQueueLookups.get(key) === flight) {
          inFlightQueueLookups.delete(key);
        }
      }
    })();
  };

  const applyQueueObservation = async (
    currency: CurrencyCheck,
    state: TrackedPr,
    observed: QueueObservation,
  ): Promise<void> => {
    if (!currency.check()) return;
    const previous = state.queue;
    const effectiveTarget = observed.stackBaseRefName ?? observed.baseRefName;
    if (effectiveTarget !== state.queueTargetFor) {
      triggerQueueTargetLookup(state, effectiveTarget);
    }
    const ownChange = state.mutating > 0 || state.mutationsBegun !== state.queueMutationsSeen;
    state.queueMutationsSeen = state.mutationsBegun;
    let queueEvents: PrActivityEvent[] = [];
    if (previous !== null && !ownChange) {
      const from = queueSummary(previous);
      const to = queueSummary(observed);
      if (queueIdentity(previous) !== queueIdentity(observed)) {
        const timestamp = now();
        queueEvents = [{ type: "queue", at: new Date(timestamp).toISOString(), from, to }];
      }
    }
    store.commitQueue(currency, legacyKey(state.ref), queueEvents, observed);
  };

  const triggerPromptQueue = (): void => {
    if (deps.fetchQueueStatus === undefined) return;
    if (queueBatchStartedAt !== null) {
      promptQueueFollowup = true;
      return;
    }
    if (promptQueuePending) return;
    promptQueuePending = true;
    queueMicrotask(() => {
      promptQueuePending = false;
      void queueTick();
    });
  };

  const queueTick = async (): Promise<void> => {
    if (deps.fetchQueueStatus === undefined) return;
    // A PR whose own identity is signed out is left out; another identity's state never is.
    const states = deps.watchedStates().filter((state) => !deps.skips(state.ref));
    if (states.length === 0) return;
    if (queueBatchStartedAt !== null) {
      if (Date.now() - queueBatchStartedAt < queueBatchTimeoutMs) return;
      deps.log("purr: merge-queue status read timed out; reading again");
      queueBatchAbort?.abort();
    }
    const snapshots = new Map<TrackedPr, { busyAtStart: boolean; begunAtStart: number }>();
    for (const state of states) {
      snapshots.set(state, {
        busyAtStart: state.mutating > 0,
        begunAtStart: state.mutationsBegun,
      });
    }
    // Each PR's observation is gated by its own currency: a reset of one PR or of one identity
    // drops only those PRs' answers, and the rest of the batch is applied.
    const currencies = new Map(states.map((state) => [state, deps.currencyOf(state.ref)]));
    const batchCurrency = deps.baseCurrency();
    const generation = ++queueBatchGeneration;
    queueBatchStartedAt = Date.now();
    queueBatchKeys = states.map((state) => legacyKey(state.ref));
    const abort = new AbortController();
    queueBatchAbort = abort;
    try {
      const answers = await deps.fetchQueueStatus(
        states.map((state) => state.ref),
        abort.signal,
      );
      if (generation !== queueBatchGeneration || !batchCurrency.check()) return;
      await Promise.all(
        states.map(async (state) => {
          const snapshot = snapshots.get(state);
          const overlapped =
            snapshot !== undefined &&
            (snapshot.busyAtStart ||
              state.mutating > 0 ||
              state.mutationsBegun !== snapshot.begunAtStart);
          if (overlapped) return;
          const observed = answers.get(legacyKey(state.ref));
          const currency = currencies.get(state);
          if (observed !== undefined && currency !== undefined) {
            await applyQueueObservation(currency, state, observed);
          }
        }),
      );
      queueBatchErrored = false;
    } catch (error) {
      // A serving identity that changed mid-read (its fence) is dropped, not a failure.
      if (
        generation === queueBatchGeneration &&
        batchCurrency.check() &&
        !(error instanceof AccountChangedError)
      ) {
        if (!queueBatchErrored) {
          queueBatchErrored = true;
          const message = error instanceof Error ? error.message : String(error);
          deps.log(`purr: merge-queue status failed: ${message}`);
        }
      }
    } finally {
      if (generation === queueBatchGeneration) {
        queueBatchStartedAt = null;
        queueBatchKeys = [];
        if (promptQueueFollowup) {
          promptQueueFollowup = false;
          triggerPromptQueue();
        }
      }
    }
  };

  return {
    recordQueueTarget,
    queueTarget,
    triggerPromptQueue,
    triggerQueueTargetLookup,
    queueTick,
    inFlight: () => [...queueBatchKeys, ...inFlightQueueLookups.keys()],
    start: (intervalMs: number) => {
      if (queueTimer === null && deps.fetchQueueStatus !== undefined) {
        queueTimer = setInterval(() => {
          void queueTick();
        }, intervalMs);
      }
    },
    stop: () => {
      if (queueTimer !== null) {
        clearInterval(queueTimer);
        queueTimer = null;
      }
      queueBatchGeneration++;
      queueBatchStartedAt = null;
      queueBatchKeys = [];
      promptQueuePending = false;
      promptQueueFollowup = false;
      queueBatchAbort?.abort();
      queueBatchAbort = null;
      inFlightQueueLookups.clear();
    },
    reset: () => {
      queueBatchGeneration++;
      queueBatchStartedAt = null;
      queueBatchKeys = [];
      queueBatchAbort?.abort();
      queueBatchAbort = null;
      promptQueuePending = false;
      promptQueueFollowup = false;
      inFlightQueueLookups.clear();
    },
  };
};
