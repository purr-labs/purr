// The idle prefetch's work for in-view files (see lib/prefetch.ts and the
// spec's §4): each file's Full-context diff, under the exact key the Full view
// reads, then the highlighting of each side's blob that diff names — a batch
// of files in one request for the diffs and one for the highlighting — and
// last each side's blocks, while a setting that uses them is on. Whether
// a file is done is the query cache's to say, so an entry the cache dropped,
// or one invalidated after a push, is fetched again when the file is next in
// view. Every pane of a PR tab shares one queue.

import {
  DIFF_PREFETCH_STALE_MS,
  cachedDiff,
  cachedFresh,
  diffQuery,
  highlightSides,
  lacksHighlight,
  prefetchDiffs,
  prefetchHighlights,
} from "../queries.ts";
import { lacksBlocks, prefetchBlocks } from "../queries/blocks.ts";
import { selectBlocksWanted, useUi } from "../store.ts";
import { FULL_CONTEXT } from "./diff.ts";
import { createPrefetchQueue, type PrefetchItem, type PrefetchQueue } from "./prefetch.ts";
import type { AnchorSession } from "./threadPlacement.ts";

import type { PrTab } from "./prRef.ts";
export interface FullPrefetchItem extends PrefetchItem {
  pr: PrTab;
  snapshotId: string;
  scope: string;
  path: string;
  hideWhitespace: boolean;
  /** Each side's blob as the cached Full diff names it (none until it is cached). */
  sides: () => { blob: string; rev: string; path: string }[];
}

export const fullPrefetchItem = (
  pr: PrTab,
  session: AnchorSession,
  scope: string,
  path: string,
  hideWhitespace: boolean,
): FullPrefetchItem => {
  const snapshotId = session.snapshotId ?? "unbound";
  const def = diffQuery(pr, snapshotId, scope, path, FULL_CONTEXT, hideWhitespace);
  const sides = () => {
    const cached = cachedDiff(def);
    const both = cached ? highlightSides(cached.revs, cached.file) : null;
    return both ? [both.left, both.right].flatMap((side) => (side ? [side] : [])) : [];
  };
  return {
    // The head is part of the id: after a push, the same file is new work.
    id: `${session.head}|${scope}|${path}|${hideWhitespace ? "s" : "-"}`,
    pr,
    snapshotId,
    scope,
    path,
    hideWhitespace,
    sides,
    done: () =>
      cachedFresh(def, DIFF_PREFETCH_STALE_MS) &&
      sides().every((side) => !lacksHighlight(pr, side)) &&
      !(selectBlocksWanted(useUi.getState()) && sides().some((side) => lacksBlocks(pr, side))),
  };
};

/** How long the next batch waits for this one's blocks. */
const BLOCKS_WAIT_MS = 1000;

/**
 * The blocks `items` lack. A large file can take the server seconds, so this waits a while only:
 * then no more are asked for until their files are wanted again, and those under way still land.
 */
const prefetchBatchBlocks = async (
  items: readonly FullPrefetchItem[],
  signal: AbortSignal | undefined,
): Promise<void> => {
  const [first] = items;
  if (!first || !selectBlocksWanted(useUi.getState())) return;
  const over = new AbortController();
  const waited = new Promise<void>((resolve) => {
    over.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const stop = (): void => over.abort();
  const timer = setTimeout(stop, BLOCKS_WAIT_MS);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  const sides = items.flatMap((item) => item.sides());
  await Promise.race([prefetchBlocks(first.pr, sides, over.signal), waited]);
  clearTimeout(timer);
  signal?.removeEventListener("abort", stop);
};

/**
 * One batch: the diffs it lacks in one request, then all of its sides' highlighting in one, then
 * their blocks. `signal` aborts once nobody wants the batch.
 */
export const runFullPrefetchBatch = async (
  items: FullPrefetchItem[],
  signal?: AbortSignal,
): Promise<void> => {
  const groups = new Map<string, FullPrefetchItem[]>();
  for (const item of items) {
    const key = `${item.scope}|${item.hideWhitespace ? "s" : "-"}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  for (const group of groups.values()) {
    const [first] = group;
    if (!first) continue;
    const missing = group.filter(
      (item) =>
        !cachedFresh(
          diffQuery(
            item.pr,
            item.snapshotId,
            item.scope,
            item.path,
            FULL_CONTEXT,
            item.hideWhitespace,
          ),
          DIFF_PREFETCH_STALE_MS,
        ),
    );
    await prefetchDiffs(
      first.pr,
      first.snapshotId,
      first.scope,
      missing.map((item) => item.path),
      FULL_CONTEXT,
      first.hideWhitespace,
    );
    const sides = group
      .flatMap((item) => item.sides())
      .filter((side) => lacksHighlight(first.pr, side));
    await prefetchHighlights(first.pr, sides);
  }
  await prefetchBatchBlocks(items, signal);
};

const queues = new Map<string, PrefetchQueue<FullPrefetchItem>>();

export const closeTabFullPrefetch = (prKeyStr: string): void => {
  const queue = queues.get(prKeyStr);
  if (queue) {
    queue.stop();
    queues.delete(prKeyStr);
  }
};

/** The one prefetch queue every pane of the PR tab `prTab` shares. */
export const fullPrefetchQueueFor = (prTab: string): PrefetchQueue<FullPrefetchItem> => {
  let queue = queues.get(prTab);
  if (!queue) {
    queue = createPrefetchQueue({ runBatch: runFullPrefetchBatch });
    queues.set(prTab, queue);
  }
  return queue;
};
