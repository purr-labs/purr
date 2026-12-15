// How tall wrapped diff rows are, before they render: a row's code wraps at
// its column's width (`white-space: pre-wrap`), so its height is its visual
// length over the characters a line of the column holds. Estimates only —
// wrapping breaks at word boundaries, so a real row can take one line more —
// but far closer than one line per row, which made a wrapped file's
// never-rendered chunks a third to a half of their real height.

import { lineTextOn } from "./diff.ts";

/** `td.code`'s horizontal padding (diff.css: `padding: 0 10px 0 12px`). */
export const CODE_PADDING_PX = 22;

/** Characters to the end of `text`, a tab reaching the next multiple of `tabSize`. */
export const visualLength = (text: string, tabSize: number): number => {
  let length = 0;
  for (const char of text) length += char === "\t" ? tabSize - (length % tabSize) : 1;
  return length;
};

/** Visual lines `text` takes in a column holding `perLine` characters a line. */
export const wrappedLines = (text: string, perLine: number, tabSize: number): number =>
  Math.max(1, Math.ceil(visualLength(text, tabSize) / Math.max(1, perLine)));

/** Whole characters of `charPx` width a code column `columnPx` wide holds on a line. */
export const charsPerLine = (columnPx: number, charPx: number): number =>
  Math.max(1, Math.floor((columnPx - CODE_PADDING_PX) / charPx));

let measuredCharPx: number | null | undefined;

/** The width `monoCharPx` measured, if it has (a useState initializer: no measuring). */
export const cachedMonoCharPx = (): number | null => measuredCharPx ?? null;

/**
 * One character's width in `font` (the diff table's computed font), measured
 * once on an offscreen canvas: no layout. Null where there is none (jsdom).
 */
export const monoCharPx = (font: string): number | null => {
  if (measuredCharPx !== undefined) return measuredCharPx;
  // OffscreenCanvas: no element, and none at all in jsdom (whose <canvas> only logs).
  const context =
    typeof OffscreenCanvas === "undefined" ? null : new OffscreenCanvas(1, 1).getContext("2d");
  if (!context || !font) return null;
  context.font = font;
  const width = context.measureText("0".repeat(100)).width / 100;
  measuredCharPx = width > 0 ? width : null;
  return measuredCharPx;
};

/** Characters a wrapped line of each code column holds (see `charsPerLine`). */
export interface WrapChars {
  unified: number;
  left: number;
  right: number;
}

/** Tab stops in a diff row (diff.css `tab-size: 2`). */
export const TAB_SIZE = 2;

/** Columns of a diff row's leading indentation, tab stops included. */
export const indentColumns = (text: string): number =>
  visualLength(/^[ \t]*/.exec(text)![0], TAB_SIZE);

/** A unified row's visual lines: one without wrapping. */
export const unifiedRowLines = (line: { text: string }, chars: WrapChars | null): number =>
  chars ? wrappedLines(line.text, chars.unified, TAB_SIZE) : 1;

/** A split row's visual lines: its taller side's. */
export const splitRowLines = (
  pair: { left: { text: string; oldText?: string } | null; right: { text: string } | null },
  chars: WrapChars | null,
): number =>
  chars
    ? Math.max(
        pair.left ? wrappedLines(lineTextOn(pair.left, "LEFT"), chars.left, TAB_SIZE) : 1,
        pair.right ? wrappedLines(pair.right.text, chars.right, TAB_SIZE) : 1,
      )
    : 1;
