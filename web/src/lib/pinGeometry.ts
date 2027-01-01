// Where a diff pane's rows are, for the opening lines pinned under a hunk's header: read once after
// the layout changed, and from then on worked out from `scrollTop` alone.
import type { RowTops } from "./hunkPins.ts";
import { firstEndingBelow } from "./panels.ts";
import { OVERSCAN_PX } from "./sectionVirtualizer.ts";

export interface StuckHunk {
  /** Its table's `data-path`. */
  path: string;
  /** Its index in the file's hunks. */
  hunk: number;
  /** How many hunks and rows the page has, to compare with a file's own. */
  hunkCount: number;
  rowCount: number;
  /** The first of its chunks: its header's, and its room's. */
  head: HTMLTableSectionElement;
  /** For `pinnedRows`: slot 0's top from the first row's top, at this scroll position. */
  offset: number;
  tops: RowTops;
  /** The overlay's top in the pane: under the file head, toolbar and hunk header. */
  top: number;
  tableWidth: number;
}

export interface PinGeometry {
  /**
   * The hunk whose header is stuck at `scrollTop`, or null. Reads no layout unless told to, or past
   * the rows it has read (see `measure`).
   */
  at(scrollTop: number): StuckHunk | null;
  /** The layout changed: read all of it again on the next call. */
  stale(): void;
  /** It may have changed: the same, but for the rows of chunks that look as they did. */
  recheck(): void;
  readonly paneHeight: number;
}

/** A hunk as it was read. Its places are `scrollTop`s. */
interface MeasuredHunk {
  stuck: Omit<StuckHunk, "offset">;
  sticksAt: number;
  /** Where nothing of it is left under the headers above. */
  goneAt: number;
  /** Where its first row's top is at `top`. */
  startsAt: number;
}

/**
 * To the browser's own layout unit. On a zoomed page rectangles are off by less than that, and a
 * row that is exactly at a slot has to compare equal to it.
 */
const snap = (px: number): number => Math.round(px * 64) / 64;

/** The first index below `count` that `isFrom` is true from, or `count`. */
const firstFrom = (count: number, isFrom: (index: number) => boolean): number => {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (isFrom(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
};

/** The index of the last of the ascending `values` that is at most `value`, or -1, as for NaN: an unstyled place. */
const lastAtMost = (values: readonly number[], value: number): number =>
  firstFrom(values.length, (at) => !(values[at]! <= value)) - 1;

/** The tops of all rows from those of some, `rows`, the first and the end among them. */
const spreadTops = (rows: readonly number[], tops: readonly number[]): RowTops => {
  /** The rows between two known ones are spread evenly. */
  const topOfRow = (row: number): number => {
    const at = lastAtMost(rows, row);
    const top = tops[at]!;
    if (rows[at] === row) return top;
    return snap(top + ((tops[at + 1]! - top) * (row - rows[at]!)) / (rows[at + 1]! - rows[at]!));
  };
  return {
    topOf: topOfRow,
    rowAt: (y) => {
      const at = lastAtMost(tops, y);
      const row = rows[at] ?? 0;
      const next = rows[at + 1] ?? row + 1;
      return row + firstFrom(next - row, (after) => topOfRow(row + after) > y) - 1;
    },
    end: tops.at(-1)!,
  };
};

const topOf = (element: Element): number => element.getBoundingClientRect().top;

/** A displayed row: not a header, room, a comment or a move marker. */
const isCodeRow = (row: Element): boolean =>
  row.querySelector(":scope > :is([data-code-cell], [data-blank-cell])") !== null;

/** A chunk's displayed rows as they were read, from its top. None in a placeholder. */
interface ChunkRows {
  /** What is different once they aren't there any more: its size, and its last cell's place. */
  look: readonly number[];
  tops: readonly number[];
}
type ReadRows = Map<HTMLTableSectionElement, ChunkRows>;

const readRows = (chunk: HTMLTableSectionElement, rect: DOMRect, before: ReadRows): ChunkRows => {
  const { rows } = chunk;
  // Other columns wrap other lines, which can leave the chunk as high as it was.
  const cell = rows[rows.length - 1]!.lastElementChild!.getBoundingClientRect();
  const look = [rows.length, rect.height, cell.left - rect.left, cell.width].map(snap);
  const same = before.get(chunk);
  if (same && look.every((value, at) => value === same.look[at])) return same;
  return { look, tops: [...rows].filter(isCodeRow).map((row) => topOf(row) - rect.top) };
};

/** Reads the hunks of `table` that reach between `from` and `to`, as all here in the viewport's px. */
const measureTable = (
  pane: HTMLElement,
  table: HTMLTableElement,
  from: number,
  to: number,
  before: ReadRows,
  read: ReadRows,
): MeasuredHunk[] => {
  const chunks = table.tBodies;
  const last = chunks[chunks.length - 1];
  if (last?.dataset.chunkHunk === undefined) return [];
  const hunkCount = Number(last.dataset.chunkHunk) + 1;
  const firstOf = (hunk: number): number =>
    firstFrom(chunks.length, (at) => Number(chunks[at]!.dataset.chunkHunk) >= hunk);

  const paneTop = topOf(pane);
  const tableRect = table.getBoundingClientRect();
  const near = Math.min(firstEndingBelow(chunks, from), chunks.length - 1);
  const hunks: MeasuredHunk[] = [];
  let hunk = Number(chunks[near]!.dataset.chunkHunk);
  let first = firstOf(hunk);
  // Where the stylesheet has its headers stick: under the file head and the toolbar, if any. Those
  // can't be measured, as a toolbar isn't stuck yet, or no longer, in a file that isn't at the top.
  const heads = Number.parseFloat(getComputedStyle(chunks[first]!.rows[0]!).top);
  /** The `scrollTop` that puts `y` right under them. */
  const scrollTo = (y: number): number => y - paneTop + pane.scrollTop - heads;
  while (hunk < hunkCount) {
    const head = chunks[first]!;
    const next = firstOf(hunk + 1);
    // A stuck header isn't at its own place, but its chunk is.
    const headTop = topOf(head);
    if (headTop >= to) break;
    const headHeight = head.firstElementChild!.getBoundingClientRect().height;
    const firstRow = [...head.rows].find(isCodeRow);
    const start = firstRow
      ? topOf(firstRow)
      : headTop + headHeight + Number(head.dataset.chunkRoom ?? 0);
    const end = next < chunks.length ? topOf(chunks[next]!) : tableRect.bottom;

    const rows = [0];
    const tops = [0];
    const add = (row: number, y: number): void => {
      if (row === rows.at(-1)) return;
      rows.push(row);
      tops.push(snap(y - start));
    };
    for (let at = Math.max(first, near); at < next; at++) {
      const chunk = chunks[at]!;
      const row = Number(chunk.dataset.chunkFrom);
      const rect = chunk.getBoundingClientRect();
      if (rect.top >= to) {
        add(row, rect.top);
        break;
      }
      const own = readRows(chunk, rect, before);
      read.set(chunk, own);
      if (own.tops.length === 0) add(row, rect.top);
      for (const [index, top] of own.tops.entries()) add(row + index, rect.top + top);
    }
    const { chunkFrom, chunkRows } = chunks[next - 1]!.dataset;
    const rowCount = Number(chunkFrom) + Number(chunkRows);
    add(rowCount, end);
    hunks.push({
      stuck: {
        path: table.dataset.path!,
        hunk,
        hunkCount,
        rowCount,
        head,
        top: heads + headHeight,
        tableWidth: tableRect.width,
        tops: spreadTops(rows, tops),
      },
      sticksAt: snap(scrollTo(headTop)),
      goneAt: snap(scrollTo(end)),
      startsAt: scrollTo(start) - headHeight,
    });
    hunk++;
    first = next;
  }
  return hunks;
};

export const createPinGeometry = (pane: HTMLElement): PinGeometry => {
  let paneHeight: number | null = null;
  let measured: { at: number; hunks: MeasuredHunk[]; sticksAt: number[] } | null = null;
  let rows: ReadRows = new Map();

  /**
   * One pass over what is within `OVERSCAN_PX` of the pane at `scrollTop`, as chunks are mounted no
   * further away. That is enough to scroll as far; past it `at` comes back here. To wait for
   * `stale` instead would leave rows in view without an answer, as nothing need mount on the way.
   */
  const measure = (scrollTop: number): NonNullable<typeof measured> => {
    paneHeight = pane.clientHeight;
    const top = topOf(pane) + scrollTop - pane.scrollTop;
    const from = top - OVERSCAN_PX;
    const to = top + paneHeight + OVERSCAN_PX;
    // Rendered Markdown has a table too, but its rows aren't the diff's.
    const tables = [
      ...pane.querySelectorAll<HTMLTableElement>("table[data-path]:not([data-md-rendered])"),
    ];
    const hunks: MeasuredHunk[] = [];
    const read: ReadRows = new Map();
    for (let at = firstEndingBelow(tables, from); at < tables.length; at++) {
      if (topOf(tables[at]!) >= to) break;
      hunks.push(...measureTable(pane, tables[at]!, from, to, rows, read));
    }
    rows = read;
    return { at: scrollTop, hunks, sticksAt: hunks.map(({ sticksAt }) => sticksAt) };
  };

  return {
    at: (scrollTop) => {
      if (!measured || Math.abs(scrollTop - measured.at) > OVERSCAN_PX)
        measured = measure(scrollTop);
      const place = snap(scrollTop);
      const found = measured.hunks[lastAtMost(measured.sticksAt, place)];
      if (!found || place >= found.goneAt) return null;
      return { ...found.stuck, offset: snap(scrollTop - found.startsAt) };
    },
    stale: () => {
      measured = null;
      paneHeight = null;
      rows = new Map();
    },
    recheck: () => {
      measured = null;
      paneHeight = null;
    },
    get paneHeight() {
      return (paneHeight ??= pane.clientHeight);
    },
  };
};
