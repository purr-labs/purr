// How much of the strip a single `pointermove` re-renders.
//
// A drag writes React state ~60 times a second (the gesture's `dx` and its drop
// target), and before `PrTab` was memoized that re-rendered the entire strip
// subtree every time: two `Tooltip`s per tab plus the "+"/Browse pair, 2N+2
// components per move, for a gesture in which at most three tabs actually look
// any different.
//
// Counted through `tabActivity`, which every `PrTab` render calls exactly once
// and nothing else in the strip calls at all — so its call count IS the PrTab
// render count. Mocked here rather than in `PrTabs.test.tsx` because a module
// mock is file-wide, and that file's ~77 cases have no business running against
// a wrapped `lib/activity.ts`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { PrActivityPayload, PrIdentitiesPayload, PrRefPayload } from "@purr/api-types";

import { makeSession, resetUi } from "../test/fixtures.tsx";
import {
  activityKey,
  identityQueryKey,
  identityRequestParam,
  resetTabIdentityAttempts,
  sessionKey,
} from "../queries.ts";
import { prTabKey, useUi } from "../store.ts";

/** Bumped once per `PrTab` render, by the mock below. */
let tabActivityCalls = 0;

vi.mock("../lib/activity.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/activity.ts")>();
  return {
    ...actual,
    tabActivity: (...args: Parameters<typeof actual.tabActivity>) => {
      tabActivityCalls += 1;
      return actual.tabActivity(...args);
    },
  };
});

const { PrTabs } = await import("./PrTabs.tsx");

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };
const prB: PrRefPayload = { owner: "octo", repo: "widgets", number: 3 };
const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 11 };
const prD: PrRefPayload = { owner: "octo", repo: "things", number: 5 };
const tabs = [prA, prB, prC, prD];

const emptyPayload = (): PrActivityPayload => ({
  updatedAt: "2026-09-01T00:00:00Z",
  headOid: "aaa",
  checksOverall: "none",
  events: [],
});

const renderStrip = (): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(
    activityKey(tabs),
    Object.fromEntries(tabs.map((tab) => [prTabKey(tab), emptyPayload()])),
  );
  client.setQueryData(identityQueryKey(identityRequestParam(tabs.map(prTabKey))), {
    identities: {},
    remote: { status: "ok" },
  } satisfies PrIdentitiesPayload);
  client.setQueryData(sessionKey(prA), makeSession({ viewerLogin: null }));
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  render(<PrTabs />, { wrapper });
};

/** 100px tabs with a 2px gap from x=8 — jsdom measures everything as zero. */
const layOutTabs = (): void => {
  const els = [...document.querySelectorAll<HTMLElement>('[role="tab"]')];
  for (const [index, tab] of els.entries()) {
    const left = 8 + index * 102;
    tab.getBoundingClientRect = () => new DOMRect(left, 0, 100, 28);
  }
};

const centerOf = (index: number): number => 8 + index * 102 + 50;

const tabOf = (ref: string): HTMLElement =>
  [...document.querySelectorAll<HTMLElement>(".pr-tab-ref")]
    .find((span) => span.textContent === ref)!
    .closest<HTMLElement>('[role="tab"]')!;

const pointerMove = (clientX: number): void => {
  act(() => {
    window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX, bubbles: true }));
  });
};

describe("PrTabs — a pointermove re-renders only the tabs that changed", () => {
  beforeEach(() => {
    localStorage.clear();
    resetTabIdentityAttempts();
    resetUi({ pr: prA, tabs, stash: {} });
    tabActivityCalls = 0;
  });

  afterEach(() => cleanup());

  it("re-renders at most three tabs per move: the dragged one and the indicator's two ends", () => {
    renderStrip();
    layOutTabs();
    // Non-vacuous baseline: the first paint really did render every tab (plus a
    // one-off extra from the strip's own mount effects — the point is the
    // FLOOR, not an exact mount cost).
    expect(tabActivityCalls).toBeGreaterThanOrEqual(tabs.length);

    // Arm the drag on tab 0 and cross the threshold. This move flips `dragging`,
    // which is a prop on every tab (`suppressed`), so all four legitimately
    // re-render once — the price is paid once per gesture, not once per move.
    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    tabActivityCalls = 0;
    pointerMove(centerOf(0) + 10);
    const onThresholdCrossing = tabActivityCalls;
    expect(onThresholdCrossing).toBeLessThanOrEqual(tabs.length);

    // Now the steady state: move across tab 1. The dragged tab's `dx` changed
    // and tab 1 gains the drop line — two tabs, not four.
    tabActivityCalls = 0;
    pointerMove(centerOf(1));
    expect(tabOf("widgets#3").className).toContain("drop-after");
    expect(tabActivityCalls).toBeLessThanOrEqual(3);
    const acrossOneTab = tabActivityCalls;

    // Move on to tab 2: tab 1 loses the line, tab 2 gains it, the dragged tab
    // moves. Three, and still not four.
    tabActivityCalls = 0;
    pointerMove(centerOf(2));
    expect(tabOf("gadgets#11").className).toContain("drop-after");
    expect(tabOf("widgets#3").className).not.toContain("drop-after");
    expect(tabActivityCalls).toBeLessThanOrEqual(3);

    // A move that changes NOTHING but the dragged tab's offset touches one tab.
    tabActivityCalls = 0;
    pointerMove(centerOf(2) + 4);
    expect(tabActivityCalls).toBe(1);

    // And the whole point: crossing a tab costs strictly less than the strip.
    expect(acrossOneTab).toBeLessThan(tabs.length);
  });

  it("re-renders ONE tab per move on a long strip — the cost does not grow with N", () => {
    // The regression that matters: unmemoized, this scaled with the tab count,
    // so the longer the strip the more work every one of ~60 moves a second did.
    renderStrip();
    layOutTabs();
    fireEvent.pointerDown(tabOf("purr#7"), { pointerId: 1, clientX: centerOf(0), button: 0 });
    pointerMove(centerOf(0) + 10);

    // Ten moves that never leave tab 0, each at a DISTINCT offset (a repeat of
    // the priming move's `clientX` produces identical props, which `memo` then
    // skips entirely — true, but not what this is measuring).
    tabActivityCalls = 0;
    for (let i = 0; i < 10; i += 1) pointerMove(centerOf(0) + 20 + i);
    expect(tabActivityCalls).toBe(10);

    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointerup", { pointerId: 1, clientX: centerOf(0) + 29, bubbles: true }),
      );
    });
    // Nothing moved, so the strip is untouched and the tab still activates.
    expect(useUi.getState().tabs.map(prTabKey)).toEqual(tabs.map(prTabKey));
  });
});
