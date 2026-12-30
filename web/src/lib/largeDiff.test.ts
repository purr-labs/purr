import { describe, expect, it } from "vitest";

import {
  anchorInRanges,
  buildChunks,
  chunkAttributes,
  chunkList,
  chunkRanges,
  CHUNK_ROWS,
  COLLAPSE_LINES,
  collapseReason,
  diffLineCount,
  keyInRanges,
  type RowAnchors,
} from "./largeDiff.ts";

const file = (additions: number, deletions: number, generated = false) => ({
  additions,
  deletions,
  generated,
});

describe("collapseReason", () => {
  it("keeps ordinary files expanded", () => {
    expect(collapseReason(file(3, 1))).toBeNull();
    expect(collapseReason(file(0, 0))).toBeNull();
  });

  it("collapses past the churn threshold (additions + deletions combined)", () => {
    expect(collapseReason(file(COLLAPSE_LINES + 1, 0))).toBe("large");
    expect(collapseReason(file(0, COLLAPSE_LINES + 1))).toBe("large");
    expect(collapseReason(file(COLLAPSE_LINES - 100, 101))).toBe("large");
  });

  it("does not collapse AT the threshold — only past it", () => {
    expect(collapseReason(file(COLLAPSE_LINES, 0))).toBeNull();
  });

  it("collapses generated files regardless of size, and says so", () => {
    expect(collapseReason(file(1, 0, true))).toBe("generated");
    // Big AND generated reports "generated" — the more specific reason.
    expect(collapseReason(file(COLLAPSE_LINES + 1, 0, true))).toBe("generated");
  });
});

describe("diffLineCount", () => {
  it("counts rendered lines (changed + context) across all hunks", () => {
    const line = { type: "add", oldNumber: null, newNumber: 1, text: "x" } as const;
    expect(diffLineCount({ hunks: [] })).toBe(0);
    expect(
      diffLineCount({
        hunks: [
          { header: "", oldStart: 1, newStart: 1, lines: [line, line] },
          { header: "", oldStart: 9, newStart: 9, lines: [line, line, line] },
        ],
      }),
    ).toBe(5);
  });
});

describe("large-diff policy", () => {
  it("collapses hand-written files only past 5,000 changed lines, and chunks at 50 rows", () => {
    expect(COLLAPSE_LINES).toBe(5000);
    expect(CHUNK_ROWS).toBe(50);
    expect(collapseReason({ additions: 4000, deletions: 1000, generated: false })).toBeNull();
    expect(collapseReason({ additions: 4000, deletions: 1001, generated: false })).toBe("large");
    expect(collapseReason({ additions: 1, deletions: 0, generated: true })).toBe("generated");
  });

  it("records where each chunk starts within its hunk", () => {
    const hunk = Array.from({ length: CHUNK_ROWS * 2 + 5 }, (_, i) => i + 1);
    const chunks = buildChunks([hunk, [9001]], (row) => ({ left: null, right: row }));
    expect(chunks.map((chunk) => chunk.hunkOffset)).toEqual([0, CHUNK_ROWS, CHUNK_ROWS * 2, 0]);
  });
});

describe("chunkList", () => {
  it("slices consecutively, last slice short, empty in → empty out", () => {
    expect(chunkList([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkList([], 2)).toEqual([]);
  });
});

describe("chunk ranges and anchor matching", () => {
  const anchors: RowAnchors[] = [
    { left: 10, right: null },
    { left: 11, right: 12 },
    { left: null, right: 14 },
  ];

  it("tracks each side's min/max independently", () => {
    const ranges = chunkRanges(anchors);
    expect(ranges).toEqual({ leftMin: 10, leftMax: 11, rightMin: 12, rightMax: 14 });
    expect(anchorInRanges("LEFT", 10, ranges)).toBe(true);
    expect(anchorInRanges("LEFT", 12, ranges)).toBe(false);
    expect(anchorInRanges("RIGHT", 12, ranges)).toBe(true);
    expect(anchorInRanges("RIGHT", 15, ranges)).toBe(false);
  });

  it("a side with no anchors matches nothing", () => {
    const ranges = chunkRanges([{ left: 5, right: null }]);
    expect(anchorInRanges("RIGHT", 5, ranges)).toBe(false);
    expect(anchorInRanges("LEFT", 5, ranges)).toBe(true);
  });

  it("keyInRanges parses SIDE:line store keys (focusLine/flashLine)", () => {
    const ranges = chunkRanges(anchors);
    expect(keyInRanges("LEFT:11", ranges)).toBe(true);
    expect(keyInRanges("RIGHT:13", ranges)).toBe(true);
    expect(keyInRanges("RIGHT:15", ranges)).toBe(false);
    expect(keyInRanges(null, ranges)).toBe(false);
    expect(keyInRanges("BOGUS:11", ranges)).toBe(false);
  });
});

/** A row anchored on its new line only. */
const rightAnchor = (row: number) => ({ left: null, right: row });

describe("buildChunks", () => {
  it("slices per hunk (never spanning), with cumulative start rows and ranges", () => {
    const hunkA = Array.from({ length: CHUNK_ROWS + 2 }, (_, i) => i + 1); // rows anchored RIGHT:1..
    const hunkB = [901, 902];
    const chunks = buildChunks([hunkA, hunkB], (row) => ({ left: null, right: row }));
    expect(chunks.map((chunk) => chunk.rows.length)).toEqual([CHUNK_ROWS, 2, 2]);
    expect(chunks.map((chunk) => chunk.hunkIndex)).toEqual([0, 0, 1]);
    // Start rows: hunk A's first chunk contributes its head row (+1).
    expect(chunks.map((chunk) => chunk.startRow)).toEqual([0, CHUNK_ROWS + 1, CHUNK_ROWS + 3]);
    expect(chunks[0]!.ranges.rightMin).toBe(1);
    expect(chunks[0]!.ranges.rightMax).toBe(CHUNK_ROWS);
    expect(chunks[2]!.ranges).toEqual({
      leftMin: Infinity,
      leftMax: -Infinity,
      rightMin: 901,
      rightMax: 902,
      cumulativeLeftMax: 0,
      cumulativeRightMax: 902,
    });
    // `head` is the caller's to patch; buildChunks leaves it null.
    expect(chunks.every((chunk) => chunk.head === null)).toBe(true);
  });

  it("carries each side's last line so far through chunks without that side, and over hunks", () => {
    const rows = (length: number, left: number | null, right: number | null): RowAnchors[] =>
      Array.from({ length }, (_, i) => ({
        left: left === null ? null : left + i,
        right: right === null ? null : right + i,
      }));
    const chunks = buildChunks(
      [
        [...rows(20, 1, 1), ...rows(120, 21, null), ...rows(20, 141, 21)],
        rows(60, 300, null),
        rows(60, null, 200),
        rows(10, 500, 400),
      ],
      (row) => row,
    );
    const maxima = chunks.map(({ ranges }) => {
      const attributes = chunkAttributes(ranges);
      return [attributes["data-left-max"], attributes["data-right-max"]].map(Number);
    });
    expect(maxima).toEqual([
      [50, 20],
      [100, 20],
      [150, 30],
      [160, 40],
      [349, 40],
      [359, 40],
      [359, 249],
      [359, 259],
      [509, 409],
    ]);
  });

  it("keys each chunk by the lines it covers, so a new chunking never reuses an old chunk's key", () => {
    const hunks = Array.from({ length: 4 }, (_, i) => [i * 100 + 1, i * 100 + 2]);
    const small = buildChunks(hunks, rightAnchor);
    const whole = buildChunks(
      [Array.from({ length: CHUNK_ROWS * 4 }, (_, i) => i + 1)],
      rightAnchor,
    );
    expect(new Set(small.map((chunk) => chunk.key)).size).toBe(small.length);
    // The same slots, different lines: none of the keys carry over.
    for (const [index, chunk] of whole.entries()) expect(chunk.key).not.toBe(small[index]?.key);
    // The same lines chunked again keep their keys.
    expect(buildChunks(hunks, rightAnchor).map((chunk) => chunk.key)).toEqual(
      small.map((chunk) => chunk.key),
    );
  });
});

import { isGated } from "./largeDiff.ts";

const f = (over: Partial<{ additions: number; deletions: number; generated: boolean }>) => ({
  path: "a.ts",
  additions: 1,
  deletions: 0,
  generated: false,
  ...over,
});

describe("isGated", () => {
  it("gates generated and large files until loaded", () => {
    expect(isGated(f({ generated: true }), new Set())).toBe(true);
    expect(isGated(f({ additions: 6000 }), new Set())).toBe(true);
    expect(isGated(f({ generated: true }), new Set(["a.ts"]))).toBe(false);
    expect(isGated(f({}), new Set())).toBe(false);
  });
});
