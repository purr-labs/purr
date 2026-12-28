// What a change's writes check and prepare whichever provider makes them: an edit made from text
// that changed since, a verdict the viewer may not give, a comment's anchor and input, and the one
// path a mark or a check is written through. Nothing here writes to a host.

import {
  commentModes,
  SINGLE_WHILE_PENDING_REFUSAL,
  type CommentMode,
  type MarkBatchRequest,
  type MarkBatchResponse,
  type MarkSingleRequest,
  type MovedWrite,
  type ReviewedBulkResult,
  type ReviewedResult,
  type ReviewPayload,
  type SubmitEvent,
  type WriteReceipt,
} from "@purr/api-types";
import { HEAD_SCOPE, prCommitOf } from "@purr/scope";
import { commentModeOf } from "./changeRoutes.ts";
import type { ChangeServices } from "./changeServices.ts";
import * as marks from "./marks.ts";
import type * as outbox from "./outbox.ts";
import {
  ReviewAlreadyPendingError,
  type ChangeOperations,
  type CommentKind,
} from "./providers/operations.ts";
import * as review from "./review.ts";
import type { Session } from "./review.ts";
import { applyReviewWrite, prefetchWriteDiffs, type ReviewWrite } from "./reviewWrites.ts";
import { BadRequest } from "./scope.ts";
import type { asReviewCommentBody } from "./writeBodies.ts";

/** A review write's answer: the review read after it, and what it committed. */
export type ReviewWriteAnswer = ReviewPayload & { receipt: WriteReceipt };

/** What every review write's answer reports of the mark write it ran. */
const markWriteFields = (response: MarkBatchResponse) => ({
  snapshotId: response.snapshotId,
  summary: response.summary,
  views: response.views,
  transactionId: response.transactionId,
  blocked: response.blocked,
  removedLines: response.removedLines,
  restoredLines: response.restoredLines,
  movedLines: response.movedLines,
  committed: response.committed,
  at: response.at,
  epoch: response.epoch,
  undoTop: response.undoTop,
  ...(response.before ? { before: response.before } : {}),
  identities: response.identities,
  mode: response.mode,
});

/**
 * `POST reviewed`'s answer from its mark write's response. A Viewed push to check on is reported
 * only where the provider has reviewed-file marks (`viewedSync`).
 */
export const reviewedAnswer = (
  response: MarkBatchResponse,
  path: string,
  viewedSync: boolean,
): ReviewedResult => {
  const file = response.files[0];
  return {
    ...markWriteFields(response),
    path: file?.path ?? path,
    reviewed: file?.reviewed ?? false,
    headChanged: viewedSync && (file?.headChanged ?? false),
  };
};

/** `POST reviewed/bulk`'s answer from its mark write's response, as `reviewedAnswer`. */
export const reviewedBulkAnswer = (
  response: MarkBatchResponse,
  viewedSync: boolean,
): ReviewedBulkResult => ({
  ...markWriteFields(response),
  syncPaths: viewedSync ? response.files.filter((f) => f.headChanged).map((f) => f.path) : [],
});

/** Thrown when PATCH review/description detects that the description changed on GitHub; mapped to HTTP 409. */
export class DescriptionConflictError extends Error {
  readonly current: string;
  readonly code = "description-changed";
  readonly stamp?: { epoch: number; revision: number };
  constructor(current: string, stamp?: { epoch: number; revision: number }) {
    super("description changed");
    this.name = "DescriptionConflictError";
    this.current = current;
    this.stamp = stamp;
  }
}

export const normalizeLineEndings = (s: string): string => s.replace(/\r\n/g, "\n");

/** A comment or review-body edit made from a body that has changed since (409 `comment-changed`). */
export class CommentConflictError extends Error {
  readonly current: string;
  readonly code = "comment-changed";
  constructor(current: string) {
    super("This comment changed since it was loaded");
    this.name = "CommentConflictError";
    this.current = current;
  }
}

/**
 * Refuses an edit of comment `id` made from `base` when its body is no longer `base`.
 * Best-effort: an edit landing between this read and the write is still overwritten, as on
 * GitHub's own page (no provider offers a conditional comment write).
 */
export const refuseStaleComment = async (
  change: Pick<ChangeOperations, "commentBody">,
  kind: CommentKind,
  id: string,
  base: string | undefined,
): Promise<void> => {
  if (base === undefined) return;
  const current = await change.commentBody(kind, id);
  if (normalizeLineEndings(current) !== normalizeLineEndings(base)) {
    throw new CommentConflictError(current);
  }
};

export const sameLogin = (a: string | null | undefined, b: string | null | undefined): boolean =>
  a != null && b != null && a.toLowerCase() === b.toLowerCase();

/**
 * Why the given review event is unavailable, or null when allowed. GitHub answers
 * self-approval / self-request-changes with HTTP 422, so the API rejects it upfront
 * with a clear explanation before any pending review is created or submitted.
 *
 * This MUST stay the same rule as the client's eventBlockedReason (web/src/lib/selfReview.ts).
 * An unknown viewer leaves all events enabled. A bot author is never the viewer.
 */
export const eventBlockedReason = (
  viewerLogin: string | null | undefined,
  authorLogin: string | undefined,
  event: SubmitEvent,
  authorIsBot?: boolean,
): string | null => {
  if (event === "COMMENT") return null;
  if (authorIsBot) return null;
  if (!viewerLogin || !authorLogin) return null;
  if (sameLogin(viewerLogin, authorLogin)) {
    return `GitHub does not allow ${
      event === "APPROVE" ? "approving" : "requesting changes on"
    } your own pull request. Leave a comment review instead.`;
  }
  return null;
};

/**
 * The PR commit a commit-anchored comment is posted at: `raw` (an oid or
 * `<oid>^`) resolved to an oid by `prCommitOf` — the same rule the client's
 * composer asks before offering it — against the PR's commits with git's own
 * parents; null when that is the head itself (an ordinary comment). The PR's
 * base is not a PR commit: GitHub anchors comments at the PR's own commits.
 */
export const resolveAnchorCommit = async (
  session: Session,
  raw: string,
): Promise<string | null> => {
  const oid = prCommitOf(await review.commitShapes(session), raw);
  if (oid === null) throw new BadRequest("commit must be one of this pull request's own commits");
  return oid === session.head ? null : oid;
};

/**
 * A review comment request as its provider writes it and an outbox keeps it: its anchor (a
 * multi-line thread's start side defaulting to its end side), its body and its mode. A single
 * comment carries the commit it is made at (`anchorCommit`, else `head`); a LINE comment its
 * anchor commit when it has one.
 */
const commentInputOf = (
  comment: ReturnType<typeof asReviewCommentBody>,
  mode: "single" | "review",
  anchorCommit: string | null,
  head: string,
): outbox.OutboxCommentInput => {
  const commitId = mode === "single" ? { commitId: anchorCommit ?? head } : {};
  return comment.subjectType === "FILE"
    ? { path: comment.path, subjectType: "FILE", body: comment.body, mode, ...commitId }
    : {
        path: comment.path,
        subjectType: "LINE",
        line: comment.line,
        side: comment.side ?? "RIGHT",
        ...(comment.startLine === undefined
          ? {}
          : {
              startLine: comment.startLine,
              startSide: comment.startSide ?? comment.side ?? "RIGHT",
            }),
        body: comment.body,
        mode,
        ...commitId,
        ...(anchorCommit === null ? {} : { anchorCommit }),
      };
};

/**
 * Review comment request `comment` as either provider writes it, read against `session` as it
 * stands: its mode, the earlier commit of the change its line is anchored at (content head no
 * longer has, src/commitAnchor.ts; null at head) and its input (`commentInputOf`).
 */
export const preparedComment = async (
  session: Session,
  comment: ReturnType<typeof asReviewCommentBody>,
): Promise<{
  mode: CommentMode;
  anchorCommit: string | null;
  input: outbox.OutboxCommentInput;
}> => {
  const mode = commentModeOf(comment);
  const anchorCommit =
    comment.subjectType === "LINE" && comment.commit !== undefined
      ? await resolveAnchorCommit(session, comment.commit)
      : null;
  return {
    mode,
    anchorCommit,
    input: commentInputOf(comment, mode, anchorCommit, session.pr.head),
  };
};

/**
 * Refuses joining a pending review at an earlier commit with `input` where the shared rule
 * (`commentModes`) does: the one way in takes a single line.
 */
export const requireJoinableAtCommit = (input: outbox.OutboxCommentInput): void => {
  const refusal = commentModes({
    atCommit: true,
    range: input.subjectType === "LINE" && input.startLine !== undefined,
    pendingReview: true,
  }).review;
  if (refusal !== null) throw new BadRequest(refusal);
};

/**
 * Posts a single comment through `post`, a provider's refusal while the viewer has a pending
 * review answered in the shared rule's words (the client withholds the button first).
 */
export const postSingleComment = async (post: () => Promise<unknown>): Promise<void> => {
  try {
    await post();
  } catch (error) {
    if (error instanceof ReviewAlreadyPendingError) {
      throw new BadRequest(SINGLE_WHILE_PENDING_REFUSAL);
    }
    throw error;
  }
};

/**
 * One review write through the single write path. The prefetch warms what the write reads;
 * applyReviewWrite runs one write of the change at a time and does its own staleness check once
 * it holds its turn, after `first`. The state is the one every session of the change shares, so
 * a write a Refresh overtook is in the session it swapped in.
 */
export const prefetchedReviewWrite = async (
  session: Session,
  write: ReviewWrite,
  first?: () => Promise<unknown>,
) => {
  await marks.prepareUntilStable(session, () => prefetchWriteDiffs(session, write));
  return applyReviewWrite(session, write, first);
};

/** The moves a request names, as its review write reads them. */
export const movedOf = (
  writes: MovedWrite[] | undefined,
  movedNow: ChangeServices["movedNow"],
): Pick<ReviewWrite, "moved"> =>
  writes
    ? {
        moved: {
          writes,
          now: async (session) => (await movedNow(session)).moves,
        },
      }
    : {};

/** A mark-batch request as the review write it asks for. */
export const reviewWriteOfBatch = (
  batch: MarkBatchRequest,
  movedNow: ChangeServices["movedNow"],
): ReviewWrite => ({
  scope: batch.scope ?? HEAD_SCOPE,
  expectedBase: batch.expectedBase,
  expectedHead: batch.expectedHead,
  changes: batch.changes ?? [],
  ...(batch.files ? { files: batch.files } : {}),
  ...(batch.names ? { names: batch.names } : {}),
  ...(batch.items ? { items: batch.items } : {}),
  ...movedOf(batch.moved, movedNow),
  ...(batch.withRemovals ? { withRemovals: true } : {}),
  mode: batch.mode,
});

/** A single-mark request as the batch it is. */
export const batchOfMark = (single: MarkSingleRequest): MarkBatchRequest => ({
  expectedBase: single.expectedBase,
  expectedHead: single.expectedHead,
  scope: single.scope,
  changes: [
    { path: single.path, side: single.side, start: single.start, end: single.end, on: single.on },
  ],
  mode: single.mode,
});
