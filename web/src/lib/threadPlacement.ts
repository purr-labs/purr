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
//
// Paths: GitHub names a thread by the file's HEAD path. In a scope before a
// later rename the same file is on screen under its OLD name, so threads are
// matched to a diff by `pathAtScope` (the head path walked back through the
// renames of the commits after the scope), never by the display path alone.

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

/**
 * A PR commit as the placement rule sees it: its oid and, when the session
 * carries them, the files it touched — `path` after the commit, `oldPath`
 * before it (equal unless renamed), and the blob the commit left at `path`.
 * `SessionPayload.commits` (CommitView[]) satisfies this; a bare `{ oid }`
 * list does too, and simply answers "unknown" to every blob/rename question.
 */
export interface AnchorCommit {
  oid: string;
  files?: readonly { path: string; oldPath: string; blob: string }[];
}

/** The session facts the anchor rule needs. */
export type AnchorSession = Pick<SessionPayload, "base" | "head" | "headFiles"> & {
  commits: readonly AnchorCommit[];
};

const commitIndex = (session: AnchorSession, oid: string): number =>
  session.commits.findIndex((commit) => commit.oid === oid);

/**
 * Whether `rev` is one the server will map lines for (`requireKnownRev`): the
 * PR's base, head, or one of its commits. An outdated thread's
 * `originalCommit` fails this after a force-push rewrote the branch — the
 * blob is gone from the PR, so the thread is unplaceable outright rather
 * than a request that 400s.
 */
const isKnownRev = (session: AnchorSession, rev: string): boolean =>
  rev === session.head || rev === session.base || commitIndex(session, rev) !== -1;

/**
 * The blob of `path` at `rev`, when the session already knows it: head's
 * from `headFiles`; a PR commit's (or a commit's parent's, the `<oid>^`
 * form) from the last commit up to it that touched `path`. Undefined when
 * the answer is not in hand — the file was untouched since the base (its
 * blob there is not in the payload), or the rev is not a PR commit — so the
 * caller asks the server instead. Never guesses.
 */
export const knownBlob = (
  session: AnchorSession,
  rev: string,
  path: string,
): string | undefined => {
  if (rev === session.head) return session.headFiles.find((file) => file.path === path)?.blob;
  const parent = rev.endsWith("^");
  const index = commitIndex(session, parent ? rev.slice(0, -1) : rev);
  if (index === -1) return undefined;
  for (let i = parent ? index - 1 : index; i >= 0; i--) {
    const files = session.commits[i]!.files;
    if (!files) return undefined;
    const touched = files.find((file) => file.path === path);
    if (touched) return touched.blob;
    // Renamed away from `path` here: `path` does not exist at this rev or
    // later, but its blob is not a question with a useful answer — stop.
    if (files.some((file) => file.oldPath === path && file.path !== path)) return undefined;
  }
  return undefined;
};

/**
 * The path a HEAD file had at `scope`'s head-side rev: the head path, walked
 * back through the renames of every commit AFTER that rev (in PR order). The
 * head path itself for the head and since scopes, and for a rev the session
 * does not know.
 *
 * Accepted gap: a "rename" git's `-M` similarity detection does not report
 * (the per-commit name-status shows an add + a delete, e.g. a move that also
 * rewrote most of the file) is invisible here, exactly as it is to GitHub's
 * own file list — the two names are treated as two files, and a thread on
 * the new name is not carried onto the old one's earlier-scope diff (it lands
 * in that scope's unplaced block for the new name, never on a wrong row).
 */
export const pathAtScope = (session: AnchorSession, scope: string, headPath: string): string => {
  const { head } = scopeRevs(session, scope);
  if (head === session.head) return headPath;
  const index = commitIndex(session, head);
  if (index === -1) return headPath;
  let path = headPath;
  for (let i = session.commits.length - 1; i > index; i--) {
    const renamed = session.commits[i]!.files?.find(
      (file) => file.path === path && file.oldPath !== file.path,
    );
    if (renamed) path = renamed.oldPath;
  }
  return path;
};

/** The inverse of `pathAtScope`: a scope-local path's name at HEAD, through the renames after the scope. */
export const headPathOf = (session: AnchorSession, scope: string, scopePath: string): string => {
  const { head } = scopeRevs(session, scope);
  if (head === session.head) return scopePath;
  const index = commitIndex(session, head);
  if (index === -1) return scopePath;
  let path = scopePath;
  for (let i = index + 1; i < session.commits.length; i++) {
    const renamed = session.commits[i]!.files?.find(
      (file) => file.oldPath === path && file.path !== file.oldPath,
    );
    if (renamed) path = renamed.path;
  }
  return path;
};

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
 * knowable), an outdated thread with no original commit (a synthetic one),
 * or one whose original commit a force-push removed from the PR.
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
      // The blob at the ORIGINAL commit lives under the file's name AS OF
      // that commit — a later rename gives the thread its head path.
      path: pathAtScope(session, thread.originalCommit, thread.path),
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

/**
 * What the session alone can say about two blobs: `"same"`, `"differ"`, or
 * undefined when either is not in hand (see `knownBlob`). Saves the server
 * round-trip for the common cases — a file untouched between a thread's
 * commit and the scope's, or an outdated thread whose original blob is
 * demonstrably not the one on screen.
 */
const knownRelation = (
  session: AnchorSession,
  a: BlobRef,
  b: BlobRef,
): "same" | "differ" | undefined => {
  const blobA = knownBlob(session, a.rev, a.path);
  const blobB = knownBlob(session, b.rev, b.path);
  if (blobA === undefined || blobB === undefined) return undefined;
  return blobA === blobB ? "same" : "differ";
};

/** A thread's resolved position in the rendered diff's own coordinates. */
export interface Placement {
  thread: ReviewThreadPayload;
  side: Side;
  /** The row the thread card hangs under (the range END). */
  line: number;
  /**
   * The range start, ONLY when the whole `startLine..line` range survived
   * into this blob contiguously — what a suggestion may treat as the text it
   * replaces. Null for a single-line thread, and for a mapped range that
   * lost rows or gained inserted ones (see `rangeLines`).
   */
  startLine: number | null;
  /**
   * Every row of this blob that IS a line of the commented range, `line`
   * included — the rows to shade. Mapped individually: an insertion inside
   * the range on this side is not commented text and is not listed.
   */
  rangeLines: number[];
}

/**
 * Answers a line-map request: the payload, undefined while it is still
 * loading, or `"failed"` when its request errored. Only ever called for a
 * (from, to) pair `lineMapRequests` listed.
 */
export type LineMapLookup = (from: BlobRef, to: BlobRef) => LineMapPayload | "failed" | undefined;

const consecutive = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * Places one anchored thread on the diff: a `Placement`; null when its line
 * is not in this diff's blobs; `"pending"` while the needed line map is still
 * loading; `"failed"` when that map's request errored. The caller renders
 * nothing on a row for the last two — never a guess.
 */
export const placeAnchor = (
  thread: ReviewThreadPayload,
  source: AnchorSource,
  sides: DiffSides,
  session: AnchorSession,
  lookup: LineMapLookup,
): Placement | null | "pending" | "failed" => {
  const target = source.side === "RIGHT" ? sides.right : sides.left;
  if (!target) return null;
  const identity = (): Placement => ({
    thread,
    side: source.side,
    line: source.line,
    startLine: source.startLine,
    rangeLines: consecutive(source.startLine ?? source.line, source.line),
  });
  if (sameBlob(source, target)) return identity();
  const known = knownRelation(session, source, target);
  if (known === "same") return identity();
  // Exact-only (outdated) threads need nothing but blob equality: a known
  // difference settles it without a request, and a map that isn't `same`
  // is a no regardless of its hunks.
  if (known === "differ" && source.exactOnly) return null;
  const map = lookup(source, target);
  if (map === undefined) return "pending";
  if (map === "failed") return "failed";
  if (map.status === "same") return identity();
  if (map.status === "absent" || source.exactOnly) return null;
  const line = mapLine(map.hunks, source.line);
  if (line === null) return null;
  const rangeLines: number[] = [];
  for (let n = source.startLine ?? source.line; n <= source.line; n++) {
    const mapped = mapLine(map.hunks, n);
    if (mapped !== null) rangeLines.push(mapped);
  }
  // The range keeps a start only when every source row survived AND nothing
  // was inserted between them here (mapped rows are then consecutive).
  const sourceRows = source.line - (source.startLine ?? source.line) + 1;
  const complete =
    source.startLine !== null &&
    rangeLines.length === sourceRows &&
    rangeLines.every((row, i) => row === rangeLines[0]! + i);
  return {
    thread,
    side: source.side,
    line,
    startLine: complete ? rangeLines[0]! : null,
    rangeLines,
  };
};

/**
 * The distinct (from, to) blob pairs placing `threads` on `sides` will ask
 * the server for — none for a pair the session can already relate (see
 * `knownRelation`), and none for an outdated thread whose original blob is
 * known to differ from the one on screen.
 */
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
    const known = knownRelation(session, source, target);
    if (known === "same" || (known === "differ" && source.exactOnly)) continue;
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
  /** Every `side:line` that is a commented row of a placed thread's range (see `Placement.rangeLines`). */
  ranges: Set<string>;
  /** Each placed thread's position, by thread id. */
  byId: Map<string, Placement>;
  /**
   * LINE threads of this file with no row in this diff: outdated, mapped
   * away, hidden by context/whitespace, unknown original commit — and the
   * ones in `failed`, whose map could not be fetched.
   */
  unplaced: ReviewThreadPayload[];
  /** Ids of threads still awaiting their line map — in neither `groups` nor `unplaced` yet. */
  pending: string[];
  /** Ids of threads whose line-map request errored (also listed in `unplaced`). */
  failed: string[];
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
 * Places `threads` (this file's LINE threads — the caller matches them to
 * the file by `pathAtScope` and drops FILE threads, which have their own
 * block) on the diff described by `sides`, keeping only placements whose end
 * line is one of `present`'s rows (see `presentRows`).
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
  const pending: string[] = [];
  const failed: string[] = [];
  for (const thread of threads) {
    if (thread.subjectType === "FILE") continue;
    const source = anchorSource(thread, session);
    const placed = source ? placeAnchor(thread, source, sides, session, lookup) : null;
    if (placed === "pending") {
      pending.push(thread.id);
      continue;
    }
    if (placed === "failed") {
      failed.push(thread.id);
      unplaced.push(thread);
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
    if (placed.rangeLines.length > 1) {
      for (const row of placed.rangeLines) ranges.add(anchorKey(placed.side, row));
    }
  }
  return { groups, ranges, byId, unplaced, pending, failed };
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
  pending: [],
  failed: [],
};
