import { describe, expect, it, vi } from "vitest";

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
import type { RestoreIntent } from "../store.ts";
import { useReaderPlace, type ReaderPlaceOptions } from "./useReaderPlace.ts";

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

  it("a scroll nobody announced ends a session; one that stops at the pane's end doesn't", () => {
    const node = document.createElement("div");
    Object.defineProperties(node, {
      scrollHeight: { value: 2000 },
      clientHeight: { value: 500 },
    });
    const { result } = renderReaderPlace({ container: { current: node } });
    act(() => result.current.hold(4000));
    act(() => result.current.onScroll(1500));
    expect(result.current.inSession()).toBe(true);
    act(() => result.current.onScroll(900));
    expect(result.current.inSession()).toBe(false);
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
