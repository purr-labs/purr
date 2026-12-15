import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { BootPayload, MergeBoxPayload, PrRefPayload, ReviewPayload } from "@purr/api-types";

import { openPr } from "./actions.ts";
import { emptyReview, fixtureRef, makeSession, mergeRead, resetUi } from "./test/fixtures.tsx";

import { persistGlobal, readGlobal, resetUiState } from "./lib/uiState.ts";
import { bootKey, mergeBoxKey, recentPrsKey, reviewKey, sessionKey } from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { useUi } from "./store.ts";

import { App, columnBudget, resyncViewportWidth, settleViewportWidth } from "./App.tsx";

const sidebarWidthVar = (): string =>
  document.querySelector<HTMLElement>("[data-sidebar]")!.style.getPropertyValue("--sidebar-width");

const sidebarSplitVar = (): string =>
  document.querySelector<HTMLElement>("[data-sidebar]")!.style.getPropertyValue("--sidebar-split");

/** `[data-sidebar].getBoundingClientRect()` is unmocked-zero in jsdom; stub a fixed layout. */
const stubSidebarRect = (): void => {
  const sidebar = document.querySelector<HTMLElement>("[data-sidebar]")!;
  vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 260, 600));
};

/** A second PR (with its own seeded session) for multi-tab scenarios. */
const otherRef: PrRefPayload = {
  locator: "L3",
  repoPath: "octo/widgets",
  repoName: "widgets",
  repoOwner: "octo",
  number: 3,
};

/**
 * The HEADER's PR title — the "we are inside the PR view" probe every routing
 * case here uses. Named by its own node rather than by text alone because the
 * tab strip's label now carries the same title (tab-identity design §6), which
 * makes a bare `getByText("Add widgets")` ambiguous.
 */
const prTitle = (): HTMLElement =>
  screen.getByText("Add widgets", { selector: "[data-pr-title-text]" });

const renderApp = (
  boot: Omit<BootPayload, "currentRepo" | "viewer" | "historyPolicy" | "localChanges"> &
    Partial<BootPayload>,
  /** The fixture PR's review — a case that needs threads (the inbox) passes its own. */
  review: ReviewPayload = emptyReview,
  /** Seeds `GET .../merge` for the fixture PR — omit and the merge box (the
   * Conversation pane's sticky footer) renders nothing, unaffected. */
  mergeBox?: MergeBoxPayload,
): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(bootKey(), {
    currentRepo: null,
    localChanges: [],
    viewer: null,
    historyPolicy: "eager",
    ...boot,
  } satisfies BootPayload);
  client.setQueryData(recentPrsKey(), { prs: [] });
  client.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(reviewKey(fixtureRef), review);
  if (mergeBox) client.setQueryData(mergeBoxKey(fixtureRef), mergeRead(mergeBox));
  // The actions read the app-wide client; components render from the provider's.
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(sessionKey(otherRef), makeSession({ repo: "octo/widgets" }));
  client.setQueryData(reviewKey(otherRef), emptyReview);
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
};

describe("sidebar resize handles", () => {
  // The sizes persist through the durable ui-state store, which the vitest
  // setup already resets between cases (see src/test/setup.ts).
  beforeEach(() => resetUi({ pr: fixtureRef, booted: true }));

  it("dragging the sidebar-resize-handle updates --sidebar-width and persists it", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());
    stubSidebarRect();
    expect(sidebarWidthVar()).toBe("260px");

    const handle = document.querySelector('[data-resize-handle="sidebar"]')!;
    fireEvent.pointerDown(handle, { clientX: 260, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 420 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    expect(sidebarWidthVar()).toBe("420px");
    expect(readGlobal().sidebarWidth).toBe(420);
  });

  it("double-clicking the sidebar-resize-handle resets it to the 260px default", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());
    stubSidebarRect();

    const handle = document.querySelector('[data-resize-handle="sidebar"]')!;
    fireEvent.pointerDown(handle, { clientX: 260, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 500 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(sidebarWidthVar()).toBe("500px");

    fireEvent.dblClick(handle);
    expect(sidebarWidthVar()).toBe("260px");
    expect(readGlobal().sidebarWidth).toBe(260);
  });

  it("rail-resize-handle is removed and purr.railHeight is deleted on load", async () => {
    localStorage.setItem("purr.railHeight", "50");
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());
    expect(document.querySelector(".rail-resize-handle")).toBeNull();
    expect(localStorage.getItem("purr.railHeight")).toBeNull();
  });

  it("sidebar-split-handle is present and drags the commits/files split", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());
    stubSidebarRect();
    expect(sidebarSplitVar()).toBe("40%");

    const handle = document.querySelector('[data-resize-handle="sidebar-split"]')!;
    expect(handle.getAttribute("role")).toBe("separator");
    expect(handle.getAttribute("aria-orientation")).toBe("horizontal");

    fireEvent.pointerDown(handle, { clientY: 240, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientY: 300 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(sidebarSplitVar()).toBe("50%");
    expect(readGlobal().sidebarSplit).toBe(50);
  });

  it("double-clicking the split handle resets it and arrows step it", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());
    stubSidebarRect();

    const handle = document.querySelector('[data-resize-handle="sidebar-split"]')!;
    fireEvent.pointerDown(handle, { clientY: 240, pointerId: 1 });
    fireEvent(
      document,
      new PointerEvent("pointermove", { pointerId: 1, clientX: 0, clientY: 570 }),
    );
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(sidebarSplitVar()).toBe("70%");

    fireEvent.dblClick(handle);
    expect(sidebarSplitVar()).toBe("40%");
    expect(readGlobal().sidebarSplit).toBe(40);

    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(sidebarSplitVar()).toBe("44%");
  });

  it("restores a persisted split on a fresh mount and clamps drags", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());
    persistGlobal({ sidebarSplit: 55 });
    cleanup();
    resetUi({ pr: fixtureRef, booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());
    stubSidebarRect();
    expect(sidebarSplitVar()).toBe("55%");

    const handle = document.querySelector('[data-resize-handle="sidebar-split"]')!;
    fireEvent.pointerDown(handle, { clientY: 240, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientY: 30 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(sidebarSplitVar()).toBe("15%");
  });

  it("keyboard arrows resize the width handle without a pointer", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());

    const widthHandle = document.querySelector('[data-resize-handle="sidebar"]')!;
    fireEvent.keyDown(widthHandle, { key: "ArrowRight" });
    expect(sidebarWidthVar()).toBe("276px"); // default 260 + 16px step
  });

  it("restores both persisted values on a fresh mount", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());
    stubSidebarRect();

    fireEvent.pointerDown(document.querySelector('[data-resize-handle="sidebar"]')!, {
      clientX: 260,
      pointerId: 1,
    });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 450 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(readGlobal().sidebarWidth).toBe(450);

    // Remount, as a fresh app boot would (a real reload, or a relaunch): the
    // persisted width should be in effect, not the 260px default.
    cleanup();
    resetUi({ pr: fixtureRef, booted: true });
    persistGlobal({ sidebarWidth: 450 });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());
    expect(sidebarWidthVar()).toBe("450px");
  });
});

// The Conversation pane is LAYOUT, not an overlay: `d` toggles it, Escape
// (which resets every dismissible surface) deliberately leaves it alone, and
// each PR tab remembers its own choice. The pane renders the PR title too, so
// its presence is asserted through `.conversation-pane` rather than by text.
/** The Conversation column, when it is up. */
const conversationPane = (): HTMLElement | null => document.querySelector("[data-inspector]");

/** Resizes the (jsdom) window, as a user dragging the window edge would. */
const setViewportWidth = (width: number): void => {
  act(() => {
    Object.defineProperty(window, "innerWidth", {
      value: width,
      configurable: true,
      writable: true,
    });
    window.dispatchEvent(new Event("resize"));
  });
};

const sidebarWidthPx = (): number => Number.parseInt(sidebarWidthVar().replace("px", ""), 10);

const conversationWidthPx = (): number =>
  Number.parseInt(conversationPane()!.style.width.replace("px", ""), 10);

describe("conversation pane", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true, conversationOpen: false });
    // AFTER `resetUi`: moving the active tab writes through the store's own
    // persistence subscription, and these cases own what is (and isn't) saved.
    resetUiState();
  });

  it("d toggles the pane beside the diff, leaving the dock's file alone", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    const file = useUi.getState().path;
    expect(conversationPane()).toBeNull();

    fireEvent.keyDown(document.body, { key: "d" });
    expect(useUi.getState().conversationOpen).toBe(true);
    expect(conversationPane()).not.toBeNull();
    // The whole point: the diff is untouched by the flip.
    expect(useUi.getState().path).toBe(file);

    fireEvent.keyDown(document.body, { key: "d" });
    expect(useUi.getState().conversationOpen).toBe(false);
    expect(conversationPane()).toBeNull();
    expect(useUi.getState().path).toBe(file);
  });

  it("Escape does not close it — it is a column, not a dismissible overlay", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    fireEvent.keyDown(document.body, { key: "d" });
    expect(conversationPane()).not.toBeNull();

    act(() => useUi.setState({ inboxOpen: true }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    // Escape did fire (the inbox closed) and still left the pane standing.
    expect(useUi.getState().inboxOpen).toBe(false);
    expect(useUi.getState().conversationOpen).toBe(true);
    expect(conversationPane()).not.toBeNull();
  });

  it("opening it puts the keyboard in the column, so it can be scrolled at once", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    fireEvent.keyDown(document.body, { key: "d" });
    expect(document.activeElement).toBe(conversationPane());
  });

  it("a PR opened for the first time inherits the global default", async () => {
    // Nothing stored: the pane ships open — reviewers read the description
    // first. `toggleConversation` writes the new value, so the next PR opened
    // follows the last choice made.
    resetUi({ pr: null, booted: false, conversationOpen: false });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(useUi.getState().conversationOpen).toBe(true);

    fireEvent.keyDown(document.body, { key: "d" });
    expect(readGlobal().conversationDefault).toBe(false);
    act(() => openPr(otherRef));
    await waitFor(() => expect(useUi.getState().pr).toEqual(otherRef));
    expect(useUi.getState().conversationOpen).toBe(false);
  });

  it("remembers open/closed per PR across a tab switch", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    // This PR: open.
    fireEvent.keyDown(document.body, { key: "d" });
    expect(useUi.getState().conversationOpen).toBe(true);

    // The second tab starts from the new global default (open), then closes.
    act(() => openPr(otherRef));
    await waitFor(() => expect(useUi.getState().pr).toEqual(otherRef));
    fireEvent.keyDown(document.body, { key: "d" });
    expect(useUi.getState().conversationOpen).toBe(false);

    // Back to the first tab: its own choice was stashed, not the other's.
    act(() => openPr(fixtureRef));
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(useUi.getState().conversationOpen).toBe(true);
    expect(conversationPane()).not.toBeNull();
  });

  it("boots a legacy conversation-scope deep link into the head scope with the pane up", async () => {
    history.replaceState(null, "", "#pr=octo/purr/7&commit=overview");
    resetUi({ pr: fixtureRef, booted: false, conversationOpen: false, scope: "head" });
    renderApp({ initialPr: null });
    await waitFor(() => expect(useUi.getState().conversationOpen).toBe(true));
    // Which SCOPE such a link lands on is decided by the store's boot, before
    // this render exists — `bootRestore.test.tsx` pins that (including against a
    // saved scope, which this case cannot reach with the module already
    // evaluated). Here: the pane opens, and a real file boots.
    expect(useUi.getState().scope).toBe("head");
    // And it boots a real file, rather than the path-less state the old
    // overview scope left behind (bug #10).
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    expect(useUi.getState().path).toBe("src/widget.ts");
    history.replaceState(null, "", " ");
  });

  it("dragging its handle resizes the column and persists the width", async () => {
    // Wide enough that 500px (and the 720px maximum) fit beside the sidebar and
    // the dock's own minimum — see the budget cases below.
    setViewportWidth(1600);
    resetUi({ pr: fixtureRef, booted: true, conversationOpen: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(conversationPane()).not.toBeNull());
    expect(conversationPane()!.style.width).toBe("320px");
    // jsdom reports a zero rect; stub the column's own geometry.
    vi.spyOn(conversationPane()!, "getBoundingClientRect").mockReturnValue(
      new DOMRect(680, 0, 320, 600),
    );

    const handle = document.querySelector('[data-resize-handle="inspector"]')!;
    fireEvent.pointerDown(handle, { clientX: 680, pointerId: 1 });
    // The handle is on the LEFT edge: dragging left widens the column.
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 500 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    expect(conversationPane()!.style.width).toBe("500px");
    expect(readGlobal().inspectorWidth).toBe(500);

    // Clamped at the column budget (1600 - 320 dock - 12 handles - 260 sidebar = 1008px), and reset by a double-click.
    fireEvent.keyDown(handle, { key: "End" });
    expect(conversationPane()!.style.width).toBe("1008px");
    fireEvent.dblClick(handle);
    expect(conversationPane()!.style.width).toBe("320px");
  });
});

// Both side columns are `flex: none` and the dock is `flex: 1` with a zero
// basis, so nothing but arithmetic stops them from squeezing the diff to zero
// width and overflowing the page — measured at 1280x800 before the budget:
// `documentElement.scrollWidth` 1332, `.content` width 0.
describe("side-column budgets", () => {
  const DOCK_MIN = 320;
  const HANDLES = 12;

  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true, conversationOpen: true });
    resetUiState();
  });
  afterEach(() => setViewportWidth(1024));

  it("computes a column's room from the space left after the dock, handles and its neighbour", () => {
    // 1280 − 320 dock − 12 handles − 280 (the pane's minimum, reserved) = 668,
    // itself over the sidebar's own 600 maximum.
    expect(
      columnBudget({ viewport: 1280, absoluteMax: 600, min: 200, reserved: 280, handles: 12 }),
    ).toBe(600);
    // 1024 leaves 412 — under that maximum, so the space wins.
    expect(
      columnBudget({ viewport: 1024, absoluteMax: 600, min: 200, reserved: 280, handles: 12 }),
    ).toBe(412);
    // Never negative, and never under the column's own minimum: a viewport with
    // no room for the minimums is `.layout`'s clip to absorb.
    expect(
      columnBudget({ viewport: 500, absoluteMax: 600, min: 200, reserved: 280, handles: 12 }),
    ).toBe(200);
  });

  for (const viewport of [1280, 1024]) {
    it(`keeps the dock at least ${DOCK_MIN}px wide with both columns maximised at ${viewport}px`, async () => {
      setViewportWidth(viewport);
      renderApp({ initialPr: fixtureRef });
      await waitFor(() => expect(conversationPane()).not.toBeNull());

      // "End" asks each separator for the widest its own column may be.
      fireEvent.keyDown(document.querySelector('[data-resize-handle="sidebar"]')!, { key: "End" });
      fireEvent.keyDown(document.querySelector('[data-resize-handle="inspector"]')!, {
        key: "End",
      });

      const used = sidebarWidthPx() + conversationWidthPx() + HANDLES;
      expect(used).toBeLessThanOrEqual(viewport - DOCK_MIN);
    });
  }

  it("shrinks the pane when the window narrows, and gives the width back when it widens", async () => {
    setViewportWidth(1600);
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(conversationPane()).not.toBeNull());
    fireEvent.keyDown(document.querySelector('[data-resize-handle="inspector"]')!, { key: "End" });
    expect(conversationWidthPx()).toBe(1008);

    // 840 − 320 dock − 12 handles − 260 sidebar = 248, under the pane's own
    // 280 minimum, so it lands there.
    setViewportWidth(840);
    expect(conversationWidthPx()).toBe(280);
    // …and the width the user actually asked for comes back with the room.
    setViewportWidth(1600);
    expect(conversationWidthPx()).toBe(1008);
  });

  it("opening the pane re-fits a sidebar that was using the pane's room", async () => {
    setViewportWidth(1024);
    resetUi({ pr: fixtureRef, booted: true, conversationOpen: false });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    // With no pane, the sidebar may take everything but the dock: 1024 − 320 − 6.
    fireEvent.keyDown(document.querySelector('[data-resize-handle="sidebar"]')!, { key: "End" });
    expect(sidebarWidthPx()).toBe(600);

    fireEvent.keyDown(document.body, { key: "d" });
    await waitFor(() => expect(conversationPane()).not.toBeNull());
    // 1024 − 320 − 12 − 280 (the pane's minimum) = 412.
    expect(sidebarWidthPx()).toBe(412);
    expect(sidebarWidthPx() + conversationWidthPx() + 12).toBeLessThanOrEqual(1024 - 320);
  });

  it("budgets from the LAYOUT width, so a vertical scrollbar doesn't eat the dock", async () => {
    // `window.innerWidth` counts the scrollbar; the layout does not have it.
    // jsdom reports 0 for `clientWidth` (no layout engine), which is why the
    // implementation falls back to `innerWidth` — so this case states one.
    setViewportWidth(1024);
    Object.defineProperty(document.documentElement, "clientWidth", {
      value: 1009,
      configurable: true,
    });
    try {
      renderApp({ initialPr: fixtureRef });
      await waitFor(() => expect(conversationPane()).not.toBeNull());
      fireEvent.keyDown(document.querySelector('[data-resize-handle="sidebar"]')!, { key: "End" });
      // 1009 − 320 dock − 12 handles − 280 pane minimum = 397, not 412.
      expect(sidebarWidthPx()).toBe(397);
      expect(sidebarWidthPx() + conversationWidthPx() + HANDLES).toBe(1009 - DOCK_MIN);
    } finally {
      Reflect.deleteProperty(document.documentElement, "clientWidth");
    }
  });

  it("moves the pane's separator the way the arrow points, like the sidebar's", async () => {
    setViewportWidth(1600);
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(conversationPane()).not.toBeNull());
    const handle = document.querySelector('[data-resize-handle="inspector"]')!;
    // The pane's handle is on its LEFT edge, so ArrowRight moves that edge
    // right — narrowing it. (ArrowRight on the sidebar's right-edge handle
    // widens the sidebar; both move the separator rightwards.)
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(conversationWidthPx()).toBe(304);
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(conversationWidthPx()).toBe(336);
  });
});

// #11: closing the Conversation pane could change the page's content height
// across a vertical scrollbar's appear/disappear threshold — a Chrome
// classic (non-overlay) scrollbar changes `document.documentElement`'s
// `clientWidth` by ~15px with no `resize` event, and `useViewportWidth`
// re-clamps the side-column budgets from exactly that width, which can
// change the layout enough to flip the scrollbar right back: appear, shrink,
// disappear, grow, appear again, forever — the "shaking" the report
// describes.
//
// The real fix is structural and lives in `styles.css`: `html`/`body`/`#root`
// are `overflow: hidden`, so the document cannot scroll and no document
// scrollbar can appear, so `clientWidth` cannot move by a scrollbar's width in
// the first place (`styles.test.ts` pins that, and pins that no in-app
// scrolling region lost its scroller to it). These two functions are the
// belt-and-braces underneath it: `settleViewportWidth` holds the committed
// width against a scrollbar-sized delta that immediately reverses the previous
// one rather than chasing it, and `resyncViewportWidth` catches that held width
// back up once the DOM stops moving — without which a hold that no further
// observation follows leaves the budgets pinned to a width the DOM no longer
// has, forever.
const freshSettle = (
  committed: number,
): { committed: number; lastDelta: number; held: number | null; abandoned: number | null } => ({
  committed,
  lastDelta: 0,
  held: null,
  abandoned: null,
});

describe("viewport width flip guard (#11)", () => {
  it("commits the first scrollbar-sized delta but converges within two iterations against its reversal", () => {
    // Scrollbar appears: `clientWidth` drops by the scrollbar's ~15px. Nothing
    // yet to reverse, so it commits — iteration 1.
    let state = settleViewportWidth(freshSettle(1024), 1009);
    expect(state.committed).toBe(1009);
    expect(state.held).toBeNull();
    // Scrollbar disappears again — the exact reversal a real flip produces.
    // Caught, not chased: converged by iteration 2, the committed width has
    // already stopped moving. `held` records the raw width it was caught at.
    state = settleViewportWidth(state, 1024);
    expect(state.committed).toBe(1009);
    expect(state.held).toBe(1024);
    // A third flip (scrollbar re-appears) lands on the SAME committed value —
    // proof this is a converged state, not a one-off catch.
    state = settleViewportWidth(state, 1009);
    expect(state.committed).toBe(1009);
  });

  it("still tracks a real resize that happens to be scrollbar-sized, as long as it keeps going one direction", () => {
    let state = settleViewportWidth(freshSettle(1024), 1010);
    expect(state.committed).toBe(1010);
    // Another -14: the SAME direction as before, so this is a shrinking
    // window, not a flip — it commits too.
    state = settleViewportWidth(state, 996);
    expect(state.committed).toBe(996);
  });

  it("lets a real resize through right after catching a flip", () => {
    let state = settleViewportWidth(freshSettle(1024), 1009);
    state = settleViewportWidth(state, 1024); // the reversal: caught
    expect(state.committed).toBe(1009);
    // A genuine resize, far past scrollbar size, still goes through.
    state = settleViewportWidth(state, 1400);
    expect(state.committed).toBe(1400);
    expect(state.held).toBeNull();
  });

  // The A2 hole: a hold with no follow-up observation left `committed` stale
  // forever, so the same user action could land on two different real layouts
  // depending on which side of a flip the last observation fell.
  it("re-syncs a held width to the live one once the DOM has stopped moving", () => {
    let state = settleViewportWidth(freshSettle(1024), 1009);
    state = settleViewportWidth(state, 1024); // held: committed 1009, DOM 1024
    expect(state.committed).toBe(1009);
    expect(state.held).toBe(1024);
    // Two frames later the DOM still measures 1024 — the flip is over, so the
    // budgets stop being computed from a width that no longer exists.
    state = resyncViewportWidth(state, 1024);
    expect(state.committed).toBe(1024);
    expect(state.held).toBeNull();
    // …and the width it moved off is remembered, so it can't be re-adopted.
    expect(state.abandoned).toBe(1009);
  });

  it("refuses to re-sync back to the width it just left, so two alternating widths settle instead of trading places", () => {
    let state = settleViewportWidth(freshSettle(1024), 1009);
    state = settleViewportWidth(state, 1024);
    state = resyncViewportWidth(state, 1024); // adopted 1024, abandoned 1009
    // Adopting it flipped the scrollbar straight back: 1009 again. Recognized
    // as a flip (the carried-over `lastDelta` is what makes that possible) and
    // held rather than committed.
    state = settleViewportWidth(state, 1009);
    expect(state.committed).toBe(1024);
    expect(state.held).toBe(1009);
    // 1009 is now stable — but it is the width we just abandoned, so taking it
    // would be step one of the loop again. Stays put, however many times the
    // re-sync is armed: a fixed point, not a slower oscillation.
    state = resyncViewportWidth(state, 1009);
    expect(state.committed).toBe(1024);
    expect(resyncViewportWidth(state, 1009).committed).toBe(1024);
    expect(resyncViewportWidth(resyncViewportWidth(state, 1009), 1009).committed).toBe(1024);
    // And the refusal is specific to that one width — a genuine resize is not
    // caught up in it.
    expect(settleViewportWidth(state, 1600).committed).toBe(1600);
  });

  it("is a no-op when there is nothing held, or when the DOM came back on its own", () => {
    // Never held: `committed` already IS the live width, and a stray re-sync
    // must not move it (it is armed only after a hold, but the function is the
    // thing under test).
    const settled = settleViewportWidth(freshSettle(1024), 1400);
    expect(resyncViewportWidth(settled, 1200).committed).toBe(1400);
    // Held, then the DOM returned to the committed width by itself: nothing to
    // adopt, and the disagreement is simply forgotten (no `abandoned` record,
    // so a later genuine change to the other width is not blocked).
    let state = settleViewportWidth(freshSettle(1024), 1009);
    state = settleViewportWidth(state, 1024);
    state = resyncViewportWidth(state, 1009);
    expect(state.committed).toBe(1009);
    expect(state.held).toBeNull();
    expect(state.abandoned).toBeNull();
  });

  it("holds the sidebar's budget through a real ResizeObserver-driven flip, then catches it up to the DOM", async () => {
    setViewportWidth(1024);
    let fire: (() => void) | null = null;
    // Capture the observer watching `document.documentElement` specifically —
    // the one `useViewportWidth` installs. Other observers exist (each diff
    // pane watches its own scroll container, each split section its table
    // wrapper), and blindly keeping the LAST-constructed callback silently
    // pointed this test at whichever of those happened to mount last.
    class CapturingResizeObserver implements ResizeObserver {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element): void {
        if (target === document.documentElement) fire = () => this.callback([], this);
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = CapturingResizeObserver;
    Object.defineProperty(document.documentElement, "clientWidth", {
      value: 1024,
      configurable: true,
    });
    try {
      resetUi({ pr: fixtureRef, booted: true, conversationOpen: true });
      renderApp({ initialPr: fixtureRef });
      await waitFor(() => expect(conversationPane()).not.toBeNull());
      fireEvent.keyDown(document.querySelector('[data-resize-handle="sidebar"]')!, { key: "End" });
      const widthAt1024 = sidebarWidthPx();

      // Scrollbar appears (the Conversation pane closing, say, laid the
      // content out a touch taller): commits — the budget shrinks.
      act(() => {
        Object.defineProperty(document.documentElement, "clientWidth", {
          value: 1009,
          configurable: true,
        });
        fire?.();
      });
      const widthAt1009 = sidebarWidthPx();
      expect(widthAt1009).not.toBe(widthAt1024);

      // Scrollbar disappears again — held, not bounced back, in the very frame
      // the observation arrives. This is what stops the runaway loop: the
      // budget does not move, so it does not force the layout back across the
      // threshold that would flip the scrollbar again.
      act(() => {
        Object.defineProperty(document.documentElement, "clientWidth", {
          value: 1024,
          configurable: true,
        });
        fire?.();
      });
      expect(sidebarWidthPx()).toBe(widthAt1009);

      // No further observation ever arrives — the flip is simply over, with
      // `clientWidth` sitting at 1024 and the budget held at 1009's. Two
      // consecutive frames of a still width and the budget catches up to the
      // DOM, instead of staying pinned to a width the page no longer has for
      // the rest of the session (A2).
      await waitFor(() => expect(sidebarWidthPx()).toBe(widthAt1024));
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      Reflect.deleteProperty(document.documentElement, "clientWidth");
    }
  });
});

// The pane's shipped default, exercised where nothing has been persisted — the
// state most first-time users are in, and the one `resetUi` deliberately does
// not reproduce (it starts the pane closed so suites that aren't about the pane
// don't have to think about it).
describe("conversation pane, shipped default", () => {
  beforeEach(() => {
    resetUi({ pr: null, tabs: [], booted: false });
    resetUiState();
  });

  it("opens with the PR when nothing is saved", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(useUi.getState().conversationOpen).toBe(true);
    expect(conversationPane()).not.toBeNull();
  });

  it("does not take the keyboard when it merely boots open", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(conversationPane()).not.toBeNull());
    // Only an explicit toggle moves focus into the column (see
    // `conversationFocusNonce`) — booting open must leave the diff focusable.
    expect(document.activeElement).not.toBe(conversationPane());
  });

  it("never repeats the PR title inside the pane — the header (and the tab) already name it", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(conversationPane()).not.toBeNull());
    // The pane itself must not restate the title. The sessions menu
    // does carry it now (tab-identity design §6) — that is the point of the
    // label, and it is what makes an INACTIVE tab worth looking at — so the
    // assertion is scoped to the pane rather than counting the whole screen.
    expect(conversationPane()?.textContent).not.toContain("Add widgets");
    fireEvent.keyDown(document.body, { key: "t" });
    const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
    expect(popup.querySelector('[aria-label="octo/purr#7 — Add widgets"]')).toBeDefined();
  });

  it("keeps focus in the diff when switching to a tab whose pane is open", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(conversationPane()).not.toBeNull());
    // Explicitly opened in THIS tab, which does move focus…
    fireEvent.keyDown(document.body, { key: "d" });
    fireEvent.keyDown(document.body, { key: "d" });
    expect(document.activeElement).toBe(conversationPane());

    // …then a second tab, and back. The pane is open again, but the user never
    // asked to go there this time.
    act(() => openPr(otherRef));
    await waitFor(() => expect(useUi.getState().pr).toEqual(otherRef));
    // Focus is wherever the user left it in THIS tab — anywhere but the pane.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement) focused.blur();
    expect(document.activeElement).toBe(document.body);
    act(() => openPr(fixtureRef));
    await waitFor(() => expect(useUi.getState().conversationOpen).toBe(true));
    expect(document.activeElement).toBe(document.body);
  });
});
