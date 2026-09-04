// Wire types shared between purr's local HTTP server (src/server.ts) and the
// browser UI (web/app.ts). Types only — nothing here is a runtime value, so
// this package must never be imported except via `import type`.

/** Which side of a diff a comment or draft anchors to. */
export type Side = "LEFT" | "RIGHT";

/** How a file changed relative to its previous revision. */
export type FileStatus = "added" | "modified" | "removed" | "renamed" | "copied";

/**
 * A pending review comment, not yet submitted to GitHub. `side` is only ever
 * written as a validated `Side` (see the server's request validation), so the
 * wire shape — and this type — treats it as one.
 */
export interface Draft {
  id: string;
  path: string;
  line: number;
  side?: Side;
  body: string;
}

/** Fields of a draft supplied by the caller; `id` is assigned server-side. */
export type DraftInput = Omit<Draft, "id">;

/** One file within a commit or the head diff, carrying its blob and review status. */
export interface FileView {
  status: FileStatus;
  oldPath: string;
  path: string;
  blob: string;
  reviewed: boolean;
}

/** One commit's metadata plus its files, each annotated with review status. */
export interface CommitView {
  oid: string;
  short: string;
  author: string;
  date: string;
  subject: string;
  files: FileView[];
  reviewedCount: number;
}

/** Aggregate review progress across the head diff. */
export interface ReviewSummary {
  total: number;
  reviewed: number;
  remaining: number;
}

/** One line of a parsed diff hunk. */
export type DiffLineType = "add" | "del" | "context" | "meta";

export interface DiffLine {
  type: DiffLineType;
  oldNumber: number | null;
  newNumber: number | null;
  text: string;
}

/** A contiguous run of diff lines sharing one `@@` header. */
export interface DiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}

/** One file's worth of parsed diff, with resolved line numbers. */
export interface DiffFile {
  oldPath: string | null;
  path: string | null;
  status: FileStatus;
  binary: boolean;
  hunks: DiffHunk[];
  displayPath: string | null;
  additions: number;
  deletions: number;
}

/**
 * The GET /api/diff response. `whitespaceOnly` is set when the whitespace
 * toggle (`ws=hide`) hid every change the file has — the file's status still
 * comes from name-status, so it stays in the file list, but the diff pane
 * has nothing textual to show.
 */
export interface DiffResponse {
  files: DiffFile[];
  whitespaceOnly: boolean;
}

/** The subset of PR metadata the client reads, as sent within `SessionPayload`. */
export interface PrInfo {
  number: number;
  title: string;
  body: string;
  url: string;
  author?: string;
  baseRefName: string;
  headRefName: string;
  isDraft: boolean;
  state: string;
  reviewDecision: string | null;
  additions: number;
  deletions: number;
}

/** The GET /api/session (and POST /api/refresh) response. */
export interface SessionPayload {
  repo: string;
  base: string;
  head: string;
  pr: PrInfo;
  commits: CommitView[];
  headFiles: FileView[];
  summary: ReviewSummary;
  drafts: Draft[];
  reviewBody: string;
}

/** An existing (already-submitted) review comment thread, as returned by GET /api/comments. */
export interface ReviewComment {
  id: number;
  path: string;
  line: number | null;
  side: Side;
  body: string;
  author?: string;
  createdAt: string;
  inReplyTo: number | null;
  url: string;
}

/** A top-level PR conversation comment, as returned by GET /api/comments. */
export interface IssueComment {
  id: number;
  body: string;
  author?: string;
  createdAt: string;
}

/** The GET /api/comments response. */
export interface CommentsPayload {
  review: ReviewComment[];
  issue: IssueComment[];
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
  blob: string;
  reviewed: boolean;
  headChanged: boolean;
}

/** The POST /api/reviewed response: a file's new verdict plus the refreshed summary. */
export type ReviewedResult = FileReviewResult & { summary: ReviewSummary };

/**
 * The POST /api/reviewed/bulk response: the refreshed summary, plus which
 * paths had a head-status flip and so got an implicit Viewed push kicked
 * off — the client polls /sync-status for just these after a short delay.
 */
export interface ReviewedBulkResult {
  summary: ReviewSummary;
  syncPaths: string[];
}

/** The POST /api/drafts and POST /api/drafts/delete response. */
export interface DraftsResult {
  id?: string;
  drafts: Draft[];
}

/** The POST /api/sync response: how many files' Viewed state was pushed to GitHub. */
export interface SyncViewedResult {
  pushed: number;
  total: number;
}

/**
 * The GET /api/pr/.../sync-status response: paths still being pushed to
 * GitHub's Viewed state, and paths whose last push attempt failed (retried
 * on the PR's next reviewed change). Powers the failure toast only — success
 * is quiet.
 */
export interface SyncStatusPayload {
  pending: string[];
  failed: string[];
}

/** The POST /api/submit response. */
export interface SubmitResult {
  url?: string;
  state?: string;
  ok?: boolean;
}

/** A fully-qualified PR reference, the scope key of every /api/pr route. */
export interface PrRefPayload {
  owner: string;
  repo: string;
  number: number;
}

/** Where a PR-selector candidate came from. */
export type PrSource = "open" | "session" | "search";

/** One entry of GET /api/prs/recent: a saved session or an open PR of the cwd repo. */
export interface RecentPr extends PrRefPayload {
  title?: string;
  branch?: string;
  updatedAt?: string;
  source: Exclude<PrSource, "search">;
}

/** The GET /api/prs/recent response. */
export interface RecentPrsPayload {
  prs: RecentPr[];
}

/**
 * One PR-selector candidate: a recent (saved session / cwd-repo open PR) or a
 * `gh search prs` hit. `branch` is only known for recents — gh's search API
 * does not expose head branches, and fetching them per result would be an
 * N+1 of gh calls.
 */
export interface SearchResultPr extends PrRefPayload {
  title?: string;
  branch?: string;
  updatedAt?: string;
  author?: string;
  isDraft?: boolean;
  source: PrSource;
}

/**
 * The GET /api/prs/search response. `remoteError` is set when the gh search
 * failed and `prs` degraded to recents only — partial results, never a 500.
 */
export interface SearchPrsPayload {
  prs: SearchResultPr[];
  remoteError?: string;
}

/** The GET /api/boot response: the PR the server pre-opened at launch, if any. */
export interface BootPayload {
  initialPr: PrRefPayload | null;
}

/** The POST /api/pr/open response: the canonical ref plus its session. */
export interface OpenPrResult {
  ref: PrRefPayload;
  session: SessionPayload;
}
