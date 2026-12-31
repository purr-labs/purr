// The room above a hunk that starts inside blocks: static rows with the lines that open them, so
// that they are in view before any scrolling. Which lines is `hunkPins.ts`'s to say, and what a
// row shows `pinRow.ts`'s. This decides which files have room, and how much.
import type { DiffFile, DiffHunk, Side } from "@purr/api-types";

import { hunkPins, roomRows, type HunkPins, type HunkTables } from "./hunkPins.ts";
import { pinRowContent, type PinRowContent } from "./pinRow.ts";
import { ROW_HEIGHT } from "./sectionVirtualizer.ts";

/**
 * Which files of a document have room, by the blocks (`T`) it is made from; null for none. Blocks
 * that arrive once a file's rows are on screen must not move them, so a file's answer stays, however
 * often its rows remount, until `layout` changes.
 */
export interface RoomDecisions<T> {
  /** `ready`: what there is as the file's rows are first displayed, if all of it is in. */
  decide: (file: string, layout: string, ready: T | null) => T | null;
  /** What was decided, or undefined where nothing was yet. A render that may be dropped asks this. */
  answer: (file: string, layout: string) => T | null | undefined;
}

export const createRoomDecisions = <T>(): RoomDecisions<T> => {
  // One layout for all: a document's files all change it together.
  let current: string | null = null;
  const answers = new Map<string, T | null>();
  return {
    decide: (file, layout, ready) => {
      if (layout !== current) {
        current = layout;
        answers.clear();
      }
      const had = answers.get(file);
      if (had === undefined) answers.set(file, ready);
      return had === undefined ? ready : had;
    },
    answer: (file, layout) => (layout === current ? answers.get(file) : undefined),
  };
};

/** The file in `RoomDecisions`: its path and both blobs. */
export const roomFileKey = ({
  oldPath,
  path,
  oldBlob,
  newBlob,
}: Pick<DiffFile, "path" | "oldPath" | "oldBlob" | "newBlob">): string =>
  [oldPath, path, oldBlob, newBlob].join("\0");

/** Each hunk's room, from its pins: one in unified view, one for each side in split view. */
export const roomPx = (
  hunks: readonly (readonly HunkPins[])[],
  capacity: number,
): readonly number[] =>
  hunks.map(
    (sides) =>
      Math.min(capacity, Math.max(0, ...sides.map(({ hiddenCount }) => hiddenCount))) * ROW_HEIGHT,
  );

/** Whether a line above hunk `index` was added or deleted, going by the hunks before it. */
const tintOf = (
  hunks: readonly DiffHunk[],
  index: number,
  side: Side,
  line: number,
): PinRowContent["tint"] => {
  const isLeft = side === "LEFT";
  for (let at = index - 1; at >= 0; at--) {
    const { oldStart, newStart, lines } = hunks[at]!;
    const start = isLeft ? oldStart : newStart;
    if (start > line) continue;
    const row = lines.find((each) => (isLeft ? each.oldNumber : each.newNumber) === line);
    if (row) return row.type === "add" || row.type === "del" ? row.type : null;
    // A hunk without a line on this side starts at the line before it, which can be another's.
    if (start < line) return null;
  }
  return null;
};

/** A row of the room: its lines, one in unified view, up to one for each side in split view. */
export type RoomRow = readonly PinRowContent[];

export interface FileRoom {
  /** In px, for each hunk. */
  readonly heights: readonly number[];
  /** Worked out when a hunk is drawn, and kept: the same rows each time. */
  rowsOf: (hunk: number) => readonly RoomRow[];
}

export const createFileRoom = ({
  hunks,
  tables,
  lines,
  capacity,
  isSplit,
}: {
  hunks: readonly DiffHunk[];
  tables: HunkTables;
  /** Every line's HTML. Without it the rows have only their numbers. */
  lines: { readonly left: readonly string[] | null; readonly right: readonly string[] | null };
  capacity: number;
  isSplit: boolean;
}): FileRoom => {
  const sides = isSplit ? (["LEFT", "RIGHT"] as const) : [null];
  const pins = hunks.map((hunk) => sides.map((side) => hunkPins(hunk, tables, side)));
  const drawn = new Map<number, readonly RoomRow[]>();
  const contentsOf = (hunk: number): readonly RoomRow[] => {
    const rows: PinRowContent[][] = [];
    for (const side of pins[hunk]!) {
      for (const [slot, row] of roomRows(side, capacity).entries()) {
        const { side: of, block } = row.block;
        const isLeft = of === "LEFT";
        const { blocks } = (isLeft ? tables.left : tables.right)!;
        const tint = tintOf(hunks, hunk, of, blocks[block]!.start.line);
        const html = (isLeft ? lines.left : lines.right) ?? [];
        (rows[slot] ??= []).push(pinRowContent(row, blocks, html, tint));
      }
    }
    return rows;
  };
  return {
    heights: roomPx(pins, capacity),
    rowsOf: (hunk) => {
      let rows = drawn.get(hunk);
      if (!rows) {
        rows = contentsOf(hunk);
        drawn.set(hunk, rows);
      }
      return rows;
    },
  };
};
