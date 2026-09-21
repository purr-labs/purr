// Grouping the tab strip by shared GitHub stack (design §4.1). Pure and
// tested: `SessionsMenu.tsx` (layer 3) renders `groupTabs`'s output on top of
// `useUi().tabs`, which stays the single source of manual order — grouping
// is a VIEW over that array, never a second copy of it.

import type { PrIdentity, PrRefPayload } from "@purr/api-types";

import { prRefKey } from "./prRef.ts";
import { groupByStack, type StackGroupKey } from "./stackGrouping.ts";

export interface TabGroup {
  /** `"owner/repo/stack:131"` for a stack group, or the lone tab's own
   * `prRefKey` for a singleton. */
  key: string;
  stack?: { number: number; size: number; baseRefName: string };
  /** In display order: stack members by position, a singleton's own tab. */
  tabs: PrRefPayload[];
}

/** `owner/repo/stack:N`, lowercased like every other tab key — the group key
 * two tabs share exactly when they're the same (owner, repo, stack.number). */
export const stackGroupKey = (ref: PrRefPayload, stackNumber: number): string =>
  `${ref.owner}/${ref.repo}/stack:${stackNumber}`.toLowerCase();

/**
 * Derives display groups off `tabs[]` and each tab's own identity — never
 * mutates `tabs[]` itself. A tab joins a stack group only when its OWN
 * identity carries `stack` as an object; `null` and absent both fall
 * through to a singleton group, keyed off the tab's own `prRefKey` (never
 * the generic helper's internal index-based key — a singleton's identity
 * here is meaningful, not incidental).
 *
 * The anchor-and-position rule itself (groups emit in `tabs[]` anchor
 * order; members sort by `stack.position` ascending, undefined last) is
 * `groupByStack`'s (`./stackGrouping.ts`) — shared with `PrBrowser.tsx`'s
 * dashboard rows rather than re-implemented here.
 */
export const groupTabs = (
  tabs: readonly PrRefPayload[],
  identities: Readonly<Record<string, PrIdentity>>,
): TabGroup[] => {
  const keyOf = (tab: PrRefPayload): StackGroupKey => {
    const stack = identities[prRefKey(tab)]?.stack;
    if (!stack) return { groupKey: prRefKey(tab) };
    return {
      groupKey: stackGroupKey(tab, stack.number),
      position: stack.position,
      stack: { number: stack.number, size: stack.size, baseRefName: stack.baseRefName },
    };
  };
  return groupByStack(tabs, keyOf).map((group) => ({
    key: group.key,
    ...(group.stack ? { stack: group.stack } : {}),
    tabs: group.items,
  }));
};

/** The tabs of one group, by `key` (§4.2's drag-the-whole-group and "Open
 * all layers" both need exactly this list) — `[]` for a key that names no
 * current group, rather than throwing, since a group can disappear between
 * a menu render and a click (the last member closed). */
export const stackMembers = (
  tabs: readonly PrRefPayload[],
  identities: Readonly<Record<string, PrIdentity>>,
  groupKey: string,
): PrRefPayload[] =>
  groupTabs(tabs, identities).find((group) => group.key === groupKey)?.tabs ?? [];
