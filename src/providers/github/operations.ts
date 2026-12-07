// GitHub's adapter for the review workflow's operations (`src/providers/operations.ts`): each
// operation calls the GitHub client and answers in purr's shapes. The client narrows what it
// parses by the column (`narrowProviderData`); the adapter keeps the rest of the contract,
// leaving out `draft` without `draftState` and pending comments without `batchedReview`.

import type { PrGithubState, ProviderCapabilities, ReviewStatePayload } from "@purr/api-types";
import { computeChecksRollup } from "../../checks.ts";
import { isEmptyReviewError, type GhUser, type GitHub, type PullRequest } from "../../github.ts";
import { isMissingBodyQuirk } from "../../githubErrors.ts";
import {
  deriveLifecycle,
  deriveReviewState,
  type DeriveReviewStateInput,
} from "../../reviewState.ts";
import { requireCapability } from "../capabilities.ts";
import { narrowProviderData, narrowReviewThreads } from "../narrow.ts";
import type {
  Change,
  ChangeActor,
  ChangeOperations,
  ChangeReview,
  ChangeState,
  HostReviewDecision,
} from "../operations.ts";
import { EmptyReviewError, ReviewBodyRefusedError, ThreadNotOnChangeError } from "../operations.ts";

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
>;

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

/**
 * GitHub's review state under `capabilities`: the one place it is derived, for an opened,
 * restored, polled or re-read pull request alike. A pending review is the viewer's unpublished
 * batch, so it is no reviewer's state where the column has no batched reviews.
 */
export const githubReviewState = (
  input: DeriveReviewStateInput,
  capabilities: ProviderCapabilities,
): ReviewStatePayload =>
  deriveReviewState({
    ...input,
    latestReviews: input.latestReviews.filter(
      (review) => capabilities.batchedReview || review.state !== "PENDING",
    ),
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
 */
export const githubChangeOperations = (
  gh: GitHubOperationsClient,
  change: GitHubChange,
  capabilities: ProviderCapabilities,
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
    postComment: async (at, comment) => gh.createSingleComment(await target(), at, comment),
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
    pendingReview: async () => {
      if (!capabilities.batchedReview) return null;
      const { repo, number, pullRequestId } = await target();
      return gh.getPendingReview(repo, number, pullRequestId);
    },
    setReviewBody: async (reviewId, body) => {
      try {
        await gh.updatePendingReviewBody(reviewId, body);
      } catch (error) {
        // A pending review GitHub created without a body never takes one through the API.
        if (!isMissingBodyQuirk(error)) throw error;
        throw new ReviewBodyRefusedError(
          "GitHub won't set an overall comment on a review started without one.",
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
  };
};
