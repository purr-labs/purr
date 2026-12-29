// Branch-following tab auto-grouping rules.
// Pure and tested: automatically groups open PR tabs that share the same headRefName across repos.

import type { PrIdentity } from "@purr/api-types";

import type { TabGroupRecord } from "./tabGroups.ts";

import type { PrTab } from "./prRef.ts";
export const TRUNK_BRANCHES: ReadonlySet<string> = new Set([
  "main",
  "master",
  "develop",
  "dev",
  "trunk",
]);

/**
 * Which server a tab is on, as `serverOfTab` says: only tabs of one server are grouped by a rule.
 * Null is not known, and is grouped with none.
 */
export type ServerOf = (tab: PrTab | undefined) => string | null;

/** What a rule's groups and candidates are found by: the branch or title, on one server. */
export const ruleKey = (server: string, value: string): string => JSON.stringify([server, value]);

/** The server a rule's group is of: that of its tabs. */
export const serverOfGroup = (
  group: TabGroupRecord,
  tabs: readonly PrTab[],
  serverOf: ServerOf,
): string | null => {
  for (const key of group.keys) {
    const server = serverOf(tabs.find((tab) => tab.locator === key));
    if (server !== null) return server;
  }
  return null;
};

export interface BranchRulesState {
  tabs: readonly PrTab[];
  identities: Readonly<Record<string, PrIdentity>>;
  tabGroups: readonly TabGroupRecord[];
  dismissedBranches: readonly string[];
  autoGroupByBranch: boolean;
  serverOf: ServerOf;
}

export interface BranchRulesResult {
  tabGroups: readonly TabGroupRecord[];
  tabs: readonly PrTab[];
}

/**
 * Moves a set of keys contiguous to a target index in tabs[], preserving their
 * relative order.
 */
export const makeContiguous = (
  tabs: readonly PrTab[],
  keys: readonly string[],
  to: number,
): readonly PrTab[] => {
  const keySet = new Set(keys);
  const moving = tabs.filter((t) => keySet.has(t.locator));
  if (moving.length === 0) return tabs;
  const remaining = tabs.filter((t) => !keySet.has(t.locator));
  const clamped = Math.max(0, Math.min(to, remaining.length));
  return [...remaining.slice(0, clamped), ...moving, ...remaining.slice(clamped)];
};

export const applyBranchRules = (state: BranchRulesState): BranchRulesResult => {
  const { tabs, identities, tabGroups, dismissedBranches, autoGroupByBranch, serverOf } = state;

  if (!autoGroupByBranch) {
    return { tabGroups, tabs };
  }

  const dismissedSet = new Set(dismissedBranches);

  // 1. Any tab already in a custom group must NOT be touched
  const customGroupKeys = new Set(tabGroups.flatMap((g) => g.keys));

  // 2. Track existing branch groups (by server and branch name)
  const branchGroupMap = new Map<string, TabGroupRecord>();
  for (const bg of tabGroups) {
    const server = bg.branch ? serverOfGroup(bg, tabs, serverOf) : null;
    if (bg.branch && server !== null) {
      branchGroupMap.set(ruleKey(server, bg.branch), bg);
    }
  }

  // 3. For eligible tabs not in any custom group, gather candidates by server and headRefName
  const branchCandidates = new Map<string, { branch: string; keys: string[] }>();

  for (const tab of tabs) {
    const key = tab.locator;
    if (customGroupKeys.has(key)) continue;

    const identity = identities[key];
    const branch = identity?.headRefName;
    if (!branch) continue;

    const branchLower = branch.toLowerCase();
    if (TRUNK_BRANCHES.has(branchLower)) continue;
    if (dismissedSet.has(branch)) continue;

    const server = serverOf(tab);
    if (server === null) continue;
    const rule = ruleKey(server, branch);
    // If already has an existing branch group, check if excluded
    if (branchGroupMap.get(rule)?.excluded?.includes(key)) continue;
    const current = branchCandidates.get(rule) ?? { branch, keys: [] };
    current.keys.push(key);
    branchCandidates.set(rule, current);
  }

  let nextTabGroups = [...tabGroups];
  let nextTabs = [...tabs];
  let changed = false;

  // 4. Update existing branch groups or create new branch groups
  for (const [rule, { branch, keys: candidateKeys }] of branchCandidates) {
    const existingGroup = branchGroupMap.get(rule);
    if (existingGroup) {
      // Add any candidate keys not already in existingGroup.keys
      const newKeys = candidateKeys.filter((k) => !existingGroup.keys.includes(k));
      if (newKeys.length > 0) {
        changed = true;
        const updatedGroup: TabGroupRecord = {
          ...existingGroup,
          keys: [...existingGroup.keys, ...newKeys],
        };
        nextTabGroups = nextTabGroups.map((g) => (g.id === existingGroup.id ? updatedGroup : g));
        // Enforce contiguity: move all updatedGroup.keys to the group's anchor in nextTabs
        const anchor = Math.min(
          ...updatedGroup.keys
            .map((k) => nextTabs.findIndex((t) => t.locator === k))
            .filter((idx) => idx !== -1),
        );
        if (anchor !== -1) {
          nextTabs = [...makeContiguous(nextTabs, updatedGroup.keys, anchor)];
        }
      }
    } else {
      // Needs >= 2 tabs to automatically form a new branch group
      if (candidateKeys.length >= 2) {
        changed = true;
        const id =
          typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `group-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const newGroup: TabGroupRecord = {
          id,
          name: branch,
          branch,
          keys: candidateKeys,
        };
        nextTabGroups.push(newGroup);
        // Enforce contiguity: move candidateKeys to the anchor in nextTabs
        const anchor = Math.min(
          ...candidateKeys
            .map((k) => nextTabs.findIndex((t) => t.locator === k))
            .filter((idx) => idx !== -1),
        );
        if (anchor !== -1) {
          nextTabs = [...makeContiguous(nextTabs, candidateKeys, anchor)];
        }
      }
    }
  }

  if (!changed) {
    return { tabGroups, tabs };
  }

  return { tabGroups: nextTabGroups, tabs: nextTabs };
};
