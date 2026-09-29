import { describe, expect, it } from "vitest";

import { makeSession } from "../test/fixtures.tsx";
import { highlightSides } from "./useBlobHighlight.ts";

const file = { path: "a.ts", oldPath: "a.ts", oldBlob: "old-blob", newBlob: "new-blob" };

describe("highlightSides", () => {
  it("names both sides' blobs, at the scope's revs", () => {
    const session = makeSession();
    const sides = highlightSides(session, "head", file);
    expect(sides.left).toEqual({ blob: "old-blob", rev: session.base, path: "a.ts" });
    expect(sides.right).toEqual({ blob: "new-blob", rev: session.head, path: "a.ts" });
  });

  it("has nothing to highlight while a since scope's left side is unresolved", () => {
    // No view for the scope yet: its left (the replayed baseline) is unknown.
    expect(highlightSides(makeSession(), `since:${"ab".repeat(20)}`, file)).toEqual({
      left: null,
      right: null,
    });
  });
});
