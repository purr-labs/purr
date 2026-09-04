import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

import { browseRefetchInterval, useVisibleAndFocused } from "./useBrowseRefresh.ts";

/** jsdom's `document.hasFocus()`/`visibilityState` are stubbed per test —
 * same reasoning as `useFocusGrace.test.ts`: real browser visibility/focus
 * tracking isn't observable in jsdom, so only the hook's OWN event-reaction
 * contract is under test. */
const stub = (focused: boolean, visible: boolean): void => {
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(visible ? "visible" : "hidden");
};

describe("useVisibleAndFocused", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is true at mount when both visible and focused", () => {
    stub(true, true);
    const { result } = renderHook(() => useVisibleAndFocused());
    expect(result.current).toBe(true);
  });

  it("is false at mount when either is missing", () => {
    stub(false, true);
    expect(renderHook(() => useVisibleAndFocused()).result.current).toBe(false);
    stub(true, false);
    expect(renderHook(() => useVisibleAndFocused()).result.current).toBe(false);
  });

  it("flips false on blur and true again once focus AND visibility both return", () => {
    stub(true, true);
    const { result } = renderHook(() => useVisibleAndFocused());
    expect(result.current).toBe(true);

    stub(false, true);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(result.current).toBe(false);

    stub(true, true);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(result.current).toBe(true);
  });

  it("flips false on a visibilitychange to hidden", () => {
    stub(true, true);
    const { result } = renderHook(() => useVisibleAndFocused());
    stub(true, false);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current).toBe(false);
  });

  it("unmounting removes its listeners without throwing", () => {
    stub(true, true);
    const { unmount } = renderHook(() => useVisibleAndFocused());
    expect(() => {
      unmount();
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    }).not.toThrow();
  });
});

describe("browseRefetchInterval", () => {
  it("is false when not visible/focused, regardless of remote status or budget", () => {
    expect(browseRefetchInterval(false, "ok", 4000)).toBe(false);
    expect(browseRefetchInterval(false, undefined, undefined)).toBe(false);
  });

  it("is 60s when active, the last fetch was healthy, and the budget has headroom", () => {
    expect(browseRefetchInterval(true, "ok", 4000)).toBe(60_000);
    expect(browseRefetchInterval(true, undefined, undefined)).toBe(60_000);
    expect(browseRefetchInterval(true, "local-complete", 4000)).toBe(60_000);
  });

  it("pauses on budget/rate-limited — the finder keeps priority over the shared budget", () => {
    expect(browseRefetchInterval(true, "budget", 4000)).toBe(false);
    expect(browseRefetchInterval(true, "rate-limited", 4000)).toBe(false);
  });

  it("pauses offline too — design §3.7 says 'no refresh attempts' explicitly", () => {
    expect(browseRefetchInterval(true, "offline", 4000)).toBe(false);
  });

  it("pauses on an ordinary gh error rather than retrying blindly every 60s", () => {
    expect(browseRefetchInterval(true, "error", 4000)).toBe(false);
  });

  it("pauses once the shared budget's remaining drops below the design's 500-point floor", () => {
    expect(browseRefetchInterval(true, "ok", 499)).toBe(false);
    expect(browseRefetchInterval(true, "ok", 500)).toBe(60_000);
    expect(browseRefetchInterval(true, "ok", 0)).toBe(false);
  });

  it("a null/undefined remaining (no search has reported one yet) never blocks the interval on its own", () => {
    expect(browseRefetchInterval(true, "ok", null)).toBe(60_000);
    expect(browseRefetchInterval(true, "ok", undefined)).toBe(60_000);
  });
});
