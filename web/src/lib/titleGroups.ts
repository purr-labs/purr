// Title-following tab auto-grouping rules.
// Pure and tested: automatically groups open PR tabs that share the same title across repos.

import type { PrIdentity } from "@purr/api-types";

import type { TabGroupRecord } from "./tabGroups.ts";
import { makeContiguous, ruleKey, serverOfGroup, type ServerOf } from "./branchGroups.ts";

import type { PrTab } from "./prRef.ts";
export interface TitleRulesState {
  tabs: readonly PrTab[];
  identities: Readonly<Record<string, PrIdentity>>;
  tabGroups: readonly TabGroupRecord[];
  dismissedTitles?: readonly string[];
  autoGroupByTitle: boolean;
  serverOf: ServerOf;
}

export interface TitleRulesResult {
  tabGroups: readonly TabGroupRecord[];
  tabs: readonly PrTab[];
}

export const normalizeTitle = (title: string): string => title.trim().toLowerCase();

export const applyTitleRules = (state: TitleRulesState): TitleRulesResult => {
  const { tabs, identities, tabGroups, dismissedTitles = [], autoGroupByTitle, serverOf } = state;

  if (!autoGroupByTitle) {
    return { tabGroups, tabs };
  }

  const dismissedSet = new Set(dismissedTitles.map(normalizeTitle));

  // 1. Any tab already in a custom group must NOT be touched
  const customGroupKeys = new Set(tabGroups.flatMap((g) => g.keys));

  // 2. Track existing title groups (by server and normalized title)
  const titleGroupMap = new Map<string, TabGroupRecord>();
  for (const tg of tabGroups) {
    const server = tg.title ? serverOfGroup(tg, tabs, serverOf) : null;
    if (tg.title && server !== null) {
      titleGroupMap.set(ruleKey(server, normalizeTitle(tg.title)), tg);
    }
  }

  // 3. For eligible tabs not in any custom group, gather candidates by server and title
  const titleCandidates = new Map<string, { rawTitle: string; keys: string[] }>();

  for (const tab of tabs) {
    const key = tab.locator;
    if (customGroupKeys.has(key)) continue;

    const identity = identities[key];
    const rawTitle = identity?.title?.trim();
    if (!rawTitle || rawTitle.length < 3) continue;

    const norm = normalizeTitle(rawTitle);
    if (dismissedSet.has(norm)) continue;

    const server = serverOf(tab);
    if (server === null) continue;
    const rule = ruleKey(server, norm);
    if (titleGroupMap.get(rule)?.excluded?.includes(key)) continue;

    const current = titleCandidates.get(rule) ?? { rawTitle, keys: [] };
    current.keys.push(key);
    titleCandidates.set(rule, current);
  }

  let nextTabGroups = [...tabGroups];
  let nextTabs = [...tabs];
  let changed = false;

  // 4. Update existing title groups or create new title groups
  for (const [rule, { rawTitle, keys: candidateKeys }] of titleCandidates) {
    const existingGroup = titleGroupMap.get(rule);
    if (existingGroup) {
      const newKeys = candidateKeys.filter((k) => !existingGroup.keys.includes(k));
      if (newKeys.length > 0) {
        changed = true;
        const updatedGroup: TabGroupRecord = {
          ...existingGroup,
          keys: [...existingGroup.keys, ...newKeys],
        };
        nextTabGroups = nextTabGroups.map((g) => (g.id === existingGroup.id ? updatedGroup : g));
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
      if (candidateKeys.length >= 2) {
        changed = true;
        const id =
          typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `group-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const newGroup: TabGroupRecord = {
          id,
          name: rawTitle,
          title: rawTitle,
          keys: candidateKeys,
        };
        nextTabGroups.push(newGroup);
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
