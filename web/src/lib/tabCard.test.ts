import { describe, expect, it } from "vitest";
import type { PrActivityPayload, PrIdentity } from "@purr/api-types";

import {
  fixtureRef,
  makeCheckStatus,
  makeChecksPayload,
  makeChecksRollup,
  makeLifecycle,
  makeReview,
  makeReviewer,
  makeReviewState,
  makeSession,
  makeThread,
} from "../test/fixtures.tsx";
import { reviewPillPartLabel } from "./reviewPill.ts";
import { sessionSince } from "./sessionRow.ts";
import { youOf } from "./you.ts";
import {
  buildTabCard,
  truncateBranchHead,
  type TabCardInputs,
  type TabCardModel,
} from "./tabCard.ts";

/** The verdict line in words, as the card's text reads it. */
const verdictText = (model: TabCardModel): string | undefined =>
  model.verdict?.parts.map(reviewPillPartLabel).join(" · ");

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

// One identity unless a test says otherwise: the set is the strip login's.
const baseInputs = (overrides: Partial<TabCardInputs> = {}): TabCardInputs => ({
  ref: fixtureRef,
  viewerLogin: null,
  you: youOf(undefined, overrides.viewerLogin ?? null),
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
            makeCheckStatus({
              name: "build",
              status: "COMPLETED",
              conclusion: "SUCCESS",
              url: "",
            }),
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
      summary: {
        total: 14,
        reviewed: 6,
        remaining: 8,
        size: { total: 0, reviewed: 0 },
        sizeExcludingGenerated: { total: 0, reviewed: 0 },
        changedSinceReview: [],
        unplacedReviews: 0,
        carryOver: null,
        mode: "shown" as const,
      },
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
    expect(model.size).toEqual({
      additions: 412,
      deletions: 38,
      files: 2,
      summary: {
        total: 14,
        reviewed: 6,
        remaining: 8,
        size: { total: 0, reviewed: 0 },
        sizeExcludingGenerated: { total: 0, reviewed: 0 },
        changedSinceReview: [],
        unplacedReviews: 0,
        carryOver: null,
        mode: "shown",
      },
    });
    expect(verdictText(model)).toContain("bob");
    expect(model.checks).toEqual({ mark: "checks_success", text: "checks 1/1" });
    expect(model.threads).toBe("1 unresolved thread");
    expect(model.activity).toContain("updated");
    expect(model.staleAs).toBeUndefined();
  });
});

/* -------------------------------------------------------- T0: the ref alone */

describe("buildTabCard — T0: nothing at all (no snapshot, no cache, untracked)", () => {
  it("renders the ref and NOTHING else — no placeholder sentence", () => {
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
    expect(model.staleAs).toBeUndefined();
    expect(model.loadError).toBeUndefined();
    expect(model.unseen).toEqual([]);
  });
});

describe("buildTabCard — T2 without a snapshot: tracked activity is all there is", () => {
  it("shows the chip, coarse checks and `updated …` — nothing session-only, and no footer", () => {
    const model = buildTabCard(
      baseInputs({
        activity: activityPayload({ prState: "OPEN", isDraft: true, checksOverall: "failure" }),
      }),
    );
    expect(model.identity.chip).toEqual({ label: "draft", kind: "draft" });
    expect(model.checks).toEqual({ mark: "checks_failure", text: "checks failing" });
    expect(model.activity).toContain("updated");
    expect(model.title).toBeUndefined();
    expect(model.identity.author).toBeUndefined();
    expect(model.size).toBeUndefined();
    expect(model.verdict).toBeUndefined();
    expect(model.court).toBeUndefined();
    // Live activity is never a footer source: it is fresh by construction.
    expect(model.staleAs).toBeUndefined();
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

  it("a stacked PR's merged-by line reports the stack's trunk, not the layer's own base", () => {
    const session = makeSession({
      pr: {
        ...makeSession().pr,
        state: "OPEN",
        lifecycle: {
          merged: { by: "bob", at: "2026-09-02T08:00:00Z", commitOid: "abc1234", into: "layer-1" },
          closedAt: "2026-09-02T08:00:00Z",
        },
        review: makeReviewState({
          decision: "approved",
          approvedBy: ["bob"],
          reviewers: [makeReviewer({ login: "bob", state: "APPROVED" })],
        }),
      },
    });
    const identity: PrIdentity = {
      title: "Add widgets",
      stack: { key: "S1", number: 9, size: 3, position: 2, baseRefName: "main", layers: [] },
      asOf: new Date(NOW).toISOString(),
    };
    const model = buildTabCard(
      baseInputs({
        session,
        sessionAt: NOW - 1000,
        review: makeReview(),
        reviewAt: NOW - 1000,
        activity: activityPayload({ prState: "MERGED", isDraft: false }),
        identity,
      }),
    );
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
    expect(verdictText(model)).toContain("carol");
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
    expect(verdictText(model)).toContain("alice");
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
    expect(model.checks).toEqual({ mark: "checks_failure", text: "checks failing" });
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
    expect(verdictText(model)).toContain("you");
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
    expect(verdictText(model)).toBe("approved by bob · stale");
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
      summary: {
        total: 0,
        reviewed: 0,
        remaining: 0,
        size: { total: 0, reviewed: 0 },
        sizeExcludingGenerated: { total: 0, reviewed: 0 },
        changedSinceReview: [],
        unplacedReviews: 0,
        carryOver: null,
        mode: "shown",
      },
    });
    const model = buildTabCard(baseInputs({ session, sessionAt: NOW - 1000 }));
    expect(model.size?.files).toBe(1);
    expect(model.size?.summary?.total).toBe(0);
    expect(model.size?.summary?.reviewed).toBe(0);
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
    expect(model.unseen).toEqual([{ mark: "updated", text: "updated since you last looked" }]);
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

describe("buildTabCard — a failed session query", () => {
  it("an INACTIVE tab's errored session shows the retry line", () => {
    const model = buildTabCard(baseInputs({ sessionErrored: true, active: false }));
    expect(model.loadError).toBe("couldn't load — open to retry");
  });

  it("the ACTIVE tab's errored session shows no line — App.tsx already surfaces it", () => {
    const model = buildTabCard(baseInputs({ sessionErrored: true, active: true }));
    expect(model.loadError).toBeUndefined();
  });

  it("a never-fetched (not errored) session earns no line at all — that is a TIER, not a defect", () => {
    const model = buildTabCard(baseInputs({ sessionErrored: false, active: false }));
    expect(model.loadError).toBeUndefined();
  });

  it("no retry line whenever a session IS cached", () => {
    const model = buildTabCard(
      baseInputs({ session: makeSession(), sessionErrored: true, active: false }),
    );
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
    expect(verdictText(model)).toContain("carol");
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
    expect(model.checks).toEqual({ mark: "checks_success", text: "checks 0/0" });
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
    expect(model.checks).toEqual({ mark: "checks_failure", text: "checks failing" });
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

/* ------------------------------------------------ T1-T3: the snapshot tiers */

const snapshot = (overrides: Partial<PrIdentity> = {}): PrIdentity => ({
  title: "Add widgets to the settings modal",
  author: "alice",
  state: "OPEN",
  isDraft: true,
  headRefName: "feat/widgets",
  baseRefName: "main",
  updatedAt: "2026-09-02T10:00:00Z",
  asOf: new Date(NOW - 60_000).toISOString(),
  ...overrides,
});

describe("buildTabCard — T1: a snapshot and nothing else", () => {
  it("renders title, chip, author, branches and `updated …` from the snapshot alone", () => {
    const model = buildTabCard(baseInputs({ identity: snapshot(), activity: emptyActivity }));
    expect(model.title).toBe("Add widgets to the settings modal");
    expect(model.identity.chip).toEqual({ label: "draft", kind: "draft" });
    expect(model.identity.author).toBe("alice");
    expect(model.identity.branches).toEqual({ head: "feat/widgets", base: "main" });
    expect(model.activity).toBe("updated 2h ago");
    // Confirmed a minute ago: nothing stale about it.
    expect(model.staleAs).toBeUndefined();
    // Session-only slots stay empty — this tab has never been opened here.
    expect(model.size).toBeUndefined();
    expect(model.verdict).toBeUndefined();
    expect(model.court).toBeUndefined();
    expect(model.threads).toBeUndefined();
  });

  it("goes stale by its own asOf, and never on the active tab", () => {
    const stale = snapshot({ asOf: new Date(NOW - 2 * 60 * 60_000).toISOString() });
    expect(buildTabCard(baseInputs({ identity: stale })).staleAs).toBe("2h ago");
    expect(buildTabCard(baseInputs({ identity: stale, active: true })).staleAs).toBeUndefined();
  });

  it("a MERGED snapshot with no lifecycle renders the chip and a plain `updated …`", () => {
    const model = buildTabCard(baseInputs({ identity: snapshot({ state: "MERGED" }) }));
    expect(model.identity.chip).toEqual({ label: "merged", kind: "merged" });
    expect(model.activity).toBe("updated 2h ago");
    expect(model.activity).not.toContain("merged by");
  });

  it("the saved-title fallback shape (title + asOf only) is a title line and nothing more", () => {
    const model = buildTabCard(
      baseInputs({
        identity: {
          title: "A title from the last session build",
          asOf: new Date(NOW).toISOString(),
        },
      }),
    );
    expect(model.title).toBe("A title from the last session build");
    expect(model.identity.ref).toBe("octo/purr#7");
    expect(model.identity.chip).toBeUndefined();
    expect(model.identity.author).toBeUndefined();
    expect(model.identity.branches).toBeUndefined();
    expect(model.activity).toBeUndefined();
  });

  it("a ghost author (null) drops the author slot, and a half branch pair drops the line", () => {
    const model = buildTabCard(
      baseInputs({
        identity: snapshot({ author: null, baseRefName: undefined }),
      }),
    );
    expect(model.identity.author).toBeUndefined();
    expect(model.identity.branches).toBeUndefined();
  });

  it("coexists with an inactive tab's failed session: both the title and the retry line", () => {
    const model = buildTabCard(
      baseInputs({ identity: snapshot(), sessionErrored: true, active: false }),
    );
    expect(model.title).toBe("Add widgets to the settings modal");
    expect(model.loadError).toBe("couldn't load — open to retry");
  });

  it("shows diff size from identity when no session is cached, and lets a fresher identity beat a stale session", () => {
    const unloaded = buildTabCard(
      baseInputs({
        identity: snapshot({ additions: 120, deletions: 45, changedFiles: 4 }),
      }),
    );
    expect(unloaded.size).toEqual({ additions: 120, deletions: 45, files: 4 });

    const staleSession = makeSession({
      pr: { ...makeSession().pr, additions: 10, deletions: 2 },
    });
    const fresherIdentity = snapshot({
      additions: 510,
      deletions: 18,
      changedFiles: 8,
      asOf: new Date(NOW - 10_000).toISOString(),
    });
    const refreshed = buildTabCard(
      baseInputs({
        identity: fresherIdentity,
        session: staleSession,
        sessionAt: NOW - 600_000,
      }),
    );
    expect(refreshed.size?.additions).toBe(510);
    expect(refreshed.size?.deletions).toBe(18);
    expect(refreshed.size?.files).toBe(8);
  });
});

describe("buildTabCard — T2: a snapshot plus live activity", () => {
  it("the live state and the live title both win over the snapshot's", () => {
    const model = buildTabCard(
      baseInputs({
        identity: snapshot({ state: "OPEN", title: "The old title" }),
        activity: activityPayload({
          prState: "MERGED",
          isDraft: false,
          title: "Renamed upstream",
          checksOverall: "success",
        }),
      }),
    );
    expect(model.identity.chip).toEqual({ label: "merged", kind: "merged" });
    expect(model.title).toBe("Renamed upstream");
    expect(model.checks).toEqual({ mark: "checks_success", text: "checks passing" });
    // The snapshot is still the only NON-live source, so it alone dates the footer.
    expect(model.staleAs).toBeUndefined();
  });

  it("an UNTRACKED activity payload's title is not an answer — the snapshot's stands", () => {
    const model = buildTabCard(
      baseInputs({
        identity: snapshot({ title: "From the snapshot" }),
        activity: { ...emptyActivity, title: "" },
      }),
    );
    expect(model.title).toBe("From the snapshot");
  });
});

/** A session whose PR facts are all distinguishable from `snapshot()`'s, so a
 * per-field "which source won" assertion is unambiguous. */
const sessionTitled = (title: string) =>
  makeSession({
    pr: {
      ...makeSession().pr,
      title,
      author: "bob",
      headRefName: "feat/from-session",
      baseRefName: "trunk",
    },
  });

describe("buildTabCard — T3: newer of snapshot / session wins, per field", () => {
  it("a snapshot newer than the session drives the title, author and branches", () => {
    const model = buildTabCard(
      baseInputs({
        session: sessionTitled("Title A (session)"),
        sessionAt: NOW - 60 * 60_000,
        identity: snapshot({
          title: "Title B (snapshot)",
          asOf: new Date(NOW - 5 * 60_000).toISOString(),
        }),
      }),
    );
    expect(model.title).toBe("Title B (snapshot)");
    expect(model.identity.author).toBe("alice");
    expect(model.identity.branches).toEqual({ head: "feat/widgets", base: "main" });
  });

  it("a session newer than the snapshot drives them instead", () => {
    const model = buildTabCard(
      baseInputs({
        session: sessionTitled("Title A (session)"),
        sessionAt: NOW - 60_000,
        identity: snapshot({
          title: "Title B (snapshot)",
          asOf: new Date(NOW - 60 * 60_000).toISOString(),
        }),
      }),
    );
    expect(model.title).toBe("Title A (session)");
    expect(model.identity.author).toBe("bob");
    expect(model.identity.branches).toEqual({ head: "feat/from-session", base: "trunk" });
  });

  it("a TIE goes to the snapshot — it was written FROM that session, so they agree", () => {
    const at = NOW - 60_000;
    const model = buildTabCard(
      baseInputs({
        session: sessionTitled("Title A (session)"),
        sessionAt: at,
        identity: snapshot({ title: "Title B (snapshot)", asOf: new Date(at).toISOString() }),
      }),
    );
    expect(model.title).toBe("Title B (snapshot)");
  });

  it("a title-only snapshot never shadows the session's author or branches", () => {
    const model = buildTabCard(
      baseInputs({
        session: sessionTitled("Title A (session)"),
        sessionAt: NOW - 60 * 60_000,
        identity: { title: "Title B (snapshot)", asOf: new Date(NOW).toISOString() },
      }),
    );
    expect(model.title).toBe("Title B (snapshot)");
    expect(model.identity.author).toBe("bob");
    expect(model.identity.branches).toEqual({ head: "feat/from-session", base: "trunk" });
  });
});

describe("buildTabCard — the footer dates the NEWEST source used, not the oldest", () => {
  it("a fresh snapshot beside an old session is not stale, and vice versa", () => {
    const oldSessionFreshSnapshot = buildTabCard(
      baseInputs({
        session: makeSession(),
        sessionAt: NOW - 2 * 60 * 60_000,
        identity: snapshot({ asOf: new Date(NOW - 60_000).toISOString() }),
      }),
    );
    expect(oldSessionFreshSnapshot.staleAs).toBeUndefined();

    const freshSessionOldSnapshot = buildTabCard(
      baseInputs({
        session: makeSession(),
        sessionAt: NOW - 60_000,
        identity: snapshot({ asOf: new Date(NOW - 2 * 60 * 60_000).toISOString() }),
      }),
    );
    expect(freshSessionOldSnapshot.staleAs).toBeUndefined();
  });

  it("both old → the footer reports the NEWER of the two", () => {
    const model = buildTabCard(
      baseInputs({
        session: makeSession(),
        sessionAt: NOW - 2 * 60 * 60_000,
        identity: snapshot({ asOf: new Date(NOW - 60 * 60_000).toISOString() }),
      }),
    );
    expect(model.staleAs).toBe("1h ago");
  });
});

describe("buildTabCard — stack chip", () => {
  it("carries the stack summary from the identity snapshot", () => {
    const model = buildTabCard(
      baseInputs({
        identity: {
          title: "fix(web): open multiline comments",
          asOf: "2026-09-02T10:00:00Z",
          stack: {
            key: "S1",
            number: 131,
            size: 25,
            position: 23,
            baseRefName: "main",
            layers: [],
          },
        },
      }),
    );
    expect(model.stack).toEqual({ number: 131, position: 23, size: 25 });
  });

  it("omits stack when the identity has none", () => {
    const model = buildTabCard(
      baseInputs({ identity: { title: "x", asOf: "2026-09-02T10:00:00Z" } }),
    );
    expect(model.stack).toBeUndefined();
  });
});

describe("buildTabCard — you as every identity (spec §4)", () => {
  it("tab cards and session rows: a background tab bound to hubot is judged against the set; its review pill uses the strip login", () => {
    // The strip's login is octocat's (the active tab's session); this tab's
    // review was requested from hubot, another of your identities.
    const session = makeSession({
      viewerLogin: "hubot",
      pr: {
        ...makeSession().pr,
        author: "alice",
        review: makeReviewState({
          decision: "requested",
          awaiting: ["hubot"],
          reviewers: [makeReviewer({ login: "hubot", state: "REQUESTED" })],
        }),
      },
    });
    const SEEN_BEFORE = {
      seenAt: "2026-09-02T00:00:00Z",
      updatedAt: "2026-09-02T10:00:00Z",
      headOid: "aaa",
    };
    const requested = activityPayload({
      events: [{ type: "review_requested", at: "2026-09-02T11:00:00Z", login: "hubot" }],
    });
    const model = buildTabCard(
      baseInputs({
        session,
        sessionAt: NOW - 1000,
        review: makeReview(),
        reviewAt: NOW - 1000,
        viewerLogin: "octocat",
        you: ["octocat", "hubot"],
        activity: requested,
      }),
    );
    expect(model.court).toBe("your court");
    // One identity cannot answer for another: the pill names hubot, not "you".
    expect(verdictText(model)).toContain("hubot");
    expect(verdictText(model)).not.toContain("you");
    // The session row's dot and "since" line read the same set.
    expect(sessionSince(requested, SEEN_BEFORE, ["octocat", "hubot"])?.kind).toBe(
      "review-requested",
    );
  });
});
