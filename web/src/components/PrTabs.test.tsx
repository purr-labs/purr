import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { PrActivityPayload, PrRefPayload } from "@purr/api-types";

import { makeSession, resetUi } from "../test/fixtures.tsx";
import { activityKey, sessionKey } from "../queries.ts";
import { markSeen, useUi } from "../store.ts";
import { PrTabs } from "./PrTabs.tsx";

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };
const prB: PrRefPayload = { owner: "octo", repo: "widgets", number: 3 };

const emptyPayload = (overrides: Partial<PrActivityPayload> = {}): PrActivityPayload => ({
  updatedAt: "2026-09-01T00:00:00Z",
  headOid: "aaa",
  checksOverall: "none",
  events: [],
  ...overrides,
});

/** Renders the real `PrTabs` against a query cache seeded directly (no
 * network) — same pattern as `renderWithData` (test/fixtures.tsx), scoped to
 * this component's own two queries (`useSession` for the viewer's login,
 * `useActivity` for the tab feed). */
const renderTabs = (
  tabs: readonly PrRefPayload[],
  activity: Record<string, PrActivityPayload>,
  viewerLogin: string | null = null,
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(activityKey(tabs), activity);
  const active = useUi.getState().pr;
  if (active) client.setQueryData(sessionKey(active), makeSession({ viewerLogin }));
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { ...render(<PrTabs />, { wrapper }), client };
};

const dotOf = (tabLabel: string): Element | null => {
  const tab = screen.getByText(tabLabel).closest('[role="tab"]');
  return tab?.querySelector(".pr-tab-dot") ?? null;
};

describe("PrTabs — tab indicator", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ pr: prA, tabs: [prA, prB] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shows a dot on an INACTIVE tab that has unseen events since it was last seen", () => {
    markSeen("octo/widgets#3", {
      seenAt: new Date().toISOString(),
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "aaa",
    });
    // The mark above set seenAt to "now" (real time) — push a later event.
    const future = new Date(Date.now() + 60_000).toISOString();
    renderTabs(
      [prA, prB],
      {
        "octo/purr#7": emptyPayload(),
        "octo/widgets#3": emptyPayload({
          events: [{ type: "commits", at: future, from: "aaa", to: "bbb" }],
          headOid: "bbb",
        }),
      },
      null,
    );
    expect(dotOf("widgets#3")).not.toBeNull();
    expect(dotOf("purr#7")).toBeNull();
  });

  it("shows no dot on a tab that has never been marked seen, even with logged events", () => {
    renderTabs([prA, prB], {
      "octo/purr#7": emptyPayload(),
      "octo/widgets#3": emptyPayload({
        events: [{ type: "commits", at: "2026-09-01T05:00:00Z", from: "aaa", to: "bbb" }],
      }),
    });
    expect(dotOf("widgets#3")).toBeNull();
  });

  it("the tab's aria-label gains a '· N new' suffix while its dot is lit", () => {
    markSeen("octo/widgets#3", {
      seenAt: new Date().toISOString(),
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "aaa",
    });
    const future = new Date(Date.now() + 60_000).toISOString();
    renderTabs([prA, prB], {
      "octo/purr#7": emptyPayload(),
      "octo/widgets#3": emptyPayload({
        events: [{ type: "commits", at: future, from: "aaa", to: "bbb" }],
        headOid: "bbb",
      }),
    });
    const tab = screen.getByText("widgets#3").closest('[role="tab"]');
    expect(tab?.getAttribute("aria-label")).toBe("octo/widgets#3 · 1 new");
  });

  it("clicking an inactive tab with unseen events clears its dot", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-02T12:00:00Z"));
    markSeen("octo/widgets#3", {
      seenAt: new Date().toISOString(),
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "aaa",
    });
    // The event happened AFTER that old mark but BEFORE "now" (below, moved
    // forward before the click) — the dot should be lit going in, and clear
    // once activation re-marks it at the later time.
    const eventAt = "2026-09-02T12:01:00Z";
    vi.setSystemTime(new Date("2026-09-02T12:02:00Z"));
    const activity = {
      "octo/purr#7": emptyPayload(),
      "octo/widgets#3": emptyPayload({
        events: [{ type: "commits" as const, at: eventAt, from: "aaa", to: "bbb" }],
        updatedAt: eventAt,
        headOid: "bbb",
      }),
    };
    renderTabs([prA, prB], activity);
    expect(dotOf("widgets#3")).not.toBeNull();

    act(() => {
      fireEvent.click(screen.getByText("widgets#3"));
    });
    // Activation opens the tab (store.pr moves to B) AND advances its mark —
    // re-rendering with the SAME activity payload no longer shows a dot.
    expect(useUi.getState().pr).toEqual(prB);
    expect(dotOf("widgets#3")).toBeNull();
  });

  it("an active tab's dot clears only after the focus grace elapses", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-02T12:00:00Z"));
    vi.spyOn(document, "hasFocus").mockReturnValue(false); // just regained focus
    markSeen("octo/purr#7", {
      seenAt: new Date().toISOString(),
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "aaa",
    });
    // Shortly after the old mark, well before the grace elapses below.
    const eventAt = "2026-09-02T12:00:01Z";
    const { client } = renderTabs([prA, prB], {
      "octo/purr#7": emptyPayload({
        events: [{ type: "commits", at: eventAt, from: "aaa", to: "bbb" }],
        updatedAt: eventAt,
        headOid: "bbb",
      }),
      "octo/widgets#3": emptyPayload(),
    });
    // Not focused yet (still within/before the grace) — the dot stays lit.
    expect(dotOf("purr#7")).not.toBeNull();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    act(() => {
      vi.advanceTimersByTime(4999);
    });
    expect(dotOf("purr#7")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    // Past the grace, but no FRESH poll has landed yet: the dot must stay lit
    // — advancing the mark off the STALE cached payload's fetch time (which
    // predates `eventAt`) would mark an event seen that was never actually
    // (re-)displayed. This is finding 5's fix: `seenAt` is stamped from the
    // payload's own fetch time, not wall-clock "now" at grace-elapse.
    expect(dotOf("purr#7")).not.toBeNull();

    // A genuinely fresh poll response now lands — settled and past
    // `eventAt`: NOW the advance effect has real fresh data to mark seen,
    // and the dot clears.
    await act(async () => {
      client.setQueryData(activityKey([prA, prB]), {
        "octo/purr#7": emptyPayload({
          events: [{ type: "commits", at: eventAt, from: "aaa", to: "ccc" }],
          updatedAt: eventAt,
          headOid: "ccc",
        }),
        "octo/widgets#3": emptyPayload(),
      });
      // Under fake timers, react-query's own change notification needs an
      // actual timer tick to flush through React's effect scheduling.
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(dotOf("purr#7")).toBeNull();
  });

  it("the tooltip lists unseen events for an inactive tab", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-02T12:00:00Z"));
    markSeen("octo/widgets#3", {
      seenAt: new Date().toISOString(),
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "aaa",
    });
    const eventAt = "2026-09-02T12:01:00Z";
    vi.setSystemTime(new Date("2026-09-02T12:02:00Z"));
    renderTabs([prA, prB], {
      "octo/purr#7": emptyPayload(),
      "octo/widgets#3": emptyPayload({
        events: [{ type: "review", at: eventAt, login: "carol", state: "CHANGES_REQUESTED" }],
        updatedAt: eventAt,
      }),
    });
    const tab = screen.getByText("widgets#3").closest('[role="tab"]');
    act(() => {
      fireEvent.mouseEnter(tab!);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("octo/widgets#3");
    expect(tooltip.textContent).toContain("carol requested changes");
  });

  it("a relaunch shows zero dots on restored tabs, even though every mark carries a real prior headOid — until a real head move happens", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-02T12:00:00Z"));
    // Marks persisted from BEFORE the relaunch — real headOids, real
    // updatedAt, seen well in the past.
    markSeen("octo/purr#7", {
      seenAt: "2026-09-01T00:00:00Z",
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "aaa",
    });
    markSeen("octo/widgets#3", {
      seenAt: "2026-09-01T00:00:00Z",
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "bbb",
    });

    // The relaunch: the poller has never observed either PR yet — GET
    // /api/activity answers both with the empty, untracked shape.
    const untracked = emptyPayload({ headOid: "", updatedAt: "", events: [] });
    const { client } = renderTabs([prA, prB], {
      "octo/purr#7": untracked,
      "octo/widgets#3": untracked,
    });

    expect(dotOf("purr#7")).toBeNull();
    expect(dotOf("widgets#3")).toBeNull();

    // The poller now genuinely observes widgets#3 (its tab was visited, or
    // its own PR-scoped routes fired) and reports a REAL head move.
    const newHeadAt = "2026-09-02T12:00:05Z";
    await act(async () => {
      client.setQueryData(activityKey([prA, prB]), {
        "octo/purr#7": untracked,
        "octo/widgets#3": emptyPayload({
          headOid: "ccc",
          updatedAt: newHeadAt,
          events: [{ type: "commits", at: newHeadAt, from: "bbb", to: "ccc" }],
        }),
      });
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });

    expect(dotOf("purr#7")).toBeNull();
    expect(dotOf("widgets#3")).not.toBeNull();
  });
});
