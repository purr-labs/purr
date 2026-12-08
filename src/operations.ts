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
  /** The `count` latest ids registered (or settled unregistered), with their outcomes. */
  recent(count: number): [string, OperationOutcome][];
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

    recent: (count: number): [string, OperationOutcome][] =>
      [...entries].slice(-count).map(([id, entry]) => [id, entry.outcome]),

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

/**
 * What a released ownership leaves behind for the lookups that arrive late (`GET …/review/ops/
 * <id>?epoch=<n>` naming its epoch): its latest operations' outcomes and the receipts in its
 * review state, never the ownership itself.
 */
export interface ReleasedOperations {
  readonly epoch: number;
  /** Whether a write of it left its change's state unresolved: its pending ids await recovery. */
  readonly unresolved: boolean;
  readonly outcomes: ReadonlyMap<string, OperationOutcome>;
  /** The review state's receipts (`recentOps`): id → the revision it committed. */
  readonly receipts: ReadonlyMap<string, number>;
}

export interface ReleasedOperationsHistory {
  /** Keeps what `key`'s released ownership leaves, in place of an older one of the same key. */
  keep(
    key: string,
    ownership: {
      epoch: number;
      ops: OperationRegistry;
      recentOps?: readonly { id: string; committed: number }[];
      unresolved: boolean;
    },
  ): void;
  /** The last released ownership of `key`, while it is young enough to keep. */
  get(key: string): ReleasedOperations | undefined;
}

export interface ReleasedOperationsOptions {
  /** How many changes' released ownerships are kept (default 64), the oldest dropped first. */
  limit?: number;
  /** How long one is kept after its release (default 30 minutes). */
  maxAgeMs?: number;
  /** How many of an ownership's latest outcomes are kept (default 1,024). */
  outcomesLimit?: number;
  now?: () => number;
}

/**
 * The released ownerships' outcomes, bounded by count and age: a late lookup is answered from
 * what its ownership recorded; past the bounds it is not known (`unknown-owner`), never "did not
 * run".
 */
export const createReleasedOperations = (
  options: ReleasedOperationsOptions = {},
): ReleasedOperationsHistory => {
  const limit = options.limit ?? 64;
  const maxAgeMs = options.maxAgeMs ?? 30 * 60 * 1000;
  const outcomesLimit = options.outcomesLimit ?? 1024;
  const now = options.now ?? Date.now;
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: released ownerships' outcomes, bounded
  const kept = new Map<string, ReleasedOperations & { releasedAt: number }>();
  const expired = (at: number): boolean => now() - at >= maxAgeMs;
  return {
    keep: (key, { epoch, ops, recentOps = [], unresolved }) => {
      kept.delete(key);
      kept.set(key, {
        epoch,
        unresolved,
        outcomes: new Map(ops.recent(outcomesLimit)),
        receipts: new Map(recentOps.map(({ id, committed }) => [id, committed])),
        releasedAt: now(),
      });
      for (const [old, entry] of kept) {
        if (kept.size <= limit && !expired(entry.releasedAt)) break;
        kept.delete(old);
      }
    },
    get: (key) => {
      const entry = kept.get(key);
      if (entry === undefined || !expired(entry.releasedAt)) return entry;
      kept.delete(key);
      return undefined;
    },
  };
};
