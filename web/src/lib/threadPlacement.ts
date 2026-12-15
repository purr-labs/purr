// Where a review thread renders in a diff — the ONE rule, shared by the diff
// panes (single-file and folder view, unified and split) and the review
// inbox's excerpt, so they can never disagree.
//
// A GitHub LINE thread is a comment on the content of one line of one
// specific blob:
//   - RIGHT: `path` as of `originalCommit`, at `originalLine` — and, while
//     the thread is not outdated, GitHub's `line` is that same content's
//     position in the thread's `commit` (normally the PR HEAD: the
//     base..head diff's right side).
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
// A RIGHT anchor whose blob is a diff's LEFT side — the scope DELETES the
// commented content (a later commit, a range starting after it, `since:`) —
// sits on that deleted row. Exact blob only, for live threads too: a live
// thread's content maps onto the RIGHT side, never across.
//
// A live RIGHT thread's `line` is numbered in its root comment's `commit`:
// head, except for a comment posted at an earlier commit, until the next push.
//
// Paths: GitHub names a thread by the file's HEAD path. In a scope before a
// later rename the same file is on screen under its OLD name, so threads are
// matched to a diff by `pathAtScope` (the head path walked back through the
// renames of the commits after the scope), never by the display path alone.

import type {
  CheckAnnotationLevel,
  CheckAnnotationPayload,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffResponse,
  LineMapPayload,
  ReviewThreadPayload,
  SessionPayload,
  Side,
} from "@purr/api-types";

import { isPrRev } from "@purr/scope";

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
  left: string;
  files?: readonly { path: string; oldPath: string; blob: string }[];
  /** First parent first; absent (an older payload) means the history is not known. */
  parents?: readonly string[];
}

/** The session facts the anchor rule needs. */
export type AnchorSession = Pick<SessionPayload, "base" | "head" | "headFiles" | "sinceRevs"> & {
  commits: readonly AnchorCommit[];
  snapshotId?: string;
};

const commitIndex = (session: AnchorSession, oid: string): number =>
  session.commits.findIndex((commit) => commit.oid === oid);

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
  // Exact, not a guess, by two invariants: a commit's `files` are its changes
  // against its FIRST parent (the server's `git show --first-parent`, merges
  // included — src/git.ts filesInCommit), and the walk only steps from a
  // commit to the list's previous one when that IS its first parent. Past a
  // merge whose first parent is some other commit — or a commit whose parents
  // the payload doesn't carry — the blob is not in hand; the server is asked.
  const firstParentIsPrevious = (i: number): boolean => {
    const parents = session.commits[i]!.parents;
    return parents !== undefined && parents[0] === session.commits[i - 1]?.oid;
  };
  if (parent && !firstParentIsPrevious(index)) return undefined;
  for (let i = parent ? index - 1 : index; i >= 0; i--) {
    if (i < (parent ? index - 1 : index) && !firstParentIsPrevious(i + 1)) return undefined;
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

const scopePathMemo = new WeakMap<AnchorSession, Map<string, Map<string, string>>>();

/**
 * `pathAtScope`, remembered per session object and scope. Matching annotations
 * to a file asks it for every annotation, in every mounted file body: with
 * hundreds of annotations and a long PR the rename walk dominated folder view.
 * Keyed on the session object's identity, so a refreshed session (a new object)
 * never reads a stale answer, and a dropped one takes its entries with it.
 */
export const pathAtScopeCached = (
  session: AnchorSession,
  scope: string,
  headPath: string,
): string => {
  let byScope = scopePathMemo.get(session);
  if (!byScope) scopePathMemo.set(session, (byScope = new Map()));
  let byPath = byScope.get(scope);
  if (!byPath) byScope.set(scope, (byPath = new Map()));
  let scopePath = byPath.get(headPath);
  if (scopePath === undefined)
    byPath.set(headPath, (scopePath = pathAtScope(session, scope, headPath)));
  return scopePath;
};

/**
 * Resolves an annotation's path in the current view scope.
 * If the annotation is from the PR head, maps its path to the scope via `pathAtScopeCached`;
 * otherwise returns its own path verbatim.
 */
export const annotationPathInView = (
  item: { sourceRev: string; annotation: { path: string } },
  session: AnchorSession,
  scope: string,
): string =>
  item.sourceRev === session.head
    ? pathAtScopeCached(session, scope, item.annotation.path)
    : item.annotation.path;

/**
 * Returns the last commit in the PR up to `headCommitOid` that modified `headPath`.
 * For a review comment written while a merge commit (or unrelated commit) was PR HEAD,
 * this finds the historical commit that actually modified the file, so "View commit"
 * can open a diff that actually contains the file instead of "No textual diff".
 */
export const lastTouchingCommit = <
  C extends { oid: string; files?: readonly { path: string; oldPath?: string }[] },
>(
  session: (AnchorSession & { commits: readonly C[] }) | undefined,
  headCommitOid: string | null,
  headPath: string,
): C | undefined => {
  if (!session || !headCommitOid) return undefined;
  const index = commitIndex(session, headCommitOid);
  if (index === -1) return undefined;
  for (let i = index; i >= 0; i--) {
    const commit = session.commits[i]!;
    if (!commit.files) return undefined;
    const path = pathAtScope(session, commit.oid, headPath);
    if (commit.files.some((f) => f.path === path || f.oldPath === path)) {
      return commit;
    }
  }
  return undefined;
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
      // GitHub numbers a live thread's `line` in its root comment's `commit`
      // — head, except for a comment posted at an earlier commit, until the
      // next push moves it. A commit the PR no longer has means head.
      const rev =
        // `typeof`: a review payload cached before `commit` existed has none.
        typeof thread.commit === "string" && isPrRev(session, thread.commit, session.sinceRevs)
          ? thread.commit
          : session.head;
      return {
        rev,
        path: rev === session.head ? thread.path : pathAtScope(session, rev, thread.path),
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
  // `isPrRev` — a revision the server maps lines for — fails for an
  // `originalCommit` a force-push removed from the PR: its blob is gone, so
  // the thread is unplaceable outright rather than a request that 400s.
  if (
    thread.side === "RIGHT" &&
    thread.originalCommit !== null &&
    thread.originalLine !== null &&
    isPrRev(session, thread.originalCommit, session.sinceRevs)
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

/**
 * Why a LINE thread has no row in a diff — each one a different fact about
 * the code, and the "not in this view" block says which:
 *  - `not-in-blob`: the commented line is not in this scope's blob on that
 *    side (added/changed by a later commit, or the side has no file here);
 *  - `outdated-elsewhere`: an outdated thread whose original blob is not the
 *    one on screen (it renders in its original commit's own scope);
 *  - `original-gone`: an outdated thread whose original commit a force-push
 *    removed from the PR — no blob of it exists here at all;
 *  - `left-outdated`: an outdated LEFT-side thread, whose base-at-the-time
 *    blob is not knowable;
 *  - `left-no-line`: a LEFT-side thread GitHub reports with no line at all —
 *    not outdated, simply unanchored on the old side;
 *  - `map-failed`: the line-map request errored;
 *  - `lines-failed`: the context-rows request (`GET .../lines`) errored, so
 *    the row that would have hosted it never arrived;
 *  - `expand-too-far`: expanding around it would mean asking for more lines
 *    than the server serves in one request (`MAX_CONTEXT_LINES`);
 *  - `no-blob`: the context rows came back and the blob has no such line —
 *    it ends before it, or that version could not be read;
 *  - `binary-file`: the file is binary in this scope, so it has no rows;
 *  - `deleted-file`: this scope deletes the file, so there is no head-side
 *    blob to expand context from;
 *  - `no-row`: the line IS in this blob but this diff has no row for it and
 *    none could be added (the file has no rendered rows here at all).
 * A thread on a line the CONTEXT SETTING merely left out is none of these —
 * it is `hidden`, and the pane expands context around it (`contextRegions`).
 * Which of the post-expansion reasons applies is the PANE's call (only it
 * knows each region's fate); `settleHidden` takes that verdict as an
 * argument.
 */
export type UnplacedReason =
  | "not-in-blob"
  | "outdated-elsewhere"
  | "original-gone"
  | "left-outdated"
  | "left-no-line"
  | "map-failed"
  | "lines-failed"
  | "expand-too-far"
  | "no-blob"
  | "binary-file"
  | "deleted-file"
  | "no-row";

/** Why `anchorSource` answered null for a LINE thread. */
export const unplaceableReason = (
  thread: ReviewThreadPayload,
  session: AnchorSession,
): UnplacedReason => {
  // A LEFT anchor is refused for two DIFFERENT facts, and the block must not
  // call the second one "outdated": an outdated LEFT thread's base-at-the-time
  // blob is unknowable, while a thread GitHub reports as current (`isOutdated`
  // false) with `line: null` simply has no old-side line to place.
  if (thread.side === "LEFT") return thread.isOutdated ? "left-outdated" : "left-no-line";
  if (
    thread.originalCommit !== null &&
    !isPrRev(session, thread.originalCommit, session.sinceRevs)
  ) {
    return "original-gone";
  }
  return "not-in-blob";
};

/** The two blobs a rendered `DiffFile` shows; null for a side that has no file (added/deleted). */
export interface DiffSides {
  left: BlobRef | null;
  right: BlobRef | null;
}

/**
 * The blobs `file`'s rows show on each side: its paths at the revs of the
 * diff response it came from (`DiffResponse.revs`). Everything drawn on the
 * rows (placements, context rows, highlighting) is read at these, never at
 * the scope's current revs, which a push moves before the diff refetches.
 * Null without a diff (`revs` null): nothing can be placed against rows
 * that are not there, so every placement waits, as before the session loads.
 */
export const diffSides = (
  revs: DiffResponse["revs"] | null,
  file: Pick<DiffFile, "path" | "oldPath">,
): DiffSides | null => {
  if (revs === null) return null;
  return {
    left: file.oldPath === null ? null : { rev: revs.left, path: file.oldPath },
    right: file.path === null ? null : { rev: revs.right, path: file.path },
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

/** A thread's (or anchored item's) resolved position in the rendered diff's own coordinates. */
export interface Placement<T = ReviewThreadPayload> {
  /** What was placed: a review thread, or any other anchored item (a CI annotation). */
  item: T;
  side: Side;
  /** The row the card hangs under (the range END). */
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
 * The first row of a placed range, for labelling it: `startLine` when the range
 * survived whole, else the first of its mapped rows. Null for a single row.
 */
export const placedRangeStart = <T>(placement: Placement<T>): number | null => {
  const start = placement.startLine ?? Math.min(...placement.rangeLines, placement.line);
  return start !== placement.line ? start : null;
};

/**
 * Answers a line-map request: the payload, undefined while it is still
 * loading, or `"failed"` when its request errored. Only ever called for a
 * (from, to) pair `lineMapRequests` listed.
 */
export type LineMapLookup = (from: BlobRef, to: BlobRef) => LineMapPayload | "failed" | undefined;

const consecutive = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * Places one anchored item on the diff: a `Placement`; an `UnplacedReason`
 * when its line is not in this diff's blobs; `"pending"` while the needed
 * line map is still loading; `"failed"` when that map's request errored. The
 * caller renders nothing on a row for the last two — never a guess.
 */
export const placeAnchor = <T = ReviewThreadPayload>(
  item: T,
  source: AnchorSource,
  sides: DiffSides,
  session: AnchorSession,
  lookup: LineMapLookup,
): Placement<T> | UnplacedReason | "pending" | "failed" => {
  const target = source.side === "RIGHT" ? sides.right : sides.left;
  const deleted = deletedSide(source, sides, session);
  const exactOn = (side: Side): Placement<T> => ({
    item,
    side,
    line: source.line,
    startLine: source.startLine,
    rangeLines: consecutive(source.startLine ?? source.line, source.line),
  });
  const exactness = (blob: BlobRef | null): BlobExactness =>
    blobExactness(source, blob, session, lookup, true);
  if (source.exactOnly) {
    // Exact-only (outdated) threads need nothing but blob equality: a known
    // difference settles it without a request, and a map that isn't `same`
    // is a no regardless of its hunks.
    const own = exactness(target);
    if (own === "same") return exactOn(source.side);
    const onDeleted = exactness(deleted);
    if (onDeleted === "same") return exactOn("LEFT");
    if (own === "pending" || onDeleted === "pending") return "pending";
    if (own === "failed" || onDeleted === "failed") return "failed";
    return own === "none" || own === "absent" ? "not-in-blob" : "outdated-elsewhere";
  }
  // A live anchor maps across unchanged lines; failing that, it may still be
  // exactly this diff's deleted side — asked of the session only, never a
  // request (see `lineMapRequests`).
  const orDeleted = (reason: UnplacedReason): Placement<T> | UnplacedReason =>
    blobExactness(source, deleted, session, lookup, false) === "same" ? exactOn("LEFT") : reason;
  if (!target) return orDeleted("not-in-blob");
  if (sameBlob(source, target)) return exactOn(source.side);
  if (knownRelation(session, source, target) === "same") return exactOn(source.side);
  const map = lookup(source, target);
  if (map === undefined) return "pending";
  if (map === "failed") return "failed";
  if (map.status === "same") return exactOn(source.side);
  if (map.status === "absent") return orDeleted("not-in-blob");
  const line = mapLine(map.hunks, source.line);
  if (line === null) return orDeleted("not-in-blob");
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
    item,
    side: source.side,
    line,
    startLine: complete ? rangeLines[0]! : null,
    rangeLines,
  };
};

/**
 * The diff side a RIGHT anchor's content sits on when this diff DELETES it:
 * the LEFT blob. Never the PR base itself — GitHub only anchors a RIGHT line
 * inside a base...commit hunk, so no RIGHT anchor's blob is ever base's, and
 * the head scope's base side needs no question asked.
 */
const deletedSide = (
  source: AnchorSource,
  sides: DiffSides,
  session: AnchorSession,
): BlobRef | null =>
  source.side === "RIGHT" && sides.left && sides.left.rev !== session.base ? sides.left : null;

/** Whether a blob IS the anchor's: `none` when the side has no file, `absent` for a binary/missing pair. */
type BlobExactness = "same" | "differ" | "absent" | "none" | "pending" | "failed";

/**
 * Exact blob equality between an anchor and one side of a diff — by rev and
 * path, then what the session knows, then (only when `ask`) the line map's
 * `same`. Without `ask`, an unknown relation is `differ`.
 */
const blobExactness = (
  source: BlobRef,
  blob: BlobRef | null,
  session: AnchorSession,
  lookup: LineMapLookup,
  ask: boolean,
): BlobExactness => {
  if (!blob) return "none";
  if (sameBlob(source, blob)) return "same";
  const known = knownRelation(session, source, blob);
  if (known !== undefined) return known;
  if (!ask) return "differ";
  const map = lookup(source, blob);
  if (map === undefined) return "pending";
  if (map === "failed") return "failed";
  return map.status === "same" ? "same" : map.status === "absent" ? "absent" : "differ";
};

/**
 * The distinct (from, to) blob pairs placing `anchors` on `sides` will ask
 * the server for — none for a pair the session can already relate (see
 * `knownRelation`), and none for an outdated thread whose original blob is
 * known to differ from the one on screen.
 */
export const lineMapRequestsForAnchors = (
  anchors: readonly AnchorSource[],
  session: AnchorSession,
  sides: DiffSides,
): { from: BlobRef; to: BlobRef }[] => {
  const seen = new Set<string>();
  const requests: { from: BlobRef; to: BlobRef }[] = [];
  const request = (source: BlobRef, target: BlobRef): void => {
    const key = `${source.rev}\0${source.path}\0${target.rev}\0${target.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    requests.push({ from: { rev: source.rev, path: source.path }, to: target });
  };
  for (const source of anchors) {
    const target = source.side === "RIGHT" ? sides.right : sides.left;
    if (target && sameBlob(source, target)) continue;
    if (target) {
      const known = knownRelation(session, source, target);
      if (known === "same") continue;
      if (!(known === "differ" && source.exactOnly)) request(source, target);
    }
    // An exact-only anchor may instead be this diff's deleted side (see
    // `placeAnchor`); a live one only ever checks that side against the session.
    const deleted = deletedSide(source, sides, session);
    if (source.exactOnly && deleted && !sameBlob(source, deleted)) {
      if (knownRelation(session, source, deleted) === undefined) request(source, deleted);
    }
  }
  return requests;
};

/** The same for review threads: each thread's anchor, where it has one. */
export const lineMapRequests = (
  threads: readonly ReviewThreadPayload[],
  session: AnchorSession,
  sides: DiffSides,
): { from: BlobRef; to: BlobRef }[] =>
  lineMapRequestsForAnchors(
    threads.flatMap((thread) => anchorSource(thread, session) ?? []),
    session,
    sides,
  );

/** Builds an AnchorSource for a CI check annotation anchored to sourceRev. */
export const annotationAnchor = (
  annotation: Pick<CheckAnnotationPayload, "path" | "startLine" | "endLine">,
  sourceRev: string,
): AnchorSource => ({
  rev: sourceRev,
  path: annotation.path,
  side: "RIGHT",
  line: annotation.endLine,
  startLine: annotation.startLine === annotation.endLine ? null : annotation.startLine,
  exactOnly: false,
});

/** Line map requests for a list of annotations, each anchored to its own sourceRev. */
export const annotationLineMapRequests = (
  items: readonly { annotation: CheckAnnotationPayload; sourceRev: string }[],
  session: AnchorSession,
  sides: DiffSides,
): { from: BlobRef; to: BlobRef }[] => {
  const anchors = items.map((item) => annotationAnchor(item.annotation, item.sourceRev));
  return lineMapRequestsForAnchors(anchors, session, sides);
};

export interface PlacedAnnotationItem {
  annotation: CheckAnnotationPayload;
  sourceRev: string;
  provenance: "head" | "commit" | null;
}

export interface UnplacedAnnotation {
  annotation: CheckAnnotationPayload;
  reason: UnplacedReason;
  /**
   * The annotated range's end line in THIS view's blob, when the rule placed it
   * (`no-row`: the line exists here, the diff just has no row for it). Null when
   * it has no line here at all — the annotation's own lines are then the PR
   * head's, and must be labelled as such.
   */
  line: number | null;
  /** The first row of the placed range in this view's blob, alongside `line`; null for a single line. */
  startLine: number | null;
  sourceRev: string;
  provenance: "head" | "commit" | null;
}

export interface AnnotationPlacements {
  /** Annotations hosted by each `side:line` row, in payload order (RIGHT side only). */
  groups: Map<string, PlacedAnnotationItem[]>;
  /** Level-colored band for each `side:line` row (RIGHT side only). Highest level if multiple. */
  ranges: Map<string, CheckAnnotationLevel>;
  /** Each placed annotation's position, by annotation id. */
  byId: Map<string, Placement<CheckAnnotationPayload>>;
  /** Annotations not in this view (not in blob, map failed, or line not rendered in this diff). */
  unplaced: UnplacedAnnotation[];
  /** Ids still awaiting line map */
  pending: string[];
  /** Ids whose line map failed */
  failed: string[];
}

export const NO_ANNOTATION_PLACEMENTS: AnnotationPlacements = {
  groups: new Map(),
  ranges: new Map(),
  byId: new Map(),
  unplaced: [],
  pending: [],
  failed: [],
};

const LEVEL_SEVERITY: Record<CheckAnnotationLevel, number> = {
  FAILURE: 3,
  WARNING: 2,
  NOTICE: 1,
};

/**
 * Places CI check annotations on the diff described by `sides` and `present`.
 * Each annotation is placed against its own `sourceRev`.
 * Unlike threads, does not trigger context expansion: annotations on lines outside
 * the rendered hunks go straight to `unplaced` with `reason: "no-row"`.
 */
export const placeAnnotations = (
  items: readonly PlacedAnnotationItem[],
  session: AnchorSession,
  sides: DiffSides,
  lookup: LineMapLookup,
  present: ReadonlySet<string>,
): AnnotationPlacements => {
  const groups = new Map<string, PlacedAnnotationItem[]>();
  const ranges = new Map<string, CheckAnnotationLevel>();
  const byId = new Map<string, Placement<CheckAnnotationPayload>>();
  const unplaced: UnplacedAnnotation[] = [];
  const pending: string[] = [];
  const failed: string[] = [];

  for (const item of items) {
    const source = annotationAnchor(item.annotation, item.sourceRev);
    const placed = placeAnchor(item.annotation, source, sides, session, lookup);
    if (placed === "pending") {
      pending.push(item.annotation.id);
      continue;
    }
    if (placed === "failed") {
      failed.push(item.annotation.id);
      unplaced.push({
        annotation: item.annotation,
        reason: "map-failed",
        line: null,
        startLine: null,
        sourceRev: item.sourceRev,
        provenance: item.provenance,
      });
      continue;
    }
    if (typeof placed === "string") {
      unplaced.push({
        annotation: item.annotation,
        reason: placed,
        line: null,
        startLine: null,
        sourceRev: item.sourceRev,
        provenance: item.provenance,
      });
      continue;
    }
    const key = anchorKey(placed.side, placed.line);
    if (!present.has(key)) {
      // Placed, but row is not rendered: goes to unplaced with reason "no-row"
      // and placed.line without expanding context.
      unplaced.push({
        annotation: item.annotation,
        reason: "no-row",
        line: placed.line,
        startLine: placedRangeStart(placed),
        sourceRev: item.sourceRev,
        provenance: item.provenance,
      });
      continue;
    }
    byId.set(item.annotation.id, placed);
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);

    // Apply level-colored band for each line in rangeLines
    for (const line of placed.rangeLines) {
      const rowKey = anchorKey(placed.side, line);
      const existing = ranges.get(rowKey);
      if (!existing || LEVEL_SEVERITY[item.annotation.level] > LEVEL_SEVERITY[existing]) {
        ranges.set(rowKey, item.annotation.level);
      }
    }
  }

  return { groups, ranges, byId, unplaced, pending, failed };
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
  /** Why each thread in `unplaced` has no row, by thread id. */
  reasons: Map<string, UnplacedReason>;
  /** Set while the view can still change these placements (see `provisional`). */
  provisional?: true;
  /**
   * Threads the rule DID place whose row the rendered diff does not have —
   * the context setting (or `-w`) left the line out. Not unplaced: the pane
   * expands context around these (`contextRegions` → `spliceContext`) and
   * places again; only what still has no row after that is `no-row`.
   */
  hidden: Placement[];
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
  const reasons = new Map<string, UnplacedReason>();
  const hidden: Placement[] = [];
  const pending: string[] = [];
  const failed: string[] = [];
  for (const thread of threads) {
    if (thread.subjectType === "FILE") continue;
    const source = anchorSource(thread, session);
    const placed = source
      ? placeAnchor(thread, source, sides, session, lookup)
      : unplaceableReason(thread, session);
    if (placed === "pending") {
      pending.push(thread.id);
      continue;
    }
    if (placed === "failed") {
      failed.push(thread.id);
      unplaced.push(thread);
      reasons.set(thread.id, "map-failed");
      continue;
    }
    if (typeof placed === "string") {
      unplaced.push(thread);
      reasons.set(thread.id, placed);
      continue;
    }
    if (!present.has(anchorKey(placed.side, placed.line))) {
      // Placed, but the rendered diff has no such row: the caller expands
      // context around it (see `hidden`); if it never gains a row, `no-row`.
      hidden.push(placed);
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
  return { groups, ranges, byId, unplaced, reasons, hidden, pending, failed };
};

/**
 * Moves every `hidden` placement out of limbo — what a pane does once its
 * context expansion has run: `reasonFor` says why that thread's line still
 * has no row (the fate of the region that would have shown it: a failed
 * fetch, a blob that ends earlier, a file with no rows at all…), or
 * `"pending"` while its rows are still in flight — those stay listed as
 * still-locating rather than being called unplaceable.
 */
export const settleHidden = (
  placements: ThreadPlacements,
  reasonFor: (placement: Placement) => UnplacedReason | "pending" = () => "no-row",
): ThreadPlacements => {
  if (placements.hidden.length === 0) return placements;
  const reasons = new Map(placements.reasons);
  const unplaced = [...placements.unplaced];
  const pending = [...placements.pending];
  for (const placement of placements.hidden) {
    const reason = reasonFor(placement);
    if (reason === "pending") {
      pending.push(placement.item.id);
      continue;
    }
    unplaced.push(placement.item);
    reasons.set(placement.item.id, reason);
  }
  return { ...placements, unplaced, reasons, pending, hidden: [] };
};

/**
 * The same placements, marked provisional: for a view whose own payload can
 * still change them and has not arrived yet (a fetched scope's range view,
 * which can add revisions a thread is numbered at — `composeSession`'s
 * `sinceRevs`). Placed threads keep their rows for display; no thread is yet
 * known to have none (each reads as still locating); and nothing may act on
 * a row as final (a jump's landing waits).
 */
export const provisional = (placements: ThreadPlacements): ThreadPlacements => ({
  ...placements,
  unplaced: [],
  reasons: new Map(),
  pending: [...placements.pending, ...placements.unplaced.map((thread) => thread.id)],
  provisional: true,
});

/* -------------------------------------------------------- context expansion
 *
 * GitHub shows a comment on an unchanged line by expanding the hunk around
 * it. Here: a placed thread whose row the context setting left out gets a
 * synthetic hunk of `CONTEXT_RADIUS` rows either side, cut from the SCOPE's
 * blob (GET .../lines) and numbered exactly — between two hunks nothing
 * changed, so a new line `n` there is old line `n - delta`, where `delta` is
 * the net growth of the hunks before it — and merged into a neighbouring
 * hunk when they touch, so no row is ever shown twice.
 */

/** Rows either side of a hidden line that the synthetic hunk shows. */
export const CONTEXT_RADIUS = 3;

/**
 * The most lines one `GET .../lines` request may cover — the server's own
 * bound on the route (`MAX_BLAME_LINES` in src/server.ts, shared with blame),
 * mirrored here so a wider region is never REQUESTED: it would 400, and a
 * 400 leaves the thread with no rows at all. A region this wide can only come
 * from a genuinely huge multi-line thread; `contextRegions` drops it, and the
 * pane lists that thread as `expand-too-far` instead.
 */
export const MAX_CONTEXT_LINES = 2000;

/** A hunk's row counts on each side (context rows count on both). */
const hunkLengths = (hunk: DiffHunk): { old: number; new: number } => {
  let oldLen = 0;
  let newLen = 0;
  for (const row of hunk.lines) {
    if (row.oldNumber !== null && row.type !== "add") oldLen++;
    if (row.newNumber !== null) newLen++;
  }
  return { old: oldLen, new: newLen };
};

/**
 * Where a hunk ends on each side — the last line it covers — and the first
 * unchanged line after it. A side with NO rows (`@@ -5,2 +4,0 @@`: a pure
 * deletion, or the mirror insertion) has git's start pointing at the line
 * BEFORE the hunk, so that side ends at `start` and resumes at `start + 1`.
 */
const hunkSpan = (
  hunk: DiffHunk,
): { endOld: number; endNew: number; nextOld: number; nextNew: number } => {
  const len = hunkLengths(hunk);
  const endOld = len.old === 0 ? hunk.oldStart : hunk.oldStart + len.old - 1;
  const endNew = len.new === 0 ? hunk.newStart : hunk.newStart + len.new - 1;
  return { endOld, endNew, nextOld: endOld + 1, nextNew: endNew + 1 };
};

/**
 * The first line a hunk covers on each side — `hunkSpan`'s mirror, and the
 * position a side with NO rows occupies: `@@ -20,2 +19,0 @@` (a `-U0`
 * deletion) has nothing on the new side, and git's `newStart` names the line
 * BEFORE it, so the hunk sits at new 20 (`newStart + 1`) — exactly the
 * `nextNew` of whatever precedes it. Using this for both the sort and the
 * merge test keeps a zero-length side from ordering or joining wrongly.
 */
const hunkStart = (hunk: DiffHunk): { startOld: number; startNew: number } => {
  const len = hunkLengths(hunk);
  return {
    startOld: len.old === 0 ? hunk.oldStart + 1 : hunk.oldStart,
    startNew: len.new === 0 ? hunk.newStart + 1 : hunk.newStart,
  };
};

/** `new - old` for the unchanged lines AFTER the last hunk that ends before new line `n`. */
const deltaAtNew = (hunks: readonly DiffHunk[], n: number): number => {
  let delta = 0;
  for (const hunk of hunks) {
    const span = hunkSpan(hunk);
    if (span.endNew >= n) break;
    delta = span.nextNew - span.nextOld;
  }
  return delta;
};

/** `new - old` for the unchanged lines AFTER the last hunk that ends before old line `m`. */
const deltaAtOld = (hunks: readonly DiffHunk[], m: number): number => {
  let delta = 0;
  for (const hunk of hunks) {
    const span = hunkSpan(hunk);
    if (span.endOld >= m) break;
    delta = span.nextNew - span.nextOld;
  }
  return delta;
};

/** An inclusive range of NEW-side line numbers to fetch from the blob. */
export interface ContextRegion {
  from: number;
  to: number;
}

/**
 * The blob ranges (new-side numbering) that would give every `hidden`
 * placement a row: `CONTEXT_RADIUS` around each hidden line (a LEFT line is
 * converted through the hunk offsets — it is an unchanged line, so it has a
 * new number too), covering the whole range of a multi-line thread, merged
 * where they overlap or touch (`<= last.to + 1`: two regions one line apart
 * would render as two hunk heads with no gap between them). Rows the diff
 * already has are harmless to request; `spliceContext` skips them.
 *
 * No region ever spans more than `maxSpan` lines: a single thread's range
 * wider than that is dropped outright (the request would 400 — see
 * `MAX_CONTEXT_LINES`), and merging stops rather than grow past it.
 */
export const contextRegions = (
  hunks: readonly DiffHunk[],
  hidden: ReadonlyArray<Pick<Placement<unknown>, "side" | "line" | "rangeLines">>,
  radius = CONTEXT_RADIUS,
  maxSpan = MAX_CONTEXT_LINES,
): ContextRegion[] => {
  const regions: ContextRegion[] = [];
  for (const placement of hidden) {
    const rows = placement.rangeLines.length > 0 ? placement.rangeLines : [placement.line];
    const asNew = (line: number): number =>
      placement.side === "RIGHT" ? line : line + deltaAtOld(hunks, line);
    const lo = Math.min(...rows.map(asNew));
    const hi = Math.max(...rows.map(asNew));
    const region = { from: Math.max(1, lo - radius), to: hi + radius };
    if (region.to - region.from + 1 <= maxSpan) regions.push(region);
  }
  regions.sort((a, b) => a.from - b.from);
  const merged: ContextRegion[] = [];
  for (const region of regions) {
    const last = merged.at(-1);
    const to = last ? Math.max(last.to, region.to) : region.to;
    if (last && region.from <= last.to + 1 && to - last.from + 1 <= maxSpan) last.to = to;
    else merged.push({ ...region });
  }
  return merged;
};

/** A fetched region: `lines[i]` is new-side line `from + i` of the scope's blob. */
export interface FilledRegion {
  from: number;
  lines: readonly string[];
  /**
   * The old side's lines for the same rows, `lines[i]` being old line
   * `from + i`, when they can read differently: hidden whitespace shows a
   * re-indented line as an unchanged one (see `oldSideRequest`).
   */
  old?: { from: number; lines: readonly string[] };
}

/** Each hunk's new-side extent and the `new - old` offset after it (see `oldSideRequest`). */
export interface HunkNewSpan {
  /** Whether the hunk has rows on the new side at all. */
  hasNew: boolean;
  startNew: number;
  endNew: number;
  /** `new - old` for the unchanged lines after the hunk (`deltaAtNew`'s step). */
  delta: number;
}

/** `hunkNewSpans` once per hunks array: every region's `oldSideRequest` reads it. */
export const hunkNewSpans = (hunks: readonly DiffHunk[]): HunkNewSpan[] =>
  hunks.map((hunk) => {
    // One walk of the hunk's rows (`hunkSpan`/`hunkStart` would each take one).
    const len = hunkLengths(hunk);
    const endOld = len.old === 0 ? hunk.oldStart : hunk.oldStart + len.old - 1;
    const endNew = len.new === 0 ? hunk.newStart : hunk.newStart + len.new - 1;
    return {
      hasNew: len.new > 0,
      startNew: len.new === 0 ? hunk.newStart + 1 : hunk.newStart,
      endNew,
      delta: endNew + 1 - (endOld + 1),
    };
  });

/** `deltaAtNew`, over precomputed spans. */
const deltaAtNewOf = (spans: readonly HunkNewSpan[], n: number): number => {
  let delta = 0;
  for (const span of spans) {
    if (span.endNew >= n) break;
    delta = span.delta;
  }
  return delta;
};

/**
 * The old side's lines a new-side region's spliced rows need, or null when
 * its rows read the same on both sides. They differ only where the diff
 * hides whitespace (`DiffFile.whitespace`): an unchanged-looking line may be
 * re-indented, and its old side shows its own text (`DiffLine.oldText`).
 * Null too when no row is spliced, or the old span exceeds what one request
 * may ask for.
 */
export const oldSideRequest = (
  spans: readonly HunkNewSpan[],
  region: { from: number; to: number },
  oldBlob: { rev: string; path: string } | null,
  whitespace: DiffFile["whitespace"],
  maxSpan = MAX_CONTEXT_LINES,
): { rev: string; path: string; from: number; to: number } | null => {
  if (!oldBlob || whitespace === undefined) return null;
  // Only rows no hunk covers are spliced (see `spliceContext`), numbered on
  // the old side `n - delta`: monotonic across those rows, though not across
  // a hunk's own (its delta applies only after it). So the first and last
  // uncovered rows bound the old span.
  let first = region.from;
  let last = region.to;
  for (const span of spans) {
    if (span.hasNew && first >= span.startNew && first <= span.endNew) first = span.endNew + 1;
  }
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i]!;
    if (span.hasNew && last >= span.startNew && last <= span.endNew) last = span.startNew - 1;
  }
  if (first > last) return null;
  const from = Math.max(1, first - deltaAtNewOf(spans, first));
  const to = last - deltaAtNewOf(spans, last);
  if (to < from || to - from + 1 > maxSpan) return null;
  return { rev: oldBlob.rev, path: oldBlob.path, from, to };
};

/**
 * `file` with synthetic context hunks spliced in for `filled` regions: every
 * fetched line the diff does not already show becomes a context row numbered
 * `(n - delta, n)`; rows consecutive on BOTH sides form a hunk (a `-U0`
 * deletion between two fetched lines makes the old numbers jump — those rows
 * belong to two hunks, with git's deletion hunk ordered between them), and a
 * synthetic hunk that touches a real one is merged into it (rows
 * appended/prepended), so the table never shows a line twice and hunk heads
 * stay where git put them. Hunks made only of spliced rows carry
 * `synthetic: true`; any hunk that gained spliced rows carries
 * `expanded: true`, so its head can say so. Returns `file` itself when
 * nothing needed splicing.
 */
export const spliceContext = <F extends Pick<DiffFile, "hunks">>(
  file: F,
  filled: readonly FilledRegion[],
): F => {
  const present = new Set<number>();
  for (const hunk of file.hunks) {
    for (const row of hunk.lines) if (row.newNumber !== null) present.add(row.newNumber);
  }
  const synthetic: DiffHunk[] = [];
  for (const region of filled) {
    let current: DiffHunk | null = null;
    region.lines.forEach((text, i) => {
      const n = region.from + i;
      if (present.has(n)) {
        current = null;
        return;
      }
      present.add(n);
      const oldNumber = n - deltaAtNew(file.hunks, n);
      // The old side's own text, when hidden whitespace made it differ.
      const oldText = region.old?.lines[oldNumber - region.old.from];
      const row: DiffLine = {
        type: "context",
        oldNumber,
        newNumber: n,
        text,
        ...(oldText === undefined || oldText === text ? {} : { oldText }),
      };
      // Consecutive on BOTH sides, or a new hunk: with `-U0` hunks in play the
      // old numbers can jump between two adjacent new lines (the lines git
      // deleted in between), and those rows are not one contiguous run.
      const previous = current?.lines.at(-1);
      if (
        current &&
        previous &&
        previous.newNumber === n - 1 &&
        previous.oldNumber === row.oldNumber! - 1
      ) {
        current.lines.push(row);
      } else {
        current = {
          header: "",
          oldStart: row.oldNumber!,
          newStart: n,
          lines: [row],
          synthetic: true,
          expanded: true,
        };
        synthetic.push(current);
      }
    });
  }
  if (synthetic.length === 0) return file;
  const all = [...file.hunks.map((hunk) => ({ ...hunk, lines: [...hunk.lines] })), ...synthetic];
  // By the first line each side actually covers (`hunkStart`): a hunk with no
  // rows on one side sits AFTER the line git's start names there, so a pure
  // deletion orders between the context rows around it, not before them.
  all.sort((a, b) => {
    const left = hunkStart(a);
    const right = hunkStart(b);
    return left.startNew - right.startNew || left.startOld - right.startOld;
  });
  const merged: DiffHunk[] = [];
  for (const hunk of all) {
    const last = merged.at(-1);
    if (last) {
      const span = hunkSpan(last);
      const start = hunkStart(hunk);
      if (start.startNew === span.nextNew && start.startOld === span.nextOld) {
        const before = hunkLengths(last);
        last.lines.push(...hunk.lines);
        // A side git left EMPTY named the line before the hunk (`@@ -20,2
        // +19,0 @@`); now that spliced rows give it content, its start is the
        // first of them — otherwise the head reads one low on that side, and
        // `hunkSpan` would mis-place the next merge.
        if (before.new === 0) last.newStart = span.nextNew;
        if (before.old === 0) last.oldStart = span.nextOld;
        if (last.synthetic && !hunk.synthetic) {
          last.header = hunk.header;
          delete last.synthetic;
        }
        // Either side of a merge may be the spliced one; the head says
        // "context expanded" for both.
        if (hunk.expanded) last.expanded = true;
        continue;
      }
    }
    merged.push(hunk);
  }
  return { ...file, hunks: merged };
};

/** The threads anchored to one side+line, given a `ThreadPlacements.groups`. */
export const threadsAt = (
  groups: Map<string, ReviewThreadPayload[]>,
  side: Side,
  line: number,
): ReviewThreadPayload[] => groups.get(anchorKey(side, line)) ?? [];

const NO_ROW_ANNOTATIONS: readonly PlacedAnnotationItem[] = [];

/**
 * One row's annotations, read from both of its sides: the placement rule can
 * land an annotation on a deleted (LEFT) row when its blob is exactly what the
 * diff deletes, as it does threads. A row that looked only at RIGHT would drop
 * those silently — neither drawn nor listed as not in this view.
 */
export const annotationsAt = (
  placements: AnnotationPlacements,
  leftLine: number | null,
  rightLine: number | null,
): {
  items: readonly PlacedAnnotationItem[];
  left: CheckAnnotationLevel | undefined;
  right: CheckAnnotationLevel | undefined;
  /** The stronger of the two, for a unified row's single code cell. */
  strongest: CheckAnnotationLevel | undefined;
} => {
  const left = leftLine === null ? undefined : placements.ranges.get(anchorKey("LEFT", leftLine));
  const right =
    rightLine === null ? undefined : placements.ranges.get(anchorKey("RIGHT", rightLine));
  const leftItems =
    leftLine === null
      ? NO_ROW_ANNOTATIONS
      : (placements.groups.get(anchorKey("LEFT", leftLine)) ?? NO_ROW_ANNOTATIONS);
  const rightItems =
    rightLine === null
      ? NO_ROW_ANNOTATIONS
      : (placements.groups.get(anchorKey("RIGHT", rightLine)) ?? NO_ROW_ANNOTATIONS);
  const items =
    leftItems.length === 0
      ? rightItems
      : rightItems.length === 0
        ? leftItems
        : [...leftItems, ...rightItems];
  const strongest =
    left === undefined
      ? right
      : right === undefined || LEVEL_SEVERITY[left] >= LEVEL_SEVERITY[right]
        ? left
        : right;
  return { items, left, right, strongest };
};

/** An empty placement result — what a pane holds before threads load. */
export const NO_PLACEMENTS: ThreadPlacements = {
  groups: new Map(),
  ranges: new Set(),
  byId: new Map(),
  unplaced: [],
  reasons: new Map(),
  hidden: [],
  pending: [],
  failed: [],
};
