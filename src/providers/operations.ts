// The operations purr's review workflow performs on one change under review, named by what
// the workflow does with them and typed in purr's own shapes. Each provider has an adapter
// that reads and writes its own provider and normalizes inside itself, so no provider's wire
// shape crosses these types.
//
// Adapter contract (see `ProviderCapabilities`): an adapter sends no data for a capability its
// column declares false. Here that means no `draft` on a change without `draftState`,
// no reactions without `reactions`, and no pending comments without `batchedReview`.

import type { PolledChecks } from "../poller/types.ts";
import type {
  ArtifactActor,
  ArtifactFormat,
  AssigneePayload,
  ChecksRollupPayload,
  ConversationCommentPayload,
  EnableAutoMergeResultPayload,
  FileStatus,
  MergeBoxPayload,
  MergeErrorCode,
  MergeLayerOutcome,
  MergeMethod,
  MentionableUser,
  PrGithubState,
  PrLifecyclePayload,
  ProviderCapabilities,
  PendingReviewPayload,
  ReactionContent,
  ReviewStatePayload,
  SubmitEvent,
  TimelineEventPayload,
  ReviewThreadPayload,
  Side,
  UpdateBranchMethod,
} from "@purr/api-types";
import type { MergeOpSubmitted } from "../mergeOps.ts";
import type { AnnotationsFetchedPage } from "../annotations.ts";
import type { PrStatus } from "../poller/types.ts";
import type { PullRequestRange } from "../git.ts";

/** One check reported on a commit: a check run or a commit status, flattened. */
export interface CommitCheck {
  /**
   * A commit status (named by `context`, with a `state` set once) or a check run (named by
   * `name`, with a `status` and, once completed, a `conclusion`).
   */
  kind: "status" | "run";
  name?: string;
  /** A check run's workflow, flat, as the provider's adapter reports it. */
  workflowName?: string | null;
  context?: string;
  state?: string;
  conclusion?: string;
  status?: string;
  [key: string]: unknown;
}

/** Where paging a change's per-commit checks resumes. */
export interface CommitChecksCursor {
  commitsEndCursor: string | null;
  pendingContexts: { oid: string; commitId: string; endCursor: string }[];
}

/** The first page of a change's per-commit checks. */
export interface CommitChecksFirstPage {
  checks: Map<string, CommitCheck[] | null>;
  /** Present when either the commits or any commit's checks have another page. */
  cursor: CommitChecksCursor | null;
}

/** The viewer's Viewed flag on each file of a change, by path. */
export type ViewedFileStates = Record<string, string>;

/** A page of older reviews' commits, paging back from the newest. */
export interface OlderReviewCommitsPage {
  /** Every review's commit oid on this page (deduplicated), same filter as `reviewCommits`. */
  commits: string[];
  /** The next `before` cursor to page further back, or `null` when this page reached the start. */
  before: string | null;
}

/** The viewer's own newest review on a change. */
export interface LastOwnReview {
  /** The commit the review was submitted against. */
  oid: string;
  submittedAt: string;
  state: string;
  /** The author's login, only when another of the user's logins wrote it (not the viewer). */
  by?: string;
}

/** A change's base moving under it: its base branch force-pushed, or the change retargeted. */
export type BaseChange =
  | { kind: "force-push"; at: string; before: string | null }
  | { kind: "retarget"; at: string; previousRefName: string };

/** Which kind of text a comment edit is of: each kind is its own store at some providers. */
export type CommentKind = "conversation" | "review-comment" | "review";

/**
 * A change's review history as the viewer reads it: who the viewer is, their own newest
 * review, every review's commit, and how the base moved.
 */
export interface ReviewHistory {
  login: string;
  review: LastOwnReview | null;
  /** Every submitted review's commit, any author: the candidates for a "since" range. */
  reviewCommits: string[];
  /**
   * The cursor to page older reviews with, or `null` when this page already reached the
   * start, so a "since" oid that still misses is unresolvable. An answer without paging
   * information reads as `null` too: there is nothing to page with.
   */
  reviewCommitsBefore: string | null;
  /** The change's base-change events, oldest first. */
  baseChanges: BaseChange[];
  /** The base branch's current tip, or null when the provider didn't say. */
  baseTip: string | null;
}

/** An unmerged layer of the change's stack, as a merge of the stack reads it. */
export interface MergeStackLayer {
  readonly number: number;
  readonly changeId: string;
  readonly headOid: string;
  readonly headName: string;
  readonly baseName: string;
  /** Fetch depth needed to include both sides of the comparison and their common base. */
  readonly historyDepth: number;
}

export interface StackRebaseInput {
  layers: readonly MergeStackLayer[];
  cacheDir?: string;
  /** Re-check the gate after preparation, before publishing any ref. */
  beforePush: () => Promise<void>;
  /** Refuse a removed identity even when its pinned lease has not expired. */
  requireLiveWriter: () => void;
}

/**
 * One read of the change's merge gate: the facts every merge write checks, and the box the
 * merge read shows, derived from them.
 */
export interface MergeGateRead {
  /** The box for `checks` (the poller's), with purr's merging switched off when `mergeDisabled`. */
  boxFor(checks: PolledChecks, options: { mergeDisabled: boolean }): MergeBoxPayload;
  /**
   * Reads how far behind its base each unmerged stack layer is, when the box may offer a stack
   * rebase (`mergeDisabled` as `boxFor` takes it); boxes derived after it show the offer.
   */
  readStackBehind(options: { mergeDisabled: boolean }): Promise<void>;
  /** The change's id as this read found it; null when it found none. */
  readonly changeId: string | null;
  /** The change's head branch, as `branchHead` and `deleteBranch` take it; null when gone. */
  readonly headBranch: string | null;
  /** The branch a merge lands on (a stack's trunk for a stacked change), where the provider names one. */
  readonly target: string | null;
  /** That branch and whether it has a merge queue; null when the repository was not read. */
  readonly queue: { readonly branch: string; readonly exists: boolean } | null;
  /** The stack's unmerged layers, lowest first; empty for a change in no stack. */
  readonly stackLayers: readonly MergeStackLayer[];
}

/** A merge as asked for: through the target's queue, or directly with a method. */
export type MergeRequest =
  | {
      action: "direct_merge";
      method: MergeMethod;
      sha: string;
      bypass: boolean;
      commitTitle?: string;
      commitMessage?: string;
    }
  | { action: "merge_queue"; sha: string };

type WithoutDetectedAt<T> = T extends unknown ? Omit<T, "detectedAt"> : never;

/** What the provider's answer to a merge means for purr's record of it. */
export type MergeSubmission = WithoutDetectedAt<MergeOpSubmitted>;

/** A merge's result as the provider answers it, by the id its submission named. */
export type MergeResultAnswer =
  /**
   * The provider has no merge by that id (or does not show it to this reader); `gone`: the
   * change itself is not found, whoever reads.
   */
  | { kind: "not_found"; gone?: true }
  /** The provider answered, but not with a merge's state: nothing learned. */
  | { kind: "unrecognized" }
  | {
      kind: "status";
      status: "pending" | "merged" | "enqueued" | "failed";
      message?: string;
      sha?: string;
      /** A failed merge's reason, as purr names it. */
      code?: MergeErrorCode;
    };

/** Where a change stands. */
export type ChangeState = "open" | "closed" | "merged";

/** A person or app the provider names: who opened, merged or is assigned to a change. */
export interface ChangeActor {
  readonly login: string;
  /** Whether the provider says this is an app rather than a person. Absent while unknown. */
  readonly isBot?: boolean;
  /** The actor's profile as the provider gave it, never built from the login. */
  readonly url?: string;
}

/** One commit of a change. */
export interface ChangeCommit {
  readonly oid: string;
}

/**
 * What the host's own review rules conclude, where it has any (a rule requiring an approval,
 * say): null where it has none or reaches no conclusion.
 */
export type HostReviewDecision = "approved" | "changes-requested" | "review-required" | null;

/** A change's reviewers and review verdict, with the host's own decision beside purr's. */
export type ChangeReview = Omit<ReviewStatePayload, "githubDecision"> & {
  hostDecision: HostReviewDecision;
};

/** The review state of a change nobody has reviewed or been asked to review. */
export const noReviews = (): ChangeReview => ({
  decision: "none",
  reviewRequired: false,
  approvedBy: [],
  changesRequestedBy: [],
  commentedBy: [],
  dismissed: [],
  awaiting: [],
  latest: null,
  reviewers: [],
  hostDecision: null,
});

/**
 * A change under review as the review workflow reads it: the facts a review is built on and
 * the answers the session shows, each in purr's own shape. A provider adapter builds it from
 * its own answer; nothing downstream reads the provider's answer.
 */
export interface Change {
  /** The provider's id for the change: opaque to purr, stable while the change exists. */
  id: string;
  number: number;
  title: string;
  body: string;
  /**
   * Where the change opens outside purr: its page on the provider's site, or null when the
   * provider has no such page. Null is an answer, not an unknown: nothing links out, and no
   * link is built in its place.
   */
  url: string | null;
  /** Who opened it; null when the provider no longer knows them (a deleted account). */
  author: ChangeActor | null;
  state: ChangeState;
  /** The branch the change merges into. */
  baseBranch: string;
  /** The base branch's tip as the provider last saw it, for a merged change while it was open, when it says. */
  baseTip?: string | null;
  /** The branch the change is built on. */
  headBranch: string;
  /** The head commit: what the diff is read at. */
  head: string;
  /** The change's commits known so far, oldest first. */
  commits: ChangeCommit[];
  /** How many commits the change has, when the provider says (it may hold more than `commits`). */
  totalCommits?: number;
  /** The provider's opaque continuation for the commits past `commits`; absent when none. */
  commitsCursor?: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** When the provider last saw the change move. */
  updatedAt: string;
  /** Whether the change is marked draft. Present only where the provider declares `draftState`. */
  draft?: boolean;
  /** Whether the viewer may edit the change (its description). Absent where the provider did not say. */
  viewerCanUpdate?: boolean;
  /** Its CI checks at head. */
  checks: ChecksRollupPayload;
  /** Its reviewers and review verdict. */
  review: ChangeReview;
  /** Whether and how it was merged or closed. */
  lifecycle: PrLifecyclePayload;
  assignees: AssigneePayload[];
  /** Whether the repository is private, when the provider says. */
  isPrivate?: boolean;
}

/** Where a new comment sits: a whole file, or a line (or range of lines) on one side of the diff. */
export type CommentAnchor =
  | { readonly subjectType: "FILE"; readonly path: string }
  | {
      readonly subjectType: "LINE";
      readonly path: string;
      /** The last line of the range, numbered in `side`'s file. */
      readonly line: number;
      readonly side: Side;
      /** The first line of a multi-line range. */
      readonly startLine?: number;
      readonly startSide?: Side;
    };

/** A new comment on the diff. */
export type NewComment = CommentAnchor & { readonly body: string };

/** A new comment on a line (or range of lines) of the diff. */
export type NewLineComment = Extract<NewComment, { subjectType: "LINE" }>;

/** The change's head and base branch, as `diffBase` reads them. */
export type DiffEnds = Pick<Change, "baseBranch" | "baseTip" | "head">;

/**
 * A comment on a line the change's diff does not show, refused by the provider: every adapter
 * refuses it with this error, its message the provider's own explanation.
 */
export class LineOutsideDiffError extends Error {
  readonly side: Side;
  readonly line: number;

  constructor(anchor: { side: Side; line: number }, message: string) {
    super(message);
    this.name = "LineOutsideDiffError";
    this.side = anchor.side;
    this.line = anchor.line;
  }
}

/** A reply named a thread that is not on the change the operations are bound to. */
export class ThreadNotOnChangeError extends Error {
  readonly threadId: string;

  constructor(threadId: string) {
    super("That thread is not on this change, so the reply was not posted.");
    this.name = "ThreadNotOnChangeError";
    this.threadId = threadId;
  }
}

/**
 * The change's address now names another change than the one bound (its number was reused, or
 * the repository moved): a read there would answer for the other change, so it is refused.
 */
export class ChangeReplacedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangeReplacedError";
  }
}

/**
 * A merge read or write failed (a refusal, a merge gate that could not be read, the provider
 * out of reach), named by the provider's adapter: `code` is what it means for purr, `message`
 * the provider's words.
 */
export class MergeWriteRefusedError extends Error {
  readonly failedAt?: number;
  readonly code: MergeErrorCode;
  /** The provider's HTTP status for it, where it answered one. */
  readonly httpStatus: number | undefined;
  /** `cause`: the provider's own error, when there is one, answered over HTTP as it is. */
  constructor(
    code: MergeErrorCode,
    message: string,
    options?: { cause?: unknown; httpStatus?: number; failedAt?: number },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "MergeWriteRefusedError";
    this.code = code;
    this.httpStatus = options?.httpStatus;
    this.failedAt = options?.failedAt;
  }
}

/** What a failed merge read or write means for the merge workflow: its code and words. */
export const mergeFailureOf = (error: unknown): { code: MergeErrorCode; message: string } =>
  error instanceof MergeWriteRefusedError
    ? { code: error.code, message: error.message }
    : {
        code: "unknown",
        message: (error instanceof Error ? error.message : String(error)) || "the merge failed",
      };

/**
 * A review could not be started, or a single comment published, because the viewer already
 * has a pending review on the change (one started elsewhere since it was last read).
 */
export class ReviewAlreadyPendingError extends Error {
  /** `refusal`: the provider's own error, when there is one, answered over HTTP as it is. */
  constructor(message: string, refusal?: unknown) {
    super(message, refusal === undefined ? undefined : { cause: refusal });
    this.name = "ReviewAlreadyPendingError";
  }
}

/**
 * A comment the provider placed on another line than the one asked for, so the adapter took
 * it back (`withdrawn`), or could not (then it is still in the viewer's pending review).
 */
export class CommentMisplacedError extends Error {
  readonly withdrawn: boolean;

  constructor(message: string, withdrawn: boolean) {
    super(message);
    this.name = "CommentMisplacedError";
    this.withdrawn = withdrawn;
  }
}

/**
 * A review submitted with nothing in it (no overall comment, no comments), refused by the
 * provider: its message is the provider's own explanation.
 */
export class EmptyReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmptyReviewError";
  }
}

/**
 * A declared operation the change's present state does not allow (a new version of a change
 * already merged, a second new version), refused with nothing written: its message is the
 * provider's own explanation.
 */
export class OperationRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperationRefusedError";
  }
}

/**
 * A review's overall comment the provider will not set (some reviews cannot take one once
 * started without it). The comment is still sent on submit.
 */
export class ReviewBodyRefusedError extends Error {
  /** `refusal`: the provider's own error, when there is one, answered over HTTP as it is. */
  constructor(message: string, refusal?: unknown) {
    super(message, refusal === undefined ? undefined : { cause: refusal });
    this.name = "ReviewBodyRefusedError";
  }
}

/**
 * What a request answers for `error`: a provider's own refusal behind a neutral one, so the
 * HTTP answer stays the provider's (its status and wording); any other error as it is.
 */
export const answeredError = (error: unknown): unknown =>
  (error instanceof ReviewAlreadyPendingError ||
    error instanceof ReviewBodyRefusedError ||
    error instanceof MergeWriteRefusedError) &&
  error.cause !== undefined
    ? error.cause
    : error;

/** `change` with no page of commits left to read. */
export const withoutCursor = ({ commitsCursor: _read, ...change }: Change): Change => change;

/** One artifact as the provider returned it for a selection: the version's content included. */
export interface ProviderArtifact {
  readonly id: string;
  readonly number: number | null;
  readonly format: ArtifactFormat;
  readonly name: string;
  readonly body: string;
  /**
   * Set when the artifact store kept this version without its body (one over
   * `MAX_ARTIFACT_BODY_BYTES`, never served): `body` is then "", and these are the body's UTF-8
   * size and SHA-256 hex. Read through `artifactBodyBytes` / `artifactBodyHash`.
   */
  readonly omittedBody?: { readonly bytes: number; readonly hash: string };
  readonly commitOid: string | null;
  readonly creator: ArtifactActor | null;
  readonly updatedBy: ArtifactActor | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly webUrl: string | null;
}

/** One version from an artifact's history, newest first. */
export interface ProviderArtifactVersion {
  readonly version: number;
  readonly name: string;
  readonly body: string;
  readonly commitOid: string | null;
  readonly createdAt: string | null;
  readonly author: ArtifactActor | null;
}

/** Which version of each artifact to read: the one for a commit, or each one's newest. */
export type ArtifactSelection = { readonly commit: string } | "all";

export type ArtifactsPageResult =
  | {
      kind: "page";
      items: readonly ProviderArtifact[];
      hasNext: boolean;
      validator: string | null;
    }
  | { kind: "not-modified" };

/** What a change of a stack does to one file. */
export interface StackedFile {
  readonly path: string;
  /** Its name before, the same unless the change renames or copies it. */
  readonly oldPath: string;
  readonly status: FileStatus;
  readonly additions: number;
  readonly deletions: number;
  /** Its hunks as a diff has them; null when the provider gives none: a binary or a long one. */
  readonly patch: string | null;
}

/** Another change of the stack one is in, as its reader needs it: what it says and does. */
export interface StackedChange {
  readonly title: string;
  readonly author: string | null;
  readonly state: PrGithubState;
  readonly isDraft: boolean;
  readonly description: string;
  readonly files: readonly StackedFile[];
  /** Whether it changes more files than were read. */
  readonly hasMoreFiles: boolean;
}

/** The review workflow's operations on one change, bound to it by the adapter's factory. */
export interface ChangeOperations {
  /** The provider's column: which capabilities the answers below may carry data for. */
  readonly capabilities: ProviderCapabilities;
  /** Reads the change's facts. */
  open(): Promise<Change>;
  /**
   * The commit the change's diff starts from (the merge base of `head` and `baseTip`, or
   * `baseBranch` when the tip is not known), or
   * null when the provider cannot say; the caller then falls back to the first commit's parent.
   */
  diffBase(ends: DiffEnds): Promise<string | null>;
  /** Every review thread on the diff, oldest first. */
  threads(): Promise<ReviewThreadPayload[]>;
  /** The change's top-level conversation comments, oldest first. */
  conversation(): Promise<ConversationCommentPayload[]>;
  /**
   * Publishes one comment at once, anchored in the diff at commit `at` (the head the diff was
   * shown at, or an earlier commit of the change). Answers the new comment's id. A provider
   * that publishes nothing while the viewer has a pending review refuses with
   * `ReviewAlreadyPendingError`.
   */
  postComment(at: string, comment: NewComment): Promise<string>;
  /** Replies to a thread of this change; refuses one that is not (`ThreadNotOnChangeError`). */
  reply(threadId: string, body: string): Promise<void>;
  /** Adds a top-level conversation comment. */
  postConversationComment(body: string): Promise<void>;
  /** Edits a review comment (pending or published) to `body`. */
  editComment(commentId: string, body: string): Promise<void>;
  /** Deletes a review comment (pending or published). */
  deleteComment(commentId: string): Promise<void>;
  /** Marks a thread resolved. */
  resolveThread(threadId: string): Promise<void>;
  /** Marks a resolved thread open again. */
  unresolveThread(threadId: string): Promise<void>;
  /**
   * Adds (`on`) or removes the viewer's `content` reaction on a review or conversation
   * comment. Refused where the column has no `reactions`.
   */
  react(commentId: string, content: ReactionContent, on: boolean): Promise<void>;
  /** The current body of a comment of `kind`, by id. */
  commentBody(kind: CommentKind, id: string): Promise<string>;
  /** Edits a conversation comment to `body`. */
  editConversationComment(commentId: string, body: string): Promise<void>;
  /** Deletes a conversation comment. */
  deleteConversationComment(commentId: string): Promise<void>;
  /** The change's description, as it stands now. */
  description(): Promise<string>;
  /** Replaces the change's description with `body`. */
  setDescription(body: string): Promise<void>;
  /** Marks the change draft (`true`) or ready for review (`false`). Refused without `draftEdits`. */
  setDraft(draft: boolean): Promise<void>;
  /** Closes the change (`true`) or reopens it (`false`). Refused without `closeReopen`. */
  setClosed(closed: boolean): Promise<void>;
  /** The change's conversation events (submitted reviews and the like), oldest first. */
  timeline(): Promise<TimelineEventPayload[]>;
  /**
   * The viewer's unsubmitted review here, or null. Always null where the column has no
   * `batchedReview`: such a provider has no pending reviews to read.
   */
  pendingReview(): Promise<PendingReviewPayload | null>;
  /**
   * Starts the viewer's pending review with overall comment `body` and `comments`, in one write:
   * a comment the provider refuses (`LineOutsideDiffError`) leaves no review behind. Answers
   * the review's id. Refused with `ReviewAlreadyPendingError` when the viewer has one already,
   * and without `batchedReview`.
   */
  startReview(start: { body?: string; comments?: readonly NewLineComment[] }): Promise<string>;
  /**
   * Starts the viewer's pending review with `comment` anchored at commit `at`, an earlier
   * commit of the change. Refused as `startReview` is.
   */
  startReviewAt(at: string, comment: NewLineComment): Promise<string>;
  /** Adds `comment` (anchored at head) to pending review `reviewId`. Refused without `batchedReview`. */
  addToReview(reviewId: string, comment: NewComment): Promise<void>;
  /**
   * Adds `comment`, on one line, anchored at commit `at` (an earlier commit of the change), to
   * pending review `reviewId`. A comment the provider places elsewhere is refused with
   * `CommentMisplacedError`. Refused without `batchedReview`.
   */
  addToReviewAt(reviewId: string, at: string, comment: NewLineComment): Promise<void>;
  /**
   * Sets review `reviewId`'s overall comment: the viewer's pending review, or one they
   * submitted. A provider that will not set it refuses with `ReviewBodyRefusedError`.
   */
  setReviewBody(reviewId: string, body: string): Promise<void>;
  /**
   * Submits pending review `reviewId` with `event`'s verdict and overall comment `body` (none
   * when absent): its comments are
   * published. Refused without `batchedReview`; an empty review is refused with
   * `EmptyReviewError`. Answers the verdict and, where the provider has one, the review's page.
   */
  submitReview(
    reviewId: string,
    event: SubmitEvent,
    body?: string,
  ): Promise<{ state: string; url?: string }>;
  /** Discards pending review `reviewId` and its comments. Refused without `batchedReview`. */
  discardReview(reviewId: string): Promise<void>;
  /** Asks `login` to review the change (again, when they have already). */
  requestReview(login: string): Promise<void>;
  /** Withdraws the request for `login`'s review; a review they submitted stays. */
  withdrawReviewRequest(login: string): Promise<void>;
  /** Assigns `login` to the change. */
  assign(login: string): Promise<void>;
  /** Unassigns `login` from the change. */
  unassign(login: string): Promise<void>;
  /** People who can be mentioned on the change whose login or name matches `query`. */
  mentionable(query: string): Promise<MentionableUser[]>;
  /**
   * The viewer's last submitted review of the change (or the last by one of `others`, the
   * viewer's other logins), with the commits every review was submitted at, newest page first.
   */
  lastReview(others: readonly string[]): Promise<ReviewHistory>;
  /** The review commits on the page before cursor `before`, and the cursor past them. */
  olderReviewCommits(before: string): Promise<OlderReviewCommitsPage>;
  /**
   * The change's status as the poller tracks it: head, checks, review state, lifecycle and the
   * rest, read fresh. A change bound to an id is checked to still be that change.
   */
  status(): Promise<PrStatus>;
  /** The viewer's Viewed flag on each of the change's files. Refused without `reviewedFiles`. */
  viewedFiles(): Promise<ViewedFileStates>;
  /** Sets (or clears) the viewer's Viewed flag on `path`. Refused without `reviewedFiles`. */
  markViewed(path: string, viewed: boolean): Promise<void>;
  /**
   * One page of the change's artifacts with bodies; `validator` revalidates a page read before.
   * Refused without `artifacts`.
   */
  artifactsPage(
    selection: ArtifactSelection,
    page: number,
    validator: string | null,
  ): Promise<ArtifactsPageResult>;
  /** One page of an artifact's versions, newest first. Refused without `artifacts`. */
  artifactHistoryPage(
    artifactNumber: number,
    page: number,
  ): Promise<{ versions: readonly ProviderArtifactVersion[]; hasNext: boolean }>;
  /**
   * Reads the change's merge gate. `base` is the base branch purr last knew, for a provider
   * that reads its queue by name. A change bound to an id is checked to still be that change.
   */
  mergeGate(base: string): Promise<MergeGateRead>;
  /** Where the change lives now, read by its id (a moved repository); later calls go there. */
  relocate(): Promise<{ repo: string; number: number }>;
  /**
   * Asks the provider to merge the change. A merge sent without an answer (a timeout, the
   * network) is indeterminate; a refusal the provider names is thrown.
   */
  merge(request: MergeRequest, options: { timeoutMs: number }): Promise<MergeSubmission>;
  /** The result of the merge whose submission named `id`. */
  mergeResult(id: string, options: { timeoutMs: number }): Promise<MergeResultAnswer>;
  /** Each change of a stack merge's set (by change id): its number and where it stands. */
  mergeSetLayers(changeIds: string[], options: { timeoutMs: number }): Promise<MergeLayerOutcome[]>;
  /** The commit branch `branch` (as the gate names it) points at; null when it is gone. */
  branchHead(branch: string): Promise<string | null>;
  /** Deletes branch `branch` (as the gate names it). */
  deleteBranch(branch: string): Promise<void>;
  /**
   * Merges the change when its requirements pass, at head `expectedHeadOid`; `method` and the
   * commit text are omitted on a queued target. Refused without `autoMerge`.
   */
  enableAutoMerge(input: {
    expectedHeadOid: string;
    mergeMethod?: MergeMethod;
    commitHeadline?: string;
    commitBody?: string;
  }): Promise<EnableAutoMergeResultPayload["autoMerge"]>;
  /** Stops merging the change when ready. Refused without `autoMerge`. */
  disableAutoMerge(): Promise<void>;
  /** Takes the change out of its merge queue. Refused without `mergeQueue`. */
  dequeue(): Promise<void>;
  /** Brings the change's branch up to date with its base, from head `expectedHeadOid`. Refused without `updateFromBase`. */
  updateBranch(input: { expectedHeadOid: string; method: UpdateBranchMethod }): Promise<void>;
  /** Publish the stack together or refuse the entire update. Requires nativeStacks. */
  rebaseStack(input: StackRebaseInput): Promise<number[]>;
  /**
   * Reads change `number` of the stack this one is in; the caller knows that it is one of them.
   * Refused without `nativeStacks`. Asks for nothing more once `signal` aborts.
   */
  stackedChange(number: number, signal: AbortSignal): Promise<StackedChange>;
  /** The login acting on the change through this provider; null when it cannot tell now. */
  viewer(): Promise<string | null>;
  /** Each of the change's commits' checks, by oid; null for a commit the provider reports none on. */
  commitChecks(): Promise<Map<string, CommitCheck[] | null>>;
  /** The first page of `commitChecks`, with the cursor to read the rest from when there is more. */
  commitChecksFirstPage(): Promise<CommitChecksFirstPage>;
  /** `commitChecks`: `firstPage` completed from `cursor`. */
  moreCommitChecks(
    firstPage: ReadonlyMap<string, CommitCheck[] | null>,
    cursor: CommitChecksCursor,
  ): Promise<Map<string, CommitCheck[] | null>>;
  /**
   * The completed check runs at `commit` and the lines they annotate: the first page, with a
   * `drain` for the rest when there is more. Refused without `ciAnnotations`.
   */
  checkAnnotations(commit: string): Promise<AnnotationsFetchedPage>;
  /** Whether branch `branch` of the change's repository merges through a queue. Refused without `mergeQueue`. */
  queueExists(branch: string): Promise<boolean>;
}

/**
 * A local change's pending-review writes as a request makes them: each ONE operation of its
 * provider, kept in one transaction of the provider's state, so what the state reports committed
 * is the whole request. (GitHub's adapter composes the same requests from `ChangeOperations`.)
 * Refused without `batchedReview`.
 */
export interface LocalReviewWrites {
  /**
   * Adds `comment` to the viewer's pending review, starting the review with it when there is
   * none: anchored at head, or (one line) at `at`, an earlier commit of the change. Refused as
   * `startReview`, `addToReview` and their `…At` forms are.
   */
  addComment(comment: NewComment, at: string | null): Promise<void>;
  /**
   * Makes `body` the pending review's overall comment, starting the review with it when there
   * is none; an empty body starts nothing. Refused with `ReviewBodyRefusedError` as
   * `setReviewBody` is.
   */
  setPendingBody(body: string): Promise<void>;
  /**
   * Submits the viewer's pending review (an empty one started for it when there is none) with
   * `event`'s verdict and overall comment `body`. Refused as `submitReview` is.
   */
  submitPending(event: SubmitEvent, body?: string): Promise<{ state: string; url?: string }>;
  /** Discards the viewer's pending review, when there is one. */
  discardPending(): Promise<void>;
}

/**
 * What a declared operation made: the number of the change it published in this one's place
 * (`publishLocalChange`), after which the provider no longer serves this one.
 */
export interface DeclaredOutcome {
  readonly replacedBy?: number;
}

/**
 * The source of a change whose provider serves it with no identity: its operations, bound to the
 * change when it was opened, and its own fetch. Nothing reachable from it holds an account, a
 * lease, a token or a transport.
 */
export interface LocalSource {
  readonly provider: "local";
  readonly operations: ChangeOperations;
  /** Its pending-review writes, one provider operation per request. */
  readonly reviewWrites: LocalReviewWrites;
  /** Brings `change`'s commits into the clone at `dir` from the provider's own origin. */
  fetch(dir: string, change: Change): Promise<PullRequestRange>;
  /** Brings commit `oid` into the clone at `dir` from the provider's own origin: whether it is there now. */
  fetchCommit(dir: string, oid: string): Promise<boolean>;
  /**
   * Finishes or rolls back what a stopped process left half done in the provider's own state.
   * Runs on each acquisition of the change, before it is served or anyone is told of it.
   */
  recover?(): Promise<void>;
  /**
   * The operations the provider declares on the change, by name: each runs in the change's write
   * lane, with the request's JSON body, and answers what it made (`DeclaredOutcome`). Their names
   * are the registration's `declares`.
   */
  readonly declared?: Readonly<Record<string, (input: unknown) => Promise<DeclaredOutcome | void>>>;
  /** What the change's session payload carries for its provider, under `provider[<name>]`. */
  sessionFields?(): Promise<unknown>;
}
