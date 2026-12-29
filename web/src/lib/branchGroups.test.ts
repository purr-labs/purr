import { describe, expect, it } from "vitest";
import type { PrIdentity, PrRefPayload } from "@purr/api-types";
import { testRef } from "../test/fixtures.tsx";
import { applyBranchRules, makeContiguous, TRUNK_BRANCHES } from "./branchGroups.ts";
import type { TabGroupRecord } from "./tabGroups.ts";

const prA: PrRefPayload = testRef(1);
const prB: PrRefPayload = testRef(2, { repoPath: "octo/purr-server" });
const prC: PrRefPayload = testRef(3, { repoPath: "octo/purr-docs" });
const prD: PrRefPayload = testRef(4, { repoPath: "octo/other" });

const identityWithBranch = (
  headRefName: string,
  overrides: Partial<PrIdentity> = {},
): PrIdentity => ({
  title: `PR with branch ${headRefName}`,
  asOf: "2026-09-20T00:00:00Z",
  headRefName,
  ...overrides,
});

describe("branchGroups - makeContiguous", () => {
  it("moves keys to target position preserving relative order", () => {
    const tabs = [prA, prB, prC, prD];
    // Move prA and prC to index 1 (between prB and prD)
    const result = makeContiguous(tabs, ["L1", "L3"], 1);
    expect(result).toEqual([prB, prA, prC, prD]);
  });

  it("handles out of bounds to cleanly", () => {
    const tabs = [prA, prB];
    const result = makeContiguous(tabs, ["L1"], 99);
    expect(result).toEqual([prB, prA]);
  });
});

describe("applyBranchRules", () => {
  it("does nothing when autoGroupByBranch is false", () => {
    const identities: Record<string, PrIdentity> = {
      L1: identityWithBranch("feat/auth"),
      L2: identityWithBranch("feat/auth"),
    };
    const result = applyBranchRules({
      tabs: [prA, prB],
      identities,
      tabGroups: [],
      dismissedBranches: [],
      autoGroupByBranch: false,
      serverOf: () => "",
    });
    expect(result.tabGroups).toEqual([]);
    expect(result.tabs).toEqual([prA, prB]);
  });

  it("automatically groups >= 2 tabs that share headRefName across repos", () => {
    const identities: Record<string, PrIdentity> = {
      L1: identityWithBranch("feat/search"),
      L2: identityWithBranch("feat/search"),
      L4: identityWithBranch("feat/other"),
    };
    const result = applyBranchRules({
      tabs: [prA, prD, prB],
      identities,
      tabGroups: [],
      dismissedBranches: [],
      autoGroupByBranch: true,
      serverOf: () => "",
    });
    expect(result.tabGroups).toHaveLength(1);
    expect(result.tabGroups[0]).toMatchObject({
      name: "feat/search",
      branch: "feat/search",
      keys: ["L1", "L2"],
    });
    // Tabs were made contiguous at prA's position!
    expect(result.tabs).toEqual([prA, prB, prD]);
  });

  it("does not auto-group a single tab on a unique branch", () => {
    const identities: Record<string, PrIdentity> = {
      L1: identityWithBranch("feat/search"),
    };
    const result = applyBranchRules({
      tabs: [prA],
      identities,
      tabGroups: [],
      dismissedBranches: [],
      autoGroupByBranch: true,
      serverOf: () => "",
    });
    expect(result.tabGroups).toHaveLength(0);
    expect(result.tabs).toEqual([prA]);
  });

  it("ignores trunk branches in deny-list", () => {
    for (const trunk of TRUNK_BRANCHES) {
      const identities: Record<string, PrIdentity> = {
        L1: identityWithBranch(trunk),
        L2: identityWithBranch(trunk),
      };
      const result = applyBranchRules({
        tabs: [prA, prB],
        identities,
        tabGroups: [],
        dismissedBranches: [],
        autoGroupByBranch: true,
        serverOf: () => "",
      });
      expect(result.tabGroups).toHaveLength(0);
    }
  });

  it("respects dismissedBranches and does not re-create group", () => {
    const identities: Record<string, PrIdentity> = {
      L1: identityWithBranch("feat/auth"),
      L2: identityWithBranch("feat/auth"),
    };
    const result = applyBranchRules({
      tabs: [prA, prB],
      identities,
      tabGroups: [],
      dismissedBranches: ["feat/auth"],
      autoGroupByBranch: true,
      serverOf: () => "",
    });
    expect(result.tabGroups).toHaveLength(0);
  });

  it("respects group.excluded so removed tabs do not rejoin", () => {
    const identities: Record<string, PrIdentity> = {
      L1: identityWithBranch("feat/auth"),
      L2: identityWithBranch("feat/auth"),
    };
    const existingGroup: TabGroupRecord = {
      id: "group-auth",
      name: "feat/auth",
      branch: "feat/auth",
      keys: ["L1"],
      excluded: ["L2"], // was excluded
    };
    const result = applyBranchRules({
      tabs: [prA, prB],
      identities,
      tabGroups: [existingGroup],
      dismissedBranches: [],
      autoGroupByBranch: true,
      serverOf: () => "",
    });
    // prB does not rejoin!
    expect(result.tabGroups[0]?.keys).toEqual(["L1"]);
  });

  it("does not touch tabs already in another custom group", () => {
    const identities: Record<string, PrIdentity> = {
      L1: identityWithBranch("feat/auth"),
      L2: identityWithBranch("feat/auth"),
      L3: identityWithBranch("feat/auth"),
    };
    const manualGroup: TabGroupRecord = {
      id: "manual-group",
      name: "Manual",
      keys: ["L1"],
    };
    const result = applyBranchRules({
      tabs: [prA, prB, prC],
      identities,
      tabGroups: [manualGroup],
      dismissedBranches: [],
      autoGroupByBranch: true,
      serverOf: () => "",
    });
    // Manual group is untouched; prB and prC form a branch group
    expect(result.tabGroups).toHaveLength(2);
    expect(result.tabGroups[0]).toEqual(manualGroup);
    expect(result.tabGroups[1]?.keys).toEqual(["L2", "L3"]);
  });

  it("adds newly opened tabs with same branch to existing branch group", () => {
    const identities: Record<string, PrIdentity> = {
      L1: identityWithBranch("feat/sync"),
      L2: identityWithBranch("feat/sync"),
      L3: identityWithBranch("feat/sync"),
    };
    const existingGroup: TabGroupRecord = {
      id: "group-sync",
      name: "feat/sync",
      branch: "feat/sync",
      keys: ["L1", "L2"],
    };
    const result = applyBranchRules({
      tabs: [prA, prB, prC],
      identities,
      tabGroups: [existingGroup],
      dismissedBranches: [],
      autoGroupByBranch: true,
      serverOf: () => "",
    });
    expect(result.tabGroups).toHaveLength(1);
    expect(result.tabGroups[0]?.keys).toEqual(["L1", "L2", "L3"]);
  });
});
