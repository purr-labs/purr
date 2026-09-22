import { describe, expect, it } from "vitest";
import { buildDropSlots, eligibleSlots, nearestSlot, type DragItem } from "./dropSlots.ts";

describe("dropSlots", () => {
  it("builds N+1 slots with correct y, tabIndex, and group boundary detection", () => {
    // Layout:
    // Custom Group G1 (expanded):
    //   Header: top 0, bottom 30
    //   Row P1: top 30, bottom 60
    //   Row P2: top 60, bottom 90
    // Singleton P3:
    //   Row P3: top 100, bottom 130
    // Collapsed Stack S1:
    //   Header: top 140, bottom 170 (accounts for 2 tabs)
    const items: DragItem[] = [
      {
        key: "g1",
        kind: "header",
        groupKey: "g1",
        groupKind: "custom",
        groupId: "g1-id",
        tabKeys: [],
        top: 0,
        bottom: 30,
      },
      {
        key: "p1",
        kind: "row",
        groupKey: "g1",
        groupKind: "custom",
        groupId: "g1-id",
        tabKeys: ["p1"],
        top: 30,
        bottom: 60,
      },
      {
        key: "p2",
        kind: "row",
        groupKey: "g1",
        groupKind: "custom",
        groupId: "g1-id",
        tabKeys: ["p2"],
        top: 60,
        bottom: 90,
      },
      {
        key: "p3",
        kind: "row",
        groupKey: "p3",
        groupKind: "singleton",
        tabKeys: ["p3"],
        top: 100,
        bottom: 130,
      },
      {
        key: "s1",
        kind: "header",
        groupKey: "s1",
        groupKind: "stack",
        tabKeys: ["p4", "p5"],
        top: 140,
        bottom: 170,
      },
    ];

    const slots = buildDropSlots(items);
    expect(slots).toHaveLength(6); // 5 items -> 6 slots

    // Slot 0: above G1 header
    expect(slots[0]).toEqual({
      y: 0,
      tabIndex: 0,
      insideGroupKey: null,
      insideGroupId: null,
      anchorKey: "g1",
      anchorSide: "before",
    });

    // Slot 1: between G1 header and P1 (inside custom group)
    expect(slots[1]).toEqual({
      y: 30,
      tabIndex: 0,
      insideGroupKey: "g1",
      insideGroupId: "g1-id",
      anchorKey: "g1",
      anchorSide: "after",
    });

    // Slot 2: between P1 and P2 (inside custom group)
    expect(slots[2]).toEqual({
      y: 60,
      tabIndex: 1,
      insideGroupKey: "g1",
      insideGroupId: "g1-id",
      anchorKey: "p1",
      anchorSide: "after",
    });

    // Slot 3: between P2 and P3 (boundary between G1 and singleton P3)
    expect(slots[3]).toEqual({
      y: 95,
      tabIndex: 2,
      insideGroupKey: null,
      insideGroupId: null,
      anchorKey: "p2",
      anchorSide: "after",
    });

    // Slot 4: between P3 and S1 header (boundary between singleton P3 and Stack S1)
    expect(slots[4]).toEqual({
      y: 135,
      tabIndex: 3,
      insideGroupKey: null,
      insideGroupId: null,
      anchorKey: "p3",
      anchorSide: "after",
    });

    // Slot 5: below S1 header (trailing gap)
    expect(slots[5]).toEqual({
      y: 170,
      tabIndex: 5, // 0 + 1 + 1 + 1 + 2 = 5
      insideGroupKey: null,
      insideGroupId: null,
      anchorKey: "s1",
      anchorSide: "after",
    });
  });

  it("filters eligible slots correctly for groups vs rows", () => {
    const items: DragItem[] = [
      {
        key: "g1",
        kind: "header",
        groupKey: "g1",
        groupKind: "custom",
        groupId: "g1-id",
        tabKeys: [],
        top: 0,
        bottom: 30,
      },
      {
        key: "p1",
        kind: "row",
        groupKey: "g1",
        groupKind: "custom",
        groupId: "g1-id",
        tabKeys: ["p1"],
        top: 30,
        bottom: 60,
      },
      {
        key: "p2",
        kind: "row",
        groupKey: "p2",
        groupKind: "singleton",
        tabKeys: ["p2"],
        top: 70,
        bottom: 100,
      },
    ];

    const slots = buildDropSlots(items);
    // Slot 0: above g1 (boundary)
    // Slot 1: inside g1 (inside custom group)
    // Slot 2: between g1 and p2 (boundary)
    // Slot 3: after p2 (boundary)

    const groupSlots = eligibleSlots(slots, "custom");
    expect(groupSlots.map((s) => s.anchorKey)).toEqual(["g1", "p1", "p2"]);
    expect(groupSlots.every((s) => s.insideGroupKey === null)).toBe(true);

    const rowSlots = eligibleSlots(slots, "row");
    expect(rowSlots).toHaveLength(4); // all 4 slots are valid for a row (3 boundaries + 1 inside custom group)
  });

  it("finds the nearest slot based on y coordinate", () => {
    const slots = [
      {
        y: 10,
        tabIndex: 0,
        insideGroupKey: null,
        insideGroupId: null,
        anchorKey: "a",
        anchorSide: "before" as const,
      },
      {
        y: 50,
        tabIndex: 1,
        insideGroupKey: null,
        insideGroupId: null,
        anchorKey: "b",
        anchorSide: "after" as const,
      },
      {
        y: 100,
        tabIndex: 2,
        insideGroupKey: null,
        insideGroupId: null,
        anchorKey: "c",
        anchorSide: "after" as const,
      },
    ];

    expect(nearestSlot(0, slots)?.y).toBe(10);
    expect(nearestSlot(25, slots)?.y).toBe(10);
    expect(nearestSlot(35, slots)?.y).toBe(50);
    expect(nearestSlot(70, slots)?.y).toBe(50);
    expect(nearestSlot(80, slots)?.y).toBe(100);
    expect(nearestSlot(150, slots)?.y).toBe(100);
  });
});
