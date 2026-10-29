// Pure grouping helpers for GitHub review threads: which threads anchor to
// which diff line, and how many comments are pending in the viewer's review.

import type { ReviewThreadPayload, Side } from "@purr/api-types";

/**
 * The HEAD-diff line a thread renders under — GitHub's `line` (the END of a
 * multi-line range), numbered on `side` of the PR's base..head diff — or null
 * when the thread has no such line: a FILE thread, or an OUTDATED one.
 *
 * Outdated threads deliberately get null here even when GitHub reports a
 * `line` (it does, sometimes, on outdated threads — observed live alongside
 * an empty `diffHunk` — and that number is not where the commented content
 * is). Their only trustworthy position is `originalCommit:originalLine`,
 * which is a line of a DIFFERENT blob than head's; placing them is
 * lib/threadPlacement.ts's job, never a numeric fallback onto head. This is
 * what jumps use (a jump switches to the head scope), so an outdated thread
 * is unjumpable rather than jumped to the wrong line.
 *
 * A FILE thread is ALWAYS anchor-less here, regardless of `line` — verified
 * live that GitHub's `line` on a `subjectType: FILE` thread is NOT
 * necessarily null (observed `line: 1` on a real file-level thread, likely
 * some internal default); `subjectType`, not `line`, is the only reliable
 * signal (see `ReviewThreadPayload.subjectType`'s doc comment).
 */
export const threadAnchorLine = (thread: ReviewThreadPayload): number | null =>
  thread.subjectType === "FILE" || thread.isOutdated ? null : thread.line;

/**
 * The line number a thread is LABELLED and SORTED by — the head line for a
 * live thread, the original line for an outdated one (the number github.com
 * shows on its "Outdated" snippet). A location, not an anchor: nothing must
 * ever be RENDERED at this number (see `threadAnchorLine`).
 */
export const threadLocationLine = (thread: ReviewThreadPayload): number | null =>
  thread.subjectType === "FILE" ? null : (thread.line ?? thread.originalLine);

/**
 * A side-qualified line label — `line L6`, `lines R4–R9` — as the composer,
 * the thread cards and the inbox all show it. `start` is a range's first line,
 * or null for a single line.
 */
export const sideLineLabel = (side: Side, line: number, start: number | null): string => {
  const letter = side === "LEFT" ? "L" : "R";
  return start === null ? `line ${letter}${line}` : `lines ${letter}${start}–${letter}${line}`;
};

/** `threadLocationLine`'s range start, when the thread spans one on the same side. */
export const threadLocationStart = (thread: ReviewThreadPayload): number | null => {
  const line = threadLocationLine(thread);
  if (line === null) return null;
  const start = thread.isOutdated ? thread.originalStartLine : thread.startLine;
  return start !== null && start !== line ? start : null;
};

/**
 * A thread's location as GitHub numbers it (`line R6`, `lines L2–L4`): its own
 * side and `threadLocationLine`'s number. Null for a thread with no line.
 */
export const threadLocationLabel = (thread: ReviewThreadPayload): string | null => {
  const line = threadLocationLine(thread);
  return line === null ? null : sideLineLabel(thread.side, line, threadLocationStart(thread));
};

/** How many comments across all threads sit in the viewer's pending review. */
export const pendingCommentCount = (threads?: readonly ReviewThreadPayload[]): number =>
  (threads ?? []).reduce(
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
export const pendingComments = (
  threads: readonly ReviewThreadPayload[] | undefined,
): PendingComment[] => {
  const flattened: PendingComment[] = [];
  for (const thread of threads ?? []) {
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
export const commentCountFor = (
  threads: readonly ReviewThreadPayload[] | undefined,
  path: string,
): number =>
  (threads ?? [])
    .filter((thread) => thread.path === path)
    .reduce((count, thread) => count + thread.comments.length, 0);

/**
 * A file's whole-file threads (`subjectType: "FILE"`), in the order GitHub
 * returned them — rendered in their own block above the first hunk, since
 * `groupThreads` (line-anchored) drops them (their anchor line is always
 * null).
 */
export const fileThreadsFor = (
  threads: readonly ReviewThreadPayload[] | undefined,
  path: string,
): ReviewThreadPayload[] =>
  (threads ?? []).filter((thread) => thread.path === path && thread.subjectType === "FILE");
