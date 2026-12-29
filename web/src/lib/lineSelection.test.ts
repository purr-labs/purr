import { describe, expect, it } from "vitest";

import {
  extendSelection,
  inSelection,
  selectionAnchor,
  selectionBounds,
  startSelection,
} from "./lineSelection.ts";

describe("line selection state machine", () => {
  it("starts collapsed at one line of one file", () => {
    const selection = startSelection("a.ts", "RIGHT", 5);
    expect(selection.path).toBe("a.ts");
    expect(selectionBounds(selection)).toEqual({ side: "RIGHT", start: 5, end: 5 });
  });

  it("extends downward and upward, normalizing the bounds", () => {
    const down = extendSelection(startSelection("a.ts", "RIGHT", 5), "a.ts", "RIGHT", 9);
    expect(selectionBounds(down)).toEqual({ side: "RIGHT", start: 5, end: 9 });

    const up = extendSelection(startSelection("a.ts", "RIGHT", 5), "a.ts", "RIGHT", 2);
    expect(selectionBounds(up)).toEqual({ side: "RIGHT", start: 2, end: 5 });
  });

  it("re-extending moves the head but keeps the anchor", () => {
    let selection = startSelection("a.ts", "RIGHT", 5);
    selection = extendSelection(selection, "a.ts", "RIGHT", 9);
    selection = extendSelection(selection, "a.ts", "RIGHT", 3);
    expect(selectionBounds(selection)).toEqual({ side: "RIGHT", start: 3, end: 5 });
  });

  it("restarts on the new side when extended across sides", () => {
    const crossed = extendSelection(startSelection("a.ts", "RIGHT", 5), "a.ts", "LEFT", 9);
    expect(selectionBounds(crossed)).toEqual({ side: "LEFT", start: 9, end: 9 });
  });

  it("restarts on the new file when extended across files", () => {
    // A leftover selection in file A must never grow from file B's gutter.
    const crossed = extendSelection(startSelection("a.ts", "RIGHT", 5), "b.ts", "RIGHT", 9);
    expect(crossed.path).toBe("b.ts");
    expect(selectionBounds(crossed)).toEqual({ side: "RIGHT", start: 9, end: 9 });
  });

  it("restarts from scratch when there is no current selection", () => {
    expect(selectionBounds(extendSelection(null, "a.ts", "LEFT", 4))).toEqual({
      side: "LEFT",
      start: 4,
      end: 4,
    });
  });

  it("keeps the versions its lines are numbered in, for as long as all of them are of those", () => {
    const old = { left: "base", right: "old" };
    const started = startSelection("a.ts", "RIGHT", 5, old);
    expect(started.revs).toEqual(old);
    expect(extendSelection(started, "a.ts", "RIGHT", 9, { ...old }).revs).toEqual(old);
    // Rows of another version, or of who knows which: together they are no lines of either.
    for (const revs of [{ ...old, right: "new" }, { ...old, left: "new" }, null]) {
      const mixed = extendSelection(started, "a.ts", "RIGHT", 9, revs);
      expect(mixed).toEqual({ path: "a.ts", side: "RIGHT", anchor: 5, head: 9 });
      expect(extendSelection(mixed, "a.ts", "RIGHT", 7, old).revs).toBeUndefined();
    }
    const elsewhere = extendSelection(started, "b.ts", "RIGHT", 9, { left: "a", right: "b" });
    expect(elsewhere.revs).toEqual({ left: "a", right: "b" });
  });

  it("inSelection matches only lines inside the range on the same side AND file", () => {
    const selection = extendSelection(startSelection("a.ts", "RIGHT", 8), "a.ts", "RIGHT", 4);
    expect(inSelection(selection, "a.ts", "RIGHT", 4)).toBe(true);
    expect(inSelection(selection, "a.ts", "RIGHT", 6)).toBe(true);
    expect(inSelection(selection, "a.ts", "RIGHT", 8)).toBe(true);
    expect(inSelection(selection, "a.ts", "RIGHT", 3)).toBe(false);
    expect(inSelection(selection, "a.ts", "RIGHT", 9)).toBe(false);
    expect(inSelection(selection, "a.ts", "LEFT", 6)).toBe(false);
    // Same side+line in ANOTHER file never matches — no cross-file leakage.
    expect(inSelection(selection, "b.ts", "RIGHT", 6)).toBe(false);
    expect(inSelection(null, "a.ts", "RIGHT", 6)).toBe(false);
  });

  it("anchors a range comment at the END line with startLine, GitHub-style", () => {
    const range = extendSelection(startSelection("a.ts", "RIGHT", 9), "a.ts", "RIGHT", 4);
    expect(selectionAnchor(range)).toEqual({ side: "RIGHT", line: 9, startLine: 4 });
  });

  it("a collapsed selection anchors as a plain single-line comment", () => {
    expect(selectionAnchor(startSelection("a.ts", "LEFT", 7))).toEqual({ side: "LEFT", line: 7 });
  });
});
