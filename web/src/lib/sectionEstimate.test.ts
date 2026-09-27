import { describe, expect, it } from "vitest";
import { SHAPE_LENGTH_BUCKET, SHAPE_LENGTH_BUCKETS, type DiffShapeFile } from "@purr/api-types";

import { shapeBodyHeight, shapeLines, shapeRows } from "./sectionEstimate.ts";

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
    // Half the changed lines are 0-15 characters, half 32-47 (their bucket's
    // middle is 40): at 20 characters a line, one and two visual lines.
    const mixed = shape([10, 1, 10, 1], [5, 0, 5]);
    expect(SHAPE_LENGTH_BUCKET).toBe(16);
    expect(shapeLines(mixed, 10, 20)).toBe(15);
    // Without a width (no wrapping), one line a row.
    expect(shapeLines(mixed, 10, null)).toBe(10);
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
