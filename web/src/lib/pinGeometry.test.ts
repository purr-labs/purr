// Over the real page's markup (jsdom has the elements, but no layout): only the rectangles are
// made up here, by the same rules as the browser's: rows in document order, and headers that stick.
import type { BlobPayload, DiffFile, DiffHunk, ReviewThreadPayload } from "@purr/api-types";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DiffPane } from "../components/DiffPane.tsx";
import {
  blocksKey,
  diffKey,
  highlightKey,
  notesKey,
  prBlobQuery,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import type { UiState } from "../store.ts";
import {
  diffAt,
  emptyNotes,
  fixtureRef,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { NESTED, nestedFile, nestedHunk } from "../test/nestedDiff.ts";
import { scrollMemory } from "./panels.ts";
import { createPinGeometry, type PinGeometry } from "./pinGeometry.ts";

const REVS = { left: "base-sha", right: "head-sha" };
const PANE_TOP = 50;
const PANE_HEIGHT = 600;
const FILE_HEAD = 37;
const TOOLBAR = 36;
const HUNK_HEAD = 28;

/** Tells chunks they came near the pane or left it. */
class FakeIntersectionObserver {
  static all = new Set<FakeIntersectionObserver>();
  private readonly watched = new Set<Element>();
  constructor(private readonly callback: IntersectionObserverCallback) {
    FakeIntersectionObserver.all.add(this);
  }
  observe(element: Element): void {
    this.watched.add(element);
  }
  unobserve(element: Element): void {
    this.watched.delete(element);
  }
  disconnect(): void {
    FakeIntersectionObserver.all.delete(this);
  }
  static report(element: Element, isIntersecting: boolean, height = 0): void {
    for (const observer of FakeIntersectionObserver.all) {
      if (!observer.watched.has(element)) continue;
      const entry = { target: element, isIntersecting, boundingClientRect: { height } };
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what the page reads of one
      observer.callback([entry as IntersectionObserverEntry], observer as never);
    }
  }
}

const context = (from: number, to: number): DiffHunk => ({
  header: `@@ -${from} +${from} @@`,
  oldStart: from,
  newStart: from,
  lines: Array.from({ length: to - from + 1 }, (_, index) => ({
    type: "context",
    oldNumber: from + index,
    newNumber: from + index,
    text: `line ${from + index}`,
  })),
});

const root = (): HTMLElement => document.querySelector<HTMLElement>("[data-diff-root]")!;
const row = (line: number, path = "src/a.ts"): HTMLElement =>
  document.querySelector<HTMLElement>(
    `table[data-path="${path}"] tr[data-right-key="RIGHT:${line}"]`,
  )!;
const chunks = (path = "src/a.ts"): HTMLTableSectionElement[] => [
  ...document.querySelector<HTMLTableElement>(`table[data-path="${path}"]`)!.tBodies,
];

const show = async (
  files: DiffFile[],
  {
    dir = null,
    ui = {},
    threads = [],
  }: {
    dir?: string | null;
    ui?: Partial<UiState>;
    threads?: ReviewThreadPayload[];
  } = {},
): Promise<void> => {
  const path = files[0]!.displayPath!;
  resetUi({
    pr: fixtureRef,
    scope: "head",
    path,
    dir,
    view: "unified",
    hideWhitespace: false,
    booted: true,
    panels: { active: "main", panels: [{ id: "main", path, dir }] },
    ...ui,
  });
  queryClient.setQueryData(
    sessionKey(fixtureRef),
    makeSession({ headFiles: files.map((file) => makeFile(file.displayPath!)) }),
  );
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads }));
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  for (const file of files) {
    const at = file.displayPath!;
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", at, 3, false),
      diffAt(queryClient, "head", { files: [file], revs: REVS, whitespaceOnly: false }),
    );
    for (const [side, blob, rev] of [
      ["LEFT", "old-blob", REVS.left],
      ["RIGHT", "new-blob", REVS.right],
    ] as const) {
      const { lines, blocks } = NESTED[side];
      const answer = { blob, language: "typescript" };
      queryClient.setQueryData(highlightKey(fixtureRef, blob, rev, at), { ...answer, lines });
      queryClient.setQueryData(blocksKey(fixtureRef, blob, rev, at), { ...answer, blocks });
    }
  }
  render(createElement(QueryClientProvider, { client: queryClient }, createElement(DiffPane)));
  await act(async () => {});
};

/** Each element's natural top in the document, and its height. */
let boxes: Map<Element, { top: number; height: number }>;
/** The device's pixels in one of the page's: 1.1 on a page zoomed to 110%. */
let zoom: number;
let paneHeight: number;
let reads: number;
let cellWidth: number;

/** Lays out the page as it is now: until then it has no layout, as in a hidden tab. `heights`: of the rows that aren't 20 px high. */
const layOut = (heights: ReadonlyMap<Element, number> = new Map(), above = 0): void => {
  boxes = new Map();
  const boxOf = (element: Element): number => {
    if (element.hasAttribute("data-section-head")) return FILE_HEAD;
    if (element.hasAttribute("data-rendered-raw-toolbar")) return TOOLBAR;
    if (element.hasAttribute("data-hunk-head")) return HUNK_HEAD;
    if (element.classList.contains("comment-row")) return 90;
    const styled = element instanceof HTMLElement ? Number.parseFloat(element.style.height) : NaN;
    return Number.isNaN(styled) ? 20 : styled;
  };
  let y = above;
  const place = (element: Element): void => {
    const top = y;
    const isLeaf = element.matches(
      "[data-section-head], [data-rendered-raw-toolbar], tr, .file-section-placeholder",
    );
    if (isLeaf) y += heights.get(element) ?? boxOf(element);
    else for (const child of element.children) place(child);
    // The section's border.
    if (element.hasAttribute("data-section-path")) y += 1;
    boxes.set(element, { top, height: y - top });
  };
  for (const child of root().children) place(child);
};

const rectOf = (element: Element): DOMRect => {
  if (element instanceof HTMLTableCellElement) {
    const { top, height } = rectOf(element.parentElement!);
    return new DOMRect(800 - cellWidth, top, cellWidth, height);
  }
  const box = boxes.get(element);
  if (element === root() && boxes.size > 0) return new DOMRect(0, PANE_TOP, 800, paneHeight);
  if (!box) return new DOMRect(0, 0, 0, 0);
  let top = box.top - root().scrollTop * zoom;
  const inset = (() => {
    const file = element.closest("[data-section-path]") ? FILE_HEAD : 0;
    if (element.hasAttribute("data-section-head")) return 0;
    if (element.hasAttribute("data-rendered-raw-toolbar")) return file;
    if (!element.hasAttribute("data-hunk-head")) return null;
    const toolbar = element.closest(".diff-table-wrap")!.parentElement!;
    return file + (toolbar.querySelector("[data-rendered-raw-toolbar]") ? TOOLBAR : 0);
  })();
  if (inset !== null) {
    const holder = boxes.get(
      element.closest("table") ??
        element.closest("[data-section-path]") ??
        root().lastElementChild!,
    )!;
    const last = holder.top + holder.height - box.height - root().scrollTop * zoom;
    top = Math.min(Math.max(top, inset), last);
  }
  // Rectangles are single precision floats.
  const px = (value: number): number => Math.fround(value / zoom);
  return new DOMRect(0, PANE_TOP + px(top), 800, px(box.height));
};

const geometry = (): PinGeometry => createPinGeometry(root());
/** Scrolls the pane there and asks. */
const scrolledTo = (pins: PinGeometry, scrollTop: number): ReturnType<PinGeometry["at"]> => {
  root().scrollTop = scrollTop;
  return pins.at(scrollTop);
};
const topsIn = (pins: PinGeometry, scrollTop: number, rows: readonly number[]): number[] => {
  const { tops } = pins.at(scrollTop)!;
  return rows.map((at) => tops.topOf(at));
};
const upTo = (count: number): number[] => Array.from({ length: count + 1 }, (_, at) => at);

/** The stylesheet's own rules for where a hunk header sticks, its variables filled in for jsdom. */
const stickyRules = (): string => {
  const css = readFileSync(join(dirname(__filename), "../styles/diff-canvas.css"), "utf8");
  const rules = css.match(/^[^\n{}]*\.hunk-head \{[^}]*\btop: [^}]*\}/gm)!;
  expect(rules).toHaveLength(4);
  const px: Record<string, number> = {
    "file-section-head-h": FILE_HEAD,
    "rendered-raw-toolbar-h": TOOLBAR,
    "file-section-toolbar-top": FILE_HEAD + TOOLBAR,
  };
  return rules
    .join("\n")
    .replace(/top: var\(--([\w-]+)\)/g, (_, name: string) => `top: ${px[name]}px`);
};

beforeEach(() => {
  const style = document.createElement("style");
  style.textContent = stickyRules();
  document.head.replaceChildren(style);
  zoom = 1;
  cellWidth = 700;
  paneHeight = PANE_HEIGHT;
  boxes = new Map();
  FakeIntersectionObserver.all.clear();
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => undefined)),
  );
  const counted = <T>(answer: (element: Element) => T) =>
    function (this: Element): T {
      reads += 1;
      return answer(this);
    };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(counted(rectOf));
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(
    counted((element) => (element === root() && boxes.size > 0 ? paneHeight : 0)),
  );
  const computed = getComputedStyle;
  vi.stubGlobal("getComputedStyle", (element: Element) => {
    reads += 1;
    return computed(element);
  });
  for (const name of ["offsetTop", "offsetHeight"] as const)
    vi.spyOn(HTMLElement.prototype, name, "get").mockImplementation(counted(() => 0));
});
afterEach(() => {
  cleanup();
  scrollMemory.clear();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const plain = (path: string, ...hunks: DiffHunk[]): DiffFile =>
  nestedFile(path, { hunks, oldBlob: "old-plain", newBlob: "new-plain" });

describe("the rows of the hunk whose header is stuck", () => {
  it("reads the layout once, however often it is asked while scrolling", async () => {
    await show([plain("src/a.ts", context(1, 40), context(60, 99))]);
    layOut();
    const pins = geometry();
    reads = 0;
    expect(scrolledTo(pins, 0)).not.toBeNull();
    expect(pins.paneHeight).toBe(PANE_HEIGHT);
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    for (let step = 1; step <= 200; step++) {
      const { tops, offset } = scrolledTo(pins, step * 5.5)!;
      tops.topOf(tops.rowAt(Math.max(0, offset)));
      expect(pins.paneHeight).toBe(PANE_HEIGHT);
    }
    expect(reads).toBe(0);
    pins.stale();
    expect(reads).toBe(0);
    pins.at(1100);
    const once = reads;
    expect(once).toBeGreaterThan(0);
    pins.at(1101);
    expect(reads).toBe(once);
  });

  it("has the rows where they are, whatever their heights", async () => {
    await show([plain("src/a.ts", context(1, 6))]);
    layOut(
      new Map([
        [row(2), 40],
        [row(4), 160],
      ]),
    );
    const pins = geometry();
    const { tops } = scrolledTo(pins, 0)!;
    expect(upTo(6).map((at) => tops.topOf(at))).toEqual([0, 20, 60, 80, 240, 260, 280]);
    expect(tops.end).toBe(280);
    expect([0, 19.9, 20, 59.9, 60, 239.9, 240, 279.9].map((y) => tops.rowAt(y))).toEqual([
      0, 0, 1, 1, 2, 3, 4, 5,
    ]);
    pins.stale();
    layOut();
    expect(topsIn(pins, 0, [2, 6])).toEqual([40, 120]);
  });

  it("counts a line that says there is no newline, and no comment", async () => {
    const hunk = context(1, 3);
    hunk.lines.splice(1, 0, {
      type: "meta",
      oldNumber: null,
      newNumber: null,
      text: "\\ No newline at end of file",
    });
    await show([plain("src/a.ts", hunk)], {
      threads: [makeThread({ path: "src/a.ts", line: 2, originalLine: 2 })],
    });
    expect(document.querySelectorAll("tr.comment-row")).toHaveLength(1);
    layOut();
    expect(topsIn(geometry(), 0, upTo(4))).toEqual([0, 20, 40, 150, 170]);
  });

  it("counts a pair of lines as one row in split view", async () => {
    const [del, add] = [nestedHunk(5, 9)].flatMap(({ lines }) =>
      lines.filter(({ type }) => type !== "context"),
    );
    expect([del!.type, add!.type]).toEqual(["del", "add"]);
    const hunk = { ...context(1, 2), lines: [del!, add!, ...context(20, 21).lines, add!] };
    await show([plain("src/a.ts", hunk)], { ui: { view: "split" } });
    layOut();
    const { tops } = geometry().at(0)!;
    expect(upTo(4).map((at) => tops.topOf(at))).toEqual([0, 20, 40, 60, 80]);
    expect(tops.end).toBe(80);
  });

  it("spreads the rows of chunks that aren't mounted over their placeholders", async () => {
    await show([plain("src/a.ts", context(1, 230), context(300, 310))]);
    const [, , third, fourth, fifth] = chunks();
    for (const chunk of [third!, fourth!, fifth!])
      expect(chunk.className).toBe("row-chunk-placeholder");
    const heights = new Map<Element, number>([
      [third!.rows[0]!, 3000],
      [fifth!.rows[0]!, 900],
    ]);
    layOut(heights);
    const pins = geometry();
    // The third chunk's rows, 60 px each.
    expect(scrolledTo(pins, 2500)!.hunk).toBe(0);
    expect(topsIn(pins, 2500, [99, 100, 101, 149, 150])).toEqual([1980, 2000, 2060, 4940, 5000]);
    // Up to there on, 20 px, and in the last chunk 30 rows of 30 px.
    pins.stale();
    expect(scrolledTo(pins, 5900)!.tops.rowAt(6059)).toBe(201);
    expect(topsIn(pins, 5900, [199, 200, 201, 230])).toEqual([5980, 6000, 6030, 6900]);
    // Once the rows are there, their own tops.
    act(() => FakeIntersectionObserver.report(third!, true));
    await waitFor(() => expect(row(101)).not.toBeNull());
    layOut(heights);
    pins.stale();
    expect(scrolledTo(pins, 1900)).not.toBeNull();
    expect(topsIn(pins, 1900, [100, 101, 149, 150])).toEqual([2000, 2020, 2980, 3000]);
  });

  it("reads only the chunks near the pane", async () => {
    await show([plain("src/a.ts", context(1, 5000))]);
    layOut();
    const pins = geometry();
    root().scrollTop = 0;
    reads = 0;
    pins.at(0);
    // Two chunks are mounted; the others within reach are one rectangle each.
    expect(reads).toBeLessThan(130);
    reads = 0;
    expect(scrolledTo(pins, 70_000)!.tops.topOf(4000)).toBe(80_000);
    expect(reads).toBeLessThan(40);
  });

  it("looks only at what is near the pane, however long the hunk is", async () => {
    const workIn = async (lines: number) => {
      await show([plain("src/a.ts", context(1, lines))]);
      layOut();
      const pins = geometry();
      const real = Object.getOwnPropertyDescriptor(HTMLTableElement.prototype, "tBodies")!;
      let visited = 0;
      const looked = vi
        .spyOn(HTMLTableElement.prototype, "tBodies", "get")
        .mockImplementation(function (this: HTMLTableElement) {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- its elements and length
          return new Proxy([...(real.get!.call(this) as HTMLCollection)], {
            get: (all, key) => {
              if (typeof key === "string" && /^\d+$/.test(key)) visited += 1;
              return Reflect.get(all, key) as unknown;
            },
          }) as never;
        });
      // Every top that is worked out is rounded.
      const rounded = vi.spyOn(Math, "round");
      root().scrollTop = 10_000;
      reads = 0;
      const { tops, rowCount, offset } = pins.at(10_000)!;
      const work = { visited, reads, tops: rounded.mock.calls.length };
      expect(rowCount).toBe(lines);
      expect(tops.topOf(lines)).toBe(lines * 20);
      expect(tops.topOf(lines - 1)).toBe(lines * 20 - 20);
      expect(tops.rowAt(offset)).toBe(500);
      rounded.mockRestore();
      looked.mockRestore();
      cleanup();
      return work;
    };
    const short = await workIn(1500);
    const long = await workIn(30_000);
    // A search halves the chunks: 20 times as many are five more steps.
    expect(long.visited).toBeLessThanOrEqual(short.visited + 15);
    expect(long.visited).toBeLessThan(60);
    expect(long.reads).toBeLessThanOrEqual(short.reads + 5);
    expect(long.tops).toBeLessThanOrEqual(short.tops);
  });

  it("reads a chunk's rows again only when they look different, or it is told", async () => {
    await show([plain("src/a.ts", context(1, 400))]);
    layOut();
    const pins = geometry();
    scrolledTo(pins, 0);
    const all = reads;
    const readsOf = (again: () => void): number => {
      again();
      reads = 0;
      pins.at(root().scrollTop);
      return reads;
    };
    const recheck = (): number => readsOf(() => pins.recheck());
    expect(all).toBeGreaterThan(100);
    expect(recheck()).toBeLessThan(30);
    // As a place is held: the scroll moves, the rows don't.
    root().scrollTop = 7;
    expect(recheck()).toBeLessThan(30);
    expect(topsIn(pins, 7, [1, 49, 50, 99])).toEqual([20, 980, 1000, 1980]);

    layOut(new Map([[row(3), 60]]));
    expect(recheck()).toBeGreaterThan(50);
    expect(topsIn(pins, 7, [2, 3, 50])).toEqual([40, 100, 1040]);
    // Other columns: one line wraps and another no longer does.
    layOut(new Map([[row(9), 60]]));
    cellWidth = 300;
    expect(recheck()).toBeGreaterThan(50);
    expect(topsIn(pins, 7, [2, 3, 9, 50])).toEqual([40, 60, 220, 1040]);
    expect(readsOf(() => pins.stale())).toBeGreaterThan(100);
  });

  it("reads again rather than guess once it is past what it read", async () => {
    await show([plain("src/a.ts", context(1, 50), context(100, 149), context(200, 249))]);
    layOut();
    const pins = geometry();
    scrolledTo(pins, 0);
    reads = 0;
    expect(scrolledTo(pins, 2100)!.hunk).toBe(2);
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    expect(scrolledTo(pins, 1000)!.hunk).toBe(0);
    expect(reads).toBe(0);
    expect(scrolledTo(pins, 0)!.hunk).toBe(0);
    expect(reads).toBeGreaterThan(0);
  });
});

describe("which hunk's header is stuck", () => {
  it("is the next one's from the pixel it sticks at", async () => {
    await show([plain("src/a.ts", context(1, 40), context(60, 99))]);
    layOut();
    const pins = geometry();
    const next = HUNK_HEAD + 800;
    expect(scrolledTo(pins, next - 0.5)).toMatchObject({
      path: "src/a.ts",
      hunk: 0,
      offset: next - 0.5,
      top: HUNK_HEAD,
    });
    expect(pins.at(next - 0.5)!.tops.end).toBe(800);
    expect(scrolledTo(pins, next)).toMatchObject({ hunk: 1, offset: 0 });
  });

  it("is none before the first one, nor after the last one's rows", async () => {
    await show([plain("src/a.ts", context(1, 4))]);
    layOut(new Map(), 100);
    const pins = geometry();
    expect(pins.at(-20)).toBeNull();
    expect(pins.at(99.5)).toBeNull();
    expect(pins.at(100)!.offset).toBe(0);
    expect(pins.at(100 + HUNK_HEAD + 80 - 0.5)!.hunk).toBe(0);
    expect(pins.at(100 + HUNK_HEAD + 80)).toBeNull();
  });

  it("is none in a pane that isn't laid out, or has no diff", async () => {
    await show([plain("src/a.ts", context(1, 4))]);
    paneHeight = 0;
    expect(geometry().at(0)).toBeNull();
    paneHeight = PANE_HEIGHT;
    root().replaceChildren();
    expect(geometry().at(0)).toBeNull();
  });

  it("starts above the first row by the hunk's room, where it has some", async () => {
    await show([nestedFile("src/a.ts", { hunks: [context(100, 149), nestedHunk(12, 16)] })]);
    const rooms = chunks().map((chunk) => chunk.querySelectorAll("tr[data-pin-room]").length);
    expect(rooms).toEqual([0, 5]);
    layOut();
    const pins = geometry();
    const second = boxes.get(chunks()[1]!)!.top;
    expect(scrolledTo(pins, 0)).toMatchObject({ hunk: 0, offset: 0 });
    expect(scrolledTo(pins, second - 1)!.hunk).toBe(0);
    expect(scrolledTo(pins, second)).toMatchObject({ hunk: 1, offset: -100 });
    expect(pins.at(second + 100)!.offset).toBe(0);
    const mounted = topsIn(pins, second, [0, 1, 2]);
    expect(mounted).toEqual([0, 20, 40]);

    // Recycled: the rows are under the room in its placeholder too.
    const chunk = chunks()[1]!;
    const { height } = boxes.get(chunk)!;
    // Not while the reader is there.
    root().scrollTop = 0;
    act(() => FakeIntersectionObserver.report(chunk, false, height));
    await waitFor(() => expect(chunk.className).toBe("row-chunk-placeholder"));
    layOut(new Map([[chunk.rows[1]!, height - HUNK_HEAD]]));
    pins.stale();
    expect(scrolledTo(pins, second)).toMatchObject({ hunk: 1, offset: -100 });
    expect(topsIn(pins, second, [0, 1, 2])).toEqual(mounted);
  });

  it("is the stuck file's in a folder", async () => {
    await show([plain("src/a.ts", context(1, 40)), plain("src/b.ts", context(1, 40))], {
      dir: "src",
    });
    expect(document.querySelectorAll("[data-section-path] table[data-path]")).toHaveLength(2);
    layOut();
    const pins = geometry();
    const top = FILE_HEAD + HUNK_HEAD;
    expect(scrolledTo(pins, 0)).toMatchObject({ path: "src/a.ts", hunk: 0, offset: 0, top });
    const end = boxes.get(document.querySelector("table")!)!;
    const gone = end.top + end.height - FILE_HEAD;
    expect(scrolledTo(pins, gone - 0.5)).toMatchObject({ path: "src/a.ts", offset: 800 + 27.5 });
    // The next file's name is on its way up.
    expect(scrolledTo(pins, gone)).toBeNull();
    const second = boxes.get(chunks("src/b.ts")[0]!)!.top - FILE_HEAD;
    expect(scrolledTo(pins, second - 0.5)).toBeNull();
    expect(scrolledTo(pins, second)).toMatchObject({ path: "src/b.ts", hunk: 0, offset: 0, top });
  });

  it.each([null, "docs"])("is under the Rendered/Raw toolbar (folder: %s)", async (dir) => {
    const files = ["docs/a.md", "docs/b.md"].map((path) => plain(path, context(1, 40)));
    await show(dir === null ? files.slice(0, 1) : files, {
      dir,
      ui: { markdownDiffMode: "raw" },
    });
    expect(document.querySelectorAll("[data-rendered-raw-toolbar]")).toHaveLength(dir ? 2 : 1);
    layOut(new Map(), 300);
    const top = (dir === null ? 0 : FILE_HEAD) + TOOLBAR + HUNK_HEAD;
    for (const path of dir === null ? ["docs/a.md"] : ["docs/a.md", "docs/b.md"]) {
      const sticks = boxes.get(chunks(path)[0]!)!.top + HUNK_HEAD - top;
      // Read before the toolbar is stuck, while it is, with the header stuck too, and just past
      // the file and further on, where the toolbar left with it.
      for (const readAt of [0, sticks - 10, sticks + 300, sticks + 905, sticks + 1150]) {
        const pins = geometry();
        scrolledTo(pins, readAt);
        expect(pins.at(sticks - 0.5)?.path).not.toBe(path);
        expect(pins.at(sticks), `${path} read at ${readAt}`).toMatchObject({
          path,
          offset: 0,
          top,
        });
        expect(pins.at(sticks + 30)!.offset).toBe(30);
      }
    }
  });

  it("is none over rendered Markdown, whose rows aren't the diff's", async () => {
    // Paragraphs, of which the last is new.
    const lines = context(1, 40).lines.map(({ text }, at) => (at % 2 === 0 ? text : ""));
    const hunk = context(1, 39);
    for (const line of hunk.lines) line.text = lines[line.newNumber! - 1]!;
    Object.assign(hunk.lines.at(-1)!, { type: "add", oldNumber: null });
    const file = plain("docs/a.md", hunk);
    for (const rev of [REVS.left, REVS.right]) {
      const shown = rev === REVS.left ? lines.slice(0, 38) : lines;
      const blob: BlobPayload = {
        owner: "octo",
        repo: "purr",
        rev,
        oid: `blob-${rev}`,
        path: "docs/a.md",
        content: shown.join("\n"),
        lines: shown,
        totalLines: shown.length,
        binary: false,
        size: 1000,
      };
      const { queryKey } = prBlobQuery(fixtureRef, "unbound", "docs/a.md", rev);
      queryClient.setQueryData(queryKey, blob);
    }
    await show([file], { ui: { markdownDiffMode: "rendered" } });
    await waitFor(() =>
      expect(document.querySelector("table[data-md-rendered] tr[data-hunk-head]")).not.toBeNull(),
    );
    layOut();
    const { top } = boxes.get(document.querySelector("tr[data-hunk-head]")!)!;
    expect(geometry().at(top)).toBeNull();
  });

  it("has a slot exactly at a row's top on a zoomed page", async () => {
    await show([plain("src/a.ts", context(1, 40), context(60, 99))]);
    layOut();
    zoom = 1.1;
    for (const readAt of [0, 7, 333]) {
      const pins = geometry();
      scrolledTo(pins, readAt / zoom);
      for (let at = 0; at < 40; at++) {
        const { offset, tops } = pins.at((at * 20) / zoom)!;
        expect(offset === tops.topOf(at), `row ${at}`).toBe(true);
        expect(tops.rowAt(offset)).toBe(at);
      }
      expect(pins.at((HUNK_HEAD + 800) / zoom)!.hunk).toBe(1);
      expect(pins.at((HUNK_HEAD + 799) / zoom)!.hunk).toBe(0);
    }
  });
});
