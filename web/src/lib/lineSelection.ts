// The gutter line-range selection state machine, pure so it can be tested
// without DOM events. A selection lives on one side of ONE file's diff:
// extending across sides or files restarts on the new target (GitHub ranges
// cannot span either), and consumers only honor a selection whose path
// matches the file they are acting on — a leftover selection from another
// file must never shape a comment.

import type { Side } from "@purr/api-types";

export interface LineSelection {
  /** The file (displayPath) whose gutter this selection lives in. */
  path: string;
  side: Side;
  /** Where the selection started (mousedown / first click). */
  anchor: number;
  /** Where it currently ends (drag position / shift-click). */
  head: number;
  /**
   * A removal (`lib/removals.ts`): `anchor` and `head` are then lines of it, and `side` says
   * nothing. Such a selection is only ever marked reviewed.
   */
  removal?: RemovalRef;
}

/** A removal as its rows showed it: under another `version` its lines may be others. */
export interface RemovalRef {
  id: string;
  version: string;
}

/** Whether `x` is the removal `y`, with the same lines. */
export const isSameRemoval = (x: RemovalRef | undefined, y: RemovalRef): boolean =>
  x?.id === y.id && x.version === y.version;

/** `selection` if it is of the diff's own lines, which can take a comment. */
export const codeSelection = (selection: LineSelection | null): LineSelection | null =>
  selection?.removal === undefined ? selection : null;

/** Begins a fresh selection at one line of one file. */
export const startSelection = (path: string, side: Side, line: number): LineSelection => ({
  path,
  side,
  anchor: line,
  head: line,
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
): LineSelection =>
  selection && selection.removal === undefined && selection.side === side && selection.path === path
    ? { ...selection, head: line }
    : startSelection(path, side, line);

/** `extendSelection` for lines of a removal: one of anything else starts again at `line`. */
export const extendRemovedSelection = (
  selection: LineSelection | null,
  path: string,
  { id, version }: RemovalRef,
  line: number,
): LineSelection =>
  selection && isSameRemoval(selection.removal, { id, version })
    ? { ...selection, head: line }
    : { path, side: "RIGHT", anchor: line, head: line, removal: { id, version } };

/**
 * `selection` of code lines, by the keys (`SIDE:n`) they go by now: null when one is gone, or
 * another line came between them, which the reader did not select. Itself when they are the same.
 */
export const followSelection = (
  selection: LineSelection,
  keyNow: (key: string) => string | null,
): LineSelection | null => {
  const { side, start, end } = selectionBounds(selection);
  const first = keyNow(`${side}:${start}`);
  if (first === null) return null;
  const moved = Number(first.slice(side.length + 1)) - start;
  for (let line = start + 1; line <= end; line++) {
    if (keyNow(`${side}:${line}`) !== `${side}:${line + moved}`) return null;
  }
  return moved === 0
    ? selection
    : { ...selection, anchor: selection.anchor + moved, head: selection.head + moved };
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
  if (!selection || selection.removal !== undefined) return false;
  if (selection.side !== side || selection.path !== path) return false;
  const { start, end } = selectionBounds(selection);
  return line >= start && line <= end;
};

/** Whether `line` of a removal falls inside the selection. */
export const inRemovedSelection = (
  selection: LineSelection | null,
  removal: RemovalRef,
  line: number,
): boolean => {
  if (!selection || !isSameRemoval(selection.removal, removal)) return false;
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
