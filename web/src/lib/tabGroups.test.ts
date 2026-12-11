// Grouping the tab strip by shared GitHub stack (design §4.1). Pure: every
// case here is about which tabs land in which group and in what order,
// never about rendering.

import { describe, expect, it } from "vitest";
import type { PrIdentity, PrRefPayload } from "@purr/api-types";

import { groupTabs, stackMembers } from "./tabGroups.ts";

const prA: PrRefPayload = {
  locator: "L105",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 105,
};
const prB: PrRefPayload = {
  locator: "L128",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 128,
};
const prC: PrRefPayload = {
  locator: "L129",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 129,
};
const prD: PrRefPayload = {
  locator: "L3",
  repoPath: "octo/widgets",
  repoName: "widgets",
  repoOwner: "octo",
  number: 3,
};

const stackIdentity = (position: number, overrides: Partial<PrIdentity> = {}): PrIdentity => ({
  title: `layer ${position}`,
  asOf: "2026-09-15T00:00:00Z",
  stack: { key: "S1", number: 131, size: 25, position, baseRefName: "main", layers: [] },
  ...overrides,
});

const soloIdentity: PrIdentity = { title: "solo", asOf: "2026-09-15T00:00:00Z", stack: null };

describe("stack group keys", () => {
  it("are the server-named stack key, used as is", () => {
    const identities: Record<string, PrIdentity> = {
      L105: stackIdentity(1, {
        stack: {
          key: "S-opaque",
          number: 1,
          size: 2,
          position: 1,
          baseRefName: "main",
          layers: [],
        },
      }),
    };
    expect(groupTabs([prA], identities)[0]?.key).toBe("S-opaque");
  });
});

describe("groupTabs", () => {
  it("groups tabs sharing a stack key, singleton groups otherwise", () => {
    const identities: Record<string, PrIdentity> = {
      L105: stackIdentity(1),
      L128: stackIdentity(23),
      L129: stackIdentity(24),
    };
    const groups = groupTabs([prA, prB, prC, prD], identities);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      key: "S1",
      stack: { number: 131, size: 25, baseRefName: "main" },
    });
    expect(groups[0]?.tabs).toEqual([prA, prB, prC]);
    expect(groups[1]).toMatchObject({ key: "L3" });
    expect(groups[1]?.tabs).toEqual([prD]);
  });

  it("orders groups by anchor (first tabs[] index of any member), sorts members by position", () => {
    const identities: Record<string, PrIdentity> = {
      L105: stackIdentity(1),
      L128: stackIdentity(23),
    };
    // prD (a singleton) opens BEFORE the stack's first member.
    const groups = groupTabs([prD, prB, prA], identities);
    expect(groups.map((g) => g.key)).toEqual(["L3", "S1"]);
    // Within the group, position order wins over tabs[] order (prB is #23, prA is #1).
    expect(groups[1]?.tabs).toEqual([prA, prB]);
  });

  it("a stack group with one open member still renders as a group", () => {
    const identities: Record<string, PrIdentity> = { L105: stackIdentity(1) };
    const groups = groupTabs([prA], identities);
    expect(groups).toEqual([
      {
        key: "S1",
        kind: "stack",
        stack: { number: 131, size: 25, baseRefName: "main" },
        tabs: [prA],
      },
    ]);
  });

  it("no identity and stack: null both fall through to a singleton", () => {
    expect(groupTabs([prA], {})).toEqual([{ key: "L105", kind: "singleton", tabs: [prA] }]);
    expect(groupTabs([prA], { L105: soloIdentity })).toEqual([
      { key: "L105", kind: "singleton", tabs: [prA] },
    ]);
  });

  it("custom groups take precedence over stack groups and singletons", () => {
    const identities: Record<string, PrIdentity> = {
      L105: stackIdentity(1),
      L128: stackIdentity(23),
      L129: stackIdentity(24),
    };
    // Put prB in custom group G1
    const tabGroups = [
      {
        id: "custom-g1",
        name: "My Custom Group",
        color: "teal" as const,
        keys: ["L128"],
      },
    ];
    const groups = groupTabs([prA, prB, prC, prD], identities, tabGroups);
    expect(groups).toHaveLength(3);

    // Group 0: Stack group with prA and prC (prB was claimed by custom group)
    expect(groups[0]).toMatchObject({
      key: "S1",
      kind: "stack",
      tabs: [prA, prC],
    });

    // Group 1: Custom group G1 with prB
    expect(groups[1]).toMatchObject({
      key: "custom-g1",
      kind: "custom",
      id: "custom-g1",
      name: "My Custom Group",
      color: "teal",
      tabs: [prB],
    });

    // Group 2: Singleton prD
    expect(groups[2]).toMatchObject({
      key: "L3",
      kind: "singleton",
      tabs: [prD],
    });
  });

  it("custom groups preserve tabs[] order within the group and anchor by earliest member", () => {
    const identities: Record<string, PrIdentity> = {};
    const tabGroups = [
      {
        id: "custom-1",
        name: "Group 1",
        keys: ["L3", "L105"], // listed in arbitrary order
      },
    ];
    // In tabs[], prA (purr#105) comes before prD (widgets#3)
    const groups = groupTabs([prB, prA, prC, prD], identities, tabGroups);
    expect(groups[1]).toMatchObject({
      key: "custom-1",
      kind: "custom",
      tabs: [prA, prD], // matches tabs[] order!
    });
  });
});

describe("stackMembers", () => {
  it("returns a group's tabs in display order, or [] for an unknown key", () => {
    const identities: Record<string, PrIdentity> = {
      L105: stackIdentity(1),
      L128: stackIdentity(23),
    };
    expect(stackMembers([prB, prA, prD], identities, "S1")).toEqual([prA, prB]);
    expect(stackMembers([prA], identities, "S-none")).toEqual([]);
  });
});
