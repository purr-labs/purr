// A page with the real diff pane and its pinned opening lines, in a real browser (headless Chrome
// over CDP): jsdom lays nothing out and paints nothing. What is painted is asked of the browser by
// hit testing down the pane, one pixel of scrolling after the other.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import pandacss from "@pandacss/vite";
import type { BlockKind, CodeBlock, DiffFile, DiffHunk, DiffLine, Side } from "@purr/api-types";
import react from "@vitejs/plugin-react";
import { build, type Rollup } from "vite";
import { afterAll, beforeAll, expect, vi } from "vitest";

import { ChromeClient } from "../../../.smoke/cdp.mjs";
import type { PinBox, Seen, Strip, TestFile, TestPage } from "./pins.browserEntry.tsx";

/** The web package; the suite runs from the repository root (`bun run test:web`). */
const WEB = resolvePath("web");

let chrome: ChromeClient;
let server: Server | undefined;
let sessionId = "";
let profileDir = "";

export const evaluate = async <T>(expression: string): Promise<T> => {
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

export const send = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> =>
  chrome.send<T>(method, params, sessionId);

export const call = <T>(name: string, ...args: unknown[]): Promise<T> =>
  evaluate<T>(`purrPinsTest.${name}(${args.map((arg) => JSON.stringify(arg)).join(", ")})`);

export const screenshot = async (): Promise<string> =>
  (await send<{ data: string }>("Page.captureScreenshot")).data;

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

export const indent = (depth: number, text: string): string => "  ".repeat(depth) + text;
export const calls = (depth: number, name: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => indent(depth, `${name}(${i});`));

/** Five levels deep from line 6 on, then none. Line numbers are in the tests. */
export const DEEP = [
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

/** With lines that wrap, above the others and among them. */
export const WRAPPED = DEEP.map((text, index) =>
  [10, 15, 20, 24, 39, 94, 104].includes(index)
    ? text.replace(";", ` // ${"long ".repeat(50)}`)
    : text,
);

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
export const MANY = Array.from({ length: 60 }, (_, at) => partOf(at)).flat();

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

export const fileOf = (
  path: string,
  lines: readonly string[],
  ranges: readonly (readonly [from: number, to: number])[],
  changed: readonly number[] = [],
  /** What the server says of the lines, for code that the above can't read. */
  side: TestFile["sides"]["LEFT"] = { lines: lines.map(escape), blocks: blocksOf(lines) },
): TestFile => {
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

/** A file whose sides have different blocks open: one on the left and three on the right, or the other way round. */
export const oneSided = (more: Side = "RIGHT"): ReturnType<typeof changedFile> => {
  const step = (depth: number, name: string, count: number) =>
    calls(depth, name, count).map((text) => [" ", text] as const);
  const rows: (readonly [" " | "-" | "+", string])[] = [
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
  ];
  const other = { " ": " ", "-": "+", "+": "-" } as const;
  return changedFile(A, more === "RIGHT" ? rows : rows.map(([kind, text]) => [other[kind], text]));
};

/** Where the code is looked at: after the gutters, where every line has text or blank code. */
export const CODE_X = 200;
export const A = "src/a.ts";

export const mount = (page: TestPage): Promise<void> => call("mount", page);
export const scrollTo = (top: number): Promise<number> => call("scrollTo", top);
export const pinLines = async (): Promise<string[]> =>
  (await call<PinBox[]>("pins")).map(({ line }) => line);
/** Every px from one place to another, looked at in each `x`. A page's answer has to stay short of Chrome's patience. */
export const sweep = async (
  from: number,
  to: number,
  x: number | readonly number[] = CODE_X,
  step = 1,
): Promise<Seen[]> => {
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
    // Its own row at its slot can be half a pixel past it.
    const least = shown.every(({ rowTop }) => Number.isInteger(rowTop ?? 0)) ? 20 : 19;
    if (px < least) say(`${px} px of line ${start.line} are painted, above line ${line}`);
  }
  return wrong;
};

export const faultsOf = (seen: readonly Seen[], reader: Reader): string[] =>
  seen.flatMap((each) => faults(each, reader)).slice(0, 10);

/** The same where the pane is, and around. */
export const expectRight = async (lines: readonly string[]): Promise<void> => {
  const top = await evaluate<number>("purrPinsTest.pane().scrollTop");
  const places = await call<Record<string, number>>("rowPlaces");
  const seen = await sweep(top, top + 400);
  expect(faultsOf(seen, { lines, places })).toEqual([]);
  expect(Math.max(...pinCounts(seen))).toBeGreaterThan(1);
};

export const pinCount = (seen: Seen): number =>
  stuckStrips(seen).filter(({ kind }) => kind === "pin").length;
export const pinCounts = (seen: readonly Seen[]): Set<number> => new Set(seen.map(pinCount));

/** The lines that can't be scrolled to where they are whole, of those the page has a row for. */
export const neverRead = async (): Promise<string[]> => {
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

const openPage = async (): Promise<void> => {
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
};

const closePage = async (): Promise<void> => {
  await chrome?.close();
  server?.close();
  if (profileDir) rmSync(profileDir, { recursive: true, force: true });
};

/** Has a file's tests run in a page of their own. */
export const usePinsPage = (): void => {
  // Every px of scrolling is looked at.
  vi.setConfig({ testTimeout: 120_000 });
  beforeAll(openPage, 240_000);
  afterAll(closePage);
};
