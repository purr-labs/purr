// The per-process merge-operation reconciler (async-merge spec §3.6). With PR #257's
// single-process ownership per PR, the reconciler serves handoff and crash recovery:
// it watches the op directories of the PRs it owns, recovers in-flight ops if an
// earlier owner died, notices clock-only transitions (a submit deadline passing),
// observes pending ops by their GitHub uuid, publishes definitive outcomes as soon as
// known, and refreshes stack layers. Each change reaches this process's own browser
// windows as a `merge-operation` SSE event carrying the full derived op.

import type { MergeLayerOutcome, MergeOperationView } from "@purr/api-types";

import { AccountChangedError } from "./account/account.ts";
import { RepositoryMovedError, type AsyncMergeResponse, type PrTarget } from "./github.ts";
import { terminalSafe } from "./terminalText.ts";
import { locator } from "./providers/github/prKeys.ts";
import {
  captureCurrency,
  registerAccountScoped,
  type CacheAccount,
  type CurrencyCheck,
  type DisposerScope,
} from "./cache.ts";
import {
  deriveMergeOp,
  isReadable,
  MergeOpStoreError,
  refOfPrKey,
  type MergeOpFiles,
  type MergeOpObservation,
  type MergeOpStore,
  type MergeStarter,
} from "./mergeOps.ts";
import { legacyKeyAsGiven } from "./providers/github/prKeys.ts";

export interface MergeOpReconcilerDeps {
  store: MergeOpStore;
  /** The PRs this process currently shows (the poller's watched set). */
  watched: () => { owner: string; repo: string; number: number }[];
  /**
   * Reads one merge's result: as `startedBy` while that identity is stored, else as the
   * identity `prKey`'s PR is bound to (a merge from an older build names no starter).
   */
  getResult: (
    prKey: string,
    target: PrTarget,
    uuid: string,
    timeoutMs: number,
    startedBy?: MergeStarter,
  ) => Promise<MergeResultRead>;
  /** Reads a merge set's layers, as `getResult` chooses its identity. */
  refreshLayers: (
    prKey: string,
    nodeIds: string[],
    timeoutMs: number,
    startedBy?: MergeStarter,
  ) => Promise<MergeLayerOutcome[]>;
  publish: (view: MergeOperationView) => void;
  /** The served host, as `HostProfile.host`: every view's `locator` names a PR on it. */
  host: string;
  account: CacheAccount;
  scope: DisposerScope;
  now?: () => number;
  /** The poller's own tick, the slowest cadence (async-merge spec §3.6). */
  pollTickMs: number;
  log?: (message: string) => void;
}

/**
 * One merge's result as read. `notByStarter`: another identity read it while the merge's
 * starter is still stored (its context is not live and signed in now), so a not-found says
 * only that this identity cannot see the merge.
 */
export type MergeResultRead = AsyncMergeResponse & { notByStarter?: boolean };

export interface MergeOpReconciler {
  start: () => void;
  stop: () => void;
  runOnce: () => Promise<void>;
  /** One observation GET for one op, single-flighted per op. */
  observe: (prKey: string, opId: string, timeoutMs: number) => Promise<void>;
  /** One layer refresh for one definitive stacked op lacking layers. */
  enrich: (prKey: string, opId: string, timeoutMs: number) => Promise<void>;
  /** Readable ops for a PR; throws MergeOpStoreError. */
  viewsFor: (prKey: string) => Promise<MergeOperationView[]>;
  /** Re-derive one PR's ops and publish those whose revision changed. */
  publishChanged: (prKey: string) => Promise<void>;
}

/** The GET timeout a background observation gets (async-merge spec §3.6). */
const OBSERVE_TIMEOUT_MS = 10_000;
/** The first 90 s of a pending op are polled every second… */
const FAST_WINDOW_MS = 90_000;
const FAST_CADENCE_MS = 1000;
/** …then every 15 s for ten minutes, then on each poller tick. */
const SLOW_WINDOW_MS = 10 * 60 * 1000;
const SLOW_CADENCE_MS = 15_000;

// oxlint-disable-next-line purr/no-adhoc-state -- constant: definitive merge op states
const DEFINITIVE: ReadonlySet<string> = new Set(["merged", "enqueued", "failed"]);

const byObservedAt = (a: MergeOpObservation, b: MergeOpObservation): number =>
  Date.parse(a.observedAt) - Date.parse(b.observedAt);

const sameObservation = (a: MergeOpObservation | undefined, b: MergeOpObservation): boolean => {
  if (a === undefined || a.kind !== b.kind) return false;
  if (a.kind === "error" && b.kind === "error") return a.error === b.error;
  if (a.kind === "status" && b.kind === "status") {
    return a.status === b.status && a.details.sha === b.details.sha;
  }
  return false;
};

export const createMergeOpReconciler = (deps: MergeOpReconcilerDeps): MergeOpReconciler => {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.error(terminalSafe(message)));
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight merge op reconciliations
  const inflight = new Map<string, Promise<void>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: last emitted merge op states
  const lastEmitted = new Map<string, string>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: last polled timestamps for merge ops
  const lastPolledAt = new Map<string, number>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: logged unreadable merge ops set
  const loggedUnreadable = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let resetEpoch = 0;
  let disposed = false;

  const controller = {
    get resetEpoch() {
      return resetEpoch;
    },
    isDisposed() {
      return disposed;
    },
  };

  const unregisterScoped = registerAccountScoped(deps.account, deps.scope, {
    name: "mergeOps",
    reset(_accountGeneration) {
      resetEpoch += 1;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      inflight.clear();
      lastEmitted.clear();
      lastPolledAt.clear();
      if (running) {
        schedule(0);
      }
    },
  });

  const findOp = async (prKey: string, opId: string): Promise<MergeOpFiles | undefined> =>
    (await deps.store.list(prKey)).find((op) => op.opId === opId);

  /** How often a pending op of this age is polled. */
  const cadenceFor = (startedAt: string): number => {
    const age = now() - Date.parse(startedAt);
    if (age < FAST_WINDOW_MS) return FAST_CADENCE_MS;
    if (age < SLOW_WINDOW_MS) return SLOW_CADENCE_MS;
    return deps.pollTickMs;
  };

  const observeOnce = async (
    prKey: string,
    opId: string,
    timeoutMs: number,
    currency: CurrencyCheck,
  ): Promise<void> => {
    const files = await findOp(prKey, opId);
    const uuid = files?.submitted?.uuid;
    if (files === undefined || uuid === undefined || !currency.check()) return;
    const { owner, repo, number } = refOfPrKey(prKey);
    const observedAt = new Date(now()).toISOString();
    let candidate: MergeOpObservation;
    const entry = files.claim.mergeSet.find((m) => m.number === number);
    if (!entry) {
      candidate = { kind: "error", error: "transport", observedAt };
      lastPolledAt.set(opId, now());
      const latest = files.observations.toSorted(byObservedAt).at(-1);
      if (!sameObservation(latest, candidate) && currency.check()) {
        await deps.store.writeObservation(prKey, opId, candidate);
      }
      return;
    }
    const target: PrTarget = {
      repo: `${owner}/${repo}`,
      number,
      pullRequestId: entry.nodeId,
    };
    try {
      const response = await deps.getResult(prKey, target, uuid, timeoutMs, files.claim.startedBy);
      if (response.httpStatus === 404 && response.notByStarter === true) {
        // Pending, never lost, until the starter reads it or is removed.
        if (currency.check()) lastPolledAt.set(opId, now());
        return;
      }
      if (response.httpStatus === 404) {
        candidate = { kind: "error", error: "not_found", observedAt };
      } else if (response.status === null) {
        // GitHub answered, but not with the async envelope: nothing learned.
        candidate = { kind: "error", error: "transport", observedAt };
      } else {
        candidate = {
          kind: "status",
          status: response.status,
          details: {
            ...(response.message !== undefined && { message: response.message }),
            ...(response.sha !== undefined && { sha: response.sha }),
          },
          observedAt,
        };
      }
    } catch (err) {
      // The reading identity changed mid-read (its fence): nothing was observed, and the
      // next run asks again. Not a transport failure.
      if (err instanceof AccountChangedError) return;
      if (err instanceof RepositoryMovedError) {
        candidate = { kind: "error", error: "not_found", observedAt };
      } else {
        // A timeout or a network failure: observation is unavailable, never a failure.
        candidate = { kind: "error", error: "transport", observedAt };
      }
    }
    if (!currency.check()) return;
    lastPolledAt.set(opId, now());
    // Compared with the latest observation of ANY kind, so a pending answer after
    // a transport error is written, and the op stops reading as unavailable.
    const latest = files.observations.toSorted(byObservedAt).at(-1);
    if (!sameObservation(latest, candidate) && currency.check()) {
      await deps.store.writeObservation(prKey, opId, candidate);
    }
  };

  const observe = (prKey: string, opId: string, timeoutMs: number): Promise<void> => {
    const existing = inflight.get(opId);
    if (existing !== undefined) return existing;
    const currency = captureCurrency(controller, deps.account);
    const pending = observeOnce(prKey, opId, timeoutMs, currency).finally(() => {
      if (inflight.get(opId) === pending) {
        inflight.delete(opId);
      }
    });
    inflight.set(opId, pending);
    return pending;
  };

  const enrich = async (
    prKey: string,
    opId: string,
    timeoutMs: number,
    currency = captureCurrency(controller, deps.account),
  ): Promise<void> => {
    if (!currency.check()) return;
    const files = await findOp(prKey, opId);
    if (files === undefined || !files.claim.stacked || !currency.check()) return;
    const view = deriveMergeOp(files, now());
    // Only a definitive outcome is enriched: layer reads taken while the
    // outcome is unknown must never stick to it.
    if (!DEFINITIVE.has(view.state) || view.layers !== null) return;
    const refreshedAt = new Date(now()).toISOString();
    try {
      const layers = await deps.refreshLayers(
        prKey,
        files.claim.mergeSet.map((layer) => layer.nodeId),
        timeoutMs,
        files.claim.startedBy,
      );
      if (!currency.check()) return;
      // Every layer of the merge set or nothing: a layer GitHub no longer shows
      // must not shrink the report into a complete-looking one. Recorded as
      // unavailable, so the next run asks again.
      const answered = new Set(layers.map((layer) => layer.number));
      if (!files.claim.mergeSet.every((layer) => answered.has(layer.number))) {
        await deps.store.writeLayers(prKey, opId, { error: "transport", refreshedAt });
        return;
      }
      await deps.store.writeLayers(prKey, opId, { layers, refreshedAt });
    } catch (error) {
      if (!currency.check() || error instanceof AccountChangedError) return;
      await deps.store.writeLayers(prKey, opId, { error: "transport", refreshedAt });
    }
  };

  const viewsFor = async (prKey: string): Promise<MergeOperationView[]> => {
    const at = now();
    return (await deps.store.list(prKey))
      .filter((files) => isReadable(files, at))
      .map((files) => {
        const view = deriveMergeOp(files, at);
        // Left out for a PR no locator can name (`locator` answers undefined).
        const located = locator(deps.host, refOfPrKey(files.prKey));
        return located === undefined ? view : { ...view, locator: located };
      });
  };

  const publishChanged = async (
    prKey: string,
    currency = captureCurrency(controller, deps.account),
  ): Promise<void> => {
    for (const view of await viewsFor(prKey)) {
      if (!currency.check()) return;
      if (lastEmitted.get(view.opId) === view.revision) continue;
      lastEmitted.set(view.opId, view.revision);
      deps.publish(view);
    }
  };

  /** One PR's reconciliation; returns the delay its ops want before the next run. */
  const reconcilePr = async (
    prKey: string,
    currency = captureCurrency(controller, deps.account),
  ): Promise<number> => {
    let files: MergeOpFiles[];
    try {
      files = await deps.store.list(prKey);
    } catch (error) {
      if (!(error instanceof MergeOpStoreError)) throw error;
      if (!loggedUnreadable.has(prKey)) {
        loggedUnreadable.add(prKey);
        log(`purr: merge records for ${prKey} are unreadable: ${error.message}`);
      }
      return deps.pollTickMs;
    }
    if (!currency.check()) return deps.pollTickMs;
    loggedUnreadable.delete(prKey);
    let delay = deps.pollTickMs;
    for (const op of files) {
      const view = deriveMergeOp(op, now());
      if (view.state === "submitting") delay = Math.min(delay, FAST_CADENCE_MS);
      if (view.state !== "pending") continue;
      const cadence = cadenceFor(view.startedAt);
      delay = Math.min(delay, cadence);
      if (now() - (lastPolledAt.get(op.opId) ?? Number.NEGATIVE_INFINITY) >= cadence) {
        // oxlint-disable-next-line no-await-in-loop -- one PR's ops are few; sequential keeps GETs bounded
        await observe(prKey, op.opId, OBSERVE_TIMEOUT_MS);
      }
    }
    if (!currency.check()) return delay;
    // The definitive fact first, enrichment after (async-merge spec §3.6).
    await publishChanged(prKey, currency);
    for (const op of files) {
      // oxlint-disable-next-line no-await-in-loop -- see above
      if (op.claim.stacked) await enrich(prKey, op.opId, OBSERVE_TIMEOUT_MS, currency);
    }
    if (!currency.check()) return delay;
    await publishChanged(prKey, currency);
    await deps.store.cleanup(prKey, now());
    return delay;
  };

  const runOnce = async (currency = captureCurrency(controller, deps.account)): Promise<number> => {
    let delay = deps.pollTickMs;
    for (const ref of deps.watched()) {
      if (!currency.check()) return delay;
      // oxlint-disable-next-line no-await-in-loop -- a handful of watched PRs; sequential keeps GETs bounded
      delay = Math.min(delay, await reconcilePr(legacyKeyAsGiven(ref), currency));
    }
    return delay;
  };

  const schedule = (delay: number): void => {
    timer = setTimeout(() => {
      void tick();
    }, delay);
    timer.unref?.();
  };

  const tick = async (): Promise<void> => {
    if (!running) return;
    const tickCurrency = captureCurrency(controller, deps.account);
    let delay = deps.pollTickMs;
    try {
      delay = await runOnce(tickCurrency);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`purr: merge-operation reconcile failed: ${message}`);
    }
    if (running && tickCurrency.check()) schedule(delay);
  };

  const stop = (): void => {
    disposed = true;
    running = false;
    resetEpoch += 1;
    unregisterScoped();
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  deps.scope.add(stop);

  return {
    start: () => {
      if (running) return;
      running = true;
      // Startup recovery: ops left by an earlier or crashed process are found now.
      void tick();
    },
    stop,
    runOnce: async () => {
      await runOnce();
    },
    observe,
    enrich: (prKey, opId, timeoutMs) => enrich(prKey, opId, timeoutMs),
    viewsFor,
    publishChanged: (prKey) => publishChanged(prKey),
  };
};
