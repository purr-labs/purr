import { describe, expect, it } from "vitest";

import {
  codeSelection,
  extendRemovedSelection,
  extendSelection,
  inRemovedSelection,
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

describe("a selection of lines a later push removed", () => {
  const removal = { id: "9f3", version: "1" };
  const removed = extendRemovedSelection(null, "a.ts", removal, 3);

  it("selects no line of the diff, and a line of the diff none of it", () => {
    for (const side of ["LEFT", "RIGHT"] as const) {
      expect(inSelection(removed, "a.ts", side, 3)).toBe(false);
      expect(inRemovedSelection(startSelection("a.ts", side, 3), removal, 3)).toBe(false);
    }
    expect(inRemovedSelection(removed, removal, 3)).toBe(true);
    expect(inRemovedSelection(removed, { ...removal, id: "9f4" }, 3)).toBe(false);
    expect(inRemovedSelection(removed, { ...removal, version: "2" }, 3)).toBe(false);
    expect(codeSelection(removed)).toBeNull();
    expect(codeSelection(startSelection("a.ts", "LEFT", 3))).not.toBeNull();
  });

  it("extends within its removal, and starts again in another one or in the diff", () => {
    const range = extendRemovedSelection(removed, "a.ts", removal, 1);
    expect(selectionBounds(range)).toMatchObject({ start: 1, end: 3 });
    for (const other of [
      { ...removal, id: "other" },
      { ...removal, version: "2" },
    ]) {
      expect(selectionBounds(extendRemovedSelection(range, "a.ts", other, 7))).toMatchObject({
        start: 7,
        end: 7,
      });
    }
    expect(extendSelection(range, "a.ts", range.side, 8)).toEqual(
      startSelection("a.ts", range.side, 8),
    );
    expect(
      extendRemovedSelection(startSelection("a.ts", range.side, 2), "a.ts", removal, 5),
    ).toMatchObject({ anchor: 5, head: 5 });
  });
});
