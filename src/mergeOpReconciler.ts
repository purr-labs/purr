// The per-process merge-operation reconciler (async-merge spec §3.6). With PR #257's
// single-process ownership per PR, the reconciler serves handoff and crash recovery:
// it watches the op directories of the PRs it owns, recovers in-flight ops if an
// earlier owner died, notices clock-only transitions (a submit deadline passing),
// observes pending ops by their GitHub uuid, publishes definitive outcomes as soon as
// known, and refreshes stack layers. Each change reaches this process's own browser
// windows as a `merge-operation` SSE event carrying the full derived op.

import type { MergeLayerOutcome, MergeOperationView } from "@purr/api-types";

import { RepositoryMovedError, type AsyncMergeResponse, type PrTarget } from "./github.ts";
import { terminalSafe } from "./terminalText.ts";
import {
  deriveMergeOp,
  isReadable,
  MergeOpStoreError,
  prKeyOf,
  refOfPrKey,
  type MergeOpFiles,
  type MergeOpObservation,
  type MergeOpStore,
} from "./mergeOps.ts";

export interface MergeOpReconcilerDeps {
  store: MergeOpStore;
  /** The PRs this process currently shows (the poller's watched set). */
  watched: () => { owner: string; repo: string; number: number }[];
  getResult: (target: PrTarget, uuid: string, timeoutMs: number) => Promise<AsyncMergeResponse>;
  refreshLayers: (nodeIds: string[], timeoutMs: number) => Promise<MergeLayerOutcome[]>;
  publish: (view: MergeOperationView) => void;
  now?: () => number;
  /** The poller's own tick, the slowest cadence (async-merge spec §3.6). */
  pollTickMs: number;
  log?: (message: string) => void;
}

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
  const inflight = new Map<string, Promise<void>>();
  const lastEmitted = new Map<string, string>();
  const lastPolledAt = new Map<string, number>();
  const loggedUnreadable = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;

  const findOp = async (prKey: string, opId: string): Promise<MergeOpFiles | undefined> =>
    (await deps.store.list(prKey)).find((op) => op.opId === opId);

  /** How often a pending op of this age is polled. */
  const cadenceFor = (startedAt: string): number => {
    const age = now() - Date.parse(startedAt);
    if (age < FAST_WINDOW_MS) return FAST_CADENCE_MS;
    if (age < SLOW_WINDOW_MS) return SLOW_CADENCE_MS;
    return deps.pollTickMs;
  };

  const observeOnce = async (prKey: string, opId: string, timeoutMs: number): Promise<void> => {
    const files = await findOp(prKey, opId);
    const uuid = files?.submitted?.uuid;
    if (files === undefined || uuid === undefined) return;
    const { owner, repo, number } = refOfPrKey(prKey);
    const observedAt = new Date(now()).toISOString();
    let candidate: MergeOpObservation;
    const entry = files.claim.mergeSet.find((m) => m.number === number);
    if (!entry) {
      candidate = { kind: "error", error: "transport", observedAt };
      lastPolledAt.set(opId, now());
      const latest = files.observations.toSorted(byObservedAt).at(-1);
      if (!sameObservation(latest, candidate)) {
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
      const response = await deps.getResult(target, uuid, timeoutMs);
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
      if (err instanceof RepositoryMovedError) {
        candidate = { kind: "error", error: "not_found", observedAt };
      } else {
        // A timeout or a network failure: observation is unavailable, never a failure.
        candidate = { kind: "error", error: "transport", observedAt };
      }
    }
    lastPolledAt.set(opId, now());
    // Compared with the latest observation of ANY kind, so a pending answer after
    // a transport error is written, and the op stops reading as unavailable.
    const latest = files.observations.toSorted(byObservedAt).at(-1);
    if (!sameObservation(latest, candidate)) {
      await deps.store.writeObservation(prKey, opId, candidate);
    }
  };

  const observe = (prKey: string, opId: string, timeoutMs: number): Promise<void> => {
    const existing = inflight.get(opId);
    if (existing !== undefined) return existing;
    const pending = observeOnce(prKey, opId, timeoutMs).finally(() => inflight.delete(opId));
    inflight.set(opId, pending);
    return pending;
  };

  const enrich = async (prKey: string, opId: string, timeoutMs: number): Promise<void> => {
    const files = await findOp(prKey, opId);
    if (files === undefined || !files.claim.stacked) return;
    const view = deriveMergeOp(files, now());
    // Only a definitive outcome is enriched: layer reads taken while the
    // outcome is unknown must never stick to it.
    if (!DEFINITIVE.has(view.state) || view.layers !== null) return;
    const refreshedAt = new Date(now()).toISOString();
    try {
      const layers = await deps.refreshLayers(
        files.claim.mergeSet.map((layer) => layer.nodeId),
        timeoutMs,
      );
      // Every layer of the merge set or nothing: a layer GitHub no longer shows
      // must not shrink the report into a complete-looking one. Recorded as
      // unavailable, so the next run asks again.
      const answered = new Set(layers.map((layer) => layer.number));
      if (!files.claim.mergeSet.every((layer) => answered.has(layer.number))) {
        await deps.store.writeLayers(prKey, opId, { error: "transport", refreshedAt });
        return;
      }
      await deps.store.writeLayers(prKey, opId, { layers, refreshedAt });
    } catch {
      await deps.store.writeLayers(prKey, opId, { error: "transport", refreshedAt });
    }
  };

  const viewsFor = async (prKey: string): Promise<MergeOperationView[]> => {
    const at = now();
    return (await deps.store.list(prKey))
      .filter((files) => isReadable(files, at))
      .map((files) => deriveMergeOp(files, at));
  };

  const publishChanged = async (prKey: string): Promise<void> => {
    for (const view of await viewsFor(prKey)) {
      if (lastEmitted.get(view.opId) === view.revision) continue;
      lastEmitted.set(view.opId, view.revision);
      deps.publish(view);
    }
  };

  /** One PR's reconciliation; returns the delay its ops want before the next run. */
  const reconcilePr = async (prKey: string): Promise<number> => {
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
    // The definitive fact first, enrichment after (async-merge spec §3.6).
    await publishChanged(prKey);
    for (const op of files) {
      // oxlint-disable-next-line no-await-in-loop -- see above
      if (op.claim.stacked) await enrich(prKey, op.opId, OBSERVE_TIMEOUT_MS);
    }
    await publishChanged(prKey);
    await deps.store.cleanup(prKey, now());
    return delay;
  };

  const runOnce = async (): Promise<number> => {
    let delay = deps.pollTickMs;
    for (const ref of deps.watched()) {
      // oxlint-disable-next-line no-await-in-loop -- a handful of watched PRs; sequential keeps GETs bounded
      delay = Math.min(delay, await reconcilePr(prKeyOf(ref)));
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
    let delay = deps.pollTickMs;
    try {
      delay = await runOnce();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`purr: merge-operation reconcile failed: ${message}`);
    }
    if (running) schedule(delay);
  };

  return {
    start: () => {
      if (running) return;
      running = true;
      // Startup recovery: ops left by an earlier or crashed process are found now.
      void tick();
    },
    stop: () => {
      running = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    runOnce: async () => {
      await runOnce();
    },
    observe,
    enrich,
    viewsFor,
    publishChanged,
  };
};
