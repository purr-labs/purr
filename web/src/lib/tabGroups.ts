// Grouping the tab strip by shared GitHub stack (design §4.1). Pure and
// tested: `SessionsMenu.tsx` (layer 3) renders `groupTabs`'s output on top of
// `useUi().tabs`, which stays the single source of manual order — grouping
// is a VIEW over that array, never a second copy of it.

import type { PrIdentity, PrRefPayload } from "@purr/api-types";

import { prRefKey } from "./prRef.ts";
import { groupByStack, type StackGroupKey } from "./stackGrouping.ts";

export type TabGroupColor =
  | "blue"
  | "purple"
  | "teal"
  | "green"
  | "amber"
  | "coral"
  | "gray"
  | "pink";

export const TAB_GROUP_COLORS: readonly TabGroupColor[] = [
  "blue",
  "purple",
  "teal",
  "green",
  "amber",
  "coral",
  "gray",
  "pink",
] as const;

export const isTabGroupColor = (value: unknown): value is TabGroupColor =>
  typeof value === "string" &&
  (value === "blue" ||
    value === "purple" ||
    value === "teal" ||
    value === "green" ||
    value === "amber" ||
    value === "coral" ||
    value === "gray" ||
    value === "pink");

export interface TabGroupRecord {
  id: string; // crypto.randomUUID()
  name: string;
  color?: TabGroupColor;
  keys: readonly string[]; // prTabKey members (membership only, display order adheres to tabs[])
  branch?: string; // present if auto-grouped by headRefName
  title?: string; // present if auto-grouped by PR title
  excluded?: readonly string[]; // keys removed from branch/title-following group so they do not rejoin
  collapsed?: boolean;
}

export interface TabGroup {
  /** Group id for a custom group, `"owner/repo/stack:131"` for a stack group, or the lone tab's own
   * `prRefKey` for a singleton. */
  key: string;
  kind: "custom" | "stack" | "singleton";
  id?: string;
  name?: string;
  color?: TabGroupColor;
  branch?: string;
  title?: string;
  collapsed?: boolean;
  stack?: { number: number; size: number; baseRefName: string };
  /** In display order: members in tabs[] order for custom, by position for stack, or a singleton's own tab. */
  tabs: PrRefPayload[];
}

/** `owner/repo/stack:N`, lowercased like every other tab key — the group key
 * two tabs share exactly when they're the same (owner, repo, stack.number). */
export const stackGroupKey = (ref: PrRefPayload, stackNumber: number): string =>
  `${ref.owner}/${ref.repo}/stack:${stackNumber}`.toLowerCase();

/**
 * Derives display groups off `tabs[]`, each tab's identity, and custom `tabGroups` —
 * never mutates `tabs[]` itself.
 *
 * Precedence:
 * 1. Custom groups take precedence over stack groups.
 *    A PR in a custom group that happens to have `stack` metadata retains its position label
 *    (e.g. `23 · purr#171`) but belongs to the custom group.
 * 2. Stack groups take precedence over singletons.
 * 3. Singletons for any remaining open tabs.
 *
 * Within a custom group, tabs adhere to `tabs[]` order. Groups emit in anchor order
 * (the first `tabs[]` index of any member).
 */
export const groupTabs = (
  tabs: readonly PrRefPayload[],
  identities: Readonly<Record<string, PrIdentity>>,
  tabGroups: readonly TabGroupRecord[] = [],
  collapsedStackKeys: readonly string[] = [],
): TabGroup[] => {
  // Index tabs by their key and find each tab's first occurrence in tabs[]
  const tabByKey = new Map<string, PrRefPayload>();
  const tabIndex = new Map<string, number>();
  tabs.forEach((tab, i) => {
    const key = prRefKey(tab);
    if (!tabByKey.has(key)) {
      tabByKey.set(key, tab);
      tabIndex.set(key, i);
    }
  });

  // Identify custom groups and claim member tabs
  const claimedTabKeys = new Set<string>();
  interface AnchoredGroup {
    group: TabGroup;
    anchorIndex: number;
  }
  const customGroups: AnchoredGroup[] = [];

  for (const record of tabGroups) {
    const memberKeys: string[] = [];
    for (const key of record.keys) {
      if (tabByKey.has(key) && !claimedTabKeys.has(key)) {
        claimedTabKeys.add(key);
        memberKeys.push(key);
      }
    }
    if (memberKeys.length === 0) continue;

    // Display order adheres to tabs[] order
    const memberTabs = tabs.filter((tab) => memberKeys.includes(prRefKey(tab)));
    const anchorIndex = Math.min(...memberTabs.map((t) => tabIndex.get(prRefKey(t))!));

    customGroups.push({
      anchorIndex,
      group: {
        key: record.id,
        kind: "custom",
        id: record.id,
        name: record.name,
        ...(record.color ? { color: record.color } : {}),
        ...(record.branch ? { branch: record.branch } : {}),
        ...(record.title ? { title: record.title } : {}),
        ...(record.collapsed !== undefined ? { collapsed: record.collapsed } : {}),
        tabs: memberTabs,
      },
    });
  }

  // For unclaimed tabs: partition into stack groups and singletons
  const unclaimedTabs = tabs.filter((tab) => !claimedTabKeys.has(prRefKey(tab)));

  const keyOf = (tab: PrRefPayload): StackGroupKey => {
    const stack = identities[prRefKey(tab)]?.stack;
    if (!stack) return { groupKey: prRefKey(tab) };
    return {
      groupKey: stackGroupKey(tab, stack.number),
      position: stack.position,
      stack: { number: stack.number, size: stack.size, baseRefName: stack.baseRefName },
    };
  };

  const stackAndSingletonGroups: AnchoredGroup[] = groupByStack(unclaimedTabs, keyOf).map((sg) => {
    const isStack = Boolean(sg.stack);
    const anchorIndex = Math.min(...sg.items.map((t) => tabIndex.get(prRefKey(t))!));
    return {
      anchorIndex,
      group: {
        key: sg.key,
        kind: isStack ? "stack" : "singleton",
        ...(sg.stack ? { stack: sg.stack } : {}),
        ...(isStack && collapsedStackKeys.includes(sg.key) ? { collapsed: true } : {}),
        tabs: sg.items,
      },
    };
  });

  const allGroups = [...customGroups, ...stackAndSingletonGroups];
  allGroups.sort((a, b) => a.anchorIndex - b.anchorIndex);

  return allGroups.map((ag) => ag.group);
};

/** The tabs of one group, by `key` (§4.2's drag-the-whole-group and "Open
 * all layers" both need exactly this list) — `[]` for a key that names no
 * current group, rather than throwing, since a group can disappear between
 * a menu render and a click (the last member closed). */
export const stackMembers = (
  tabs: readonly PrRefPayload[],
  identities: Readonly<Record<string, PrIdentity>>,
  groupKey: string,
  tabGroups: readonly TabGroupRecord[] = [],
  collapsedStackKeys: readonly string[] = [],
): PrRefPayload[] =>
  groupTabs(tabs, identities, tabGroups, collapsedStackKeys).find((group) => group.key === groupKey)
    ?.tabs ?? [];
