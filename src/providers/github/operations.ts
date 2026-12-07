// GitHub's adapter for the review workflow's operations (`src/providers/operations.ts`): each
// operation calls the GitHub client and answers in purr's shapes. The client narrows what it
// parses by the column (`narrowProviderData`); the adapter keeps the rest of the contract,
// leaving out `draft` without `draftState` and pending comments without `batchedReview`.

import type {
  DiffLine,
  PrGithubState,
  ProviderCapabilities,
  ReviewStatePayload,
  Side,
} from "@purr/api-types";
import { hunkEndsAt } from "../../commitAnchor.ts";
import { computeChecksRollup } from "../../checks.ts";
import {
  isEmptyReviewError,
  isLineUnresolvedError,
  isOnePendingReviewError,
  lineOutsideDiffAmong,
  type DraftReviewThreadInput,
  type GhUser,
  type GitHub,
  type PullRequest,
} from "../../github.ts";
import { isMissingBodyQuirk } from "../../githubErrors.ts";
import { deriveLifecycle } from "../../reviewState.ts";
import { githubReviewState } from "./status.ts";
import { requireCapability } from "../capabilities.ts";
import { legacyKeyAsGivenOfSlug } from "./prKeys.ts";
import { narrowProviderData, narrowReviewThreads } from "../narrow.ts";
import type {
  Change,
  ChangeActor,
  ChangeOperations,
  ChangeReview,
  ChangeState,
  HostReviewDecision,
  NewLineComment,
} from "../operations.ts";
import {
  ChangeReplacedError,
  CommentMisplacedError,
  EmptyReviewError,
  LineOutsideDiffError,
  ReviewAlreadyPendingError,
  ReviewBodyRefusedError,
  ThreadNotOnChangeError,
} from "../operations.ts";

/** One GitHub pull request: its repo (`owner/name`), number and, once known, its node id. */
export interface GitHubChange {
  readonly repo: string;
  readonly number: number;
  readonly id?: string;
}

/** The client members the adapter calls. */
export type GitHubOperationsClient = Pick<
  GitHub,
  | "pullRequestLocated"
  | "mergeBaseFor"
  | "listReviewThreads"
  | "listConversationComments"
  | "createSingleComment"
  | "replyToThread"
  | "reviewThreadPullRequest"
  | "addConversationComment"
  | "updateReviewComment"
  | "deleteReviewComment"
  | "resolveReviewThread"
  | "unresolveReviewThread"
  | "addReaction"
  | "removeReaction"
  | "updateIssueComment"
  | "deleteIssueComment"
  | "getPullRequestBody"
  | "updatePullRequestBody"
  | "listTimeline"
  | "getPendingReview"
  | "updatePendingReviewBody"
  | "submitPendingReview"
  | "deletePendingReview"
  | "createPendingReview"
  | "createPendingReviewWithThread"
  | "createPendingReviewWithThreads"
  | "createPendingReviewAtCommit"
  | "addReviewThread"
  | "addReviewCommentAtCommit"
  | "requestReview"
  | "removeReviewRequest"
  | "addAssignee"
  | "removeAssignee"
  | "listMentionableUsers"
  | "viewerLastReview"
  | "olderReviewCommits"
  | "viewedStates"
  | "setViewed"
  | "pullRequestObservationFor"
>;

/**
 * Where a line of the change's diff at an earlier commit sits for GitHub's position-based
 * comment: its position in base...commit and the diff row there, or null when the diff does
 * not show it. Read from purr's own clone of the change.
 */
export type GitHubDiffPosition = (
  commit: string,
  path: string,
  side: Side,
  line: number,
) => Promise<{ position: number; row: DiffLine } | null>;

/** GitHub's "one pending review per pull request" refusal, as the review workflow names it. */
const pendingElsewhere = (error: unknown): never => {
  if (!isOnePendingReviewError(error)) throw error;
  throw new ReviewAlreadyPendingError(
    error instanceof Error ? error.message : String(error),
    error,
  );
};

const draftThread = ({
  path,
  line,
  side,
  startLine,
  startSide,
  body,
}: NewLineComment): DraftReviewThreadInput => ({
  path,
  line,
  side,
  ...(startLine === undefined ? {} : { startLine }),
  ...(startSide === undefined ? {} : { startSide }),
  body,
});

const STATES: Readonly<Record<PrGithubState, ChangeState>> = {
  OPEN: "open",
  CLOSED: "closed",
  MERGED: "merged",
};

const actorOf = (user: GhUser): ChangeActor => ({
  login: user.login,
  ...(user.is_bot === undefined ? {} : { isBot: user.is_bot }),
  ...(user.url === undefined ? {} : { url: user.url }),
});

const HOST_DECISIONS: Readonly<
  Record<NonNullable<ReviewStatePayload["githubDecision"]>, HostReviewDecision>
> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes-requested",
  REVIEW_REQUIRED: "review-required",
};

/** GitHub's review state, its `reviewDecision` read as the host's own decision. */
const changeReviewOf = ({ githubDecision, ...review }: ReviewStatePayload): ChangeReview => ({
  ...review,
  hostDecision: githubDecision === null ? null : HOST_DECISIONS[githubDecision],
});

/** A pull request as the review workflow reads it. */
export const changeOf = (pr: PullRequest, capabilities: ProviderCapabilities): Change => ({
  id: pr.id,
  number: pr.number,
  title: pr.title,
  body: pr.body,
  url: pr.url,
  author: pr.author ? actorOf(pr.author) : null,
  state: STATES[pr.state],
  baseBranch: pr.baseRefName,
  ...(pr.baseTip === undefined ? {} : { baseTip: pr.baseTip }),
  headBranch: pr.headRefName,
  head: pr.headRefOid,
  commits: pr.commits,
  ...(pr.totalCommits === undefined ? {} : { totalCommits: pr.totalCommits }),
  ...(pr.commitsEndCursor === undefined ? {} : { commitsCursor: pr.commitsEndCursor }),
  additions: pr.additions,
  deletions: pr.deletions,
  changedFiles: pr.changedFiles,
  updatedAt: pr.updatedAt,
  ...(capabilities.draftState ? { draft: pr.isDraft } : {}),
  // A saved answer from an older purr may lack a list: read as empty, as the client's own
  // boundary normalizes a live one.
  checks: computeChecksRollup(pr.statusCheckRollup ?? []),
  review: changeReviewOf(
    githubReviewState(
      {
        reviewRequests: pr.reviewRequests ?? [],
        latestReviews: pr.latestReviews ?? [],
        headOid: pr.headRefOid,
        reviewDecision: pr.reviewDecision,
      },
      capabilities,
    ),
  ),
  lifecycle: deriveLifecycle({
    state: pr.state,
    mergedAt: pr.mergedAt,
    mergedBy: pr.mergedBy,
    mergeCommit: pr.mergeCommit,
    baseRefName: pr.baseRefName,
    closedAt: pr.closedAt,
  }),
  assignees: (pr.assignees ?? []).map((user) => ({ login: user.login })),
  ...(pr.isPrivate === undefined ? {} : { isPrivate: pr.isPrivate }),
});

/**
 * GitHub's own answer for a session's pull request: kept beside the neutral `Change` so the
 * session cache stores what it always stored, and read only by GitHub's own code.
 */
export interface GitHubSource {
  readonly provider: "github";
  readonly pr: PullRequest;
}

/** A session's change and its GitHub source, built together so they never disagree. */
export const githubSessionChange = (
  pr: PullRequest,
  capabilities: ProviderCapabilities,
): { pr: Change; source: GitHubSource } => ({
  pr: changeOf(pr, capabilities),
  source: { provider: "github", pr },
});

/** A saved session's change, as the provider supports it now: narrowed, then mapped. */
export const githubRestoredChange = (
  source: GitHubSource,
  capabilities: ProviderCapabilities,
): { pr: Change; source: GitHubSource } =>
  githubSessionChange(narrowProviderData(source.pr, capabilities), capabilities);

/**
 * The pull request to save for a session: GitHub's answer, with what the session learned since
 * (every commit, the paging left, an edited description), as the session cache has always
 * stored it.
 */
export const githubSavedPullRequest = (source: GitHubSource, change: Change): PullRequest => ({
  ...source.pr,
  body: change.body,
  commits: change.commits,
  commitsEndCursor: change.commitsCursor,
});

/**
 * The operations on `change` through `gh`, a client bound to the identity serving it.
 * `capabilities` is GitHub's column for the change's host.
 *
 * Every read and write goes to one change: its location and id are bound together, and when
 * an open finds the change at a new location (its repository moved), every later read follows.
 * `diffPosition` places a comment joining a pending review at an earlier commit; without it,
 * such a comment is refused.
 */
export const githubChangeOperations = (
  gh: GitHubOperationsClient,
  change: GitHubChange,
  capabilities: ProviderCapabilities,
  diffPosition?: GitHubDiffPosition,
): ChangeOperations => {
  let bound: GitHubChange = change;
  const read = async (): Promise<PullRequest> => {
    const { repo, pr } = await gh.pullRequestLocated(bound.repo, bound.number, {
      ...(bound.id === undefined ? {} : { expectedPrId: bound.id }),
      capabilities,
    });
    bound = { repo, number: pr.number, id: pr.id };
    return pr;
  };
  const target = async () => {
    if (bound.id === undefined) await read();
    return { repo: bound.repo, number: bound.number, pullRequestId: bound.id! };
  };
  return {
    capabilities,
    open: async () => changeOf(await read(), capabilities),
    diffBase: (ends) => gh.mergeBaseFor(bound.repo, ends.baseBranch, ends.head),
    threads: async () =>
      narrowReviewThreads(
        await gh.listReviewThreads(bound.repo, bound.number, capabilities),
        capabilities,
      ),
    conversation: () => gh.listConversationComments(bound.repo, bound.number, capabilities),
    postComment: async (at, comment) =>
      gh.createSingleComment(await target(), at, comment).catch(pendingElsewhere),
    reply: async (threadId, body) => {
      // GitHub addresses a thread by its global id alone: check it is on this change first.
      const { pullRequestId } = await target();
      if ((await gh.reviewThreadPullRequest(threadId)) !== pullRequestId) {
        throw new ThreadNotOnChangeError(threadId);
      }
      await gh.replyToThread(threadId, body);
    },
    postConversationComment: async (body) =>
      gh.addConversationComment((await target()).pullRequestId, body),
    editComment: (commentId, body) => gh.updateReviewComment(commentId, body),
    deleteComment: (commentId) => gh.deleteReviewComment(commentId),
    resolveThread: (threadId) => gh.resolveReviewThread(threadId),
    unresolveThread: (threadId) => gh.unresolveReviewThread(threadId),
    react: async (commentId, content, on) => {
      requireCapability(capabilities, "reactions");
      await (on ? gh.addReaction(commentId, content) : gh.removeReaction(commentId, content));
    },
    editConversationComment: (commentId, body) => gh.updateIssueComment(commentId, body),
    deleteConversationComment: (commentId) => gh.deleteIssueComment(commentId),
    description: async () => gh.getPullRequestBody((await target()).pullRequestId),
    setDescription: async (body) => gh.updatePullRequestBody((await target()).pullRequestId, body),
    timeline: () => gh.listTimeline(bound.repo, bound.number, capabilities),
    pendingReview: () => {
      if (!capabilities.batchedReview) return Promise.resolve(null);
      // Asked in the caller's own turn, as the review read's other reads are: they all take
      // their lease before an identity removed mid-read can refuse one of them a new one.
      if (bound.id !== undefined) return gh.getPendingReview(bound.repo, bound.number, bound.id);
      return target().then(({ repo, number, pullRequestId }) =>
        gh.getPendingReview(repo, number, pullRequestId),
      );
    },
    startReview: async ({ body, comments = [] }) => {
      requireCapability(capabilities, "batchedReview");
      const { pullRequestId } = await target();
      const [only, ...more] = comments;
      // One comment: the call that names a refused line as such.
      const started =
        only !== undefined && more.length === 0
          ? gh.createPendingReviewWithThread(pullRequestId, only, body)
          : comments.length === 0
            ? gh.createPendingReview(pullRequestId, body).then((review) => review.id)
            : gh
                .createPendingReviewWithThreads(
                  pullRequestId,
                  body ?? "",
                  comments.map(draftThread),
                )
                .then(
                  (review) => review.id,
                  (error: unknown) => {
                    const lines = comments.filter((comment) => comment.subjectType === "LINE");
                    const [first, ...rest] = lines;
                    // The same translation as one comment's: a refused line is named as such.
                    throw isLineUnresolvedError(error) && first !== undefined
                      ? lineOutsideDiffAmong([first, ...rest])
                      : error;
                  },
                );
      return started.catch(pendingElsewhere);
    },
    startReviewAt: async (at, comment) => {
      requireCapability(capabilities, "batchedReview");
      return gh.createPendingReviewAtCommit(await target(), at, comment).catch(pendingElsewhere);
    },
    addToReview: async (reviewId, comment) => {
      requireCapability(capabilities, "batchedReview");
      await gh.addReviewThread(reviewId, comment);
    },
    addToReviewAt: async (reviewId, at, comment) => {
      requireCapability(capabilities, "batchedReview");
      // Joining a review at an earlier commit has only GitHub's position-based write: the
      // position is read from the diff at `at`, and GitHub's answer is checked against it.
      const { path, side, line, body } = comment;
      const placed = diffPosition ? await diffPosition(at, path, side, line) : null;
      if (!placed) {
        throw new LineOutsideDiffError(
          comment,
          `line ${line} is not part of this pull request's diff at ${at.slice(0, 7)}`,
        );
      }
      const posted = await gh.addReviewCommentAtCommit(reviewId, {
        commitId: at,
        path,
        position: placed.position,
        body,
      });
      if (hunkEndsAt(posted.diffHunk, side, line, placed.row)) return;
      try {
        await gh.deleteReviewComment(posted.id);
      } catch {
        throw new CommentMisplacedError(
          "GitHub put this comment on a different line than the one you chose, and purr couldn't take it back — delete it from your pending review before submitting.",
          false,
        );
      }
      throw new CommentMisplacedError(
        "GitHub put this comment on a different line than the one you chose, so purr took it back.",
        true,
      );
    },
    setReviewBody: async (reviewId, body) => {
      try {
        await gh.updatePendingReviewBody(reviewId, body);
      } catch (error) {
        // A pending review GitHub created without a body never takes one through the API.
        if (!isMissingBodyQuirk(error)) throw error;
        throw new ReviewBodyRefusedError(
          "GitHub won't set an overall comment on a review started without one.",
          error,
        );
      }
    },
    submitReview: async (reviewId, event, body) => {
      requireCapability(capabilities, "batchedReview");
      return gh.submitPendingReview(reviewId, event, body).catch((error: unknown) => {
        if (!isEmptyReviewError(error)) throw error;
        throw new EmptyReviewError(
          "GitHub won't submit an empty review — write an overall comment or add an inline comment first.",
        );
      });
    },
    discardReview: async (reviewId) => {
      requireCapability(capabilities, "batchedReview");
      await gh.deletePendingReview(reviewId);
    },
    requestReview: async (login) => gh.requestReview((await target()).pullRequestId, login),
    withdrawReviewRequest: async (login) => gh.removeReviewRequest(await target(), login),
    assign: async (login) => gh.addAssignee((await target()).pullRequestId, login),
    unassign: async (login) => gh.removeAssignee((await target()).pullRequestId, login),
    mentionable: (query) => gh.listMentionableUsers(bound.repo, query),
    lastReview: (others) => gh.viewerLastReview(bound.repo, bound.number, others),
    olderReviewCommits: (before) => gh.olderReviewCommits(bound.repo, bound.number, before),
    status: () =>
      gh.pullRequestObservationFor(bound.repo, bound.number, {
        ...(bound.id === undefined ? {} : { expectedPrId: bound.id }),
        capabilities,
      }),
    viewedFiles: async () => {
      requireCapability(capabilities, "reviewedFiles");
      const { pullRequestIds, states } = await gh.viewedStates(bound.repo, bound.number);
      // A Viewed read by address answers, page by page, for whichever PR the address names
      // then: flags from any page of another PR are never compared with (or pushed against)
      // this one's. A page naming no PR carries no other PR's flags.
      const expected = bound.id ?? pullRequestIds[0];
      if (pullRequestIds.some((id) => id !== expected)) {
        throw new ChangeReplacedError(
          `${legacyKeyAsGivenOfSlug(bound.repo, bound.number)} now names another pull request than the one under review.`,
        );
      }
      return states;
    },
    markViewed: async (path, viewed) => {
      requireCapability(capabilities, "reviewedFiles");
      await gh.setViewed((await target()).pullRequestId, path, viewed);
    },
  };
};
