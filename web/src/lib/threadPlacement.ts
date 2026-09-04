// Where a review thread renders in a diff — the ONE rule, shared by the diff
// panes (single-file and folder view, unified and split) and the review
// inbox's excerpt, so they can never disagree.
//
// A GitHub LINE thread is a comment on the content of one line of one
// specific blob:
//   - RIGHT: `path` as of `originalCommit`, at `originalLine` — and, while
//     the thread is not outdated, GitHub's `line` is that same content's
//     position in the PR HEAD (the base..head diff's right side).
//   - LEFT: `path`'s pre-image at the PR BASE, at `line` (base..head's left
//     side).
// A rendered diff has its own two blobs: RIGHT is the file at the scope's
// head-side rev (head, a commit, a range's `to`), LEFT is the file at the
// scope's base-side rev (base, the commit's PARENT — not the PR base —, a
// range's `from^`, a since scope's anchor). A thread may sit on row `n` of a
// side only if `n` is the commented line in THAT side's blob: exactly when the
// side's blob is the anchor's blob, or, for a non-outdated thread, when the
// server's blob-to-blob line map (`GET .../linemap`) carries the anchored
// line across unchanged. Anything else is "not in this view" — listed in the
// file's unplaced block, never guessed onto a same-numbered row.
//
// Outdated threads are exact-only: GitHub has already decided the content
// around them changed, so they render only where their original blob is the
// one on screen (their original commit's own scope, typically), and the
// inbox shows GitHub's own `diffHunk` for them otherwise.

import type {
  DiffFile,
  LineMapPayload,
  ReviewThreadPayload,
  SessionPayload,
  Side,
} from "@purr/api-types";

import { mapLine } from "./lineMap.ts";
import { scopeRevs } from "./scope.ts";

/** One blob, named by rev and path — the coordinate space of a line number. */
export interface BlobRef {
  rev: string;
  path: string;
}

/** A thread's anchor: the blob its commented line lives in, and the line. */
export interface AnchorSource extends BlobRef {
  side: Side;
  /** The anchor (range END) line, numbered in this blob. */
  line: number;
  /** The range start in this blob, or null for a single-line thread. */
  startLine: number | null;
  /** True for an outdated thread: place only on this exact blob, never via a line map. */
  exactOnly: boolean;
}

/** The session facts the anchor rule needs. */
export type AnchorSession = Pick<SessionPayload, "base" | "head" | "headFiles"> & {
  commits: readonly { oid: string }[];
};

/**
 * Whether `rev` is one the server will map lines for (`requireKnownRev`): the
 * PR's base, head, or one of its commits. An outdated thread's
 * `originalCommit` fails this after a force-push rewrote the branch — the
 * blob is gone from the PR, so the thread is unplaceable outright rather
 * than a request that 400s.
 */
const isKnownRev = (session: AnchorSession, rev: string): boolean =>
  rev === session.head || rev === session.base || session.commits.some((c) => c.oid === rev);

/**
 * The start of a real range on the SAME side as the anchor, else null. GitHub
 * reports `startLine` as null or as `line` itself for single-line threads,
 * and a range whose start is on the OTHER side (observed live) has no
 * contiguous span on either, so it renders as its end line only.
 */
const sameSideStart = (
  start: number | null,
  end: number,
  startSide: Side | null,
  side: Side,
): number | null =>
  start !== null && start !== end && (startSide === null || startSide === side)
    ? Math.min(start, end)
    : null;

/**
 * A thread's anchor, or null when it has none a diff could host: a FILE
 * thread, an outdated LEFT thread (its base-at-the-time blob is not
 * knowable), or an outdated thread with no original commit (a synthetic one).
 */
export const anchorSource = (
  thread: ReviewThreadPayload,
  session: AnchorSession,
): AnchorSource | null => {
  if (thread.subjectType === "FILE") return null;
  if (!thread.isOutdated && thread.line !== null) {
    const startLine = sameSideStart(thread.startLine, thread.line, thread.startSide, thread.side);
    if (thread.side === "RIGHT") {
      return {
        rev: session.head,
        path: thread.path,
        side: "RIGHT",
        line: thread.line,
        startLine,
        exactOnly: false,
      };
    }
    // A LEFT line is numbered in the file's PRE-image at the PR base — for a
    // renamed file that blob lives under the OLD path, not `thread.path`.
    const headFile = session.headFiles.find((file) => file.path === thread.path);
    return {
      rev: session.base,
      path: headFile?.oldPath ?? thread.path,
      side: "LEFT",
      line: thread.line,
      startLine,
      exactOnly: false,
    };
  }
  if (
    thread.side === "RIGHT" &&
    thread.originalCommit !== null &&
    thread.originalLine !== null &&
    isKnownRev(session, thread.originalCommit)
  ) {
    return {
      rev: thread.originalCommit,
      path: thread.path,
      side: "RIGHT",
      line: thread.originalLine,
      startLine: sameSideStart(
        thread.originalStartLine,
        thread.originalLine,
        thread.startSide,
        thread.side,
      ),
      exactOnly: true,
    };
  }
  return null;
};

/** The two blobs a rendered `DiffFile` shows; null for a side that has no file (added/deleted). */
export interface DiffSides {
  left: BlobRef | null;
  right: BlobRef | null;
}

/** The blobs a scope's diff of `file` has on each side (see `scopeRevs`). */
export const diffSides = (
  session: AnchorSession,
  scope: string,
  file: Pick<DiffFile, "path" | "oldPath">,
): DiffSides => {
  const revs = scopeRevs(session, scope);
  return {
    left: file.oldPath === null ? null : { rev: revs.base, path: file.oldPath },
    right: file.path === null ? null : { rev: revs.head, path: file.path },
  };
};

const sameBlob = (a: BlobRef, b: BlobRef): boolean => a.rev === b.rev && a.path === b.path;

/** A thread's resolved position in the rendered diff's own coordinates. */
export interface Placement {
  thread: ReviewThreadPayload;
  side: Side;
  line: number;
  startLine: number | null;
}

/**
 * Answers a line-map request, or undefined while it is still loading. Only
 * ever called for a (from, to) pair `lineMapRequests` listed.
 */
export type LineMapLookup = (from: BlobRef, to: BlobRef) => LineMapPayload | undefined;

/**
 * Places one anchored thread on the diff: a `Placement`, null when its line is
 * not in this diff's blobs, or undefined while the needed line map is still
 * loading (the caller renders nothing for it yet — never a guess).
 */
export const placeAnchor = (
  thread: ReviewThreadPayload,
  source: AnchorSource,
  sides: DiffSides,
  lookup: LineMapLookup,
): Placement | null | undefined => {
  const target = source.side === "RIGHT" ? sides.right : sides.left;
  if (!target) return null;
  const identity = { thread, side: source.side, line: source.line, startLine: source.startLine };
  if (sameBlob(source, target)) return identity;
  const map = lookup(source, target);
  if (map === undefined) return undefined;
  if (map.status === "same") return identity;
  if (map.status === "absent" || source.exactOnly) return null;
  const line = mapLine(map.hunks, source.line);
  if (line === null) return null;
  // A range whose start did not survive shrinks to its (surviving) end line
  // rather than sweeping rows whose content the comment never covered.
  const start = source.startLine === null ? null : mapLine(map.hunks, source.startLine);
  return { thread, side: source.side, line, startLine: start === null ? null : start };
};

/** The distinct (from, to) blob pairs placing `threads` on `sides` will ask for. */
export const lineMapRequests = (
  threads: readonly ReviewThreadPayload[],
  session: AnchorSession,
  sides: DiffSides,
): { from: BlobRef; to: BlobRef }[] => {
  const seen = new Set<string>();
  const requests: { from: BlobRef; to: BlobRef }[] = [];
  for (const thread of threads) {
    const source = anchorSource(thread, session);
    if (!source) continue;
    const target = source.side === "RIGHT" ? sides.right : sides.left;
    if (!target || sameBlob(source, target)) continue;
    const key = `${source.rev}\0${source.path}\0${target.rev}\0${target.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    requests.push({ from: { rev: source.rev, path: source.path }, to: target });
  }
  return requests;
};

/** The `side:line` key the diff rows look threads up by. */
export const anchorKey = (side: Side, line: number): string => `${side}:${line}`;

/** Everything a diff pane needs to draw one file's threads. */
export interface ThreadPlacements {
  /** Threads hosted by each `side:line` row, in payload order. */
  groups: Map<string, ReviewThreadPayload[]>;
  /** Every `side:line` inside a placed multi-line range (end line included). */
  ranges: Set<string>;
  /** Each placed thread's position, by thread id. */
  byId: Map<string, Placement>;
  /** LINE threads of this file with no row in this diff (outdated, mapped away, hidden by context/whitespace, or unknown original commit). */
  unplaced: ReviewThreadPayload[];
  /** True while at least one thread awaits its line map (it is in neither list yet). */
  pending: boolean;
}

/**
 * The `side:line` keys of every row a `DiffFile` actually has — what a
 * placement must land on to be drawn. A context setting or the whitespace
 * toggle (`-w`) drops rows without renumbering the rest, so a thread whose
 * line is correct but absent goes to `unplaced` rather than nowhere.
 */
export const presentRows = (hunks: DiffFile["hunks"]): Set<string> => {
  const keys = new Set<string>();
  for (const hunk of hunks) {
    for (const row of hunk.lines) {
      if (row.oldNumber !== null && row.type !== "add") keys.add(anchorKey("LEFT", row.oldNumber));
      if (row.newNumber !== null) keys.add(anchorKey("RIGHT", row.newNumber));
    }
  }
  return keys;
};

/**
 * Places `threads` (this file's LINE threads — the caller filters by path
 * and drops FILE threads, which have their own block) on the diff described
 * by `sides`, keeping only placements whose end line is one of `present`'s
 * rows (see `presentRows`).
 */
export const placeThreads = (
  threads: readonly ReviewThreadPayload[],
  session: AnchorSession,
  sides: DiffSides,
  lookup: LineMapLookup,
  present: ReadonlySet<string>,
): ThreadPlacements => {
  const groups = new Map<string, ReviewThreadPayload[]>();
  const ranges = new Set<string>();
  const byId = new Map<string, Placement>();
  const unplaced: ReviewThreadPayload[] = [];
  let pending = false;
  for (const thread of threads) {
    if (thread.subjectType === "FILE") continue;
    const source = anchorSource(thread, session);
    const placed = source ? placeAnchor(thread, source, sides, lookup) : null;
    if (placed === undefined) {
      pending = true;
      continue;
    }
    if (placed === null || !present.has(anchorKey(placed.side, placed.line))) {
      unplaced.push(thread);
      continue;
    }
    byId.set(thread.id, placed);
    const key = anchorKey(placed.side, placed.line);
    const bucket = groups.get(key);
    if (bucket) bucket.push(thread);
    else groups.set(key, [thread]);
    if (placed.startLine !== null) {
      for (let n = placed.startLine; n <= placed.line; n++) ranges.add(anchorKey(placed.side, n));
    }
  }
  return { groups, ranges, byId, unplaced, pending };
};

/** The threads anchored to one side+line, given a `ThreadPlacements.groups`. */
export const threadsAt = (
  groups: Map<string, ReviewThreadPayload[]>,
  side: Side,
  line: number,
): ReviewThreadPayload[] => groups.get(anchorKey(side, line)) ?? [];

/** An empty placement result — what a pane holds before threads load. */
export const NO_PLACEMENTS: ThreadPlacements = {
  groups: new Map(),
  ranges: new Set(),
  byId: new Map(),
  unplaced: [],
  pending: false,
};
