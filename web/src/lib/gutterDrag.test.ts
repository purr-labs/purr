import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { beginLineSelection, useUi } from "../store.ts";
import { resetUi } from "../test/fixtures.tsx";
import {
  cleanupGutterDrag,
  onWindowPointerMove,
  onWindowPointerUp,
  startGutterDrag,
  startRemovalDrag,
} from "./gutterDrag.ts";
import { selectionBounds } from "./lineSelection.ts";
import { removedLineKey } from "./removals.ts";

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

describe("a drag over the lines of a removal", () => {
  // Line 1; five removed lines of "9f3" and two of "7"; line 2. An id may start with digits.
  let rows: HTMLElement[];
  const commits: { from: number; to: number }[] = [];

  beforeEach(() => {
    resetUi({ path: "a.ts", view: "unified" });
    commits.length = 0;
    const row = (name: "rightKey" | "removalKey", key: string): HTMLElement => {
      const tr = document.createElement("tr");
      tr.dataset[name] = key;
      if (name === "removalKey") tr.dataset.removedLine = "";
      const cell = document.createElement("td");
      if (name === "rightKey") cell.dataset.lineKey = key;
      tr.append(cell);
      return tr;
    };
    rows = [
      row("rightKey", "RIGHT:1"),
      ...[1, 2, 3, 4, 5].map((line) => row("removalKey", removedLineKey("9f3", "RIGHT:2", line))),
      ...[1, 2].map((line) => row("removalKey", removedLineKey("7", "RIGHT:2", line))),
      row("rightKey", "RIGHT:2"),
    ];
    const table = document.createElement("table");
    table.append(...rows);
    document.body.append(table);
  });

  afterEach(() => {
    cleanupGutterDrag();
    Reflect.deleteProperty(document, "elementFromPoint");
    document.body.innerHTML = "";
  });

  const cell = (index: number): HTMLElement => rows[index]!.querySelector("td")!;
  const press = (line: number): void =>
    startRemovalDrag(1, cell(line), {
      id: "9f3",
      count: 5,
      line,
      onCommit: (pressed, head) => commits.push({ from: pressed, to: head }),
    });
  const painted = (): number[] =>
    rows.flatMap((row, index) => (row.hasAttribute("data-dragged") ? [index] : []));
  const release = (): void =>
    onWindowPointerUp(new PointerEvent("pointerup", { pointerId: 1, button: 0 }));

  it("shows its range and changes nothing in the store, then gives the range once", () => {
    const changed = vi.fn();
    const stop = useUi.subscribe(changed);
    press(3);
    moveOnto(cell(4));
    moveOnto(cell(5));
    expect(painted()).toEqual([3, 4, 5]);
    moveOnto(cell(2));
    expect(painted()).toEqual([2, 3]);
    release();
    stop();
    expect(changed).not.toHaveBeenCalled();
    expect(commits).toEqual([{ from: 3, to: 2 }]);
    expect(painted()).toEqual([]);
  });

  it("ends at the removal's edge when the pointer leaves it", () => {
    press(3);
    moveOnto(cell(7));
    expect(painted()).toEqual([3, 4, 5]);
    moveOnto(cell(0));
    expect(painted()).toEqual([1, 2, 3]);
    moveOnto(cell(8));
    release();
    expect(commits).toEqual([{ from: 3, to: 5 }]);
  });

  it("keeps its range where the pointer is over no row", () => {
    press(3);
    moveOnto(cell(4));
    moveOnto(document.body);
    expect(painted()).toEqual([3, 4]);
  });

  it("gives nothing for a press that ends on its own line, or one that is cancelled", () => {
    press(3);
    moveOnto(cell(3));
    release();
    press(3);
    moveOnto(cell(5));
    moveOnto(cell(3));
    release();
    press(3);
    moveOnto(cell(5));
    cleanupGutterDrag();
    expect(commits).toEqual([]);
    expect(painted()).toEqual([]);
  });

  it("never becomes a selection of the diff's lines, whatever the id", () => {
    startGutterDrag("comment", true, 1, cell(0));
    beginLineSelection("a.ts", "RIGHT", 1, false);
    moveOnto(cell(6));
    moveOnto(cell(7));
    expect(useUi.getState().lineSelection).toMatchObject({ anchor: 1, head: 1 });
  });
});
