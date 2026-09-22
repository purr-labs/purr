// Pure slot geometry for session drag-and-drop.
// Gaps are what drop line indicators actually depict. Every pixel belongs to exactly one nearest gap.

import type { TabGroup } from "./tabGroups.ts";
import { prRefKey as prTabKey } from "./prRef.ts";

export interface DragItem {
  key: string; // group.key for headers, prTabKey for rows
  kind: "header" | "row";
  groupKey: string; // the owning group's key
  groupKind: "custom" | "stack" | "singleton";
  groupId?: string; // custom group's record id
  /** tabs this item accounts for: [] for an expanded header,
   *  group.tabs for a COLLAPSED header, [tabKey] for a row */
  tabKeys: readonly string[];
  top: number;
  bottom: number;
}

export interface DropSlot {
  y: number; // the gap's y coordinate
  tabIndex: number; // insertion index into tabs[] MINUS the dragged block
  insideGroupKey: string | null; // the group this gap falls within; null at a group boundary
  insideGroupId: string | null; // if inside a custom group, its id
  anchorKey: string; // DragItem.key the indicator attaches to
  anchorSide: "before" | "after";
}

/**
 * Builds all N+1 drop slots from a list of drag items (which already has the
 * dragged block excluded).
 */
export const buildDropSlots = (items: readonly DragItem[]): DropSlot[] => {
  if (items.length === 0) {
    return [
      {
        y: 0,
        tabIndex: 0,
        insideGroupKey: null,
        insideGroupId: null,
        anchorKey: "",
        anchorSide: "before",
      },
    ];
  }

  const slots: DropSlot[] = [];

  // Slot 0: Leading gap (above the first item)
  slots.push({
    y: items[0]!.top,
    tabIndex: 0,
    insideGroupKey: null,
    insideGroupId: null,
    anchorKey: items[0]!.key,
    anchorSide: "before",
  });

  let runningTabIndex = 0;

  // Intermediate gaps
  for (let i = 0; i < items.length - 1; i++) {
    const prev = items[i]!;
    const next = items[i + 1]!;
    runningTabIndex += prev.tabKeys.length;

    const y = (prev.bottom + next.top) / 2;
    const isInsideGroup = prev.groupKey === next.groupKey && prev.groupKind !== "singleton";
    const insideGroupKey = isInsideGroup ? prev.groupKey : null;
    const insideGroupId =
      isInsideGroup && prev.groupKind === "custom" ? (prev.groupId ?? null) : null;

    slots.push({
      y,
      tabIndex: runningTabIndex,
      insideGroupKey,
      insideGroupId,
      anchorKey: prev.key,
      anchorSide: "after",
    });
  }

  // Slot N: Trailing gap (below the last item)
  const last = items[items.length - 1]!;
  runningTabIndex += last.tabKeys.length;

  slots.push({
    y: last.bottom,
    tabIndex: runningTabIndex,
    insideGroupKey: null,
    insideGroupId: null,
    anchorKey: last.key,
    anchorSide: "after",
  });

  return slots;
};

/**
 * Filters slots according to the kind of item being dragged.
 * - Groups and stacks can only drop at group boundaries (never inside another group/stack body).
 * - Individual rows can drop at boundaries or inside custom groups (never inside a stack body).
 */
export const eligibleSlots = (
  slots: readonly DropSlot[],
  draggedKind: "custom" | "stack" | "row",
): DropSlot[] => {
  if (draggedKind === "custom" || draggedKind === "stack") {
    return slots.filter((slot) => slot.insideGroupKey === null);
  }
  return slots.filter((slot) => slot.insideGroupKey === null || slot.insideGroupId !== null);
};

/**
 * Finds the slot nearest to the given y coordinate.
 */
export const nearestSlot = (y: number, slots: readonly DropSlot[]): DropSlot | null => {
  if (slots.length === 0) return null;
  let best = slots[0]!;
  let bestDist = Math.abs(y - best.y);

  for (let i = 1; i < slots.length; i++) {
    const slot = slots[i]!;
    const dist = Math.abs(y - slot.y);
    if (dist < bestDist) {
      best = slot;
      bestDist = dist;
    }
  }

  return best;
};

const toGroupKind = (val: string | undefined): "custom" | "stack" | "singleton" => {
  if (val === "custom" || val === "stack") return val;
  return "singleton";
};

/**
 * Collects all drag items from elements carrying [data-drag-item] in DOM order,
 * excluding any keys belonging to the dragged block.
 */
export const collectDragItems = (
  container: HTMLElement,
  groups: readonly TabGroup[],
  excludeKeys: readonly string[] = [],
): DragItem[] => {
  const els = Array.from(container.querySelectorAll<HTMLElement>("[data-drag-item]"));
  const excludeSet = new Set(excludeKeys);

  const items: DragItem[] = [];
  for (const el of els) {
    const key = el.dataset.dragItem;
    if (!key || excludeSet.has(key)) continue;

    const kind = el.dataset.dragKind === "header" ? ("header" as const) : ("row" as const);
    const groupKey = el.dataset.dragGroup ?? "";
    const groupKind = toGroupKind(el.dataset.dragGroupKind);
    const groupId = el.dataset.dragGroupId;
    const isCollapsed = el.hasAttribute("data-drag-collapsed");

    let tabKeys: readonly string[] = [];
    if (kind === "row") {
      tabKeys = [key];
    } else if (isCollapsed) {
      const g = groups.find((grp) => grp.key === groupKey);
      tabKeys = g ? g.tabs.map(prTabKey) : [];
    }

    let rect = el.getBoundingClientRect();
    if (rect.height === 0 && rect.width === 0) {
      const child = el.querySelector<HTMLElement>("[data-session-list-row], button");
      if (child) {
        const childRect = child.getBoundingClientRect();
        if (childRect.height > 0 || childRect.width > 0) rect = childRect;
      }
    }

    items.push({
      key,
      kind,
      groupKey,
      groupKind,
      groupId,
      tabKeys,
      top: rect.top,
      bottom: rect.bottom,
    });
  }
  return items;
};
