// Operation registry for idempotency, deduplication, and lookup (review-revision spec §2.4).

import { AsyncLocalStorage } from "node:async_hooks";

export type OperationOutcome =
  | { status: "pending" }
  | { status: "committed"; committed: number }
  | { status: "refused" }
  | { status: "unknown" };

export interface OperationRegistry {
  /** Registers `id` pending; answers the recorded outcome when it was registered before (a duplicate). */
  register(id: string): OperationOutcome | null;
  commit(id: string, committed: number): void;
  refuse(id: string): void;
  unknown(id: string): void;
  /** Reads the recorded outcome without registering or refusing an unseen id. */
  peek(id: string): OperationOutcome | undefined;
  /**
   * The outcome; an id never registered is recorded refused now (a late request is then
   * refused). An id whose outcome was evicted answers `unknown`: it may have run.
   */
  lookup(id: string): OperationOutcome;
}

export interface OperationRegistryOptions {
  limit?: number;
  maxAgeMs?: number;
  now?: () => number;
  /** How many evicted ids are remembered as such (default: `limit`). */
  evictedLimit?: number;
}

interface OperationEntry {
  outcome: OperationOutcome;
  settledAt?: number;
}

const DEFAULT_LIMIT = 10_000;
const DEFAULT_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes

export const createOperationRegistry = (
  limitOrOptions?: number | OperationRegistryOptions,
  clock?: () => number,
): OperationRegistry => {
  const options: OperationRegistryOptions =
    typeof limitOrOptions === "number"
      ? { limit: limitOrOptions, now: clock }
      : (limitOrOptions ?? {});
  const limit = options.limit ?? DEFAULT_LIMIT;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = options.now ?? clock ?? Date.now;
  const evictedLimit = options.evictedLimit ?? limit;

  // oxlint-disable-next-line purr/no-adhoc-state -- registry: mutation operation idempotency registry
  const entries = new Map<string, OperationEntry>();
  // An evicted id's outcome is gone, not "never registered": it may have run, so it answers
  // `unknown` and is never run again. Bounded, oldest forgotten first.
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: the ids whose outcomes were evicted
  const evicted = new Set<string>();
  const UNKNOWN: OperationOutcome = { status: "unknown" };

  const forget = (id: string): void => {
    entries.delete(id);
    evicted.add(id);
    if (evicted.size > evictedLimit) {
      const oldest = evicted.values().next();
      if (!oldest.done) evicted.delete(oldest.value);
    }
  };

  const evictIfNeeded = (): void => {
    if (entries.size < limit) return;
    const currentTime = now();
    const candidates: { id: string; settledAt: number }[] = [];
    for (const [id, entry] of entries) {
      if (entry.outcome.status !== "pending" && entry.settledAt !== undefined) {
        if (currentTime - entry.settledAt >= maxAgeMs) {
          candidates.push({ id, settledAt: entry.settledAt });
        }
      }
    }
    candidates.sort((a, b) => a.settledAt - b.settledAt);
    for (const cand of candidates) {
      if (entries.size < limit) break;
      forget(cand.id);
    }
  };

  return {
    register: (id: string): OperationOutcome | null => {
      const existing = entries.get(id);
      if (existing) {
        return existing.outcome;
      }
      if (evicted.has(id)) return UNKNOWN;
      evictIfNeeded();
      entries.set(id, { outcome: { status: "pending" } });
      return null;
    },

    commit: (id: string, committed: number): void => {
      const outcome: OperationOutcome = { status: "committed", committed };
      const existing = entries.get(id);
      if (existing) {
        existing.outcome = outcome;
        existing.settledAt = now();
      } else {
        evictIfNeeded();
        entries.set(id, { outcome, settledAt: now() });
      }
    },

    refuse: (id: string): void => {
      const existing = entries.get(id);
      if (existing && existing.outcome.status !== "pending") return;
      const outcome: OperationOutcome = { status: "refused" };
      if (existing) {
        existing.outcome = outcome;
        existing.settledAt = now();
      } else {
        evictIfNeeded();
        entries.set(id, { outcome, settledAt: now() });
      }
    },

    unknown: (id: string): void => {
      const existing = entries.get(id);
      if (existing && existing.outcome.status !== "pending") return;
      const outcome: OperationOutcome = { status: "unknown" };
      if (existing) {
        existing.outcome = outcome;
        existing.settledAt = now();
      } else {
        evictIfNeeded();
        entries.set(id, { outcome, settledAt: now() });
      }
    },

    peek: (id: string): OperationOutcome | undefined =>
      entries.get(id)?.outcome ?? (evicted.has(id) ? UNKNOWN : undefined),

    lookup: (id: string): OperationOutcome => {
      const existing = entries.get(id);
      if (existing) {
        return existing.outcome;
      }
      if (evicted.has(id)) return UNKNOWN;
      evictIfNeeded();
      const outcome: OperationOutcome = { status: "refused" };
      entries.set(id, { outcome, settledAt: now() });
      return outcome;
    },
  };
};

/** The write operation whose request the current async context serves. */
const runningOperationId = new AsyncLocalStorage<string>();

/**
 * Runs `fn` as operation `id`'s write: the durable write that applies it (a review state's publish,
 * a local provider's state transaction) records `id` as its receipt, in the same file write, so a
 * lookup after its answer was lost (at any epoch) can still tell whether it ran.
 */
export const runAsOperation = <T>(id: string | undefined, fn: () => T): T =>
  id === undefined ? fn() : runningOperationId.run(id, fn);

/** The operation `runAsOperation` runs now, if any: what a durable write records as its receipt. */
export const runningOperation = (): string | undefined => runningOperationId.getStore();
