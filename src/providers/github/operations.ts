// GitHub's adapter for the review workflow's operations (`src/providers/operations.ts`): each
// operation calls the GitHub client and answers in purr's shapes. The client narrows what it
// parses by the column (`narrowProviderData`); the adapter keeps the rest of the contract,
// leaving out `draft` without `draftState` and pending comments without `batchedReview`.

import type { PrGithubState, ProviderCapabilities } from "@purr/api-types";
import type { GitHub, PullRequest } from "../../github.ts";
import { narrowReviewThreads } from "../narrow.ts";
import type { ChangeOperations, ChangeState, OpenedChange } from "../operations.ts";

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
  | "addConversationComment"
>;

const STATES: Readonly<Record<PrGithubState, ChangeState>> = {
  OPEN: "open",
  CLOSED: "closed",
  MERGED: "merged",
};

/** A pull request as the review workflow opens it. */
export const openedChangeOf = (
  pr: PullRequest,
  capabilities: ProviderCapabilities,
): OpenedChange => ({
  id: pr.id,
  number: pr.number,
  title: pr.title,
  body: pr.body,
  author: pr.author?.login ?? null,
  state: STATES[pr.state],
  baseBranch: pr.baseRefName,
  headBranch: pr.headRefName,
  head: pr.headRefOid,
  commits: pr.commits.map((commit) => commit.oid),
  // A named next page means more commits, whatever the count says.
  commitsComplete:
    pr.commitsEndCursor === undefined &&
    pr.commits.length >= (pr.totalCommits ?? pr.commits.length),
  ...(capabilities.draftState ? { draft: pr.isDraft } : {}),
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
    open: async () => openedChangeOf(await read(), capabilities),
    diffBase: (ends) => gh.mergeBaseFor(bound.repo, ends.baseBranch, ends.head),
    threads: async () =>
      narrowReviewThreads(
        await gh.listReviewThreads(bound.repo, bound.number, capabilities),
        capabilities,
      ),
    conversation: () => gh.listConversationComments(bound.repo, bound.number, capabilities),
    postComment: async (at, comment) => gh.createSingleComment(await target(), at, comment),
    reply: (threadId, body) => gh.replyToThread(threadId, body),
    postConversationComment: async (body) =>
      gh.addConversationComment((await target()).pullRequestId, body),
  };
};
