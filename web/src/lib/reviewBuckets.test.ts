import { describe, expect, it } from "vitest";
import type { ReviewerStatusPayload, ReviewStatePayload } from "@purr/api-types";

import { withPatchedReviewers } from "./reviewBuckets.ts";

const reviewer = (overrides: Partial<ReviewerStatusPayload> = {}): ReviewerStatusPayload => ({
  login: "alice",
  state: "REQUESTED",
  reviewedCommitOid: null,
  stale: false,
  submittedAt: null,
  ...overrides,
});

const emptyReview: ReviewStatePayload = {
  decision: "none",
  githubDecision: null,
  reviewRequired: false,
  approvedBy: [],
  changesRequestedBy: [],
  commentedBy: [],
  dismissed: [],
  awaiting: [],
  latest: null,
  reviewers: [],
};

describe("withPatchedReviewers — F2's derived-bucket recompute", () => {
  it("a lone REQUESTED reviewer flips decision to 'requested' and populates awaiting", () => {
    const patched = withPatchedReviewers(emptyReview, [reviewer({ login: "alice" })]);
    expect(patched.decision).toBe("requested");
    expect(patched.awaiting).toEqual(["alice"]);
    expect(patched.reviewers.map((r) => r.login)).toEqual(["alice"]);
  });

  it("removing every reviewer clears decision back to 'none' and empties every bucket", () => {
    const patched = withPatchedReviewers(
      { ...emptyReview, decision: "requested", awaiting: ["alice"] },
      [],
    );
    expect(patched.decision).toBe("none");
    expect(patched.awaiting).toEqual([]);
    expect(patched.approvedBy).toEqual([]);
    expect(patched.changesRequestedBy).toEqual([]);
    expect(patched.commentedBy).toEqual([]);
    expect(patched.dismissed).toEqual([]);
  });

  it("an existing CHANGES_REQUESTED verdict outranks a freshly added REQUESTED row", () => {
    const review: ReviewStatePayload = {
      ...emptyReview,
      decision: "changes_requested",
      changesRequestedBy: ["carol"],
      reviewers: [reviewer({ login: "carol", state: "CHANGES_REQUESTED" })],
    };
    const patched = withPatchedReviewers(review, [
      reviewer({ login: "carol", state: "CHANGES_REQUESTED" }),
      reviewer({ login: "dave" }),
    ]);
    expect(patched.decision).toBe("changes_requested");
    expect(patched.changesRequestedBy).toEqual(["carol"]);
    expect(patched.awaiting).toEqual(["dave"]);
  });

  it("passes `latest`/`githubDecision`/`reviewRequired` through untouched", () => {
    const review: ReviewStatePayload = {
      ...emptyReview,
      githubDecision: "REVIEW_REQUIRED",
      reviewRequired: true,
      latest: {
        login: "carol",
        state: "COMMENTED",
        submittedAt: "2026-08-01T00:00:00Z",
        stale: false,
      },
    };
    const patched = withPatchedReviewers(review, [reviewer({ login: "alice" })]);
    expect(patched.githubDecision).toBe("REVIEW_REQUIRED");
    expect(patched.reviewRequired).toBe(true);
    expect(patched.latest).toEqual(review.latest);
  });
});
