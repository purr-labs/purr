// The gutter line-range selection state machine, pure so it can be tested
// without DOM events. A selection lives on one side of ONE file's diff:
// extending across sides or files restarts on the new target (GitHub ranges
// cannot span either), and consumers only honor a selection whose path
// matches the file they are acting on — a leftover selection from another
// file must never shape a comment.

import type { Side } from "@purr/api-types";

import type { SideRevs } from "./rowRevs.ts";

export interface LineSelection {
  /** The file (displayPath) whose gutter this selection lives in. */
  path: string;
  side: Side;
  /** Where the selection started (mousedown / first click). */
  anchor: number;
  /** Where it currently ends (drag position / shift-click). */
  head: number;
  /**
   * The versions its lines are numbered in, those of the rows it was made on: it outlives a push,
   * and the rows of the next version count otherwise. None when that is not known, or not one.
   */
  revs?: SideRevs;
}

/** Begins a fresh selection at one line of one file. */
export const startSelection = (
  path: string,
  side: Side,
  line: number,
  revs: SideRevs | null = null,
): LineSelection => ({
  path,
  side,
  anchor: line,
  head: line,
  ...(revs ? { revs } : {}),
});

/**
 * Extends a selection to `line` (drag or shift-click). No current selection,
 * or one on another side or file, restarts at the new line instead.
 */
export const extendSelection = (
  selection: LineSelection | null,
  path: string,
  side: Side,
  line: number,
  revs: SideRevs | null = null,
): LineSelection => {
  if (!selection || selection.side !== side || selection.path !== path) {
    return startSelection(path, side, line, revs);
  }
  const { revs: own, ...rest } = selection;
  const isSame = own !== undefined && own.left === revs?.left && own.right === revs.right;
  return { ...rest, head: line, ...(isSame ? { revs: own } : {}) };
};

/** The selection normalized to an ascending line range. */
export const selectionBounds = (
  selection: LineSelection,
): { side: Side; start: number; end: number } => ({
  side: selection.side,
  start: Math.min(selection.anchor, selection.head),
  end: Math.max(selection.anchor, selection.head),
});

/** Whether one file's gutter line falls inside the selection (for highlighting). */
export const inSelection = (
  selection: LineSelection | null,
  path: string,
  side: Side,
  line: number,
): boolean => {
  if (!selection || selection.side !== side || selection.path !== path) return false;
  const { start, end } = selectionBounds(selection);
  return line >= start && line <= end;
};

/**
 * The comment anchor a selection produces: GitHub anchors a thread at the
 * range's END line, with `startLine` only present for real (multi-line)
 * ranges — a collapsed selection is a plain single-line comment.
 */
export const selectionAnchor = (
  selection: LineSelection,
): { side: Side; line: number; startLine?: number } => {
  const { side, start, end } = selectionBounds(selection);
  return start === end ? { side, line: end } : { side, line: end, startLine: start };
};
