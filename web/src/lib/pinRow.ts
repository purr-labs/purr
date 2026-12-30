// What one pinned opening line shows, and the table row that shows it. The rows are drawn again
// while scrolling, so they are plain elements that are kept and written to only where they change.
import type { CodeBlock, Side } from "@purr/api-types";

import type { PinnedRow } from "./hunkPins.ts";
import { decodeHtmlText, sliceHtml } from "./markRanges.ts";

export interface PinRowContent {
  key: string;
  side: Side;
  line: number;
  /** The opener's lines, joined into one, with its own bracket in a `data-pin-bracket` element. */
  html: string;
  /** The same as plain text, for the tooltip and the accessible name. */
  fullText: string;
  tint: "add" | "del" | null;
  /** The conditions an `else` is the alternative to; null unless all of them are known. */
  elseOf: string | null;
  omittedBefore: boolean;
}

/** The columns of the diff table the row lines up with (`DiffPane`'s `<colgroup>`s). */
export interface PinColumns {
  view: "unified" | "split" | "one-column";
  blame: boolean;
  moveLane: boolean;
}

type Opener = Pick<CodeBlock, "start" | "openerEnd">;

/** Joins an opener's lines as if it had been written on one: `if (` and `a` make `if (a`. */
const joinText = (parts: readonly string[]): string => {
  let text = "";
  for (const part of parts) {
    const isTight = text === "" || /[([]$/.test(text) || /^[)\]]/.test(part);
    text += isTight ? part : ` ${part}`;
  }
  return text;
};

/**
 * The opener's whole lines, joined. It stops at a line that isn't there: with the rest after it,
 * `if (a && b)` could read `if (b)`.
 */
const joinLines = (
  { start, openerEnd, marks }: CodeBlock,
  lines: readonly string[],
): Pick<PinRowContent, "html" | "fullText"> => {
  const htmls: string[] = [];
  const texts: string[] = [];
  for (let number = start.line; number <= openerEnd.line; number++) {
    const html = lines[number - 1];
    if (html === undefined) break;
    const text = decodeHtmlText(html);
    const to = text.trimEnd().length;
    if (to === 0) continue;
    // The first line keeps its indentation.
    const from = number === start.line ? 0 : text.length - text.trimStart().length;
    const mark = marks?.[0];
    if (mark?.line === number) {
      const end = mark.column + mark.length;
      // Sliced, as one element has to hold the mark over several colours too.
      htmls.push(
        `${sliceHtml(html, from, mark.column)}<span data-pin-bracket="">${sliceHtml(html, mark.column, end)}</span>${sliceHtml(html, end, to)}`,
      );
    } else {
      htmls.push(sliceHtml(html, from, to));
    }
    texts.push(text.trim());
  }
  return { html: htmls.join(" "), fullText: joinText(texts) };
};

/** `else if (a) {` as `else if (a)`, or null when one of its lines isn't there. */
const conditionOf = ({ start, openerEnd }: Opener, lines: readonly string[]): string | null => {
  const parts: string[] = [];
  for (let number = start.line; number <= openerEnd.line; number++) {
    const html = lines[number - 1];
    if (html === undefined) return null;
    const from = number === start.line ? start.column : 0;
    const to = number === openerEnd.line ? openerEnd.column : undefined;
    const part = decodeHtmlText(html).slice(from, to).trim();
    if (part) parts.push(part);
  }
  return joinText(parts).replace(/[{:]$/, "").trimEnd();
};

/** Every branch before an `else`, or null when one is unknown: some would pass for all. */
const conditionsBefore = (
  block: CodeBlock,
  blocks: readonly CodeBlock[],
  lines: readonly string[],
): string | null => {
  const openers: Opener[] = [];
  let at: CodeBlock | undefined = block;
  while (at) {
    if (at.elseCut) return null;
    openers.push(...(at.elsePast ?? []).toReversed());
    at = at.elseOf === undefined ? undefined : blocks[at.elseOf];
    if (at) openers.push(at);
  }
  const conditions: string[] = [];
  for (const opener of openers.toReversed()) {
    const condition = conditionOf(opener, lines);
    if (condition === null) return null;
    conditions.push(condition);
  }
  return conditions.length > 0 ? conditions.join(", ") : null;
};

/** `lines` is the highlighted side the block is on. Without the opener's line, only its number. */
export const pinRowContent = (
  { block: { side, block: index }, omittedBefore }: PinnedRow,
  blocks: readonly CodeBlock[],
  lines: readonly string[],
  tint: PinRowContent["tint"],
): PinRowContent => {
  const block = blocks[index]!;
  const { line } = block.start;
  return {
    key: `${side}:${line}`,
    side,
    line,
    ...joinLines(block, lines),
    tint,
    elseOf: conditionsBefore(block, blocks, lines),
    omittedBefore,
  };
};

const MARKERS = { add: "+", del: "−" };

interface Gutter {
  /** The side whose numbers it has; null when it has both. */
  side: Side | null;
  number: Text;
  omitted: HTMLElement;
}

interface Code {
  button: HTMLButtonElement;
  marker: HTMLElement;
  code: HTMLElement;
  alternatives: HTMLElement;
}

/** The cells one content fills: all of a row's, or in split view those of its side. */
interface Part {
  cells: HTMLElement[];
  gutters: Gutter[];
  code: Code | null;
  shown: PinRowContent | null;
}

interface Row {
  columns: PinColumns;
  parts: Record<Side, Part>;
}

const rows = new WeakMap<HTMLTableRowElement, Row>();

const span = (parent: HTMLElement, part: string): HTMLElement => {
  const element = document.createElement("span");
  element.setAttribute(`data-pin-${part}`, "");
  parent.append(element);
  return element;
};

/** Rebuilds the row's cells, in the order of the diff's columns. */
const buildRow = (tr: HTMLTableRowElement, columns: PinColumns): Row => {
  tr.replaceChildren();
  tr.setAttribute("data-pin-row", "");
  const addCell = (kind: string): HTMLElement => {
    const cell = document.createElement("td");
    cell.setAttribute("data-pin-cell", kind);
    tr.append(cell);
    return cell;
  };
  const addPart = (gutters: readonly (Side | null)[], lane: boolean): Part => {
    const part: Part = { cells: [], gutters: [], code: null, shown: null };
    if (columns.blame) part.cells.push(addCell("blame"));
    for (const side of gutters) {
      const cell = addCell("gutter");
      const omitted = span(cell, "omitted");
      const number = document.createTextNode("");
      cell.append(number);
      part.cells.push(cell);
      part.gutters.push({ side, number, omitted });
    }
    if (lane) part.cells.push(addCell("lane"));
    part.cells.push(addCell("code"));
    return part;
  };

  let parts: Row["parts"];
  if (columns.view === "split") {
    const LEFT = addPart([null], false);
    // Between the sides, and part of neither.
    if (columns.moveLane) addCell("lane");
    parts = { LEFT, RIGHT: addPart([null], false) };
  } else {
    const gutters = columns.view === "unified" ? (["LEFT", "RIGHT"] as const) : [null];
    const whole = addPart(gutters, columns.moveLane);
    parts = { LEFT: whole, RIGHT: whole };
  }
  const row = { columns, parts };
  rows.set(tr, row);
  return row;
};

const buildCode = (cell: HTMLElement): Code => {
  const button = document.createElement("button");
  button.type = "button";
  cell.append(button);
  const body = span(button, "body");
  return {
    button,
    marker: span(body, "marker"),
    code: span(body, "code"),
    alternatives: span(body, "else"),
  };
};

/**
 * Fills a `<tr data-pin-row>`, for the rows that stay in the diff and those that follow scrolling.
 * In split view it fills the content's side alone: the sides pin their own blocks, so a row can
 * hold one of each, and a side never filled is see-through. Each filled cell has the side and line
 * a click goes to.
 */
export const fillPinRow = (
  tr: HTMLTableRowElement,
  content: PinRowContent,
  columns: PinColumns,
): void => {
  let row = rows.get(tr);
  if (
    row?.columns.view !== columns.view ||
    row.columns.blame !== columns.blame ||
    row.columns.moveLane !== columns.moveLane
  )
    row = buildRow(tr, columns);
  const part = row.parts[content.side];
  const { shown } = part;
  const code = (part.code ??= buildCode(part.cells.at(-1)!));
  part.shown = content;

  const { side, line, tint, html, fullText, elseOf, omittedBefore } = content;
  const isMoved = shown?.side !== side || shown.line !== line;
  if (isMoved) {
    for (const cell of part.cells) {
      cell.setAttribute("data-pin-side", side);
      cell.setAttribute("data-pin-line", String(line));
    }
  }
  if (isMoved || shown.omittedBefore !== omittedBefore) {
    for (const gutter of part.gutters) {
      const isOwn = gutter.side === null || gutter.side === side;
      const number = isOwn ? String(line) : "";
      const omitted = isOwn && omittedBefore ? "⋯" : "";
      if (gutter.number.data !== number) gutter.number.data = number;
      if (gutter.omitted.textContent !== omitted) gutter.omitted.textContent = omitted;
    }
  }
  if (!shown || shown.tint !== tint) {
    for (const cell of part.cells) {
      if (tint) cell.setAttribute("data-pin-tint", tint);
      else cell.removeAttribute("data-pin-tint");
    }
    // Split view has no markers: the sides say it.
    if (columns.view !== "split") code.marker.textContent = tint ? MARKERS[tint] : " ";
  }
  if (shown?.html !== html) code.code.innerHTML = html;
  if (!shown || shown.elseOf !== elseOf) code.alternatives.textContent = elseOf ?? "";
  if (isMoved || shown.fullText !== fullText || shown.elseOf !== elseOf) {
    const name = elseOf ? `${fullText} ${elseOf}` : fullText;
    code.button.title = name;
    code.button.setAttribute("aria-label", `Go to line ${line}${name && `: ${name}`}`);
  }
};
