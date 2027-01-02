// The scope line: a thin line down the block of the line pointed at or focused, and its two
// brackets marked. Both are backgrounds of the mounted code cells, placed by an attribute and CSS
// variables (diff-canvas.css), so neither layout nor the text (what is copied, read out or
// searched) changes. Never React state: it follows the pointer, and rows are recycled under it.
// Not CSS custom highlights for the brackets: macOS WebKit (the desktop app) mispaints them.
import type { BlockMark, CodeBlock, Side } from "@purr/api-types";

import type { BlockTable } from "./blockTable.ts";
import { cssEscape } from "./cssEscape.ts";
import { firstChunkReaching, parseRangeAttr } from "./panels.ts";
import { PLACEHOLDER_ATTRIBUTE } from "./placeKeeper.ts";
import { collectCodeTextNodes } from "./selectionOccurrences.ts";
import { indentColumns } from "./wrapEstimate.ts";

export interface ScopeSpot {
  path: string;
  side: Side;
  line: number;
}

/** What the pointer is over: a line, no line (null), or something between lines, which says nothing. */
export type Pointed = ScopeSpot | "between" | null;

export interface ScopeLineController {
  pointAt(pointed: Pointed): void;
  focusOn(spot: ScopeSpot | null): void;
  scrollStarted(): void;
  scrollSettled(under: Pointed): void;
  /** Rows were mounted or their HTML was replaced: paint the current block on them. */
  repaint(): void;
  /** The blocks or rows of `path` changed: repaints if that is the file the line is in. */
  published(path: string): void;
  /** The pane's DOM changed: repaints if that touched the shown file's rows or code. */
  changed(records: readonly MutationRecord[]): void;
  dispose(): void;
}

const LINE = "data-scope-line";
const COLUMN = "--scope-col";
/** On a cell with one box, or with `both`, when the brackets are on one line. */
const BRACKET = "data-scope-bracket";
/** On the opener's bracket in a pinned row. */
const PINNED_BRACKET = "data-scope-pin";
/** Each box's variables: the first is the only one's, whichever bracket it is. */
const BOX_VARIABLES = [
  { x: "--bracket-x", y: "--bracket-y", size: "--bracket-size" },
  { x: "--bracket-2-x", y: "--bracket-2-y", size: "--bracket-2-size" },
] as const;

const ROW_KEY = { LEFT: "data-left-key", RIGHT: "data-right-key" } as const;
const CHUNK_RANGE = { LEFT: "data-left-range", RIGHT: "data-right-range" } as const;

/** The row's line on `side`, or null where that side has none. */
const lineOf = (row: Element, side: Side): number | null => {
  const key = row.getAttribute(ROW_KEY[side]);
  return key === null ? null : Number(key.slice(side.length + 1));
};

/**
 * The row's cell for `side`'s code: a unified row has one for both, and a split row a blank one
 * where only the other side has a line.
 */
const codeCellOn = (row: Element, side: Side): HTMLElement | null => {
  for (const cell of row.children) {
    if (
      cell instanceof HTMLElement &&
      (cell.hasAttribute("data-code-cell") || cell.hasAttribute("data-blank-cell")) &&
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

/** The mounted row of a line, or null. */
const rowOf = (table: HTMLTableElement, { side, line }: ScopeSpot): Element | null =>
  table.tBodies[firstChunkReaching(table, side, line)]?.querySelector(
    `tr[${ROW_KEY[side]}="${side}:${line}"]`,
  ) ?? null;

/**
 * What an element of the diff means for the pointer over it. A comment is between lines, as are
 * the line actions outside the table; a cell where its side has no line is not.
 */
export const pointedAt = (element: Element): Pointed => {
  const spot = spotAt(element);
  if (spot) return spot;
  const row = element.closest("tr");
  const isBare =
    row !== null &&
    [ROW_KEY.LEFT, ROW_KEY.RIGHT, "data-hunk-head", "data-pin-row", PLACEHOLDER_ATTRIBUTE].some(
      (name) => row.hasAttribute(name),
    );
  return isBare ? null : "between";
};

/** The line the block ends on: its closing bracket's, where a tag's can go on below that. */
const endOf = ({ close, marks }: CodeBlock): number => marks?.[1].line ?? close;

/**
 * The block's mounted code cells, its ends' too, with their lines on its side. A row that has no
 * line there (a deleted one, for the new side) is in the block when it is between its two ends.
 */
const cellsOf = (
  table: HTMLTableElement,
  side: Side,
  block: CodeBlock,
): { cell: HTMLElement; line: number | null }[] => {
  const cells: { cell: HTMLElement; line: number | null }[] = [];
  const { start, openerEnd } = block;
  const end = endOf(block);
  const goesOnPast = (line: number): boolean => line >= openerEnd.line && line < end;
  const chunks = table.tBodies;
  const rangeOf = (index: number) => parseRangeAttr(chunks[index]!, CHUNK_RANGE[side]);
  const opensHunk = (index: number) =>
    chunks[index]!.rows[0]?.hasAttribute("data-hunk-head") === true;
  let first = firstChunkReaching(table, side, start.line);
  const reachedAt = first < 0 ? null : rangeOf(first);
  if (!reachedAt) return cells;
  // Chunks of the other side's rows alone, at the top of a hunk the block goes on into.
  if (goesOnPast(reachedAt[0] - 1)) while (first > 0 && !opensHunk(first)) first -= 1;

  /** The side's last line so far in this hunk, and the cells waiting for its first. */
  let before: number | null = null;
  let waiting: HTMLElement[] = [];
  const reached = (line: number): void => {
    if (goesOnPast(line - 1)) for (const cell of waiting) cells.push({ cell, line: null });
    waiting = [];
  };
  for (let index = first; index < chunks.length; index++) {
    if (opensHunk(index)) {
      before = null;
      waiting = [];
    }
    const range = rangeOf(index);
    if (range && range[0] > end) {
      reached(range[0]);
      break;
    }
    for (const row of chunks[index]!.rows) {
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
      if (line >= start.line && line <= end) cells.push({ cell, line });
    }
    // Said by the chunk itself, as its rows may not be mounted.
    if (range) {
      reached(range[0]);
      before = range[1];
    }
    if (before !== null && before >= end) break;
  }
  return cells;
};

/** How many lines of a block are looked at: text that isn't indented most often comes early. */
const FIRST_LINES = 50;

/** The lines of text from `from` to `to`, of the first ones of a block, less those not loaded. */
const firstTexts = (
  from: number,
  to: number,
  textAt: (line: number) => string | null,
): string[] => {
  const texts: string[] = [];
  for (let line = from; line <= Math.min(to, from + FIRST_LINES - 1); line++) {
    const text = textAt(line);
    if (text !== null && text.trim() !== "") texts.push(text);
  }
  return texts;
};

/**
 * Where the line doesn't run through text that is as far left as the opening line, as under a
 * heading: a column before it, or in the cell's padding where the code starts at `edge`.
 */
const columnBefore = (column: number, edge: number): number => (column > edge ? column - 1 : -1);

/** Whether a find match or a matching word covers the text: they show over the scope line. */
const isMatched = (text: Text, cell: Element): boolean => {
  for (let el = text.parentElement; el && el !== cell; el = el.parentElement) {
    if (el.tagName === "MARK" && !el.classList.contains("intraline")) return true;
  }
  return false;
};

/** The mark's text in the cell, if the cell shows `text`, the line the mark was found in. */
const rangeIn = (cell: Element, { column, length }: BlockMark, text: string): Range | null => {
  const { textNodes, nodeStarts, fullText } = collectCodeTextNodes(cell);
  // A row of the other side can show other text (a re-indented line). Without the `\r` a line of
  // a CRLF file ends with: the browser's HTML parser makes it a `\n`.
  if (!fullText.startsWith(text.replace(/\r$/, ""))) return null;
  const end = column + length;
  let range: Range | null = null;
  for (const [index, node] of textNodes.entries()) {
    const from = nodeStarts[index]!;
    if (from + node.data.length <= column) continue;
    if (isMatched(node, cell)) return null;
    if (!range) {
      range = document.createRange();
      range.setStart(node, column - from);
    }
    if (from + node.data.length >= end) {
      range.setEnd(node, end - from);
      return range;
    }
  }
  return null;
};

/** What the line's code is laid out in: it scrolls sideways with it in split view. */
const codeBodyOf = (cell: HTMLElement): Element => cell.firstElementChild ?? cell;

/** Where a bracket's box is, as CSS values. */
type Place = Record<"x" | "y" | "size", string>;

/**
 * Where the range is in its line's code body, or null when no one box is right for it: it is
 * broken over two visual lines, or a folded line is cut off before it. Reads layout.
 */
const placeOf = (range: Range, body: Element): Place | null => {
  const rects = [...range.getClientRects()].filter(({ width }) => width > 0);
  const first = rects[0];
  if (!first || rects.some(({ top }) => top >= first.bottom)) return null;
  const left = Math.min(...rects.map((rect) => rect.left));
  const right = Math.max(...rects.map((rect) => rect.right));
  const top = Math.min(...rects.map((rect) => rect.top));
  const bottom = Math.max(...rects.map((rect) => rect.bottom));
  const base = body.getBoundingClientRect();
  if (right > base.right && getComputedStyle(body).overflowX === "hidden") return null;
  const px = (value: number): string => `${Number(value.toFixed(2))}px`;
  return {
    x: px(left - base.left),
    y: px(top - base.top),
    size: `${px(right - left)} ${px(bottom - top)}`,
  };
};

/** One of the block's two brackets. */
interface Bracket {
  mark: BlockMark;
  range: Range;
  /** Null until it is measured, or where it can't be marked. */
  place: Place | null;
}

const sameSpot = (a: ScopeSpot | null, b: ScopeSpot | null): boolean =>
  a?.path === b?.path && a?.side === b?.side && a?.line === b?.line;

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
  /** The table painted last. */
  let table: HTMLTableElement | null = null;
  let painted = new Map<HTMLElement, string>();
  /** Each cell's, in the line's order: one, or both. */
  let brackets = new Map<HTMLElement, Bracket[]>();
  /** The boxes drawn on each cell. */
  const boxes = new Map<HTMLElement, readonly Place[]>();
  /** Brackets were to be measured during the scroll. */
  let unmeasured = false;

  // Brackets are measured in the observer's callback alone: it runs after the frame's layout and
  // before its paint, so reading there forces none. It is called for each element newly observed,
  // and again when its width changes, which can move the text in it.
  const measurer = new ResizeObserver(() => {
    if (scrolling) {
      unmeasured = true;
      return;
    }
    for (const [cell, onCell] of brackets) {
      for (const bracket of onCell) bracket.place = placeOf(bracket.range, codeBodyOf(cell));
    }
    drawBoxes();
  });
  const measure = (): void => {
    measurer.disconnect();
    for (const cell of brackets.keys()) measurer.observe(codeBodyOf(cell));
  };
  /** Draws every bracket that has a place, and clears the boxes of the others. */
  const drawBoxes = (): void => {
    for (const cell of new Set([...boxes.keys(), ...brackets.keys()])) {
      const was = boxes.get(cell) ?? [];
      const places = (brackets.get(cell) ?? []).flatMap(({ place }) => (place ? [place] : []));
      if (places.length === 0) {
        cell.removeAttribute(BRACKET);
        boxes.delete(cell);
      } else {
        if (places.length !== was.length)
          cell.setAttribute(BRACKET, places.length > 1 ? "both" : "");
        boxes.set(cell, places);
      }
      for (const [index, names] of BOX_VARIABLES.entries()) {
        for (const key of ["x", "y", "size"] as const) {
          const value = places[index]?.[key];
          if (value === was[index]?.[key]) continue;
          if (value === undefined) cell.style.removeProperty(names[key]);
          else cell.style.setProperty(names[key], value);
        }
      }
    }
  };

  const fileTable = (path: string): HTMLTableElement | null =>
    root.querySelector<HTMLTableElement>(`table[data-path="${cssEscape(path)}"]`);

  /** In unified a line on both sides is the new side's, though it was picked in split. */
  const asShown = (spot: ScopeSpot): ScopeSpot => {
    if (spot.side === "RIGHT") return spot;
    const shownIn = fileTable(spot.path);
    const row = shownIn && rowOf(shownIn, spot);
    const line = row && !isSplitRow(row) ? lineOf(row, "RIGHT") : null;
    return line === null ? spot : { ...spot, side: "RIGHT", line };
  };

  const followed = (): ScopeSpot | null =>
    last === "pointer" ? (pointer ?? focus) : (focus ?? pointer);

  const find = (): Shown | null => {
    const spot = followed();
    if (!spot) return null;
    const { path, side, line } = spot === focus ? asShown(spot) : spot;
    const blocks = tableOf(path, side);
    const index = blocks?.scopeAt(line) ?? null;
    const block = index === null ? undefined : blocks?.blocks[index];
    return block ? { path, side, block } : null;
  };

  /** Marks the block's opener in the pinned rows in `within`, which are of the shown file. */
  const markPinned = (within: Element | null, isFile: boolean): void => {
    if (!within) return;
    for (const mark of within.querySelectorAll(`[${PINNED_BRACKET}]`))
      mark.removeAttribute(PINNED_BRACKET);
    const opener = isFile && shown?.block.marks?.[0];
    if (!opener) return;
    const at = `[data-pin-side="${shown!.side}"] [data-pin-bracket="${opener.line}:${opener.column}"]`;
    for (const mark of within.querySelectorAll(at)) mark.setAttribute(PINNED_BRACKET, "");
  };
  const overlay = (): HTMLElement | null =>
    root.querySelector<HTMLElement>("[data-pin-overlay] > table");
  const markOverlay = (): void => {
    const rows = overlay();
    markPinned(rows, rows?.dataset.pinPath === shown?.path);
  };

  const paint = (): void => {
    const next = new Map<HTMLElement, string>();
    const ends = new Map<HTMLElement, Bracket[]>();
    const opener = shown && textOf(shown.path, shown.side, shown.block.start.line);
    const tableBefore = table;
    table = shown && fileTable(shown.path);
    if (tableBefore !== table) markPinned(tableBefore, false);
    markPinned(table, true);
    markOverlay();
    if (shown && table && opener !== null) {
      const { path, side, block } = shown;
      const cells = cellsOf(table, side, block);
      // Unified code comes after a one-column +/- marker, which a leading tab's stop counts too.
      const unified = cells[0] !== undefined && cells[0].cell.dataset.side === undefined;
      const columnOf = (text: string): number => indentColumns(unified ? ` ${text}` : text);
      // The line is between the ends. Without a closing token, the last line isn't one.
      const lastLine = block.marks ? endOf(block) - 1 : block.close;
      const inside = firstTexts(block.openerEnd.line + 1, lastLine, (at) => textOf(path, side, at));
      const opens = columnOf(opener);
      // Only what has no closing token can go on with text further left than its first.
      const isFlush = (block.marks ? inside.slice(0, 1) : inside).some(
        (text) => columnOf(text) <= opens,
      );
      const column = String(isFlush ? columnBefore(opens, unified ? 1 : 0) : opens);
      for (const { cell, line } of cells) {
        if (line === null || (line > block.openerEnd.line && line <= lastLine))
          next.set(cell, column);
        const marks = (block.marks ?? []).filter((mark) => mark.line === line);
        const text = marks.length > 0 && line !== null ? textOf(path, side, line) : null;
        if (text === null) continue;
        const onCell = marks.flatMap((mark): Bracket[] => {
          const range = rangeIn(cell, mark, text);
          // Where it was until it is measured again, if this is the cell that had it.
          const was = brackets.get(cell)?.find((bracket) => bracket.mark === mark);
          return range ? [{ mark, range, place: was?.place ?? null }] : [];
        });
        if (onCell.length > 0) ends.set(cell, onCell);
      }
    }
    for (const cell of painted.keys()) {
      if (next.has(cell)) continue;
      cell.removeAttribute(LINE);
      cell.style.removeProperty(COLUMN);
    }
    for (const [cell, column] of next) {
      if (painted.get(cell) === column) continue;
      cell.setAttribute(LINE, "");
      cell.style.setProperty(COLUMN, column);
    }
    painted = next;
    brackets = ends;
    drawBoxes();
    measure();
  };

  const update = (): void => {
    const next = find();
    if (next?.block === shown?.block && next?.path === shown?.path && next?.side === shown?.side)
      return;
    shown = next;
    paint();
  };

  const dropLostPointer = (): void => {
    const under = pointer && fileTable(pointer.path);
    if (pointer && !(under && rowOf(under, pointer))) pointer = null;
  };

  const repaint = (): void => {
    // The rows may be another view's now, or gone from under the pointer.
    pointer &&= asShown(pointer);
    if (!scrolling) dropLostPointer();
    shown = find();
    paint();
  };

  return {
    pointAt: (pointed) => {
      if (pointed === "between") return;
      // Rows sliding under a still pointer; where it is after the scroll is what counts.
      if (scrolling || (last === "pointer" && sameSpot(pointed, pointer))) return;
      pointer = pointed;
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
      if (under === "between") dropLostPointer();
      else pointer = under;
      update();
      if (unmeasured) measure();
      unmeasured = false;
    },
    repaint,
    published: (path) => {
      if (path === shown?.path || path === followed()?.path) repaint();
    },
    changed: (records) => {
      if (!table) return;
      // The pinned rows are filled with other lines while the pane scrolls.
      const pinned = root.querySelector("[data-pin-overlay]");
      if (records.some(({ target }) => pinned?.contains(target))) markOverlay();
      const inCode = ({ target }: MutationRecord): boolean => {
        const element = target instanceof Element ? target : target.parentElement;
        if (element?.closest("table[data-path]") !== table) return false;
        // Rows, or a line's HTML; not a card, a form or the line actions in a cell.
        const cell = element.closest("td");
        return cell === null || cell.hasAttribute("data-code-cell");
      };
      if (!root.contains(table) || records.some(inCode)) repaint();
    },
    dispose: () => {
      pointer = null;
      focus = null;
      shown = null;
      paint();
      measurer.disconnect();
    },
  };
};
