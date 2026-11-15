import { resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { describe, expect, it, vi } from "vitest";

import {
  cellMarksKey,
  renderMarkedCellHtml,
  hasFindCurrent,
  hasOccurrenceMark,
  findMarkedHtml,
  occurrenceMarkedHtml,
} from "./findMarks.ts";

const markCalls = vi.hoisted(() => vi.fn());
vi.mock("./markRanges.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./markRanges.ts")>();
  return {
    ...actual,
    markRanges: (...args: Parameters<typeof actual.markRanges>) => {
      markCalls(...args);
      return actual.markRanges(...args);
    },
  };
});
import type { Segment } from "./intraline.ts";

const seg = (start: number, end: number): Segment => ({ start, end });

describe("findMarkedHtml", () => {
  it("returns baseHtml untouched when segments is empty", () => {
    const html = '<span class="hl-string">"hello"</span>';
    expect(findMarkedHtml(html, [], -1)).toBe(html);
    expect(findMarkedHtml("plain text", [], 0)).toBe("plain text");
  });

  it("marks matches inside syntax role spans without intraline marks", () => {
    const html = '<span class="hl-string">"hello needle world"</span>';
    // Plain text is `"hello needle world"` (length 20).
    // "needle" is at start: 7, end: 13.
    const segments = [seg(7, 13)];
    const out = findMarkedHtml(html, segments, -1);
    expect(out).toBe(
      '<span class="hl-string">"hello <mark class="find-match">needle</mark> world"</span>',
    );
  });

  it("marks matches inside syntax role spans with intraline marks", () => {
    // Intraline marks wrap part of the text already
    const html =
      '<span class="hl-string">"hello <mark class="intraline">needle</mark> world"</span>';
    const segments = [seg(7, 13)];
    const out = findMarkedHtml(html, segments, -1);
    expect(out).toBe(
      '<span class="hl-string">"hello <mark class="intraline"><mark class="find-match">needle</mark></mark> world"</span>',
    );
  });

  it("find-current wraps exactly the current segment", () => {
    // Two matches of "needle":
    // "needle and needle" -> [0, 6] and [11, 17]
    const html = "needle and needle";
    const segments = [seg(0, 6), seg(11, 17)];

    // Current is the second needle (start: 11)
    const out = findMarkedHtml(html, segments, 11);
    expect(out).toBe(
      '<mark class="find-match">needle</mark> and <mark class="find-match"><mark class="find-current" data-find="current">needle</mark></mark>',
    );

    // Current is the first needle (start: 0)
    const outFirst = findMarkedHtml(html, segments, 0);
    expect(outFirst).toBe(
      '<mark class="find-match"><mark class="find-current" data-find="current">needle</mark></mark> and <mark class="find-match">needle</mark>',
    );
  });

  it("does no marking work for a repeated call (cached)", () => {
    const html = '<span class="hl-keyword">const</span> needle = 1;';
    const segments = Object.freeze([seg(6, 12)]);
    markCalls.mockClear();
    const res1 = findMarkedHtml(html, segments, 6);
    const calls = markCalls.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    const res2 = findMarkedHtml(html, segments, 6);
    expect(markCalls.mock.calls.length).toBe(calls);
    expect(res2).toBe(res1);
  });

  it("layers occurrence marks underneath find-match and find-current marks", () => {
    const html = '<span class="hl-fn">compute</span>(targetValue) + targetValue';
    const occSegs = Object.freeze([seg(8, 19), seg(23, 34)]);
    expect(occurrenceMarkedHtml(html, [])).toBe(html);
    expect(occurrenceMarkedHtml(html, occSegs)).toBe(
      '<span class="hl-fn">compute</span>(<mark class="occurrence">targetValue</mark>) + <mark class="occurrence">targetValue</mark>',
    );

    const findSegs = Object.freeze([seg(8, 14), seg(23, 29)]); // "target" inside "targetValue"
    const layered = findMarkedHtml(html, findSegs, 8, occSegs);
    expect(layered).toBe(
      '<span class="hl-fn">compute</span>(<mark class="occurrence"><mark class="find-match"><mark class="find-current" data-find="current">target</mark></mark>Value</mark>) + <mark class="occurrence"><mark class="find-match">target</mark>Value</mark>',
    );
  });
});

it("composes occurrence and current find marks for every surface identity", () => {
  resetUi();
  const cell = { kind: "blob" as const, panelId: "blob", path: "file.ts", rev: "abc", line: 1 };
  expect(cellMarksKey(useUi.getState(), cell, "blob", "file.ts", "RIGHT", 1, "needle")).toBe("");
  useUi.setState({
    occurrence: { term: "needle", wholeWord: false, slotKey: "0:needle", at: null },
    find: {
      blob: {
        open: true,
        query: "needle",
        current: { section: "file.ts", side: "RIGHT", line: 1, start: 0 },
      },
    },
  });
  const key = cellMarksKey(useUi.getState(), cell, "blob", "file.ts", "RIGHT", 1, "needle");
  expect(hasFindCurrent(key)).toBe(true);
  expect(hasOccurrenceMark(key)).toBe(true);
  const html = renderMarkedCellHtml("needle", "needle", key);
  expect(html).toContain('class="occurrence"');
  expect(html).toContain('class="find-match"');
  expect(html).toContain('class="find-current"');
  expect(renderMarkedCellHtml("needle", "needle", key)).toBe(html);
});
