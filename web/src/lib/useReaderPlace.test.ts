import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navCalls = vi.hoisted(() => ({ cancelNav: vi.fn() }));
vi.mock("../navTransaction.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../navTransaction.ts")>();
  return {
    ...actual,
    cancelNav: () => {
      navCalls.cancelNav();
      actual.cancelNav();
    },
  };
});
import type { DiffHunk, DiffLine } from "@purr/api-types";
import { act, fireEvent, renderHook } from "@testing-library/react";

import { paneApi } from "../navRegistry.ts";
import { useUi, type RestoreIntent } from "../store.ts";
import { holdPanes, registerPaneHold } from "./paneHolds.ts";
import { LAYOUT_CORRECTION_MS } from "./readerPlace.ts";
import { useReaderPlace, type ReaderPlace, type ReaderPlaceOptions } from "./useReaderPlace.ts";
import { rowsNow, type DrawnRows } from "./nearestPlace.ts";
import { NO_REMOVALS } from "./removals.ts";

const renderReaderPlace = (overrides: Partial<ReaderPlaceOptions> = {}) => {
  const container = { current: document.createElement("div") };
  const options: ReaderPlaceOptions = {
    container,
    active: true,
    focusLine: null,
    focusSectionPath: null,
    memoryKey: `test-mem-${Math.random()}`,
    scrollSlot: "test-slot",
    hasContent: true,
    documentKey: "test-doc-key",
    ...overrides,
  };
  return renderHook((opts: ReaderPlaceOptions) => useReaderPlace(opts), {
    initialProps: options,
  });
};

/** A Back/Forward restore of `file.ts` to its focused line. */
const sampleIntent = (): RestoreIntent => ({
  prTab: "tab",
  panelId: "p",
  token: {},
  id: {},
  place: {
    kind: "anchored",
    scope: "s",
    panelId: "p",
    dir: null,
    path: "file.ts",
    revs: { left: "a", right: "b" },
    context: {
      focusLine: "RIGHT:1",
      focusedSectionPath: null,
      focusedOffsetTop: 10,
      focusedInView: true,
      anchors: [],
      visibleSectionPath: null,
      sectionOffsetTop: null,
    },
    anchor: {
      kind: "focus",
      sectionPath: null,
      key: "RIGHT:1",
      offsetTop: 10,
    },
  },
});

const renderReaderPlaceWithRestore = (overrides: Partial<ReaderPlaceOptions> = {}) => {
  const containerEl = document.createElement("div");
  const rowEl = document.createElement("div");
  rowEl.setAttribute("data-line-key", "RIGHT:1");
  containerEl.appendChild(rowEl);

  vi.spyOn(rowEl, "getBoundingClientRect").mockReturnValue({
    top: 10,
    bottom: 30,
    left: 0,
    right: 100,
    width: 100,
    height: 20,
    x: 0,
    y: 10,
    toJSON: () => {},
  });
  vi.spyOn(containerEl, "getBoundingClientRect").mockReturnValue({
    top: 0,
    bottom: 500,
    left: 0,
    right: 100,
    width: 100,
    height: 500,
    x: 0,
    y: 0,
    toJSON: () => {},
  });

  const rafCallbacks: FrameRequestCallback[] = [];
  const origRaf = window.requestAnimationFrame;
  window.requestAnimationFrame = (cb: FrameRequestCallback) => {
    rafCallbacks.push(cb);
    return rafCallbacks.length;
  };

  const memoryKey = `mem-${Math.random()}`;
  const hook = renderReaderPlace({
    container: { current: containerEl },
    memoryKey,
    ...overrides,
  });

  const intent = sampleIntent();

  const finishRestore = () => {
    const api = paneApi(memoryKey);
    api?.restore?.(intent);
    let frames = 0;
    while (rafCallbacks.length > 0 && frames < 20) {
      frames++;
      const current = rafCallbacks.slice();
      rafCallbacks.length = 0;
      for (const cb of current) {
        cb(performance.now());
      }
    }
  };

  return {
    ...hook,
    finishRestore: () => {
      try {
        finishRestore();
      } finally {
        window.requestAnimationFrame = origRaf;
      }
    },
  };
};

describe("useReaderPlace", () => {
  it("onGesture runs for wheel-path gestures and pane scroll keys alike", () => {
    const onGesture = vi.fn();
    const { result } = renderReaderPlace({ active: true, onGesture });
    act(() => result.current.gesture());
    fireEvent.keyDown(document.body, { key: "PageDown" });
    expect(onGesture).toHaveBeenCalledTimes(2);
  });

  it("release ends a correction session without signalling a gesture", () => {
    const onGesture = vi.fn();
    const { result } = renderReaderPlace({ active: true, onGesture });
    act(() => result.current.hold(4000));
    expect(result.current.inSession()).toBe(true);
    act(() => result.current.release());
    expect(result.current.inSession()).toBe(false);
    expect(onGesture).not.toHaveBeenCalled();
  });

  /** A pane 500 px tall over `content.height` px of document, which clamps its scroll as a browser does. */
  const scrollingPane = (
    from: number,
  ): { node: HTMLDivElement; content: { height: number }; scroll: { top: number } } => {
    const node = document.createElement("div");
    const content = { height: 3000 };
    const scroll = { top: from };
    Object.defineProperties(node, {
      scrollHeight: { get: () => content.height },
      clientHeight: { value: 500 },
      scrollTop: {
        get: () => scroll.top,
        set: (top: number) => {
          scroll.top = Math.min(top, content.height - 500);
        },
      },
    });
    return { node, content, scroll };
  };

  it("a scroll nobody announced ends a session, wherever it lands", () => {
    for (const to of [900, 2100, 2500]) {
      const { node, scroll } = scrollingPane(1600);
      const { result } = renderReaderPlace({ container: { current: node } });
      act(() => result.current.onScroll(1600));
      act(() => result.current.extend(4000));
      scroll.top = to; // 2500 is the document's end
      act(() => result.current.onScroll(to));
      expect(result.current.inSession()).toBe(false);
    }
  });

  it("the browser's clamp when the content shrinks doesn't end a session", () => {
    const { node, content, scroll } = scrollingPane(1600);
    const { result } = renderReaderPlace({ container: { current: node } });
    act(() => result.current.onScroll(1600));
    act(() => result.current.extend(4000));
    content.height = 1400;
    scroll.top = 900;
    act(() => result.current.onScroll(900));
    expect(result.current.inSession()).toBe(true);
  });

  describe("a hold begun before a layout change", () => {
    let clock = 0;
    beforeEach(() => {
      clock = 1000;
      vi.spyOn(performance, "now").mockImplementation(() => clock);
    });
    afterEach(() => vi.restoreAllMocks());
    const pause = (): void => {
      clock += LAYOUT_CORRECTION_MS + 1;
    };

    it("holds again when extended after a pause longer than its window", () => {
      const { result } = renderReaderPlace();
      const hold = result.current.begin(LAYOUT_CORRECTION_MS);
      expect(result.current.inSession()).toBe(true);
      pause();
      expect(result.current.inSession()).toBe(false);
      act(() => hold.extend());
      expect(result.current.inSession()).toBe(true);
    });

    it.each<[string, (reader: ReaderPlace) => void]>([
      ["a wheel or touch", (reader) => reader.gesture()],
      ["a scroll key", () => fireEvent.keyDown(document.body, { key: "PageDown" })],
      ["a landing", (reader) => reader.release()],
    ])("ends for good with %s, even once its window has run out", (_name, cancel) => {
      for (const lapsed of [false, true]) {
        const { result, unmount } = renderReaderPlace();
        const hold = result.current.begin(LAYOUT_CORRECTION_MS);
        if (lapsed) pause();
        act(() => cancel(result.current));
        act(() => hold.extend());
        expect(result.current.inSession()).toBe(false);
        // The next layout change starts a hold of its own.
        act(() => void result.current.begin(LAYOUT_CORRECTION_MS));
        expect(result.current.inSession()).toBe(true);
        unmount();
      }
    });

    it("ends for good with a navigation, though the new document has a place of its own", () => {
      const container = { current: document.createElement("div") };
      const { result, rerender } = renderReaderPlace({ container, memoryKey: "nav" });
      const hold = result.current.begin(LAYOUT_CORRECTION_MS);
      rerender({
        container,
        active: true,
        focusLine: null,
        focusSectionPath: null,
        memoryKey: "nav",
        scrollSlot: "other-slot",
        hasContent: true,
        documentKey: "another-document",
      });
      act(() => result.current.onScroll(40));
      expect(result.current.placeRef.current).not.toBeNull();
      act(() => hold.extend());
      expect(result.current.inSession()).toBe(false);
    });

    it("lives on in one split pane when the reader scrolls the other", () => {
      const left = renderReaderPlace().result;
      const right = renderReaderPlace().result;
      const drops = [
        registerPaneHold("left", left.current),
        registerPaneHold("right", right.current),
      ];
      const hold = holdPanes();
      act(() => left.current.gesture());
      pause();
      act(() => hold.extend());
      expect(left.current.inSession()).toBe(false);
      expect(right.current.inSession()).toBe(true);
      for (const drop of drops) drop();
    });
  });

  describe("a pane whose height alone changes", () => {
    /**
     * A pane over 3000 px of rows, 20 px each, laid out as a browser would. `lead` px without
     * line keys come before them, in a folder's section with `section`; `toolbar` sticks a
     * Rendered/Raw toolbar to the pane's top; the row `card` stands in for a thread card.
     * The rows from `secondFile` on are another section's, which has the focused line; a collapsed
     * one, `collapsed` px tall, may come before it.
     */
    const layOut = (
      from: number,
      {
        height = 500,
        lead = 0,
        section = false,
        toolbar = false,
        card = -1,
        secondFile = Infinity,
        collapsed = 0,
      }: {
        height?: number;
        lead?: number;
        section?: boolean;
        toolbar?: boolean;
        card?: number;
        secondFile?: number;
        collapsed?: number;
      } = {},
    ) => {
      const observers: { callback: ResizeObserverCallback; self: ResizeObserver }[] = [];
      vi.stubGlobal(
        "ResizeObserver",
        class implements ResizeObserver {
          constructor(callback: ResizeObserverCallback) {
            observers.push({ callback, self: this });
          }
          observe(): void {}
          unobserve(): void {}
          disconnect(): void {}
        },
      );
      const node = document.createElement("div");
      const view = { height, top: from };
      /** Rows added to the document: `px` of them, before the line `at`. */
      const added = { at: Infinity, px: 0 };
      /** How much taller than 20 px one row is: a long line, wrapped. */
      const tall = { line: -1, px: 0 };
      const total = (): number => lead + 3000 + collapsed + added.px + tall.px;
      const end = (): number => Math.max(0, total() - view.height);
      Object.defineProperties(node, {
        scrollHeight: { get: () => Math.max(total(), view.height) },
        clientHeight: { get: () => view.height },
        scrollTop: {
          get: () => view.top,
          set: (top: number) => {
            view.top = Math.max(0, Math.min(top, end()));
          },
        },
      });
      node.getBoundingClientRect = () => new DOMRect(0, 0, 100, view.height);
      const centred = vi.fn();
      const rows = document.createElement("table").createTBody();
      const allRows: HTMLTableRowElement[] = [];
      const root = document.createElement("div");
      root.getBoundingClientRect = () => new DOMRect(0, -view.top, 100, total());
      root.scrollIntoView = () => {
        centred();
        const { top: at, height: tallness } = root.getBoundingClientRect();
        node.scrollTop = at + view.top + tallness / 2 - view.height / 2;
      };
      if (section) root.setAttribute("data-section-path", "src/a.ts");
      const addToolbar = (): void => {
        const bar = document.createElement("div");
        bar.setAttribute("data-rendered-raw-toolbar", "");
        bar.getBoundingClientRect = () => new DOMRect(0, 0, 100, 36);
        root.prepend(bar);
      };
      if (toolbar) addToolbar();
      root.append(rows.parentElement!);
      node.append(root);
      const secondRows = document.createElement("table").createTBody();
      const secondRoot = document.createElement("div");
      secondRoot.setAttribute("data-section-path", "src/b.ts");
      secondRoot.append(secondRows.parentElement!);
      const collapsedRoot = document.createElement("div");
      collapsedRoot.setAttribute("data-section-path", "src/collapsed.ts");
      if (collapsed > 0) node.append(collapsedRoot);
      if (secondFile < 150) node.append(secondRoot);
      const reads = { lines: 0 };
      for (let line = 0; line < 150; line++) {
        const row = (line < secondFile ? rows : secondRows).insertRow();
        allRows.push(row);
        row.setAttribute("data-right-key", `RIGHT:${line}`);
        if (line === card) row.setAttribute("data-thread-id", "t");
        const above = (): number =>
          lead +
          line * 20 +
          (line >= secondFile ? collapsed : 0) +
          (line >= added.at ? added.px : 0) +
          (tall.line >= 0 && line > tall.line ? tall.px : 0);
        row.getBoundingClientRect = () => {
          reads.lines++;
          return new DOMRect(0, above() - view.top, 100, 20 + (line === tall.line ? tall.px : 0));
        };
        row.scrollIntoView = () => {
          centred();
          node.scrollTop = above() - view.height / 2 + 10;
        };
      }
      const top = (line: number): number => allRows[line]!.getBoundingClientRect().top;
      secondRoot.getBoundingClientRect = () =>
        new DOMRect(0, top(secondFile), 100, total() - view.top - top(secondFile));
      collapsedRoot.getBoundingClientRect = () =>
        new DOMRect(0, top(secondFile) - collapsed, 100, collapsed);
      if (secondFile < 150) {
        root.getBoundingClientRect = () =>
          new DOMRect(0, -view.top, 100, top(secondFile) - collapsed + view.top);
      }
      const memoryKey = `pane-${Math.random()}`;
      const focusSectionPath = secondFile < 150 ? "src/b.ts" : section ? "src/a.ts" : null;
      const { result } = renderReaderPlace({
        container: { current: node },
        memoryKey,
        focusSectionPath,
      });
      const notify = (): void =>
        act(() => {
          for (const { callback, self } of observers) callback([], self);
        });
      notify(); // the first measurement
      act(() => result.current.onScroll(from));
      /** The dock takes or gives back height: the browser clamps, then the observer runs. */
      const resizeTo = (next: number): void => {
        view.height = next;
        view.top = Math.min(view.top, end());
        notify();
      };
      /** The dock opens, closes or is dragged: held, as the store and the handle do. */
      const dockTo = (next: number): void => {
        result.current.begin(LAYOUT_CORRECTION_MS);
        resizeTo(next);
      };
      /**
       * A content change as `DiffPane` makes it: React commits it, the intent follows from a
       * layout effect, and the observer runs after layout.
       */
      const change = (commit: () => void): void => {
        commit();
        view.top = Math.max(0, Math.min(view.top, end()));
        act(() => result.current.hold(LAYOUT_CORRECTION_MS));
        notify();
      };
      /** A context or wrap change that adds rows before the line `at`. */
      const addRows = (at: number, px: number): void =>
        change(() => Object.assign(added, { at, px }));
      /** A long line wraps, taking `px` more. */
      const wrapLine = (line: number, px: number): void =>
        change(() => Object.assign(tall, { line, px }));
      /** Less context: the rows `first` to `to` leave the document for good. */
      const removeRows = (first: number, to: number): void =>
        change(() => {
          for (const row of allRows.slice(first, to)) row.remove();
          Object.assign(added, { at: to, px: (first - to) * 20 });
        });
      /** Content grows before the line `at` without an intent, as an image that loads does. */
      const grow = (at: number, px: number): void => {
        Object.assign(added, { at, px });
        notify();
      };
      /** A view or context change that unmounts the rows before `until`, then `mount`s them again. */
      const unmountRows = (until: number): { mount: () => void } => {
        for (const row of allRows.slice(0, until)) {
          row.removeAttribute("data-right-key");
          row.setAttribute("data-place-placeholder", "");
        }
        act(() => result.current.hold(LAYOUT_CORRECTION_MS));
        return {
          mount: () => {
            for (const [line, row] of allRows.entries()) {
              row.setAttribute("data-right-key", `RIGHT:${line}`);
              row.removeAttribute("data-place-placeholder");
            }
          },
        };
      };
      return {
        result,
        view,
        centred,
        resizeTo,
        dockTo,
        addRows,
        addToolbar,
        wrapLine,
        removeRows,
        grow,
        added,
        reads,
        unmountRows,
        topOf: top,
        rowOf: (line: number) => allRows[line]!,
        memoryKey,
      };
    };
    let clock = 0;
    let frames: FrameRequestCallback[] = [];
    /** One animation frame. A test that asks for none is aligned only where the observer sees a change. */
    const frame = (): void => {
      const due = frames;
      frames = [];
      act(() => {
        for (const callback of due) callback(clock);
      });
    };
    /** Longer than any session: every frame and timer has run. */
    const later = (): void => {
      for (let i = 0; i < 10; i++) frame();
      clock += 10_000;
      act(() => void vi.advanceTimersByTime(10_000));
    };
    beforeEach(() => {
      clock = 1000;
      frames = [];
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(performance, "now").mockImplementation(() => clock);
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
        frames.push(callback),
      );
      vi.stubGlobal("cancelAnimationFrame", () => {
        frames = [];
      });
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      useUi.setState({ focusLine: null });
    });

    it("gives back, within a hold, what the document's end took", () => {
      const { result, view, resizeTo } = layOut(2400);
      const hold = result.current.begin(LAYOUT_CORRECTION_MS);
      resizeTo(800);
      expect(view.top).toBe(2200); // the browser's limit
      hold.extend();
      resizeTo(500);
      expect(view.top).toBe(2400);
    });

    it("is left alone outside a hold", () => {
      const { view, resizeTo } = layOut(2400);
      resizeTo(800);
      resizeTo(500);
      expect(view.top).toBe(2200);
    });

    it("doesn't move the text when the change covers the focused line", () => {
      useUi.setState({ focusLine: "RIGHT:70" }); // 400 px down the pane
      const { result, view, centred, resizeTo } = layOut(1000);
      expect(result.current.placeRef.current?.focusedOffsetTop).toBe(400);
      result.current.begin(LAYOUT_CORRECTION_MS);
      resizeTo(200);
      expect(view.top).toBe(1000);
      expect(centred).not.toHaveBeenCalled();
    });

    it.each([
      ["a folder", true],
      ["a file, its focused line too", false],
    ])("doesn't move the text when every line in the pane is covered: %s", (_name, section) => {
      useUi.setState({ focusLine: section ? null : "RIGHT:0" });
      const { view, centred, dockTo, addRows } = layOut(0, { height: 750, lead: 600, section });
      dockTo(390);
      expect(view.top).toBe(0);
      // Nor when a wrap change that alters nothing here follows.
      addRows(100, 0);
      expect(view.top).toBe(0);
      expect(centred).not.toHaveBeenCalled();
      later();
      dockTo(750);
      expect(view.top).toBe(0);
    });

    it("keeps the text through a content change that moved the covered focused line", () => {
      useUi.setState({ focusLine: "RIGHT:55" }); // 600 px down the pane
      const { view, dockTo, addRows } = layOut(500, { height: 750 });
      dockTo(390);
      addRows(40, 200);
      expect(view.top).toBe(500);
      later();
      dockTo(750);
      expect(view.top).toBe(500);
      later();
      addRows(40, 200);
      expect(view.top).toBe(500);
    });

    it("holds the focused line again, where it is now, once it is uncovered", () => {
      useUi.setState({ focusLine: "RIGHT:55" });
      const { view, dockTo, addRows, topOf } = layOut(500, { height: 750 });
      dockTo(390);
      addRows(40, 100);
      later();
      dockTo(750);
      expect(view.top).toBe(500);
      expect(topOf(55)).toBe(700);
      later();
      addRows(40, 300);
      expect(topOf(55)).toBe(700);
    });

    it("holds the text where the focused line held it, not where its top line first was", () => {
      useUi.setState({ focusLine: "RIGHT:35" }); // 200 px down the pane
      const { view, dockTo, addRows, topOf } = layOut(500, { height: 750 });
      addRows(30, 300);
      expect(topOf(35)).toBe(200);
      expect(view.top).toBe(800);
      later();
      dockTo(180);
      addRows(30, 300); // a wrap change that alters nothing here
      expect(view.top).toBe(800);
      later();
      dockTo(750);
      expect(view.top).toBe(800);
    });

    it("leaves a line half under the sticky toolbar where it is", () => {
      useUi.setState({ focusLine: "RIGHT:51" });
      const { view, dockTo, topOf } = layOut(1000, { toolbar: true });
      expect(topOf(51)).toBe(20); // the toolbar ends at 36
      dockTo(300);
      dockTo(500);
      expect(view.top).toBe(1000);
    });

    it("keeps what an earlier change moved out from under a toolbar that came", () => {
      useUi.setState({ focusLine: "RIGHT:51" });
      const { view, dockTo, addRows, addToolbar, topOf } = layOut(1000);
      addToolbar();
      addRows(100, 200);
      expect(topOf(51)).toBe(36);
      later();
      dockTo(300);
      expect(view.top).toBe(984);
    });

    it("still brings a restored line into view in a pane too short for its old place", () => {
      const { centred, topOf, memoryKey, view } = layOut(1000, { height: 390 });
      const intent = sampleIntent();
      intent.place.context.focusLine = "RIGHT:60";
      intent.place.context.focusedOffsetTop = 600;
      intent.place.anchor = { kind: "focus", sectionPath: null, key: "RIGHT:60", offsetTop: 600 };
      act(() => paneApi(memoryKey)?.restore?.(intent));
      expect(centred).toHaveBeenCalled();
      expect(topOf(60)).toBeLessThan(view.height);
    });

    it("keeps a covered thread card's place through a content change", () => {
      const { result, view, dockTo, addRows } = layOut(500, { height: 750, card: 55 });
      const place = result.current.placeRef.current!;
      Object.assign(place, { thread: { id: "t", sectionPath: null, offsetTop: 600 } });
      dockTo(390);
      addRows(40, 200);
      later();
      dockTo(750);
      expect(view.top).toBe(500);
    });

    it.each([
      ["another file of a folder", { section: true, secondFile: 50 }],
      ["the same file of a folder", { section: true }],
      ["a file on its own", {}],
    ])(
      "keeps its lines while they are unmounted and a covered line of %s is not",
      (_name, layout) => {
        useUi.setState({ focusLine: "RIGHT:55" }); // 600 px down the pane
        const { result, view, dockTo, addRows, unmountRows, topOf } = layOut(500, {
          height: 750,
          ...layout,
        });
        dockTo(390);
        const place = result.current.placeRef.current;
        const rows = unmountRows(50);
        expect(view.top).toBe(500);
        expect(result.current.placeRef.current).toEqual(place);
        rows.mount();
        addRows(10, 300);
        expect(topOf(25)).toBe(0);
        later();
        dockTo(750);
        expect(topOf(25)).toBe(0);
        // The focused line is held again, where it is.
        later();
        addRows(10, 400);
        expect(topOf(55)).toBe(600);
      },
    );

    it("stays at a line that shrank to the top when the dock then opens", () => {
      useUi.setState({ focusLine: "RIGHT:50" });
      const { result, view, centred, dockTo, wrapLine, topOf } = layOut(1000, { height: 750 });
      wrapLine(50, 60);
      act(() => {
        view.top = 1050;
        result.current.onScroll(1050);
      });
      expect(topOf(50)).toBe(-50);
      wrapLine(50, 0); // the line would now end above the pane, so it goes to its top
      expect(topOf(50)).toBe(0);
      later();
      dockTo(390);
      expect(topOf(50)).toBe(0);
      expect(centred).not.toHaveBeenCalled();
    });

    it("stays where a restore centred its line when the dock then closes", () => {
      const { centred, view, dockTo, memoryKey } = layOut(1000, { height: 390 });
      const intent = sampleIntent();
      intent.place.context.focusLine = "RIGHT:60";
      intent.place.context.focusedOffsetTop = 600;
      intent.place.anchor = { kind: "focus", sectionPath: null, key: "RIGHT:60", offsetTop: 600 };
      act(() => paneApi(memoryKey)?.restore?.(intent));
      expect(centred).toHaveBeenCalled();
      const at = view.top;
      act(() => useUi.setState({ restoreIntent: null })); // its navigation is over
      dockTo(750);
      expect(view.top).toBe(at);
    });

    it("reads no line while the panel is dragged, and captures once after", () => {
      useUi.setState({ focusLine: "RIGHT:55" });
      const { result, reads, resizeTo } = layOut(500, { height: 750 });
      const hold = result.current.begin(LAYOUT_CORRECTION_MS);
      const before = reads.lines;
      for (const height of [600, 390, 420]) {
        hold.extend();
        resizeTo(height);
      }
      expect(reads.lines).toBe(before);
      later();
      const settled = result.current.placeRef.current;
      expect(reads.lines).toBeGreaterThan(before);
      later();
      expect(result.current.placeRef.current).toBe(settled);
    });

    it.each([
      ["mid-file", 1000],
      ["at the top", 0],
      ["near the end", 2000],
    ])("doesn't move the text on open, taller, shorter, reset and close: %s", (_name, from) => {
      const { result, view, dockTo, resizeTo } = layOut(from, { height: 750 });
      dockTo(390);
      expect(view.top).toBe(from);
      later();
      const hold = result.current.begin(LAYOUT_CORRECTION_MS);
      for (const height of [300, 200, 390, 600]) {
        hold.extend();
        resizeTo(height);
        expect(view.top).toBe(from);
      }
      later();
      dockTo(390);
      later();
      dockTo(750);
      expect(view.top).toBe(from);
    });

    it("holds each split pane where it is", () => {
      const left = layOut(2400);
      const right = layOut(700);
      const drops = [
        registerPaneHold("left", left.result.current),
        registerPaneHold("right", right.result.current),
      ];
      const hold = holdPanes();
      for (const height of [800, 300, 500]) {
        hold.extend();
        left.resizeTo(height);
        right.resizeTo(height);
      }
      expect([left.view.top, right.view.top]).toEqual([2400, 700]);
      for (const drop of drops) drop();
    });

    it("gives back what the end took after a pause, and after closing and opening again", () => {
      const { result, view, dockTo, resizeTo } = layOut(2400);
      const hold = result.current.begin(LAYOUT_CORRECTION_MS);
      resizeTo(800);
      later();
      hold.extend();
      resizeTo(500);
      expect(view.top).toBe(2400);
      later();
      dockTo(800);
      expect(view.top).toBe(2200);
      later();
      dockTo(500);
      expect(view.top).toBe(2400);
    });

    it("gives nothing back once the reader has scrolled, or the content has moved", () => {
      const scrolled = layOut(2400);
      scrolled.dockTo(800);
      later();
      scrolled.view.top = 1900;
      act(() => scrolled.result.current.onScroll(1900));
      scrolled.dockTo(500);
      expect(scrolled.view.top).toBe(1900);

      const grown = layOut(2400);
      grown.dockTo(800);
      later();
      grown.addRows(10, 100);
      later();
      expect(grown.view.top).toBe(2300);
      grown.dockTo(500);
      expect(grown.view.top).toBe(2300);

      const late = layOut(2400);
      late.dockTo(800);
      later();
      late.grow(10, 100);
      later();
      late.dockTo(500);
      expect(late.view.top).toBe(2200);
    });

    it("forgets its position when less content leaves the pane at the end", () => {
      const { view, dockTo, removeRows } = layOut(2200);
      dockTo(300);
      dockTo(500);
      later();
      removeRows(125, 150); // below what is read: the browser clamps, and nothing else moves
      expect(view.top).toBe(2000);
      later();
      dockTo(300);
      expect(view.top).toBe(2000);
    });

    it("forgets its position when content goes and some comes back", () => {
      const { view, dockTo, removeRows, wrapLine } = layOut(2200);
      dockTo(300);
      dockTo(500);
      later();
      wrapLine(149, 1000);
      removeRows(5, 140); // every line shown
      expect(view.top).toBe(800);
      later();
      wrapLine(149, 1500);
      later();
      dockTo(300);
      expect(view.top).toBe(800);
    });

    it("keeps the nearest line less context left when the dock then opens", () => {
      const { result, dockTo } = layOut(1000);
      const line: DiffHunk["lines"][number] = {
        type: "context",
        oldNumber: 20,
        newNumber: 20,
        text: "",
      };
      const hunks: DiffHunk[] = [{ header: "", oldStart: 20, newStart: 20, lines: [line] }];
      act(() => result.current.hold(LAYOUT_CORRECTION_MS));
      expect(result.current.holdNearest("src/a.ts", { hunks, removals: NO_REMOVALS })).toBe(
        "RIGHT:20",
      );
      dockTo(300);
      expect(result.current.placeRef.current?.anchors.at(-1)).toMatchObject({
        key: "RIGHT:20",
        offsetTop: 0,
      });
    });

    it("keeps the lines by their new numbers when a push comes and the dock then opens", () => {
      useUi.setState({ focusLine: "RIGHT:52", activeCommit: null });
      const { result, dockTo } = layOut(1000);
      const numbers = (): number[] =>
        result.current.placeRef.current!.anchors.map(({ key }) => Number(key.split(":")[1]));
      const shown = numbers();
      act(() => {
        result.current.hold(LAYOUT_CORRECTION_MS);
        result.current.holdNearest("src/a.ts", { hunks: [], removals: NO_REMOVALS }, (key) => ({
          key: `RIGHT:${Number(key.split(":")[1]) + 1}`,
          isSame: true,
        }));
      });
      dockTo(300);
      expect(numbers()).toEqual(shown.slice(0, numbers().length).map((line) => line + 1));
      expect(result.current.placeRef.current?.focusLine).toBe("RIGHT:53");
    });

    describe("a push that moves the lines down one, the document as tall as before", () => {
      /** Every line has the next number. The rows are 20 px each, so nothing resizes. */
      const pushOn = (result: ReturnType<typeof layOut>["result"]): void =>
        act(() => {
          result.current.holdNearest("src/a.ts", { hunks: [], removals: NO_REMOVALS }, (key) => ({
            key: `RIGHT:${Number(key.split(":")[1]) + 1}`,
            isSame: true,
          }));
          result.current.rowsChanged();
        });

      it.each([
        ["shown", 52],
        ["covered by the dock", 70],
      ])("holds the lines when the dock opens before its frame, the focus %s", (_name, focus) => {
        useUi.setState({ focusLine: `RIGHT:${focus}`, activeCommit: null });
        const { result, view, topOf, dockTo } = layOut(1000);
        act(() => result.current.hold(LAYOUT_CORRECTION_MS));
        pushOn(result);
        dockTo(300);
        later();
        expect(topOf(53)).toBe(40);
        expect(useUi.getState().focusLine).toBe(`RIGHT:${focus + 1}`);
        dockTo(500);
        later();
        expect(view.top).toBe(1020);
      });

      it.each([
        ["shown", 52],
        ["covered by the dock", 70],
      ])("holds the lines when it comes as the dock opens, the focus %s", (_name, focus) => {
        useUi.setState({ focusLine: `RIGHT:${focus}`, activeCommit: null });
        const { result, view, topOf, resizeTo } = layOut(1000);
        act(() => void result.current.begin(LAYOUT_CORRECTION_MS));
        pushOn(result);
        resizeTo(300);
        later();
        expect(topOf(53)).toBe(40);
        expect(useUi.getState().focusLine).toBe(`RIGHT:${focus + 1}`);
        resizeTo(500);
        expect(view.top).toBe(1020);
      });

      it.each([
        ["shown", 52],
        ["covered by the dock", 70],
      ])(
        "holds the lines when its frame runs before the observer, the focus %s",
        (_name, focus) => {
          useUi.setState({ focusLine: `RIGHT:${focus}`, activeCommit: null });
          const { result, view, topOf, resizeTo, dockTo } = layOut(1000);
          act(() => void result.current.begin(LAYOUT_CORRECTION_MS));
          pushOn(result);
          view.height = 300;
          frame();
          resizeTo(300);
          expect(topOf(53)).toBe(40);
          later();
          expect(topOf(53)).toBe(40);
          dockTo(500);
          later();
          expect(view.top).toBe(1020);
          expect(result.current.placeRef.current?.focusedOffsetTop).toBe((focus - 50) * 20);
        },
      );

      it("holds the lines when the dock's divider is pressed and never moved", () => {
        useUi.setState({ focusLine: "RIGHT:52", activeCommit: null });
        const { result, view, topOf, dockTo } = layOut(1000);
        act(() => result.current.hold(LAYOUT_CORRECTION_MS));
        pushOn(result);
        act(() => void result.current.begin(LAYOUT_CORRECTION_MS));
        later();
        expect(topOf(53)).toBe(40);
        dockTo(300);
        later();
        expect(view.top).toBe(1020);
      });

      it("holds the lines through every move of a drag", () => {
        const { result, view, topOf, resizeTo } = layOut(1000);
        const drag = result.current.begin(LAYOUT_CORRECTION_MS);
        pushOn(result);
        for (const height of [450, 400, 350, 300]) {
          drag.extend();
          resizeTo(height);
          expect(topOf(53)).toBe(40);
        }
        later();
        expect(view.top).toBe(1020);
      });

      it("reads no line for a dock that moves on once the lines have settled", () => {
        const { result, reads, resizeTo } = layOut(1000);
        const drag = result.current.begin(LAYOUT_CORRECTION_MS);
        pushOn(result);
        resizeTo(400);
        for (let i = 0; i < 3; i++) frame();
        reads.lines = 0;
        drag.extend();
        resizeTo(350);
        expect(reads.lines).toBe(0);
      });

      it("holds the lines that mount only after the dock opened", () => {
        const { result, topOf, dockTo, unmountRows } = layOut(1000);
        const { mount } = unmountRows(150);
        pushOn(result);
        dockTo(300);
        mount();
        later();
        expect(topOf(53)).toBe(40);
      });

      it("leaves the pane where the reader scrolls before its frame", () => {
        const { result, view, dockTo } = layOut(1000);
        act(() => result.current.hold(LAYOUT_CORRECTION_MS));
        pushOn(result);
        act(() => result.current.gesture());
        view.top = 1200;
        act(() => result.current.onScroll(1200));
        dockTo(300);
        later();
        expect(view.top).toBe(1200);
      });
    });

    it("gives back what closing took from a document shorter than the pane", () => {
      const { view, dockTo, removeRows } = layOut(150, { height: 300 });
      removeRows(25, 150); // 500 px are left
      later();
      dockTo(700);
      expect(view.top).toBe(0);
      later();
      dockTo(300);
      expect(view.top).toBe(150);
    });

    it.each([
      ["in the hold", false],
      ["later", true],
    ])("holds what is shown after its lines left for good, a row growing %s", (_name, wait) => {
      const { view, dockTo, removeRows, wrapLine, rowOf } = layOut(1600, {
        lead: 1000,
        section: true,
        secondFile: 50,
      });
      rowOf(149).setAttribute("data-place-placeholder", ""); // far below what is shown
      removeRows(3, 50);
      const at = view.top;
      later();
      dockTo(300);
      if (wait) later();
      wrapLine(100, 40);
      expect(view.top).toBe(at);
    });

    it.each([
      ["no focused line", null],
      ["a focused line now above the pane", "RIGHT:112"],
    ])("holds a line still shown after the pane gave its position back: %s", (_name, focusLine) => {
      useUi.setState({ focusLine });
      const { dockTo, addRows, topOf } = layOut(2400);
      dockTo(800);
      later();
      dockTo(500);
      expect(topOf(120)).toBe(0);
      addRows(140, 300);
      expect(topOf(120)).toBe(0);
    });

    it.each([
      ["the next file", { secondFile: 118 }, 120],
      ["a file after a collapsed one", { secondFile: 115, collapsed: 40 }, 118],
    ])("keeps the place in %s when the dock takes back what it showed above", (_name, at, line) => {
      for (const grown of [0, 100]) {
        const { result, view, dockTo, resizeTo, addRows, added, topOf } = layOut(2400, {
          section: true,
          ...at,
        });
        dockTo(800); // the document's end shows the first file's last lines
        expect(view.top).toBeLessThan(2300);
        later();
        result.current.begin(LAYOUT_CORRECTION_MS);
        Object.assign(added, { at: 10, px: grown }); // in the same frame, content above grows
        resizeTo(500);
        expect(topOf(line)).toBe(0);
        addRows(10, grown); // a wrap change with nothing to wrap
        expect(topOf(line)).toBe(0);
      }
    });

    it("stays when the dock opens one frame after a line was centred", () => {
      useUi.setState({ focusLine: "RIGHT:50" });
      const { result, view, wrapLine, resizeTo } = layOut(1000, { height: 750 });
      wrapLine(50, 60);
      act(() => {
        view.top = 1050;
        result.current.onScroll(1050);
      });
      wrapLine(50, 0);
      const at = view.top;
      result.current.begin(LAYOUT_CORRECTION_MS);
      view.height = 390;
      frame(); // before the observer
      resizeTo(390);
      expect(view.top).toBe(at);
    });

    it("keeps its hold when a scroll event from before it arrives late", () => {
      const { result, view, removeRows, resizeTo } = layOut(2400);
      removeRows(125, 150); // clamps the pane to 2000, and its session is still open
      view.top = 1990; // scrolled, and the event is still to come
      const hold = result.current.begin(LAYOUT_CORRECTION_MS);
      act(() => result.current.onScroll(1990));
      resizeTo(800);
      expect(view.top).toBe(1700);
      later();
      hold.extend();
      resizeTo(500);
      expect(view.top).toBe(1990);
    });

    it("lets a restore finish that the dock opens during", () => {
      const { result, memoryKey } = layOut(1000);
      const intent = sampleIntent();
      intent.place.context.focusLine = "RIGHT:60";
      intent.place.anchor = { kind: "focus", sectionPath: null, key: "RIGHT:60", offsetTop: 10 };
      act(() => paneApi(memoryKey)?.restore?.(intent));
      result.current.begin(LAYOUT_CORRECTION_MS);
      for (let i = 0; i < 6; i++) frame();
      expect(result.current.inSession()).toBe(false);
    });

    it("never writes for a hold the reader cancelled", () => {
      const { result, view, resizeTo } = layOut(1000);
      const hold = result.current.begin(LAYOUT_CORRECTION_MS);
      resizeTo(400);
      act(() => {
        result.current.gesture();
        view.top = 1200;
        result.current.onScroll(1200);
      });
      hold.extend();
      view.top = 1150; // still scrolling as the next height is laid out
      resizeTo(300);
      expect(view.top).toBe(1150);
    });

    it.each([
      ["at once", false],
      ["later", true],
    ])("stays through rows added above a covered focused line, then a close %s", (_name, wait) => {
      useUi.setState({ focusLine: "RIGHT:55" });
      const { view, dockTo, addRows, topOf } = layOut(500, { height: 750 });
      dockTo(390);
      if (wait) later();
      addRows(10, 300); // above everything: the first line shown is held
      expect(topOf(25)).toBe(0);
      addRows(40, 200);
      if (wait) later();
      const at = view.top;
      dockTo(750);
      expect(view.top).toBe(at);
    });

    it.each([
      ["a folder", { section: true }],
      ["a folder, the focused line in another file", { section: true, secondFile: 55 }],
      ["a file on its own", {}],
    ])("stays when every line showing leaves for good: %s", (_name, layout) => {
      useUi.setState({ focusLine: "RIGHT:55" });
      const { view, dockTo, removeRows } = layOut(500, { height: 750, ...layout });
      dockTo(390);
      later();
      removeRows(20, 55);
      const at = view.top;
      dockTo(750);
      expect(view.top).toBe(at);
      later();
      dockTo(390);
      expect(view.top).toBe(at);
    });

    it("stays at the top of a section that less context emptied when the dock then opens", () => {
      const { view, dockTo, removeRows } = layOut(600, { section: true, secondFile: 50 });
      removeRows(3, 50);
      expect(view.top).toBe(0);
      dockTo(300);
      expect(view.top).toBe(0);
    });

    it("stays at a line that a wrap change shrank to the top during a drag", () => {
      useUi.setState({ focusLine: "RIGHT:50" });
      const { result, view, resizeTo, wrapLine, topOf } = layOut(1000, { height: 750 });
      wrapLine(50, 60);
      act(() => {
        view.top = 1050;
        result.current.onScroll(1050);
      });
      later();
      const hold = result.current.begin(LAYOUT_CORRECTION_MS);
      resizeTo(600);
      wrapLine(50, 0);
      expect(topOf(50)).toBe(0);
      const at = view.top;
      for (const height of [500, 400, 390]) {
        hold.extend();
        resizeTo(height);
        frame();
        expect(view.top).toBe(at);
      }
    });

    it.each([
      ["a folder, no focused line", { section: true }, null],
      ["a folder", { section: true }, "RIGHT:0"],
      ["a folder, the block a file of its own", { section: true, secondFile: 0 }, "RIGHT:0"],
      ["a file", {}, "RIGHT:0"],
    ])("stays as a block grows over covered lines: %s", (_name, layout, focusLine) => {
      useUi.setState({ focusLine });
      const { view, centred, dockTo, addRows, grow } = layOut(0, {
        height: 750,
        lead: 600,
        ...layout,
      });
      dockTo(390);
      addRows(0, 0); // a wrap change that alters nothing here
      grow(0, 100); // during the hold
      later();
      grow(0, 200); // between holds
      later();
      addRows(0, 200); // a wrap change that alters nothing here
      later();
      dockTo(750);
      expect(view.top).toBe(0);
      expect(centred).not.toHaveBeenCalled();
    });

    it("holds the line shown when height and content change at once", () => {
      useUi.setState({ focusLine: "RIGHT:55" });
      const { result, added, resizeTo, dockTo, topOf } = layOut(500, { height: 750 });
      result.current.begin(LAYOUT_CORRECTION_MS);
      Object.assign(added, { at: 10, px: 300 });
      resizeTo(390);
      expect(topOf(25)).toBe(0);
      Object.assign(added, { at: 40, px: 200 });
      dockTo(750);
      expect(topOf(25)).toBe(0);
    });

    it("holds the line shown near the end when content above it goes as the height changes", () => {
      const { result, added, resizeTo, topOf } = layOut(2400);
      result.current.begin(LAYOUT_CORRECTION_MS);
      Object.assign(added, { at: 10, px: -300 });
      resizeTo(480);
      expect(topOf(120)).toBe(0);
    });

    it("holds the line shown through a content change in the middle of a drag", () => {
      useUi.setState({ focusLine: "RIGHT:55" });
      const { result, addRows, resizeTo, topOf } = layOut(500, { height: 750 });
      const hold = result.current.begin(LAYOUT_CORRECTION_MS);
      resizeTo(390);
      addRows(40, 200);
      expect(topOf(25)).toBe(0);
      hold.extend();
      resizeTo(750);
      expect(topOf(25)).toBe(0);
      addRows(10, 300); // the focused line's offset is from before: not held yet
      expect(topOf(25)).toBe(0);
    });

    it("holds the focused line again when the pane grows back before anything changed", () => {
      useUi.setState({ focusLine: "RIGHT:55" });
      const { result, addRows, resizeTo, topOf } = layOut(500, { height: 750 });
      const hold = result.current.begin(LAYOUT_CORRECTION_MS);
      resizeTo(390);
      hold.extend();
      resizeTo(750);
      addRows(40, 200);
      expect(topOf(55)).toBe(600);
    });

    it("holds the line shown near the end after a clamp", () => {
      const { dockTo, addRows, topOf } = layOut(2400);
      dockTo(800); // clamped by 200
      expect(topOf(120)).toBe(200);
      addRows(140, 300);
      expect(topOf(120)).toBe(200);
    });

    it("holds a line where the end kept it from its place, once the panel makes room", () => {
      const { dockTo, addRows, wrapLine, topOf } = layOut(2400);
      addRows(140, -200);
      expect(topOf(120)).toBe(100);
      dockTo(300);
      wrapLine(145, 40);
      expect(topOf(120)).toBe(100);
    });

    it("holds the line shown when an intent comes before the panel's change is observed", () => {
      useUi.setState({ focusLine: "RIGHT:55" });
      const { result, view, addRows, topOf } = layOut(500, { height: 750 });
      result.current.begin(LAYOUT_CORRECTION_MS);
      view.height = 390;
      addRows(40, 200);
      expect(topOf(25)).toBe(0);
    });

    it("restores a place saved while the dock covered its line as any other", () => {
      const { centred, memoryKey } = layOut(1000);
      const intent = sampleIntent();
      Object.assign(intent.place.context, { focusLine: "RIGHT:120", focusCovered: true });
      intent.place.anchor = { kind: "row", sectionPath: null, key: "RIGHT:999", offsetTop: 0 };
      act(() => paneApi(memoryKey)?.restore?.(intent));
      expect(centred).toHaveBeenCalled();
    });

    it("centres a covered focused line once the reader has scrolled, as without a dock", () => {
      useUi.setState({ focusLine: "RIGHT:55" });
      const { result, view, centred, dockTo, unmountRows } = layOut(500, { height: 750 });
      dockTo(390);
      later();
      act(() => {
        view.top = 480;
        result.current.onScroll(480);
      });
      unmountRows(50);
      expect(centred).toHaveBeenCalled();
    });

    it("doesn't take the place of lines that are unmounted when the dock settles", () => {
      const { result, dockTo, unmountRows } = layOut(500, { height: 750, section: true });
      dockTo(390);
      unmountRows(150);
      const place = result.current.placeRef.current;
      later();
      expect(result.current.placeRef.current).toEqual(place);
    });

    it("writes nothing to a pane squeezed to no height", () => {
      const { result, view, centred, resizeTo } = layOut(1000);
      result.current.begin(LAYOUT_CORRECTION_MS);
      resizeTo(0);
      expect(centred).not.toHaveBeenCalled();
      resizeTo(500);
      expect(view.top).toBe(1000);
    });
  });

  it("centring the focused line is the pane's own scroll, and gives the session a place to hold", () => {
    const { node, scroll } = scrollingPane(0);
    const row = document.createElement("div");
    row.setAttribute("data-line-key", "RIGHT:1");
    node.append(row);
    let rowAt = 1450;
    row.getBoundingClientRect = () => new DOMRect(0, rowAt - scroll.top, 100, 20);
    node.getBoundingClientRect = () => new DOMRect(0, 0, 100, 500);
    row.scrollIntoView = () => {
      scroll.top = rowAt - 240;
    };
    useUi.setState({ focusLine: "RIGHT:1" });
    try {
      const { result } = renderReaderPlace({ container: { current: node }, hasContent: false });
      act(() => result.current.hold(4000));
      expect(scroll.top).toBe(1210);
      act(() => result.current.onScroll(1210));
      expect(result.current.inSession()).toBe(true);
      expect(result.current.placeRef.current?.focusedOffsetTop).toBe(240);
    } finally {
      useUi.setState({ focusLine: null });
    }
  });

  describe("rows that mount where a jump was captured over placeholders", () => {
    const jumped = () => {
      const pane = document.createElement("div");
      document.body.append(pane);
      const hook = renderReaderPlace({ container: { current: pane } });
      act(() => hook.result.current.onScroll(400));
      expect(hook.result.current.placeRef.current?.anchors).toEqual([]);
      pane.innerHTML = `<table><tbody><tr data-right-key="RIGHT:7"><td>7</td></tr></tbody></table>`;
      return hook.result.current;
    };
    const frame = () =>
      act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    it("are the reader's place from the next frame", async () => {
      const reader = jumped();
      act(() => reader.rowsMounted());
      await frame();
      expect(reader.placeRef.current?.anchors.map(({ key }) => key)).toEqual(["RIGHT:7"]);
    });

    it("are not, while a correction holds the place", async () => {
      const reader = jumped();
      act(() => {
        reader.rowsMounted();
        reader.hold(4000);
      });
      await frame();
      expect(reader.placeRef.current?.anchors).toEqual([]);
    });
  });

  it("rows mounting before any place was read read none", async () => {
    const { result } = renderReaderPlace({ hasContent: false });
    act(() => result.current.rowsMounted());
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(result.current.placeRef.current).toBeNull();
  });

  it("holds the line being read through two row changes in a row, the second of equal height", async () => {
    const pane = document.createElement("div");
    document.body.append(pane);
    pane.innerHTML = `<table><tbody><tr data-right-key="RIGHT:7"><td>7</td></tr></tbody></table>`;
    let above = 300;
    let scrollTop = 200;
    Object.defineProperty(pane, "scrollTop", {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 500));
    vi.spyOn(pane.querySelector("tr")!, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, above - scrollTop, 600, 20),
    );
    const frames = (count: number) =>
      act(async () => {
        for (let i = 0; i < count; i++) await new Promise(requestAnimationFrame);
      });
    const { result } = renderReaderPlace({ container: { current: pane } });
    act(() => result.current.onScroll(200));
    above += 20;
    act(() => result.current.rowsChanged());
    expect(scrollTop).toBe(220);
    await frames(8);
    // Rows go from below the line to above it: the pane is as high as it was.
    above += 40;
    act(() => result.current.rowsChanged());
    await frames(1);
    expect(scrollTop).toBe(260);
    pane.remove();
  });

  it("release calls off a restore it ends, with its navigation (no gesture)", () => {
    const onGesture = vi.fn();
    const memoryKey = `mem-${Math.random()}`;
    const { result } = renderReaderPlace({ memoryKey, onGesture });
    act(() => paneApi(memoryKey)?.restore?.(sampleIntent()));
    navCalls.cancelNav.mockClear();
    act(() => result.current.release());
    expect(navCalls.cancelNav).toHaveBeenCalledTimes(1);
    expect(onGesture).not.toHaveBeenCalled();
  });

  it("release without a restore leaves navigation alone", () => {
    const { result } = renderReaderPlace();
    navCalls.cancelNav.mockClear();
    act(() => result.current.release());
    expect(navCalls.cancelNav).not.toHaveBeenCalled();
  });

  it("onRestored runs when a Back/Forward restore finishes", () => {
    const onRestored = vi.fn();
    const { finishRestore } = renderReaderPlaceWithRestore({ onRestored }); // drives a restore to its end
    act(() => finishRestore());
    expect(onRestored).toHaveBeenCalledTimes(1);
  });

  it("converges a restore when scrollTop is clamped at 0 with no placeholders above", () => {
    const onRestored = vi.fn();
    const containerEl = document.createElement("div");
    const rowEl = document.createElement("div");
    rowEl.setAttribute("data-line-key", "RIGHT:1");
    containerEl.appendChild(rowEl);
    // Saved offset was 120px (e.g. a composer was open above), but at scrollTop=0 the row now sits at 20px.
    vi.spyOn(rowEl, "getBoundingClientRect").mockReturnValue({
      top: 20,
      bottom: 40,
      left: 0,
      right: 100,
      width: 100,
      height: 20,
      x: 0,
      y: 20,
      toJSON: () => {},
    });
    vi.spyOn(containerEl, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 500,
      left: 0,
      right: 100,
      width: 100,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    Object.defineProperty(containerEl, "scrollTop", { value: 0, writable: true });
    Object.defineProperty(containerEl, "clientHeight", { value: 500 });
    Object.defineProperty(containerEl, "scrollHeight", { value: 800 });

    const rafCallbacks: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    };
    try {
      const memoryKey = `mem-clamp-${Math.random()}`;
      renderReaderPlace({ container: { current: containerEl }, memoryKey, onRestored });
      const intent = sampleIntent();
      intent.place.anchor.offsetTop = 120;
      intent.place.context.focusedOffsetTop = 120;
      act(() => {
        paneApi(memoryKey)?.restore?.(intent);
        let frames = 0;
        while (rafCallbacks.length > 0 && frames < 20) {
          frames++;
          const batch = rafCallbacks.slice();
          rafCallbacks.length = 0;
          for (const cb of batch) cb(performance.now());
        }
      });
      expect(onRestored).toHaveBeenCalledTimes(1);
    } finally {
      window.requestAnimationFrame = origRaf;
    }
  });

  it("aligns and converges a collapsed thread anchor below sticky headers without offset disagreement", () => {
    const onRestored = vi.fn();
    const containerEl = document.createElement("div");
    const stickyToolbar = document.createElement("div");
    stickyToolbar.setAttribute("data-rendered-raw-toolbar", "");
    containerEl.appendChild(stickyToolbar);
    const cardEl = document.createElement("div");
    cardEl.setAttribute("data-thread-id", "thread-1");
    containerEl.appendChild(cardEl);

    let scrollTop = 0;
    Object.defineProperty(containerEl, "scrollTop", {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
    });
    Object.defineProperty(containerEl, "clientHeight", { value: 500 });
    Object.defineProperty(containerEl, "scrollHeight", { value: 2000 });

    vi.spyOn(containerEl, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 500));
    vi.spyOn(stickyToolbar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 36));
    vi.spyOn(cardEl, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 400 - scrollTop, 600, 28),
    );

    const rafCallbacks: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    };
    try {
      const memoryKey = `mem-sticky-thread-${Math.random()}`;
      renderReaderPlace({ container: { current: containerEl }, memoryKey, onRestored });
      const intent: RestoreIntent = {
        ...sampleIntent(),
        place: {
          kind: "anchored",
          scope: "s",
          panelId: "p",
          dir: null,
          path: "file.ts",
          revs: { left: "a", right: "b" },
          context: {
            focusLine: null,
            focusedSectionPath: null,
            focusedOffsetTop: null,
            focusedInView: false,
            thread: { sectionPath: null, id: "thread-1", offsetTop: -200 },
            anchors: [],
            visibleSectionPath: null,
            sectionOffsetTop: null,
          },
          anchor: {
            kind: "thread",
            sectionPath: null,
            id: "thread-1",
            offsetTop: -200,
          },
        },
      };
      act(() => {
        paneApi(memoryKey)?.restore?.(intent);
        let frames = 0;
        while (rafCallbacks.length > 0 && frames < 20) {
          frames++;
          const batch = rafCallbacks.slice();
          rafCallbacks.length = 0;
          for (const cb of batch) cb(performance.now());
        }
      });
      // Collapsed thread (-200 + 28 <= 0) clamps to sticky toolbar edge (36px -> scrollTop = 364) and converges.
      expect(scrollTop).toBe(364);
      expect(onRestored).toHaveBeenCalledTimes(1);
    } finally {
      window.requestAnimationFrame = origRaf;
    }
  });
});

describe("a push that renumbers a file's rows", () => {
  const drawn = (...added: number[]): DrawnRows => ({
    hunks: [
      {
        header: "",
        oldStart: 1,
        newStart: 1,
        lines: [
          ...added.map((n) => ({
            type: "add" as const,
            oldNumber: null,
            newNumber: n,
            text: "new",
          })),
          ...Array.from({ length: 20 }, (_, i) => ({
            type: "context" as const,
            oldNumber: i + 1,
            newNumber: i + 1 + added.length,
            text: `line ${i + 1}`,
          })),
        ],
      },
    ],
    removals: NO_REMOVALS,
  });
  const focusAfterPushTo = (path: string, over: Partial<ReaderPlaceOptions>): string | null => {
    useUi.setState({ focusLine: "RIGHT:10", activeCommit: null });
    const { result } = renderReaderPlace({ focusLine: "RIGHT:10", ...over });
    act(() => void result.current.holdNearest(path, drawn(1), rowsNow(drawn(), drawn(1), true)));
    return useUi.getState().focusLine;
  };

  it("moves the focus with its line in the file it is in, and in no other", () => {
    expect(focusAfterPushTo("a.ts", { focusSectionPath: "a.ts" })).toBe("RIGHT:11");
    expect(focusAfterPushTo("b.ts", { focusSectionPath: "a.ts" })).toBe("RIGHT:10");
    expect(focusAfterPushTo("a.ts", { focusSectionPath: null })).toBe("RIGHT:11");
  });

  it("lets go of a selection that new lines came into, and of the focus it started from", () => {
    const {
      hunks: [hunk],
      removals,
    } = drawn();
    const inserted = {
      hunks: [
        {
          ...hunk!,
          lines: hunk!.lines.flatMap((line): DiffLine[] =>
            line.oldNumber! < 11
              ? [line]
              : [
                  ...(line.oldNumber === 11
                    ? [{ type: "add" as const, oldNumber: null, newNumber: 11, text: "new" }]
                    : []),
                  { ...line, newNumber: line.newNumber! + 1 },
                ],
          ),
        },
      ],
      removals,
    };
    const selectionAfter = (anchor: number, head: number) => {
      const lineSelection = { path: "a.ts", side: "RIGHT" as const, anchor, head };
      useUi.setState({ path: "a.ts", focusLine: `RIGHT:${anchor}`, lineSelection });
      const { result } = renderReaderPlace({ focusLine: `RIGHT:${anchor}` });
      act(
        () => void result.current.holdNearest("a.ts", inserted, rowsNow(drawn(), inserted, true)),
      );
      const { focusLine, lineSelection: now, lostFocusIn } = useUi.getState();
      return { focusLine, now, lostFocusIn };
    };
    expect(selectionAfter(9, 12)).toEqual({ focusLine: null, now: null, lostFocusIn: "a.ts" });
    expect(selectionAfter(14, 11)).toEqual({
      focusLine: "RIGHT:15",
      now: { path: "a.ts", side: "RIGHT", anchor: 15, head: 12 },
      lostFocusIn: null,
    });
  });

  it("leaves it alone from a pane that does not have it", () => {
    expect(focusAfterPushTo("a.ts", { active: false })).toBe("RIGHT:10");
  });
});
