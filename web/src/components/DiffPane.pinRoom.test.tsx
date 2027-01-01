import type { DiffFile, DiffHunk, Side } from "@purr/api-types";
import { QueryClientProvider, type QueryKey } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetGestureTrackingForTests, setGestureActiveForTesting } from "../lib/gesture.ts";
import { captureContextAnchors, queryLineElement, scrollMemory } from "../lib/panels.ts";
import { pointedAt } from "../lib/scopeLine.ts";
import { readGlobal, resetUiState } from "../lib/uiState.ts";
import { blocksKey, diffKey, highlightKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  openExclusiveModal,
  setPinOpeningLines,
  setShowCurrentBlock,
  useUi,
  type UiState,
} from "../store.ts";
import {
  diffAt,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { NESTED, nestedFile, nestedHunk } from "../test/nestedDiff.ts";
import { DiffPane } from "./DiffPane.tsx";
import { SettingsModal } from "./SettingsModal.tsx";

const REVS = { left: "base-sha", right: "head-sha" };
const BLOBS: Record<Side, string> = { LEFT: "old-blob", RIGHT: "new-blob" };

let requested: string[];
/** Blocks are answered once this is opened. */
let gate: { opened: Promise<void>; open: () => void };
/** What the old side answers instead. */
let oldSide: {
  highlight?: { lines: null; after?: Promise<void> };
  blocks?: "none" | "fails" | "never";
};
let newSideFails: boolean;

const highlightAnswer = (side: Side) => ({
  blob: BLOBS[side],
  language: "typescript",
  lines: side === "LEFT" && oldSide.highlight ? null : NESTED[side].lines,
});
const blocksAnswer = (side: Side) => ({
  blob: BLOBS[side],
  language: "typescript",
  blocks: side === "LEFT" && oldSide.blocks === "none" ? null : NESTED[side].blocks,
});
const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

/** What an earlier look at the file leaves in the cache. */
const cacheSides = (path: string): void => {
  for (const side of ["LEFT", "RIGHT"] as const) {
    const rev = side === "LEFT" ? REVS.left : REVS.right;
    queryClient.setQueryData(
      highlightKey(fixtureRef, BLOBS[side], rev, path),
      highlightAnswer(side),
    );
    queryClient.setQueryData(blocksKey(fixtureRef, BLOBS[side], rev, path), blocksAnswer(side));
  }
};

const show = (
  view: UiState["view"],
  {
    files = [nestedFile("src/a.ts")],
    dir = null,
    ui = {},
    cached = true,
    missing,
  }: {
    files?: DiffFile[];
    dir?: string | null;
    ui?: Partial<UiState>;
    cached?: boolean;
    /** What the cache lacks nevertheless. */
    missing?: QueryKey;
  } = {},
) => {
  const path = files[0]!.displayPath!;
  resetUi({
    pr: fixtureRef,
    scope: "head",
    path,
    dir,
    view,
    hideWhitespace: false,
    booted: true,
    panels: { active: "main", panels: [{ id: "main", path, dir }] },
    ...ui,
  });
  queryClient.setQueryData(
    sessionKey(fixtureRef),
    makeSession({
      headFiles: files.map((file) => makeFile(file.displayPath!, { additions: 3, deletions: 3 })),
    }),
  );
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  for (const file of files) {
    for (const [context, hidden] of [
      [3, false],
      [12, false],
      [3, true],
    ] as const) {
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", "head", file.displayPath!, context, hidden),
        diffAt(queryClient, "head", { files: [file], revs: REVS, whitespaceOnly: false }),
      );
    }
    if (cached) cacheSides(file.displayPath!);
  }
  if (missing) queryClient.removeQueries({ queryKey: missing, exact: true });
  return render(<DiffPane panelId="main" />, { wrapper });
};

const root = (): HTMLElement => document.querySelector<HTMLElement>("[data-diff-root]")!;
const chunks = (path = "src/a.ts"): HTMLTableSectionElement[] => [
  ...document.querySelector<HTMLTableElement>(`table[data-path="${path}"]`)!.tBodies,
];
/** Each of a chunk's static rows: the lines it has, with their sides in split view. */
const roomOf = (chunk: HTMLTableSectionElement): string[] =>
  [...chunk.querySelectorAll("tr[data-pin-row]")].map((row) =>
    [...row.querySelectorAll<HTMLElement>('[data-pin-cell="code"][data-pin-line]')]
      .map(({ dataset }) => `${dataset.pinSide}:${dataset.pinLine}`)
      .join(" "),
  );
const rooms = (path?: string): string[][] => chunks(path).map(roomOf);
const roomCount = (): number => document.querySelectorAll("tr[data-pin-row]").length;
const blockRequests = (): string[] => requested.filter((url) => url.includes("/blocks?"));
/** Everything asked for is in, but the diffs, which are never answered. */
const settle = async (): Promise<void> => {
  const isAnswered = ({ queryKey }: { queryKey: readonly unknown[] }) => queryKey[2] !== "diff";
  await waitFor(() => expect(queryClient.isFetching({ predicate: isAnswered })).toBe(0));
  await act(async () => {});
};

/** The pane goes to another file, or a folder. */
const open = (path: string, dir: string | null = null): void =>
  act(() =>
    useUi.setState({
      path,
      dir,
      panels: { active: "main", panels: [{ id: "main", path, dir }] },
    }),
  );

const pause = (ms: number): Promise<void> =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

const R = (...lines: number[]): string[] => lines.map((line) => `RIGHT:${line}`);
const UNIFIED_ROOMS = [R(1, 4), R(1, 4, 7, 8, 9), R(1, 8, 16, 17, 18)];

beforeEach(() => {
  requested = [];
  oldSide = {};
  newSideFails = false;
  const { promise, resolve } = Promise.withResolvers<void>();
  gate = { opened: promise, open: resolve };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      const rev = new URL(url, "http://localhost").searchParams.get("rev") ?? "";
      const side = rev === REVS.left ? "LEFT" : "RIGHT";
      // Its answer is the test's to put in the cache.
      if (url.includes("/diff")) return new Promise<Response>(() => undefined);
      if (url.includes("/highlight?")) {
        if (side === "LEFT") await oldSide.highlight?.after;
        return json(highlightAnswer(side));
      }
      if (url.includes("/blocks?")) {
        await gate.opened;
        if (side === "LEFT" && oldSide.blocks === "never") await new Promise(() => undefined);
        if (side === "LEFT" ? oldSide.blocks === "fails" : newSideFails)
          return new Response("{}", { status: 500 });
        return json(blocksAnswer(side));
      }
      return json({});
    }),
  );
});
afterEach(() => {
  cleanup();
  scrollMemory.clear();
  queryClient.clear();
  resetGestureTrackingForTests();
  resetUiState();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the room above a hunk", () => {
  it("has the openers of a hunk three blocks deep between its header and its first row", () => {
    show("unified", { files: [nestedFile("src/a.ts", { hunks: [nestedHunk(8, 14)] })] });
    const [chunk] = chunks();
    expect(roomOf(chunk!)).toEqual(R(1, 4, 7));
    const [head, first, , , code] = chunk!.rows;
    expect(head!.hasAttribute("data-hunk-head")).toBe(true);
    expect(first!.textContent).toContain("export function sync( items, opts) {");
    expect(code!.dataset.rightKey).toBe("RIGHT:8");
  });

  it("is there from the first paint, for each hunk", () => {
    show("unified");
    expect(rooms()).toEqual(UNIFIED_ROOMS);
    const tinted = [...document.querySelectorAll('[data-pin-tint="add"][data-pin-cell="code"]')];
    // Its own row is in the first hunk.
    expect(tinted.map((cell) => cell.getAttribute("data-pin-line"))).toEqual(["7"]);
    expect(document.querySelectorAll("[data-pin-omitted]:not(:empty)")).toHaveLength(1);
  });

  it("has each side's own in split view", () => {
    show("split");
    expect(rooms()[1]).toEqual([
      "LEFT:1 RIGHT:1",
      "LEFT:4 RIGHT:4",
      "LEFT:8 RIGHT:7",
      "LEFT:9 RIGHT:8",
      "RIGHT:9",
    ]);
    // As many cells as the diff's own rows.
    const [row] = chunks()[1]!.querySelectorAll("tr[data-pin-row]");
    expect(row!.children).toHaveLength(chunks()[1]!.rows[6]!.children.length);
  });

  it("is in split view's one column too", () => {
    const [hunk] = [nestedHunk(8, 13)];
    const lines = hunk.lines.map((line) => ({ ...line, type: "add" as const, oldNumber: null }));
    const added = nestedFile("src/a.ts", {
      status: "added",
      oldPath: null,
      oldBlob: null,
      hunks: [{ ...hunk, oldStart: 0, lines }],
    });
    show("split", { files: [added] });
    expect(rooms()).toEqual([R(1, 4, 7)]);
    const [, row] = chunks()[0]!.rows;
    expect(row!.children).toHaveLength(chunks()[0]!.rows[4]!.children.length);
  });

  it("changes nothing when the blocks come after the rows, until the layout changes", async () => {
    show("unified", { cached: false });
    await waitFor(() => expect(blockRequests()).toHaveLength(2));
    const rows = [...document.querySelectorAll("tr")];
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(root(), {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
    gate.open();
    await settle();
    expect(
      queryClient.getQueryData(blocksKey(fixtureRef, "new-blob", "head-sha", "src/a.ts")),
    ).toBeTruthy();
    expect([...document.querySelectorAll("tr")]).toEqual(rows);
    changes.push(...observer.takeRecords());
    observer.disconnect();
    expect(changes).toEqual([]);

    // Rows rendered again for another reason.
    act(() => useUi.setState({ wrap: false }));
    act(() => useUi.setState({ commentsMode: "collapsed" }));
    expect(roomCount()).toBe(0);
    act(() => useUi.setState({ view: "split" }));
    expect(roomCount()).toBeGreaterThan(0);
    act(() => useUi.setState({ view: "unified" }));
    expect(rooms()).toEqual(UNIFIED_ROOMS);
  });

  it("is decided again for a file that was left and opened again", async () => {
    show("unified", { files: [nestedFile("src/a.ts"), nestedFile("src/b.ts")], cached: false });
    gate.open();
    await settle();
    expect(roomCount()).toBe(0);
    open("src/b.ts");
    await settle();
    open("src/a.ts");
    expect(rooms()).toEqual(UNIFIED_ROOMS);
    open("src/b.ts");
    queryClient.removeQueries({ queryKey: ["global", "blocks"] });
    open("src/a.ts");
    expect(roomCount()).toBe(0);
  });

  it("loses the opening lines that come into view, whatever way they do", async () => {
    const replaceHunks = (...hunks: DiffHunk[]): void =>
      act(() => {
        queryClient.setQueryData(
          diffKey(fixtureRef, "unbound", "head", "src/a.ts", 3, false),
          diffAt(queryClient, "head", {
            files: [nestedFile("src/a.ts", { hunks })],
            revs: REVS,
            whitespaceOnly: false,
          }),
        );
      });
    show("unified");
    expect(rooms()[1]).toEqual(R(1, 4, 7, 8, 9));
    // More context above the hunk, up to the line of its two inmost openers.
    replaceHunks(nestedHunk(8, 16));
    await waitFor(() => expect(rooms()).toEqual([R(1, 4, 7)]));
    // Joined to the hunk before, whose rows have all of them.
    replaceHunks(nestedHunk(5, 16));
    await waitFor(() => expect(rooms()).toEqual([R(1, 4)]));
    replaceHunks(nestedHunk(1, 16));
    await waitFor(() => expect(rooms()).toEqual([[]]));
  });

  it("goes and comes back with the setting", () => {
    show("unified");
    const code = document.querySelectorAll("tr:not([data-pin-row])").length;
    act(() => setPinOpeningLines(false));
    expect(roomCount()).toBe(0);
    expect(document.querySelectorAll("tr")).toHaveLength(code);
    act(() => setPinOpeningLines(true));
    expect(rooms()).toEqual(UNIFIED_ROOMS);
  });

  it("is decided again by the setting, for blocks that came late", async () => {
    show("unified", { cached: false });
    gate.open();
    await settle();
    expect(roomCount()).toBe(0);
    act(() => setPinOpeningLines(false));
    act(() => setPinOpeningLines(true));
    expect(rooms()).toEqual(UNIFIED_ROOMS);
  });

  it.each([{ context: 12 }, { hideWhitespace: true }])(
    "is decided again by %o, for blocks that came late",
    async (change) => {
      show("unified", { cached: false });
      gate.open();
      await settle();
      expect(roomCount()).toBe(0);
      act(() => useUi.setState(change));
      expect(rooms()).toEqual(UNIFIED_ROOMS);
    },
  );

  it("is decided by a new context once its rows are in, not by those shown until then", async () => {
    show("unified", { cached: false });
    gate.open();
    await settle();
    act(() => useUi.setState({ context: 25 }));
    expect(roomCount()).toBe(0);
    act(() => {
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/a.ts", 25, false),
        diffAt(queryClient, "head", {
          files: [nestedFile("src/a.ts", { hunks: [nestedHunk(8, 23)] })],
          revs: REVS,
          whitespaceOnly: false,
        }),
      );
    });
    await waitFor(() => expect(rooms()).toEqual([R(1, 4, 7)]));
  });

  it.each([
    ["one side's blocks", blocksKey(fixtureRef, "old-blob", "base-sha", "src/a.ts")],
    ["the highlighting", highlightKey(fixtureRef, "new-blob", "head-sha", "src/a.ts")],
  ])("has none without %s", (_what, missing) => {
    show("unified");
    expect(roomCount()).toBeGreaterThan(0);
    cleanup();
    show("unified", { missing });
    expect(roomCount()).toBe(0);
  });

  it("is there when the other side has no blocks to give", () => {
    oldSide = { blocks: "none" };
    show("unified");
    expect(rooms()).toEqual(UNIFIED_ROOMS);
    cleanup();
    show("split");
    expect(rooms()).toEqual(UNIFIED_ROOMS);
  });

  it("is there when the other side has no highlighting, so is never asked for blocks", async () => {
    oldSide = { highlight: { lines: null } };
    show("unified", { files: [nestedFile("src/a.ts"), nestedFile("src/b.ts")], cached: false });
    gate.open();
    await settle();
    expect(blockRequests()).toHaveLength(1);
    open("src/b.ts");
    await settle();
    open("src/a.ts");
    expect(rooms()).toEqual(UNIFIED_ROOMS);
  });

  it("is there when the other side's blocks couldn't be got", async () => {
    oldSide = { blocks: "fails" };
    show("unified", { files: [nestedFile("src/a.ts"), nestedFile("src/b.ts")], cached: false });
    gate.open();
    await waitFor(() => expect(blockRequests()).toHaveLength(3), { timeout: 5000 });
    await settle();
    open("src/b.ts");
    open("src/a.ts");
    expect(rooms()).toEqual(UNIFIED_ROOMS);
  });

  it("stays as it is while the rows of a new context are fetched", async () => {
    show("unified");
    const before = [...document.querySelectorAll("tr[data-pin-row]")];
    const html = before.map((row) => row.innerHTML);
    act(() => useUi.setState({ context: 25 }));
    expect(requested.some((url) => url.includes("/diff"))).toBe(true);
    expect([...document.querySelectorAll("tr[data-pin-row]")]).toEqual(before);
    expect(before.map((row) => row.innerHTML)).toEqual(html);
    // Its rows are in.
    act(() => {
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/a.ts", 25, false),
        diffAt(queryClient, "head", {
          files: [nestedFile("src/a.ts", { hunks: [nestedHunk(8, 23)] })],
          revs: REVS,
          whitespaceOnly: false,
        }),
      );
    });
    await waitFor(() => expect(rooms()).toEqual([R(1, 4, 7)]));
  });

  it("asks for blocks with either setting on, and for none with both off", async () => {
    const off = { pinOpeningLines: false, showCurrentBlock: false };
    show("unified", { cached: false, ui: off });
    await settle();
    expect(requested.some((url) => url.includes("/highlight?"))).toBe(true);
    expect(blockRequests()).toEqual([]);
    act(() => setPinOpeningLines(true));
    await waitFor(() => expect(blockRequests()).toHaveLength(2));
    cleanup();
    queryClient.clear();
    requested = [];
    show("unified", { cached: false, ui: { ...off, showCurrentBlock: true } });
    await waitFor(() => expect(blockRequests()).toHaveLength(2));
    gate.open();
    await settle();
    act(() => setShowCurrentBlock(false));
    act(() => useUi.setState({ view: "split" }));
    expect(roomCount()).toBe(0);
  });

  it("looks as if it can be pressed", () => {
    const css = readFileSync(join(dirname(__filename), "../styles/diff-canvas.css"), "utf8");
    const rules = css.match(/^[^{}]*\[data-pin-(row|line)\][^{}]*\{[^}]*\}/gm)!;
    expect(rules.filter((rule) => rule.includes("cursor: pointer"))).toHaveLength(1);
    expect(rules.filter((rule) => rule.includes("cursor: default"))).toEqual([]);
  });
});

/** Reports what the test says to the observers of an element. */
class FakeIntersectionObserver {
  static all = new Set<FakeIntersectionObserver>();
  readonly seen = new Set<Element>();
  constructor(private readonly callback: (entries: unknown[]) => void) {
    FakeIntersectionObserver.all.add(this);
  }
  observe(element: Element): void {
    this.seen.add(element);
  }
  unobserve(element: Element): void {
    this.seen.delete(element);
  }
  disconnect(): void {
    FakeIntersectionObserver.all.delete(this);
  }
  static report(target: Element, isIntersecting: boolean, height = 0): void {
    for (const observer of FakeIntersectionObserver.all)
      if (observer.seen.has(target))
        observer.callback([{ target, isIntersecting, boundingClientRect: { height } }]);
  }
}

class FakeResizeObserver {
  static all = new Set<FakeResizeObserver>();
  readonly seen = new Set<Element>();
  constructor(private readonly callback: (entries: unknown[]) => void) {
    FakeResizeObserver.all.add(this);
  }
  observe(element: Element): void {
    this.seen.add(element);
  }
  unobserve(element: Element): void {
    this.seen.delete(element);
  }
  disconnect(): void {
    FakeResizeObserver.all.delete(this);
  }
  static report(target: Element, height: number): void {
    for (const observer of FakeResizeObserver.all)
      if (observer.seen.has(target))
        observer.callback([
          { target, contentRect: { width: 800, height }, borderBoxSize: [{ blockSize: height }] },
        ]);
  }
}

describe("the room and the chunks that come and go", () => {
  beforeEach(() => {
    FakeIntersectionObserver.all.clear();
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  });

  const placeholder = (chunk: Element): HTMLElement =>
    chunk.querySelector<HTMLElement>("[data-place-placeholder]")!;

  /** Hunks of plain lines, for those after them to be out of the reader's view. */
  const plainHunks = (count: number): DiffHunk[] =>
    Array.from({ length: count }, (_, at) => {
      const start = at * 60 + 1000;
      return {
        header: "",
        oldStart: start,
        newStart: start,
        lines: Array.from({ length: 50 }, (_line, i) => ({
          type: "context" as const,
          oldNumber: start + i,
          newNumber: start + i,
          text: "",
        })),
      };
    });

  it("goes and comes back with its chunk, whose placeholder has its height once", async () => {
    show("unified", {
      files: [nestedFile("src/a.ts", { hunks: [...plainHunks(1), nestedHunk(12, 16)] })],
    });
    const chunk = chunks()[1]!;
    // The header, five opening lines, and six rows.
    expect(chunk.rows).toHaveLength(1 + 5 + 6);
    chunk.rows[0]!.getBoundingClientRect = () => new DOMRect(0, 0, 800, 28);
    act(() => FakeIntersectionObserver.report(chunk, false, 248));
    await waitFor(() => expect(placeholder(chunk)).not.toBeNull());
    expect(roomOf(chunk)).toEqual([]);
    expect(Number.parseFloat(placeholder(chunk).style.height)).toBe(248 - 28);
    await act(async () => FakeIntersectionObserver.report(chunk, true));
    await waitFor(() => expect(roomOf(chunk)).toEqual(UNIFIED_ROOMS[1]));
  });

  it("is in the estimate of a chunk that was never drawn", () => {
    const height = (pinOpeningLines: boolean): number => {
      show("unified", {
        files: [nestedFile("src/a.ts", { hunks: [...plainHunks(4), nestedHunk(12, 16)] })],
        ui: { pinOpeningLines },
      });
      const px = Number.parseFloat(placeholder(chunks().at(-1)!).style.height);
      cleanup();
      scrollMemory.clear();
      return px;
    };
    expect(height(true) - height(false)).toBe(100);
  });
});

describe("the room in a short pane", () => {
  beforeEach(() => {
    FakeResizeObserver.all.clear();
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  });
  const resize = (px: number): void => {
    Object.defineProperty(root(), "clientHeight", { configurable: true, value: px });
    act(() => FakeResizeObserver.report(root(), px));
  };

  it("has two rows under 400 px, and five again above", () => {
    show("unified");
    resize(399);
    expect(rooms()).toEqual([R(1, 4), R(1, 9), R(1, 18)]);
    resize(400);
    expect(rooms()).toEqual(UNIFIED_ROOMS);
    // A tab put behind another.
    resize(0);
    expect(rooms()).toEqual(UNIFIED_ROOMS);
  });

  it("waits for the end of a drag, and takes the height it ends at", () => {
    show("unified");
    setGestureActiveForTesting(true);
    resize(300);
    resize(200);
    expect(rooms()).toEqual(UNIFIED_ROOMS);
    act(() => setGestureActiveForTesting(false));
    expect(rooms()[1]).toEqual(R(1, 9));
    setGestureActiveForTesting(true);
    resize(500);
    resize(300);
    act(() => setGestureActiveForTesting(false));
    expect(rooms()[1]).toEqual(R(1, 9));
  });

  it("comes to no file that has none, whatever the height", async () => {
    show("unified", { cached: false });
    gate.open();
    await settle();
    resize(300);
    expect(roomCount()).toBe(0);
    resize(800);
    expect(roomCount()).toBe(0);
  });
});

/** Lays the pane out: every row is 20 px, and the pane as tall as `height` says. */
const layOut = (height: () => number): void => {
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    return this.hasAttribute("data-diff-root") ? height() : 0;
  });
  // Every row is 20 px.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.hasAttribute("data-diff-root")) return new DOMRect(0, 0, 800, height());
    const rows = [...root().querySelectorAll("tr")];
    const own = this.closest("tr") ?? this.querySelector("tr");
    const top = own ? rows.indexOf(own) * 20 : 0;
    const count = this.closest("tr") ? 1 : this.querySelectorAll("tr").length;
    return new DOMRect(0, top - root().scrollTop, 800, count * 20);
  });
};
const scrollTo = (top: number): void =>
  act(() => {
    root().scrollTop = top;
    fireEvent.scroll(root());
    // A while later.
    resetGestureTrackingForTests();
  });

describe("the line being read, and the room above it", () => {
  let height: number;
  beforeEach(() => {
    height = 800;
    FakeResizeObserver.all.clear();
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    layOut(() => height);
  });
  const resize = (px: number): void => {
    height = px;
    act(() => FakeResizeObserver.report(root(), px));
  };
  const topOf = (key: string): number =>
    root().querySelector(`tr[data-right-key="${key}"]`)!.getBoundingClientRect().top;
  /** Puts the last hunk's first line just below its header. */
  const read = (): void => {
    scrollTo(0);
    scrollTo(topOf("RIGHT:19") - 20);
    expect(topOf("RIGHT:19")).toBe(20);
  };

  it("a short pane has its two rows in its first paint", () => {
    height = 300;
    show("unified");
    expect(rooms()).toEqual([R(1, 4), R(1, 9), R(1, 18)]);
  });

  it("a short pane that is opened again has the line where it was", () => {
    height = 300;
    const pane = show("unified");
    resize(300);
    read();
    pane.unmount();
    render(<DiffPane panelId="main" />, { wrapper });
    expect(rooms()).toEqual([R(1, 4), R(1, 9), R(1, 18)]);
    expect(topOf("RIGHT:19")).toBe(20);
    resize(300);
    expect(topOf("RIGHT:19")).toBe(20);
  });

  it("stays where it is as the pane becomes short, and tall again", () => {
    show("unified");
    resize(800);
    read();
    resize(300);
    expect(rooms()[2]).toHaveLength(2);
    expect(topOf("RIGHT:19")).toBe(20);
    resize(800);
    expect(rooms()[2]).toHaveLength(5);
    expect(topOf("RIGHT:19")).toBe(20);
  });

  const both = [nestedFile("src/a.ts"), nestedFile("src/b.ts")];

  it("is where it was in a file that has room only now", async () => {
    show("unified", { files: both, cached: false });
    gate.open();
    await settle();
    read();
    open("src/b.ts");
    await settle();
    open("src/a.ts");
    expect(roomCount()).toBeGreaterThan(0);
    expect(topOf("RIGHT:19")).toBe(20);
    // The scroll event of the pane's own move.
    fireEvent.scroll(root());
    expect(topOf("RIGHT:19")).toBe(20);
  });

  it("a file that was left at its very top opens at its very top", async () => {
    show("unified", { files: both, cached: false });
    gate.open();
    await settle();
    scrollTo(100);
    scrollTo(0);
    open("src/b.ts");
    await settle();
    open("src/a.ts");
    expect(rooms()).toEqual(UNIFIED_ROOMS);
    expect(root().scrollTop).toBe(0);
    fireEvent.scroll(root());
    expect(root().scrollTop).toBe(0);
  });

  describe("in a file too short now for the position it was left at", () => {
    // A browser clamps the position whenever the content is laid out.
    let position: number;
    const longest = (): number => root().querySelectorAll("tr").length * 20 - height;
    beforeEach(() => {
      height = 200;
      position = 0;
      Object.defineProperties(HTMLElement.prototype, {
        scrollHeight: { configurable: true, get: () => longest() + height },
        scrollTop: {
          configurable: true,
          get: () => (position = Math.max(0, Math.min(position, longest()))),
          set: (top: number) => {
            position = top;
          },
        },
      });
    });
    afterEach(() => {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
      Reflect.deleteProperty(HTMLElement.prototype, "scrollTop");
    });

    it.each(["in the same pane", "in a pane drawn anew"])("is where it was, %s", (where) => {
      const pane = show("unified", { files: both });
      resize(200);
      scrollTo(topOf("RIGHT:13") - 20);
      const left = root().scrollTop;
      if (where === "in the same pane") open("src/b.ts");
      else pane.unmount();
      queryClient.removeQueries({ queryKey: ["global", "blocks"] });
      if (where === "in the same pane") open("src/a.ts");
      else {
        position = 0;
        render(<DiffPane panelId="main" />, { wrapper });
        resize(200);
      }
      expect(roomCount()).toBe(0);
      expect(longest()).toBeLessThan(left);
      expect(topOf("RIGHT:13")).toBe(20);
      fireEvent.scroll(root());
      expect(topOf("RIGHT:13")).toBe(20);
    });
  });

  it("is where it was in a file that had room and has none now", () => {
    show("unified", { files: both });
    read();
    open("src/b.ts");
    queryClient.removeQueries({ queryKey: ["global", "blocks"] });
    open("src/a.ts");
    expect(roomCount()).toBe(0);
    expect(topOf("RIGHT:19")).toBe(20);
  });
});

describe("the room of blocks that come late", () => {
  let height: number;
  beforeEach(() => {
    height = 0;
    layOut(() => height);
  });
  const FIVE = [
    [5, 6],
    [9, 10],
    [13, 14],
    [17, 18],
    [21, 22],
  ].map(([from, to]) => nestedHunk(from!, to!));
  const ALL_FIVE = [2, 4, 5, 5, 5];
  const five = (path = "src/a.ts", hunks = FIVE): DiffFile => nestedFile(path, { hunks });
  const counts = (path?: string): number[] => rooms(path).map((each) => each.length);
  const headTop = (hunk: number, path?: string): number =>
    chunks(path)[hunk]!.getBoundingClientRect().top;
  /** Every code row in view, with its place. */
  const inView = (): (string | number)[][] =>
    [...root().querySelectorAll<HTMLElement>("tr:not([data-pin-row])")]
      .map((row) => [row.textContent, row.getBoundingClientRect().top] as const)
      .filter(([, top]) => top > -20 && top < height)
      .map(([text, top]) => [text, top]);
  /** Shows the files without their blocks, with room in the pane for what is above that hunk. */
  const showUpTo = async (files: DiffFile[], hunk: number, path?: string, dir?: string) => {
    height = 10_000;
    show("unified", { files, dir: dir ?? null, cached: false });
    await waitFor(() => expect(blockRequests()).toHaveLength(2 * files.length));
    height = headTop(hunk, path);
    scrollTo(0);
  };
  const arrive = async (): Promise<void> => {
    gate.open();
    await settle();
    await pause(200);
  };

  it("is given to the hunks below the visible part, and moves nothing in it", async () => {
    await showUpTo([five()], 2);
    const before = inView();
    await arrive();
    expect(counts()).toEqual([0, 0, 5, 5, 5]);
    expect(inView()).toEqual(before);
    // Once: a hunk that is scrolled out of view later stays as it is.
    scrollTo(headTop(3));
    scrollTo(0);
    await pause(200);
    expect(counts()).toEqual([0, 0, 5, 5, 5]);
  });

  it("is given once the other side is known to have none", async () => {
    oldSide = { blocks: "none" };
    await showUpTo([five()], 2);
    await arrive();
    expect(counts()).toEqual([0, 0, 5, 5, 5]);
  });

  it("is given once the other side is known to have no highlighting", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    oldSide = { highlight: { lines: null, after: promise } };
    height = 10_000;
    show("unified", { files: [five()], cached: false });
    gate.open();
    await waitFor(() => expect(blockRequests()).toHaveLength(1));
    height = headTop(2);
    scrollTo(0);
    await pause(300);
    expect(roomCount()).toBe(0);
    resolve();
    await settle();
    await waitFor(() => expect(counts()).toEqual([0, 0, 5, 5, 5]));
  });

  it("is given when asking for the blocks works only later", async () => {
    oldSide = { blocks: "fails" };
    newSideFails = true;
    await showUpTo([five()], 2);
    gate.open();
    await waitFor(() => expect(blockRequests()).toHaveLength(4), { timeout: 5000 });
    await settle();
    await pause(200);
    expect(roomCount()).toBe(0);
    oldSide = {};
    newSideFails = false;
    await act(() => queryClient.refetchQueries({ queryKey: ["global", "blocks"] }));
    await waitFor(() => expect(counts()).toEqual([0, 0, 5, 5, 5]));
  });

  it("is given to none while the other side's answer is out", async () => {
    oldSide = { blocks: "never" };
    await showUpTo([five()], 2);
    gate.open();
    await pause(300);
    expect(roomCount()).toBe(0);
  });

  it("renders no row again that stays", async () => {
    await showUpTo([five()], 2);
    const rows = [...root().querySelectorAll("tr")];
    const changed = new Set<Node>();
    const observer = new MutationObserver((records) => {
      for (const { type, target } of records) if (type !== "childList") changed.add(target);
    });
    observer.observe(root(), { subtree: true, attributes: true, characterData: true });
    await arrive();
    observer.disconnect();
    expect([...root().querySelectorAll("tr:not([data-pin-row])")]).toEqual(rows);
    expect([...changed].filter((node) => rows.some((row) => row.contains(node)))).toEqual([]);
  });

  it("is given to none while the pane scrolls, then by where it stops", async () => {
    await showUpTo([five()], 2);
    setGestureActiveForTesting(true);
    await arrive();
    expect(roomCount()).toBe(0);
    root().scrollTop = headTop(3) - height;
    act(() => setGestureActiveForTesting(false));
    await waitFor(() => expect(counts()).toEqual([0, 0, 0, 5, 5]));
  });

  it("is given to none between the steps of a wheel", async () => {
    await showUpTo([five()], 2);
    gate.open();
    await settle();
    for (let step = 1; step <= 8; step++) {
      root().scrollTop = step;
      act(() => setGestureActiveForTesting(true));
      act(() => setGestureActiveForTesting(false));
      await pause(40);
      expect(roomCount()).toBe(0);
    }
    await waitFor(() => expect(roomCount()).toBeGreaterThan(0));
  });

  it("waits for a jump to land", async () => {
    await showUpTo([five()], 2);
    const jump = { id: 1, panelId: "main", path: "src/elsewhere.ts", scroll: "expand" };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only what a pane reads of it
    act(() => useUi.setState({ revealRequest: jump as unknown as UiState["revealRequest"] }));
    await arrive();
    await pause(200);
    expect(roomCount()).toBe(0);
    root().scrollTop = headTop(4) - height;
    act(() => useUi.setState({ revealRequest: null }));
    await waitFor(() => expect(counts()).toEqual([0, 0, 0, 0, 5]));
  });

  it("waits while the reader's place is held", async () => {
    await showUpTo([five()], 2);
    act(() => useUi.setState({ wrap: !useUi.getState().wrap }));
    await arrive();
    expect(roomCount()).toBe(0);
    await waitFor(() => expect(counts()).toEqual([0, 0, 5, 5, 5]), { timeout: 3000 });
  });

  it("in a folder is given by section, and by hunk in one that is partly visible", async () => {
    const paths = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];
    await showUpTo(
      paths.map((path) => five(path)),
      3,
      "src/b.ts",
      "src",
    );
    // The first section is above, all of it.
    const top = headTop(0, "src/b.ts");
    root().scrollTop = top;
    height -= top;
    const before = inView();
    await arrive();
    expect(paths.map((path) => counts(path))).toEqual([
      [0, 0, 0, 0, 0],
      [0, 0, 0, 5, 5],
      ALL_FIVE,
      ALL_FIVE,
    ]);
    expect(inView()).toEqual(before);
  });

  it("goes from a hunk that joins one without, and stays with one that only grows", async () => {
    const replaceHunks = (hunks: DiffHunk[]): void =>
      act(() => {
        queryClient.setQueryData(
          diffKey(fixtureRef, "unbound", "head", "src/a.ts", 3, false),
          diffAt(queryClient, "head", {
            files: [five("src/a.ts", hunks)],
            revs: REVS,
            whitespaceOnly: false,
          }),
        );
      });
    await showUpTo([five()], 2);
    await arrive();
    replaceHunks([FIVE[0]!, FIVE[1]!, nestedHunk(12, 14), FIVE[3]!, FIVE[4]!]);
    await waitFor(() => expect(counts()[2]).toBeGreaterThan(0));
    expect(counts().slice(0, 2)).toEqual([0, 0]);
    // The third joins the second.
    replaceHunks([FIVE[0]!, nestedHunk(9, 14), FIVE[3]!, FIVE[4]!]);
    await waitFor(() => expect(counts()).toEqual([0, 0, 5, 5]));
  });

  it("is decided again by a new layout, for all hunks", async () => {
    await showUpTo([five()], 2);
    await arrive();
    act(() => useUi.setState({ context: 12 }));
    expect(counts()).toEqual(ALL_FIVE);
  });

  it("waits for a pane that is hidden to be shown", async () => {
    FakeResizeObserver.all.clear();
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    // Short from the start, so that nothing but its being shown tells of it.
    height = 300;
    show("unified", { files: [five()], cached: false });
    await waitFor(() => expect(blockRequests()).toHaveLength(2));
    const shown = headTop(2);
    height = 0;
    await arrive();
    expect(roomCount()).toBe(0);
    height = shown;
    act(() => FakeResizeObserver.report(root(), shown));
    await waitFor(() => expect(counts()).toEqual([0, 0, 2, 2, 2]));
  });

  it("comes to none with the setting off", async () => {
    height = 100;
    show("unified", { files: [five()], cached: false, ui: { pinOpeningLines: false } });
    await arrive();
    expect(roomCount()).toBe(0);
  });

  it("is in the height of a chunk that is away, once", async () => {
    FakeIntersectionObserver.all.clear();
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    await showUpTo([five()], 2);
    const [, above, below] = chunks();
    const px = (chunk: Element): number =>
      Number.parseFloat(chunk.querySelector<HTMLElement>("[data-place-placeholder]")!.style.height);
    const leave = async (chunk: Element): Promise<void> => {
      const rows = chunk.querySelectorAll("tr").length;
      act(() => FakeIntersectionObserver.report(chunk, false, rows * 20));
      await waitFor(() => expect(chunk.querySelector("[data-place-placeholder]")).not.toBeNull());
    };
    const code = below!.querySelectorAll("tr").length - 1;
    await leave(below!);
    expect(px(below!)).toBe(code * 20);
    await arrive();
    expect(px(below!)).toBe((code + 5) * 20);
    await act(async () => FakeIntersectionObserver.report(below!, true));
    await waitFor(() => expect(counts()[2]).toBe(5));
    await leave(below!);
    expect(px(below!)).toBe((code + 5) * 20);
    const [, ...codeAbove] = above!.querySelectorAll("tr");
    scrollTo(headTop(4));
    await leave(above!);
    expect(px(above!)).toBe(codeAbove.length * 20);
  });

  it("stays with a section that goes and comes back, and in the height it leaves", async () => {
    FakeIntersectionObserver.all.clear();
    FakeResizeObserver.all.clear();
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const paths = ["src/a.ts", "src/b.ts"];
    await showUpTo(
      paths.map((path) => five(path)),
      2,
      "src/b.ts",
      "src",
    );
    const section = document.querySelector<HTMLElement>('[data-section-path="src/b.ts"]')!;
    const body = section.querySelector(".file-section-body")!;
    const near = async (isNear: boolean): Promise<void> => {
      act(() => FakeIntersectionObserver.report(section, isNear));
      await waitFor(() => expect(section.querySelector("table") !== null).toBe(isNear));
    };
    const held = (): number =>
      Number.parseFloat(
        section.querySelector<HTMLElement>(".file-section-placeholder")!.style.height,
      );
    const without = section.querySelectorAll("tr").length * 20;
    act(() => FakeResizeObserver.report(body, without + 1));
    await arrive();
    expect(counts("src/b.ts")).toEqual([0, 0, 5, 5, 5]);
    // Not measured since, then measured.
    await near(false);
    expect(held()).toBe(without + 15 * 20);
    await near(true);
    expect(counts("src/b.ts")).toEqual([0, 0, 5, 5, 5]);
    act(() => FakeResizeObserver.report(body, 777));
    await near(false);
    expect(held()).toBe(777);
    // Decided again, all of its hunks will have room: that isn't the height measured.
    act(() => setPinOpeningLines(false));
    act(() => setPinOpeningLines(true));
    expect(held()).toBe(without + 21 * 20);
  });
});

describe("the room in a folder", () => {
  beforeEach(() => {
    FakeIntersectionObserver.all.clear();
    FakeResizeObserver.all.clear();
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  });
  const files = (): DiffFile[] => ["src/a.ts", "src/b.ts"].map((path) => nestedFile(path));
  const section = (path: string): HTMLElement =>
    document.querySelector<HTMLElement>(`[data-section-path="${path}"]`)!;
  const drawn = (path: string): boolean => section(path).querySelector("table") !== null;
  const near = async (path: string, isNear: boolean): Promise<void> => {
    act(() => FakeIntersectionObserver.report(section(path), isNear));
    await waitFor(() => expect(drawn(path)).toBe(isNear));
  };
  const held = (path: string): number =>
    Number.parseFloat(
      section(path).querySelector<HTMLElement>(".file-section-placeholder")!.style.height,
    );

  it("stays as it was when a section comes back, late blocks or not", async () => {
    show("unified", { files: files(), dir: "src", cached: false });
    await waitFor(() => expect(drawn("src/b.ts")).toBe(true));
    gate.open();
    await settle();
    await near("src/b.ts", false);
    await near("src/b.ts", true);
    expect(rooms("src/b.ts").flat()).toEqual([]);
    act(() => useUi.setState({ view: "split" }));
    await waitFor(() => expect(rooms("src/b.ts")[0]).toHaveLength(2));
    await near("src/b.ts", false);
    await near("src/b.ts", true);
    expect(rooms("src/b.ts")[0]).toHaveLength(2);
  });

  it("has its room without the query cache's blocks", async () => {
    show("unified", { files: files(), dir: "src" });
    await waitFor(() => expect(rooms("src/b.ts")[1]).toHaveLength(5));
    await near("src/b.ts", false);
    queryClient.removeQueries({ queryKey: ["global", "blocks"] });
    await near("src/b.ts", true);
    expect(rooms("src/b.ts")).toEqual(UNIFIED_ROOMS);
  });

  it("counts the room in a section's estimate, and measures it apart from one without", async () => {
    show("unified", { files: files(), dir: "src" });
    await waitFor(() => expect(drawn("src/b.ts")).toBe(true));
    Object.defineProperty(root(), "clientHeight", { configurable: true, value: 800 });
    const body = section("src/b.ts").querySelector(".file-section-body")!;
    // Never measured: its rows, with 2 + 5 + 5 of room.
    const rows = section("src/b.ts").querySelectorAll("tr").length;
    await near("src/b.ts", false);
    expect(held("src/b.ts")).toBe(rows * 20);
    act(() => setPinOpeningLines(false));
    expect(held("src/b.ts")).toBe((rows - 12) * 20);
    act(() => setPinOpeningLines(true));

    await near("src/b.ts", true);
    act(() => FakeResizeObserver.report(body, 777));
    await near("src/b.ts", false);
    expect(held("src/b.ts")).toBe(777);
    act(() => setPinOpeningLines(false));
    expect(held("src/b.ts")).toBe((rows - 12) * 20);
    act(() => setPinOpeningLines(true));
    expect(held("src/b.ts")).toBe(777);
  });

  it("counts the room of a section whose other side has no blocks to give", async () => {
    oldSide = { blocks: "none" };
    show("unified", { files: files(), dir: "src" });
    await waitFor(() => expect(drawn("src/b.ts")).toBe(true));
    await near("src/b.ts", false);
    const withRoom = held("src/b.ts");
    act(() => useUi.setState({ hideWhitespace: true }));
    expect(held("src/b.ts")).toBe(withRoom);
    act(() => setPinOpeningLines(false));
    expect(held("src/b.ts")).toBe(withRoom - 12 * 20);
  });

  it("counts no room for a section whose highlighting isn't there", async () => {
    show("unified", { files: files(), dir: "src" });
    await waitFor(() => expect(drawn("src/b.ts")).toBe(true));
    await near("src/b.ts", false);
    const withRoom = held("src/b.ts");
    const key = highlightKey(fixtureRef, "new-blob", REVS.right, "src/b.ts");
    queryClient.removeQueries({ queryKey: key });
    act(() => useUi.setState({ hideWhitespace: true }));
    expect(held("src/b.ts")).toBe(withRoom - 12 * 20);
  });

  it("records the height of a section without room as one without", async () => {
    show("unified", { files: files(), dir: "src", cached: false });
    await waitFor(() => expect(drawn("src/b.ts")).toBe(true));
    gate.open();
    await settle();
    Object.defineProperty(root(), "clientHeight", { configurable: true, value: 800 });
    const body = section("src/b.ts").querySelector(".file-section-body")!;
    act(() => FakeResizeObserver.report(body, 555));
    await near("src/b.ts", false);
    expect(held("src/b.ts")).toBe(555);
    act(() => setPinOpeningLines(false));
    expect(held("src/b.ts")).toBe(555);
    // Now its blocks are there: it will have room.
    act(() => setPinOpeningLines(true));
    expect(held("src/b.ts")).not.toBe(555);
  });
});

describe("what looks for rows in the table", () => {
  it("doesn't take the room for lines", () => {
    show("unified");
    const pane = root();
    const [, room] = chunks()[1]!.rows;
    // The opener's line has its row in no hunk, and isn't found in the room either.
    expect(queryLineElement(pane, "RIGHT:4")).toBeNull();
    expect(queryLineElement(pane, "RIGHT:12")!.closest("tr")).toBe(chunks()[1]!.rows[6]);
    expect(pointedAt(room!.querySelector("[data-pin-code]")!)).toBeNull();
    expect(
      room!.querySelector("[data-line-key], [data-code-cell], [data-side], [data-line]"),
    ).toBeNull();
  });

  it("finds the first line in view below the room", () => {
    show("unified");
    const pane = root();
    // Laid out as 20 px rows; the pane's top is 30 px down, in the first hunk's room.
    const all = [...pane.querySelectorAll("tr")];
    const rect = (top: number, height: number): DOMRect => new DOMRect(0, top, 800, height);
    for (const [at, row] of all.entries()) row.getBoundingClientRect = () => rect(at * 20 - 30, 20);
    // The header is stuck at the top.
    all[0]!.getBoundingClientRect = () => rect(0, 20);
    pane.getBoundingClientRect = () => rect(0, 400);
    expect(captureContextAnchors(pane, null).anchors[0]).toEqual({
      key: "RIGHT:5",
      sectionPath: null,
      offsetTop: 30,
    });
  });
});

describe("the Pin opening lines setting", () => {
  it("is on by default, says what it does, and is kept", () => {
    expect(useUi.getInitialState().pinOpeningLines).toBe(true);
    resetUi();
    render(<SettingsModal />, { wrapper });
    act(() => openExclusiveModal("settings"));
    const toggle = screen.getByRole("button", { name: "Pin opening lines" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(
      screen.getByText("Keep the start of the current block in view while you scroll."),
    ).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(useUi.getState().pinOpeningLines).toBe(false);
    expect(readGlobal().pinOpeningLines).toBe(false);
  });
});
