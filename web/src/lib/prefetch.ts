// Idle prefetch: once scrolling has paused, fetch what an in-view file needs
// for its next likely step (Full context, and each side's highlighting), in
// batches — one request per batch for the diffs, one for the highlighting —
// one batch at a time. Every pane of a PR tab shares one queue (see
// lib/fullPrefetch.ts), each contributing the files it has in view, so two
// panes on overlapping files fetch each file once. Parsing a large response
// runs on the main thread, so nothing starts while any pane scrolls; a file
// that leaves every pane's near band before its turn is dropped. See the
// spec's §4.
import type { FileView } from "@purr/api-types";

import { isGated } from "./largeDiff.ts";

export interface PrefetchItem {
  id: string;
  /**
   * Whether what the item's batch fetches is already in the cache, and fresh.
   * The cache decides, not the queue: an entry the cache dropped
   * (garbage-collected, invalidated after a push) is fetched again the next
   * time it is wanted.
   */
  done: () => boolean;
}

export const prefetchable = (
  file: Pick<FileView, "path" | "generated" | "additions" | "deletions">,
  loaded: ReadonlySet<string>,
): boolean => {
  if (file.generated) return false;
  return !isGated(file, loaded);
};

export interface PrefetchQueue<T extends PrefetchItem> {
  /** `owner`'s wanted items (replacing what it wanted before). */
  want: (owner: string, items: readonly T[]) => void;
  /**
   * `owner` is moving on: what it wants is not started until it says again, but
   * a batch under way may finish.
   */
  dropWaiting: (owner: string) => void;
  /** `owner` wants nothing any more (its pane unmounted). */
  release: (owner: string) => void;
  /** A pane scrolled: nothing new starts until scrolling has paused. */
  noteScroll: () => void;
  stop: () => void;
}

export const createPrefetchQueue = <T extends PrefetchItem>({
  runBatch,
  batchSize = 8,
  idleMs = 150,
  setTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => setTimeout(fn, ms),
  clearTimer = (handle: ReturnType<typeof setTimeout>): void => clearTimeout(handle),
}: {
  /**
   * Fetches a batch of items (in as few requests as it can). `signal` aborts
   * once nobody wants any of them; the next batch starts when this settles.
   */
  runBatch: (items: T[], signal: AbortSignal) => Promise<unknown>;
  batchSize?: number;
  idleMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}): PrefetchQueue<T> => {
  const wantedBy = new Map<string, readonly T[]>();
  let wanted: T[] = [];
  // `keptBy`: owners that moved on, which let the batch finish but start no other.
  let running: {
    batch: readonly T[];
    controller: AbortController;
    keptBy: Set<string>;
  } | null = null;
  // Started since the last `want`: a batch that failed (or cached nothing) is
  // not retried in a loop, only when its items are wanted again.
  let tried = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let idle = false;

  const recompute = (): void => {
    const seen = new Set<string>();
    wanted = [];
    for (const items of wantedBy.values()) {
      for (const item of items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        wanted.push(item);
      }
    }
    if (running && running.keptBy.size === 0 && !running.batch.some((item) => seen.has(item.id))) {
      running.controller.abort();
    }
  };

  const pump = (): void => {
    if (!idle || running) return;
    const batch = wanted.filter((item) => !tried.has(item.id) && !item.done()).slice(0, batchSize);
    if (batch.length === 0) return;
    const controller = new AbortController();
    running = { batch, controller, keptBy: new Set() };
    for (const item of batch) tried.add(item.id);
    void runBatch(batch, controller.signal)
      .catch(() => {})
      .finally(() => {
        running = null;
        pump();
      });
  };

  const arm = (): void => {
    idle = false;
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      idle = true;
      pump();
    }, idleMs);
  };

  return {
    want(owner, items) {
      // A pane that joins (it is mounting, which is busy) waits for idle too.
      const joining = !wantedBy.has(owner);
      wantedBy.set(owner, items);
      running?.keptBy.delete(owner);
      recompute();
      tried = new Set();
      if (joining || (!idle && timer === null)) arm();
      pump();
    },
    dropWaiting(owner) {
      const items = wantedBy.get(owner);
      if (!items) return;
      const underWay = new Set(running?.batch.map((item) => item.id));
      if (items.some((item) => underWay.has(item.id))) running?.keptBy.add(owner);
      wantedBy.set(owner, []);
      recompute();
    },
    release(owner) {
      wantedBy.delete(owner);
      running?.keptBy.delete(owner);
      recompute();
    },
    noteScroll: arm,
    stop() {
      if (timer !== null) clearTimer(timer);
      wantedBy.clear();
      running?.keptBy.clear();
      recompute();
    },
  };
};
