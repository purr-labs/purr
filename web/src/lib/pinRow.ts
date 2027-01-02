// What one pinned opening line shows, and the table row that shows it. The rows are drawn again
// while scrolling, so they are plain elements that are kept and written to only where they change.
import type { CodeBlock, Side } from "@purr/api-types";

import type { PinnedRow } from "./hunkPins.ts";
import type { Segment } from "./intraline.ts";
import { decodeHtmlText, htmlTextLength, sliceHtml } from "./markRanges.ts";

export interface PinRowContent {
  key: string;
  side: Side;
  line: number;
  /**
   * The opener's lines, joined into one, with its own bracket in a `data-pin-bracket` element, whose
   * value is the bracket's `line:column`. Ends in `…` where a very long one is cut, and at a
   * line break inside a literal.
   */
  html: string;
  /** The same as plain text, cut the same way, for the tooltip and the accessible name. */
  fullText: string;
  tint: "add" | "del" | null;
  /**
   * The conditions an `else` is the alternative to; null unless all of them are known. Ends in `…`
   * when there are more than it lists.
   */
  elseOf: string | null;
  omittedBefore: boolean;
  /** Its line was asked for and couldn't be shown. */
  failed?: boolean;
}

/** The columns of the diff table the row lines up with (`DiffPane`'s `<colgroup>`s). */
export interface PinColumns {
  view: "unified" | "split" | "one-column";
  blame: boolean;
  moveLane: boolean;
}

type Opener = Pick<CodeBlock, "start" | "openerEnd" | "marks">;

/** `text`, cut to `max` characters and never inside a surrogate pair, with `…` for the rest. */
const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")}…`;

const COMMENT = '<span class="hl-comment">';

/** Where the comments are in the text of a highlighted line, whose elements are never nested. */
const commentsIn = (html: string): Segment[] => {
  const comments: Segment[] = [];
  let at = 0;
  let offset = 0;
  for (let from = html.indexOf(COMMENT); from >= 0; from = html.indexOf(COMMENT, at)) {
    const start = offset + htmlTextLength(html.slice(at, from));
    const close = html.indexOf("</span>", from);
    at = close < 0 ? html.length : close;
    offset = start + htmlTextLength(html.slice(from, at));
    comments.push({ start, end: offset });
  }
  return comments;
};

/**
 * The parts of `[from, to)` of a line to join with others, without the space around them. Comments
 * are left out: `// why` would seem to have the next line's code in it.
 */
const partsToJoin = (html: string, text: string, from: number, to: number): Segment[] => {
  const parts: Segment[] = [];
  let at = from;
  for (const comment of [...commentsIn(html), { start: to, end: to }]) {
    const part = text.slice(at, Math.min(comment.start, to));
    const start = at + part.length - part.trimStart().length;
    const end = at + part.trimEnd().length;
    if (end > start) parts.push({ start, end });
    at = Math.max(at, comment.end);
  }
  return parts;
};

/** The code of a line from a column on, without its comments. */
const codeOf = (html: string, from = 0): string => {
  const text = decodeHtmlText(html);
  return partsToJoin(html, text, from, text.length)
    .map(({ start, end }) => text.slice(start, end))
    .join(" ");
};

/**
 * In a string, or after a name in one: Kotlin's `$a`, whose `$` is a keyword and `a` any colour. Or
 * after the start of a heredoc, whose line goes on in any colours.
 */
const ENDS_IN_STRING =
  /<span class="hl-(?:string">[^<]*|keyword">\$+<\/span>(?:<span class="[^"]*">)?[^<\s]+)(?:<\/span>)?$|&lt;&lt;/;
/** In a string, or at an interpolation in one. */
const STARTS_IN_STRING =
  /^(?:<span class="color-swatch"[^>]*><\/span>)*<span class="hl-(?:string">|keyword">[^<]*[{}$])/;

/**
 * The braces in Python's f-strings, in C#'s `$"…"` and after Kotlin's `$` are keywords, which no other
 * brace is, and share an element with one beside them: `{not`. In Python, a line break in them can
 * be part of a format, or of what `=` shows.
 */
const INTERPOLATION = /<span class="hl-keyword">[^<]*[{}]/;

/**
 * Whole literals, whose quotes and `$` open and close nothing: a `'…'`, a plain `"…"`, a `/…/`, whose
 * slashes can have no colour, and a string like `@"C:\"`, where a backslash escapes nothing. An
 * escaped character is taken whole, `&quot;` too: one that could be read in two ways would double the
 * time with each there is.
 */
const OTHER_LITERAL =
  /\/<span class="hl-string">[^<]*<\/span>\/|<span class="hl-string">(?:\w*(\/|&#39;)[^<]*\1\w*|&quot;(?:(?!&quot;)[^<\\]|\\(?:&[^;<]*;|[^<&]))*&quot;|[@#$]+&quot;[^<]*&quot;#*)<\/span>/g;
/** Escaped quotes, and one in the other kind beside a string, whose element it shares. */
const NO_QUOTE = /\\.|'"'/g;
/** A shell's `$'…` or `${…` without its end: neither is coloured as a string. */
const UNCLOSED = /\$(?:'[^']*|\{[^{}]*)$/;
/** Its heredoc, whose text can start with a variable. */
const HEREDOC = /&lt;&lt;-?<span class="hl-string">/;

/**
 * Whether a literal can go on after the line without its colours saying so. A template can in any
 * colours, or in none when it is a type, and so can a string that ends or starts a line with a
 * variable. Comments don't count.
 */
const canGoOn = (html: string): boolean => {
  const code = codeOf(html.replace(OTHER_LITERAL, ""));
  const quotes = code.replace(NO_QUOTE, "").split('"').length - 1;
  return (
    codeOf(html).includes("`") || quotes % 2 === 1 || UNCLOSED.test(code) || HEREDOC.test(html)
  );
};

/** Whether only the opener's bracket is left from line `from` on: no literal can go on to it. */
const isOnlyBracket = ({ openerEnd }: Opener, lines: readonly string[], from: number): boolean => {
  let rest = "";
  for (let number = from; number <= openerEnd.line && rest.length < 2; number++) {
    const line = lines[number - 1];
    if (line === undefined) return false;
    const text = decodeHtmlText(line);
    const to = number === openerEnd.line ? openerEnd.column : text.length;
    for (const { start, end } of partsToJoin(line, text, 0, to)) rest += text.slice(start, end);
  }
  return rest === "{" || rest === "[";
};

/** C's `#ifdef` and the like, whose line can't have other code before or after it. */
const DIRECTIVE = /^\s*<span class="hl-keyword">#/;
/** In SCSS, the grammar reads a comment inside an `@if`'s condition as code. */
const UNCOLOURED_COMMENT = /(?:^|\s)\/\//;

/** What a command goes on after, or is seen to end with. */
const BEFORE_COMMAND = /(?:^|[|;&\\({[!])$/;
/** What a command goes on with. */
const AFTER_COMMAND = /^[|&)\]}]/;

/**
 * The last line before a line break that ends a command, which a space instead wouldn't show. Only an
 * opener that ends before the word that opens its block is commands, as a shell's conditions are.
 */
const lastOfCommand = (opener: Opener, lines: readonly string[]): number => {
  const { start, openerEnd, marks } = opener;
  const mark = marks?.[0];
  const isCommands =
    mark !== undefined &&
    (mark.line > openerEnd.line ||
      (mark.line === openerEnd.line && mark.column >= openerEnd.column));
  if (!isCommands) return openerEnd.line;
  let last = start.line;
  // The `if` itself can be all there is of the first line.
  let before = codeOf(lines[last - 1] ?? "", start.column).replace(/^\w+$/, "");
  for (let number = last + 1; number <= openerEnd.line; number++) {
    const after = codeOf(lines[number - 1] ?? "");
    if (after === "") continue;
    if (!BEFORE_COMMAND.test(before) && !AFTER_COMMAND.test(after)) return last;
    last = number;
    before = after;
  }
  return openerEnd.line;
};

/**
 * The last of the opener's lines to join: all of them, or those up to a line break that is part of a
 * string or a template, where a space instead would show another value. In doubt it is one: after any
 * backtick, f-string's brace or odd quote. Or up to one that ends a command, a comment without its
 * colour, or the line before a directive.
 */
const lastToJoin = (opener: Opener, lines: readonly string[]): number => {
  const { start, openerEnd } = opener;
  const end = lastOfCommand(opener, lines);
  let last = start.line;
  let before = lines[last - 1];
  for (let number = start.line + 1; number <= end; number++) {
    const after = lines[number - 1];
    if (before === undefined || after === undefined) break;
    // A blank line has no colour, and can be in a literal too.
    if (after.trim() === "") continue;
    // Not even a bracket can follow these.
    const code = codeOf(before.replace(OTHER_LITERAL, ""));
    if (DIRECTIVE.test(after) || UNCOLOURED_COMMENT.test(code)) return last;
    const isInside = ENDS_IN_STRING.test(before) && STARTS_IN_STRING.test(after);
    if (isInside || INTERPOLATION.test(before) || canGoOn(before)) {
      return isOnlyBracket(opener, lines, number) ? openerEnd.line : last;
    }
    last = number;
    before = after;
  }
  return end;
};

/** Where a line that is joined to the next ends: before the backslash that says it goes on. */
const joinedEnd = (text: string): number => {
  const code = text.trimEnd();
  return code.endsWith("\\") ? code.length - 1 : code.length;
};

/** Between two parts, as if they had been written on one line: `if (` and `a` make `if (a`. */
const spaceBetween = (before: string, after: string): "" | " " =>
  before === "" || /[([]$/.test(before) || /^[)\],]/.test(after) ? "" : " ";

/** Far more than a row shows; only generated code and data have openers this long. */
const MAX_OPENER = 1_000;

/**
 * The opener's whole lines, joined, with `…` for those after `lastToJoin`. It stops at a line
 * that isn't there: with the rest after it, `if (a && b)` could read `if (b)`.
 */
const joinLines = (
  block: CodeBlock,
  lines: readonly string[],
): Pick<PinRowContent, "html" | "fullText"> => {
  const { start, openerEnd, marks } = block;
  const last = lastToJoin(block, lines);
  let html = "";
  let fullText = "";
  const mark = marks?.[0];
  for (let number = start.line; number <= last; number++) {
    const line = lines[number - 1];
    // Past the limit the rest is cut off anyway.
    if (line === undefined || fullText.length > MAX_OPENER) break;
    const text = decodeHtmlText(line);
    const slice = (from: number, to: number): string => {
      if (mark?.line !== number || mark.column < from || mark.column >= to)
        return sliceHtml(line, from, to);
      const end = mark.column + mark.length;
      // Sliced, as one element has to hold the mark over several colours too.
      return `${sliceHtml(line, from, mark.column)}<span data-pin-bracket="${number}:${mark.column}">${sliceHtml(line, mark.column, end)}</span>${sliceHtml(line, end, to)}`;
    };
    const indent = text.length - text.trimStart().length;
    if (number === start.line) html = sliceHtml(line, 0, indent);
    const parts =
      start.line === openerEnd.line
        ? [{ start: indent, end: text.trimEnd().length }]
        : partsToJoin(line, text, 0, number < last ? joinedEnd(text) : text.length);
    for (const [at, part] of parts.entries()) {
      const plain = text.slice(part.start, part.end);
      const space = spaceBetween(fullText, plain);
      // The row shows where the lines were joined.
      html += (at === 0 && number > start.line ? " " : space) + slice(part.start, part.end);
      fullText += space + plain;
    }
  }
  if (last < openerEnd.line) {
    html += "…";
    fullText += "…";
  }
  const shown = decodeHtmlText(html);
  const kept = clip(shown, MAX_OPENER);
  if (kept !== shown) html = `${sliceHtml(html, 0, kept.length - 1)}…`;
  return { html, fullText: clip(fullText, MAX_OPENER) };
};

/** `else if (a) {` as `else if (a)`, or null when one of its lines isn't there. */
const conditionOf = (
  opener: Opener,
  lines: readonly string[],
  hasBracket: boolean,
): string | null => {
  const { start, openerEnd } = opener;
  const last = lastToJoin(opener, lines);
  let condition = "";
  for (let number = start.line; number <= openerEnd.line; number++) {
    const line = lines[number - 1];
    if (line === undefined) return null;
    if (number > last) continue;
    const text = decodeHtmlText(line);
    const from = number === start.line ? start.column : 0;
    const end = number < last ? joinedEnd(text) : text.length;
    const to = number === openerEnd.line ? openerEnd.column : end;
    if (start.line === openerEnd.line) condition = text.slice(from, to);
    else
      for (const part of partsToJoin(line, text, from, to)) {
        const plain = text.slice(part.start, part.end);
        condition += spaceBetween(condition, plain) + plain;
      }
  }
  if (last < openerEnd.line) return `${condition}…`;
  return hasBracket ? condition.replace(/[{:]$/, "").trimEnd() : condition;
};

/** About as many characters as a row has room for, and a tooltip or a screen reader is bearable at. */
const MAX_CONDITIONS = 300;

/**
 * Every branch before an `else`, or null when one is unknown: some would pass for all. Null too
 * when not all of the `else` is there: alone, they would read as what the code is under. A list too
 * long ends in `…`. It keeps the first ones: they say what the chain is about, and read in order
 * from its `if`, while the last ones are the nearest to the code being read.
 */
const conditionsBefore = (
  block: CodeBlock,
  blocks: readonly CodeBlock[],
  lines: readonly string[],
): string | null => {
  for (let number = block.start.line; number <= block.openerEnd.line; number++)
    if (lines[number - 1] === undefined) return null;
  const openers: Opener[] = [];
  let at: CodeBlock | undefined = block;
  while (at) {
    if (at.elseCut) return null;
    openers.push(...(at.elsePast ?? []).toReversed());
    at = at.elseOf === undefined ? undefined : blocks[at.elseOf];
    if (at) openers.push(at);
  }
  // A chain opened by words, such as `then`, has no bracket at the end of its conditions.
  const mark = block.marks?.[0];
  const hasBracket = mark === undefined || mark.length === 1;
  let list = "";
  for (const opener of openers.toReversed()) {
    const condition = conditionOf(opener, lines, hasBracket);
    if (condition === null) return null;
    const longer = list ? `${list}, ${condition}` : condition;
    if (longer.length > MAX_CONDITIONS) {
      // Cut inside only when not even the first one fits.
      return list ? `${list}, …` : clip(longer, MAX_CONDITIONS);
    }
    list = longer;
  }
  return list || null;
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

const FAILURE = "Couldn't show this line";
const MARKERS = { add: "+", del: "−" };

interface Gutter {
  /** The side whose numbers it has; null when it has both. */
  side: Side | null;
  number: Text;
  omitted: HTMLElement;
}

interface Code {
  button: HTMLButtonElement;
  tooltip: HTMLElement;
  failure: HTMLElement;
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

const buildCode = (): Code => {
  const button = document.createElement("button");
  button.type = "button";
  // The tooltip is inside: a title on the button would be read out as well as its name.
  const tooltip = span(button, "tooltip");
  tooltip.setAttribute("aria-hidden", "true");
  const body = span(tooltip, "body");
  return {
    button,
    tooltip,
    marker: span(body, "marker"),
    failure: span(body, "failure"),
    code: span(body, "code"),
    alternatives: span(body, "else"),
  };
};

/**
 * Fills a `<tr data-pin-row>`, for the rows that stay in the diff and those that follow scrolling.
 * In split view it fills the content's side alone: the sides pin their own blocks, so a row can
 * hold one of each, and a side with none is see-through. Other columns than last time make new
 * cells, so then both sides have to be filled again. Each filled cell has the side and line a click
 * goes to.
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
  const code = (part.code ??= buildCode());
  if (!shown) part.cells.at(-1)!.append(code.button);
  part.shown = content;

  const { side, line, tint, html, fullText, elseOf, omittedBefore, failed } = content;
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
  if (!shown || shown.failed !== failed) code.failure.textContent = failed ? FAILURE : "";
  if (
    isMoved ||
    shown.fullText !== fullText ||
    shown.elseOf !== elseOf ||
    shown.failed !== failed
  ) {
    // In words: right after the `{`, a condition would seem to be inside the block.
    const name = elseOf ? `${fullText.replace(/:$/, "")}, after: ${elseOf}` : fullText;
    code.tooltip.title = name;
    const label = `Go to ${side === "LEFT" ? "old " : ""}line ${line}${name && `: ${name}`}`;
    code.button.setAttribute("aria-label", failed ? `${FAILURE}. ${label}` : label);
  }
};

/**
 * Makes `side` as if it had never been filled, for a row that stays while its other side still has
 * a line. Without split view's sides, all of the row. Its elements are kept for the next filling.
 */
export const emptyPinRow = (tr: HTMLTableRowElement, side: Side): void => {
  const part = rows.get(tr)?.parts[side];
  if (!part?.shown) return;
  part.shown = null;
  for (const cell of part.cells) {
    for (const name of ["side", "line", "tint"]) cell.removeAttribute(`data-pin-${name}`);
  }
  for (const { number, omitted } of part.gutters) {
    number.data = "";
    omitted.textContent = "";
  }
  // Out of the page, so that it can't be focused or read out.
  part.code?.button.remove();
};

/** Gives the focus to the pane around `element`, which a pinned row in it had. */
export const focusPane = (element: Element): void => {
  const pane = element.closest<HTMLElement>("[data-diff-root]");
  if (!pane) return;
  // Only while it has the focus: a press on the code is no press on the pane.
  pane.tabIndex = -1;
  pane.addEventListener("blur", () => pane.removeAttribute("tabindex"), { once: true });
  pane.focus({ preventScroll: true });
};

/** The line a pinned row's button goes to; null for one that isn't shown. */
const leadsTo = (button: Element): string | null => {
  const cell = button.isConnected && button.closest<HTMLElement>("[data-pin-line]");
  if (!cell || cell.closest("[data-pins-over-room] > [data-pin-room]")) return null;
  const { pinPath, path } = cell.closest("table")!.dataset;
  const code = button.querySelector("[data-pin-code]")!.textContent;
  return [pinPath ?? path, cell.dataset.pinSide, cell.dataset.pinLine, code].join("\0");
};

/**
 * Changes the pinned rows in `root`. A focused one that goes, or that leads to another line, gives
 * the focus to the pane, so that Enter goes nowhere the reader didn't choose.
 */
export const changePins = (root: HTMLElement, change: () => void): void => {
  const button = root.contains(document.activeElement)
    ? document.activeElement!.closest("[data-pin-row] button")
    : null;
  const before = button && leadsTo(button);
  change();
  if (before !== null && leadsTo(button!) !== before) focusPane(root);
};
