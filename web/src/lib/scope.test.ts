import { describe, expect, it } from "vitest";

import type { CommitView } from "@purr/api-types";

import {
  extendScopeTo,
  fetchedScopeQuery,
  isFetchedScope,
  parseRangeScope,
  parseSinceScope,
  rangeFilesOf,
  scopeIndexSpan,
  scopeChipLabel,
  rangeViewOf,
  scopeRevs,
  sinceScope,
  sinceScopeOf,
} from "./scope.ts";
import { emptyChurn, makeFile, makeLastReview, makeSession } from "../test/fixtures.tsx";

const commit = (oid: string, short: string): CommitView => ({
  oid,
  short,
  author: "octocat",
  date: "2026-08-30",
  subject: `commit ${short}`,
  body: "",
  files: [],
  reviewedCount: 0,
  checks: null,
  churn: emptyChurn,
});

// Hex oids, since real ones are — the range-scope spelling is hex..hex.
const COMMITS = [
  commit("aaaa11", "aaaa11"),
  commit("bbbb22", "bbbb22"),
  commit("cccc33", "cccc33"),
  commit("dddd44", "dddd44"),
];

describe("parseRangeScope", () => {
  it("parses from..to and rejects every other scope spelling", () => {
    expect(parseRangeScope("aaaa11..cccc33")).toEqual({ from: "aaaa11", to: "cccc33" });
    expect(parseRangeScope("head")).toBeNull();
    expect(parseRangeScope("overview")).toBeNull();
    expect(parseRangeScope("aaaa11")).toBeNull();
    expect(parseRangeScope("aaaa11..zz")).toBeNull();
  });
});

describe("extendScopeTo (shift-click)", () => {
  it("spans from the active commit to the clicked one", () => {
    expect(extendScopeTo(COMMITS, "bbbb22", "dddd44")).toBe("bbbb22..dddd44");
  });

  it("normalizes a backwards click — order-independent, always contiguous", () => {
    expect(extendScopeTo(COMMITS, "cccc33", "aaaa11")).toBe("aaaa11..cccc33");
  });

  it("collapses to a single-commit scope when the anchor itself is clicked", () => {
    expect(extendScopeTo(COMMITS, "bbbb22", "bbbb22")).toBe("bbbb22");
    expect(extendScopeTo(COMMITS, "bbbb22..dddd44", "bbbb22")).toBe("bbbb22");
  });

  it("grows an existing range rightward from its anchor", () => {
    expect(extendScopeTo(COMMITS, "bbbb22..cccc33", "dddd44")).toBe("bbbb22..dddd44");
  });

  it("shrinks an existing range when clicking inside it", () => {
    expect(extendScopeTo(COMMITS, "bbbb22..dddd44", "cccc33")).toBe("bbbb22..cccc33");
  });

  it("grows leftward keeping the right edge when clicking before the anchor", () => {
    expect(extendScopeTo(COMMITS, "bbbb22..cccc33", "aaaa11")).toBe("aaaa11..cccc33");
  });

  it("falls back to single selection from head/overview (nothing to anchor on)", () => {
    expect(extendScopeTo(COMMITS, "head", "cccc33")).toBe("cccc33");
    expect(extendScopeTo(COMMITS, "overview", "cccc33")).toBe("cccc33");
  });

  it("keeps the scope when the clicked oid is unknown", () => {
    expect(extendScopeTo(COMMITS, "bbbb22", "ffff99")).toBe("bbbb22");
  });
});

describe("scopeIndexSpan / scopeChipLabel", () => {
  it("reports the rail-order index span of a range scope", () => {
    expect(scopeIndexSpan(COMMITS, "bbbb22..dddd44")).toEqual({ from: 1, to: 3 });
    expect(scopeIndexSpan(COMMITS, "head")).toBeNull();
    expect(scopeIndexSpan(COMMITS, "bbbb22")).toBeNull();
    expect(scopeIndexSpan(COMMITS, "bbbb22..ffff99")).toBeNull();
  });

  it("labels a range as N commits: short..short", () => {
    expect(scopeChipLabel(COMMITS, "bbbb22..dddd44")).toBe("3 commits: bbbb22..dddd44");
    expect(scopeChipLabel(COMMITS, "head")).toBeNull();
  });
});

describe("rangeViewOf / rangeFilesOf", () => {
  it("reads a merged range view off the session, empty until fetched", () => {
    const bare = makeSession();
    expect(rangeViewOf(bare, "aaaa11..bbbb22")).toBeUndefined();
    expect(rangeFilesOf(bare, "aaaa11..bbbb22")).toEqual([]);
    const view = {
      from: "aaaa11",
      to: "bbbb22",
      files: [makeFile("src/widget.ts")],
      churn: emptyChurn,
    };
    const session = { ...bare, ranges: { "aaaa11..bbbb22": view } };
    expect(rangeViewOf(session, "aaaa11..bbbb22")).toBe(view);
    expect(rangeFilesOf(session, "aaaa11..bbbb22")).toEqual(view.files);
  });
});

describe("scopeRevs (which revs Blame resolves a line at)", () => {
  const session = makeSession({ commits: COMMITS });

  it("spans the whole PR for the head scope", () => {
    expect(scopeRevs(session, "head")).toEqual({ base: "base-sha", head: "head-sha" });
  });

  it("spans parent..commit for a single commit, and from^..to for a range", () => {
    expect(scopeRevs(session, "bbbb22")).toEqual({ base: "bbbb22^", head: "bbbb22" });
    expect(scopeRevs(session, "aaaa11..cccc33")).toEqual({ base: "aaaa11^", head: "cccc33" });
  });

  // The since scope's range is EXCLUSIVE of its anchor (the anchor commit was
  // already reviewed), so its base is the anchor ITSELF — a `^` here would
  // blame the pre-image against one commit too early, and `<anchor>^` isn't
  // even a rev the blame route's `requireKnownRev` accepts for a since scope
  // whose anchor is the PR's first commit.
  it("spans anchor..head for a since scope, with no caret", () => {
    expect(scopeRevs(session, "since:bbbb22")).toEqual({ base: "bbbb22", head: "head-sha" });
  });

  // TOTAL over every scope string — the Blame panel is mounted
  // unconditionally and the header's History button stays enabled in
  // overview, so `scopeRevs("overview")` must be a real answer, not a
  // fabricated `overview^` rev (the bug: it used to fall through the
  // single-commit branch for ANY unrecognized string).
  it("falls back to the head span for overview — no diff scope selected", () => {
    expect(scopeRevs(session, "overview")).toEqual({ base: "base-sha", head: "head-sha" });
  });

  it("falls back to the head span for a scope that isn't one of this PR's commits", () => {
    expect(scopeRevs(session, "not-a-real-oid")).toEqual({ base: "base-sha", head: "head-sha" });
    // Confirms the fallback checks membership, not merely "looks like an
    // oid" — a stale/removed commit oid (hex-shaped, but not in `COMMITS`)
    // must fall back too, not resolve to a bogus `<oid>^`.
    expect(scopeRevs(session, "eeee55")).toEqual({ base: "base-sha", head: "head-sha" });
  });
});

describe("the since scope (changes since my last review)", () => {
  it("parses since:<oid> and rejects every other spelling", () => {
    expect(parseSinceScope("since:bbbb22")).toBe("bbbb22");
    expect(parseSinceScope(sinceScope("bbbb22"))).toBe("bbbb22");
    expect(parseSinceScope("bbbb22")).toBeNull();
    expect(parseSinceScope("head")).toBeNull();
    expect(parseSinceScope("aaaa11..bbbb22")).toBeNull();
    expect(parseSinceScope("since:zzz")).toBeNull();
  });

  it("is a fetched scope, and asks the range route by anchor rather than endpoints", () => {
    expect(isFetchedScope("since:bbbb22")).toBe(true);
    expect(isFetchedScope("aaaa11..bbbb22")).toBe(true);
    expect(isFetchedScope("head")).toBe(false);
    expect(isFetchedScope("bbbb22")).toBe(false);
    expect(fetchedScopeQuery("since:bbbb22")).toBe("since=bbbb22");
    expect(fetchedScopeQuery("aaaa11..bbbb22")).toBe("from=aaaa11&to=bbbb22");
    expect(fetchedScopeQuery("head")).toBeNull();
  });

  it("spans every commit AFTER the reviewed one, and labels itself with it", () => {
    // aaaa11 is the reviewed commit, so the highlight starts at the next one.
    expect(scopeIndexSpan(COMMITS, "since:aaaa11")).toEqual({ from: 1, to: 3 });
    // A review at the last commit spans nothing.
    expect(scopeIndexSpan(COMMITS, "since:dddd44")).toBeNull();
    expect(scopeIndexSpan(COMMITS, "since:ffff99")).toBeNull();
    expect(scopeChipLabel(COMMITS, "since:bbbb22")).toBe("Since my review · bbbb22");
    // An anchor the commit list doesn't know still labels itself, abbreviated.
    expect(scopeChipLabel(COMMITS, "since:ffff99")).toBe("Since my review · ffff99");
  });

  it("shift-click from a since scope extends its span instead of losing the anchor", () => {
    // The since scope covers bbbb22..dddd44 (aaaa11 is the reviewed commit),
    // so shift-clicking cccc33 spans from the scope's first commit to it.
    expect(extendScopeTo(COMMITS, "since:aaaa11", "cccc33")).toBe("bbbb22..cccc33");
    // Shift-clicking the scope's own first commit collapses to that commit.
    expect(extendScopeTo(COMMITS, "since:aaaa11", "bbbb22")).toBe("bbbb22");
    // An anchor the commit list doesn't know can't extend anything.
    expect(extendScopeTo(COMMITS, "since:ffff99", "cccc33")).toBe("cccc33");
  });

  it("offers the scope only when the session has a usable, non-head anchor", () => {
    expect(sinceScopeOf(makeSession())).toBeNull();
    expect(sinceScopeOf(undefined)).toBeNull();
    expect(sinceScopeOf(makeSession({ lastReview: makeLastReview() }))).toBe("since:c1oid");
    // A review at head and a review whose commits were force-pushed away are
    // both states the rail explains, and neither is a selectable scope.
    expect(
      sinceScopeOf(
        makeSession({
          lastReview: makeLastReview({
            status: "dropped",
            sinceOid: null,
            sinceShort: null,
            anchor: null,
          }),
        }),
      ),
    ).toBeNull();
    expect(
      sinceScopeOf(
        makeSession({
          lastReview: makeLastReview({
            status: "at-head",
            sinceOid: null,
            sinceShort: null,
            anchor: null,
          }),
        }),
      ),
    ).toBeNull();
  });

  it("shares the fetched-view cache with range scopes", () => {
    const view = { from: "c1oid", to: "head-sha", files: [makeFile("b.ts")], churn: emptyChurn };
    const session = { ...makeSession(), ranges: { "since:c1oid": view } };
    expect(rangeViewOf(session, "since:c1oid")).toBe(view);
    expect(rangeFilesOf(session, "since:c1oid")).toEqual(view.files);
  });
});
