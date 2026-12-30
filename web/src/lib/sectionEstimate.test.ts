import { describe, expect, it } from "vitest";
import {
  SHAPE_LENGTH_BUCKET,
  SHAPE_LENGTH_BUCKETS,
  type DiffFile,
  type DiffShapeFile,
} from "@purr/api-types";

import { diffBodyHeight, shapeBodyHeight, shapeLines, shapeRows } from "./sectionEstimate.ts";

const shape = (regions: number[], lengths: number[] = []): DiffShapeFile => ({
  path: "a.ts",
  regions,
  lengths: Array.from({ length: SHAPE_LENGTH_BUCKETS }, (_, index) => lengths[index] ?? 0),
});

describe("shapeRows", () => {
  it("counts one hunk's changed rows, its context and its header", () => {
    // Lines 10-11 replaced by 3 lines: 2 deleted, 3 added.
    const one = shape([10, 2, 10, 3]);
    expect(shapeRows(one, 3, "unified")).toEqual({ rows: 3 + 2 + 3 + 3, heads: 1 });
    // Split pairs a region's deletions with its additions.
    expect(shapeRows(one, 3, "split")).toEqual({ rows: 3 + 3 + 3, heads: 1 });
  });

  it("merges regions whose gap fits in two contexts, as git does, and splits the rest", () => {
    // Changes at lines 10 and 16 (a gap of 5 unchanged lines), then at 40.
    const three = shape([10, 1, 10, 1, 16, 1, 16, 1, 40, 1, 40, 1]);
    // Context 3: 10 and 16 merge (5 <= 6); 40 is its own hunk.
    expect(shapeRows(three, 3, "unified")).toEqual({
      rows: 3 + 2 + 5 + 2 + 3 + (3 + 2 + 3),
      heads: 2,
    });
    // Context 2: 5 > 4, three hunks.
    expect(shapeRows(three, 2, "unified").heads).toBe(3);
  });

  it("never counts context before a file's first line", () => {
    expect(shapeRows(shape([1, 1, 1, 1]), 3, "unified").rows).toBe(2 + 3);
  });

  it("counts an insertion's position after its old line", () => {
    // 2 lines inserted after old line 5: no deletion.
    expect(shapeRows(shape([5, 0, 6, 2]), 3, "unified")).toEqual({ rows: 3 + 2 + 3, heads: 1 });
  });
});

describe("shapeLines", () => {
  it("weighs rows by how many visual lines the changed lines' lengths wrap to", () => {
    // Half the changed lines are 0-15 characters, half 32-47: at 20 characters
    // a line, one visual line, and two (lengths 32-40) or three (41-47), 39/16
    // on average over the bucket.
    const mixed = shape([10, 1, 10, 1], [5, 0, 5]);
    expect(SHAPE_LENGTH_BUCKET).toBe(16);
    expect(shapeLines(mixed, 10, 20)).toBe((10 * (5 * 1 + 5 * (39 / 16))) / 10);
    // Without a width (no wrapping), one line a row.
    expect(shapeLines(mixed, 10, null)).toBe(10);
  });

  it("follows the column's width within a bucket, not only across bucket middles", () => {
    // Every changed line is 32-47 characters. At 47 a line they all fit; at 40,
    // lengths 41-47 (7 of the bucket's 16) take a second line. The bucket's
    // middle (40) fits both, so a midpoint reading would see no difference.
    const near = shape([10, 1, 10, 1], [0, 0, 16]);
    expect(shapeLines(near, 16, 47)).toBe(16);
    expect(shapeLines(near, 16, 40)).toBe(16 + 7);
  });
});

describe("shapeBodyHeight", () => {
  // A placeholder of a fractional height puts every row below it off the
  // whole-pixel grid the pane scrolls in: no correction can then land a row
  // exactly where it was, and the reader drifts by half a pixel.
  it("is a whole number of pixels", () => {
    const wrapped = shape([10, 1, 10, 1], [1, 0, 2]);
    const height = shapeBodyHeight(wrapped, 3, "unified", { unified: 21, left: 10, right: 10 });
    expect(Number.isInteger(height)).toBe(true);
  });
});

/** The row at the top of a hunk, as tall as Chrome draws it. */
const HEAD_PX = 28;

describe("the height of a hunk's header", () => {
  it("is its own, not a line's, from a shape", () => {
    // Two hunks: three lines of context, one changed, three of context.
    const two = shape([10, 0, 11, 1, 40, 0, 42, 1]);
    expect(shapeBodyHeight(two, 3, "unified", null)).toBe(2 * HEAD_PX + 14 * 20);
  });

  it("is its own from a diff, and a row for lines that are folded away is as tall", () => {
    const line = { type: "add" as const, oldNumber: null, newNumber: 1, text: "a" };
    const hunk = { header: "", oldStart: 0, newStart: 1, lines: [line] };
    const elsewhere = { lines: 4, stops: ["two"], key: "RIGHT:5-8", rows: [] };
    const file: DiffFile = {
      oldPath: "a.ts",
      path: "a.ts",
      displayPath: "a.ts",
      oldBlob: null,
      newBlob: null,
      status: "modified",
      binary: false,
      additions: 5,
      deletions: 0,
      hunks: [hunk, { ...hunk, lines: [], elsewhere }],
    };
    expect(diffBodyHeight(file, "unified", null)).toBe(2 * HEAD_PX + 20);
    expect(diffBodyHeight({ ...file }, "split", null)).toBe(2 * HEAD_PX + 20);
  });
});

describe("diffBodyHeight", () => {
  const addedFile: DiffFile = {
    oldPath: null,
    path: "src/new.ts",
    displayPath: "src/new.ts",
    oldBlob: null,
    newBlob: "blob123",
    status: "added",
    binary: false,
    additions: 3,
    deletions: 0,
    hunks: [
      {
        header: "@@ -0,0 +1,3 @@",
        oldStart: 0,
        newStart: 1,
        lines: [
          { type: "add", oldNumber: null, newNumber: 1, text: "x".repeat(60) },
          { type: "add", oldNumber: null, newNumber: 2, text: "const b = 2;" },
          { type: "add", oldNumber: null, newNumber: 3, text: "const c = 3;" },
        ],
      },
    ],
  };

  const removedFile: DiffFile = {
    oldPath: "src/old.ts",
    path: null,
    displayPath: "src/old.ts",
    oldBlob: "blob456",
    newBlob: null,
    status: "removed",
    binary: false,
    additions: 0,
    deletions: 3,
    hunks: [
      {
        header: "@@ -1,3 +0,0 @@",
        oldStart: 1,
        newStart: 0,
        lines: [
          { type: "del", oldNumber: 1, newNumber: null, text: "const a = 1;" },
          { type: "del", oldNumber: 2, newNumber: null, text: "const b = 2;" },
          { type: "del", oldNumber: 3, newNumber: null, text: "const c = 3;" },
        ],
      },
    ],
  };

  it("section estimate for a one-sided file equals its unified estimate", () => {
    const chars = { unified: 80, left: 40, right: 40 };
    expect(diffBodyHeight(addedFile, "split", chars)).toBe(
      diffBodyHeight(addedFile, "unified", chars),
    );
    expect(diffBodyHeight(removedFile, "split", chars)).toBe(
      diffBodyHeight(removedFile, "unified", chars),
    );
  });
});
