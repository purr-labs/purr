// The scope line: a thin line down the block of the line pointed at or focused, and its two
// brackets marked. Drawn on the mounted rows with one attribute and one CSS variable a cell
// (diff-canvas.css) and, for the brackets, ranges in the CSS Custom Highlight API, so neither
// layout nor the text (what is copied, read out or searched) changes. Never React state: it
// follows the pointer, and rows are recycled under it.
import type { BlockMark, CodeBlock, Side } from "@purr/api-types";

import type { BlockTable } from "./blockTable.ts";
import { cssEscape } from "./cssEscape.ts";
import { parseRangeAttr } from "./panels.ts";
import { collectCodeTextNodes } from "./selectionOccurrences.ts";
import { indentColumns } from "./wrapEstimate.ts";

export interface ScopeSpot {
  path: string;
  side: Side;
  line: number;
}

export interface ScopeLineController {
  pointAt(spot: ScopeSpot | null): void;
  focusOn(spot: ScopeSpot | null): void;
  scrollStarted(): void;
  /** `under`: what the pointer is over now. */
  scrollSettled(under: ScopeSpot | null): void;
  /** Rows were mounted or their HTML was replaced: paint the current block on them. */
  repaint(): void;
  dispose(): void;
}

const ATTRIBUTE = "data-scope-line";
const COLUMN = "--scope-col";
/** Named in diff-canvas.css too. */
const HIGHLIGHT = "purr-scope";

const ROW_KEY = { LEFT: "data-left-key", RIGHT: "data-right-key" } as const;
const CHUNK_RANGE = { LEFT: "data-left-range", RIGHT: "data-right-range" } as const;

/** The row's line on `side`, or null where that side has none. */
const lineOf = (row: Element, side: Side): number | null => {
  const key = row.getAttribute(ROW_KEY[side]);
  return key === null ? null : Number(key.slice(side.length + 1));
};

/** The row's cell with `side`'s code: a unified row has one for both. */
const codeCellOn = (row: Element, side: Side): HTMLElement | null => {
  for (const cell of row.children) {
    if (
      cell instanceof HTMLElement &&
      cell.hasAttribute("data-code-cell") &&
      (cell.dataset.side ?? side) === side
    )
      return cell;
  }
  return null;
};

const isSplitRow = (row: Element): boolean =>
  row.querySelector(":scope > [data-code-cell][data-side]") !== null;

/** The line an element of the diff is on, or null when it is on none. */
export const spotAt = (element: Element): ScopeSpot | null => {
  const row = element.closest("tr[data-left-key], tr[data-right-key]");
  const path = row?.closest<HTMLElement>("table[data-path]")?.dataset.path;
  if (!row || path === undefined) return null;
  const side = isSplitRow(row)
    ? element.closest<HTMLElement>("td[data-side]")?.dataset.side
    : row.hasAttribute(ROW_KEY.RIGHT)
      ? "RIGHT"
      : "LEFT";
  if (side !== "LEFT" && side !== "RIGHT") return null;
  const line = lineOf(row, side);
  return line === null ? null : { path, side, line };
};

/**
 * The mounted code cells of the block, with their lines on its side. A unified row that has no line
 * there (a deleted one, for the new side) is in the block when the lines before and after it are.
 */
const cellsOf = (
  table: HTMLTableElement,
  side: Side,
  { start, close }: CodeBlock,
): { cell: HTMLElement; line: number | null }[] => {
  const cells: { cell: HTMLElement; line: number | null }[] = [];
  const goesOnPast = (line: number): boolean => line >= start.line && line < close;
  /** The side's last line so far in this hunk, and the cells waiting for its first. */
  let before: number | null = null;
  let waiting: HTMLElement[] = [];
  const reached = (line: number): void => {
    if (goesOnPast(line - 1)) for (const cell of waiting) cells.push({ cell, line: null });
    waiting = [];
  };
  for (const body of table.tBodies) {
    if (body.rows[0]?.hasAttribute("data-hunk-head")) {
      before = null;
      waiting = [];
    }
    const range = parseRangeAttr(body, CHUNK_RANGE[side]);
    if (range && range[0] > close) {
      reached(range[0]);
      break;
    }
    if (!range || range[1] >= start.line) {
      for (const row of body.rows) {
        const line = lineOf(row, side);
        const cell = codeCellOn(row, side);
        if (!cell) continue;
        if (line === null) {
          if (before === null) waiting.push(cell);
          else if (goesOnPast(before)) cells.push({ cell, line });
          continue;
        }
        reached(line);
        before = line;
        if (line >= start.line && line <= close) cells.push({ cell, line });
      }
    }
    // Said by the chunk itself, as its rows may not be mounted.
    if (range) {
      reached(range[0]);
      before = range[1];
    }
  }
  return cells;
};

/** Whether a find match or a matching word covers the text: they show over the scope line. */
const isMatched = (text: Text, cell: Element): boolean => {
  for (let el = text.parentElement; el && el !== cell; el = el.parentElement) {
    if (el.tagName === "MARK" && !el.classList.contains("intraline")) return true;
  }
  return false;
};

/** The mark's text in the cell, if the cell shows `text`, the line the mark was found in. */
const rangeOf = (
  cell: Element,
  { column, length }: BlockMark,
  text: string,
): StaticRange | null => {
  const { textNodes, nodeStarts, fullText } = collectCodeTextNodes(cell);
  // A row of the other side can show other text (a re-indented line).
  if (!fullText.startsWith(text)) return null;
  const end = column + length;
  let first: { node: Text; offset: number } | null = null;
  for (const [index, node] of textNodes.entries()) {
    const from = nodeStarts[index]!;
    if (from + node.data.length <= column) continue;
    if (isMatched(node, cell)) return null;
    first ??= { node, offset: column - from };
    if (from + node.data.length >= end) {
      return new StaticRange({
        startContainer: first.node,
        startOffset: first.offset,
        endContainer: node,
        endOffset: end - from,
      });
    }
  }
  return null;
};

/** The highlight every pane adds its brackets to, or null where the browser has none. */
const bracketHighlight = (): Highlight | null => {
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return null;
  let highlight = CSS.highlights.get(HIGHLIGHT);
  if (!highlight) {
    highlight = new Highlight();
    CSS.highlights.set(HIGHLIGHT, highlight);
  }
  return highlight;
};

interface Shown {
  path: string;
  side: Side;
  block: CodeBlock;
}

/**
 * `root` is one diff pane. `textOf` gives a line of a file's side, in the diff or not: an opening
 * line outside the hunk still says where the line stands.
 */
export const createScopeLine = (
  root: HTMLElement,
  tableOf: (path: string, side: Side) => BlockTable | null,
  textOf: (path: string, side: Side, line: number) => string | null,
): ScopeLineController => {
  let pointer: ScopeSpot | null = null;
  let focus: ScopeSpot | null = null;
  let last: "pointer" | "focus" = "pointer";
  let scrolling = false;
  let shown: Shown | null = null;
  let painted = new Map<HTMLElement, string>();
  let ranges: StaticRange[] = [];

  const fileTable = (path: string): HTMLTableElement | null =>
    root.querySelector<HTMLTableElement>(`table[data-path="${cssEscape(path)}"]`);

  /** In unified a line on both sides is the new side's, though it was focused in split. */
  const asShown = (spot: ScopeSpot): ScopeSpot => {
    if (spot.side === "RIGHT") return spot;
    const row = fileTable(spot.path)?.querySelector(
      `tr[data-left-key="LEFT:${spot.line}"][data-right-key]`,
    );
    const line = row && !isSplitRow(row) ? lineOf(row, "RIGHT") : null;
    return line === null ? spot : { ...spot, side: "RIGHT", line };
  };

  const find = (): Shown | null => {
    const spot = last === "pointer" ? (pointer ?? focus) : (focus ?? pointer);
    if (!spot) return null;
    const { path, side, line } = asShown(spot);
    const table = tableOf(path, side);
    const index = table?.scopeAt(line) ?? null;
    const block = index === null ? undefined : table?.blocks[index];
    return block ? { path, side, block } : null;
  };

  const markBrackets = (next: StaticRange[]): void => {
    if (ranges.length === 0 && next.length === 0) return;
    const highlight = bracketHighlight();
    for (const range of ranges) highlight?.delete(range);
    for (const range of next) highlight?.add(range);
    ranges = next;
  };

  const paint = (): void => {
    const next = new Map<HTMLElement, string>();
    const brackets: StaticRange[] = [];
    const opener = shown && textOf(shown.path, shown.side, shown.block.start.line);
    const table = shown && fileTable(shown.path);
    if (shown && table && opener !== null) {
      const { path, side, block } = shown;
      const cells = cellsOf(table, side, block);
      // Unified code comes after a one-column +/- marker, which a leading tab's stop counts too.
      const unified = cells[0] !== undefined && cells[0].cell.dataset.side === undefined;
      const column = String(indentColumns(unified ? ` ${opener}` : opener));
      for (const { cell, line } of cells) {
        next.set(cell, column);
        for (const mark of block.marks ?? []) {
          if (mark.line !== line) continue;
          const text = textOf(path, side, line);
          const range = text === null ? null : rangeOf(cell, mark, text);
          if (range) brackets.push(range);
        }
      }
    }
    for (const cell of painted.keys()) {
      if (next.has(cell)) continue;
      cell.removeAttribute(ATTRIBUTE);
      cell.style.removeProperty(COLUMN);
    }
    for (const [cell, column] of next) {
      if (painted.get(cell) === column) continue;
      cell.setAttribute(ATTRIBUTE, "");
      cell.style.setProperty(COLUMN, column);
    }
    painted = next;
    markBrackets(brackets);
  };

  const update = (): void => {
    const next = find();
    if (next?.block === shown?.block && next?.path === shown?.path && next?.side === shown?.side)
      return;
    shown = next;
    paint();
  };

  return {
    pointAt: (spot) => {
      // Rows sliding under a still pointer; where it is after the scroll is what counts.
      if (scrolling) return;
      pointer = spot;
      last = "pointer";
      update();
    },
    focusOn: (spot) => {
      focus = spot;
      last = "focus";
      update();
    },
    scrollStarted: () => {
      scrolling = true;
    },
    scrollSettled: (under) => {
      scrolling = false;
      pointer = under;
      update();
    },
    repaint: () => {
      shown = find();
      paint();
    },
    dispose: () => {
      pointer = null;
      focus = null;
      shown = null;
      paint();
    },
  };
};
