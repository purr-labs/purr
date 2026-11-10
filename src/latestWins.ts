import { AccountChangedError, type Account } from "./account/account.ts";
import {
  captureCurrency,
  DisposedError,
  registerAccountScoped,
  type Cache,
  type Classified,
  type CurrencyCheck,
  type DisposerScope,
} from "./cache.ts";

/**
 * The one parked latest-wins slot per scope. `waiters` is a LIST because two
 * requests for the same query must share one eventual answer instead of
 * displacing each other — and because a displacement has to resolve every
 * waiter it actually owns, and only those.
 */
interface ParkedSlot<V> {
  cacheKey: string;
  run: () => Promise<Classified<V>>;
  waiters: ((outcome: V) => void)[];
  rejecters: ((err: unknown) => void)[];
}

/**
 * A non-displacing step (dashboard first-page or load-more `after` fetch)
 * queued in arrival order on the same per-scope lane so a 403 on an earlier
 * call closes `GitHubBudget` before the next step starts.
 */
interface SerialSlot<V> {
  cacheKey: string | null;
  run: () => Promise<V>;
  waiters: ((outcome: V) => void)[];
  rejecters: ((err: unknown) => void)[];
}

type QueueStep<V> =
  | { kind: "displacing"; slot: ParkedSlot<V> }
  | { kind: "serial"; slot: SerialSlot<V> };

interface ScopeQueue<V> {
  busy: boolean;
  runningKey: string | null;
  runningPromise: Promise<V> | null;
  pendingDisplacing: ParkedSlot<V> | null;
  steps: QueueStep<V>[];
}

export interface LatestWinsDeps<V> {
  name: string;
  account: Account;
  scope: DisposerScope;
  cache: Cache<string, V>;
  superseded: V;
}

export interface LatestWinsCoalescer<V> {
  (
    scopeKey: string,
    cacheKey: string,
    run: () => Promise<Classified<V>>,
    signal?: AbortSignal,
  ): Promise<V>;
  /**
   * Runs a non-displacing task (e.g. a dashboard first-page or load-more call)
   * on the SAME per-scope serial queue in arrival order. Never displaced by or
   * displacing a latest-wins `q` slot; identical `cacheKey`s share the running
   * or queued slot.
   */
  serial(scopeKey: string, cacheKey: string | null, run: () => Promise<V>): Promise<V>;
}

/**
 * Per-`scopeKey` serial gate and latest-wins coalescer (AGENTS.md §7):
 * `GitHubBudget` only learns about a 403 after the call that earned it returns
 * and marks the bucket exhausted. Running calls for a scope one at a time in
 * arrival order ensures a 403 on a first-page fetch closes the gate before a
 * queued `q` search starts (and vice versa), while `q` searches still coalesce
 * latest-wins so abandoned keystrokes never reach GitHub.
 */
export const createLatestWins = <V>({
  name,
  account,
  scope: disposerScope,
  cache,
  superseded,
}: LatestWinsDeps<V>): LatestWinsCoalescer<V> => {
  let resetEpoch = 0;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: latest-wins scope request queues
  let queues = new Map<string, ScopeQueue<V>>();
  let disposed = false;

  const controller = {
    get resetEpoch() {
      return resetEpoch;
    },
    isDisposed() {
      return disposed;
    },
  };

  const abandonQueues = (err: Error): void => {
    resetEpoch += 1;
    const oldQueues = queues;
    queues = new Map<string, ScopeQueue<V>>();
    for (const queue of oldQueues.values()) {
      for (const step of queue.steps) {
        for (const reject of step.slot.rejecters) {
          reject(err);
        }
        step.slot.waiters.length = 0;
        step.slot.rejecters.length = 0;
      }
      queue.steps.length = 0;
      queue.pendingDisplacing = null;
    }
  };

  const unregisterScoped = registerAccountScoped(account, disposerScope, {
    name,
    reset(_accountGeneration: number) {
      abandonQueues(new AccountChangedError("search cancelled: account changed"));
    },
  });

  disposerScope.add(() => {
    if (disposed) return;
    disposed = true;
    unregisterScoped();
    abandonQueues(new DisposedError("search disposed"));
  });

  /** Hands every waiter on a displaced/abandoned slot the same non-answer. */
  const supersede = (slot: ParkedSlot<V>): void => {
    for (const waiter of slot.waiters) waiter(superseded);
    slot.waiters.length = 0;
    slot.rejecters.length = 0;
  };

  const getQueue = (scopeKey: string): ScopeQueue<V> => {
    let queue = queues.get(scopeKey);
    if (!queue) {
      queue = {
        busy: false,
        runningKey: null,
        runningPromise: null,
        pendingDisplacing: null,
        steps: [],
      };
      queues.set(scopeKey, queue);
    }
    return queue;
  };

  const drain = (scopeKey: string, queueInstance: ScopeQueue<V>, currency: CurrencyCheck): void => {
    if (!currency.check() || queues.get(scopeKey) !== queueInstance) return;
    while (queueInstance.steps.length > 0) {
      const next = queueInstance.steps.shift()!;
      if (next.kind === "displacing") {
        if (queueInstance.pendingDisplacing === next.slot) {
          queueInstance.pendingDisplacing = null;
        }
        if (next.slot.waiters.length === 0) {
          continue;
        }
        queueInstance.runningKey = next.slot.cacheKey;
        const nextCurrency = captureCurrency(controller, account);
        const promise = cache.get(next.slot.cacheKey, next.slot.run).then((ans) => ans.value);
        queueInstance.runningPromise = promise;
        for (let i = 0; i < next.slot.waiters.length; i++) {
          void promise.then(next.slot.waiters[i], next.slot.rejecters[i]);
        }
        void promise.then(
          () => drain(scopeKey, queueInstance, nextCurrency),
          () => drain(scopeKey, queueInstance, nextCurrency),
        );
        return;
      }

      queueInstance.runningKey = next.slot.cacheKey;
      const nextCurrency = captureCurrency(controller, account);
      const promise = next.slot.run();
      queueInstance.runningPromise = promise;
      for (let i = 0; i < next.slot.waiters.length; i++) {
        void promise.then(next.slot.waiters[i], next.slot.rejecters[i]);
      }
      void promise.then(
        () => drain(scopeKey, queueInstance, nextCurrency),
        () => drain(scopeKey, queueInstance, nextCurrency),
      );
      return;
    }
    queueInstance.busy = false;
    queueInstance.runningKey = null;
    queueInstance.runningPromise = null;
  };

  const coalesced = (
    scopeKey: string,
    cacheKey: string,
    run: () => Promise<Classified<V>>,
    signal?: AbortSignal,
  ): Promise<V> => {
    if (disposed) return Promise.reject(new DisposedError("search disposed"));
    const queue = getQueue(scopeKey);
    if (!queue.busy) {
      const currency = captureCurrency(controller, account);
      queue.busy = true;
      queue.runningKey = cacheKey;
      const promise = cache.get(cacheKey, run).then((ans) => ans.value);
      queue.runningPromise = promise;
      void promise.then(
        () => drain(scopeKey, queue, currency),
        () => drain(scopeKey, queue, currency),
      );
      return promise;
    }
    if (signal?.aborted === true) return Promise.resolve(superseded);
    if (queue.runningKey === cacheKey && queue.runningPromise) {
      return queue.runningPromise;
    }
    if (queue.pendingDisplacing?.cacheKey !== cacheKey) {
      if (queue.pendingDisplacing) {
        const oldSlot = queue.pendingDisplacing;
        supersede(oldSlot);
        const newSlot: ParkedSlot<V> = { cacheKey, run, waiters: [], rejecters: [] };
        queue.pendingDisplacing = newSlot;
        const stepIdx = queue.steps.findIndex(
          (step) => step.kind === "displacing" && step.slot === oldSlot,
        );
        if (stepIdx !== -1) {
          queue.steps[stepIdx] = { kind: "displacing", slot: newSlot };
        } else {
          queue.steps.push({ kind: "displacing", slot: newSlot });
        }
      } else {
        const newSlot: ParkedSlot<V> = { cacheKey, run, waiters: [], rejecters: [] };
        queue.pendingDisplacing = newSlot;
        queue.steps.push({ kind: "displacing", slot: newSlot });
      }
    }
    const slot = queue.pendingDisplacing;
    return new Promise<V>((resolve, reject) => {
      slot.waiters.push(resolve);
      slot.rejecters.push(reject);
      signal?.addEventListener("abort", () => {
        const at = slot.waiters.indexOf(resolve);
        if (at !== -1) {
          slot.waiters.splice(at, 1);
          slot.rejecters.splice(at, 1);
        }
        resolve(superseded);
      });
    });
  };

  const serial = (scopeKey: string, cacheKey: string | null, run: () => Promise<V>): Promise<V> => {
    if (disposed) return Promise.reject(new DisposedError("search disposed"));
    const queue = getQueue(scopeKey);
    if (!queue.busy) {
      const currency = captureCurrency(controller, account);
      queue.busy = true;
      queue.runningKey = cacheKey;
      const promise = run();
      queue.runningPromise = promise;
      void promise.then(
        () => drain(scopeKey, queue, currency),
        () => drain(scopeKey, queue, currency),
      );
      return promise;
    }
    if (cacheKey !== null) {
      if (queue.runningKey === cacheKey && queue.runningPromise) {
        return queue.runningPromise;
      }
      const existingStep = queue.steps.find(
        (step): step is { kind: "serial"; slot: SerialSlot<V> } =>
          step.kind === "serial" && step.slot.cacheKey === cacheKey,
      );
      if (existingStep) {
        return new Promise<V>((resolve, reject) => {
          existingStep.slot.waiters.push(resolve);
          existingStep.slot.rejecters.push(reject);
        });
      }
    }
    const slot: SerialSlot<V> = { cacheKey, run, waiters: [], rejecters: [] };
    queue.steps.push({ kind: "serial", slot });
    return new Promise<V>((resolve, reject) => {
      slot.waiters.push(resolve);
      slot.rejecters.push(reject);
    });
  };

  return Object.assign(coalesced, { serial });
};
