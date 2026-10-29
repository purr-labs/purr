// The idle prefetch's work for in-view files (see lib/prefetch.ts and the
// spec's §4): each file's Full-context diff, under the exact key the Full view
// reads, then the highlighting of each side's blob that diff names — a batch
// of files in one request for the diffs and one for the highlighting. Whether
// a file is done is the query cache's to say, so an entry the cache dropped,
// or one invalidated after a push, is fetched again when the file is next in
// view. Every pane of a PR tab shares one queue.
import type { PrRefPayload } from "@purr/api-types";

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
import { CONTEXT_STEPS } from "./diff.ts";
import { createPrefetchQueue, type PrefetchItem, type PrefetchQueue } from "./prefetch.ts";
import type { AnchorSession } from "./threadPlacement.ts";

const FULL_CONTEXT = CONTEXT_STEPS[CONTEXT_STEPS.length - 1] ?? 100000;

export interface FullPrefetchItem extends PrefetchItem {
  pr: PrRefPayload;
  snapshotId: string;
  scope: string;
  path: string;
  hideWhitespace: boolean;
  /** Each side's blob as the cached Full diff names it (none until it is cached). */
  sides: () => { blob: string; rev: string; path: string }[];
}

export const fullPrefetchItem = (
  pr: PrRefPayload,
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
      sides().every((side) => !lacksHighlight(pr, side)),
  };
};

/** One batch: the diffs it lacks in one request, then all of its sides' highlighting in one. */
export const runFullPrefetchBatch = async (items: FullPrefetchItem[]): Promise<void> => {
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
