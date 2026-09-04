import { describe, expect, it } from "vitest";

import { dropIndexAt, DRAG_THRESHOLD_PX, type TabExtent } from "./tabReorder.ts";

/** Three 100px tabs with 2px gaps, at the strip's usual left inset. */
const strip: TabExtent[] = [
  { left: 8, right: 108 },
  { left: 110, right: 210 },
  { left: 212, right: 312 },
];

describe("dropIndexAt", () => {
  it("names the tab the pointer is over", () => {
    expect(dropIndexAt(50, strip)).toBe(0);
    expect(dropIndexAt(150, strip)).toBe(1);
    expect(dropIndexAt(300, strip)).toBe(2);
  });

  it("counts a tab's own edges as being over it", () => {
    expect(dropIndexAt(8, strip)).toBe(0);
    expect(dropIndexAt(108, strip)).toBe(0);
    expect(dropIndexAt(110, strip)).toBe(1);
  });

  it("resolves the gap between two tabs to the one on its right", () => {
    expect(dropIndexAt(109, strip)).toBe(1);
    expect(dropIndexAt(211, strip)).toBe(2);
  });

  it("clamps to the strip past either end", () => {
    expect(dropIndexAt(-40, strip)).toBe(0);
    expect(dropIndexAt(0, strip)).toBe(0);
    expect(dropIndexAt(313, strip)).toBe(2);
    expect(dropIndexAt(9999, strip)).toBe(2);
  });

  it("reports -1 for an empty strip rather than naming an index that does not exist", () => {
    expect(dropIndexAt(50, [])).toBe(-1);
  });

  it("keeps the threshold small enough to feel immediate and large enough to survive a click", () => {
    // The two properties `PrTabs` relies on, asserted as a range rather than
    // as the literal (which would just restate the constant): a click's
    // incidental 1–2px of travel must NOT arm a drag, and a deliberate 8px
    // one must.
    expect(DRAG_THRESHOLD_PX).toBeGreaterThan(2);
    expect(DRAG_THRESHOLD_PX).toBeLessThan(8);
  });
});
