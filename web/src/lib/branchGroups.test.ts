import { describe, expect, it } from "vitest";
import type { PrIdentity, PrRefPayload } from "@purr/api-types";
import { applyBranchRules, makeContiguous, TRUNK_BRANCHES } from "./branchGroups.ts";
import type { TabGroupRecord } from "./tabGroups.ts";

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 1 };
const prB: PrRefPayload = { owner: "octo", repo: "purr-server", number: 2 };
const prC: PrRefPayload = { owner: "octo", repo: "purr-docs", number: 3 };
const prD: PrRefPayload = { owner: "octo", repo: "other", number: 4 };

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
    const result = makeContiguous(tabs, ["octo/purr#1", "octo/purr-docs#3"], 1);
    expect(result).toEqual([prB, prA, prC, prD]);
  });

  it("handles out of bounds to cleanly", () => {
    const tabs = [prA, prB];
    const result = makeContiguous(tabs, ["octo/purr#1"], 99);
    expect(result).toEqual([prB, prA]);
  });
});

describe("applyBranchRules", () => {
  it("does nothing when autoGroupByBranch is false", () => {
    const identities: Record<string, PrIdentity> = {
      "octo/purr#1": identityWithBranch("feat/auth"),
      "octo/purr-server#2": identityWithBranch("feat/auth"),
    };
    const result = applyBranchRules({
      tabs: [prA, prB],
      identities,
      tabGroups: [],
      dismissedBranches: [],
      autoGroupByBranch: false,
    });
    expect(result.tabGroups).toEqual([]);
    expect(result.tabs).toEqual([prA, prB]);
  });

  it("automatically groups >= 2 tabs that share headRefName across repos", () => {
    const identities: Record<string, PrIdentity> = {
      "octo/purr#1": identityWithBranch("feat/search"),
      "octo/purr-server#2": identityWithBranch("feat/search"),
      "octo/other#4": identityWithBranch("feat/other"),
    };
    const result = applyBranchRules({
      tabs: [prA, prD, prB],
      identities,
      tabGroups: [],
      dismissedBranches: [],
      autoGroupByBranch: true,
    });
    expect(result.tabGroups).toHaveLength(1);
    expect(result.tabGroups[0]).toMatchObject({
      name: "feat/search",
      branch: "feat/search",
      keys: ["octo/purr#1", "octo/purr-server#2"],
    });
    // Tabs were made contiguous at prA's position!
    expect(result.tabs).toEqual([prA, prB, prD]);
  });

  it("does not auto-group a single tab on a unique branch", () => {
    const identities: Record<string, PrIdentity> = {
      "octo/purr#1": identityWithBranch("feat/search"),
    };
    const result = applyBranchRules({
      tabs: [prA],
      identities,
      tabGroups: [],
      dismissedBranches: [],
      autoGroupByBranch: true,
    });
    expect(result.tabGroups).toHaveLength(0);
    expect(result.tabs).toEqual([prA]);
  });

  it("ignores trunk branches in deny-list", () => {
    for (const trunk of TRUNK_BRANCHES) {
      const identities: Record<string, PrIdentity> = {
        "octo/purr#1": identityWithBranch(trunk),
        "octo/purr-server#2": identityWithBranch(trunk),
      };
      const result = applyBranchRules({
        tabs: [prA, prB],
        identities,
        tabGroups: [],
        dismissedBranches: [],
        autoGroupByBranch: true,
      });
      expect(result.tabGroups).toHaveLength(0);
    }
  });

  it("respects dismissedBranches and does not re-create group", () => {
    const identities: Record<string, PrIdentity> = {
      "octo/purr#1": identityWithBranch("feat/auth"),
      "octo/purr-server#2": identityWithBranch("feat/auth"),
    };
    const result = applyBranchRules({
      tabs: [prA, prB],
      identities,
      tabGroups: [],
      dismissedBranches: ["feat/auth"],
      autoGroupByBranch: true,
    });
    expect(result.tabGroups).toHaveLength(0);
  });

  it("respects group.excluded so removed tabs do not rejoin", () => {
    const identities: Record<string, PrIdentity> = {
      "octo/purr#1": identityWithBranch("feat/auth"),
      "octo/purr-server#2": identityWithBranch("feat/auth"),
    };
    const existingGroup: TabGroupRecord = {
      id: "group-auth",
      name: "feat/auth",
      branch: "feat/auth",
      keys: ["octo/purr#1"],
      excluded: ["octo/purr-server#2"], // was excluded
    };
    const result = applyBranchRules({
      tabs: [prA, prB],
      identities,
      tabGroups: [existingGroup],
      dismissedBranches: [],
      autoGroupByBranch: true,
    });
    // prB does not rejoin!
    expect(result.tabGroups[0]?.keys).toEqual(["octo/purr#1"]);
  });

  it("does not touch tabs already in another custom group", () => {
    const identities: Record<string, PrIdentity> = {
      "octo/purr#1": identityWithBranch("feat/auth"),
      "octo/purr-server#2": identityWithBranch("feat/auth"),
      "octo/purr-docs#3": identityWithBranch("feat/auth"),
    };
    const manualGroup: TabGroupRecord = {
      id: "manual-group",
      name: "Manual",
      keys: ["octo/purr#1"],
    };
    const result = applyBranchRules({
      tabs: [prA, prB, prC],
      identities,
      tabGroups: [manualGroup],
      dismissedBranches: [],
      autoGroupByBranch: true,
    });
    // Manual group is untouched; prB and prC form a branch group
    expect(result.tabGroups).toHaveLength(2);
    expect(result.tabGroups[0]).toEqual(manualGroup);
    expect(result.tabGroups[1]?.keys).toEqual(["octo/purr-server#2", "octo/purr-docs#3"]);
  });

  it("adds newly opened tabs with same branch to existing branch group", () => {
    const identities: Record<string, PrIdentity> = {
      "octo/purr#1": identityWithBranch("feat/sync"),
      "octo/purr-server#2": identityWithBranch("feat/sync"),
      "octo/purr-docs#3": identityWithBranch("feat/sync"),
    };
    const existingGroup: TabGroupRecord = {
      id: "group-sync",
      name: "feat/sync",
      branch: "feat/sync",
      keys: ["octo/purr#1", "octo/purr-server#2"],
    };
    const result = applyBranchRules({
      tabs: [prA, prB, prC],
      identities,
      tabGroups: [existingGroup],
      dismissedBranches: [],
      autoGroupByBranch: true,
    });
    expect(result.tabGroups).toHaveLength(1);
    expect(result.tabGroups[0]?.keys).toEqual([
      "octo/purr#1",
      "octo/purr-server#2",
      "octo/purr-docs#3",
    ]);
  });
});
