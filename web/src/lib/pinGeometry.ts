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
  roomPx: number;
  /** The overlay's top in the pane: under the file head, toolbar and hunk header. */
  top: number;
  tableWidth: number;
}

export interface PinGeometry {
  /**
   * The hunk whose header is stuck at `scrollTop`, or null. Reads no layout unless marked stale, or
   * past the rows it has read (see `measure`).
   */
  at(scrollTop: number): StuckHunk | null;
  /** The layout changed: read again on the next call. */
  stale(): void;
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

/** The index of the last of the ascending `values` that is at most `value`, or -1. */
const lastAtMost = (values: readonly number[], value: number): number => {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle]! <= value) low = middle + 1;
    else high = middle;
  }
  return low - 1;
};

const topOf = (element: Element): number => element.getBoundingClientRect().top;

/** A mounted chunk's displayed rows: not its header, room, comments or move markers. */
const codeRows = (chunk: HTMLTableSectionElement): Element[] =>
  [...chunk.rows].filter((row) =>
    row.querySelector(":scope > :is([data-code-cell], [data-blank-cell])"),
  );

/** Reads the hunks of `table` that reach between `from` and `to`, as all here in the viewport's px. */
const measureTable = (
  pane: HTMLElement,
  table: HTMLTableElement,
  from: number,
  to: number,
): MeasuredHunk[] => {
  const paneTop = topOf(pane);
  const tableRect = table.getBoundingClientRect();
  const chunks = [...table.tBodies];
  const firsts = [...chunks.keys()].filter((at) =>
    chunks[at]!.firstElementChild?.hasAttribute("data-hunk-head"),
  );
  if (firsts.length === 0) return [];
  // Where the stylesheet has its headers stick: under the file head and the toolbar, if any. Those
  // can't be measured, as a toolbar isn't stuck yet, or no longer, in a file that isn't at the top.
  const heads = Number.parseFloat(getComputedStyle(chunks[firsts[0]!]!.rows[0]!).top);
  /** The `scrollTop` that puts `y` right under them. */
  const scrollTo = (y: number): number => y - paneTop + pane.scrollTop - heads;
  const near = firstEndingBelow(chunks, from);
  const hunks: MeasuredHunk[] = [];
  for (let hunk = Math.max(0, lastAtMost(firsts, near)); hunk < firsts.length; hunk++) {
    const first = firsts[hunk]!;
    const next = firsts[hunk + 1] ?? chunks.length;
    // A stuck header isn't at its own place, but its chunk is.
    const headTop = topOf(chunks[first]!);
    if (headTop >= to) break;
    const headHeight = chunks[first]!.firstElementChild!.getBoundingClientRect().height;
    const roomPx = Number(chunks[first]!.dataset.chunkRoom ?? 0);
    const [firstRow] = codeRows(chunks[first]!);
    const start = firstRow ? topOf(firstRow) : headTop + headHeight + roomPx;
    const end = chunks[next] ? topOf(chunks[next]) : tableRect.bottom;

    const tops = [0];
    /** `row` is at `y`. Those before it that weren't read are spread evenly. */
    const add = (row: number, y: number): void => {
      const known = tops.length - 1;
      const above = tops[known]!;
      for (let at = known + 1; at <= row; at++)
        tops.push(snap(above + ((y - start - above) * (at - known)) / (row - known)));
    };
    let row = 0;
    let isPast = false;
    for (let at = first; at < next; at++) {
      const chunk = chunks[at]!;
      if (at >= near && !isPast) {
        const top = topOf(chunk);
        isPast = top >= to;
        const rows = isPast ? [] : codeRows(chunk);
        if (rows.length === 0) add(row, top);
        for (const [index, each] of rows.entries()) add(row + index, topOf(each));
      }
      row += Number(chunk.dataset.chunkRows);
    }
    add(row, end);
    hunks.push({
      stuck: {
        path: table.dataset.path!,
        hunk,
        hunkCount: firsts.length,
        rowCount: row,
        head: chunks[first]!,
        roomPx,
        top: heads + headHeight,
        tableWidth: tableRect.width,
        tops: { topOf: (at) => tops[at]!, rowAt: (y) => lastAtMost(tops, y), end: tops[row]! },
      },
      sticksAt: snap(scrollTo(headTop)),
      goneAt: snap(scrollTo(end)),
      startsAt: scrollTo(start) - headHeight,
    });
  }
  return hunks;
};

export const createPinGeometry = (pane: HTMLElement): PinGeometry => {
  let paneHeight: number | null = null;
  let measured: { at: number; hunks: MeasuredHunk[]; sticksAt: number[] } | null = null;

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
    for (let at = firstEndingBelow(tables, from); at < tables.length; at++) {
      if (topOf(tables[at]!) >= to) break;
      hunks.push(...measureTable(pane, tables[at]!, from, to));
    }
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
    },
    get paneHeight() {
      return (paneHeight ??= pane.clientHeight);
    },
  };
};
