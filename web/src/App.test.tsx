import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  BootPayload,
  NotesPayload,
  MergeBoxPayload,
  PrIdentity,
  PrRefPayload,
  ReviewPayload,
} from "@purr/api-types";

import { openInSplit, openPr, openPrBackground } from "./actions.ts";
import {
  emptyReview,
  fixtureRef,
  makeChecksPayload,
  makeComment,
  makeFile,
  makeMergeBox,
  makeRangeView,
  makeReview,
  makeSession,
  makeThread,
  onlineConnectivity,
  resetUi,
  seedRangeView,
  unchangedStatus,
} from "./test/fixtures.tsx";
import { resetDismissStackForTests } from "./lib/dismissStack.ts";
import { parseHash } from "./lib/hash.ts";
import { persistGlobal, readGlobal, resetUiState, restoreUiStateTransport } from "./lib/uiState.ts";
import {
  connectivityKey,
  notesKey,
  mergeBoxKey,
  reviewKey,
  sessionKey,
  statusKey,
} from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { closeTab, setActivePanel, showLanding, useUi } from "./store.ts";
import { openComposer } from "./components/DiffPane.tsx";
import {
  App,
  columnBudget,
  resyncViewportWidth,
  SessionLoadingView,
  settleViewportWidth,
} from "./App.tsx";

const sidebarWidthVar = (): string =>
  document.querySelector<HTMLElement>(".sidebar")!.style.getPropertyValue("--sidebar-width");

const sidebarSplitVar = (): string =>
  document.querySelector<HTMLElement>(".sidebar")!.style.getPropertyValue("--sidebar-split");

/** `.sidebar.getBoundingClientRect()` is unmocked-zero in jsdom; stub a fixed layout. */
const stubSidebarRect = (): void => {
  const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
  vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 260, 600));
};

/** A second PR (with its own seeded session) for multi-tab scenarios. */
const otherRef: PrRefPayload = { owner: "octo", repo: "widgets", number: 3 };

/**
 * The landing/dashboard's own probe, replacing the old static "No pull
 * request open" line (removed along with the wordmark — both predated the
 * dashboard, see `Landing.tsx`'s doc). The involvement filter group renders
 * unconditionally, before the table's own loading/data state settles, so
 * this is reliable even against an unseeded or hanging `pr-browse` fetch.
 */
const onLanding = (): HTMLElement => screen.getByRole("group", { name: "Involvement" });

/**
 * The HEADER's PR title — the "we are inside the PR view" probe every routing
 * case here uses. Named by its own node rather than by text alone because the
 * tab strip's label now carries the same title (tab-identity design §6), which
 * makes a bare `getByText("Add widgets")` ambiguous.
 */
const prTitle = (): HTMLElement => screen.getByText("Add widgets", { selector: ".pr-title-text" });

/** Every currently-open modal overlay (the finder dialog, Settings) — for
 * asserting that at most ONE is ever mounted at a time. */
const dialogs = (): NodeListOf<Element> => document.querySelectorAll('[role="dialog"]');

/** Every mounted `BusyAnnouncer` (Spinner.tsx) — for asserting there is
 * ever only ONE shared live region, not one hand-copied per branch. Keyed on
 * that component's OWN class: `[role=status].visually-hidden` alone is the
 * shape of every hidden live region in the app (the PR tab strip has one for
 * its reorder announcements), and matched them all. */
const busyAnnouncers = (): NodeListOf<Element> =>
  document.querySelectorAll('[role="status"].busy-announcer');

const renderApp = (
  boot: Omit<BootPayload, "currentRepo" | "viewer" | "historyPolicy"> & Partial<BootPayload>,
  /** The fixture PR's review — a case that needs threads (the inbox) passes its own. */
  review: ReviewPayload = emptyReview,
  /** Seeds `GET .../merge` for the fixture PR — omit and the merge box (the
   * Conversation pane's sticky footer) renders nothing, unaffected. */
  mergeBox?: MergeBoxPayload,
): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["boot"], {
    currentRepo: null,
    viewer: null,
    historyPolicy: "eager",
    ...boot,
  } satisfies BootPayload);
  client.setQueryData(["recent-prs"], { prs: [] });
  client.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(reviewKey(fixtureRef), review);
  if (mergeBox) client.setQueryData(mergeBoxKey(fixtureRef), mergeBox);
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

/**
 * Renders the app with everything seeded EXCEPT the PRs' sessions, so the session
 * query is the only one that reaches the network — its failure is what these
 * tests are about, and a successful retry then has exactly one endpoint to
 * satisfy rather than the whole header's worth.
 */
const renderAppNoSessions = (): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["boot"], {
    initialPr: null,
    currentRepo: null,
    viewer: null,
    historyPolicy: "eager",
  } satisfies BootPayload);
  client.setQueryData(["recent-prs"], { prs: [] });
  client.setQueryData(connectivityKey, onlineConnectivity);
  for (const ref of [fixtureRef, otherRef]) {
    client.setQueryData(reviewKey(ref), emptyReview);
    client.setQueryData(notesKey(ref), { notes: [] } satisfies NotesPayload);
    client.setQueryData(statusKey(ref), unchangedStatus);
  }
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
};

describe("App routing", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("shows the landing when the server pre-opened nothing", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    expect(useUi.getState().pr).toBeNull();
  });

  it("navigates into the PR the server pre-opened at launch", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(prTitle()).toBeDefined();
  });

  it("stays on the landing after closing the last tab of a deep-link boot", async () => {
    // Booted straight into a PR via #pr= — the boot fast path never ran. It
    // must not fire (and reopen the pre-opened PR) when the last tab closes.
    resetUi({ pr: fixtureRef, booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());

    act(() => closeTab(fixtureRef));
    await waitFor(() => expect(onLanding()).toBeDefined());
    // Give a wrongly re-enabled boot query a beat to (not) reopen the PR.
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().tabs).toEqual([]);
  });
});

describe("non-blocking open", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("keeps the UI responsive while a session build hangs", async () => {
    // Every unseeded fetch hangs forever — a cold auto-clone in progress.
    const fetchMock = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    try {
      renderApp({ initialPr: null });
      await waitFor(() => expect(onLanding()).toBeDefined());
      // The finder is a modal now — open it (⌘K), then paste a PR URL and
      // let Enter take the Open row. Named, not the bare role query: the
      // dashboard's own sort <select>s are ALSO `combobox`-role in
      // testing-library's aria mapping.
      fireEvent.keyDown(document.body, { key: "k", metaKey: true });
      const combo = screen.getByRole("combobox", { name: "Open a pull request" });
      fireEvent.change(combo, { target: { value: "https://github.com/slow/repo/pull/1" } });
      fireEvent.keyDown(combo, { key: "Enter" });
      // The selector is gone and the tab exists at once, in a loading state.
      await waitFor(() => expect(screen.getByText(/Opening slow\/repo#1/)).toBeDefined());
      expect(screen.queryByRole("combobox")).toBeNull();
      expect(useUi.getState().tabs).toEqual([{ owner: "slow", repo: "repo", number: 1 }]);
      expect(fetchMock).toHaveBeenCalled(); // its session GET is hanging right now
      // Everything else stays interactive: another tab opens and switches.
      act(() => openPr(fixtureRef));
      await waitFor(() => expect(prTitle()).toBeDefined());
      // And switching back to the still-building tab shows its loading state.
      act(() => openPr({ owner: "slow", repo: "repo", number: 1 }));
      await waitFor(() => expect(screen.getByText(/Opening slow\/repo#1/)).toBeDefined());
      // Both tabs live in the strip throughout.
      expect(useUi.getState().tabs).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/**
 * The hint's wording depends on the run's history policy, which rides
 * `/api/boot` — so this view needs a client with that seeded. `eager` is the
 * policy under which a first open really IS a whole-repository clone.
 */
const renderLoading = (
  historyPolicy: BootPayload["historyPolicy"] = "eager",
  pr = { owner: "slow", repo: "repo", number: 1 },
): ReturnType<typeof render> => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["boot"], {
    initialPr: null,
    currentRepo: null,
    viewer: null,
    historyPolicy,
  } satisfies BootPayload);
  return render(
    <QueryClientProvider client={client}>
      <SessionLoadingView pr={pr} />
    </QueryClientProvider>,
  );
};

describe("App before its route settles", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows the kraken splash while /api/boot is still deciding, not a blank screen", () => {
    resetUi({ pr: null, tabs: [] });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Starting purr…");
    expect(status.querySelector('[style*="--kraken-sprite"]')).toBeTruthy();
  });
});

describe("SessionLoadingView (the cold-clone hint)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("under the shallow default, names the PR fetch rather than a clone", () => {
    renderLoading("after-open");
    expect(
      screen.getByText(
        /Fetching this PR's commits — the repo's full history downloads afterwards\./,
      ),
    ).toBeDefined();
    // The elapsed-time escalation is an `eager`-only story: there is no
    // minute-long clone to warn about when the open is one depth-limited fetch.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.queryByText(/Cloning the repo/)).toBeNull();
  });

  it("shows the kraken loader inside its status line instead of the small spinner", () => {
    // A cold open can take a minute: the one wait long enough for the full
    // rise / breathe / sink loop to play out, so it gets the icon loader.
    renderLoading("after-open");
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Opening slow/repo#1…");
    expect(status.querySelector(".spinner")).toBeNull();
    expect(status.querySelector('[style*="--kraken-sprite"]')).toBeTruthy();
    // The full loop, bubbles first: this wait is long enough to see all of it.
    expect(
      status
        .querySelector<HTMLElement>('[style*="--kraken-sprite"]')
        ?.style.getPropertyValue("--kraken-delay"),
    ).toBe("0ms");
  });

  it("starts with the generic hint and swaps to naming the clone after 5s", () => {
    // The server exposes no build-progress stage for a session that is
    // still building (see this component's own doc in App.tsx) — elapsed
    // time is the only signal available, so a build still running 5s in
    // gets a more specific hint instead of the same generic line for the
    // whole duration of a potentially minute-long cold clone.
    renderLoading();
    expect(screen.getByText(/Opening slow\/repo#1…/)).toBeDefined();
    expect(screen.getByText(/First open of a repo may clone it in the background\./)).toBeDefined();
    expect(screen.queryByText(/Cloning the repo/)).toBeNull();

    act(() => {
      vi.advanceTimersByTime(4999);
    });
    expect(screen.queryByText(/Cloning the repo/)).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(
      screen.getByText(/Cloning the repo — first open of a repo can take a minute\./),
    ).toBeDefined();
    expect(screen.queryByText(/First open of a repo may clone/)).toBeNull();
  });

  it("resets the delay when the tab switches to a DIFFERENT still-building PR", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(["boot"], {
      initialPr: null,
      currentRepo: null,
      viewer: null,
      historyPolicy: "eager",
    } satisfies BootPayload);
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <SessionLoadingView pr={{ owner: "slow", repo: "repo", number: 1 }} />
      </QueryClientProvider>,
    );
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText(/Cloning the repo/)).toBeDefined();

    rerender(
      <QueryClientProvider client={client}>
        <SessionLoadingView pr={{ owner: "slow", repo: "repo", number: 2 }} />
      </QueryClientProvider>,
    );
    expect(screen.getByText(/First open of a repo may clone/)).toBeDefined();
    expect(screen.queryByText(/Cloning the repo/)).toBeNull();
  });

  it("announces the opening text as a single live status region", () => {
    renderLoading();
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toBe("Opening slow/repo#1…");
  });
});

const changeHash = (hash: string): void => {
  history.replaceState(null, "", hash || " ");
  fireEvent(window, new HashChangeEvent("hashchange"));
};

describe("selector shortcut", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("toggles on plain ⌘K but leaves extra-modifier combos to the browser", async () => {
    // Inside a PR view — ⌘K behaves identically from the landing now that the
    // finder is dialog-only (see the case below), so there is nothing surface-
    // specific left to call out here.
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    fireEvent.keyDown(document.body, { key: "k", metaKey: true, shiftKey: true });
    expect(useUi.getState().activeModal).toBeNull();
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, altKey: true });
    expect(useUi.getState().activeModal).toBeNull();
    fireEvent.keyDown(document.body, { key: "K", metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");
  });

  /**
   * The behavioral ask this whole change is about: the finder used to be
   * embedded inline at the top of the landing, and ⌘K there was consumed as a
   * "focus the box" request rather than opening anything (see the removed
   * `PrSelector.tsx` inline-focus effect's old call site in `Landing.tsx`).
   * Now the landing has no embedded finder at all — ⌘K opens the exact same
   * `dialog` overlay a PR view gets.
   */
  it("opens the dialog finder from the landing on ⌘K — never an inline box", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    expect(document.querySelector(".pr-selector-overlay")).toBeNull();
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");
    expect(document.querySelector(".pr-selector-overlay")).not.toBeNull();
    expect(screen.getByRole("combobox", { name: "Open a pull request" })).toBeDefined();
  });

  it("opens the same dialog from the dashboard toolbar's search button", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Open a pull request" }));
    expect(useUi.getState().activeModal).toBe("selector");
    expect(document.querySelector(".pr-selector-overlay")).not.toBeNull();
  });

  /**
   * Live review (F2): the dialog had no focus-restore at all — closing it
   * (Escape, here) dropped focus to `<body>` instead of back to whatever
   * opened it, which for a keyboard user is losing your place on the page.
   */
  it("restores focus to the toolbar search button once the dialog closes", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    const searchButton = screen.getByRole("button", { name: "Open a pull request" });
    searchButton.focus();
    expect(document.activeElement).toBe(searchButton);
    fireEvent.click(searchButton);
    expect(useUi.getState().activeModal).toBe("selector");
    // Focus moved INTO the dialog (the input's own `autoFocus`).
    expect(document.activeElement).toBe(
      screen.getByRole("combobox", { name: "Open a pull request" }),
    );
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().activeModal).toBeNull();
    expect(document.activeElement).toBe(searchButton);
  });
});

describe("settings shortcut", () => {
  beforeEach(() => resetUi({ pr: fixtureRef, booted: false }));

  it("toggles Settings on plain ⌘, but leaves extra-modifier combos to the browser", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    fireEvent.keyDown(document.body, { key: ",", metaKey: true, shiftKey: true });
    expect(useUi.getState().activeModal).toBeNull();
    fireEvent.keyDown(document.body, { key: ",", ctrlKey: true, altKey: true });
    expect(useUi.getState().activeModal).toBeNull();
    fireEvent.keyDown(document.body, { key: ",", metaKey: true });
    expect(useUi.getState().activeModal).toBe("settings");
    fireEvent.keyDown(document.body, { key: ",", metaKey: true });
    expect(useUi.getState().activeModal).toBeNull();
  });
});

/**
 * Live review (F1, verified live): `App.tsx`'s `pr === null` branch never
 * mounted `<SettingsModal/>` at all, so the cogwheel's `onClick` set
 * `settingsOpen` and nothing rendered — a dead button. `⌘,` was ALSO dead
 * there because `useKeyboard(ready)` had it gated behind `ready`, which is
 * `false` on the landing. Neither is PR-content, so both now live above
 * that gate; `?`/Help gets the same fix for the same reason.
 */
describe("Settings and Help work with no PR open", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("the landing's cogwheel opens the Settings dialog", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeDefined();
  });

  it("⌘, opens the Settings dialog from the landing", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    fireEvent.keyDown(document.body, { key: ",", metaKey: true });
    expect(useUi.getState().activeModal).toBe("settings");
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeDefined();
  });

  it("? opens Help from the landing", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    fireEvent.keyDown(document.body, { key: "?", shiftKey: true });
    expect(useUi.getState().activeModal).toBe("help");
    expect(screen.getByText("Keyboard")).toBeDefined();
  });

  it("? opens Help while a checkbox has focus, but not while a text field does", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    const box = document.createElement("input");
    box.type = "checkbox";
    const field = document.createElement("input");
    document.body.append(box, field);
    try {
      fireEvent.keyDown(field, { key: "?", shiftKey: true });
      expect(useUi.getState().activeModal).toBeNull();
      fireEvent.keyDown(box, { key: "?", shiftKey: true });
      expect(useUi.getState().activeModal).toBe("help");
    } finally {
      box.remove();
      field.remove();
    }
  });
});

/**
 * Live review, second pass (F1, verified live): `useKeyboard`'s ⌘,/`?`
 * handlers never checked `selectorOpen`, so pressing ⌘, while the finder
 * dialog was open stacked Settings on top of it — two `[role="dialog"]`
 * elements, two backdrops, two document-level Tab-traps fighting each
 * other. `toggleExclusiveModal`/`openExclusiveModal` (store.ts) close
 * whichever of {finder, Settings, Help} was open before opening another.
 *
 * Third review pass (F2, structural): the three are now ONE field,
 * `activeModal`, not three independent booleans — `resetUi({ selectorOpen:
 * true, settingsOpen: true })` used to compile and render two dialogs; it
 * is now a type error, not merely a convention violation these tests catch
 * at runtime. The runtime assertions below stay, as a behavioral guard.
 */
describe("only one modal overlay is ever open at a time", () => {
  beforeEach(() => {
    resetUi({ pr: null, booted: false });
    resetDismissStackForTests();
  });

  it("⌘, while the finder is open closes it and opens Settings instead of stacking", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Open a pull request" }));
    const combobox = screen.getByRole("combobox", { name: "Open a pull request" });
    expect(dialogs()).toHaveLength(1);
    fireEvent.keyDown(combobox, { key: ",", metaKey: true });
    expect(useUi.getState().activeModal).toBe("settings");
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]).toBe(screen.getByRole("dialog", { name: "Settings" }));
  });

  it("⌘K while Settings is open closes it and opens the finder instead of stacking", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(dialogs()).toHaveLength(1);
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]).toBe(screen.getByRole("dialog", { name: "Open a pull request" }));
  });

  it("? while the finder is open closes it and opens Help instead of stacking", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Open a pull request" }));
    expect(useUi.getState().activeModal).toBe("selector");
    fireEvent.keyDown(document.body, { key: "?", shiftKey: true });
    expect(useUi.getState().activeModal).toBe("help");
    // Help is a bare panel (Help.tsx), not a `role="dialog"` — the finder's
    // own dialog is what must be gone.
    expect(document.querySelector(".pr-selector-overlay")).toBeNull();
    expect(screen.getByText("Keyboard")).toBeDefined();
  });

  it("cannot express two open modals at once — activeModal only ever names one", () => {
    // The structural half of F2: this used to be `resetUi({ selectorOpen:
    // true, settingsOpen: true })`, which compiled and rendered two
    // dialogs. `activeModal` is a single field, so there is no override
    // shape left that could ask for both.
    resetUi({ pr: null, booted: false, activeModal: "selector" });
    expect(useUi.getState().activeModal).toBe("selector");
    resetUi({ pr: null, booted: false, activeModal: "settings" });
    expect(useUi.getState().activeModal).toBe("settings");
  });

  /**
   * The tab strip's "+" (PrTabs.tsx) is a separate opener from the toolbar's
   * search button and the cogwheel — its own regression surface. It already
   * routes through `openExclusiveModal` rather than a bare `selectorOpen:
   * true`, but nothing here proved it; with `activeModal` as a single
   * field (F2), a future revert to the bare form is a type error, but this
   * still exercises the real button end to end.
   */
  it("Settings open, then opening the finder opens the finder instead of stacking", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    fireEvent.keyDown(document.body, { key: ",", metaKey: true });
    expect(useUi.getState().activeModal).toBe("settings");
    expect(dialogs()).toHaveLength(1);
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");
    expect(dialogs()).toHaveLength(1);
    expect(dialogs()[0]).toBe(screen.getByRole("dialog", { name: "Open a pull request" }));
  });
});

/**
 * Whole-batch review (C1): the finder and Help used to handle Escape ONLY
 * in their own listener — the finder's input `onKeyDown` (bubble phase),
 * Help via this file's global keymap (also bubble phase) — never through
 * the shared dismiss stack (`lib/dismissStack.ts`) `SettingsModal` already
 * used correctly. The stack consumes Escape at document CAPTURE with
 * `stopPropagation`, so ANY other already-open dismissible (a tooltip, the
 * merge box's editor-collapse) ate the same keystroke first, and the
 * finder/Help never saw it at all. `useModalDismiss` (lib/useModalDismiss.ts)
 * is the fix, used by all three now.
 */
describe("the finder and Help share the dismiss stack with other popovers", () => {
  beforeEach(() => resetDismissStackForTests());

  it("merge editor expanded + ⌘K + Escape → the finder closes, the editor stays expanded", async () => {
    resetUi({ pr: null, tabs: [], booted: false });
    resetUiState();
    renderApp({ initialPr: fixtureRef }, emptyReview, makeMergeBox());
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    await waitFor(() => expect(useUi.getState().conversationOpen).toBe(true));

    const startButton = await screen.findByRole("button", { name: /Squash and merge/ });
    fireEvent.click(startButton);
    // Step 1 → step 2: the editor is expanded, and its OWN collapse is now
    // the topmost dismissible (MergeBox.tsx's own `pushDismissible`).
    expect(document.querySelector(".merge-confirm")).not.toBeNull();

    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");

    // Before the fix, this Escape reached the CAPTURE-phase stack's topmost
    // entry — the editor's collapse, pushed BEFORE the finder ever opened —
    // and the finder (registered nowhere) never saw it. Now the finder's
    // OWN registration is topmost (pushed when it opened, after the
    // editor's), so Escape peels it off first.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().activeModal).toBeNull();
    expect(document.querySelector(".merge-confirm")).not.toBeNull();
  });

  it("a hover-open tooltip + ⌘K + Escape → the finder closes, the tooltip stays open", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    const refreshButton = screen.getByRole("button", { name: "Refresh" });

    vi.useFakeTimers();
    try {
      // A hover, not a focus/click: the repro is a pointer RESTING on a
      // trigger — ⌘K moves keyboard focus into the finder without ever
      // moving the mouse, so a hover-opened tooltip stays open underneath.
      fireEvent.mouseEnter(refreshButton);
      act(() => {
        vi.advanceTimersByTime(400); // useTooltip's default hover-intent delay
      });
      expect(document.querySelector('[role="tooltip"]')).not.toBeNull();

      fireEvent.keyDown(document.body, { key: "k", metaKey: true });
      expect(useUi.getState().activeModal).toBe("selector");
      expect(document.querySelector('[role="tooltip"]')).not.toBeNull();

      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(useUi.getState().activeModal).toBeNull();
      expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Help + Escape with a tooltip open → Help closes, the tooltip stays open", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    const refreshButton = screen.getByRole("button", { name: "Refresh" });

    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(refreshButton);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(document.querySelector('[role="tooltip"]')).not.toBeNull();

      fireEvent.keyDown(document.body, { key: "?", shiftKey: true });
      expect(useUi.getState().activeModal).toBe("help");

      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(useUi.getState().activeModal).toBeNull();
      expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Live review, second pass (F2, verified live): the session-error and
 * session-building branches never mounted `<Help/>`/`<SettingsModal/>`
 * either — `⌘,`/`?` set the (global) store flag with nothing to show it,
 * and Settings/Help then popped open minutes later once the session
 * resolved into the full view, which DOES mount them. Fixed structurally:
 * `App.tsx` now mounts both ONCE, wrapping all four branches, so no branch
 * can omit them.
 */
describe("Settings/Help are mounted even while a session is still building or failed", () => {
  it("⌘, opens the Settings dialog during SessionLoadingView (a session that never resolves)", async () => {
    const fetchMock = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    try {
      resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(screen.getByText(/Opening octo\/purr#7/)).toBeDefined());
      fireEvent.keyDown(document.body, { key: ",", metaKey: true });
      expect(useUi.getState().activeModal).toBe("settings");
      expect(screen.getByRole("dialog", { name: "Settings" })).toBeDefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("? opens Help while a session failed with a TRANSIENT error (the retry view)", async () => {
    // Transient (offline), not a permanent 4xx: a permanent failure's escape
    // hatch (`useSessionErrorEscape`) closes the tab a tick later, which
    // would race this test back to the landing before the assertion runs.
    // The retry view for a transient failure stays up indefinitely — see
    // "a gh timeout stays retryable rather than closing anything" below,
    // the same fixture shape this case borrows.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(offlineResponse())),
    );
    try {
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
      fireEvent.keyDown(document.body, { key: "?", shiftKey: true });
      expect(useUi.getState().activeModal).toBe("help");
      expect(screen.getByText("Keyboard")).toBeDefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/**
 * Live review (loading-indicator pass, folded into the F2 structural fix):
 * `<BusyAnnouncer/>` was hand-copied into EACH of the four branches
 * independently before `mainContent` + the shared wrapper — a duplicate
 * live region means two screen-reader announcements for the same busy
 * state. One assertion per branch, directly against the DOM.
 */
describe("BusyAnnouncer mounts exactly once, in every branch", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("on the landing", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    expect(busyAnnouncers()).toHaveLength(1);
  });

  it("in the full PR view", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(busyAnnouncers()).toHaveLength(1);
  });

  it("in the session-building (SessionLoadingView) branch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    try {
      resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(screen.getByText(/Opening octo\/purr#7/)).toBeDefined());
      expect(busyAnnouncers()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("in the session-error (retry) branch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(offlineResponse())),
    );
    try {
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
      expect(busyAnnouncers()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("single-key hotkeys ignore modifiers", () => {
  beforeEach(() => resetUi({ pr: fixtureRef, booted: false, focusLine: null }));

  it("doesn't open the comment composer for ⌘C/Ctrl+C — those are copy, not the c binding", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    act(() => useUi.setState({ focusLine: "LEFT:1" }));

    fireEvent.keyDown(document.body, { key: "c", metaKey: true });
    expect(useUi.getState().composer).toBeNull();
    fireEvent.keyDown(document.body, { key: "c", ctrlKey: true });
    expect(useUi.getState().composer).toBeNull();

    // The plain keystroke still opens it.
    fireEvent.keyDown(document.body, { key: "c" });
    expect(useUi.getState().composer).not.toBeNull();
  });

  it("still opens help on a plain ?, which is shift+/ — shiftKey alone isn't blocked", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(useUi.getState().activeModal).toBeNull();
    fireEvent.keyDown(document.body, { key: "?", shiftKey: true });
    expect(useUi.getState().activeModal).toBe("help");
  });

  it("leaves other modified single-key combos (⌥V, Ctrl+X…) to the browser/OS", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(useUi.getState().view).toBe("unified");
    fireEvent.keyDown(document.body, { key: "v", altKey: true });
    expect(useUi.getState().view).toBe("unified");
    const before = useUi.getState().context;
    fireEvent.keyDown(document.body, { key: "x", ctrlKey: true });
    expect(useUi.getState().context).toBe(before);
    // Plain keystrokes still work.
    fireEvent.keyDown(document.body, { key: "v" });
    expect(useUi.getState().view).toBe("split");
  });

  it("still fires bindings typed via AltGr (layouts where [ or ] are AltGr combos)", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(useUi.getState().view).toBe("unified");
    // AltGr on Windows reports ctrlKey+altKey plus the AltGraph modifier state
    // (EventModifierInit's modifierAltGraph drives getModifierState in the DOM).
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "v",
        ctrlKey: true,
        altKey: true,
        modifierAltGraph: true,
        bubbles: true,
      }),
    );
    expect(useUi.getState().view).toBe("split");
  });
});

describe("hash navigation", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));
  afterEach(() => {
    history.replaceState(null, "", " ");
  });

  it("re-routes into a PR and back to the landing on hashchange", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());

    changeHash("#pr=octo/purr/7");
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(prTitle()).toBeDefined();

    changeHash("");
    await waitFor(() => expect(useUi.getState().pr).toBeNull());
    expect(onLanding()).toBeDefined();
  });

  // A link to another file of the open PR (pasted, clicked, or the browser's
  // back/forward) changes the hash in place: it must move the pane there, not
  // be ignored until something rewrites the hash back to the old file.
  it("follows a hash change to another file of the same PR, and to its folder", async () => {
    localStorage.clear();
    history.replaceState(null, "", "#pr=octo/purr/7&file=src%2Fwidget.ts");
    resetUi({ pr: fixtureRef, booted: false });
    renderApp({ initialPr: null });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    expect(useUi.getState().path).toBe("src/widget.ts");

    changeHash("#pr=octo/purr/7&file=README.md");
    await waitFor(() => expect(useUi.getState().path).toBe("README.md"));
    expect(parseHash(location.hash).file).toBe("README.md");

    changeHash("#pr=octo/purr/7&file=src%2Fwidget.ts&dir=src");
    await waitFor(() => expect(useUi.getState().dir).toBe("src"));
    expect(useUi.getState().path).toBe("src/widget.ts");

    // A file the PR does not have is not a place to go: the pane stays.
    changeHash("#pr=octo/purr/7&file=nope.ts");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("follows a hash change to another file of a loaded range", async () => {
    localStorage.clear();
    history.replaceState(null, "", "#pr=octo/purr/7&file=src%2Fwidget.ts");
    resetUi({ pr: fixtureRef, booted: false });
    renderApp({ initialPr: null });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    const range = `${"c".repeat(40)}..${"d".repeat(40)}`;
    seedRangeView(
      queryClient,
      fixtureRef,
      range,
      makeRangeView({ files: [makeFile("src/x.ts"), makeFile("src/y.ts")] }),
    );
    changeHash(`#pr=octo/purr/7&file=src%2Fx.ts&commit=${range}`);
    await waitFor(() => expect(useUi.getState().scope).toBe(range));
    changeHash(`#pr=octo/purr/7&file=src%2Fy.ts&commit=${range}`);
    await waitFor(() => expect(useUi.getState().path).toBe("src/y.ts"));
  });

  it("keeps the hash on the active tab and the active panel's file", async () => {
    localStorage.clear();
    renderApp({ initialPr: fixtureRef });
    // Boot picks the first unreviewed file in the pre-opened PR.
    await waitFor(() => expect(parseHash(location.hash).file).toBe("src/widget.ts"));

    // Splitting a second file makes the new panel (and so the hash) active.
    act(() => openInSplit("README.md"));
    await waitFor(() => expect(parseHash(location.hash).file).toBe("README.md"));

    // Switching the active panel switches the hash back.
    const first = useUi.getState().panels.panels[0]!.id;
    act(() => setActivePanel(first));
    await waitFor(() => expect(parseHash(location.hash).file).toBe("src/widget.ts"));

    // A second PR tab: the hash follows the active tab and its own file pick.
    act(() => openPr(otherRef));
    await waitFor(() => expect(parseHash(location.hash).pr).toEqual(otherRef));
    await waitFor(() => expect(parseHash(location.hash).file).toBe("src/widget.ts"));

    // Back to the first tab: its file selection was preserved.
    act(() => openPr(fixtureRef));
    await waitFor(() => expect(parseHash(location.hash).pr).toEqual(fixtureRef));
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().panels.panels).toHaveLength(2);
  });

  it("boots a dir= deep link into folder view, with file= as the active section", async () => {
    localStorage.clear();
    history.replaceState(null, "", "#pr=octo/purr/7&file=src%2Fwidget.ts&dir=src");
    resetUi({ pr: fixtureRef, booted: false });
    renderApp({ initialPr: null });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    expect(useUi.getState().dir).toBe("src");
    expect(useUi.getState().path).toBe("src/widget.ts");
    // The re-synced hash keeps expressing the folder view.
    await waitFor(() => expect(parseHash(location.hash).dir).toBe("src"));
  });

  it("boots an old file=-only link into single-file view (dir precedence)", async () => {
    localStorage.clear();
    history.replaceState(null, "", "#pr=octo/purr/7&file=README.md");
    resetUi({ pr: fixtureRef, booted: false });
    renderApp({ initialPr: null });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    expect(useUi.getState().dir).toBeNull();
    expect(useUi.getState().path).toBe("README.md");
  });

  it("ignores a dir= naming a folder with no visible files, falling back to single-file boot", async () => {
    localStorage.clear();
    history.replaceState(null, "", "#pr=octo/purr/7&dir=nonexistent");
    resetUi({ pr: fixtureRef, booted: false });
    renderApp({ initialPr: null });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    expect(useUi.getState().dir).toBeNull();
    // Ordinary pick: the first unreviewed file.
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("falls back to the landing with a toast when a PR cannot be opened", async () => {
    // A PERMANENT failure, reported the way the server reports one: a 4xx with a
    // body. purr answers a ref it cannot resolve with a 400/404; a 5xx means a
    // `gh`/git call it depends on failed, which is transient — as is a bare fetch
    // rejection (the server itself not answering). Both are covered below.
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: "no such pull request" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
        ),
      ),
    );
    try {
      resetUi({ pr: { owner: "bad", repo: "repo", number: 1 }, booted: false });
      renderApp({ initialPr: null });
      await waitFor(() => expect(useUi.getState().pr).toBeNull());
      expect(screen.getByText(/Could not open bad\/repo#1/).textContent).toContain(
        "no such pull request",
      );
      expect(onLanding()).toBeDefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** A 503 + `offline: true` — exactly what every guarded server route returns. */
const offlineResponse = (): Response =>
  new Response(JSON.stringify({ error: "You're offline — GitHub is unreachable", offline: true }), {
    status: 503,
    headers: { "content-type": "application/json" },
  });

/** A JSON error response with a chosen status — how purr reports a real failure. */
const errorResponse = (status: number, error: string): Response =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json" },
  });

/** An ownership answer (review-revision spec §2.5): a status, a code and the server's message. */
const ownershipResponse = (status: number, code: string, error: string): Response =>
  new Response(JSON.stringify({ error, code }), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A recorded PUT body as a plain record — UI-state patches are always JSON objects. */
const asPatch = (body: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(body);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? { ...parsed }
    : {};
};

/**
 * Relaunching while GitHub (or purr's own server) is unreachable used to close
 * the active restored tab, activate its neighbour, fail that one for the same
 * reason, and cascade until `tabs` was empty — at which point the store's
 * persistence subscription wrote the empty strip to durable storage and the saved
 * session was gone for good. Being offline is not a verdict on a PR.
 */
/** The server's `clone_busy` 503 — a 5xx that is neither a failure nor an offline. */
const cloneBusyResponse = (): Response =>
  new Response(
    JSON.stringify({
      error:
        "This repo's history download is finishing and is using the clone right now — it will be available as soon as that finishes, or stop the download in Settings → Storage.",
      code: "clone_busy",
    }),
    { status: 503, headers: { "content-type": "application/json" } },
  );

/** `GET /api/storage/clone/:owner/:repo`, mid-finisher or done. */
const clonePayloadFor = (finishing: boolean): unknown => ({
  repo: "octo/purr",
  state: finishing ? "deepening" : "full",
  progress: null,
  error: null,
  failure: null,
  bytes: 1024,
  remoteBytes: null,
  finishing,
  updatedAt: null,
});

describe("an unreachable GitHub never destroys the tab strip", () => {
  it("keeps every restored tab open, and persists no empty strip", async () => {
    restoreUiStateTransport();
    const writes: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_path: string, options?: RequestInit) => {
        if (options?.method === "PUT") {
          if (typeof options.body === "string") writes.push(asPatch(options.body));
          return Promise.resolve(new Response("{}"));
        }
        return Promise.resolve(offlineResponse());
      }),
    );
    try {
      // Two tabs restored from the saved session; neither has a seeded session.
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());

      // Both tabs are still there, and the active one is still the active one.
      expect(useUi.getState().tabs).toEqual([fixtureRef, otherRef]);
      expect(useUi.getState().pr).toEqual(otherRef);
      expect(screen.getByText(/GitHub is unreachable/)).toBeDefined();

      // Give the debounce every chance to write something.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
      const emptied = writes.filter(
        (patch) => Array.isArray(patch.tabs) && patch.tabs.length === 0,
      );
      expect(emptied).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  /**
   * `clone_busy`: not offline, not a failure. The repo's history download is in
   * its finishing fetch and holds the clone, so nothing was attempted — the same
   * build works the moment that fetch ends. Two things have to be true: the copy
   * has to name what is actually happening (it is a 5xx, so the offline sentence
   * was what a user saw), and purr has to notice by itself that it is over.
   */
  describe("a session blocked by the repo's own history download", () => {
    it("says so — never `GitHub is unreachable` — and retries itself when the finisher ends", async () => {
      let finishing = true;
      const fetchSpy = vi.fn((path: string) => {
        if (path.includes("/api/storage/clone")) {
          return Promise.resolve(new Response(JSON.stringify(clonePayloadFor(finishing))));
        }
        if (path.includes("/session")) {
          return Promise.resolve(
            finishing ? cloneBusyResponse() : new Response(JSON.stringify(makeSession())),
          );
        }
        return Promise.resolve(new Response("{}"));
      });
      vi.stubGlobal("fetch", fetchSpy);
      try {
        resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: false });
        renderAppNoSessions();
        await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
        // The tab survives (a 5xx is transient) and the hint names the download.
        expect(useUi.getState().tabs).toEqual([fixtureRef]);
        expect(screen.getByText(/history download is finishing/)).toBeDefined();
        expect(screen.queryByText(/GitHub is unreachable/)).toBeNull();

        // The clone route reports the finisher done; nobody clicks anything.
        finishing = false;
        // The clone route is polled once a second while the finisher runs, so
        // this needs more than one interval's worth of patience.
        await waitFor(() => expect(prTitle()).toBeDefined(), { timeout: 5_000 });
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it("offers a retry that recovers the tab once GitHub is back", async () => {
    let online = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(online ? new Response(JSON.stringify(makeSession())) : offlineResponse()),
      ),
    );
    try {
      resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());

      online = true;
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      // The PR opens for real: its title comes from the now-succeeding session.
      await waitFor(() => expect(prTitle()).toBeDefined());
      expect(useUi.getState().tabs).toEqual([fixtureRef]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  /**
   * `gh` failing with an expired token or a rate limit is not a network error, so
   * `connectivity.ts` does not classify it and the route answers a generic 500.
   * Read as permanent, that closed the active tab, activated the neighbour, hit
   * the same failure, and cascaded through the strip — B2 again, via "GitHub
   * answered but rejected us" instead of "GitHub is unreachable".
   */
  it.each([
    ["an expired token", "gh: Bad credentials (HTTP 401)"],
    ["a rate limit", "gh: API rate limit exceeded for user"],
    ["a GitHub edge failure", "gh: Server Error (HTTP 502)"],
  ])("keeps the strip intact when a 500 carries %s", async (_label, message) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(errorResponse(500, message))),
    );
    try {
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
      expect(useUi.getState().tabs).toEqual([fixtureRef, otherRef]);
      expect(useUi.getState().pr).toEqual(otherRef);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  /**
   * The mixed case the re-review found untested: one saved tab is genuinely
   * unopenable while the other is fine. Exactly one tab may close, and the
   * healthy one must survive — which is also what proves the cascade guard is not
   * simply "never close anything".
   */
  it("closes at most ONE tab per pass, leaving the rest retryable", async () => {
    // Both refs fail permanently (a 4xx), so only the one-per-pass latch can
    // stop the second close.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(errorResponse(400, "no such pull request"))),
    );
    try {
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      // The active tab closes; its neighbour activates and fails too, and must
      // NOT be closed — the strip never empties.
      await waitFor(() => expect(useUi.getState().tabs).toEqual([fixtureRef]));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      expect(useUi.getState().tabs).toEqual([fixtureRef]);
      expect(useUi.getState().pr).toEqual(fixtureRef);
      expect(screen.getByRole("alert")).toBeDefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  /**
   * The other half of the 5xx rule: a DELETED PR must not render as "GitHub is
   * unreachable". purr now answers a missing ref/PR with a 404 carrying the real
   * git message (see `isSubjectMissingError`), so the escape hatch fires and the
   * user is told what actually happened instead of being offered a retry that can
   * never succeed.
   */
  it("closes the tab with the real message when the PR is gone", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(errorResponse(404, "fatal: couldn't find remote ref refs/pull/3/head")),
      ),
    );
    try {
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(useUi.getState().tabs).toEqual([fixtureRef]));
      expect(screen.getByText(/Could not open octo\/widgets#3/).textContent).toContain(
        "couldn't find remote ref",
      );
      // NOT the offline wording — that was the bug.
      expect(screen.queryByText(/GitHub is unreachable/)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a gh timeout stays retryable rather than closing anything", async () => {
    // The server classifies this as network-shaped and answers 503 + offline.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(offlineResponse())),
    );
    try {
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
      expect(screen.getByText(/GitHub is unreachable/)).toBeDefined();
      expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
      expect(useUi.getState().tabs).toEqual([fixtureRef, otherRef]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a PR another purr window owns keeps its tab and names that window", async () => {
    const message = "This PR is open in another purr window (port 4100, in /w).";
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(ownershipResponse(409, "owned_elsewhere", message))),
    );
    try {
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(screen.getByText(message)).toBeDefined());
      expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      expect(useUi.getState().tabs).toEqual([fixtureRef, otherRef]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a PR this server is letting go is read again, and its tab stays", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(ownershipResponse(409, "owner_changed", "read it again")),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      const sessionReads = (): number =>
        fetchMock.mock.calls.filter((call: unknown[]) =>
          String(call[0]).endsWith("/octo/widgets/3/session"),
        ).length;
      await waitFor(() => expect(sessionReads()).toBeGreaterThan(1), { timeout: 3000 });
      expect(useUi.getState().tabs).toEqual([fixtureRef, otherRef]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("no room for another PR keeps the tab and says so, not that GitHub is unreachable", async () => {
    const message = "purr has 32 PRs open across your purr windows; close a tab and try again";
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(ownershipResponse(503, "owner_budget", message))),
    );
    try {
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(screen.getByText(message)).toBeDefined());
      expect(screen.queryByText(/GitHub is unreachable/)).toBeNull();
      expect(useUi.getState().tabs).toEqual([fixtureRef, otherRef]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a permanent failure still closes the tab — the cascade guard is not a blanket", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(errorResponse(400, "no such pull request"))),
    );
    try {
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      await waitFor(() => expect(useUi.getState().tabs).toEqual([fixtureRef]));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("sidebar resize handles", () => {
  // The sizes persist through the durable ui-state store, which the vitest
  // setup already resets between cases (see src/test/setup.ts).
  beforeEach(() => resetUi({ pr: fixtureRef, booted: true }));

  it("dragging the sidebar-resize-handle updates --sidebar-width and persists it", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());
    stubSidebarRect();
    expect(sidebarWidthVar()).toBe("260px");

    const handle = document.querySelector(".sidebar-resize-handle")!;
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

    const handle = document.querySelector(".sidebar-resize-handle")!;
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

    const handle = document.querySelector(".sidebar-split-handle")!;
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

    const handle = document.querySelector(".sidebar-split-handle")!;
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

    const handle = document.querySelector(".sidebar-split-handle")!;
    fireEvent.pointerDown(handle, { clientY: 240, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientY: 30 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(sidebarSplitVar()).toBe("15%");
  });

  it("keyboard arrows resize the width handle without a pointer", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());

    const widthHandle = document.querySelector(".sidebar-resize-handle")!;
    fireEvent.keyDown(widthHandle, { key: "ArrowRight" });
    expect(sidebarWidthVar()).toBe("276px"); // default 260 + 16px step
  });

  it("restores both persisted values on a fresh mount", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(prTitle()).toBeDefined());
    stubSidebarRect();

    fireEvent.pointerDown(document.querySelector(".sidebar-resize-handle")!, {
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
const conversationPane = (): HTMLElement | null => document.querySelector(".conversation-pane");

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

    const handle = document.querySelector(".conversation-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 680, pointerId: 1 });
    // The handle is on the LEFT edge: dragging left widens the column.
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 500 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    expect(conversationPane()!.style.width).toBe("500px");
    expect(readGlobal().inspectorWidth).toBe(500);

    // Clamped at the 720px max, and reset by a double-click.
    fireEvent.keyDown(handle, { key: "End" });
    expect(conversationPane()!.style.width).toBe("720px");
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
      fireEvent.keyDown(document.querySelector(".sidebar-resize-handle")!, { key: "End" });
      fireEvent.keyDown(document.querySelector(".conversation-resize-handle")!, { key: "End" });

      const used = sidebarWidthPx() + conversationWidthPx() + HANDLES;
      expect(used).toBeLessThanOrEqual(viewport - DOCK_MIN);
    });
  }

  it("shrinks the pane when the window narrows, and gives the width back when it widens", async () => {
    setViewportWidth(1600);
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(conversationPane()).not.toBeNull());
    fireEvent.keyDown(document.querySelector(".conversation-resize-handle")!, { key: "End" });
    expect(conversationWidthPx()).toBe(720);

    // 840 − 320 dock − 12 handles − 260 sidebar = 248, under the pane's own
    // 280 minimum, so it lands there.
    setViewportWidth(840);
    expect(conversationWidthPx()).toBe(280);
    // …and the width the user actually asked for comes back with the room.
    setViewportWidth(1600);
    expect(conversationWidthPx()).toBe(720);
  });

  it("opening the pane re-fits a sidebar that was using the pane's room", async () => {
    setViewportWidth(1024);
    resetUi({ pr: fixtureRef, booted: true, conversationOpen: false });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    // With no pane, the sidebar may take everything but the dock: 1024 − 320 − 6.
    fireEvent.keyDown(document.querySelector(".sidebar-resize-handle")!, { key: "End" });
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
      fireEvent.keyDown(document.querySelector(".sidebar-resize-handle")!, { key: "End" });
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
    const handle = document.querySelector(".conversation-resize-handle")!;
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
      fireEvent.keyDown(document.querySelector(".sidebar-resize-handle")!, { key: "End" });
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

// Reported from real use: "after an inbox jump-to-diff, Escape did not close the
// inbox". It was real, and it was the JUMP BUTTON'S OWN TOOLTIP — still open
// after the click, and therefore the topmost entry on the shared dismiss stack,
// which consumed the Escape (see Tooltip.test.tsx for the mechanism). A keyboard
// jump never had it, because no tooltip opens on `o`.
/** A review with one unresolved thread — enough for the inbox to have a cursor. */
const withThread = (): ReviewPayload =>
  makeReview({
    threads: [
      makeThread({
        id: "T_jump",
        path: "src/widget.ts",
        line: 8,
        originalLine: 8,
        comments: [makeComment({ id: "C_jump", body: "rename this please" })],
      }),
    ],
  });

describe("Escape after an inbox jump", () => {
  beforeEach(() => resetUi({ pr: fixtureRef, booted: true, inboxOpen: true }));

  it("closes the inbox on the FIRST Escape after clicking Jump to diff", async () => {
    renderApp({ initialPr: fixtureRef }, withThread());
    await waitFor(() => expect(document.querySelector(".inbox-panel")).not.toBeNull());
    fireEvent.click(screen.getByText(/rename this/));
    const jump = screen.getByRole("button", { name: "Jump to diff" });
    // A real mouse click is pointerdown then click; the pointerdown is what
    // dismisses the tip.
    fireEvent.focus(jump);
    fireEvent.pointerDown(jump, { pointerType: "mouse" });
    fireEvent.click(jump);
    expect(useUi.getState().inboxOpen).toBe(true);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().inboxOpen).toBe(false);
  });

  it("closes the inbox on the first Escape after a keyboard jump too", async () => {
    renderApp({ initialPr: fixtureRef }, withThread());
    await waitFor(() => expect(document.querySelector(".inbox-panel")).not.toBeNull());
    const panel = document.querySelector<HTMLElement>(".inbox-panel")!;
    fireEvent.keyDown(panel, { key: "n" });
    fireEvent.keyDown(panel, { key: "o" });
    expect(useUi.getState().inboxOpen).toBe(true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().inboxOpen).toBe(false);
  });
});

/* ============================================ tab identity: what boot spends
 *
 * The design's hard constraint, at the level where it can actually be violated
 * (§5, §9's cases 38-40): a restored tab that is not active must never cause a
 * PR-scoped request — those are what open a session and, cold, a clone — and
 * the boot batch must be the ONLY spend a never-activated tab ever costs.
 */
const identityFor = (title: string): PrIdentity => ({
  title,
  author: "alice",
  state: "OPEN",
  isDraft: false,
  headRefName: "feat/x",
  baseRefName: "main",
  updatedAt: "2026-09-02T10:00:00Z",
  asOf: "2026-09-02T11:00:00Z",
});

/**
 * A boot with NOTHING cached for either PR — no session, no review, no
 * checks. That is what a real relaunch looks like before anything is
 * fetched, and it is the only way to see the identity snapshot as the card's
 * ONLY source (`renderAppNoSessions` seeds a review per ref, which is itself
 * a fresh non-live source and would date the footer).
 */
const renderAppColdCache = (): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["boot"], {
    initialPr: null,
    currentRepo: null,
    viewer: null,
    historyPolicy: "eager",
  } satisfies BootPayload);
  client.setQueryData(["recent-prs"], { prs: [] });
  client.setQueryData(connectivityKey, onlineConnectivity);
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
};

describe("a restored tab never costs a PR-scoped request", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks for identity once and for the ACTIVE tab's session only — never the inactive tab's, even after hovering it", async () => {
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, options?: RequestInit) => {
        requests.push(`${options?.method ?? "GET"} ${path}`);
        if (options?.method === "PUT") return Promise.resolve(new Response("{}"));
        if (path.startsWith("/api/prs/identity")) {
          return Promise.resolve(
            new Response(JSON.stringify({ identities: {}, remote: { status: "ok" } })),
          );
        }
        if (path.startsWith("/api/connectivity")) {
          return Promise.resolve(new Response(JSON.stringify(onlineConnectivity)));
        }
        if (path.endsWith("/session")) {
          return Promise.resolve(
            new Response(JSON.stringify(makeSession({ repo: "octo/widgets" }))),
          );
        }
        if (path.endsWith("/checks")) {
          return Promise.resolve(new Response(JSON.stringify(makeChecksPayload())));
        }
        return Promise.resolve(new Response("{}"));
      }),
    );
    resetUi({
      pr: otherRef,
      tabs: [fixtureRef, otherRef],
      identities: {
        "octo/purr#7": identityFor("Add widgets to the settings modal"),
        "octo/widgets#3": identityFor("Rework the gadget rail"),
      },
    });
    renderAppNoSessions();

    // Both titles are restored synchronously off the snapshots, with no session anywhere.
    expect(useUi.getState().identities["octo/purr#7"]?.title).toBe(
      "Add widgets to the settings modal",
    );
    expect(useUi.getState().identities["octo/widgets#3"]?.title).toBe("Rework the gadget rail");

    fireEvent.keyDown(document.body, { key: "t" });
    const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
    expect(popup.textContent).toContain("Add widgets to the settings modal");

    await waitFor(() =>
      expect(requests.some((line) => line.includes("/api/prs/identity"))).toBe(true),
    );

    // Hovering the INACTIVE tab via sessions menu must not change that (the tooltip design's own
    // rule, still true now that the card has more to show).
    const inactive = popup.querySelector<HTMLElement>(
      '[data-session-key="octo/purr#7"] .sessions-row-main',
    )!;
    act(() => {
      fireEvent.mouseEnter(inactive);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });

    const prScoped = requests.filter((line) => line.includes("/api/pr/octo/purr/7/"));
    expect(prScoped).toEqual([]);
    // …while the ACTIVE tab's own session is fetched exactly as before.
    expect(requests.filter((line) => line === "GET /api/pr/octo/widgets/3/session")).toHaveLength(
      1,
    );
    // One identity call for the whole strip, not one per tab.
    expect(requests.filter((line) => line.includes("/api/prs/identity"))).toHaveLength(1);
  });

  it("offline: the labels still read from the snapshots, the card says `as of …`, and nothing toasts", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, options?: RequestInit) => {
        if (options?.method === "PUT") return Promise.resolve(new Response("{}"));
        if (path.startsWith("/api/prs/identity")) {
          return Promise.resolve(
            new Response(JSON.stringify({ identities: {}, remote: { status: "offline" } })),
          );
        }
        return Promise.resolve(offlineResponse());
      }),
    );
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    resetUi({
      pr: otherRef,
      tabs: [fixtureRef, otherRef],
      booted: false,
      identities: {
        "octo/purr#7": { ...identityFor("Add widgets to the settings modal"), asOf: twoHoursAgo },
        "octo/widgets#3": { ...identityFor("Rework the gadget rail"), asOf: twoHoursAgo },
      },
    });
    renderAppColdCache();
    await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());

    // The sessions survived, and the menu still says what these tabs ARE.
    expect(useUi.getState().tabs).toEqual([fixtureRef, otherRef]);

    fireEvent.keyDown(document.body, { key: "t" });
    const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
    expect(screen.getByText("Add widgets to the settings modal")).toBeDefined();

    const inactive = popup.querySelector<HTMLElement>(
      '[data-session-key="octo/purr#7"] .sessions-row-main',
    )!;
    act(() => {
      fireEvent.mouseEnter(inactive);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    const card =
      [...document.querySelectorAll<HTMLElement>(".tooltip-wide")].find((el) =>
        el.textContent?.includes("octo/purr#7"),
      )?.textContent ?? "";
    expect(card).toContain("Add widgets to the settings modal");
    // ONE footer string for every tier now — not the tooltip layer's
    // "details as of … · open to refresh" (the card is non-interactive, and
    // clicking the tab IS the refresh).
    expect(card).toContain("as of 2h ago");
    expect(card).not.toContain("details as of");
    expect(card).not.toContain("open to refresh");
    // The offline indicator already says the one true thing; identity never toasts.
    expect(screen.queryByText(/identity/i)).toBeNull();
  });

  it("an OLD ui-state file (no snapshots): the identity call fills the labels, and one PUT stores them", async () => {
    restoreUiStateTransport();
    const patches: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, options?: RequestInit) => {
        if (options?.method === "PUT") {
          if (typeof options.body === "string") patches.push(asPatch(options.body));
          return Promise.resolve(new Response("{}"));
        }
        if (path.startsWith("/api/prs/identity")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                identities: {
                  "octo/purr#7": identityFor("Add widgets to the settings modal"),
                  "octo/widgets#3": identityFor("Rework the gadget rail"),
                },
                remote: { status: "ok" },
              }),
            ),
          );
        }
        if (path.startsWith("/api/connectivity")) {
          return Promise.resolve(new Response(JSON.stringify(onlineConnectivity)));
        }
        if (path.endsWith("/session")) {
          return Promise.resolve(
            new Response(JSON.stringify(makeSession({ repo: "octo/widgets" }))),
          );
        }
        if (path.endsWith("/checks")) {
          return Promise.resolve(new Response(JSON.stringify(makeChecksPayload())));
        }
        return Promise.resolve(new Response("{}"));
      }),
    );
    try {
      // No `identities` at all — a strip restored from a pre-upgrade file.
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef] });
      renderAppNoSessions();

      // Nothing to paint at first — this file has no snapshots…
      expect(screen.queryByText("Add widgets to the settings modal")).toBeNull();
      // …and the batched call is what fills the INACTIVE tab's snapshot in.
      await waitFor(() =>
        expect(useUi.getState().identities["octo/purr#7"]?.title).toBe(
          "Add widgets to the settings modal",
        ),
      );
      fireEvent.keyDown(document.body, { key: "t" });
      const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
      expect(popup.textContent).toContain("Add widgets to the settings modal");
      expect(popup.textContent).toContain("widgets#3");

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
      const withIdentities = patches.filter((patch) => "tabIdentities" in patch);
      expect(withIdentities).toHaveLength(1);
      expect(Object.keys(withIdentities[0]?.tabIdentities ?? {}).toSorted()).toEqual([
        "octo/purr#7",
        "octo/widgets#3",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Global session navigation and Return to review integration", () => {
  beforeEach(() => {
    resetUi({ pr: null, tabs: [], booted: false });
  });

  it("exactly one sessions trigger and no strip in Browse, loading, error, and loaded states", async () => {
    // Loaded review
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() =>
      expect(screen.getByText("Add widgets", { selector: ".pr-title-text" })).toBeDefined(),
    );
    expect(document.querySelectorAll(".doctabs.pr-tabs")).toHaveLength(0);
    expect(document.querySelectorAll(".tb-sessions-trigger")).toHaveLength(1);

    // Browse mode
    act(() => showLanding());
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());
    expect(document.querySelectorAll(".doctabs.pr-tabs")).toHaveLength(0);
    expect(document.querySelectorAll(".tb-sessions-trigger")).toHaveLength(1);

    // Error state
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(["boot"], {
      initialPr: fixtureRef,
      currentRepo: null,
      viewer: null,
      historyPolicy: "eager",
    } satisfies BootPayload);
    client.setQueryData(sessionKey(fixtureRef), undefined);
    queryClient.setQueryData(sessionKey(fixtureRef), undefined);
    cleanup();
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("Network boom"))),
    );
    try {
      render(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>,
      );
      await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
      expect(document.querySelectorAll(".doctabs.pr-tabs")).toHaveLength(0);
      expect(document.querySelectorAll(".tb-sessions-trigger")).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("navigates A → Browse → return A without losing scope, file, panels, or inspector state", async () => {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() =>
      expect(screen.getByText("Add widgets", { selector: ".pr-title-text" })).toBeDefined(),
    );

    // Configure review state on PR A
    act(() => {
      useUi.setState({
        scope: "c1oid",
        path: "src/widget.ts",
        inspector: { open: true, tab: "convo" },
        conversationOpen: true,
      });
    });

    // Navigate to Browse via toolbar Browse action
    const browseBtn = screen.getByRole("button", { name: "Browse" });
    fireEvent.click(browseBtn);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());
    expect(useUi.getState().pr).toBeNull();

    // Click Return to review button in Browse toolbar
    const returnBtn = screen.getByRole("button", { name: /Return to review/i });
    expect(returnBtn).toBeDefined();
    fireEvent.click(returnBtn);

    // Back in PR A review: state preserved
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().inspector.open).toBe(true);
  });

  it("renders Open sessions band in Browse when a session is open and clicking row restores review", async () => {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() =>
      expect(screen.getByText("Add widgets", { selector: ".pr-title-text" })).toBeDefined(),
    );

    // Navigate to Browse via toolbar Browse action
    const browseBtn = screen.getByRole("button", { name: "Browse" });
    fireEvent.click(browseBtn);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());
    expect(useUi.getState().pr).toBeNull();

    // SessionList band is visible with the open session
    const sessionBand = await waitFor(() => {
      const el = document.querySelector(".session-list");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(screen.getByRole("heading", { name: "Open sessions (1)" })).toBeDefined();
    expect(sessionBand.querySelector(".session-list-row")).not.toBeNull();
    expect(screen.getByText("octo/purr#7", { selector: ".session-list-row-ref" })).toBeDefined();

    // Clicking the row restores the review session
    const rowBtn = sessionBand.querySelector<HTMLButtonElement>(".session-list-row")!;
    fireEvent.click(rowBtn);

    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(document.querySelector(".session-list")).toBeNull();
    expect(screen.getByText("Add widgets", { selector: ".pr-title-text" })).toBeDefined();
  });

  it("navigates A → Browse → B → Browse → return B", async () => {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef, otherRef], booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() =>
      expect(screen.getByText("Add widgets", { selector: ".pr-title-text" })).toBeDefined(),
    );

    // Browse from A
    fireEvent.click(screen.getByRole("button", { name: "Browse" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());
    expect(screen.getByRole("button", { name: /Return to review.*purr#7/i })).toBeDefined();

    // Open B from sessions menu
    fireEvent.keyDown(document.body, { key: "t" });
    const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
    const tabB = popup.querySelector<HTMLElement>(
      '[data-session-key="octo/widgets#3"] .sessions-row-main',
    )!;
    fireEvent.click(tabB);
    await waitFor(() => expect(useUi.getState().pr).toEqual(otherRef));

    // Browse from B
    fireEvent.click(screen.getByRole("button", { name: "Browse" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());

    // Return now targets B
    const returnBtn = screen.getByRole("button", { name: /Return to review.*widgets#3/i });
    expect(returnBtn).toBeDefined();
    fireEvent.click(returnBtn);
    await waitFor(() => expect(useUi.getState().pr).toEqual(otherRef));
  });

  it("background open in Browse adds tab without navigating away", async () => {
    resetUi({ pr: null, tabs: [fixtureRef], booted: true });
    renderApp({ initialPr: null });
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());

    // Background open otherRef
    act(() => {
      openPrBackground(otherRef);
    });
    // Still in Browse
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().tabs).toHaveLength(2);

    // New tab visible in sessions menu
    fireEvent.keyDown(document.body, { key: "t" });
    await screen.findByRole("dialog", { name: "Open pull requests" });
    expect(screen.getByText("widgets#3", { selector: ".sessions-row-ref" })).toBeDefined();
  });

  it("allows return from Browse to a loading or failed PR", async () => {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: true });
    renderAppNoSessions();
    // In loading or error
    act(() => {
      showLanding();
    });
    expect(useUi.getState().pr).toBeNull();
    const returnBtn = screen.getByRole("button", { name: /Return to review/i });
    expect(returnBtn).toBeDefined();
    fireEvent.click(returnBtn);
    expect(useUi.getState().pr).toEqual(fixtureRef);
  });

  it("closing remembered PR clears return button, and closing last tab leaves trigger with zero sessions", async () => {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef, otherRef], booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() =>
      expect(screen.getByText("Add widgets", { selector: ".pr-title-text" })).toBeDefined(),
    );

    act(() => showLanding());
    expect(screen.getByRole("button", { name: /Return to review/i })).toBeDefined();

    // Close the remembered PR while in Browse
    act(() => closeTab(fixtureRef));
    // Return button is gone
    expect(screen.queryByRole("button", { name: /Return to review/i })).toBeNull();

    // Close remaining tab
    act(() => closeTab(otherRef));
    // Strip collapses with zero tabs
    expect(document.querySelector(".doctabs.pr-tabs")).toBeNull();

    // Browse header still renders trigger, menu lists 0 session rows and only 2 footer rows
    fireEvent.keyDown(document.body, { key: "t" });
    const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
    expect(popup.querySelectorAll(".sessions-row")).toHaveLength(0);
    expect(popup.querySelectorAll(".sessions-foot-btn")).toHaveLength(2);
  });

  it("shared finder and Settings controls exist exactly once in Browse", async () => {
    resetUi({ pr: null, tabs: [], booted: true });
    renderApp({ initialPr: null });
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());

    expect(screen.getAllByRole("button", { name: "Open a pull request" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Settings" })).toHaveLength(1);
  });

  it("t opens the menu from Browse, loading and error states", async () => {
    // 1. Browse mode
    resetUi({ pr: null, tabs: [fixtureRef], booted: true, sessionsMenuOpen: false });
    renderApp({ initialPr: null });
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());

    fireEvent.keyDown(document.body, { key: "t" });
    expect(useUi.getState().sessionsMenuOpen).toBe(true);
    await screen.findByRole("dialog", { name: "Open pull requests" });
    fireEvent.keyDown(document.body, { key: "t" });
    expect(useUi.getState().sessionsMenuOpen).toBe(false);

    // 2. Loading state
    cleanup();
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: true, sessionsMenuOpen: false });
    renderAppNoSessions();
    expect(screen.getByText("Loading…")).toBeDefined();
    fireEvent.keyDown(document.body, { key: "t" });
    expect(useUi.getState().sessionsMenuOpen).toBe(true);
    await screen.findByRole("dialog", { name: "Open pull requests" });
    fireEvent.keyDown(document.body, { key: "t" });

    // 3. Error state
    cleanup();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(["boot"], {
      initialPr: fixtureRef,
      currentRepo: null,
      viewer: null,
      historyPolicy: "eager",
    } satisfies BootPayload);
    client.setQueryData(sessionKey(fixtureRef), undefined);
    queryClient.setQueryData(sessionKey(fixtureRef), undefined);
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: true, sessionsMenuOpen: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("Network boom"))),
    );
    try {
      render(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>,
      );
      await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
      fireEvent.keyDown(document.body, { key: "t" });
      expect(useUi.getState().sessionsMenuOpen).toBe(true);
      await screen.findByRole("dialog", { name: "Open pull requests" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("entering a review focuses .tb-sessions-trigger, never a PrDock tab", async () => {
    resetUi({ pr: null, tabs: [fixtureRef], booted: true });
    renderApp({ initialPr: null });
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());

    act(() => {
      openPr(fixtureRef);
    });

    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    await waitFor(() => {
      expect(document.activeElement?.classList.contains("tb-sessions-trigger")).toBe(true);
    });
    expect(document.activeElement?.closest(".dock-tab")).toBeNull();
  });

  it("active PR panels carry aria-label and have no dangling aria-labelledby", async () => {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() =>
      expect(screen.getByText("Add widgets", { selector: ".pr-title-text" })).toBeDefined(),
    );

    const panel = document.querySelector("#active-pr-panel");
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("aria-label")).toBe(
      `${fixtureRef.owner}/${fixtureRef.repo}#${fixtureRef.number}`,
    );
    expect(panel?.getAttribute("aria-labelledby")).toBeNull();
  });
});

describe("PR details popover integration", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef, otherRef], booted: true });
  });

  it("nested details dismissal on Escape does not reset Inspector, search panel, or review state", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() =>
      expect(screen.getByText("Add widgets", { selector: ".pr-title-text" })).toBeDefined(),
    );

    // Open inspector and set review state
    act(() => {
      useUi.setState({
        inspector: { open: true, tab: "convo" },
        conversationOpen: true,
        scope: "c1oid",
      });
    });
    expect(useUi.getState().conversationOpen).toBe(true);
    expect(useUi.getState().scope).toBe("c1oid");

    // Open PR details
    const detailsBtn = screen.getByRole("button", { name: "PR details" });
    fireEvent.click(detailsBtn);
    expect(screen.getByRole("dialog", { name: "PR details" })).toBeDefined();

    // Dismiss PR details via Escape
    const dialog = screen.getByRole("dialog", { name: "PR details" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "PR details" })).toBeNull();

    // Inspector, scope, and PR state remain open and untouched
    expect(useUi.getState().conversationOpen).toBe(true);
    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().pr).toEqual(fixtureRef);
  });

  it("switching PR or navigating to Browse with details open closes the popover and leaves no stale popover", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() =>
      expect(screen.getByText("Add widgets", { selector: ".pr-title-text" })).toBeDefined(),
    );

    // Open PR details
    const detailsBtn = screen.getByRole("button", { name: "PR details" });
    fireEvent.click(detailsBtn);
    expect(screen.getByRole("dialog", { name: "PR details" })).toBeDefined();

    // Switch PR to otherRef
    act(() => {
      openPr(otherRef);
    });
    await waitFor(() => expect(useUi.getState().pr).toEqual(otherRef));
    // Popover is closed
    expect(screen.queryByRole("dialog", { name: "PR details" })).toBeNull();

    // Open PR details again on otherRef
    const detailsBtn2 = screen.getByRole("button", { name: "PR details" });
    fireEvent.click(detailsBtn2);
    expect(screen.getByRole("dialog", { name: "PR details" })).toBeDefined();

    // Navigate to Browse
    act(() => {
      showLanding();
    });
    await waitFor(() => expect(useUi.getState().pr).toBeNull());
    // Popover is closed
    expect(screen.queryByRole("dialog", { name: "PR details" })).toBeNull();
  });
});

describe("a commit scope a force-push dropped", () => {
  afterEach(() => {
    history.replaceState(null, "", " ");
  });

  it("boots into All changes on the restored file, and says why", async () => {
    history.replaceState(null, "", "#pr=octo/purr/7");
    // README.md is already reviewed, so a boot that lost the restored file
    // would pick src/widget.ts (the first unreviewed one) instead.
    resetUi({ pr: fixtureRef, booted: false, scope: "deadbeef00", path: "README.md" });
    const toasts: string[] = [];
    const unsubscribe = useUi.subscribe((state) => {
      if (state.toast) toasts.push(state.toast.message);
    });
    renderApp({ initialPr: null });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    unsubscribe();

    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBe("README.md");
    expect(toasts).toContain("Commit deadbee is no longer in this PR — showing All changes");
  });

  it("leaves it on a booted tab too, keeping the file", async () => {
    history.replaceState(null, "", "#pr=octo/purr/7");
    // A background tab keeps its scope and `booted` across a force-push.
    resetUi({ pr: fixtureRef, booted: true, scope: "deadbeef00", path: "README.md" });
    renderApp({ initialPr: null });

    await waitFor(() => expect(useUi.getState().scope).toBe("head"));
    expect(useUi.getState().path).toBe("README.md");
  });
});

describe("composer submit keyboard flow", () => {
  const DIFF_FIXTURE = {
    revs: { left: "base-sha", right: "head-sha" },
    whitespaceOnly: false,
    files: [
      {
        oldPath: "src/widget.ts",
        path: "src/widget.ts",
        displayPath: "src/widget.ts",
        status: "modified",
        binary: false,
        additions: 1,
        deletions: 1,
        hunks: [
          {
            header: "",
            oldStart: 4,
            newStart: 6,
            lines: [
              { type: "del", oldNumber: 4, newNumber: null, text: "gone" },
              { type: "context", oldNumber: 5, newNumber: 7, text: "unchanged" },
              { type: "add", oldNumber: null, newNumber: 8, text: "fresh" },
            ],
          },
        ],
      },
    ],
  };

  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: false, path: "src/widget.ts" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("after ⌘↵ in the line composer with the POST still pending, pressing 'r' toggles reviewed for the current file and inserts no text", async () => {
    let resolvePost: ((value: unknown) => void) | undefined;
    const postPromise = new Promise((resolve) => {
      resolvePost = resolve;
    });

    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        calls.push(url);
        if (url.includes("/review/comments")) {
          return postPromise;
        }
        if (url.includes("/diff")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(DIFF_FIXTURE),
          });
        }
        if (url.includes("/reviewed")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                path: "src/widget.ts",
                reviewed: true,
                headChanged: false,
                summary: makeSession().summary,
                views: [],
                transactionId: "t1",
                blocked: [],
              }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({}),
        });
      }),
    );

    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    await waitFor(() => expect(useUi.getState().path).toBe("src/widget.ts"));

    act(() => openComposer("RIGHT", 7));
    const textarea = await waitFor(() => {
      const el = document.querySelector<HTMLTextAreaElement>(".comment-card.draft textarea");
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(textarea, { target: { value: "Careful review comment" } });
    expect(textarea.value).toBe("Careful review comment");

    // Press ⌘↵ to submit
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });

    // POST is now in flight
    expect(calls.some((u) => u.includes("/review/comments"))).toBe(true);

    // Textarea is readOnly and focus moved away
    expect(textarea.readOnly).toBe(true);
    expect(document.activeElement).not.toBe(textarea);

    // Press 'r' immediately while still in flight
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "r" });

    // 'r' toggled reviewed!
    await waitFor(() => expect(calls.some((u) => u.includes("/reviewed"))).toBe(true));

    // Textarea has no 'r' typed into it
    expect(textarea.value).toBe("Careful review comment");

    // Clean up in-flight promise
    if (resolvePost) {
      resolvePost({
        ok: true,
        json: () => Promise.resolve({ ...emptyReview, offline: false }),
      });
    }
  });
});
