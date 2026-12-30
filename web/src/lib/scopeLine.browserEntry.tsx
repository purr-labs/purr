// Test-only (scopeLine.browser.test.ts builds it as the `purrScopeTest` script): diff rows with the
// cells `DiffPane` gives them, the real scope line on them, and the pixels it changes.

import type { CodeBlock, Side } from "@purr/api-types";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { blockTable } from "./blockTable.ts";
import { createScopeLine, type ScopeLineController } from "./scopeLine.ts";

export interface TestRow {
  /** The row's line on each side; a split row has a blank cell where there is none. */
  readonly old?: number;
  readonly neu?: number;
  /** Its HTML, where that isn't its text: marks in it. */
  readonly html?: string;
  /** The part of a moved block's frame the row draws. */
  readonly frame?: "top" | "mid" | "bottom";
  /** The class of another state, on the element that has it: a draft's, a selection's, the focus. */
  readonly state?: "draft-range" | "range-selected" | "focus";
  readonly reviewed?: boolean;
  /** Shows a note of the line's, with its form open under it. */
  readonly noteForm?: boolean;
}

export interface TestDocument {
  readonly view: "unified" | "split";
  readonly wrap: boolean;
  readonly width: number;
  /** The new side's lines; the old side shows the same text. */
  readonly lines: readonly string[];
  readonly rows: readonly (TestRow | "comment")[];
  readonly block: CodeBlock;
  /** How changed words are marked: filled, unless outlined. */
  readonly outline?: boolean;
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const PATH = "src/a.ts";

const escape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

const toneOf = ({ old, neu }: TestRow): string =>
  old === undefined ? "add" : neu === undefined ? "del" : "";

/** A note's chip and form as `NoteChip` places them, without the looks. */
const OpenNoteForm = (): ReactNode => (
  <span data-chip-cluster="">
    <span style={{ position: "relative", display: "inline-flex" }}>
      note
      <span
        data-note-popover=""
        style={{
          position: "absolute",
          top: "100%",
          left: 0,
          zIndex: "var(--z-sticky)",
          width: 220,
          height: 36,
          background: "var(--bg-raised)",
        }}
      />
    </span>
  </span>
);

const Code = ({
  doc,
  row,
  marker,
}: {
  doc: TestDocument;
  row: TestRow;
  marker?: string;
}): ReactNode => (
  <div className="code-body">
    {marker !== undefined && <span className="marker">{marker}</span>}
    <span
      dangerouslySetInnerHTML={{
        __html: row.html ?? escape(doc.lines[(row.neu ?? row.old)! - 1]!),
      }}
    />
    {row.noteForm && <OpenNoteForm />}
  </div>
);

const frameOf = ({ frame }: TestRow) =>
  frame && { "data-move-key": "move", "data-move-frame": frame };

const Half = ({ doc, row, side }: { doc: TestDocument; row: TestRow; side: Side }): ReactNode => {
  const line = side === "LEFT" ? row.old : row.neu;
  const half = side.toLowerCase();
  if (line === undefined) {
    return (
      <>
        <td className={`num empty ${half}`} data-side={side} />
        <td data-blank-cell className={`code empty ${half}`} data-side={side} />
      </>
    );
  }
  const tone = toneOf(row);
  const { state, reviewed } = row;
  return (
    <>
      <td
        className={`num ${tone} ${state === "range-selected" ? state : ""}`}
        data-side={side}
        data-reviewed={reviewed}
        {...frameOf(row)}
      >
        {line}
      </td>
      <td
        data-code-cell
        className={`code ${tone} ${half} ${state === "draft-range" ? state : ""}`}
        data-side={side}
        data-reviewed={reviewed}
        {...frameOf(row)}
      >
        <Code doc={doc} row={row} />
      </td>
    </>
  );
};

const Row = ({ doc, row }: { doc: TestDocument; row: TestRow }): ReactNode => {
  const frame = frameOf(row);
  const unified = doc.view === "unified";
  const tone = toneOf(row);
  return (
    <tr
      className={unified ? `${tone} ${row.state ?? ""}` : row.state === "focus" ? "focus" : ""}
      data-reviewed={unified ? row.reviewed : undefined}
      data-left-key={row.old && `LEFT:${row.old}`}
      data-right-key={row.neu && `RIGHT:${row.neu}`}
    >
      {!unified ? (
        <>
          <Half doc={doc} row={row} side="LEFT" />
          <td data-move-lane="" />
          <Half doc={doc} row={row} side="RIGHT" />
        </>
      ) : (
        <>
          <td className={`num ${tone}`} data-side="LEFT" {...frame}>
            {row.old}
          </td>
          <td className={`num ${tone}`} data-side="RIGHT" {...frame}>
            {row.neu}
          </td>
          <td data-code-cell className="code" {...frame}>
            <Code doc={doc} row={row} marker={tone === "add" ? "+" : tone === "del" ? "-" : " "} />
          </td>
        </>
      )}
    </tr>
  );
};

const sideLines = ({ rows }: TestDocument, side: "old" | "neu"): number[] =>
  rows.flatMap((row) => (typeof row === "object" && row[side] ? [row[side]] : []));

const Pane = ({ doc }: { doc: TestDocument }): ReactNode => (
  <div className="diff" data-diff-root="" style={{ width: doc.width, overflow: "auto" }}>
    <div className="diff-table-wrap">
      <table
        className={`diff-table${doc.wrap ? "" : " nowrap"}${doc.view === "split" ? " split" : ""}`}
        data-path={PATH}
      >
        <colgroup>
          <col style={{ width: 56 }} />
          <col style={doc.view === "split" ? undefined : { width: 56 }} />
          {doc.view === "split" && <col style={{ width: 16 }} />}
          {doc.view === "split" && <col style={{ width: 56 }} />}
          <col />
        </colgroup>
        <tbody
          data-left-max={Math.max(...sideLines(doc, "old"))}
          data-right-max={Math.max(...sideLines(doc, "neu"))}
          data-left-range={`${Math.min(...sideLines(doc, "old"))}-${Math.max(...sideLines(doc, "old"))}`}
          data-right-range={`${Math.min(...sideLines(doc, "neu"))}-${Math.max(...sideLines(doc, "neu"))}`}
        >
          {doc.rows.map((row, index) =>
            row === "comment" ? (
              <tr key={index} className="comment-row">
                <td colSpan={doc.view === "split" ? 5 : 3}>
                  <div style={{ height: 60 }}>A comment</div>
                </td>
              </tr>
            ) : (
              <Row key={index} doc={doc} row={row} />
            ),
          )}
        </tbody>
      </table>
    </div>
  </div>
);

let line: ScopeLineController | null = null;

export const mount = async (doc: TestDocument, theme: "light" | "dark"): Promise<void> => {
  line?.dispose();
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.intraline = doc.outline ? "outline" : "background";
  document.body.style.background = "var(--bg)";
  document.body.replaceChildren(document.createElement("div"));
  const root = createRoot(document.body.firstElementChild!);
  flushSync(() => root.render(<Pane doc={doc} />));
  const blocks = blockTable([doc.block]);
  line = createScopeLine(
    pane(),
    () => blocks,
    (_path, _side, at) => doc.lines[at - 1] ?? null,
  );
  await document.fonts.ready;
};

const pane = (): HTMLElement => document.querySelector<HTMLElement>("[data-diff-root]")!;

/** The next frame has been laid out and painted. */
const painting = async (): Promise<void> => {
  for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
};

export const point = async (side: Side, at: number): Promise<void> => {
  line!.pointAt({ path: PATH, side, line: at });
  await painting();
};

export const resizePane = async (width: number): Promise<void> => {
  pane().style.width = `${width}px`;
  await painting();
};

const table = (): HTMLTableElement => document.querySelector("table[data-path]")!;
const isSplit = (): boolean => table().classList.contains("split");

/** Scrolls the code sideways, as the pane's scrollbars do. */
export const scrollSideways = (px: number): void => {
  if (isSplit()) {
    pane().style.setProperty("--split-scroll-left", `${px}px`);
    pane().style.setProperty("--split-scroll-right", `${px}px`);
  } else pane().scrollLeft = px;
};

const boxOf = ({ left, top, right, bottom }: DOMRect): Box => ({ left, top, right, bottom });

const cellOf = (index: number, side: Side): Element => {
  const row = document.querySelectorAll("tbody > tr")[index]!;
  return (
    row.querySelector(`:is([data-code-cell], [data-blank-cell])[data-side="${side}"]`) ??
    row.querySelector("[data-code-cell], [colspan]")!
  );
};

export const cellBox = (index: number, side: Side): Box =>
  boxOf(cellOf(index, side).getBoundingClientRect());

/** Where the browser puts `text` in the row, its first occurrence. */
export const textBox = (index: number, side: Side, text: string): Box => {
  const walker = document.createTreeWalker(
    // After the +/- marker, in unified.
    cellOf(index, side).firstElementChild!.children[isSplit() ? 0 : 1]!,
    NodeFilter.SHOW_TEXT,
  );
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const from = node.textContent!.indexOf(text);
    if (from < 0) continue;
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(node, from + text.length);
    return boxOf(range.getClientRects()[0]!);
  }
  throw new Error(`No ${text} in row ${index}`);
};

/** Whether the open note form is what shows at every corner of its box and in its middle. */
export const noteFormShows = (): boolean => {
  const form = document.querySelector("[data-note-popover]")!;
  const { left, top, right, bottom } = form.getBoundingClientRect();
  return [
    [left + 1, top + 1],
    [right - 1, top + 1],
    [left + 1, bottom - 1],
    [right - 1, bottom - 1],
    [(left + right) / 2, (top + bottom) / 2],
  ].every(([x, y]) => document.elementFromPoint(x!, y!) === form);
};

/** The width of a character in the code's font. */
export const charWidth = (): number => {
  const probe = document.createElement("span");
  probe.style.cssText = "position: absolute; width: 100ch";
  table().parentElement!.append(probe);
  probe.style.font = getComputedStyle(table()).font;
  const { width } = probe.getBoundingClientRect();
  probe.remove();
  return width / 100;
};

/* ------------------------------------------------------------ what is painted */

let before: ImageData;
let after: ImageData;

const read = async (png: string): Promise<ImageData> => {
  const bitmap = await createImageBitmap(
    await (await fetch(`data:image/png;base64,${png}`)).blob(),
  );
  const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
  context.drawImage(bitmap, 0, 0);
  return context.getImageData(0, 0, bitmap.width, bitmap.height);
};

/** Takes two screenshots of the page, for the questions below. */
export const compare = async (first: string, second: string): Promise<void> => {
  [before, after] = await Promise.all([read(first), read(second)]);
};

const pixel = ({ data, width }: ImageData, x: number, y: number): string =>
  data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3).join();

/**
 * Whether a pixel changed. By more than two steps of a channel: blending rounds the soft corners of
 * a mark's fill the other way at times, which nobody can see.
 */
const changed = (x: number, y: number): boolean => {
  const at = (y * after.width + x) * 4;
  return [0, 1, 2].some((i) => Math.abs(before.data[at + i]! - after.data[at + i]!) > 2);
};

/** The columns of the box, as far as it is on screen, that changed, with how many of their pixels did. */
export const changedColumns = ({ left, top, right, bottom }: Box): [x: number, count: number][] => {
  const columns: [number, number][] = [];
  for (let x = Math.round(left); x < Math.min(Math.round(right), after.width); x++) {
    let count = 0;
    for (let y = Math.round(top); y < Math.round(bottom); y++) {
      if (changed(x, y)) count += 1;
    }
    if (count > 0) columns.push([x, count]);
  }
  return columns;
};

/** The smallest box around the pixels of the box that changed, or null. */
export const changedBox = (box: Box): Box | null => {
  const columns = changedColumns(box);
  if (columns.length === 0) return null;
  const left = columns[0]![0];
  const right = columns.at(-1)![0] + 1;
  const rows: number[] = [];
  for (let y = Math.round(box.top); y < Math.round(box.bottom); y++) {
    for (let x = left; x < right; x++) if (changed(x, y)) rows.push(y);
  }
  return { left, right, top: rows[0]!, bottom: rows.at(-1)! + 1 };
};

/** The colour most pixels of the box have now. */
export const commonColour = ({ left, top, right, bottom }: Box): string => {
  const counts = new Map<string, number>();
  for (let y = Math.ceil(top); y < Math.floor(bottom); y++) {
    for (let x = Math.ceil(left); x < Math.floor(right); x++) {
      const colour = pixel(after, x, y);
      counts.set(colour, (counts.get(colour) ?? 0) + 1);
    }
  }
  return [...counts].toSorted((a, b) => b[1] - a[1])[0]![0];
};

/** The colours the pixels of a column that changed have now. */
export const coloursAt = (x: number, { top, bottom }: Box): string[] => {
  const colours = new Set<string>();
  for (let y = Math.round(top); y < Math.round(bottom); y++) {
    if (changed(x, y)) colours.add(pixel(after, x, y));
  }
  return [...colours];
};

/**
 * How many of a column's pixels are weaker than `colour` (lighter, or darker in the dark theme): a
 * gap in it. And how many are weaker than before: text that it covers.
 */
export const weakerPixels = (
  x: number,
  { top, bottom }: Box,
  colour: string,
): { thanLine: number; thanBefore: number } => {
  const sign = document.documentElement.dataset.theme === "dark" ? -1 : 1;
  const weaker = (a: string, b: string): boolean => {
    const other = b.split(",").map(Number);
    return a.split(",").some((channel, i) => (Number(channel) - other[i]!) * sign > 1);
  };
  let thanLine = 0;
  let thanBefore = 0;
  for (let y = Math.round(top); y < Math.round(bottom); y++) {
    if (weaker(pixel(after, x, y), colour)) thanLine += 1;
    if (weaker(pixel(after, x, y), pixel(before, x, y))) thanBefore += 1;
  }
  return { thanLine, thanBefore };
};

/** A colour as it is painted. */
export const painted = (colour: string): string => {
  const probe = document.createElement("i");
  probe.style.color = colour;
  document.body.append(probe);
  const context = new OffscreenCanvas(1, 1).getContext("2d")!;
  context.fillStyle = getComputedStyle(probe).color;
  probe.remove();
  context.fillRect(0, 0, 1, 1);
  return pixel(context.getImageData(0, 0, 1, 1), 0, 0);
};
