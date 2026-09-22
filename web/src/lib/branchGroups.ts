// Branch-following tab auto-grouping rules.
// Pure and tested: automatically groups open PR tabs that share the same headRefName across repos.

import type { PrIdentity, PrRefPayload } from "@purr/api-types";
import { prRefKey } from "./prRef.ts";
import type { TabGroupRecord } from "./tabGroups.ts";

export const TRUNK_BRANCHES: ReadonlySet<string> = new Set([
  "main",
  "master",
  "develop",
  "dev",
  "trunk",
]);

export interface BranchRulesState {
  tabs: readonly PrRefPayload[];
  identities: Readonly<Record<string, PrIdentity>>;
  tabGroups: readonly TabGroupRecord[];
  dismissedBranches: readonly string[];
  autoGroupByBranch: boolean;
}

export interface BranchRulesResult {
  tabGroups: readonly TabGroupRecord[];
  tabs: readonly PrRefPayload[];
}

/**
 * Moves a set of keys contiguous to a target index in tabs[], preserving their
 * relative order.
 */
export const makeContiguous = (
  tabs: readonly PrRefPayload[],
  keys: readonly string[],
  to: number,
): readonly PrRefPayload[] => {
  const keySet = new Set(keys);
  const moving = tabs.filter((t) => keySet.has(prRefKey(t)));
  if (moving.length === 0) return tabs;
  const remaining = tabs.filter((t) => !keySet.has(prRefKey(t)));
  const clamped = Math.max(0, Math.min(to, remaining.length));
  return [...remaining.slice(0, clamped), ...moving, ...remaining.slice(clamped)];
};

export const applyBranchRules = (state: BranchRulesState): BranchRulesResult => {
  const { tabs, identities, tabGroups, dismissedBranches, autoGroupByBranch } = state;

  if (!autoGroupByBranch) {
    return { tabGroups, tabs };
  }

  const dismissedSet = new Set(dismissedBranches);

  // 1. Any tab already in a custom group must NOT be touched
  const customGroupKeys = new Set(tabGroups.flatMap((g) => g.keys));

  // 2. Track existing branch groups (by branch name)
  const branchGroupMap = new Map<string, TabGroupRecord>();
  for (const bg of tabGroups) {
    if (bg.branch) {
      branchGroupMap.set(bg.branch, bg);
    }
  }

  // 3. For eligible tabs not in any custom group, gather candidates by headRefName
  const branchCandidates = new Map<string, string[]>(); // branch -> prTabKeys

  for (const tab of tabs) {
    const key = prRefKey(tab);
    if (customGroupKeys.has(key)) continue;

    const identity = identities[key];
    const branch = identity?.headRefName;
    if (!branch) continue;

    const branchLower = branch.toLowerCase();
    if (TRUNK_BRANCHES.has(branchLower)) continue;
    if (dismissedSet.has(branch)) continue;

    const existingGroup = branchGroupMap.get(branch);
    if (existingGroup) {
      // If already has an existing branch group, check if excluded
      if (existingGroup.excluded?.includes(key)) continue;
      const list = branchCandidates.get(branch) ?? [];
      list.push(key);
      branchCandidates.set(branch, list);
    } else {
      const list = branchCandidates.get(branch) ?? [];
      list.push(key);
      branchCandidates.set(branch, list);
    }
  }

  let nextTabGroups = [...tabGroups];
  let nextTabs = [...tabs];
  let changed = false;

  // 4. Update existing branch groups or create new branch groups
  for (const [branch, candidateKeys] of branchCandidates) {
    const existingGroup = branchGroupMap.get(branch);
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
            .map((k) => nextTabs.findIndex((t) => prRefKey(t) === k))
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
            .map((k) => nextTabs.findIndex((t) => prRefKey(t) === k))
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
