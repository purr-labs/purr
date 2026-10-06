// Back/Forward history of navigation jumps: pure rules over a per-tab list,
// modelled on the blame pane's visits (components/BlobPane.tsx).
// See docs/superpowers/specs/2026-10-05-review-navigation-design.md §2.7.

import type { CapturedContext } from "./panels.ts";

/** Where a place is: which view, which panel, which document, which file. */
export interface PlaceLocation {
  scope: string;
  panelId: string;
  dir: string | null;
  path: string;
}

/**
 * The one thing a restore puts back exactly where it was: the focused line if
 * it was in view, else the thread card the reader was in, else the first
 * visible row. A focused line scrolled out of view is never the anchor.
 */
export type RestoreAnchor =
  | { kind: "focus"; sectionPath: string | null; key: string; offsetTop: number }
  | { kind: "thread"; sectionPath: string | null; id: string; offsetTop: number }
  | { kind: "row"; sectionPath: string | null; key: string; offsetTop: number };

/** A reading position inside a loaded diff, or the start of a file. */
export type Place =
  | (PlaceLocation & {
      kind: "anchored";
      revs: { left: string; right: string };
      context: CapturedContext;
      anchor: RestoreAnchor;
    })
  | (PlaceLocation & { kind: "file-start" });

export interface VisitList {
  readonly stack: readonly Place[];
  /** The entry the reader is at; -1 for an empty list. */
  readonly at: number;
}

export const EMPTY_VISITS: VisitList = { stack: [], at: -1 };

/** Entries kept per tab; the oldest go first. */
export const VISIT_CAP = 50;

export const restoreAnchor = (c: CapturedContext): RestoreAnchor | null => {
  if (c.focusLine && c.focusedInView && c.focusedOffsetTop !== null) {
    return {
      kind: "focus",
      sectionPath: c.focusedSectionPath,
      key: c.focusLine,
      offsetTop: c.focusedOffsetTop,
    };
  }
  if (c.thread) {
    return {
      kind: "thread",
      sectionPath: c.thread.sectionPath,
      id: c.thread.id,
      offsetTop: c.thread.offsetTop,
    };
  }
  const first = c.anchors[0];
  return first
    ? { kind: "row", sectionPath: first.sectionPath, key: first.key, offsetTop: first.offsetTop }
    : null;
};

const sameAnchor = (a: RestoreAnchor, b: RestoreAnchor): boolean => {
  if (a.kind !== b.kind || a.sectionPath !== b.sectionPath) return false;
  if (a.kind === "thread" && b.kind === "thread") return a.id === b.id;
  if (a.kind !== "thread" && b.kind !== "thread") return a.key === b.key;
  return false;
};

/** The same place: location and kind, and for a reading position its revisions and anchor. */
export const samePlace = (a: Place, b: Place): boolean => {
  if (
    a.kind !== b.kind ||
    a.scope !== b.scope ||
    a.panelId !== b.panelId ||
    a.dir !== b.dir ||
    a.path !== b.path
  ) {
    return false;
  }
  if (a.kind === "anchored" && b.kind === "anchored") {
    return (
      a.revs.left === b.revs.left && a.revs.right === b.revs.right && sameAnchor(a.anchor, b.anchor)
    );
  }
  return true;
};

const trim = (stack: Place[]): VisitList => {
  const kept = stack.length > VISIT_CAP ? stack.slice(stack.length - VISIT_CAP) : stack;
  return { stack: kept, at: kept.length - 1 };
};

/**
 * A jump that landed: Forward history goes, the departure refreshes the
 * current entry (or joins the list), and the destination is pushed unless it
 * is that same place.
 */
export const recordJump = (list: VisitList, departure: Place, destination: Place): VisitList => {
  const stack = list.stack.slice(0, list.at + 1);
  const last = stack.at(-1);
  if (last && samePlace(last, departure)) stack[stack.length - 1] = departure;
  else stack.push(departure);
  const top = stack.at(-1)!;
  if (samePlace(top, destination)) stack[stack.length - 1] = destination;
  else stack.push(destination);
  return trim(stack);
};

/** The index Back (-1) or Forward (+1) would restore, or null at that end. */
export const stepTarget = (list: VisitList, by: -1 | 1): number | null => {
  const to = list.at + by;
  return list.at >= 0 && to >= 0 && to < list.stack.length ? to : null;
};

/** A restore succeeded: the entry left holds where the reader really was, and `at` moves. */
export const commitStep = (list: VisitList, refreshedCurrent: Place, to: number): VisitList => {
  const stack = list.stack.slice();
  if (list.at >= 0 && list.at < stack.length) stack[list.at] = refreshedCurrent;
  return { stack, at: to };
};

/** Removes an entry that can no longer be restored, keeping `at` on the same place. */
export const dropAt = (list: VisitList, index: number): VisitList => {
  if (index < 0 || index >= list.stack.length) return list;
  const stack = list.stack.filter((_, i) => i !== index);
  const at = index < list.at ? list.at - 1 : Math.min(list.at, stack.length - 1);
  return { stack, at };
};
