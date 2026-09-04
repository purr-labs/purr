// Pure grouping helpers for GitHub review threads: which threads anchor to
// which diff line, and how many comments are pending in the viewer's review.

import type { ReviewThreadPayload, Side } from "@purr/api-types";

/**
 * The diff line a thread renders under, or null for a thread with nothing to
 * anchor to. GitHub anchors LINE threads at the END line of their range; an
 * outdated one has `line: null` and falls back to the line it was written
 * against, so it still shows up somewhere sensible. Known limitation (shared
 * by the diff pane and the review inbox's excerpt): the fallback is a line
 * NUMBER, not content — when the current diff happens to still have that
 * number, the thread anchors to whatever line lives there now, which may be
 * unrelated; "the line is gone" is only detected when the number itself no
 * longer exists on that side.
 *
 * A FILE thread is ALWAYS anchor-less here, regardless of `line` — verified
 * live that GitHub's `line` on a `subjectType: FILE` thread is NOT
 * necessarily null (observed `line: 1` on a real file-level thread, likely
 * some internal default); `subjectType`, not `line`, is the only reliable
 * signal (see `ReviewThreadPayload.subjectType`'s doc comment).
 */
export const threadAnchorLine = (thread: ReviewThreadPayload): number | null =>
  thread.subjectType === "FILE" ? null : (thread.line ?? thread.originalLine);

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

/**
 * Whether a thread only exists in the server's offline outbox — its id is a
 * local outbox id, not a GitHub node id, so nothing GitHub-side (reply,
 * resolve, reactions) can target it until it syncs.
 */
export const isLocalThread = (thread: ReviewThreadPayload): boolean =>
  thread.id.startsWith("local:");

/** One pending comment, flattened out of its thread for display/jumping. */
export interface PendingComment {
  id: string;
  path: string;
  side: Side;
  /** Null when the thread has no resolvable anchor (see `threadAnchorLine`) — unjumpable. */
  line: number | null;
  body: string;
  /** True for an offline-outbox comment awaiting sync (rendered with a chip). */
  local: boolean;
  /** Mirrors the comment's own flags — see `ReviewCommentPayload` — so the
   * drawer's Edit/Delete affordances match what the diff view would show. */
  viewerCanUpdate: boolean;
  viewerCanDelete: boolean;
}

/**
 * Every pending comment across all threads, flattened with their thread's
 * path/side and anchor line (see `threadAnchorLine` — outdated threads still
 * land somewhere sensible), ordered by file then line. This is what the
 * ReviewBar drawer lists so submitting shows exactly what's about to go out,
 * not just a count — it must always agree with `pendingCommentCount` (the
 * header badge), so anchor-less comments are INCLUDED here too (with
 * `line: null`) rather than dropped, unlike `groupThreads`, which drops them
 * because nothing in the diff can host them.
 */
export const pendingComments = (threads: ReviewThreadPayload[]): PendingComment[] => {
  const flattened: PendingComment[] = [];
  for (const thread of threads) {
    const line = threadAnchorLine(thread);
    for (const comment of thread.comments) {
      if (!comment.pending) continue;
      flattened.push({
        id: comment.id,
        path: thread.path,
        side: thread.side,
        line,
        body: comment.body,
        local: comment.local === true,
        viewerCanUpdate: comment.viewerCanUpdate,
        viewerCanDelete: comment.viewerCanDelete,
      });
    }
  }
  return flattened.toSorted(
    (a, b) => a.path.localeCompare(b.path) || (a.line ?? Infinity) - (b.line ?? Infinity),
  );
};

/**
 * A short, markdown-stripped, single-line preview of a comment body for the
 * ReviewBar's pending-comments list: strips the light markdown `markdown()`
 * understands down to plain text, collapses whitespace, and truncates to
 * `max` characters.
 */
export const commentSnippet = (body: string, max = 80): string => {
  const plain = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*[-*>#]+\s*/gm, "")
    .replace(/[*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // `Array.from` splits on code points rather than UTF-16 units, so slicing
  // here can never sever a surrogate pair (e.g. an emoji) in two the way
  // `plain.slice` could.
  const chars = Array.from(plain);
  if (chars.length <= max) return plain;
  return `${chars
    .slice(0, max - 1)
    .join("")
    .trimEnd()}…`;
};

/** Comment count per path — the file pane's 💬 badge. Includes file-level threads. */
export const commentCountFor = (threads: ReviewThreadPayload[], path: string): number =>
  threads
    .filter((thread) => thread.path === path)
    .reduce((count, thread) => count + thread.comments.length, 0);

/**
 * A file's whole-file threads (`subjectType: "FILE"`), in the order GitHub
 * returned them — rendered in their own block above the first hunk, since
 * `groupThreads` (line-anchored) drops them (their anchor line is always
 * null).
 */
export const fileThreadsFor = (
  threads: ReviewThreadPayload[],
  path: string,
): ReviewThreadPayload[] =>
  threads.filter((thread) => thread.path === path && thread.subjectType === "FILE");
