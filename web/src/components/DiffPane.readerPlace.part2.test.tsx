// web/src/components/DiffPane.readerPlace.part2.test.tsx
// Integration tests for the reader-place hook: behaviour the pure rules
// cannot see (DOM events, the observer, the divider), and structural
// performance guards. Geometry comes from the same kind of layout model as
// DiffPane.threadCollapseScroll.test.tsx.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";

import * as panels from "../lib/panels.ts";

import {
  checkAnnotationsKey,
  diffKey,
  highlightKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { emptyNotes, fixtureRef, makeReview, makeSession, resetUi } from "../test/fixtures.tsx";
import { setShowCiAnnotations, setWrap, useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

// A pass-through, so the performance guards can count anchor captures.
vi.mock("../lib/panels.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/panels.ts")>();
  return { ...real, captureContextAnchors: vi.fn(real.captureContextAnchors) };
});

const ROWS = 60;

const oldBlobOf = (path: string): string => `old-${path}`;
const newBlobOf = (path: string): string => `new-${path}`;

const diffFor = (path: string, text: (i: number) => string = (i) => `line ${i}`) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      oldBlob: oldBlobOf(path),
      newBlob: newBlobOf(path),
      displayPath: path,
      status: "modified",
      binary: false,
      additions: ROWS,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 0,
          newStart: 1,
          lines: Array.from({ length: ROWS }, (_, i) => ({
            type: "add",
            oldNumber: null,
            newNumber: i + 1,
            text: text(i + 1),
          })),
        },
      ],
    },
  ],
});

let scroller: HTMLElement;
/** Row height: 20px, or 40px while `wrap` is on and the row's text is long. */
const rowHeight = (row: HTMLTableRowElement): number =>
  row.style.height
    ? Number.parseFloat(row.style.height)
    : useUi.getState().wrap && (row.textContent ?? "").length > 40
      ? 40
      : 20;

const rowDocTop = (row: HTMLTableRowElement): number => {
  let top = 0;
  for (const other of row.closest("table")?.rows ?? []) {
    if (other === row) return top;
    top += rowHeight(other);
  }
  return top;
};

const installLayoutModel = (): void => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === scroller || this.classList.contains("diff")) return new DOMRect(0, 0, 800, 500);
    const scrollerEl =
      this.closest<HTMLElement>(".diff") ??
      (this instanceof HTMLElement && this.classList.contains("diff") ? this : scroller);
    const scrollTop = scrollerEl?.scrollTop ?? 0;
    if (this instanceof HTMLTableSectionElement) {
      const rows = [...this.rows];
      const top = rows[0] ? rowDocTop(rows[0]) : 0;
      const height = rows.reduce((sum, row) => sum + rowHeight(row), 0);
      return new DOMRect(0, top - scrollTop, 800, height);
    }
    const row = this.closest("tr");
    if (row) return new DOMRect(0, rowDocTop(row) - scrollTop, 800, rowHeight(row));
    return new DOMRect(0, -scrollTop, 800, ROWS * 20);
  });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
};

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

/** Seeds a file's diff at every context the tests switch to. */
const seed = (path: string, text?: (i: number) => string): void => {
  for (const context of [3, 12]) {
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", path, context, true),
      diffFor(path, text),
    );
  }
};

const renderPane = (path: string, focusLine: string | null = null): void => {
  resetUi({ scope: "head", path, hideWhitespace: true, booted: true, view: "split", focusLine });
  const session = makeSession();
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  // Each side's highlighting is already known (and unhighlighted), so no test
  // depends on a /highlight fetch that nothing answers.
  for (const [blob, rev] of [
    [oldBlobOf(path), session.base],
    [newBlobOf(path), session.head],
  ] as const) {
    queryClient.setQueryData(highlightKey(fixtureRef, blob, rev, path), {
      blob,
      language: null,
      lines: null,
    });
  }
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview());
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  render(<DiffPane />, { wrapper });
  scroller = document.querySelector<HTMLElement>(".diff")!;
};

const scrollTo = (top: number): void => {
  act(() => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event("scroll"));
  });
};

/**
 * The hook's correction windows run on `performance.now()`. Here it moves only
 * through `settle`, by exactly the time a test says passes, so a busy machine
 * cannot lapse a window between two steps.
 */
let clock = 0;
beforeEach(() => {
  clock = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});

const settle = async (ms = 100): Promise<void> => {
  clock += ms;
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
};

const topOf = (selector: string): number =>
  document.querySelector(selector)!.getBoundingClientRect().top;

/** The first row below the hunk header, which sticks to the pane's top: 20px, as every row here. */
const firstRowInView = (): string => {
  for (const tr of document.querySelectorAll<HTMLElement>("tr[data-right-key]")) {
    if (tr.getBoundingClientRect().top >= 20) return `tr[data-right-key="${tr.dataset.rightKey}"]`;
  }
  throw new Error("no row in view");
};

/** Rows whose text is long enough to wrap to 40px while `wrap` is on. */
const alternatingLong = (i: number): string => (i % 2 ? "x".repeat(60) : "short");

const TIMEOUT = { timeout: 20_000 };

describe("reader place: scroll keys", TIMEOUT, () => {
  beforeEach(() => installLayoutModel());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("PageDown during a correction ends it: the reader's key wins", async () => {
    seed("src/a.ts", (i) => (i % 2 ? "x".repeat(60) : "short"));
    renderPane("src/a.ts");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:30"]')).toBeTruthy(),
    );
    scrollTo(300);
    act(() => setWrap(false)); // opens a session
    // Where a real key press lands: the pane is not focusable, so after a
    // click on its text the key goes to the document body.
    fireEvent.keyDown(document.body, { key: "PageDown" });
    // The browser scrolls; the next layout change inside the window must hold
    // the NEW position (the key ended the session, so this scroll re-captured).
    scrollTo(900);
    const row = firstRowInView();
    const before = topOf(row);
    act(() => setWrap(true));
    await settle(200);
    expect(topOf(row)).toBe(before);
  });
});

describe("reader place: performance structure", TIMEOUT, () => {
  beforeEach(() => installLayoutModel());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("a display-preference change captures nothing: its place predates it, so no layout is read for it", async () => {
    seed("src/a.ts", alternatingLong);
    renderPane("src/a.ts");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:30"]')).toBeTruthy(),
    );
    scrollTo(300);
    const capture = vi.mocked(panels.captureContextAnchors);
    capture.mockClear();
    act(() => setWrap(false));
    await settle(100);
    expect(capture).not.toHaveBeenCalled();
  });

  it("a scroll frame captures once, even when the scroll also resizes the content", async () => {
    const fire: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class StubObserver implements ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          fire.push(() => callback([], this));
        }
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    seed("src/a.ts", alternatingLong);
    renderPane("src/a.ts");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:30"]')).toBeTruthy(),
    );
    const heightProp = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight");
    let contentHeight = 1000;
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => contentHeight,
    });
    act(() => fire.forEach((run) => run())); // baseline
    await settle(50);
    const capture = vi.mocked(panels.captureContextAnchors);
    capture.mockClear();
    // One frame of a scroll: the scroll event, then the resize the scroll
    // caused (a section mounting), then the next frame.
    act(() => {
      scroller.scrollTop = 400;
      scroller.dispatchEvent(new Event("scroll"));
      contentHeight = 1400;
      fire.forEach((run) => run());
    });
    act(() => {
      scroller.scrollTop = 800;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await settle(50);
    expect(capture).toHaveBeenCalledTimes(2);
    if (heightProp) Object.defineProperty(scroller, "scrollHeight", heightProp);
  });

  it("an idle resize's deferred capture does not re-base the place once a session has opened (I3)", async () => {
    const fire: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class StubObserver implements ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          fire.push(() => callback([], this));
        }
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    seed("src/a.ts", alternatingLong);
    renderPane("src/a.ts");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:30"]')).toBeTruthy(),
    );
    let contentHeight = 1000;
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => contentHeight,
    });
    act(() => fire.forEach((run) => run())); // baseline
    await settle(50);
    const capture = vi.mocked(panels.captureContextAnchors);
    capture.mockClear();
    // A section mounts with no session open (an idle resize), and in the very
    // next moment the reader toggles wrap: the session opens before the
    // deferred capture's frame.
    act(() => {
      contentHeight = 1400;
      fire.forEach((run) => run());
    });
    act(() => setWrap(false));
    await settle(50);
    expect(capture).not.toHaveBeenCalled();
  });

  it("exactly one resize observer watches the pane", async () => {
    const live: { targets: Element[]; connected: boolean }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class StubObserver implements ResizeObserver {
        private readonly entry = { targets: [] as Element[], connected: true };
        constructor() {
          live.push(this.entry);
        }
        observe(target: Element): void {
          this.entry.targets.push(target);
        }
        unobserve(): void {}
        disconnect(): void {
          this.entry.connected = false;
        }
      },
    );
    seed("src/a.ts");
    renderPane("src/a.ts");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:30"]')).toBeTruthy(),
    );
    expect(live.filter((o) => o.connected && o.targets.includes(scroller))).toHaveLength(1);
  });
});

describe("reader place: data that arrives late", TIMEOUT, () => {
  beforeEach(() => installLayoutModel());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("a context change whose rows arrive after the correction window still holds the focused line (I2)", async () => {
    // Context 3: rows 21–60. Context 12: the same rows plus 1–20 above them.
    const lines = (from: number) =>
      Array.from({ length: ROWS - from + 1 }, (_, i) => ({
        type: "add",
        oldNumber: null,
        newNumber: from + i,
        text: `line ${from + i}`,
      }));
    const diffWith = (from: number) => ({
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          ...diffFor("src/a.ts").files[0]!,
          hunks: [{ header: "", oldStart: 0, newStart: from, lines: lines(from) }],
        },
      ],
    });
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/a.ts", 3, true),
      diffWith(21),
    );
    const pending: { deliver?: (response: Response) => void } = {};
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/diff?") && url.includes("context=12")) {
          return new Promise<Response>((resolve) => {
            pending.deliver = resolve;
          });
        }
        return new Promise(() => {});
      }),
    );
    renderPane("src/a.ts", "RIGHT:40");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy(),
    );
    scrollTo(200);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    act(() => useUi.setState({ context: 12 }));
    // Longer than the correction window (CONTEXT_CORRECTION_MS, 4s).
    await settle(4500);
    act(() => pending.deliver?.(new Response(JSON.stringify(diffWith(1)))));
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:1"]')).toBeTruthy(),
    );
    await settle(100);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
  });
});

/** A head-side FAILURE annotation on one line of src/a.ts. */
const annotationAt = (line: number) => ({
  annotation: {
    id: `a${line}`,
    checkKey: "CI / lint",
    checkName: "CI / lint",
    workflowName: null,
    checkUrl: "https://github.com/octo/purr/actions/runs/1",
    path: "src/a.ts",
    startLine: line,
    endLine: line,
    startColumn: null,
    endColumn: null,
    level: "FAILURE" as const,
    title: "SyntaxError",
    message: `problem on ${line}`,
    rawDetails: null,
  },
  sourceRev: "head-sha",
  provenance: null,
});

describe("reader place: CI annotations shown or hidden", TIMEOUT, () => {
  beforeEach(() => installLayoutModel());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("hiding the annotations above the focused line holds it", async () => {
    seed("src/a.ts");
    queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), {
      scope: "head",
      view: "head-sha",
      head: "head-sha",
      items: [annotationAt(5), annotationAt(10), annotationAt(15)],
      runs: [],
      truncated: [],
    });
    renderPane("src/a.ts", "RIGHT:40");
    await vi.waitFor(() => expect(document.querySelectorAll("tr.annotation-row")).toHaveLength(3));
    scrollTo(600);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    act(() => setShowCiAnnotations(false));
    await settle(100);
    expect(document.querySelectorAll("tr.annotation-row")).toHaveLength(0);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
  });
});
