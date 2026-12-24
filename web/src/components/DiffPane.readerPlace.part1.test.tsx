// web/src/components/DiffPane.readerPlace.part1.test.tsx
// Integration tests for the reader-place hook: behaviour the pure rules
// cannot see (DOM events, the observer, the divider), and structural
// performance guards. Geometry comes from the same kind of layout model as
// DiffPane.threadCollapseScroll.test.tsx.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";

import { diffKey, highlightKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { holdPanes } from "../lib/paneHolds.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  fixtureRef,
  makeReview,
  makeSession,
  resetUi,
  resizeEntryFor,
} from "../test/fixtures.tsx";
import { setWrap, useUi } from "../store.ts";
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
          oldStart: 1,
          newStart: 1,
          lines: Array.from({ length: ROWS }, (_, i) => ({
            type: i === 0 ? "context" : "add",
            oldNumber: i === 0 ? 1 : null,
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
          (_, i) => `<span class="hl-keyword">const</span> line ${i + 1}`,
        ),
      },
    );
    await settle(100);
    expect(document.querySelector(".diff-table .hl-keyword")).toBeTruthy();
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
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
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
    });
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

  it("answers holdPanes: a height change that moved the pane is undone, but only when held", async () => {
    seed("src/a.ts", alternatingLong);
    renderPane("src/a.ts", "RIGHT:40");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy(),
    );
    let viewport = 500;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => viewport });
    act(() => fireResize());
    scrollTo(500);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    /** The pane takes another height, and the browser scrolls it to the document's new end. */
    const resizeTo = (height: number): void => {
      viewport = height;
      scroller.scrollTop = 460;
      act(() => fireResize());
    };
    holdPanes();
    resizeTo(480);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
    fireEvent.wheel(scroller);
    resizeTo(500);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before + 40);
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
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === scroller) return 800;
      return 0;
    });
    // The content's height is what the observer reports; rows sum to it.
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this !== scroller) return 0;
      let total = 0;
      for (const row of this.querySelectorAll("tr")) total += height(row);
      return total;
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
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
    });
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
