import { configure } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  prApiPath,
  type AuthPayload,
  type BootPayload,
  type NotesPayload,
  type MergeBoxPayload,
  type PrActingPayload,
  type PrIdentity,
  type PrRefPayload,
  type ReviewPayload,
} from "@purr/api-types";

import { openPr, openPrBackground } from "./actions.ts";
import {
  emptyReview,
  fixtureRef,
  GITHUB_CAPABILITIES,
  makeAuth,
  makeChecksPayload,
  makeComment,
  makeMergeOperation,
  makeReview,
  makeSession,
  makeThread,
  mergeRead,
  onlineConnectivity,
  resetUi,
  testRef,
  unchangedStatus,
} from "./test/fixtures.tsx";

import { readSession, restoreUiStateTransport } from "./lib/uiState.ts";
import {
  DiscardedResponseError,
  post,
  resetAccountRevisionForTests,
  setAccountRevision,
} from "./api.ts";
import { actingKey, installPrScope } from "./queries/acting.ts";
import { handleAuthChanged } from "./lib/events.ts";
import { resetMergeOperationsForTests, settleMergeOperation } from "./lib/mergeOperations.ts";
import {
  authKey,
  bootKey,
  connectivityKey,
  notesKey,
  mergeBoxKey,
  recentPrsKey,
  resolvePrKey,
  reviewKey,
  sessionKey,
  statusKey,
} from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { closeTab, settleIdentityAnswer, showLanding, useUi } from "./store.ts";
import { openComposer } from "./components/DiffPane.tsx";
import { App } from "./App.tsx";

/** A second PR (with its own seeded session) for multi-tab scenarios. */
const otherRef: PrRefPayload = testRef(3, { repoPath: "octo/widgets" });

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

/**
 * Renders the app with everything seeded EXCEPT the PRs' sessions, so the session
 * query is the only one that reaches the network — its failure is what these
 * tests are about, and a successful retry then has exactly one endpoint to
 * satisfy rather than the whole header's worth.
 */
const renderAppNoSessions = (
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  }),
): void => {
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

/**
 * Live review (F1, verified live): `App.tsx`'s `pr === null` branch never
 * mounted `<SettingsModal/>` at all, so the cogwheel's `onClick` set
 * `settingsOpen` and nothing rendered — a dead button. `⌘,` was ALSO dead
 * there because `useKeyboard(ready)` had it gated behind `ready`, which is
 * `false` on the landing. Neither is PR-content, so both now live above
 * that gate; `?`/Help gets the same fix for the same reason.
 */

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

/**
 * Live review, second pass (F2, verified live): the session-error and
 * session-building branches never mounted `<Help/>`/`<SettingsModal/>`
 * either — `⌘,`/`?` set the (global) store flag with nothing to show it,
 * and Settings/Help then popped open minutes later once the session
 * resolved into the full view, which DOES mount them. Fixed structurally:
 * `App.tsx` now mounts both ONCE, wrapping all four branches, so no branch
 * can omit them.
 */

/**
 * Live review (loading-indicator pass, folded into the F2 structural fix):
 * `<BusyAnnouncer/>` was hand-copied into EACH of the four branches
 * independently before `mainContent` + the shared wrapper — a duplicate
 * live region means two screen-reader announcements for the same busy
 * state. One assertion per branch, directly against the DOM.
 */

/** A 503 + `offline: true` — exactly what every guarded server route returns. */
const offlineResponse = (): Response =>
  new Response(JSON.stringify({ error: "You're offline — GitHub is unreachable", offline: true }), {
    status: 503,
    headers: { "content-type": "application/json" },
  });

/** A recorded PUT body as a plain record — UI-state patches are always JSON objects. */
const asPatch = (body: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(body);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? { ...parsed }
    : {};
};

// The pane's shipped default, exercised where nothing has been persisted — the
// state most first-time users are in, and the one `resetUi` deliberately does
// not reproduce (it starts the pane closed so suites that aren't about the pane
// don't have to think about it).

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
    await waitFor(() => expect(document.querySelector("[data-inbox-panel]")).not.toBeNull());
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
    await waitFor(() => expect(document.querySelector("[data-inbox-panel]")).not.toBeNull());
    const panel = document.querySelector<HTMLElement>("[data-inbox-panel]")!;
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
  client.setQueryData(bootKey(), {
    initialPr: null,
    currentRepo: null,
    viewer: null,
    historyPolicy: "eager",
    localChanges: [],
  } satisfies BootPayload);
  client.setQueryData(recentPrsKey(), { prs: [] });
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
        L1: identityFor("Add widgets to the settings modal"),
        L3: identityFor("Rework the gadget rail"),
      },
    });
    renderAppNoSessions();

    // Both titles are restored synchronously off the snapshots, with no session anywhere.
    expect(useUi.getState().identities["L1"]?.title).toBe("Add widgets to the settings modal");
    expect(useUi.getState().identities["L3"]?.title).toBe("Rework the gadget rail");

    fireEvent.keyDown(document.body, { key: "t" });
    const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
    expect(popup.textContent).toContain("Add widgets to the settings modal");

    await waitFor(() =>
      expect(requests.some((line) => line.includes("/api/prs/identity"))).toBe(true),
    );

    // Hovering the INACTIVE tab via sessions menu must not change that (the tooltip design's own
    // rule, still true now that the card has more to show).
    const inactive = popup.querySelector<HTMLElement>(
      '[data-session-key="L1"] [data-sessions-part="row-main"]',
    )!;
    act(() => {
      fireEvent.mouseEnter(inactive);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });

    const prScoped = requests.filter((line) => line.includes("/api/pr/L1/"));
    expect(prScoped).toEqual([]);
    // …while the ACTIVE tab's own session is fetched exactly as before.
    expect(requests.filter((line) => line === "GET /api/pr/L3/session")).toHaveLength(1);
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
        L1: { ...identityFor("Add widgets to the settings modal"), asOf: twoHoursAgo },
        L3: { ...identityFor("Rework the gadget rail"), asOf: twoHoursAgo },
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
      '[data-session-key="L1"] [data-sessions-part="row-main"]',
    )!;
    act(() => {
      fireEvent.mouseEnter(inactive);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    const card =
      [...document.querySelectorAll<HTMLElement>('[role="tooltip"][data-width="wide"]')].find(
        (el) => el.textContent?.includes("octo/purr#7"),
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
                  L1: identityFor("Add widgets to the settings modal"),
                  L3: identityFor("Rework the gadget rail"),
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
        expect(useUi.getState().identities["L1"]?.title).toBe("Add widgets to the settings modal"),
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
      expect(Object.keys(withIdentities[0]?.tabIdentities ?? {}).toSorted()).toEqual(["L1", "L3"]);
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
      expect(screen.getByText("Add widgets", { selector: "[data-pr-title-text]" })).toBeDefined(),
    );
    expect(document.querySelectorAll(".doctabs.pr-tabs")).toHaveLength(0);
    expect(document.querySelectorAll('[data-focus-fallback="sessions-trigger"]')).toHaveLength(1);

    // Browse mode
    act(() => showLanding());
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());
    expect(document.querySelectorAll(".doctabs.pr-tabs")).toHaveLength(0);
    expect(document.querySelectorAll('[data-focus-fallback="sessions-trigger"]')).toHaveLength(1);

    // Error state
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(bootKey(), {
      initialPr: fixtureRef,
      currentRepo: null,
      viewer: null,
      historyPolicy: "eager",
      localChanges: [],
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
      expect(document.querySelectorAll('[data-focus-fallback="sessions-trigger"]')).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("navigates A → Browse → return A without losing scope, file, panels, or inspector state", async () => {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() =>
      expect(screen.getByText("Add widgets", { selector: "[data-pr-title-text]" })).toBeDefined(),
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
      expect(screen.getByText("Add widgets", { selector: "[data-pr-title-text]" })).toBeDefined(),
    );

    // Navigate to Browse via toolbar Browse action
    const browseBtn = screen.getByRole("button", { name: "Browse" });
    fireEvent.click(browseBtn);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());
    expect(useUi.getState().pr).toBeNull();

    // SessionList band is visible with the open session
    const sessionBand = await waitFor(() => {
      const el = document.querySelector("[data-session-list]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(screen.getByRole("heading", { name: "Open sessions 1" })).toBeDefined();
    expect(sessionBand.querySelector("[data-session-list-row]")).not.toBeNull();
    expect(screen.getByText("purr#7", { selector: '[data-session-row-ref="band"]' })).toBeDefined();

    // Clicking the row restores the review session
    const rowBtn = sessionBand.querySelector<HTMLButtonElement>("[data-session-list-row]")!;
    fireEvent.click(rowBtn);

    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(document.querySelector("[data-session-list]")).toBeNull();
    expect(screen.getByText("Add widgets", { selector: "[data-pr-title-text]" })).toBeDefined();
  });

  it("navigates A → Browse → B → Browse → return B", async () => {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef, otherRef], booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() =>
      expect(screen.getByText("Add widgets", { selector: "[data-pr-title-text]" })).toBeDefined(),
    );

    // Browse from A
    fireEvent.click(screen.getByRole("button", { name: "Browse" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());
    expect(screen.getByRole("button", { name: /Return to review.*purr#7/i })).toBeDefined();

    // Open B from sessions menu
    fireEvent.keyDown(document.body, { key: "t" });
    const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
    const tabB = popup.querySelector<HTMLElement>(
      '[data-session-key="L3"] [data-sessions-part="row-main"]',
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
    expect(
      screen.getByText("widgets#3", { selector: '[data-session-row-ref="popover"]' }),
    ).toBeDefined();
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
      expect(screen.getByText("Add widgets", { selector: "[data-pr-title-text]" })).toBeDefined(),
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
    expect(popup.querySelectorAll("[data-session-row]")).toHaveLength(0);
    expect(popup.querySelectorAll('[data-sessions-part="foot"]')).toHaveLength(2);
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
    client.setQueryData(bootKey(), {
      initialPr: fixtureRef,
      currentRepo: null,
      viewer: null,
      historyPolicy: "eager",
      localChanges: [],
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

  it('entering a review focuses [data-focus-fallback="sessions-trigger"], never a PrDock tab', async () => {
    resetUi({ pr: null, tabs: [fixtureRef], booted: true });
    renderApp({ initialPr: null });
    await waitFor(() => expect(screen.getByRole("heading", { name: "Browse" })).toBeDefined());

    act(() => {
      openPr(fixtureRef);
    });

    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    await waitFor(() => {
      expect(document.activeElement?.getAttribute("data-focus-fallback")).toBe("sessions-trigger");
    });
    expect(document.activeElement?.closest("[data-dock-tab]")).toBeNull();
  });

  it("active PR panels carry aria-label and have no dangling aria-labelledby", async () => {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() =>
      expect(screen.getByText("Add widgets", { selector: "[data-pr-title-text]" })).toBeDefined(),
    );

    const panel = document.querySelector("#active-pr-panel");
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("aria-label")).toBe(`${fixtureRef.repoPath}#${fixtureRef.number}`);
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
      expect(screen.getByText("Add widgets", { selector: "[data-pr-title-text]" })).toBeDefined(),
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
      expect(screen.getByText("Add widgets", { selector: "[data-pr-title-text]" })).toBeDefined(),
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
    history.replaceState(null, "", "#pr=L1");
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
    history.replaceState(null, "", "#pr=L1");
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
                removedLines: 0,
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
      const el = document.querySelector<HTMLTextAreaElement>('[data-draft="true"] textarea');
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.change(textarea, { target: { value: "Careful review comment" } });
    expect(textarea.value).toBe("Careful review comment");

    // Press ⌘↵ to submit
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });

    // POST is now in flight
    await waitFor(() => expect(calls.some((u) => u.includes("/review/comments"))).toBe(true));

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

describe("a persisted merge outcome without a usable session (async-merge §3.6)", () => {
  it.each([
    ["loading", () => new Promise<Response>(() => {})],
    ["failed", () => Promise.resolve(offlineResponse())],
  ] as const)(
    "a %s tab asks no merge operations when its ref says its provider does not merge",
    async (_state, sessionAnswer) => {
      const asked = async (merge: boolean): Promise<boolean> => {
        cleanup();
        const fetchMock = vi.fn((path: string, options?: RequestInit) => {
          if (options?.method === "PUT") return Promise.resolve(new Response("{}"));
          if (path.includes("/merge/operations")) {
            return Promise.resolve(new Response(JSON.stringify({ operations: [] })));
          }
          return sessionAnswer();
        });
        vi.stubGlobal("fetch", fetchMock);
        // A local change as the server names it: no account, and its provider's column.
        const local = {
          ...fixtureRef,
          needsAccount: false,
          capabilities: { ...GITHUB_CAPABILITIES, merge },
        };
        resetUi({ pr: local, tabs: [local], booted: false });
        renderAppNoSessions();
        await waitFor(() =>
          expect(fetchMock.mock.calls.some(([p]) => p.endsWith("/session"))).toBe(true),
        );
        await act(async () => {
          await new Promise((r) => setTimeout(r, 50));
        });
        return fetchMock.mock.calls.some(([p]) => p.includes("/merge/operations"));
      };
      expect(await asked(false)).toBe(false);
      // The same tab, its provider merging: the outcome it may have kept is read.
      expect(await asked(true)).toBe(true);
    },
  );

  it("still shows the unknown outcome, its link and Dismiss while the PR can't open", async () => {
    const fetchMock = vi.fn((path: string, options?: RequestInit) => {
      if (options?.method === undefined && path.endsWith("/api/pr/L1/merge/operations")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              operations: [makeMergeOperation({ state: "outcome_unknown", result: undefined })],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      if (options?.method === "PUT") return Promise.resolve(new Response("{}"));
      return Promise.resolve(offlineResponse());
    });
    vi.stubGlobal("fetch", fetchMock);
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: false });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    // No session to take the PR's URL from: the link is built on the host's web origin.
    client.setQueryData(authKey(), makeAuth({ webOrigin: "https://ghe.example:8443" }));
    renderAppNoSessions(client);
    await waitFor(() =>
      expect(
        screen.getByText("Couldn't confirm whether #7 merged — check on GitHub"),
      ).toBeDefined(),
    );
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeDefined();
    expect(screen.getByRole("link", { name: "Open on GitHub" }).getAttribute("href")).toBe(
      "https://ghe.example:8443/octo/purr/pull/7",
    );
    const fullMergeReads = fetchMock.mock.calls.filter(([p]) => p.endsWith("/api/pr/L1/merge"));
    expect(fullMergeReads).toHaveLength(0);
  });

  const PAGE = "https://ghe.example:8443/octo/purr/pull/7";
  const unknownOutcome = makeMergeOperation({ state: "outcome_unknown", result: undefined });
  it.each([
    ["recorded with the PR's page", [{ ...unknownOutcome, url: PAGE }], PAGE],
    ["recorded before the page was kept", [unknownOutcome], null],
    [
      "after an older, dismissed one recorded without it",
      [
        makeMergeOperation({
          opId: "op-0",
          state: "outcome_unknown",
          result: undefined,
          acked: true,
          startedAt: "2026-09-01T00:00:00Z",
        }),
        { ...unknownOutcome, url: PAGE },
      ],
      PAGE,
    ],
  ])(
    "still shows the unknown outcome and Dismiss on a tab a link opened by its locator alone, %s",
    async (_name, operations, url) => {
      const fetchMock = vi.fn((path: string, options?: RequestInit) => {
        if (options?.method === undefined && path.endsWith("/api/pr/L1/merge/operations")) {
          return Promise.resolve(
            new Response(JSON.stringify({ operations }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (options?.method === "PUT") return Promise.resolve(new Response("{}"));
        return Promise.resolve(offlineResponse());
      });
      vi.stubGlobal("fetch", fetchMock);
      resetUi({ pr: { locator: "L1" }, tabs: [{ locator: "L1" }], booted: false });
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      client.setQueryData(authKey(), makeAuth({ webOrigin: "https://ghe.example:8443" }));
      renderAppNoSessions(client);
      await waitFor(() =>
        expect(
          screen.getByText("Couldn't confirm whether #7 merged — check on GitHub"),
        ).toBeDefined(),
      );
      expect(screen.getByRole("region", { name: "Merge #7" })).toBeDefined();
      expect(screen.getByRole("button", { name: "Dismiss" })).toBeDefined();
      // Never built from the locator: the server's page, or no link at all.
      expect(
        screen.queryByRole("link", { name: "Open on GitHub" })?.getAttribute("href") ?? null,
      ).toBe(url);
    },
  );

  it("Dismiss in the standalone view removes the notice", async () => {
    queryClient.clear();
    resetMergeOperationsForTests();
    let acked = false;
    const fetchMock = vi.fn((path: string, options?: RequestInit) => {
      if (options?.method === undefined && path.endsWith("/api/pr/L1/merge/operations")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              operations: acked
                ? []
                : [makeMergeOperation({ state: "outcome_unknown", result: undefined })],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      if (options?.method === "POST" && path.endsWith("/api/pr/L1/merge/ack")) {
        acked = true;
        settleMergeOperation(
          makeMergeOperation({ state: "outcome_unknown", acked: true, revision: "rev-2" }),
        );
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (options?.method === "PUT") return Promise.resolve(new Response("{}"));
      return Promise.resolve(offlineResponse());
    });
    vi.stubGlobal("fetch", fetchMock);
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], booted: false });
    renderAppNoSessions(queryClient);
    await waitFor(() =>
      expect(
        screen.getByText("Couldn't confirm whether #7 merged — check on GitHub"),
      ).toBeDefined(),
    );
    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    fireEvent.click(dismiss);
    await waitFor(() => {
      expect(screen.queryByText("Couldn't confirm whether #7 merged — check on GitHub")).toBeNull();
    });
  });
});

/* ============================================ an unanswered guess across a relaunch
 *
 * Routing guessed the tab's identity (spec §8.1) and nobody answered: the tab
 * does not save the guess as its identity (`tabActing`), so a relaunch names
 * none on its first acting read, the server routes again, and the first write
 * still asks who posts.
 */
// PR scoping reads a provider-named locator (one holding a colon) from the path.
const guessedRef = testRef(7, { locator: "test:L7" });
const GUESSED_PR = prApiPath(guessedRef);

const actingScopes: PrActingPayload["scopes"] = {
  repo: { key: "octo/purr", label: "octo/purr" },
  owner: { key: "octo", label: "octo" },
};

const guessedActing: PrActingPayload = {
  identityKey: "u-octo",
  scopes: actingScopes,
  login: "octocat",
  revision: "rev-octo",
  notice: { reason: "default", from: null },
  choices: [{ identityKey: "u-hubot", login: "hubot" }],
  remembered: null,
};

/** A JSON answer stamped with the guessed identity's revision. */
const revOctoReply = (body: unknown, status = 200): Promise<Response> =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "x-purr-account": "rev-octo" },
    }),
  );

/** Boots the app on the shared client, as a launch with nothing cached would. */
const launchOnSharedClient = (): void => {
  queryClient.setQueryData(bootKey(), {
    initialPr: null,
    currentRepo: null,
    viewer: null,
    historyPolicy: "eager",
    localChanges: [],
  } satisfies BootPayload);
  queryClient.setQueryData(recentPrsKey(), { prs: [] });
  queryClient.setQueryData(connectivityKey, onlineConnectivity);
  render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  );
};

describe("a guessed tab across a relaunch", () => {
  let uninstall: (() => void) | undefined;
  afterEach(() => {
    settleIdentityAnswer(false);
    uninstall?.();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("a guessed tab relaunched still asks before its first write", async () => {
    const actingReads: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        if (path === `${GUESSED_PR}/acting` && method === "GET") {
          actingReads.push(new Headers(init?.headers).get("x-purr-identity"));
          return revOctoReply(guessedActing);
        }
        if (path === `${GUESSED_PR}/review/comments` && method === "POST")
          return revOctoReply({ error: "Who posts this?", code: "identity-unanswered" }, 409);
        if (method === "PUT") return Promise.resolve(new Response("{}"));
        return Promise.resolve(offlineResponse());
      }),
    );
    uninstall = installPrScope();

    resetUi({ pr: guessedRef, tabs: [guessedRef], booted: true });
    launchOnSharedClient();
    await waitFor(() => expect(actingReads).toHaveLength(1));
    await waitFor(() =>
      expect(queryClient.getQueryData<PrActingPayload>(actingKey(guessedRef))?.notice).toEqual(
        guessedActing.notice,
      ),
    );
    expect(useUi.getState().tabActing).toEqual({});
    expect(readSession().tabActing ?? {}).toEqual({});

    // Relaunch: the store restores what was saved.
    cleanup();
    settleIdentityAnswer(false);
    queryClient.clear();
    resetUi({
      pr: guessedRef,
      tabs: [guessedRef],
      booted: true,
      tabActing: readSession().tabActing ?? {},
    });
    launchOnSharedClient();
    await waitFor(() => expect(actingReads).toHaveLength(2));
    expect(actingReads).toEqual([null, null]);

    const write = post(`${GUESSED_PR}/review/comments`, { body: "hi" });
    const sheet = await screen.findByRole("dialog", { name: "Post as @octocat?" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));
    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
  });
});

/* ============================================ a signed-out default beside a serving identity
 *
 * The default account signed out while the server says another identity can
 * act: the PR stays open, Browse and the tab switcher stay reachable, and the
 * default's sign-in is a notice. When no identity can act, or with one
 * identity, the Sign in screen stands in as before.
 */
describe("a signed-out default account", () => {
  let uninstall: (() => void) | undefined;
  afterEach(() => {
    uninstall?.();
    queryClient.clear();
    resetAccountRevisionForTests();
    vi.unstubAllGlobals();
  });

  const hubotIdentity = {
    identityKey: "u-hubot",
    login: "hubot",
    source: "app",
    status: "available",
    confirmed: true,
  } as const;

  const launch = async (
    acting: PrActingPayload | null,
    { anyCanAct, alone = false }: { anyCanAct?: boolean; alone?: boolean } = {},
  ): Promise<void> => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(offlineResponse())),
    );
    uninstall = installPrScope();
    await setAccountRevision("rev-default");
    resetUi({ pr: acting === null ? null : fixtureRef, tabs: [fixtureRef], booted: true });
    queryClient.setQueryData(authKey(), {
      revision: "rev-default",
      state: "signed-out",
      reason: "expired",
      source: null,
      host: "github.com",
      login: null,
      credentialStorage: null,
      device: null,
      appAvailable: true,
      identities: [
        {
          identityKey: "u-octo",
          login: "octocat",
          source: "app",
          status: "needs-sign-in",
          confirmed: true,
        },
        ...(alone ? [] : [hubotIdentity]),
      ],
      capabilities: GITHUB_CAPABILITIES,
      confirmed: true,
      ...(anyCanAct === undefined ? {} : { anyCanAct }),
    });
    if (acting !== null) {
      queryClient.setQueryData(actingKey(fixtureRef), { ...acting, previousRevision: null });
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
      queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    }
    launchOnSharedClient();
  };

  const hubotServes: PrActingPayload = {
    identityKey: "u-hubot",
    scopes: actingScopes,
    login: "hubot",
    revision: "rev-hubot",
    notice: null,
    choices: [{ identityKey: "u-octo", login: "octocat" }],
  };
  const octocatServes: PrActingPayload = {
    identityKey: "u-octo",
    scopes: actingScopes,
    login: "octocat",
    revision: "rev-default",
    notice: null,
    choices: [],
  };

  it("keeps a PR another identity serves open, naming the default's sign-in as a notice", async () => {
    await launch(hubotServes, { anyCanAct: true });
    await screen.findByText(
      "purr's default account @octocat is signed out. This tab keeps working as @hubot.",
    );
    expect(document.querySelector("main[data-signin]")).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    // The PR's own toolbar, not the signed-out one.
    expect(screen.getByRole("button", { name: "PR details" })).toBeTruthy();
    // Shortcuts stay live.
    fireEvent.keyDown(document.body, { key: "K", metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");
  });

  it("Browse from a tab another identity serves shows Browse, and the tab stays reachable", async () => {
    await launch(hubotServes, { anyCanAct: true });
    await screen.findByText(
      "purr's default account @octocat is signed out. This tab keeps working as @hubot.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Browse" }));
    await waitFor(() => expect(useUi.getState().pr).toBeNull());
    expect(document.querySelector("main[data-signin]")).toBeNull();
    expect(document.querySelector("[data-browse-heading]")).not.toBeNull();
    await screen.findByText("purr's default account @octocat is signed out.");
    expect(useUi.getState().tabs).toHaveLength(1);
    fireEvent.keyDown(document.body, { key: "K", metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");
  });

  it("auth-changed reads auth again: once another identity can act, the Sign in screen gives way to its tab", async () => {
    await launch(hubotServes, { anyCanAct: false });
    const cached = queryClient.getQueryData<AuthPayload>(authKey());
    let recovered = false;
    let authReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const path =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (path !== "/api/auth") return Promise.resolve(offlineResponse());
        authReads += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ ...cached, anyCanAct: recovered }), {
            headers: { "content-type": "application/json", "x-purr-account": "rev-default" },
          }),
        );
      }),
    );
    // The launch's own auth read (and its retry) settles first: nothing else reads auth again.
    await waitFor(() => expect(queryClient.getQueryState(authKey())?.fetchStatus).toBe("idle"), {
      timeout: 3_000,
    });
    expect(document.querySelector("main[data-signin]")).not.toBeNull();
    const before = authReads;

    // Another window's keychain Try again revived hubot; the server says auth-changed.
    recovered = true;
    act(() => {
      handleAuthChanged();
    });
    await waitFor(() => expect(document.querySelector("main[data-signin]")).toBeNull());
    expect(authReads).toBeGreaterThan(before);
    expect(useUi.getState().activeModal).not.toBe("settings");
    await screen.findByText(
      "purr's default account @octocat is signed out. This tab keeps working as @hubot.",
    );
    expect(screen.getByRole("button", { name: "PR details" })).toBeTruthy();
  });

  it("asks no sign-in of a restored tab while it opens, nor of the local change it turns out to be", async () => {
    const answered = Promise.withResolvers<PrRefPayload>();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) =>
        input === "/api/prs/resolve"
          ? answered.promise.then(
              (ref) =>
                new Response(JSON.stringify({ ref }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
            )
          : Promise.resolve(offlineResponse()),
      ),
    );
    uninstall = installPrScope();
    await setAccountRevision("rev-default");
    const local: PrRefPayload = {
      ...testRef(11, { repoPath: "octo/purr" }),
      locator: "testlocal:octo/purr#11",
      needsAccount: false,
    };
    // Restored with its locator alone: nothing says yet whether it needs an account.
    const bare = { locator: local.locator };
    resetUi({ pr: bare, tabs: [bare], booted: true });
    queryClient.setQueryData(
      authKey(),
      makeAuth({ state: "signed-out", login: null, anyCanAct: true }),
    );
    launchOnSharedClient();
    await waitFor(() => expect(document.querySelector("main[data-pr-loading]")).not.toBeNull());
    expect(document.querySelector("[data-default-sign-in]")).toBeNull();
    expect(document.querySelector("main[data-signin]")).toBeNull();

    answered.resolve(local);
    await waitFor(() =>
      expect(queryClient.getQueryState(resolvePrKey("locator", local.locator))?.status).toBe(
        "success",
      ),
    );
    expect(document.querySelector("[data-default-sign-in]")).toBeNull();
    expect(document.querySelector("main[data-signin]")).toBeNull();
  });

  it("shows the Sign in screen when no identity can act, with a PR or without", async () => {
    await launch(hubotServes, { anyCanAct: false });
    expect(document.querySelector("main[data-signin]")).not.toBeNull();
    expect(document.querySelector("[data-default-sign-in]")).toBeNull();
    cleanup();
    uninstall?.();
    queryClient.clear();
    await launch(null, { anyCanAct: false });
    expect(document.querySelector("main[data-signin]")).not.toBeNull();
    expect(document.querySelector("[data-default-sign-in]")).toBeNull();
  });

  it("with one identity, shows the Sign in screen for its PR and with no PR, as before", async () => {
    await launch(octocatServes, { alone: true });
    expect(document.querySelector("main[data-signin]")).not.toBeNull();
    expect(document.querySelector("[data-default-sign-in]")).toBeNull();
    cleanup();
    uninstall?.();
    queryClient.clear();
    await launch(null, { alone: true });
    expect(document.querySelector("main[data-signin]")).not.toBeNull();
    expect(document.querySelector("[data-default-sign-in]")).toBeNull();
  });
});

// Transient query failures settle after the native quick retries.
configure({ asyncUtilTimeout: 9000 });
vi.setConfig({ testTimeout: 15000 });
