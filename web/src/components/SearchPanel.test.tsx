import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { SessionPayload } from "@purr/api-types";

import { searchKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { readGlobal } from "../lib/uiState.ts";
import {
  fixtureRef,
  makeFile,
  makeSearchResponse,
  makeSearchResult,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { SearchPanel } from "./SearchPanel.tsx";

/**
 * Mirrors the app-wide singleton into a fresh, render-local client: `useSearch`
 * and `useSession` (hooks inside the panel) read the local client via context,
 * while `jumpToSearchResult` (a plain function called from an onClick) reads
 * the app-wide singleton directly — same split `NotesPanel.test.tsx` works
 * around.
 */
const renderPanel = (session: SessionPayload = makeSession()): QueryClient => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  render(
    <QueryClientProvider client={client}>
      <SearchPanel />
    </QueryClientProvider>,
  );
  return client;
};

const input = (): HTMLInputElement => screen.getByPlaceholderText("Search…");

const type = (text: string): void => {
  fireEvent.change(input(), { target: { value: text } });
};

const settle = (): void => {
  act(() => {
    vi.advanceTimersByTime(300);
  });
};

/** Mirrors App.tsx's own global keymap closely enough for the two tests
 * below: a bubble-phase `document` Escape listener that closes the panel. */
const closePanelOnEscape = (event: KeyboardEvent): void => {
  if (event.key === "Escape") useUi.setState({ searchPanelOpen: false });
};

/** Installs `closePanelOnEscape` for the duration of a test; returns the
 * matching teardown. */
const installEscapeClosesPanel = (): (() => void) => {
  document.addEventListener("keydown", closePanelOnEscape);
  return () => document.removeEventListener("keydown", closePanelOnEscape);
};

describe("SearchPanel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetUi({ scope: "head", path: null, booted: true, searchPanelOpen: true, searchMode: "diff" });
  });

  afterEach(() => {
    vi.useRealTimers();
    queryClient.clear();
  });

  it("renders nothing when closed", () => {
    resetUi({ searchPanelOpen: false });
    renderPanel();
    expect(screen.queryByPlaceholderText("Search…")).toBeNull();
  });

  it("shows the ctx input only in context mode, and switching modes toggles it", () => {
    renderPanel();
    expect(screen.queryByLabelText("Context lines")).toBeNull();
    fireEvent.click(screen.getByLabelText("PR diff + context"));
    expect(useUi.getState().searchMode).toBe("context");
    expect(screen.getByLabelText("Context lines")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Repo"));
    expect(useUi.getState().searchMode).toBe("repo");
    expect(screen.queryByLabelText("Context lines")).toBeNull();
  });

  it("changing the ctx number input persists the value", () => {
    resetUi({ searchPanelOpen: true, searchMode: "context", searchCtx: 3 });
    renderPanel();
    fireEvent.change(screen.getByLabelText("Context lines"), { target: { value: "7" } });
    expect(useUi.getState().searchCtx).toBe(7);
    expect(readGlobal().searchCtx).toBe(7);
  });

  it("debounces the query before searching", () => {
    renderPanel();
    expect(screen.getByText("Type to search.")).toBeTruthy();
    type("widget");
    // Still showing the pre-debounce placeholder — nothing has fired yet.
    expect(screen.getByText("Type to search.")).toBeTruthy();
    settle();
    expect(screen.queryByText("Type to search.")).toBeNull();
  });

  it("groups results by file, highlights the match, and shows a count", () => {
    const session = makeSession({ headFiles: [makeFile("src/widget.ts")] });
    const client = renderPanel(session);
    client.setQueryData(
      searchKey(fixtureRef, "widget", "diff", 3),
      makeSearchResponse([
        makeSearchResult({
          path: "src/widget.ts",
          line: 3,
          side: "RIGHT",
          text: "const widget = 1;",
          matchStart: 6,
          matchEnd: 12,
          kind: "add",
        }),
        makeSearchResult({
          path: "src/widget.ts",
          line: 10,
          side: "RIGHT",
          text: "widget.reset();",
          matchStart: 0,
          matchEnd: 6,
          kind: "context",
        }),
      ]),
    );
    type("widget");
    settle();
    expect(screen.getByText("2 matches")).toBeTruthy();
    expect(screen.getByText("src/widget.ts")).toBeTruthy();
    expect(screen.getAllByText("widget", { selector: "mark" })).toHaveLength(2);
  });

  it("shows a truncated notice when the server flags one", () => {
    const client = renderPanel();
    client.setQueryData(
      searchKey(fixtureRef, "widget", "diff", 3),
      makeSearchResponse([makeSearchResult()], { truncated: true }),
    );
    type("widget");
    settle();
    expect(screen.getByText(/1 match/)).toBeTruthy();
    expect(screen.getByText(/refine your search/)).toBeTruthy();
  });

  it("marks a repo-mode result whose file isn't in the head diff as unopenable", () => {
    resetUi({ searchPanelOpen: true, searchMode: "repo" });
    const session = makeSession({ headFiles: [makeFile("src/widget.ts")] });
    const client = renderPanel(session);
    client.setQueryData(
      searchKey(fixtureRef, "token", "repo", 3),
      makeSearchResponse([
        makeSearchResult({
          path: "docs/README.md",
          line: 1,
          side: undefined,
          text: "a TOKEN here",
          matchStart: 2,
          matchEnd: 7,
          kind: "repo",
        }),
      ]),
    );
    type("token");
    settle();
    const button = screen.getByRole("button", { name: /TOKEN here/ });
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    // Disabled buttons don't fire onClick in the DOM — nothing should change.
    expect(useUi.getState().path).toBeNull();
  });

  it("a repo-mode result whose file IS in the head diff stays openable", () => {
    resetUi({ searchPanelOpen: true, searchMode: "repo" });
    const session = makeSession({ headFiles: [makeFile("src/widget.ts")] });
    const client = renderPanel(session);
    client.setQueryData(
      searchKey(fixtureRef, "widget", "repo", 3),
      makeSearchResponse([
        makeSearchResult({
          path: "src/widget.ts",
          line: 9,
          side: undefined,
          text: "const widget_const = 3;",
          matchStart: 6,
          matchEnd: 12,
          kind: "repo",
        }),
      ]),
    );
    type("widget");
    settle();
    const button = screen.getByRole("button", { name: /widget_const/ });
    expect(button.hasAttribute("disabled")).toBe(false);
  });

  it("clicking an openable result jumps to it: head scope, file, and focus+flash the line", () => {
    resetUi({ searchPanelOpen: true, scope: "c1oid", path: null, searchMode: "diff" });
    const session = makeSession({ headFiles: [makeFile("src/widget.ts")] });
    const client = renderPanel(session);
    client.setQueryData(
      searchKey(fixtureRef, "widget", "diff", 3),
      makeSearchResponse([
        makeSearchResult({
          path: "src/widget.ts",
          line: 4,
          side: "RIGHT",
          text: "const widget = 2;",
          matchStart: 6,
          matchEnd: 12,
          kind: "add",
        }),
      ]),
    );
    type("widget");
    settle();
    fireEvent.click(screen.getByRole("button", { name: /widget/ }));

    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().focusLine).toBe("RIGHT:4");
    expect(useUi.getState().flashLine).toBe("RIGHT:4");
    expect(useUi.getState().searchPanelOpen).toBe(false);
  });

  it("ArrowDown/ArrowUp move the active result, and Enter opens the active one", () => {
    const session = makeSession({ headFiles: [makeFile("a.ts"), makeFile("b.ts")] });
    const client = renderPanel(session);
    client.setQueryData(
      searchKey(fixtureRef, "x", "diff", 3),
      makeSearchResponse([
        makeSearchResult({
          path: "a.ts",
          line: 1,
          side: "RIGHT",
          text: "x one",
          matchStart: 0,
          matchEnd: 1,
          kind: "add",
        }),
        makeSearchResult({
          path: "b.ts",
          line: 2,
          side: "RIGHT",
          text: "x two",
          matchStart: 0,
          matchEnd: 1,
          kind: "add",
        }),
      ]),
    );
    type("x");
    settle();
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    const buttons = screen.getAllByRole("button", { name: /x (one|two)/ });
    expect(buttons[1]?.className).toContain("active");
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useUi.getState().path).toBe("b.ts");
  });

  it("Cmd+Enter on input opens the active result in split view and closes the search panel", () => {
    resetUi({ searchPanelOpen: true, scope: "head", path: "a.ts" });
    const session = makeSession({ headFiles: [makeFile("a.ts"), makeFile("b.ts")] });
    const client = renderPanel(session);
    client.setQueryData(
      searchKey(fixtureRef, "x", "diff", 3),
      makeSearchResponse([
        makeSearchResult({
          path: "a.ts",
          line: 1,
          side: "RIGHT",
          text: "x one",
          matchStart: 0,
          matchEnd: 1,
          kind: "add",
        }),
        makeSearchResult({
          path: "b.ts",
          line: 2,
          side: "RIGHT",
          text: "x two",
          matchStart: 0,
          matchEnd: 1,
          kind: "add",
        }),
      ]),
    );
    type("x");
    settle();
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(useUi.getState().panels.panels).toHaveLength(1);

    fireEvent.keyDown(input(), { key: "Enter", metaKey: true });
    expect(useUi.getState().path).toBe("b.ts");
    expect(useUi.getState().panels.panels).toHaveLength(2);
    expect(useUi.getState().searchPanelOpen).toBe(false);
    expect(useUi.getState().drawerOpen).toBe(false);
  });

  it("Ctrl+Enter on input opens the active result in split view", () => {
    resetUi({ searchPanelOpen: true, scope: "head", path: "a.ts" });
    const session = makeSession({ headFiles: [makeFile("a.ts"), makeFile("b.ts")] });
    const client = renderPanel(session);
    client.setQueryData(
      searchKey(fixtureRef, "x", "diff", 3),
      makeSearchResponse([
        makeSearchResult({
          path: "b.ts",
          line: 2,
          side: "RIGHT",
          text: "x two",
          matchStart: 0,
          matchEnd: 1,
          kind: "add",
        }),
      ]),
    );
    type("x");
    settle();
    expect(useUi.getState().panels.panels).toHaveLength(1);

    fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
    expect(useUi.getState().path).toBe("b.ts");
    expect(useUi.getState().panels.panels).toHaveLength(2);
    expect(useUi.getState().searchPanelOpen).toBe(false);
  });

  it("Cmd+Enter on a focused result button opens it in split view", () => {
    resetUi({ searchPanelOpen: true, scope: "head", path: "a.ts" });
    const session = makeSession({ headFiles: [makeFile("a.ts"), makeFile("b.ts")] });
    const client = renderPanel(session);
    client.setQueryData(
      searchKey(fixtureRef, "x", "diff", 3),
      makeSearchResponse([
        makeSearchResult({
          path: "a.ts",
          line: 1,
          side: "RIGHT",
          text: "x one",
          matchStart: 0,
          matchEnd: 1,
          kind: "add",
        }),
        makeSearchResult({
          path: "b.ts",
          line: 2,
          side: "RIGHT",
          text: "x two",
          matchStart: 0,
          matchEnd: 1,
          kind: "add",
        }),
      ]),
    );
    type("x");
    settle();
    const buttons = screen.getAllByRole("button", { name: /x (one|two)/ });
    expect(useUi.getState().panels.panels).toHaveLength(1);

    fireEvent.keyDown(buttons[1]!, { key: "Enter", metaKey: true });
    expect(useUi.getState().path).toBe("b.ts");
    expect(useUi.getState().panels.panels).toHaveLength(2);
    expect(useUi.getState().searchPanelOpen).toBe(false);
  });

  it("Cmd+Enter with no search results does not open any file or drawer", () => {
    resetUi({ searchPanelOpen: true, scope: "head", path: "a.ts" });
    const session = makeSession({ headFiles: [makeFile("a.ts")] });
    const client = renderPanel(session);
    client.setQueryData(searchKey(fixtureRef, "nomatch", "diff", 3), makeSearchResponse([]));
    type("nomatch");
    settle();

    fireEvent.keyDown(input(), { key: "Enter", metaKey: true });
    expect(useUi.getState().path).toBe("a.ts");
    expect(useUi.getState().panels.panels).toHaveLength(1);
    expect(useUi.getState().searchPanelOpen).toBe(true);
    expect(useUi.getState().drawerOpen).toBe(false);
  });

  describe("the search-syntax hint is a separate '?' affordance, not a tooltip on the input itself", () => {
    it("does not open any tooltip just from the panel (and its autoFocus'd input) mounting", () => {
      renderPanel();
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("lets Escape close the panel in a single press — nothing else is capturing it first", () => {
      renderPanel();
      // The bug this guards against: the OLD input tooltip combined
      // `autoFocus` with focus-opens-instantly, so it was ALWAYS open the
      // moment the panel mounted, and its own CAPTURE-phase Escape listener
      // consumed the very first Escape (closing the tooltip) before the
      // bubble-phase global keymap ever saw it — closing the panel took two
      // presses.
      const uninstall = installEscapeClosesPanel();
      try {
        fireEvent.keyDown(document, { key: "Escape" });
        expect(useUi.getState().searchPanelOpen).toBe(false);
      } finally {
        uninstall();
      }
    });

    it("still offers the syntax hint, via the '?' button, and Escape dismisses ONLY that when it's open", () => {
      renderPanel();
      const help = screen.getByRole("button", { name: "Search syntax help" });
      fireEvent.focus(help);
      expect(screen.getByRole("tooltip").textContent).toContain("Case-insensitive");

      const uninstall = installEscapeClosesPanel();
      try {
        fireEvent.keyDown(document, { key: "Escape" });
        // The tooltip (topmost) closes first; the panel itself does not.
        expect(screen.queryByRole("tooltip")).toBeNull();
        expect(useUi.getState().searchPanelOpen).toBe(true);

        fireEvent.keyDown(document, { key: "Escape" });
        expect(useUi.getState().searchPanelOpen).toBe(false);
      } finally {
        uninstall();
      }
    });
  });
});
