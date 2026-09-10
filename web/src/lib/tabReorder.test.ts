import { describe, expect, it } from "vitest";

import {
  autoscrollDirection,
  AUTOSCROLL_EDGE_PX,
  dropIndexAt,
  DRAG_THRESHOLD_PX,
  shiftExtents,
  type TabExtent,
} from "./tabReorder.ts";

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

describe("autoscrollDirection", () => {
  /** A strip 400px wide at the viewport's left edge. */
  const nav: TabExtent = { left: 0, right: 400 };

  it("is inert across the whole middle of the strip", () => {
    expect(autoscrollDirection(200, nav)).toBe(0);
    expect(autoscrollDirection(AUTOSCROLL_EDGE_PX + 1, nav)).toBe(0);
    expect(autoscrollDirection(400 - AUTOSCROLL_EDGE_PX - 1, nav)).toBe(0);
  });

  it("scrolls left inside the left edge zone and right inside the right one", () => {
    expect(autoscrollDirection(0, nav)).toBe(-1);
    expect(autoscrollDirection(AUTOSCROLL_EDGE_PX - 1, nav)).toBe(-1);
    expect(autoscrollDirection(400, nav)).toBe(1);
    expect(autoscrollDirection(400 - AUTOSCROLL_EDGE_PX + 1, nav)).toBe(1);
  });

  it("keeps scrolling once the pointer has left the strip entirely", () => {
    // A drag can be pulled well past the edge; the zone has no far side.
    expect(autoscrollDirection(-500, nav)).toBe(-1);
    expect(autoscrollDirection(9999, nav)).toBe(1);
  });

  it("measures the zones from the STRIP, not the viewport", () => {
    const offset: TabExtent = { left: 1000, right: 1400 };
    expect(autoscrollDirection(1200, offset)).toBe(0);
    expect(autoscrollDirection(1000, offset)).toBe(-1);
    expect(autoscrollDirection(1400, offset)).toBe(1);
  });
});

describe("shiftExtents", () => {
  it("moves every extent LEFT when the strip scrolled right", () => {
    expect(shiftExtents(strip, 50)).toEqual([
      { left: -42, right: 58 },
      { left: 60, right: 160 },
      { left: 162, right: 262 },
    ]);
  });

  it("moves them right for a negative delta", () => {
    expect(shiftExtents([{ left: 10, right: 20 }], -5)).toEqual([{ left: 15, right: 25 }]);
  });

  it("returns the SAME array for a zero delta — a clamped scroll changed nothing", () => {
    expect(shiftExtents(strip, 0)).toBe(strip);
  });

  it("composes with dropIndexAt: a scrolled strip resolves the same pointer elsewhere", () => {
    // x=150 sits over tab 1 before the scroll and over tab 2 after it.
    expect(dropIndexAt(150, strip)).toBe(1);
    expect(dropIndexAt(150, shiftExtents(strip, 102))).toBe(2);
  });
});

describe("vertical geometry (Y axis)", () => {
  const verticalList: TabExtent[] = [
    { top: 10, bottom: 40 },
    { top: 44, bottom: 74 },
    { top: 78, bottom: 108 },
  ];

  it("dropIndexAt resolves vertical coordinates", () => {
    expect(dropIndexAt(20, verticalList, "y")).toBe(0);
    expect(dropIndexAt(40, verticalList, "y")).toBe(0);
    expect(dropIndexAt(42, verticalList, "y")).toBe(1);
    expect(dropIndexAt(60, verticalList, "y")).toBe(1);
    expect(dropIndexAt(90, verticalList, "y")).toBe(2);
    expect(dropIndexAt(-10, verticalList, "y")).toBe(0);
    expect(dropIndexAt(200, verticalList, "y")).toBe(2);
  });

  it("autoscrollDirection scrolls up and down inside vertical edge zones", () => {
    const listContainer: TabExtent = { top: 0, bottom: 300 };
    expect(autoscrollDirection(150, listContainer, "y")).toBe(0);
    expect(autoscrollDirection(10, listContainer, "y")).toBe(-1);
    expect(autoscrollDirection(290, listContainer, "y")).toBe(1);
  });

  it("shiftExtents shifts top and bottom by delta", () => {
    expect(shiftExtents(verticalList, 10, "y")).toEqual([
      { top: 0, bottom: 30 },
      { top: 34, bottom: 64 },
      { top: 68, bottom: 98 },
    ]);
  });
});
