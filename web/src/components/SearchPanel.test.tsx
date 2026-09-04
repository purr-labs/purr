import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { SessionPayload } from "@purr/api-types";

import { searchKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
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
 * the app-wide singleton directly — same split `LabelsPanel.test.tsx` works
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
    expect(localStorage.getItem("purr.searchCtx")).toBe("7");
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
});
