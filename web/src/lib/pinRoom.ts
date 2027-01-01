// The room above a hunk that starts inside blocks: static rows with the lines that open them, so
// that they are in view before any scrolling. Which lines is `hunkPins.ts`'s to say, and what a
// row shows `pinRow.ts`'s. This decides which hunks have room, and how much.
import type { DiffFile, DiffHunk, Side } from "@purr/api-types";

import { hunkPins, roomRows, type HunkPins, type HunkTables, type PinnedRow } from "./hunkPins.ts";
import { pinRowContent, type PinColumns, type PinRowContent } from "./pinRow.ts";
import { ROW_HEIGHT } from "./sectionVirtualizer.ts";
import type { OpenerPiece } from "./threadPlacement.ts";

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
}: Partial<Pick<DiffFile, "path" | "oldPath" | "oldBlob" | "newBlob">>): string =>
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

/** Whether a line is shown as added or deleted, in whichever hunk has it. */
const tintOf = (hunks: readonly DiffHunk[], side: Side, line: number): PinRowContent["tint"] => {
  const isLeft = side === "LEFT";
  for (let at = hunks.length - 1; at >= 0; at--) {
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

/** Every line's HTML. Without it the rows have only their numbers. */
export interface SideLines {
  readonly left: readonly string[] | null;
  readonly right: readonly string[] | null;
}

/** What the file's pinned lines show, in the room and while scrolling: the same object each time. */
export const pinContents = (
  hunks: readonly DiffHunk[],
  tables: HunkTables,
  lines: SideLines,
  failed: readonly OpenerPiece[],
): ((row: PinnedRow) => PinRowContent) => {
  const made = new Map<string, PinRowContent>();
  return (row) => {
    const { side, block } = row.block;
    const key = `${side}:${block}:${row.omittedBefore}`;
    let content = made.get(key);
    if (!content) {
      const isLeft = side === "LEFT";
      const { blocks } = (isLeft ? tables.left : tables.right)!;
      const tint = tintOf(hunks, side, blocks[block]!.start.line);
      const { line } = blocks[block]!.start;
      content = {
        ...pinRowContent(row, blocks, (isLeft ? lines.left : lines.right) ?? [], tint),
        failed: failed.some((piece) => piece.side === side && piece.line === line),
      };
      made.set(key, content);
    }
    return content;
  };
};

/** What is pinned in one hunk, for the rows that follow scrolling. */
export interface PinnedHunk {
  /** How many hunks its file has. */
  hunkCount: number;
  /** In unified view `right` has the pins of both sides' blocks. */
  left: HunkPins | null;
  right: HunkPins | null;
  content: (row: PinnedRow) => PinRowContent;
  /** In px, the height of the room above it. */
  room: number;
  columns: PinColumns;
}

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
  failed = [],
}: {
  hunks: readonly DiffHunk[];
  tables: HunkTables;
  lines: SideLines;
  capacity: number;
  /** See `GivenRoom`. */
  after?: number;
  isSplit: boolean;
  /** The openers that couldn't be shown. */
  failed?: readonly OpenerPiece[];
}): FileRoom => {
  const sides = isSplit ? (["LEFT", "RIGHT"] as const) : [null];
  const pins = hunks.map((hunk) =>
    hunkStart(hunk) > after ? sides.map((side) => hunkPins(hunk, tables, side)) : [],
  );
  const contentOf = pinContents(hunks, tables, lines, failed);
  const drawn = new Map<number, readonly RoomRow[]>();
  const contentsOf = (hunk: number): readonly RoomRow[] => {
    const rows: PinRowContent[][] = [];
    for (const side of pins[hunk]!) {
      for (const [slot, row] of roomRows(side, capacity).entries()) {
        (rows[slot] ??= []).push(contentOf(row));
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
