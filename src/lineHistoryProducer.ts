// One producer per line-history walk (design 2026-10-03 §2.7): it steps the
// walk on demand, publishes each step atomically under a stable index, and
// shares what it has published with every page request for the same walk.
//
// - A walk's id hashes its start, `deep`, and the clone's history state;
//   work begun under an older state is discarded, never published, and the
//   producer turns stale.
// - Retryable outcomes (a missing object, a timeout, a git error) are handed
//   to the waiting page and never kept: the next request tries the step again.
// - Cancellation is per subscriber: the in-flight step (and its git child) is
//   aborted only once nobody waits for the walk.
// - Producers are byte-accounted per session; idle ones are evicted least
//   recently used past the cap. A producer with subscribers never is.

import { createHash } from "node:crypto";

import type { LineHistoryEnding, LineHistoryEntry, LineHistoryStart } from "@purr/api-types";

import type { CorrespondenceService } from "./correspondenceService.ts";
import { responseErrorText } from "./responseErrors.ts";
import { historyState, readIgnoreList, RepoMissingError, shallowRoots } from "./git.ts";
import { type DisposerScope, type CacheOwner } from "./cache.ts";
import {
  step as defaultStep,
  type StepContext,
  type StepResult,
  type WalkState,
} from "./lineHistory.ts";

/** Bumped when the walk's answers change, so old ids never match new work. */
export const ENGINE_VERSION = "1";
/** Raw steps a walk takes before ending with `budget`. */
export const MAX_STEPS = 500;
/** All of a step's git calls together. */
export const STEP_MS = 10_000;
/** Published entries kept per session. */
const MAX_BYTES = 64 * 1024 * 1024;

export interface WalkKey {
  start: LineHistoryStart;
  deep: boolean;
}

export const walkId = (key: WalkKey, state: string): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        ENGINE_VERSION,
        key.start.rev,
        key.start.path,
        key.start.line,
        key.start.side,
        key.deep,
        state,
      ]),
    )
    .digest("hex")
    .slice(0, 32);

/** What a page gets for one raw index. */
export type IndexOutcome =
  | { kind: "entry"; entry: LineHistoryEntry }
  | { kind: "end"; reason: LineHistoryEnding }
  | { kind: "stale" }
  | { kind: "retry"; reason: "unavailable" | "paused"; message?: string }
  | { kind: "error"; message: string };

export interface Subscription {
  /**
   * The entry at raw `index` (stepping the walk as far as needed), or why
   * there is none. A published entry or ending is handed out only while the
   * clone's history is the one the walk began with; otherwise `stale`.
   */
  at(index: number): Promise<IndexOutcome>;
  /** The walk's ending when `index` is past its last entry, without stepping. */
  endingAt(index: number): LineHistoryEnding | null;
  close(): void;
}

export interface Producer {
  readonly id: string;
  readonly state: string;
  readonly entries: readonly LineHistoryEntry[];
  subscribe(): Subscription;
}

export interface ProducerSession {
  dir: string;
  pr: { commits: readonly { oid: string }[] };
  owner: CacheOwner;
}

export interface ProducerDeps {
  correspond: CorrespondenceService;
  step?: (state: WalkState, ctx: StepContext) => Promise<StepResult>;
  /** The clone's history state, re-read before each publish. */
  historyStateOf?: (dir: string) => Promise<string>;
  now?: () => number;
  /** Published entries kept per session (default 64 MB). */
  maxBytes?: number;
}

interface ProducerRecord extends Producer {
  entries: LineHistoryEntry[];
  bytes: number;
  subscribers: number;
  lastUsed: number;
  running: Promise<void> | null;
}

// oxlint-disable-next-line purr/no-adhoc-state -- index: line history producer caches by scope
const cachesByScope = new WeakMap<
  DisposerScope,
  WeakMap<ProducerSession, Map<string, ProducerRecord>>
>();

const cachesForScope = (
  scope: DisposerScope,
): WeakMap<ProducerSession, Map<string, ProducerRecord>> => {
  let caches = cachesByScope.get(scope);
  if (!caches) {
    caches = new WeakMap();
    cachesByScope.set(scope, caches);
    scope.add(() => {
      cachesByScope.set(scope, new WeakMap());
    });
  }
  return caches;
};

const cacheOf = (session: ProducerSession): Map<string, ProducerRecord> => {
  const scope = session.owner.scope;
  const caches = cachesForScope(scope);
  let cache = caches.get(session);
  if (!cache) {
    cache = new Map();
    caches.set(session, cache);
  }
  return cache;
};

/** Drops idle producers, least recently used first, until the session fits. */
const evict = (
  cache: Map<string, ProducerRecord>,
  keep: ProducerRecord | null,
  maxBytes: number,
): void => {
  let total = 0;
  for (const producer of cache.values()) total += producer.bytes;
  if (total <= maxBytes) return;
  const idle = [...cache.values()]
    .filter((p) => p !== keep && p.subscribers === 0 && p.running === null)
    .toSorted((a, b) => a.lastUsed - b.lastUsed);
  for (const producer of idle) {
    if (total <= maxBytes) break;
    cache.delete(producer.id);
    total -= producer.bytes;
  }
};

/**
 * The producer for `key` under the clone's current history state: the
 * session's existing one, or a new one.
 */
export const producerFor = async (
  session: ProducerSession,
  key: WalkKey,
  deps: ProducerDeps,
): Promise<Producer> => {
  const stateOf = deps.historyStateOf ?? historyState;
  const now = deps.now ?? Date.now;
  const maxBytes = deps.maxBytes ?? MAX_BYTES;
  const runStep = deps.step ?? defaultStep;
  const state = await stateOf(session.dir);
  const id = walkId(key, state);
  const cache = cacheOf(session);
  const existing = cache.get(id);
  if (existing) {
    existing.lastUsed = now();
    return existing;
  }

  let next: WalkState | null = { rev: key.start.rev, path: key.start.path, line: key.start.line };
  let ending: LineHistoryEnding | null = null;
  let stale = false;
  let controller = new AbortController();
  let context: Promise<Omit<StepContext, "signal" | "deadline" | "correspond">> | null = null;
  // The outcome the last step attempt left for whoever waits on it.
  let lastFailure: IndexOutcome | null = null;

  const contextOf = (): Promise<Omit<StepContext, "signal" | "deadline" | "correspond">> => {
    context ??= (async () => ({
      dir: session.dir,
      deep: key.deep,
      prCommits: new Set(session.pr.commits.map((c) => c.oid)),
      ignored: new Set((await readIgnoreList(key.start.rev, session.dir)).revs),
      shallowRoots: await shallowRoots(session.dir),
    }))();
    return context;
  };

  const producer: ProducerRecord = {
    id,
    state,
    entries: [],
    bytes: 0,
    subscribers: 0,
    lastUsed: now(),
    running: null,
    subscribe: () => {
      producer.subscribers++;
      producer.lastUsed = now();
      let open = true;
      return {
        at: (index) => outcomeAt(index),
        endingAt: (index) => (index >= producer.entries.length ? ending : null),
        close: () => {
          if (!open) return;
          open = false;
          producer.subscribers--;
          producer.lastUsed = now();
          if (producer.subscribers === 0 && producer.running) {
            controller.abort(new Error("no page waits for this walk"));
          }
          // Idle now: the session may be over its cap with nothing left to
          // publish, which is the only other time it is trimmed.
          if (producer.subscribers === 0 && !producer.running) evict(cache, null, maxBytes);
        },
      };
    },
  };

  /** One step past the last published entry, single-flight. */
  const advance = (): Promise<void> => {
    producer.running ??= (async () => {
      if (!next || ending || stale) return;
      const signal = controller.signal;
      try {
        const base = await contextOf();
        const result = await runStep(next, {
          ...base,
          signal,
          deadline: now() + STEP_MS,
          correspond: deps.correspond,
        });
        // Published only under the history state the walk began with.
        if ((await stateOf(session.dir)) !== state) {
          stale = true;
          cache.delete(id);
          return;
        }
        if (signal.aborted) return;
        if (result.kind === "retry") {
          lastFailure = {
            kind: "retry",
            reason: result.reason,
            ...(result.message === undefined ? {} : { message: result.message }),
          };
          return;
        }
        if (result.kind === "error") {
          lastFailure = { kind: "error", message: result.message };
          return;
        }
        const entry: LineHistoryEntry = { ...result.entry, index: producer.entries.length };
        producer.entries.push(entry);
        producer.bytes += Buffer.byteLength(JSON.stringify(entry));
        next = result.next;
        ending = result.ending ?? (next === null ? "inconsistent" : null);
        if (!ending && producer.entries.length >= MAX_STEPS) ending = "budget";
        evict(cache, producer, maxBytes);
      } catch (error) {
        if (!signal.aborted) {
          lastFailure = {
            kind: "error",
            message: responseErrorText(error, null),
          };
        }
        if (error instanceof RepoMissingError) throw error;
      } finally {
        producer.running = null;
        if (signal.aborted) controller = new AbortController();
        if (producer.subscribers === 0) evict(cache, null, maxBytes);
      }
    })();
    return producer.running;
  };

  /** Whether the clone still holds the history the walk began under. */
  const current = async (): Promise<boolean> => {
    if (!stale && (await stateOf(session.dir)) !== state) {
      stale = true;
      cache.delete(id);
    }
    return !stale;
  };

  const outcomeAt = async (index: number): Promise<IndexOutcome> => {
    producer.lastUsed = now();
    // What was published under the walk's history is only true under it.
    if ((index < producer.entries.length || ending) && !(await current())) {
      return { kind: "stale" };
    }
    while (producer.entries.length <= index) {
      if (stale) return { kind: "stale" };
      if (ending) return { kind: "end", reason: ending };
      lastFailure = null;
      const before = producer.entries.length;
      await advance();
      if (stale) return { kind: "stale" };
      if (producer.entries.length === before) {
        const failure: IndexOutcome | null = lastFailure;
        if (failure) return failure;
        if (ending) return { kind: "end", reason: ending };
        // The step was cancelled under another subscriber; this one still waits.
        if (producer.subscribers === 0) return { kind: "retry", reason: "paused" };
      }
    }
    return { kind: "entry", entry: producer.entries[index]! };
  };

  cache.set(id, producer);
  return producer;
};
