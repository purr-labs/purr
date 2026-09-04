import { describe, expect, it } from "vitest";
import type { PrLifecyclePayload, ReviewThreadPayload } from "@purr/api-types";

import {
  emptyLifecycle,
  makeComment,
  makeReviewer,
  makeReviewState,
  makeThread,
} from "../test/fixtures.tsx";
import { deriveCourt, type DeriveCourtInput } from "./court.ts";

const AUTHOR = "octocat";

const baseInput = (overrides: Partial<DeriveCourtInput> = {}): DeriveCourtInput => ({
  review: makeReviewState(),
  prState: "OPEN",
  isDraft: false,
  lifecycle: emptyLifecycle,
  threads: [],
  author: AUTHOR,
  viewerLogin: null,
  ...overrides,
});

/** A thread whose LAST substantive comment is `lastAuthor`'s, root comment
 * by `rootAuthor` (defaults to `lastAuthor` for a single-comment thread). */
const thread = (
  rootAuthor: string,
  lastAuthor: string = rootAuthor,
  overrides: Partial<ReviewThreadPayload> = {},
): ReviewThreadPayload =>
  makeThread({
    comments:
      rootAuthor === lastAuthor
        ? [makeComment({ author: rootAuthor })]
        : [makeComment({ author: rootAuthor }), makeComment({ author: lastAuthor })],
    ...overrides,
  });

describe("deriveCourt — §3.3 decision table, one row per test", () => {
  it("R1: merged → nobody, why names who/where/when", () => {
    const lifecycle: PrLifecyclePayload = {
      merged: { by: "octocat", at: "2026-08-31T17:46:38Z", commitOid: "66fbcf3", into: "main" },
      closedAt: "2026-08-31T17:46:38Z",
    };
    const verdict = deriveCourt(baseInput({ prState: "MERGED", lifecycle }));
    expect(verdict.side).toBe("nobody");
    expect(verdict.reason).toBe("merged");
    expect(verdict.why).toContain("Merged by octocat into main");
  });

  it("R2: closed (without merging) → nobody", () => {
    const lifecycle: PrLifecyclePayload = { merged: null, closedAt: "2026-08-31T18:00:00Z" };
    const verdict = deriveCourt(baseInput({ prState: "CLOSED", lifecycle }));
    expect(verdict.side).toBe("nobody");
    expect(verdict.reason).toBe("closed");
    expect(verdict.why).toContain("Closed");
  });

  it("R3: draft → author", () => {
    const verdict = deriveCourt(baseInput({ isDraft: true }));
    expect(verdict.side).toBe("author");
    expect(verdict.reason).toBe("draft");
    expect(verdict.why).toContain("Draft");
  });

  it("R4: fresh (non-stale) CHANGES_REQUESTED → author", () => {
    const review = makeReviewState({
      reviewers: [makeReviewer({ login: "carol", state: "CHANGES_REQUESTED", stale: false })],
    });
    const verdict = deriveCourt(baseInput({ review }));
    expect(verdict.side).toBe("author");
    expect(verdict.reason).toBe("changes_requested");
    expect(verdict.why).toContain("carol requested changes");
  });

  it("R5: unresolved threads awaiting the author's reply → author", () => {
    const verdict = deriveCourt(baseInput({ threads: [thread("alice", "alice")] }));
    expect(verdict.side).toBe("author");
    expect(verdict.reason).toBe("threads_await_author");
    expect(verdict.why).toContain("1 unresolved thread");
  });

  it("R6: a stale CHANGES_REQUESTED (author pushed since) → reviewers, that reviewer", () => {
    const review = makeReviewState({
      reviewers: [makeReviewer({ login: "carol", state: "CHANGES_REQUESTED", stale: true })],
    });
    const verdict = deriveCourt(baseInput({ review }));
    expect(verdict.side).toBe("reviewers");
    expect(verdict.who).toEqual(["carol"]);
    expect(verdict.reason).toBe("rereview_after_push");
    expect(verdict.why).toContain("carol needs to re-review");
  });

  it("R7: pending review requests → reviewers, the awaiting logins", () => {
    const review = makeReviewState({ awaiting: ["alice"] });
    const verdict = deriveCourt(baseInput({ review }));
    expect(verdict.side).toBe("reviewers");
    expect(verdict.who).toEqual(["alice"]);
    expect(verdict.reason).toBe("requested");
    expect(verdict.why).toContain("Review requested from alice");
  });

  it("R7: also names an existing approval in the why-line", () => {
    const review = makeReviewState({
      awaiting: ["alice"],
      approvedBy: ["bob"],
      reviewers: [
        makeReviewer({ login: "alice", state: "REQUESTED" }),
        makeReviewer({ login: "bob", state: "APPROVED" }),
      ],
    });
    const verdict = deriveCourt(baseInput({ review }));
    expect(verdict.why).toContain("bob approved.");
  });

  it("R8: unresolved threads the author replied in → reviewers, the root authors", () => {
    const verdict = deriveCourt(baseInput({ threads: [thread("alice", AUTHOR)] }));
    expect(verdict.side).toBe("reviewers");
    expect(verdict.who).toEqual(["alice"]);
    expect(verdict.reason).toBe("threads_await_reviewers");
    expect(verdict.why).toContain("Author replied in 1 unresolved thread");
  });

  it("R9: approved (fresh) → author, 'ready to merge'", () => {
    const review = makeReviewState({
      reviewers: [makeReviewer({ login: "alice", state: "APPROVED", stale: false })],
    });
    const verdict = deriveCourt(baseInput({ review }));
    expect(verdict.side).toBe("author");
    expect(verdict.reason).toBe("approved");
    expect(verdict.why).toContain("ready to merge");
  });

  it("R9: approved but stale (pushed since) → author, 'approved_stale'", () => {
    const review = makeReviewState({
      reviewers: [makeReviewer({ login: "alice", state: "APPROVED", stale: true })],
    });
    const verdict = deriveCourt(baseInput({ review }));
    expect(verdict.side).toBe("author");
    expect(verdict.reason).toBe("approved_stale");
    expect(verdict.why).toContain("before the latest push");
  });

  it("R10a: comments only, but pushed since the newest one → reviewers", () => {
    const review = makeReviewState({
      reviewers: [makeReviewer({ login: "dave", state: "COMMENTED", stale: false })],
      latest: {
        login: "dave",
        state: "COMMENTED",
        submittedAt: "2026-08-31T00:00:00Z",
        stale: true,
      },
    });
    const verdict = deriveCourt(baseInput({ review }));
    expect(verdict.side).toBe("reviewers");
    expect(verdict.reason).toBe("pushed_after_comments");
    expect(verdict.why).toContain("no verdict yet");
  });

  it("R10b: comments only, nothing pushed since → author, 'no response yet'", () => {
    const review = makeReviewState({
      reviewers: [makeReviewer({ login: "dave", state: "COMMENTED", stale: false })],
    });
    const verdict = deriveCourt(baseInput({ review }));
    expect(verdict.side).toBe("author");
    expect(verdict.reason).toBe("commented");
    expect(verdict.why).toContain("dave commented");
    expect(verdict.why).toContain("no response yet");
  });

  it("R11: no reviewers, no reviews → author, 'no reviewers yet'", () => {
    const verdict = deriveCourt(baseInput());
    expect(verdict.side).toBe("author");
    expect(verdict.reason).toBe("no_reviewers");
  });

  it("R12: fallback — dismissed-only reviews never affect earlier rules, but still surface here", () => {
    const review = makeReviewState({
      dismissed: ["carol"],
      reviewers: [makeReviewer({ login: "carol", state: "DISMISSED" })],
    });
    const verdict = deriveCourt(baseInput({ review }));
    expect(verdict.side).toBe("author");
    expect(verdict.reason).toBe("dismissed");
    expect(verdict.why).toContain("carol's review was dismissed");
  });
});

describe("deriveCourt — ordering: earlier rules win when multiple conditions hold", () => {
  it("R4 beats R5: fresh changes-requested wins over an author-awaiting thread", () => {
    const review = makeReviewState({
      reviewers: [makeReviewer({ login: "carol", state: "CHANGES_REQUESTED", stale: false })],
    });
    const verdict = deriveCourt(baseInput({ review, threads: [thread("alice", "alice")] }));
    expect(verdict.reason).toBe("changes_requested");
  });

  it("R5 beats R6: an author-awaiting thread wins over a stale changes-requested reviewer", () => {
    const review = makeReviewState({
      reviewers: [makeReviewer({ login: "carol", state: "CHANGES_REQUESTED", stale: true })],
    });
    const verdict = deriveCourt(baseInput({ review, threads: [thread("alice", "alice")] }));
    expect(verdict.reason).toBe("threads_await_author");
  });

  it("R6 beats R7: a stale changes-requested reviewer wins over a pending review request", () => {
    const review = makeReviewState({
      awaiting: ["bob"],
      reviewers: [
        makeReviewer({ login: "carol", state: "CHANGES_REQUESTED", stale: true }),
        makeReviewer({ login: "bob", state: "REQUESTED" }),
      ],
    });
    const verdict = deriveCourt(baseInput({ review }));
    expect(verdict.reason).toBe("rereview_after_push");
  });
});

describe("deriveCourt — §3.4 phrasing by viewer role", () => {
  const approvedByAlice = makeReviewState({
    reviewers: [makeReviewer({ login: "alice", state: "APPROVED", stale: false })],
  });

  it.each([
    ["author", AUTHOR, true, "your court"],
    ["reviewer (in the reviewer set, not the author)", "alice", false, "octocat's court"],
    ["observer (known, not author or reviewer)", "stranger", false, "octocat's court"],
    ["unknown (viewerLogin null)", null, false, "octocat's court"],
  ] as const)(
    "side=author, viewer is %s → headline %j",
    (_label, viewerLogin, expectedYours, expectedHeadline) => {
      const verdict = deriveCourt(baseInput({ review: approvedByAlice, viewerLogin }));
      expect(verdict.side).toBe("author");
      expect(verdict.headline).toBe(expectedHeadline);
      expect(verdict.yours).toBe(expectedYours);
    },
  );

  const requestedFromAlice = makeReviewState({
    awaiting: ["alice"],
    reviewers: [
      makeReviewer({ login: "alice", state: "REQUESTED" }),
      makeReviewer({ login: "bob", state: "APPROVED" }),
    ],
  });

  it.each([
    ["the viewer IS in `who`", "alice", true, "your court"],
    ["the viewer is the author", AUTHOR, false, "alice's court"],
    ["the viewer is a reviewer NOT in `who`", "bob", false, "alice's court"],
    ["the viewer is unknown", null, false, "alice's court"],
  ] as const)(
    "side=reviewers, %s → headline %j",
    (_label, viewerLogin, expectedYours, expectedHeadline) => {
      const verdict = deriveCourt(baseInput({ review: requestedFromAlice, viewerLogin }));
      expect(verdict.side).toBe("reviewers");
      expect(verdict.headline).toBe(expectedHeadline);
      expect(verdict.yours).toBe(expectedYours);
    },
  );

  it("side=reviewers with several names in `who` → 'reviewers' court'", () => {
    const review = makeReviewState({ awaiting: ["alice", "bob"] });
    const verdict = deriveCourt(baseInput({ review, viewerLogin: AUTHOR }));
    expect(verdict.headline).toBe("reviewers' court");
  });

  it("never says 'your' when viewerLogin is null, on either side", () => {
    expect(deriveCourt(baseInput({ review: approvedByAlice, viewerLogin: null })).yours).toBe(
      false,
    );
    expect(deriveCourt(baseInput({ review: requestedFromAlice, viewerLogin: null })).yours).toBe(
      false,
    );
  });

  it("nudges the author toward the review pill when the ball is in the reviewers' court", () => {
    const verdict = deriveCourt(baseInput({ review: requestedFromAlice, viewerLogin: AUTHOR }));
    expect(verdict.why).toContain("Nudge: re-request from the review pill.");
  });

  it("never nudges a non-author viewer", () => {
    const verdict = deriveCourt(baseInput({ review: requestedFromAlice, viewerLogin: "alice" }));
    expect(verdict.why).not.toContain("Nudge");
  });
});
