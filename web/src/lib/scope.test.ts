import { describe, expect, it } from "vitest";

import type { CommitView } from "@purr/api-types";

import {
  extendScopeTo,
  fetchedScopeQuery,
  formatScope,
  isFetchedScope,
  leftCommitOf,
  parseScope,
  rangeFilesOf,
  scopeIndexSpan,
  scopeChipLabel,
  scopeCrumbLabel,
  rangeViewOf,
  scopeRevs,
  sessionHasCommit,
  sinceScopeOf,
  type SessionWithRanges,
} from "./scope.ts";
import {
  emptyChurn,
  makeCommit,
  makeFile,
  makeLastReview,
  makeRangeView,
  makeSession,
} from "../test/fixtures.tsx";
import { movesKey } from "../queries.ts";

const commit = (oid: string, short: string): CommitView => ({
  oid,
  short,
  author: "octocat",
  date: "2026-08-30",
  subject: `commit ${short}`,
  body: "",
  files: [],
  reviewedCount: 0,
  fileCount: 0,
  mode: "shown",
  checks: null,
  left: `${oid}^`,
  baseline: "exact" as const,
  resolution: "fixture-exact",
  churn: emptyChurn,
});

const oidA = "a".repeat(40);
const oidB = "b".repeat(40);
const oidC = "c".repeat(40);
const oidD = "d".repeat(40);

const COMMITS = [
  commit(oidA, "aaaa11"),
  commit(oidB, "bbbb22"),
  commit(oidC, "cccc33"),
  commit(oidD, "dddd44"),
];

describe("parseScope and formatScope via @purr/scope", () => {
  it("parses from..to range scopes and formats back canonically", () => {
    const range = `${oidA}..${oidC}`;
    expect(parseScope(range)).toEqual({ kind: "range", from: oidA, to: oidC });
    expect(formatScope({ kind: "range", from: oidA, to: oidC })).toBe(range);
    expect(parseScope("head")).toEqual({ kind: "head" });
    expect(parseScope(null)).toEqual({ kind: "head" });
    expect(parseScope("")).toEqual({ kind: "head" });
    expect(parseScope(`since:${oidA}`)).toEqual({ kind: "since", oid: oidA });
    expect(parseScope(oidA)).toEqual({ kind: "commit", oid: oidA });
    expect(parseScope(`${oidA}..zz`)).toBeNull();
  });
});

describe("extendScopeTo (shift-click)", () => {
  it("spans from the active commit to the clicked one", () => {
    expect(extendScopeTo(COMMITS, oidB, oidD)).toBe(`${oidB}..${oidD}`);
  });

  it("normalizes a backwards click — order-independent, always contiguous", () => {
    expect(extendScopeTo(COMMITS, oidC, oidA)).toBe(`${oidA}..${oidC}`);
  });

  it("collapses to a single-commit scope when the anchor itself is clicked", () => {
    expect(extendScopeTo(COMMITS, oidB, oidB)).toBe(oidB);
    expect(extendScopeTo(COMMITS, `${oidB}..${oidD}`, oidB)).toBe(oidB);
  });

  it("grows an existing range rightward from its anchor", () => {
    expect(extendScopeTo(COMMITS, `${oidB}..${oidC}`, oidD)).toBe(`${oidB}..${oidD}`);
  });

  it("shrinks an existing range when clicking inside it", () => {
    expect(extendScopeTo(COMMITS, `${oidB}..${oidD}`, oidC)).toBe(`${oidB}..${oidC}`);
  });

  it("grows leftward keeping the right edge when clicking before the anchor", () => {
    expect(extendScopeTo(COMMITS, `${oidB}..${oidC}`, oidA)).toBe(`${oidA}..${oidC}`);
  });

  it("falls back to single selection from the head scope (nothing to anchor on)", () => {
    expect(extendScopeTo(COMMITS, "head", oidC)).toBe(oidC);
  });

  it("keeps the scope when the clicked oid is unknown", () => {
    expect(extendScopeTo(COMMITS, oidB, "f".repeat(40))).toBe(oidB);
  });
});

describe("scopeIndexSpan / scopeChipLabel", () => {
  it("reports the rail-order index span of a range scope", () => {
    expect(scopeIndexSpan(COMMITS, `${oidB}..${oidD}`)).toEqual({ from: 1, to: 3 });
    expect(scopeIndexSpan(COMMITS, "head")).toBeNull();
    expect(scopeIndexSpan(COMMITS, oidB)).toBeNull();
    expect(scopeIndexSpan(COMMITS, `${oidB}..${"f".repeat(40)}`)).toBeNull();
  });

  it("labels a range as N commits: short..short", () => {
    expect(scopeChipLabel(COMMITS, `${oidB}..${oidD}`)).toBe("3 commits: bbbb22..dddd44");
    expect(scopeChipLabel(COMMITS, "head")).toBeNull();
  });
});

describe("scopeRevs (which revs Blame resolves a line at)", () => {
  it("resolves base and head revs for each scope kind", () => {
    const session = {
      base: "base-sha",
      head: "head-sha",
      commits: COMMITS,
    };

    expect(scopeRevs(session, "head")).toEqual({ base: "base-sha", head: "head-sha" });
    expect(scopeRevs(session, oidB)).toEqual({ base: `${oidB}^`, head: oidB });
    // Range scopes and since scopes have base null until their view loads:
    expect(scopeRevs(session, `${oidA}..${oidC}`)).toEqual({ base: null, head: oidC });
    expect(scopeRevs(session, `since:${oidB}`)).toEqual({ base: null, head: "head-sha" });

    // Fallbacks
    expect(scopeRevs(session, "not-a-real-oid")).toEqual({ base: "base-sha", head: "head-sha" });
    expect(scopeRevs(session, "e".repeat(40))).toEqual({ base: "base-sha", head: "head-sha" });
  });
});

describe("the since scope (changes since my last review)", () => {
  it("parses since:<oid> and rejects malformed spellings", () => {
    expect(parseScope(`since:${oidB}`)).toEqual({ kind: "since", oid: oidB });
    expect(formatScope({ kind: "since", oid: oidB })).toBe(`since:${oidB}`);
    expect(parseScope("since:zzz")).toBeNull();
  });

  it("is a fetched scope, and asks the range route by anchor rather than endpoints", () => {
    expect(isFetchedScope(`since:${oidB}`)).toBe(true);
    expect(isFetchedScope(`${oidA}..${oidB}`)).toBe(true);
    expect(isFetchedScope("head")).toBe(false);
    expect(isFetchedScope(oidB)).toBe(false);
    expect(fetchedScopeQuery(`since:${oidB}`)).toBe(`since=${oidB}`);
    expect(fetchedScopeQuery(`${oidA}..${oidB}`)).toBe(`from=${oidA}&to=${oidB}`);
    expect(fetchedScopeQuery("head")).toBeNull();
  });

  it("spans every commit AFTER the reviewed one, and labels itself with it", () => {
    expect(scopeIndexSpan(COMMITS, `since:${oidA}`)).toEqual({ from: 1, to: 3 });
    expect(scopeIndexSpan(COMMITS, `since:${oidD}`)).toBeNull();
    expect(scopeIndexSpan(COMMITS, `since:${"f".repeat(40)}`)).toBeNull();
    expect(scopeChipLabel(COMMITS, `since:${oidB}`)).toBe("Since my review · bbbb22");
    expect(scopeChipLabel(COMMITS, `since:${"f".repeat(40)}`)).toBe(
      `Since my review · ${"f".repeat(7)}`,
    );
  });

  it("shift-click from a since scope extends its span instead of losing the anchor", () => {
    expect(extendScopeTo(COMMITS, `since:${oidA}`, oidC)).toBe(`${oidB}..${oidC}`);
    expect(extendScopeTo(COMMITS, `since:${oidA}`, oidB)).toBe(oidB);
    expect(extendScopeTo(COMMITS, `since:${"f".repeat(40)}`, oidC)).toBe(oidC);
  });

  it("sinceScopeOf offers since:<reviewedOid> only when there are changes", () => {
    expect(
      sinceScopeOf(makeSession({ lastReview: makeLastReview({ reviewedOid: "abcd12" }) })),
    ).toBe("since:abcd12");
    expect(
      sinceScopeOf(makeSession({ lastReview: makeLastReview({ status: "unchanged" }) })),
    ).toBeNull();
    expect(
      sinceScopeOf(makeSession({ lastReview: makeLastReview({ status: "at-head" }) })),
    ).toBeNull();
    expect(sinceScopeOf(makeSession({ lastReview: null }))).toBeNull();
  });

  it("shares the fetched-view cache with range scopes", () => {
    const view = makeRangeView({
      from: "c1oid",
      to: "head-sha",
      left: "fake-left",
      baseline: "exact" as const,
      resolution: "fixture-exact",
      files: [makeFile("b.ts")],
      churn: emptyChurn,
    });
    const session = { ...makeSession(), ranges: { "since:c1oid": view } };
    expect(rangeViewOf(session, "since:c1oid")).toBe(view);
    expect(rangeFilesOf(session, "since:c1oid")).toEqual(view.files);
  });

  it("scopeRevs uses the fetched since view's left, and nothing before it loads", () => {
    const session: SessionWithRanges = {
      ...makeSession({ head: "h" }),
      ranges: {
        "since:abcd12": makeRangeView({
          from: "tree00",
          to: "h",
          left: "fake-left",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          files: [],
          churn: emptyChurn,
        }),
      },
    };
    expect(scopeRevs(session, "since:abcd12")).toEqual({ base: "fake-left", head: "h" });
    // Not the reviewed oid: after a replay a line of R is not a line of T.
    expect(scopeRevs(makeSession({ head: "h" }), "since:abcd12")).toEqual({
      base: null,
      head: "h",
    });
  });

  it("scopeRevs uses the commit view's left for a commit scope (a replayed merge's T)", () => {
    const session = makeSession({
      commits: [
        makeCommit({ oid: "c1" }),
        makeCommit({ oid: "m1", left: "tree0", baseline: "replayed" }),
      ],
    });
    expect(scopeRevs(session, "m1")).toEqual({ base: "tree0", head: "m1" });
  });

  it("scopeRevs uses the range view's left once loaded, null before", () => {
    const scope = `${"a".repeat(40)}..${"b".repeat(40)}`;
    const loaded: SessionWithRanges = {
      ...makeSession(),
      ranges: { [scope]: { ...makeRangeView(), left: "tree1" } },
    };
    expect(scopeRevs(loaded, scope).base).toBe("tree1");
    expect(scopeRevs(makeSession(), scope).base).toBeNull();
  });

  it("leftCommitOf reads the server's per-file provenance, by path or oldPath", () => {
    const file = { ...makeFile("new.ts", { oldPath: "old.ts" }), leftCommit: "rrr" };
    const session: SessionWithRanges = {
      ...makeSession(),
      ranges: {
        "since:abcd12": makeRangeView({
          from: "tree00",
          to: "h",
          left: "fake-left",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          files: [file],
          churn: emptyChurn,
        }),
      },
    };
    expect(leftCommitOf(session, "since:abcd12", "old.ts")).toBe("rrr");
    expect(leftCommitOf(session, "since:abcd12", "other.ts")).toBeNull();
  });

  it("leftCommitOf reads a commit scope's leftCommit, and never infers one from its left", () => {
    const fileWithLeft = { ...makeFile("a.ts"), leftCommit: "parent1" };
    const fileWithoutLeft = makeFile("b.ts");
    const session: SessionWithRanges = {
      ...makeSession({
        commits: [
          makeCommit({
            oid: "c1",
            left: "parent0",
            baseline: "exact",
            resolution: "fixture-exact",
            files: [fileWithLeft, fileWithoutLeft],
          }),
          makeCommit({
            oid: "m1",
            left: "tree0",
            baseline: "replayed",
            resolution: "fixture-replayed",
            files: [fileWithoutLeft],
          }),
        ],
      }),
    };
    expect(leftCommitOf(session, "c1", "a.ts")).toBe("parent1");
    // The server states each file's holder; a file without one has none,
    // whatever the view's left is (a root commit's empty tree, a replayed T).
    expect(leftCommitOf(session, "c1", "b.ts")).toBeNull();
    expect(leftCommitOf(session, "m1", "b.ts")).toBeNull();
  });

  it("leftCommitOf handles range scopes: reads leftCommit from range view", () => {
    const scope = `${"a".repeat(40)}..${"b".repeat(40)}`;
    const fileWithLeft = { ...makeFile("a.ts"), leftCommit: "parent1" };
    const session: SessionWithRanges = {
      ...makeSession(),
      ranges: {
        [scope]: {
          ...makeRangeView(),
          files: [fileWithLeft],
        },
      },
    };
    expect(leftCommitOf(session, scope, "a.ts")).toBe("parent1");
    expect(leftCommitOf(session, scope, "b.ts")).toBeNull();
  });
});

describe("query keys (movesKey)", () => {
  it("query keys are stable across renders and distinct per scope", () => {
    const ref = { locator: "L1", repoPath: "octo/purr", repoName: "purr", number: 7 };
    const headKey1 = movesKey(ref, "snap-1", "head");
    const headKey2 = movesKey(ref, "snap-1", "");
    const headKey3 = movesKey(ref, "snap-1", "head");

    // Stable and canonicalized across renders
    expect(headKey1).toEqual(headKey2);
    expect(headKey1).toEqual(headKey3);
    expect(headKey1).toEqual(["pr", "L1", "moves", "snap-1", "head", "shown"]);

    // Distinct per scope
    const commitScope = "c".repeat(40);
    const rangeScope = `${"a".repeat(40)}..${"b".repeat(40)}`;
    const sinceScope = `since:${"s".repeat(40)}`;

    const commitKey = movesKey(ref, "snap-1", commitScope);
    const rangeKey = movesKey(ref, "snap-1", rangeScope);
    const sinceKey = movesKey(ref, "snap-1", sinceScope);

    expect(commitKey).toEqual(["pr", "L1", "moves", "snap-1", commitScope, "shown"]);
    expect(rangeKey).toEqual(["pr", "L1", "moves", "snap-1", rangeScope, "shown"]);
    expect(sinceKey).toEqual(["pr", "L1", "moves", "snap-1", sinceScope, "shown"]);

    const allKeys = [headKey1, commitKey, rangeKey, sinceKey].map((k) => k.join("/"));
    const distinctKeys = new Set(allKeys);
    expect(distinctKeys.size).toBe(4);
  });
});

describe("scopeCrumbLabel", () => {
  const a = oidA;
  const b = oidB;
  const commits = [
    makeCommit({ oid: a, short: "aaaa11", subject: "first commit" }),
    makeCommit({ oid: b, short: "bbbb22", subject: "second commit" }),
  ];
  const reviewedOid = a;
  const lastReview = makeLastReview({ reviewedOid, reviewedShort: "aaaa11" });
  const otherCommit = commits[1]!;

  const session = makeSession({ commits });
  const sessionWithLastReview = makeSession({
    commits,
    lastReview,
  });

  it("labels head, commits, ranges, and since scopes without loaded range views", () => {
    expect(scopeCrumbLabel(session, "head")).toBe("All changes");
    expect(scopeCrumbLabel(session, commits[1]!.oid)).toBe(`2 · ${commits[1]!.subject}`);
    expect(scopeCrumbLabel(session, `${a}..${b}`)).toBe(`${a}..${b}`);
    // A since scope whose range view is NOT loaded still labels:
    expect(scopeCrumbLabel(sessionWithLastReview, `since:${reviewedOid}`)).toBe(
      `Since my review · ${lastReview.reviewedShort}`,
    );
    expect(scopeCrumbLabel(session, `since:${otherCommit.oid}`)).toBe(
      `Since my review · ${otherCommit.short}`,
    );
  });

  it("resolves the reviewed short oid from a loaded range view when the scope is abbreviated", () => {
    const rangeView = makeRangeView({
      reviewed: reviewedOid,
    });
    const sessionWithView: SessionWithRanges = {
      ...sessionWithLastReview,
      ranges: { "since:short": rangeView },
    };
    expect(scopeCrumbLabel(sessionWithView, "since:short")).toBe(
      `Since my review · ${lastReview.reviewedShort}`,
    );
  });

  it("falls back to slicing raw oid if commit is not found and no lastReview", () => {
    const unknownOid = "1234567890abcdef";
    expect(scopeCrumbLabel(session, `since:${unknownOid}`)).toBe("Since my review · 1234567");
    expect(scopeCrumbLabel(session, unknownOid)).toBe(unknownOid);
  });
});

describe("sessionHasCommit", () => {
  it("is whether the session holds the commit, and no session yet holds none", () => {
    const session = makeSession({ commits: [makeCommit({ oid: "a".repeat(40) })] });
    expect(sessionHasCommit(session, "a".repeat(40))).toBe(true);
    expect(sessionHasCommit(session, "b".repeat(40))).toBe(false);
    expect(sessionHasCommit(undefined, "a".repeat(40))).toBe(false);
    expect(sessionHasCommit(null, "a".repeat(40))).toBe(false);
  });
});
