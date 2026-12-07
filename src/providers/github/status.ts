// GitHub's pull request status in the poller's shape: the one mapping from GitHub's status
// answer, for the poll loop and every write's own refetch alike.

import type { ProviderCapabilities, ReviewStatePayload } from "@purr/api-types";
import { computeChecksRollup } from "../../checks.ts";
import type { PullRequestStatus } from "../../github.ts";
import type { PrStatus } from "../../poller/types.ts";
import {
  deriveLifecycle,
  deriveReviewState,
  type DeriveReviewStateInput,
} from "../../reviewState.ts";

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

/**
 * Maps one `gh pr view --json <PR_STATUS_FIELDS>` observation to `PrStatus` for
 * the poller. The poll loop (`fetchStatus`) and every mutation's own refetch both
 * map through this. Includes `headOid` and `updatedAt`, which
 * `acknowledgeOwnUpdate` consumes through an observation handle.
 *
 * `mergeStateStatus`/`mergeable` are `X | null` on the wire but ABSENT here when
 * null: `PrChecksPayload`'s contract is "absent means the poller has nothing to
 * say, fall back", and a `null` GitHub sent for a PR it hasn't computed
 * mergeability for yet means exactly that.
 */
export const pollObservationFrom = (
  status: PullRequestStatus,
  capabilities: ProviderCapabilities,
): PrStatus => {
  const reviewState = githubReviewState(
    {
      reviewRequests: status.reviewRequests,
      latestReviews: status.latestReviews,
      headOid: status.headRefOid,
      reviewDecision: status.reviewDecision,
    },
    capabilities,
  );
  return {
    headOid: status.headRefOid,
    updatedAt: status.updatedAt,
    checks: computeChecksRollup(status.statusCheckRollup),
    review: reviewState,
    anonymousReviews: reviewState.anonymousReviews,
    ...(reviewState.hasUnidentifiedAnonymousReviews && {
      hasUnidentifiedAnonymousReviews: true,
    }),
    lifecycle: deriveLifecycle({
      state: status.state,
      mergedAt: status.mergedAt,
      mergedBy: status.mergedBy,
      mergeCommit: status.mergeCommit,
      baseRefName: status.baseRefName,
      closedAt: status.closedAt,
    }),
    prState: status.state,
    isDraft: status.isDraft,
    assignees: (status.assignees ?? []).map((user) => ({ login: user.login })),
    // Absent, never `""`: a `gh` (or fixture) that didn't answer `title` must
    // leave the tracked title alone rather than blanking an open tab's label.
    ...(status.title === undefined || status.title === "" ? {} : { title: status.title }),
    ...(status.mergeStateStatus !== null && { mergeStateStatus: status.mergeStateStatus }),
    ...(status.mergeable !== null && { mergeable: status.mergeable }),
    // Absent, never `""` — same reason as `statusBaseline` above: an empty
    // answer must read as "nothing to say", not as a base branch named "".
    ...(status.baseRefName ? { baseRefName: status.baseRefName } : {}),
    ...(status.stack !== undefined ? { stack: status.stack } : {}),
    ...(status.inMergeQueue === true ? { inMergeQueue: true } : {}),
    ...(status.autoMergeEnabled === true ? { autoMergeEnabled: true } : {}),
    ...(status.stackLayers !== undefined ? { stackLayers: status.stackLayers } : {}),
  };
};
