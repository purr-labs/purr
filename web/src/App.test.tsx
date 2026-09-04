import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { BootPayload, PrRefPayload } from "@purr/api-types";

import { openInSplit, openPr } from "./actions.ts";
import { emptyReview, fixtureRef, makeSession, resetUi } from "./test/fixtures.tsx";
import { parseHash } from "./lib/hash.ts";
import { readGlobal, resetUiState } from "./lib/uiState.ts";
import { reviewKey, sessionKey } from "./queries.ts";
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
    // No session is seeded for this ref, and the fetch behind it fails.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("gh exploded")));
    try {
      resetUi({ pr: { owner: "bad", repo: "repo", number: 1 }, booted: false });
      renderApp({ initialPr: null });
      await waitFor(() => expect(useUi.getState().pr).toBeNull());
      expect(screen.getByText(/Could not open bad\/repo#1/).textContent).toContain("gh exploded");
      expect(screen.getByText(/No pull request open/)).toBeDefined();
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

    // Remount, as a fresh app boot would (a real reload, or reopening the
    // tab): the width the last drag left it at should still be in effect,
    // not the 320px default.
    cleanup();
    resetUi({ pr: fixtureRef, booted: true });
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(screen.getByText("Add widgets")).toBeDefined());
    expect(sidebarWidthVar()).toBe("450px");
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
