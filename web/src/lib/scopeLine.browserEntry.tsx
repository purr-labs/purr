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
  /** A class for another tint: a draft's, a selection's. */
  readonly tint?: string;
  readonly reviewed?: boolean;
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
  </div>
);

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
  return (
    <>
      <td className={`num ${tone}`} data-side={side}>
        {line}
      </td>
      <td data-code-cell className={`code ${tone} ${half}`} data-side={side}>
        <Code doc={doc} row={row} />
      </td>
    </>
  );
};

const Row = ({ doc, row }: { doc: TestDocument; row: TestRow }): ReactNode => {
  const frame = row.frame && { "data-move-key": "move", "data-move-frame": row.frame };
  const tone = toneOf(row);
  return (
    <tr
      className={doc.view === "unified" ? `${tone} ${row.tint ?? ""}` : undefined}
      data-reviewed={row.reviewed}
      data-left-key={row.old && `LEFT:${row.old}`}
      data-right-key={row.neu && `RIGHT:${row.neu}`}
    >
      {doc.view === "split" ? (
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
        <tbody>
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
  const table = blockTable([doc.block]);
  line = createScopeLine(
    pane(),
    () => table,
    (_path, _side, at) => doc.lines[at - 1] ?? null,
  );
  await document.fonts.ready;
};

const pane = (): HTMLElement => document.querySelector<HTMLElement>("[data-diff-root]")!;

export const point = (side: Side, at: number): void =>
  line!.pointAt({ path: PATH, side, line: at });

/** Scrolls the code sideways, as the pane's scrollbars do. */
export const scrollSideways = (px: number): void => {
  if (document.querySelector("table.split")) {
    pane().style.setProperty("--split-scroll-left", `${px}px`);
    pane().style.setProperty("--split-scroll-right", `${px}px`);
  } else pane().scrollLeft = px;
};

const boxOf = ({ left, top, right, bottom }: DOMRect): Box => ({ left, top, right, bottom });

const cellOf = (index: number, side: Side): Element => {
  const row = document.querySelectorAll("tbody > tr")[index]!;
  return (
    row.querySelector(`td.code[data-side="${side}"]`) ?? row.querySelector("td.code, td[colspan]")!
  );
};

export const cellBox = (index: number, side: Side): Box =>
  boxOf(cellOf(index, side).getBoundingClientRect());

/** Where the browser puts `text` in the row, its first occurrence. */
export const textBox = (index: number, side: Side, text: string): Box => {
  const walker = document.createTreeWalker(
    cellOf(index, side).querySelector(".code-body > span:last-child")!,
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

/** The width of a character in the code's font. */
export const charWidth = (): number => {
  const probe = document.createElement("span");
  probe.style.cssText = "position: absolute; width: 100ch";
  document.querySelector("table.diff-table")!.parentElement!.append(probe);
  probe.style.font = getComputedStyle(document.querySelector("table.diff-table")!).font;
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
 * Whether a pixel changed. By more than one step of a channel: blending rounds the soft corners of
 * a mark's fill the other way at times, which nobody can see.
 */
const changed = (x: number, y: number): boolean => {
  const at = (y * after.width + x) * 4;
  return [0, 1, 2].some((i) => Math.abs(before.data[at + i]! - after.data[at + i]!) > 1);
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
