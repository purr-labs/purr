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
import { act, fireEvent, renderHook } from "@testing-library/react";

import { paneApi } from "../navRegistry.ts";
import { useUi, type RestoreIntent } from "../store.ts";
import { holdPanes, registerPaneHold } from "./paneHolds.ts";
import { LAYOUT_CORRECTION_MS } from "./readerPlace.ts";
import { useReaderPlace, type ReaderPlace, type ReaderPlaceOptions } from "./useReaderPlace.ts";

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
     * The rows from `secondFile` on are another section's, which has the focused line.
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
      }: {
        height?: number;
        lead?: number;
        section?: boolean;
        toolbar?: boolean;
        card?: number;
        secondFile?: number;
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
      const total = (): number => lead + 3000 + added.px + tall.px;
      const end = (): number => total() - view.height;
      Object.defineProperties(node, {
        scrollHeight: { get: total },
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
      const root = document.createElement("div");
      root.getBoundingClientRect = () => new DOMRect(0, -view.top, 100, total());
      root.scrollIntoView = centred;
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
      if (secondFile < 150) node.append(secondRoot);
      const allRows: HTMLTableRowElement[] = [];
      for (let line = 0; line < 150; line++) {
        const row = (line < secondFile ? rows : secondRows).insertRow();
        allRows.push(row);
        row.setAttribute("data-right-key", `RIGHT:${line}`);
        if (line === card) row.setAttribute("data-thread-id", "t");
        const above = (): number =>
          lead +
          line * 20 +
          (line >= added.at ? added.px : 0) +
          (tall.line >= 0 && line > tall.line ? tall.px : 0);
        row.getBoundingClientRect = () =>
          new DOMRect(0, above() - view.top, 100, 20 + (line === tall.line ? tall.px : 0));
        row.scrollIntoView = () => {
          centred();
          node.scrollTop = above() - view.height / 2 + 10;
        };
      }
      const top = (line: number): number => allRows[line]!.getBoundingClientRect().top;
      secondRoot.getBoundingClientRect = () => new DOMRect(0, top(secondFile), 100, 1000);
      if (secondFile < 150) {
        root.getBoundingClientRect = () =>
          new DOMRect(0, -view.top, 100, top(secondFile) + view.top);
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
      /** A context or wrap change: its intent, then rows added before the line `at`. */
      const addRows = (at: number, px: number): void => {
        act(() => result.current.hold(LAYOUT_CORRECTION_MS));
        Object.assign(added, { at, px });
        notify();
      };
      /** A long line wraps, taking `px` more. */
      const wrapLine = (line: number, px: number): void => {
        act(() => result.current.hold(LAYOUT_CORRECTION_MS));
        Object.assign(tall, { line, px });
        notify();
      };
      /** A view or context change that unmounts the rows before `until`, then `mount`s them again. */
      const unmountRows = (until: number): { mount: () => void } => {
        for (const row of allRows.slice(0, until)) row.removeAttribute("data-right-key");
        act(() => result.current.hold(LAYOUT_CORRECTION_MS));
        return {
          mount: () => {
            for (const [line, row] of allRows.entries()) {
              row.setAttribute("data-right-key", `RIGHT:${line}`);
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
        unmountRows,
        topOf: top,
        memoryKey,
      };
    };
    let clock = 0;
    /** Longer than any session. */
    const later = (): void => {
      clock += 10_000;
    };
    beforeEach(() => {
      clock = 1000;
      vi.spyOn(performance, "now").mockImplementation(() => clock);
      // No reconcile frame: each change is aligned where the observer sees it.
      vi.stubGlobal("requestAnimationFrame", () => 1);
      vi.stubGlobal("cancelAnimationFrame", () => {});
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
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
        expect(result.current.placeRef.current).toBe(place);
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

    it("measures the lines above a covered one once, not on every frame of a drag", () => {
      useUi.setState({ focusLine: "RIGHT:35" });
      const { result, dockTo, addRows, resizeTo } = layOut(500, { height: 750 });
      addRows(30, 300);
      later();
      dockTo(190);
      const measured = result.current.placeRef.current;
      expect(measured?.anchors[0]?.offsetTop).toBe(100); // just below the rows added
      resizeTo(180);
      resizeTo(170);
      expect(result.current.placeRef.current).toBe(measured);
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
