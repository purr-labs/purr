import { describe, expect, it, vi } from "vitest";

import { holdPanes, registerPaneHold } from "./paneHolds.ts";
import { LAYOUT_CORRECTION_MS } from "./readerPlace.ts";

const fakeReader = () => {
  const extend = vi.fn();
  return { extend, begin: vi.fn((_windowMs: number) => ({ extend })) };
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
