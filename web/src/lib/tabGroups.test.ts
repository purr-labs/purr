// Grouping the tab strip by shared GitHub stack (design §4.1). Pure: every
// case here is about which tabs land in which group and in what order,
// never about rendering.

import { describe, expect, it } from "vitest";
import type { PrIdentity, PrRefPayload } from "@purr/api-types";

import { groupTabs, stackGroupKey, stackMembers } from "./tabGroups.ts";

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 105 };
const prB: PrRefPayload = { owner: "octo", repo: "purr", number: 128 };
const prC: PrRefPayload = { owner: "octo", repo: "purr", number: 129 };
const prD: PrRefPayload = { owner: "octo", repo: "widgets", number: 3 };

const stackIdentity = (position: number, overrides: Partial<PrIdentity> = {}): PrIdentity => ({
  title: `layer ${position}`,
  asOf: "2026-09-15T00:00:00Z",
  stack: { number: 131, size: 25, position, baseRefName: "main", layers: [] },
  ...overrides,
});

const soloIdentity: PrIdentity = { title: "solo", asOf: "2026-09-15T00:00:00Z", stack: null };

describe("stackGroupKey", () => {
  it("is owner/repo/stack:N, lowercased", () => {
    expect(stackGroupKey({ owner: "Octo", repo: "Purr", number: 1 }, 131)).toBe(
      "octo/purr/stack:131",
    );
  });
});

describe("groupTabs", () => {
  it("groups tabs sharing (owner, repo, stack.number), singleton groups otherwise", () => {
    const identities: Record<string, PrIdentity> = {
      "octo/purr#105": stackIdentity(1),
      "octo/purr#128": stackIdentity(23),
      "octo/purr#129": stackIdentity(24),
    };
    const groups = groupTabs([prA, prB, prC, prD], identities);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      key: "octo/purr/stack:131",
      stack: { number: 131, size: 25, baseRefName: "main" },
    });
    expect(groups[0]?.tabs).toEqual([prA, prB, prC]);
    expect(groups[1]).toMatchObject({ key: "octo/widgets#3" });
    expect(groups[1]?.tabs).toEqual([prD]);
  });

  it("orders groups by anchor (first tabs[] index of any member), sorts members by position", () => {
    const identities: Record<string, PrIdentity> = {
      "octo/purr#105": stackIdentity(1),
      "octo/purr#128": stackIdentity(23),
    };
    // prD (a singleton) opens BEFORE the stack's first member.
    const groups = groupTabs([prD, prB, prA], identities);
    expect(groups.map((g) => g.key)).toEqual(["octo/widgets#3", "octo/purr/stack:131"]);
    // Within the group, position order wins over tabs[] order (prB is #23, prA is #1).
    expect(groups[1]?.tabs).toEqual([prA, prB]);
  });

  it("a stack group with one open member still renders as a group", () => {
    const identities: Record<string, PrIdentity> = { "octo/purr#105": stackIdentity(1) };
    const groups = groupTabs([prA], identities);
    expect(groups).toEqual([
      {
        key: "octo/purr/stack:131",
        stack: { number: 131, size: 25, baseRefName: "main" },
        tabs: [prA],
      },
    ]);
  });

  it("no identity and stack: null both fall through to a singleton", () => {
    expect(groupTabs([prA], {})).toEqual([{ key: "octo/purr#105", tabs: [prA] }]);
    expect(groupTabs([prA], { "octo/purr#105": soloIdentity })).toEqual([
      { key: "octo/purr#105", tabs: [prA] },
    ]);
  });
});

describe("stackMembers", () => {
  it("returns a group's tabs in display order, or [] for an unknown key", () => {
    const identities: Record<string, PrIdentity> = {
      "octo/purr#105": stackIdentity(1),
      "octo/purr#128": stackIdentity(23),
    };
    expect(stackMembers([prB, prA, prD], identities, "octo/purr/stack:131")).toEqual([prA, prB]);
    expect(stackMembers([prA], identities, "no/such/stack:1")).toEqual([]);
  });
});
