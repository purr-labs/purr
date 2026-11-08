import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { beginLineSelection, useUi } from "../store.ts";
import { resetUi } from "../test/fixtures.tsx";
import { cleanupGutterDrag, onWindowPointerMove, startGutterDrag } from "./gutterDrag.ts";
import { selectionBounds } from "./lineSelection.ts";

/**
 * A split-view table: each row carries the keys of the sides it has a line on,
 * and an empty placeholder cell (no `data-line-key`) where a side has none.
 */
const splitTable = (rows: { left: number | null; right: number | null }[]): HTMLElement[] => {
  const table = document.createElement("table");
  const cells: HTMLElement[] = [];
  for (const { left, right } of rows) {
    const tr = document.createElement("tr");
    if (left !== null) tr.dataset.leftKey = `LEFT:${left}`;
    if (right !== null) tr.dataset.rightKey = `RIGHT:${right}`;
    for (const [side, line] of [
      ["LEFT", left],
      ["RIGHT", right],
    ] as const) {
      const num = document.createElement("td");
      if (line !== null) num.dataset.lineKey = `${side}:${line}`;
      const code = document.createElement("td");
      tr.append(num, code);
      if (side === "RIGHT") cells.push(code);
    }
    table.append(tr);
  }
  document.body.append(table);
  return cells;
};

/** Moves the dragging pointer onto `element` (jsdom has no layout to hit-test). */
const moveOnto = (element: HTMLElement): void => {
  document.elementFromPoint = () => element;
  onWindowPointerMove(new PointerEvent("pointermove", { pointerId: 1 }));
};

describe("gutter drag across a split row the dragged side has no line on", () => {
  beforeEach(() => {
    resetUi({ path: "a.ts", view: "split" });
  });

  afterEach(() => {
    cleanupGutterDrag();
    Reflect.deleteProperty(document, "elementFromPoint");
    document.body.innerHTML = "";
  });

  it("keeps the selection's side and anchor, and extends past the empty row", () => {
    // RIGHT 2, then a deletion-only row (right side empty), then RIGHT 3.
    const rightCode = splitTable([
      { left: 2, right: 2 },
      { left: 3, right: null },
      { left: null, right: 3 },
    ]);
    startGutterDrag("mark", true, null, rightCode[0]);
    beginLineSelection("a.ts", "RIGHT", 2, false);

    moveOnto(rightCode[1]!);
    expect(useUi.getState().lineSelection).toMatchObject({ side: "RIGHT", anchor: 2 });

    moveOnto(rightCode[2]!);
    const selection = useUi.getState().lineSelection!;
    expect(selectionBounds(selection)).toEqual({ side: "RIGHT", start: 2, end: 3 });
  });
});
