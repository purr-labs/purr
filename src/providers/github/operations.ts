// GitHub's adapter for the review workflow's operations (`src/providers/operations.ts`): each
// operation calls the GitHub client and answers in purr's shapes. The client narrows what it
// parses by the column (`narrowProviderData`); the adapter keeps the rest of the contract,
// leaving out `draft` without `draftState` and pending comments without `batchedReview`.

import type {
  DiffLine,
  MergeErrorCode,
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
  RepositoryMovedError,
  type AsyncMergeResponse,
  type DraftReviewThreadInput,
  type MergeBoxWire,
  type GhUser,
  type GitHub,
  type PullRequest,
} from "../../github.ts";
import {
  GitHubAbortError,
  GitHubTooLongError,
  GitHubApiError,
  GitHubNetworkError,
  GitHubTimeoutError,
  isMissingBodyQuirk,
} from "../../githubErrors.ts";
import { mutationNotApplied } from "../../githubTransport.ts";
import {
  deriveMergeBox,
  headRefIdOf,
  pullRequestIdOf,
  stackRebaseCandidate,
  unmergedStackLayers,
} from "../../mergeBox.ts";
import {
  classifyAsyncMergeResponse,
  classifyGraphqlMergeError,
  classifyMergeError,
} from "./mergeErrors.ts";
import { AccountChangedError } from "../../account/account.ts";
import { mapCheckSuites } from "../../annotations.ts";
import { deriveLifecycle } from "../../reviewState.ts";
import { commitCheckOf, commitChecksOf, githubReviewState } from "./status.ts";
import { requireCapability } from "../capabilities.ts";
import { z } from "zod";
import { ArtifactsUnavailableError } from "../../artifacts/errors.ts";
import { mapArtifact, mapArtifactVersion } from "./artifacts.ts";
import { legacyKeyAsGivenOfSlug } from "./prKeys.ts";
import { mapStackedFiles, mapStackedPull } from "./stackedChange.ts";
import { narrowProviderData, narrowReviewThreads } from "../narrow.ts";
import type {
  Change,
  ChangeActor,
  ChangeOperations,
  ChangeReview,
  ChangeState,
  HostReviewDecision,
  MergeGateRead,
  MergeResultAnswer,
  MergeSubmission,
  NewLineComment,
  StackedFile,
} from "../operations.ts";
import {
  ChangeReplacedError,
  CommentMisplacedError,
  EmptyReviewError,
  LineOutsideDiffError,
  MergeWriteRefusedError,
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

/** The pull request a session reviews, as the adapter addresses it: its repo, number and id. */
export const githubChangeOf = (session: {
  readonly repo: string;
  readonly pr: { readonly number: number; readonly id: string };
}): GitHubChange & { readonly id: string } => ({
  repo: session.repo,
  number: session.pr.number,
  id: session.pr.id,
});

/** The client members the adapter calls. */
export type GitHubOperationsClient = Pick<
  GitHub,
  | "account"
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
  | "commentBody"
  | "updatePullRequestBody"
  | "markPullRequestReadyForReview"
  | "convertPullRequestToDraft"
  | "closePullRequest"
  | "reopenPullRequest"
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
  | "mergeBoxFor"
  | "stackLinearity"
  | "lease"
  | "resolvePrLocation"
  | "mergeAsync"
  | "mergeAsyncResult"
  | "mergeLayersFor"
  | "headRefOidFor"
  | "deleteRef"
  | "enablePullRequestAutoMerge"
  | "disablePullRequestAutoMerge"
  | "dequeuePullRequest"
  | "rebaseStack"
  | "updatePullRequestBranch"
  | "mergeQueueExists"
  | "commitChecksRollups"
  | "drainCommitChecksRollups"
  | "checkAnnotationsFor"
  | "getViewerLogin"
  | "pullArtifactsPage"
  | "pullArtifactHistoryPage"
  | "pullSummary"
  | "pullFilesPage"
>;

/** How many files are read of another change of a stack, in pages of 100. */
const MAX_STACKED_FILE_PAGES = 3;
/** And how much of their diffs is kept, all together. */
const MAX_STACKED_PATCH_CHARS = 2_000_000;

/** A merge box read, as the merge workflow takes it. */
const mergeGateOf = (
  wire: MergeBoxWire,
  base: string,
  repo: string,
  gh: Pick<GitHub, "stackLinearity">,
): MergeGateRead => {
  const layers = unmergedStackLayers(wire).map(({ pullRequest: pr }) => ({
    number: pr.number,
    changeId: pr.id!,
    headOid: pr.headRefOid!,
    headName: pr.headRefName!,
    baseName: pr.baseRefName!,
    historyDepth: 0,
  }));
  return {
    boxFor: (checks, options) => deriveMergeBox(wire, checks, options),
    readStackBehind: async ({ mergeDisabled }) => {
      if (stackRebaseCandidate(wire, { mergeDisabled })) {
        // Missing comparisons suppress the offer, never the rest of the merge box.
        const comparisons = await gh
          .stackLinearity(
            repo,
            layers.map((l) => ({ headRefName: l.headName, baseRefName: l.baseName })),
          )
          .catch(() => null);
        wire.stackBehind =
          comparisons?.map((comparison, i) => {
            if (!comparison) return null;
            layers[i]!.historyDepth = 1 + Math.max(comparison.behindBy, comparison.aheadBy);
            return comparison.behindBy;
          }) ?? null;
      }
    },
    changeId: pullRequestIdOf(wire),
    headBranch: headRefIdOf(wire),
    target: wire.effectiveTarget ?? null,
    queue:
      wire.repository === null || wire.repository === undefined
        ? null
        : {
            branch: wire.effectiveTarget ?? wire.repository.pullRequest?.baseRefName ?? base,
            exists: wire.repository.mergeQueue !== null,
          },
    stackLayers: layers,
  };
};

/** What GitHub's answer to the merge PUT means for the operation. */
export const mergeSubmissionOf = (response: AsyncMergeResponse): MergeSubmission => {
  const { httpStatus } = response;
  if (httpStatus === 202) {
    return {
      outcome: "accepted",
      httpStatus,
      ...(response.status !== null && { status: response.status }),
      ...(response.uuid !== undefined && { uuid: response.uuid }),
      origin: "ours",
    };
  }
  if (httpStatus === 200 && (response.status === "merged" || response.status === "enqueued")) {
    return {
      outcome: "already",
      httpStatus,
      status: response.status,
      ...(response.sha !== undefined && { details: { sha: response.sha } }),
      origin: "observed",
    };
  }
  if (httpStatus === 409 && response.uuid !== undefined) {
    return {
      outcome: "accepted",
      httpStatus,
      ...(response.status !== null && { status: response.status }),
      uuid: response.uuid,
      origin: "adopted",
      ...(response.adopted !== undefined && { adopted: response.adopted }),
    };
  }
  if (httpStatus < 400 || httpStatus >= 500) {
    return { outcome: "indeterminate", httpStatus, origin: "ours" };
  }
  const classified = classifyAsyncMergeResponse(response);
  return {
    outcome: "rejected",
    httpStatus,
    details: { message: classified.message, code: classified.code },
    origin: "ours",
  };
};

/** GitHub's answer to a merge-result read, as the merge records take it. */
const mergeResultOf = (response: AsyncMergeResponse): MergeResultAnswer =>
  response.httpStatus === 404
    ? { kind: "not_found" }
    : response.status === null
      ? { kind: "unrecognized" }
      : {
          kind: "status",
          status: response.status,
          ...(response.message !== undefined && { message: response.message }),
          ...(response.sha !== undefined && { sha: response.sha }),
          // A failed merge's words, named once here: the merge workflow never reads them.
          ...(response.status === "failed" && { code: classifyAsyncMergeResponse(response).code }),
        };

/**
 * Runs a merge read or write, naming GitHub's failure of it for the merge workflow (its code
 * by `classify`, GitHub's own error behind it); a changed account passes through as it is.
 */
const namingRefusals = async <T>(
  gh: Pick<GitHub, "account">,
  classify: (error: unknown, accountHost: string) => { code: MergeErrorCode; message: string },
  run: () => Promise<T>,
): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AccountChangedError || error instanceof MergeWriteRefusedError) {
      throw error;
    }
    const { code, message } = classify(error, gh.account.host().host);
    throw new MergeWriteRefusedError(code, message, {
      cause: error,
      ...(error instanceof GitHubApiError && { httpStatus: error.status }),
    });
  }
};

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
  ...(pr.viewerCanUpdate === undefined ? {} : { viewerCanUpdate: pr.viewerCanUpdate }),
  // A saved answer from an older purr may lack a list: read as empty, as the client's own
  // boundary normalizes a live one.
  checks: computeChecksRollup((pr.statusCheckRollup ?? []).map(commitCheckOf)),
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
 * stored it. Without what only its viewer may do: the saved pull request is read by whichever
 * account opens it next.
 */
export const githubSavedPullRequest = (source: GitHubSource, change: Change): PullRequest => {
  const { viewerCanUpdate: _viewers, ...pr } = source.pr;
  return {
    ...pr,
    body: change.body,
    commits: change.commits,
    commitsEndCursor: change.commitsCursor,
  };
};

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
    diffBase: (ends) => gh.mergeBaseFor(bound.repo, ends.baseTip ?? ends.baseBranch, ends.head),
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
    // Node ids name the kind themselves.
    commentBody: (_kind, id) => gh.commentBody(id),
    editConversationComment: (commentId, body) => gh.updateIssueComment(commentId, body),
    deleteConversationComment: (commentId) => gh.deleteIssueComment(commentId),
    description: async () => gh.getPullRequestBody((await target()).pullRequestId),
    setDescription: async (body) => gh.updatePullRequestBody((await target()).pullRequestId, body),
    setDraft: async (draft) => {
      requireCapability(capabilities, "draftEdits");
      const { pullRequestId } = await target();
      await (draft
        ? gh.convertPullRequestToDraft(pullRequestId)
        : gh.markPullRequestReadyForReview(pullRequestId));
    },
    setClosed: async (closed) => {
      requireCapability(capabilities, "closeReopen");
      const { pullRequestId } = await target();
      await (closed ? gh.closePullRequest(pullRequestId) : gh.reopenPullRequest(pullRequestId));
    },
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
      // Taken back: nothing of the write stands.
      mutationNotApplied();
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
    artifactsPage: async (selection, page, validator) => {
      requireCapability(capabilities, "artifacts");
      const commitOid = selection === "all" ? "all" : selection.commit;
      // Untrusted text never reaches a request: a commit is 40 hex digits or a programming error.
      if (!/^[0-9a-f]{40}$/i.test(commitOid) && commitOid !== "all") {
        throw new Error("artifact selection needs a full 40-hex commit oid");
      }
      const { repo, number } = bound;
      const web = (await gh.lease()).profile.web;
      const result = await gh.pullArtifactsPage(repo, number, commitOid, page, validator);
      if (result.kind === "not-modified") return { kind: "not-modified" };
      if (!Array.isArray(result.json)) throw new ArtifactsUnavailableError();
      return {
        kind: "page",
        items: result.json.flatMap((raw) => mapArtifact(raw, web, repo, number) ?? []),
        hasNext: result.hasNext === true,
        validator: result.validator,
      };
    },
    artifactHistoryPage: async (artifactNumber, page) => {
      requireCapability(capabilities, "artifacts");
      const json = await gh.pullArtifactHistoryPage(bound.repo, bound.number, artifactNumber, page);
      const parsed = z
        .object({ versions: z.array(z.unknown()), has_next_page: z.boolean().nullish() })
        .safeParse(json);
      if (!parsed.success) throw new ArtifactsUnavailableError();
      return {
        versions: parsed.data.versions.flatMap((raw) => mapArtifactVersion(raw) ?? []),
        hasNext: parsed.data.has_next_page === true,
      };
    },
    mergeGate: (base) =>
      namingRefusals(gh, classifyMergeError, async () =>
        mergeGateOf(
          await gh.mergeBoxFor(bound.repo, bound.number, base, {
            ...(bound.id ? { expectedPrId: bound.id } : {}),
            capabilities,
          }),
          base,
          bound.repo,
          gh,
        ),
      ),
    relocate: () =>
      namingRefusals(gh, classifyMergeError, async () => {
        const { pullRequestId } = await target();
        const location = await gh.resolvePrLocation(await gh.lease(), pullRequestId);
        bound = { ...location, id: pullRequestId };
        return location;
      }),
    merge: async (request, { timeoutMs }) => {
      if (request.action === "merge_queue") requireCapability(capabilities, "mergeQueue");
      try {
        return mergeSubmissionOf(
          await gh.mergeAsync({ repo: bound.repo, number: bound.number }, request, { timeoutMs }),
        );
      } catch (error) {
        // No HTTP answer (timeout, network): the merge may or may not have been taken.
        if (
          error instanceof GitHubNetworkError ||
          error instanceof GitHubTimeoutError ||
          error instanceof GitHubAbortError
        ) {
          return { outcome: "indeterminate", origin: "ours" };
        }
        return namingRefusals(gh, classifyMergeError, () => Promise.reject(error));
      }
    },
    mergeResult: async (id, { timeoutMs }) => {
      try {
        return mergeResultOf(
          await gh.mergeAsyncResult(
            bound.id === undefined
              ? { repo: bound.repo, number: bound.number }
              : { repo: bound.repo, number: bound.number, pullRequestId: bound.id },
            id,
            { timeoutMs },
          ),
        );
      } catch (error) {
        // The change's id finds no pull request: no merge on it is to be seen, by anyone.
        if (error instanceof RepositoryMovedError) return { kind: "not_found", gone: true };
        throw error;
      }
    },
    mergeSetLayers: (changeIds, { timeoutMs }) => gh.mergeLayersFor(changeIds, { timeoutMs }),
    branchHead: (branch) => namingRefusals(gh, classifyMergeError, () => gh.headRefOidFor(branch)),
    deleteBranch: (branch) => namingRefusals(gh, classifyMergeError, () => gh.deleteRef(branch)),
    enableAutoMerge: async (input) => {
      requireCapability(capabilities, "autoMerge");
      return namingRefusals(gh, classifyGraphqlMergeError, async () =>
        gh.enablePullRequestAutoMerge({ pullRequestId: (await target()).pullRequestId, ...input }),
      );
    },
    disableAutoMerge: async () => {
      requireCapability(capabilities, "autoMerge");
      await namingRefusals(gh, classifyGraphqlMergeError, async () =>
        gh.disablePullRequestAutoMerge({ pullRequestId: (await target()).pullRequestId }),
      );
    },
    dequeue: async () => {
      requireCapability(capabilities, "mergeQueue");
      await namingRefusals(gh, classifyGraphqlMergeError, async () =>
        gh.dequeuePullRequest({ id: (await target()).pullRequestId }),
      );
    },
    updateBranch: async ({ expectedHeadOid, method }) => {
      requireCapability(capabilities, "updateFromBase");
      await namingRefusals(gh, classifyGraphqlMergeError, async () =>
        gh.updatePullRequestBranch({
          pullRequestId: (await target()).pullRequestId,
          expectedHeadOid,
          updateMethod: method,
        }),
      );
    },
    viewer: () => gh.getViewerLogin(),
    commitChecks: async () =>
      commitChecksOf(await gh.commitChecksRollups(bound.repo, bound.number)),
    commitChecksFirstPage: async () => {
      const page = await gh.commitChecksRollups(bound.repo, bound.number, { firstPageOnly: true });
      return { checks: commitChecksOf(page.checks), cursor: page.cursor };
    },
    moreCommitChecks: async (firstPage, cursor) =>
      commitChecksOf(
        await gh.drainCommitChecksRollups(bound.repo, bound.number, firstPage, cursor),
      ),
    checkAnnotations: async (commit) => {
      requireCapability(capabilities, "ciAnnotations");
      const { suites, drain } = await gh.checkAnnotationsFor(bound.repo, commit);
      const firstPage = mapCheckSuites(commit, suites);
      if (!drain) return firstPage;
      return { ...firstPage, drain: async () => mapCheckSuites(commit, await drain()) };
    },
    rebaseStack: async (input) => {
      requireCapability(capabilities, "nativeStacks");
      return gh.rebaseStack(bound.repo, input);
    },
    stackedChange: async (number, signal) => {
      requireCapability(capabilities, "nativeStacks");
      const summary = mapStackedPull(await gh.pullSummary(bound.repo, number, signal));
      const files: StackedFile[] = [];
      let room = MAX_STACKED_PATCH_CHARS;
      let hasMoreFiles = true;
      for (let page = 1; hasMoreFiles && page <= MAX_STACKED_FILE_PAGES; page += 1) {
        try {
          const { json, hasNext } = await gh.pullFilesPage(bound.repo, number, page, signal);
          for (const file of mapStackedFiles(json)) {
            room -= file.patch?.length ?? 0;
            files.push(room < 0 ? { ...file, patch: null } : file);
          }
          hasMoreFiles = hasNext;
        } catch (error) {
          // What it says of itself, and the files before these, are worth having without them.
          if (!(error instanceof GitHubTooLongError)) throw error;
          break;
        }
      }
      return { ...summary, files, hasMoreFiles };
    },
    queueExists: async (branch) => {
      requireCapability(capabilities, "mergeQueue");
      return gh.mergeQueueExists(bound.repo, branch);
    },
  };
};
