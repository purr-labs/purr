// @vitest-environment node
// Where the scope line and its bracket marks are painted, in a real browser (headless Chrome over
// CDP): jsdom paints nothing, and a background's place comes from the font, tab stops and
// scrolling. Each answer is the difference between two screenshots, without the line and with it,
// over the real stylesheets, against where the browser puts the text itself.

import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import type { CodeBlock, Side } from "@purr/api-types";
import react from "@vitejs/plugin-react";
import { build, type Rollup } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ChromeClient } from "../../../.smoke/cdp.mjs";
// The block extractor's own answer (test/blocksExtract.test.ts pins it).
import oneLine from "../../../test/fixtures/oneLineBlocks.json";
import { decodeHtmlText } from "./markRanges.ts";
import type { Box, TestDocument, TestRow } from "./scopeLine.browserEntry.tsx";

/** The web package; the suite runs from the repository root (`bun run test:web`). */
const WEB = resolvePath("web");

let chrome: ChromeClient;
let server: Server | undefined;
let sessionId = "";

const evaluate = async <T>(expression: string): Promise<T> => {
  const res = await chrome.send<{
    result?: { value?: T };
    exceptionDetails?: { text: string; exception?: { description?: string } };
  }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the expression's own value
  return res.result?.value as T;
};

const call = <T>(name: string, ...args: unknown[]): Promise<T> =>
  evaluate<T>(`purrScopeTest.${name}(${args.map((arg) => JSON.stringify(arg)).join(", ")})`);

const screenshot = async (): Promise<string> =>
  (await chrome.send<{ data: string }>("Page.captureScreenshot", {}, sessionId)).data;

const both = (from: number, to: number): TestRow[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ old: from + i, neu: from + i }));

/** A block of `lines`, from the first `{` in them to the last `}`, each marked. */
const blockOf = (lines: readonly string[]): CodeBlock => {
  const start = lines.findIndex((line) => line.includes("{"));
  const close = lines.findLastIndex((line) => line.includes("}"));
  const open = lines[start]!.lastIndexOf("{");
  return {
    kind: "if",
    start: { line: start + 1, column: /\S/.exec(lines[start]!)!.index },
    openerEnd: { line: start + 1, column: open + 1 },
    close: close + 1,
    parent: null,
    marks: [
      { line: start + 1, column: open, length: 1 },
      { line: close + 1, column: lines[close]!.indexOf("}"), length: 1 },
    ],
  };
};

const documentOf = (lines: readonly string[], over: Partial<TestDocument> = {}): TestDocument => ({
  view: "unified",
  wrap: true,
  width: 900,
  lines,
  rows: both(1, lines.length),
  block: blockOf(lines),
  ...over,
});

const THEMES = ["light", "dark"] as const;
type Theme = (typeof THEMES)[number];

/** Mounts `doc`, and compares it with itself once `side`'s line `at` is pointed at. */
const draw = async (
  doc: TestDocument,
  theme: Theme,
  at: number,
  { side = "RIGHT", scroll = 0 }: { side?: Side; scroll?: number } = {},
): Promise<void> => {
  await call("mount", doc, theme);
  await call("scrollSideways", scroll);
  const before = await screenshot();
  await call("point", side, at);
  await call("compare", before, await screenshot());
};

const changedIn = async (row: number, side: Side = "RIGHT"): Promise<[number, number][]> =>
  call("changedColumns", await call<Box>("cellBox", row, side));

/** The one column the line is painted in down `rows`, each from top to bottom but under text. */
const lineColumn = async (
  rows: readonly number[],
  theme: Theme,
  { side = "RIGHT", underText = [] }: { side?: Side; underText?: readonly number[] } = {},
): Promise<number> => {
  const muted = await call<string>("painted", "var(--text-muted)");
  const seen = new Set<number>();
  for (const row of rows) {
    const box = await call<Box>("cellBox", row, side);
    const columns = await changedIn(row, side);
    expect(columns, `${theme}: row ${row} has one column of line`).toHaveLength(1);
    const [x, count] = columns[0]!;
    seen.add(x);
    if (underText.includes(row)) continue;
    expect(count, `${theme}: row ${row}, top to bottom`).toBe(Math.round(box.bottom - box.top));
    expect(await call("coloursAt", x, box), `${theme}: row ${row}`).toEqual([muted]);
  }
  expect([...seen], "the rows share the column").toHaveLength(1);
  return [...seen][0]!;
};

/** Expects the line half a character into the column where `opener` starts in `row`. */
const expectInOpenerColumn = async (
  x: number,
  row: number,
  opener: string,
  side: Side = "RIGHT",
): Promise<void> => {
  const { left } = await call<Box>("textBox", row, side, opener);
  const middle = left + (await call<number>("charWidth")) / 2;
  expect(Math.abs(x - middle), `painted at ${x}, for ${middle}`).toBeLessThanOrEqual(1);
};

/** Expects the bracket's box, and nothing else in its cell (or in `within`), to have changed. */
const expectOnlyBracket = async (
  row: number,
  bracket: string,
  side: Side = "RIGHT",
  within?: Box,
): Promise<void> => {
  const box = await call<Box>("textBox", row, side, bracket);
  const changed = await call<Box | null>(
    "changedBox",
    within ?? (await call("cellBox", row, side)),
  );
  expect(changed, `the ${bracket} in row ${row} is marked`).not.toBeNull();
  for (const edge of ["left", "top", "right", "bottom"] as const) {
    expect(Math.abs(changed![edge] - box[edge]), `its ${edge} edge`).toBeLessThanOrEqual(1);
  }
};

/** Expects the bracket's box to be tinted, once, over `fill`. */
const expectBracketTint = async (row: number, bracket: string, fill: string): Promise<void> => {
  const box = await call<Box>("textBox", row, "RIGHT", bracket);
  const colour = await call<string>("commonColour", box);
  const tint = await call<string>("painted", `color-mix(in srgb, var(--text) 22%, ${fill})`);
  const channels = (of: string): number[] => of.split(",").map(Number);
  for (const [i, channel] of channels(colour).entries()) {
    expect(Math.abs(channel - channels(tint)[i]!), `${colour}, for ${tint}`).toBeLessThan(2);
  }
};

beforeAll(async () => {
  const res = await build({
    configFile: false,
    root: WEB,
    publicDir: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": '"development"' },
    build: {
      write: false,
      minify: false,
      lib: {
        entry: join(WEB, "src/lib/scopeLine.browserEntry.tsx"),
        formats: ["iife"],
        name: "purrScopeTest",
        fileName: () => "entry.js",
      },
      rollupOptions: { output: { codeSplitting: false } },
    },
  });
  const result = Array.isArray(res) ? res[0] : res;
  if (!result || !("output" in result)) throw new Error("Expected a RollupOutput");
  const entry = result.output.find((item): item is Rollup.OutputChunk => item.type === "chunk")!;

  const scratchRoot = process.env.PURR_TEST_SCRATCH ?? tmpdir();
  mkdirSync(scratchRoot, { recursive: true });
  chrome = await ChromeClient.launch(mkdtempSync(join(scratchRoot, "purr-scope-line-")));
  ({ sessionId } = await chrome.createTarget());
  await chrome.send("Page.enable", {}, sessionId);
  await chrome.send("Runtime.enable", {}, sessionId);
  const css = ["tokens.css", "families.css", "syntax.css", "diff-canvas.css"]
    .map((name) => readFileSync(join(WEB, "src/styles", name), "utf8"))
    .join("\n");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}\nbody { margin: 0 }</style></head><body></body></html>`;
  server = createServer((_, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("The page has no port");
  const url = `http://127.0.0.1:${address.port}/`;
  await chrome.send("Page.navigate", { url }, sessionId);
  const start = Date.now();
  while ((await evaluate<string>("location.href + document.readyState")) !== `${url}complete`) {
    if (Date.now() - start > 15_000) throw new Error(`${url} did not load`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await evaluate(`${entry.code}\n;globalThis.purrScopeTest = purrScopeTest; 0`);
}, 240_000);

afterAll(async () => {
  await chrome?.close();
  server?.close();
});

describe.each(THEMES)("the scope line as painted, %s", (theme) => {
  const INDENTS: [string, string][] = [
    ["spaces", "      "],
    ["tabs", "\t\t\t"],
    ["a tab after spaces", "   \t"],
  ];
  const nested = (indent: string): string[] => [
    "before();",
    `${indent}if (ready) {`,
    `${indent}\tgo();`,
    "",
    `${indent}\tdone();`,
    `${indent}}`,
    "after();",
  ];

  it.each(INDENTS)(
    "indented with %s: in the opener's column, between its two ends",
    async (_, indent) => {
      for (const view of ["unified", "split"] as const) {
        await draw(documentOf(nested(indent), { view }), theme, 4);
        await expectInOpenerColumn(await lineColumn([2, 3, 4], theme), 1, "if");
        await expectOnlyBracket(1, "{");
        await expectOnlyBracket(5, "}");
        for (const outside of [0, 6]) expect(await changedIn(outside)).toEqual([]);
        if (view === "split") {
          for (let row = 0; row < 7; row++) expect(await changedIn(row, "LEFT")).toEqual([]);
        }
      }
    },
    60_000,
  );

  it("wrapped rows: down all their lines, from an opener that wraps too", async () => {
    const words = "a longer condition than fits here, ".repeat(4);
    const lines = [`    if ("${words}") {`, "", `        go("${words}");`, "    }"];
    for (const view of ["unified", "split"] as const) {
      const doc = documentOf(lines, { view, width: view === "split" ? 1000 : 560 });
      await draw(doc, theme, 2);
      const { top, bottom } = await call<Box>("cellBox", 2, "RIGHT");
      expect(bottom - top).toBeGreaterThanOrEqual(60);
      await expectInOpenerColumn(await lineColumn([1, 2], theme, { underText: [2] }), 0, "if");
      await expectOnlyBracket(0, "{");
      await expectOnlyBracket(3, "}");
    }
  }, 60_000);

  it.each(["unified", "split"] as const)(
    "%s without wrapping: follows the code 200 px sideways",
    async (view) => {
      const indent = " ".repeat(48);
      const long = `${indent}  go("${"long ".repeat(60)}");`;
      const lines = [`${indent}if (ready) {`, "", long, `${indent}}`];
      await draw(documentOf(lines, { view, wrap: false }), theme, 2, { scroll: 200 });
      const { left } = await call<Box>("textBox", 0, "RIGHT", "if");
      const x = await lineColumn([1, 2], theme);
      await expectInOpenerColumn(x, 0, "if");
      await call("scrollSideways", 0);
      expect((await call<Box>("textBox", 0, "RIGHT", "if")).left).toBeCloseTo(left + 200, 0);
    },
    60_000,
  );

  it("split: through the blank cells beside the other side's lines", async () => {
    const lines = nested("  ");
    const rows = [...both(1, 2), { neu: 3 }, { neu: 4 }, { old: 3 }, { old: 4 }, ...both(5, 7)];
    const doc = documentOf(lines, { view: "split", rows });
    for (const side of ["LEFT", "RIGHT"] as const) {
      await draw(doc, theme, 5, { side });
      await expectInOpenerColumn(await lineColumn([2, 3, 4, 5, 6], theme, { side }), 1, "if", side);
    }
  }, 60_000);

  it.each(["unified", "split"] as const)(
    "%s: stops at a comment between the rows and goes on after it",
    async (view) => {
      const rows = [...both(1, 3), "comment" as const, ...both(4, 7)];
      await draw(documentOf(nested("  "), { view, rows }), theme, 4);
      await expectInOpenerColumn(await lineColumn([2, 4, 5], theme), 1, "if");
      expect(await changedIn(3)).toEqual([]);
    },
    60_000,
  );

  it.each([
    ["an emoji of several code points", '  if ("👩‍💻") {'],
    ["a tab inside the line", "  if (a)\t\t{"],
  ])("the bracket after %s is the one marked", async (_, opener) => {
    await draw(documentOf([opener, "    go();", "  }"]), theme, 2);
    await expectOnlyBracket(0, "{");
    await expectOnlyBracket(2, "}");
    await expectBracketTint(0, "{", "var(--bg)");
  });

  const wordy = `  if ("${"some words ".repeat(9)}") {`;

  it("a bracket on a wrapped line's second row is marked there", async () => {
    for (const view of ["unified", "split"] as const) {
      const width = view === "split" ? 1100 : 560;
      await draw(documentOf([wordy, "    go();", "  }"], { view, width }), theme, 2);
      const cell = await call<Box>("cellBox", 0, "RIGHT");
      expect((await call<Box>("textBox", 0, "RIGHT", "{")).top - cell.top).toBeGreaterThan(20);
      await expectOnlyBracket(0, "{");
    }
  }, 60_000);

  it("brackets move with the code sideways, in split too", async () => {
    const indent = " ".repeat(48);
    const lines = [
      `${indent}if (ready) {`,
      `${indent}  go("${"long ".repeat(60)}");`,
      `${indent}}`,
    ];
    for (const view of ["unified", "split"] as const) {
      for (const html of [undefined, `${indent}if (ready) <mark class="intraline">{</mark>`]) {
        const rows = [{ neu: 1, html }, ...both(2, 3)];
        const doc = documentOf(lines, { view, rows, wrap: false });
        await draw(doc, theme, 2, { scroll: 200 });
        await expectOnlyBracket(0, "{");
        await expectOnlyBracket(2, "}");
        // Scrolled on after they were measured.
        await call("mount", doc, theme);
        await call("scrollSideways", 120);
        const before = await screenshot();
        await call("scrollSideways", 0);
        await call("point", "RIGHT", 2);
        await call("scrollSideways", 120);
        await call("compare", before, await screenshot());
        await expectOnlyBracket(0, "{");
      }
    }
  }, 60_000);

  it("a bracket is marked over a changed word, once", async () => {
    const lines = ["  if (ready) {", "    go();", "  }"];
    const html = '  if (ready) <mark class="intraline">{</mark>';
    for (const view of ["unified", "split"] as const) {
      for (const outline of [false, true]) {
        const rows = [{ neu: 1, html }, ...both(2, 3)];
        await draw(documentOf(lines, { view, rows, outline }), theme, 2);
        await expectOnlyBracket(0, "{");
        if (!outline) await expectBracketTint(0, "{", "var(--add-emph)");
      }
      // A changed word elsewhere in the line.
      const beside = [{ neu: 1, html: '  <mark class="intraline">if</mark> (ready) {' }];
      await draw(documentOf(lines, { view, rows: [...beside, ...both(2, 3)] }), theme, 2);
      await expectOnlyBracket(0, "{");
      await expectBracketTint(0, "{", "var(--add-bg)");
    }
  }, 60_000);

  it("two brackets on one line are both marked, and nothing between them", async () => {
    const lines = oneLine.lines.map(decodeHtmlText);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON widens the literals
    const [ifBlock, functionBlock] = oneLine.blocks as CodeBlock[];
    const word = (html: string): string => `<mark class="intraline">${html}</mark>`;
    const cases: [block: CodeBlock, row: number, html: string | undefined, fills: string[]][] = [
      [ifBlock!, 1, undefined, ["--add-bg", "--add-bg"]],
      [functionBlock!, 4, undefined, ["--add-bg", "--add-bg"]],
      [functionBlock!, 4, `) { ${word("return")} 1; }`, ["--add-bg", "--add-bg"]],
      [ifBlock!, 1, `    b) ${word("{")} go(); }`, ["--add-emph", "--add-bg"]],
      [ifBlock!, 1, `    b) { go(); ${word("}")}`, ["--add-bg", "--add-emph"]],
    ];
    for (const view of ["unified", "split"] as const) {
      for (const [block, row, html, fills] of cases) {
        const rows = both(1, 5).map((own, i) => (i === row ? { neu: row + 1, html } : own));
        await draw(documentOf(lines, { view, rows, block }), theme, block.start.line);
        const cell = await call<Box>("cellBox", row, "RIGHT");
        const { right } = await call<Box>("textBox", row, "RIGHT", "{");
        await expectOnlyBracket(row, "{", "RIGHT", { ...cell, right: right + 4 });
        await expectOnlyBracket(row, "}", "RIGHT", { ...cell, left: right + 4 });
        await expectBracketTint(row, "{", `var(${fills[0]})`);
        await expectBracketTint(row, "}", `var(${fills[1]})`);
      }
      // One of them under a find match, which wins: the other is marked alone.
      const html = '    b) { go(); <mark class="find-match">}</mark>';
      const rows = both(1, 5).map((own, i) => (i === 1 ? { ...own, html } : own));
      await draw(documentOf(lines, { view, rows, block: ifBlock! }), theme, 1);
      await expectOnlyBracket(1, "{");
    }
  }, 60_000);

  it("brackets are where their text went when the pane's width changed", async () => {
    for (const view of ["unified", "split"] as const) {
      const [wide, narrow] = view === "split" ? [2000, 1100] : [1100, 560];
      const doc = documentOf([wordy, "    go();", "  }"], { view, width: narrow });
      await call("mount", doc, theme);
      const before = await screenshot();
      await call("mount", { ...doc, width: wide }, theme);
      await call("point", "RIGHT", 2);
      const { top } = await call<Box>("textBox", 0, "RIGHT", "{");
      await call("resizePane", narrow);
      expect((await call<Box>("textBox", 0, "RIGHT", "{")).top).toBeGreaterThan(top);
      await call("compare", before, await screenshot());
      await expectOnlyBracket(0, "{");
    }
  }, 60_000);

  it("a note's open form covers the row below, also in a row with changed words", async () => {
    const lines = ["  if (ready) {", "    go();", "    on();", "  }"];
    const html = '  <mark class="intraline">  </mark>go();';
    for (const view of ["unified", "split"] as const) {
      const rows = [{ old: 1, neu: 1 }, { neu: 2, html, noteForm: true }, ...both(3, 4)];
      await call("mount", documentOf(lines, { view, rows }), theme);
      expect(await call("noteFormShows")).toBe(true);
      await call("point", "RIGHT", 2);
      expect(await call("noteFormShows"), view).toBe(true);
    }
  });

  it("a moved block's frame stays over the line", async () => {
    const [first, second, third, ...rest] = both(1, 7);
    const rows: TestRow[] = [
      first!,
      second!,
      { ...third!, frame: "top" },
      { ...rest[0]!, frame: "bottom" },
      ...rest.slice(1),
    ];
    await draw(documentOf(nested("  "), { rows }), theme, 4);
    for (const [row, edge] of [
      [2, "top"],
      [3, "bottom"],
    ] as const) {
      const box = await call<Box>("cellBox", row, "RIGHT");
      const onEdge =
        edge === "top" ? { ...box, bottom: box.top + 1 } : { ...box, top: box.bottom - 1 };
      expect(await call("changedColumns", onEdge), `the ${edge} edge`).toEqual([]);
      const columns = await changedIn(row);
      expect(columns).toHaveLength(1);
      expect(columns[0]![1]).toBe(Math.round(box.bottom - box.top) - 1);
    }
  });

  it.each(["find-match", "find-match find-current", "occurrence"])(
    "text marked %s keeps its colours, over the line and on a bracket",
    async (mark) => {
      const marked = (text: string): string => `<mark class="${mark}">${text}</mark>`;
      // The middle row starts left of the block, as in a template string, so the line is under it.
      const lines = ["    if (ready) {", "textofline", "    }"];
      const rows: TestRow[] = [
        { old: 1, neu: 1, html: `    if (ready) ${marked("{")}` },
        { old: 2, neu: 2, html: marked("textofline") },
        { old: 3, neu: 3 },
      ];
      await draw(documentOf(lines, { rows }), theme, 2);
      expect(await call("changedColumns", await call("textBox", 1, "RIGHT", "textofline"))).toEqual(
        [],
      );
      // Above and below the mark the line is there.
      expect(await changedIn(1)).toHaveLength(1);
      expect(await changedIn(0)).toEqual([]);
      await expectOnlyBracket(2, "}");
    },
  );

  /** Lines 1 to 3 with line 2 re-indented: the added spaces are marked, on both sides. */
  const reindented = (text = "go();"): Pick<TestDocument, "lines" | "rows"> => {
    const html = `  <mark class="intraline">  </mark>${text}`;
    return {
      lines: ["  if (ready) {", `    ${text}`, "  }"],
      rows: [
        { old: 1, neu: 1 },
        { neu: 2, html },
        { old: 2, html },
        { old: 3, neu: 3 },
      ],
    };
  };
  const documentWith = (
    { lines, rows }: Pick<TestDocument, "lines" | "rows">,
    over: Partial<TestDocument>,
  ): TestDocument => documentOf(lines, { rows, ...over });

  /** Expects one column to have changed in the row, with no gap in it and no text covered. */
  const expectUnbroken = async (row: number, side: Side = "RIGHT"): Promise<number> => {
    const columns = await changedIn(row, side);
    expect(columns, `row ${row}: the marks are as they were but for the line`).toHaveLength(1);
    const x = columns[0]![0];
    expect(
      await call(
        "weakerPixels",
        x,
        await call("cellBox", row, side),
        await call("painted", "var(--text-muted)"),
      ),
      `row ${row}`,
    ).toEqual({ thanLine: 0, thanBefore: 0 });
    return x;
  };

  it.each([
    ["filled", "unified", false],
    ["filled", "split", false],
    ["outlined", "unified", true],
    ["outlined", "split", true],
  ] as const)(
    "%s changed words, %s: the line is unbroken over added indentation",
    async (_, view, outline) => {
      for (const over of [{ wrap: true }, { wrap: false }]) {
        const doc = documentWith(reindented(), { view, outline, ...over });
        for (const [row, side] of [
          [1, "RIGHT"],
          [2, "LEFT"],
        ] as const) {
          await draw(doc, theme, 1, { side });
          await expectInOpenerColumn(await expectUnbroken(row, side), 0, "if", side);
          // The same line as where there is no mark, not a fainter one.
          if (!outline) await lineColumn([row], theme, { side });
        }
      }
    },
    60_000,
  );

  it.each(["unified", "split"] as const)(
    "%s, 200 px sideways: the line is unbroken over a mark",
    async (view) => {
      const indent = " ".repeat(48);
      const lines = [
        `${indent}if (ready) {`,
        `${indent}  go("${"long ".repeat(60)}");`,
        `${indent}}`,
      ];
      const html = `${indent}<mark class="intraline">  </mark>${lines[1]!.trimStart()}`;
      const rows = [
        { old: 1, neu: 1 },
        { neu: 2, html },
        { old: 3, neu: 3 },
      ];
      await draw(documentOf(lines, { view, rows, wrap: false }), theme, 1, { scroll: 200 });
      await expectInOpenerColumn(await lineColumn([1], theme), 0, "if");
    },
    60_000,
  );

  it.each([
    ["a draft's", { state: "draft-range" }],
    ["a selection's", { state: "range-selected" }],
    ["a reviewed line's", { reviewed: true }],
  ] as const)("over %s tint too", async (_, state) => {
    const { lines, rows } = reindented();
    const tinted = rows.map((row) => (row === "comment" ? row : { ...row, ...state }));
    for (const view of ["unified", "split"] as const) {
      await draw(documentOf(lines, { view, rows: tinted }), theme, 1);
      await lineColumn(view === "split" ? [1] : [1, 2], theme);
    }
  });

  it("the focused row's outline stays over the line, with changed words or without", async () => {
    const { lines } = reindented();
    for (const html of [undefined, '  <mark class="intraline">  </mark>go();']) {
      const focused: TestRow[] = [
        { old: 1, neu: 1 },
        { neu: 2, html, state: "focus" },
        { old: 3, neu: 3 },
      ];
      await draw(documentOf(lines, { rows: focused }), theme, 1);
      const cell = await call<Box>("cellBox", 1, "RIGHT");
      expect(await call("changedColumns", { ...cell, bottom: cell.top + 2 })).toEqual([]);
      expect(await call("changedColumns", { ...cell, top: cell.bottom - 2 })).toEqual([]);
      const columns = await changedIn(1);
      expect(columns).toHaveLength(1);
      expect(columns[0]![1]).toBe(Math.round(cell.bottom - cell.top) - 4);
    }
  });

  it("a wrapped line's text stays over the line, marked or not", async () => {
    const words = "wrapped words, ".repeat(12);
    for (const outline of [false, true]) {
      for (const text of [words, `<mark class="intraline">${words}</mark>`]) {
        const { lines, rows } = reindented(text);
        await draw(documentOf(lines, { rows, outline, width: 560 }), theme, 1);
        const { top, bottom } = await call<Box>("cellBox", 1, "RIGHT");
        expect(bottom - top).toBeGreaterThanOrEqual(60);
        await expectUnbroken(1);
      }
    }
  });

  it("matches and a moved block's frame stay over the line in a row with changed words", async () => {
    for (const mark of ["find-match", "find-match find-current", "occurrence"]) {
      const lines = ["    if (ready) {", "textofline", "    }"];
      const html = `<mark class="intraline"><mark class="${mark}">textofline</mark></mark>`;
      const rows: TestRow[] = [
        { old: 1, neu: 1 },
        { neu: 2, html, frame: "top" },
        { old: 3, neu: 3 },
      ];
      await draw(documentOf(lines, { rows }), theme, 1);
      const text = await call<Box>("textBox", 1, "RIGHT", "textofline");
      expect(await call("changedColumns", text), mark).toEqual([]);
      const cell = await call<Box>("cellBox", 1, "RIGHT");
      expect(await call("changedColumns", { ...cell, bottom: cell.top + 1 })).toEqual([]);
      expect(await changedIn(1)).toHaveLength(1);
    }
  });
});
