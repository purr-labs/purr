// @vitest-environment node
// The reader's row under the pane's sticky headers, in a real browser (headless Chrome over CDP):
// jsdom lays nothing out, and a stuck header is where layout and what is seen part ways. The
// answer each time is the browser's own (`firstWhole`: what is painted at a row's two edges), over
// `styles/diff-canvas.css` and the pane of `readerPlace.browserEntry.tsx`.

import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import react from "@vitejs/plugin-react";
import { build, type Rollup } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ChromeClient } from "../../../.smoke/cdp.mjs";
import type { TestDocument, TestRow } from "./readerPlace.browserEntry.tsx";

/** The web package; the suite runs from the repository root (`bun run test:web`). */
const WEB = resolvePath("web");

interface Seen {
  key: string;
  section: string | null;
  top: number;
}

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
  evaluate<T>(`purrPlaceTest.${name}(${args.map((arg) => JSON.stringify(arg)).join(", ")})`);

const mount = async (doc: TestDocument): Promise<void> => {
  await call("mount", doc);
  await call("frames", 3);
};

/** Scrolls the pane as a reader does: its own scroll event captures the place. */
const scrollTo = async (top: number): Promise<void> => {
  await evaluate(`document.querySelector("[data-diff-root]").scrollTop = ${top}`);
  await call("frames", 3);
};

/** `hunks` hunks of `size` rows: every seventh row is a wrapped one, twice as tall. */
const hunksOf = (hunks: number, size: number, head: boolean): TestDocument["hunks"] =>
  Array.from({ length: hunks }, (_, hunk) => ({
    head,
    rows: Array.from({ length: size }, (_row, i): TestRow => {
      const line = hunk * 100 + i + 1;
      return { line, height: line % 7 === 0 ? 40 : 20 };
    }),
  }));

const FILE: TestDocument = { sections: null, hunks: hunksOf(4, 12, true) };
const FOLDER: TestDocument = { sections: ["a.ts", "b.ts"], hunks: hunksOf(3, 9, true) };
const HEADLESS: TestDocument = { sections: ["a.ts", "b.ts"], hunks: hunksOf(3, 9, false) };

/** `doc` with every row of `line` made `height` tall. */
const withHeight = (doc: TestDocument, line: number, height: number): TestDocument => ({
  ...doc,
  hunks: doc.hunks.map((hunk) => ({
    ...hunk,
    rows: hunk.rows.map((row) => (row.line === line ? { line, height } : row)),
  })),
});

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
        entry: join(WEB, "src/lib/readerPlace.browserEntry.tsx"),
        formats: ["iife"],
        name: "purrPlaceTest",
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
  chrome = await ChromeClient.launch(mkdtempSync(join(scratchRoot, "purr-reader-place-")));
  ({ sessionId } = await chrome.createTarget());
  await chrome.send("Page.enable", {}, sessionId);
  await chrome.send("Runtime.enable", {}, sessionId);
  const css = ["tokens.css", "diff-canvas.css"]
    .map((name) => readFileSync(join(WEB, "src/styles", name), "utf8"))
    .join("\n");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}\nbody { margin: 0 }</style></head><body></body></html>`;
  // Served from loopback, a secure context as purr's own page is.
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
  await evaluate(`${entry.code}\n;globalThis.purrPlaceTest = purrPlaceTest; 0`);
}, 240_000);

afterAll(async () => {
  await chrome?.close();
  server?.close();
});

describe("the reader's row under the sticky headers, in a real browser", () => {
  it.each([
    ["a file", FILE],
    ["a file under the Rendered/Raw toolbar", { ...FILE, toolbar: true }],
    ["a folder", FOLDER],
    ["a folder with toolbars", { ...FOLDER, toolbar: true }],
    ["a folder without hunk headers", HEADLESS],
  ])(
    "%s: the row captured is the first one seen whole, wherever it is scrolled to",
    async (_, doc) => {
      await mount(doc);
      const wrong: unknown[] = [];
      let checked = 0;
      for (let top = 0; top < 900; top += 7) {
        await evaluate(`document.querySelector("[data-diff-root]").scrollTop = ${top}`);
        const seen = await call<Seen | null>("firstWhole");
        const captured = await call<Seen | null>("captured");
        checked += 1;
        if (seen?.key !== captured?.key || seen?.section !== captured?.section)
          wrong.push({ top, seen, captured });
      }
      expect(checked).toBeGreaterThan(100);
      expect(wrong).toEqual([]);
    },
    60_000,
  );

  it.each([
    ["a file", FILE],
    ["a folder", FOLDER],
    ["a folder without hunk headers", HEADLESS],
  ])(
    "%s: rows the headers cover may change height, and the first row seen whole does not move",
    async (_, doc) => {
      // Every place a row can be cut at: the header's edge falls on each part of a row in turn.
      for (const top of [203, 210, 217, 224, 231]) {
        await mount(doc);
        await scrollTo(top);
        const before = (await call<Seen | null>("firstWhole"))!;
        const line = Number(before.key.split(":")[1]);
        await call("change", withHeight(withHeight(doc, line - 1, 65), line - 2, 65));
        const after = (await call<Seen | null>("firstWhole"))!;
        expect(after, `scrolled to ${top}`).toEqual(before);
      }
    },
    60_000,
  );

  it("a row that taller headers would cover comes out directly below them", async () => {
    await mount(HEADLESS);
    await scrollTo(217);
    const before = (await call<Seen | null>("firstWhole"))!;
    expect(before.top).toBeLessThan(37 + 20);
    await call("change", FOLDER);
    const after = (await call<Seen | null>("firstWhole"))!;
    const hunkHead = await evaluate<number>(
      `document.querySelector("tr[data-hunk-head]").getBoundingClientRect().height`,
    );
    expect(after.key).toBe(before.key);
    expect(after.top).toBeCloseTo(37 + hunkHead, 0);
  }, 60_000);

  // Folders whose first file ends under the headers, with no row in view below it.
  const ENDS: [string, TestDocument][] = [
    ["an image", { ...FOLDER, rowless: { "b.ts": 2000 } }],
    [
      "collapsed files, then an image",
      {
        ...FOLDER,
        sections: ["a.ts", "b.ts", "c.ts", "d.ts"],
        rowless: { "b.ts": 0, "c.ts": 0, "d.ts": 900 },
      },
    ],
    [
      "collapsed files, then one with rows below the pane",
      {
        ...FOLDER,
        sections: ["a.ts", "b.ts", "c.ts"],
        rowless: { "b.ts": 500 },
      },
    ],
  ];
  /** How far the first file's end reaches below the pane's top: from under every header to one. */
  const REACHES = [90, 60, 50, 40, 30, 20, 10];

  /** Puts the end of the first file `reach` px below the pane's top. */
  const scrollToEnd = async (doc: TestDocument, reach: number): Promise<void> => {
    await mount(doc);
    await scrollTo((await call<Record<string, number>>("headers"))["b.ts"]! - reach);
  };

  it.each(ENDS)(
    "a file that ends under the headers, before %s: the next file's header does not move",
    async (_, doc) => {
      const [first, second, third] = doc.hunks;
      const changes: [string, TestDocument][] = [
        [
          "wrap",
          {
            ...doc,
            hunks: doc.hunks.map((hunk) => ({
              ...hunk,
              rows: hunk.rows.map((row) => ({
                ...row,
                height: row.line % 3 === 0 ? 60 : row.height,
              })),
            })),
          },
        ],
        ["context", { ...doc, hunks: [...hunksOf(6, 30, true)] }],
        [
          "whitespace",
          {
            ...doc,
            hunks: [
              first!,
              { ...second!, rows: second!.rows.slice(4) },
              { ...third!, rows: third!.rows.slice(0, -2) },
            ],
          },
        ],
      ];
      const moved: unknown[] = [];
      for (const [change, next] of changes) {
        for (const reach of REACHES) {
          // At 90 the file's last row is on screen: it is what stays while rows come after it.
          if (change === "context" && reach === 90) continue;
          await scrollToEnd(doc, reach);
          await call("change", next);
          const after = (await call<Record<string, number>>("headers"))["b.ts"]!;
          if (Math.abs(after - reach) > 0.5) moved.push({ change, reach, after });
        }
      }
      expect(moved).toEqual([]);
    },
    60_000,
  );

  it.each(ENDS)(
    "Back returns to a file that ends under the headers, before %s",
    async (_, doc) => {
      const lost: unknown[] = [];
      for (const reach of REACHES) {
        await scrollToEnd(doc, reach);
        const back = await call<{ row: string | null; restored: boolean }>("leaveAndReturn");
        const after = (await call<Record<string, number>>("headers"))["b.ts"]!;
        if (back.row === null || !back.restored || Math.abs(after - reach) > 0.5)
          lost.push({ reach, ...back, after });
      }
      expect(lost).toEqual([]);
    },
    60_000,
  );

  it("Back to a row that is gone does not move the page to the file after it", async () => {
    const [first] = FOLDER.hunks;
    await scrollToEnd(FOLDER, 90);
    await call("leaveAndReturn", { ...FOLDER, hunks: [first!] });
    expect(await evaluate(`document.querySelector("[data-diff-root]").scrollTop`)).toBe(0);
  }, 60_000);

  it("a file whose own header is on screen is held by it when none of its rows are left", async () => {
    const rows = (from: number, count: number): TestDocument => ({
      ...FOLDER,
      hunks: [
        {
          head: true,
          rows: Array.from({ length: count }, (_, i) => ({ line: from + i, height: 20 })),
        },
      ],
      rowless: { "b.ts": 2000 },
    });
    await mount(rows(1, 3));
    await scrollTo(0);
    await call("change", rows(500, 9));
    expect((await call<Record<string, number>>("headers"))["a.ts"]).toBe(0);
  }, 60_000);

  it("a capture measures as many boxes in a long file as in a short one, but for the search", async () => {
    const reads = async (rows: number): Promise<number> => {
      await mount({ sections: null, hunks: hunksOf(rows / 50, 50, true) });
      await scrollTo(517);
      return (await call<{ reads: number }>("captured")).reads;
    };
    // Eight times the rows: three more steps of a binary search, each of which may probe once more.
    expect((await reads(4000)) - (await reads(500))).toBeLessThanOrEqual(6);
  }, 60_000);
});
