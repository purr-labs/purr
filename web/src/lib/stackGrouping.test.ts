// `groupByStack` — the generic anchor-and-position grouping rule shared by
// `tabGroups.ts` (the tab strip) and `PrBrowser.tsx` (the dashboard rows).
// Pure: only which items land in which group and in what order.

import { describe, expect, it } from "vitest";

import { groupByStack, type StackGroupKey } from "./stackGrouping.ts";

interface Item {
  id: string;
  stackNumber?: number;
  position?: number;
}

const item = (id: string, stackNumber?: number, position?: number): Item => ({
  id,
  stackNumber,
  position,
});

const keyOf =
  (stack: { size: number; baseRefName: string }) =>
  (entry: Item): StackGroupKey | null =>
    entry.stackNumber === undefined
      ? null
      : {
          groupKey: `stack:${entry.stackNumber}`,
          position: entry.position,
          stack: { number: entry.stackNumber, size: stack.size, baseRefName: stack.baseRefName },
        };

describe("groupByStack", () => {
  it("groups items sharing a groupKey, singleton groups otherwise", () => {
    const a = item("a", 131, 1);
    const b = item("b", 131, 23);
    const c = item("c", 131, 24);
    const d = item("d");
    const groups = groupByStack([a, b, c, d], keyOf({ size: 25, baseRefName: "main" }));
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      key: "stack:131",
      stack: { number: 131, size: 25, baseRefName: "main" },
    });
    expect(groups[0]?.items).toEqual([a, b, c]);
    expect(groups[1]?.items).toEqual([d]);
    expect(groups[1]?.stack).toBeUndefined();
  });

  it("orders groups by anchor (first items[] index of any member), sorts members by position", () => {
    const a = item("a", 131, 1);
    const b = item("b", 131, 23);
    const d = item("d");
    // d (a singleton) opens BEFORE the stack's first member.
    const groups = groupByStack([d, b, a], keyOf({ size: 25, baseRefName: "main" }));
    expect(groups.map((g) => g.items.map((i) => i.id))).toEqual([["d"], ["a", "b"]]);
  });

  it("a group with one member still renders as a group, carrying its stack", () => {
    const a = item("a", 131, 1);
    const groups = groupByStack([a], keyOf({ size: 25, baseRefName: "main" }));
    expect(groups).toEqual([
      { key: "stack:131", stack: { number: 131, size: 25, baseRefName: "main" }, items: [a] },
    ]);
  });

  it("a member with no position sorts after every positioned member, keeping items[] order among themselves", () => {
    const a = item("a", 131, 2);
    const b = item("b", 131);
    const c = item("c", 131);
    const groups = groupByStack([b, a, c], keyOf({ size: 3, baseRefName: "main" }));
    expect(groups[0]?.items.map((i) => i.id)).toEqual(["a", "b", "c"]);
  });

  it("singleton keys are unique per item even with identical content", () => {
    const groups = groupByStack([item("a"), item("a")], () => null);
    expect(groups).toHaveLength(2);
  });

  it("a stacked item whose own groupKey looks like the singleton sentinel never merges with a real singleton", () => {
    const fake = item("fake");
    const real = item("real");
    const groups = groupByStack([fake, real], (entry) =>
      entry === fake
        ? { groupKey: "singleton#0", stack: { number: 1, size: 1, baseRefName: "main" } }
        : null,
    );
    expect(groups).toHaveLength(2);
    const keys = groups.map((g) => g.key);
    expect(new Set(keys).size).toBe(2);
    expect(groups.find((g) => g.items[0] === fake)).toBeDefined();
    expect(groups.find((g) => g.items[0] === real)).toBeDefined();
  });
});
