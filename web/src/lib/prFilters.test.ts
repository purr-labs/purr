import { describe, expect, it } from "vitest";
import type { BrowsePrRow } from "@purr/api-types";

import {
  applyRefinements,
  BROWSE_REVIEWS,
  groupByRepo,
  isStaleDays,
  matchesRefinements,
  matchesReview,
  type BrowseReview,
  type RefinementContext,
  type RefinementId,
} from "./prFilters.ts";

const row = (overrides: Partial<BrowsePrRow> = {}): BrowsePrRow => ({
  owner: "octo",
  repo: "purr",
  number: 1,
  source: "search",
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-30T00:00:00Z",
  isDraft: false,
  headRefName: "x",
  reviewDecision: null,
  checks: null,
  mergeable: "UNKNOWN",
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  baseRefName: "main",
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
  ...overrides,
});

const NOW = Date.parse("2026-09-02T00:00:00Z");
const ctx = (overrides: Partial<RefinementContext> = {}): RefinementContext => ({
  viewer: "octo",
  now: NOW,
  staleDays: 7,
  ...overrides,
});

// F2: "Approved"/"Changes requested"/"Ready to merge" derive from
// `latestReviews` now (`effectiveReviewDecision`), NOT the raw
// `reviewDecision` field — which is `""` -> `null` unconditionally on any
// repo without required-reviewer branch protection, regardless of actual
// review activity (verified live on purr's own repo). Every case below sets
// `reviewDecision: null` explicitly, simulating exactly that repo, to prove
// the refinements still work where the raw field cannot.
const approvedBy = (login: string): BrowsePrRow["latestReviews"] => [
  { author: login, state: "APPROVED", submittedAt: "2026-08-01T00:00:00Z" },
];
const changesRequestedBy = (login: string): BrowsePrRow["latestReviews"] => [
  { author: login, state: "CHANGES_REQUESTED", submittedAt: "2026-08-01T00:00:00Z" },
];

describe("matchesRefinements", () => {
  it("matches everything with an empty active set", () => {
    expect(matchesRefinements(row(), new Set(), ctx())).toBe(true);
  });

  const cases: [RefinementId, Partial<BrowsePrRow>, boolean][] = [
    ["draft", { isDraft: true }, true],
    ["draft", { isDraft: false }, false],
    [
      "readyToMerge",
      {
        reviewDecision: null,
        latestReviews: approvedBy("alice"),
        checks: "SUCCESS",
        mergeable: "MERGEABLE",
        isDraft: false,
      },
      true,
    ],
    [
      "readyToMerge",
      {
        reviewDecision: null,
        latestReviews: approvedBy("alice"),
        checks: "SUCCESS",
        mergeable: "MERGEABLE",
        isDraft: true,
      },
      false,
    ],
    [
      "readyToMerge",
      { reviewDecision: null, latestReviews: approvedBy("alice"), checks: "FAILURE" },
      false,
    ],
    ["unresolved", { unresolvedThreads: 3 }, true],
    ["unresolved", { unresolvedThreads: 0 }, false],
    ["unresolved", {}, false],
  ];

  for (const [id, overrides, expected] of cases) {
    it(`${id} against ${JSON.stringify(overrides)} -> ${expected}`, () => {
      expect(matchesRefinements(row(overrides), new Set([id]), ctx())).toBe(expected);
    });
  }

  it("waitingOnYou defers to deriveCourtForRow (via the browseCourt adapter)", () => {
    const pr = row({
      author: "octo",
      latestReviews: [
        { author: "alice", state: "CHANGES_REQUESTED", submittedAt: "2026-08-01T00:00:00Z" },
      ],
    });
    expect(matchesRefinements(pr, new Set(["waitingOnYou"]), ctx({ viewer: "octo" }))).toBe(true);
    expect(matchesRefinements(pr, new Set(["waitingOnYou"]), ctx({ viewer: null }))).toBe(false);
  });

  it("stale compares updatedAt against now - staleDays", () => {
    const middling = row({ updatedAt: "2026-08-27T00:00:00Z" }); // 6 days old
    const old = row({ updatedAt: "2026-08-01T00:00:00Z" }); // 32 days old
    expect(matchesRefinements(middling, new Set(["stale"]), ctx({ staleDays: 7 }))).toBe(false);
    expect(matchesRefinements(old, new Set(["stale"]), ctx({ staleDays: 7 }))).toBe(true);
    // The SAME row flips to stale under the shorter of the design's own
    // 3/7/14 options — the setting is what moved, not the row.
    expect(matchesRefinements(middling, new Set(["stale"]), ctx({ staleDays: 3 }))).toBe(true);
  });

  it("ANDs several active refinements", () => {
    const pr = row({ isDraft: true, unresolvedThreads: 2 });
    expect(matchesRefinements(pr, new Set(["draft", "unresolved"]), ctx())).toBe(true);
    expect(matchesRefinements(pr, new Set(["draft", "readyToMerge"]), ctx())).toBe(false);
  });
});

describe("matchesReview", () => {
  it("matches everything with 'any'", () => {
    expect(matchesReview(row(), "any")).toBe(true);
    expect(matchesReview(row({ reviewDecision: "REVIEW_REQUIRED" }), "any")).toBe(true);
  });

  const reviewCases: [BrowseReview, Partial<BrowsePrRow>, boolean][] = [
    ["approved", { reviewDecision: null, latestReviews: approvedBy("alice") }, true],
    ["approved", { reviewDecision: "REVIEW_REQUIRED" }, false],
    [
      "changesRequested",
      { reviewDecision: null, latestReviews: changesRequestedBy("alice") },
      true,
    ],
    ["changesRequested", { reviewDecision: null, latestReviews: approvedBy("alice") }, false],
    ["reviewRequired", { reviewDecision: "REVIEW_REQUIRED" }, true],
    ["reviewRequired", { reviewDecision: null }, false],
    ["noReview", { reviewDecision: null, latestReviews: [] }, true],
    [
      "noReview",
      {
        reviewDecision: null,
        latestReviews: [{ author: "x", state: "COMMENTED", submittedAt: "2026-08-01T00:00:00Z" }],
      },
      false,
    ],
  ];

  for (const [review, overrides, expected] of reviewCases) {
    it(`${review} against ${JSON.stringify(overrides)} -> ${expected}`, () => {
      expect(matchesReview(row(overrides), review)).toBe(expected);
    });
  }

  it("exports BROWSE_REVIEWS with correct single-select order and labels", () => {
    expect(BROWSE_REVIEWS).toEqual([
      { id: "any", label: "Any" },
      { id: "approved", label: "Approved" },
      { id: "changesRequested", label: "Changes requested" },
      { id: "reviewRequired", label: "Required" },
      { id: "noReview", label: "None" },
    ]);
  });
});

describe("applyRefinements", () => {
  it("filters the row list, preserving order", () => {
    const rows = [
      row({ number: 1, isDraft: true }),
      row({ number: 2, isDraft: false }),
      row({ number: 3, isDraft: true }),
    ];
    const filtered = applyRefinements(rows, new Set(["draft"]), ctx());
    expect(filtered.map((r) => r.number)).toEqual([1, 3]);
  });
});

describe("groupByRepo", () => {
  it("partitions in first-appearance order, preserving each group's row order", () => {
    const rows = [
      row({ owner: "a", repo: "one", number: 1 }),
      row({ owner: "b", repo: "two", number: 2 }),
      row({ owner: "a", repo: "one", number: 3 }),
    ];
    const groups = groupByRepo(rows);
    expect(groups.map(([key]) => key)).toEqual(["a/one", "b/two"]);
    expect(groups[0]?.[1].map((r) => r.number)).toEqual([1, 3]);
    expect(groups[1]?.[1].map((r) => r.number)).toEqual([2]);
  });

  it("returns nothing for an empty list", () => {
    expect(groupByRepo([])).toEqual([]);
  });
});

describe("isStaleDays", () => {
  it("accepts only the design's own 3/7/14 options", () => {
    expect(isStaleDays(3)).toBe(true);
    expect(isStaleDays(7)).toBe(true);
    expect(isStaleDays(14)).toBe(true);
    expect(isStaleDays(5)).toBe(false);
  });
});
