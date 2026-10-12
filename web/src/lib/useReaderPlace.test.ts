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
});
