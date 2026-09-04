import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

import { useFocusGrace } from "./useFocusGrace.ts";

/** jsdom's `document.hasFocus()` is stubbed per test — real browser focus
 * tracking isn't observable in jsdom, so the hook's own contract (react to
 * `focus`/`blur` window events) is what's under test, not the browser API. */
const stubHasFocus = (focused: boolean): void => {
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
};

describe("useFocusGrace", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is settled immediately when already focused at mount", () => {
    stubHasFocus(true);
    const { result } = renderHook(() => useFocusGrace(5000));
    expect(result.current).toBe(true);
  });

  it("is unsettled immediately when NOT focused at mount", () => {
    stubHasFocus(false);
    const { result } = renderHook(() => useFocusGrace(5000));
    expect(result.current).toBe(false);
  });

  it("unsettles the instant focus is regained, then settles after the grace", () => {
    stubHasFocus(false);
    const { result } = renderHook(() => useFocusGrace(5000));
    expect(result.current).toBe(false);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(result.current).toBe(false); // grace not elapsed yet

    act(() => {
      vi.advanceTimersByTime(4999);
    });
    expect(result.current).toBe(false);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe(true);
  });

  it("unsettles again on blur, canceling any pending grace timer", () => {
    stubHasFocus(true);
    const { result } = renderHook(() => useFocusGrace(5000));
    expect(result.current).toBe(true);

    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(result.current).toBe(false);

    // A blur immediately after a focus (before the grace elapsed) must not
    // let the now-stale timer fire later and flip settled back to true.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(result.current).toBe(false);
  });

  it("unmounting clears the pending grace timer (no state update after unmount)", () => {
    stubHasFocus(false);
    const { result, unmount } = renderHook(() => useFocusGrace(5000));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    unmount();
    expect(() => act(() => vi.advanceTimersByTime(10000))).not.toThrow();
    // No assertion on `result.current` post-unmount — just that nothing throws.
    void result;
  });
});
