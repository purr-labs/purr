// Back/Forward history of navigation jumps: pure rules over a per-tab list,
// modelled on the blame pane's visits (components/BlobPane.tsx).

import { isSameStopRef, placeRows, type CapturedContext, type StopRef } from "./panels.ts";

/** Where a place is: which view, which panel, which document, which file. */
export interface PlaceLocation {
  scope: string;
  panelId: string;
  dir: string | null;
  /** The stop of a walkthrough, when it was a stop's document. */
  stop?: StopRef;
  path: string;
}

/**
 * The one thing a restore puts back exactly where it was: the focused line if
 * it was in view, else the thread card the reader was in, else the first
 * visible row, or with none the one under the headers. A focused line scrolled
 * out of view is never the anchor.
 */
export type RestoreAnchor =
  | { kind: "focus"; sectionPath: string | null; key: string; offsetTop: number }
  | { kind: "thread"; sectionPath: string | null; id: string; offsetTop: number }
  | {
      kind: "row";
      sectionPath: string | null;
      key: string;
      offsetTop: number;
      /** The sticky headers covered it (`CapturedContext.covered`): it goes back under them. */
      covered?: boolean;
    };

/** A reading position inside a loaded diff, a start, or a pinned blob snapshot. */
export type Place =
  | (PlaceLocation & {
      kind: "anchored";
      revs: { left: string; right: string };
      context: CapturedContext;
      anchor: RestoreAnchor;
      contextOverride?: number | null;
    })
  | (PlaceLocation & {
      kind: "file-start";
      contextOverride?: number | null;
    })
  | (PlaceLocation & {
      /** The page of a stop with none of its files on it, as of a closed group. */
      kind: "page";
      contextOverride?: number | null;
    })
  | {
      kind: "blob";
      panelId: string;
      path: string;
      rev: string;
      line: number | null;
    };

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
  const first = placeRows(c)[0];
  if (!first) return null;
  return {
    kind: "row",
    sectionPath: first.sectionPath,
    key: first.key,
    offsetTop: first.offsetTop,
    ...(first === c.covered ? { covered: true } : {}),
  };
};

/** What `place` says of the file at `path`, for a pane that shows no other: that one has no sections. */
const aloneIn = (
  { focusLine, focusedSectionPath, thread, covered, anchors, ...place }: CapturedContext,
  path: string,
): CapturedContext => {
  const { nextSection: _, visibleSectionPath: __, sectionOffsetTop: ___, ...rest } = place;
  const isIts = ({ sectionPath }: { sectionPath: string | null }): boolean => sectionPath === path;
  const isFocused = focusedSectionPath === path;
  const alone = <T extends object>(one: T): T & { sectionPath: null } => ({
    ...one,
    sectionPath: null,
  });
  return {
    ...rest,
    focusLine: isFocused ? focusLine : null,
    focusedInView: isFocused && place.focusedInView,
    focusedSectionPath: null,
    ...(thread && isIts(thread) ? { thread: alone(thread) } : {}),
    ...(covered && isIts(covered) ? { covered: alone(covered) } : {}),
    anchors: anchors.filter(isIts).map(alone),
  };
};

/** `at`, which is in a stop, as the same line of its file alone. */
export const asFile = (at: Exclude<Place, { kind: "blob" }>): Exclude<Place, { kind: "blob" }> => {
  const { scope, panelId, path, contextOverride = null } = at;
  const context = at.kind === "anchored" ? aloneIn(at.context, path) : null;
  const anchor = context === null ? null : restoreAnchor(context);
  return at.kind !== "anchored" || context === null || anchor === null
    ? { kind: "file-start", scope, panelId, path, contextOverride, dir: null }
    : { ...at, dir: null, stop: undefined, context, anchor };
};

const sameAnchor = (a: RestoreAnchor, b: RestoreAnchor): boolean => {
  if (a.kind !== b.kind || a.sectionPath !== b.sectionPath) return false;
  if (a.kind === "thread" && b.kind === "thread") return a.id === b.id;
  if (a.kind !== "thread" && b.kind !== "thread") return a.key === b.key;
  return false;
};

/** Whether two places show the same document (ignoring scroll offset, line, or panel id). */
export const sameDocument = (a: Place, b: Place): boolean => {
  if (a.kind === "blob" || b.kind === "blob") {
    return a.kind === "blob" && b.kind === "blob" && a.path === b.path && a.rev === b.rev;
  }
  return (
    a.scope === b.scope && a.dir === b.dir && isSameStopRef(a.stop, b.stop) && a.path === b.path
  );
};

/** The same place: location and kind, and for a reading position its revisions and anchor. */
export const samePlace = (a: Place, b: Place): boolean => {
  if (a.kind === "blob" || b.kind === "blob") {
    return (
      a.kind === "blob" &&
      b.kind === "blob" &&
      a.panelId === b.panelId &&
      a.path === b.path &&
      a.rev === b.rev &&
      a.line === b.line
    );
  }
  if (
    a.kind !== b.kind ||
    a.scope !== b.scope ||
    a.panelId !== b.panelId ||
    a.dir !== b.dir ||
    !isSameStopRef(a.stop, b.stop) ||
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

/**
 * Pins `place` as the current landmark at the tip of `list` (for example when
 * saving or reopening a draft comment before navigating elsewhere via the file
 * tree, `j`/`k`, Folder View, or scope rail), so pressing `g` (`goBack`) from
 * another file or scope returns directly to `place`.
 */
export const pinPlace = (list: VisitList, place: Place): VisitList => {
  const stack = list.stack.slice(0, list.at + 1);
  const last = stack.at(-1);
  if (last && sameDocument(last, place)) {
    stack[stack.length - 1] = place;
    return { stack, at: stack.length - 1 };
  }
  stack.push(place);
  return trim(stack);
};

/**
 * The index Back (-1) or Forward (+1) would restore, or null at that end.
 * When the reader took an unrecorded detour to another document (`current` is
 * outside `stack[at]`), Back returns to `stack[at]` first instead of skipping it.
 */
export const stepTarget = (list: VisitList, by: -1 | 1, current?: Place | null): number | null => {
  if (
    by === -1 &&
    list.at >= 0 &&
    list.at < list.stack.length &&
    current &&
    !sameDocument(current, list.stack[list.at]!)
  ) {
    return list.at;
  }
  const to = list.at + by;
  return list.at >= 0 && to >= 0 && to < list.stack.length ? to : null;
};

/** A restore succeeded: the entry left holds where the reader really was, and `at` moves. */
export const commitStep = (list: VisitList, refreshedCurrent: Place, to: number): VisitList => {
  if (to === list.at) {
    // Returning from an unrecorded detour onto `stack[at]`: keep `stack[at]`
    // intact, and if we were at the tip of history, keep the detour ahead for Forward.
    if (
      list.at === list.stack.length - 1 &&
      !sameDocument(refreshedCurrent, list.stack[list.at]!)
    ) {
      const next = [...list.stack, refreshedCurrent];
      if (next.length > VISIT_CAP) {
        return { stack: next.slice(next.length - VISIT_CAP), at: VISIT_CAP - 2 };
      }
      return { stack: next, at: to };
    }
    return { stack: list.stack.slice(), at: to };
  }
  const stack = list.stack.slice();
  if (list.at >= 0 && list.at < stack.length && sameDocument(refreshedCurrent, stack[list.at]!)) {
    stack[list.at] = refreshedCurrent;
  }
  return { stack, at: to };
};

/** Removes an entry that can no longer be restored, keeping `at` on the same place. */
export const dropAt = (list: VisitList, index: number): VisitList => {
  if (index < 0 || index >= list.stack.length) return list;
  const stack = list.stack.filter((_, i) => i !== index);
  const at = index < list.at ? list.at - 1 : Math.min(list.at, stack.length - 1);
  return { stack, at };
};
