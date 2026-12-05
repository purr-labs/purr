// Generic "group items that share a stack" helper (design §4.1's rule,
// generalized): `tabGroups.ts`'s `groupTabs` (the tab strip) and
// `PrBrowser.tsx`'s dashboard rows both need the SAME anchor-and-position
// rule over two different item types (`PrRefPayload`, `BrowsePrRow`) — this
// is that rule, extracted once rather than kept as two copies that could
// drift.

/** What a stacked group carries beyond its members — the same three fields
 * every stack chip/header needs, nothing layer-shaped. */
export interface StackGroupStack {
  number: number;
  size: number;
  baseRefName: string;
}

/** What `keyOf` answers for one item: which group it joins (`groupKey`),
 * where within that group (`position`, ascending — absent items sort last,
 * keeping their original relative order), and the group's own stack header
 * data. `null` means "this item is not part of any stack" — the caller gets
 * its own singleton group, keyed internally off the item's index using the
 * `singleton#<index>` sentinel, which can never collide with a real
 * `groupKey` since a stack's key always contains `/stack:` (`PrStackSummary.key`,
 * read by `groupTabs` in `tabGroups.ts` and `rowStackKeyOf` in `PrBrowser.tsx`), since a generic
 * helper has no notion of that item's own natural identity. */
export interface StackGroupKey {
  groupKey: string;
  position?: number;
  stack?: StackGroupStack;
}

export interface StackGroup<T> {
  /** `groupKey` for a stacked group; an internally generated, still-unique
   * key for a singleton (`null` from `keyOf`). */
  key: string;
  stack?: StackGroupStack;
  /** In display order: stack members by position, a singleton's own item. */
  items: T[];
}

interface Positioned<T> {
  item: T;
  anchorIndex: number;
  position: number | undefined;
}

/**
 * Derives display groups off `items[]` and `keyOf` — never mutates
 * `items[]` itself. Groups emit in ANCHOR order — the first `items[]` index
 * of any member — so the array's own manual/sorted order decides where a
 * group sits among other items. Within a group, members sort by `position`
 * ascending by default (a member with no position keeps `items[]` order,
 * after every positioned member); pass `{ preserveOrder: true }` to keep
 * `items[]`'s own order inside each group (e.g. when a user-selected table
 * sort should order layers inside a stack too).
 */
export const groupByStack = <T>(
  items: readonly T[],
  keyOf: (item: T, index: number) => StackGroupKey | null,
  options?: { preserveOrder?: boolean },
): StackGroup<T>[] => {
  const groups = new Map<string, StackGroup<T>>();
  const members = new Map<string, Positioned<T>[]>();
  const anchorOrder: string[] = [];

  items.forEach((item, index) => {
    const resolved = keyOf(item, index) ?? { groupKey: `singleton#${index}` };
    const key = resolved.groupKey;
    let group = groups.get(key);
    if (!group) {
      group = { key, ...(resolved.stack ? { stack: resolved.stack } : {}), items: [] };
      groups.set(key, group);
      members.set(key, []);
      anchorOrder.push(key);
    }
    members.get(key)!.push({ item, anchorIndex: index, position: resolved.position });
  });

  for (const key of anchorOrder) {
    const entries = members.get(key)!;
    if (!options?.preserveOrder) {
      entries.sort((a, b) => {
        if (a.position === undefined && b.position === undefined)
          return a.anchorIndex - b.anchorIndex;
        if (a.position === undefined) return 1;
        if (b.position === undefined) return -1;
        if (a.position !== b.position) return a.position - b.position;
        return a.anchorIndex - b.anchorIndex;
      });
    }
    groups.get(key)!.items = entries.map((entry) => entry.item);
  }

  return anchorOrder.map((key) => groups.get(key)!);
};
