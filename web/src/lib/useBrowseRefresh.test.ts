import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { ListHost } from "@purr/api-types";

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
  it("asks again when a server that gave nothing says to, whatever became of the others", () => {
    const hosts: ListHost[] = [
      { host: "a", status: "ok", remote: { status: "ok" } },
      { host: "b", status: "loading", retryAfterMs: 2_000 },
      { host: "c", status: "failed", retryAfterMs: 30_000 },
    ];
    expect(browseRefetchInterval(true, "ok", 4000, undefined, hosts)).toBe(2_000);
    expect(browseRefetchInterval(true, "offline", null, undefined, hosts)).toBe(2_000);
    expect(browseRefetchInterval(false, "ok", 4000, undefined, hosts)).toBe(false);
    const late = [{ identityKey: "x", status: "loading" as const, retryAfterMs: 1_000 }];
    expect(browseRefetchInterval(true, "ok", 4000, late, hosts)).toBe(1_000);
    expect(browseRefetchInterval(true, "ok", 4000, undefined, hosts.slice(0, 1))).toBe(60_000);
  });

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

const loading = (retryAfterMs: number | undefined, identityKey = "u-hubot") => ({
  identityKey,
  status: "loading" as const,
  ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
});

describe("browseRefetchInterval with a merged answer's sources", () => {
  const ok = { identityKey: "u-octo", status: "ok" as const };

  it("re-polls at the smallest retryAfterMs among loading sources", () => {
    expect(browseRefetchInterval(true, "ok", 4000, [ok, loading(1000)])).toBe(1000);
    expect(browseRefetchInterval(true, "ok", 4000, [loading(5000), loading(1000, "u-carol")])).toBe(
      1000,
    );
    expect(browseRefetchInterval(true, "ok", 4000, [ok, loading(5000)])).toBe(5000);
  });

  it("is today's 60s once no source is loading, and with no sources at all", () => {
    expect(browseRefetchInterval(true, "ok", 4000, [ok])).toBe(60_000);
    expect(browseRefetchInterval(true, "ok", 4000, undefined)).toBe(60_000);
    expect(
      browseRefetchInterval(true, "ok", 4000, [ok, { identityKey: "u-hubot", status: "budget" }]),
    ).toBe(60_000);
  });

  it("keeps refreshing when one source is under 500 or degraded while another active source has headroom", () => {
    const healthy = { identityKey: "u-octo", status: "ok" as const, remaining: 4800 };
    const low = { identityKey: "u-hubot", status: "ok" as const, remaining: 450 };
    const budget = { identityKey: "u-hubot", status: "budget" as const, remaining: 150 };
    expect(browseRefetchInterval(true, "ok", 450, [healthy, low])).toBe(60_000);
    expect(browseRefetchInterval(true, "ok", 150, [healthy, budget])).toBe(60_000);
    // Pauses only when NO active source can refresh.
    expect(
      browseRefetchInterval(true, "ok", 120, [
        { identityKey: "u-octo", status: "ok", remaining: 300 },
        { identityKey: "u-hubot", status: "ok", remaining: 120 },
      ]),
    ).toBe(false);
    expect(browseRefetchInterval(true, "ok", 4000, [budget])).toBe(false);
  });

  it("a loading source without a retry hint is ignored", () => {
    expect(browseRefetchInterval(true, "ok", 4000, [loading(undefined)])).toBe(60_000);
  });

  it("never polls while the window is hidden, nor when the page itself is degraded", () => {
    expect(browseRefetchInterval(false, "ok", 4000, [loading(1000)])).toBe(false);
    expect(browseRefetchInterval(true, "budget", 4000, [loading(1000)])).toBe(false);
  });
});
