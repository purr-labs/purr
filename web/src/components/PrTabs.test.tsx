import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { PrActivityPayload, PrRefPayload } from "@purr/api-types";

import {
  emptyReview,
  makeChecksPayload,
  makeFile,
  makeReviewState,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { activityKey, checksKey, reviewKey, sessionKey } from "../queries.ts";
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
  /** Extra cache seeding beyond the active tab's session — e.g. an
   * INACTIVE tab's session/review/pr-checks, the tab card's own cache-only
   * reads (`TabCard.tsx`). Called with the client before render. */
  seed?: (client: QueryClient) => void,
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(activityKey(tabs), activity);
  const active = useUi.getState().pr;
  if (active) client.setQueryData(sessionKey(active), makeSession({ viewerLogin }));
  seed?.(client);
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

describe("PrTabs — tab card", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ pr: prA, tabs: [prA, prB] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("hovering an inactive tab with session/review/pr-checks cached shows the full card in ONE tooltip", () => {
    vi.useFakeTimers();
    const review = makeReviewState({
      decision: "approved",
      approvedBy: ["octocat"],
      reviewers: [
        {
          login: "octocat",
          state: "APPROVED",
          reviewedCommitOid: null,
          stale: false,
          submittedAt: null,
        },
      ],
    });
    renderTabs(
      [prA, prB],
      { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() },
      null,
      (client) => {
        client.setQueryData(
          sessionKey(prB),
          makeSession({
            pr: { ...makeSession().pr, additions: 412, deletions: 38, review },
            headFiles: Array.from({ length: 14 }, (_, i) => makeFile(`f${i}.ts`)),
            summary: { total: 14, reviewed: 6, remaining: 8 },
          }),
        );
        client.setQueryData(reviewKey(prB), emptyReview);
        client.setQueryData(checksKey(prB), makeChecksPayload({ review }));
      },
    );
    const tab = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;
    act(() => {
      fireEvent.mouseEnter(tab);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const tooltips = screen.getAllByRole("tooltip");
    expect(tooltips).toHaveLength(1);
    const text = tooltips[0]?.textContent ?? "";
    expect(text).toContain("Add widgets");
    expect(text).toContain("octocat");
    expect(text).toContain("+412");
    expect(text).toContain("−38");
    expect(text).toContain("14 files");
    expect(text).toContain("6 / 14 reviewed");
    expect(text).toContain("court");
  });

  it("fires no fetch on hover for session/review/pr-checks/checks — seeded or unseeded tab", () => {
    vi.useFakeTimers();
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("no network in this test"));
    const tabA = screen.getByText("purr#7").closest<HTMLElement>('[role="tab"]')!;
    const tabB = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;
    act(() => {
      fireEvent.mouseEnter(tabA);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    act(() => {
      fireEvent.mouseLeave(tabA);
    });
    act(() => {
      fireEvent.mouseEnter(tabB);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("an unseeded tab with empty activity shows 'open to load details', never 'reviewed'", () => {
    vi.useFakeTimers();
    renderTabs([prA, prB], {
      "octo/purr#7": emptyPayload(),
      "octo/widgets#3": emptyPayload({ updatedAt: "", headOid: "" }),
    });
    const tab = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;
    act(() => {
      fireEvent.mouseEnter(tab);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("open to load details");
    expect(tooltip.textContent).not.toContain("reviewed");
  });

  it("viewerLogin falls back to a non-active tab's cached session when the active tab has none", () => {
    // `octo/widgets#3` (prB) is INACTIVE, so the activation effect that
    // stamps the active tab's watermark on mount never touches its mark —
    // its dot's color is a clean read of `tabActivity`'s decision alone. A
    // `review_requested` naming a login that MATCHES the resolved
    // viewerLogin earns its own higher-priority dot color (`kindOf`) — only
    // happens if the strip actually resolved "carol" from PRB'S OWN cached
    // session (prA, the active tab, has none) rather than treating the
    // active tab's null as final.
    markSeen("octo/widgets#3", {
      seenAt: "2026-09-01T00:00:00Z",
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "aaa",
    });
    const eventAt = "2026-09-02T00:00:00Z";
    renderTabs(
      [prA, prB],
      {
        "octo/purr#7": emptyPayload(),
        "octo/widgets#3": emptyPayload({
          events: [{ type: "review_requested", at: eventAt, login: "carol" }],
          updatedAt: eventAt,
        }),
      },
      // The ACTIVE tab's own session resolves with no viewer (built offline).
      null,
      (client) => {
        client.setQueryData(sessionKey(prB), makeSession({ viewerLogin: "carol" }));
      },
    );
    expect(dotOf("widgets#3")?.className).toContain("pr-tab-dot-review-requested");
  });

  it("keyboard: focusing a tab opens its card with no delay; arrows move focus; Escape closes one layer", () => {
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const tabA = screen.getByText("purr#7").closest<HTMLElement>('[role="tab"]')!;
    const tabB = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;
    act(() => {
      tabA.focus();
    });
    expect(screen.getByRole("tooltip").textContent).toContain("octo/purr#7");
    act(() => {
      fireEvent.keyDown(tabA, { key: "ArrowRight" });
    });
    expect(document.activeElement).toBe(tabB);
    expect(screen.getByRole("tooltip").textContent).toContain("octo/widgets#3");
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("a pointer activation of the tab closes its card and activates the tab", () => {
    vi.useFakeTimers();
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const tabB = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;
    act(() => {
      fireEvent.mouseEnter(tabB);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByRole("tooltip")).toBeTruthy();
    act(() => {
      fireEvent.pointerDown(tabB, { pointerType: "mouse" });
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => {
      fireEvent.click(tabB);
    });
    expect(useUi.getState().pr).toEqual(prB);
  });

  it("warm window: an adjacent tab's card opens instantly while warm; the delay returns after the cooldown", () => {
    vi.useFakeTimers();
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const tabA = screen.getByText("purr#7").closest<HTMLElement>('[role="tab"]')!;
    const tabB = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;

    act(() => {
      fireEvent.mouseEnter(tabA);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByRole("tooltip").textContent).toContain("octo/purr#7");

    act(() => {
      fireEvent.mouseLeave(tabA);
    });
    act(() => {
      fireEvent.mouseEnter(tabB);
    });
    // No timer advance at all — the warm window opens B's card instantly.
    expect(screen.getByRole("tooltip").textContent).toContain("octo/widgets#3");

    act(() => {
      fireEvent.mouseLeave(tabB);
    });
    act(() => {
      vi.advanceTimersByTime(300);
    }); // the cooldown elapses — the delay resets to 400ms
    act(() => {
      fireEvent.mouseEnter(tabA);
    });
    act(() => {
      vi.advanceTimersByTime(399);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("tooltip").textContent).toContain("octo/purr#7");
  });

  it("a11y: aria-describedby points at the open card; only the active tab carries tabIndex=0", () => {
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const tabA = screen.getByText("purr#7").closest<HTMLElement>('[role="tab"]')!;
    const tabB = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;
    expect(tabA.getAttribute("tabindex")).toBe("0");
    expect(tabB.getAttribute("tabindex")).toBe("-1");
    act(() => {
      tabA.focus();
    });
    const tooltip = screen.getByRole("tooltip");
    expect(tabA.getAttribute("aria-describedby")).toBe(tooltip.id);
  });
});

describe("PrTabs — review fixes", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ pr: prA, tabs: [prA, prB] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("Enter on the × button doesn't bubble into the tab's own Enter/Space activation", () => {
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const closeButton = screen.getByRole("button", { name: "Close octo/widgets#3" });
    act(() => {
      fireEvent.keyDown(closeButton, { key: "Enter" });
    });
    // The bug: without a target-vs-currentTarget guard on the tab div's own
    // onKeyDown, this bubbled keydown alone activated widgets#3 (`openPr`)
    // instead of doing nothing until the button's own click — the
    // browser's actual default action for Enter on a focused button,
    // fired separately below (jsdom does not chain keydown → click itself).
    expect(useUi.getState().pr).toEqual(prA);
    expect(useUi.getState().tabs).toEqual([prA, prB]);

    act(() => {
      fireEvent.click(closeButton);
    });
    expect(useUi.getState().tabs).toEqual([prA]);
    expect(useUi.getState().pr).toEqual(prA);
  });

  it("roving tabIndex falls back to the first tab when no tab is active (the landing)", () => {
    resetUi({ pr: null, tabs: [prA, prB] });
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const tabA = screen.getByText("purr#7").closest<HTMLElement>('[role="tab"]')!;
    const tabB = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;
    expect(tabA.getAttribute("tabindex")).toBe("0");
    expect(tabB.getAttribute("tabindex")).toBe("-1");
  });

  it("the strip exposes role=tablist for its role=tab children only — not the +/Browse buttons", () => {
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const tablist = screen.getByRole("tablist", { name: "Open pull requests" });
    expect(tablist).toBeTruthy();
    expect(tablist.querySelectorAll('[role="tab"]')).toHaveLength(2);
    // A tablist with non-tab children is invalid ARIA — an assistive-tech
    // "tab 2 of 5" announcement would count the "+" and "Browse" buttons.
    expect(tablist.contains(screen.getByRole("button", { name: "Open another PR" }))).toBe(false);
    expect(tablist.contains(screen.getByRole("button", { name: "Browse" }))).toBe(false);
  });

  it("warm window recovers after a tab is CLOSED while its card is open, not just moused away", () => {
    vi.useFakeTimers();
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const tabA = screen.getByText("purr#7").closest<HTMLElement>('[role="tab"]')!;
    act(() => {
      fireEvent.mouseEnter(tabA);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByRole("tooltip")).toBeTruthy();

    // Tab A closes OUTRIGHT (its whole `Tooltip` unmounts) while its card
    // is still open — no mouseleave/blur ever fires first, exactly the
    // sequence a plain "moved the mouse away" close never exercises.
    const closeButtonA = screen.getByRole("button", { name: "Close octo/purr#7" });
    act(() => {
      fireEvent.click(closeButtonA);
    });
    expect(useUi.getState().tabs).toEqual([prB]);

    // Closing A also focuses the new roving tab (B, the "focus the
    // neighbour" fix below) — opening ITS card via the FOCUS path, which is
    // immediate by design and unrelated to `hoverDelayMs`. Blur it back to
    // a clean "nothing focused" baseline before checking the WARM-WINDOW
    // recovery this test is actually about.
    const tabB = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;
    act(() => {
      fireEvent.blur(tabB);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    act(() => {
      fireEvent.mouseEnter(tabB);
    });
    // No timer advanced at all — if the warm window never recovered (the
    // bug: `openCards` never emptied, `hoverDelayMs` stuck at 0 forever),
    // B's card would already be open here.
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("focuses the new roving tab after closing one via ×, instead of losing focus to body", () => {
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const closeButtonA = screen.getByRole("button", { name: "Close octo/purr#7" });
    act(() => {
      fireEvent.click(closeButtonA);
    });
    const tabB = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;
    expect(document.activeElement).toBe(tabB);
  });

  it("a real POINTER click on × does not pop the neighbour's card open", () => {
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const closeButtonA = screen.getByRole("button", { name: "Close octo/purr#7" });
    // A real mouse-generated click reports `detail >= 1` (jsdom, like every
    // real browser, defaults a programmatic/synthetic click's `detail` to
    // 0 — see the keyboard-close test below, which relies on exactly that
    // default). Without the `event.detail === 0` guard, THIS click still
    // refocused the neighbour (B) — opening its card via the focus path
    // (immediate, no delay) and leaving it parked open until the pointer
    // happened to cross that tab.
    act(() => {
      fireEvent.click(closeButtonA, { detail: 1 });
    });
    expect(useUi.getState().tabs).toEqual([prB]);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(document.activeElement).not.toBe(
      screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]'),
    );
  });

  it("a keyboard Enter on × still focuses the neighbour", () => {
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    const closeButtonA = screen.getByRole("button", { name: "Close octo/purr#7" });
    act(() => {
      fireEvent.keyDown(closeButtonA, { key: "Enter" });
      // The browser's own default action for Enter on a focused button —
      // jsdom does not chain keydown → click itself, and reports `detail:
      // 0` for it, same as any programmatic click (confirmed empirically:
      // jsdom's default for BOTH `.click()` and `new MouseEvent("click")`
      // is `detail: 0`, matching real browsers' own convention for a
      // non-mouse-generated click).
      fireEvent.click(closeButtonA, { detail: 0 });
    });
    const tabB = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;
    expect(document.activeElement).toBe(tabB);
  });

  it("a truncated branch name exposes its full text to AT, with no native title stacking a second tooltip", () => {
    vi.useFakeTimers();
    renderTabs(
      [prA, prB],
      { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() },
      null,
      (client) => {
        client.setQueryData(
          sessionKey(prB),
          makeSession({
            pr: {
              ...makeSession().pr,
              headRefName: "feat/a-very-long-branch-name-indeed-and-then-some",
              baseRefName: "main",
            },
          }),
        );
      },
    );
    const tab = screen.getByText("widgets#3").closest<HTMLElement>('[role="tab"]')!;
    act(() => {
      fireEvent.mouseEnter(tab);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const tooltip = screen.getByRole("tooltip");
    // No native `title` anywhere in the card — that's the browser's OWN
    // tooltip, which used to stack on top of this one the moment the
    // pointer rested over the branch span.
    expect(tooltip.querySelector("[title]")).toBeNull();
    const hidden = tooltip.querySelector(".visually-hidden");
    expect(hidden?.textContent).toContain("feat/a-very-long-branch-name-indeed-and-then-some");
    expect(hidden?.textContent).toContain("main");
  });
});
