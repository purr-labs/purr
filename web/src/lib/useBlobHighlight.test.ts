import { describe, expect, it } from "vitest";

import { highlightSides } from "../queries.ts";

const file = { path: "a.ts", oldPath: "a.ts", oldBlob: "old-blob", newBlob: "new-blob" };
const revs = { left: "left-rev", right: "right-rev" };

describe("highlightSides", () => {
  it("names both sides' blobs, at the diff's own revs", () => {
    const sides = highlightSides(revs, file);
    expect(sides.left).toEqual({ blob: "old-blob", rev: "left-rev", path: "a.ts" });
    expect(sides.right).toEqual({ blob: "new-blob", rev: "right-rev", path: "a.ts" });
  });

  it("has nothing to highlight on a side the diff has no file on", () => {
    expect(highlightSides(revs, { ...file, oldPath: null, oldBlob: null })).toEqual({
      left: null,
      right: { blob: "new-blob", rev: "right-rev", path: "a.ts" },
    });
  });
});
