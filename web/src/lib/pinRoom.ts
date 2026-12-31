// The room above a hunk that starts inside blocks: static rows with the lines that open them, so
// that they are in view before any scrolling. Which lines is `hunkPins.ts`'s to say, and what a
// row shows `pinRow.ts`'s. This decides which hunks have room, and how much.
import type { DiffFile, DiffHunk, Side } from "@purr/api-types";

import { hunkPins, roomRows, type HunkPins, type HunkTables } from "./hunkPins.ts";
import { pinRowContent, type PinRowContent } from "./pinRow.ts";
import { ROW_HEIGHT } from "./sectionVirtualizer.ts";

/** The hunks of a file that have room: those that start after `after`, going by `hunkStart`. */
export interface GivenRoom<T> {
  /** What the room is made from. */
  blocks: T;
  /**
   * A place in the file and no hunk's index, as revealed lines join hunks: one that joins a hunk
   * without room starts where that one did, so it has none.
   */
  after: number;
}
export const EVERY_HUNK = -1;
export const NO_HUNK = Infinity;

/** Where a hunk starts. Each hunk of a file starts later than the one before it, on a side at least. */
export const hunkStart = ({ oldStart, newStart }: DiffHunk): number => oldStart + newStart;

/**
 * Which files of a document have room. Blocks that arrive once a file's rows are on screen must not
 * move what the reader sees, so each file is decided once, as it is first displayed or, without its
 * blocks then, when they are in. That stays, however often its rows remount, until `layout` changes.
 */
export interface RoomDecisions<T> {
  /** `ready`: the room that is there as the file's rows are first displayed; null while there is none. */
  decide: (file: string, layout: string, ready: GivenRoom<T> | null) => void;
  /**
   * What was decided: null for a file displayed without its blocks, undefined for one that wasn't
   * displayed yet. A render that may be dropped asks this.
   */
  answer: (file: string, layout: string) => GivenRoom<T> | null | undefined;
  /** The blocks of files displayed without them are in. */
  settle: (layout: string, late: ReadonlyMap<string, GivenRoom<T>>) => void;
  /** Told of `settle` alone: what `decide` decides is what its caller already shows. */
  subscribe: (listener: () => void) => () => void;
  /** How often `settle` decided for the file, or for any. */
  settledCount: (file?: string) => number;
}

export const createRoomDecisions = <T>(): RoomDecisions<T> => {
  // One layout for all: a document's files all change it together.
  let current: string | null = null;
  const answers = new Map<string, GivenRoom<T> | null>();
  const listeners = new Set<() => void>();
  const counts = new Map<string, number>();
  let total = 0;
  return {
    decide: (file, layout, ready) => {
      if (layout !== current) {
        current = layout;
        answers.clear();
      }
      if (!answers.has(file)) answers.set(file, ready);
    },
    answer: (file, layout) => (layout === current ? answers.get(file) : undefined),
    settle: (layout, late) => {
      if (layout !== current) return;
      let changed = false;
      for (const [file, room] of late) {
        if (answers.get(file) !== null) continue;
        answers.set(file, room);
        counts.set(file, (counts.get(file) ?? 0) + 1);
        changed = true;
      }
      if (!changed) return;
      total += 1;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    settledCount: (file) => (file === undefined ? total : (counts.get(file) ?? 0)),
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
  /** In px, for each hunk; 0 for one without room. */
  readonly heights: readonly number[];
  /** Worked out when a hunk is drawn, and kept: the same rows each time. */
  rowsOf: (hunk: number) => readonly RoomRow[];
}

export const createFileRoom = ({
  hunks,
  tables,
  lines,
  capacity,
  after = EVERY_HUNK,
  isSplit,
}: {
  hunks: readonly DiffHunk[];
  tables: HunkTables;
  /** Every line's HTML. Without it the rows have only their numbers. */
  lines: { readonly left: readonly string[] | null; readonly right: readonly string[] | null };
  capacity: number;
  /** See `GivenRoom`. */
  after?: number;
  isSplit: boolean;
}): FileRoom => {
  const sides = isSplit ? (["LEFT", "RIGHT"] as const) : [null];
  const pins = hunks.map((hunk) =>
    hunkStart(hunk) > after ? sides.map((side) => hunkPins(hunk, tables, side)) : [],
  );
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
