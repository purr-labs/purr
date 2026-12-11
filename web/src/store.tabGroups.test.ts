import { beforeEach, describe, expect, it } from "vitest";
import type { PrIdentity, PrRefPayload } from "@purr/api-types";

import { resetUi } from "./test/fixtures.tsx";
import {
  addTabsToGroup,
  autoGroupNow,
  closeMergedAndClosed,
  closeTabsInGroup,
  createTabGroup,
  deleteTabGroup,
  dropTabsAt,
  moveGroup,
  moveGroupTo,
  nextInGroup,
  openTab,
  removeTabFromGroup,
  renameTabGroup,
  setAutoGroupByBranch,
  setAutoGroupByTitle,
  setStackGroupCollapsed,
  setTabGroupCollapsed,
  sortTabs,
  stopFollowingBranch,
  stopFollowingTitle,
  upsertTabIdentity,
  useUi,
} from "./store.ts";

const prA: PrRefPayload = {
  locator: "L1",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 1,
};
const prA2: PrRefPayload = {
  locator: "L2",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 2,
};
const prB: PrRefPayload = {
  locator: "L3",
  repoPath: "octo/widgets",
  repoName: "widgets",
  repoOwner: "octo",
  number: 2,
};
const prB2: PrRefPayload = {
  locator: "L4",
  repoPath: "octo/widgets",
  repoName: "widgets",
  repoOwner: "octo",
  number: 3,
};
const prC: PrRefPayload = {
  locator: "L5",
  repoPath: "octo/gadgets",
  repoName: "gadgets",
  repoOwner: "octo",
  number: 3,
};
const prD: PrRefPayload = {
  locator: "L6",
  repoPath: "octo/purr-docs",
  repoName: "purr-docs",
  repoOwner: "octo",
  number: 4,
};

const identity = (headRefName?: string, overrides: Partial<PrIdentity> = {}): PrIdentity => ({
  title: "Test PR",
  asOf: "2026-09-20T00:00:00Z",
  ...(headRefName ? { headRefName } : {}),
  ...overrides,
});

describe("store.ts - tabGroups and branch auto-grouping", () => {
  beforeEach(() => {
    resetUi({
      pr: prA,
      tabs: [prA, prB, prC, prD],
      tabGroups: [],
      dismissedBranches: [],
      autoGroupByBranch: true,
      identities: {
        [prA.locator]: identity(),
        [prB.locator]: identity(),
        [prC.locator]: identity(),
        [prD.locator]: identity(),
      },
    });
  });

  it("createTabGroup creates a group, deduplicates, and makes member tabs contiguous in tabs[]", () => {
    // Current tabs order: [prA, prB, prC, prD]
    // Group prA and prC: anchor is index 0. They should become contiguous at 0, 1
    const id = createTabGroup([prA.locator, prC.locator], "Core PRs", "blue");
    expect(id).toBeTruthy();

    const state = useUi.getState();
    expect(state.tabGroups).toHaveLength(1);
    expect(state.tabGroups[0]).toMatchObject({
      id,
      name: "Core PRs",
      color: "blue",
      keys: [prA.locator, prC.locator],
    });
    // Contiguity invariant: prA and prC are moved contiguous at anchor (0)
    expect(state.tabs).toEqual([prA, prC, prB, prD]);
  });

  it("renameTabGroup updates name and color", () => {
    const id = createTabGroup([prA.locator], "Initial Name", "blue");
    renameTabGroup(id, "Updated Name", "purple");

    const group = useUi.getState().tabGroups.find((g) => g.id === id);
    expect(group?.name).toBe("Updated Name");
    expect(group?.color).toBe("purple");
  });

  it("addTabsToGroup adds tabs, removes from previous group, and keeps group contiguous", () => {
    const id1 = createTabGroup([prA.locator], "Group 1", "blue");
    const id2 = createTabGroup([prB.locator], "Group 2", "green");

    // Move prB from Group 2 to Group 1
    addTabsToGroup(id1, [prB.locator]);

    const state = useUi.getState();
    // Group 2 had only prB, so it should be pruned when emptied!
    expect(state.tabGroups.find((g) => g.id === id2)).toBeUndefined();

    const group1 = state.tabGroups.find((g) => g.id === id1);
    expect(group1?.keys).toEqual([prA.locator, prB.locator]);
    // prA and prB are contiguous in tabs
    expect(state.tabs.slice(0, 2)).toEqual([prA, prB]);
  });

  it("removeTabFromGroup removes tab, moves it just below the group, and prunes empty groups", () => {
    const id = createTabGroup([prA.locator, prB.locator], "Group", "blue");
    // tabs: [prA, prB, prC, prD]
    removeTabFromGroup(prA.locator);

    const state = useUi.getState();
    const group = state.tabGroups.find((g) => g.id === id);
    expect(group?.keys).toEqual([prB.locator]);
    // prA moved just below the group (group now has prB at index 0, prA is at index 1)
    expect(state.tabs).toEqual([prB, prA, prC, prD]);

    // Removing the last tab prB should prune the group
    removeTabFromGroup(prB.locator);
    expect(useUi.getState().tabGroups).toHaveLength(0);
  });

  it("removeTabFromGroup on a branch group adds key to excluded", () => {
    const id = createTabGroup([prA.locator, prB.locator], "feat/login", "teal", "feat/login");
    removeTabFromGroup(prA.locator);

    const group = useUi.getState().tabGroups.find((g) => g.id === id);
    expect(group?.keys).toEqual([prB.locator]);
    expect(group?.excluded).toContain(prA.locator);
  });

  it("deleteTabGroup ungroups tabs in place, and adds branch to dismissedBranches if set", () => {
    const id = createTabGroup([prA.locator, prB.locator], "feat/login", "teal", "feat/login");
    deleteTabGroup(id);

    const state = useUi.getState();
    expect(state.tabGroups).toHaveLength(0);
    expect(state.tabs).toEqual([prA, prB, prC, prD]);
    expect(state.dismissedBranches).toContain("feat/login");
  });

  it("stopFollowingBranch clears branch and excluded", () => {
    const id = createTabGroup([prA.locator], "feat/login", "teal", "feat/login");
    useUi.setState((s) => ({
      tabGroups: s.tabGroups.map((g) => (g.id === id ? { ...g, excluded: [prB.locator] } : g)),
    }));

    stopFollowingBranch(id);
    const group = useUi.getState().tabGroups.find((g) => g.id === id);
    expect(group?.branch).toBeUndefined();
    expect(group?.excluded).toBeUndefined();
  });

  it("setTabGroupCollapsed toggles collapsed", () => {
    const id = createTabGroup([prA.locator], "Group");
    expect(useUi.getState().tabGroups[0]?.collapsed).toBeUndefined();

    setTabGroupCollapsed(id, true);
    expect(useUi.getState().tabGroups[0]?.collapsed).toBe(true);

    setTabGroupCollapsed(id, false);
    expect(useUi.getState().tabGroups[0]?.collapsed).toBe(false);
  });

  it("setStackGroupCollapsed toggles stack collapsed state in collapsedStackKeys", () => {
    const sKey = "S10";
    expect(useUi.getState().collapsedStackKeys).toEqual([]);

    setStackGroupCollapsed(sKey, true);
    expect(useUi.getState().collapsedStackKeys).toEqual([sKey]);

    setStackGroupCollapsed(sKey, false);
    expect(useUi.getState().collapsedStackKeys).toEqual([]);
  });

  it("closeTabsInGroup closes all group tabs and prunes the group", () => {
    const id = createTabGroup([prA.locator, prB.locator], "Group");
    closeTabsInGroup(id);

    const state = useUi.getState();
    expect(state.tabGroups).toHaveLength(0);
    expect(state.tabs).toEqual([prC, prD]);
    // prA was active, so active switched to prC
    expect(state.pr).toEqual(prC);
  });

  it("closeMergedAndClosed sweeps merged and closed tabs", () => {
    const id = createTabGroup([prA.locator, prB.locator], "Group");
    useUi.setState((s) => ({
      identities: {
        ...s.identities,
        [prA.locator]: identity(undefined, { state: "MERGED" }),
        [prC.locator]: identity(undefined, { state: "CLOSED" }),
      },
    }));

    // Sweeping group 'id' only touches prA (prC is outside the group)
    closeMergedAndClosed(id);
    let state = useUi.getState();
    expect(state.tabs.map((ref) => ref.locator)).toEqual([prB.locator, prC.locator, prD.locator]);

    // Global sweep closes prC too
    closeMergedAndClosed();
    state = useUi.getState();
    expect(state.tabs.map((ref) => ref.locator)).toEqual([prB.locator, prD.locator]);
  });

  it("sortTabs permutes tabs keeping group blocks contiguous", () => {
    createTabGroup([prB.locator, prD.locator], "Group BD");
    // Sort by repo
    sortTabs("repo");

    const state = useUi.getState();
    // octo/gadgets, octo/purr, octo/widgets
    // Group BD has prB (widgets) and prD (purr-docs)
    // Group BD must remain contiguous in tabs!
    const idxB = state.tabs.findIndex((t) => t.locator === prB.locator);
    const idxD = state.tabs.findIndex((t) => t.locator === prD.locator);
    expect(Math.abs(idxB - idxD)).toBe(1);
  });

  it("nextInGroup cycles through active PR's group tabs", () => {
    createTabGroup([prA.locator, prB.locator], "Pair");
    expect(useUi.getState().pr).toEqual(prA);

    nextInGroup();
    expect(useUi.getState().pr).toEqual(prB);

    nextInGroup();
    expect(useUi.getState().pr).toEqual(prA);
  });

  it("auto-groups by branch when autoGroupByBranch is enabled and identities have matching headRefName", () => {
    resetUi({
      pr: prA,
      tabs: [prA],
      tabGroups: [],
      dismissedBranches: [],
      autoGroupByBranch: true,
      identities: {
        [prA.locator]: identity("feat/auto-group"),
      },
    });

    // Opening prB with the same headRefName triggers branch auto-grouping
    openTab(prB, identity("feat/auto-group"));

    const state = useUi.getState();
    expect(state.tabGroups).toHaveLength(1);
    expect(state.tabGroups[0]?.branch).toBe("feat/auto-group");
    expect(state.tabGroups[0]?.keys).toEqual([prA.locator, prB.locator]);
  });

  it("upsertTabIdentity triggers autoGroupByBranch when branch metadata arrives asynchronously", () => {
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      tabGroups: [],
      dismissedBranches: [],
      autoGroupByBranch: true,
      identities: {
        [prA.locator]: identity("feat/async-branch"),
        [prB.locator]: identity(), // no branch yet
      },
    });

    // prB's branch arrives via upsertTabIdentity
    upsertTabIdentity(prB, identity("feat/async-branch"));

    const state = useUi.getState();
    expect(state.tabGroups).toHaveLength(1);
    expect(state.tabGroups[0]?.branch).toBe("feat/async-branch");
    expect(state.tabGroups[0]?.keys).toEqual([prA.locator, prB.locator]);
  });

  it("setAutoGroupByBranch(true) runs branch grouping immediately", () => {
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      tabGroups: [],
      dismissedBranches: [],
      autoGroupByBranch: false,
      identities: {
        [prA.locator]: identity("feat/delayed"),
        [prB.locator]: identity("feat/delayed"),
      },
    });
    expect(useUi.getState().tabGroups).toHaveLength(0);

    setAutoGroupByBranch(true);
    expect(useUi.getState().tabGroups).toHaveLength(1);
    expect(useUi.getState().tabGroups[0]?.branch).toBe("feat/delayed");
  });

  it("auto-groups by title when autoGroupByTitle is enabled and identities have matching title", () => {
    resetUi({
      pr: prA,
      tabs: [prA],
      tabGroups: [],
      dismissedBranches: [],
      dismissedTitles: [],
      autoGroupByBranch: false,
      autoGroupByTitle: true,
      identities: {
        [prA.locator]: { title: "Refactor login screen", asOf: new Date().toISOString() },
      },
    });

    openTab(prB, { title: "Refactor login screen", asOf: new Date().toISOString() });

    const state = useUi.getState();
    expect(state.tabGroups).toHaveLength(1);
    expect(state.tabGroups[0]?.title).toBe("Refactor login screen");
    expect(state.tabGroups[0]?.keys).toEqual([prA.locator, prB.locator]);
  });

  it("upsertTabIdentity triggers autoGroupByTitle when title arrives asynchronously", () => {
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      tabGroups: [],
      dismissedBranches: [],
      dismissedTitles: [],
      autoGroupByBranch: false,
      autoGroupByTitle: true,
      identities: {
        [prA.locator]: { title: "Async Title Grouping", asOf: new Date().toISOString() },
        [prB.locator]: identity(),
      },
    });

    upsertTabIdentity(prB, { title: "Async Title Grouping", asOf: new Date().toISOString() });

    const state = useUi.getState();
    expect(state.tabGroups).toHaveLength(1);
    expect(state.tabGroups[0]?.title).toBe("Async Title Grouping");
    expect(state.tabGroups[0]?.keys).toEqual([prA.locator, prB.locator]);
  });

  it("stopFollowingTitle clears title from group", () => {
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      tabGroups: [],
      dismissedBranches: [],
      dismissedTitles: [],
      autoGroupByBranch: false,
      autoGroupByTitle: false,
      identities: {
        [prA.locator]: { title: "Shared Title", asOf: new Date().toISOString() },
        [prB.locator]: { title: "Shared Title", asOf: new Date().toISOString() },
      },
    });

    setAutoGroupByTitle(true);
    const state = useUi.getState();
    const id = state.tabGroups[0]!.id;
    expect(state.tabGroups[0]?.title).toBe("Shared Title");

    stopFollowingTitle(id);
    expect(useUi.getState().tabGroups[0]?.title).toBeUndefined();
  });

  describe("moveGroup", () => {
    it("moves a custom group down and up past singletons", () => {
      // tabs: [prA, prB, prC, prD]
      const id = createTabGroup([prA.locator, prB.locator], "Group 1", "blue");
      expect(useUi.getState().tabs).toEqual([prA, prB, prC, prD]);

      // Move group down past singleton prC
      moveGroup(id, "down");
      expect(useUi.getState().tabs).toEqual([prC, prA, prB, prD]);

      // Move group down past singleton prD
      moveGroup(id, "down");
      expect(useUi.getState().tabs).toEqual([prC, prD, prA, prB]);

      // At bottom: no-op
      moveGroup(id, "down");
      expect(useUi.getState().tabs).toEqual([prC, prD, prA, prB]);

      // Move group up past singleton prD
      moveGroup(id, "up");
      expect(useUi.getState().tabs).toEqual([prC, prA, prB, prD]);

      // Move group up past singleton prC
      moveGroup(id, "up");
      expect(useUi.getState().tabs).toEqual([prA, prB, prC, prD]);

      // At top: no-op
      moveGroup(id, "up");
      expect(useUi.getState().tabs).toEqual([prA, prB, prC, prD]);
    });

    it("moves a stack group down and up past singletons and other groups", () => {
      const sKey = "S10";
      resetUi({
        pr: prA,
        tabs: [prA, prA2, prC, prD],
        tabGroups: [],
        dismissedBranches: [],
        autoGroupByBranch: false,
        identities: {
          [prA.locator]: identity(undefined, {
            stack: {
              key: "S10",
              number: 10,
              size: 2,
              position: 1,
              baseRefName: "main",
              layers: [],
            },
          }),
          [prA2.locator]: identity(undefined, {
            stack: {
              key: "S10",
              number: 10,
              size: 2,
              position: 2,
              baseRefName: "main",
              layers: [],
            },
          }),
          [prC.locator]: identity(),
          [prD.locator]: identity(undefined, {
            stack: {
              key: "S20",
              number: 20,
              size: 1,
              position: 1,
              baseRefName: "main",
              layers: [],
            },
          }),
        },
      });

      // Move Stack 10 down past singleton prC
      moveGroup(sKey, "down");
      expect(useUi.getState().tabs).toEqual([prC, prA, prA2, prD]);

      // Move Stack 10 down past Stack 20 (prD)
      moveGroup(sKey, "down");
      expect(useUi.getState().tabs).toEqual([prC, prD, prA, prA2]);

      // At bottom: no-op
      moveGroup(sKey, "down");
      expect(useUi.getState().tabs).toEqual([prC, prD, prA, prA2]);

      // Move Stack 20 up past singleton prC
      const s20Key = "S20";
      moveGroup(s20Key, "up");
      expect(useUi.getState().tabs).toEqual([prD, prC, prA, prA2]);
    });

    it("moves a custom group past a stack group", () => {
      const sKey = "S15";
      resetUi({
        pr: prA,
        tabs: [prA, prB, prB2, prD],
        tabGroups: [{ id: "custom-1", name: "Custom", keys: [prA.locator] }],
        dismissedBranches: [],
        autoGroupByBranch: false,
        identities: {
          [prA.locator]: identity(),
          [prB.locator]: identity(undefined, {
            stack: {
              key: "S15",
              number: 15,
              size: 2,
              position: 1,
              baseRefName: "main",
              layers: [],
            },
          }),
          [prB2.locator]: identity(undefined, {
            stack: {
              key: "S15",
              number: 15,
              size: 2,
              position: 2,
              baseRefName: "main",
              layers: [],
            },
          }),
          [prD.locator]: identity(),
        },
      });

      // Move custom group down past stack 15 (prB, prB2)
      moveGroup("custom-1", "down");
      expect(useUi.getState().tabs).toEqual([prB, prB2, prA, prD]);

      // Move stack 15 down past custom-1
      moveGroup(sKey, "down");
      expect(useUi.getState().tabs).toEqual([prA, prB, prB2, prD]);
    });

    it("closeTabsInGroup and closeMergedAndClosed work with stack keys", () => {
      const sKey = "S10";
      resetUi({
        pr: prA,
        tabs: [prA, prA2, prC],
        tabGroups: [],
        dismissedBranches: [],
        autoGroupByBranch: false,
        identities: {
          [prA.locator]: identity(undefined, {
            state: "MERGED",
            stack: {
              key: "S10",
              number: 10,
              size: 2,
              position: 1,
              baseRefName: "main",
              layers: [],
            },
          }),
          [prA2.locator]: identity(undefined, {
            state: "OPEN",
            stack: {
              key: "S10",
              number: 10,
              size: 2,
              position: 2,
              baseRefName: "main",
              layers: [],
            },
          }),
          [prC.locator]: identity(undefined, { state: "MERGED" }),
        },
      });

      // Sweep merged & closed only in stack 10: prA is swept, prC remains even though it is merged
      closeMergedAndClosed(sKey);
      expect(useUi.getState().tabs).toEqual([prA2, prC]);

      // Close all remaining in stack: prA2 is closed
      closeTabsInGroup(sKey);
      expect(useUi.getState().tabs).toEqual([prC]);
    });

    it("moveGroupTo moves a group directly before or after target group across multiple groups", () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB, prC, prD],
        tabGroups: [
          { id: "g1", name: "G1", keys: [prA.locator] },
          { id: "g2", name: "G2", keys: [prB.locator] },
          { id: "g3", name: "G3", keys: [prC.locator] },
        ],
        dismissedBranches: [],
        autoGroupByBranch: false,
        identities: {},
      });

      // Move g1 after g3
      moveGroupTo("g1", "g3", "after");
      expect(useUi.getState().tabs).toEqual([prB, prC, prA, prD]);

      // Move g1 before g2
      moveGroupTo("g1", "g2", "before");
      expect(useUi.getState().tabs).toEqual([prA, prB, prC, prD]);
    });

    it("autoGroupNow triggers both branch and title auto-grouping immediately", () => {
      resetUi({
        pr: prA,
        tabs: [prA, prB, prC, prD],
        tabGroups: [],
        dismissedBranches: [],
        dismissedTitles: [],
        autoGroupByBranch: false,
        autoGroupByTitle: false,
        identities: {
          [prA.locator]: identity("feat/shared-branch"),
          [prB.locator]: identity("feat/shared-branch"),
          [prC.locator]: { title: "Refactor core engine", asOf: new Date().toISOString() },
          [prD.locator]: { title: "Refactor core engine", asOf: new Date().toISOString() },
        },
      });

      autoGroupNow();
      const state = useUi.getState();
      expect(state.tabGroups).toHaveLength(2);
      expect(state.tabGroups.some((g) => g.branch === "feat/shared-branch")).toBe(true);
      expect(state.tabGroups.some((g) => g.title === "Refactor core engine")).toBe(true);
    });

    it("dropTabsAt moves tabs, handles joinGroupId and leaveGroup atomically", () => {
      const id1 = createTabGroup([prA.locator], "Group 1", "blue");
      createTabGroup([prB.locator], "Group 2", "green");
      // tabs: [prA, prB, prC, prD]

      // Move prC into Group 1 at index 1
      dropTabsAt({
        keys: [prC.locator],
        toIndex: 1,
        joinGroupId: id1,
      });

      const state1 = useUi.getState();
      expect(state1.tabGroups.find((g) => g.id === id1)?.keys).toEqual([prA.locator, prC.locator]);
      expect(state1.tabs).toEqual([prA, prC, prB, prD]);

      // Move prC out of Group 1 to boundary at index 3
      dropTabsAt({
        keys: [prC.locator],
        toIndex: 3,
        leaveGroup: true,
      });

      const state2 = useUi.getState();
      expect(state2.tabGroups.find((g) => g.id === id1)?.keys).toEqual([prA.locator]);
      expect(state2.tabs).toEqual([prA, prB, prD, prC]);
    });
  });
});
