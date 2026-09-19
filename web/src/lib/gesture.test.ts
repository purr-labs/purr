import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import {
  isGestureActive,
  onGestureIdle,
  resetGestureTrackingForTests,
  setProgrammaticScroll,
  setGestureActiveForTesting,
} from "./gesture.ts";

describe("gesture tracking", () => {
  beforeEach(() => {
    resetGestureTrackingForTests();
  });

  afterEach(() => {
    resetGestureTrackingForTests();
    vi.restoreAllMocks();
  });

  it("starts gesture on pointerdown and ends on pointerup", () => {
    expect(isGestureActive()).toBe(false);

    fireEvent(document, new PointerEvent("pointerdown", { pointerId: 1, bubbles: true }));
    expect(isGestureActive()).toBe(true);

    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1, bubbles: true }));
    expect(isGestureActive()).toBe(false);
  });

  it("notifies onGestureIdle when pointer is released", () => {
    fireEvent(document, new PointerEvent("pointerdown", { pointerId: 1, bubbles: true }));
    expect(isGestureActive()).toBe(true);

    const idleCallback = vi.fn();
    onGestureIdle(idleCallback);
    expect(idleCallback).not.toHaveBeenCalled();

    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1, bubbles: true }));
    expect(isGestureActive()).toBe(false);
    expect(idleCallback).toHaveBeenCalledTimes(1);
  });

  it("notifies subscribers when a gesture completes", () => {
    const idleCallback = vi.fn();
    const unsub = onGestureIdle(idleCallback);

    fireEvent(document, new PointerEvent("pointerdown", { pointerId: 1, bubbles: true }));
    expect(idleCallback).not.toHaveBeenCalled();

    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1, bubbles: true }));
    expect(idleCallback).toHaveBeenCalledTimes(1);

    unsub();
  });

  it("detects scroll/wheel gestures and settles after debounce", () => {
    vi.useFakeTimers();

    fireEvent.wheel(window);
    expect(isGestureActive()).toBe(true);

    vi.advanceTimersByTime(50);
    // Still active within debounce window
    expect(isGestureActive()).toBe(true);

    vi.advanceTimersByTime(100);
    // Settled after idle window
    expect(isGestureActive()).toBe(false);

    vi.useRealTimers();
  });

  it("ignores programmatic scroll so it does not trigger gesture", () => {
    setProgrammaticScroll(true);
    fireEvent.scroll(window);
    expect(isGestureActive()).toBe(false);
    setProgrammaticScroll(false);
  });

  it("supports manual test override via setGestureActiveForTesting", () => {
    setGestureActiveForTesting(true);
    expect(isGestureActive()).toBe(true);

    const idleCb = vi.fn();
    onGestureIdle(idleCb);
    expect(idleCb).not.toHaveBeenCalled();

    setGestureActiveForTesting(false);
    expect(isGestureActive()).toBe(false);
    expect(idleCb).toHaveBeenCalledTimes(1);
  });
});
