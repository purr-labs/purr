import { describe, expect, it } from "vitest";
import type { PrActivityPayload } from "@purr/api-types";

import {
  fixtureRef,
  makeChecksPayload,
  makeChecksRollup,
  makeLifecycle,
  makeReview,
  makeReviewer,
  makeReviewState,
  makeSession,
  makeThread,
} from "../test/fixtures.tsx";
import { buildTabCard, truncateBranchHead, type TabCardInputs } from "./tabCard.ts";

const NOW = Date.parse("2026-09-02T12:00:00Z");

const activityPayload = (overrides: Partial<PrActivityPayload> = {}): PrActivityPayload => ({
  updatedAt: "2026-09-02T10:00:00Z",
  headOid: "aaa",
  checksOverall: "none",
  events: [],
  ...overrides,
});

const emptyActivity: PrActivityPayload = {
  updatedAt: "",
  headOid: "",
  checksOverall: "none",
  events: [],
};

const baseInputs = (overrides: Partial<TabCardInputs> = {}): TabCardInputs => ({
  ref: fixtureRef,
  viewerLogin: null,
  active: false,
  now: NOW,
  ...overrides,
});

describe("buildTabCard — full inputs (§1.2's line order)", () => {
  it("renders every slot in the design's exact order", () => {
    const session = makeSession({
      pr: {
        ...makeSession().pr,
        title: "Add widgets to the settings modal",
        author: "alice",
        headRefName: "feat/widgets",
        baseRefName: "main",
        additions: 412,
        deletions: 38,
        state: "OPEN",
        isDraft: false,
        review: makeReviewState({
          decision: "approved",
          approvedBy: ["bob"],
          awaiting: ["carol"],
          reviewers: [
            makeReviewer({ login: "bob", state: "APPROVED", submittedAt: "2026-09-02T09:00:00Z" }),
            makeReviewer({ login: "carol", state: "REQUESTED" }),
          ],
          latest: {
            login: "bob",
            state: "APPROVED",
            submittedAt: "2026-09-02T09:00:00Z",
            stale: false,
          },
        }),
        checks: makeChecksRollup({
          overall: "success",
          checks: [
            {
              name: "build",
              status: "COMPLETED",
              conclusion: "SUCCESS",
              url: "",
              startedAt: null,
              completedAt: null,
            },
          ],
        }),
        lifecycle: makeLifecycle(),
      },
      headFiles: [
        {
          status: "modified",
          oldPath: "a",
          path: "a",
          blob: "a",
          reviewed: true,
          additions: 1,
          deletions: 1,
          generated: false,
        },
        {
          status: "modified",
          oldPath: "b",
          path: "b",
          blob: "b",
          reviewed: false,
          additions: 1,
          deletions: 1,
          generated: false,
        },
      ],
      summary: { total: 14, reviewed: 6, remaining: 8 },
      viewerLogin: "octocat",
    });
    const review = makeReview({
      threads: [makeThread({ isResolved: false }), makeThread({ id: "t2", isResolved: true })],
    });
    const now = NOW;
    const model = buildTabCard(
      baseInputs({
        session,
        sessionAt: now - 1000,
        review,
        reviewAt: now - 1000,
        checks: makeChecksPayload({
          checks: session.pr.checks,
          review: session.pr.review,
          lifecycle: session.pr.lifecycle,
          prState: "OPEN",
          isDraft: false,
        }),
        checksAt: now - 1000,
        activity: activityPayload({ prState: "OPEN", isDraft: false, checksOverall: "success" }),
        viewerLogin: "octocat",
        active: true,
        now,
      }),
    );

    expect(model.title).toBe("Add widgets to the settings modal");
    expect(model.identity.ref).toBe("octo/purr#7");
    expect(model.identity.chip).toEqual({ label: "open", kind: "open" });
    expect(model.identity.author).toBe("alice");
    expect(model.identity.branches).toEqual({ head: "feat/widgets", base: "main" });
    expect(model.size).toEqual({ additions: 412, deletions: 38, files: 2, reviewed: 6, total: 14 });
    expect(model.verdict?.text).toContain("bob");
    expect(model.checks).toBe("✓ checks 1/1");
    expect(model.threads).toBe("1 unresolved thread");
    expect(model.activity).toContain("updated");
    expect(model.openToLoad).toBe(false);
  });
});

describe("buildTabCard — no cache at all (never activated, restored, server restarted)", () => {
  it("shows the ref-only identity plus 'open to load details', nothing else", () => {
    const model = buildTabCard(baseInputs({ activity: emptyActivity }));
    expect(model.title).toBeUndefined();
    expect(model.identity).toEqual({
      ref: "octo/purr#7",
      chip: undefined,
      author: undefined,
      branches: undefined,
    });
    expect(model.size).toBeUndefined();
    expect(model.verdict).toBeUndefined();
    expect(model.court).toBeUndefined();
    expect(model.checks).toBeUndefined();
    expect(model.threads).toBeUndefined();
    expect(model.activity).toBeUndefined();
    expect(model.openToLoad).toBe(true);
    expect(model.unseen).toEqual([]);
  });
});

describe("buildTabCard — no cache, but the server still tracks the PR (§2.2's same-process case)", () => {
  it("shows the chip, coarse checks, updated, and open-to-load — nothing session-only", () => {
    const model = buildTabCard(
      baseInputs({
        activity: activityPayload({ prState: "OPEN", isDraft: true, checksOverall: "failure" }),
      }),
    );
    expect(model.identity.chip).toEqual({ label: "draft", kind: "draft" });
    expect(model.checks).toBe("✗ checks failing");
    expect(model.activity).toContain("updated");
    expect(model.openToLoad).toBe(true);
    expect(model.size).toBeUndefined();
    expect(model.verdict).toBeUndefined();
    expect(model.court).toBeUndefined();
  });
});

describe("buildTabCard — activity's prState overrides a stale cached session", () => {
  it("MERGED from activity wins over session's OPEN — chip merged, court dropped, merged-by line", () => {
    const session = makeSession({
      pr: {
        ...makeSession().pr,
        state: "OPEN",
        lifecycle: {
          merged: { by: "bob", at: "2026-09-02T08:00:00Z", commitOid: "abc1234", into: "main" },
          closedAt: "2026-09-02T08:00:00Z",
        },
        review: makeReviewState({
          decision: "approved",
          approvedBy: ["bob"],
          reviewers: [makeReviewer({ login: "bob", state: "APPROVED" })],
        }),
      },
    });
    const model = buildTabCard(
      baseInputs({
        session,
        sessionAt: NOW - 1000,
        review: makeReview(),
        reviewAt: NOW - 1000,
        activity: activityPayload({ prState: "MERGED", isDraft: false }),
      }),
    );
    expect(model.identity.chip).toEqual({ label: "merged", kind: "merged" });
    expect(model.court).toBeUndefined();
    expect(model.activity).toBe("merged by bob into main · 4h ago");
  });
});

/** A session whose reviewer set is a single approval from `login` — shared
 * by the freshness tests below, which only differ in which of `session`/
 * `checks` carries which approver. */
const sessionApprovedBy = (login: string) =>
  makeSession({
    pr: {
      ...makeSession().pr,
      review: makeReviewState({
        decision: "approved",
        approvedBy: [login],
        reviewers: [makeReviewer({ login, state: "APPROVED" })],
      }),
    },
  });

describe("buildTabCard — freshness: pr-checks vs session", () => {
  it("a newer pr-checks payload drives the verdict over an older session", () => {
    const model = buildTabCard(
      baseInputs({
        session: sessionApprovedBy("alice"),
        sessionAt: NOW - 10_000,
        checks: makeChecksPayload({
          review: makeReviewState({
            decision: "approved",
            approvedBy: ["carol"],
            reviewers: [makeReviewer({ login: "carol", state: "APPROVED" })],
          }),
        }),
        checksAt: NOW - 1_000,
      }),
    );
    expect(model.verdict?.text).toContain("carol");
  });

  it("an older pr-checks payload loses to a newer session", () => {
    const model = buildTabCard(
      baseInputs({
        session: sessionApprovedBy("alice"),
        sessionAt: NOW - 1_000,
        checks: makeChecksPayload({
          review: makeReviewState({
            decision: "approved",
            approvedBy: ["carol"],
            reviewers: [makeReviewer({ login: "carol", state: "APPROVED" })],
          }),
        }),
        checksAt: NOW - 10_000,
      }),
    );
    expect(model.verdict?.text).toContain("alice");
  });
});

describe("buildTabCard — activity checksOverall disagrees with the chosen rollup", () => {
  it("falls back to the coarse form, no counts", () => {
    const model = buildTabCard(
      baseInputs({
        session: makeSession({
          pr: { ...makeSession().pr, checks: makeChecksRollup({ overall: "success", checks: [] }) },
        }),
        sessionAt: NOW - 1000,
        activity: activityPayload({ checksOverall: "failure" }),
      }),
    );
    expect(model.checks).toBe("✗ checks failing");
  });
});

describe("buildTabCard — viewer-relative wording", () => {
  it("names the viewer 'you' in the verdict and 'your court' in the court", () => {
    // A pending review request naming the viewer: purr's own decision table
    // (R7) keeps the ball in the REVIEWERS' court while a request is
    // outstanding, and the viewer IS the one it's awaiting — unlike an
    // "approved" verdict (R9), which hands the ball back to the AUTHOR.
    const session = makeSession({
      pr: {
        ...makeSession().pr,
        author: "alice",
        review: makeReviewState({
          decision: "requested",
          awaiting: ["octocat"],
          reviewers: [makeReviewer({ login: "octocat", state: "REQUESTED" })],
        }),
      },
    });
    const model = buildTabCard(
      baseInputs({
        session,
        sessionAt: NOW - 1000,
        review: makeReview(),
        reviewAt: NOW - 1000,
        viewerLogin: "octocat",
      }),
    );
    expect(model.verdict?.text).toContain("you");
    expect(model.court).toBe("your court");
  });
});

describe("buildTabCard — stale verdict", () => {
  it("appends the word 'stale' when reviewPillStale is true", () => {
    const session = makeSession({
      pr: {
        ...makeSession().pr,
        review: makeReviewState({
          decision: "approved",
          approvedBy: ["bob"],
          reviewers: [makeReviewer({ login: "bob", state: "APPROVED", stale: true })],
        }),
      },
    });
    const model = buildTabCard(baseInputs({ session, sessionAt: NOW - 1000 }));
    expect(model.verdict?.stale).toBe(true);
    expect(model.verdict?.text.endsWith("stale")).toBe(true);
  });
});

describe("buildTabCard — progress omitted when total is 0", () => {
  it("still shows headFiles.length but drops reviewed/total", () => {
    const session = makeSession({
      headFiles: [
        {
          status: "modified",
          oldPath: "a",
          path: "a",
          blob: "a",
          reviewed: false,
          additions: 1,
          deletions: 1,
          generated: false,
        },
      ],
      summary: { total: 0, reviewed: 0, remaining: 0 },
    });
    const model = buildTabCard(baseInputs({ session, sessionAt: NOW - 1000 }));
    expect(model.size?.files).toBe(1);
    expect(model.size?.reviewed).toBeUndefined();
    expect(model.size?.total).toBeUndefined();
  });
});

describe("buildTabCard — unresolved threads", () => {
  it("says 'no unresolved threads' when the review payload is present with zero unresolved", () => {
    const model = buildTabCard(baseInputs({ review: makeReview({ threads: [] }) }));
    expect(model.threads).toBe("no unresolved threads");
  });

  it("drops the threads half entirely when the review payload is absent", () => {
    const model = buildTabCard(baseInputs({}));
    expect(model.threads).toBeUndefined();
  });
});

describe("buildTabCard — unseen lines capped at 3", () => {
  it("caps at 3, counts the remainder in `more`, keeps the fallback line otherwise", () => {
    const mark = {
      seenAt: "2026-09-02T00:00:00Z",
      updatedAt: "2026-09-02T00:00:00Z",
      headOid: "aaa",
    };
    const events = Array.from({ length: 5 }, (_, i) => ({
      type: "commits" as const,
      at: `2026-09-02T0${i + 1}:00:00Z`,
      from: "aaa",
      to: `bbb${i}`,
    }));
    const model = buildTabCard(baseInputs({ activity: activityPayload({ events }), mark }));
    expect(model.unseen).toHaveLength(3);
    expect(model.more).toBe(2);
  });

  it("falls back to the generic 'updated since you last looked' line when the ring is empty but the head moved", () => {
    const mark = {
      seenAt: "2026-09-02T00:00:00Z",
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "aaa",
    };
    const model = buildTabCard(
      baseInputs({
        activity: activityPayload({ headOid: "bbb", updatedAt: "2026-09-02T05:00:00Z" }),
        mark,
      }),
    );
    expect(model.unseen).toEqual(["updated since you last looked"]);
    expect(model.more).toBe(0);
  });
});

describe("buildTabCard — the staleness footer (§2.4)", () => {
  it("appears on an inactive tab when the newest used cache entry is over 5 minutes old", () => {
    const model = buildTabCard(
      baseInputs({
        session: makeSession(),
        sessionAt: NOW - 6 * 60_000,
        active: false,
      }),
    );
    expect(model.staleAs).toBe("6m ago");
  });

  it("does not appear when the newest used cache entry is under 5 minutes old", () => {
    const model = buildTabCard(
      baseInputs({ session: makeSession(), sessionAt: NOW - 2 * 60_000, active: false }),
    );
    expect(model.staleAs).toBeUndefined();
  });

  it("never appears for the active tab, no matter how old the cache is", () => {
    const model = buildTabCard(
      baseInputs({ session: makeSession(), sessionAt: NOW - 60 * 60_000, active: true }),
    );
    expect(model.staleAs).toBeUndefined();
  });
});

describe("buildTabCard — a failed session query vs. a never-fetched one", () => {
  it("an INACTIVE tab's errored session shows a retry line, not 'open to load details'", () => {
    const model = buildTabCard(baseInputs({ sessionErrored: true, active: false }));
    expect(model.openToLoad).toBe(false);
    expect(model.loadError).toBe("couldn't load — open to retry");
  });

  it("the ACTIVE tab's errored session shows neither line — App.tsx already surfaces it", () => {
    const model = buildTabCard(baseInputs({ sessionErrored: true, active: true }));
    expect(model.openToLoad).toBe(false);
    expect(model.loadError).toBeUndefined();
  });

  it("a never-fetched (not errored) session still shows 'open to load details'", () => {
    const model = buildTabCard(baseInputs({ sessionErrored: false, active: false }));
    expect(model.openToLoad).toBe(true);
    expect(model.loadError).toBeUndefined();
  });

  it("the two lines are mutually exclusive whenever a session IS cached", () => {
    const model = buildTabCard(
      baseInputs({ session: makeSession(), sessionErrored: true, active: false }),
    );
    expect(model.openToLoad).toBe(false);
    expect(model.loadError).toBeUndefined();
  });
});

describe("buildTabCard — freshest ties resolve to pr-checks (§2.1's '≥')", () => {
  it("an identical dataUpdatedAt on both checks and session picks the checks verdict", () => {
    const model = buildTabCard(
      baseInputs({
        session: makeSession({
          pr: {
            ...makeSession().pr,
            review: makeReviewState({
              decision: "approved",
              approvedBy: ["alice"],
              reviewers: [makeReviewer({ login: "alice", state: "APPROVED" })],
            }),
          },
        }),
        sessionAt: NOW,
        checks: makeChecksPayload({
          review: makeReviewState({
            decision: "approved",
            approvedBy: ["carol"],
            reviewers: [makeReviewer({ login: "carol", state: "APPROVED" })],
          }),
        }),
        checksAt: NOW,
      }),
    );
    expect(model.verdict?.text).toContain("carol");
  });
});

describe("buildTabCard — an untracked activity payload's 'none' isn't authoritative", () => {
  it("a real success rollup survives disagreeing with the empty-shape activity payload", () => {
    const model = buildTabCard(
      baseInputs({
        session: makeSession({
          pr: { ...makeSession().pr, checks: makeChecksRollup({ overall: "success", checks: [] }) },
        }),
        sessionAt: NOW - 1000,
        // The untracked empty shape (`Poller.activity`'s own doc) — never
        // observed, not a real "no checks" answer.
        activity: { updatedAt: "", headOid: "", checksOverall: "none", events: [] },
      }),
    );
    expect(model.checks).toBe("✓ checks 0/0");
  });

  it("a TRACKED activity payload's real disagreement still wins (unchanged behavior)", () => {
    const model = buildTabCard(
      baseInputs({
        session: makeSession({
          pr: { ...makeSession().pr, checks: makeChecksRollup({ overall: "success", checks: [] }) },
        }),
        sessionAt: NOW - 1000,
        activity: activityPayload({ checksOverall: "failure" }),
      }),
    );
    expect(model.checks).toBe("✗ checks failing");
  });
});

describe("truncateBranchHead", () => {
  it("leaves a short name untouched", () => {
    expect(truncateBranchHead("feat/widgets")).toBe("feat/widgets");
  });

  it("middle-truncates a long name with an ellipsis", () => {
    const truncated = truncateBranchHead("feat/a-very-long-branch-name-indeed", 20);
    expect(truncated.length).toBe(20);
    expect(truncated).toContain("…");
  });
});
