import { describe, expect, it, vi } from "vitest";

import { holdPanes, registerPaneEnd, registerPaneHold, shiftPane } from "./paneHolds.ts";
import { LAYOUT_CORRECTION_MS } from "./readerPlace.ts";

const fakeReader = () => {
  const extend = vi.fn();
  return { extend, begin: vi.fn((_windowMs: number) => ({ extend })), shift: vi.fn() };
};

describe("holdPanes", () => {
  it("holds every registered pane once, and none that has unregistered", () => {
    const left = fakeReader();
    const right = fakeReader();
    const dropLeft = registerPaneHold("left", left);
    const dropRight = registerPaneHold("right", right);

    const hold = holdPanes();
    expect(left.begin.mock.calls).toEqual([[LAYOUT_CORRECTION_MS]]);
    expect(right.begin.mock.calls).toEqual([[LAYOUT_CORRECTION_MS]]);

    hold.extend();
    expect(left.extend).toHaveBeenCalledTimes(1);
    expect(right.extend).toHaveBeenCalledTimes(1);

    dropLeft();
    holdPanes();
    expect(left.begin).toHaveBeenCalledTimes(1);
    expect(right.begin).toHaveBeenCalledTimes(2);

    dropRight();
    holdPanes();
    expect(right.begin).toHaveBeenCalledTimes(2);
  });

  it("keeps a pane registered again when its earlier registration is withdrawn", () => {
    const before = fakeReader();
    const after = fakeReader();
    const dropBefore = registerPaneHold("main", before);
    const dropAfter = registerPaneHold("main", after);
    dropBefore();
    holdPanes();
    expect(before.begin).not.toHaveBeenCalled();
    expect(after.begin).toHaveBeenCalledTimes(1);
    dropAfter();
  });
});

describe("shiftPane", () => {
  it("asks only the pane that something above it moved", () => {
    const [left, right] = [fakeReader(), fakeReader()];
    const drops = [registerPaneHold("left", left), registerPaneHold("right", right)];
    shiftPane("right", 40);
    shiftPane("gone", 40);
    expect(left.shift).not.toHaveBeenCalled();
    expect(right.shift.mock.calls).toEqual([[40, undefined]]);
    for (const drop of drops) drop();
  });

  it("gives a pane what makes room at its end, until that is withdrawn", () => {
    const reader = fakeReader();
    const [before, after] = [vi.fn(), vi.fn()];
    const drops = [registerPaneHold("main", reader), registerPaneEnd("other", vi.fn())];
    const dropBefore = registerPaneEnd("main", before);
    const dropAfter = registerPaneEnd("main", after);
    dropBefore();
    shiftPane("main", 40);
    dropAfter();
    shiftPane("main", 40);
    expect(reader.shift.mock.calls).toEqual([
      [40, after],
      [40, undefined],
    ]);
    for (const drop of drops) drop();
  });
});
