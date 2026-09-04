// Pure grouping helpers for GitHub review threads: which threads anchor to
// which diff line, and how many comments are pending in the viewer's review.

import type { ReviewThreadPayload, Side } from "@purr/api-types";

/**
 * The diff line a thread renders under. GitHub anchors threads at the END
 * line of their range; an outdated thread has `line: null` and falls back to
 * the line it was written against, so it still shows up somewhere sensible.
 */
export const threadAnchorLine = (thread: ReviewThreadPayload): number | null =>
  thread.line ?? thread.originalLine;

const anchorKey = (side: Side, line: number): string => `${side}:${line}`;

/**
 * Groups one file's threads by their anchor (`side:line`), preserving order.
 * Threads with no resolvable anchor at all are dropped — nothing in the diff
 * can host them.
 */
export const groupThreads = (
  threads: ReviewThreadPayload[],
  path: string,
): Map<string, ReviewThreadPayload[]> => {
  const groups = new Map<string, ReviewThreadPayload[]>();
  for (const thread of threads) {
    if (thread.path !== path) continue;
    const line = threadAnchorLine(thread);
    if (line === null) continue;
    const key = anchorKey(thread.side, line);
    const bucket = groups.get(key);
    if (bucket) bucket.push(thread);
    else groups.set(key, [thread]);
  }
  return groups;
};

/** The threads anchored to one side+line, given a `groupThreads` result. */
export const threadsAt = (
  groups: Map<string, ReviewThreadPayload[]>,
  side: Side,
  line: number,
): ReviewThreadPayload[] => groups.get(anchorKey(side, line)) ?? [];

/** How many comments across all threads sit in the viewer's pending review. */
export const pendingCommentCount = (threads: ReviewThreadPayload[]): number =>
  threads.reduce(
    (count, thread) => count + thread.comments.filter((comment) => comment.pending).length,
    0,
  );

/** Comment count per path — the file pane's 💬 badge. */
export const commentCountFor = (threads: ReviewThreadPayload[], path: string): number =>
  threads
    .filter((thread) => thread.path === path)
    .reduce((count, thread) => count + thread.comments.length, 0);
