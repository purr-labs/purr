import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { BrowsePrRow, PrChecksPayload, PrIdentity, PrRefPayload } from "@purr/api-types";
import { computeBrowseGroupStatusCounts, computeGroupStatusCounts } from "./groupStatus.ts";
import { checksKey } from "../queries.ts";
import {
  makeCheckStatus,
  makeChecksPayload,
  makeChecksRollup,
  makeReviewState,
  makeSession,
} from "../test/fixtures.tsx";

const prA: PrRefPayload = {
  locator: "L1",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 1,
};
const prB: PrRefPayload = {
  locator: "L2",
  repoPath: "octo/widgets",
  repoName: "widgets",
  repoOwner: "octo",
  number: 2,
};

const baseBrowseRow = (overrides: Partial<BrowsePrRow>): BrowsePrRow => ({
  locator: `L${overrides.number ?? 1}`,
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 1,
  title: "PR",
  branch: "feat/x",
  author: "alice",
  state: "OPEN",
  isDraft: false,
  source: "search",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  closedAt: null,
  mergedAt: null,
  headRefName: "feat/x",
  baseRefName: "main",
  reviewDecision: null,
  checks: "SUCCESS",
  mergeable: "MERGEABLE",
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
  ...overrides,
});

describe("computeGroupStatusCounts", () => {
  it("detects CI check failures and review changes requested with repo, branch, and check names", () => {
    const queryClient = new QueryClient();
    const identities: Record<string, PrIdentity> = {
      [prA.locator]: {
        title: "PR A",
        headRefName: "feat/purr-feature",
        asOf: new Date().toISOString(),
      },
      [prB.locator]: {
        title: "PR B",
        headRefName: "fix/widget-bug",
        asOf: new Date().toISOString(),
      },
    };

    const checksA: PrChecksPayload = makeChecksPayload({
      checks: makeChecksRollup({
        overall: "failure",
        checks: [
          makeCheckStatus({
            name: "test-node-22",
            status: "COMPLETED",
            conclusion: "FAILURE",
            startedAt: "2026-09-22T00:00:00Z",
            completedAt: "2026-09-22T00:05:00Z",
            url: "https://ci/test",
          }),
          makeCheckStatus({
            name: "lint",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            startedAt: "2026-09-22T00:00:00Z",
            completedAt: "2026-09-22T00:01:00Z",
            url: null,
          }),
        ],
      }),
    });

    const checksB: PrChecksPayload = makeChecksPayload({
      review: makeReviewState({
        decision: "changes_requested",
      }),
    });

    queryClient.setQueryData(checksKey(prA), checksA);
    queryClient.setQueryData(checksKey(prB), checksB);

    const counts = computeGroupStatusCounts([prA, prB], identities, {
      [prA.locator]: checksA,
      [prB.locator]: checksB,
    });

    expect(counts.checksFailed).toBe(1);
    expect(counts.changesRequested).toBe(1);
    expect(counts.failingItems).toHaveLength(2);

    expect(counts.failingItems[0]).toEqual({
      tab: prA,
      repo: "octo/purr#1",
      branch: "feat/purr-feature",
      title: "PR A",
      failingChecks: ["test-node-22"],
      reviewDecision: undefined,
    });

    expect(counts.failingItems[1]).toEqual({
      tab: prB,
      repo: "octo/widgets#2",
      branch: "fix/widget-bug",
      title: "PR B",
      failingChecks: [],
      reviewDecision: "changes_requested",
    });
  });

  it("detects approved and merged statuses", () => {
    const identities: Record<string, PrIdentity> = {
      [prA.locator]: {
        title: "PR A",
        headRefName: "feat/approved-branch",
        asOf: new Date().toISOString(),
      },
      [prB.locator]: {
        title: "PR B",
        headRefName: "main",
        state: "MERGED",
        asOf: new Date().toISOString(),
      },
    };

    const checksA: PrChecksPayload = makeChecksPayload({
      review: makeReviewState({
        decision: "approved",
      }),
    });

    const counts = computeGroupStatusCounts([prA, prB], identities, {
      [prA.locator]: checksA,
    });

    expect(counts.approved).toBe(1);
    expect(counts.merged).toBe(1);
    expect(counts.approvedItems[0]?.repo).toBe("octo/purr#1");
    expect(counts.approvedItems[0]?.branch).toBe("feat/approved-branch");
    expect(counts.mergedItems[0]?.repo).toBe("octo/widgets#2");
  });

  it("group status uses session data when checks are absent", () => {
    const s = makeSession();
    const session = {
      ...s,
      pr: { ...s.pr, review: { ...s.pr.review, decision: "approved" as const } },
    };
    expect(computeGroupStatusCounts([prA], {}, null, { [prA.locator]: session }).approved).toBe(1);
  });

  it("buckets ready PRs separately from approved and surfaces merge conflicts in failingItems", () => {
    const identities: Record<string, PrIdentity> = {
      [prA.locator]: {
        title: "Ready PR",
        headRefName: "feat/ready",
        state: "OPEN",
        isDraft: false,
        asOf: new Date().toISOString(),
      },
      [prB.locator]: {
        title: "Conflict PR",
        headRefName: "feat/conflict",
        state: "OPEN",
        isDraft: false,
        asOf: new Date().toISOString(),
      },
    };
    const checksA: PrChecksPayload = {
      ...makeChecksPayload({ review: makeReviewState({ decision: "approved" }) }),
      readyToMerge: true,
    };
    const checksB: PrChecksPayload = {
      ...makeChecksPayload(),
      mergeable: "CONFLICTING",
    };

    const counts = computeGroupStatusCounts([prA, prB], identities, {
      [prA.locator]: checksA,
      [prB.locator]: checksB,
    });
    expect(counts.ready).toBe(1);
    expect(counts.approved).toBe(0);
    expect(counts.readyItems[0]?.repo).toBe("octo/purr#1");
    expect(counts.failingItems).toHaveLength(1);
    expect(counts.failingItems[0]?.failureDetail).toBe("Merge conflicts");
  });

  it("computes identical GroupStatusCounts buckets for BrowsePrRow groups", () => {
    const approvedReview = [
      { author: "bob", state: "APPROVED", submittedAt: "2026-09-01T01:00:00Z" },
    ];
    const counts = computeBrowseGroupStatusCounts([
      baseBrowseRow({ number: 1, readyToMerge: true, latestReviews: approvedReview }),
      baseBrowseRow({ number: 2, checks: "PENDING", latestReviews: approvedReview }),
      baseBrowseRow({ number: 3, mergeable: "CONFLICTING" }),
      baseBrowseRow({ number: 4, state: "MERGED" }),
    ]);

    expect(counts.ready).toBe(1);
    expect(counts.approved).toBe(1);
    expect(counts.failingItems).toHaveLength(1);
    expect(counts.failingItems[0]?.failureDetail).toBe("Merge conflicts");
    expect(counts.merged).toBe(1);
  });
});
