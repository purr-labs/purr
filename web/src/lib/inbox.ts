// Pure logic for the review inbox: which threads are in the queue (filter +
// ordering), the progress header's math, cursor stepping (n/p), the
// resolve-auto-advance rule, and the diff-excerpt slice shown with each
// thread.

import type { DiffFile, DiffLine, ReviewThreadPayload, Side } from "@purr/api-types";

import { parseDiffHunk } from "@purr/diff";
import { threadLocationLine, threadLocationStart } from "./threads.ts";

/**
 * The inbox's single-select filter chips. "pending" means threads holding at
 * least one comment in the viewer's unsubmitted review (`comment.pending`) —
 * pending comments are by definition the viewer's own.
 */
export type InboxFilter = "unresolved" | "all" | "resolved" | "pending" | "outdated" | "drafts";

export const INBOX_FILTERS: readonly InboxFilter[] = [
  "unresolved",
  "all",
  "resolved",
  "pending",
  "outdated",
  "drafts",
];

const FILTER_PREDICATES: Record<InboxFilter, (thread: ReviewThreadPayload) => boolean> = {
  all: () => true,
  unresolved: (thread) => !thread.isResolved,
  resolved: (thread) => thread.isResolved,
  pending: (thread) => thread.comments.some((comment) => comment.pending),
  outdated: (thread) => thread.isOutdated,
  drafts: () => false,
};

/**
 * The filter in force. Where the provider has no pending reviews (`batchedReview` off) there is
 * no Pending filter, so a saved Pending reads as Unresolved; the saved choice itself is kept, and
 * applies again on a provider that has them.
 */
export const inboxFilterInForce = (filter: InboxFilter, batchedReview: boolean): InboxFilter =>
  filter === "pending" && !batchedReview ? "unresolved" : filter;

export const inboxShowsDrafts = (filter: InboxFilter): boolean =>
  filter === "unresolved" || filter === "all" || filter === "pending" || filter === "drafts";

export const matchesFilter = (thread: ReviewThreadPayload, filter: InboxFilter): boolean =>
  FILTER_PREDICATES[filter](thread);

/**
 * Queue order: file path, then location line — the head line, or an outdated
 * thread's original line (`threadLocationLine`; a label, never a render
 * position) — with line-less threads sinking to the bottom of their file,
 * matching "work through the diff top to bottom" —
 * and stable across refetches, unlike chronological order, which interleaves
 * files. Ties (several threads on one line, or two anchor-less threads in
 * one file — where naive line arithmetic would yield NaN) break on thread id:
 * a TOTAL order, so `nextUnresolvedAfter` can place a thread relative to a
 * same-anchor sibling instead of wrongly wrapping past it.
 */
const compareThreads = (a: ReviewThreadPayload, b: ReviewThreadPayload): number => {
  const byPath = a.path.localeCompare(b.path);
  if (byPath !== 0) return byPath;
  const lineA = threadLocationLine(a);
  const lineB = threadLocationLine(b);
  if (lineA !== lineB) {
    if (lineA === null) return 1;
    if (lineB === null) return -1;
    return lineA - lineB;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/** The inbox queue: `threads` narrowed by `filter`, in queue order. */
export const inboxItems = (
  threads: readonly ReviewThreadPayload[] | undefined,
  filter: InboxFilter,
): ReviewThreadPayload[] =>
  (threads ?? []).filter((thread) => matchesFilter(thread, filter)).toSorted(compareThreads);

/** The progress header's numbers, always over ALL threads (filter-independent). */
export interface InboxProgress {
  total: number;
  resolved: number;
  unresolved: number;
}

export const inboxProgress = (
  threads: readonly ReviewThreadPayload[] | undefined,
): InboxProgress => {
  const list = threads ?? [];
  const resolved = list.filter((thread) => thread.isResolved).length;
  return { total: list.length, resolved, unresolved: list.length - resolved };
};

/**
 * Moves the cursor by `delta` within the queue, wrapping at both ends. A
 * cursor that is null or no longer in the queue (the filter changed, or the
 * thread vanished from the payload) restarts at the top for `n` and at the
 * bottom for `p`. Empty queue: no cursor.
 */
export const stepCursorIds = (
  ids: readonly string[],
  cursorId: string | null,
  delta: 1 | -1,
): string | null => {
  if (ids.length === 0) return null;
  const index = cursorId === null ? -1 : ids.indexOf(cursorId);
  if (index === -1) return (delta === 1 ? ids[0] : ids.at(-1))!;
  return ids[(index + delta + ids.length) % ids.length]!;
};

export const stepCursor = (
  items: ReviewThreadPayload[],
  cursorId: string | null,
  delta: 1 | -1,
): string | null =>
  stepCursorIds(
    items.map((thread) => thread.id),
    cursorId,
    delta,
  );

/**
 * Where the cursor lands after resolving `resolved`: the next UNRESOLVED
 * thread in queue order after the resolved one's position, wrapping — or
 * null when none remain (the "all threads resolved" state). Works whether or
 * not the resolved thread is still in `items`: under the default
 * "unresolved" filter it just left the queue, so its former position is
 * recovered by ordering, not identity.
 */
export const nextUnresolvedAfter = (
  items: ReviewThreadPayload[],
  resolved: ReviewThreadPayload,
): string | null => {
  const candidates = items.filter((thread) => !thread.isResolved && thread.id !== resolved.id);
  if (candidates.length === 0) return null;
  const after = candidates.find((thread) => compareThreads(thread, resolved) > 0);
  return (after ?? candidates[0])!.id;
};

/** The number a diff line carries on `side` (RIGHT = new, LEFT = old). */
const sideNumber = (line: DiffLine, side: Side): number | null =>
  side === "RIGHT" ? line.newNumber : line.oldNumber;

/**
 * The compact read-only diff excerpt rendered with a thread: a slice of one
 * hunk's lines around the anchor, with the anchored range's bounds as
 * indices INTO the slice (`anchorStart..anchorEnd`, inclusive).
 */
export interface Excerpt {
  lines: DiffLine[];
  anchorStart: number;
  anchorEnd: number;
}

/** How many lines the excerpt shows on each side of the anchor line. */
const EXCERPT_RADIUS = 3;

/**
 * Slices ~7 lines around a thread's anchor out of a full-context `DiffFile`
 * (the dedicated excerpt query — never the tab's scoped diff; see the spec).
 * `side`/`line`/`startLine` are the thread's PLACEMENT in `file` (see
 * lib/threadPlacement.ts — for the head excerpt that is GitHub's own
 * `line`/`side` of a live thread; an outdated thread is never placed here and
 * shows GitHub's `diffHunk` instead), so this never slices around a number
 * that isn't the commented line. `line` is the range END; a multi-line thread
 * highlights every row in `startLine..line` that falls inside the window.
 * Null when the line doesn't exist on `side` anywhere in the file.
 */
export const excerptAround = (
  file: DiffFile,
  side: Side,
  line: number,
  startLine: number | null,
): Excerpt | null => {
  for (const hunk of file.hunks) {
    const anchor = hunk.lines.findIndex((row) => sideNumber(row, side) === line);
    if (anchor === -1) continue;
    const from = Math.max(0, anchor - EXCERPT_RADIUS);
    const to = Math.min(hunk.lines.length, anchor + EXCERPT_RADIUS + 1);
    const lines = hunk.lines.slice(from, to);
    const start = startLine ?? line;
    const marked = (row: DiffLine): boolean => {
      const n = sideNumber(row, side);
      return n !== null && n >= start && n <= line;
    };
    let anchorStart = anchor - from;
    for (let i = 0; i < lines.length; i++) {
      if (marked(lines[i]!)) {
        anchorStart = i;
        break;
      }
    }
    return { lines, anchorStart, anchorEnd: anchor - from };
  }
  return null;
};

/**
 * The diff excerpt for a thread the head diff does NOT place — an outdated
 * one, typically: GitHub's own `diffHunk` (the hunk at the commit the comment
 * was written against, cut off at the commented line), sliced like a live
 * excerpt and highlighted at the ORIGINAL range. Null when GitHub has no
 * snippet either.
 */
export const originalExcerpt = (thread: ReviewThreadPayload): Excerpt | null => {
  const lines = parseDiffHunk(thread.diffHunk);
  const last = lines.at(-1);
  if (!last) return null;
  const anchor = (thread.side === "RIGHT" ? last.newNumber : last.oldNumber) ?? null;
  if (anchor === null) return null;
  const file: DiffFile = {
    oldPath: thread.path,
    oldBlob: null,
    newBlob: null,
    path: thread.path,
    status: "modified",
    binary: false,
    hunks: [{ header: "", oldStart: 0, newStart: 0, lines }],
    displayPath: thread.path,
    additions: 0,
    deletions: 0,
  };
  return excerptAround(file, thread.side, anchor, threadLocationStart(thread));
};
