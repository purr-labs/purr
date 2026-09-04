import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { BootPayload, LabelsPayload, PrRefPayload } from "@purr/api-types";

import { openInSplit, openPr } from "./actions.ts";
import {
  emptyReview,
  fixtureRef,
  makeSession,
  onlineConnectivity,
  resetUi,
  unchangedStatus,
} from "./test/fixtures.tsx";
import { parseHash } from "./lib/hash.ts";
import { persistGlobal, readGlobal, resetUiState, restoreUiStateTransport } from "./lib/uiState.ts";
import { connectivityKey, labelsKey, reviewKey, sessionKey, statusKey } from "./queries.ts";
import { closeTab, setActivePanel, useUi } from "./store.ts";
import { App } from "./App.tsx";

const sidebarWidthVar = (): string =>
  document.querySelector<HTMLElement>(".sidebar")!.style.getPropertyValue("--sidebar-width");
const railHeightVar = (): string =>
  document.querySelector<HTMLElement>(".sidebar")!.style.getPropertyValue("--rail-height");

/** `.sidebar.getBoundingClientRect()` is unmocked-zero in jsdom; stub a fixed layout. */
const stubSidebarRect = (): void => {
  const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
  vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 600));
};

/** A second PR (with its own seeded session) for multi-tab scenarios. */
const otherRef: PrRefPayload = { owner: "octo", repo: "widgets", number: 3 };

const renderApp = (boot: Omit<BootPayload, "currentRepo"> & Partial<BootPayload>): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["boot"], { currentRepo: null, ...boot } satisfies BootPayload);
  client.setQueryData(["recent-prs"], { prs: [] });
  client.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(reviewKey(fixtureRef), emptyReview);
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
  client.setQueryData(["boot"], { initialPr: null, currentRepo: null } satisfies BootPayload);
  client.setQueryData(["recent-prs"], { prs: [] });
  client.setQueryData(connectivityKey, onlineConnectivity);
  for (const ref of [fixtureRef, otherRef]) {
    client.setQueryData(reviewKey(ref), emptyReview);
    client.setQueryData(labelsKey(ref), { labels: [] } satisfies LabelsPayload);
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
    await waitFor(() => expect(screen.getByText(/No pull request open/)).toBeDefined());
    expect(useUi.getState().pr).toBeNull();
  });

  it("navigates into the PR the server pre-opened at launch", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(screen.getByText("Add widgets")).toBeDefined();
  });

  it("stays on the landing after closing the last tab of a deep-link boot", async () => {
    // Booted straight into a PR via #pr= — the boot fast path never ran. It
    // must not fire (and reopen the pre-opened PR) when the last tab closes.
    resetUi({ pr: fixtureRef, booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(screen.getByText("Add widgets")).toBeDefined());

    act(() => closeTab(fixtureRef));
    await waitFor(() => expect(screen.getByText(/No pull request open/)).toBeDefined());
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
      await waitFor(() => expect(screen.getByText(/No pull request open/)).toBeDefined());
      // Paste a PR URL into the landing selector; Enter takes the Open row.
      const combo = screen.getByRole("combobox");
      fireEvent.change(combo, { target: { value: "https://github.com/slow/repo/pull/1" } });
      fireEvent.keyDown(combo, { key: "Enter" });
      // The selector is gone and the tab exists at once, in a loading state.
      await waitFor(() => expect(screen.getByText(/Opening slow\/repo#1/)).toBeDefined());
      expect(screen.queryByRole("combobox")).toBeNull();
      expect(useUi.getState().tabs).toEqual([{ owner: "slow", repo: "repo", number: 1 }]);
      expect(fetchMock).toHaveBeenCalled(); // its session GET is hanging right now
      // Everything else stays interactive: another tab opens and switches.
      act(() => openPr(fixtureRef));
      await waitFor(() => expect(screen.getByText("Add widgets")).toBeDefined());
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

const changeHash = (hash: string): void => {
  history.replaceState(null, "", hash || " ");
  fireEvent(window, new HashChangeEvent("hashchange"));
};

describe("selector shortcut", () => {
  beforeEach(() => resetUi({ pr: null, booted: false, selectorOpen: false }));

  it("toggles on plain ⌘K but leaves extra-modifier combos to the browser", async () => {
    // Inside a PR view — on the landing the inline selector consumes the flag.
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    fireEvent.keyDown(document.body, { key: "k", metaKey: true, shiftKey: true });
    expect(useUi.getState().selectorOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true, altKey: true });
    expect(useUi.getState().selectorOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "K", metaKey: true });
    expect(useUi.getState().selectorOpen).toBe(true);
  });
});

describe("settings shortcut", () => {
  beforeEach(() => resetUi({ pr: fixtureRef, booted: false, settingsOpen: false }));

  it("toggles Settings on plain ⌘, but leaves extra-modifier combos to the browser", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    fireEvent.keyDown(document.body, { key: ",", metaKey: true, shiftKey: true });
    expect(useUi.getState().settingsOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: ",", ctrlKey: true, altKey: true });
    expect(useUi.getState().settingsOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: ",", metaKey: true });
    expect(useUi.getState().settingsOpen).toBe(true);
    fireEvent.keyDown(document.body, { key: ",", metaKey: true });
    expect(useUi.getState().settingsOpen).toBe(false);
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
    expect(useUi.getState().helpOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "?", shiftKey: true });
    expect(useUi.getState().helpOpen).toBe(true);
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
    await waitFor(() => expect(screen.getByText(/No pull request open/)).toBeDefined());

    changeHash("#pr=octo/purr/7");
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(screen.getByText("Add widgets")).toBeDefined();

    changeHash("");
    await waitFor(() => expect(useUi.getState().pr).toBeNull());
    expect(screen.getByText(/No pull request open/)).toBeDefined();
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
      expect(screen.getByText(/No pull request open/)).toBeDefined();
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
      await waitFor(() => expect(screen.getByText("Add widgets")).toBeDefined());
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
    await waitFor(() => expect(screen.getByText("Add widgets")).toBeDefined());
    stubSidebarRect();
    expect(sidebarWidthVar()).toBe("320px");

    const handle = document.querySelector(".sidebar-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 320, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 420 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    expect(sidebarWidthVar()).toBe("420px");
    expect(readGlobal().sidebarWidth).toBe(420);
  });

  it("double-clicking the sidebar-resize-handle resets it to the 320px default", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(screen.getByText("Add widgets")).toBeDefined());
    stubSidebarRect();

    const handle = document.querySelector(".sidebar-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 320, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 500 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(sidebarWidthVar()).toBe("500px");

    fireEvent.dblClick(handle);
    expect(sidebarWidthVar()).toBe("320px");
    expect(readGlobal().sidebarWidth).toBe(320);
  });

  it("dragging the rail-resize-handle updates --rail-height and persists it", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(screen.getByText("Add widgets")).toBeDefined());
    stubSidebarRect();
    expect(railHeightVar()).toBe("40%");

    const handle = document.querySelector(".rail-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 0, clientY: 100, pointerId: 1 });
    // rect top 0, height 600 -> 300/600 = 50%.
    fireEvent(
      document,
      new PointerEvent("pointermove", { pointerId: 1, clientX: 0, clientY: 300 }),
    );
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    expect(railHeightVar()).toBe("50%");
    expect(readGlobal().railHeight).toBe(50);
  });

  it("keyboard arrows resize the handles without a pointer", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(screen.getByText("Add widgets")).toBeDefined());

    const widthHandle = document.querySelector(".sidebar-resize-handle")!;
    fireEvent.keyDown(widthHandle, { key: "ArrowRight" });
    expect(sidebarWidthVar()).toBe("336px"); // default 320 + 16px step

    const railHandle = document.querySelector(".rail-resize-handle")!;
    fireEvent.keyDown(railHandle, { key: "ArrowDown" });
    expect(railHeightVar()).toBe("44%"); // default 40 + 4pp step
  });

  it("restores both persisted values on a fresh mount", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(screen.getByText("Add widgets")).toBeDefined());
    stubSidebarRect();

    fireEvent.pointerDown(document.querySelector(".sidebar-resize-handle")!, {
      clientX: 320,
      pointerId: 1,
    });
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 450 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(readGlobal().sidebarWidth).toBe(450);

    // Remount, as a fresh app boot would (a real reload, or a relaunch): the
    // persisted width should be in effect, not the 320px default.
    //
    // The persisted value is re-seeded explicitly because `resetUi` also clears
    // the durable cache (see test/persistenceIsolation.test.ts — leaving it
    // populated is how UI-state writes leaked into other tests). That is a
    // faithful stand-in for a real boot, where `loadUiState` fills the cache
    // from the server before anything mounts; relying on the drag above to leave
    // it behind was only ever testing cache residue.
    cleanup();
    resetUi({ pr: fixtureRef, booted: true });
    persistGlobal({ sidebarWidth: 450, railHeight: 55 });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(screen.getByText("Add widgets")).toBeDefined());
    expect(sidebarWidthVar()).toBe("450px");
    expect(railHeightVar()).toBe("55%");
  });
});

// The Conversation pane is LAYOUT, not an overlay: `d` toggles it, Escape
// (which resets every dismissible surface) deliberately leaves it alone, and
// each PR tab remembers its own choice. The pane renders the PR title too, so
// its presence is asserted through `.conversation-pane` rather than by text.
/** The Conversation column, when it is up. */
const conversationPane = (): HTMLElement | null => document.querySelector(".conversation-pane");

describe("conversation pane", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true, conversationOpen: false });
    // src/test/setup.ts seeds the pane CLOSED for every other suite (it renders
    // the PR title, which would otherwise match twice); these cases own that
    // pref, so they start from an EMPTY store and state it themselves. AFTER
    // `resetUi`, which moves the active tab and so writes through the store's
    // own persistence subscription.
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
    expect(useUi.getState().scope).toBe("head");
    // And it boots a real file, rather than the path-less state the old
    // overview scope left behind (bug #10).
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    expect(useUi.getState().path).toBe("src/widget.ts");
    history.replaceState(null, "", " ");
  });

  it("dragging its handle resizes the column and persists the width", async () => {
    resetUi({ pr: fixtureRef, booted: true, conversationOpen: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(conversationPane()).not.toBeNull());
    expect(conversationPane()!.style.width).toBe("400px");
    // jsdom reports a zero rect; stub the column's own geometry.
    vi.spyOn(conversationPane()!, "getBoundingClientRect").mockReturnValue(
      new DOMRect(600, 0, 400, 600),
    );

    const handle = document.querySelector(".conversation-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 600, pointerId: 1 });
    // The handle is on the LEFT edge: dragging left widens the column.
    fireEvent(document, new PointerEvent("pointermove", { pointerId: 1, clientX: 500 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    expect(conversationPane()!.style.width).toBe("500px");
    expect(readGlobal().conversationWidth).toBe(500);

    // Clamped at the 720px max, and reset by a double-click.
    fireEvent.keyDown(handle, { key: "End" });
    expect(conversationPane()!.style.width).toBe("720px");
    fireEvent.dblClick(handle);
    expect(conversationPane()!.style.width).toBe("400px");
  });
});
