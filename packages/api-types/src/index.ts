// Wire types and runtime schemas shared between purr's local HTTP server (src/server.ts)
// and the browser UI (web/app.ts).
import { z } from "zod";
import type { ArtifactContext, Excerpt, MatchSpan, SearchQuerySpec } from "@purr/search-query";
import type { UsageReport } from "@purr/usage-wire";

export * from "./walkthroughLine.ts";

/** User-selectable color-scheme mode (`system` defers to the OS). */
export type ThemePref = "light" | "dark" | "system";

export const isThemePref = (value: unknown): value is ThemePref =>
  value === "light" || value === "dark" || value === "system";

/** Which side of a diff a comment or draft anchors to. */
export type Side = "LEFT" | "RIGHT";

/**
 * How a new review comment posts, mirroring GitHub's own composer choice:
 * "single" posts immediately as its own one-comment review (only while the
 * viewer has no pending review — see `commentModes`); "review" joins
 * (creating if needed) the viewer's pending review. Only meaningful on the
 * request; POST review/comments' response shape is unchanged.
 */
export type CommentMode = "single" | "review";

/**
 * Why "Add single comment" is refused while the viewer has a pending review:
 * GitHub answers 422 "can only have one pending review per pull request"
 * (verified live, at head too) — which is why github.com hides the button then.
 */
export const SINGLE_WHILE_PENDING_REFUSAL =
  "GitHub doesn't allow a single comment while your review is in progress — add it to the review instead.";

/**
 * Why a range anchored at an earlier commit is refused while a review is
 * pending: the only API that joins a pending review at an earlier commit
 * takes a single line (see src/commitAnchor.ts), and a single comment is no
 * way out (`SINGLE_WHILE_PENDING_REFUSAL`).
 */
export const MULTI_LINE_AT_COMMIT_REFUSAL =
  "GitHub can't add lines from an earlier commit to a review that's already started as a range. Comment on a single line, or submit or discard your review first.";

/**
 * Which ways a LINE comment can post, given where it is anchored — `atCommit`:
 * at an earlier PR commit rather than head (content head no longer has);
 * `range`: multi-line — and whether the viewer has a pending review. Each
 * mode is null when it can post, or the reason it can't. The ONE rule set:
 * the composer's buttons, the client's post, and the server's validation all
 * ask this, so they can never disagree.
 */
export const commentModes = ({
  atCommit,
  range,
  pendingReview,
}: {
  atCommit: boolean;
  range: boolean;
  pendingReview: boolean;
}): Record<CommentMode, string | null> => ({
  review: atCommit && range && pendingReview ? MULTI_LINE_AT_COMMIT_REFUSAL : null,
  single: pendingReview ? SINGLE_WHILE_PENDING_REFUSAL : null,
});

/** How a file changed relative to its previous revision. */
export type FileStatus = "added" | "modified" | "removed" | "renamed" | "copied";

/** The eight reaction emojis GitHub supports, by their GraphQL names. */
export type ReactionContent =
  | "THUMBS_UP"
  | "THUMBS_DOWN"
  | "LAUGH"
  | "HOORAY"
  | "CONFUSED"
  | "HEART"
  | "ROCKET"
  | "EYES";

/** One reaction emoji's tally on a comment, with the viewer's own state. */
export interface ReactionGroup {
  content: ReactionContent;
  count: number;
  viewerHasReacted: boolean;
}

/**
 * A file's changed-line coverage in one scope. `outstanding`, in All changes
 * only: reviewed lines a later push took away that still stand out (spec
 * §5.7); absent when there are none.
 */
export interface CoverageCounts {
  covered: number;
  total: number;
  outstanding?: number;
}

/**
 * One file within a commit or the head diff, carrying its blob, review
 * status, and its own line churn (`additions`/`deletions`) plus whether it
 * counts as generated (`src/generated.ts`'s detection, resolved at the same
 * revision as the scope's diff) — the per-file/per-folder churn widgets'
 * data source (feature 19).
 */
export interface FileView {
  status: FileStatus;
  oldPath: string;
  path: string;
  blob: string;
  reviewed: boolean;
  additions: number;
  deletions: number;
  generated: boolean;
  /**
   * True if this file (or its rename chain) exists in the final PR head diff.
   * Files fully reverted/deleted in later commits will have this as false
   * when viewed inside an intermediate commit scope.
   */
  survivesToHead?: boolean;
  /** Changed-line coverage from projected marks in this scope. */
  coverage?: CoverageCounts;
  /**
   * In every scope's view, the commit holding exactly this file's left-side
   * blob: for blame and commit-anchored comments, never scope identity
   * (design 2026-09-24 §7). The server's answer; the client never infers it.
   * Absent when no commit holds it: an added file, a root commit's empty
   * tree, a replayed tree's blob.
   */
  leftCommit?: string;
  /**
   * This file's replay conflicted with the base, so its left side is the
   * scope's own version of it and it may show base changes the author merged
   * (design 2026-10-01). The server's answer; the client only labels it.
   */
  replayConflict?: true;
  /**
   * Set in hidden whitespace mode when all changed lines are whitespace-only
   * and no change survives hiding whitespace.
   */
  nothingToReview?: true;
  /**
   * Set when a change survives hiding whitespace without changed lines
   * (e.g. rename, file mode change, or binary change).
   */
  lineless?: true;
}

/**
 * One commit's metadata plus its files, each annotated with review status.
 * `churn` is that commit's own diff (parent..commit) split hand-written vs
 * generated, same shape as the header's `ChurnPayload` — the commit rail's
 * per-commit churn widget's rich hover.
 */
export interface CommitView {
  left: string;
  baseline: ScopeBaseline;
  baselineReason?: ScopeBaselineReason;
  /** The commit scope's resolution token (design 2026-09-29 §0): compare with `===`. */
  resolution: string;
  oid: string;
  /**
   * The commit's parent oids, first parent first — what makes `<oid>^` a
   * known commit: the list's previous commit only when a linear history
   * says so (a merge's first parent may be any earlier commit). Absent in
   * payloads that predate it, which placement then treats as unknown.
   */
  parents?: string[];
  short: string;
  author: string;
  date: string;
  subject: string;
  /** Everything past the subject line (GitHub's "commit body") — empty when there is none. */
  body: string;
  files: FileView[];
  reviewedCount: number;
  fileCount: number;
  churn: ChurnPayload;
  /**
   * This commit's own CI-checks rollup — the SAME shape (and, server-side,
   * the same `computeChecksRollup` logic) as the header's chip, reused
   * wholesale here rather than a slimmer summary, precisely so the rail can
   * reuse `<ChecksIndicator>`'s rich popover verbatim (name/conclusion/link
   * per check) instead of inventing a second, thinner presentation. `null`
   * means either GitHub reports no rollup at all for this commit (no CI ever
   * ran on it) or the per-commit lookup couldn't be fetched (offline/gh
   * failure) — both render nothing in the rail, deliberately indistinguishable
   * to the user: "no checks" and "don't know" both mean there is nothing
   * useful to show.
   */
  checks?: ChecksRollupPayload | null;
  mode: WhitespaceMode;
}

/**
 * Aggregate review progress across the head diff, with what a later push
 * took away from a review (spec §5.7).
 */
export interface ReviewSummary {
  total: number;
  reviewed: number;
  remaining: number;
  size: {
    total: number;
    reviewed: number;
  };
  sizeExcludingGenerated: {
    total: number;
    reviewed: number;
  };
  /** Files where something reviewed no longer stands at head (§5). */
  changedSinceReview: ChangedSinceReviewEntry[];
  /** Marks that match no file of this PR at any revision (§5.9). */
  unplacedReviews: number;
  /**
   * The newest carry-over onto the current head that kept or lost a line
   * (rebase carry-over spec §6), or null when there is none.
   */
  carryOver: CarryOverEntry | null;
  mode: WhitespaceMode;
}

/**
 * One carry-over of review records across a rewrite (rebase carry-over spec
 * §6): the old chain tips it came from, the head it carried onto, how the
 * commits were paired, and how many marked lines were kept or changed.
 */
export interface CarryOverEntry {
  /** The rewritten-away chain tips the records were made on, newest first. */
  oldTips: string[];
  /** The PR head the records were carried onto. */
  head: string;
  /** "commits": old commits were paired with new ones; "content": by blobs alone. */
  mode: "commits" | "content";
  /** Why the carry-over fell back to content ("content" mode only). */
  reason?: "shallow" | "offline" | "fetch";
  /** Old commits paired with a new one. */
  matched: number;
  /** Old commits no new one was paired with. */
  unmatched: number;
  /** Marked lines carried byte-identical onto their new place. */
  keptLines: number;
  /** Marked lines whose bytes changed, or whose file is gone. */
  lostLines: number;
  /** File checks (on changes with no lines) carried onto their new place; absent when none. */
  keptChecks?: number;
  /** File checks that could not be carried and were dropped; absent when none. */
  lostChecks?: number;
  /** ISO time the carry-over was written. */
  at: string;
}

/**
 * One file with reviewed lines a later push took away (spec §5): an added
 * or changed line head no longer has, or a reviewed deletion head brings back.
 */
export interface ChangedSinceReviewEntry {
  /** The file's path where it was last reviewed: the newest group's path. */
  path: string;
  /** Its path in All changes (the old path for a removal), or null when All changes does not list it. */
  headPath: string | null;
  /** "removed": the file is not at head. */
  status: "changed" | "removed";
  /** Items still standing out, after de-duplication. */
  lines: number;
  /**
   * One group per review revision, newest first. `path` is the file's path
   * at that revision, else at head — where the `since` diff lists it. LEFT
   * rows are gone lines (the since diff's old side), RIGHT rows are lines
   * head brought back (its new side).
   */
  groups: {
    since: string;
    path: string;
    viewPath: string | null;
    rows: { side: Side; start: number; end: number }[];
    viewRows: { side: Side; start: number; end: number }[];
  }[];
  /** The path the file was seen under when reviewed, or null when not renamed since review. */
  renamedFrom?: string | null;
  /** The file mode seen when reviewed, or null when mode not changed since review. */
  modeFrom?: string | null;
  /** The file's mode at head, for the label. */
  headMode?: string | null;
}

/** One line of a parsed diff hunk. */
export type DiffLineType = "add" | "del" | "context" | "meta";

export interface DiffLine {
  type: DiffLineType;
  oldNumber: number | null;
  newNumber: number | null;
  /** The line's text; a context row's is its new side's. */
  text: string;
  /**
   * A context row's old-side text, when it differs from `text`: a
   * whitespace-only change the whitespace toggle shows as context (a
   * re-indented line). The old side shows, finds and marks this text.
   */
  oldText?: string;
  /**
   * Client-side only: a changed row that the stop of a walkthrough on screen does not own, and the
   * id of the stop that does. It is no line to review there. See web/src/lib/walkPart.ts.
   */
  elsewhere?: string;
}

/** A contiguous run of diff lines sharing one `@@` header. */
export interface DiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
  /**
   * Client-side only: this hunk was not in the server's diff — the diff pane
   * spliced it in (context rows from the blob) around a review thread whose
   * line the context setting had left out. See web/src/lib/threadPlacement.ts
   * `spliceContext`.
   */
  synthetic?: boolean;
  /**
   * Client-side only: this hunk CONTAINS spliced context rows — either it is
   * wholly synthetic, or a hunk of the server's diff the pane merged spliced
   * rows into (which drops `synthetic`, since the header and the rest of the
   * rows are the diff's). The hunk head says "context expanded around a comment" for both.
   */
  expanded?: boolean;
  /**
   * Client-side only: a hunk without rows that stands for changed lines of other stops of a
   * walkthrough: how many, the ids of those stops, what to open it by, and the rows it leaves out.
   */
  elsewhere?: { lines: number; stops: string[]; key: string; rows: readonly DiffLine[] };
}

/** One file's worth of parsed diff, with resolved line numbers. */
export interface DiffFile {
  oldPath: string | null;
  path: string | null;
  /**
   * The git blob oid of each side as this diff shows it; null for a side the
   * diff has no file on (added: `oldBlob`; removed: `newBlob`). The server
   * owns blob identity: the client keys and verifies per-blob data (the
   * syntax highlighting its rows take by line number) on these, never on
   * blobs it derives itself.
   */
  oldBlob: string | null;
  newBlob: string | null;
  status: FileStatus;
  binary: boolean;
  hunks: DiffHunk[];
  displayPath: string | null;
  additions: number;
  deletions: number;
  /** Octal file mode strings (e.g. "100644"); null when that side is absent. */
  oldMode?: string | null;
  newMode?: string | null;
  /**
   * In a PR scope's diff, the commit holding exactly this file's left-side
   * blob, as the scope's resolution states it (the same answer its view
   * gives in `FileView.leftCommit`): for blame and commit-anchored comments
   * on these rows, read with the rows' own revs. Absent when no commit holds
   * it (an added file, a root commit's empty tree, a replayed tree's blob).
   */
  leftCommit?: string;
  /**
   * How the whitespace toggle treated this file, when it was on: `hidden`
   * (lines the shown diff changed only in whitespace hidden, within each change
   * block; src/hideWhitespace.ts) or `indentation` (a file where indentation is
   * syntax, such as Python or YAML: only trailing whitespace hidden, so
   * indentation changes still show). Absent when
   * whitespace is shown.
   */
  whitespace?: "hidden" | "indentation";
  /**
   * Under hidden whitespace, the old side's text of each line the view shows
   * as unchanged though its old side reads differently (a re-indented line:
   * see `DiffLine.oldText`) and that its hunks leave out, by new line number.
   * A context row spliced in for such a line (expanded context) carries this
   * as its `oldText`, as the view's own context rows do. Absent when none.
   */
  pairedOldText?: Record<number, string>;
  /**
   * This file's replay conflicted with the base, so its left side is the
   * scope's own version of it and it may show base changes the author merged
   * (design 2026-10-01). The server's answer; the client only labels it.
   */
  replayConflict?: true;
}

/**
 * The GET /api/diff response. `whitespaceOnly` is set when the whitespace
 * toggle (`ws=hide`) hid every change the file has — the file's status still
 * comes from name-status, so it stays in the file list, but the diff pane
 * has nothing textual to show.
 */
export interface DiffResponse {
  /**
   * The two revs this diff was computed between, as the server resolved the
   * scope for it (commits, or a since view's replayed tree). Each file's
   * `oldBlob` is at `revs.left` and its `newBlob` at `revs.right`: whatever
   * reads a side by rev takes the rev from here, from the same answer as the
   * blob, never from a view or session that may already name a newer head.
   */
  revs: { left: string; right: string };
  files: DiffFile[];
  whitespaceOnly: boolean;
}

/** The GET .../patch response: a file's unified git diff patch across a scope. */
export interface PatchPayload {
  patch: string | null;
  binary: boolean;
}

/** Changed-line lengths in a `DiffShapeFile` are counted in buckets this many characters wide. */
export const SHAPE_LENGTH_BUCKET = 16;

/** Buckets per file; the last one counts every longer line too. */
export const SHAPE_LENGTH_BUCKETS = 24;

/**
 * One file's change regions and changed-line lengths (GET …/shape): enough to
 * estimate how tall its diff renders at any context, view and width before
 * the diff itself is fetched — the folder view's never-rendered sections. The
 * shape is built from the -U1 diff's rows, one region per run of changed rows,
 * and equals the -U0 hunk headers wherever git places changes the same way.
 */
export interface DiffShapeFile {
  /** As `DiffFile.displayPath ?? DiffFile.path`. */
  path: string;
  /** `[oldStart, oldCount, newStart, newCount]` per change region, in order, flattened. */
  regions: number[];
  /** Changed lines per length bucket (see `SHAPE_LENGTH_BUCKET`). */
  lengths: number[];
}

export interface DiffShapePayload {
  files: DiffShapeFile[];
}

/** Lines of a file, both ends included. */
export interface LineRange {
  start: number;
  end: number;
}

/** A name a change replaces by another one. */
export interface NameSwap {
  from: string;
  to: string;
}

/** One run of changed lines in a file: the ones it removes and the ones it adds. */
export interface SameEditPlace {
  /** As `DiffFile.path`, or its old path when it is gone. */
  path: string;
  /** The removed lines, by their old numbers. */
  before: LineRange | null;
  /** The added lines, by their new numbers. */
  after: LineRange | null;
  /** The line to go to: the first one the view draws, an added one before a removed one; cut when long. */
  at: { side: Side; line: number; text: string };
}

/**
 * `GET same-edits?scope=&path=&lines=`: where else the change does what it does in these lines of
 * `path`, or in all of it. Only what is not reviewed yet is in it, and nothing once one of these
 * lines is no longer reviewed.
 */
export interface SameEditsPayload {
  /** The versions the places are of, which a write of them must name. */
  revs: { left: string; right: string };
  /** The names swapped there; empty when that is not all it does, and then so is the rest. */
  swaps: NameSwap[];
  /** The places that swap these names, or some of them, and do nothing else. */
  same: SameEditPlace[];
  /** Those that swap one of them and do something else too. */
  near: SameEditPlace[];
}

/** Most paths one POST …/diff/bulk may ask for. */
export const MAX_DIFF_BULK_PATHS = 40;

/**
 * The POST /api/pr/.../diff/bulk body: GET …/diff's parameters, with a list
 * of paths in place of one. `context`, `ws` and `commit` as there.
 */
export interface DiffBulkBody {
  paths: string[];
  context: number;
  ws?: "hide";
  commit?: string;
}

/** Its response: for each path, in order, exactly what GET …/diff?path= answers. */
export interface DiffBulkPayload {
  diffs: DiffResponse[];
}

/**
 * One changed region between two blobs, straight from a `git diff -U0` hunk
 * header `@@ -fromStart,fromCount +toStart,toCount @@`. Lines outside every
 * hunk are unchanged and map 1:1 (shifted by the hunks before them); lines
 * inside a hunk's `from` range have no counterpart in `to`.
 */
export interface LineMapHunk {
  fromStart: number;
  fromCount: number;
  toStart: number;
  toCount: number;
}

/**
 * The GET /api/pr/.../linemap response: how line numbers of one blob
 * (`from` rev + path) correspond to another's (`to` rev + path). `same` means
 * the two blobs are identical (every line maps to itself); `absent` means one
 * side has no such file (nothing maps); `mapped` means apply `hunks` (see
 * web/src/lib/lineMap.ts `mapLine`). The client uses this to place a review
 * thread — anchored to a line of a specific blob — onto a diff whose sides
 * are different blobs, without ever landing it on a line whose content isn't
 * the commented one.
 */
export interface LineMapPayload {
  status: "same" | "absent" | "mapped";
  hunks: LineMapHunk[];
}

/**
 * The GET /api/pr/.../lines response: `lines[i]` is line `from + i` of
 * `path` at `rev`, with `to` clipped to the blob's last line (a request past
 * the end answers fewer lines, never an error). The diff pane splices these
 * in as synthetic context rows around a review thread whose placed line the
 * rendered diff's context setting left out — GitHub's "expand the hunk
 * around the comment", with exact numbering.
 */
export interface BlobLinesPayload {
  rev: string;
  path: string;
  from: number;
  to: number;
  lines: string[];
}

/**
 * The GET /api/pr/.../highlight response: one blob's syntax highlighting as
 * one self-contained HTML string per line (`lines[i]` is line `i + 1`), or
 * `lines: null` when the file is generated, binary, has no supported
 * language, or is too large. Keyed by the blob, so it never changes.
 */
export interface HighlightPayload {
  blob: string;
  language: string | null;
  lines: string[] | null;
}

/** Most sides one POST …/highlight/bulk may ask for. */
export const MAX_HIGHLIGHT_BULK_SIDES = 40;

/** The POST /api/pr/.../highlight/bulk body: sides as the GET names one. */
export interface HighlightBulkBody {
  sides: { rev: string; path: string }[];
}

/** Its response: each side's `HighlightPayload`, in order; null for a side with no file at its rev. */
export interface HighlightBulkPayload {
  sides: (HighlightPayload | null)[];
}

/** Most snippets one POST …/highlight/snippets may ask for. */
export const MAX_HIGHLIGHT_SNIPPETS = 40;
/** Most text, in UTF-16 units across all snippets, one snippets request may carry. */
export const MAX_HIGHLIGHT_SNIPPETS_CHARS = 256 * 1024;
/** A longer snippet is not highlighted: its answer is `plain`. */
export const MAX_HIGHLIGHT_SNIPPET_CHARS = 64 * 1024;

/**
 * The POST …/highlight/snippets body (PR-scoped and repo-scoped routes):
 * Markdown code fences to highlight. `language` is a fence's info string as
 * written; the server resolves it with `languageFor`'s alias table.
 */
export interface HighlightSnippetsBody {
  snippets: { language: string; text: string }[];
}

/**
 * One snippet's answer.
 * - `ok`: one HTML string per line of `text`, split as `highlightLines`
 *   splits a blob (a final newline adds no empty entry). The client joins
 *   `lines` with "\n" and appends "\n" exactly when `text` ends with one.
 * - `plain`: unsupported language, or over `MAX_HIGHLIGHT_SNIPPET_CHARS`.
 * `ok` and `plain` are immutable for a (language, text, highlighter
 * version) and may be cached.
 * - `busy`: the server's snippet queue is full. Transient: never cached,
 *   retried with backoff.
 */
export type HighlightSnippetResult =
  | { status: "ok"; lines: string[] }
  | { status: "plain" }
  | { status: "busy" };

/** Its response: each snippet's result, in request order. */
export interface HighlightSnippetsPayload {
  snippets: HighlightSnippetResult[];
}

/**
 * One CI check (GitHub Checks API) or legacy commit status, normalized onto
 * one shape regardless of which API produced it — see `computeChecksRollup`
 * in `src/checks.ts` for the normalization. `status` is GitHub's own Checks-
 * API vocabulary; a legacy commit status maps its `state` onto the nearest
 * equivalent (`PENDING`/`EXPECTED` -> `IN_PROGRESS`, anything settled ->
 * `COMPLETED`) so the client never has to branch on which API a check came
 * from. `conclusion` is null while a check is still running.
 */
export interface CheckStatusPayload {
  name: string;
  /**
   * The check's identity, built by the SERVER only (`checkKeyOf` in
   * `src/checks.ts`) and opaque to the client, which compares keys with `===`
   * and never reconstructs one. Two workflows can each have a job named
   * `test`: the name alone is not an identity. The same key appears on the
   * check's runs, annotations and truncation notes, so they can be matched to
   * this row. See AGENTS.md §5.
   */
  checkKey: string;
  /** The GitHub Actions workflow the check ran in, for display only; null outside Actions. */
  workflowName: string | null;
  status: "QUEUED" | "IN_PROGRESS" | "COMPLETED";
  conclusion: string | null;
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

/** The header chip's overall state: `none` when the PR has no checks at all. */
export type ChecksOverallState = "success" | "failure" | "running" | "none";

/** The full CI-checks rollup for a PR — one overall state plus every check. */
export interface ChecksRollupPayload {
  overall: ChecksOverallState;
  checks: CheckStatusPayload[];
}

/** GitHub's Checks-API annotation levels, as its GraphQL `CheckAnnotationLevel` names them. */
export type CheckAnnotationLevel = "NOTICE" | "WARNING" | "FAILURE";

/**
 * One line annotation a CI check run published (Checks API `annotations[]`,
 * or a GitHub Actions `::error file=…,line=…::` workflow command). Lines are
 * 1-based and numbered in the file `path` AT `CheckAnnotationsPayload.commit` —
 * the same coordinate space as a non-outdated RIGHT-side review thread, so
 * the client places annotations with the thread placement rule
 * (`web/src/lib/threadPlacement.ts`) and never by row number alone.
 */
export interface CheckAnnotationPayload {
  /** Stable for a given head: the check run's database id plus the annotation's index in that run. */
  id: string;
  /** The run's check identity — the same opaque key as its `CheckStatusPayload.checkKey`. */
  checkKey: string;
  /** The check run's name, as the checks chip shows it. */
  checkName: string;
  /** The Actions workflow it ran in, for display only; null outside Actions. */
  workflowName: string | null;
  /** The check run's details page, when GitHub reports one. */
  checkUrl: string | null;
  /**
   * Repo-relative path exactly as GitHub reports it. Not necessarily a file
   * in the PR, or a file at all — a failed Actions job reports its exit
   * status under `.github` — so the client must treat a path it cannot match
   * as a check-level annotation, never force it onto a diff.
   */
  path: string;
  startLine: number;
  endLine: number;
  /** 1-based, on `startLine`; null when the annotation spans whole lines. */
  startColumn: number | null;
  /** 1-based, on `endLine`; null when the annotation spans whole lines. */
  endColumn: number | null;
  level: CheckAnnotationLevel;
  title: string | null;
  message: string;
  rawDetails: string | null;
}

/**
 * One completed check run on `CheckAnnotationsPayload.commit` — every run,
 * INCLUDING ones with no annotations: a run that passed cleanly is evidence
 * too. For a view whose right side is not the PR head, the client prefers a
 * commit's OWN run of a check over the head's run of the same check (it ran on
 * the code on screen), so it needs to know which checks the commit ran at all.
 */
export interface CheckRunOutputPayload {
  /** The run's check identity — the same opaque key as its `CheckStatusPayload.checkKey`. */
  checkKey: string;
  checkName: string;
  /** The Actions workflow it ran in, for display only; null outside Actions. */
  workflowName: string | null;
  checkUrl: string | null;
  /** GitHub's conclusion, uppercased (`SUCCESS`, `FAILURE`, …). */
  conclusion: string | null;
  /** The run's `output.title` (e.g. "3 errors"); null when unset or empty. */
  title: string | null;
  /** The run's `output.summary`, GitHub-flavoured markdown; null when unset or empty. */
  summary: string | null;
  /** The run's `output.text`, GitHub-flavoured markdown; null when unset or empty. */
  text: string | null;
  /** How many annotations GitHub holds for the run (may exceed those returned — see `truncated`). */
  annotationCount: number;
}

/**
 * One annotation as EVIDENCE for a view: which commit's check run produced it
 * and how the card should label it. Selected by the server
 * (`selectAnnotationEvidence` in `src/annotations.ts`); the client only places it.
 */
export interface AnnotationEvidencePayload {
  annotation: CheckAnnotationPayload;
  /** The commit whose check run published it; its lines are numbered in this commit's files. */
  sourceRev: string;
  /**
   * `null` in a view whose right side is the PR head; otherwise `"commit"` for
   * the view commit's own run, or `"head"` for the head's run standing in for a
   * check the view commit never ran.
   */
  provenance: "head" | "commit" | null;
}

/**
 * The GET /api/pr/:owner/:repo/:number/annotations?scope=<scope> response: the
 * CI annotations that are evidence for one view, already selected by the
 * server's evidence-selection rule. The client
 * sends the scope string it is showing; the server resolves it, picks the
 * evidence, and owns every freshness decision (it publishes
 * `check-annotations-updated` when any of it may have changed).
 */
export interface CheckAnnotationsPayload {
  /** The scope string requested, echoed. */
  scope: string;
  /** The view's right-side commit, as the server resolved `scope`. */
  view: string;
  /** The session head the selection was made against. */
  head: string;
  /** The annotations to place in this view, each with its source commit and label. */
  items: AnnotationEvidencePayload[];
  /** Every completed (latest-attempt) check run on `view`, annotated or not, with its output. */
  runs: CheckRunOutputPayload[];
  /**
   * `view`'s check runs whose annotations were cut off at the per-run cap, so
   * the client can say "showing 50 of 312" instead of implying it has them all.
   */
  truncated: {
    checkKey: string;
    checkName: string;
    workflowName: string | null;
    shown: number;
    total: number;
  }[];
  /** True while more check suites or runs for this commit are still loading in the background. */
  loading: boolean;
}

/**
 * One reviewer's current status, merging GitHub's `reviewRequests` (asked,
 * no review yet) and `latestReviews` (their most recent review) into a
 * single per-login state. `reviewedCommitOid` is null for a bare request;
 * `stale` is true only when a completed review's commit no longer matches
 * the PR's current head — the signal behind the header's stale marking and
 * the re-request affordance.
 */
export type ReviewerState =
  | "REQUESTED"
  | "APPROVED"
  | "CHANGES_REQUESTED"
  | "COMMENTED"
  | "DISMISSED"
  | "PENDING";

export interface ReviewerStatusPayload {
  login: string;
  /** The reviewer is a GitHub App (GraphQL's `__typename === "Bot"`), from its latest review. */
  isBot?: boolean;
  state: ReviewerState;
  reviewedCommitOid: string | null;
  stale: boolean;
  /** When their current review (if any) was submitted — null for a bare
   * request that was never reviewed. From `latestReviews[].submittedAt`. */
  submittedAt: string | null;
}

/**
 * Purr's own overall review verdict — the review pill's leading glyph.
 * Derived by `deriveReviewState` (`src/reviewState.ts`) from `reviewers`
 * (already REQUESTED-overridden): CHANGES_REQUESTED beats APPROVED beats
 * COMMENTED beats REQUESTED beats nothing, regardless of staleness (see
 * that module's doc for why staleness never softens the verdict).
 */
export type ReviewDecision = "none" | "requested" | "commented" | "approved" | "changes_requested";

/** One reviewer's most recent SUBMITTED review among non-REQUESTED
 * reviewers, newest `submittedAt` — the review pill popover's first line. */
export interface LatestReviewPayload {
  login: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  submittedAt: string;
  stale: boolean;
}

/**
 * The review-state derivation (`src/reviewState.ts`'s `deriveReviewState`) —
 * purr's own verdict plus every reviewer's status, computed once server-side
 * and shipped on both `PrInfo` and `PrChecksPayload` under this one field.
 * The client never re-derives it, only phrases it (see
 * `web/src/lib/reviewPill.ts`).
 *
 * `githubDecision`/`reviewRequired` carry GitHub's own `reviewDecision`,
 * normalized (`""` → null) — consulted for exactly one thing purr cannot
 * know on its own (whether branch protection still requires a review) plus
 * the rare disagreement fallback where GitHub is opinionated and purr's own
 * derivation has no names to show.
 */
export interface AnonymousReviewPayload {
  id: string;
  state: string;
}

export interface ReviewStatePayload {
  decision: ReviewDecision;
  githubDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  reviewRequired: boolean;
  approvedBy: string[];
  changesRequestedBy: string[];
  commentedBy: string[];
  dismissed: string[];
  awaiting: string[];
  latest: LatestReviewPayload | null;
  reviewers: ReviewerStatusPayload[];
  anonymousReviews?: AnonymousReviewPayload[];
  hasUnidentifiedAnonymousReviews?: boolean;
}

/**
 * Who merged this PR, into what, and when (and/or when it closed) —
 * `deriveLifecycle` (`src/reviewState.ts`) off `gh pr view --json
 * mergedAt,mergedBy,mergeCommit,closedAt,baseRefName`. `merged` is null for
 * an open or closed-without-merging PR; `closedAt` is set for CLOSED and
 * MERGED alike (GitHub's own `closedAt` field covers both).
 */
export interface PrLifecyclePayload {
  merged: { by: string | null; at: string; commitOid: string | null; into: string } | null;
  closedAt: string | null;
}

/** One PR assignee — GitHub's Assignees, an independent concept from reviewers. */
export interface AssigneePayload {
  login: string;
}

/**
 * A pull request's lifecycle state as `gh pr view --json state` reports it —
 * verified empirically against gh (also the only values its own `--state`
 * filter accepts). A union rather than a bare string so the header's status
 * chip mapping drifts loudly (compile error) instead of silently rendering
 * an unexpected value as "open".
 */
export type PrGithubState = "OPEN" | "MERGED" | "CLOSED";

/** The subset of PR metadata the client reads, as sent within `SessionPayload`. */
export interface PrInfo {
  number: number;
  title: string;
  body: string;
  /**
   * Where the PR opens outside purr, as its provider answers: its page, or null when the
   * provider has none. With null nothing links out to the PR or its repository, and no link
   * is built on the host's origin in its place.
   */
  url: string | null;
  author?: string;
  /** Whether the PR's author is a GitHub App (e.g. a Dependabot-opened PR) or a person, from GitHub's own actor type — see `ReviewCommentPayload.authorIsBot`'s own doc for why this can never be guessed from the login string. Absent while unknown. */
  authorIsBot?: boolean;
  /** The bot author's real profile — only meaningful (and only ever set) alongside `authorIsBot: true`. */
  authorUrl?: string;
  baseRefName: string;
  headRefName: string;
  isDraft: boolean;
  /**
   * Whether the viewer may edit the PR (its description and that description's task list), as
   * the provider answers; absent where it did not say, and then the edit is offered.
   */
  viewerCanUpdate?: boolean;
  state: PrGithubState;
  additions: number;
  deletions: number;
  checks: ChecksRollupPayload;
  review: ReviewStatePayload;
  lifecycle: PrLifecyclePayload;
  assignees: AssigneePayload[];
}

/** One generated file's churn, for the breakdown tooltip's per-file list. */
export interface ChurnFileEntry {
  path: string;
  additions: number;
  deletions: number;
}

/**
 * One file-extension bucket's churn, for the breakdown tooltip's "By file
 * type" section. `ext` is the lowercase final suffix (e.g. ".ts"), the
 * literal `"(no extension)"` bucket for files without one, or the literal
 * `"other"` rollup entry past the aggregation cap — see `aggregateSuffixes`
 * in `src/suffix.ts` (mirrored in `web/src/lib/suffix.ts` for client-side
 * folder aggregation in `web/src/lib/tree.ts`).
 */
export interface ChurnSuffixEntry {
  ext: string;
  files: number;
  additions: number;
  deletions: number;
}

/**
 * The head diff's churn, split into hand-written and generated files.
 * `generated.files` lists generated files with their own +/-, in descending
 * total-churn order, capped server-side (`MAX_CHURN_FILES` in
 * `src/review.ts`) so a repo with thousands of generated files can't bloat
 * the payload; `totalFiles` is the *un*capped count, so the client's
 * "+N more" stays accurate even past that cap. The totals (`handwritten`,
 * `generated`) are always the full split, independent of the cap.
 *
 * `suffixes` breaks the *combined* (hand-written + generated) churn down by
 * file extension, in descending total-churn order, capped at
 * `DEFAULT_SUFFIX_CAP` entries (`src/suffix.ts`) plus one rolled-up
 * `"other"` entry for the remainder — bounded regardless of how many
 * distinct extensions this scope touches.
 */
export interface ChurnPayload {
  handwritten: { additions: number; deletions: number };
  generated: { additions: number; deletions: number; totalFiles: number; files: ChurnFileEntry[] };
  suffixes: ChurnSuffixEntry[];
}

/**
 * The GET /api/pr/.../range response: the combined view of a contiguous
 * commit span (GitHub's "Files changed for a range of commits"). `from`/`to`
 * are inclusive endpoints in PR commit order (normalized server-side); the
 * files are `from^..to`'s name-status, each carrying its blob at `to` — the
 * same blob a single-commit scope would resolve at its own commit, so
 * reviewed state and notes key exactly like every other scope — and `churn`
 * is the span's own hand-written/generated split, same shape as the head's.
 */
export interface RangeViewPayload {
  from: string;
  to: string;
  left: string;
  files: FileView[];
  churn: ChurnPayload;
  baseline: ScopeBaseline;
  baselineReason?: ScopeBaselineReason;
  /**
   * Revisions the server resolved for since, commit and range scopes.
   * `SessionPayload.sinceRevs`, refreshed by the resolution that
   * produced this view, so a newly resolved R or T is known to the client's
   * `isPrRev` without re-fetching the session.
   */
  sinceRevs?: string[];
  /** The view's resolution token (design 2026-09-29 §0): compare with `===`, never parse. */
  resolution: string;
  /**
   * Since views only: the reviewed commit the server resolved the scope to,
   * in full — so a client holding an abbreviated `since:` link knows which
   * review it names without resolving the abbreviation itself.
   */
  reviewed?: string;
  stamp: LedgerStamp;
  identity: string;
  complete: boolean;
  mode: WhitespaceMode;
}

/** How a scope's left side was obtained. */
export type ScopeBaseline = "exact" | "replayed" | "approximate" | "unavailable";
/** Why a baseline fell back — `approximate`/`unavailable` only. */
export type ScopeBaselineReason =
  | "conflict"
  | "history"
  | "git"
  | "git-version"
  | "shallow"
  | "fetch"
  | "offline";
/** Whether a since scope has anything to show (design §4 step 6). */
export type SinceStatus = "changes" | "unchanged" | "at-head";

/**
 * The viewer's most recent SUBMITTED review on this PR and what the since
 * scope resolved it to (design 2026-09-24 §4–6). `null` on the session payload
 * when the viewer has never submitted a review here — the feature is then not
 * offered, which is a state, not an error. The scope is always
 * `since:<reviewedOid>`.
 */
export interface LastReviewPayload {
  /**
   * Which review this entry is anchored on, as an opaque token the server
   * computes: compare with `===` (a `last-review-changed` event names the
   * new one).
   */
  anchor: string;
  reviewedOid: string;
  /** `reviewedOid` abbreviated, for the rail label. */
  reviewedShort: string;
  submittedAt: string;
  /** GitHub's review state: APPROVED, CHANGES_REQUESTED, COMMENTED or DISMISSED. */
  state: string;
  status: SinceStatus;
  baseline: ScopeBaseline;
  /** Why the baseline fell back — `approximate`/`unavailable` only. */
  baselineReason?: ScopeBaselineReason;
  /** The PR's base was retargeted or force-pushed after the review (design §4 step 5). */
  baseChanged: boolean;
  /**
   * The login whose review is the baseline, only when it is not the tab's own identity: another
   * of the user's stored identities ("you", spec §4) reviewed more recently.
   */
  by?: string;
}

/**
 * How much of a repository's history a clone holds, as reported on a
 * per-request payload. The clone-level state machine (which adds
 * `deepening`/`failed`) is `CloneHistoryState`, in the storage section.
 */
export type CloneHistoryScope = "full" | "shallow";

/**
 * One `git blame`-d line, resolved against `BlamePayload.rev`. `short` is
 * always 7 hex chars (see `src/git.ts#BlameLine`'s doc); `previousPath` is
 * set only when this line's own history crosses a rename between its blamed
 * commit and `rev`.
 */
export interface BlameLine {
  line: number;
  originalLine?: number;
  oid: string;
  short: string;
  author: string;
  authorTime: string;
  summary: string;
  pathAtCommit?: string;
  previousPath?: string;
  /** Blame did not walk past this commit: a root, a shallow root, or the
   * bottom of a bounded range. */
  boundary?: true;
  /** The blamed commit's parent and the line's path there. */
  previous?: { oid: string; path: string };
  /**
   * The line is attributed to a shallow root: its true commit is this one
   * or an OLDER one that has not been downloaded yet. Never set on a
   * complete clone (whose own root commit is a blame boundary too), and
   * never on a line the PR itself wrote.
   */
  shallow?: true;
  /**
   * Standard blame only: why this line has no earlier version to go back
   * to. The server's call; a client never works it out from the fields above.
   */
  noEarlier?: "shallow" | "root" | "created";
}

/** The GET .../blob response: full file content at an arbitrary commit/rev. */
/**
 * One file at one revision for the file view. Past the server's size limit it
 * is `tooLarge`: its size in bytes, and no content or lines.
 */
export type BlobPayload = {
  owner: string;
  repo: string;
  rev: string;
  oid: string;
  path: string;
  size: number;
} & (
  | {
      /** Absent reads as false (the server always sends it). */
      tooLarge?: false;
      content: string;
      lines: string[];
      totalLines: number;
      binary: boolean;
    }
  | { tooLarge: true }
);

/**
 * Where a commit view sits in one line's history: the walk it came from and
 * the raw index of its entry, so `Earlier` can ask for the next step.
 */
export interface LineNavigation {
  walk: { id: string; start: LineHistoryStart; deep: boolean; scope: string };
  index: number;
  /** The entry's label, as the popover showed it. */
  label: string | null;
}

/** An arbitrary commit reference for repository-level commit inspection. */
export interface CommitRefPayload {
  /** The repo as `owner/name`: what repo keys and routes take, used whole (never split). */
  repoPath: string;
  oid: string;
  /** Optional file path being inspected in this commit. */
  path?: string;
  /**
   * File path the reader was tracking before stepping across a commit that did
   * not touch it — re-selected automatically when stepping onto a commit that
   * does, and cleared when the reader explicitly selects another file.
   */
  desiredPath?: string;
  /** The parent to compare against; the first parent when absent. */
  parent?: string;
  /**
   * A line to select, scroll to and flash: on `side` (RIGHT when absent),
   * after widening to the whole file when `fullContext` (a line outside the
   * hunks). `seq` grows with each jump, so jumping again to the same line
   * flashes it again.
   */
  focus?: { path: string; line: number; side?: Side; fullContext?: boolean; seq?: number };
  /** Set when opened from a line's history: enables Earlier. */
  nav?: LineNavigation;
  /** The commits Earlier left, most recent first: what Later returns to. */
  later?: CommitRefPayload[];
}

/** The GET .../commits/:oid response: commit metadata and touched file views. */
export interface CommitDetailPayload {
  owner: string;
  repo: string;
  oid: string;
  short: string;
  subject: string;
  body: string;
  author: string;
  authorTime: string;
  parents: string[];
  /** The parent this detail compares against (null for a root commit). */
  parent: string | null;
  files: CommitView["files"];
  churn: ChurnPayload;
}

/**
 * GET .../commit/next (PR route) and .../commits/:oid/next (repository
 * route): the commit after this one on the tip's first-parent line (the PR's
 * head, or the clone's HEAD). Its own request, asked only when "Next commit"
 * is clicked: finding a child means walking from the tip.
 */
export interface NextCommitPayload {
  /** Null at the tip, or when this commit isn't on that line. */
  next: string | null;
}

/** The GET .../blame response: one file's blame over an inclusive line range. */
export interface BlamePayload {
  path: string;
  rev: string;
  from: number;
  to: number;
  lines: BlameLine[];
  /** Commits from `.git-blame-ignore-revs` (read at `rev`) that were ignored. */
  ignoredRevs: number;
  /** Listed commits the clone doesn't have, so they were not ignored. */
  ignoredUnavailable: number;
  /** Listed tokens that aren't commit ids. */
  ignoredInvalid: number;
  /** The ignore file's blob id at `rev`, or null when there is none. */
  ignoreList: string | null;
  /**
   * How much history the clone this blame ran in has. `shallow` means some
   * lines may carry `shallow: true` — the panel says so rather than
   * refusing to show blame at all while the download runs.
   */
  history: CloneHistoryScope;
}

/** One side of a line-history entry: a file at a commit, and the line in it. */
export interface LineHistorySide {
  oid: string;
  path: string;
  /** False when the file doesn't exist at `oid` (it was created by the change). */
  exists: boolean;
  /** The tracked line there, or null when no single line is the previous version. */
  focusLine: number | null;
}

/** The commit a line-history entry is about. */
export interface LineHistoryCommit {
  oid: string;
  short: string;
  author: string;
  authorTime: string;
  summary: string;
  /** One of this PR's own commits. */
  inPr: boolean;
}

export type LineHistoryRelation = "moved" | "copied" | "moved-or-copied";

/**
 * One step of a line's history (design 2026-10-03 §2.6): what commit `commit`
 * did to the line, with server-built rows to render as they are.
 */
export interface LineHistoryEntry {
  /** The raw walk index: stable across pages and projections. */
  index: number;
  commit: LineHistoryCommit;
  /** `change`: the commit changed the line; `first-seen`: no earlier version
   * was found; `snapshot`: the line at a shallow root, older history not
   * downloaded. */
  kind: "change" | "first-seen" | "snapshot";
  /** The parent this entry compares against. */
  parent: string | null;
  /** The parent's file; null only without a parent snapshot (shallow root, root commit). */
  before: LineHistorySide | null;
  after: LineHistorySide;
  /** Where the walk continues: the previous version's file and line. */
  predecessor: { oid: string; path: string; line: number } | null;
  /** Set when the line came from another place in the parent. */
  source?: { oid: string; path: string; line: number; relation: LineHistoryRelation };
  confidence?: "exact" | "whitespace" | "context" | "likely";
  shape?: "line" | "split" | "joined";
  joinedCount?: number;
  /** The change to the line was whitespace the file's policy ignores. */
  whitespaceOnly: boolean;
  /** The commit is in `.git-blame-ignore-revs` at the walk's start revision. */
  ignoredByBlame: boolean;
  rows: DiffLine[];
  /** Index into `rows` of the tracked line. */
  trackedRow: number;
  /** Some text was cut to keep the entry small. */
  truncated: boolean;
}

/** Why a line's history ended for good. */
export type LineHistoryEnding =
  | "first-seen"
  | "shallow"
  | "unclear-rewritten"
  | "unclear-ambiguous"
  | "unclear-too-large"
  | "inconsistent"
  | "budget";

/** Where a line's history starts: the clicked row. */
export interface LineHistoryStart {
  rev: string;
  path: string;
  line: number;
  side: Side;
}

/** The popover's top: standard blame's commit, and what it did to the line. */
export interface LineHistoryTop {
  blame: BlameLine;
  /** Null when the commit's change couldn't be shown (a missing object). */
  entry: LineHistoryEntry | null;
  ignoredRevs: number;
  ignoredUnavailable: number;
  ignoredInvalid: number;
  ignoreList: string | null;
  /** The walk's first entry is this same commit, so the history starts after it. */
  sameAsFirst: boolean;
}

export type LineHistoryEndReason =
  | "more"
  | LineHistoryEnding
  | "unavailable"
  | "paused"
  | "stale"
  | "error";

/** One NDJSON record of a GET .../line-history page, in order (design §2.7). */
export type LineHistoryRecord =
  | {
      kind: "walk";
      id: string;
      history: CloneHistoryScope;
      start: LineHistoryStart;
      deep: boolean;
    }
  | { kind: "blame"; top: LineHistoryTop }
  | { kind: "entry"; entry: LineHistoryEntry }
  | { kind: "collapsed"; from: number; to: number; reason: "whitespace" | "ignored" }
  | { kind: "end"; reason: LineHistoryEndReason; nextIndex: number; message?: string };

/**
 * GET /api/hosts/:host/repos/:owner/:repo/line-before: where a line of commit `rev` was in
 * that commit's parent ("Blame before this change", design 2026-10-03 Part 4).
 * Always about the immediate parent: no move search, no further steps.
 */
export type LineBeforePayload =
  | {
      kind: "exact" | "likely";
      parent: string;
      path: string;
      line: number;
      confidence: "exact" | "whitespace" | "context" | "likely";
      shape?: "line" | "split" | "joined";
    }
  /** No accepted mapping: the line's position, carried across the change. */
  | { kind: "nearest"; parent: string; path: string; line: number }
  /**
   * Nothing before this change to go to: the file is new here, the commit is
   * a root, its parents aren't downloaded, or the change is binary.
   */
  | { kind: "none"; reason: "created" | "root" | "shallow" | "binary" }
  /**
   * No answer yet, as a line history's retryable endings: the lookup ran out
   * of time (`paused`), or an object isn't in the clone (`unavailable`).
   */
  | { kind: "retry"; reason: "paused" | "unavailable" };

/** One commit in a file's rename-aware history (`git log --follow`). */
export interface HistoryEntry {
  oid: string;
  short: string;
  author: string;
  date: string;
  subject: string;
  path: string;
  previousPath?: string;
  /**
   * First parent commit oid when downloaded in the clone; omitted on root
   * commits and shallow-root boundaries where the parent object is absent.
   */
  parent?: string;
  /** How this commit touched `path` (`git log --name-status`). */
  status?: FileStatus;
}

/** The GET .../history response: `path`'s commit history up to the session's
 * head. `truncated` is true when the real history is longer than the
 * server's cap (`commits` is capped there) — the panel offers a
 * "see full history on GitHub" link instead of rendering an unbounded list. */
export interface HistoryPayload {
  path: string;
  commits: HistoryEntry[];
  truncated: boolean;
  /**
   * `shallow`: the list ENDS at a shallow root — older commits exist
   * upstream and are not downloaded, and rename tracking stops there.
   */
  history: CloneHistoryScope;
}

/**
 * The clone snapshot every session carries. `managed` means the directory is
 * purr's OWN cache clone — the only kind purr will ever run a fetch job
 * against, so it is also what decides whether the UI offers a "download the
 * full history" action at all. A user's own shallow clone reports
 * `{ managed: false, history: "shallow" }`: annotated, never touched.
 */
export interface SessionClonePayload {
  managed: boolean;
  history: CloneHistoryScope;
}

export interface Stamp {
  epoch: number;
  revision: number;
}

/** Owner-ledger epochs are ordered; they are not GitHub observation epochs. */
declare const stampDomain: unique symbol;
export interface LedgerStamp extends Stamp {
  readonly [stampDomain]?: "ledger";
}
/** Process epochs are opaque and compared only for equality. */
export interface ProcessStamp extends Stamp {
  readonly [stampDomain]?: "process";
}

export const stampSchema: z.ZodType<Stamp> = z.object({
  epoch: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
});

/**
 * The provider features purr can offer, by name. Each provider declares every one, true or
 * false; an absent feature has no surface at all: no read, write or background work on the
 * server, and no query, component, command or shortcut on the client. Verdicts are not one of
 * them. Names describe the feature, not any one provider's word for it.
 */
export const PROVIDER_CAPABILITY_NAMES = [
  /** Per-file "reviewed" marks kept by the provider; purr's progress follows them both ways. */
  "reviewedFiles",
  /** Merging the change through the provider: the merge box and the merge it starts. */
  "merge",
  /** Review comments held unpublished and submitted together, with a body and a verdict. */
  "batchedReview",
  /** A merge queue: enqueue and dequeue. */
  "mergeQueue",
  /** Auto-merge: enable and disable. */
  "autoMerge",
  /** The provider's own stacked pull requests: stack merge, "Rebase stack", stack grouping. */
  "nativeStacks",
  /** CI results pinned to lines, shown on the diff. */
  "ciAnnotations",
  /** Emoji reactions on comments. */
  "reactions",
  /** The provider brings the base's changes into the head on request. */
  "updateFromBase",
  /** A change can be marked draft and later ready for review (the draft filter). */
  "draftState",
  /** The viewer can move a change between draft and ready for review. */
  "draftEdits",
  /** The viewer can close a change and reopen it. */
  "closeReopen",
  /** File and image uploads into comments. */
  "attachments",
  /** Asking people to review the change, asking again, and withdrawing the request. */
  "reviewRequests",
  /** Assigning people to the change and unassigning them. */
  "assignees",
  /** Editing the body of a review once it is submitted. */
  "reviewEdits",
  /** CI results per commit, beside each commit in the commit list. */
  "commitChecks",
  /** The provider's people: who can be @-mentioned, and the profile a name's hovercard shows. */
  "people",
  /** Pull request artifacts: read the documents attached to a PR. */
  "artifacts",
] as const;

export type ProviderCapability = (typeof PROVIDER_CAPABILITY_NAMES)[number];

/**
 * What a provider supports: its column, looked up on the server by host. Sent per PR on
 * `SessionPayload` and per host on `AuthPayload`; the client never infers it.
 *
 * Adapter contract: a provider adapter sends no data for a capability its column declares
 * false. No field, event, count or state that belongs to an absent feature reaches purr from
 * its reads, so nothing downstream can show or act on it. The server's narrowing of raw reads
 * is a safety net behind this contract, not the guarantee.
 */
export type ProviderCapabilities = Readonly<Record<ProviderCapability, boolean>>;

/** The `code` a route answers (404) for a feature its PR's provider does not offer. */
export const UNSUPPORTED_CODE = "unsupported";

/** The `code` a route answers (503) when a local provider cannot be reached: its error names it. */
export const PROVIDER_UNREACHABLE_CODE = "provider-unreachable";

/** How an artifact's content is shown: rendered Markdown, a sandboxed HTML frame, or not at all. */
export type ArtifactFormat = "markdown" | "html" | "unsupported";

/** How a version relates to the commit the list was judged against. */
export type ArtifactRelation =
  | "this-commit"
  | "pr-wide"
  | "other-commit"
  | "newer-upstream"
  | "unknown-commit";

export interface ArtifactActor {
  readonly login: string;
  readonly isBot: boolean;
}

export interface ArtifactVersionRef {
  readonly fingerprint: string;
  readonly title: string;
  readonly revision: string | null;
  readonly relation: ArtifactRelation;
  /**
   * `other-commit`: how many commits the revision is behind the list's commit. `this-commit`:
   * how many the list's commit is behind the displayed head. Null otherwise, at the head, or when
   * the session's commits don't say.
   */
  readonly commitsBehind: number | null;
  /**
   * Whether the revision's commit scope can be selected now: the session's loaded commit list holds
   * it. Apart from `relation`: while commit paging is incomplete the displayed head is a session
   * commit (`other-commit`) the list doesn't hold yet, and selecting it would serve nothing.
   */
  readonly selectable: boolean;
  readonly createdBy: ArtifactActor | null;
  readonly updatedBy: ArtifactActor | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly size: number;
}

export interface ArtifactSummary {
  readonly key: string;
  readonly number: number | null;
  readonly format: ArtifactFormat;
  /**
   * The version for the scope's commit; null when it has none, or when the scope's list doesn't
   * say (`selectedKnown`). Always null in the newest list.
   */
  readonly selected: ArtifactVersionRef | null;
  /**
   * Whether `selected` is the answer: true when it is a version, or when the scope's list was read
   * whole and holds none ("No version for this commit"). False when that list was cut short (a
   * page failed, or the paging cap) and doesn't hold this artifact: `selected: null` then says
   * nothing about the commit. Always false in the newest list, which reads no commit's list.
   */
  readonly selectedKnown: boolean;
  /**
   * The artifact's newest version: the later (by `updatedAt`) of the `all` list's and the scope's,
   * so a cached `all` list older than the scope's never offers an older version as the latest.
   */
  readonly newest: ArtifactVersionRef;
  readonly webUrl: string | null;
}

export interface ArtifactsPayload {
  /** The commit the relations were judged against (`C`; the displayed head for the newest list). */
  readonly commit: string;
  readonly displayedHead: string;
  readonly artifacts: readonly ArtifactSummary[];
  /**
   * A list was cut short (a page failed, or the paging cap): an artifact absent from `artifacts`
   * may still exist, so absence is not deletion.
   */
  readonly truncated: boolean;
}

/**
 * One artifact version's content. An HTML preview carries a `previewToken`, not a URL: the
 * client builds the URL with `prApiPath(ref)`, so the server never spells a client URL shape.
 */
export type ArtifactContentPayload = {
  readonly key: string;
  readonly fingerprint: string;
  readonly version: number | null;
  readonly tooLarge: boolean;
} & (
  | { readonly format: "markdown"; readonly body: string | null }
  | {
      readonly format: "html";
      readonly source: string | null;
      readonly previewToken: string | null;
    }
  | { readonly format: "unsupported" }
);

/** The `code` a route answers with when the PR's artifacts cannot be read right now. */
export const ARTIFACTS_UNAVAILABLE_CODE = "artifacts-unavailable";

/** The `code` a route answers with when the requested artifact version no longer exists. */
export const ARTIFACT_VERSION_GONE_CODE = "artifact-version-gone";

/** One line of an artifact version's source (Markdown or HTML, as plain text) that matched. */
export interface ArtifactSearchMatch {
  readonly key: string;
  readonly fingerprint: string;
  readonly line: number;
  /** The line's first match, in UTF-16 code units of the whole line: `excerpt` may be cut. */
  readonly span: MatchSpan;
  readonly excerpt: Excerpt;
  /** Source lines around the match for the preview, each at most 400 characters. */
  readonly context: ArtifactContext;
}

/**
 * `POST …/artifacts/search`, which searches the versions purr holds and asks GitHub nothing, and
 * `POST …/artifacts/load`, which reads the PR's newest list again to search them.
 */
export interface ArtifactSearchBody {
  readonly versions: readonly { readonly key: string; readonly fingerprint: string }[];
  readonly query: SearchQuerySpec;
}

/** Both routes' answer: the first matches in the order of the versions asked, and their `total`. */
export interface ArtifactSearchPayload {
  readonly matches: readonly ArtifactSearchMatch[];
  readonly total: number;
  readonly notSearched: readonly {
    readonly key: string;
    readonly fingerprint: string;
    /** "not-reached": purr holds it, but the regex ran out of time first (`timedOut`). */
    readonly reason: "not-held" | "too-large" | "unsupported" | "not-reached";
  }[];
  /** A regex ran out of time: the version it was in may be searched in part, those after it aren't. */
  readonly timedOut?: true;
}

/** The most bytes of an artifact's body the server reads and sends. */
export const MAX_ARTIFACT_BODY_BYTES = 5 * 1024 * 1024;

/**
 * The headers a scoped read's answer carries: the identity key of the user its PR's binding
 * serves, and that binding's incarnation. An answer whose incarnation is not the tab's current
 * one is from a binding that has ended, and is discarded.
 */
export const SERVED_IDENTITY_HEADER = "X-Purr-Served-Identity";
export const BINDING_INCARNATION_HEADER = "X-Purr-Incarnation";

/** The most asset URLs one `POST /api/pr/<change>/asset-urls` mints. */
export const MAX_ASSET_URLS = 100;

/**
 * Where content came from: `published` is text GitHub already has as shown (read back from it);
 * anything else (a draft, an outbox or optimistic comment) is `unpublished`.
 */
export type ContentSource = "published" | "unpublished";

/**
 * `POST /api/pr/<change>/asset-urls`: the asset URLs in content read under the PR's binding
 * incarnation `incarnation` (its answer's `BINDING_INCARNATION_HEADER`).
 */
export interface AssetUrlsBody {
  /** Opaque: compared whole, never parsed. */
  incarnation: string;
  urls: string[];
  /** Absent or anything but `published` is read as `unpublished`. */
  source?: ContentSource;
}

/**
 * One URL's disposition from `POST /api/pr/<change>/asset-urls`:
 * - `minted`: an asset purr reads as the PR's identity, through `url`;
 * - `direct`: GitHub's own public user content, read with no token; the browser loads it as written;
 * - `held`: any other `http(s)` image, on `host`; loaded only when the reader asks, since loading it
 *   tells that host the reader's address;
 * - `blocked`: unparsable, non-`http(s)`, carrying a user name or password, or on purr's own origin
 *   (never loaded).
 */
export type AssetUrlDisposition =
  | { kind: "minted"; url: string }
  | { kind: "direct" }
  | { kind: "held"; host: string }
  | { kind: "blocked" };

/**
 * Its answer: for each asked URL, in order, its disposition.
 */
export interface AssetUrlsPayload {
  urls: AssetUrlDisposition[];
}

/**
 * `POST /api/asset-urls`: the image URLs in content on a surface that reads for no change (a
 * commit tab opened with no PR, browse). Judged with no account and never minted: an asset purr
 * reads only through an account is `blocked`, so only a URL any change would load as written,
 * with no token, is `direct`. Answered as `AssetUrlsPayload`; at most `MAX_ASSET_URLS`.
 */
export interface GlobalAssetUrlsBody {
  urls: string[];
}

/** `GlobalAssetUrlsBody`'s route. It takes no account: the client names none on it. */
export const GLOBAL_ASSET_URLS_ROUTE = "/api/asset-urls";

/** Who answers AI questions, and the keys: this computer's, so asked and answered for no account. */
export const GLOBAL_AI_ROUTES = "/api/ai/";

/** The GET /api/session (and POST /api/refresh) response. */
export interface SessionPayload {
  /** The PR this session is: a tab opened by its locator alone takes its details from here. */
  ref: PrRefPayload;
  /** What a local change's provider adds to its session, under the provider's name. */
  provider?: Readonly<Record<string, unknown>>;
  /** The poller's current checks answer, included on a successful refresh when available. */
  refreshedChecks?: PrChecksPayload;
  snapshotId?: string;
  repo: string;
  base: string;
  head: string;
  pr: PrInfo;
  commits: CommitView[];
  /** True while the server's background job is still draining remaining commit pages from GitHub. */
  commitsLoading: boolean;
  /** GitHub's total commit count for the PR (`commits.totalCount`). */
  commitsTotal: number;
  headFiles: FileView[];
  summary: ReviewSummary;
  churn: ChurnPayload;
  /**
   * The viewer's last submitted review, or null when there is none (or the
   * lookup has never succeeded for this session — e.g. built while offline).
   */
  lastReview: LastReviewPayload | null;
  /**
   * The authenticated gh user's login — resolved by the same GraphQL call as
   * the last-review lookup (`viewer{login}` rides along, see
   * `github.viewerLastReview`), never a gh call of its own. Null when that
   * lookup has never succeeded for this session (e.g. built offline); the
   * header's reviewer pill then falls back to its viewer-less wording.
   */
  viewerLogin: string | null;
  clone: SessionClonePayload;
  /**
   * Revisions the server resolved for since, commit and range scopes.
   * Revisions are appended here so a newly resolved R or T is known to
   * the client's `isPrRev` without re-fetching the session.
   */
  sinceRevs: string[];
  stamp: LedgerStamp;
  identities: { head: string; commits: Record<string, string> };
  complete: boolean;
  undoTop: UndoTop | null;
  mode: WhitespaceMode;
  /** What the PR's provider supports (host, then repo). */
  capabilities: ProviderCapabilities;
  /**
   * The connection the change is read and written through, whose outage the offline chip, the
   * outbox and its sync wording describe: GitHub's for a GitHub PR. Null for a change a local
   * provider serves: GitHub being unreachable does not take it offline, and its own failures
   * name its provider.
   */
  connection: "github" | null;
  /**
   * Whether the server polls the change for what moved outside purr, and so answers its
   * `GET status`. A change it does not poll hears of every change through events alone.
   */
  statusPolled: boolean;
}

/**
 * Session fields owned by the authenticated viewer/account rather than the PR's
 * local git snapshot. Cleared when a session crosses a principal/account
 * boundary on the server (`dropSessionViewerState`) or is projected as a
 * transitional placeholder on the client (`previousGithubData`).
 */
export const SESSION_VIEWER_FIELDS = [
  "viewerLogin",
  "lastReview",
  "refreshedChecks",
  "principal",
  "reviewCommits",
  "reviewCommitsBefore",
  "commitChecks",
  "commitChecksGeneration",
] as const;

/** A review comment's severity, lowest first — see `ReviewCommentPayload.severity`. */
export const COMMENT_SEVERITIES = ["low", "medium", "high"] as const;
export type CommentSeverity = (typeof COMMENT_SEVERITIES)[number];

/**
 * One review comment as GitHub holds it — inside a thread, pending (part of
 * the viewer's unsubmitted review) or published. Ids are GraphQL node ids;
 * they are what every mutation (edit, delete, react) is keyed by.
 */
export interface ReviewCommentPayload {
  id: string;
  databaseId: number | null;
  author?: string;
  /**
   * `author`'s real GraphQL actor type (`__typename === "Bot"`) — NOT
   * inferred from the login string, so a human/org account that happens to
   * share a well-known bot's login is never mislabeled. Undefined only when
   * `author` itself is (no author at all).
   */
  authorIsBot?: boolean;
  /** `author`'s real profile (GraphQL's `Actor.url`) — set when `authorIsBot`, so a mention renders to the bot's actual `github.com/apps/<slug>` page rather than the wrong (or nonexistent) `github.com/<login>`. */
  authorUrl?: string;
  body: string;
  createdAt: string;
  /**
   * The severity GitHub gave this comment, shown as its label. Only Copilot
   * code review sets one (`copilotCodeReviewSeverity`), and nobody can set
   * one when commenting; absent on every other comment, and on a level purr
   * doesn't know.
   */
  severity?: CommentSeverity;
  /** True while the comment belongs to the viewer's pending review. */
  pending: boolean;
  viewerCanUpdate: boolean;
  viewerCanDelete: boolean;
  url: string | null;
  reactions: ReactionGroup[];
  /**
   * True for a comment that only exists in the server's offline outbox —
   * written while GitHub was unreachable, waiting to sync. Its `id` is a
   * local outbox id (`local:` prefix); edit/delete on it operate on the
   * outbox, and it turns into a real GitHub comment when the replay lands.
   */
  local?: boolean;
  /** Set when replaying this local comment failed with a real API error (not offline). */
  syncError?: string;
  /**
   * True when an outbox replay may have reached GitHub and ended ambiguously; never replayed
   * automatically until the user chooses Post again or Discard.
   */
  indeterminate?: boolean;
  /**
   * On a local comment another signed-in identity than this tab's owns: the login it posts
   * as when its replay lands (spec §8.3). Absent on the tab's own local comments.
   */
  ownerLogin?: string;
}

/** One GitHub review thread: an anchored root comment plus its replies. */
export interface ReviewThreadPayload {
  id: string;
  path: string;
  /**
   * "FILE" for a whole-file comment (GitHub's addPullRequestReviewThread
   * with subjectType FILE, no line). Verified LIVE that `line` on a FILE
   * thread is NOT reliably null — GitHub returned `line: 1` for one real
   * file-level thread — so THIS field, never `line`, is what distinguishes
   * a genuine file-level thread from an outdated anchorless LINE one (which
   * also carries `line: null`). Consumers must branch on `subjectType`
   * before ever looking at `line`/`startLine`/`originalLine` (see
   * web/src/lib/threads.ts `threadAnchorLine`).
   */
  subjectType: "LINE" | "FILE";
  /** The anchor line (the END of a multi-line range) for a LINE thread; null when outdated. Not reliably meaningful for a FILE thread — see `subjectType`. */
  line: number | null;
  /**
   * The start of a multi-line range. For single-line threads GitHub reports
   * null or `line` itself (both observed live) — only `startLine !== null &&
   * startLine !== line` means an actual range.
   */
  startLine: number | null;
  /**
   * The line the thread was written against, numbered in the file AS OF
   * `originalCommit` (RIGHT) — the one anchor that never moves. For a
   * non-outdated thread `line` is GitHub's mapping of this same content onto
   * the current head; for an outdated one `line` is unreliable (observed
   * live: non-null `line`s that differ from `originalLine` on outdated
   * threads with an empty `diffHunk`), so `originalCommit:originalLine` is
   * the only trustworthy position. See web/src/lib/threadPlacement.ts.
   */
  originalLine: number | null;
  /** `originalLine`'s range start, in the same coordinates. */
  originalStartLine: number | null;
  /**
   * The PR head commit the thread was written against — the rev in which
   * `originalLine` is exact. Null only for a synthetic (outbox) thread.
   */
  originalCommit: string | null;
  /**
   * The commit GitHub currently numbers `line` in — the root comment's
   * `commit`. GitHub moves it to each new head while the thread stays live,
   * so it is normally the PR head; a comment posted at an earlier commit
   * (purr's commit-anchored comments, or github.com's single-commit view)
   * keeps that commit until the next push. Null when unknown (a synthetic
   * outbox thread written at head).
   */
  commit: string | null;
  /**
   * GitHub's own unified-diff snippet for the root comment: the hunk at
   * `originalCommit`, cut off at the commented line — exactly what github.com
   * renders in the Conversation tab. Empty when GitHub has none (a
   * synthetic outbox thread, or the odd outdated thread GitHub itself lost
   * the hunk for). The inbox shows this for a thread whose anchor is not in
   * the current diff, so an outdated comment is never drawn on a guessed
   * line.
   */
  diffHunk: string;
  side: Side;
  startSide: Side | null;
  isResolved: boolean;
  isOutdated: boolean;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  comments: ReviewCommentPayload[];
  /**
   * True when `comments` is known-incomplete: the per-thread pagination drain
   * hit its safety cap or failed partway. The UI says so instead of silently
   * showing a shorter thread than github.com.
   */
  commentsTruncated: boolean;
}

/** A top-level PR conversation (issue) comment. */
export interface ConversationCommentPayload {
  id: string;
  databaseId: number | null;
  author?: string;
  /** See `ReviewCommentPayload.authorIsBot`. */
  authorIsBot?: boolean;
  /** See `ReviewCommentPayload.authorUrl`. */
  authorUrl?: string;
  body: string;
  createdAt: string;
  viewerCanUpdate: boolean;
  viewerCanDelete: boolean;
  url: string | null;
  reactions: ReactionGroup[];
  /** True for an outbox-only comment awaiting sync — see `ReviewCommentPayload.local`. */
  local?: boolean;
  /** Set when replaying this local comment failed with a real API error (not offline). */
  syncError?: string;
  /** See `ReviewCommentPayload.indeterminate`. */
  indeterminate?: boolean;
  /** See `ReviewCommentPayload.ownerLogin`. */
  ownerLogin?: string;
}

/** The viewer's unsubmitted (PENDING) review, if any. */
export interface PendingReviewPayload {
  id: string;
  body: string;
}

/**
 * Fields every timeline event shares — the sort key (`at`) and who did it.
 * `actorIsBot`/`actorUrl` are on the BASE (not just `TimelineReviewEvent`)
 * so every event type that requests `actor{login __typename url}` in
 * `TIMELINE_QUERY` (src/github.ts) gets them for free — see
 * `ReviewCommentPayload.authorIsBot`'s own doc for what they mean and why
 * they can never be guessed from the login string. Absent for
 * `PullRequestCommit`, whose "actor" is a commit author (a git identity,
 * not a GitHub actor) — same "absent means unknown, not false" convention.
 */
interface TimelineEventBase {
  /** GraphQL node id (or a synthesized id for grouped commit-push runs). */
  id: string;
  /** ISO instant this event happened — the sole chronological-interleaving key. */
  at: string;
  actor?: string;
  actorIsBot?: boolean;
  actorUrl?: string;
}

/** GitHub's four review-submission verdicts (`PENDING` never appears here — reviews are always submitted by the time the timeline shows them). */
export type ReviewEventState = "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";

/** A submitted PullRequestReview: verdict, body, and how many inline comments it carried. */
export interface TimelineReviewEvent extends TimelineEventBase {
  type: "review";
  state: ReviewEventState;
  body: string;
  url: string | null;
  commentCount: number;
  /** Whether the viewer may update this review's body on GitHub (`PullRequestReview.viewerCanUpdate`). */
  viewerCanUpdate?: boolean;
}

/** A previously-submitted review dismissed by a maintainer. */
export interface TimelineReviewDismissedEvent extends TimelineEventBase {
  type: "review_dismissed";
  dismissalMessage: string | null;
}

/** A reviewer (or team) requested on the PR. */
export interface TimelineReviewRequestedEvent extends TimelineEventBase {
  type: "review_requested";
  requestedReviewer?: string;
}

/** A previously-requested reviewer (or team) removed from the PR. */
export interface TimelineReviewRequestRemovedEvent extends TimelineEventBase {
  type: "review_request_removed";
  requestedReviewer?: string;
}

/** One commit within a grouped commit-push run. */
export interface TimelineCommitEntry {
  oid: string;
  short: string;
  messageHeadline: string;
  author?: string;
  committedDate: string;
}

/**
 * One or more consecutive `PullRequestCommit` timeline items collapsed into a
 * single run — GitHub emits one item per commit, but a 30-commit push should
 * read as one "pushed 30 commits" row, not thirty. `at` is the LAST commit's
 * `committedDate` (the run's own chronological position); `commits` keeps
 * GitHub's own order (oldest first) for the expanded list.
 */
export interface TimelineCommitsPushedEvent extends TimelineEventBase {
  type: "commits_pushed";
  commits: TimelineCommitEntry[];
}

/** A short commit reference for before/after force-push rows. */
export interface TimelineCommitRef {
  oid: string;
  short: string;
}

/** A force-push that rewrote the PR's head ref. */
export interface TimelineForcePushEvent extends TimelineEventBase {
  type: "force_pushed";
  beforeCommit: TimelineCommitRef | null;
  afterCommit: TimelineCommitRef | null;
}

/** Draft → ready for review. */
export interface TimelineReadyForReviewEvent extends TimelineEventBase {
  type: "ready_for_review";
}

/** Ready for review → converted back to draft. */
export interface TimelineConvertToDraftEvent extends TimelineEventBase {
  type: "convert_to_draft";
}

/** The PR merged. */
export interface TimelineMergedEvent extends TimelineEventBase {
  type: "merged";
  mergeRefName: string;
  /** The merge commit — null when GitHub's `MergedEvent.commit` came back
   * empty (observed only for very old/edge-case merges). */
  commit: TimelineCommitRef | null;
}

/** The PR closed without merging. */
export interface TimelineClosedEvent extends TimelineEventBase {
  type: "closed";
}

/** A previously closed PR reopened. */
export interface TimelineReopenedEvent extends TimelineEventBase {
  type: "reopened";
}

/** The PR's title was edited. */
export interface TimelineRenamedTitleEvent extends TimelineEventBase {
  type: "renamed_title";
  previousTitle: string;
  currentTitle: string;
}

/**
 * One event on the PR's GitHub timeline — everything the Conversation view
 * interleaves with issue comments, chronologically, by `at`. Read-only: purr
 * never mutates any of these (see `src/github.ts`'s `listTimeline`).
 */
export type TimelineEventPayload =
  | TimelineReviewEvent
  | TimelineReviewDismissedEvent
  | TimelineReviewRequestedEvent
  | TimelineReviewRequestRemovedEvent
  | TimelineCommitsPushedEvent
  | TimelineForcePushEvent
  | TimelineReadyForReviewEvent
  | TimelineConvertToDraftEvent
  | TimelineMergedEvent
  | TimelineClosedEvent
  | TimelineReopenedEvent
  | TimelineRenamedTitleEvent;

/**
 * The GET /api/pr/.../review response: everything comment-shaped on the PR —
 * the viewer's pending review, all review threads (pending comments
 * included), the conversation, and the GitHub timeline (submitted reviews,
 * force-pushes, commit pushes, ready/draft toggles, merge/close/reopen,
 * title renames). Mutation routes return this same payload, refetched, so
 * the client cache is always whole-picture consistent.
 */
export interface HeldOutboxGroup {
  owner: { login: string } | null;
  count: number;
  entryIds: string[];
}

export interface ReviewPayload {
  /**
   * Which read this answer came from. `epoch` names the server process and
   * `revision` is its per-PR read sequence. A same-epoch answer at or above
   * a write acknowledgement includes it. Epochs are compared only for equality.
   */
  stamp?: ProcessStamp;
  /**
   * The latest write queued to the outbox that this answer's merged outbox includes: a queued
   * write is shown in it at or below this stamp, whatever GitHub data `stamp` names.
   */
  outboxStamp?: ProcessStamp;
  /** A write's answer: what it committed (an outbox write's is `queued`). */
  receipt?: WriteReceipt;
  /** GitHub accepted the write, but its follow-up review read failed. */
  writeUnconfirmed?: boolean;
  pending: PendingReviewPayload | null;
  threads: ReviewThreadPayload[];
  conversation: ConversationCommentPayload[];
  timeline: TimelineEventPayload[];
  /**
   * True when GitHub was unreachable and this payload is the last
   * successfully fetched one (or empty when none was ever fetched), with any
   * outbox comments merged in as `local` — not a fresh read.
   */
  offline?: boolean;
  /** Non-network error encountered while fetching timeline events. */
  timelineError?: string;
  /** Queued writes held because their owner is not signed in or predates ownership tracking. */
  heldOutbox?: HeldOutboxGroup[];
}

/** The three review verdicts GitHub accepts for a submitted review. */
export type SubmitEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";

/**
 * Result of toggling or setting a single file's reviewed state. `headChanged`
 * is true when the file's PR-head ("all changes") reviewed status flipped as
 * a result — the trigger for pushing GitHub's native Viewed checkbox.
 */
export interface FileReviewResult {
  path: string;
  reviewed: boolean;
  headChanged: boolean;
}

/**
 * One file's verdict and coverage in one view after a review write: the
 * head view (`scope: "head"`) and every commit view the file appears in, so
 * the client patches those without refetching. Range views are not listed;
 * the client drops cached range entries naming the path and refetches.
 */
export interface FileViewUpdate {
  scope: string;
  path: string;
  reviewed: boolean;
  coverage: CoverageCounts;
}

/**
 * The POST .../reviewed response: the file's new verdict, the refreshed
 * summary, every affected view, and the transaction Undo can revert.
 */
export interface ReviewedResult extends FileReviewResult {
  snapshotId?: string;
  summary: ReviewSummary;
  views: FileViewUpdate[];
  transactionId: string;
  /** The All-changes paths of the checked files whose changed-since entry still stands (pending-optimism spec §3.2). */
  blocked: string[];
  /** Lines removed since their review that checking the files in All changes marked reviewed with them. */
  removedLines: number;
  committed: number;
  at: number;
  epoch: number;
  undoTop: UndoTop | null;
  before?: FileViewUpdate[];
  identities: Record<string, string>;
  mode: WhitespaceMode;
}

/**
 * The POST .../reviewed/bulk response: the refreshed summary, which paths
 * had a head-status flip and so got an implicit Viewed push kicked off (the
 * client polls /sync-status for just these after a short delay), every
 * affected view, and the one transaction the whole bulk write made.
 */
export interface ReviewedBulkResult {
  snapshotId?: string;
  summary: ReviewSummary;
  syncPaths: string[];
  views: FileViewUpdate[];
  transactionId: string;
  /** The All-changes paths of the checked files whose changed-since entry still stands (pending-optimism spec §3.2). */
  blocked: string[];
  /** Lines removed since their review that checking the files in All changes marked reviewed with them. */
  removedLines: number;
  committed: number;
  at: number;
  epoch: number;
  undoTop: UndoTop | null;
  before?: FileViewUpdate[];
  identities: Record<string, string>;
  mode: WhitespaceMode;
}

/** The transaction a plain Undo would undo now: what answers carry as `undoTop` (spec §2.4). */
export interface UndoTop {
  id: string;
  label: string;
}

/** Where an undone review action happened, as the PR stands now (spec §7.2). */
export interface UndoLocation {
  /** The canonical scope string; "head" once the action's scope no longer resolves or holds the file. */
  scope: string;
  path: string;
  /** The action's first changed line, re-mapped; absent for a file check, or once that line is gone. */
  side?: Side;
  line?: number;
}

/**
 * The POST .../review/undo response. `undone` is false, and nothing changed,
 * when the stack is empty, the toast's transaction is no longer the newest,
 * or a background write touched its records since (the stack is then
 * cleared). `remaining` is the stack's depth after the call.
 */
export interface UndoResult {
  snapshotId?: string;
  undone: boolean;
  reason?: "empty" | "notTop" | "unsafe";
  summary: ReviewSummary;
  label?: string;
  location?: UndoLocation;
  remaining: number;
  views: FileViewUpdate[];
  committed: number;
  at: number;
  epoch: number;
  undoTop: UndoTop | null;
  before?: FileViewUpdate[];
  identities: Record<string, string>;
  mode: WhitespaceMode;
}

/** The POST /api/sync response: how many files' Viewed state was pushed to GitHub. */
export interface SyncViewedResult {
  pushed: number;
  total: number;
  /** No writable lease ran (signed out, identity changed): nothing was compared or sent. */
  skipped?: true;
}

/**
 * The GET /api/pr/.../sync-status response: paths still being pushed to
 * GitHub's Viewed state (including paths debounce-buffered but not yet
 * dispatched), and paths whose last push attempt failed (retried on the
 * PR's next reviewed change). Powers the failure toast only — success is
 * quiet. `staleSkipped` is set when a batch was dropped because the PR
 * gained commits upstream since the session was built (pushing would have
 * marked content the user never saw); it clears once a post-refresh
 * reconciliation converges GitHub against the new head. `staleEpoch` counts
 * stale episodes monotonically, so the client can toast once per NEW
 * episode even when it never observes the cleared window between two.
 */
export interface SyncStatusPayload {
  pending: string[];
  failed: string[];
  staleSkipped: boolean;
  staleEpoch: number;
}

/** The POST /api/pr/.../review/submit response. */
export interface SubmitResult {
  receipt?: WriteReceipt;
  url?: string;
  state?: string;
  ok?: boolean;
}

/** The GET /api/pr/.../review/description response. */
export interface DescriptionPayload {
  stamp?: LedgerStamp;
  body: string;
}

/** The POST /api/pr/.../review/draft request body: `true` converts to draft, `false` marks ready. */
export interface DraftBody {
  draft: boolean;
}

/** The POST /api/pr/.../review/state request body. */
export interface StateBody {
  action: "close" | "reopen";
}

/**
 * A change of a PR's state the viewer may make now (`PrChecksPayload.stateActions`): marking
 * a draft ready and converting to draft go through `POST review/draft`, closing and reopening
 * through `POST review/state`.
 */
export type StateAction = "mark-ready" | "convert-to-draft" | "close" | "reopen";

/** The PATCH /api/pr/.../review/description request body. */
export interface DescriptionPatchBody {
  body: string;
  base?: string;
}

/** The PATCH /api/pr/.../review/description response. */
export interface DescriptionPatchResult {
  stamp?: LedgerStamp;
  ok: boolean;
  body: string;
}

/** The 409 conflict payload returned when PATCH /api/pr/.../review/description encounters a modified body on GitHub. */
export interface DescriptionConflictPayload {
  stamp?: LedgerStamp;
  error?: string;
  code: "description-changed";
  current: string;
}

/**
 * A pull request as the wire names it: its opaque `locator`, plus `repoPath` (`owner/repo` as the
 * provider spells it), `repoName` and `number` for display only. The client never builds, splits
 * or parses any of them: it compares locators and shows the other two.
 */
export interface PrRefPayload {
  /**
   * The server the PR is on, as `HostEntry.host` names it: what its links, its account and its
   * server's routes are found by. Absent for a change a local provider serves, which is on none.
   */
  host?: string;
  /** `owner/repo` for display; never split or compared as an identity. */
  repoPath: string;
  /** The repo's own name (`repo` of `owner/repo`), for short labels such as a tab's `repo#n`. */
  repoName: string;
  /**
   * The repo's owner as the provider spells it (`owner` of `owner/repo`): with `repoName`, what
   * the finder matches typed words with, so the client never splits `repoPath`.
   */
  repoOwner: string;
  /**
   * The finder's scopes the PR is in: a chip keeps it when it is everything or has the `scope` of
   * one of these. Absent for a change a local provider serves, which only everything keeps.
   */
  scopes?: PrScopesPayload;
  /** The PR's number, for display (`#n`). */
  number: number;
  /**
   * The PR's opaque name, `provider:host:…` (`prApiPath` routes by it): compare it with
   * `===` (case-sensitively), never parse or build it. Set on every ref the server sends; the
   * client holds a PR only by a ref the server gave it.
   */
  locator: string;
  /**
   * Whether opening the change needs a GitHub account: true for a GitHub PR, false for a change
   * a local provider serves. Set on every ref the server sends.
   */
  needsAccount?: boolean;
  /**
   * The `AuthPayload.subjects` entry that says who counts as "you" on this change (a reviewer
   * requested, an assignee): its provider's. Set on every ref the server sends.
   */
  subjectsKey?: string;
  /**
   * Whether the provider has external web pages on the configured host (true for a GitHub PR, false
   * for a change a local provider serves). Set on every ref the server sends.
   */
  webLinks?: boolean;
  /**
   * What the change's provider offers on it: the same answer its session carries
   * (`SessionPayload.capabilities`), so a tab whose session is still loading, or failed, asks
   * only what it is served. Set on a ref the server sends for one change (an open, a resolve, a
   * session, the launch's); a list row leaves it out, and a tab holding such a ref learns it by
   * resolving its locator (`POST /api/prs/resolve`), as it learns `needsAccount`.
   */
  capabilities?: ProviderCapabilities;
  /**
   * The change's provider as the user reads it ("GitHub", "Demo"): what the client's copy names
   * it by. Set where `capabilities` is.
   */
  providerName?: string;
}

/**
 * The header every request of the web client carries, naming the wire protocol it speaks
 * (`CLIENT_PROTOCOL`). A write without it comes from a page loaded before the protocol changed:
 * the server refuses it with 409 `CLIENT_OUTDATED` before anything is stored, so an outdated page
 * never writes the old shapes.
 */
export const CLIENT_PROTOCOL_HEADER = "X-Purr-Client";

/**
 * The header a page names the server's page secret in: the AI routes answer no request without
 * it. The page has it from the address purr opened it at, whose fragment carries it as
 * `PAGE_SECRET_PARAM`.
 */
export const PAGE_SECRET_HEADER = "X-Purr-Page";
export const PAGE_SECRET_PARAM = "purr-page";

/**
 * The protocol this build's client speaks: PRs named by locator, identities by identity key, and
 * each request the server it is of, or all of them.
 */
export const CLIENT_PROTOCOL = "3";

/**
 * The error code of a write refused because the page speaks an older protocol (reload it), and of
 * any request on a path only an older page asks.
 */
export const CLIENT_OUTDATED = "client-outdated";

/**
 * The path prefix of a PR's routes: `/api/pr/<locator>`, the ref's locator encoded as one
 * segment. The server reads what the locator names; the client only puts it in the path.
 */
/** What names a PR to the client: its locator, the one thing keys and routes are built from. */
export type PrLocated = Pick<PrRefPayload, "locator">;

export const prApiPath = ({ locator }: Pick<PrRefPayload, "locator">): string =>
  `/api/pr/${encodeURIComponent(locator)}`;

/**
 * A review write's operation id (`?op=`): the time it was issued, in base-36 milliseconds, and a
 * random part. The server fences an id it may have forgotten by when it was issued, never by
 * remembering every id it saw.
 */
export const newOperationId = (now: number = Date.now()): string =>
  `${now.toString(36)}.${crypto.randomUUID()}`;

/** When operation `id` was issued (`newOperationId`); 0 for an id that does not say. */
export const operationIssuedAt = (id: string): number => {
  const issued = /^([0-9a-z]{1,11})\./.exec(id)?.[1];
  if (issued === undefined) return 0;
  const at = Number.parseInt(issued, 36);
  return Number.isSafeInteger(at) ? at : 0;
};

const PR_API_PATH = /^\/api\/pr\/([^/]+)\/(.+)$/;

/**
 * A PR route's locator, decoded but not validated, and the tail after its prefix; null for any
 * other path (`/api/pr/open` has no tail). Takes a pathname (no query). A segment that does not
 * decode is returned undecoded, so the server refuses it as a locator rather than as an unknown
 * route. The server tells the retired `/api/pr/:owner/:repo/:number/…` shape apart before it
 * asks; what the locator names is the server's to decide, and the client reads only which
 * locator it sent.
 */
export const parsePrApiPath = (path: string): { locator: string; tail: string } | null => {
  const match = PR_API_PATH.exec(path);
  if (!match?.[1] || !match[2]) return null;
  let locator: string;
  try {
    locator = decodeURIComponent(match[1]);
  } catch {
    locator = match[1];
  }
  return { locator, tail: match[2] };
};

/**
 * Where a PR-selector candidate came from, cheapest tier first: an open tab,
 * a saved session, the viewer's own open PRs (the query-independent `yours`
 * tier), a scope prefetch, or a scoped text search.
 */
export type PrSource = "open" | "session" | "yours" | "scope" | "search";

/** One entry of GET /api/lists/recent: a saved session or an open PR of the cwd repo. */
/** A recents entry's fields beside its ref (`RecentPr`). */
export interface RecentPrFields {
  title?: string;
  branch?: string;
  updatedAt?: string;
  source: Exclude<PrSource, "scope" | "search">;
}

/**
 * One entry of GET /api/lists/recent. `R` is the ref: the wire's `PrRefPayload`, or the server's
 * own owner/repo ref before its answer is put on the wire.
 */
export type RecentPr<R = PrRefPayload> = R & RecentPrFields;

/**
 * One PR-selector candidate: a recent (saved session / cwd-repo open PR), the
 * viewer's own open PRs (`yours`), or a text-search hit. Every field beyond
 * the ref is optional because the cheapest tier that knows a PR wins — a
 * saved session knows the branch but not the title, an open tab knows neither.
 * Remote hits now carry `branch` too: GraphQL search exposes `headRefName`,
 * which the REST search API did not.
 */
/** A selector candidate's fields beside its ref (`SearchResultPr`). */
export interface SearchResultFields {
  title?: string;
  branch?: string;
  updatedAt?: string;
  author?: string;
  /** True when GraphQL's `PullRequest.author.__typename` is `"Bot"` (a GitHub App account). */
  authorIsBot?: boolean;
  isDraft?: boolean;
  source: PrSource;
  /** 0-based index in the GitHub text-search response, when GitHub matched this PR. */
  searchRank?: number;
}

/** One PR-selector candidate (see `SearchResultFields`); `R` as in `RecentPr`. */
export type SearchResultPr<R = PrRefPayload> = R & SearchResultFields;

/**
 * Recents/tabs first, then remote hits, deduplicated by `keyOf` (each side passes
 * its own owner of the PR key: the server's lowercased legacy key, the client's
 * canonical tab key), so duplicates that differ only in case collapse. A duplicate still contributes fields the
 * kept entry lacks — a saved session carries no title, an open tab carries
 * neither title nor branch, and an overlapping text-search hit contributes its
 * `searchRank` (keeping the smallest defined rank).
 */
export const mergeSearchPrs = <T extends SearchResultFields>(
  keyOf: (pr: T) => string,
  ...lists: (readonly T[])[]
): T[] => {
  const byKey = new Map<string, T>();
  for (const pr of lists.flat()) {
    const key = keyOf(pr);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...pr });
      continue;
    }
    existing.title ??= pr.title;
    existing.branch ??= pr.branch;
    existing.updatedAt ??= pr.updatedAt;
    existing.author ??= pr.author;
    existing.isDraft ??= pr.isDraft;
    if (pr.searchRank !== undefined) {
      existing.searchRank =
        existing.searchRank === undefined
          ? pr.searchRank
          : Math.min(existing.searchRank, pr.searchRank);
    }
  }
  return [...byKey.values()];
};

const sameMembers = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((entry) => b.includes(entry));

/**
 * Whether a copy of a row on `page` was read now: one of the identities that brought it
 * answered "ok" on that page (a degraded source's copy is its last good page, read earlier).
 */
const answeredNow = <R, S>(row: BrowsePrRow<R, S>, page: BrowsePage<R, S>): boolean =>
  (row.as ?? []).some((key) =>
    page.sources?.some((source) => source.identityKey === key && source.status === "ok"),
  );

/**
 * When a copy of a row on `page` was read: the latest `readAt` among the identities that brought
 * it and answered "ok" (NaN when none says).
 */
const readTime = <R, S>(row: BrowsePrRow<R, S>, page: BrowsePage<R, S>): number => {
  const times = (row.as ?? []).flatMap((key) =>
    (page.sources ?? []).flatMap((source) =>
      source.identityKey === key && source.status === "ok" && source.readAt !== undefined
        ? [Date.parse(source.readAt)]
        : [],
    ),
  );
  return times.length === 0 ? NaN : Math.max(...times);
};

/** One copy of a row, whether it was read now, and when (NaN when unknown). */
interface BrowseCopy<R, S> {
  row: BrowsePrRow<R, S>;
  now: boolean;
  readAt: number;
}

const copyOf = <R, S>(row: BrowsePrRow<R, S>, page: BrowsePage<R, S>): BrowseCopy<R, S> => ({
  row,
  now: answeredNow(row, page),
  readAt: readTime(row, page),
});

/**
 * Whether `other` is fresher than `kept`: read now beats a last good copy; then the source read
 * later (checks and review state move without the PR's `updatedAt`); then the later `updatedAt`.
 * A tie keeps `kept`.
 */
const isFresher = <R, S>(other: BrowseCopy<R, S>, kept: BrowseCopy<R, S>): boolean => {
  if (other.now !== kept.now) return other.now;
  if (Number.isFinite(other.readAt) && Number.isFinite(kept.readAt) && other.readAt !== kept.readAt)
    return other.readAt > kept.readAt;
  const otherAt = Date.parse(other.row.updatedAt);
  const keptAt = Date.parse(kept.row.updatedAt);
  return Number.isFinite(otherAt) && (!Number.isFinite(keptAt) || otherAt > keptAt);
};

/**
 * The copies of one row as one: the fresher copy's fields, `as` unioned in first-seen order,
 * the smallest rank, and `kept`'s `via` only while it still equals the merged `as`.
 */
const mergeBrowseRow = <R, S>(
  kept: BrowseCopy<R, S>,
  other: BrowseCopy<R, S>,
): BrowseCopy<R, S> => {
  const keptAs = kept.row.as ?? [];
  const added = (other.row.as ?? []).filter((key) => !keptAs.includes(key));
  const rank =
    other.row.searchRank !== undefined &&
    (kept.row.searchRank === undefined || other.row.searchRank < kept.row.searchRank)
      ? other.row.searchRank
      : kept.row.searchRank;
  const fresher = isFresher(other, kept);
  if (!fresher && added.length === 0 && rank === kept.row.searchRank) return kept;
  const as = [...keptAs, ...added];
  const { via } = kept.row;
  const row: BrowsePrRow<R, S> = { ...(fresher ? other.row : kept.row), as };
  delete row.via;
  if (rank === undefined) delete row.searchRank;
  else row.searchRank = rank;
  if (via !== undefined && sameMembers(via, as)) row.via = via;
  return {
    row,
    now: kept.now || other.now,
    // The read time of the copy whose fields were kept: a copy that adds only `as` or a rank
    // (a degraded source's last good copy has no read time) never moves it.
    readAt: fresher ? other.readAt : kept.readAt,
  };
};

/**
 * The one browse-row merge (server per answer, client across Load-more pages).
 * - Rows are keyed by `keyOf`, which each side passes: the server merges one answer's pages by
 *   `owner/repo#number` exactly as spelled (`legacyKeyAsGiven`; GitHub returns one spelling, so
 *   one PR keeps one key), the client merges Load-more pages by each row's locator.
 * - A row's fields come from its freshest copy: one an identity answered "ok" with on its page
 *   beats a degraded identity's last good copy; between equals, the source read later
 *   (`sources[].readAt`); then the later `updatedAt`; a tie keeps the first. Its position stays where its first copy was.
 * - `as` lists union in first-seen order, and a merged copy keeps the smallest `searchRank`
 *   (`mergeSearchPrs`' rule; only text answers carry one).
 * - A row keeps its first copy's `via` only while it equals the merged `as`.
 * - A row nothing merges into (or whose copies change nothing) is returned as the same object.
 * - Pages without `sources` (one identity) dedupe by that key: a later copy
 *   is dropped.
 */
export const mergeBrowsePages = <R, S>(
  pages: readonly BrowsePage<R, S>[],
  keyOf: (row: BrowsePrRow<R, S>) => string,
): BrowsePrRow<R, S>[] => {
  const merged: BrowseCopy<R, S>[] = [];
  const at = new Map<string, number>();
  for (const page of pages) {
    for (const row of page.rows) {
      const key = keyOf(row);
      const index = at.get(key);
      if (index === undefined) {
        at.set(key, merged.length);
        merged.push(copyOf(row, page));
      } else if (page.sources !== undefined) {
        merged[index] = mergeBrowseRow(merged[index]!, copyOf(row, page));
      }
    }
  }
  return merged.map((copy) => copy.row);
};

const MIN_REMOTE_QUERY = 2;
const DIGITS_ONLY = /^#?\d+$/;

/**
 * Whether `text` is worth a remote PR text search on GitHub. Queries shorter
 * than two characters or consisting only of a bare/hash-prefixed number are
 * answered locally without asking GitHub.
 */
export const isRemoteSearchable = (text: string): boolean => {
  const trimmed = text.trim();
  return trimmed.length >= MIN_REMOTE_QUERY && !DIGITS_ONLY.test(trimmed);
};

/**
 * A scope as one server's own search reads it, once that server is chosen: a repo, its owner
 * (`user:` matches orgs too), or everything. Scope is a HARD filter on every tier and the one
 * qualifier that shapes the remote query. The page holds a `ScopePayload` instead.
 */
export type FinderScope =
  | { kind: "repo"; owner: string; repo: string }
  | { kind: "owner"; owner: string }
  | { kind: "global" };

/**
 * The finder's scope chip, GitHub's command-palette model: a repository, its owner or everything,
 * the first two on one server. The server makes it; the client compares `scope` with `===`, sends
 * it back and shows `label`. `kind` is all it may tell scopes apart by.
 */
export interface ScopePayload {
  /** The scope's opaque name: a list's `scope=`, and what is remembered of a choice. */
  scope: string;
  kind: "all" | "repo" | "owner";
  /** What the chip says, with its server when purr has several. */
  label: string;
  /** What Backspace widens it to. Absent for everything. */
  wider?: ScopePayload;
  /**
   * A repository's `owner/repo`, in lower case: what a bare `#42` typed under it is read on, as
   * text, and what a typed name is compared with to offer it. Absent while it is `unserved`.
   */
  repoPath?: string;
  /** Purr doesn't have its server now, so nothing typed under it names a PR. */
  unserved?: true;
}

/** The scopes a PR is in beside everything: its repository's and that one's owner's. */
export interface PrScopesPayload {
  repo: ScopePayload;
  owner: ScopePayload;
}

/** Everything, on every server: the one scope the client has without being given it. */
export const ALL_SCOPE: ScopePayload = { scope: "all", kind: "all", label: "Everywhere" };

/** `POST /api/scopes/resolve`'s body: a scope as it was remembered, by any version of purr. */
export interface ScopeResolveBody {
  saved: string;
}

/** Its answer: the scope, or that it no longer says which server it is on. */
export type ScopeResolveResult = ScopePayload | { dropped: true };

/**
 * Which GitHub involvement qualifier a fetch asks for. The finder uses
 * `involves` (the superset) for its query-independent `yours` tier; the
 * dashboard offers all seven as a single-select group.
 */
export const PR_INVOLVEMENTS = [
  "all",
  "author",
  "assignee",
  "review-requested",
  "mentions",
  "involves",
  "reviewed-by",
] as const;

export type PrInvolvement = (typeof PR_INVOLVEMENTS)[number];

export const isPrInvolvement = (value: string): value is PrInvolvement =>
  (PR_INVOLVEMENTS as readonly string[]).includes(value);

/**
 * Why the remote tier looks the way it does — the finder's degraded-mode
 * vocabulary:
 *
 * - `ok` — a text search ran and answered.
 * - `local-complete` — the scope's whole open-PR set is held locally
 *   (`issueCount <= first` on the prefetch), so the keystroke was answered
 *   with ZERO calls. The common case in a normal-sized repo.
 * - `skipped` — the query is remote-pointless by design (digits-only, or
 *   under two characters).
 * - `superseded` — a newer query in the same scope replaced this one before it
 *   reached gh. Latest-wins coalescing's answer: nobody renders it (the client
 *   always shows the newest query), but it is not a failure and not a design
 *   skip, so it says so rather than borrowing another status's meaning.
 * - `rate-limited` — GitHub refused; `resetAt` says when to try again.
 * - `budget` — purr refused, to keep headroom for interactive work; same
 *   `resetAt`, since that is when the window reopens.
 * - `offline` — gh could not reach GitHub at all.
 * - `error` — any other gh failure; `message` carries its stderr.
 * - `loading` — one server of several has not answered yet; `retryAfterMs` says when to ask again.
 */
export type RemoteSearchStatus =
  | "ok"
  | "local-complete"
  | "skipped"
  | "superseded"
  | "rate-limited"
  | "budget"
  | "offline"
  | "error"
  | "loading";

/**
 * Remote search/browse statuses that represent a degraded remote outcome
 * (`rate-limited`, `budget`, `offline`, `error`) — shared by the server
 * searcher, the PR finder, the PR dashboard, and the background-refresh gate.
 */
export const DEGRADED_REMOTE_STATUSES: ReadonlySet<string> = new Set<RemoteSearchStatus>([
  "rate-limited",
  "budget",
  "offline",
  "error",
]);

/** The remote half's self-report, so the client can render an honest status line. */
export interface RemoteSearchState {
  status: RemoteSearchStatus;
  /** ISO 8601, for `rate-limited`/`budget` — drives the live retry countdown. */
  resetAt?: string;
  /** ISO 8601 timestamp for when the next attempt will be made or can be made. */
  nextAttemptAt?: string;
  /** When to ask again for a server's part of a list over several that is missing now. */
  retryAfterMs?: number;
  /** gh's stderr, for `error`. */
  message?: string;
  /** True when the scope's complete open-PR set answered locally. */
  complete?: boolean;
  /** How many open PRs the scope holds, when known — for "all N open PRs in …". */
  scopeTotal?: number;
  /**
   * The shared `GitHubBudget`'s last-known `remaining` GraphQL points, riding
   * along for free (the meter already tracks it from every search's in-band
   * `rateLimit`). Null until the FIRST search of the process reports one —
   * `gh api rate_limit` is never spent just to populate this. The PR
   * dashboard's background-refresh gate (`lib/useBrowseRefresh.ts`) reads
   * this to honor the design's literal "pause under 500 points" rule,
   * rather than approximating it through `status` alone.
   */
  remaining?: number | null;
  /** Structured classification code (e.g. sso-required, org-restricted, forbidden, needs-scope). */
  code?: string;
  /** Validated SSO authorization URL when status is error and code is sso-required. */
  url?: string;
  /** Organization name when status is error and code is org-restricted or sso-required. */
  org?: string;
  /** Permission hint for token auth when status is error. */
  hint?: string;
}

/** What the pull requests of every server the scope is on are searched with, for the finder. */
export interface ListsSearchBody {
  /** The typed words; empty for what is offered before any. */
  q: string;
  /** A `ScopePayload.scope`, as the server made it. */
  scope: string;
}

/**
 * The `POST /api/lists/search` response: what each server's default account found, server by
 * server in their order, for the client to rank. A `searchRank` is GitHub's order within one
 * server.
 */
export interface ListsSearchPayload {
  prs: SearchResultPr[];
  /** Each server asked, with its own state: one that is late or failed says so here. */
  remotes: { host: string; remote: RemoteSearchState }[];
  stamps: AnswerStamp[];
}

/** Whether every server asked holds its whole scope, so that no typed words find more there. */
export const isSearchComplete = (remotes: ListsSearchPayload["remotes"]): boolean =>
  remotes.length > 0 && remotes.every(({ remote }) => remote.complete === true);

/**
 * The `GET /api/lists/recent` response: the open pull requests of the folder purr was started in,
 * then the saved ones of every server, the last used first.
 */
export interface ListsRecentPayload {
  prs: RecentPr[];
  hosts: ListHost[];
  stamps: AnswerStamp[];
}

/** One layer of a GitHub stacked-PR stack, as GitHub itself orders it —
 * position 1 is closest to trunk. See `PrStack`. */
export interface PrStackLayer {
  number: number;
  position: number;
  title: string;
  state: PrGithubState;
  isDraft: boolean;
  headRefName: string;
  /** The layer's locator (`PrRefPayload.locator`): a layer is a PR in its stack's repo. */
  locator: string;
}

/**
 * A GitHub stacked-PR stack, as seen from ONE of its layers (`PrIdentity.stack`).
 * `size` is GitHub's own count and may exceed `layers.length` — a layer the
 * viewer cannot see is skipped when parsing, but the header still reports the
 * true size (design §2.1, §3). `layers` is sorted ascending by `position`,
 * never trusted from GitHub's own entry order.
 */
export interface PrStack extends PrStackSummary {
  layers: PrStackLayer[];
}

/**
 * `PrStack` without `layers` — the header alone, for a surface that only
 * ever shows a stack CHIP (a count and a position, e.g. "2/5") and has no use
 * for the other layers' identities. The browse/dashboard search result is
 * the one caller: unlike `PrIdentity.stack`, its GraphQL selection never asks
 * for `stack{entries}` (a search page can be dozens of rows; fetching every
 * row's full layer list would cost far more than the chip needs), so there is
 * no `layers` array to carry. Same three-state rule as `PrIdentity.stack`:
 * `undefined` when the source doesn't know, `null` when GitHub confirmed
 * "not in a stack", an object otherwise.
 */
export interface PrStackSummary {
  number: number;
  size: number;
  position: number;
  baseRefName: string;
  /**
   * The stack's opaque name (`provider:host:…`): what the client groups a stack's tabs and rows
   * by, and remembers a collapsed stack under. Compare with `===`; never build or parse it.
   */
  key: string;
}

/**
 * A stack as the server reads it, before its answer names it on the wire: `PrStackSummary`
 * without `key`, its layers without `locator`. The server adds both where an answer leaves it.
 */
export type PrStackSummaryRead = Omit<PrStackSummary, "key">;

/** `PrStack` as the server reads it (see `PrStackSummaryRead`). */
export interface PrStackRead extends PrStackSummaryRead {
  layers: Omit<PrStackLayer, "locator">[];
}

/**
 * The at-a-glance identity of one PR — what a tab needs to be worth looking
 * at before its session exists (`POST /api/lists/identity`, the persisted
 * `SessionUiState.tabIdentities` snapshots, and the tab card's T1/T2 tiers).
 * Every field but `title`/`asOf` is optional because the CHEAPEST source that
 * knows a PR wins: a saved review-state file knows the title and nothing
 * else; the batched GraphQL call and a built session know everything.
 */
export interface PrIdentity<Stack = PrStack> {
  title: string;
  /** Null for a deleted/ghost account (GraphQL `author: null`); absent when
   * the source does not know. */
  author?: string | null;
  /** GraphQL `Bot` actor — same rule as `ReviewCommentPayload.authorIsBot`,
   * never inferred from the login string. */
  authorIsBot?: boolean;
  state?: PrGithubState;
  isDraft?: boolean;
  headRefOid?: string;
  headRefName?: string;
  baseRefName?: string;
  /**
   * `undefined`: the source does not know (a saved-title floor, an offline
   * answer, a session-derived identity — sessions carry no stack data).
   * `null`: GitHub answered and this PR is not in a stack. An object: it is.
   * Never overwrite a known value with `undefined` — the field-wise
   * newest-wins merge in `web/src/lib/tabIdentity.ts` already keeps this rule.
   */
  stack?: Stack | null;
  /** GitHub's own `updatedAt` for the PR. */
  updatedAt?: string;
  /** Diff size scalars from GitHub's `PullRequest` node (`additions`, `deletions`, `changedFiles`). */
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  /**
   * ISO 8601 — when this record was CONFIRMED true: the fetch time of the
   * source it came from (a session query's `dataUpdatedAt`, the batched
   * call's response time, an activity poll's fetch time). Drives the card's
   * staleness footer and the "newer wins" merge in `upsertTabIdentity`
   * (`web/src/lib/tabIdentity.ts`).
   */
  asOf: string;
  /** ISO 8601 — when this identity record was observed by the poller. */
  observedAt?: string;
  /** The change this identity is of, as the server names it (`PrRefPayload`). */
  ref?: PrRefPayload;
}

/**
 * One change's part of an answer about the tabs of every server: whose it is, and the accounts it
 * was read as. A local change's names neither: no account reads it.
 */
export interface ListedChange {
  /** The locator the request named it by. */
  locator: string;
  host?: string;
  /** Absent while the account's key isn't known: then it is its server's. */
  as?: string[];
}

/** What a tab strip's titles, and the pull requests its texts refer to, are asked with. */
export interface ListsIdentityBody {
  /** The tabs' locators. */
  prs: readonly string[];
  /**
   * References read from a pull request's text (`owner/repo#n`), under the server of that pull
   * request: the same words name another one elsewhere.
   */
  refs: readonly { host: string; texts: readonly string[] }[];
}

/**
 * The `POST /api/lists/identity` response. What no server can answer (a deleted PR, a repo the
 * account cannot see, a server purr doesn't have) is simply absent.
 */
export interface ListsIdentityPayload {
  identities: (ListedChange & { identity: PrIdentity })[];
  /** The references that name a pull request, as they were sent, each with its server. */
  refs: { host: string; text: string; as?: string[] }[];
  /** The servers asked. `remote.nextAttemptAt` is when one's missing titles may be there. */
  hosts: ListHost[];
  stamps: AnswerStamp[];
}

/**
 * One row of the GraphQL PR search — everything the finder needs plus
 * everything the dashboard's columns and local refinements need, from ONE
 * 1-point call. `reviewRequests`/`latestReviews`/`lastCommitAt` are the
 * `courtOf` inputs; `checks` is the head commit's rollup state.
 */
/** A dashboard row's fields beside its ref (`BrowsePrRow`). */
export interface BrowseRowFields<Summary = PrStackSummary> extends SearchResultFields {
  createdAt: string;
  updatedAt: string;
  isDraft: boolean;
  authorAvatarUrl?: string;
  headRefName: string;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  checks: "SUCCESS" | "FAILURE" | "PENDING" | "ERROR" | "EXPECTED" | null;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /**
   * Server-derived ready-to-merge verdict (`src/readyToMerge.ts`), accounting
   * for branch rules (`mergeStateStatus` / `reviewDecision`), active
   * `CHANGES_REQUESTED` reviews, CI rollup, merge queue / auto-merge, and
   * stack base-layer readiness.
   */
  readyToMerge?: boolean;
  /** True when the PR currently has an active GitHub merge-queue entry. */
  inMergeQueue?: boolean;
  /** True when GitHub auto-merge (or merge-when-ready) is enabled on the PR. */
  autoMergeEnabled?: boolean;
  /**
   * `deriveCourt`'s (lib/court.ts) lifecycle inputs, cheap to fetch (plain
   * scalars / a single relation, not a nested connection). `commitOid`
   * (the merge commit's SHA) is the one `PrLifecyclePayload` field NOT
   * fetched here — the dashboard's adapter (lib/browseCourt.ts) fills it
   * with null, which only affects display text `deriveCourt` builds for a
   * merged row, never which side/verdict it derives.
   */
  state: PrGithubState;
  closedAt: string | null;
  mergedAt: string | null;
  mergedByLogin?: string;
  /** The base branch a merged row merged INTO — `baseRefName`, another
   * cheap scalar, fetched specifically so `deriveCourt`'s merged-row text
   * names a real branch instead of falling back to an empty string. */
  baseRefName: string;
  commentsCount: number;
  labels: { name: string; color: string }[];
  /** Logins/teams currently asked to review; a team request has no login and names its team in full (`org/slug`). */
  reviewRequests: { login?: string; team?: string; asCodeOwner: boolean }[];
  /** One per reviewer: their most recent review's state and time. */
  latestReviews: { author: string; state: string; submittedAt: string }[];
  /** The head commit's date — did the branch move after the last review? */
  lastCommitAt: string | null;
  /**
   * Unresolved review-thread count, capped at 20 (`"20+"`-worthy — the UI
   * shows a `+` suffix when it hits the cap). OPT-IN: `reviewThreads` is a
   * second nested connection the dashboard's `Created` filter alone asks
   * for (`?unresolved=1`), because its per-row cost was never measured
   * against a live budget during this implementation (the fallback for that
   * case). Absent when not requested.
   */
  unresolvedThreads?: number;
  /**
   * This row's stack membership, from the SAME search node's `stack`/
   * `stackEntry` pair `PrIdentity.stack` reads — same three-state rule:
   * `undefined` when the source doesn't know, `null` when GitHub confirmed
   * this PR is not in a stack, an object otherwise. No `layers` (see
   * `PrStackSummary`) — a search page's rows never fetch `stack{entries}`.
   */
  stack?: Summary | null;
  /** Diff size scalars from GitHub's `PullRequest` node. */
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  /** The stored identities whose list brought this row, in stored order. Merged answers only. */
  as?: string[];
  /**
   * What opening this row relays as `?via=`. Computed by the server on first-page answers only,
   * equal to `as`, and present only when the row is complete there (every other identity's list
   * was read now and reaches past it). Load-more rows never carry it.
   */
  via?: string[];
}

/**
 * One identity's part in a merged browse answer (`ListsBrowsePayload.sources`). Every stored
 * identity is listed, in stored order.
 * - "ok": answered live for this request.
 * - "unselected": not selected by the identity filter; not ok for completeness.
 * - "loading": still reading after the grace window, or a context whose first load has not
 *   settled.
 * - "not-live": no live context (Load builds one).
 * - "signed-out": it cannot act (it needs sign-in, its credential was refused, or its account
 *   settled signed out); listed whenever two or more identities are stored, never read.
 * - Other `RemoteSearchStatus` values are its own read's: degraded (served with `lastGoodAt`
 *   when a last good page exists), or "skipped" when GitHub was not asked (a query too short
 *   to search remotely).
 */
export interface BrowseSource {
  /** The identity's key (`provider:host:…`): compare with `===`, never build or parse it. */
  identityKey: string;
  status: RemoteSearchStatus | "unselected" | "loading" | "not-live" | "signed-out";
  /** When this source's page was read from GitHub (its cache entry's read time, not the answer's). */
  readAt?: string;
  /** When this source's rows come from its last good first page (degraded), that page's read time. */
  lastGoodAt?: string;
  /** With "loading": when to ask again (1000 after a grace miss; 5000 while the first load has not settled). */
  retryAfterMs?: number;
  remaining?: number | null;
  resetAt?: string | null;
  /** With "error": the same sanitized details a single-source answer's `remote` carries. */
  message?: string;
  /** With "error": its classification code (e.g. sso-required, org-restricted). */
  code?: string;
  /** With code sso-required: the validated SSO authorization URL. */
  url?: string;
  /** With code sso-required or org-restricted: the organization. */
  org?: string;
  /** With "error": a permission hint for token auth. */
  hint?: string;
}

/** One dashboard row (see `BrowseRowFields`); `R` as in `RecentPr`. */
export type BrowsePrRow<R = PrRefPayload, Summary = PrStackSummary> = R & BrowseRowFields<Summary>;

/** One answer page as the client keeps it (first page, Load-more pages, the last good page). */
export interface BrowsePage<R = PrRefPayload, Summary = PrStackSummary> {
  rows: readonly BrowsePrRow<R, Summary>[];
  sources?: readonly BrowseSource[];
}

export type DeviceFlowState = "pending" | "denied" | "expired" | "done" | "failed";

export interface DeviceAuthPayload {
  flowId: string;
  state: DeviceFlowState;
  /** Set once "done", when the sign-in took the place of the same user's identity from another source. */
  replaced?: { source: "gh" | "app" | "token" };
}

export interface DeviceCodeResponsePayload {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
}

/**
 * An org whose SAML single sign-on withholds it from an identity's reach (spec §7): GitHub
 * named it only by numeric id (`org: null`) or purr learned its login from a lookup or a
 * refusal.
 */
export interface NeedsAuthorisingOrgPayload {
  /** GitHub's numeric org id, when GitHub named the org that way. */
  id?: string;
  org: string | null;
  /** `${HostProfile.web}/orgs/<org>/sso` when `org` is a valid GitHub login; null when unnamed. */
  url: string | null;
}

/** An acting candidate whose reach records the PR's owner as needing SAML authorising. */
export interface ActingNeedsAuthorisingPayload {
  /** The identity's key (`provider:host:…`): compare with `===`, never build or parse it. */
  identityKey: string;
  login: string;
  org: string;
  /** `${HostProfile.web}/orgs/<org>/sso`, or null if `org` failed GitHub org-login validation. */
  url: string | null;
}

/**
 * Six dot tones from the tab-group palette (theme-aware). The first three are plain categorical
 * hues, so one to three identities never read as a status; amber and coral are the warning and
 * error hues and only come with a fourth and fifth identity. Blue, the unseen-activity dot's
 * hue, comes last.
 */
export const IDENTITY_TONES = ["purple", "teal", "pink", "amber", "coral", "blue"] as const;
export type IdentityTone = (typeof IDENTITY_TONES)[number];
export const MAX_IDENTITY_LABEL_LENGTH = 24;

/** GraphQL remaining-points floor under which PR browse pauses background refreshes for an identity. */
export const BROWSE_BUDGET_FLOOR = 500;

export const isIdentityTone = (value: unknown): value is IdentityTone =>
  typeof value === "string" && (IDENTITY_TONES as readonly string[]).includes(value);

/** One stored identity as Settings lists it. */
export interface IdentityPayload {
  /** The identity's key (`provider:host:…`): compare with `===`, never build or parse it. */
  identityKey: string;
  login: string;
  source: "gh" | "app" | "token";
  /**
   * What the server knows of it, without reading a credential: `needs-sign-in` once its live
   * context is signed out (a keychain refusal too, named by the answer's `warning` beside
   * `keychainRetry`); `available` for one not loaded yet.
   */
  status: "active" | "available" | "needs-sign-in";
  confirmed: boolean;
  /** Stable color assigned on insert and configurable by the user. */
  color?: IdentityTone;
  /** Optional short user-configured label (null when unset). */
  label?: string | null;
  /**
   * Present and non-empty only when >= 2 identities can act and reach recorded withheld SAML
   * orgs (from the stored snapshot with no freshness gate: shown until a read succeeds or
   * "Check again").
   */
  needsAuthorising?: NeedsAuthorisingOrgPayload[];
}

/**
 * Why a tab opened as its identity (spec §8.1). The first six name a guess: the only identity
 * that has worked in the repo before (past PR involvement, step 5), the only identity with write
 * access, the only one that can see the repo, one of several equally involved identities, the
 * default when none is involved, or the default because nothing could be checked.
 * `remembered` and `involved` are never guesses: they are what a re-route's notice says when a
 * remembered choice or involvement in the PR picked the new one.
 */
export type TabNoticeReason =
  | "repo-involvement"
  | "write-access"
  | "reach"
  | "tied"
  | "default"
  | "unchecked"
  | "remembered"
  | "involved";

/** Why a tab opened or was moved to its identity (spec §7, §8.1). */
export interface TabNoticePayload {
  reason: TabNoticeReason;
  /** The identity the tab was moved off (removed or not usable, spec §7); null for a new tab's guess. */
  from: {
    /** The identity's key (`provider:host:…`): compare with `===`, never build or parse it. */
    identityKey: string;
    login: string | null;
  } | null;
}

/** How far a remembered identity choice reaches: one repo, or every repo under its owner. */
export type RememberScope = "repo" | "owner";

/**
 * An identity id that can travel in `X-Purr-Identity` (and `?via=`): visible
 * ASCII, no spaces (the server trims the header), bounded. The server defines
 * no id format of its own (GitHub node ids such as `U_kgDOA…` fit). A value
 * with CR/LF or a character past U+00FF would make `fetch` throw on the header.
 */
const HEADER_SAFE_ID = /^[\x21-\x7e]{1,256}$/;

export const isHeaderSafeId = (value: unknown): value is string =>
  typeof value === "string" && HEADER_SAFE_ID.test(value);

/** A stored identity a tab may switch to. */
export interface ActingChoice {
  /** The identity's key (`provider:host:…`): compare with `===`, never build or parse it. */
  identityKey: string;
  login: string;
  color?: IdentityTone;
  label?: string | null;
}

/** The identity remembered for a PR's repo or owner (spec §7), as the acting answer shows it. */
export interface RememberedPayload {
  scope: RememberScope;
  /** The identity's key (`provider:host:…`): compare with `===`, never build or parse it. */
  identityKey: string;
  login: string;
}

/**
 * `GET /api/pr/:owner/:repo/:n/acting` (`X-Purr-Identity`: the tab's remembered id, optional),
 * `PUT …/acting` (`PrActingBody`; the bound id is Keep) and `DELETE …/acting/remembered`
 * (forgets the choice remembered for the PR's repo): the identity a PR's tab acts as.
 */
/**
 * A remember scope as the server names it for one PR: `key` identifies it, `label` is what
 * people read (the repo as `owner/name`, or the owner). The client never derives either from a PR.
 */
export interface ScopeLabel {
  key: string;
  label: string;
}

export interface PrActingPayload {
  /**
   * The bound identity; null while the PR is unbound (no identity is known yet, e.g. a legacy
   * install offline): the default serves it, and the tab names no identity on its requests.
   */
  identityKey: string | null;
  login: string | null;
  /** The bound identity's configured label, or null when unset/unbound. */
  label?: string | null;
  /** The bound identity's configured color, or null when unbound. */
  color?: IdentityTone | null;
  /** The bound account's revision: what PR writes send as X-Purr-Account. */
  revision: string;
  notice: TabNoticePayload | null;
  /** Other stored identities this tab may switch to (not needs-sign-in); empty with one identity. */
  choices: ActingChoice[];
  /**
   * The identity remembered for the PR's repo (else its owner), when it is stored; null when
   * none applies. Absent while `choices` is empty (one identity): that answer is as it was
   * before choices existed, and reads no choices file (spec §12).
   */
  remembered?: RememberedPayload | null;
  /** The scopes a choice for this PR can be remembered under, named by the server. */
  scopes: Record<RememberScope, ScopeLabel>;
  /**
   * Only on the PUT answer: the scope asked for could not be written. A newer or unreadable
   * choices file (never overwritten) answers `remembered: null`; a write that failed answers the
   * choice remembered before. The Keep or switch landed all the same; a later answer may try
   * again.
   */
  rememberRefused?: true;
  /**
   * Acting candidates whose reach records `ref.owner` in `needsAuthorising`; omitted with one
   * identity or when empty.
   */
  needsAuthorising?: ActingNeedsAuthorisingPayload[];
  /**
   * The PR is served by a pinned context (never the default) that the system keychain refused
   * (signed out, reason "keychain"): the server's tab copy naming the login
   * (`keychainRefusalWarning`, its again variant after a refused retry), shown beside Try again
   * (`POST /api/hosts/<host>/auth/keychain-retry`). Usually that identity is not the default's; it
   * can be, when the default moved to it after the refusal (the PR's session routes then answer
   * 401). Absent otherwise; never present with one stored identity.
   */
  keychainRefused?: string;
}

/**
 * `DELETE /api/pr/:owner/:repo/:n/acting/remembered`'s body: the remembered choice the tab
 * shows (its `remembered`). Forgotten only while it is still the one remembered for the PR's
 * repo; else 409 `remembered-changed` and nothing is removed.
 */
export interface PrForgetRememberedBody {
  scope: RememberScope;
  /** The remembered identity's key (`RememberedPayload.identityKey`). */
  identityKey: string;
}

/** `PUT /api/pr/:owner/:repo/:n/acting`'s body. */
export interface PrActingBody {
  /** The chosen identity's key (`ActingChoice.identityKey`, or the bound one's to Keep). */
  identityKey: string;
  /** Also remember the identity for the PR's repo or owner. */
  remember?: RememberScope;
}

/** A server's accounts, as each of its sign-in routes (`/api/hosts/<host>/auth/…`) answers. */
export interface AuthPayload {
  revision: string;
  state: "signed-out" | "unverified" | "signed-in";
  reason: "none" | "user" | "rejected" | "keychain" | "mismatch" | null;
  error?: string;
  warning?: string;
  keychainRetry?: true;
  source: "gh" | "app" | "token" | null;
  /**
   * The configured host as spelled (`ghe.example:443` stays as is): what storage, the keychain,
   * accounts and asset reads key on. Never a link's origin: see `webOrigin`.
   */
  host: string;
  /**
   * The host's web origin, canonical (`canonicalWebOrigin`: `https://ghe.example:8443`, a `:443`
   * dropped): what links are built from and compared against, for navigation only. Null only
   * when the configured host has no valid web origin.
   */
  webOrigin: string | null;
  login: string | null;
  credentialStorage: "keychain" | "file" | null;
  device: DeviceAuthPayload | null;
  appAvailable: boolean;
  identities: IdentityPayload[];
  /** What the host's provider supports: the surfaces with no PR of their own (browse, inbox). */
  capabilities: ProviderCapabilities;
  /** The active identity's source is confirmed (spec §13); true when signed out. */
  confirmed: boolean;
  /**
   * The logins that count as "you" on this host (spec §4): every stored identity's, in stored
   * order. Present only while two or more identities are stored; absent otherwise, so the
   * single-identity payload is unchanged.
   */
  you?: string[];
  /**
   * Who counts as "you", per provider (`PrRefPayload.subjectsKey`), so a row is classified before
   * its change's session opens. GitHub's: `you` as it stands, or with one identity stored, its
   * login. A local provider's: the viewer it declares, or none. Who a tab acts as is a separate
   * answer (`acting`). Absent with one identity stored and no local provider: then `login` is
   * GitHub's, and nothing else is served.
   */
  subjects?: Record<string, string[]>;
  /**
   * Whether some stored identity can act now (the server's acting candidates, the answer routing
   * and browse use). Present only while two or more identities are stored; absent otherwise, so
   * the single-identity payload is unchanged.
   */
  anyCanAct?: boolean;
  /**
   * The names (never the values) of the token variables set in the server's environment that
   * `gh` would have used for this host and the server does not: github.com's two or the
   * Enterprise two, never both. Present only while signed out, and only if there is one.
   */
  ignoredTokenVariables?: string[];
}

/**
 * A sign-in route's answer (`POST …/auth/gh`, `POST …/auth/token`):
 * `replaced` names the source of the stored identity the sign-in took the
 * place of (the same user, signed in through another source), else null.
 */
export interface SignInPayload extends AuthPayload {
  replaced?: { source: "gh" | "app" | "token" } | null;
}

/** The GET …/auth/gh-accounts response: gh's own accounts for the host. */
export interface GhAccountsPayload {
  /** false: this gh cannot list its accounts, so only its active account can be used. */
  supported: boolean;
  /** false: there is no GitHub CLI to use (not installed). */
  installed: boolean;
  accounts: { name: string; active: boolean }[];
}

/**
 * A change a local provider offers to open, as the landing page lists it: opened by its ref.
 * `tour`: the change comes with a guided tour.
 */
export interface LocalChangeOfferPayload {
  ref: PrRefPayload;
  title: string;
  tour: boolean;
  /** The demo scenario the offer opens; absent for other providers' offers. */
  scenario?: DemoScenarioPayload;
}

/**
 * A demo scenario as the server identifies it. `id` is stable and opaque: compare it with `===`,
 * never parse it. A reset keeps it; only the change's locator changes.
 */
export interface DemoScenarioPayload {
  id: string;
  /** The language's display name ("TypeScript", "Python", …). */
  language: string;
}

/** A place in the demo's change the tour points at. */
export interface DemoTourPlace {
  path: string;
  line: number;
}

/** The demo's provider: its session fields (under `provider.demo`) carry the tour. */
export const DEMO_PROVIDER = "demo";

/** The operations the demo's provider declares, each run as `POST …/demo/<name>`. */
export const DEMO_OPERATIONS = ["push", "merge", "reset"] as const;

export type DemoOperation = (typeof DEMO_OPERATIONS)[number];

/** Why the demo refuses the author's push in its present state: merged, or pushed already. */
export type DemoPushRefusal = "merged" | "pushed";

/**
 * What the demo's session carries under `provider.demo`: its scenario, which version it shows,
 * and where the tour points. Lines are 1-based on the RIGHT side; columns 0-based.
 */
export interface DemoTourPayload {
  /** The scenario the change belongs to. */
  scenario: DemoScenarioPayload;
  /** Whether the author pushed the new version. */
  pushed: boolean;
  /** Whether the change was merged (after a push or not). */
  merged: boolean;
  /** Why the provider refuses a push now, or null when it takes one. */
  pushRefusal: DemoPushRefusal | null;
  targets: {
    /** The moved function before the move. */
    movedSource: DemoTourPlace;
    /** The moved function in its new file: lines `line`..`endLine`, named `symbol`. */
    movedTarget: DemoTourPlace & { symbol: string; endLine: number };
    valueFlow: DemoTourPlace & { column: number; symbol: string };
    /** The open review threads the tour asks the reviewer to resolve or answer. */
    inboxThreads: readonly string[];
    /** The real behaviour change inside the moved function: lines `line`..`endLine`. */
    behaviorChange: DemoTourPlace & { endLine: number };
    /** A line of the documentation the change edits. */
    docs: DemoTourPlace;
    /** The manifest line that adds the change's dependency. */
    dependency: DemoTourPlace;
    /** Where the author's push lands its fix, at the pushed head (whether or not pushed yet). */
    fix: DemoTourPlace;
    /** A call site whose definition is worth a peek, or null when the scenario offers none. */
    definition: (DemoTourPlace & { column: number; symbol: string }) | null;
  };
  /**
   * The scenario's own names for the tour's shared prompts, by key: `movedFunction` always,
   * `flowValue` when given, and any others the scenario names.
   */
  names: Readonly<Record<string, string>>;
}

/**
 * A server's accounts, as its entry has them, with each identity's account revision: null while
 * nothing has been read as that account. It may be read as before its first load has settled, which
 * is `loading`: its answers have that revision already.
 */
export type HostAuthPayload = Omit<AuthPayload, "identities"> & {
  identities: (IdentityPayload & { revision: string | null; loading?: true })[];
};

/** A server purr is configured with. What is beside `state` is known before it is ready. */
export interface HostEntry {
  /** Its name, as every ref on it, event and `/api/hosts/<host>/…` route has it. */
  host: string;
  /** As `AuthPayload.webOrigin`. */
  webOrigin: string | null;
  capabilities: ProviderCapabilities;
  state:
    | { phase: "loading" }
    /** It could not be started: `POST /api/hosts/<host>/retry` tries again. */
    | { phase: "failed"; error: string }
    | { phase: "ready"; auth: HostAuthPayload; connectivity: ConnectivityPayload };
}

/**
 * `GET /api/hosts` (every server), `GET /api/hosts/<host>` and `POST /api/hosts/<host>/retry`
 * (that one): the servers as they are now. It waits for none and asks GitHub nothing.
 */
export interface HostsPayload {
  /** The server process that answers, as the event stream names it (`hello`). */
  bootId: string;
  /**
   * Grows with every change of what the servers and the launch show, in this server process: of
   * two answers the one with the lower number is the older, and never replaces the other.
   */
  seq: number;
  hosts: HostEntry[];
}

/** What came of what purr was started on, as the page is told it. */
export type LaunchOutcomePayload =
  /** Not known yet: its server is loading, or what was asked for is being looked up. */
  | { kind: "pending" }
  /** The change the page opens, which may still say why it can't be shown. */
  | { kind: "open"; ref: PrRefPayload }
  /** Nothing was asked for, or the directory's branch has no pull request. */
  | { kind: "none" }
  /** What was asked for names no change; a link is named generically, for it may hold a password. */
  | { kind: "failed"; target: string; message: string }
  /** What was asked for is kept until an account of `host` can act. */
  | { kind: "sign-in"; host: string }
  /** What was asked for is kept until `host` is added. */
  | { kind: "add-server"; host: string }
  /** `host`, which it is on, could not be started. */
  | { kind: "host-failed"; host: string; error: string };

/**
 * `GET /api/launch`: what the page opens with. Like `HostsPayload` it waits for no server: a
 * `hosts-changed` event says when to read it again. Reading it changes nothing.
 */
export interface LaunchPayload {
  bootId: HostsPayload["bootId"];
  /** `HostsPayload.seq`, for all but `localChanges`, which are read after it. */
  seq: number;
  hosts: HostEntry[];
  launch: LaunchOutcomePayload;
  /**
   * The repository of the directory purr was started in, which a bare PR number is on: null until
   * its server is ready and the clone's remotes are read, outside a clone, and when two of the
   * servers have it. As the remotes spell it until GitHub has said its present name, which this
   * answer has it asked for without waiting (`hosts-changed` tells of each); null too when GitHub
   * knows none. `scope` is the finder's for it, null for a name no scope can have.
   */
  currentRepo: { host: string; nameWithOwner: string; scope: ScopePayload | null } | null;
  /** The changes the server's local providers offer to open, in registration order. */
  localChanges: LocalChangeOfferPayload[];
  /**
   * The history policy in force for this run (`PURR_HISTORY`/`--history` over
   * `storage.json`) — what the opening view needs to know to say "fetching
   * this PR's commits" instead of "cloning the repo". `eager` under a server
   * with no background downloads wired in at all.
   */
  historyPolicy: HistoryPolicy;
}

/**
 * The account a part of an answer was read as, and its revision then. By its key, also for the
 * default account; null for a default account whose key isn't known yet (GitHub hasn't said who it
 * is), which its revision alone names.
 */
export interface AnswerStamp {
  host: string;
  identityKey: string | null;
  revision: string;
}

/** 409: no account a list's `next` names can go on from its place, so it is read from the start. */
export const LIST_CHANGED_CODE = "list-changed";

/** What the pull requests of every server are asked with, one page at a time. */
export interface ListsBrowseBody {
  /** A `ScopePayload.scope`, as the server made it. */
  scope: string;
  filter: PrInvolvement;
  state: "open" | "closed";
  sort: "updated-desc" | "created-desc";
  /** Author logins (ORed). */
  authors?: readonly string[];
  /** The accounts to ask, by their keys. Absent or empty: every one. */
  identities?: readonly string[];
  /** Typed words: an answer to them has no further pages. */
  q?: string;
  /** Only meaningful with `state: "closed"`. */
  recentlyClosed?: boolean;
  /** Only meaningful with `filter: "author"`. */
  unresolvedThreads?: boolean;
  /** Asked by itself, not by the user: held back where requests run low. */
  background?: boolean;
  /** `ListsBrowsePayload.next` of the page before, as it came: "Load more". */
  next?: Readonly<Record<string, string>>;
}

/** One server's part of an answer over several. */
export interface ListHost {
  host: string;
  /** `ok`: it was asked, and `remote` or its accounts' `sources` say what became of it. */
  status: "ok" | "loading" | "failed";
  /** When to ask again for what is missing now. */
  retryAfterMs?: number;
  /** The state of what its accounts were asked, as one of them would say it. */
  remote?: RemoteSearchState;
}

/**
 * The `POST /api/lists/browse` response: one page of the pull requests of every server the scope is
 * on, newest first. `total` is what they count together. A request whose `next` names no account
 * that can go on is refused with 409 `LIST_CHANGED_CODE`.
 */
export interface ListsBrowsePayload {
  rows: BrowsePrRow[];
  total: number;
  /** While an account of several has more pages: `total` is an upper bound. */
  totalExact?: false;
  /** The accounts the rows were read as. */
  stamps: AnswerStamp[];
  /**
   * One per stored account, server by server, once purr has two or more over all servers; empty
   * with one, whose rows name no account.
   */
  sources: BrowseSource[];
  /** Each server's own cursor. Absent: nothing more anywhere. The client sends it back as it came. */
  next?: Record<string, string>;
  /** The servers asked, in their order. */
  hosts: ListHost[];
}

/**
 * The POST /api/pr/open response: the canonical ref the text resolved to.
 * Deliberately NO session — the route is parse-only, so opening never blocks
 * on a session build; the client's `GET …/session` builds it in background.
 */
export interface OpenPrResult {
  ref: PrRefPayload;
}

/**
 * The finder's chip that text naming a PR depends on (`ScopePayload.scope`): a bare number under
 * it, or words. Refused as `unserved-host` when purr doesn't have the chip's server. Not sent with
 * a URL or an `owner/repo#N` typed in full, which name a PR whatever the chip is.
 */
export interface TypedUnder {
  scope?: string;
}

/** `POST /api/prs/resolve`'s body: text naming a PR, as a person pasted or typed it. */
export interface PrResolveBody extends TypedUnder {
  text: string;
}

/**
 * Why `POST /api/prs/resolve` named no PR: nothing given; a bare number with no repo to scope it
 * to; a link that is not a PR on the served host; or text that names no PR purr can find.
 */
export type PrResolveRefusal = "empty" | "needs-repo" | "not-on-host" | "unresolved";

/**
 * `POST /api/prs/resolve`'s answer: the PR the text names (its ref carries `locator`), or why
 * there is none. It accepts what the finder takes (a PR URL on the served host, `owner/repo#N`, a
 * bare number scoped to the server's repo), a location hash (`#pr=<locator>&…`, or the legacy
 * `#pr=owner/repo/N&…`), and a command-line argument (a branch of the server's repo too). Nothing
 * is fetched from a host the text names.
 */
export type PrResolveResult =
  | { ref: PrRefPayload }
  | { ref: null; refusal: PrResolveRefusal; reason: string };

/**
 * One bucket of durable UI state. Values are OPAQUE on the wire — the schema
 * lives in `web/src/lib/uiState.ts` and the server passes top-level keys
 * through size-capped, so a new persisted key needs no server or wire change.
 * See src/uiState.ts for why this is server-side rather than localStorage.
 */
export type UiStateBucket = Record<string, unknown>;

/**
 * The GET /api/ui-state response: app-wide state, per-PR state keyed
 * `owner/repo#number`, and THIS instance's own session (the open-tab strip).
 *
 * `session` is resolved server-side from the instance's working directory, so the
 * client never names it: two purr instances running at once (the random-port
 * design's whole point) get their own strips, while sharing display prefs.
 */
export interface UiStatePayload {
  global: UiStateBucket;
  prs: Record<string, UiStateBucket>;
  session: UiStateBucket;
}

/**
 * What a UI-state PUT did. The client coalesces a debounce window's worth of
 * changes into ONE patch, so a body is normally several unrelated keys; the
 * server therefore validates PER KEY and applies the ones that pass, rather than
 * refusing the body and silently losing the innocent siblings of one bad value.
 *
 * Status stays 200: the request was understood and processed. `rejected` names
 * the keys that were not stored and why, so the client can report them instead of
 * retrying them forever. (Not 207 — that is WebDAV Multi-Status and means nothing
 * to a JSON client, which has to read the body either way.) A body that is not an
 * object at all, or is over the whole-patch caps, is still a 400: that describes a
 * runaway request, not one bad field.
 */
export interface UiStateWriteOutcome {
  /** Keys refused, mapped to the reason. Absent/empty when everything was stored. */
  rejected?: Record<string, string>;
}

/** The PUT /api/ui-state/global response: the bucket after the shallow merge. */
export interface UiStateGlobalResult extends UiStateWriteOutcome {
  global: UiStateBucket;
}

/** The PUT /api/ui-state/pr/:owner/:repo/:number response: that PR's merged bucket. */
export interface UiStatePrResult extends UiStateWriteOutcome {
  pr: UiStateBucket;
}

/** The PUT /api/ui-state/session response: this instance's merged session bucket. */
export interface UiStateSessionResult extends UiStateWriteOutcome {
  session: UiStateBucket;
}

/**
 * Where a note currently resolves: a scope (`"head"` or a commit oid, same
 * vocabulary as the UI's scope selector) and the path that blob has there.
 * `null` means the note's blob matches no file purr currently knows about —
 * stale, with no jump target.
 */
export interface NoteResolution {
  scope: string;
  path: string;
}

/**
 * One purr-local named note anchored to a diff line — blob+line-keyed like
 * reviewed state, so it survives rebases that leave the blob untouched.
 */
export interface NotePayload {
  id: string;
  blobSha: string;
  line: number;
  side: Side;
  name: string;
  note?: string;
  resolved: NoteResolution | null;
}

/** The GET/POST/PATCH/DELETE .../notes response: every note, resolved fresh. */
export interface NotesPayload {
  snapshotId?: string;
  notes: NotePayload[];
}

/**
 * The `POST /api/pr/:owner/:repo/:number/attachments` request: one pasted/dropped file,
 * base64-encoded. The repo it is scoped to (GitHub requires one) is the PR's, from the path.
 * Base64-in-JSON rather than multipart so the upload rides the same `api()`
 * client helper (and the same 503-offline error shape) as every other route.
 */
export interface AttachmentRequest {
  name: string;
  contentType: string;
  /** The file bytes, base64 (no data: prefix). */
  data: string;
}

/** The `POST …/attachments` response: the hosted asset URL to link in markdown. */
export interface AttachmentPayload {
  url: string;
}

/**
 * One @-mentionable user: a PR participant (author, commenter, reviewer), a
 * repo-wide mentionable collaborator, or a well-known GitHub App/bot offered
 * regardless of PR activity (see `src/wellKnownBots.ts`). `name` and
 * `avatarUrl` are best-effort — gh's `mentionableUsers` connection always has
 * them, but participants synthesized from review/conversation authors only
 * ever carry `login`. `kind: "bot"` drives the autocomplete popup's "bot"
 * badge; absent means an ordinary `User` (the common case, so it's not
 * spelled out as `"user"`) — for a REAL PR participant this is set from
 * GraphQL's own `__typename` (`Bot` vs `User`), never guessed from the login
 * string, so a human/org account that happens to share a well-known bot's
 * login is never mislabeled. `url` is the actor's real profile — for a
 * well-known bot this is `https://github.com/apps/<slug>` (verified live:
 * `github.com/<login>` 404s or resolves to an unrelated account for every
 * one of them), for a Bot discovered as a PR participant it's GraphQL's own
 * `Bot.url`; absent means the ordinary `https://github.com/<login>` default
 * is correct (every `User`, and any bot this payload has no better data for).
 * `unconfirmed` is true ONLY for a well-known-list entry purr has no
 * evidence has ever actually participated on THIS pr (i.e. it might not
 * even be installed on this repo) — the popup shows a muted hint for it.
 * Never set on a real PR participant, and never backfilled onto one by the
 * merge (`dedupeMentionable`) either — the same protection `kind`/`url` get.
 */
export interface MentionableUser {
  login: string;
  name?: string;
  avatarUrl?: string;
  kind?: "bot";
  url?: string;
  unconfirmed?: boolean;
}

/**
 * The GET .../mentionable response: candidates for the @-autocomplete popup,
 * merged and deduped from PR participants and the repo's mentionable users.
 * `error` is set when the repo-wide GraphQL lookup failed — `users` still
 * degrades to participants-only rather than an empty list.
 */
export interface MentionablePayload {
  users: MentionableUser[];
  error?: string;
}

/**
 * The GET /api/hosts/:host/user/:login response: a GitHub-hovercard-ish profile — just
 * the fields `user(login:)` exposes with no extra OAuth scopes (name, bio,
 * company, location, avatarUrl). All optional fields are best-effort: GitHub
 * itself allows any of them to be unset on a profile.
 */
export interface UserProfilePayload {
  login: string;
  name?: string;
  avatarUrl: string;
  bio?: string;
  company?: string;
  location?: string;
}

/**
 * The GET /api/pr/.../status response: the poller's last known drift versus
 * the baseline captured when the session was last (re)built. `headMoved`
 * (new commits) implies `changed`; `changed` alone can also mean comments or
 * other pushes moved `updatedAt` without the head oid moving. `updatedAt` is
 * the freshest value the poller has seen, for display.
 */
export interface PrStatusPayload {
  changed: boolean;
  headMoved: boolean;
  /**
   * True when the PR's `baseRefName` differs from the baseline captured at
   * session build — GitHub's cascade retarget after a lower stack layer
   * merged. Implies `changed`, same as `headMoved`.
   */
  baseMoved: boolean;
  updatedAt: string;
  /**
   * Opaque: changes exactly when the queue state worth a refetch changes (the
   * entry, its place and state, auto-merge, the target's queue) — never on the
   * estimate alone. The server owns what counts; the client only compares.
   */
  queueRevision?: string;
  /** Seconds, GitHub's estimate; `null` when it has none. */
  queueEstimateSeconds?: number | null;
}

/** A PR's place in its target's merge queue (async-merge spec §3.10). */
export interface PrQueueEntryPayload {
  entryId: string;
  position: number | null;
  state: string;
  enqueuedAt: string;
  /** Seconds, GitHub's estimate; `null` when it has none. */
  estimatedTimeToMerge: number | null;
}

/** A PR's auto-merge request as the poller observed it. */
export interface PrAutoMergePayload {
  enabledAt: string;
  method: MergeMethod | null;
  login: string | null;
}

/** What a `queue` activity event compares: in the queue, where, and auto-merge armed. */
export interface PrQueueSummary {
  queued: boolean;
  position: number | null;
  autoMerge: boolean;
  /** GitHub's entry state (`QUEUED`, `AWAITING_CHECKS`, `MERGEABLE`, …); null when not queued. */
  state: string | null;
  /** The entry; a new one means the PR left the queue and came back. */
  entryId: string | null;
}

/**
 * The GET /api/pr/.../checks response, and the POST
 * /api/pr/.../review/reviewers/request response — the poller-refreshed CI
 * rollup and reviewer strip, on their own polled key so they stay fresh
 * without waiting for a full session refresh (see `Poller.checks` in
 * `src/poller.ts`).
 */
/** The GET /api/pr/:owner/:repo/:number/commit-checks response. */
export interface CommitChecksPayload {
  checks: Record<string, ChecksRollupPayload>;
  /** True while the server's background job is still draining remaining commit or context pages. */
  loading: boolean;
}

export interface PrChecksPayload {
  /** Server-owned identity and sequence of the status observation. */
  stamp?: ProcessStamp;
  /** Sequence reserved after this write succeeded; absent on reads. */
  ackStamp?: ProcessStamp;
  checks: ChecksRollupPayload;
  /**
   * The head `checks` was observed on. After a push it is the NEW head while
   * the open session still shows the old one, so a consumer that pairs this
   * rollup with a specific commit must compare first. Absent for an untracked PR.
   */
  headOid?: string;
  review: ReviewStatePayload;
  lifecycle: PrLifecyclePayload;
  /**
   * The PR's own state (OPEN/MERGED/CLOSED) and draftness, as last observed
   * by the same poll tick that refreshed `checks`/`reviewers` — this is what
   * lets the header's status chip notice a merge/close that happened while
   * the PR was open in a tab, without a full session refresh. Absent for a
   * ref the poller has never observed; the client falls back to the
   * session's own `pr.state`/`pr.isDraft` snapshot.
   */
  prState?: PrGithubState;
  isDraft?: boolean;
  /**
   * The state changes this viewer may make now, decided by the server from the state above,
   * the viewer's permission and the provider's capabilities (`stateActionsOf`). Every checks
   * answer carries it, so it always speaks for the state beside it. Empty while a state change
   * of the client's own is unanswered: the offer then is the server's next answer.
   */
  stateActions: StateAction[];
  /**
   * Current assignees, riding the same poll tick — lets an add/remove-
   * assignee mutation's `acknowledgeOwnUpdate` refetch refresh the assignees
   * pill immediately, same pattern as `reviewers` above. Absent for a ref the
   * poller has never observed; the client falls back to the session's own
   * `pr.assignees` snapshot.
   */
  assignees?: AssigneePayload[];
  /**
   * GitHub's mergeability, riding the same poll tick (`PR_STATUS_FIELDS` now
   * asks for both) — so the merge box's split button stays honest between its
   * own `GET .../merge` refetches, without a second loop. Absent for a ref the
   * poller has never observed, and for a `gh` old enough not to answer them.
   * The merge GATE never reads these: it re-reads the box itself (§3.7).
   */
  mergeStateStatus?: MergeStateStatus;
  mergeable?: MergeableState;
  /**
   * Server-derived verdict (`src/readyToMerge.ts`): true when this PR is open,
   * non-draft, not already in the merge queue or armed for auto-merge, cleanly
   * mergeable under GitHub's rules (`CLEAN` / `HAS_HOOKS`), has no active
   * `CHANGES_REQUESTED` review or failing/running checks, and has every lower
   * stack layer accounted for and ready.
   */
  readyToMerge?: boolean;
}

/**
 * One upstream event the poller's diff of two consecutive polls detected for
 * a PR — the tab indicator's data source (`src/poller.ts#diffStatus`, pure
 * and unit-tested there). `at` is the SERVER's observation time (the poll
 * tick that noticed the change), not GitHub's own timestamp for the
 * underlying action — precise to one poll interval, which is exactly what
 * the tooltip's "12m ago" needs. `commits` covers both an ordinary push and
 * a force-push alike: the poller only ever sees `headRefOid`, which can't
 * distinguish the two on its own.
 */
export type PrActivityEvent =
  | { type: "commits"; at: string; from: string; to: string }
  | { type: "review"; at: string; login: string | null; state: ReviewerState; own?: true }
  | { type: "review_requested"; at: string; login: string }
  | { type: "checks"; at: string; from: ChecksOverallState; to: ChecksOverallState }
  | { type: "state"; at: string; from: string; to: string; observedAt?: string } // "OPEN"→"MERGED", "draft"→"ready"; observedAt: first observation of a held transition
  | { type: "retarget"; at: string; from: string; to: string } // baseRefName changed — a cascade rebase after a lower stack layer merged
  | { type: "queue"; at: string; from: PrQueueSummary; to: PrQueueSummary } // merge-queue entry or auto-merge changed (async-merge §3.10)
  | { type: "stack"; at: string; from: PrStackSummaryRead | null; to: PrStackSummaryRead | null }
  | { type: "activity"; at: string };

/**
 * The `GET /api/lists/activity` response's per-PR entry: the poller's current
 * snapshot plus its bounded event ring (newest first, capped and
 * time-boxed — see `MAX_ACTIVITY_EVENTS`/`ACTIVITY_EVENT_TTL_MS` in
 * `src/poller.ts`). Absent-for-untracked reads the same as `PrChecksPayload`
 * does: empty rollup, no events, rather than an error — a tab the poller has
 * never observed (or has evicted for idling) is simply quiet, not broken.
 */
export interface PrActivityPayload<Summary = PrStackSummary, Stack = PrStack> {
  updatedAt: string;
  headOid: string;
  prState?: PrGithubState;
  isDraft?: boolean;
  /**
   * The PR's current title, as last polled (`PR_STATUS_FIELDS` asks for it —
   * one more `--json` field on the SAME `gh pr view` call, never a call of
   * its own). Absent for an untracked ref, exactly like `prState`; this is
   * what lets a rename, merge or close on a TRACKED tab reach the tab label
   * and card within one poll interval.
   */
  title?: string;
  checksOverall: ChecksOverallState;
  /** Newest first. */
  events: PrActivityEvent[];
  inaccessible?: boolean;
  stack?: Summary | Stack | null;
  /**
   * Server-derived ready-to-merge verdict (`src/readyToMerge.ts`), computed
   * across both status and identity poller tiers.
   */
  readyToMerge?: boolean;
  /** The change this activity is of, as the server names it (`PrRefPayload`). */
  ref?: PrRefPayload;
}

/** The `GET /api/lists/activity` response: what was last observed on the tabs of every server. */
export interface ListsActivityPayload {
  activity: (ListedChange & { activity: PrActivityPayload })[];
  /** The servers asked. */
  hosts: ListHost[];
  stamps: AnswerStamp[];
}

/** The result of the most recent completed outbox replay, for the "Synced N" snackbar. */
export interface OutboxSyncResult {
  /** Entries that landed on GitHub via their normal mutation. */
  synced: number;
  /** Entries kept in the outbox with a `syncError` (real API failures). */
  failed: number;
  /** ISO timestamp of when the replay finished. */
  at: string;
}

/**
 * A server's connection, as its entry has it (`HostEntry`): whether `gh` can currently reach
 * GitHub (`since` is the last offline↔online transition), how many comments
 * sit in the offline outbox across all PRs, and the last replay's outcome.
 * The purr server itself is local — this is GITHUB's reachability only.
 */
export interface ConnectivityPayload {
  online: boolean;
  since: string;
  outboxCount: number;
  lastSync: OutboxSyncResult | null;
}

/**
 * What GET /api/pr/.../search reads within the searched scope: its changed
 * lines only, the same plus nearby context lines, or the whole tree at the
 * scope's right side. The scope itself is the `scope` query parameter.
 */
export type SearchMode = "diff" | "context" | "repo";

/** What kind of line a search match landed on. `repo` matches aren't diff-scoped. */
export type SearchResultKind = "add" | "del" | "context" | "repo";

/**
 * One matched line from GET /api/pr/.../search. `line` is the new-side line
 * number, except for `del` matches, which only ever exist on the old side.
 * `side` is only set for diff-scoped matches (`diff`/`context` mode); a
 * `repo` match isn't anchored to either side of a diff, so it has none.
 */
export interface SearchResult {
  path: string;
  /**
   * For a `del` match on a renamed file, the file's path on the left side of
   * the searched diff (`DiffFile.oldPath`), where `revs.left` holds its blob.
   * Absent when the path is unchanged.
   */
  oldPath?: string;
  /**
   * The git blob oid of the side this match sits on (`DiffFile.oldBlob` for
   * `del`, `DiffFile.newBlob` for `add`/`context`, or the file's blob at
   * `revs.right` in `repo` mode), so the search sheet and the diff share one
   * blob-keyed highlight query.
   */
  blob?: string;
  line: number;
  side?: Side;
  text: string;
  matchStart?: number;
  matchEnd?: number;
  kind: SearchResultKind;
  /**
   * `repo` results only: whether `path` is a file of the searched scope's
   * diff (the view lists it). False opens the file at `revs.right` instead.
   */
  inDiff?: boolean;
  /**
   * `repo` results only: the line is one the searched scope's diff adds, so
   * it reads as an added line. (A removed line isn't in the tree searched.)
   */
  added?: boolean;
}

/** The GET /api/pr/.../search response, capped server-side at a few hundred results. */
export interface SearchResponse {
  results: SearchResult[];
  /** Every match found; more than `results.length` when the list was capped. */
  total: number;
  /** The resolved sides searched: the diff's left and right, the grep's right. */
  revs: {
    left: string;
    right: string;
  };
  /**
   * A regex search ran past its deadline and stopped: `results` and `total` are what it
   * found before. Absent when the search finished.
   */
  timedOut?: true;
}

/* ---------------------------------------------------------- storage lifecycle
 *
 * purr never deletes review state, the outbox, or ui-state — only the bare
 * auto-clone cache, and only a clone that is idle past `idleDays` or that
 * the cache's total size exceeds `maxBytes` for (LRU), never one with a
 * live/opening session and never one used in the last 24h.
 */

/**
 * How much history a CLONE has, as a state machine. `deepening`, `failed` and
 * `large` describe purr's own background download and therefore only ever
 * apply to a clone purr created (its own cache); a user's own clone is only
 * ever `full` or `shallow`, because purr never runs a fetch job in a directory
 * it did not create.
 *
 * `large` is a shallow clone whose remaining history is bigger than
 * `PURR_HISTORY_AUTO_MAX` (500 MB by default): the automatic download stopped
 * before starting a multi-gigabyte transfer nobody asked for, and the UI
 * offers it with the size named. Everything a `large` clone shows is exactly
 * what a `shallow` one shows — it is a statement about what purr will do
 * unprompted, not about the clone's contents.
 */
export type CloneHistoryState = "full" | "shallow" | "deepening" | "failed" | "large";

/**
 * The laziness setting. `eager` is purr's pre-feature behaviour — a full
 * `gh repo clone --bare` up front — kept as the kill switch. Every other
 * value opens off a depth-limited fetch of just the PR's commits and differs
 * only in WHEN the rest of the history downloads: right after the first open,
 * the first time blame/history needs it, or never (unless asked).
 */
export type HistoryPolicy = "eager" | "after-open" | "on-demand" | "never";

/** Idle-eviction and size-cap knobs. `0` means "never"/"unlimited" respectively. */
export interface StoragePolicy {
  idleDays: number;
  maxBytes: number;
  /** Absent in a `storage.json` written before this feature — read as `after-open`. */
  history: HistoryPolicy;
}

/** Why a deepen step failed, which decides both the retry policy and the UI's copy. */
export type DeepenFailure = "network" | "disk" | "auth" | "busy" | "gone" | "unknown";

/** A running deepen job's progress. In memory only — nothing here is persisted. */
export interface DeepenProgress {
  /** git's own phase, off its stderr; `between-steps` while the job holds no fetch. */
  phase: "counting" | "compressing" | "receiving" | "resolving" | "between-steps";
  /**
   * Whole-job estimate, 0–99 while running — never 100, because `full` is the
   * completion signal — or null when the denominator is unknown (the one
   * GraphQL commit-count call failed).
   */
  percent: number | null;
  /** `git rev-list --count --all` after the last completed step. */
  commitsLocal: number;
  /** Commits on the default branch, from GraphQL; null when that call failed. */
  commitsTotal: number | null;
  /** The CURRENT step's `Receiving objects` counters, for a sub-step bar. */
  objectsDone: number;
  objectsTotal: number;
  /** Cumulative bytes git reported receiving across every step so far. */
  bytesReceived: number;
  /** How many steps have been attempted, 1-based. */
  step: number;
  startedAt: string;
}

/** `GET /api/hosts/:host/repos/:owner/:repo/clone`: the history of a repository's clone. */
export interface ClonePayload {
  repo: string;
  state: CloneHistoryState;
  /** Non-null if and only if `state` is `deepening`. */
  progress: DeepenProgress | null;
  /** Non-null if and only if `state` is `failed`. */
  error: string | null;
  /** Why it failed — the UI's copy and retry affordance key. */
  failure: DeepenFailure | null;
  bytes: number;
  /**
   * The repository's size on GitHub, in bytes, when purr has had reason to ask
   * (GraphQL `diskUsage`, one call per job). Non-null for a `large` clone,
   * where it is the number the UI puts in front of the user before they
   * consent; otherwise usually null.
   */
  remoteBytes: number | null;
  /**
   * True once the download has stopped stepping and is fetching the whole
   * remaining history in one negotiation. The whole-job percentage means
   * nothing then — there are no more steps to measure against — so the UI
   * drops the number rather than pinning it at 99.
   */
  finishing: boolean;
  /** When the job last finished a step or failed — the UI's "as of" for a stale card. */
  updatedAt: string | null;
}

/** One clone in `GET /api/storage`'s inventory, with the CURRENT policy's verdict on it. */
export interface StorageRepoStatus {
  /**
   * Names this clone in a cleanup and in its row's actions. Opaque: two clones can have one `repo`,
   * and one put in another's place has another id.
   */
  id: string;
  /** The server it is a clone of. */
  host: string;
  /** Whether purr can download more of its history: false when it isn't serving `host`. */
  canDownload: boolean;
  repo: string;
  /**
   * Where in purr's cache the clone is, from the cache's own directory on. Only on a clone whose
   * `repo` another one has too: it is what tells the two apart for a reader. To be shown as it is.
   */
  place?: string;
  bytes: number;
  lastUsedAt: string | null;
  /** A live or opening session holds this clone — never evictable, whatever the policy says. */
  protected: boolean;
  /** What the CURRENT policy would do to this clone on the next sweep. */
  evictable: "idle" | "over-cap" | "all" | "no";
  /** How much of this repo's history is downloaded. */
  history: CloneHistoryState;
  /** The running download's whole-job estimate, or null when nothing is running (or the total is unknown). */
  deepenPercent: number | null;
}

/** The most recently applied plan's outcome, persisted in `storage.json`. */
export interface StorageLastRun {
  at: string;
  freedBytes: number;
  evicted: string[];
}

/** The `GET /api/storage` response — Settings → Storage's data source. */
export interface StoragePayload {
  cacheDir: string;
  stateDir: string;
  repos: StorageRepoStatus[];
  totalBytes: number;
  state: { files: number; bytes: number; outboxFiles: number };
  policy: StoragePolicy;
  /**
   * The most recent run that actually freed something — `null` until the
   * first one. Deliberately NOT touched by a no-op sweep (nothing evictable
   * found): overwriting a real, meaningful "freed 83 MB two days ago" with
   * "freed 0 bytes just now" would erase the ONE thing this field exists to
   * show. See `lastSweepAt` for "did the janitor run recently at all".
   */
  lastRun: StorageLastRun | null;
  /** ISO timestamp of the most recent completed (non-dry-run) sweep attempt, evicted or not — `null` before the first one. */
  lastSweepAt: string | null;
}

/** One evicted or kept clone in a `GcResult`. */
export interface GcPlanItem {
  /** `StorageRepoStatus.id`. */
  id: string;
  repo: string;
  /** `StorageRepoStatus.place`. */
  place?: string;
  bytes: number;
  reason: string;
}

/**
 * One clone (or leftover) a cleanup tried to remove and
 * couldn't (permissions, a concurrent removal, a busy handle). `reason`
 * is `"apply"` for a plan item whose own eviction failed, or `"reap"` for
 * an `.evicting-*` crash leftover whose cleanup failed — distinct classes:
 * an `"apply"` failure means a live repo is still in the cache; a
 * `"reap"` failure means only debris is (see `src/storage.ts#reapEvicting`).
 */
export interface GcFailure {
  /** `StorageRepoStatus.id`; a leftover has none. */
  id?: string;
  repo: string;
  error: string;
  reason: "apply" | "reap";
}

/**
 * The response to `POST /api/storage/cleanup`, and what `purr gc` prints. A
 * partial outcome — some repos evicted, others failed — is still a 200:
 * `failed` is how the caller learns which ones, rather than the whole
 * request 500ing and losing the repos that DID succeed.
 */
export interface GcResult {
  dryRun: boolean;
  evicted: GcPlanItem[];
  kept: GcPlanItem[];
  failed: GcFailure[];
  freedBytes: number;
}

/* ------------------------------------------------------------- the merge box
 *
 * GitHub's Conversation-tab merge box, as purr's Conversation pane footer.
 * Merging is the one irreversible, publicly visible mutation purr performs, so the wire shape
 * below carries FACTS and COPY KEYS (never rendered prose) — the strings live
 * in one client file (`web/src/lib/mergeCopy.ts`) so a GitHub wording drift is
 * a one-line fix, and the server's own gate never depends on a string.
 */

/** GitHub's `PullRequestMergeMethod` enum, verbatim. */
export type MergeMethod = "MERGE" | "SQUASH" | "REBASE";

/**
 * GitHub's `MergeStateStatus` enum, verbatim — SEVEN values. There is no
 * `DRAFT` member: draftness is the separate `isDraft` boolean (a draft PR
 * reports whatever its branch state is, typically `BLOCKED`), which
 * `deriveMergeBox` folds into the derived `draft` gate.
 */
export type MergeStateStatus =
  | "DIRTY"
  | "UNKNOWN"
  | "BLOCKED"
  | "BEHIND"
  | "UNSTABLE"
  | "HAS_HOOKS"
  | "CLEAN";

/** GitHub's `MergeableState` enum, verbatim. */
export type MergeableState = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

/**
 * Which row of the box's status strip to render — the seven `MergeStateStatus`
 * values lowercased, plus the three rows derived from the PR's own lifecycle
 * rather than its branch state (`draft`, `merged`, `closed`). The client maps
 * this to GitHub's headline/sub-line copy; the server maps it to the merge
 * gate (only `clean`/`unstable`/`has_hooks` pass — see `canMerge`).
 */
export type MergeGate =
  | "clean"
  | "has_hooks"
  | "unstable"
  | "blocked"
  | "behind"
  | "dirty"
  | "unknown"
  | "draft"
  | "merged"
  | "closed";

/**
 * Why a `blocked` gate is blocked, as far as purr's data can tell. GitHub's
 * own box enumerates protection rules purr cannot read (code owners, signed
 * commits, deployments, rulesets) — those land on `other`, whose copy sends
 * the user to the PR on GitHub rather than guessing. `requiredApprovals` is
 * null when the requirement comes from a ruleset, which
 * `branchProtectionRule.requiredApprovingReviewCount` does not cover.
 */
export type MergeBlockedReason =
  | { kind: "review_required"; requiredApprovals: number | null }
  | { kind: "changes_requested"; count: number }
  | { kind: "checks_failing"; count: number }
  | { kind: "checks_pending"; count: number }
  | { kind: "other" }
  /** A stack layer below this PR is closed, draft, or not mergeable —
   * see `MergeStackInfo.blockedBy`. Takes priority over every other reason:
   * GitHub's async merge would refuse the whole stack, not just this PR. */
  | { kind: "stack_layer_blocked" };

/**
 * One stack layer, below the PR whose merge box this is, standing between it
 * and a merge — GitHub's async merge endpoint (§5.4) merges a stack layer
 * AND every unmerged layer below it as one all-or-nothing operation, so a
 * blocked lower layer blocks this PR too.
 */
export interface MergeStackBlocker {
  number: number;
  position: number;
  reason: "closed" | "draft" | MergeGate;
}

/**
 * The stack this PR belongs to, as the merge box needs it (`MergeBoxPayload.stack`).
 * `merging` is this PR plus every unmerged layer below it, ascending by
 * position, ending with this PR — exactly what GitHub's async merge endpoint
 * would merge together in one operation. `blockedBy` is the subset of those
 * lower layers that are not currently mergeable (closed, draft, or gated);
 * any entry there forces this PR's own gate to `blocked` (§5.4).
 */
export interface MergeStackInfo {
  number: number;
  size: number;
  position: number;
  baseRefName: string;
  merging: number[];
  blockedBy: MergeStackBlocker[];
  /**
   * Whether GitHub returned every layer (no hidden entry, entries === size). An
   * incomplete picture offers no stack merge at all (async-merge spec §3.1).
   */
  complete: boolean;
  /** The layers one merge would land: lower unmerged layers ascending, this PR last. */
  mergeSet: { number: number; nodeId: string; headOid: string }[];
}

/**
 * GitHub's server-computed default commit message for one merge method
 * (`viewerMergeHeadlineText`/`viewerMergeBodyText`), honoring the repo's
 * `squashMergeCommitTitle`/`mergeCommitMessage`/… matrix. purr never
 * recomputes this: it displays what GitHub sent and sends back what it
 * displayed (see `MergeRequestBody`).
 */
export interface MergeCommitDefaults {
  headline: string;
  body: string;
}

/** The head branch's fate after a merge, as the box must present it. */
export interface MergeBranchDeletion {
  /** The repo setting deletes the head itself — no checkbox, just a note. */
  automatic: boolean;
  /** Offer the opt-in checkbox: a head ref exists, is not on a fork, and the repo won't auto-delete it. */
  offered: boolean;
  /** The head branch is already gone (`headRef` null) — nothing left to delete. */
  headRefDeleted: boolean;
  /** The head lives in a fork; GitHub hides deletion here too. */
  fork: boolean;
  /**
   * The head IS the repository's default branch. Rare but real (a fork's
   * `main → upstream/main` sync PR, a release branch merged back) and the one
   * head deletion that is destructive rather than merely tidy, so it is never
   * offered and is refused server-side as well.
   */
  defaultBranch: boolean;
  /**
   * Why `offered` is false, for the one cause the existing booleans above
   * don't already explain: a stacked PR (§5.4). GitHub is rebasing the layer
   * above onto trunk at merge time, so head deletion is never offered for a
   * stack merge — matching `github/gh-stack`, which never deletes branches
   * either. Absent when `offered` is true or one of the booleans above
   * already accounts for it.
   */
  reason?: "stack";
}

/** A non-null `autoMergeRequest`. */
export interface MergeAutoMergeInfo {
  enabledAt: string | null;
  mergeMethod: MergeMethod | null;
  login: string | null;
}

/**
 * The base branch merges through a merge queue — the direct merge API refuses
 * ("This branch must be merged via the merge queue"), so the box replaces the
 * split button with a banner and a link out. `position`/`state` come from the
 * PR's own `mergeQueueEntry` when it is already queued.
 */
export interface MergeQueueInfo {
  position: number | null;
  state: string | null;
}

/**
 * The GET /api/pr/.../merge response: everything the box renders, derived by
 * the pure `deriveMergeBox` (`src/mergeBox.ts`) from one GraphQL read plus the
 * poller's checks. `headRefOid` is the head this whole payload describes — the
 * commit count, the default messages and the status strip all — and the ONLY
 * oid the client may send back as `expectedHeadOid` (§3.3).
 */
export interface MergeBoxPayload {
  headRefOid: string;
  prState: PrGithubState;
  isDraft: boolean;
  /** GitHub's raw values, for the strip and for tests; null when GitHub omitted them. */
  mergeStateStatus: MergeStateStatus | null;
  mergeableState: MergeableState | null;
  gate: MergeGate;
  /**
   * Whether the merge mutation would be allowed through right now — the SAME
   * predicate `POST .../merge` re-evaluates against its own fresh read before
   * mutating (§3.7: GitHub's API bypasses branch protection for admins, so the
   * gate lives server-side, not in the button).
   */
  canMerge: boolean;
  blocked: MergeBlockedReason | null;
  /** Check counts for the `unstable`/`blocked` sub-lines, from the poller's rollup. */
  checkCounts: { success: number; failure: number; pending: number };
  /** Exactly the repo-allowed methods, in GitHub's own order; never empty. */
  methods: MergeMethod[];
  /** `viewerDefaultMergeMethod` — GitHub's own per-viewer memory, narrowed to `methods`. */
  defaultMethod: MergeMethod;
  /** GitHub's default commit message per method; `REBASE` has none (no editor). */
  defaults: { MERGE: MergeCommitDefaults; SQUASH: MergeCommitDefaults };
  /** `viewerPermission ∈ {ADMIN, MAINTAIN, WRITE}` — without it, the box is one line of GitHub's copy. */
  writeAccess: boolean;
  /** Displayed only; purr offers no bypass in v1 (§3.7). */
  viewerCanMergeAsAdmin: boolean;
  /**
   * The server's decision on offering "Update branch"
   * (`2026-11-03-update-branch-design.md` §2): true when the
   * branch can be brought up to date from base via merge or rebase.
   */
  updateBranchOffered: boolean;
  /**
   * The server's decision on offering "Rebase stack"
   * (`2026-11-03-rebase-stack-design.md` §3): non-null when every unmerged
   * layer is open, no layer is queued, and at least one layer is behind its base.
   */
  stackRebase: { behind: { number: number; baseRefName: string }[]; pin: string } | null;
  baseRefName: string;
  /**
   * Where a merge of this PR lands, resolved by the server (async-merge spec
   * §3.1): a stack's trunk, else the base. Every surface that names the target
   * reads this, never its own reconstruction.
   */
  effectiveTarget: string;
  headRefName: string | null;
  branchDeletion: MergeBranchDeletion;
  autoMerge: MergeAutoMergeInfo | null;
  autoMergeAllowed: boolean;
  /** Whether the PR's effective merge target merges through a queue. */
  queueTarget: boolean;
  /** `PURR_NO_MERGE=1` — the box renders read-only and `POST .../merge` answers 403 (§3.9). */
  mergeDisabled: boolean;
  /** This PR's stack membership, or `null` when it is not in a stack — see
   * `MergeStackInfo` (§5.4). */
  stack: MergeStackInfo | null;
  /**
   * The start actions the server offers right now, each with the confirmation
   * pin the gate recomputes before acting (async-merge spec §3.2–§3.3). The
   * client renders only these; the server refuses anything else.
   */
  startActions: MergeStartOffer[];
  /** Immediate cancellations the server offers (no pin, never blocked by a merge in flight). */
  cancelActions: MergeCancelAction[];
  /** This PR's own merge-queue entry, or null when not in the queue. */
  inQueue: MergeQueueInfo | null;
}

/**
 * A start action: something that begins a merge (or arms one) and therefore
 * goes through the two-step confirm with a pin (async-merge spec §3.2).
 */
export type MergeStartAction =
  | "merge"
  | "bypass_merge"
  | "enqueue"
  | "merge_when_ready"
  | "enable_auto_merge";

/** An immediate cancellation: no confirm step, no pin (async-merge spec §3.2). */
export type MergeCancelAction = "disable_auto_merge" | "dequeue";

/** One offered start action and the pin that confirms it (async-merge spec §3.3). */
export interface MergeStartOffer {
  action: MergeStartAction;
  pin: string;
}

/** A merge operation's derived state (async-merge spec §3.6). */
export type MergeOperationState =
  | "submitting"
  | "pending"
  | "merged"
  | "enqueued"
  | "failed"
  | "outcome_unknown";

/**
 * Whose operation it is: `ours` (GitHub accepted this request), `adopted` (a
 * merge already running that GitHub pointed us at with a 409), `observed`
 * (GitHub said it was already merged or queued). Async-merge spec §3.6.
 */
export type MergeOperationOrigin = "ours" | "adopted" | "observed";

/** One stack layer's outcome after a stack merge settled (async-merge spec §3.7). */
export interface MergeLayerOutcome {
  number: number;
  outcome: "merged" | "failed" | "open";
  message?: string;
}

/**
 * A durable merge operation as the client sees it — derived on the server
 * from the op's write-once files, the same object `GET merge` returns and the
 * `merge-operation` SSE event carries (async-merge spec §3.6, §5).
 */
export interface MergeOperationView {
  opId: string;
  /** The PR's locator (`PrRefPayload.locator`); compare with `===`. */
  locator: string;
  /** The PR's number (`PrRefPayload.number`), for display. */
  number: number;
  /**
   * The PR's page, as GitHub gave it when the merge started, so the operation can link to it
   * with no session to read it from. Absent on operations recorded before it was kept.
   */
  url?: string;
  /** Changes whenever the derived view changes, clock-only transitions included. */
  revision: string;
  /** The submitting window's token; identifies "my" merge, never a permission. */
  clientToken: string;
  state: MergeOperationState;
  origin: MergeOperationOrigin;
  startedAt: string;
  /** For an adopted op: when purr detected it (GitHub gives no start time). */
  detectedAt?: string;
  requested: { action: MergeStartAction; method?: MergeMethod; bypass: boolean };
  /** The branch this op merges into, as the server resolved it at submission. */
  target: string;
  /** GitHub's own options for an adopted op, which may differ from `requested`. */
  adopted?: { method: MergeMethod | null; action: string; bypass: boolean };
  result?: {
    mergeCommitOid?: string;
    message?: string;
    code?: MergeErrorCode;
    httpStatus?: number;
  };
  /** Per-layer outcomes for a stack, once refreshed; `null` until then. */
  layers: MergeLayerOutcome[] | null;
  layersUnavailable?: true;
  /** The last attempt to observe a pending op could not reach GitHub. */
  observation?: "unavailable";
  /**
   * An old, unfinished merge whose record does not say which server it was on: shown on every
   * server's PR of this name, never asked about, and dismissed on all of them at once.
   */
  serverUnknown?: true;
  acked: boolean;
}

/**
 * The GET /api/pr/.../merge response: the fresh box (or why there is none) and
 * every operation the client must still see, read from local records even when
 * GitHub is unreachable (async-merge spec §3.6).
 */
export interface MergeReadPayload {
  box: MergeBoxPayload | null;
  boxError: MergeErrorPayload | null;
  operations: MergeOperationView[];
}

/** The GET /api/pr/.../merge/operations response: persisted merge operations only (no GitHub call). */
export interface MergeOperationsPayload {
  operations: MergeOperationView[];
}

/** The POST /api/pr/.../merge/ack request body (async-merge spec §3.6). */
export interface MergeAckRequestBody {
  opId: string;
  revision: string;
}

/** Payload of the `merge-operation` SSE event: the full derived op. */
export type MergeOperationEvent = MergeOperationView;

/** The POST /api/pr/.../merge request body (async-merge spec §5). */
export interface MergeRequestBody {
  /** The offered start action this confirms; `bypass_merge` needs `bypass: true`. */
  action: "merge" | "bypass_merge" | "enqueue";
  /** The pin of that offer, captured when the user opened it (§3.3). */
  pin: string;
  /** The submitting window's token, returned on the operation (§4.5). */
  clientToken: string;
  /** Absent for `enqueue` (the queue picks the method). */
  method?: MergeMethod;
  /**
   * The head the user was shown — enforced by purr's own pre-check AND handed
   * to GitHub as `sha`. Required, never derived server-side: there is no code
   * path that merges "whatever is at head now" (§3.3).
   */
  expectedHeadOid: string;
  /** Sent for `MERGE`/`SQUASH` (always, even unedited — WYSIWYG); omitted for `REBASE`. */
  commitHeadline?: string;
  commitBody?: string;
  deleteBranch: boolean;
  /** Explicit consent to bypass rules; present exactly for `bypass_merge`. */
  bypass?: true;
}

/** The POST /api/pr/.../merge/enable-auto request body. */
/**
 * The POST /api/pr/.../merge/enable-auto request body, discriminated by the
 * offered action it confirms (async-merge spec §5): ordinary auto-merge with a
 * method and commit text, or merge-when-ready on a queued target with neither.
 */
export type EnableAutoMergeRequestBody =
  | {
      action: "enable_auto_merge";
      pin: string;
      expectedHeadOid: string;
      method: MergeMethod;
      commitHeadline?: string;
      commitBody?: string;
    }
  | { action: "merge_when_ready"; pin: string; expectedHeadOid: string };

/** The POST /api/pr/.../merge/enable-auto response. */
export interface EnableAutoMergeResultPayload {
  autoMerge: MergeAutoMergeInfo;
}

/** The POST /api/pr/.../merge/disable-auto response. */
export interface DisableAutoMergeResultPayload {
  disabled: boolean;
}

/** The POST /api/pr/.../merge/dequeue response (async-merge spec §3.2). */
export interface DequeueResultPayload {
  dequeued: boolean;
}

/** How to bring the branch up to date: merge commit or rebase (design §1). */
export type UpdateBranchMethod = "MERGE" | "REBASE";

/** The POST /api/pr/.../merge/update-branch request body (design §3). */
export interface UpdateBranchRequestBody {
  expectedHeadOid: string;
  method: UpdateBranchMethod;
}

/** The POST /api/pr/.../merge/update-branch response (design §3). */
export interface UpdateBranchResultPayload {
  landed: boolean;
}

/** The POST /api/pr/.../merge/rebase-stack request body (design §4). */
export interface RebaseStackRequestBody {
  pin: string;
}

/** The POST /api/pr/.../merge/rebase-stack response (design §4). */
export interface RebaseStackResultPayload {
  rebased: number[];
}

/** purr's own codes for a refused or failed merge — see `src/mergeErrors.ts`. */
export type MergeErrorCode =
  | "head_moved"
  | "base_moved"
  | "not_mergeable"
  | "blocked"
  | "method_not_allowed"
  | "rebase_conflict"
  /** Updating the branch from the base branch produced a merge or rebase conflict (design §3). */
  | "update_conflict"
  /** Rebasing a layer that is not behind its base branch (rebase-stack design §1). */
  | "already_up_to_date"
  | "forbidden"
  | "offline"
  | "merge_disabled"
  /** Another merge of this PR is already running server-side (two windows, or a tab plus a script). */
  | "in_flight"
  /**
   * GitHub's legacy `mergePullRequest` mutation refused a stacked PR with
   * "must be merged using the asynchronous merge REST API" — purr's own
   * `box.stack` detection should have routed the request through
   * `mergeStackAsync` before this could happen; kept as a defensive
   * classification for whatever slips past it (§5.4).
   */
  | "stack_requires_async"
  /** The confirmation pin no longer matches the fresh read (async-merge spec §3.3). */
  | "confirm_changed"
  /** The requested action is not one the server offers right now (§3.2). */
  | "action_not_offered"
  /** An earlier merge's outcome is unknown and has not been dismissed (§3.6). */
  | "outcome_unknown"
  /** purr's own merge records could not be read; merging fails closed (§3.6). */
  | "merge_records_unreadable"
  /** The account lease changed before merge submission was dispatched (§4.2). */
  | "account-changed"
  | "repository-moved"
  | "rate-limited"
  | "unknown";

/**
 * A refused/failed merge's body (409, or a 500 carrying a mapped code). The
 * raw GitHub message always rides along: the mapping ADDS a code, it never
 * swallows text.
 */
export interface MergeErrorPayload {
  error: string;
  code: MergeErrorCode;
  /** The gate's own observation, for the codes that come from purr's pre-check. */
  gate?: { status: MergeStateStatus | null; isDraft: boolean; state: PrGithubState };
  /** The blocking or resulting operation, for `in_flight`, `outcome_unknown` and failed merges. */
  operation?: MergeOperationView;
  /** The fresh box, for `confirm_changed`. */
  box?: MergeBoxPayload;
  /** PR numbers of layers rebased before the cascade stopped (rebase-stack design §4). */
  rebased?: number[];
  /** PR number of the layer where the cascade stopped (rebase-stack design §4). */
  failedAt?: number;
}

/**
 * The POST /api/pr/.../merge success response. `checks` is the poller's
 * post-`acknowledgeOwnUpdate` view (`prState: "MERGED"`, `lifecycle.merged`
 * populated) — the versioned `adoptChecks` write that flips the header chip.
 * A failed branch deletion NEVER fails this response: the merge already
 * happened, so it is reported and retried from the post-merge box (§1.7).
 */
export interface MergeResultPayload {
  checks: PrChecksPayload;
  /** The merge operation this request created or adopted (async-merge spec §3.6). */
  operation: MergeOperationView;
  branchDeleted: boolean;
  branchDeleteError?: string;
}

/** The POST /api/pr/.../merge/delete-branch response — the post-merge retry button. */
export interface DeleteBranchResultPayload {
  checks: PrChecksPayload;
  branchDeleted: boolean;
  branchDeleteError?: string;
}

/* ------------------------------------------------------------- moved code
 *
 * Detected code moves across a review scope (base..head, parent..commit,
 * from^..to, or since..head). Line ranges are 1-based and inclusive.
 */

/** One side of a code move with 1-based inclusive line numbers. */
export interface MoveLocation {
  path: string;
  startLine: number;
  endLine: number;
  /**
   * 1-based inclusive column on startLine where the moved text begins.
   * Omitted when the whole of startLine moved. Present when the block was
   * absorbed into a line that also carries code which stayed behind, e.g.
   * `const arr = [{ foo: 1,` where only `[{ foo: 1,` moved.
   */
  startColumn?: number;
  /**
   * 1-based inclusive column on endLine where the moved text ends.
   * Omitted when the whole of endLine moved.
   */
  endColumn?: number;
}

export type CodeMoveSymbolChange = "renamed" | "signature" | "body" | "reindented";

export interface CodeMoveSymbol {
  kind: SymbolKind;
  oldName: string;
  newName: string;
  changes: CodeMoveSymbolChange[];
}

/** A detected code move between source and target locations. */
export interface CodeMove {
  id: string;
  source: MoveLocation;
  target: MoveLocation;
  kind: "exact" | "edited";
  /**
   * Present when this move matched a whole symbol definition between source and
   * target.
   */
  symbol?: CodeMoveSymbol;
  /**
   * Shared by every pair originating from one source block. Present only when a
   * source has more than one destination — a duplication rather than a move.
   * The pair stays the unit of comparison and navigation; this groups them.
   */
}

/* ------------------------------------------------------------- symbol outline
 *
 * Tree-sitter symbol outlines, hunk labels, changed symbols, and definition
 * candidates.
 */

export type SymbolKind =
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "enumMember"
  | "function"
  | "method"
  | "property"
  | "field"
  | "constant"
  | "namespace"
  | "module"
  | "test"
  | "heading"
  | "key"
  | "section"
  | "selector"
  | "target"
  | "stage"
  | "element";

export interface OutlineSymbol {
  /** Stable within the blob: `${startLine}:${kind}:${name}`. */
  id: string;
  kind: SymbolKind;
  /** Display name ("run", test titles truncated to 60 chars). */
  name: string;
  /** 1-based, first line of the definition node (incl. decorators). */
  startLine: number;
  /** 1-based, inclusive. */
  endLine: number;
  /** Line on which the body opens (`{`, `:` …); = startLine when there is no body. */
  headerEndLine: number;
  children: OutlineSymbol[];
}

export interface BlobOutline {
  blob: string;
  language: string;
  symbols: OutlineSymbol[];
}

export interface SymbolPathSegment {
  kind: SymbolKind;
  name: string;
  side: Side;
  startLine: number;
}

export type SymbolPath = SymbolPathSegment[];

/** Inclusive line range on both sides; 0-length side allowed (`end = start - 1`). */
export interface LineRun {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
}

export type ChangedSymbolStatus =
  | "added"
  | "removed"
  | "modified"
  | "movedAway"
  | "movedHere"
  | "formattingOnly";

export interface ChangedSymbol {
  path: SymbolPath;
  status: ChangedSymbolStatus;
  movedTo?: { path: string; line: number };
  movedFrom?: { path: string; line: number };
  additions: number;
  deletions: number;
  /** Inclusive line ranges of removed rows in the symbol. */
  changedOld: Array<[number, number]>;
  /** Inclusive line ranges of added rows in the symbol. */
  changedNew: Array<[number, number]>;
}

export interface FileSymbolsPayload {
  /** Resolved pre-image blob oid (`null` when added or absent). */
  oldBlob?: string | null;
  /** Resolved post-image blob oid (`null` when removed or absent). */
  newBlob?: string | null;
  /** null: unsupported / failed / too large / no such side. */
  oldOutline: BlobOutline | null;
  newOutline: BlobOutline | null;
  changed: ChangedSymbol[];
  formattingOnlyRuns: LineRun[];
}

export type DefinitionMatchKind = "scope" | "import" | "member" | "name";
export type DefinitionCandidateKind = SymbolKind | "variable" | "parameter";

export interface DefinitionCandidate {
  path: string;
  line: number;
  kind: DefinitionCandidateKind;
  name: string;
  /** Relative to the current scope's diff. */
  prStatus: "added" | "modified" | "none";
  /** How this candidate was matched (§4). */
  match?: DefinitionMatchKind;
}

export interface DefinitionPayload {
  name: string;
  candidates: DefinitionCandidate[];
  complete: boolean;
  /** True when the 40-file grep inspection cap was hit. */
  filesCapped?: boolean;
  /** True when an outline or the diff could not be read just now: asked again, the answer may differ. */
  transient?: true;
}

/** How many lines one `GET definitions` answers for. */
export const DEFINITIONS_BLOCK_LINES = 100;

/** The definitions of the functions used in a block of lines (`GET definitions`). */
export interface DefinitionsPayload {
  answers: {
    /** The `[line, column]` of each use, as `GET definition` is asked for it. */
    at: [line: number, column: number][];
    /** What `GET definition` answers at each of them. */
    definition: DefinitionPayload;
  }[];
}

export type RabbitHoleDirection = "down" | "up";

export type RabbitHolePlacement = "dock" | "peek" | "inspector";

export type RabbitHoleFilterMode = "all" | "changed" | "unreviewed";

export type RabbitHoleAppearanceRole =
  | "def"
  | "write"
  | "read"
  | "guard"
  | "arg"
  | "derived"
  | "spread"
  | "return";

export type RabbitHoleEdgeKind =
  | "call"
  | "caller"
  | "alias"
  | "field"
  | "return"
  | "spread"
  | "derived"
  | "controls"
  | "element";

export type RabbitHoleConfidence = "exact" | "heuristic";

export type RabbitHoleDiffState = "added" | "modified" | "deleted" | "context" | "untouched";

export interface RabbitHoleLineSpan {
  side: Side;
  start: number;
  end: number;
}

export interface RabbitHoleEnclosingSymbol {
  name: string;
  kind: DefinitionCandidateKind;
  startLine: number;
  endLine: number;
}

export interface RabbitHoleReturnContext {
  path: string;
  line: number;
  column: number;
  calleeName: string;
  /** Where the callee is named: which call it is, as one assignment can hold several. */
  callLine?: number;
  callColumn?: number;
  outerSymbol?: string;
}

/**
 * Server-emitted cursor passed back verbatim when expanding an edge (§5.1).
 */
export interface RabbitHoleTarget {
  path: string;
  line: number;
  column: number;
  paramIndex?: number;
  memberName?: string;
  /** True when the tracked binding is a collection/map/channel carrying the value as an element (`items[]`). */
  elementCarrier?: boolean;
  transferLabel?: string;
  /** Immediate caller return context (top of `returnStack`, kept for convenience). */
  returnTo?: RabbitHoleReturnContext;
  /** Bounded call-site stack (top = index 0 = immediate caller, max 8 frames) for multi-hop return unwinding. */
  returnStack?: RabbitHoleReturnContext[];
}

export interface RabbitHoleTruncationCap {
  /** Which server fan-out cap truncated this appearance's or scope's edges. */
  kind: "callsite_files" | "definition_candidates";
  /** Direction affected by this cap (`"up"` callers, `"down"` return callers / targets). */
  direction: RabbitHoleDirection;
  /** Number of candidate files or definitions inspected in this response. */
  scanned: number;
  /** Total candidate files (`git grep`) or definitions known, when countable. */
  total?: number;
  /** Next limit to request (`maxCallsiteFiles` or `maxCandidates`) when clicking "Load more"; omitted when at hard ceiling. */
  nextLimit?: number;
}

export interface RabbitHoleEdgeBelowSummary {
  /** Number of changed appearances reachable within the bounded multi-hop lookahead. */
  changedCount: number;
  /** Hop distance (1..8) to the nearest changed appearance when `changedCount > 0`. */
  nearestChangedDepth?: number;
  /** Maximum depth scanned for this edge (`4` default, `8` when deep lookahead requested). */
  scannedDepth?: number;
  /** Why lookahead stopped early when `complete === false`. */
  truncatedReason?: "depth" | "budget" | "incomplete_scope";
  /** True when multi-hop inspection exhausted all reachable branches without hitting depth/scope caps or partial scopes. */
  complete: boolean;
}

export interface RabbitHoleEdge {
  /** Unique edge identifier within its appearance. */
  id: string;
  kind: RabbitHoleEdgeKind;
  /** Direction in which this edge expands ("down" = outgoing, "up" = incoming). */
  direction: RabbitHoleDirection;
  /** Concise relationship badge shown on the row & destination header (`"→ toast · message"`, `"arg 1 → count"`). */
  label: string;
  /** Canonical destination scope collapse key (`blob + binding + memberProjection`, `===` compared on client). */
  destinationKey: string;
  /** Target file path of the destination scope. */
  targetPath: string;
  /** 1-based line of the destination scope header. */
  targetLine: number;
  /** Target binding/symbol display name (`message`, `params.b`, `this.token`). */
  targetSymbol: string;
  /** Optional qualifier (`"in template"`, `"carries .b"`, `"controls return"`, `"by name"`). */
  qualifier?: string;
  confidence: RabbitHoleConfidence;
  /** Server-emitted cursor to expand this edge. */
  cursor: RabbitHoleTarget;
  /** Server-computed 1-hop PR change lookahead summary. */
  below?: RabbitHoleEdgeBelowSummary;
}

export interface RabbitHoleAppearance {
  /** Opaque appearance identity emitted by the server (`===` compared on client). */
  key: string;
  /** 1-based line number in `RabbitHolePayload.path`. */
  line: number;
  /** 0-based UTF-16 start column of this exact identifier occurrence. */
  col: number;
  /** 0-based UTF-16 exclusive end column of this exact identifier occurrence. */
  endCol: number;
  /** 1-based ordinal when multiple appearances of the binding sit on the same line (`159 · 1`, `159 · 2`). */
  ordinalOnLine?: number;
  role: RabbitHoleAppearanceRole;
  /** Trimmed single-line code excerpt of this line. */
  excerpt: string;
  /** Exact UTF-16 `[start, end)` range of this occurrence inside `excerpt` (emitted by server AST). */
  excerptSpan?: { start: number; end: number };
  /** Statement start/end lines (1-based, inclusive) enclosing this appearance. */
  statementRange?: { startLine: number; endLine: number };
  /** Inline provenance note on `def`/`write` rows (e.g. `"← lastSync.synced"`, `"← param 0"`). */
  inlineOrigin?: string;
  /** Enclosing method sub-label when scope spans a class (`"in attachHeader()"`). */
  inMethod?: string;
  /** Diff classification and review footprint against the active PR or commit scope. */
  diff: {
    state: RabbitHoleDiffState;
    /** Changed line spans of the containing statement on BOTH sides (`LEFT` deletions + `RIGHT` additions) for `⇧R` footprint marking and trail progress. */
    footprint: RabbitHoleLineSpan[];
  };
  /** Outgoing (`direction: "down"`) and incoming (`direction: "up"`) edges from this appearance. */
  edges: RabbitHoleEdge[];
  /** Present when this appearance's edges were capped by `maxCallsiteFiles` or `maxCandidates`. */
  truncations?: RabbitHoleTruncationCap[];
}

export interface RabbitHolePayload {
  /** Canonical scope collapse identity (`blob + binding + memberProjection`, `===` compared on client). */
  scopeKey: string;
  /** File path in the target commit tree. */
  path: string;
  side: Side;
  /** Resolved git blob oid of `path` at the inspected commit when known. */
  blob: string | null;
  /** Language identifier (`typescript`, `tsx`, `python`, `go`, `rust`, …) when recognized. */
  language: string | null;
  binding: {
    name: string;
    member?: string;
    /** True when tracking elements inside a collection/container (`items[]`). */
    elementCarrier?: boolean;
    /** Display label (`synced`, `params.b`, `items[]`, `this.bearerToken`). */
    displayName: string;
    kind: DefinitionCandidateKind;
  };
  /** Relationship header label when opened via an edge (`"arg 1 → message · contains synced"`). */
  transferLabel?: string;
  /** Enclosing function/method/class when inside one. */
  enclosingSymbol?: RabbitHoleEnclosingSymbol;
  /** True when the enclosing function/class overlaps any diff hunk in the active scope. */
  enclosingChanged: boolean;
  /** True when `path` is part of the active PR/commit diff (`false` = untouched repo file). */
  fileInDiff: boolean;
  /** Every syntactic appearance of `binding` in this scope, in strict `(line, col)` source order! */
  appearances: RabbitHoleAppearance[];
  /** 0-based index in `appearances` matching or nearest to the clicked `(line, column)`. */
  initialAppearanceIndex: number;
  /** Rollup of fan-out caps hit while resolving edges in this scope (`complete === false`). */
  truncations?: RabbitHoleTruncationCap[];
  complete: boolean;
  transient?: true;
}

/**
 * Server-sent event names on `GET /api/events`. The stream notifies; it never
 * carries state. A client receiving an event refetches through the ordinary
 * endpoint, which keeps one read path and makes events idempotent.
 */
export type PurrEventName =
  | "merge-operation"
  | "move-index-updated"
  | "formatting-updated"
  | "check-annotations-updated"
  | "review-records-updated"
  | "scope-baseline-changed"
  | "last-review-changed"
  | "review-published"
  | "review-changed"
  | "status-changed"
  | "whitespace-mode"
  | "snapshot-changed"
  | "pr-acting"
  | "ai-changed"
  | "auth-changed"
  | "hosts-changed";

/**
 * Payload of `auth-changed`: what `host`'s auth answer says changed, or the revision of any of
 * its accounts, its default or another.
 */
export interface AuthChangedEvent {
  host: string;
}

/**
 * Payload of `hosts-changed`, which says nothing itself: a server is loading, ready or failed, or
 * what came of the launch changed (`GET /api/launch`, `GET /api/hosts`).
 */
export type HostsChangedEvent = Record<string, never>;

/** Payload of `formatting-updated`: which file's formatting-only classification settled. */
export interface FormattingUpdatedEvent {
  /** The server the change is on (`PrRefPayload.host`); absent for a local change. */
  host?: string;
  /** The PR's locator (`PrRefPayload.locator`); null for a commit's scope, which is the repo's. */
  locator: string | null;
  /** The repo's `owner/repo` (`PrRefPayload.repoPath`): what a commit tab's scope is matched by. */
  repoPath: string;
  scope: string;
  path: string;
}

export const formattingUpdatedEventSchema: z.ZodType<FormattingUpdatedEvent> = z.object({
  host: z.string().optional(),
  locator: z.string().nullable(),
  repoPath: z.string(),
  scope: z.string(),
  path: z.string(),
});

/** Payload of `move-index-updated`: which scope's move index changed. */
export interface MoveIndexUpdatedEvent {
  /** The server the change is on (`PrRefPayload.host`); absent for a local change. */
  host?: string;
  /** The PR's locator (`PrRefPayload.locator`); null for a commit's index, which is the repo's. */
  locator: string | null;
  /** The repo's `owner/repo` (`PrRefPayload.repoPath`): what a commit tab's index is matched by. */
  repoPath: string;
  /**
   * The scope string the requester asked for, normalized: "head" for the whole
   * pull request, a commit oid, a range, or a since-review scope. Clients match
   * on this rather than on the oids below.
   *
   * The oids are NOT usable for matching: server and client resolve a scope into
   * different string forms. For a single commit the server resolves the base to
   * the parent's oid while the client holds the symbolic `<oid>^`, so comparing
   * them never matches and every event for that scope is silently discarded.
   */
  scope: string;
  /** Resolved base oid of the scope whose index changed. Diagnostic, not for matching. */
  base: string;
  /** Resolved head oid of the scope whose index changed. Diagnostic, not for matching. */
  head: string;
  /** Whitespace mode of the updated move index; omitted when `"shown"`. */
  mode?: WhitespaceMode;
}

/**
 * Payload of `check-annotations-updated`: a commit's completed check runs
 * changed (a run finished, a re-run landed), so any view whose evidence may
 * include that commit's runs is stale. The server decides this — the client
 * holds no fingerprint of its own and simply refetches the PR's annotations.
 */
export interface CheckAnnotationsUpdatedEvent {
  /** The PR's locator (`PrRefPayload.locator`); compare with `===`. */
  locator: string;
  /** The commit whose check runs changed. */
  commit: string;
}

/**
 * Payload of `review-records-updated`: the server rewrote the PR's review
 * records on its own (a carry-over across a rebase, rebase carry-over spec
 * §2), so every coverage the client holds for the PR is stale. The client
 * refetches the session and the views it shows.
 */
export interface ReviewRecordsUpdatedEvent {
  /** The PR's locator (`PrRefPayload.locator`); compare with `===`. */
  locator: string;
}

/** Runtime zod schema validating untrusted `check-annotations-updated` event payloads. */
export const checkAnnotationsUpdatedEventSchema: z.ZodType<CheckAnnotationsUpdatedEvent> = z.object(
  {
    locator: z.string(),
    commit: z.string(),
  },
);

/** Runtime zod schema validating untrusted `review-records-updated` event payloads. */
export const reviewRecordsUpdatedEventSchema: z.ZodType<ReviewRecordsUpdatedEvent> = z.object({
  locator: z.string(),
});

/** Whether whitespace changes are shown or hidden (spec 2026-10-07). Server-owned. */
export type WhitespaceMode = "shown" | "hidden";

/** `GET`/`PUT /api/whitespace-mode`. */
export interface WhitespaceModePayload {
  mode: WhitespaceMode;
}

/** Payload of `whitespace-mode`: the reader's whitespace mode changed. */
export interface WhitespaceModeChangedEvent {
  mode: WhitespaceMode;
}

/** Runtime zod schema validating untrusted `whitespace-mode` event payloads. */
export const whitespaceModeChangedEventSchema: z.ZodType<WhitespaceModeChangedEvent> = z.object({
  mode: z.enum(["shown", "hidden"]),
});

/** Payload of `scope-baseline-changed`: a since, range, or commit scope was re-resolved. */
export interface ScopeBaselineChangedEvent {
  /** The PR's locator (`PrRefPayload.locator`); compare with `===`. */
  locator: string;
  /** The scope string (since, range, or commit). */
  scope: string;
  /** The new left side (baseline T or resolved left side), for logging. */
  from: string;
  /** The scope's new resolution token (design 2026-09-29 §0): compare with `===`. */
  resolution: string;
}

export const scopeBaselineChangedEventSchema: z.ZodType<ScopeBaselineChangedEvent> = z.object({
  locator: z.string(),
  scope: z.string(),
  from: z.string(),
  resolution: z.string(),
});

/** Payload of `review-published`: a review change was published to the PR's ledger. */
export interface ReviewPublishedEvent {
  /** The PR's locator (`PrRefPayload.locator`); compare with `===`. */
  locator: string;
  stamp: LedgerStamp;
}

export const reviewPublishedEventSchema: z.ZodType<ReviewPublishedEvent> = z.object({
  locator: z.string(),
  stamp: stampSchema,
});

/**
 * What a committed write recorded of itself, kept for a lookup after its answer was lost: the
 * change's ledger revision it committed at (`committed`), the review read stamp its answer
 * acknowledged (`ack`, in the review's process domain, never the ledger's), and whether it was
 * queued to the outbox rather than sent (`queued`), or changed the outbox alone with nothing
 * queued to be sent (`outbox`, a discard). A review whose merged outbox is at or past `ack`
 * (`ReviewPayload.outboxStamp`) includes a write of either kind. A write answered with a review
 * carries it.
 */
export interface WriteReceipt {
  committed: number;
  /**
   * The change the write made in its own change's place (a provider's declared operation), after
   * which that change is no longer served: opened by this ref.
   */
  replacedBy?: PrRefPayload;
  ack?: ProcessStamp;
  queued?: true;
  outbox?: true;
}

/** A provider's declared operation's answer: the change it made in its own change's place, if any. */
export interface DeclaredOperationAnswer {
  ok: true;
  replacedBy?: PrRefPayload;
}

/**
 * How a write operation stands, as `GET …/review/ops/<id>?epoch=<n>` answers it (and a duplicate
 * send of a committed id, with `duplicate: true`). `unknown` and `unknown-owner` are not knowing,
 * never "did not run"; `recovery-required` waits on the change being recovered.
 */
export type OperationStatus =
  | { status: "pending" }
  | { status: "committed"; receipt: WriteReceipt }
  | { status: "refused" }
  | { status: "unknown" }
  | { status: "unknown-owner" }
  | { status: "recovery-required" };

/**
 * The codes a write sent under an operation id is refused with, before or instead of its answer:
 * the id is still being saved (`pending`) or was refused (`refused`); it was issued ahead of the
 * server's clock and nothing was registered (`op_issued_ahead`); it may or may not have run
 * (`outcome-unknown`); the change has another owner (`stale_epoch`, `owner_changed`); its state
 * awaits recovery (`change_needs_recovery`) or moved while it was read (`change_stale`); its PR
 * no longer acts as the binding it was sent under (`rebound`, `REBOUND_TEXT`).
 */
export const WRITE_REFUSAL_CODES = [
  "pending",
  "refused",
  "op_issued_ahead",
  "outcome-unknown",
  "stale_epoch",
  "owner_changed",
  "change_needs_recovery",
  "change_stale",
  "rebound",
] as const;
export type WriteRefusalCode = (typeof WRITE_REFUSAL_CODES)[number];

export const isWriteRefusalCode = (code: unknown): code is WriteRefusalCode =>
  WRITE_REFUSAL_CODES.some((known) => known === code);

/**
 * What a write refused as `rebound` says: its PR acts as another binding (`X-Purr-Account`,
 * `X-Purr-Incarnation`) than the one its gesture started under. Nothing was sent as it.
 */
export const REBOUND_TEXT = "This change now acts as another account; send it again";

/**
 * Payload of `last-review-changed`: the viewer's last review moved (purr
 * published one: a review, or a single comment or reply GitHub records as
 * one), so the session's "since my review" entry did.
 */
export interface LastReviewChangedEvent {
  /** The PR's locator (`PrRefPayload.locator`); compare with `===`. */
  locator: string;
  /** The new entry's `LastReviewPayload.anchor`, or null when there is none. */
  anchor: string | null;
}

export const lastReviewChangedEventSchema: z.ZodType<LastReviewChangedEvent> = z.object({
  locator: z.string(),
  anchor: z.string().nullable(),
});

/**
 * Payload of `review-changed`: the PR's review data (threads, comments, timeline)
 * has changed upstream or was refreshed in the background. Clients viewing the PR
 * refetch their review query.
 */
export interface ReviewChangedEvent {
  /** The PR's locator (`PrRefPayload.locator`); compare with `===`. */
  locator: string;
}

export const reviewChangedEventSchema: z.ZodType<ReviewChangedEvent> = z.object({
  locator: z.string(),
});

/**
 * Payload of `status-changed`: a poll saw the PR move upstream, so its
 * `GET status` answer (the Refresh button's drift dot) changed. Clients
 * viewing the PR refetch their status query.
 */
export interface StatusChangedEvent {
  /** The PR's locator (`PrRefPayload.locator`); compare with `===`. */
  locator: string;
}

export const statusChangedEventSchema: z.ZodType<StatusChangedEvent> = z.object({
  locator: z.string(),
});

/** Runtime zod schema validating untrusted `move-index-updated` event payloads. */
export const moveIndexUpdatedEventSchema: z.ZodType<MoveIndexUpdatedEvent> = z.object({
  host: z.string().optional(),
  locator: z.string().nullable(),
  repoPath: z.string(),
  scope: z.string(),
  base: z.string(),
  head: z.string(),
  mode: z.enum(["shown", "hidden"]).optional(),
});

export const MoveIndexUpdatedEventSchema = moveIndexUpdatedEventSchema;

// Compile-time check ensuring the schema output and interface never drift.
type _AssertEqual<T, U> = [T] extends [U] ? ([U] extends [T] ? true : never) : never;
// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckMoveIndexUpdatedEvent = _AssertEqual<
  MoveIndexUpdatedEvent,
  z.infer<typeof moveIndexUpdatedEventSchema>
>;
// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckCheckAnnotationsUpdatedEvent = _AssertEqual<
  CheckAnnotationsUpdatedEvent,
  z.infer<typeof checkAnnotationsUpdatedEventSchema>
>;
// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckReviewRecordsUpdatedEvent = _AssertEqual<
  ReviewRecordsUpdatedEvent,
  z.infer<typeof reviewRecordsUpdatedEventSchema>
>;
// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckWhitespaceModeChangedEvent = _AssertEqual<
  WhitespaceModeChangedEvent,
  z.infer<typeof whitespaceModeChangedEventSchema>
>;
// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckLastReviewChangedEvent = _AssertEqual<
  LastReviewChangedEvent,
  z.infer<typeof lastReviewChangedEventSchema>
>;
// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckReviewChangedEvent = _AssertEqual<
  ReviewChangedEvent,
  z.infer<typeof reviewChangedEventSchema>
>;
// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckStatusChangedEvent = _AssertEqual<
  StatusChangedEvent,
  z.infer<typeof statusChangedEventSchema>
>;
// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckScopeBaselineChangedEvent = _AssertEqual<
  ScopeBaselineChangedEvent,
  z.infer<typeof scopeBaselineChangedEventSchema>
>;
// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckReviewPublishedEvent = _AssertEqual<
  ReviewPublishedEvent,
  z.infer<typeof reviewPublishedEventSchema>
>;

/** Payload of `snapshot-changed`: the PR session snapshot has been rebuilt. */
export interface SnapshotChangedEvent {
  /** The PR's locator (`PrRefPayload.locator`); compare with `===`. */
  locator: string;
  snapshotId: string;
}

export const snapshotChangedEventSchema: z.ZodType<SnapshotChangedEvent> = z.object({
  locator: z.string(),
  snapshotId: z.string(),
});

export const SnapshotChangedEventSchema = snapshotChangedEventSchema;

// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckSnapshotChangedEvent = _AssertEqual<
  SnapshotChangedEvent,
  z.infer<typeof snapshotChangedEventSchema>
>;

/**
 * Payload of `pr-acting`: the identity a PR's tab acts as changed (a switch, a re-route, a
 * migration, a notice answered). Clients showing the PR refetch `GET …/acting`.
 */
export interface PrActingEvent {
  /** The PR's locator (`PrRefPayload.locator`); compare with `===`. */
  locator: string;
}

export const prActingEventSchema: z.ZodType<PrActingEvent> = z.object({
  locator: z.string(),
});

// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckPrActingEvent = _AssertEqual<PrActingEvent, z.infer<typeof prActingEventSchema>>;

/**
 * Payload of `ai-changed`: a turn started or ended in one of a change's conversations, or one was
 * deleted or seen. Clients showing them read them again.
 */
export interface AiChangedEvent {
  /** The change's locator (`PrRefPayload.locator`); compare with `===`. */
  locator: string;
}

export const aiChangedEventSchema: z.ZodType<AiChangedEvent> = z.object({ locator: z.string() });

// oxlint-disable-next-line @typescript-eslint/no-unused-vars
type _CheckAiChangedEvent = _AssertEqual<AiChangedEvent, z.infer<typeof aiChangedEventSchema>>;

/** The GET /api/pr/:owner/:repo/:number/moves response. */
export interface MovesResponse {
  base: string;
  head: string;
  moves: CodeMove[];
  /**
   * True when a hard ceiling was hit during the FINAL phase, so results are
   * genuinely incomplete. A curtailed first pass is not "limited" — that is the
   * design — so this stays false while `complete` is false.
   */
  limited: boolean;
  /**
   * False while a fuller background pass is still running for this scope. The
   * client waits for a `move-index-updated` event rather than polling.
   */
  complete: boolean;
  /**
   * Total number of files excluded from analysis because a limit or budget was hit
   * (e.g. per-file diff line cap `maxDiffLinesPerFile`, or total file cap `maxFiles`).
   * Structural non-events like binary files or pure renames without hunks are
   * excluded by nature and do not count toward this total.
   */
  skippedFiles: number;
  /**
   * Sample of paths of files excluded from analysis because a limit or budget was hit,
   * capped at 10 entries. When skippedFiles exceeds 10, skippedPaths contains the first 10
   * excluded paths (i.e. skippedPaths.length < skippedFiles indicates truncation).
   */
  skippedPaths: string[];
}

/** The GET /api/pr/:owner/:repo/:number/moves/compare response. */
export interface MoveComparisonResponse {
  base: string;
  head: string;
  move: CodeMove;
  sourceLines: string[];
  targetLines: string[];
}

export interface MovedSinceReview {
  /** Server-issued, opaque: names the move in its comparison for Compare and for revalidation. */
  id: string;
  reviewedAt: string; // R
  /** Pins of the comparison it was found in. */
  comparison: { base: string; head: string };
  /** Old place, in R's blob at `path` (review coordinates). */
  source: { path: string; startLine: number; endLine: number };
  /** The reviewed lines within the source, as intervals of R's blob. */
  reviewed: [number, number][];
  /** New place, in head. */
  target: { path: string; startLine: number; endLine: number };
  /**
   * The target's lines All changes shows as changed (RIGHT) in the whitespace setting asked for,
   * as intervals, and the All-changes revisions they were read at. Empty when All changes shows none of them.
   */
  changed: [number, number][];
  allChanges: { base: string; head: string };
  /** The first changed target line: where the inline marker sits. Null when `changed` is empty. */
  anchorLine: number | null;
}

export interface MovedSinceReviewPayload {
  moves: MovedSinceReview[];
  pending: boolean; // some anchor's detection is queued or running
  incomplete: boolean; // anchors skipped (more than four), a detection failed or was limited
}

/** Observation of a file's name when reviewed (design 2026-10-01 §2). */
export interface NameObservation {
  id: string;
  /** The name the reviewer saw the file under. Set once; nothing rewrites it. */
  seen: string;
  /** Placement anchors, as on marks: where the file is now, for relation (identity spec §2–§3). */
  path: string;
  identityAt: string;
  markedAt: string;
  /** The file mode seen when reviewed. Undefined only on records written before this field existed. */
  seenMode?: string;
}

/** A purr-local "I have seen these lines" mark. Immutable once written. */
export interface Mark {
  id: string; // randomUUID
  newBlob: string; // post-image blob at the scope where marked, or ABSENT_BLOB
  oldBlob: string; // pre-image blob at that scope, or ABSENT_BLOB
  newRange: [number, number] | null; // inclusive 1-based lines in newBlob; null if no RIGHT lines marked
  oldRange: [number, number] | null; // inclusive 1-based lines in oldBlob; null if no LEFT lines marked
  markedAt: string; // commit oid the user was viewing ("head" resolves to the head oid)
  path?: string;
  // The persistent checklist ("view context") the mark was made in — see
  // @purr/scope's ViewContext, the one definition of the key format.
  // Undefined only on records written before this field existed.
  context?: string;
  // The revision the write read the file's identity at: the view's right side
  // for a file it shows present, its resolved left for a file it shows
  // removed. Relation recomputes the identity from the current commit chain
  // (src/incarnations.ts). Undefined, the record relates by path alone.
  identityAt?: string;
  // The id of the observation the write that produced the record added for its file
  // (spec §2 "Association"). Kept across cuts and unchanged records; absent on records
  // that predate name observations.
  nameId?: string;
  // Legacy: set by purr before design 2026-12-09 on a tick made while
  // whitespace was hidden, on a line the whitespace-sensitive diff did not
  // change. Hidden-only marks are retired: a record carrying it is dropped
  // where records are loaded (src/state.ts `load`), and none is written.
  hiddenOnly?: true;
}

/**
 * Identifies one change to a file, independent of any particular commit
 * range: which path and blob it has on each side, plus each side's file
 * mode. Two changes count as the same change (see `src/records.ts`'
 * `sameChange`) only when every field matches — a mode flip alone (same
 * paths, same blobs, modes swapped) is a DIFFERENT change from its reverse.
 */
export interface ChangeIdentity {
  oldPath: string | null;
  newPath: string | null;
  oldBlob: string;
  newBlob: string;
  oldMode: string | null;
  newMode: string | null;
}

/**
 * A purr-local acknowledgement of a line-less change (mode-only, binary, or
 * rename-only — see `src/records.ts`' `isLineless`), the "I have seen this"
 * counterpart to a `Mark` for a file with no lines to mark.
 */
export interface FileAck {
  id: string; // randomUUID
  change: ChangeIdentity;
  // The persistent checklist ("view context") the ack was made in — see
  // @purr/scope's ViewContext, the one definition of the key format.
  context: string;
  // The revision the write read the file's identity at: the view's right side
  // for a file it shows present, its resolved left for a file it shows
  // removed. Relation recomputes the identity from the current commit chain
  // (src/incarnations.ts). Undefined, the record relates by path alone.
  identityAt?: string;
  // The review revision (whether the record survives a force-push),
  // as Mark.markedAt. Undefined, the ack relates by path alone.
  markedAt?: string;
  // The id of the observation the write that produced the record added for its file,
  // as Mark.nameId (spec §2 "Association").
  nameId?: string;
}

/** One line range change within a batch marks request. */
export interface MarkChange {
  path: string;
  side: Side;
  start: number;
  end: number;
  on: boolean;
}

/** The POST .../marks/batch request body. */
export interface MarkBatchRequest {
  scope?: string;
  expectedBase: string;
  expectedHead: string;
  changes: MarkChange[];
  files?: { path: string; reviewed: boolean }[];
  names?: { path: string }[];
  /** The reader's whitespace setting. */
  mode: WhitespaceMode;
  /**
   * The setting that the lines of `changes` were read with, where that is another one than `mode`:
   * what a push did to reviewed lines is always shown whole. Only for `changes` alone.
   */
  linesMode?: WhitespaceMode;
}

/** The POST .../marks convenience request body. */
export interface MarkSingleRequest {
  scope?: string;
  expectedBase: string;
  expectedHead: string;
  path: string;
  side: Side;
  start: number;
  end: number;
  on: boolean;
  mode: WhitespaceMode;
}

/**
 * Projected line coverage for one file. `newOwners[i]` lists the view
 * contexts whose marks cover `newLines[i]` (sorted; "" for a mark that
 * predates contexts), and `oldOwners` likewise for `oldLines` — the
 * provenance a reviewed line's hover names. Absent in client-side optimistic
 * payloads, which know the lines but not yet their owners.
 */
export interface FileCoveragePayload {
  newLines: number[];
  oldLines: number[];
  newOwners?: string[][];
  oldOwners?: string[][];
}

/** Resulting review/coverage status for one affected file after a marks write. */
export interface FileRollupResult {
  path: string;
  reviewed: boolean;
  headReviewed?: boolean;
  coverage?: CoverageCounts;
  headCoverage?: CoverageCounts;
  headChanged: boolean;
}

/** The POST .../marks/batch and POST .../marks response payload. */
export interface MarkBatchResponse {
  snapshotId?: string;
  base: string;
  head: string;
  coverage: Record<string, FileCoveragePayload>;
  files: FileRollupResult[];
  summary: ReviewSummary;
  /** Every head and commit view an affected file appears in (see `FileViewUpdate`). */
  views: FileViewUpdate[];
  /** The transaction Undo can revert: this write's, or for a background write the reviewer's outstanding one ("" when none). */
  transactionId: string;
  /** The All-changes paths of the files this write checked whose changed-since entry still stands (pending-optimism spec §3.2). */
  blocked: string[];
  /** Lines removed since their review that checking the files in All changes marked reviewed with them. */
  removedLines: number;
  committed: number;
  at: number;
  epoch: number;
  undoTop: UndoTop | null;
  before?: FileViewUpdate[];
  identities: Record<string, string>;
  mode: WhitespaceMode;
}

/** The GET .../marks response payload. */
export interface MarksPayload {
  base: string;
  head: string;
  coverage: Record<string, FileCoveragePayload>;
  stamp: LedgerStamp;
  identity: string;
  complete: boolean;
  mode: WhitespaceMode;
}

/** `PUT /api/presence`: the PRs a window shows a tab for (review-revision spec §2.5). */
export interface PresenceBody {
  /** The window's id, stable for its page's lifetime. */
  window: string;
  /** Increases with every update from this window; an older one is ignored. */
  seq: number;
  /** The locator of every PR the window shows a tab for. */
  prs: string[];
  /** A locator of `prs` → the tab's identity key; sent only once the window has a choice. */
  acting?: Record<string, string>;
}

/** A risk, policy or informational signal about a changed package or dependency. */
export interface DependencySignal {
  kind:
    | "malicious"
    | "vulnerable"
    | "fixes-vulnerabilities"
    | "leaves-end-of-life"
    | "end-of-life"
    | "no-version-tag"
    | "not-found"
    | "deprecated"
    | "install-scripts"
    | "non-registry"
    | "lockfile-stale";
  level: "alert" | "caution" | "good";
  text: string; // short, for the chip
  detail: string | null; // longer, for the card
}

/** The manifest and lockfile changes for a scope. */
export interface DependencyChangesPayload {
  scope: string; // echoed
  view: string; // resolutionOf(resolved), so a since-scope whose replay moved is a new answer
  items: DependencyChangeItem[];
  notes: { path: string | null; message: string }[];
}

/** A single added or changed dependency item in a manifest. */
export interface DependencyChangeItem {
  id: string; // opaque, stable per (path, section, declaredAs, right blob)
  path: string; // manifest path at the view's right side
  line: number; // RIGHT-side line of the dependency key
  ecosystem: "npm" | "docker";
  name: string;
  declaredAs: string;
  displayName: string;
  section: string;
  change: "added" | "changed";
  origin: "manifest" | "lockfile";
  spec: string;
  previousSpec: string | null;
  version: string | null; // from the lockfile, else null
  previousVersion: string | null;
  versionSource: "lockfile" | "range" | "tag" | null;
  lockfile: string | null; // path, when versionSource is "lockfile"
  lookup: {
    ecosystem: string;
    name: string;
    version: string | null;
    range: string;
    pin?: string | null;
    installScripts?: boolean | null;
  } | null;
  previousLookup: {
    ecosystem: string;
    name: string;
    version: string | null;
    range: string;
    pin?: string | null;
    installScripts?: boolean | null;
  } | null;
  signals: DependencySignal[]; // item-level, ordered
}

export type Severity = "CRITICAL" | "HIGH" | "MODERATE" | "LOW";

export interface EolFact {
  product: string;
  label: string;
  cycle: string;
  eolDate: string | null;
  isEol: boolean;
  introduced: boolean;
}

export interface AdvisorySummary {
  id: string;
  aliases: string[];
  severity: Severity | null;
  cvssScore: number | null;
  summary: string;
  /** The advisory's page; null when it has none (a recorded sample's fictional advisory). */
  url: string | null;
}

export interface Advisory extends AdvisorySummary {
  fixedIn: string | null;
  malicious: boolean;
  introduced: boolean;
}

export type InsightDetails =
  | {
      kind: "npm";
      weeklyDownloads: number | null;
      firstPublishedAt: string | null;
      installScripts: string[] | null;
      rangeMinVersion: string | null;
      rangeMinPublishedAt: string | null;
    }
  | {
      kind: "docker";
      registry: string;
      official: boolean;
      pulls: number | null;
      stars: number | null;
      digest: string | null;
      pinnedDigest: string | null;
      pinCurrent: boolean | null;
      visible: boolean;
    };

/** Detailed external insight data for a package or dependency. */
export interface DependencyInsightPayload {
  ecosystem: string;
  name: string;
  version: string | null; // the assessed version
  versionSource: "given" | "range" | "tag"; // "range": no version was given, maxSatisfying chose it; "tag": docker tag
  publishedAt: string | null;
  latestVersion: string | null;
  latestPublishedAt: string | null;
  deprecated: string | null; // reason; "" when deprecated without one
  license: string | null;
  repo: {
    url: string;
    trust: "verified" | "claimed";
    stars: number | null;
    forks: number | null;
    openIssues: number | null;
    scorecard: { score: number; maintained: number | null; date: string } | null;
  } | null;
  advisories: Advisory[];
  /** The lowest version that fixes every advisory, when each names a valid fix; else absent or null. */
  upgradeTo?: string | null;
  fixedByChange: AdvisorySummary[];
  endOfLife: EolFact[];
  /** Every page the card links to, in order: the client builds no link of its own. */
  links: { label: string; url: string }[];
  details: InsightDetails;
  signals: DependencySignal[]; // ordered
  unavailable: string[]; // "deps.dev", "npm registry", "npm downloads", "osv"
  notFound: boolean;
  versionNotFound: boolean; // the package exists but the assessed version does not (unpublished); a 404 is an answer, cached like one
  noMatchingVersion: boolean; // the range matches no published version
  /**
   * The facts are a recorded sample a local provider ships (the demo's fictional package), not a
   * public source's answer: no public page exists for them, so they carry no links.
   */
  sample?: boolean;
}

export interface DependencyScreen {
  signals: DependencySignal[];
  unavailable: string[];
}

export interface DependencyScreenRequestItem {
  lookup: NonNullable<DependencyChangeItem["lookup"]>;
  previousLookup?: DependencyChangeItem["previousLookup"];
}

export interface DependencyScreenPayload {
  screens: DependencyScreen[];
}

/* -------------------------------------------------------------- walkthroughs */

/** Lines of a file on one side of the change, for the page to open. */
export interface WalkPlace {
  path: string;
  side: "before" | "after";
  from: number;
  to: number;
}

/** Changed lines of one file: the removed ones by their old numbers, the added by their new. */
export interface WalkLines {
  before: LineRange[];
  after: LineRange[];
}

/** One file of a stop, with what is said beside it. All words are plain text. */
export interface WalkFile {
  /** As `DiffFile.displayPath`. */
  path: string;
  /** The changed lines of it that are this stop's; none for a file without any. */
  lines: WalkLines;
  /**
   * Renamed, binary or another mode, without a changed line. With lines beside it the file became
   * another kind of file, such as a link that is a picture now: all of that is this stop's.
   */
  isLineless?: true;
  /** Of a `same` or `near` stop: how many of its places are in this file. */
  places?: number;
  /**
   * Of the `outstanding` stop: what is still open in it, each with the reviews that saw it. The
   * file can be gone from the diff (`headPath` is null).
   */
  open?: ChangedSinceReviewEntry[];
  /** The lines that matter most. */
  look?: WalkPlace;
  sentence?: { say: string; at: WalkPlace; isOld?: true };
  check?: { ask: string; at: WalkPlace; isOld?: true };
  /** A change, and the test that asserts it. */
  test?: { change: WalkPlace; asserted: WalkPlace };
}

/**
 * `story`: what the model put together. `same`: one edit in many places, `near`: those that do
 * something else too. The rest are purr's own: `outstanding`, what is still open from the last
 * review; `new`, what a push brought since; `unplaced`, what the model left out; `rest`, what is
 * mechanical by one rule.
 */
export type WalkStopKind = "story" | "same" | "near" | "outstanding" | "new" | "unplaced" | "rest";

export interface WalkStop {
  id: string;
  kind: WalkStopKind;
  title: string;
  /** The conversation it is in wrote it, after a push: no reader of what was there has it. */
  isNew?: true;
  /** Of a `rest` stop: the rule that put it there. */
  rule?: string;
  files: WalkFile[];
  /** Of a `same` or `near` stop: the names swapped, and in how many places. */
  swaps?: NameSwap[];
  places?: number;
}

/** Whether a part of a picture is so before the change, now, or both. */
export type WalkWhen = "both" | "before" | "now";

/** A part of a picture. With `at` it opens these lines; without, no code shows it. */
export interface WalkMark {
  text: string;
  tone?: "good" | "bad";
  at?: WalkPlace[];
  /** It is outside the repository: `at` is the line here that uses it. */
  isOutside?: true;
  /** A push changed the lines it opened. */
  isOld?: true;
}

export interface WalkSpan extends WalkMark {
  /** The index of its lane. */
  lane: number;
  /** From 0 to 8, where the picture ends. */
  start: number;
  end: number;
  when: WalkWhen;
}

export interface WalkBox extends WalkMark {
  id: string;
  lane: number;
  column: number;
  when: WalkWhen;
}

export interface WalkArrow {
  from: string;
  to: string;
  text?: string;
  /** Where it is sent, and where it is read. */
  at?: WalkPlace[];
}

export interface WalkCell extends WalkMark {
  /** How much of the strip it takes, in the picture's unit. */
  size: number;
}

/** What a picture shows, for purr to draw. */
export type WalkDrawing =
  | { kind: "timeline"; lanes: string[]; spans: WalkSpan[] }
  | { kind: "table"; columns: string[]; rows: WalkMark[][] }
  | { kind: "flow"; lanes: string[]; boxes: WalkBox[]; arrows: WalkArrow[] }
  | { kind: "strips"; unit: string; strips: { name: string; when: WalkWhen; cells: WalkCell[] }[] };

export interface WalkPicture {
  id: string;
  /** What kind of picture it is to a reader, such as "What happens when". */
  name: string;
  drawing: WalkDrawing;
}

/** One story of a change: a problem, and the stops that solve it. */
export interface WalkPart {
  id: string;
  title: string;
  problem: string;
  stops: WalkStop[];
  pictures: WalkPicture[];
}

/**
 * A walkthrough over the view on screen. Each changed line of the view, and each file that changed
 * without lines, is in one stop.
 */
export interface Walkthrough {
  /** The conversation it was written in, or since a push, what is new was. */
  conversation: string;
  /** The conversation it began in: its name for as long as it is written on. */
  id: string;
  /** More of it is being written: what is Unplaced now can still get a stop. */
  isWriting?: true;
  /** It was gone on with in a way that cannot be shown here: nothing more can be asked of it. */
  isOlder?: true;
  /** The versions its lines are of. */
  revs: { left: string; right: string };
  parts: WalkPart[];
  /** Purr's own stops, after those of the parts. */
  last: WalkStop[];
  /** Where the change went, when that says more than the list of files does. */
  overall: WalkPicture | null;
  /** What a push did to it: lines new since, explanations gone, and those from before it. */
  push: { added: number; gone: number; old: number } | null;
}

/**
 * `GET ai/walkthrough?scope=&ws=&of=`: the walkthrough last asked for that has something to show, or
 * the one whose `id` is `of`, for as long as that is there.
 */
export interface WalkthroughPayload {
  /** The versions of the view. */
  revs: { left: string; right: string };
  /** Null when none was written for this view, or none has a stop yet. */
  walkthrough: Walkthrough | null;
}

/* --------------------------------------------------------- AI conversations */

/**
 * One piece of what a turn produced. A page builds the transcript by applying records in order:
 * `text` goes on from the text before it, an `activity` replaces the one with its id, `usage`
 * replaces the turn's earlier one.
 */
export type AiPart =
  | { kind: "text"; text: string }
  /**
   * What the model is doing, such as reading a file; `label` says which. One still `running`
   * when the turn ends was cut off by it.
   */
  | {
      kind: "activity";
      id: string;
      tool: string;
      label: string;
      state: "running" | "done" | "failed";
    }
  /** Data the feature declared a type for, checked by the server; `id` is the conversation's. */
  | { kind: "result"; id: string; type: string; version: number; data: unknown }
  /** The code the turn's text points at, once it is whole: what isn't there is not in it. */
  | { kind: "places"; places: AiPlace[] }
  /** The turn's tokens so far; `cachedTokens` are those of the input read again for less. */
  | { kind: "usage"; inputTokens: number; cachedTokens: number; outputTokens: number }
  | { kind: "error"; message: string };

/** Code named in a turn's text, found in the change's versions. */
export interface AiPlace {
  /** As the text has it, in backticks: `path:line` or `path:line-line`. */
  text: string;
  /** Its path in the version it was found in. */
  path: string;
  line: number;
  side: Side;
  /** The revision it was found in. */
  rev: string;
}

/**
 * How a turn ended: the model finished, the reader stopped it, nobody was watching, it reached
 * a limit, it failed, or purr itself ended.
 */
export type AiOutcome = "done" | "stopped" | "unwatched" | "limit" | "failed" | "cut";

/**
 * One NDJSON record of a turn's stream. `seq` rises within the turn, and `?after=` follows on
 * from one; every stream that runs to its end closes with the turn's `end`.
 */
export type AiTurnRecord = (AiPart | { kind: "end"; outcome: AiOutcome }) & { seq: number };

/** `stopping`: asked to stop, and the model has not let go yet. */
export type AiTurnState = "running" | "stopping" | "ended";

/**
 * Who answered a turn, with the names it had then: those of the model and effort are null while
 * it has not said. `provider` may be one this purr does not know.
 */
export interface AiAnsweredBy {
  provider: string;
  name: string;
  model: string | null;
  modelName: string | null;
  effort: string | null;
  effortName: string | null;
}

export interface AiTurn {
  id: string;
  /**
   * What the reader asked; null when they only gave a subject, and the feature asks, or had the
   * answer before go on.
   */
  question: string | null;
  /** What this turn brought to look at, null for nothing; the first one's is the conversation's. */
  subject: unknown;
  answeredBy: AiAnsweredBy;
  state: AiTurnState;
  /** What it produced up to `lastSeq`, text that came in pieces joined under its last one's `seq`. */
  records: AiTurnRecord[];
  lastSeq: number;
}

/** The view a conversation was started on, whose revisions it keeps. */
export interface AiView {
  snapshotId: string;
  /** The view's resolution token: another one for the same scope is another version of it. */
  resolution: string;
  /** The scope it was asked on; null for the whole change. */
  scope: string | null;
}

export interface AiConversationSummary extends AiView {
  id: string;
  feature: string;
  subject: unknown;
  /** The versions it is about, which its places are of unless they name others. */
  revs: { left: string; right: string };
  /** Who answers: as its last turn has it. */
  answeredBy: AiAnsweredBy;
  /** What it began with; null when the reader only gave lines, and the feature asked. */
  question: string | null;
  /** How its last turn ended; null while that runs. */
  last: AiOutcome | null;
  /**
   * Whether that ended since the reader last saw it (`POST ai/conversations/:id/seen`); never for
   * one they stopped.
   */
  isNew: boolean;
  /** When it was last asked something. */
  usedAt: number;
  /** Why it takes no more replies, for the reader; null while it does. */
  over: string | null;
  /** Its last turn, which `last` and `isNew` are of. */
  turn: string;
  /** The turn in progress, if any. */
  running: string | null;
  /**
   * Whether there is something in it to go to, in the versions it is about. Missing only while it
   * runs, and for a feature that does not tell.
   */
  hasContent?: boolean;
}

/**
 * A conversation that is there and could not be read now, with what stays true of it whatever was
 * written since: how it goes, when it was used and what is in it are not known.
 */
export type AiUnreadConversation = Pick<AiConversationSummary, "id" | "feature" | "scope">;

/** `GET ai/conversations`: the change's conversations, as far as each could be read. */
export interface AiConversationsPayload {
  /** Those that are known as they are now, the least recently used first. */
  conversations: AiConversationSummary[];
  /**
   * The others. While one of a feature and scope is here, what there is of these is not known:
   * nothing is to be begun, chosen or deleted by this list. Read again, it can have them all.
   */
  unread: AiUnreadConversation[];
}

/** `GET ai/conversations/:id`: the whole conversation at one moment. */
export interface AiConversation extends Omit<
  AiConversationSummary,
  "running" | "turn" | "hasContent"
> {
  turns: AiTurn[];
  /**
   * Whether the last answer can go on (`AiGoOnBody`): a limit stopped it, or it ended early in any
   * way, of a feature that goes on from what it saved.
   */
  canGoOn: boolean;
  /** Whether it then has no limit on its steps, time and tokens; else it has the same again. */
  goesOnUnlimited: boolean;
  /** Whether the last answer is a short one, which more can be asked of (`AiMoreBody`). */
  canAskMore: boolean;
}

/** `POST ai/conversations?snapshot=`. */
export interface AiStartBody {
  /**
   * The page's id for this start: repeating it answers the same turn, never a second one, for as
   * long as the conversation is kept, also across a restart, and whichever `?snapshot=` shows the
   * same view by then. When it cannot be told whether it is
   * one of those, the request fails and nothing is asked. Once the conversation is deleted it is
   * refused (`ai-conversation-gone`), for as long as this server remembers it: past its latest 1000
   * such starts, and across a restart, it is a new start. Of the ids that began nothing, since the
   * same question was being answered already, a turn keeps the first 20; more count among those
   * 1000 even while that conversation is there.
   */
  start: string;
  feature: string;
  subject: unknown;
  /** The reader's own question, up to `MAX_AI_QUESTION_CHARS`. */
  question?: string;
  /** The resolution token of the view on screen. */
  resolution: string;
  scope?: string;
  /** Who answers; without it, whoever is chosen in the settings. */
  answerer?: AiAnswerer;
}

/** Lines of a file, from 1, both ends included. */
export interface AiLines {
  from: number;
  to: number;
}

/** Lines of one file, on either side of the change or on both. */
export interface AiAskedPlace {
  /** The file's path as the change lists it; one it does not list is the same on both sides. */
  path: string;
  /** Lines before the change. There are some on at least one side. */
  left?: AiLines;
  /** Lines after it. */
  right?: AiLines;
  /** The versions the lines are numbered in; without them, those of the view asked about. */
  revs?: { left: string; right: string };
}

/** The most places one question may be about. */
export const MAX_AI_PLACES = 20;

/** What `ask` is asked about: some places, or with none of them the whole change. */
export interface AiAskSubject {
  places: AiAskedPlace[];
  /** Asked with Explain above a hunk. */
  from?: "hunk";
}

/** `POST ai/places`: finds lines of some version of the change in the view on screen. */
export interface AiPlacesBody {
  places: AiAskedPlace[];
  /**
   * `exact`: every line is there as it was, or the place is lost. `nearest`: where the lines are
   * now, an edited one standing for what took its place.
   */
  how: "exact" | "nearest";
  scope?: string;
  /** When `scope` is of commits the change no longer has, the view is the whole change instead. */
  orWhole?: true;
}

/** A place with the versions of the view it was looked for in, or why it was lost. */
export type AiFollowed =
  | { place: AiAskedPlace }
  /** `unknown`: of a version purr does not know here, or that git no longer has. */
  | { lost: "changed" | "unknown" };

export interface AiPlacesPayload {
  /** The view they were looked for in. */
  view: AiView;
  /** One for each place asked about, in that order. */
  places: AiFollowed[];
}

/** The longest question a reader may ask. */
export const MAX_AI_QUESTION_CHARS = 20_000;

/** What the Ask feature is asked of lines that come without a question. */
export const AI_EXPLAIN_LINES = "Explain these lines.";

/** What asks it for more than the short explanation it gives of those. */
export const AI_MORE_DETAIL = "More detail";

/** `POST ai/conversations/:id/turns`: one more question, or more of the last answer. */
export type AiReplyBody = AiFollowUpBody | AiGoOnBody | AiMoreBody;

export interface AiFollowUpBody {
  /** As `AiStartBody.start`. */
  start: string;
  text: string;
  /** What else of the change it is about, in the shape of the feature's own subject. */
  subject?: unknown;
}

/** Has an answer that a limit stopped go on, this time without one on its steps, time or tokens. */
export interface AiGoOnBody {
  /** As `AiStartBody.start`. */
  start: string;
  /** The turn that was stopped, which is the conversation's last. */
  goOn: string;
}

/** Asks for more than a short answer said, in the words its feature has for that. */
export interface AiMoreBody {
  /** As `AiStartBody.start`. */
  start: string;
  /** The turn with that answer, which is the conversation's last. */
  moreOn: string;
}

/** `POST ai/conversations/:id/seen`: the reader saw how `turn` ended. */
export interface AiSeenBody {
  turn: string;
}

/** `DELETE /api/ai/conversations`: every saved question is gone, but those of so many changes. */
export interface AiDeletedPayload {
  /** Changes open in another purr, which has their files, or in which something is being asked. */
  left: number;
  /** Changes whose folder does not say which one it is, until that is opened again. */
  unread: number;
}

export interface AiStarted {
  conversation: string;
  turn: string;
}

/** Who can answer over an API, with the user's own key. */
export const AI_VENDORS = ["anthropic", "openai"] as const;
export type AiVendor = (typeof AI_VENDORS)[number];

/** An agent the user has installed, which purr starts; `custom` is any other. */
export const AI_AGENTS = [
  "claude-code",
  "codex",
  "copilot",
  "opencode",
  "antigravity",
  "cursor",
  "custom",
] as const;
export type AiAgentId = (typeof AI_AGENTS)[number];

export type AiProviderId = AiVendor | AiAgentId;

/** How much thought a model asked over an API gives an answer. An agent has names of its own. */
export const AI_EFFORTS = ["low", "medium", "high"] as const;
export type AiApiEffort = (typeof AI_EFFORTS)[number];

/** Who answers. A model or effort that is null is the provider's own setting. */
export interface AiAnswerer {
  provider: AiProviderId;
  model: string | null;
  effort: string | null;
}

/** A model or an effort to choose. */
export interface AiOption {
  id: string;
  name: string;
}

/**
 * `POST /api/ai/options`: what there is to choose for a provider. An agent is started to find out,
 * once; `again` starts it again.
 */
export interface AiOptionsBody {
  provider: AiProviderId;
  /** The agent's, as the page shows it: no other is started in its place. Null for an API. */
  command: string | null;
  /** Whose efforts are asked for; null for the provider's own. */
  model: string | null;
  again?: boolean;
}

/** What `POST /api/ai/options` answers. */
export interface AiOptionsPayload {
  /** Empty for an agent that tells none. */
  models: AiOption[];
  /** Those of the model asked about; the provider's own when it was none, or one it has not. */
  efforts: AiOption[];
  /** The provider's own setting, by name, as far as it tells. */
  own: { model: string | null; effort: string | null };
}

/** What is chosen for one provider: null for its own setting, and what is left out stays. */
export interface AiChoice {
  /** Another one of an agent's puts its effort back to its own setting, unless that is given. */
  model?: string | null;
  effort?: string | null;
}

/** One provider in Settings → AI that answers over an API. */
export interface AiApiInfo {
  kind: "api";
  id: AiVendor;
  name: string;
  /** Whether a key is saved. The key itself never comes back. */
  keySet: boolean;
  /** The model and effort chosen for it; null for purr's own choice. */
  model: string | null;
  effort: string | null;
  /** False when a later purr chose them in a way this one cannot read: nothing is asked then. */
  choiceKnown: boolean;
  /** Models to suggest, purr's own choice first; any other name may be typed. */
  models: string[];
}

/** One provider in Settings → AI that is an agent on this machine. */
export interface AiAgentInfo {
  kind: "agent";
  id: AiAgentId;
  name: string;
  /** What starts it: the user's, or else purr's own. Empty when only a later purr can read it. */
  command: string;
  /** purr's own; empty where the user has to say. */
  defaultCommand: string;
  /** Whether what the command starts was found. */
  installed: boolean;
  /**
   * Whether purr can keep it to purr's own tools with this command. One it cannot could be talked
   * into more by what a pull request says, so the user confirms its command first.
   */
  restricted: boolean;
  /** The version of the agent that was tried with; null for one purr does not restrict. */
  checkedWith: string | null;
  /** Whether the user confirmed this very command. */
  confirmed: boolean;
  /** The model and effort chosen for it; null for the agent's own setting. */
  model: string | null;
  effort: string | null;
  /** As an `AiApiInfo`'s. */
  choiceKnown: boolean;
}

export type AiProviderInfo = AiApiInfo | AiAgentInfo;

/** `GET /api/ai/settings`, and what every change to them answers. */
export interface AiSettingsPayload {
  /** Who answers conversations started from now on; null when AI is not set up. */
  provider: AiProviderId | null;
  providers: AiProviderInfo[];
  /** Where keys are kept: `file` is one only the user can read, where there is no keychain. */
  keyStorage: "keychain" | "file";
}

/** `GET /api/ai/provider`: who answers, without looking for what is installed. */
export interface AiChosenPayload {
  /** Null when AI is not set up. */
  provider: { id: AiProviderId; name: string } | null;
  /** Whether any question is saved here, of any change: without either there is nothing to show. */
  hasSaved: boolean;
}

/** `PUT /api/ai/settings`: what it leaves out stays. */
export interface AiSettingsBody {
  /** One that can be asked, with its key saved or its command confirmed, or nobody. */
  provider?: AiProviderId | null;
  /** The model and effort of each provider named, in use or not. */
  choices?: Partial<Record<AiProviderId, AiChoice>>;
  agents?: Partial<Record<AiAgentId, AiAgentChange>>;
}

export interface AiAgentChange {
  /** Empty for purr's own. */
  command?: string;
  /** The command the user confirms, as they were shown it. */
  confirmed?: string;
  /** The command the page shows: the change is refused when another is set by now. */
  expected?: string;
}

/** `PUT /api/ai/key`. The first one saved also chooses its provider, when nobody is. */
export interface AiKeyBody {
  provider: AiVendor;
  key: string;
}

/** `DELETE /api/ai/key`. */
export interface AiVendorBody {
  provider: AiVendor;
}

/** How a page shows a provider: its command, null for an API, and what is chosen for it. */
export interface AiShown {
  command: string | null;
  model: string | null;
  effort: string | null;
}

/** `POST /api/ai/test`. */
export interface AiTestBody {
  provider: AiProviderId;
  /** Refused when it is set otherwise by now: nothing else is paid for in its place. */
  shown: AiShown;
}

/** `POST /api/ai/test`: whether the provider answered a short question. */
export type AiTestResult = { ok: true } | { ok: false; message: string };

/** Why a request about a conversation, or about who answers, was refused. */
export type AiRefusalCode =
  /** The page is not one this purr opened: it named no page secret, or an old one. */
  | "ai-unknown-page"
  /** No provider is set up. */
  | "ai-not-set-up"
  | "ai-unknown-feature"
  /** The view on screen is not the one served now: read it again. */
  | "ai-view-changed"
  /** No such conversation or turn on this change, any more. */
  | "ai-conversation-gone"
  /**
   * Its change, account, answerer or purr itself went while it was prepared, so it began nothing;
   * what the start id began before, if anything, is still there.
   */
  | "ai-interrupted"
  /** It takes no more replies (`AiConversationSummary.over`). */
  | "ai-conversation-over"
  | "ai-version-gone"
  | "ai-turn-running"
  | "ai-turn-limit"
  /** The lines asked about are not in this version of the change as they were. */
  | "ai-lines-moved"
  /** Reading the commits of the change failed, and only a refresh reads them again. */
  | "ai-commits-unread"
  /** Its answer would have no room left in the turn. */
  | "ai-question-too-long"
  /** Too many turns run at once. */
  | "ai-busy"
  /** The start id was used for something else. */
  | "ai-start-reused"
  /** It could not be written down first, so it was not asked: it could be paid for twice. */
  | "ai-not-saved"
  /** `?after=` is past the turn's last record: read the conversation again. */
  | "ai-unknown-position"
  /** The system's keychain did not let purr read or save a key. */
  | "ai-keychain"
  /** A newer purr wrote the AI settings: this one leaves them alone. */
  | "ai-settings-newer";

/**
 * Generic-dispatch routes that require a matching snapshotId when sent,
 * validated by the server dispatch wrapper.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: snapshot bound routes set
export const SNAPSHOT_BOUND_ROUTES: ReadonlySet<string> = new Set([
  "GET session",
  "GET commit-checks",
  "GET diff",
  "GET patch",
  "POST diff/bulk",
  "GET shape",
  "GET same-edits",
  "GET moves",
  "GET moves/compare",
  "GET moves/since-review",
  "GET moves/since-review/compare",
  "GET range",
  "GET marks",
  "GET blame",
  "GET linemap",
  "GET lines",
  "GET history",
  "GET blob",
  "GET highlight",
  "POST highlight/bulk",
  "GET symbols",
  "GET commit",
  "GET commit/next",
  "GET commit/diff",
  "GET search",
  "GET definition",
  "GET definitions",
  "GET rabbit-hole",
  "GET notes",
  "GET annotations",
  "GET dependencies",
]);

/**
 * Special routes that check snapshot binding inside their own handlers.
 */
export const SNAPSHOT_SPECIAL_ROUTES = [
  "GET line-history",
  "GET raw",
  "POST ai/conversations",
  "POST ai/places",
  "GET ai/walkthrough",
] as const;

/**
 * All routes that accept or bind a snapshot parameter on the client.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: snapshot binding routes set
export const SNAPSHOT_BINDING_ROUTES: ReadonlySet<string> = new Set([
  ...SNAPSHOT_BOUND_ROUTES,
  ...SNAPSHOT_SPECIAL_ROUTES,
]);

/* ---------------------------------------------------------- usage telemetry */

/** The fields purr reports to the telemetry endpoint, as shown before the first send. */
export type UsageProspectivePayload = Omit<UsageReport, "installId" | "os" | "arch"> & {
  installId: string;
  os: string;
  arch: string;
};

/** `GET /api/usage` response wire shape — Settings → Privacy and UsageNoticeDialog data source. */
export interface UsagePayload {
  optOut: boolean;
  effective: {
    off: boolean;
    reason: string | null;
  };
  installId: string | null;
  endpoint: string;
  lastAttemptAt: string | null;
  noticeVersion: number;
  disclosureVersion: number;
  /** Whether the first-run notice should be shown now: the server's call, not the client's. */
  noticeDue: boolean;
  payload: UsageProspectivePayload;
  /**
   * The disclosure text itself, and the URL it points at, served rather than
   * duplicated in the web bundle. This is the legal notice: two copies free
   * to drift is exactly the bug you cannot afford in it, and src/usage.ts --
   * which also prints it to stderr and owns DISCLOSURE_VERSION -- is the one
   * owner.
   */
  notice: string;
  privacyUrl: string;
}
