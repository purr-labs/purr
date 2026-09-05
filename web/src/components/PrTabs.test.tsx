import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type {
  PrActivityPayload,
  PrIdentitiesPayload,
  PrIdentity,
  PrRefPayload,
} from "@purr/api-types";

import {
  emptyReview,
  makeChecksPayload,
  makeFile,
  makeReviewState,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import {
  activityKey,
  checksKey,
  connectivityKey,
  identityQueryKey,
  identityRequestParam,
  MAX_IDENTITY_KEYS_PER_REQUEST,
  resetTabIdentityAttempts,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { AUTOSCROLL_INTERVAL_MS } from "../lib/tabReorder.ts";
import { readSession, setUiStateTransport } from "../lib/uiState.ts";
import { closeTab, markSeen, openTabBackground, prTabKey, useUi } from "../store.ts";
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
  /** Leave the identity query UNSEEDED, so `useTabIdentities` really fetches —
   * only the identity tests want that. Everything else gets a pre-settled
   * empty answer, exactly like a strip whose boot batch has already landed:
   * these suites are about the dot and the card, not about that one request. */
  { seedIdentityQuery = true } = {},
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(activityKey(tabs), activity);
  if (seedIdentityQuery) {
    client.setQueryData(identityQueryKey(identityRequestParam(tabs.map(prTabKey))), {
      identities: {},
      remote: { status: "ok" },
    } satisfies PrIdentitiesPayload);
  }
  const active = useUi.getState().pr;
  if (active) client.setQueryData(sessionKey(active), makeSession({ viewerLogin }));
  seed?.(client);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { ...render(<PrTabs />, { wrapper }), client };
};

/** A full identity snapshot for the tab-identity suites below. */
const identity = (title: string, overrides: Partial<PrIdentity> = {}): PrIdentity => ({
  title,
  author: "alice",
  state: "OPEN",
  isDraft: false,
  headRefName: "feat/x",
  baseRefName: "main",
  asOf: "2026-09-02T12:00:00Z",
  ...overrides,
});

/** Every `/api/prs/identity` request URL a render made. */
const identityRequests = (fetchMock: ReturnType<typeof vi.fn>): string[] =>
  fetchMock.mock.calls
    .map((call) => String(call[0]))
    .filter((url) => url.startsWith("/api/prs/identity"));

/** The tab element whose REF span reads `ref` — the label is two spans now, so
 * text alone no longer names one node. */
const tabOf = (ref: string): HTMLElement =>
  screen.getByText(ref, { selector: ".pr-tab-ref" }).closest<HTMLElement>('[role="tab"]')!;

/** The fixture session, re-titled — for the "which source won the label" cases. */
const titled = (title: string) => makeSession({ pr: { ...makeSession().pr, title } });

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
            summary: {
              total: 14,
              reviewed: 6,
              remaining: 8,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
            },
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

  // Replaces the old "shows 'open to load details'" case: that string is gone
  // from the app outright (tab-identity design §7). A tab purr knows nothing
  // about is T0 — the ref, terse and honest, and NOT a sentence apologising
  // for it.
  it("a tab with no snapshot, no session and no live activity shows the ref alone", () => {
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
    expect(tooltip.textContent).toBe("octo/widgets#3");
    expect(tooltip.textContent).not.toContain("open to load");
    expect(tooltip.textContent).not.toContain("reviewed");
  });

  it("hovering a tab with only a SNAPSHOT shows its title, author and `updated …` — never 'open to load'", () => {
    vi.useFakeTimers();
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      identities: {
        "octo/widgets#3": identity("Rework the gadget rail", {
          updatedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
          asOf: new Date(Date.now() - 60_000).toISOString(),
        }),
      },
    });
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
    const text = screen.getByRole("tooltip").textContent ?? "";
    expect(text).toContain("Rework the gadget rail");
    expect(text).toContain("alice");
    expect(text).toContain("updated 2h ago");
    expect(text).not.toContain("open to load");
    expect(text).not.toContain("reviewed");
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

/* ============================================================ tab identity
 *
 * The strip's ONE identity spend (design §5, tests 32/33/36): a single batched
 * `GET /api/prs/identity` per page session for the tabs nothing knows about
 * yet, one more attempt when GitHub comes back, and never a PR-scoped request
 * for an inactive tab.
 */
describe("PrTabs — the batched identity call", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ pr: prA, tabs: [prA, prB] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setUiStateTransport(null);
  });

  it("asks ONCE for both tabs, upserts both answers, persists them in ONE patch, and never re-asks", async () => {
    const patches: Record<string, unknown>[] = [];
    setUiStateTransport((path, body) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- the store's own JSON patch
      patches.push({ path, ...(JSON.parse(body) as Record<string, unknown>) });
      return Promise.resolve(new Response("{}"));
    });
    const answer: PrIdentitiesPayload = {
      identities: {
        // Stamped NOW, as the server stamps its own answer — the ACTIVE tab
        // also has a cached session here, and the newest source wins.
        "octo/purr#7": identity("Add widgets to the settings modal", {
          asOf: new Date().toISOString(),
        }),
        "octo/widgets#3": identity("Rework the gadget rail", {
          asOf: new Date().toISOString(),
        }),
      },
      remote: { status: "ok" },
    };
    const fetchMock = vi.fn((url: string) =>
      url.startsWith("/api/prs/identity")
        ? Promise.resolve(new Response(JSON.stringify(answer)))
        : Promise.reject(new Error(`unexpected fetch: ${url}`)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = renderTabs(
      [prA, prB],
      { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() },
      null,
      // Re-date the active tab's cached session a minute into the past, so
      // "the batch answered AFTER this session was cached" is a fact of the
      // fixture rather than a millisecond race between two `Date.now()`s.
      (client) =>
        client.setQueryData(sessionKey(prA), makeSession(), { updatedAt: Date.now() - 60_000 }),
      { seedIdentityQuery: false },
    );

    await waitFor(() => {
      expect(useUi.getState().identities["octo/widgets#3"]?.title).toBe("Rework the gadget rail");
    });
    expect(identityRequests(fetchMock)).toEqual([
      `/api/prs/identity?prs=${encodeURIComponent("octo/purr#7,octo/widgets#3")}`,
    ]);
    // The batch's answer is newer than the (re-dated) cached session, so it
    // wins for the active tab too — newest wins, per field.
    expect(useUi.getState().identities["octo/purr#7"]?.title).toBe(
      "Add widgets to the settings modal",
    );

    // ONE session patch carries BOTH snapshots — the whole point of keeping
    // them in the session bucket beside `tabs`.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    const sessionPatches = patches.filter((patch) => patch.path === "/api/ui-state/session");
    expect(sessionPatches).toHaveLength(1);
    expect(sessionPatches[0]?.tabIdentities).toMatchObject({
      "octo/purr#7": { title: "Add widgets to the settings modal" },
      "octo/widgets#3": { title: "Rework the gadget rail" },
    });

    // A rerender must not re-ask: `attempted` is a page-session fact.
    rerender(<PrTabs />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(identityRequests(fetchMock)).toHaveLength(1);
  });

  it("a tab that joins later is asked for ON ITS OWN, never the whole strip again", async () => {
    const fetchMock = vi.fn((url: string) =>
      url.startsWith("/api/prs/identity")
        ? Promise.resolve(
            new Response(JSON.stringify({ identities: {}, remote: { status: "ok" } })),
          )
        : Promise.reject(new Error(`unexpected fetch: ${url}`)),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload() }, null, undefined, {
      seedIdentityQuery: false,
    });
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(1));

    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 9 };
    await act(async () => {
      openTabBackground(prC);
      await Promise.resolve();
    });
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(2));
    expect(identityRequests(fetchMock)[1]).toBe(
      `/api/prs/identity?prs=${encodeURIComponent("octo/gadgets#9")}`,
    );
  });

  it("a failed call is not retried on rerender; reconnecting re-asks the UNANSWERED tabs only", async () => {
    // Two separate attempts with two different outcomes, which is the only way
    // "answered" and "unanswered" can differ (the outcome is per CALL): tab A
    // is answered `ok`, then tab B joins and its own call fails. The one
    // reconnect retry must name B and nothing else.
    const answers = new Map<string, string>([
      [
        "octo/purr#7",
        JSON.stringify({
          // Stamped NOW, as the server stamps its own answer: the active tab
          // also has a cached session, and the newest source wins.
          identities: {
            "octo/purr#7": identity("Answered fine", { asOf: new Date().toISOString() }),
          },
          remote: { status: "ok" },
        }),
      ],
    ]);
    const fetchMock = vi.fn((url: string) => {
      if (!url.startsWith("/api/prs/identity")) {
        return Promise.reject(new Error(`unexpected fetch: ${url}`));
      }
      const asked = decodeURIComponent(url.split("prs=")[1] ?? "");
      const answer = answers.get(asked);
      return answer === undefined
        ? Promise.reject(new Error("offline"))
        : Promise.resolve(new Response(answer));
    });
    vi.stubGlobal("fetch", fetchMock);

    resetUi({ pr: prA, tabs: [prA] });
    // The retry is gated by a backoff (30s for a first failure), so a test that
    // exercises it drives that clock rather than waiting on the real one.
    let clock = Date.parse("2026-09-03T12:00:00Z");
    resetTabIdentityAttempts(() => clock);
    const { client, rerender } = renderTabs(
      [prA],
      { "octo/purr#7": emptyPayload() },
      null,
      // Re-date the active tab's cached session into the past, so "the batch
      // answered AFTER this session was cached" is a fact of the fixture and not
      // a race between two `Date.now()`s a millisecond apart.
      (seeded) =>
        seeded.setQueryData(sessionKey(prA), makeSession(), { updatedAt: Date.now() - 60_000 }),
      { seedIdentityQuery: false },
    );
    await waitFor(() =>
      expect(useUi.getState().identities["octo/purr#7"]?.title).toBe("Answered fine"),
    );

    // Tab B joins; its own call fails.
    await act(async () => {
      openTabBackground(prB);
      await Promise.resolve();
    });
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(2));
    expect(identityRequests(fetchMock)[1]).toBe(
      `/api/prs/identity?prs=${encodeURIComponent("octo/widgets#3")}`,
    );
    // Wait for the FAILURE to settle, not a fixed delay: the reconnect rule
    // re-arms the tabs whose attempt has failed, and an attempt still in flight
    // has not failed yet (a fixed sleep made this flake under load).
    await waitFor(() =>
      expect(client.getQueryState(identityQueryKey("octo/widgets#3"))?.status).toBe("error"),
    );

    // A rerender is not a retry.
    rerender(<PrTabs />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(identityRequests(fetchMock)).toHaveLength(2);

    // GitHub comes back: the offline→online EDGE is what re-arms the attempt,
    // so the offline render has to COMMIT (its effect is what records "we were
    // offline") before the online one — hence a real macrotask between them,
    // not a microtask that React can batch away.
    clock += 31_000; // past the first backoff step
    for (const online of [false, true]) {
      await act(async () => {
        client.setQueryData(connectivityKey, {
          online,
          since: "2026-09-02T11:00:00Z",
          outboxCount: 0,
          lastSync: null,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(3));
    expect(identityRequests(fetchMock)[2]).toBe(
      `/api/prs/identity?prs=${encodeURIComponent("octo/widgets#3")}`,
    );
  });

  it("closeTab drops the snapshot, and the next persisted patch no longer carries it", async () => {
    const patches: Record<string, unknown>[] = [];
    setUiStateTransport((path, body) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- the store's own JSON patch
      patches.push({ path, ...(JSON.parse(body) as Record<string, unknown>) });
      return Promise.resolve(new Response("{}"));
    });
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      identities: {
        "octo/purr#7": identity("Add widgets"),
        "octo/widgets#3": identity("Rework the gadget rail"),
      },
    });
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload() });

    await act(async () => {
      closeTab(prB);
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    // The closed tab's snapshot is gone from the store and from the patch. The
    // SURVIVING tab's is whatever the newest source says (its cached session
    // wrote its own snapshot on mount) — the key's presence is the point here,
    // not which source last confirmed it.
    expect(Object.keys(useUi.getState().identities)).toEqual(["octo/purr#7"]);
    const last = patches.filter((patch) => patch.path === "/api/ui-state/session").at(-1);
    expect(Object.keys(last?.tabIdentities ?? {})).toEqual(["octo/purr#7"]);
    expect(last?.tabs).toEqual([prA]);
  });
});

/* ================================================== the label and its sources
 *
 * Design §6: two spans — the mono `repo#N` that never changes width, then the
 * title — and an `aria-label` that names the ref FIRST so the announced name is
 * stable across the title arriving.
 */
describe("PrTabs — the tab label", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ pr: prA, tabs: [prA, prB] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setUiStateTransport(null);
  });

  it("renders the ref and the title as their own spans, and names both in the aria-label", () => {
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      identities: { "octo/widgets#3": identity("Rework the gadget rail") },
    });
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });

    const tab = tabOf("widgets#3");
    expect(tab.querySelector(".pr-tab-ref")?.textContent).toBe("widgets#3");
    expect(tab.querySelector(".pr-tab-title")?.textContent).toBe("Rework the gadget rail");
    expect(tab.getAttribute("aria-label")).toBe("octo/widgets#3 — Rework the gadget rail");
  });

  it("falls back to the ref alone — no empty title span — for a tab with no identity", () => {
    renderTabs([prA, prB], {
      "octo/purr#7": emptyPayload(),
      "octo/widgets#3": emptyPayload({ updatedAt: "", headOid: "" }),
    });
    const tab = tabOf("widgets#3");
    expect(tab.querySelector(".pr-tab-title")).toBeNull();
    expect(tab.querySelector(".pr-tab-label")?.textContent).toBe("widgets#3");
    expect(tab.getAttribute("aria-label")).toBe("octo/widgets#3");
  });

  it("keeps the unseen-activity suffix after the title", () => {
    markSeen("octo/widgets#3", {
      seenAt: new Date().toISOString(),
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "aaa",
    });
    const future = new Date(Date.now() + 60_000).toISOString();
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      identities: { "octo/widgets#3": identity("Rework the gadget rail") },
    });
    markSeen("octo/widgets#3", {
      seenAt: new Date().toISOString(),
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: "aaa",
    });
    renderTabs([prA, prB], {
      "octo/purr#7": emptyPayload(),
      "octo/widgets#3": emptyPayload({
        events: [{ type: "commits", at: future, from: "aaa", to: "bbb" }],
        headOid: "bbb",
      }),
    });
    expect(tabOf("widgets#3").getAttribute("aria-label")).toBe(
      "octo/widgets#3 — Rework the gadget rail · 1 new",
    );
  });

  it("a cached session writes the snapshot, and a refreshed one with a new title moves the label", async () => {
    const patches: Record<string, unknown>[] = [];
    setUiStateTransport((path, body) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- the store's own JSON patch
      patches.push({ path, ...(JSON.parse(body) as Record<string, unknown>) });
      return Promise.resolve(new Response("{}"));
    });
    const { client } = renderTabs(
      [prA, prB],
      { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() },
      null,
      (seedClient) => seedClient.setQueryData(sessionKey(prA), titled("Title X")),
    );

    await waitFor(() => expect(useUi.getState().identities["octo/purr#7"]?.title).toBe("Title X"));
    const at = client.getQueryState(sessionKey(prA))?.dataUpdatedAt ?? 0;
    expect(useUi.getState().identities["octo/purr#7"]?.asOf).toBe(new Date(at).toISOString());
    expect(tabOf("purr#7").querySelector(".pr-tab-title")?.textContent).toBe("Title X");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    const before = patches.filter((patch) => patch.path === "/api/ui-state/session").length;

    // A refresh: same PR, new title, a newer `dataUpdatedAt`.
    await act(async () => {
      client.setQueryData(sessionKey(prA), titled("Title Y"), { updatedAt: at + 60_000 });
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(useUi.getState().identities["octo/purr#7"]?.title).toBe("Title Y");
    expect(tabOf("purr#7").querySelector(".pr-tab-title")?.textContent).toBe("Title Y");
    const after = patches.filter((patch) => patch.path === "/api/ui-state/session");
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)?.tabIdentities).toMatchObject({ "octo/purr#7": { title: "Title Y" } });
  });

  it("a tracked poll's title/state win, and an identical next poll persists NOTHING", async () => {
    const patches: Record<string, unknown>[] = [];
    setUiStateTransport((path, body) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- the store's own JSON patch
      patches.push({ path, ...(JSON.parse(body) as Record<string, unknown>) });
      return Promise.resolve(new Response("{}"));
    });
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      identities: {
        "octo/widgets#3": identity("The old title", {
          state: "OPEN",
          asOf: new Date(Date.now() - 60 * 60_000).toISOString(),
        }),
      },
    });
    const polled = {
      "octo/purr#7": emptyPayload(),
      "octo/widgets#3": emptyPayload({ title: "Renamed upstream", prState: "MERGED" as const }),
    };
    const { client } = renderTabs([prA, prB], polled);

    await waitFor(() =>
      expect(useUi.getState().identities["octo/widgets#3"]?.title).toBe("Renamed upstream"),
    );
    expect(useUi.getState().identities["octo/widgets#3"]?.state).toBe("MERGED");
    expect(tabOf("widgets#3").querySelector(".pr-tab-title")?.textContent).toBe("Renamed upstream");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    const persisted = patches.filter((patch) => patch.path === "/api/ui-state/session").length;
    expect(persisted).toBeGreaterThan(0);

    // The next poll reports the SAME facts at a new fetch time — the every-30s
    // PUT trap. Nothing may be written for it.
    await act(async () => {
      client.setQueryData(activityKey([prA, prB]), { ...polled }, { updatedAt: Date.now() + 1000 });
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(patches.filter((patch) => patch.path === "/api/ui-state/session")).toHaveLength(
      persisted,
    );
  });
});

/* ================================= review round: bounds, chunking, precedence */

describe("PrTabs — the identity call's bounds", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ pr: prA, tabs: [prA, prB] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setUiStateTransport(null);
  });

  /** A fetch mock that answers every identity request with `identities` for the
   * keys it named, so a chunked strip can be checked key by key. */
  const answeringFetch = (remote: { status: string } = { status: "ok" }) =>
    vi.fn((url: string) => {
      if (!url.startsWith("/api/prs/identity")) {
        return Promise.reject(new Error(`unexpected fetch: ${url}`));
      }
      const asked = decodeURIComponent(url.split("prs=")[1] ?? "")
        .split(",")
        .filter(Boolean);
      const identities = Object.fromEntries(
        asked.map((key) => [key, identity(`Title for ${key}`, { asOf: new Date().toISOString() })]),
      );
      return Promise.resolve(new Response(JSON.stringify({ identities, remote })));
    });

  it("retries once per FAILURE, gated by a backoff — not once per page session, and not once per flap", async () => {
    // The narrowed version of the user's original complaint: two consecutive
    // non-`ok` answers used to leave a tab showing a bare `purr#7` for the rest
    // of the page session, even after GitHub came back. Each failure now earns
    // its own retry; the backoff is what keeps a flapping link from storming.
    let clock = Date.parse("2026-09-03T12:00:00Z");
    resetUi({ pr: prA, tabs: [prA] });
    resetTabIdentityAttempts(() => clock);

    let answerOk = false;
    const fetchMock = vi.fn((url: string) => {
      if (!url.startsWith("/api/prs/identity")) {
        return Promise.reject(new Error(`unexpected fetch: ${url}`));
      }
      return answerOk
        ? Promise.resolve(
            new Response(
              JSON.stringify({
                identities: {
                  "octo/purr#7": identity("Answered at last", {
                    asOf: new Date().toISOString(),
                  }),
                },
                remote: { status: "ok" },
              }),
            ),
          )
        : Promise.resolve(
            new Response(JSON.stringify({ identities: {}, remote: { status: "offline" } })),
          );
    });
    vi.stubGlobal("fetch", fetchMock);
    const { client } = renderTabs(
      [prA],
      { "octo/purr#7": emptyPayload() },
      null,
      (seeded) =>
        seeded.setQueryData(sessionKey(prA), makeSession(), { updatedAt: Date.now() - 60_000 }),
      { seedIdentityQuery: false },
    );
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(1));

    /** One offline→online transition, committed. */
    const flap = async (): Promise<void> => {
      for (const online of [false, true]) {
        await act(async () => {
          client.setQueryData(connectivityKey, {
            online,
            since: new Date(clock).toISOString(),
            outboxCount: 0,
            lastSync: null,
          });
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      }
    };

    // Inside the backoff window: an edge changes nothing.
    await flap();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(identityRequests(fetchMock)).toHaveLength(1);

    // Past the first backoff step (30s): the second attempt goes out, and fails.
    clock += 31_000;
    await flap();
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(2));

    // A second failure backs off further (2m), so 31s is no longer enough…
    clock += 31_000;
    await flap();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(identityRequests(fetchMock)).toHaveLength(2);

    // …but past THAT window a third attempt goes out, and this time GitHub is up.
    answerOk = true;
    clock += 121_000;
    await flap();
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(3));
    await waitFor(() =>
      expect(useUi.getState().identities["octo/purr#7"]?.title).toBe("Answered at last"),
    );

    // Nothing is left to re-ask, so the next edge costs nothing at all — the
    // retry is per FAILURE, not per edge.
    clock += 1_000;
    await flap();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(identityRequests(fetchMock)).toHaveLength(3);

    // And the success RESET the ladder: a brand-new failure (a second tab
    // joining while GitHub goes down again) is a FIRST failure, so 31s is enough
    // for its retry. Without the reset it would have inherited the 2-minute step
    // from the outage that is already over.
    answerOk = false;
    await act(async () => {
      openTabBackground(prB);
      await Promise.resolve();
    });
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(4));
    await waitFor(() =>
      expect(client.getQueryState(identityQueryKey("octo/widgets#3"))?.status).toBe("success"),
    );
    clock += 31_000;
    await flap();
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(5));
  });

  it("retries a tab whose answer was a saved-title FALLBACK, not only a tab with nothing", async () => {
    // An offline answer can still carry a title from the state file. The tab
    // then HAS an identity — and is exactly the one worth re-asking, because
    // that identity has no author, no state and no branches.
    const offlineOnce = vi.fn((url: string) => {
      if (!url.startsWith("/api/prs/identity")) {
        return Promise.reject(new Error(`unexpected fetch: ${url}`));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            identities: {
              "octo/widgets#3": { title: "From the state file", asOf: new Date().toISOString() },
            },
            remote: { status: "offline" },
          }),
        ),
      );
    });
    vi.stubGlobal("fetch", offlineOnce);
    let clock = Date.parse("2026-09-03T12:00:00Z");
    resetTabIdentityAttempts(() => clock);
    const { client } = renderTabs([prA, prB], { "octo/purr#7": emptyPayload() }, null, undefined, {
      seedIdentityQuery: false,
    });
    await waitFor(() =>
      expect(useUi.getState().identities["octo/widgets#3"]?.title).toBe("From the state file"),
    );
    expect(identityRequests(offlineOnce)).toHaveLength(1);

    clock += 31_000; // past the first backoff step
    for (const online of [false, true]) {
      await act(async () => {
        client.setQueryData(connectivityKey, {
          online,
          since: "2026-09-02T11:00:00Z",
          outboxCount: 0,
          lastSync: null,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    await waitFor(() => expect(identityRequests(offlineOnce)).toHaveLength(2));
  });

  it("chunks a strip larger than the route's cap, so no tab is silently skipped", async () => {
    const many = Array.from({ length: 70 }, (_, index) => ({
      owner: "octo",
      repo: "purr",
      number: index + 1,
    }));
    resetUi({ pr: many[0], tabs: many });
    const fetchMock = answeringFetch();
    vi.stubGlobal("fetch", fetchMock);
    renderTabs(many, {}, null, undefined, { seedIdentityQuery: false });

    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(2));
    const asked = identityRequests(fetchMock).map(
      (url) => decodeURIComponent(url.split("prs=")[1] ?? "").split(",").length,
    );
    expect(asked).toEqual([MAX_IDENTITY_KEYS_PER_REQUEST, 70 - MAX_IDENTITY_KEYS_PER_REQUEST]);
    // Every tab answered — the point of chunking rather than letting the route
    // drop the overflow while the client marks it done.
    await waitFor(() => expect(Object.keys(useUi.getState().identities)).toHaveLength(70));
    expect(useUi.getState().identities["octo/purr#70"]?.title).toBe("Title for octo/purr#70");
  });

  it("a STALE batch answer landing after a fresher session-derived identity cannot regress the label", async () => {
    // Newest-wins, end to end: the boot batch is in flight while the active
    // tab's session lands. The batch's `asOf` is older, so its title must lose.
    const stale = vi.fn((url: string) =>
      url.startsWith("/api/prs/identity")
        ? Promise.resolve(
            new Response(
              JSON.stringify({
                identities: {
                  "octo/purr#7": identity("STALE from the batch", {
                    asOf: new Date(Date.now() - 60 * 60_000).toISOString(),
                  }),
                },
                remote: { status: "ok" },
              }),
            ),
          )
        : Promise.reject(new Error(`unexpected fetch: ${url}`)),
    );
    vi.stubGlobal("fetch", stale);
    renderTabs(
      [prA, prB],
      { "octo/purr#7": emptyPayload() },
      null,
      (client) => client.setQueryData(sessionKey(prA), titled("FRESH from the session")),
      { seedIdentityQuery: false },
    );
    await waitFor(() => expect(identityRequests(stale)).toHaveLength(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(useUi.getState().identities["octo/purr#7"]?.title).toBe("FRESH from the session");
    expect(tabOf("purr#7").querySelector(".pr-tab-title")?.textContent).toBe(
      "FRESH from the session",
    );
  });

  it("the label reads the SNAPSHOT, never the cached session directly", async () => {
    // The design's no-swap rule: a session landing must not move the label
    // unless the title actually changed upstream. Pinned by making the two
    // disagree — a cached session titled one thing, a NEWER snapshot titled
    // another. A label that read the session would show the wrong one.
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      identities: {
        "octo/purr#7": identity("SNAPSHOT wins", { asOf: new Date().toISOString() }),
      },
    });
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload() }, null, (client) =>
      client.setQueryData(sessionKey(prA), titled("SESSION loses"), {
        updatedAt: Date.now() - 60 * 60_000,
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(tabOf("purr#7").querySelector(".pr-tab-title")?.textContent).toBe("SNAPSHOT wins");
    expect(tabOf("purr#7").getAttribute("aria-label")).toBe("octo/purr#7 — SNAPSHOT wins");
  });
});

/* ------------------------- reordering the strip: drag, and ⌥⇧←/→ ------------------------- */

/**
 * Lays the rendered tabs out at known coordinates. jsdom measures every
 * element as a zero rect, and the drop target is pure geometry
 * (`lib/tabReorder.ts`), so without this every `clientX` resolves to the same
 * tab. 100px tabs with a 2px gap, from x=8 — the strip's real shape.
 */
const layOutTabs = (): void => {
  const tabs = [...document.querySelectorAll<HTMLElement>('[role="tab"]')];
  for (const [index, tab] of tabs.entries()) {
    const left = 8 + index * 102;
    tab.getBoundingClientRect = () => new DOMRect(left, 0, 100, 28);
  }
};

/** The horizontal centre of the tab at `index`, in `layOutTabs`'s layout. */
const centerOf = (index: number): number => 8 + index * 102 + 50;

/** One pointer event on `window`, where the drag's own listeners live. */
const pointer = (type: string, clientX: number, pointerId = 1): void => {
  fireEvent(window, new PointerEvent(type, { pointerId, clientX, bubbles: true }));
};

/**
 * Turns the rendered strip into one that OVERFLOWS: `visible` px of viewport
 * showing `content` px of tabs, with a `scrollLeft` that clamps exactly as the
 * DOM's own does (which is why `scrollBy` reads the value back instead of
 * trusting the delta it asked for). jsdom lays nothing out, so every one of
 * these has to be stated for autoscroll to have anything to react to.
 *
 * Returns the nav, plus how many `setInterval(_, AUTOSCROLL_INTERVAL_MS)` calls
 * have happened — the strip's autoscroll timer is not the only interval a
 * render starts (react-query has its own), so counting ours means matching on
 * that delay.
 */
const overflowingStrip = (
  container: HTMLElement,
  { visible = 220, content = 314 } = {},
): { nav: HTMLElement; maxScroll: number; writes: number[] } => {
  const nav = container.querySelector<HTMLElement>(".pr-tabs")!;
  nav.getBoundingClientRect = () => new DOMRect(0, 0, visible, 34);
  Object.defineProperty(nav, "scrollWidth", { value: content, configurable: true });
  Object.defineProperty(nav, "clientWidth", { value: visible, configurable: true });
  let scrollLeft = 0;
  // Every attempted write, clamped or not — a timer left ticking against the
  // end keeps writing, which is the only way to see it from outside.
  const writes: number[] = [];
  Object.defineProperty(nav, "scrollLeft", {
    configurable: true,
    get: () => scrollLeft,
    set: (value: number) => {
      writes.push(value);
      scrollLeft = Math.max(0, Math.min(value, content - visible));
    },
  });
  return { nav, maxScroll: content - visible, writes };
};

/** The strip's OWN autoscroll intervals, told apart from every other timer a
 * render starts by their `AUTOSCROLL_INTERVAL_MS` delay. */
const autoscrollIntervals = (spy: { mock: { calls: unknown[][] } }): number =>
  spy.mock.calls.filter((call) => call[1] === AUTOSCROLL_INTERVAL_MS).length;

/** How many times `spy` saw an add/remove for one event `type` — the two
 * counts have to match for every type a gesture ever registers. */
const listenerCalls = (spy: { mock: { calls: unknown[][] } }, type: string): number =>
  spy.mock.calls.filter((call) => call[0] === type).length;

/** The strip's tab refs, in DOM order. */
const stripOrder = (): string[] =>
  [...document.querySelectorAll<HTMLElement>(".pr-tab-ref")].map((span) => span.textContent ?? "");

const liveRegion = (): HTMLElement =>
  document.querySelector<HTMLElement>(".pr-tabs [role='status']")!;

const announcement = (): string => liveRegion().textContent ?? "";

describe("PrTabs — pointer drag to reorder", () => {
  beforeEach(() => {
    localStorage.clear();
    // prA is ACTIVE and prB is not, so a drag or click that spuriously
    // ACTIVATES prB shows up in `pr` instead of being a silent no-op.
    resetUi({ pr: prA, tabs: [prA, prB], stash: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("a drag past the threshold reorders the strip and does NOT activate the dragged tab", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    const tabB = tabOf("widgets#3");

    fireEvent.pointerDown(tabB, { pointerId: 1, clientX: centerOf(1), button: 0 });
    // Past the threshold, but still over prB itself: nothing proposed yet.
    pointer("pointermove", centerOf(1) - 10);
    expect(document.querySelector(".pr-tab.drop-before")).toBeNull();
    expect(document.querySelector(".pr-tab.drop-after")).toBeNull();
    // Now over prA — a leftward move, so the line goes on prA's LEFT edge.
    pointer("pointermove", centerOf(0));
    expect(tabOf("purr#7").className).toContain("drop-before");
    expect(tabB.className).toContain("dragging");

    pointer("pointerup", centerOf(0));

    expect(stripOrder()).toEqual(["widgets#3", "purr#7"]);
    expect(useUi.getState().tabs.map(prTabKey)).toEqual(["octo/widgets#3", "octo/purr#7"]);
    // The click the browser synthesises next must not ALSO switch PRs.
    fireEvent.click(tabOf("widgets#3"));
    expect(useUi.getState().pr).toEqual(prA);
    // And the indicator/lift are gone the moment the gesture ends.
    expect(document.querySelector(".pr-tab.dragging")).toBeNull();
    expect(document.querySelector(".pr-tab.drop-before")).toBeNull();
  });

  it("drags rightwards too, with the indicator on the target's RIGHT edge", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    pointer("pointermove", centerOf(1));
    expect(tabOf("widgets#3").className).toContain("drop-after");
    pointer("pointerup", centerOf(1));
    expect(stripOrder()).toEqual(["widgets#3", "purr#7"]);
  });

  it("announces the new position, politely, from a drop", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    expect(announcement()).toBe("");
    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 1, clientX: centerOf(1), button: 0 });
    pointer("pointermove", centerOf(0));
    pointer("pointerup", centerOf(0));
    expect(announcement()).toBe("octo/widgets#3 moved to position 1 of 2");
    expect(liveRegion().getAttribute("aria-live")).toBe("polite");
  });

  it("a SUB-threshold press still activates the tab and reorders nothing", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    const tabB = tabOf("widgets#3");

    fireEvent.pointerDown(tabB, { pointerId: 1, clientX: centerOf(1), button: 0 });
    // 2px of incidental travel — a click, not a drag.
    pointer("pointermove", centerOf(1) + 2);
    pointer("pointerup", centerOf(1) + 2);
    fireEvent.click(tabB);

    expect(useUi.getState().tabs.map(prTabKey)).toEqual(["octo/purr#7", "octo/widgets#3"]);
    expect(useUi.getState().pr).toEqual(prB);
    expect(announcement()).toBe("");
  });

  it("a drop back on the source tab reorders nothing and announces nothing", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 1, clientX: centerOf(1), button: 0 });
    pointer("pointermove", centerOf(0)); // over prA
    pointer("pointermove", centerOf(1)); // …and back
    pointer("pointerup", centerOf(1));
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);
    expect(announcement()).toBe("");
  });

  it("Escape mid-drag restores the order — the drop that follows moves nothing", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 1, clientX: centerOf(1), button: 0 });
    pointer("pointermove", centerOf(0));
    expect(tabOf("purr#7").className).toContain("drop-before");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".pr-tab.drop-before")).toBeNull();
    expect(document.querySelector(".pr-tab.dragging")).toBeNull();

    pointer("pointerup", centerOf(0));
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);
    expect(announcement()).toBe("");
    // Nor does the cancelled gesture's synthesised click activate the tab.
    fireEvent.click(tabOf("widgets#3"));
    expect(useUi.getState().pr).toEqual(prA);
  });

  it("pointercancel — a touch the browser reclaims — restores the order too", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 1, clientX: centerOf(1), button: 0 });
    pointer("pointermove", centerOf(0));
    pointer("pointercancel", centerOf(0));
    pointer("pointerup", centerOf(0));
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);
  });

  it("ignores a second pointer mid-gesture (a second finger)", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 1, clientX: centerOf(1), button: 0 });
    pointer("pointermove", centerOf(0), 2);
    expect(document.querySelector(".pr-tab.dragging")).toBeNull();
    pointer("pointerup", centerOf(0), 2);
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);
    // …and the real pointer's own gesture still completes.
    pointer("pointermove", centerOf(0), 1);
    pointer("pointerup", centerOf(0), 1);
    expect(stripOrder()).toEqual(["widgets#3", "purr#7"]);
  });

  it("a pointerdown on the × starts no drag, and the × still closes its tab", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    const closeB = tabOf("widgets#3").querySelector<HTMLElement>(".pr-tab-close")!;

    fireEvent.pointerDown(closeB, { pointerId: 1, clientX: centerOf(1), button: 0 });
    pointer("pointermove", centerOf(0));
    expect(document.querySelector(".pr-tab.dragging")).toBeNull();
    pointer("pointerup", centerOf(0));
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);

    fireEvent.click(closeB);
    expect(useUi.getState().tabs.map(prTabKey)).toEqual(["octo/purr#7"]);
  });

  it("a secondary-button press starts no drag", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 1, clientX: centerOf(1), button: 2 });
    pointer("pointermove", centerOf(0));
    expect(document.querySelector(".pr-tab.dragging")).toBeNull();
    pointer("pointerup", centerOf(0));
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);
  });

  it("opens no hover card while a drag is in flight, and none springs open on the drop", () => {
    vi.useFakeTimers();
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    layOutTabs();
    const tabA = tabOf("purr#7");

    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 1, clientX: centerOf(1), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(0));
    });
    // The drag sweeps across prA, whose card would otherwise open. The FULL
    // intent delay is waited out (and then some), so this can't pass merely
    // by being early.
    act(() => {
      fireEvent.mouseEnter(tabA);
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      pointer("pointerup", centerOf(0));
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    // The pointer never moved after the drop, so nothing re-opens either.
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("still opens a hover card once the drag is over and the pointer moves again", () => {
    vi.useFakeTimers();
    renderTabs([prA, prB], { "octo/purr#7": emptyPayload(), "octo/widgets#3": emptyPayload() });
    layOutTabs();
    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 1, clientX: centerOf(1), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(0));
    });
    act(() => {
      pointer("pointerup", centerOf(0));
    });
    act(() => {
      fireEvent.mouseEnter(tabOf("purr#7"));
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByRole("tooltip")).toBeTruthy();
  });

  it("commits pointerup's OWN coordinate, not the last pointermove's", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    // One small move arms the drag without leaving tab 1; the RELEASE is what
    // names tab 0 — a finger rolling as it lifts, or a stylus drifting up.
    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 1, clientX: centerOf(1), button: 0 });
    pointer("pointermove", centerOf(1) - 6);
    // Nothing proposed yet: the last move was still over the source tab.
    expect(document.querySelector(".pr-tab.drop-before")).toBeNull();
    pointer("pointerup", centerOf(0));
    expect(stripOrder()).toEqual(["widgets#3", "purr#7"]);
  });

  it("a >threshold wiggle that lands back on the SAME tab still activates it", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    const tabB = tabOf("widgets#3");
    fireEvent.pointerDown(tabB, { pointerId: 1, clientX: centerOf(1), button: 0 });
    // Well past the threshold, but never off tab 1 — so nothing moves, and a
    // press-and-release on a tab that did not move is a click.
    pointer("pointermove", centerOf(1) + 30);
    pointer("pointermove", centerOf(1) - 20);
    pointer("pointerup", centerOf(1));
    fireEvent.click(tabB);
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);
    expect(useUi.getState().pr).toEqual(prB);
  });

  it("a wiggly press on a ONE-tab strip still activates it — every drag there is a no-op", () => {
    // The case that made this a bug rather than a nicety: with one tab there is
    // nowhere to move it to, so suppressing the click made the only tab
    // unactivatable from the landing by anything but a perfectly still click.
    resetUi({ pr: null, tabs: [prA], stash: {} });
    renderTabs([prA], {});
    layOutTabs();
    const tab = tabOf("purr#7");
    fireEvent.pointerDown(tab, { pointerId: 1, clientX: centerOf(0), button: 0 });
    pointer("pointermove", centerOf(0) + 25);
    pointer("pointerup", centerOf(0) + 25);
    fireEvent.click(tab);
    expect(useUi.getState().pr).toEqual(prA);
  });

  it("a tab CLOSING mid-drag cancels the gesture instead of wedging the strip", () => {
    // The whole point: `from`/`to` are INDICES, so a close re-points them at a
    // different tab. Cancelling is the only outcome that cannot move a tab the
    // user never grabbed — and the old cleanup (nulling the ref alone) left
    // every symptom below live until the next pointerdown.
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    renderTabs([prA, prB, prC], {});
    layOutTabs();

    fireEvent.pointerDown(tabOf("gadgets#11"), { pointerId: 1, clientX: centerOf(2), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(0));
    });
    expect(document.querySelector(".pr-tab.dragging")).not.toBeNull();

    // A sibling tab closes out from under the gesture (`useSessionErrorEscape`,
    // a middle click, `openPrBackground` — all reachable mid-drag).
    act(() => {
      closeTab(prB);
    });

    expect(document.querySelector(".pr-tab.dragging")).toBeNull();
    expect(document.querySelector(".pr-tab.drop-before")).toBeNull();
    expect(document.querySelector(".pr-tab.drop-after")).toBeNull();
    expect(tabOf("gadgets#11").style.transform).toBe("");

    // The drop that follows moves nothing — the gesture is gone, not merely
    // ref-nulled with its state left behind.
    act(() => {
      pointer("pointerup", centerOf(0));
    });
    expect(stripOrder()).toEqual(["purr#7", "gadgets#11"]);
  });

  it("releases Escape back to the dismiss stack once a gesture is cancelled by a strip change", () => {
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    renderTabs([prA, prB, prC], {});
    layOutTabs();
    // Stands in for `lib/dismissStack.ts`: a DOCUMENT capture listener, which
    // the strip's own window capture handler runs before and used to
    // `stopPropagation` away for good.
    const dismiss = vi.fn();
    document.addEventListener("keydown", dismiss, true);
    try {
      fireEvent.pointerDown(tabOf("gadgets#11"), { pointerId: 1, clientX: centerOf(2), button: 0 });
      act(() => {
        pointer("pointermove", centerOf(0));
      });
      // While a REAL drag runs, Escape belongs to the drag.
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(dismiss).not.toHaveBeenCalled();

      // Re-arm, then have the strip change under it.
      fireEvent.pointerDown(tabOf("gadgets#11"), { pointerId: 2, clientX: centerOf(2), button: 0 });
      act(() => {
        pointer("pointermove", centerOf(0), 2);
      });
      act(() => {
        closeTab(prB);
      });
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(dismiss).toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", dismiss, true);
    }
  });

  it("lets a hover card open again after a strip change cancelled the gesture", () => {
    vi.useFakeTimers();
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    renderTabs([prA, prB, prC], {
      "octo/purr#7": emptyPayload(),
      "octo/widgets#3": emptyPayload(),
      "octo/gadgets#11": emptyPayload(),
    });
    layOutTabs();
    fireEvent.pointerDown(tabOf("gadgets#11"), { pointerId: 1, clientX: centerOf(2), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(0));
    });
    act(() => {
      closeTab(prB);
    });
    // `suppressed` used to stay latched on with the wedged gesture, silencing
    // every card on the strip for the rest of the page session.
    act(() => {
      fireEvent.mouseEnter(tabOf("purr#7"));
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByRole("tooltip")).toBeTruthy();
  });

  it("does NOT intercept Escape while merely armed — no travel, nothing to cancel", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    const dismiss = vi.fn();
    document.addEventListener("keydown", dismiss, true);
    try {
      fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 1, clientX: centerOf(1), button: 0 });
      // Pressed, zero travel. A capture listener registered here would eat
      // Escape for as long as the button stayed down. Dispatched on the BODY,
      // not on `window`: an event dispatched AT window has a propagation path
      // of just window, so a document-level capture listener would never see
      // it either way and the assertion would be vacuous.
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(dismiss).toHaveBeenCalledTimes(1);

      // …and it starts intercepting the moment the drag becomes real.
      act(() => {
        pointer("pointermove", centerOf(0));
      });
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(dismiss).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", dismiss, true);
    }
  });

  it("suppresses the + and Browse tips mid-drag too — they are the rightward landing zone", () => {
    vi.useFakeTimers();
    renderTabs([prA, prB], {});
    layOutTabs();
    const add = screen.getByRole("button", { name: "Open another PR" });
    const browse = screen.getByRole("button", { name: "Browse" });

    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(1));
    });
    for (const target of [add, browse]) {
      act(() => {
        fireEvent.mouseEnter(target);
      });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.queryByRole("tooltip")).toBeNull();
    }

    act(() => {
      pointer("pointerup", centerOf(1));
    });
    // Still a working tooltip once the drag is over.
    act(() => {
      fireEvent.mouseEnter(add);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByRole("tooltip").textContent).toContain("Open another PR");
  });

  it("autoscrolls an overflowing strip while the pointer sits in an edge zone, re-deriving the target", () => {
    vi.useFakeTimers();
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    const { container } = renderTabs([prA, prB, prC], {});
    // A strip that shows only the first two of three tabs, so the third is
    // only reachable by scrolling.
    const { nav } = overflowingStrip(container);
    layOutTabs();

    // Grab tab 0 and park the pointer in the RIGHT edge zone without moving it
    // again — the case a pointermove-driven nudge cannot serve. x=190 is inside
    // the zone AND, crucially, over tab 1 at the strip's UNSCROLLED offsets and
    // over tab 2 once it has scrolled: the same coordinate has to resolve
    // differently, which is what the shifted snapshot is for.
    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", 190);
    });
    expect(nav.scrollLeft).toBe(0);
    expect(tabOf("widgets#3").className).toContain("drop-after");
    // 190 - centerOf(0): the offset that holds the tab under the pointer.
    expect(tabOf("purr#7").style.transform).toBe(`translateX(${190 - centerOf(0)}px)`);

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(nav.scrollLeft).toBeGreaterThan(0);

    // Scrolled to the end, the THIRD tab is under that same parked pointer —
    // the target was re-derived with no further pointer movement at all.
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(nav.scrollLeft).toBe(94);
    expect(tabOf("gadgets#11").className).toContain("drop-after");
    expect(tabOf("widgets#3").className).not.toContain("drop-after");
    // The strip slid 94px left under a pointer that never moved, so the
    // transform has to grow by exactly that much for the dragged tab to stay
    // under it rather than being carried away with the scroll.
    expect(tabOf("purr#7").style.transform).toBe(`translateX(${190 - centerOf(0) + 94}px)`);

    act(() => {
      pointer("pointerup", 190);
    });
    expect(stripOrder()).toEqual(["widgets#3", "gadgets#11", "purr#7"]);
  });

  it("cancels the gesture for a LENGTH-PRESERVING strip change too", () => {
    // The dependency is `tabs`, not `tabs.length`, and this is the case that
    // tells them apart: a reorder from anywhere else leaves the count alone
    // while still re-pointing the gesture's `from`/`to` indices at different
    // tabs. Keyed on the length, the drag would survive and then commit a move
    // of whichever tab had slid into its index.
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    renderTabs([prA, prB, prC], {});
    layOutTabs();

    // Grab the LAST tab and drag it to the front.
    fireEvent.pointerDown(tabOf("gadgets#11"), { pointerId: 1, clientX: centerOf(2), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(0));
    });
    expect(document.querySelector(".pr-tab.dragging")).not.toBeNull();

    // …and reorder the strip from the keyboard, on another tab entirely. Three
    // tabs before, three tabs after.
    const other = tabOf("purr#7");
    other.focus();
    act(() => {
      fireEvent.keyDown(other, { key: "ArrowRight", altKey: true, shiftKey: true });
    });
    expect(stripOrder()).toEqual(["widgets#3", "purr#7", "gadgets#11"]);

    expect(document.querySelector(".pr-tab.dragging")).toBeNull();
    expect(document.querySelector(".pr-tab.drop-before")).toBeNull();

    // The drop that follows commits nothing — so the keyboard move's order is
    // exactly what remains.
    act(() => {
      pointer("pointerup", centerOf(0));
    });
    expect(stripOrder()).toEqual(["widgets#3", "purr#7", "gadgets#11"]);
  });

  it("arms no autoscroll timer while the drag is across the MIDDLE of the strip", () => {
    vi.useFakeTimers();
    const intervals = vi.spyOn(globalThis, "setInterval");
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    const { container } = renderTabs([prA, prB, prC], {});
    const { nav } = overflowingStrip(container);
    layOutTabs();

    // 110 is nowhere near either edge zone of a 0..220 strip.
    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", 110);
    });
    expect(document.querySelector(".pr-tab.dragging")).not.toBeNull();
    // No timer at all — not a timer that ticks and decides there is nothing to
    // do, which is what a whole-drag interval cost: one forced layout and one
    // `scrollLeft` write per tick, sixty times a second, for the entire drag.
    expect(autoscrollIntervals(intervals)).toBe(0);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(nav.scrollLeft).toBe(0);

    // Moving INTO the zone arms it, and back out disarms it again.
    act(() => {
      pointer("pointermove", 215);
    });
    expect(autoscrollIntervals(intervals)).toBe(1);
    act(() => {
      pointer("pointermove", 110);
    });
    const armed = autoscrollIntervals(intervals);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(autoscrollIntervals(intervals)).toBe(armed);
  });

  it("writes no scrollLeft at all on a strip that does not overflow", () => {
    vi.useFakeTimers();
    const intervals = vi.spyOn(globalThis, "setInterval");
    renderTabs([prA, prB], {});
    const nav = document.querySelector<HTMLElement>(".pr-tabs")!;
    // Everything fits: 400px of viewport for 400px of tabs.
    nav.getBoundingClientRect = () => new DOMRect(0, 0, 400, 34);
    Object.defineProperty(nav, "scrollWidth", { value: 400, configurable: true });
    Object.defineProperty(nav, "clientWidth", { value: 400, configurable: true });
    const writes: number[] = [];
    Object.defineProperty(nav, "scrollLeft", {
      configurable: true,
      get: () => 0,
      set: (value: number) => writes.push(value),
    });
    layOutTabs();
    // Counted from AFTER the layout stubbing: the overflow early-out returns
    // before measuring, and skipping that forced layout on every single
    // `pointermove` of every drag on a strip that fits is the whole point of
    // asking `scrollWidth > clientWidth` first.
    let measured = 0;
    nav.getBoundingClientRect = () => {
      measured += 1;
      return new DOMRect(0, 0, 400, 34);
    };

    // Dragged right to the edge — the zone a drag on an overflowing strip would
    // be scrolling from.
    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", 398);
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(autoscrollIntervals(intervals)).toBe(0);
    expect(writes).toEqual([]);
    expect(measured).toBe(0);
    // And the drag itself is unaffected — this is a gate on the SCROLLING only.
    expect(tabOf("purr#7").className).toContain("dragging");
    act(() => {
      pointer("pointerup", 398);
    });
    expect(stripOrder()).toEqual(["widgets#3", "purr#7"]);
  });

  it("disarms the timer once the strip is scrolled hard against the end being asked for", () => {
    vi.useFakeTimers();
    const intervals = vi.spyOn(globalThis, "setInterval");
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    const { container } = renderTabs([prA, prB, prC], {});
    const { nav, maxScroll, writes } = overflowingStrip(container);
    layOutTabs();

    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", 215);
    });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(nav.scrollLeft).toBe(maxScroll);
    expect(writes.length).toBeGreaterThan(0);

    // Parked in the zone with nowhere left to go. The effect not re-running is
    // not enough to prove anything — it is keyed on the direction, so a
    // direction stuck at 1 simply keeps the SAME timer. What has to stop is the
    // work: no further `scrollLeft` writes, and no further ticks.
    const settledWrites = writes.length;
    const armed = autoscrollIntervals(intervals);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(writes.length).toBe(settledWrites);
    expect(autoscrollIntervals(intervals)).toBe(armed);
    expect(nav.scrollLeft).toBe(maxScroll);
  });

  it("leaves the warm-hover window COLD after a drag, however long the pointer hesitated", () => {
    // The v2.9 warm window makes an adjacent card open instantly for 300ms after
    // one closes. A suppressed card that was never painted must not count: while
    // suppression closed AFTER opening, hesitating over a tab mid-drag warmed the
    // window, and the first real hover after the drop popped a 360px card open in
    // 30ms instead of the intended 400.
    vi.useFakeTimers();
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    renderTabs([prA, prB, prC], {
      "octo/purr#7": emptyPayload(),
      "octo/widgets#3": emptyPayload(),
      "octo/gadgets#11": emptyPayload(),
    });
    layOutTabs();

    fireEvent.pointerDown(tabOf("gadgets#11"), { pointerId: 1, clientX: centerOf(2), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(1));
    });
    // Hesitate over a tab for longer than the full hover-intent delay.
    act(() => {
      fireEvent.mouseEnter(tabOf("widgets#3"));
    });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      pointer("pointerup", centerOf(1));
    });
    expect(stripOrder()).toEqual(["purr#7", "gadgets#11", "widgets#3"]);

    // The 1px nudge onto a neighbour that used to produce an instant card.
    act(() => {
      fireEvent.mouseEnter(tabOf("purr#7"));
    });
    act(() => {
      vi.advanceTimersByTime(30);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    // …and it still opens on the FULL delay, so this is not just a dead strip.
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByRole("tooltip")).toBeTruthy();
  });

  it("ignores a SECOND pointer's press mid-gesture — the first drag still lands", () => {
    // Replacing the gesture lost the first drag's drop entirely, and the second
    // finger's release click-activated whichever tab it came down on.
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    renderTabs([prA, prB, prC], {});
    layOutTabs();

    // Finger 1 grabs the last tab and drags it to the front.
    fireEvent.pointerDown(tabOf("gadgets#11"), { pointerId: 1, clientX: centerOf(2), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(0));
    });
    expect(tabOf("gadgets#11").className).toContain("dragging");

    // Finger 2 comes down on a different tab, moves, and lifts.
    const second = tabOf("widgets#3");
    fireEvent.pointerDown(second, { pointerId: 2, clientX: centerOf(1), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(2), 2);
    });
    act(() => {
      pointer("pointerup", centerOf(2), 2);
    });
    fireEvent.click(second);

    // The FIRST gesture is untouched — still the dragged tab, still aimed at 0.
    expect(tabOf("gadgets#11").className).toContain("dragging");
    expect(tabOf("purr#7").className).toContain("drop-before");
    expect(stripOrder()).toEqual(["purr#7", "widgets#3", "gadgets#11"]);
    // …and the second finger's click did not activate its tab.
    expect(useUi.getState().pr).toEqual(prA);

    // Finger 1 lifts: ITS drop is what commits.
    act(() => {
      pointer("pointerup", centerOf(0));
    });
    expect(stripOrder()).toEqual(["gadgets#11", "purr#7", "widgets#3"]);
  });

  // The three cases a single suppression BOOLEAN got wrong. Two pointers can be
  // producing clicks at the same time, so "swallow the next click" has to mean
  // "swallow THAT TAB's click" — see `suppressedClicksRef`.
  it("swallows the ignored finger's click even when the live gesture moved nothing", () => {
    // Probe (a): finger 1 wiggles past the threshold and comes back to its own
    // index, so the drop is a no-op. One boolean was CLEARED by that no-op, and
    // the ignored finger's tab activated.
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    renderTabs([prA, prB, prC], {});
    layOutTabs();

    fireEvent.pointerDown(tabOf("gadgets#11"), { pointerId: 1, clientX: centerOf(2), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(2) - 30);
    });
    const second = tabOf("widgets#3");
    fireEvent.pointerDown(second, { pointerId: 2, clientX: centerOf(1), button: 0 });

    // Finger 1 wanders and returns to its own tab, then lifts: nothing moved.
    act(() => {
      pointer("pointermove", centerOf(1));
    });
    act(() => {
      pointer("pointermove", centerOf(2));
    });
    act(() => {
      pointer("pointerup", centerOf(2));
    });
    expect(stripOrder()).toEqual(["purr#7", "widgets#3", "gadgets#11"]);

    // Finger 2 lifts onto its own tab. Its press was ignored, so its click is
    // too — regardless of the live gesture having changed nothing.
    act(() => {
      pointer("pointerup", centerOf(1), 2);
    });
    fireEvent.click(second);
    expect(useUi.getState().pr).toEqual(prA);

    // Finger 1's own click, on a tab that did NOT move, still activates: the
    // wiggle rule is untouched by any of this.
    fireEvent.click(tabOf("gadgets#11"));
    expect(useUi.getState().pr).toEqual(prC);
  });

  it("swallows BOTH clicks when the live gesture also moved — either order", () => {
    // Probe (b): a reorder AND a spurious PR switch out of one gesture, because
    // whichever click arrived first consumed the single flag.
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    for (const secondFingerLiftsFirst of [true, false]) {
      resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
      const { unmount } = renderTabs([prA, prB, prC], {});
      layOutTabs();

      fireEvent.pointerDown(tabOf("gadgets#11"), { pointerId: 1, clientX: centerOf(2), button: 0 });
      act(() => {
        pointer("pointermove", centerOf(0));
      });
      const second = tabOf("widgets#3");
      fireEvent.pointerDown(second, { pointerId: 2, clientX: centerOf(1), button: 0 });

      const liftSecond = (): void => {
        act(() => {
          pointer("pointerup", centerOf(1), 2);
        });
        fireEvent.click(second);
      };
      const liftFirst = (): void => {
        act(() => {
          pointer("pointerup", centerOf(0));
        });
        fireEvent.click(tabOf("gadgets#11"));
      };
      if (secondFingerLiftsFirst) {
        liftSecond();
        liftFirst();
      } else {
        liftFirst();
        liftSecond();
      }

      // The reorder landed, and NEITHER click switched PRs.
      expect(stripOrder(), `second finger first: ${secondFingerLiftsFirst}`).toEqual([
        "gadgets#11",
        "purr#7",
        "widgets#3",
      ]);
      expect(useUi.getState().pr, `second finger first: ${secondFingerLiftsFirst}`).toEqual(prA);
      unmount();
    }
  });

  it("does not let an owed swallow that never arrived eat a later genuine click", () => {
    // An ignored press whose pointer then leaves the strip and lifts elsewhere
    // synthesises no click at all, so its owed swallow is never consumed. The
    // entry has to be unable to outlive the next fresh press — which is what
    // bounds it, since a press always precedes the click it would eat.
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    renderTabs([prA, prB, prC], {});
    layOutTabs();

    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(1));
    });
    // Finger 2 presses gadgets#11 — ignored, and owed a swallow.
    fireEvent.pointerDown(tabOf("gadgets#11"), { pointerId: 2, clientX: centerOf(2), button: 0 });
    // …then drags right off the strip and lifts there: no click on that tab.
    act(() => {
      pointer("pointermove", 9999, 2);
    });
    act(() => {
      pointer("pointerup", 9999, 2);
    });
    act(() => {
      pointer("pointerup", centerOf(1));
    });
    fireEvent.click(tabOf("purr#7"));

    // Later, an ordinary press-and-click on that same tab. It must activate:
    // the fresh press clears whatever was still owed.
    const later = tabOf("gadgets#11");
    fireEvent.pointerDown(later, { pointerId: 3, clientX: centerOf(2), button: 0 });
    act(() => {
      pointer("pointerup", centerOf(2), 3);
    });
    fireEvent.click(later);
    expect(useUi.getState().pr).toEqual(prC);
  });

  it("a second finger closing another tab mid-drag does not eat the NEXT genuine click", () => {
    // The × tap closes its tab, which changes `tabs`, which cancels the gesture
    // through the pointer effect's cleanup. A blanket suppression there ate the
    // next click anywhere on the strip; scoped to the gesture's own tab, it
    // cannot.
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    renderTabs([prA, prB, prC], {});
    layOutTabs();

    // Finger 1 drags the ACTIVE tab, so the untouched third tab is the one whose
    // activation is observable below.
    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(1));
    });
    expect(tabOf("purr#7").className).toContain("dragging");

    // Finger 2 taps another tab's ×.
    const closeB = tabOf("widgets#3").querySelector<HTMLElement>(".pr-tab-close")!;
    fireEvent.pointerDown(closeB, { pointerId: 2, clientX: centerOf(1), button: 0 });
    act(() => {
      fireEvent.click(closeB);
    });
    expect(stripOrder()).toEqual(["purr#7", "gadgets#11"]);
    // The close cancelled the gesture, and nothing moved.
    expect(document.querySelector(".pr-tab.dragging")).toBeNull();

    // A genuine click on a tab nobody dragged or pressed still activates it.
    fireEvent.click(tabOf("gadgets#11"));
    expect(useUi.getState().pr).toEqual(prC);

    // The one click the cancel IS owed: finger 1 finally lifting on the tab it
    // had been dragging. It abandoned a gesture, so it does not activate.
    act(() => {
      pointer("pointerup", centerOf(1));
    });
    fireEvent.click(tabOf("purr#7"));
    expect(useUi.getState().pr).toEqual(prC);
  });

  it("leaves no window listener or interval behind, gesture after gesture", () => {
    // The gesture is three effects now (pointer listeners, the Escape capture,
    // the autoscroll interval) with different gates, and the threshold crossing
    // re-runs two of them mid-gesture. Balance is what stops that from leaking
    // a capture listener that would go on swallowing Escape app-wide.
    vi.useFakeTimers();
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const intervals = vi.spyOn(globalThis, "setInterval");
    const clears = vi.spyOn(globalThis, "clearInterval");
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    const { container, unmount } = renderTabs([prA, prB, prC], {});
    const { nav } = overflowingStrip(container);
    layOutTabs();

    // 1. A committed drag. 2. An Escape-cancelled one. 3. One the strip pulls
    // out from under. 4. A sub-threshold click. 5. One that AUTOSCROLLS, so the
    // interval's own arm/disarm is in the count too.
    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(2));
    });
    act(() => {
      pointer("pointerup", centerOf(2));
    });

    layOutTabs();
    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 2, clientX: centerOf(2), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(0), 2);
    });
    act(() => {
      fireEvent.keyDown(document.body, { key: "Escape" });
    });

    layOutTabs();
    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 3, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(1), 3);
    });
    act(() => {
      closeTab(prC);
    });

    layOutTabs();
    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 4, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(0) + 1, 4);
    });
    act(() => {
      pointer("pointerup", centerOf(0) + 1, 4);
    });

    layOutTabs();
    fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 5, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", 215, 5);
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(nav.scrollLeft).toBeGreaterThan(0);
    act(() => {
      pointer("pointerup", 215, 5);
    });

    act(() => {
      unmount();
    });

    for (const type of ["pointermove", "pointerup", "pointercancel", "keydown"]) {
      expect(listenerCalls(add, type), `${type} listeners`).toBe(listenerCalls(remove, type));
    }
    // Non-vacuous: the run really did register some of each.
    expect(listenerCalls(add, "pointermove")).toBeGreaterThan(0);
    expect(listenerCalls(add, "keydown")).toBeGreaterThan(0);
    // Matched on OUR delay: an unfiltered count passes on react-query's own
    // intervals whether the strip ever started one or not, which is how this
    // assertion was vacuous before autoscroll became conditional.
    expect(autoscrollIntervals(intervals)).toBeGreaterThan(0);
    expect(clears.mock.calls.length).toBe(intervals.mock.calls.length);
  });

  it("keeps focus on a dropped tab that HAD it — the browser gave it on pointerdown", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    const tabB = tabOf("widgets#3");
    // Stands in for mousedown's own default action, which focuses an element
    // with any `tabindex` — including the -1 an inactive tab carries.
    tabB.focus();
    fireEvent.pointerDown(tabB, { pointerId: 1, clientX: centerOf(1), button: 0 });
    act(() => {
      pointer("pointermove", centerOf(0));
    });
    act(() => {
      pointer("pointerup", centerOf(0));
    });
    expect(stripOrder()).toEqual(["widgets#3", "purr#7"]);
    expect(document.activeElement).toBe(tabOf("widgets#3"));
  });

  it("does not GRANT focus on a drop when the strip had none", () => {
    renderTabs([prA, prB], {});
    layOutTabs();
    // Focus parked outside the strip — a touch drag, or a browser that does not
    // focus on press. Refocusing unconditionally would steal it here, and hand
    // the dropped tab an instantly-opening hover card with it.
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    try {
      fireEvent.pointerDown(tabOf("widgets#3"), { pointerId: 1, clientX: centerOf(1), button: 0 });
      act(() => {
        pointer("pointermove", centerOf(0));
      });
      act(() => {
        pointer("pointerup", centerOf(0));
      });
      expect(stripOrder()).toEqual(["widgets#3", "purr#7"]);
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("stops autoscrolling once the drag ends", () => {
    vi.useFakeTimers();
    const { container } = renderTabs([prA, prB], {});
    const { nav } = overflowingStrip(container);
    layOutTabs();
    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    act(() => {
      pointer("pointermove", 215);
    });
    act(() => {
      pointer("pointerup", 215);
    });
    const settled = nav.scrollLeft;
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(nav.scrollLeft).toBe(settled);
  });
});

describe("PrTabs — ⌥⇧←/→ moves the focused tab", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ pr: prA, tabs: [prA, prB], stash: {} });
  });

  it("moves the tab, keeps focus on it, and announces the new position", () => {
    renderTabs([prA, prB], {});
    const tabA = tabOf("purr#7");
    tabA.focus();

    fireEvent.keyDown(tabA, { key: "ArrowRight", altKey: true, shiftKey: true });

    expect(stripOrder()).toEqual(["widgets#3", "purr#7"]);
    expect(useUi.getState().tabs.map(prTabKey)).toEqual(["octo/widgets#3", "octo/purr#7"]);
    expect(document.activeElement).toBe(tabOf("purr#7"));
    expect(announcement()).toBe("octo/purr#7 moved to position 2 of 2");
    // Moving a tab never activates a different one.
    expect(useUi.getState().pr).toEqual(prA);
  });

  it("moves it back with ⌥⇧←", () => {
    renderTabs([prA, prB], {});
    tabOf("purr#7").focus();
    fireEvent.keyDown(tabOf("purr#7"), { key: "ArrowRight", altKey: true, shiftKey: true });
    fireEvent.keyDown(tabOf("purr#7"), { key: "ArrowLeft", altKey: true, shiftKey: true });
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);
    expect(announcement()).toBe("octo/purr#7 moved to position 1 of 2");
    expect(document.activeElement).toBe(tabOf("purr#7"));
  });

  it("does not wrap at either end — and says nothing when nothing moved", () => {
    renderTabs([prA, prB], {});
    const tabA = tabOf("purr#7");
    tabA.focus();
    fireEvent.keyDown(tabA, { key: "ArrowLeft", altKey: true, shiftKey: true });
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);
    expect(announcement()).toBe("");

    const tabB = tabOf("widgets#3");
    tabB.focus();
    fireEvent.keyDown(tabB, { key: "ArrowRight", altKey: true, shiftKey: true });
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);
    expect(announcement()).toBe("");

    // The positive control, so "nothing moved" can't be passing because the
    // chord does nothing at all: the SAME tab, moved in the in-range direction.
    fireEvent.keyDown(tabB, { key: "ArrowLeft", altKey: true, shiftKey: true });
    expect(stripOrder()).toEqual(["widgets#3", "purr#7"]);
  });

  it("leaves the UNMODIFIED arrows as a focus walk, not a move", () => {
    renderTabs([prA, prB], {});
    const tabA = tabOf("purr#7");
    tabA.focus();
    fireEvent.keyDown(tabA, { key: "ArrowRight" });
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);
    expect(document.activeElement).toBe(tabOf("widgets#3"));
    // Alt alone, and Shift alone, are not the move chord either.
    fireEvent.keyDown(tabOf("widgets#3"), { key: "ArrowLeft", altKey: true });
    fireEvent.keyDown(tabOf("purr#7"), { key: "ArrowRight", shiftKey: true });
    expect(stripOrder()).toEqual(["purr#7", "widgets#3"]);
    // Positive control: BOTH modifiers on the same keypress does move it, so
    // the three cases above can't be passing because nothing moves ever.
    fireEvent.keyDown(tabOf("purr#7"), { key: "ArrowRight", altKey: true, shiftKey: true });
    expect(stripOrder()).toEqual(["widgets#3", "purr#7"]);
  });

  it("keeps the roving tabIndex and aria-selected semantics after a reorder", () => {
    renderTabs([prA, prB], {});
    const tabA = tabOf("purr#7");
    tabA.focus();
    fireEvent.keyDown(tabA, { key: "ArrowRight", altKey: true, shiftKey: true });

    // The reorder really happened — without this, the assertions below would
    // hold just as well on a strip that never moved.
    expect(stripOrder()).toEqual(["widgets#3", "purr#7"]);
    const tabEls = [...document.querySelectorAll<HTMLElement>('[role="tab"]')];
    // EXACTLY one roving stop, and it is still the ACTIVE tab, wherever that
    // tab now sits in the strip.
    const roving = tabEls.filter((tab) => tab.getAttribute("tabindex") === "0");
    expect(roving).toHaveLength(1);
    expect(roving[0]).toBe(tabOf("purr#7"));
    expect(tabOf("purr#7").getAttribute("aria-selected")).toBe("true");
    expect(tabOf("widgets#3").getAttribute("aria-selected")).toBe("false");
  });

  it("persists the reordered strip through the session bucket", () => {
    renderTabs([prA, prB], {});
    const tabA = tabOf("purr#7");
    tabA.focus();
    fireEvent.keyDown(tabA, { key: "ArrowRight", altKey: true, shiftKey: true });
    expect(readSession().tabs).toEqual([prB, prA]);
    expect(readSession().activeTab).toBe(prTabKey(prA));
  });

  // A polite live region whose text is REWRITTEN to the value it already
  // holds mutates no DOM node, so nothing is announced. With a bare
  // "Moved to position N of M" that happened on the second keypress of the
  // very sequence below — two different tabs both landing on position 2 —
  // so the announcement has to name the tab it is about.
  it("never repeats the previous announcement verbatim for two different tabs landing on the same position", () => {
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    renderTabs([prA, prB, prC], {});

    tabOf("purr#7").focus();
    fireEvent.keyDown(tabOf("purr#7"), { key: "ArrowRight", altKey: true, shiftKey: true });
    expect(stripOrder()).toEqual(["widgets#3", "purr#7", "gadgets#11"]);
    const first = announcement();

    tabOf("gadgets#11").focus();
    fireEvent.keyDown(tabOf("gadgets#11"), { key: "ArrowLeft", altKey: true, shiftKey: true });
    expect(stripOrder()).toEqual(["widgets#3", "gadgets#11", "purr#7"]);
    const second = announcement();

    // Both moves landed on position 2 of 3 — the collision this guards.
    expect(first).toContain("position 2 of 3");
    expect(second).toContain("position 2 of 3");
    expect(second).not.toBe(first);
  });

  // Naming the tab makes an identical repeat rarer, NOT impossible: closing and
  // reopening a tab shifts positions with no announcement in between, so the
  // same tab really can land on the same position twice in a row. What has to
  // hold is the thing a screen reader actually keys on — that the region's DOM
  // changed — which is why the text is emptied and refilled rather than
  // rewritten in place.
  it("mutates the live region for EVERY move, even when the text is byte-identical", () => {
    const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
    resetUi({ pr: prA, tabs: [prA, prB, prC], stash: {} });
    renderTabs([prA, prB, prC], {});

    const mutations: string[] = [];
    const observer = new MutationObserver(() => {});
    observer.observe(liveRegion(), { childList: true, characterData: true, subtree: true });
    /** The region's text after draining whatever DOM changes just happened —
     * `takeRecords` is synchronous, unlike the observer callback. */
    const drain = (): void => {
      if (observer.takeRecords().length > 0) mutations.push(announcement());
    };

    const move = (ref: string, key: "ArrowLeft" | "ArrowRight"): void => {
      const tab = tabOf(ref);
      tab.focus();
      act(() => {
        fireEvent.keyDown(tab, { key, altKey: true, shiftKey: true });
      });
      drain();
    };

    move("purr#7", "ArrowRight");
    expect(stripOrder()).toEqual(["widgets#3", "purr#7", "gadgets#11"]);

    // Close and reopen a tab: purr#7 slides back to position 1 and then to 3,
    // announcing nothing either time — the silent shift that lets the NEXT
    // move produce the very same sentence again.
    act(() => {
      closeTab(prB);
    });
    act(() => {
      openTabBackground(prB);
    });
    expect(stripOrder()).toEqual(["purr#7", "gadgets#11", "widgets#3"]);

    move("purr#7", "ArrowRight");
    expect(stripOrder()).toEqual(["gadgets#11", "purr#7", "widgets#3"]);

    // Byte-identical, and BOTH mutated the region — the whole claim.
    expect(mutations).toHaveLength(2);
    expect(mutations[1]).toBe(mutations[0]);
    expect(mutations[0]).toBe("octo/purr#7 moved to position 2 of 3");
    observer.disconnect();
  });
});
