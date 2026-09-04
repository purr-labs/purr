// Geometry tests for `addPanelWithEqualShare` (PrDock's "open in split"
// sizing) against a REAL dockview instance. jsdom has no layout engine, but
// dockview's splitview math is pure bookkeeping driven by explicit
// `layout(width, height)` calls — so these tests drive that API directly and
// assert on the sizes dockview itself reports, which is exactly what the
// browser renders from.
//
// The bug matrix being pinned:
//  - adding a split panel must never leave the row overflowing its container
//    (group widths always sum to the dock's width);
//  - the new panel gets an equal 1/(N+1) share;
//  - the N pre-existing panels shrink proportionally, preserving their
//    mutual ratios (dockview's default "distribute" sizing instead equalises
//    every group, destroying a dragged-in-place 1:2 arrangement);
//  - a serialized layout (per-PR persistence) restores its proportions and
//    stays overflow-free even when restored at a different container size.
import { describe, expect, it } from "vitest";
import { DockviewApi, DockviewComponent } from "dockview";

import { addPanelWithEqualShare } from "./PrDock.tsx";

const makeDock = (width = 1200, height = 600): { dock: DockviewComponent; api: DockviewApi } => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const dock = new DockviewComponent(container, {
    createComponent: () => {
      const element = document.createElement("div");
      return { element, init: () => {}, update: () => {}, dispose: () => {} };
    },
    disableAutoResizing: true,
  });
  dock.layout(width, height);
  return { dock, api: new DockviewApi(dock) };
};

const widths = (api: DockviewApi): number[] => api.groups.map((group) => group.width);

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

describe("addPanelWithEqualShare", () => {
  it("splits a single full-width panel into two equal halves, no overflow", () => {
    const { api } = makeDock();
    api.addPanel({ id: "a", component: "diff", title: "a" });
    expect(widths(api)).toEqual([1200]);

    addPanelWithEqualShare(api, {
      id: "b",
      component: "diff",
      title: "b",
      referencePanel: "a",
    });

    expect(widths(api)).toEqual([600, 600]);
    expect(sum(widths(api))).toBe(api.width);
  });

  it("gives the new panel 1/(N+1) and shrinks a 1:2 arrangement proportionally", () => {
    const { api } = makeDock();
    api.addPanel({ id: "a", component: "diff", title: "a" });
    api.addPanel({
      id: "b",
      component: "diff",
      title: "b",
      position: { referencePanel: "a", direction: "right" },
    });
    // The user dragged the boundary to a deliberate 1:2.
    api.groups[0]!.api.setSize({ width: 400 });
    expect(widths(api)).toEqual([400, 800]);

    addPanelWithEqualShare(api, {
      id: "c",
      component: "diff",
      title: "c",
      referencePanel: "b",
    });

    const all = widths(api);
    const [a, b, c] = [all[0]!, all[1]!, all[2]!];
    // No overflow: everything still fits the dock exactly.
    expect(sum([a, b, c])).toBe(api.width);
    // The new panel got an equal 1/3 share (±rounding).
    expect(c).toBeCloseTo(1200 / 3, -1);
    // The old panels kept their 1:2 ratio inside the reduced share.
    expect(b / a).toBeCloseTo(2, 1);
    expect(a).toBeCloseTo((1200 * 2) / 3 / 3, -1);
    expect(b).toBeCloseTo(((1200 * 2) / 3 / 3) * 2, -1);
  });

  it("equalises N same-sized panels into N+1 same-sized panels", () => {
    const { api } = makeDock();
    api.addPanel({ id: "a", component: "diff", title: "a" });
    addPanelWithEqualShare(api, { id: "b", component: "diff", title: "b", referencePanel: "a" });
    addPanelWithEqualShare(api, { id: "c", component: "diff", title: "c", referencePanel: "b" });

    const all = widths(api);
    const [a, b, c] = [all[0]!, all[1]!, all[2]!];
    expect(sum([a, b, c])).toBe(api.width);
    for (const width of [a, b, c]) expect(width).toBeCloseTo(400, -1);
  });

  it("leaves dockview's own sizing alone when the dock has no size yet", () => {
    // Before the dock's first real layout (e.g. panels added while the tab
    // is still mounting) there is nothing meaningful to apportion; dockview's
    // later layout() distributes proportionally on its own.
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dock = new DockviewComponent(container, {
      createComponent: () => {
        const element = document.createElement("div");
        return { element, init: () => {}, update: () => {}, dispose: () => {} };
      },
      disableAutoResizing: true,
    });
    const api = new DockviewApi(dock);
    api.addPanel({ id: "a", component: "diff", title: "a" });
    expect(() =>
      addPanelWithEqualShare(api, { id: "b", component: "diff", title: "b", referencePanel: "a" }),
    ).not.toThrow();
    dock.layout(1200, 600);
    expect(sum(widths(api))).toBe(1200);
    expect(widths(api)).toEqual([600, 600]);
  });

  it("treats a vertical stack as ONE column: {a over b} | c + split next to c → equal thirds", () => {
    const { api } = makeDock();
    api.addPanel({ id: "a", component: "diff", title: "a" });
    api.addPanel({
      id: "c",
      component: "diff",
      title: "c",
      position: { referencePanel: "a", direction: "right" },
    });
    // The user drags b BELOW a: column 0 is now a vertical stack. The flat
    // group list sees three groups, but the row has only TWO columns — the
    // old per-group math counted the stack's width once per stacked group
    // and inverted the goal (stack squashed 600→300, c untouched at 600).
    api.addPanel({
      id: "b",
      component: "diff",
      title: "b",
      position: { referencePanel: "a", direction: "below" },
    });
    const groupOf = (id: string) => api.getPanel(id)!.group;
    expect([groupOf("a").width, groupOf("b").width, groupOf("c").width]).toEqual([600, 600, 600]);
    // Pin a deliberate 1:2 INSIDE the stack so "internal splits untouched"
    // is a real assertion, not a default.
    groupOf("a").api.setSize({ height: 200 });
    expect([groupOf("a").height, groupOf("b").height]).toEqual([200, 400]);

    addPanelWithEqualShare(api, { id: "d", component: "diff", title: "d", referencePanel: "c" });

    // Three COLUMNS at (roughly) equal thirds — the stack shrank once, as a
    // unit, exactly as much as c did.
    expect(groupOf("a").width).toBeCloseTo(400, -1);
    expect(groupOf("b").width).toBe(groupOf("a").width);
    expect(groupOf("c").width).toBeCloseTo(400, -1);
    expect(groupOf("d").width).toBeCloseTo(400, -1);
    // No overflow: the columns fill the dock exactly (stack counted once).
    expect(groupOf("a").width + groupOf("c").width + groupOf("d").width).toBe(api.width);
    // The stack's internal 1:2 split is untouched by the width change.
    expect([groupOf("a").height, groupOf("b").height]).toEqual([200, 400]);
  });

  it("preserves a stack column's ratio to its neighbour: {a over b}:c at 1:2 stays 1:2", () => {
    const { api } = makeDock();
    api.addPanel({ id: "a", component: "diff", title: "a" });
    api.addPanel({
      id: "c",
      component: "diff",
      title: "c",
      position: { referencePanel: "a", direction: "right" },
    });
    api.addPanel({
      id: "b",
      component: "diff",
      title: "b",
      position: { referencePanel: "a", direction: "below" },
    });
    const groupOf = (id: string) => api.getPanel(id)!.group;
    // Drag the column boundary to 1:2 (stack 400, c 800).
    groupOf("a").api.setSize({ width: 400 });
    expect([groupOf("a").width, groupOf("b").width, groupOf("c").width]).toEqual([400, 400, 800]);

    addPanelWithEqualShare(api, { id: "d", component: "diff", title: "d", referencePanel: "c" });

    const stack = groupOf("a").width;
    const c = groupOf("c").width;
    const d = groupOf("d").width;
    expect(stack + c + d).toBe(api.width);
    expect(d).toBeCloseTo(1200 / 3, -1);
    expect(c / stack).toBeCloseTo(2, 1);
  });

  it("round-trips a resized layout through toJSON/fromJSON without overflow, preserving proportions", () => {
    const { api } = makeDock();
    api.addPanel({ id: "a", component: "diff", title: "a" });
    addPanelWithEqualShare(api, { id: "b", component: "diff", title: "b", referencePanel: "a" });
    api.groups[0]!.api.setSize({ width: 400 });
    expect(widths(api)).toEqual([400, 800]);
    const saved = api.toJSON();

    // Same-size restore: exact geometry back.
    const { api: sameSize } = makeDock();
    sameSize.fromJSON(saved);
    expect(widths(sameSize)).toEqual([400, 800]);
    expect(sum(widths(sameSize))).toBe(sameSize.width);

    // Restore into a narrower container (window was resized since the save):
    // proportions hold, and the row still fits exactly — no overflow.
    const { api: narrower } = makeDock(900, 600);
    narrower.fromJSON(saved);
    const pair = widths(narrower);
    const [a, b] = [pair[0]!, pair[1]!];
    expect(a + b).toBe(900);
    expect(b / a).toBeCloseTo(2, 1);

    // And adding a split panel to the restored layout keeps the invariants.
    addPanelWithEqualShare(narrower, {
      id: "c",
      component: "diff",
      title: "c",
      referencePanel: "b",
    });
    const trio = widths(narrower);
    const [ra, rb, rc] = [trio[0]!, trio[1]!, trio[2]!];
    expect(sum([ra, rb, rc])).toBe(900);
    expect(rc).toBeCloseTo(300, -1);
    expect(rb / ra).toBeCloseTo(2, 1);
  });
});
