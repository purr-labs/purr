// Which opening lines stay pinned under a hunk's header, so that a reader in the middle of a long
// function still sees what the code is inside of. The one answer to it: for the rows drawn while
// scrolling, the room above a hunk, and where a jump lands. It depends on the scroll position alone.
import type { DiffHunk, DiffLine, Side } from "@purr/api-types";

import type { BlockTable } from "./blockTable.ts";
import { splitPairs } from "./diff.ts";
import { ROW_HEIGHT } from "./sectionVirtualizer.ts";

export const MAX_PINS = 5;
export const MAX_PINS_SHORT = 2;
/** A pane less tall than this has room for `MAX_PINS_SHORT`. */
export const SHORT_PANE_PX = 400;

/**
 * How many rows without a line on a block's side can come before its next sibling with its slot
 * kept: enough for an edited opener. Over a long deleted run its row would say something untrue.
 */
const MAX_PARTING_ROWS = 3;

/** The browser scrolls to whole pixels: a row put at a slot can be this much past it. */
const AT_PX = 0.5;

export const pinCapacity = (paneHeight: number): 2 | 5 =>
  paneHeight < SHORT_PANE_PX ? MAX_PINS_SHORT : MAX_PINS;

/** A block some of a hunk's rows are in. Rows are the displayed ones: a line, or a pair in split. */
export interface HunkBlock {
  readonly side: Side;
  /** Index in that side's `BlockTable`. */
  readonly block: number;
  /** How many blocks that can be pinned are around it. */
  readonly depth: number;
  /** Null when it opens before the hunk's first row. */
  readonly openRow: number | null;
  /**
   * The row its slot is given up at: its closer's, or its last one shown when that is folded away.
   * When its next sibling opens right after, it is that one's row, so the slot is handed over.
   * The row count when it closes below the hunk.
   */
  readonly closeRow: number;
  readonly named: boolean;
}

export interface HunkPins {
  readonly rowCount: number;
  /**
   * The blocks around displayed row `row`, outermost first. The last can have closed above it: one
   * that keeps its slot until the next block takes it (`closeRow`).
   */
  pathAtRow(row: number): readonly HunkBlock[];
  /** Openers above the first row, before the limit. */
  readonly hidden: readonly HunkBlock[];
  /** How many `hidden` has. Cheap, for the hunks that aren't drawn: the paths wait until asked for. */
  readonly hiddenCount: number;
}

export interface HunkTables {
  left: BlockTable | null;
  right: BlockTable | null;
}

/** Tops in px from the first row's top. */
export interface RowTops {
  /** `topOf(rowCount)` is `end`. */
  topOf(row: number): number;
  /** The row at `y`, which is at least 0 and less than `end`. */
  rowAt(y: number): number;
  /** The next hunk header's top; for a file's last hunk, its table's bottom. */
  readonly end: number;
}

export interface PinnedRow {
  block: HunkBlock;
  /** Levels between the row above and this one were left out. */
  omittedBefore: boolean;
}

export interface PinChoice {
  rows: readonly PinnedRow[];
  /** How far the last row is pushed up by the opener or its own closer under it, 0 to 20 px. */
  push: number;
}

export const NO_PINS: PinChoice = { rows: [], push: 0 };

/** While the paths are built a block's `closeRow` can still change: every path has the same object. */
type BuiltBlock = { -readonly [Key in keyof HunkBlock]: HunkBlock[Key] };
type Path = readonly BuiltBlock[];
const NO_PATH: Path = [];

/**
 * The path at each row, from the lines one side has there. `start` is the hunk's start on that
 * side, which for a side without lines is the line before it.
 */
const sidePaths = (
  side: Side,
  table: BlockTable,
  numbers: readonly (number | null)[],
  start: number,
): Path[] => {
  const rows: number[] = [];
  const lines: number[] = [];
  for (const [row, line] of numbers.entries()) {
    if (line === null) continue;
    rows.push(row);
    lines.push(line);
  }
  const first = lines[0] ?? start + 1;
  const last = lines.at(-1) ?? start;

  /** How many of the side's lines come before `line`. Folded lines are missing among them. */
  const linesBefore = (line: number): number => {
    let low = 0;
    let high = lines.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (lines[middle]! < line) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const openRowOf = (index: number): number | null => {
    const { line } = table.blocks[index]!.start;
    return line < first ? null : rows[linesBefore(line)]!;
  };
  const closeRowOf = (index: number): number => {
    const { close } = table.blocks[index]!;
    return close > last ? numbers.length : (rows[linesBefore(close + 1) - 1] ?? -1);
  };

  /** Each block's path, itself last. */
  const paths = new Map<number, Path>();
  const pathOf = (indexes: readonly number[], length: number): Path => {
    if (length === 0) return NO_PATH;
    const block = indexes[length - 1]!;
    let path = paths.get(block);
    if (!path) {
      path = [
        ...pathOf(indexes, length - 1),
        {
          side,
          block,
          depth: length - 1,
          openRow: openRowOf(block),
          closeRow: closeRowOf(block),
          named: table.blocks[block]!.named === true,
        },
      ];
      paths.set(block, path);
    }
    return path;
  };

  let line = first - 1;
  return numbers.map((number, row) => {
    line = number ?? line;
    const indexes = table.pinPathAt(line);
    let { length } = indexes;
    // A row without a line comes after the side's line above it, and so after what closed there.
    if (number === null) while (length > 0 && closeRowOf(indexes[length - 1]!) < row) length--;
    return pathOf(indexes, length);
  });
};

/**
 * Adds the fully deleted blocks to unified view's paths. Any other old block has code in it that
 * stayed, which a removed `if` must not seem to guard.
 */
const addDeleted = (paths: Path[], { lines }: DiffHunk, table: BlockTable): void => {
  for (let from = 0, to = 0; from < lines.length; from = to) {
    to = from + 1;
    if (lines[from]!.type !== "del") continue;
    while (lines[to]?.type === "del") to++;
    // Deleted lines are all shown, so the old lines of these rows follow each other.
    const first = lines[from]!.oldNumber!;
    const last = lines[to - 1]!.oldNumber!;
    const deletedAt = (line: number): number[] =>
      table.pinPathAt(line).filter((index) => {
        const { start, close } = table.blocks[index]!;
        return start.line >= first && close <= last;
      });
    const around = paths[from]!;
    const blocks = new Map<number, BuiltBlock>();
    const blockOf = (block: number, depth: number): BuiltBlock => {
      let made = blocks.get(block);
      if (!made) {
        const { start, close, named } = table.blocks[block]!;
        const openRow = from + start.line - first;
        const closeRow = from + close - first;
        made = { side: "LEFT", block, depth, openRow, closeRow, named: named === true };
        blocks.set(block, made);
      }
      return made;
    };
    const pathOf = (indexes: readonly number[]): Path =>
      indexes.length === 0
        ? around
        : [...around, ...indexes.map((block, at) => blockOf(block, around.length + at))];
    // The table has one array for all the lines of a stretch, which can be thousands of rows long.
    let stretch: readonly number[] | null = null;
    let path = around;
    for (let row = from; row < to; row++) {
      const line = first + row - from;
      const pinned = table.pinPathAt(line);
      if (pinned !== stretch) {
        stretch = pinned;
        path = pathOf(deletedAt(line));
        // The line can close a deleted block and open one that isn't, which leaves the first there.
        if (path === around) {
          const closing = deletedAt(line - 1).filter((index) => table.blocks[index]!.close >= line);
          if (closing.length > 0) {
            paths[row] = pathOf(closing);
            continue;
          }
        }
      }
      paths[row] = path;
    }
  }
};

/**
 * Lets a block keep its slot until the next one in the same parent takes it, when that opens on
 * the row after its closer: `case` after `case`. Otherwise the levels left out would come back for
 * one row. Up to `MAX_PARTING_ROWS` rows where the block's side has no line don't part the two.
 */
const joinSiblings = (paths: Path[], isBlank: (row: number, side: Side) => boolean): void => {
  for (const [row, path] of paths.entries()) {
    const opening = path.at(-1);
    if (opening?.openRow !== row) continue;
    const { depth } = opening;
    // The nearest row above with a block at this depth is the one that block closed on, or where
    // another opened in its place.
    let closer = row - 1;
    const furthest = Math.max(0, closer - MAX_PARTING_ROWS);
    while (closer > furthest && !paths[closer]![depth]) closer--;
    const above = paths[closer];
    const closing = above?.[depth];
    if (!above || !closing || above[depth - 1] !== path[depth - 1]) continue;
    let between = closer + 1;
    while (between < row && isBlank(between, closing.side)) between++;
    if (between < row) continue;
    closing.closeRow = row;
    paths.fill(above.slice(0, depth + 1), closer + 1, row);
  }
};

const buildPaths = (
  hunk: DiffHunk,
  { left, right }: HunkTables,
  side: Side | null,
): readonly Path[] => {
  const { lines, oldStart, newStart } = hunk;
  let paths: Path[];
  if (side === null) {
    const numbers = lines.map((line) => line.newNumber);
    paths = right ? sidePaths("RIGHT", right, numbers, newStart) : lines.map(() => NO_PATH);
    if (left) addDeleted(paths, hunk, left);
    joinSiblings(
      paths,
      (row, of) => lines[row]![of === "LEFT" ? "oldNumber" : "newNumber"] === null,
    );
  } else {
    const pairs = splitPairs(lines);
    const table = side === "LEFT" ? left : right;
    const numbers = pairs.map((pair) =>
      side === "LEFT" ? (pair.left?.oldNumber ?? null) : (pair.right?.newNumber ?? null),
    );
    paths = table
      ? sidePaths(side, table, numbers, side === "LEFT" ? oldStart : newStart)
      : pairs.map(() => NO_PATH);
    joinSiblings(paths, (row) => numbers[row] === null);
  }
  return paths;
};

/** `hidden`'s length from the first row alone. In unified view a deleted block is never above it. */
const countHidden = (
  { lines, oldStart, newStart }: DiffHunk,
  { left, right }: HunkTables,
  side: Side | null,
): number => {
  const isLeft = side === "LEFT";
  const table = isLeft ? left : right;
  const top = lines[0];
  if (!table || !top) return 0;
  const numberOf = (line: DiffLine | null | undefined): number | null =>
    (isLeft ? line?.oldNumber : line?.newNumber) ?? null;
  let onTop = numberOf(top);
  if (onTop === null && side !== null) {
    const pair = splitPairs(lines)[0];
    onTop = numberOf(isLeft ? pair?.left : pair?.right);
  }
  const first =
    onTop ??
    numberOf(lines.find((line) => numberOf(line) !== null)) ??
    (isLeft ? oldStart : newStart) + 1;
  return table.pinPathAt(onTop ?? first - 1).filter((index) => {
    const { start, close } = table.blocks[index]!;
    return start.line < first && close >= first;
  }).length;
};

const build = (hunk: DiffHunk, tables: HunkTables, side: Side | null): HunkPins => {
  let paths: readonly Path[] | null = null;
  let hidden: Path | null = null;
  const allPaths = (): readonly Path[] => (paths ??= buildPaths(hunk, tables, side));
  return {
    hiddenCount: countHidden(hunk, tables, side),
    get rowCount() {
      return allPaths().length;
    },
    pathAtRow: (row) => allPaths()[row] ?? NO_PATH,
    get hidden() {
      return (hidden ??= (allPaths()[0] ?? NO_PATH).filter(({ openRow }) => openRow === null));
    },
  };
};

interface Built extends HunkTables {
  /** Merging hunks pushes rows onto one, which makes its answer stale. */
  length: number;
  pins: HunkPins;
}

const built = new WeakMap<DiffHunk, Map<Side | null, Built>>();

/** `side` null: unified view (new side, plus fully deleted blocks). */
export const hunkPins = (hunk: DiffHunk, tables: HunkTables, side: Side | null): HunkPins => {
  let views = built.get(hunk);
  if (!views) {
    views = new Map();
    built.set(hunk, views);
  }
  const { left, right } = tables;
  const { length } = hunk.lines;
  const had = views.get(side);
  if (had?.left === left && had.right === right && had.length === length) return had.pins;
  const pins = build(hunk, tables, side);
  views.set(side, { left, right, length, pins });
  return pins;
};

/** The first `count` blocks of `path`, cut to `capacity`: the innermost, and the named function. */
const cutTo = (path: Path, count: number, capacity: number): PinnedRow[] => {
  const from = Math.max(0, count - capacity);
  let first = from;
  if (from > 0 && capacity > 1) {
    const named = path.findLastIndex((block, at) => at < count && block.named);
    if (named >= 0 && named < from) first = named;
  }
  const rows: PinnedRow[] = [{ block: path[first]!, omittedBefore: first > 0 }];
  for (let at = from + 1; at < count; at++)
    rows.push({ block: path[at]!, omittedBefore: at === from + 1 && first < from });
  return rows;
};

/**
 * `offset`: slot 0's top, from the first row's top; negative while room is still showing.
 * `late`: the hunk has less room than it needs, so only `offset` px of scrolled-away code may be covered.
 */
export const pinnedRows = (
  pins: HunkPins,
  tops: RowTops,
  offset: number,
  capacity: number,
  late: boolean,
): PinChoice => {
  const { rowCount } = pins;
  const { end } = tops;
  const most = late ? Math.min(capacity, Math.floor(offset / ROW_HEIGHT)) : capacity;
  if (most <= 0 || rowCount === 0) return NO_PINS;

  /** The last row that starts above `y`, or -1. Not one that is painted at it: see `AT_PX`. */
  const rowAbove = (y: number): number => {
    const above = y - AT_PX;
    if (above <= 0) return -1;
    if (above >= end) return rowCount - 1;
    const row = tops.rowAt(above);
    return tops.topOf(row) === above ? row - 1 : row;
  };

  // A block is pinned from when the top of its slot is past its opener's top until it is past its
  // closer's. Right at its opener, that row is there itself, with its buttons. An outer block opens
  // a row or more above and has the slot above, so it is pinned too: the deepest slot with a block
  // of its own gives them all.
  let path = NO_PATH;
  let count = 0;
  for (let slot = most - 1; slot >= 0; slot--) {
    // Past the end are the blocks that close below the hunk: there only its end hides rows.
    const row = rowAbove(offset + slot * ROW_HEIGHT);
    path = row < 0 ? pins.hidden : pins.pathAtRow(row);
    count = path.length;
    while (count > slot && path[count - 1]!.closeRow <= row) count--;
    if (count > slot) {
      // The last slot is every deeper block's too.
      if (slot < most - 1) count = slot + 1;
      break;
    }
    count = 0;
  }
  if (count === 0) return NO_PINS;

  const rows = cutTo(path, count, most);
  const fitting = Math.floor((end - offset) / ROW_HEIGHT);
  if (fitting <= 0) return NO_PINS;
  if (rows.length > fitting) rows.length = fitting;

  const bottom = offset + rows.length * ROW_HEIGHT;
  const { closeRow } = rows.at(-1)!.block;
  const closerTop = tops.topOf(closeRow);
  const next = rowAbove(bottom);
  const under = next < 0 ? undefined : pins.pathAtRow(next).at(-1);
  // One that isn't pinned yet: its row isn't past its own slot.
  const isArriving =
    under?.openRow === next &&
    tops.topOf(next) >= offset + Math.min(under.depth, most - 1) * ROW_HEIGHT - AT_PX;
  // Its closer pushes the last row out too, or that would be covered and then uncovered. Not when
  // enough blocks stay open after it: one that was left out then takes the row's place.
  const isClosing = closerTop < bottom && (count <= most || path[most - 1]!.closeRow <= closeRow);
  const push = isArriving ? bottom - tops.topOf(next) : isClosing ? bottom - closerTop : 0;
  // All the way out: what pushes it is there itself.
  if (push < ROW_HEIGHT) return { rows, push };
  rows.pop();
  return rows.length > 0 ? { rows, push: 0 } : NO_PINS;
};

/** The static rows above the hunk: `hidden`, cut to `capacity` as the pinned rows are. */
export const roomRows = (pins: HunkPins, capacity: number): readonly PinnedRow[] =>
  pins.hiddenCount === 0 || capacity <= 0
    ? NO_PINS.rows
    : cutTo(pins.hidden, pins.hidden.length, capacity);

/**
 * Where to put `row`'s top, in px down from slot 0: the smallest value >= `wanted` at which no
 * pinned row covers it. What is pinned changes with the place, so it tries one pixel after the
 * other: whole ones, as the slots are at those. For layout changes and jumps, not for every frame.
 *
 * A row they cover only the top of counts as covered. Right for a jump, and for a row that was seen
 * whole; one the reader had scrolled half under them is to stay there.
 */
export const leastUncovered = (
  pins: HunkPins,
  tops: RowTops,
  row: number,
  wanted: number,
  capacity: number,
  late: boolean,
  /** Px down from the row's top, for something in it: a comment on its line. */
  below = 0,
): number => {
  const top = tops.topOf(row) + below;
  const height = tops.topOf(row + 1) - top;
  const isCovered = (at: number): boolean => {
    if (at + height <= 0) return false;
    const { rows, push } = pinnedRows(pins, tops, top - at, capacity, late);
    return at < rows.length * ROW_HEIGHT - push;
  };
  let at = wanted;
  while (isCovered(at)) at = Math.floor(at) + 1;
  return at;
};
