import { describe, expect, it } from "vitest";
import type { ReviewerStatusPayload, ReviewStatePayload } from "@purr/api-types";

import { reviewPillLabel, reviewPillStale } from "./reviewPill.ts";

const reviewer = (overrides: Partial<ReviewerStatusPayload> = {}): ReviewerStatusPayload => ({
  login: "alice",
  state: "REQUESTED",
  reviewedCommitOid: null,
  stale: false,
  submittedAt: null,
  previousState: null,
  ...overrides,
});

const state = (overrides: Partial<ReviewStatePayload> = {}): ReviewStatePayload => ({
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
  ...overrides,
});

/** §2.3's grammar table, verbatim: `[description, review, viewerLogin, expected pill text]`. */
const TABLE: Array<[string, ReviewStatePayload, string | null, string | null]> = [
  ["draft/open, no reviewers, no reviews → no pill", state({ decision: "none" }), null, null],
  [
    "requested from alice, bob",
    state({ decision: "requested", awaiting: ["alice", "bob"] }),
    "octouser",
    "… alice, bob",
  ],
  [
    "requested from alice, bob, viewer is alice → 'you' first",
    state({ decision: "requested", awaiting: ["alice", "bob"] }),
    "alice",
    "… you, bob",
  ],
  [
    "requested from 3+",
    state({ decision: "requested", awaiting: ["alice", "bob", "carol"] }),
    "octouser",
    "… alice +2",
  ],
  [
    "approved by alice; bob, carol awaiting",
    state({ decision: "approved", approvedBy: ["alice"], awaiting: ["bob", "carol"] }),
    "octouser",
    "✓ alice · 2 awaiting",
  ],
  [
    "approved by alice and bob; carol awaiting",
    state({ decision: "approved", approvedBy: ["alice", "bob"], awaiting: ["carol"] }),
    "octouser",
    "✓ alice, bob · 1 awaiting",
  ],
  [
    "all three approved",
    state({ decision: "approved", approvedBy: ["alice", "bob", "carol"] }),
    "octouser",
    "✓ alice +2",
  ],
  [
    "changes requested by carol",
    state({ decision: "changes_requested", changesRequestedBy: ["carol"] }),
    "octouser",
    "✗ carol",
  ],
  [
    "mixed: carol changes, alice approved",
    state({
      decision: "changes_requested",
      changesRequestedBy: ["carol"],
      approvedBy: ["alice"],
    }),
    "octouser",
    "✗ carol · ✓ alice",
  ],
  [
    "commented only (dave)",
    state({ decision: "commented", commentedBy: ["dave"] }),
    "octouser",
    "💬 dave",
  ],
  [
    "dismissed only (carol) — decision stays 'none', dismissed still renders",
    state({ decision: "none", dismissed: ["carol"] }),
    "octouser",
    "– carol",
  ],
  [
    "GitHub APPROVED, purr has no names (§1.5 fallback)",
    state({ decision: "none", githubDecision: "APPROVED" }),
    "octouser",
    "✓ approved",
  ],
  [
    "GitHub CHANGES_REQUESTED, purr has no names (§1.5 fallback)",
    state({ decision: "none", githubDecision: "CHANGES_REQUESTED" }),
    "octouser",
    "✗ changes requested",
  ],
  [
    "approved but reviewRequired — no suffix, popover carries the GitHub line",
    state({ decision: "approved", approvedBy: ["alice"], reviewRequired: true }),
    "octouser",
    "✓ alice",
  ],
];

describe.each(TABLE)("reviewPillLabel: %s", (_description, review, viewerLogin, expected) => {
  it(`renders "${expected}"`, () => {
    expect(reviewPillLabel(review, viewerLogin)).toBe(expected);
  });
});

describe("reviewPillLabel — viewer edge cases", () => {
  it("returns null for a viewer-less session with no opinion at all", () => {
    expect(reviewPillLabel(state({ decision: "none" }), null)).toBeNull();
  });

  it("never says 'you' when viewerLogin is null", () => {
    const review = state({ decision: "approved", approvedBy: ["alice"] });
    expect(reviewPillLabel(review, null)).toBe("✓ alice");
  });
});

describe("reviewPillStale — text never changes, but the modifier flags it", () => {
  it("flags a stale CHANGES_REQUESTED reviewer for the changes_requested decision", () => {
    const review = state({
      decision: "changes_requested",
      changesRequestedBy: ["carol"],
      reviewers: [reviewer({ login: "carol", state: "CHANGES_REQUESTED", stale: true })],
    });
    expect(reviewPillLabel(review, "octouser")).toBe("✗ carol");
    expect(reviewPillStale(review)).toBe(true);
  });

  it("does not flag stale when the stale reviewer isn't the decision's own state", () => {
    // A stale APPROVED reviewer sitting alongside a fresh CHANGES_REQUESTED
    // one doesn't make the changes_requested verdict itself "stale" — only a
    // stale reviewer OF that state does (§2.3's own stale example is a
    // changes-requested reviewer, not a mismatched one).
    const review = state({
      decision: "changes_requested",
      changesRequestedBy: ["carol"],
      approvedBy: ["alice"],
      reviewers: [
        reviewer({ login: "carol", state: "CHANGES_REQUESTED", stale: false }),
        reviewer({ login: "alice", state: "APPROVED", stale: true }),
      ],
    });
    expect(reviewPillStale(review)).toBe(false);
  });

  it("is false when nothing is stale", () => {
    const review = state({ decision: "approved", approvedBy: ["alice"] });
    expect(reviewPillStale(review)).toBe(false);
  });
});
