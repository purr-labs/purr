// `deriveCourtForRow` — the dashboard's adapter into the review-state
// layer's real `deriveCourt` (`./court.ts`). What matters here: the
// ADAPTATION (does a dashboard row's lighter fields produce the same
// verdict `deriveCourt` would from a full session?), not re-testing
// `deriveCourt`'s own decision table (that's `court.test.ts`'s job).

import { describe, expect, it } from "vitest";

import { deriveCourtForRow, type CourtInputs } from "./browseCourt.ts";

const BASE: CourtInputs = {
  author: "octo",
  isDraft: false,
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  baseRefName: "main",
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
};

describe("deriveCourtForRow", () => {
  it("is never 'yours' with no signed-in viewer, regardless of the row", () => {
    const verdict = deriveCourtForRow(
      { ...BASE, reviewRequests: [{ login: "octo", asCodeOwner: false }] },
      [],
    );
    expect(verdict.yours).toBe(false);
  });

  it("maps a merged row to R1 (side: nobody) using the lifecycle fields", () => {
    const verdict = deriveCourtForRow(
      { ...BASE, state: "MERGED", mergedAt: "2026-09-01T00:00:00Z", mergedByLogin: "reviewer1" },
      ["octo"],
    );
    expect(verdict.side).toBe("nobody");
    expect(verdict.reason).toBe("merged");
    expect(verdict.why).toContain("reviewer1");
  });

  it("names the real base branch in a merged row's text — never a blank 'into' (F13)", () => {
    const verdict = deriveCourtForRow(
      {
        ...BASE,
        state: "MERGED",
        mergedAt: "2026-09-01T00:00:00Z",
        mergedByLogin: "carol",
        baseRefName: "main",
      },
      ["octo"],
    );
    expect(verdict.why).toContain("Merged by carol into main");
    expect(verdict.why).not.toContain("  "); // no double space from an empty `into`
  });

  it("falls back to a named placeholder, never an empty string, when baseRefName is unset", () => {
    const verdict = deriveCourtForRow(
      { ...BASE, state: "MERGED", mergedAt: "2026-09-01T00:00:00Z", baseRefName: "" },
      ["octo"],
    );
    expect(verdict.why).toContain("into the base branch");
    expect(verdict.why).not.toContain("into  ");
  });

  it("a team-only review request still registers as R7 (requested), not R11 (F10)", () => {
    const pr: CourtInputs = {
      ...BASE,
      reviewRequests: [{ team: "core", asCodeOwner: false }],
    };
    const verdict = deriveCourtForRow(pr, ["octo"]);
    expect(verdict.reason).toBe("requested");
    expect(verdict.side).toBe("reviewers");
  });

  it("a team-only request resolves to 'yours' only when team:<owner>/<slug> is in you (never bare user 'core' or another org)", () => {
    const pr: CourtInputs = {
      ...BASE,
      owner: "acme",
      reviewRequests: [{ team: "core", asCodeOwner: false }],
    };
    // A viewer literally named "core" or on another org's "core" team must not match.
    expect(deriveCourtForRow(pr, ["core"]).yours).toBe(false);
    expect(deriveCourtForRow(pr, ["octo", "team:other/core"]).yours).toBe(false);
    // A member of acme/core matches, and non-members see @acme/core in the headline/why.
    const nonMember = deriveCourtForRow(pr, ["octo"]);
    expect(nonMember.headline).toBe("@acme/core's court");
    expect(nonMember.why).toContain("Review requested from @acme/core; no review yet.");
    const member = deriveCourtForRow(pr, ["octo", "team:acme/core"]);
    expect(member.yours).toBe(true);
    expect(member.headline).toBe("your court");
  });

  it("maps a closed (not merged) row to R2", () => {
    const verdict = deriveCourtForRow(
      { ...BASE, state: "CLOSED", closedAt: "2026-09-01T00:00:00Z" },
      ["octo"],
    );
    expect(verdict.side).toBe("nobody");
    expect(verdict.reason).toBe("closed");
  });

  it("maps a draft to R3, author's court, never yours-as-reviewer", () => {
    const verdict = deriveCourtForRow({ ...BASE, isDraft: true }, ["someone-else"]);
    expect(verdict.side).toBe("author");
    expect(verdict.reason).toBe("draft");
    expect(verdict.yours).toBe(false);
  });

  it("a fresh (non-stale) CHANGES_REQUESTED review is R4 — author's court, yours if you're the author", () => {
    const pr: CourtInputs = {
      ...BASE,
      latestReviews: [
        { author: "alice", state: "CHANGES_REQUESTED", submittedAt: "2026-08-01T00:00:00Z" },
      ],
      lastCommitAt: null, // no push since — NOT stale
    };
    const verdict = deriveCourtForRow(pr, ["octo"]);
    expect(verdict.reason).toBe("changes_requested");
    expect(verdict.side).toBe("author");
    expect(verdict.yours).toBe(true);
    expect(verdict.who).toEqual([]); // author side never names anyone (CourtVerdict's own doc)
  });

  it("a STALE CHANGES_REQUESTED (pushed since) becomes R6 — reviewers' court", () => {
    const pr: CourtInputs = {
      ...BASE,
      latestReviews: [
        { author: "alice", state: "CHANGES_REQUESTED", submittedAt: "2026-08-01T00:00:00Z" },
      ],
      lastCommitAt: "2026-08-05T00:00:00Z", // pushed AFTER the review — stale
    };
    const verdict = deriveCourtForRow(pr, ["octo"]);
    expect(verdict.reason).toBe("rereview_after_push");
    expect(verdict.side).toBe("reviewers");
    expect(verdict.who).toEqual(["alice"]);
  });

  it("a pending review request (never reviewed) is R7, and 'yours' for that reviewer", () => {
    const pr: CourtInputs = {
      ...BASE,
      reviewRequests: [{ login: "alice", asCodeOwner: false }],
    };
    const verdict = deriveCourtForRow(pr, ["alice"]);
    expect(verdict.reason).toBe("requested");
    expect(verdict.side).toBe("reviewers");
    expect(verdict.yours).toBe(true);
    expect(deriveCourtForRow(pr, ["octo"]).yours).toBe(false);
  });

  it("a fresh re-request after a prior review still reads as REQUESTED (R7), not the stale review", () => {
    const pr: CourtInputs = {
      ...BASE,
      reviewRequests: [{ login: "alice", asCodeOwner: false }],
      latestReviews: [{ author: "alice", state: "APPROVED", submittedAt: "2026-08-01T00:00:00Z" }],
      lastCommitAt: "2026-08-05T00:00:00Z",
    };
    const verdict = deriveCourtForRow(pr, ["alice"]);
    expect(verdict.reason).toBe("requested");
  });

  it("approved and no push since is R9 — author's court, ready to merge", () => {
    const pr: CourtInputs = {
      ...BASE,
      latestReviews: [{ author: "alice", state: "APPROVED", submittedAt: "2026-08-01T00:00:00Z" }],
      lastCommitAt: null,
    };
    const verdict = deriveCourtForRow(pr, ["octo"]);
    expect(verdict.reason).toBe("approved");
    expect(verdict.side).toBe("author");
  });

  it("approved but stale (pushed since) is R9's stale branch", () => {
    const pr: CourtInputs = {
      ...BASE,
      latestReviews: [{ author: "alice", state: "APPROVED", submittedAt: "2026-08-01T00:00:00Z" }],
      lastCommitAt: "2026-08-05T00:00:00Z",
    };
    const verdict = deriveCourtForRow(pr, ["octo"]);
    expect(verdict.reason).toBe("approved_stale");
  });

  it("no reviewers requested and none have reviewed is R11", () => {
    const verdict = deriveCourtForRow(BASE, ["octo"]);
    expect(verdict.reason).toBe("no_reviewers");
    expect(verdict.side).toBe("author");
  });

  it("threads are always empty (documented gap) — R5/R8 never fire from a dashboard row", () => {
    // A row with ONLY an approval (no changes-requested/comments) exercises
    // the fall-through path R5 would otherwise intercept; asserting R9 here
    // pins that the gap is real and its effect is exactly "falls through to
    // the next applicable rule", not a crash or a wrong side.
    const pr: CourtInputs = {
      ...BASE,
      latestReviews: [{ author: "alice", state: "APPROVED", submittedAt: "2026-08-01T00:00:00Z" }],
    };
    expect(deriveCourtForRow(pr, ["octo"]).reason).not.toBe("threads_await_author");
    expect(deriveCourtForRow(pr, ["octo"]).reason).not.toBe("threads_await_reviewers");
  });

  it("a DISMISSED review never wins the `latest` slot over a live reviewer (F18)", () => {
    // The dismissed review is the NEWER of the two by submittedAt — if it
    // won `latest`, its own `stale: false` (no push since) would report as
    // the "fresh" verdict; the live COMMENTED review is actually the STALE
    // one (a push landed after it), which must be what steers R10a/R10b.
    const pr: CourtInputs = {
      ...BASE,
      latestReviews: [
        { author: "alice", state: "COMMENTED", submittedAt: "2026-08-01T00:00:00Z" },
        { author: "bob", state: "DISMISSED", submittedAt: "2026-08-10T00:00:00Z" },
      ],
      lastCommitAt: "2026-08-05T00:00:00Z", // after alice's review, before bob's dismissal
    };
    const verdict = deriveCourtForRow(pr, ["octo"]);
    // R10b ("pushed_after_comments") — alice's COMMENTED review is what
    // `latest` resolves to, and it's stale (the push landed after it). If
    // bob's DISMISSED review had won `latest` instead (it's the NEWER
    // submittedAt), it would report `stale: false` (nothing pushed after
    // Aug 10th) and produce R10a ("commented") instead — a live reviewer's
    // real staleness masked by a dismissed one's irrelevant timestamp.
    expect(verdict.reason).toBe("pushed_after_comments");
    expect(verdict.side).toBe("reviewers");
    expect(verdict.who).toEqual(["alice"]);
  });

  it("a dismissed-only review falls through to R12", () => {
    const pr: CourtInputs = {
      ...BASE,
      latestReviews: [{ author: "alice", state: "DISMISSED", submittedAt: "2026-08-01T00:00:00Z" }],
    };
    const verdict = deriveCourtForRow(pr, ["octo"]);
    expect(verdict.reason).toBe("dismissed");
  });
});
