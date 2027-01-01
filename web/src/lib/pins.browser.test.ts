// @vitest-environment node
// The pinned opening lines over the real diff pane, in a real browser (headless Chrome over CDP):
// jsdom lays nothing out and paints nothing. What is painted is asked of the browser by hit
// testing down the pane, one pixel of scrolling after the other.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import pandacss from "@pandacss/vite";
import type { BlockKind, CodeBlock, DiffFile, DiffHunk, DiffLine } from "@purr/api-types";
import react from "@vitejs/plugin-react";
import { build, type Rollup } from "vite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { ChromeClient } from "../../../.smoke/cdp.mjs";
import type { PinBox, Seen, Strip, TestFile, TestPage } from "./pins.browserEntry.tsx";

/** The web package; the suite runs from the repository root (`bun run test:web`). */
const WEB = resolvePath("web");

// Every px of scrolling is looked at.
vi.setConfig({ testTimeout: 120_000 });

let chrome: ChromeClient;
let server: Server | undefined;
let sessionId = "";
let profileDir = "";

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
  evaluate<T>(`purrPinsTest.${name}(${args.map((arg) => JSON.stringify(arg)).join(", ")})`);

const screenshot = async (): Promise<string> =>
  (await chrome.send<{ data: string }>("Page.captureScreenshot", {}, sessionId)).data;

/* ------------------------------------------------------------ the code */

const KINDS: [RegExp, BlockKind][] = [
  [/function /, "function"],
  [/\} else/, "else"],
  [/if \(/, "if"],
  [/(for|while) \(/, "loop"],
  [/\} catch/, "catch"],
  [/try \{/, "try"],
  [/=> \{/, "callback"],
];

/** The blocks of code whose lines open one at their end and close one at their start. */
const blocksOf = (lines: readonly string[]): CodeBlock[] => {
  const blocks: CodeBlock[] = [];
  const open: number[] = [];
  for (const [index, text] of lines.entries()) {
    const line = index + 1;
    const column = text.search(/\S/);
    if (/^\s*\}/.test(text)) {
      const closed = blocks[open.pop()!]!;
      closed.close = line;
      closed.marks![1] = { line, column, length: 1 };
    }
    if (!text.endsWith("{")) continue;
    const kind = KINDS.find(([pattern]) => pattern.test(text))![1];
    const mark = { line, column: text.length - 1, length: 1 };
    blocks.push({
      kind,
      start: { line, column: kind === "else" || kind === "catch" ? column + 2 : column },
      openerEnd: { line, column: text.length },
      close: 0,
      parent: open.at(-1) ?? null,
      ...(kind === "function" ? { named: true as const } : {}),
      marks: [mark, mark],
    });
    open.push(blocks.length - 1);
  }
  return blocks;
};

const indent = (depth: number, text: string): string => "  ".repeat(depth) + text;
const calls = (depth: number, name: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => indent(depth, `${name}(${i});`));

/** Five levels deep from line 6 on, then none. Line numbers are in the tests. */
const DEEP = [
  "import { busy } from './busy';", // 1
  "export function deep(items) {", // 2
  indent(1, "for (const item of items) {"), // 3
  indent(2, "if (item.ready) {"), // 4
  indent(3, "try {"), // 5
  indent(4, "while (busy(item)) {"), // 6
  ...calls(5, "step", 24), // 7 to 30
  indent(4, "}"), // 31
  indent(3, "} catch (error) {"), // 32
  ...calls(4, "report", 3), // 33 to 35
  indent(3, "}"), // 36
  indent(2, "} else {"), // 37
  ...calls(3, "skip", 4), // 38 to 41
  indent(2, "}"), // 42
  indent(1, "}"), // 43
  indent(1, "return items;"), // 44
  "}", // 45
  ...Array.from({ length: 40 }, (_, i) => `export const flat${i} = ${i};`), // 46 to 85
  "export function again(items) {", // 86
  indent(1, "if (items) {"), // 87
  ...calls(2, "more", 30), // 88 to 117
  indent(1, "}"), // 118
  "}", // 119
];

/** One function of `MANY`. */
const partOf = (at: number): string[] => [
  `export function part${at}(items) {`,
  `  if (${"ready(items) && ".repeat(12)}true) {`,
  ...calls(2, `first${at}`, 12),
  "  } else {",
  ...calls(2, `second${at}`, 8),
  "  }",
  "}",
  // Right after it, the next function would take its slot over from it.
  "",
];
/** Many blocks, in more rows than are mounted at a time, and not all of one height. */
const MANY = Array.from({ length: 60 }, (_, at) => partOf(at)).flat();

const escape = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

/** The hunk of the lines `from` to `to`, on both sides, but for the changed ones. */
const hunkOf = (
  lines: readonly string[],
  from: number,
  to: number,
  changed: readonly number[],
): DiffHunk => {
  const hunk: DiffLine[] = [];
  for (let line = from; line <= to; line++) {
    const text = lines[line - 1]!;
    if (changed.includes(line)) {
      hunk.push({ type: "del", oldNumber: line, newNumber: null, text: `${text} ` });
      hunk.push({ type: "add", oldNumber: null, newNumber: line, text });
    } else hunk.push({ type: "context", oldNumber: line, newNumber: line, text });
  }
  const range = `${from},${to - from + 1}`;
  return { header: `@@ -${range} +${range} @@`, oldStart: from, newStart: from, lines: hunk };
};

const fileOf = (
  path: string,
  lines: readonly string[],
  ranges: readonly (readonly [from: number, to: number])[],
  changed: readonly number[] = [],
): TestFile => {
  const side = { lines: lines.map(escape), blocks: blocksOf(lines) };
  const file: DiffFile = {
    oldPath: path,
    path,
    displayPath: path,
    oldBlob: `old ${path}`,
    newBlob: `new ${path}`,
    status: "modified",
    binary: false,
    additions: 1,
    deletions: 1,
    hunks: ranges.map(([from, to]) => hunkOf(lines, from, to, changed)),
  };
  return { file, sides: { LEFT: side, RIGHT: side } };
};

/** A file of one hunk, from its lines: kept, deleted and added ones. */
const changedFile = (path: string, rows: readonly (readonly [" " | "-" | "+", string])[]) => {
  const old = rows.filter(([kind]) => kind !== "+").map(([, text]) => text);
  const now = rows.filter(([kind]) => kind !== "-").map(([, text]) => text);
  let oldNumber = 0;
  let newNumber = 0;
  const lines = rows.map(([kind, text]): DiffLine => ({
    type: kind === " " ? "context" : kind === "-" ? "del" : "add",
    oldNumber: kind === "+" ? null : ++oldNumber,
    newNumber: kind === "-" ? null : ++newNumber,
    text,
  }));
  const made = fileOf(path, now, [[1, 1]]);
  made.file.hunks = [{ header: "@@ -1 +1 @@", oldStart: 1, newStart: 1, lines }];
  made.sides.LEFT = { lines: old.map(escape), blocks: blocksOf(old) };
  return { file: made, old, now };
};

const THEMES = ["light", "dark"] as const;

/** Where the code is looked at: after the gutters, where every line has text or blank code. */
const CODE_X = 200;
const A = "src/a.ts";

const mount = (page: TestPage): Promise<void> => call("mount", page);
const scrollTo = (top: number): Promise<number> => call("scrollTo", top);
const pinLines = async (): Promise<string[]> =>
  (await call<PinBox[]>("pins")).map(({ line }) => line);
/** Every px from one place to another. A page's answer has to stay short of Chrome's patience. */
const sweep = async (from: number, to: number, x = CODE_X, step = 1): Promise<Seen[]> => {
  const seen: Seen[] = [];
  const way = Math.sign(to - from) || 1;
  for (let at = from; way > 0 ? at <= to : at >= to; at += way * 500 * step)
    seen.push(
      ...(await call<Seen[]>(
        "sweep",
        at,
        way > 0 ? Math.min(to, at + 499 * step) : Math.max(to, at - 499 * step),
        x,
        step,
      )),
    );
  return seen;
};

const blocksAround = (lines: readonly string[], line: number): CodeBlock[] =>
  blocksOf(lines).filter((block) => block.start.line < line && block.close > line);

interface Reader {
  lines: readonly string[];
  places: Record<string, number>;
  /** How many of the innermost openers have to be painted. */
  most?: number;
  /** Nothing promises every opener where a file has no room. */
  late?: boolean;
}

/** The stuck hunk's strips: the next one can have room of its own, with the same lines. */
const stuckStrips = ({ strips }: Seen): Strip[] => {
  const isHead = ({ kind }: Strip): boolean => kind === "head" || kind === "file";
  const first = strips.findIndex(({ kind }) => kind === "pin" || kind === "row");
  const next = strips.findIndex((strip, index) => index > first && isHead(strip));
  return strips.slice(0, first < 0 || next < 0 ? undefined : next);
};

/** What is wrong with what is painted at a place. */
const faults = (seen: Seen, { lines, places, most = 5, late = false }: Reader): string[] => {
  const { top, covered } = seen;
  const strips = stuckStrips(seen);
  const wrong: string[] = [];
  const say = (what: string): void => void wrong.push(`at ${top}: ${what}`);
  for (const head of covered) say(`a pinned row is over ${head}`);
  const numberOf = (line: string): number => Number(line.split(":")[1]);
  const placeOf = (path: string | null, line: string): number | undefined =>
    places[`${path} ${line}`];
  const copies = new Map<string, Strip[]>();
  for (const strip of strips) {
    const { kind, path, line, rowTop } = strip;
    if (!line) continue;
    const key = `${path} ${numberOf(line)}`;
    copies.set(key, [...(copies.get(key) ?? []), strip]);
    const own = placeOf(path, line);
    // Only the scroll moves a row.
    if (kind === "row" && own !== undefined && Math.abs(rowTop! + top - own) > 0.05)
      say(`${line} is at ${rowTop}, not ${own - top}`);
    if (kind !== "pin") continue;
    // It is there from when its opener reaches its slot until its closer does.
    const slot = strip.top;
    if (own !== undefined && own - top > slot + 1) say(`${line} is pinned before its row is there`);
    const { close } = blocksOf(lines).find(({ start }) => start.line === numberOf(line))!;
    const closer = placeOf(path, `${line.split(":")[0]}:${close}`);
    if (closer !== undefined && closer - top < slot - 1) say(`${line} is pinned past its closer`);
  }
  for (const [line, of] of copies) {
    const pinned = of.filter(({ kind }) => kind === "pin");
    // The end of a wrapped one can be seen below it.
    if (pinned.length > 0 && of.some((own) => own.rowTop !== null && own.top < own.rowTop + 20))
      say(`${line} is painted twice`);
    if (pinned.length > 1) say(`${line} is pinned twice`);
  }
  const firstPin = strips.findIndex(({ kind }) => kind === "pin");
  const lastPin = strips.findLastIndex(({ kind }) => kind === "pin");
  for (const { kind, line } of strips.slice(Math.max(0, firstPin), lastPin + 1))
    if (kind !== "pin") say(`${kind} ${line ?? ""} shows between the pinned rows`);
  if (late) return wrong;
  // Around the first line under the pinned ones that is whole.
  const first = strips.find(
    ({ kind, height, top: at, rowTop }) =>
      kind === "row" && height >= 20 && rowTop !== null && rowTop >= at - 1,
  );
  if (!first) return wrong;
  const line = numberOf(first.line!);
  // With less room than blocks, a closer is still under its own opener alone.
  if (most < 5 && blocksOf(lines).some(({ close }) => close === line)) return wrong;
  for (const { start } of blocksAround(lines, line).slice(-most)) {
    const shown = copies.get(`${first.path} ${start.line}`) ?? [];
    const px = shown.reduce((sum, { height }) => sum + height, 0);
    if (px < 20) say(`${px} px of line ${start.line} are painted, above line ${line}`);
  }
  return wrong;
};

const faultsOf = (seen: readonly Seen[], reader: Reader): string[] =>
  seen.flatMap((each) => faults(each, reader)).slice(0, 10);

/** The same where the pane is, and around. */
const expectRight = async (lines: readonly string[]): Promise<void> => {
  const top = await evaluate<number>("purrPinsTest.pane().scrollTop");
  const places = await call<Record<string, number>>("rowPlaces");
  const seen = await sweep(top, top + 400);
  expect(faultsOf(seen, { lines, places })).toEqual([]);
  expect(Math.max(...pinCounts(seen))).toBeGreaterThan(1);
};

const pinCount = (seen: Seen): number =>
  stuckStrips(seen).filter(({ kind }) => kind === "pin").length;
const pinCounts = (seen: readonly Seen[]): Set<number> => new Set(seen.map(pinCount));

/** The lines that can't be scrolled to where they are whole, of those the page has a row for. */
const neverRead = async (): Promise<string[]> => {
  const missing = new Set<string>();
  const read = new Set<string>();
  const height = await evaluate<number>("purrPinsTest.pane().clientHeight");
  const end = await call<number>("scrollEnd");
  for (let at = 0; ; at = Math.min(end, at + 50)) {
    await scrollTo(at);
    for (const line of Object.keys(await call("rowPlaces"))) missing.add(line);
    for (const { kind, path, line, height: px } of await call<Strip[]>("strips", CODE_X, height))
      if (kind === "row" && px >= 20) read.add(`${path} ${line}`);
    if (at === end) return [...missing].filter((line) => !read.has(line));
  }
};

beforeAll(async () => {
  const res = await build({
    configFile: false,
    root: WEB,
    publicDir: false,
    logLevel: "silent",
    resolve: {
      alias: {
        "styled-system": join(WEB, "styled-system"),
        "@/ui": join(WEB, "src/ui/index.ts"),
      },
    },
    plugins: [
      pandacss({
        cwd: resolvePath("."),
        outdir: "web/styled-system",
        transform: true,
        codegen: false,
      }),
      react(),
    ],
    define: {
      "process.env.NODE_ENV": '"development"',
      __PURR_PERF__: "false",
      __PURR_VERSION__: '"0.0.0"',
    },
    build: {
      write: false,
      minify: false,
      cssCodeSplit: false,
      lib: {
        entry: join(WEB, "src/lib/pins.browserEntry.tsx"),
        formats: ["iife"],
        name: "purrPinsTest",
        fileName: () => "entry.js",
      },
      rollupOptions: {
        // The fixtures' helpers for assertions, which the page calls none of.
        external: ["vitest"],
        output: { codeSplitting: false, globals: { vitest: "{}" } },
      },
    },
  });
  const result = Array.isArray(res) ? res[0] : res;
  if (!result || !("output" in result)) throw new Error("Expected a RollupOutput");
  const entry = result.output.find((item): item is Rollup.OutputChunk => item.type === "chunk")!;
  const css = result.output
    .flatMap((item) =>
      item.type === "asset" && item.fileName.endsWith(".css") ? [String(item.source)] : [],
    )
    .join("\n");

  const scratchRoot = process.env.PURR_TEST_SCRATCH ?? tmpdir();
  mkdirSync(scratchRoot, { recursive: true });
  profileDir = mkdtempSync(join(scratchRoot, "purr-pins-"));
  chrome = await ChromeClient.launch(profileDir);
  ({ sessionId } = await chrome.createTarget());
  await chrome.send("Page.enable", {}, sessionId);
  await chrome.send("Runtime.enable", {}, sessionId);
  const html = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/page.css"><style>body { margin: 0 }</style></head><body></body></html>`;
  server = createServer((request, response) => {
    const [type, body] =
      request.url === "/page.css"
        ? ["text/css", css]
        : request.url === "/entry.js"
          ? ["text/javascript", `${entry.code}\n;globalThis.purrPinsTest = purrPinsTest;`]
          : ["text/html", html];
    response.writeHead(200, { "content-type": `${type}; charset=utf-8` });
    response.end(body);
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
  await evaluate(`new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/entry.js";
    script.onload = () => resolve(0);
    script.onerror = () => reject(new Error("The entry did not load"));
    document.head.append(script);
  })`);
}, 240_000);

afterAll(async () => {
  await chrome?.close();
  server?.close();
  if (profileDir) rmSync(profileDir, { recursive: true, force: true });
});

describe.each(THEMES)("the pinned rows in %s", (theme) => {
  /** Five levels deep, then none, then two. */
  const deep = (): TestFile =>
    fileOf(
      A,
      DEEP,
      [
        [10, 45],
        [50, 70],
        [90, 119],
      ],
      [12, 60, 95],
    );

  it("paint each opener once at every px of scrolling, down and up", async () => {
    await mount({ files: [deep()], theme });
    const places = await call<Record<string, number>>("rowPlaces");
    const end = await call<number>("scrollEnd");
    const down = await sweep(0, end);
    expect(faultsOf(down, { lines: DEEP, places })).toEqual([]);
    expect([...pinCounts(down)].toSorted((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(await neverRead()).toEqual([]);
    const up = await sweep(end, 0);
    expect(up.toReversed()).toEqual(down);
  });

  it.each(["unified", "split"] as const)("take over from the room in %s view", async (view) => {
    await mount({ files: [deep()], theme, ui: { view }, width: 1100 });
    const [first, , last] = await call<number[]>("hunkStarts");
    for (const [start, count] of [
      [first!, 5],
      [last!, 2],
    ] as const) {
      await scrollTo(start);
      expect(await pinLines()).toHaveLength(view === "split" ? 2 * count : count);
      const pinned = await screenshot();
      await call("showRoom", true);
      const room = await screenshot();
      await call("showRoom", false);
      expect(pinned === room).toBe(true);
      const lines = await pinLines();
      const innermost = lines.slice(view === "split" ? -2 : -1);
      expect(await call("lastPins")).toEqual(innermost);
      expect((await call<string[]>("lastPins", true)).join()).toContain(innermost.join());
      // And nothing before it: the room is then in its own place.
      await scrollTo(start - 1);
      expect(await pinLines()).toEqual([]);
    }
  });

  it.each([
    ["unified", false],
    ["unified", true],
    ["split", false],
    ["split", true],
  ] as const)("let nothing through in %s view, blame open: %s", async (view, blameGutterOpen) => {
    await mount({ files: [deep()], theme, ui: { view, blameGutterOpen }, width: 1100 });
    const [start] = await call<number[]>("hunkStarts");
    // The fourth is pushed up here.
    await scrollTo(start! + 100 + 19 * 20 + 10);
    const shown = await call<PinBox[]>("pins");
    expect(shown.length).toBeGreaterThan(2);
    const clip = {
      x: 0,
      y: Math.min(...shown.map(({ top }) => top)),
      width: 1080,
      height: 20 * new Set(shown.map(({ slot }) => slot)).size - 20,
      scale: 1,
    };
    const shot = async (): Promise<string> =>
      (await chrome.send<{ data: string }>("Page.captureScreenshot", { clip }, sessionId)).data;
    expect(await call("lastPins")).toHaveLength(view === "split" ? 2 : 1);
    const before = await shot();
    await call("paintUnder", true);
    const after = await shot();
    const loud = await screenshot();
    await call("paintUnder", false);
    expect(after === before).toBe(true);
    expect(loud === (await screenshot())).toBe(false);
  });
});

describe("the pinned rows", () => {
  afterEach(() => chrome.send("Emulation.clearDeviceMetricsOverride", {}, sessionId));

  it("leave the headers and the last lines alone in a folder of short files", async () => {
    const files = [
      fileOf(
        "src/a.ts",
        DEEP,
        [
          [10, 12],
          [28, 33],
          [40, 42],
        ],
        [11],
      ),
      fileOf("src/b.ts", DEEP, [[50, 52]], [51]),
      fileOf(
        "src/c.ts",
        DEEP,
        [
          [8, 30],
          [90, 119],
        ],
        [9],
      ),
      fileOf("src/d.ts", DEEP, [[95, 99]], [96]),
    ];
    await mount({ files, dir: "src", height: 420 });
    // Every file has been near the pane once, so has the height it keeps.
    await sweep(0, await call<number>("scrollEnd"), CODE_X, 50);
    await scrollTo(0);
    const end = await call<number>("scrollEnd");
    const seen: Seen[] = [];
    for (let from = 0; from <= end; from += 400) {
      await scrollTo(from);
      const places = await call<Record<string, number>>("rowPlaces");
      const part = await sweep(from, Math.min(end, from + 399));
      expect(faultsOf(part, { lines: DEEP, places })).toEqual([]);
      seen.push(...part);
    }
    expect(Math.max(...pinCounts(seen))).toBe(5);
    expect(await neverRead()).toEqual([]);
  });

  it("stay under the next file when the browser scrolls ahead of them", async () => {
    await mount({
      files: [
        fileOf("src/a.ts", DEEP, [[8, 30]], [9]),
        fileOf("src/b.ts", DEEP, [[50, 80]], [51]),
        fileOf("src/c.ts", DEEP, [[90, 119]], [95]),
      ],
      dir: "src",
      height: 420,
    });
    const marked = (): Promise<string[]> =>
      evaluate(
        `[...document.querySelectorAll("[data-pins-in]")].map((file) => file.dataset.sectionPath)`,
      );
    const startOf = (path: string): Promise<number> =>
      evaluate(
        `document.querySelector('[data-section-path="${path}"]').getBoundingClientRect().top - purrPinsTest.pane().getBoundingClientRect().top + purrPinsTest.pane().scrollTop`,
      );
    const next = await startOf("src/b.ts");
    await scrollTo(next - 170);
    expect(await pinLines()).toHaveLength(5);
    expect(await marked()).toEqual(["src/a.ts"]);
    // Its header is then where the last of them are.
    expect(await call("coveredAhead", next - 90, CODE_X)).toEqual([]);
    await scrollTo((await startOf("src/c.ts")) + 100);
    expect(await pinLines()).toHaveLength(2);
    expect(await marked()).toEqual(["src/c.ts"]);
    await call("setUi", { pinOpeningLines: false });
    expect(await marked()).toEqual([]);
  });

  it("keep to their own side in split view", async () => {
    const step = (depth: number, name: string, count: number) =>
      calls(depth, name, count).map((text) => [" ", text] as const);
    const { file, old, now } = changedFile(A, [
      [" ", "function both(items) {"],
      ["+", "  if (items) {"],
      ["+", "    try {"],
      ...step(3, "kept", 20),
      ["+", "    } catch (error) {"],
      ["+", "      report(error);"],
      ["+", "    }"],
      ["+", "  }"],
      ["-", "  while (items.next()) {"],
      ["-", "    old(items);"],
      ["-", "  }"],
      ...step(1, "then", 30),
      [" ", "}"],
      ...Array.from({ length: 40 }, (_, i) => [" ", `const after${i} = ${i};`] as const),
    ]);
    await mount({ files: [file], width: 1100, ui: { view: "split" } });
    const right = await call<Record<string, number>>("rowPlaces");
    const left = Object.fromEntries(
      await evaluate<[string, number][]>(
        `[...document.querySelectorAll("tr[data-left-key]")].map((row) => ["${A} " + row.dataset.leftKey, row.getBoundingClientRect().top + purrPinsTest.pane().scrollTop])`,
      ),
    );
    const end = await call<number>("scrollEnd");
    const onLeft = await sweep(0, end, 200);
    const onRight = await sweep(0, end, 750);
    expect(faultsOf(onLeft, { lines: old, places: left })).toEqual([]);
    expect(faultsOf(onRight, { lines: now, places: right })).toEqual([]);
    expect(Math.max(...pinCounts(onLeft))).toBeLessThan(Math.max(...pinCounts(onRight)));
    // Each side ends where its own last one does.
    await scrollTo(200);
    const shown = await pinLines();
    const lastOf = (side: string) => shown.findLast((line) => line.startsWith(side))!;
    expect(shown.filter((line) => line.startsWith("LEFT"))).toHaveLength(1);
    expect(await call("lastPins")).toEqual([lastOf("LEFT"), lastOf("RIGHT")]);
  });

  describe("line up with the rows below", () => {
    const LONG = DEEP.map((text, index) =>
      index === 19 ? `${text} // ${"long ".repeat(80)}` : text,
    );
    const matrix = (["unified", "split"] as const).flatMap((view) =>
      [false, true].flatMap((blame) => [false, true].map((wrap) => [view, blame, wrap] as const)),
    );
    const expectAligned = async (): Promise<void> => {
      const shown = await call<PinBox[]>("pins");
      expect(shown.length).toBeGreaterThan(3);
      for (const pin of shown) {
        const own = await call<{ number: number; code: number; cells: number[] }>(
          "ownRow",
          pin.line,
          A,
        );
        expect(Math.abs(pin.number - own.number), `number of ${pin.line}`).toBeLessThan(1);
        expect(Math.abs(pin.code - own.code), `code of ${pin.line}`).toBeLessThan(1);
        expect(pin.cells).toHaveLength(own.cells.length);
        for (const [index, left] of pin.cells.entries())
          expect(Math.abs(left - own.cells[index]!), `cell ${index}`).toBeLessThan(1);
        expect(pin.height).toBe(20);
      }
    };

    it.each(matrix)("in %s view, blame open: %s, wrap: %s", async (view, blameGutterOpen, wrap) => {
      await mount({
        files: [fileOf(A, LONG, [[1, 119]], [20])],
        width: 1000,
        ui: { view, blameGutterOpen, wrap },
      });
      await scrollTo(300);
      await expectAligned();
      if (wrap) return;
      const before = await call<PinBox[]>("pins");
      await evaluate(
        view === "split"
          ? `document.querySelectorAll("[data-split-scrollbar]").forEach((bar) => { bar.scrollLeft = 20; })`
          : `purrPinsTest.pane().scrollLeft = 20`,
      );
      await call("frames", 4);
      await expectAligned();
      const after = await call<PinBox[]>("pins");
      for (const [index, pin] of after.entries()) {
        expect(pin.code).toBeCloseTo(before[index]!.code - 20, 1);
        // Beside the blame, the numbers start further right than where they stay.
        if (!blameGutterOpen) expect(pin.number).toBeCloseTo(before[index]!.number, 1);
      }
      if (view === "split") return;
      // As far as the longest line goes.
      await evaluate("purrPinsTest.pane().scrollLeft = 1e6");
      await call("frames", 4);
      await expectAligned();
    });

    it("in a folder, and after the view, blame or wrapping change", async () => {
      await mount({
        files: [fileOf(A, LONG, [[1, 119]], [20]), fileOf("src/b.ts", DEEP, [[1, 20]], [2])],
        dir: "src",
        width: 1000,
      });
      for (const ui of [{}, { view: "split" }, { blameGutterOpen: true }, { wrap: false }]) {
        await call("setUi", ui);
        await scrollTo(300);
        await expectAligned();
      }
    });

    it.each([true, false])(
      "while the split divider is dragged, and after, wrap: %s",
      async (wrap) => {
        await mount({
          files: [fileOf(A, DEEP, [[1, 119]], [20])],
          width: 1000,
          ui: { view: "split", wrap },
        });
        await scrollTo(300);
        const before = await call<PinBox[]>("pins");
        const drag = (type: string, target: string, x: number): Promise<unknown> =>
          evaluate(
            `${target}.dispatchEvent(new PointerEvent("${type}", { bubbles: true, button: 0, pointerId: 1, clientX: ${x} }))`,
          );
        await drag("pointerdown", `document.querySelector('[role="separator"]')`, 500);
        await drag("pointermove", "document", 400);
        await call("frames", 3);
        await expectAligned();
        const during = await call<PinBox[]>("pins");
        expect(during[1]!.cells.at(-1)).toBeLessThan(before[1]!.cells.at(-1)! - 50);
        await drag("pointerup", "document", 400);
        await call("frames", 6);
        await expectAligned();
      },
    );
  });

  describe("of blocks that come late", () => {
    it("stay away from a file that fits in the pane", async () => {
      await mount({ files: [fileOf(A, DEEP, [[20, 24]], [22])], late: true });
      const places = await call("rowPlaces");
      await call("answerBlocks");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await pinLines()).toEqual([]);
      expect(await call("rowPlaces")).toEqual(places);
    });

    it("leave every line readable, and move none", async () => {
      await mount({
        files: [
          fileOf(
            A,
            DEEP,
            [
              [8, 30],
              [90, 119],
            ],
            [22],
          ),
        ],
        late: true,
      });
      await scrollTo(60);
      const places = await call<Record<string, number>>("rowPlaces");
      await call("answerBlocks");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await evaluate("purrPinsTest.pane().scrollTop")).toBe(60);
      expect(await pinLines()).not.toEqual([]);
      const after = await call<Record<string, number>>("rowPlaces");
      const mine = Object.keys(places).filter((line) => Number(line.split(":")[1]) < 40);
      for (const line of mine) expect(after[line]).toBe(places[line]);
      const seen = await sweep(0, await call<number>("scrollEnd"));
      expect(faultsOf(seen, { lines: DEEP, places: after, late: true })).toEqual([]);
      expect(await neverRead()).toEqual([]);
      // As many as were scrolled past.
      for (const each of seen.slice(0, 80))
        expect(pinCount(each)).toBeLessThanOrEqual(each.top / 20);
    });

    it("leave a selection and a comment being written alone", async () => {
      await mount({
        files: [
          fileOf(
            A,
            DEEP,
            [
              [8, 30],
              [50, 119],
            ],
            [22],
          ),
        ],
        late: true,
        ui: { composer: { path: A, side: "RIGHT", line: 24 } },
      });
      await scrollTo(200);
      await evaluate(`(() => {
        const field = document.querySelector("textarea");
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        set.call(field, "not sent yet");
        field.dispatchEvent(new Event("input", { bubbles: true }));
        const row = (line) => document.querySelector('tr[data-right-key="RIGHT:' + line + '"] [data-code-cell]');
        getSelection().setBaseAndExtent(row(20), 0, row(21), 1);
      })()`);
      const state = (): Promise<unknown> =>
        evaluate(
          `({ top: purrPinsTest.pane().scrollTop, selected: String(getSelection()), draft: document.querySelector("textarea").value })`,
        );
      const before = await state();
      expect(before).toMatchObject({ top: 200, draft: "not sent yet" });
      expect(JSON.stringify(before)).toContain("step(13)");
      await call("answerBlocks");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await pinLines()).not.toEqual([]);
      expect(await state()).toEqual(before);
    });
  });

  it("come and go where a wrapped opener and a comment really are", async () => {
    const lines = DEEP.with(3, `    if (item.ready && ${"more(item) && ".repeat(8)}true) {`);
    await mount({
      files: [fileOf(A, lines, [[1, 119]], [60])],
      width: 520,
      threads: [4, 12],
    });
    const places = await call<Record<string, number>>("rowPlaces");
    expect(places[`${A} RIGHT:5`]! - places[`${A} RIGHT:4`]!).toBeGreaterThan(100);
    const seen = await sweep(0, 1400);
    expect(faultsOf(seen, { lines, places })).toEqual([]);
    expect(Math.max(...pinCounts(seen))).toBe(5);
  });

  it("are two at most in a short pane, and five once it is taller", async () => {
    await mount({
      files: [
        fileOf(
          A,
          DEEP,
          [
            [10, 45],
            [90, 119],
          ],
          [12],
        ),
      ],
      height: 330,
    });
    const places = await call<Record<string, number>>("rowPlaces");
    const seen = await sweep(0, await call<number>("scrollEnd"));
    expect(Math.max(...pinCounts(seen))).toBe(2);
    expect(faultsOf(seen, { lines: DEEP, places, most: 1 })).toEqual([]);
    await scrollTo(200);
    await call("resize", 900, 700);
    expect(await pinLines()).toHaveLength(5);
  });

  it("are the same on a page that isn't at its usual size", async () => {
    for (const deviceScaleFactor of [1.1, 1.25, 1.5]) {
      await chrome.send(
        "Emulation.setDeviceMetricsOverride",
        { width: 1000, height: 700, deviceScaleFactor, mobile: false },
        sessionId,
      );
      await mount({
        files: [
          fileOf(
            A,
            DEEP,
            [
              [10, 45],
              [90, 119],
            ],
            [12],
          ),
        ],
        height: 500,
      });
      const places = await call<Record<string, number>>("rowPlaces");
      const seen = await sweep(0, 900);
      expect(faultsOf(seen, { lines: DEEP, places })).toEqual([]);
      expect(Math.max(...pinCounts(seen))).toBe(5);
      const [start] = await call<number[]>("hunkStarts");
      await scrollTo(start!);
      const pinned = await screenshot();
      await call("showRoom", true);
      // A letter's lowest edge can be between two px, and then depends on what is drawn first.
      expect(await call("difference", pinned, await screenshot())).toBeLessThan(8);
    }
  });

  it("are for the hunk whose header is stuck, past rendered files too", async () => {
    const markdown = ["# Title", "", ...Array.from({ length: 60 }, (_, i) => `Line ${i} of text.`)];
    const mermaid = ["graph TD", ...Array.from({ length: 40 }, (_, i) => `  n${i} --> n${i + 1}`)];
    const files = [
      fileOf(
        "src/a.ts",
        DEEP,
        [
          [8, 30],
          [90, 119],
        ],
        [12],
      ),
      fileOf(
        "src/b.md",
        markdown,
        [
          [1, 30],
          [40, 60],
        ],
        [5],
      ),
      fileOf(
        "src/c.mmd",
        mermaid,
        [
          [1, 15],
          [25, 40],
        ],
        [5],
      ),
      fileOf(
        "src/d.ts",
        DEEP,
        [
          [8, 45],
          [90, 119],
        ],
        [12],
      ),
    ];
    await mount({
      files,
      dir: "src",
      ui: {
        markdownDiffMode: "raw",
        mermaidDiffMode: "rendered",
        // The diagram's source is under it while it has a selected line.
        lineSelection: { path: "src/c.mmd", side: "RIGHT", anchor: 3, head: 3 },
      },
    });
    await sweep(0, await call<number>("scrollEnd"), CODE_X, 50);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const end = await call<number>("scrollEnd");
    const down = Array.from({ length: Math.ceil(end / 600) + 1 }, (_, i) => Math.min(end, i * 600));
    const { stuck, wrong } = await call<{ stuck: Record<string, number>; wrong: unknown[] }>(
      "compareGeometry",
      [...down, ...down.toReversed()],
      7,
    );
    expect(wrong).toEqual([]);
    for (const { file } of files) expect(stuck[file.displayPath!]).toBeGreaterThan(200);
  });

  it("are drawn without React, and written to only where they change", async () => {
    await mount({ files: [fileOf(A, DEEP, [[1, 119]], [60])] });
    await scrollTo(300);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const commits = await call("reactCommits");
    const rows = await evaluate<number>(
      `(globalThis.pinRows = [...document.querySelectorAll("[data-pin-overlay] tr")]).length`,
    );
    expect(rows).toBe(5);
    const same = await call<number[]>("writesDuring", [301, 302, 310, 330, 340, 350]);
    expect(same).toEqual([0, 0, 0, 0, 0, 0]);
    // Each px of a push is one row's.
    const [, ...pushed] = await call<number[]>("writesDuring", [560, 561, 562]);
    for (const count of pushed) expect(count).toBeLessThanOrEqual(2);
    await scrollTo(800);
    await scrollTo(300);
    expect(await call("reactCommits")).toBe(commits);
    expect(
      await evaluate(
        `[...document.querySelectorAll("[data-pin-overlay] tr")].every((tr, at) => tr === pinRows[at])`,
      ),
    ).toBe(true);
  });

  it("can't be focused or pressed", async () => {
    await mount({ files: [fileOf(A, DEEP, [[1, 119]], [60])] });
    await scrollTo(300);
    expect(await pinLines()).toHaveLength(5);
    expect(
      await evaluate(`[...document.querySelectorAll("[data-pin-overlay] button")].map((button) => {
        button.focus();
        return [button.disabled, document.activeElement === button, getComputedStyle(button).cursor];
      })`),
    ).toEqual(Array.from({ length: 5 }, () => [true, false, "default"]));
  });

  it("mark the bracket of the block the pointer is in", async () => {
    await mount({ files: [fileOf(A, DEEP, [[1, 119]], [60])], ui: { showCurrentBlock: true } });
    await scrollTo(300);
    const move = async (line: number): Promise<void> => {
      const { x, y } = await call<{ x: number; y: number }>("placeOf", `RIGHT:${line}`, A);
      await chrome.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
      await new Promise((resolve) => setTimeout(resolve, 300));
    };
    await move(25);
    expect(await call("markedPins")).toEqual(["{ while (busy(item)) {"]);
    await move(34);
    expect(await call("markedPins")).toEqual([]);
    await move(41);
    expect(await call("markedPins")).toEqual([]);
    // Its own opener is in view; once that is scrolled past, the pinned one has the mark.
    await scrollTo(0);
    await move(12);
    expect(await call("markedPins")).toEqual([]);
    await scrollTo(200);
    expect(await call("markedPins")).toEqual(["{ while (busy(item)) {"]);
  });

  it.each([0, 150])("say how far down a line is clear of them, wanted at %s", async (wanted) => {
    await mount({
      files: [
        fileOf(
          A,
          DEEP,
          [
            [10, 45],
            [50, 70],
            [88, 119],
          ],
          [12],
        ),
      ],
      threads: [20],
      height: 420,
    });
    const places = await call<Record<string, number>>("rowPlaces");
    const end = await call<number>("scrollEnd");
    for (const line of [10, 12, 20, 21, 31, 32, 37, 44, 50, 70, 88, 100]) {
      const key = `RIGHT:${line}`;
      await scrollTo(Math.max(0, places[`${A} ${key}`]! - 200));
      const top = await call<number>("clearTop", key, A, wanted);
      expect(top).toBeGreaterThanOrEqual(wanted);
      const at = places[`${A} ${key}`]! - top;
      if (at < 0 || at > end) continue;
      await scrollTo(at);
      const strips = await call<Strip[]>("strips", CODE_X, 400);
      const own = strips.find((strip) => strip.kind === "row" && strip.line === key);
      expect(own, `line ${line}, at ${top}`).toBeDefined();
      expect(Math.abs(own!.rowTop! - top), `line ${line}`).toBeLessThan(1);
      expect(own!.top, `line ${line}`).toBeLessThanOrEqual(Math.ceil(top));
      // A scroll position between two px is painted at one of them.
      expect(own!.height, `line ${line}`).toBeGreaterThanOrEqual(Number.isInteger(at) ? 20 : 19);
    }
  });

  it("say the same of a comment, wherever its line is", async () => {
    await mount({
      files: [fileOf(A, DEEP, [[10, 45]], [12])],
      threads: [20],
      height: 420,
    });
    const places = await call<Record<string, number>>("rowPlaces");
    const top = await call<number>("clearTopOfComment", "RIGHT:20", A, 0);
    await scrollTo(places[`${A} RIGHT:20`]! + 20 - top);
    const pins = await call<PinBox[]>("pins");
    expect(top).toBe(pins.at(-1)!.top + 20);
  });

  it("are right again when rows change under them", async () => {
    const lines = DEEP.with(3, `    if (item.ready && ${"more(item) && ".repeat(8)}true) {`);
    await mount({ files: [fileOf(A, lines, [[1, 119]], [60])], width: 1400 });
    await scrollTo(120);
    // Its composer opens below what is pinned, and the long line above is wrapped.
    await call("setUi", { composer: { path: A, side: "RIGHT", line: 24 } });
    await expectRight(lines);
    await call("resize", 520, 600);
    await expectRight(lines);
  });

  it("are right once rows take the place of a placeholder as high as they are", async () => {
    await mount({ files: [fileOf(A, MANY, [[1, MANY.length]], [3])], width: 700 });
    const end = await call<number>("scrollEnd");
    for (let at = 0; at <= end; at += 1000) await scrollTo(at);
    await scrollTo(0);
    await new Promise((resolve) => setTimeout(resolve, 700));
    const middle = Math.round(end / 2);
    await scrollTo(middle);
    expect(
      await evaluate("document.querySelectorAll('[data-place-placeholder]').length"),
    ).toBeGreaterThan(0);
    await call("frames", 20);
    const places = await call<Record<string, number>>("rowPlaces");
    const seen: Seen[] = [];
    for (let top = middle - 400; top <= middle + 400; top += 3)
      seen.push(...(await call<Seen[]>("sweep", top, top, CODE_X)));
    expect(faultsOf(seen, { lines: MANY, places })).toEqual([]);
  });

  it("are right in every frame while the reader's place is kept", async () => {
    await mount({ files: [fileOf(A, MANY, [[1, MANY.length]], [3])], width: 700 });
    await scrollTo(9300);
    for (const ui of [{ view: "split" }, { view: "unified" }, { wrap: false }, { wrap: true }]) {
      const seen = await call<Seen[]>("framesDuring", ui, CODE_X + 60, 40);
      expect(faultsOf(seen, { lines: MANY, places: {} }), JSON.stringify(ui)).toEqual([]);
      expect(Math.max(...pinCounts(seen))).toBeGreaterThan(0);
    }
  });

  it("stay while other rows are fetched for the same file", async () => {
    await mount({ files: [fileOf(A, DEEP, [[1, 119]], [60])] });
    await scrollTo(300);
    const before = await pinLines();
    expect(before).toHaveLength(5);
    // Nothing answers it.
    const seen = await call<Seen[]>("framesDuring", { context: 25 }, CODE_X, 20);
    expect(pinCounts(seen)).toEqual(new Set([5]));
    expect(await pinLines()).toEqual(before);
  });

  it("go when the setting is turned off, with their room", async () => {
    await mount({
      files: [
        fileOf(
          A,
          DEEP,
          [
            [10, 45],
            [90, 119],
          ],
          [12],
        ),
      ],
    });
    await scrollTo(250);
    expect(await pinLines()).toHaveLength(5);
    await call("setUi", { pinOpeningLines: false });
    expect(await pinLines()).toEqual([]);
    expect(await evaluate(`document.querySelectorAll("[data-pin-row]").length`)).toBe(0);
    await call("setUi", { pinOpeningLines: true });
    await scrollTo(250);
    expect(await pinLines()).toHaveLength(5);
  });
});

/** With lines that wrap, above the others and among them. */
const WRAPPED = DEEP.map((text, index) =>
  [10, 15, 20, 24, 39, 94, 104].includes(index)
    ? text.replace(";", ` // ${"long ".repeat(50)}`)
    : text,
);

const wheel = (deltaY: number): Promise<unknown> =>
  chrome.send(
    "Input.dispatchMouseEvent",
    { type: "mouseWheel", x: 300, y: 150, deltaX: 0, deltaY },
    sessionId,
  );
const settled = (ms = 300): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("the reader's place under the pinned rows", () => {
  interface Read {
    line: string;
    top: number;
    isUnderPin: boolean;
  }
  /** Changes of the layout, each of which leaves the next what it starts from. */
  const CHANGES: [what: string, change: () => Promise<unknown>][] = [
    ["more context", () => call("setUi", { context: 25 })],
    ["less context", () => call("setUi", { context: 3 })],
    ["wrapping off", () => call("setUi", { wrap: false })],
    ["wrapping on", () => call("setUi", { wrap: true })],
    ["whitespace hidden", () => call("setUi", { hideWhitespace: true })],
    ["whitespace shown", () => call("setUi", { hideWhitespace: false })],
    ["split view", () => call("setUi", { view: "split" })],
    ["a divider drag", () => dragDivider()],
    ["unified view", () => call("setUi", { view: "unified" })],
    ["the scope line off", () => call("setUi", { showCurrentBlock: false })],
    ["the pins off", () => call("setUi", { pinOpeningLines: false })],
    ["the pins on", () => call("setUi", { pinOpeningLines: true })],
  ];
  const dragDivider = async (): Promise<void> => {
    for (const [type, target, x] of [
      ["pointerdown", `document.querySelector('[role="separator"]')`, 450],
      ["pointermove", "document", 380],
      ["pointerup", "document", 380],
    ] as const)
      await evaluate(
        `${target}.dispatchEvent(new PointerEvent("${type}", { bubbles: true, button: 0, pointerId: 1, clientX: ${x} }))`,
      );
    await call("frames", 6);
  };
  const page = (height: number): TestPage => {
    const made = fileOf(
      A,
      WRAPPED,
      [
        [8, 45],
        [50, 70],
        [88, 119],
      ],
      [12, 60, 95],
    );
    return {
      files: [
        {
          ...made,
          wider: fileOf(
            A,
            WRAPPED,
            [
              [2, 72],
              [74, 119],
            ],
            [12, 60, 95],
          ).file,
          withoutWhitespace: fileOf(
            A,
            WRAPPED,
            [
              [8, 45],
              [88, 119],
            ],
            [12, 95],
          ).file,
        },
      ],
      height,
    };
  };

  /** The line is where it was, or right below what would cover it there. */
  const expectKept = async (read: Read, what: string): Promise<boolean> => {
    const now = await call<{ top: number; painted: number }>("lineAt", read.line);
    const said = `${read.line} after ${what}: ${read.top} to ${now.top}`;
    expect(now.painted, said).toBeGreaterThanOrEqual(19);
    if (Math.abs(now.top - read.top) < 1) return false;
    expect(now.top, said).toBeGreaterThan(read.top);
    expect(await call<Read>("readLine"), said).toMatchObject({ line: read.line, isUnderPin: true });
    read.top = now.top;
    return true;
  };

  it.each([800, 240])("is kept by every change of the layout in %s px", async (height) => {
    await mount(page(height));
    let moved = 0;
    for (const top of [330, 500]) {
      await scrollTo(top);
      let read = await call<Read>("readLine");
      for (const [what, change] of CHANGES) {
        await change();
        if (await expectKept(read, what)) moved++;
        if (what !== "the pins off") continue;
        // The reader goes on without them.
        await scrollTo((await evaluate<number>("purrPinsTest.pane().scrollTop")) + 10);
        read = (await call<Read>("readLine"))!;
      }
    }
    // The pins coming back are over the line that was read without them.
    expect(moved).toBeGreaterThan(0);
  });

  it("is kept by a pane that gets room for more of them, or for fewer", async () => {
    await mount(page(380));
    await scrollTo(420);
    const read = await call<Read>("readLine");
    let moved = 0;
    for (const height of [800, 380, 420, 390]) {
      await call("resize", 900, height);
      await settled();
      if (await expectKept(read, `a height of ${height}`)) moved++;
    }
    expect(moved).toBeGreaterThan(0);
  });

  it("stays half under them where it was", async () => {
    await mount(page(600));
    await scrollTo(330);
    const { line } = await call<Read>("readLine");
    await call("setUi", { focusLine: line, focusPath: A });
    await scrollTo(340);
    const before = await call("lineAt", line);
    expect(before).toEqual({ top: 118, painted: 10 });
    for (const ui of [{ context: 25 }, { view: "split" }]) {
      await call("setUi", ui);
      expect(await call("lineAt", line), JSON.stringify(ui)).toEqual(before);
    }
  });

  it("is kept when the pins it waits for come later than the change", async () => {
    await mount({
      ...page(600),
      late: true,
      ui: { pinOpeningLines: false, showCurrentBlock: false },
    });
    await scrollTo(330);
    const read = await call<Read>("readLine");
    await call("setUi", { pinOpeningLines: true });
    expect(await pinLines()).toEqual([]);
    await call("answerBlocks");
    for (const seen of await call<Seen[]>("framesDuring", {}, CODE_X, 30)) {
      const own = seen.strips.find((strip) => strip.kind === "row" && strip.line === read.line);
      expect(own?.height, `${pinCount(seen)} pins at ${seen.top}`).toBeGreaterThanOrEqual(19);
    }
    expect(await pinLines()).toHaveLength(5);
    expect(await expectKept(read, "the blocks came")).toBe(true);
    // Not once the reader has moved on.
    await mount({
      ...page(600),
      late: true,
      ui: { pinOpeningLines: false, showCurrentBlock: false },
    });
    await scrollTo(330);
    await call("setUi", { pinOpeningLines: true });
    await wheel(40);
    await settled();
    const top = await evaluate("purrPinsTest.pane().scrollTop");
    expect(top).toBe(370);
    await call("answerBlocks");
    await settled();
    expect(await pinLines()).toHaveLength(5);
    expect(await evaluate("purrPinsTest.pane().scrollTop")).toBe(top);
  });

  it.each([800, 240])("is clear of them after a jump, a find and Back in %s px", async (height) => {
    // In the short pane the file's own header takes room too.
    await mount({ ...page(height), threads: [25], ...(height < 400 ? { dir: "src" } : {}) });
    const expectLanded = async (line: number, what: string): Promise<void> => {
      const { top, painted } = await call<{ top: number; painted: number }>(
        "lineAt",
        `RIGHT:${line}`,
      );
      expect(painted, `${what} to ${line}, at ${top}`).toBeGreaterThanOrEqual(19);
    };
    // The long ones are more than half of a short pane.
    for (const line of [25, 11, 44, 95, 16, 32, 105, 21, 88]) {
      await call("jumpTo", line, A);
      await expectLanded(line, "a jump");
    }
    await call("find", "long long");
    for (let count = 0; count < 4; count++) {
      const line = await call<number>("foundLine");
      await expectLanded(line, "a match");
      await call("find");
    }
    await scrollTo(470);
    const read = await call<Read>("readLine");
    await call("jumpTo", 100, A);
    await call("back");
    await settled();
    expect(await expectKept(read, "Back")).toBe(false);
  });

  it("has no pins after a jump to where they came late, until the reader scrolls", async () => {
    const { files } = page(600);
    const other = fileOf("src/b.ts", DEEP, [[1, 20]], [2]);
    await mount({ files: [other, ...files], late: true });
    // As it opens the file.
    await call("jumpTo", 32, A);
    await call("answerBlocks");
    await settled(500);
    expect(await pinLines()).toEqual([]);
    await scrollTo(400);
    expect(await pinLines()).toEqual([]);
    await wheel(20);
    await settled();
    expect(await pinLines()).not.toEqual([]);
    // With room they can show at once.
    await mount({ files });
    await call("jumpTo", 32, A);
    expect(await pinLines()).not.toEqual([]);
  });
});
