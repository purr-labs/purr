// web/src/components/DiffPane.readerPlace.test.tsx
// Integration tests for the reader-place hook: behaviour the pure rules
// cannot see (DOM events, the observer, the divider), and structural
// performance guards. Geometry comes from the same kind of layout model as
// DiffPane.threadCollapseScroll.test.tsx.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";

import * as panels from "../lib/panels.ts";
import * as chunkRecyclerModule from "../lib/chunkRecycler.ts";
import { CHUNK_ROWS } from "../lib/largeDiff.ts";
import { checkAnnotationsKey, highlightKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  fixtureRef,
  makeReview,
  makeSession,
  resetUi,
  resizeEntryFor,
} from "../test/fixtures.tsx";
import { setShowCiAnnotations, setWrap, useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

// A pass-through, so the performance guards can count anchor captures.
vi.mock("../lib/panels.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/panels.ts")>();
  return { ...real, captureContextAnchors: vi.fn(real.captureContextAnchors) };
});

const prKey = "octo/purr#7";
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
    queryClient.setQueryData(["diff", prKey, "head", path, context, true], diffFor(path, text));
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
  queryClient.setQueryData(notesKey(fixtureRef), emptyNotes);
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

/** A selector for the first row whose top is in view. */
const firstRowInView = (): string => {
  for (const tr of document.querySelectorAll<HTMLElement>("tr[data-right-key]")) {
    if (tr.getBoundingClientRect().top >= 0) return `tr[data-right-key="${tr.dataset.rightKey}"]`;
  }
  throw new Error("no row in view");
};

/** Rows whose text is long enough to wrap to 40px while `wrap` is on. */
const alternatingLong = (i: number): string => (i % 2 ? "x".repeat(60) : "short");

const TIMEOUT = { timeout: 20_000 };

describe("reader place: documents and intents", TIMEOUT, () => {
  beforeEach(() => installLayoutModel());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("an intent right after opening a file never aligns to the previous file's place", async () => {
    seed("src/a.ts", alternatingLong);
    seed("src/b.ts", alternatingLong);
    renderPane("src/a.ts");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:30"]')).toBeTruthy(),
    );
    scrollTo(600);
    // Open b.ts: its remembered scroll is 0; the reader sees its top.
    act(() => useUi.setState({ path: "src/b.ts" }));
    await vi.waitFor(() =>
      expect(document.querySelector("[data-section-path], table")).toBeTruthy(),
    );
    await settle();
    const before = scroller.scrollTop;
    act(() => setWrap(false));
    await settle();
    // Held at the top of b.ts (its own place), not thrown to a.ts's 600px.
    expect(Math.abs(scroller.scrollTop - before)).toBeLessThan(40);
  });

  it("opening a file while a correction is still running starts from the new file, not the old one's place", async () => {
    seed("src/a.ts", alternatingLong);
    seed("src/b.ts", alternatingLong);
    renderPane("src/a.ts");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:30"]')).toBeTruthy(),
    );
    scrollTo(600);
    // A context change opens a long (4s) correction session on a.ts...
    act(() => useUi.setState({ context: 12 }));
    // ...and the reader opens b.ts inside it.
    act(() => useUi.setState({ path: "src/b.ts" }));
    await settle();
    const before = scroller.scrollTop;
    act(() => setWrap(false));
    await settle();
    expect(Math.abs(scroller.scrollTop - before)).toBeLessThan(40);
  });

  it("the swap of server-highlighted HTML cannot move the reader", async () => {
    const session = makeSession();
    seed("src/a.ts");
    renderPane("src/a.ts", "RIGHT:35");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:35"]')).toBeTruthy(),
    );
    scrollTo(600);
    const before = topOf('tr[data-right-key="RIGHT:35"]');
    queryClient.setQueryData(
      highlightKey(fixtureRef, newBlobOf("src/a.ts"), session.head, "src/a.ts"),
      {
        blob: newBlobOf("src/a.ts"),
        language: "typescript",
        lines: Array.from(
          { length: ROWS },
          (_, i) => `<span class="hljs-keyword">const</span> line ${i + 1}`,
        ),
      },
    );
    await settle(100);
    expect(document.querySelector(".diff-table .hljs-keyword")).toBeTruthy();
    expect(topOf('tr[data-right-key="RIGHT:35"]')).toBe(before);
  });
});

describe("reader place: the pane's width", TIMEOUT, () => {
  /** A ResizeObserver the test fires by hand (jsdom's stub never calls back). */
  const observers: {
    callback: ResizeObserverCallback;
    targets: Element[];
    self: ResizeObserver;
  }[] = [];
  let narrow = false;

  beforeEach(() => {
    observers.length = 0;
    narrow = false;
    vi.stubGlobal(
      "ResizeObserver",
      class StubObserver implements ResizeObserver {
        private readonly targets: Element[] = [];
        constructor(callback: ResizeObserverCallback) {
          observers.push({ callback, targets: this.targets, self: this });
        }
        observe(target: Element): void {
          this.targets.push(target);
        }
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    // Long rows wrap to 40px when the pane is narrow.
    const height = (row: HTMLTableRowElement): number =>
      narrow && (row.textContent ?? "").length > 40 ? 40 : 20;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this === scroller) return new DOMRect(0, 0, narrow ? 600 : 800, 500);
        const scrollTop = scroller?.scrollTop ?? 0;
        const row = this.closest("tr");
        if (row) {
          let top = 0;
          for (const other of row.closest("table")?.rows ?? []) {
            if (other === row) break;
            top += height(other);
          }
          return new DOMRect(0, top - scrollTop, 800, height(row));
        }
        return new DOMRect(0, -scrollTop, 800, ROWS * 20);
      },
    );
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  /** Fires every observer watching the pane, as a real resize would. */
  const fireResize = (): void => {
    for (const { callback, targets, self } of observers) {
      if (targets.includes(scroller)) callback([], self);
    }
  };

  it("a narrower pane re-wraps the lines above the focused one, which stays put", async () => {
    seed("src/a.ts", alternatingLong);
    renderPane("src/a.ts", "RIGHT:40");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy(),
    );
    Object.defineProperty(scroller, "clientWidth", {
      configurable: true,
      get: () => (narrow ? 600 : 800),
    });
    act(() => fireResize()); // the pane learning its size
    scrollTo(500);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    narrow = true;
    act(() => fireResize());
    await settle(100);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
  });
});

/** The right code column's painted width (px), from the split's colgroup. */
const rightCodeWidth = (): number => {
  const cols = document.querySelectorAll<HTMLElement>(".diff-table > colgroup > col");
  return parseFloat(cols[cols.length - 1]?.style.width ?? "") || 344;
};
// Long rows wrap to 40px once the right code column is narrower than 250px.
const height = (row: HTMLTableRowElement): number =>
  rightCodeWidth() < 250 && (row.textContent ?? "").length > 40 ? 40 : 20;

describe("reader place: the split divider", TIMEOUT, () => {
  /** The pane's resize observers, fired by hand after each layout change, as a browser would. */
  const observers: (() => void)[] = [];
  const layoutChanged = (): void => {
    act(() => observers.forEach((run) => run()));
  };

  beforeEach(() => {
    observers.length = 0;
    vi.stubGlobal(
      "ResizeObserver",
      class StubObserver implements ResizeObserver {
        private readonly targets: Element[] = [];
        constructor(callback: ResizeObserverCallback) {
          observers.push(() => {
            const entries = this.targets.map((target) =>
              resizeEntryFor(target, target.getBoundingClientRect().width),
            );
            callback(entries, this);
          });
        }
        observe(target: Element): void {
          this.targets.push(target);
        }
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        if (this === scroller) return 800;
        return 0;
      },
    );
    // The content's height is what the observer reports; rows sum to it.
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        if (this !== scroller) return 0;
        let total = 0;
        for (const row of this.querySelectorAll("tr")) total += height(row);
        return total;
      },
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this === scroller) return new DOMRect(0, 0, 800, 500);
        const scrollTop = scroller?.scrollTop ?? 0;
        const row = this.closest("tr");
        if (row) {
          let top = 0;
          for (const other of row.closest("table")?.rows ?? []) {
            if (other === row) break;
            top += height(other);
          }
          return new DOMRect(0, top - scrollTop, 800, height(row));
        }
        return new DOMRect(0, -scrollTop, 800, ROWS * 20);
      },
    );
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  /** Drags the divider right; `beforeRelease` runs with the pointer still down. */
  const drag = async (
    moves: number,
    { settleBetween = true, beforeRelease = (): void => {} } = {},
  ): Promise<void> => {
    const handle = document.querySelector<HTMLElement>(".split-resize-handle")!;
    layoutChanged(); // the observer's baseline
    fireEvent.pointerDown(handle, { clientX: 400, pointerId: 1 });
    for (let i = 1; i <= moves; i++) {
      act(() => {
        document.dispatchEvent(
          new PointerEvent("pointermove", { clientX: 400 + i * 30, pointerId: 1 }),
        );
      });
      if (settleBetween) {
        await settle(20); // the frame paints the new column widths
        layoutChanged(); // then lays them out
      }
    }
    beforeRelease();
    act(() => {
      document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
    });
    await settle(20);
    layoutChanged();
    await settle(100);
  };

  it("dragging the divider keeps the focused line where it was", async () => {
    seed("src/a.ts", alternatingLong);
    renderPane("src/a.ts", "RIGHT:40");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy(),
    );
    scrollTo(500);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    let midDrag = Number.NaN;
    await drag(8, {
      beforeRelease: () => {
        midDrag = topOf('tr[data-right-key="RIGHT:40"]');
      },
    });
    // Held while the pointer is still down, not only once it is released.
    expect(midDrag).toBe(before);
    expect(rightCodeWidth()).toBeLessThan(250);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
  });

  it("a drag longer than one correction window keeps the focused line (each frame renews it)", async () => {
    seed("src/a.ts", alternatingLong);
    renderPane("src/a.ts", "RIGHT:40");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy(),
    );
    scrollTo(500);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    const handle = document.querySelector<HTMLElement>(".split-resize-handle")!;
    layoutChanged();
    fireEvent.pointerDown(handle, { clientX: 400, pointerId: 1 });
    // Hold still for most of the window, then move: the re-wrap lands after
    // the press's own window has passed.
    for (let i = 1; i <= 12; i++) {
      act(() => {
        document.dispatchEvent(
          new PointerEvent("pointermove", { clientX: 400 + Math.min(i, 3), pointerId: 1 }),
        );
      });
      await settle(80);
      layoutChanged();
    }
    act(() => {
      document.dispatchEvent(new PointerEvent("pointermove", { clientX: 640, pointerId: 1 }));
    });
    await settle(20);
    layoutChanged();
    expect(rightCodeWidth()).toBeLessThan(250);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
    act(() => {
      document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 }));
    });
  });

  it("a double-click reset back to 50/50 keeps the focused line where it was", async () => {
    seed("src/a.ts", alternatingLong);
    renderPane("src/a.ts", "RIGHT:40");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy(),
    );
    scrollTo(500);
    await drag(8);
    expect(rightCodeWidth()).toBeLessThan(250);
    // Well after the drag's own window has lapsed.
    await settle(700);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    act(() => {
      fireEvent.doubleClick(document.querySelector(".split-resize-handle")!);
    });
    await settle(20);
    layoutChanged();
    await settle(100);
    expect(rightCodeWidth()).toBeGreaterThan(250);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
  });

  it("a flick released in the frame it began still holds the focused line", async () => {
    seed("src/a.ts", alternatingLong);
    renderPane("src/a.ts", "RIGHT:40");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy(),
    );
    scrollTo(500);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    await drag(8, { settleBetween: false });
    expect(rightCodeWidth()).toBeLessThan(250);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
  });
});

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
    queryClient.setQueryData(["diff", prKey, "head", "src/a.ts", 3, true], diffWith(21));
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
    queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "head"), {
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

describe("reader place: the window a display change asks for", TIMEOUT, () => {
  beforeEach(() => installLayoutModel());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("a context change holds the place for the long window: rows landing a second later are corrected", async () => {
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
    seed("src/a.ts");
    renderPane("src/a.ts", "RIGHT:40");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy(),
    );
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => document.querySelectorAll("tr").length * 20,
    });
    act(() => fire.forEach((run) => run())); // the observer's baseline
    scrollTo(600);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    act(() => useUi.setState({ context: 12 }));
    // Past the short window (600ms), inside the long one (4s): CI annotations
    // above the focused line land, as they do once their line maps load.
    await settle(1500);
    act(() => {
      queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "head"), {
        scope: "head",
        view: "head-sha",
        head: "head-sha",
        items: [annotationAt(5), annotationAt(10)],
        runs: [],
        truncated: [],
      });
    });
    await vi.waitFor(() => expect(document.querySelectorAll("tr.annotation-row")).toHaveLength(2));
    act(() => fire.forEach((run) => run()));
    await settle(100);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
  });
});

describe("reader place: a refetched file on the same document", TIMEOUT, () => {
  beforeEach(() => installLayoutModel());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("a whitespace refetch does not re-centre the focused line: the place holds", async () => {
    // Centring for real, as the browser does, so a stray centre call shows.
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      const pane = this.closest<HTMLElement>(".diff");
      if (!pane) return;
      const rect = this.getBoundingClientRect();
      pane.scrollTop += rect.top + rect.height / 2 - 250;
    });
    queryClient.setQueryData(["diff", prKey, "head", "src/a.ts", 3, true], diffFor("src/a.ts"));
    // The whitespace-visible rows arrive from the server a moment later.
    const pending: { deliver?: (response: Response) => void } = {};
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/diff?") && !url.includes("ignoreWhitespace=1")) {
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
    scrollTo(600);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    expect(before).not.toBe(240); // not already where centring would put it
    act(() => useUi.setState({ hideWhitespace: false }));
    // The correction settles; then the rows land, still inside its window.
    await settle(300);
    expect(pending.deliver).toBeDefined();
    act(() => pending.deliver?.(new Response(JSON.stringify(diffFor("src/a.ts")))));
    await vi.waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await settle(200);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
  });
});

/** An IntersectionObserver the test drives: it reports a chunk entering or leaving on demand. */
class DrivenObserver {
  static all: DrivenObserver[] = [];
  /** Where the test last put each target: in the near band or out of it. */
  static near = new Map<Element, boolean>();
  readonly targets: Element[] = [];
  constructor(private readonly callback: (entries: IntersectionObserverEntry[]) => void) {
    DrivenObserver.all.push(this);
  }
  /** Like a real observer, (re-)observing a target reports its current intersection, asynchronously. */
  observe(target: Element): void {
    this.targets.push(target);
    if (!DrivenObserver.near.has(target)) return;
    setTimeout(() => {
      const near = DrivenObserver.near.get(target);
      if (near !== undefined && this.targets.includes(target)) this.fire(target, near);
    }, 0);
  }
  unobserve(target: Element): void {
    const at = this.targets.indexOf(target);
    if (at >= 0) this.targets.splice(at, 1);
  }
  disconnect(): void {
    DrivenObserver.all = DrivenObserver.all.filter((observer) => observer !== this);
  }
  fire(target: Element, isIntersecting: boolean): void {
    const rect = target.getBoundingClientRect();
    const entry: IntersectionObserverEntry = {
      boundingClientRect: rect,
      intersectionRatio: isIntersecting ? 1 : 0,
      intersectionRect: rect,
      isIntersecting,
      rootBounds: null,
      target,
      time: 0,
    };
    this.callback([entry]);
  }
}

/** The chunk `<tbody>` holding the row with `key`, or its placeholder by position. */
const chunkOf = (key: string): Element =>
  document.querySelector(`tr[data-right-key="${key}"]`)!.closest("tbody")!;

const allChunks = (): Element[] => [...document.querySelectorAll(".diff-table > tbody")];

/** Reports `target` entering or leaving the near band to every observer watching it. */
const report = (target: Element, isIntersecting: boolean): void => {
  DrivenObserver.near.set(target, isIntersecting);
  for (const observer of DrivenObserver.all) {
    if (observer.targets.includes(target)) observer.fire(target, isIntersecting);
  }
};

const drive = (target: Element, isIntersecting: boolean): void => {
  act(() => report(target, isIntersecting));
};

/** 260 rows of mixed length: three chunks, heights 20px or 40px while wrapped. */
const seedTall = (): void => {
  const lines = Array.from({ length: 260 }, (_, i) => ({
    type: "add",
    oldNumber: null,
    newNumber: i + 1,
    text: alternatingLong(i + 1),
  }));
  const file = {
    ...diffFor("src/a.ts").files[0]!,
    additions: 260,
    hunks: [{ header: "", oldStart: 0, newStart: 1, lines }],
  };
  for (const context of [3, 12]) {
    queryClient.setQueryData(["diff", prKey, "head", "src/a.ts", context, true], {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [file],
    });
  }
};

describe("reader place: recycled chunks", TIMEOUT, () => {
  beforeEach(() => {
    installLayoutModel();
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      const pane = this.closest<HTMLElement>(".diff");
      if (!pane) return;
      const rect = this.getBoundingClientRect();
      pane.scrollTop += rect.top + rect.height / 2 - 250;
      pane.dispatchEvent(new Event("scroll"));
    });
    DrivenObserver.all = [];
    DrivenObserver.near = new Map();
    vi.stubGlobal("IntersectionObserver", DrivenObserver);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  /** Mounts every chunk (all "near"), as a reader who scrolled through would have. */
  const mountAll = async (): Promise<void> => {
    for (const target of allChunks()) drive(target, true);
    await settle(50);
  };

  it("a chunk recycled above the reader leaves the focused line where it was", async () => {
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await mountAll();
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:180"]')).toBeTruthy(),
    );
    scrollTo(3020);
    await settle(700); // past any window the mount opened
    const before = topOf('tr[data-right-key="RIGHT:180"]');
    const first = chunkOf("RIGHT:1");
    drive(first, false);
    await settle(50);
    expect(first.classList.contains("row-chunk-placeholder")).toBe(true);
    expect(topOf('tr[data-right-key="RIGHT:180"]')).toBe(before);
  });

  it("a jump into a recycled chunk mounts it in the same render", async () => {
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await mountAll();
    await settle(700);
    const first = chunkOf("RIGHT:1");
    drive(first, false);
    await settle(50);
    expect(document.querySelector('tr[data-right-key="RIGHT:5"]')).toBeNull();
    act(() => useUi.setState({ flashLine: "RIGHT:5" }));
    expect(document.querySelector('tr[data-right-key="RIGHT:5"]')).toBeTruthy();
    act(() => useUi.setState({ flashLine: null }));
    expect(document.querySelector('tr[data-right-key="RIGHT:5"]')).toBeTruthy();
  });

  it("a chunk with an open composer keeps its text and stays mounted when it scrolls away", async () => {
    let unmounted = false;
    const realCreate = chunkRecyclerModule.createChunkRecycler;
    vi.spyOn(chunkRecyclerModule, "createChunkRecycler").mockImplementation((deps) => {
      const recycler = realCreate(deps);
      return {
        ...recycler,
        requestUnmount: (element, request) => {
          const original = request.unmount;
          recycler.requestUnmount(element, {
            ...request,
            unmount: () => {
              unmounted = true;
              original();
            },
          });
        },
      };
    });
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await mountAll();
    await settle(700);
    act(() =>
      useUi.setState({
        composer: { path: "src/a.ts", side: "RIGHT", line: 10 },
        focusLine: "RIGHT:180",
      }),
    );
    const box = await vi.waitFor(() => {
      const found = document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea");
      expect(found).toBeTruthy();
      return found!;
    });
    fireEvent.change(box, { target: { value: "half a thought" } });
    drive(chunkOf("RIGHT:1"), false);
    await settle(50);
    expect(unmounted).toBe(false);
    expect(document.querySelector('tr[data-right-key="RIGHT:10"]')).toBeTruthy();
    expect(
      document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea")?.value,
    ).toBe("half a thought");
  });

  it("a pinned chunk that left the band unmounts once its pin clears", async () => {
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await mountAll();
    await settle(700);
    act(() => useUi.setState({ focusLine: "RIGHT:5" }));
    await settle(700);
    const first = chunkOf("RIGHT:1");
    drive(first, false);
    await settle(50);
    expect(first.classList.contains("row-chunk-placeholder")).toBe(false);
    act(() => useUi.setState({ focusLine: "RIGHT:180" }));
    await settle(700);
    expect(first.classList.contains("row-chunk-placeholder")).toBe(true);
  });

  it("a chunk whose mount lands after it left the band unmounts again", async () => {
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await settle(50);
    const late = allChunks()[4]!;
    expect(late.classList.contains("row-chunk-placeholder")).toBe(true);
    // In and out before the transition that mounts it renders.
    act(() => {
      report(late, true);
      report(late, false);
    });
    await settle(50);
    expect(late.classList.contains("row-chunk-placeholder")).toBe(true);
  });

  it("an unmount waits for the correction session to end", async () => {
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await mountAll();
    await settle(700);
    act(() => setWrap(false)); // opens a 600ms session
    const first = chunkOf("RIGHT:1");
    drive(first, false);
    await settle(50);
    expect(first.classList.contains("row-chunk-placeholder")).toBe(false);
    await settle(700);
    expect(first.classList.contains("row-chunk-placeholder")).toBe(true);
  });

  // 50 chunks show the bound as well as 200 would; the browser benchmark
  // (perf/, `single-full-scroll`) scrolls the 10,000-line file for real.
  it(
    "scrolling a 2,500-line file end to end keeps the mounted rows bounded",
    { timeout: 20_000 },
    async () => {
      const lines = Array.from({ length: 2_500 }, (_, i) => ({
        type: "add",
        oldNumber: null,
        newNumber: i + 1,
        text: `l${i + 1}`,
      }));
      const file = {
        ...diffFor("src/a.ts").files[0]!,
        additions: 2_500,
        hunks: [{ header: "", oldStart: 0, newStart: 1, lines }],
      };
      queryClient.setQueryData(["diff", prKey, "head", "src/a.ts", 3, true], {
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
        files: [file],
      });
      renderPane("src/a.ts");
      await settle(50);
      // The near band moves down the file: each step one chunk enters, the one three back leaves.
      for (let index = 0; index < allChunks().length; index++) {
        drive(allChunks()[index]!, true);
        if (index >= 3) drive(allChunks()[index - 3]!, false);
        await settle(20);
        expect(document.querySelectorAll("tr[data-right-key]").length).toBeLessThanOrEqual(
          4 * CHUNK_ROWS,
        );
      }
    },
  );
});
