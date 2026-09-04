import { describe, expect, it } from "vitest";

import { computeIntraline, type Segment } from "./intraline.ts";

/** Extracts the substrings a set of segments cover, for readable assertions. */
const slices = (text: string, segments: Segment[]): string[] =>
  segments.map((segment) => text.slice(segment.start, segment.end));

describe("computeIntraline", () => {
  it("returns no marks for identical text", () => {
    expect(computeIntraline("same", "same")).toEqual({ oldSegments: [], newSegments: [] });
  });

  it("marks a single comma added mid-line as THE change", () => {
    const oldText = "const x = foo(a b)";
    const newText = "const x = foo(a, b)";
    const { oldSegments, newSegments } = computeIntraline(oldText, newText);
    expect(oldSegments).toEqual([]); // nothing removed from the old side
    expect(slices(newText, newSegments)).toEqual([","]);
  });

  it("marks a whole word replaced, not the surrounding text", () => {
    const oldText = "the quick fox jumps";
    const newText = "the slow fox jumps";
    const { oldSegments, newSegments } = computeIntraline(oldText, newText);
    expect(slices(oldText, oldSegments)).toEqual(["quick"]);
    expect(slices(newText, newSegments)).toEqual(["slow"]);
  });

  it("marks only the changed suffix when a prefix is shared", () => {
    const oldText = "return value1;";
    const newText = "return value2;";
    const { oldSegments, newSegments } = computeIntraline(oldText, newText);
    expect(slices(oldText, oldSegments)).toEqual(["1"]);
    expect(slices(newText, newSegments)).toEqual(["2"]);
  });

  it("marks only the changed prefix when a suffix is shared", () => {
    // The char-level common-suffix trim runs before tokenizing, so it isn't
    // word-boundary-aware — "firstName"/"lastName" share a "stName" tail at
    // the character level (both end in "st...Name"), trimming down to just
    // the truly differing "fir"/"la" prefix. That's the spec's prescribed
    // order (char trim, then word LCS on what's left), and it's still a
    // strict subset of each word, so the visible mark is still correct.
    const oldText = "firstName: string;";
    const newText = "lastName: string;";
    const { oldSegments, newSegments } = computeIntraline(oldText, newText);
    expect(slices(oldText, oldSegments)).toEqual(["fir"]);
    expect(slices(newText, newSegments)).toEqual(["la"]);
  });

  it("marks a whitespace-only change (double space collapsed to one)", () => {
    const oldText = "foo(a,  b)";
    const newText = "foo(a, b)";
    const { oldSegments, newSegments } = computeIntraline(oldText, newText);
    expect(slices(oldText, oldSegments).join("")).toContain(" ");
    expect(oldSegments.length).toBeGreaterThan(0);
    // The new side isn't lengthened, so nothing on it is "added" — only the
    // old side lost a character.
    expect(newSegments).toEqual([]);
  });

  it("marks a trailing whitespace change even though visually subtle", () => {
    const oldText = "return x;";
    const newText = "return x; ";
    const { oldSegments, newSegments } = computeIntraline(oldText, newText);
    expect(oldSegments).toEqual([]);
    expect(slices(newText, newSegments)).toEqual([" "]);
  });

  it("bails out (no marks) when the lines are completely different", () => {
    const oldText = "function alpha() { return 1; }";
    const newText = "class Beta extends Gamma {}";
    expect(computeIntraline(oldText, newText)).toEqual({ oldSegments: [], newSegments: [] });
  });

  it("bails out when the changed region covers most of the shorter line", () => {
    // Same length, but every token differs — well over the 60% threshold.
    const oldText = "aaa bbb ccc";
    const newText = "xxx yyy zzz";
    expect(computeIntraline(oldText, newText)).toEqual({ oldSegments: [], newSegments: [] });
  });

  it("keeps marks when a large but minority portion of the line changed", () => {
    // One word changed out of a much longer line — well under the threshold.
    const oldText = "const reallyLongVariableNameHere = computeSomethingComplicated(a, b, c);";
    const newText = "const reallyLongVariableNameHere = computeSomethingDifferently(a, b, c);";
    const { oldSegments, newSegments } = computeIntraline(oldText, newText);
    expect(oldSegments.length).toBeGreaterThan(0);
    expect(newSegments.length).toBeGreaterThan(0);
  });

  it("handles unicode/emoji without splitting a surrogate pair", () => {
    const oldText = "status: 🚀 launched";
    const newText = "status: 🎉 launched";
    const { oldSegments, newSegments } = computeIntraline(oldText, newText);
    expect(slices(oldText, oldSegments)).toEqual(["🚀"]);
    expect(slices(newText, newSegments)).toEqual(["🎉"]);
  });

  it("handles a shared emoji surrounded by changed text", () => {
    const oldText = "old 🎉 text";
    const newText = "new 🎉 text";
    const { oldSegments, newSegments } = computeIntraline(oldText, newText);
    expect(slices(oldText, oldSegments)).toEqual(["old"]);
    expect(slices(newText, newSegments)).toEqual(["new"]);
  });

  it("bails out when one side is empty (whole line added)", () => {
    expect(computeIntraline("", "brand new line")).toEqual({ oldSegments: [], newSegments: [] });
  });

  it("bails out when one side is empty (whole line removed)", () => {
    expect(computeIntraline("removed entirely", "")).toEqual({ oldSegments: [], newSegments: [] });
  });

  it("returns no marks when both sides are empty", () => {
    expect(computeIntraline("", "")).toEqual({ oldSegments: [], newSegments: [] });
  });

  it("marks a word moved/duplicated case sanely (reordered words)", () => {
    const oldText = "alpha beta gamma";
    const newText = "beta alpha gamma";
    const { oldSegments, newSegments } = computeIntraline(oldText, newText);
    // Whatever the exact segmentation, it must not claim nothing changed.
    expect(oldSegments.length + newSegments.length).toBeGreaterThan(0);
  });

  it("does not blow up on a long pathological line (perf bail-out)", () => {
    const oldText = Array.from({ length: 5000 }, (_, i) => `t${i}`).join(" ");
    const newText = Array.from({ length: 5000 }, (_, i) => `u${i}`).join(" ");
    const start = performance.now();
    const result = computeIntraline(oldText, newText);
    expect(performance.now() - start).toBeLessThan(500);
    expect(result).toEqual({ oldSegments: [], newSegments: [] });
  });
});
