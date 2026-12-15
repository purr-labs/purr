import { describe, expect, it } from "vitest";
import type { BrowsePrRow, PrActivityPayload, PrRefPayload } from "@purr/api-types";
import { prLabel, prShortLabel } from "./prRef.ts";

import {
  browseRowState,
  sessionAriaLabel,
  sessionRowState,
  sessionSince,
  unseenSessionCount,
} from "./sessionRow.ts";

const prA: PrRefPayload = {
  locator: "L1",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 7,
};
const prB: PrRefPayload = {
  locator: "L3",
  repoPath: "octo/widgets",
  repoName: "widgets",
  repoOwner: "octo",
  number: 3,
};
const prC: PrRefPayload = {
  locator: "L42",
  repoPath: "other/tool",
  repoName: "tool",
  repoOwner: "other",
  number: 42,
};

describe("sessionRow", () => {
  describe("prShortLabel", () => {
    it("formats repo#number", () => {
      expect(prShortLabel(prA)).toBe("purr#7");
      expect(prShortLabel(prB)).toBe("widgets#3");
      expect(prShortLabel(prC)).toBe("tool#42");
    });
  });

  describe("prLabel", () => {
    it("formats owner/repo#number", () => {
      expect(prLabel(prA)).toBe("octo/purr#7");
      expect(prLabel(prB)).toBe("octo/widgets#3");
      expect(prLabel(prC)).toBe("other/tool#42");
    });
  });

  describe("sessionAriaLabel", () => {
    it("returns owner/repo#number when title is absent and dot is not shown", () => {
      expect(sessionAriaLabel(prA, undefined, { showDot: false, unseenCount: 0 })).toBe(
        "octo/purr#7",
      );
      expect(sessionAriaLabel(prA, "", { showDot: false, unseenCount: 0 })).toBe("octo/purr#7");
    });

    it("returns owner/repo#number — title when title is present and dot is not shown", () => {
      expect(sessionAriaLabel(prA, "Fix the widget", { showDot: false, unseenCount: 0 })).toBe(
        "octo/purr#7 — Fix the widget",
      );
    });

    it("appends · N new when dot is shown and unseenCount > 0", () => {
      expect(sessionAriaLabel(prA, "Fix the widget", { showDot: true, unseenCount: 3 })).toBe(
        "octo/purr#7 — Fix the widget · 3 new",
      );
      expect(sessionAriaLabel(prA, undefined, { showDot: true, unseenCount: 1 })).toBe(
        "octo/purr#7 · 1 new",
      );
    });

    it("appends · new when dot is shown and unseenCount is 0", () => {
      expect(sessionAriaLabel(prA, "Fix the widget", { showDot: true, unseenCount: 0 })).toBe(
        "octo/purr#7 — Fix the widget · new",
      );
      expect(sessionAriaLabel(prA, undefined, { showDot: true, unseenCount: 0 })).toBe(
        "octo/purr#7 · new",
      );
    });
  });

  describe("unseenSessionCount", () => {
    it("returns 0 for empty tabs", () => {
      expect(unseenSessionCount([], undefined, undefined)).toBe(0);
    });

    it("returns 0 when activity is undefined or empty", () => {
      expect(unseenSessionCount([prA, prB], undefined, undefined)).toBe(0);
    });

    it("counts only sessions where tabActivity yields showDot === true", () => {
      const future = new Date(Date.now() + 60_000).toISOString();
      const past = new Date(Date.now() - 60_000).toISOString();

      const activity: Record<string, PrActivityPayload> = {
        L1: {
          updatedAt: future,
          headOid: "bbb",
          checksOverall: "none",
          events: [{ type: "commits", at: future, from: "aaa", to: "bbb" }],
        },
        L3: {
          updatedAt: past,
          headOid: "111",
          checksOverall: "none",
          events: [{ type: "commits", at: past, from: "000", to: "111" }],
        },
      };

      const lastSeen = {
        L1: {
          seenAt: past,
          updatedAt: past,
          headOid: "aaa",
        },
        L3: {
          seenAt: future,
          updatedAt: future,
          headOid: "111",
        },
      };

      // prA has unseen event -> showDot is true
      // prB was seen in the future -> showDot is false
      // prC has no activity -> showDot is false
      expect(unseenSessionCount([prA, prB, prC], activity, lastSeen)).toBe(1);
    });
  });
});

const mark = {
  seenAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  headOid: "aaa",
};
// Same `updatedAt`/`headOid` as the mark, so only logged events count as
// new (a newer `updatedAt` alone lights the "updated" fallback instead).
const payload = (events: PrActivityPayload["events"]): PrActivityPayload => ({
  updatedAt: "2026-11-01T00:00:00Z",
  headOid: "aaa",
  checksOverall: "success",
  events,
});

describe("sessionSince", () => {
  it("names a review request to any of your identities", () => {
    const requested = payload([
      { type: "review_requested", at: "2026-11-01T01:00:00Z", login: "hubot" },
    ]);
    expect(sessionSince(requested, mark, ["octocat", "hubot"])).toEqual({
      kind: "review-requested",
      text: "review requested",
      more: 0,
    });
    expect(sessionSince(requested, mark, ["octocat"])?.kind).toBe("activity");
  });

  it("is null when nothing is unseen", () => {
    expect(sessionSince(payload([]), mark, ["me"])).toBeNull();
    expect(sessionSince(undefined, mark, ["me"])).toBeNull();
  });

  it.each([
    ["success", "checks-success", "checks passing"],
    ["failure", "checks-failure", "checks failing"],
    ["running", "activity", "checks running"],
    ["none", "activity", "no checks"],
  ] as const)("describes checks transitioning to %s", (to, kind, text) => {
    const since = sessionSince(
      payload([{ type: "checks", at: "2026-11-02T00:00:00Z", from: "success", to }]),
      mark,
      ["me"],
    );
    expect(since).toEqual({ kind, text, more: 0 });
  });

  it("names the highest-priority unseen change and counts the rest", () => {
    const since = sessionSince(
      payload([
        { type: "review", at: "2026-11-03T00:00:00Z", login: "alice", state: "COMMENTED" },
        { type: "review", at: "2026-11-02T12:00:00Z", login: "bob", state: "APPROVED" },
        { type: "commits", at: "2026-11-02T06:00:00Z", from: "aaa", to: "bbb" },
      ]),
      mark,
      ["me"],
    );
    expect(since).toEqual({ kind: "approved", text: "bob approved", more: 2 });
  });

  it("folds several pushes into one count", () => {
    const since = sessionSince(
      payload([
        { type: "commits", at: "2026-11-03T00:00:00Z", from: "bbb", to: "ccc" },
        { type: "commits", at: "2026-11-02T00:00:00Z", from: "aaa", to: "bbb" },
      ]),
      mark,
      ["me"],
    );
    expect(since).toEqual({ kind: "commits", text: "2 pushes", more: 0 });
  });

  it("ignores events from before the last look", () => {
    const since = sessionSince(
      payload([{ type: "commits", at: "2026-10-30T00:00:00Z", from: "aaa", to: "bbb" }]),
      mark,
      ["me"],
    );
    expect(since).toBeNull();
  });

  it("says only 'updated' when the PR moved but no event was logged", () => {
    const moved = { ...payload([]), updatedAt: "2026-11-02T00:00:00Z" };
    expect(sessionSince(moved, mark, ["me"])).toEqual({
      kind: "activity",
      text: "updated",
      more: 0,
    });
  });

  describe("sessionRowState", () => {
    it("prefers live activity payload over saved identity and returns null for open ready PRs", () => {
      expect(
        sessionRowState({ title: "PR", state: "OPEN", isDraft: false, asOf: "t0" }, undefined),
      ).toBeNull();
      expect(
        sessionRowState({ title: "PR", state: "OPEN", isDraft: true, asOf: "t0" }, undefined),
      ).toBe("draft");
      expect(sessionRowState({ title: "PR", state: "MERGED", asOf: "t0" }, undefined)).toBe(
        "merged",
      );
      expect(sessionRowState({ title: "PR", state: "CLOSED", asOf: "t0" }, undefined)).toBe(
        "closed",
      );
      expect(
        sessionRowState(
          { title: "PR", state: "OPEN", isDraft: true, asOf: "t0" },
          { ...payload([]), prState: "MERGED", isDraft: false },
        ),
      ).toBe("merged");
    });

    it("returns 'ready' from server readyToMerge verdict and ignores stale checks from an older head", () => {
      const openId = { title: "PR", state: "OPEN" as const, isDraft: false, asOf: "t0" };
      expect(sessionRowState(openId, { ...payload([]), prState: "OPEN", readyToMerge: true })).toBe(
        "ready",
      );
      expect(sessionRowState(openId, undefined, { headOid: "aaa", readyToMerge: true })).toBe(
        "ready",
      );
      // Tracked activity moved to head "bbb" without readyToMerge -> stale checks for "aaa" ignored
      expect(
        sessionRowState(
          openId,
          { ...payload([]), headOid: "bbb", prState: "OPEN" },
          { headOid: "aaa", readyToMerge: true },
        ),
      ).toBeNull();
      expect(sessionAriaLabel(prA, "Fix widget", { showDot: false, unseenCount: 0 }, "ready")).toBe(
        "octo/purr#7 — Fix widget · ready to merge",
      );
    });

    it("surfaces 'conflicts' on current head checks and formats aria suffixes for all badge states", () => {
      const openId = { title: "PR", state: "OPEN" as const, isDraft: false, asOf: "t0" };
      expect(
        sessionRowState(
          openId,
          { ...payload([]), headOid: "aaa", prState: "OPEN" },
          { headOid: "aaa", mergeable: "CONFLICTING" },
        ),
      ).toBe("conflicts");
      // Stale conflict from an older head is ignored once activity moved to "bbb"
      expect(
        sessionRowState(
          openId,
          { ...payload([]), headOid: "bbb", prState: "OPEN" },
          { headOid: "aaa", mergeable: "CONFLICTING" },
        ),
      ).toBeNull();
      expect(
        sessionAriaLabel(prA, "Fix widget", { showDot: false, unseenCount: 0 }, "conflicts"),
      ).toBe("octo/purr#7 — Fix widget · merge conflicts");
      expect(
        sessionAriaLabel(prA, "Fix widget", { showDot: false, unseenCount: 0 }, "queued"),
      ).toBe("octo/purr#7 — Fix widget · queued");
      expect(
        sessionAriaLabel(prA, "Fix widget", { showDot: false, unseenCount: 0 }, "auto-merge"),
      ).toBe("octo/purr#7 — Fix widget · auto-merge");
    });

    it("maps BrowsePrRow states with identical badge precedence in browseRowState", () => {
      const baseRow: BrowsePrRow = {
        locator: "L1",
        repoPath: "octo/purr",
        repoName: "purr",
        repoOwner: "octo",
        number: 7,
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
      };
      expect(browseRowState(baseRow)).toBeNull();
      expect(browseRowState({ ...baseRow, mergeable: "CONFLICTING" })).toBe("conflicts");
      expect(browseRowState({ ...baseRow, autoMergeEnabled: true, mergeable: "CONFLICTING" })).toBe(
        "auto-merge",
      );
      expect(browseRowState({ ...baseRow, inMergeQueue: true, autoMergeEnabled: true })).toBe(
        "queued",
      );
      expect(browseRowState({ ...baseRow, readyToMerge: true, inMergeQueue: true })).toBe("ready");
      expect(browseRowState({ ...baseRow, isDraft: true, readyToMerge: true })).toBe("draft");
      expect(browseRowState({ ...baseRow, state: "CLOSED", isDraft: true })).toBe("closed");
      expect(browseRowState({ ...baseRow, state: "MERGED", isDraft: true })).toBe("merged");
    });
  });
});
