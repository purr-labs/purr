// The pane's wiring to its place keeper (lib/placeKeeper.ts): which elements
// are blocks, what identities they record heights under, and which
// positionings tell the keeper to rebase. The keeper's own rules are
// lib/placeKeeper.test.ts's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, waitFor, type RenderResult } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { CarryOverEntry, ReviewPayload, SessionPayload } from "@purr/api-types";

import type { PlaceBlockOptions } from "../lib/placeKeeper.ts";
import {
  checkAnnotationsKey,
  diffKey,
  marksKey,
  marksPrefix,
  movesKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import {
  emptyAnnotations,
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeComment,
  makeFile,
  makeFileThread,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { scrollMemory } from "../lib/panels.ts";
import { useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

const keeperCalls = vi.hoisted(() => ({
  /** Programmatic pane scrolls, each of which rebases the keeper. */
  rebase: 0,
  scrolls: [] as string[],
  revealed: [] as Element[],
  registered: new Map<Element, { kind: string; id?: string; layout?: string | (() => string) }>(),
}));

// The real keeper, with its pane scrolls counted and its registrations recorded.
vi.mock("../lib/placeKeeper.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/placeKeeper.ts")>();
  return {
    ...actual,
    createPlaceKeeper: (options: Parameters<typeof actual.createPlaceKeeper>[0]) => {
      const keeper = actual.createPlaceKeeper(options);
      return {
        register: (element: Element, block: PlaceBlockOptions) => {
          keeperCalls.registered.set(element, block);
          keeper.register(element, block);
        },
        unregister: (element: Element) => {
          keeperCalls.registered.delete(element);
          keeper.unregister(element);
        },
        owns: keeper.owns,
        isOwnScroll: keeper.isOwnScroll,
        scrollPaneBy: (delta: number) => {
          keeperCalls.rebase += 1;
          keeperCalls.scrolls.push(`by:${delta}`);
          keeper.scrollPaneBy(delta);
        },
        scrollPaneTo: (top: number) => {
          keeperCalls.rebase += 1;
          keeperCalls.scrolls.push(`to:${top}`);
          keeper.scrollPaneTo(top);
        },
        revealInPane: (element: Element, reveal?: ScrollIntoViewOptions) => {
          keeperCalls.rebase += 1;
          keeperCalls.scrolls.push("reveal");
          keeperCalls.revealed.push(element);
          keeper.revealInPane(element, reveal);
        },
      };
    },
  };
});

const diffFor = (path: string) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      displayPath: path,
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "",
          oldStart: 4,
          newStart: 6,
          lines: [
            { type: "del", oldNumber: 4, newNumber: null, text: `gone in ${path}` },
            { type: "context", oldNumber: 5, newNumber: 7, text: `unchanged in ${path}` },
            { type: "add", oldNumber: null, newNumber: 8, text: `fresh in ${path}` },
          ],
        },
      ],
    },
  ],
});

const session = (): SessionPayload =>
  makeSession({
    headFiles: [
      makeFile("src/widget.ts", { additions: 1, deletions: 1 }),
      makeFile("src/other.ts", { additions: 1, deletions: 1 }),
    ],
  });

/** The query client of the last `renderPane`, for data that lands later (a Refresh). */
let lastClient: QueryClient | null = null;

const renderPane = (
  review: ReviewPayload = emptyReview,
  scope = "head",
  diffs: Record<string, unknown> = {},
): RenderResult => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  const payload = session();
  client.setQueryData(sessionKey(fixtureRef), payload);
  client.setQueryData(reviewKey(fixtureRef), review);
  client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  const ws = useUi.getState().hideWhitespace ? "hidden" : "shown";
  client.setQueryData(movesKey(fixtureRef, "unbound", scope, ws), {
    base: payload.base,
    head: payload.head,
    moves: [],
    limited: false,
    skippedFiles: 0,
    skippedPaths: [],
  });
  client.setQueryData(marksKey(fixtureRef, "unbound", scope, "shown"), emptyMarks);
  client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
  client.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", scope), emptyAnnotations);
  for (const path of ["src/widget.ts", "src/other.ts"]) {
    client.setQueryData(
      diffKey(fixtureRef, "unbound", scope, path, 3, true),
      diffs[path] ?? diffFor(path),
    );
  }
  lastClient = client;
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<DiffPane />, { wrapper });
};

const registeredAs = (element: Element | null): { kind: string; id?: string } | undefined =>
  element === null ? undefined : keeperCalls.registered.get(element);

beforeEach(() => {
  keeperCalls.rebase = 0;
  keeperCalls.scrolls = [];
  keeperCalls.revealed = [];
  keeperCalls.registered.clear();
});

afterEach(() => vi.unstubAllGlobals());

describe("DiffPane and the place keeper: positioning rebases", () => {
  it("a jump to a flashed line rebases the keeper", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    renderPane();
    const before = keeperCalls.rebase;
    act(() => useUi.setState({ flashLine: "RIGHT:8" }));
    expect(keeperCalls.rebase).toBeGreaterThan(before);
  });

  it("restoring the scroll of a newly shown file rebases the keeper", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    renderPane();
    const before = keeperCalls.rebase;
    act(() => useUi.setState({ path: "src/other.ts" }));
    expect(keeperCalls.rebase).toBeGreaterThan(before);
  });

  it("a jump to another folder section rebases the keeper", () => {
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    renderPane();
    const before = keeperCalls.rebase;
    act(() => useUi.setState({ path: "src/other.ts" }));
    expect(keeperCalls.rebase).toBeGreaterThan(before);
  });
});

describe("DiffPane and the place keeper: every pane scroll goes through it", () => {
  it("coming back to a file restores its remembered scroll through the keeper", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    const first = renderPane();
    const pane = document.querySelector<HTMLElement>(".diff")!;
    pane.scrollTop = 480;
    fireEvent.scroll(pane);
    first.unmount();
    keeperCalls.scrolls = [];
    renderPane();
    expect(keeperCalls.scrolls).toContain("to:480");
  });

  it("holding a collapsing thread card in view scrolls through the keeper", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    renderPane(makeReview({ threads: [makeFileThread({ id: "T_file", path: "src/widget.ts" })] }));
    const card = document.querySelector<HTMLElement>('[data-thread-id="T_file"]')!;
    // The card's top moves 40px across the collapse (content above it changed).
    let reads = 0;
    card.getBoundingClientRect = () => new DOMRect(0, (reads += 1) === 1 ? 100 : 140, 800, 50);
    fireEvent.click(card.querySelector("button[aria-label='Collapse thread']")!);
    expect(keeperCalls.scrolls).toContain("by:40");
  });
});

describe("DiffPane and the place keeper: the folder section jump", () => {
  it("brings the focused line of the section it jumps to into view through the keeper", () => {
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    renderPane();
    act(() => useUi.setState({ path: "src/other.ts", focusLine: "RIGHT:8" }));
    const row = document.querySelector(
      '[data-section-path="src/other.ts"] [data-right-key="RIGHT:8"]',
    );
    expect(row).toBeTruthy();
    expect(keeperCalls.revealed).toContain(row);
  });
});

describe("DiffPane and the place keeper: blocks", () => {
  it("the scope banner is a block's content, so its arrival is a change", () => {
    resetUi({
      scope: "c1oid",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    renderPane(emptyReview, "c1oid");
    const banner = document.querySelector("[data-scope-context-banner]");
    expect(banner).toBeTruthy();
    expect(registeredAs(banner!.closest('[data-place-block="block"]'))).toBeTruthy();
  });

  it("each file-level thread card is a block; a card in a table row is not", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    renderPane(
      makeReview({
        threads: [
          makeFileThread({ id: "T_file", path: "src/widget.ts" }),
          makeThread({
            id: "T_line",
            path: "src/widget.ts",
            line: 8,
            originalLine: 8,
            comments: [makeComment({ body: "on a line" })],
          }),
        ],
      }),
    );
    const fileCard = document.querySelector('[data-file-threads-block] [data-thread-id="T_file"]');
    const lineCard = document.querySelector('table [data-thread-id="T_line"]');
    expect(fileCard).toBeTruthy();
    expect(lineCard).toBeTruthy();
    expect(registeredAs(fileCard)?.kind).toBe("block");
    expect(registeredAs(lineCard)).toBeUndefined();
  });

  it("the file composer is a block of the file's threads", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    renderPane();
    act(() => useUi.setState({ fileComposerPath: "src/widget.ts" }));
    expect(registeredAs(document.querySelector("[data-file-comment-composer]"))?.kind).toBe(
      "block",
    );
  });

  it("each unplaced thread is a block of its own", async () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    // A line thread on a binary file has no row: it is listed as unplaced.
    const binary = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [{ ...diffFor("src/widget.ts").files[0], binary: true, hunks: [] }],
    };
    renderPane(
      makeReview({ threads: [makeThread({ id: "T_far", path: "src/widget.ts", line: 20 })] }),
      "head",
      { "src/widget.ts": binary },
    );
    await waitFor(() => expect(document.querySelector("[data-unplaced-thread]")).toBeTruthy());
    const item = document.querySelector("[data-unplaced-thread]");
    expect(registeredAs(item)?.kind).toBe("block");
  });

  it("in a folder, the document is a block and a section's fixed header is not", () => {
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    renderPane();
    expect(registeredAs(document.querySelector(".folder-diff"))).toBeTruthy();
    expect(registeredAs(document.querySelector(".file-section-head"))).toBeUndefined();
  });
});

describe("DiffPane and the place keeper: the document root", () => {
  /** The nearest registered block strictly above `element`, if any. */
  const registeredParent = (element: Element): Element | null => {
    for (let node = element.parentElement; node !== null; node = node.parentElement) {
      if (keeperCalls.registered.has(node)) return node;
    }
    return null;
  };

  // A banner or the table leaving at the top of the document must change
  // some watched block's height, or the keeper never hears of it: so the
  // document has one root block, the only one without a block above it.
  it.each([
    ["single-file", {}],
    ["folder", { dir: "src" }],
  ])("in the %s view, every block of the document is inside one root block", (_view, ui) => {
    resetUi({
      scope: "c1oid",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
      ...ui,
    });
    renderPane(emptyReview, "c1oid");
    const pane = document.querySelector(".diff")!;
    const blocks = [...keeperCalls.registered.keys()].filter((element) => pane.contains(element));
    expect(blocks.length).toBeGreaterThan(1);
    const roots = blocks.filter((element) => registeredParent(element) === null);
    expect(roots).toHaveLength(1);
    expect(roots[0]!.parentElement).toBe(pane);
  });
});

describe("DiffPane and the place keeper: identities", () => {
  it("chunks and section bodies record their heights under their scope, its base and head", () => {
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    renderPane();
    const chunk = registeredAs(document.querySelector("tbody[data-place-block]"));
    const body = registeredAs(document.querySelector(".file-section-body"));
    expect(chunk?.id).toContain("head@base-sha..head-sha");
    expect(body?.id).toContain("head@base-sha..head-sha");
  });
});

describe("DiffPane and the place keeper: a chunk's height at the pane's width", () => {
  it("a recycled chunk takes the height the keeper recorded, looked up at the pane's own width", async () => {
    const resizes: {
      callback: ResizeObserverCallback;
      targets: Set<Element>;
      self: ResizeObserver;
    }[] = [];
    class WatchingObserver implements ResizeObserver {
      private readonly targets = new Set<Element>();
      constructor(callback: ResizeObserverCallback) {
        resizes.push({ callback, targets: this.targets, self: this });
      }
      observe(target: Element): void {
        this.targets.add(target);
      }
      unobserve(target: Element): void {
        this.targets.delete(target);
      }
      disconnect(): void {}
    }
    const intersections = new Map<Element, (entries: IntersectionObserverEntry[]) => void>();
    class LeavingObserver {
      constructor(private readonly callback: (entries: IntersectionObserverEntry[]) => void) {}
      observe(target: Element): void {
        intersections.set(target, this.callback);
      }
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): [] {
        return [];
      }
    }
    vi.stubGlobal("ResizeObserver", WatchingObserver);
    vi.stubGlobal("IntersectionObserver", LeavingObserver);
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    // 260 rows: the last chunks start out as placeholders, far from the reader.
    const tall = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          ...diffFor("src/widget.ts").files[0],
          hunks: [
            {
              header: "",
              oldStart: 1,
              newStart: 1,
              lines: Array.from({ length: 260 }, (_, index) => ({
                type: "add",
                oldNumber: null,
                newNumber: index + 1,
                text: `line ${index + 1}`,
              })),
            },
          ],
        },
      ],
    };
    renderPane(emptyReview, "head", { "src/widget.ts": tall });
    const pane = document.querySelector(".diff")!;
    Object.defineProperty(pane, "clientHeight", { configurable: true, value: 800 });
    Object.defineProperty(pane, "clientWidth", { configurable: true, value: 800 });
    // The pane learns its width from its own observer.
    act(() => {
      for (const { callback, targets, self } of resizes) {
        if (targets.has(pane)) callback([], self);
      }
    });
    const tbody = [...document.querySelectorAll("tbody[data-place-block]")].at(-1)!;
    expect(tbody.classList.contains("row-chunk-placeholder")).toBe(true);
    const crossing = (isIntersecting: boolean): void => {
      const rect = new DOMRect(0, 0, 800, 100);
      act(() =>
        intersections.get(tbody)?.([
          {
            target: tbody,
            isIntersecting,
            boundingClientRect: rect,
            intersectionRect: rect,
            intersectionRatio: isIntersecting ? 1 : 0,
            rootBounds: null,
            time: 0,
          },
        ]),
      );
    };
    // It nears the viewport and mounts.
    crossing(true);
    await waitFor(() => expect(tbody.classList.contains("row-chunk-placeholder")).toBe(false));
    const size = [{ blockSize: 333, inlineSize: 800 }];
    act(() => {
      for (const { callback, targets, self } of resizes) {
        if (targets.has(tbody)) {
          callback(
            [
              {
                target: tbody,
                borderBoxSize: size,
                contentBoxSize: size,
                devicePixelContentBoxSize: size,
                contentRect: new DOMRect(0, 0, 800, 333),
              },
            ],
            self,
          );
        }
      }
    });
    // It leaves the near band, having been 100px when it did.
    crossing(false);
    await waitFor(() => expect(tbody.classList.contains("row-chunk-placeholder")).toBe(true));
    expect(tbody.querySelector<HTMLElement>("tr")!.style.height).toBe("333px");
  });
});

/**
 * Rows inside a row chunk that come and go on their own (a thread's row, an
 * annotation row, a composer, move markers) are blocks. With the chunk
 * straddling the viewport top, such a row wholly above the reader's row is
 * the outermost block wholly above: its arrival, resize or departure is
 * corrected, as a thread landing on Refresh must be.
 */
describe("DiffPane and the place keeper: rows inside the straddling chunk", () => {
  type Box = { top: number; height: number };
  const boxes = new Map<Element, Box>();
  const resizes: {
    callback: ResizeObserverCallback;
    targets: Set<Element>;
    self: ResizeObserver;
  }[] = [];

  beforeEach(() => {
    boxes.clear();
    resizes.length = 0;
    // No remembered scroll: a restore on mount would make its frame a rebase.
    scrollMemory.clear();
    class WatchingObserver implements ResizeObserver {
      private readonly targets = new Set<Element>();
      constructor(callback: ResizeObserverCallback) {
        resizes.push({ callback, targets: this.targets, self: this });
      }
      observe(target: Element): void {
        this.targets.add(target);
      }
      unobserve(target: Element): void {
        this.targets.delete(target);
      }
      disconnect(): void {}
    }
    vi.stubGlobal("ResizeObserver", WatchingObserver);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this.classList.contains("diff")) return new DOMRect(0, 0, 800, 800);
      const box = boxes.get(this) ?? { top: 5000, height: 0 };
      return new DOMRect(0, box.top, 800, box.height);
    });
  });

  afterEach(() => vi.restoreAllMocks());

  /** The keeper's observer reports each element at the box the test gave it. */
  const report = (...elements: Element[]): void => {
    const keeper = resizes.find(({ targets }) =>
      [...targets].some((target) => target.tagName === "TBODY"),
    );
    if (!keeper) throw new Error("no place keeper observer");
    const entries = elements.map((target): ResizeObserverEntry => {
      const height = boxes.get(target)?.height ?? 0;
      const size = [{ blockSize: height, inlineSize: 800 }];
      return {
        target,
        borderBoxSize: size,
        contentBoxSize: size,
        devicePixelContentBoxSize: size,
        contentRect: new DOMRect(0, 0, 800, height),
      };
    });
    act(() => keeper.callback(entries, keeper.self));
  };

  /** A file on screen, its one chunk straddling the viewport top (rows from -500 to 500). */
  const straddling = (view: "unified" | "split", review: ReviewPayload = emptyReview) => {
    resetUi({ scope: "head", path: "src/widget.ts", booted: true, view, hideWhitespace: true });
    renderPane(review);
    const pane = document.querySelector<HTMLElement>(".diff")!;
    Object.defineProperty(pane, "clientHeight", { configurable: true, value: 800 });
    Object.defineProperty(pane, "clientWidth", { configurable: true, value: 800 });
    const root = document.querySelector(".diff-document")!;
    const wrap = document.querySelector(".diff-table-wrap")!;
    const chunk = document.querySelector("tbody[data-place-block]")!;
    boxes.set(root, { top: -600, height: 3000 });
    boxes.set(wrap, { top: -550, height: 2000 });
    boxes.set(chunk, { top: -500, height: 1000 });
    const rows = [...chunk.querySelectorAll(".comment-row")];
    for (const row of rows) boxes.set(row, { top: -300, height: 120 });
    report(root, wrap, chunk, ...rows);
    // Where the pane is before the change (a remembered scroll may have been restored).
    const start = pane.scrollTop;
    return { pane, root, wrap, chunk, moved: () => pane.scrollTop - start };
  };

  const lineThread = makeThread({
    id: "T_line",
    path: "src/widget.ts",
    line: 8,
    originalLine: 8,
    comments: [makeComment({ body: "on a line" })],
  });

  /** A Refresh: the review now has the line thread, and its row mounts in the chunk. */
  const threadArrives = async (
    at: Box,
    blocks: { root: Element; wrap: Element; chunk: Element },
  ) => {
    // Let the mount refetch settle before simulating a new thread arrival
    await new Promise((resolve) => setTimeout(resolve, 0));
    act(() => {
      lastClient!.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [lineThread] }));
    });
    await waitFor(() => expect(blocks.chunk.querySelector(".comment-row")).toBeTruthy());
    const row = blocks.chunk.querySelector(".comment-row")!;
    boxes.set(row, at);
    for (const block of [blocks.root, blocks.wrap, blocks.chunk]) {
      const box = boxes.get(block)!;
      boxes.set(block, { top: box.top, height: box.height + at.height });
    }
    report(row, blocks.chunk, blocks.wrap, blocks.root);
  };

  it.each(["unified", "split"] as const)(
    "a thread arriving above the reader's row in the straddling chunk is corrected by its height (%s)",
    async (view) => {
      const blocks = straddling(view);
      await threadArrives({ top: -300, height: 120 }, blocks);
      expect(blocks.moved()).toBe(120);
    },
  );

  it("a thread arriving below the reader's row in the straddling chunk moves nothing", async () => {
    const blocks = straddling("unified");
    await threadArrives({ top: 300, height: 120 }, blocks);
    expect(blocks.moved()).toBe(0);
  });

  // A carry-over's refetch (rebase carry-over spec §4.6) changes shading and
  // counts only, never row geometry: the reader's place does not move.
  it.each(["unified", "split"] as const)(
    "coverage and a summary a carry-over brings in shade rows and move nothing (%s)",
    async (view) => {
      const blocks = straddling(view);
      const rebases = keeperCalls.rebase;
      const carried: CarryOverEntry = {
        oldTips: ["a".repeat(40)],
        head: "head-sha",
        mode: "commits",
        matched: 1,
        unmatched: 0,
        keptLines: 2,
        lostLines: 0,
        at: "2026-09-28T10:00:00.000Z",
      };
      act(() => {
        const fresh = session();
        lastClient!.setQueryData(sessionKey(fixtureRef), {
          ...fresh,
          summary: { ...fresh.summary, carryOver: carried },
        });
        lastClient!.setQueryData(marksKey(fixtureRef, "unbound", "head", "hidden"), {
          base: "base-sha",
          head: "head-sha",
          coverage: { "src/widget.ts": { newLines: [7, 8], oldLines: [4, 5] } },
        });
      });
      // Unified shades the row, split the cell: either carries data-reviewed.
      await waitFor(() =>
        expect(blocks.chunk.querySelector('[data-reviewed="true"]')).toBeTruthy(),
      );
      expect(blocks.moved()).toBe(0);
      expect(keeperCalls.rebase).toBe(rebases);
    },
  );

  // The keeper alone holds the reader when move markers land: the markers'
  // own anchor restore (useProgressiveMoves) was a per-feature exception for
  // this, and is gone.
  it("move markers landing above the reader's row are corrected by their height", async () => {
    const blocks = straddling("unified");
    const revs = makeSession();
    act(() => {
      const ws = useUi.getState().hideWhitespace ? "hidden" : "shown";
      lastClient!.setQueryData(movesKey(fixtureRef, "unbound", "head", ws), {
        base: revs.base,
        head: revs.head,
        moves: [
          {
            id: "m-in",
            kind: "exact",
            source: { path: "src/other.ts", startLine: 1, endLine: 1 },
            target: { path: "src/widget.ts", startLine: 8, endLine: 8 },
          },
        ],
        limited: false,
        complete: true,
        skippedFiles: 0,
        skippedPaths: [],
      });
    });
    await waitFor(() =>
      expect(blocks.chunk.querySelector("tr[data-move-marker-row]")).toBeTruthy(),
    );
    const row = blocks.chunk.querySelector("tr[data-move-marker-row]")!;
    boxes.set(row, { top: -300, height: 28 });
    for (const block of [blocks.root, blocks.wrap, blocks.chunk]) {
      const box = boxes.get(block)!;
      boxes.set(block, { top: box.top, height: box.height + 28 });
    }
    report(row, blocks.chunk, blocks.wrap, blocks.root);
    expect(blocks.moved()).toBe(28);
  });

  it("an inline card growing above the reader's row (an image loading) is corrected", () => {
    const blocks = straddling("unified", makeReview({ threads: [lineThread] }));
    const row = blocks.chunk.querySelector(".comment-row")!;
    boxes.set(row, { top: -300, height: 200 });
    boxes.set(blocks.chunk, { top: -500, height: 1080 });
    report(row, blocks.chunk);
    expect(blocks.moved()).toBe(80);
  });
});

describe("DiffPane and the place keeper: row chunks' observers", () => {
  it("a layout change does not re-create a chunk's IntersectionObserver", () => {
    const chunkObservers: Element[] = [];
    class CountingObserver {
      observe(target: Element): void {
        if (target.tagName === "TBODY") chunkObservers.push(target);
      }
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): [] {
        return [];
      }
    }
    vi.stubGlobal("IntersectionObserver", CountingObserver);
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    renderPane();
    const before = chunkObservers.length;
    expect(before).toBeGreaterThan(0);
    act(() => useUi.setState({ showCiAnnotations: !useUi.getState().showCiAnnotations }));
    expect(chunkObservers.length).toBe(before);
  });
});
