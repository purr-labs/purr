import { describe, expect, it } from "vitest";

import type { CommitView } from "@purr/api-types";

import {
  extendScopeTo,
  parseRangeScope,
  rangeFilesOf,
  rangeIndexSpan,
  rangeScopeLabel,
  rangeViewOf,
} from "./scope.ts";
import { emptyChurn, makeFile, makeSession } from "../test/fixtures.tsx";

const commit = (oid: string, short: string): CommitView => ({
  oid,
  short,
  author: "octocat",
  date: "2026-08-30",
  subject: `commit ${short}`,
  body: "",
  files: [],
  reviewedCount: 0,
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

describe("rangeIndexSpan / rangeScopeLabel", () => {
  it("reports the rail-order index span of a range scope", () => {
    expect(rangeIndexSpan(COMMITS, "bbbb22..dddd44")).toEqual({ from: 1, to: 3 });
    expect(rangeIndexSpan(COMMITS, "head")).toBeNull();
    expect(rangeIndexSpan(COMMITS, "bbbb22")).toBeNull();
    expect(rangeIndexSpan(COMMITS, "bbbb22..ffff99")).toBeNull();
  });

  it("labels a range as N commits: short..short", () => {
    expect(rangeScopeLabel(COMMITS, "bbbb22..dddd44")).toBe("3 commits: bbbb22..dddd44");
    expect(rangeScopeLabel(COMMITS, "head")).toBeNull();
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
