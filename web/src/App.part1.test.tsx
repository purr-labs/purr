import { configure } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  prApiPath,
  type AuthPayload,
  type BootPayload,
  type ChangedSinceReviewEntry,
  type NotesPayload,
  type MergeBoxPayload,
  type PrRefPayload,
  type ReviewPayload,
  type SessionPayload,
} from "@purr/api-types";

import { openInSplit, openPr } from "./actions.ts";
import {
  emptyReview,
  fixtureRef,
  makeAuth,
  makeFile,
  makeMergeBox,
  makeRangeView,
  makeSession,
  mergeRead,
  onlineConnectivity,
  resetUi,
  seedRangeView,
  testRef,
  unchangedStatus,
} from "./test/fixtures.tsx";
import { resetDismissStackForTests } from "./lib/dismissStack.ts";
import { displayedReview } from "./lib/displayedReview.ts";
import { goneKey } from "./lib/gonePath.ts";
import { parseHash } from "./lib/hash.ts";
import { resolvePrKey } from "./queries/keys.ts";
import { hashPrText } from "./queries/resolve.ts";
import { resetUiState, restoreUiStateTransport } from "./lib/uiState.ts";
import {
  authKey,
  bootKey,
  connectivityKey,
  notesKey,
  mergeBoxKey,
  recentPrsKey,
  reviewKey,
  sessionKey,
  statusKey,
} from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { closeTab, setActivePanel, useUi } from "./store.ts";

import { App, SessionLoadingView } from "./App.tsx";

/** A second PR (with its own seeded session) for multi-tab scenarios. */
const otherRef: PrRefPayload = testRef(3, { repoPath: "octo/widgets" });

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
const prTitle = (): HTMLElement =>
  screen.getByText("Add widgets", { selector: "[data-pr-title-text]" });

/** Every currently-open modal overlay (the finder dialog, Settings) — for
 * asserting that at most ONE is ever mounted at a time. */
const dialogs = (): NodeListOf<Element> => document.querySelectorAll('[role="dialog"]');

/** Every mounted `BusyAnnouncer` (Spinner.tsx) — for asserting there is
 * ever only ONE shared live region, not one hand-copied per branch. Keyed on
 * that component's OWN class: `[role=status].visually-hidden` alone is the
 * shape of every hidden live region in the app (the PR tab strip has one for
 * its reorder announcements), and matched them all. */
const busyAnnouncers = (): NodeListOf<Element> =>
  document.querySelectorAll('[role="status"][data-busy-announcer]');

const renderApp = (
  boot: Omit<BootPayload, "currentRepo" | "viewer" | "historyPolicy" | "localChanges"> &
    Partial<BootPayload>,
  /** The fixture PR's review — a case that needs threads (the inbox) passes its own. */
  review: ReviewPayload = emptyReview,
  /** Seeds `GET .../merge` for the fixture PR — omit and the merge box (the
   * Conversation pane's sticky footer) renders nothing, unaffected. */
  mergeBox?: MergeBoxPayload,
  /** A cached auth answer (its web origin decides which pasted URLs are PRs here). */
  auth?: AuthPayload,
  session: SessionPayload = makeSession(),
): QueryClient => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  if (auth) client.setQueryData(authKey(), auth);
  client.setQueryData(bootKey(), {
    currentRepo: null,
    localChanges: [],
    viewer: null,
    historyPolicy: "eager",
    ...boot,
  } satisfies BootPayload);
  client.setQueryData(recentPrsKey(), { prs: [] });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), review);
  if (mergeBox) client.setQueryData(mergeBoxKey(fixtureRef), mergeRead(mergeBox));
  // The actions read the app-wide client; components render from the provider's.
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(sessionKey(otherRef), makeSession({ repo: "octo/widgets" }));
  client.setQueryData(reviewKey(otherRef), emptyReview);
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
  return client;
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
  client.setQueryData(bootKey(), {
    initialPr: null,
    currentRepo: null,
    viewer: null,
    historyPolicy: "eager",
    localChanges: [],
  } satisfies BootPayload);
  client.setQueryData(recentPrsKey(), { prs: [] });
  client.setQueryData(connectivityKey, onlineConnectivity);
  for (const ref of [fixtureRef, otherRef]) {
    client.setQueryData(reviewKey(ref), emptyReview);
    client.setQueryData(notesKey(ref, "unbound"), { notes: [] } satisfies NotesPayload);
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
    // The server reads the pasted text at once; every other unseeded fetch hangs
    // forever — a cold auto-clone in progress.
    const slow = testRef(1, { repoPath: "slow/repo", locator: "slow-1" });
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const path = input instanceof Request ? input.url : input.toString();
      if (path === "/api/pr/open" || path === "/api/prs/resolve") {
        return Promise.resolve(new Response(JSON.stringify({ ref: slow })));
      }
      return new Promise<Response>(() => {});
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      // Signed in on github.com: a pasted URL on that origin is a PR reference.
      renderApp({ initialPr: null }, emptyReview, undefined, makeAuth());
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
      expect(useUi.getState().tabs).toEqual([slow]);
      expect(fetchMock).toHaveBeenCalled(); // its session GET is hanging right now
      // Everything else stays interactive: another tab opens and switches.
      act(() => openPr(fixtureRef));
      await waitFor(() => expect(prTitle()).toBeDefined());
      // And switching back to the still-building tab shows its loading state.
      act(() => openPr(slow));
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
  pr = testRef(1, { repoPath: "slow/repo", locator: "slow-1" }),
): ReturnType<typeof render> => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(bootKey(), {
    initialPr: null,
    currentRepo: null,
    viewer: null,
    historyPolicy,
    localChanges: [],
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
    expect(status.querySelector("[data-spinner]")).toBeNull();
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
    client.setQueryData(bootKey(), {
      initialPr: null,
      currentRepo: null,
      viewer: null,
      historyPolicy: "eager",
      localChanges: [],
    } satisfies BootPayload);
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <SessionLoadingView pr={testRef(1, { repoPath: "slow/repo", locator: "slow-1" })} />
      </QueryClientProvider>,
    );
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText(/Cloning the repo/)).toBeDefined();

    rerender(
      <QueryClientProvider client={client}>
        <SessionLoadingView pr={testRef(2, { repoPath: "slow/repo", locator: "slow-2" })} />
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
    expect(document.querySelector("[data-pr-selector-overlay]")).toBeNull();
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");
    expect(document.querySelector("[data-pr-selector-overlay]")).not.toBeNull();
    expect(screen.getByRole("combobox", { name: "Open a pull request" })).toBeDefined();
  });

  it("opens the same dialog from the dashboard toolbar's search button", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(onLanding()).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Open a pull request" }));
    expect(useUi.getState().activeModal).toBe("selector");
    expect(document.querySelector("[data-pr-selector-overlay]")).not.toBeNull();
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
    expect(document.querySelector("[data-pr-selector-overlay]")).toBeNull();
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
    expect(document.querySelector("[data-merge-confirm]")).not.toBeNull();

    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");

    // Before the fix, this Escape reached the CAPTURE-phase stack's topmost
    // entry — the editor's collapse, pushed BEFORE the finder ever opened —
    // and the finder (registered nowhere) never saw it. Now the finder's
    // OWN registration is topmost (pushed when it opened, after the
    // editor's), so Escape peels it off first.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().activeModal).toBeNull();
    expect(document.querySelector("[data-merge-confirm]")).not.toBeNull();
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

    // A link to no open tab: the server reads it as the PR it names.
    queryClient.setQueryData(resolvePrKey("locator", hashPrText("L1")), { ref: fixtureRef });
    changeHash("#pr=L1");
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
    history.replaceState(null, "", "#pr=L1&file=src%2Fwidget.ts");
    resetUi({ pr: fixtureRef, booted: false });
    renderApp({ initialPr: null });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    expect(useUi.getState().path).toBe("src/widget.ts");

    changeHash("#pr=L1&file=README.md");
    await waitFor(() => expect(useUi.getState().path).toBe("README.md"));
    expect(parseHash(location.hash).file).toBe("README.md");

    changeHash("#pr=L1&file=src%2Fwidget.ts&dir=src");
    await waitFor(() => expect(useUi.getState().dir).toBe("src"));
    expect(useUi.getState().path).toBe("src/widget.ts");

    // A file the PR does not have is not a place to go: the pane stays.
    changeHash("#pr=L1&file=nope.ts");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("opens the link to a file All changes no longer has, at boot and after", async () => {
    localStorage.clear();
    const base = makeSession();
    const gone: ChangedSinceReviewEntry = {
      fileId: "base:docs/old.md",
      path: "docs/old.md",
      headPath: null,
      status: "removed",
      lines: 1,
      groups: [],
      items: [
        {
          id: "old",
          version: "1",
          kind: "removed",
          count: 1,
          left: 1,
          done: [],
          firstLine: "old",
          placements: [
            {
              key: "RIGHT:1",
              above: null,
              headLine: 1,
              owner: null,
              look: [],
              onChanged: false,
              done: [],
              left: 1,
            },
          ],
        },
      ],
    };
    const session = {
      ...base,
      summary: { ...base.summary, changedSinceReview: [gone] },
    };
    const key = goneKey(gone);
    const link = `#pr=L1&file=${encodeURIComponent(key)}`;
    history.replaceState(null, "", link);
    resetUi({ pr: fixtureRef, booted: false });
    renderApp({ initialPr: null }, undefined, undefined, undefined, session);
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    expect(useUi.getState().path).toBe(key);

    changeHash("#pr=L1&file=README.md");
    await waitFor(() => expect(useUi.getState().path).toBe("README.md"));
    changeHash(link);
    await waitFor(() => expect(useUi.getState().path).toBe(key));
  });

  it("says which session is drawn, which a push is ahead of until it is drawn too", async () => {
    const client = renderApp({ initialPr: fixtureRef });
    const headDrawn = () => displayedReview(fixtureRef)?.session.head;
    const was = client.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
    await waitFor(() => expect(headDrawn()).toBe(was.head));
    client.setQueryData(sessionKey(fixtureRef), { ...was, head: "pushed-sha" });
    expect(headDrawn()).toBe(was.head);
    await waitFor(() => expect(headDrawn()).toBe("pushed-sha"));
    act(() => openPr(otherRef));
    await waitFor(() => expect(headDrawn()).toBeUndefined());
  });

  it("follows a hash change to another file of a loaded range", async () => {
    localStorage.clear();
    history.replaceState(null, "", "#pr=L1&file=src%2Fwidget.ts");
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
    changeHash(`#pr=L1&file=src%2Fx.ts&commit=${range}`);
    await waitFor(() => expect(useUi.getState().scope).toBe(range));
    changeHash(`#pr=L1&file=src%2Fy.ts&commit=${range}`);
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
    await waitFor(() => expect(parseHash(location.hash).pr).toBe(otherRef.locator));
    await waitFor(() => expect(parseHash(location.hash).file).toBe("src/widget.ts"));

    // Back to the first tab: its file selection was preserved.
    act(() => openPr(fixtureRef));
    await waitFor(() => expect(parseHash(location.hash).pr).toBe(fixtureRef.locator));
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().panels.panels).toHaveLength(2);
  });

  it("boots a dir= deep link into folder view, with file= as the active section", async () => {
    localStorage.clear();
    history.replaceState(null, "", "#pr=L1&file=src%2Fwidget.ts&dir=src");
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
    history.replaceState(null, "", "#pr=L1&file=README.md");
    resetUi({ pr: fixtureRef, booted: false });
    renderApp({ initialPr: null });
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    expect(useUi.getState().dir).toBeNull();
    expect(useUi.getState().path).toBe("README.md");
  });

  it("ignores a dir= naming a folder with no visible files, falling back to single-file boot", async () => {
    localStorage.clear();
    history.replaceState(null, "", "#pr=L1&dir=nonexistent");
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
      resetUi({ pr: testRef(1, { repoPath: "bad/repo", locator: "bad-1" }), booted: false });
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
const cloneBusyResponse = (repo?: string): Response =>
  new Response(
    JSON.stringify({
      error:
        "This repo's history download is finishing and is using the clone right now — it will be available as soon as that finishes, or stop the download in Settings → Storage.",
      code: "clone_busy",
      ...(repo === undefined ? {} : { repo }),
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

    it("retries itself for a tab a link opened by its locator alone, watching the repo the refusal names", async () => {
      let finishing = true;
      const clonePolls: string[] = [];
      const fetchSpy = vi.fn((path: string) => {
        if (path.includes("/api/storage/clone")) {
          clonePolls.push(path);
          return Promise.resolve(new Response(JSON.stringify(clonePayloadFor(finishing))));
        }
        if (path.includes("/session")) {
          return Promise.resolve(
            finishing
              ? cloneBusyResponse("octo/purr")
              : new Response(JSON.stringify(makeSession())),
          );
        }
        return Promise.resolve(new Response("{}"));
      });
      vi.stubGlobal("fetch", fetchSpy);
      try {
        const linked = { locator: fixtureRef.locator };
        resetUi({ pr: linked, tabs: [linked], booted: false });
        renderAppNoSessions();
        await waitFor(() =>
          expect(screen.getByText(/history download is finishing/)).toBeDefined(),
        );
        expect(useUi.getState().tabs).toEqual([linked]);
        await waitFor(() => expect(clonePolls.length).toBeGreaterThan(0));
        expect(clonePolls.every((path) => path.includes("/octo/purr"))).toBe(true);
        finishing = false;
        await waitFor(() => expect(prTitle()).toBeDefined(), { timeout: 5_000 });
        expect(useUi.getState().pr).toEqual(fixtureRef);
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
          String(call[0]).endsWith(`${prApiPath(otherRef)}/session`),
        ).length;
      await waitFor(() => expect(sessionReads()).toBeGreaterThan(1), { timeout: 3000 });
      expect(useUi.getState().tabs).toEqual([fixtureRef, otherRef]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("no room for another PR keeps the tab and says so, not that GitHub is unreachable", async () => {
    const message =
      "purr has 32 PRs open across your purr windows; close a tab and try again. If that doesn't help, restart purr";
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

  it("a rate-limited open keeps the tab: a rate limit is no verdict on the PR", async () => {
    const fetchSpy = vi.fn((_url: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify({ error: "GitHub's rate limit is reached", code: "rate-limited" }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "60" } },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);
    try {
      resetUi({ pr: otherRef, tabs: [fixtureRef, otherRef], booted: false });
      renderAppNoSessions();
      await waitFor(() =>
        expect(fetchSpy.mock.calls.some(([url]) => url.includes("/session"))).toBe(true),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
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

// Transient query failures settle after the native quick retries.
configure({ asyncUtilTimeout: 9000 });
vi.setConfig({ testTimeout: 15000 });
