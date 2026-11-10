import { describe, expect, it } from "vitest";
import type { ReviewerStatusPayload, ReviewStatePayload } from "@purr/api-types";

import { reviewPillLabel, reviewPillParts, reviewPillStale } from "./reviewPill.ts";

const reviewer = (overrides: Partial<ReviewerStatusPayload> = {}): ReviewerStatusPayload => ({
  login: "alice",
  state: "REQUESTED",
  reviewedCommitOid: null,
  stale: false,
  submittedAt: null,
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
    "review requested from alice, bob",
  ],
  [
    "requested from alice, bob, viewer is alice → 'you' first",
    state({ decision: "requested", awaiting: ["alice", "bob"] }),
    "alice",
    "review requested from you, bob",
  ],
  [
    "requested from 3+",
    state({ decision: "requested", awaiting: ["alice", "bob", "carol"] }),
    "octouser",
    "review requested from alice +2",
  ],
  [
    "approved by alice; bob, carol awaiting",
    state({ decision: "approved", approvedBy: ["alice"], awaiting: ["bob", "carol"] }),
    "octouser",
    "approved by alice · 2 awaiting",
  ],
  [
    "approved by alice and bob; carol awaiting",
    state({ decision: "approved", approvedBy: ["alice", "bob"], awaiting: ["carol"] }),
    "octouser",
    "approved by alice, bob · 1 awaiting",
  ],
  [
    "all three approved",
    state({ decision: "approved", approvedBy: ["alice", "bob", "carol"] }),
    "octouser",
    "approved by alice +2",
  ],
  [
    "changes requested by carol",
    state({ decision: "changes_requested", changesRequestedBy: ["carol"] }),
    "octouser",
    "changes requested by carol",
  ],
  [
    "mixed: carol changes, alice approved",
    state({
      decision: "changes_requested",
      changesRequestedBy: ["carol"],
      approvedBy: ["alice"],
    }),
    "octouser",
    "changes requested by carol · approved by alice",
  ],
  [
    "commented only (dave)",
    state({ decision: "commented", commentedBy: ["dave"] }),
    "octouser",
    "commented by dave",
  ],
  [
    "dismissed only (carol) — decision stays 'none', dismissed still renders",
    state({ decision: "none", dismissed: ["carol"] }),
    "octouser",
    "review dismissed for carol",
  ],
  [
    "GitHub APPROVED, purr has no names (§1.5 fallback)",
    state({ decision: "none", githubDecision: "APPROVED" }),
    "octouser",
    "approved",
  ],
  [
    "GitHub CHANGES_REQUESTED, purr has no names (§1.5 fallback)",
    state({ decision: "none", githubDecision: "CHANGES_REQUESTED" }),
    "octouser",
    "changes requested",
  ],
  [
    // cli/cli#13899: BagToad's CHANGES_REQUESTED review got re-requested, so
    // GitHub drops him from `latestReviews` entirely — purr's own
    // derivation moves on to whoever's left (here, a commenter) while
    // `reviewDecision` still remembers the PR is blocked.
    "GitHub CHANGES_REQUESTED, purr derives 'commented' (a dropped re-requested reviewer, cli/cli#13899) → §1.5 fallback",
    state({
      decision: "commented",
      commentedBy: ["copilot-pull-request-reviewer"],
      githubDecision: "CHANGES_REQUESTED",
    }),
    "octouser",
    "changes requested",
  ],
  [
    // The same gap, mirrored: an APPROVED reviewer dropped from
    // `latestReviews` (team-only approval, deleted account) leaves purr
    // seeing only a later commenter.
    "GitHub APPROVED, purr derives 'commented' (approve-then-comment) → §1.5 fallback",
    state({ decision: "commented", commentedBy: ["dave"], githubDecision: "APPROVED" }),
    "octouser",
    "approved",
  ],
  [
    "approved but reviewRequired — no suffix, popover carries the GitHub line",
    state({ decision: "approved", approvedBy: ["alice"], reviewRequired: true }),
    "octouser",
    "approved by alice",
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
    expect(reviewPillLabel(review, null)).toBe("approved by alice");
  });
});

describe("reviewPillStale — text never changes, but the modifier flags it", () => {
  it("flags a stale CHANGES_REQUESTED reviewer for the changes_requested decision", () => {
    const review = state({
      decision: "changes_requested",
      changesRequestedBy: ["carol"],
      reviewers: [reviewer({ login: "carol", state: "CHANGES_REQUESTED", stale: true })],
    });
    expect(reviewPillLabel(review, "octouser")).toBe("changes requested by carol");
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

/** F6 (adversarial review): `namesFor`'s "you" substitution used to be a
 * case-sensitive `.includes`/`!==`, so a viewer logged in with different
 * case than the login GitHub returned in `approvedBy` etc. never got
 * rendered as "you" — normalized through `sameLogin`. */
describe("reviewPillLabel — F6: 'you' substitution is case-insensitive", () => {
  it("renders 'you' when the viewer's login differs only in case from an approver", () => {
    const review = state({ decision: "approved", approvedBy: ["OctoCat"] });
    expect(reviewPillLabel(review, "octocat")).toBe("approved by you");
  });

  it("renders 'you' first among several names, case-insensitively", () => {
    const review = state({ decision: "requested", awaiting: ["Alice", "Bob"] });
    expect(reviewPillLabel(review, "alice")).toBe("review requested from you, Bob");
  });
});

const marks = (review: ReviewStatePayload): Array<string | null> | undefined =>
  reviewPillParts(review, null)?.map((part) => part.mark);

describe("reviewPillParts — each part carries its status mark", () => {
  it("marks names by state, the suffix with none, and keeps the verb apart from the names", () => {
    const review = state({
      decision: "changes_requested",
      changesRequestedBy: ["carol"],
      approvedBy: ["alice"],
    });
    expect(reviewPillParts(review, "octouser")).toEqual([
      { mark: "changes_requested", verb: "changes requested by", text: "carol" },
      { mark: "approved", verb: "approved by", text: "alice" },
    ]);
    const approved = state({ decision: "approved", approvedBy: ["alice"], awaiting: ["bob"] });
    expect(reviewPillParts(approved, "octouser")).toEqual([
      { mark: "approved", verb: "approved by", text: "alice" },
      { mark: null, verb: null, text: "1 awaiting" },
    ]);
  });

  it("marks requested, commented, dismissed and the GitHub fallback", () => {
    expect(marks(state({ decision: "requested", awaiting: ["bob"] }))).toEqual(["requested"]);
    expect(marks(state({ decision: "commented", commentedBy: ["dave"] }))).toEqual(["commented"]);
    expect(marks(state({ dismissed: ["carol"] }))).toEqual(["dismissed"]);
    expect(marks(state({ githubDecision: "CHANGES_REQUESTED" }))).toEqual(["changes_requested"]);
  });
});
