import type { BlockKind, CodeBlock, Side } from "@purr/api-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The highlighter's and the block extractor's own answers (test/blocksExtract.test.ts pins them).
import crlf from "../../../test/fixtures/crlfBlocks.json";
import oneLine from "../../../test/fixtures/oneLineBlocks.json";

import { fakeLayout, type FakeLayout } from "../test/scopeBrackets.ts";
import { blockTable } from "./blockTable.ts";
import { buildChunks, chunkAttributes } from "./largeDiff.ts";
import { decodeHtmlText } from "./markRanges.ts";
import {
  createScopeLine,
  pointedAt,
  spotAt,
  type ScopeLineController,
  type ScopeSpot,
} from "./scopeLine.ts";

const PATH = 'src/"odd".ts';

const block = (
  kind: BlockKind,
  start: number,
  close: number,
  parent: number | null,
  marks?: [number, number],
): CodeBlock => ({
  kind,
  start: { line: start, column: 0 },
  openerEnd: { line: start, column: 1 },
  close,
  parent,
  ...(marks && {
    marks: [
      { line: start, column: marks[0], length: 1 },
      { line: close, column: marks[1], length: 1 },
    ],
  }),
});

const SOURCE = [
  "function a() {",
  "\tif (x) {",
  "\t\tb();",
  "\t\tc();",
  "\t}",
  "\td();",
  "}",
  "after();",
];
const BLOCKS = [block("function", 1, 7, null, [13, 0]), block("if", 2, 5, 0, [8, 1])];

type Row = { old?: number; neu?: number; text?: string } | "head" | "comment" | "gap";

const code = (text: string): string =>
  `<div class="code-body"><span class="marker"> </span><span>${text}</span></div>`;

const unifiedRow = (row: Row): string => {
  if (row === "head") return `<tr data-hunk-head=""><td>@@</td></tr>`;
  if (row === "comment") return `<tr><td>a comment</td></tr>`;
  if (row === "gap") return `<tr data-place-placeholder=""><td></td></tr>`;
  const { old, neu, text = SOURCE[(neu ?? old)! - 1]! } = row;
  const keys = `${old ? ` data-left-key="LEFT:${old}"` : ""}${neu ? ` data-right-key="RIGHT:${neu}"` : ""}`;
  return `<tr${keys}><td data-side="LEFT"></td><td data-side="RIGHT"></td><td data-code-cell>${code(text)}</td></tr>`;
};

const splitRow = ({ old, neu }: { old?: number; neu?: number }): string => {
  const cell = (side: Side, line?: number): string =>
    `<td data-side="${side}"></td><td data-side="${side}"${line ? " data-code-cell" : " data-blank-cell"}>${line ? code(SOURCE[line - 1]!) : ""}</td>`;
  return `<tr${old ? ` data-left-key="LEFT:${old}"` : ""}${neu ? ` data-right-key="RIGHT:${neu}"` : ""}>${cell("LEFT", old)}<td data-move-lane></td>${cell("RIGHT", neu)}</tr>`;
};

const both = (from: number, to: number): { old: number; neu: number }[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ old: from + i, neu: from + i }));

/** A chunk's rows, and what is mounted of them. */
interface Chunk {
  rows: Row[];
  html: string;
}
const chunk = (rows: Row[], html = rows.map(unifiedRow).join("")): Chunk => ({ rows, html });

/** The chunks with the attributes the diff gives them. Each is built as a hunk, to be cut there. */
const chunksHtml = (chunks: Chunk[]): string =>
  buildChunks(
    chunks.map(({ rows }) => rows),
    (row) =>
      typeof row === "object"
        ? { left: row.old ?? null, right: row.neu ?? null }
        : { left: null, right: null },
  )
    .map(({ ranges }, index) => {
      const attributes = Object.entries(chunkAttributes(ranges)).flatMap(([name, value]) =>
        value === undefined ? [] : [`${name}="${value}"`],
      );
      return `<tbody ${attributes.join(" ")}>${chunks[index]!.html}</tbody>`;
    })
    .join("");

let root: HTMLElement;
let line: ScopeLineController;
let blocks: Partial<Record<Side, CodeBlock[]>>;
let layout: FakeLayout;
let source: string[];
const brackets = (): string[] => layout.brackets();

const show = (...chunks: Chunk[]): void => {
  const table = document.createElement("table");
  table.dataset.path = PATH;
  table.innerHTML = chunksHtml(chunks);
  root.replaceChildren(table);
};

const at = (n: number, side: Side = "RIGHT", path = PATH): ScopeSpot => ({ path, side, line: n });

/** The marked rows, as "old|new", and with `:LEFT` or `:RIGHT` for a cell of a split row. */
const marked = (): string[] =>
  [...root.querySelectorAll<HTMLElement>("[data-scope-line]")].map((cell) => {
    const row = cell.closest("tr")!;
    const side = cell.dataset.side;
    return `${row.dataset.leftKey?.slice(5) ?? ""}|${row.dataset.rightKey?.slice(6) ?? ""}${side ? `:${side}` : ""}`;
  });
const columns = (): string[] => [
  ...new Set(
    [...root.querySelectorAll<HTMLElement>("[data-scope-line]")].map((cell) =>
      cell.style.getPropertyValue("--scope-col"),
    ),
  ),
];
const rows = (from: number, to: number): string[] =>
  both(from, to).map(({ old, neu }) => `${old}|${neu}`);

beforeEach(() => {
  layout = fakeLayout();
  root = document.createElement("div");
  document.body.append(root);
  blocks = { RIGHT: BLOCKS, LEFT: BLOCKS };
  source = SOURCE;
  line = createScopeLine(
    root,
    (path, side) => {
      const found = path === PATH ? blocks[side] : undefined;
      return found ? blockTable(found) : null;
    },
    (_path, _side, n) => source[n - 1] ?? "later();",
  );
});
afterEach(() => {
  line.dispose();
  root.remove();
  vi.unstubAllGlobals();
});

describe("the scope line's rows", () => {
  // In unified the +/- marker comes first: it moves unindented code by a column, but a tab ends at
  // the same stop as without it.
  it("run between the opening line and the closing one, at the opening line's indentation", () => {
    show(chunk(both(1, 8)));
    line.pointAt(at(3));
    expect(marked()).toEqual(rows(3, 4));
    expect(columns()).toEqual(["2"]);
    expect(brackets()).toEqual(["RIGHT:2 {", "RIGHT:5 }"]);
    line.pointAt(at(6));
    expect(marked()).toEqual(rows(2, 6));
    expect(columns()).toEqual(["1"]);
    expect(brackets()).toEqual(["RIGHT:1 {", "RIGHT:7 }"]);
    line.pointAt(at(8));
    expect(marked()).toEqual([]);
    expect(brackets()).toEqual([]);
  });

  it.each([
    ["at the edge", ["# One", "", "text", "", "more"], "-1"],
    ["with an ending", ["switch (a) {", "case 1:", "  b();", "  c();", "}"], "-1"],
    ["indented", ["    steps:", "    - a", "    - b", "    - c", "    - d"], "4"],
    ["after a tab", ["\tswitch {", "\tcase a:", "\t\tb()", "\t\tc()", "\t}"], "1"],
    ["after text further in", ["[a]", "  b = 1", "  c = 2", "d = 3", "e = 4"], "-1"],
    ["but not with an ending and code further in", ["f(", "  a,", "b,", "c", "}"], "1"],
    ["but not for a line past the first ones", ["a:", ...Array(60).fill("  b"), "c"], "1"],
  ] as const)("are left of text that isn't indented below its opener: %s", (_, text, column) => {
    source = [...text];
    const marks: [number, number] | undefined = text[4].trim() === "}" ? [0, 0] : undefined;
    blocks = { RIGHT: [block("entry", 1, 5, null, marks)] };
    show(chunk(both(1, 5)));
    line.pointAt(at(3));
    expect(columns()).toEqual([column]);
    // Only the hunk changed, so the line stays where it is.
    show(chunk(both(3, 5)));
    line.repaint();
    expect(columns()).toEqual([column]);
  });

  it("are left of such text in split too, which has no marker before it", () => {
    source = ["# One", "", "text", "more", "end"];
    blocks = { RIGHT: [block("entry", 1, 5, null)] };
    show({ rows: both(1, 5), html: both(1, 5).map(splitRow).join("") });
    line.pointAt(at(3));
    expect(columns()).toEqual(["-1"]);
  });

  it("write nothing while the pointer moves within one block", async () => {
    show(chunk(both(1, 8)));
    line.pointAt(at(3));
    const writes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => writes.push(...records));
    observer.observe(root, {
      attributes: true,
      childList: true,
      characterData: true,
      subtree: true,
    });
    line.pointAt(at(4));
    line.pointAt(at(5));
    line.pointAt(at(2));
    line.repaint();
    await Promise.resolve();
    expect(writes).toEqual([]);
    line.pointAt(at(6));
    await Promise.resolve();
    expect(writes.length).toBeGreaterThan(0);
    observer.disconnect();
  });

  it("never include comments, gaps and hunk headers", () => {
    show(chunk(["head", ...both(1, 3), "comment", "gap", ...both(4, 8)]));
    line.pointAt(at(3));
    expect(marked()).toEqual(rows(3, 4));
    expect(root.querySelectorAll("tr:not([data-right-key]) [data-scope-line]")).toHaveLength(0);
  });

  it("run to the edge of the hunk when an end is outside it", () => {
    show(chunk(["head", ...both(3, 4)]), chunk(["head", { old: 90, neu: 90, text: "far();" }]));
    line.pointAt(at(3));
    expect(marked()).toEqual(rows(3, 4));
    // The opening line isn't in the diff; its indentation still is what the line stands at.
    expect(columns()).toEqual(["2"]);
    expect(brackets()).toEqual([]);
  });

  it("include, in unified, the other side's rows between two of the block's", () => {
    const gone = (old: number): Row => ({ old, text: "gone();" });
    show(
      chunk([
        "head",
        { old: 1, neu: 1 },
        gone(2),
        { old: 3, neu: 2 },
        gone(4),
        { old: 5, neu: 3 },
        { old: 6, neu: 4 },
        { old: 7, neu: 5 },
        gone(8),
        { old: 9, neu: 6 },
      ]),
    );
    line.pointAt(at(3));
    expect(marked()).toEqual(["4|", "5|3", "6|4"]);
  });

  it("include the other side's rows at a hunk's edges only when the block goes on past them", () => {
    const gone = (old: number): Row => ({ old, text: "gone();" });
    show(
      chunk(["head", gone(2), gone(3), { old: 4, neu: 3 }, gone(5)]),
      chunk(["head", gone(40), { old: 41, neu: 40, text: "far();" }]),
    );
    line.pointAt(at(3));
    expect(marked()).toEqual(["2|", "3|", "4|3", "5|"]);
    show(chunk(["head", gone(2), { old: 3, neu: 2 }, { old: 4, neu: 3 }]));
    line.repaint();
    expect(marked()).toEqual(["4|3"]);
  });

  it("know where a chunk of only the other side's rows is, past chunks that aren't mounted", () => {
    const gone = (old: number): Row => ({ old, text: "gone();" });
    show(
      chunk(["head", ...both(1, 3)], unifiedRow("head") + unifiedRow("gap")),
      chunk([gone(4), gone(5)]),
      chunk([{ old: 6, neu: 4 }], unifiedRow("gap")),
      chunk([{ old: 7, neu: 5 }, gone(8)]),
    );
    line.focusOn(at(4));
    expect(marked()).toEqual(["4|", "5|"]);
    // With no line of the new side after it in the hunk, only the chunk above tells.
    show(
      chunk(["head", ...both(1, 3)], unifiedRow("head") + unifiedRow("gap")),
      chunk([gone(4), gone(5)]),
    );
    line.repaint();
    expect(marked()).toEqual(["4|", "5|"]);
  });

  it("take in chunks of the other side's rows alone at the top of a hunk inside the block", () => {
    const gone = (old: number): Row => ({ old, text: "gone();" });
    const hunk = [chunk(["head", gone(12)]), chunk([gone(13)]), chunk([{ old: 14, neu: 4 }])];
    show(chunk(["head", { old: 8, neu: 1, text: SOURCE[0]! }, gone(9)]), ...hunk);
    line.pointAt(at(4));
    expect(marked()).toEqual(["12|", "13|", "14|4"]);
  });

  it.each(["LEFT", "RIGHT"] as const)(
    "are found beside chunks of the other side's rows alone: %s",
    (side) => {
      const [here, there] = side === "LEFT" ? (["old", "neu"] as const) : (["neu", "old"] as const);
      const lines = (from: number, to: number): number[] => both(from, to).map(({ old }) => old);
      const pairs = (all: { old?: number; neu?: number }[], head = ""): Chunk =>
        chunk(all, head + all.map(splitRow).join(""));
      const others = (from: number, to: number, head?: string): Chunk =>
        pairs(
          lines(from, to).map((n) => ({ [there]: n })),
          head,
        );
      const shared = (from: number, to: number, shift: number, head?: string): Chunk =>
        pairs(
          lines(from, to).map((n) => ({ [here]: n, [there]: n + shift })),
          head,
        );
      const head = unifiedRow("head");
      blocks = { [side]: BLOCKS };
      // Above the block, through it and below it.
      show(
        others(1, 50, head),
        others(51, 60),
        shared(1, 3, 60),
        others(64, 113),
        shared(4, 8, 110),
        others(200, 249, head),
        shared(90, 95, 200, head),
      );
      const marks = (): (string | undefined)[] =>
        [...root.querySelectorAll<HTMLElement>("[data-scope-line]")].map((cell) => {
          expect(cell.dataset.side).toBe(side);
          const { leftKey, rightKey } = cell.closest("tr")!.dataset;
          return side === "LEFT" ? leftKey : rightKey;
        });
      const expected = [`${side}:3`, ...Array.from({ length: 50 }, () => undefined), `${side}:4`];
      line.pointAt(at(3, side));
      expect(marks()).toEqual(expected);
      expect(brackets()).toHaveLength(2);
      // The pointed row is still there, so the pointer keeps its block.
      line.repaint();
      expect(marks()).toEqual(expected);
    },
  );

  it("are the pointed side's alone in split", () => {
    show(chunk(both(1, 8), both(1, 8).map(splitRow).join("")));
    line.pointAt(at(3, "LEFT"));
    expect(marked()).toEqual(rows(3, 4).map((row) => `${row}:LEFT`));
    expect(columns()).toEqual(["2"]);
    line.pointAt(at(1, "LEFT"));
    expect(columns()).toEqual(["0"]);
    line.pointAt(at(3, "RIGHT"));
    expect(marked()).toEqual(rows(3, 4).map((row) => `${row}:RIGHT`));
  });

  it("go on, in split, over the blanks beside the other side's lines", () => {
    const pairs = [
      { old: 1, neu: 1 },
      { old: 2, neu: 2 },
      { old: 3 },
      { old: 4, neu: 3 },
      { old: 5, neu: 4 },
      { old: 6 },
      { old: 7, neu: 5 },
      { old: 8 },
    ];
    show(chunk(pairs, pairs.map(splitRow).join("")));
    line.pointAt(at(3));
    expect(marked()).toEqual(["3|", "4|3", "5|4", "6|"].map((row) => `${row}:RIGHT`));
  });

  it("start after an opener of several lines", () => {
    blocks = { RIGHT: [{ ...BLOCKS[0]!, openerEnd: { line: 3, column: 1 } }] };
    show(chunk(both(1, 8)));
    line.pointAt(at(5));
    expect(marked()).toEqual(rows(4, 6));
  });

  it("are none, with the brackets still marked, when the ends are neighbours", () => {
    blocks = { RIGHT: [block("function", 1, 7, null, [13, 0]), block("if", 4, 5, 0, [2, 1])] };
    show(chunk(both(1, 8)));
    line.pointAt(at(4));
    expect(marked()).toEqual([]);
    expect(brackets()).toEqual(["RIGHT:4 c", "RIGHT:5 }"]);
  });

  it("are the pointed file's alone", () => {
    show(chunk(both(1, 8)));
    const other = document.createElement("table");
    other.dataset.path = "other.ts";
    other.innerHTML = chunksHtml([chunk(both(1, 8))]);
    root.prepend(other);
    line.pointAt(at(3));
    expect(other.querySelectorAll("[data-scope-line]")).toHaveLength(0);
    line.pointAt(at(3, "RIGHT", "other.ts"));
    expect(marked()).toEqual([]);
  });
});

describe("which line the scope line follows", () => {
  beforeEach(() => show(chunk(both(1, 8))));

  it("is the pointer's or the focused one, whichever moved last", () => {
    line.pointAt(at(3));
    line.focusOn(at(6));
    expect(marked()).toEqual(rows(2, 6));
    line.pointAt(at(4));
    expect(marked()).toEqual(rows(3, 4));
    line.focusOn(at(7));
    expect(marked()).toEqual(rows(2, 6));
  });

  it("is the focused one again when the pointer leaves, else none", () => {
    line.focusOn(at(6));
    line.pointAt(at(3));
    line.pointAt(null);
    expect(marked()).toEqual(rows(2, 6));
    line.focusOn(null);
    expect(marked()).toEqual([]);
    line.pointAt(at(3));
    line.pointAt(null);
    expect(marked()).toEqual([]);
  });

  it("is the pointer's again when the focus goes", () => {
    line.pointAt(at(3));
    line.focusOn(at(6));
    line.focusOn(null);
    expect(marked()).toEqual(rows(3, 4));
  });

  it("is, in unified, the new side's for a focused old line that is still there", () => {
    blocks = { RIGHT: BLOCKS };
    line.focusOn(at(3, "LEFT"));
    expect(marked()).toEqual(rows(3, 4));
  });

  it("is looked up once while the pointer stays on it", () => {
    const lookups = vi.spyOn(blockTable(BLOCKS), "scopeAt");
    line.pointAt(at(3));
    line.pointAt(at(3));
    expect(lookups).toHaveBeenCalledTimes(1);
    // The focus takes over in between, so the same line counts again.
    line.focusOn(at(6));
    line.pointAt(at(3));
    expect(marked()).toEqual(rows(3, 4));
    lookups.mockRestore();
  });

  it("is the new side's when an old line pointed at in split is shown in unified", () => {
    blocks = { RIGHT: BLOCKS };
    show(chunk(both(1, 8), both(1, 8).map(splitRow).join("")));
    line.pointAt(at(3, "LEFT"));
    expect(marked()).toEqual([]);
    show(chunk(both(1, 8)));
    line.repaint();
    expect(marked()).toEqual(rows(3, 4));
  });

  it("doesn't change while scrolling, then is the one under the pointer", () => {
    line.pointAt(at(3));
    line.scrollStarted();
    line.pointAt(at(6));
    line.pointAt(null);
    expect(marked()).toEqual(rows(3, 4));
    // The block's ends are recycled, and come back.
    show(chunk(both(1, 8), unifiedRow("gap")));
    line.repaint();
    expect(marked()).toEqual([]);
    show(chunk(both(1, 8)));
    line.repaint();
    expect(marked()).toEqual(rows(3, 4));
    line.scrollSettled(at(6));
    expect(marked()).toEqual(rows(2, 6));
  });

  it("stays the focused one when a scroll settles, if that was in charge", () => {
    line.pointAt(at(3));
    line.focusOn(at(6));
    line.scrollStarted();
    line.scrollSettled(at(3));
    expect(marked()).toEqual(rows(2, 6));
  });

  it("is none when a scroll settles with the pointer gone", () => {
    line.pointAt(at(3));
    line.scrollStarted();
    line.scrollSettled(null);
    expect(marked()).toEqual([]);
  });

  it("follows the keyboard during a scroll", () => {
    line.focusOn(at(3));
    line.scrollStarted();
    line.focusOn(at(6));
    expect(marked()).toEqual(rows(2, 6));
  });
});

describe("the pointer off the code", () => {
  beforeEach(() => {
    show(chunk(both(1, 8)));
    line.focusOn(at(6));
    line.pointAt(at(3));
  });

  it("goes back to the focused line over a cell with no line, and stays between lines", () => {
    line.pointAt("between");
    expect(marked()).toEqual(rows(3, 4));
    line.pointAt(null);
    expect(marked()).toEqual(rows(2, 6));
  });

  it("follows the same rule once a scroll settles", () => {
    line.scrollStarted();
    line.scrollSettled("between");
    expect(marked()).toEqual(rows(3, 4));
    line.scrollStarted();
    line.scrollSettled(null);
    expect(marked()).toEqual(rows(2, 6));
  });

  it("goes back to the focused line when its row is replaced by others", () => {
    show(chunk([...both(1, 2), ...both(4, 8)]));
    line.repaint();
    expect(marked()).toEqual(["2|2", "4|4", "5|5", "6|6"]);
  });

  it("goes back when a scroll left its row behind and settles over a comment", () => {
    line.scrollStarted();
    show(chunk([...both(1, 2), "comment", ...both(4, 8)]));
    line.repaint();
    line.scrollSettled("between");
    expect(marked()).toEqual(["2|2", "4|4", "5|5", "6|6"]);
  });
});

describe("a file of many hunks", () => {
  const HUNKS = 2000;
  /** Ten lines apart. Those around the block have a deleted line's own chunk in the middle. */
  const hunk = (n: number): Chunk[] =>
    Math.abs(n - 1500) > 3
      ? [chunk(["head", { old: n * 10 + 1, neu: n * 10 + 1, text: "a" }])]
      : [
          chunk(["head", { old: n * 10 + 1, neu: n * 10 + 1, text: "a" }]),
          chunk([{ old: n * 10 + 2, text: "gone" }]),
          chunk([{ old: n * 10 + 3, neu: n * 10 + 2, text: "b" }]),
        ];
  const chunksReadBy = (act: () => void): number => {
    const reads = [
      vi.spyOn(HTMLTableSectionElement.prototype, "rows", "get"),
      vi.spyOn(Element.prototype, "getAttribute"),
    ];
    act();
    const read = reads.flatMap((spy) => spy.mock.contexts);
    for (const spy of reads) spy.mockRestore();
    return new Set(read.filter((element) => element instanceof HTMLTableSectionElement)).size;
  };

  it("has only the block's chunks visited, wherever it is", () => {
    blocks = { RIGHT: [block("if", 15001, 15012, null)] };
    show(...Array.from({ length: HUNKS }, (_, n) => hunk(n)).flat());
    // Two searches (the opening line and the pointed row's) of some 2,000 chunks, and the block's six.
    expect(chunksReadBy(() => line.pointAt(at(15002)))).toBeLessThan(40);
    expect(marked()).toEqual(["15002|", "15003|15002", "15011|15011", "15012|", "15013|15012"]);
    expect(chunksReadBy(() => line.repaint())).toBeLessThan(40);
  });
});

describe("repainting the scope line", () => {
  it("happens for the shown file's blocks, not another's", () => {
    show(chunk(both(1, 8)));
    line.pointAt(at(3));
    const lookups = vi.spyOn(blockTable(BLOCKS), "scopeAt");
    line.published("other.ts");
    expect(lookups).not.toHaveBeenCalled();
    line.published(PATH);
    expect(lookups).toHaveBeenCalledTimes(1);
    lookups.mockRestore();
  });

  it("draws the current block when its blocks arrive late", () => {
    blocks = {};
    show(chunk(both(1, 8)));
    line.pointAt(at(3));
    expect(marked()).toEqual([]);
    blocks = { RIGHT: BLOCKS };
    line.repaint();
    expect(marked()).toEqual(rows(3, 4));
  });

  it("paints rows mounted later", () => {
    show(chunk(both(1, 3)), chunk(both(4, 8), unifiedRow("gap")));
    line.pointAt(at(3));
    expect(marked()).toEqual(rows(3, 3));
    show(chunk(both(1, 3)), chunk(both(4, 8)));
    line.repaint();
    expect(marked()).toEqual(rows(3, 4));
  });

  it("clears a row that now shows another line", () => {
    show(chunk(both(1, 8)));
    line.pointAt(at(3));
    const row = root.querySelector<HTMLElement>('[data-right-key="RIGHT:3"]')!;
    row.dataset.rightKey = "RIGHT:80";
    line.repaint();
    expect(row.querySelector("[data-scope-line]")).toBeNull();
  });

  it("finds the brackets again in replaced HTML, and keeps none of a row that left", () => {
    show(chunk(both(1, 8)));
    line.pointAt(at(3));
    expect(brackets()).toEqual(["RIGHT:2 {", "RIGHT:5 }"]);
    const text = root.querySelector('[data-right-key="RIGHT:2"] .code-body > span:last-child')!;
    text.innerHTML = '\t<b>if</b> (x) <i class="p">{</i>';
    const reads = layout.reads();
    line.repaint();
    expect(brackets()).toEqual(["RIGHT:2 {", "RIGHT:5 }"]);
    expect(layout.reads()).toBe(reads + 2);
    root.querySelector('[data-right-key="RIGHT:5"]')!.remove();
    line.repaint();
    expect(brackets()).toEqual(["RIGHT:2 {"]);
  });

  it("heeds changes to the shown file's code only, and its table going", async () => {
    show(chunk(both(1, 8)));
    const other = document.createElement("table");
    other.dataset.path = "other.ts";
    other.innerHTML = chunksHtml([chunk(both(1, 8))]);
    root.append(other);
    line.pointAt(at(3));
    const lookups = vi.spyOn(blockTable(BLOCKS), "scopeAt");
    const observer = new MutationObserver((records) => line.changed(records));
    observer.observe(root, { childList: true, subtree: true });
    const changeIn = async (parent: Element): Promise<number> => {
      lookups.mockClear();
      parent.append(document.createElement("i"));
      await Promise.resolve();
      return lookups.mock.calls.length;
    };
    const table = root.querySelector("table")!;
    expect(await changeIn(other.querySelector("[data-code-cell]")!)).toBe(0);
    expect(await changeIn(root)).toBe(0);
    expect(await changeIn(table.querySelector('[data-side="LEFT"]')!)).toBe(0);
    expect(await changeIn(table.querySelector("[data-code-cell]")!)).toBe(1);
    expect(await changeIn(table.tBodies[0]!)).toBe(1);
    table.remove();
    await Promise.resolve();
    expect(brackets()).toEqual([]);
    observer.disconnect();
    lookups.mockRestore();
  });

  it("leaves nothing behind when disposed", () => {
    show(chunk(both(1, 8)));
    line.pointAt(at(3));
    line.dispose();
    expect(marked()).toEqual([]);
    expect(root.querySelector("[style*=scope], [style*=bracket]")).toBeNull();
    expect(brackets()).toEqual([]);
  });
});

describe("the scope line's brackets", () => {
  const withOpener = (html: string): void => {
    show(chunk(both(1, 8)));
    root.querySelector('[data-right-key="RIGHT:2"] .code-body > span:last-child')!.innerHTML = html;
    line.pointAt(at(3));
  };

  const showAnswer = (answer: typeof crlf | typeof oneLine): void => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON widens the literals
    const found = blockTable(answer.blocks as CodeBlock[]);
    line.dispose();
    line = createScopeLine(
      root,
      () => found,
      (_path, _side, n) => decodeHtmlText(answer.lines[n - 1]!),
    );
    show(chunk(answer.lines.map((html, i) => ({ old: i + 1, neu: i + 1, text: html }))));
  };

  it("are both marked when they are on one line", () => {
    showAnswer(oneLine);
    line.pointAt(at(1));
    expect(brackets()).toEqual(["RIGHT:2 {", "RIGHT:2 }"]);
    expect(layout.reads()).toBe(2);
    line.pointAt(at(4));
    expect(brackets()).toEqual(["RIGHT:5 {", "RIGHT:5 }"]);
    line.pointAt(null);
    expect(brackets()).toEqual([]);
    expect(root.querySelector("[style*=bracket]")).toBeNull();
  });

  it("are marked one at a time when the other on the line can't be", () => {
    showAnswer(oneLine);
    line.pointAt(at(1));
    const [opening, closing] = ["RIGHT:2 {", "RIGHT:2 }"];
    expect(brackets()).toEqual([opening, closing]);
    const cell = root.querySelector<HTMLElement>("[data-scope-bracket]")!;
    const broken = [new DOMRect(200, 3, 10, 14), new DOMRect(0, 23, 10, 14)];
    // Offset 7 is the opening bracket's.
    for (const [bad, left] of [
      [true, closing],
      [false, opening],
    ] as const) {
      layout.boxes = (range) =>
        (range.startOffset === 7) === bad
          ? broken
          : [new DOMRect(range.startOffset === 7 ? 70 : 150, 3, 10, 14)];
      layout.frame("resized");
      expect(brackets()).toEqual([left]);
      expect(cell.getAttribute("style")).not.toContain("bracket-2");
    }
    layout.boxes = null;
    layout.frame("resized");
    expect(brackets()).toEqual([opening, closing]);
    // A find match over one of them; the other keeps its box, also while scrolling.
    const text = cell.querySelector(".code-body > span:last-child")!;
    text.innerHTML = text.innerHTML.replace("{", '<mark class="find-match">{</mark>');
    line.scrollStarted();
    line.repaint();
    expect(brackets()).toEqual([closing]);
  });

  it("are left to a find match or a matching word that covers them", () => {
    withOpener('\tif (x) <mark class="find-match"><b>{</b></mark>');
    expect(brackets()).toEqual(["RIGHT:5 }"]);
  });

  it("are marked inside a changed word", () => {
    withOpener('\tif (x) <mark class="intraline">{</mark>');
    expect(brackets()).toEqual(["RIGHT:2 {", "RIGHT:5 }"]);
  });

  it("are marked in a CRLF file, whose lines end in \\r in the answer and \\n in the DOM", () => {
    expect(decodeHtmlText(crlf.lines[1]!)).toBe("  if (ok) {\r");
    showAnswer(crlf);
    line.pointAt(at(3));
    expect(marked()).toEqual(rows(3, 3));
    expect(brackets()).toEqual(["RIGHT:2 {", "RIGHT:4 }"]);
  });

  it("are not guessed in a row showing other text than the block's side has", () => {
    withOpener("    if (x) {");
    expect(brackets()).toEqual(["RIGHT:5 }"]);
    expect(marked()).toEqual(rows(3, 4));
  });

  it("may be missing, as in Python", () => {
    blocks = { RIGHT: [block("function", 1, 7, null)] };
    show(chunk(both(1, 8)));
    line.pointAt(at(3));
    // Without a closing token, the last line is one of the block's own.
    expect(marked()).toEqual(rows(2, 7));
    expect(brackets()).toEqual([]);
  });

  it("are measured after the frame's layout, never in the pointer's event", () => {
    show(chunk(both(1, 8)));
    line.pointAt(at(3));
    expect(layout.reads()).toBe(0);
    expect(brackets()).toHaveLength(2);
    expect(layout.reads()).toBe(2);
    line.pointAt(at(6));
    // Those of the block that was left go at once.
    expect(root.querySelector("[data-scope-bracket]")).toBeNull();
    expect(layout.reads()).toBe(2);
  });

  it("are not measured during a scroll, but once it settles", () => {
    show(chunk(both(1, 8)));
    line.scrollStarted();
    line.focusOn(at(3));
    expect(marked()).toEqual(rows(3, 4));
    expect(brackets()).toEqual([]);
    expect(layout.reads()).toBe(0);
    line.scrollSettled(null);
    expect(brackets()).toEqual(["RIGHT:2 {", "RIGHT:5 }"]);
  });

  it("move with their text when the width changes", () => {
    show(chunk(both(1, 8)));
    line.pointAt(at(3));
    expect(brackets()).toHaveLength(2);
    layout.boxes = () => [new DOMRect(40, 23, 10, 14)];
    layout.frame("resized");
    const cell = root.querySelector<HTMLElement>("[data-scope-bracket]")!;
    expect(cell.style.getPropertyValue("--bracket-x")).toBe("40px");
    expect(cell.style.getPropertyValue("--bracket-y")).toBe("23px");
    expect(cell.style.getPropertyValue("--bracket-size")).toBe("10px 14px");
  });

  it("have one box over several pieces of text, and none when broken over two lines", () => {
    show(chunk(both(1, 8)));
    line.pointAt(at(3));
    layout.boxes = () => [new DOMRect(40, 3, 10, 14), new DOMRect(50, 2, 20, 16)];
    layout.frame();
    const cell = root.querySelector<HTMLElement>("[data-scope-bracket]")!;
    expect(cell.style.getPropertyValue("--bracket-x")).toBe("40px");
    expect(cell.style.getPropertyValue("--bracket-size")).toBe("30px 16px");
    layout.boxes = () => [new DOMRect(200, 3, 10, 14), new DOMRect(0, 23, 20, 14)];
    layout.frame("resized");
    expect(root.querySelector("[data-scope-bracket]")).toBeNull();
    expect(cell.style.getPropertyValue("--bracket-x")).toBe("");
  });

  // A closing tag can go on below its first line: `</Box` and then `>`.
  it("end the line where the closing one starts, over blank cells too", () => {
    const [opening, closing] = BLOCKS[1]!.marks!;
    blocks = { RIGHT: [{ ...BLOCKS[1]!, close: 7, marks: [opening, { ...closing, line: 5 }] }] };
    const gone = (old: number): Row => ({ old, text: "gone();" });
    show(chunk([...both(1, 4), { neu: 5 }, gone(5), { neu: 6 }, gone(6), { neu: 7 }, { neu: 8 }]));
    line.pointAt(at(3));
    expect(marked()).toEqual(rows(3, 4));
    expect(brackets()).toEqual(["RIGHT:2 {", "RIGHT:5 }"]);
  });
});

describe("pointedAt", () => {
  const under = (selector: string) => pointedAt(root.querySelector(selector)!);

  it("is between lines on a comment, and no line on a cell without one", () => {
    show(
      chunk(["head", ...both(1, 1), "comment", "gap"]),
      chunk([{ old: 2 }], splitRow({ old: 2 })),
    );
    expect(under('[data-right-key="RIGHT:1"] [data-code-cell]')).toEqual(at(1));
    expect(under("tr:nth-child(3) td")).toBe("between");
    expect(under("[data-hunk-head] td")).toBeNull();
    expect(under("[data-place-placeholder] td")).toBeNull();
    expect(under("[data-blank-cell]")).toBeNull();
    expect(pointedAt(root)).toBe("between");
  });
});

describe("spotAt", () => {
  const under = (selector: string): ScopeSpot | null => spotAt(root.querySelector(selector)!);

  it("is the new side in unified, and the old one for a deleted line", () => {
    show(chunk(["head", { old: 1, neu: 2 }, { old: 3 }, { neu: 4 }, "comment"]));
    expect(under('[data-left-key="LEFT:1"] [data-side="LEFT"]')).toEqual(at(2));
    expect(under('[data-left-key="LEFT:3"] .code-body')).toEqual(at(3, "LEFT"));
    expect(under('[data-right-key="RIGHT:4"] [data-code-cell]')).toEqual(at(4));
    expect(under("[data-hunk-head] td")).toBeNull();
    expect(under("tr:last-child td")).toBeNull();
  });

  it("is the side pointed at in split", () => {
    show(chunk(both(1, 2), splitRow({ old: 1, neu: 2 }) + splitRow({ old: 3 })));
    expect(under('[data-left-key="LEFT:1"] [data-side="LEFT"]')).toEqual(at(1, "LEFT"));
    expect(under('[data-left-key="LEFT:1"] [data-side="RIGHT"] span')).toEqual(at(2));
    expect(under('[data-left-key="LEFT:3"] [data-side="RIGHT"]')).toBeNull();
    expect(under("[data-move-lane]")).toBeNull();
  });
});
