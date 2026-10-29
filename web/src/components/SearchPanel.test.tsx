import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SessionPayload } from "@purr/api-types";

import { searchKey, searchPrefix, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { scopeCrumbLabel } from "../lib/scope.ts";
import { readGlobal } from "../lib/uiState.ts";
import {
  fixtureRef,
  makeCommit,
  makeFile,
  makeLastReview,
  makeSearchResponse,
  makeSearchResult,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { openSearchSheet, useUi } from "../store.ts";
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

  it("the syntax help tooltip renders above the sheet", () => {
    renderPanel();
    fireEvent.focus(screen.getByRole("button", { name: "Search syntax help" }));
    act(() => {
      vi.runOnlyPendingTimers();
    });
    const tip = screen.getByRole("tooltip");
    expect(tip.classList.contains("tooltip-layer-popover")).toBe(true);
  });

  it("opens with the view's scope and path (test 1)", () => {
    resetUi({ searchPanelOpen: true, scope: "c1oid", path: "src/app/x.ts", dir: null });
    const session = makeSession({
      commits: [makeCommit({ oid: "c1oid", subject: "first commit" })],
      headFiles: [makeFile("src/app/x.ts")],
    });
    renderPanel(session);
    const revTrigger = screen.getByRole("button", { name: /^Search revision/ });
    expect(revTrigger.textContent).toContain(scopeCrumbLabel(session, "c1oid"));
    const pathTrigger = screen.getByRole("button", { name: /^Search path/ });
    expect(pathTrigger.textContent).toContain("src/app/x.ts");
  });

  it("folder view reads folder path, and root folder view reads All files without clear button (test 2)", () => {
    resetUi({ searchPanelOpen: true, dir: "src/app", path: null });
    renderPanel();
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("src/app/");
    expect(screen.getByRole("button", { name: "× all files" })).toBeTruthy();

    cleanup();
    resetUi({ searchPanelOpen: true, dir: "", path: null });
    renderPanel();
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("All files");
    expect(screen.queryByRole("button", { name: "× all files" })).toBeNull();
  });

  it("reopen with a surviving query after the view changed keeps scope and path and issues exactly ONE request (test 3)", () => {
    resetUi({
      pr: fixtureRef,
      searchPanelOpen: true,
      scope: "c1oid",
      path: "src/a.ts",
      dir: null,
      searchMode: "diff",
    });
    const payload = makeSearchResponse([]);
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload))));
    vi.stubGlobal("fetch", fetchMock);

    const client = renderPanel();
    type("surviving");
    settle();
    expect(fetchMock).toHaveBeenCalled();
    fetchMock.mockClear();

    // Close panel
    act(() => {
      useUi.setState({ searchPanelOpen: false });
    });
    // View changes while closed
    useUi.setState({ scope: "head", dir: "lib", path: null });
    client.removeQueries({ queryKey: searchPrefix(fixtureRef) });
    // Reopen panel
    act(() => {
      useUi.setState({ searchPanelOpen: true });
    });
    settle();

    expect(screen.getByRole("button", { name: /^Search revision/ }).textContent).toContain(
      "add widget core",
    );
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("src/a.ts");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = (fetchMock.mock.calls as unknown[][])[0]!;
    const calledUrl = new URL(String(firstCall[0]), "http://localhost");
    expect(calledUrl.searchParams.get("path")).toBe("src/a.ts");
    expect(calledUrl.searchParams.get("scope")).toBe("c1oid");
  });

  it("choosing a commit in the revision menu changes the crumb and the search key's scope but not useUi scope (test 4)", () => {
    resetUi({ searchPanelOpen: true, scope: "head", path: null });
    const session = makeSession({
      commits: [
        makeCommit({ oid: "c1oid", subject: "commit one" }),
        makeCommit({ oid: "c2oid", subject: "commit two" }),
      ],
    });
    const client = renderPanel(session);
    client.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "query",
        mode: "diff",
        ctx: 3,
        scope: "c1oid",
        path: null,
        hideWhitespace: false,
      }),
      makeSearchResponse([
        makeSearchResult({ path: "src/widget.ts", line: 1, text: "query match" }),
      ]),
    );

    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    const item = screen.getByRole("menuitem", {
      name: new RegExp(scopeCrumbLabel(session, "c1oid")),
    });
    fireEvent.click(item);

    expect(screen.getByRole("button", { name: /^Search revision/ }).textContent).toContain(
      scopeCrumbLabel(session, "c1oid"),
    );
    expect(useUi.getState().scope).toBe("head");

    type("query");
    settle();
    expect(screen.getByRole("button", { name: /query match/ })).toBeTruthy();
  });

  it("revision menu lists range scope first when range, then All changes, since review, each commit (test 5)", () => {
    resetUi({ searchPanelOpen: true, scope: "a1..b2", path: null });
    const session = makeSession({
      commits: [
        makeCommit({ oid: "c1oid", subject: "c1" }),
        makeCommit({ oid: "c2oid", subject: "c2" }),
      ],
      lastReview: makeLastReview({
        status: "changes",
        reviewedOid: "rev1",
        reviewedShort: "rev1",
      }),
    });
    renderPanel(session);

    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    const items = screen.getAllByRole("menuitem");
    const labels = items.map((i) => i.textContent?.replace("✓", "").trim());
    expect(labels).toEqual(["a1..b2", "All changes", "Since my review · rev1", "1 · c1", "2 · c2"]);
  });

  it("revision menu offers the view's own scope when it is an arbitrary since scope not matching lastReview (item 2)", () => {
    resetUi({ searchPanelOpen: true, scope: "since:otheroid", path: null });
    const session = makeSession({
      commits: [makeCommit({ oid: "c1oid", subject: "c1" })],
      lastReview: makeLastReview({
        status: "changes",
        reviewedOid: "rev1",
        reviewedShort: "rev1",
      }),
    });
    renderPanel(session);

    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    const items = screen.getAllByRole("menuitem");
    const labels = items.map((i) => i.textContent?.replace("✓", "").trim());
    expect(labels[0]).toBe("Since my review · otheroi");
  });

  it("path menu lists ancestors then subfolders, top-level folders for root, and compressed chains (test 6)", () => {
    // Part A: ancestors then subfolders
    resetUi({ searchPanelOpen: true, dir: "src/app", path: null });
    const sessionA = makeSession({
      headFiles: [
        makeFile("src/app/x.ts"),
        makeFile("src/app/deep/y.ts"),
        makeFile("src/other/z.ts"),
      ],
    });
    renderPanel(sessionA);

    fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
    let items = screen.getAllByRole("menuitem").map((i) => i.textContent?.trim());
    expect(items).toEqual(["src/", "All files", "src/app/deep/"]);

    // Part B: with no path, root lists top-level folders
    cleanup();
    resetUi({ searchPanelOpen: true, dir: null, path: null });
    renderPanel(sessionA);
    fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
    items = screen.getAllByRole("menuitem").map((i) => i.textContent?.trim());
    expect(items).toEqual(["src/"]);

    // Part C: compressed chain
    cleanup();
    const sessionB = makeSession({
      headFiles: [makeFile("src/app/x.ts"), makeFile("src/app/y.ts")],
    });
    resetUi({ searchPanelOpen: true, dir: null, path: null });
    renderPanel(sessionB);
    fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
    items = screen.getAllByRole("menuitem").map((i) => i.textContent?.trim());
    expect(items).toEqual(["src/app/"]);

    // Choosing src/ ancestor from dir: "src/app"
    cleanup();
    resetUi({ searchPanelOpen: true, dir: "src/app", path: null });
    renderPanel(sessionB);
    fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
    const srcAncestor = screen.getByRole("menuitem", { name: "src/" });
    fireEvent.click(srcAncestor);

    // Reopen menu: now searchPath is "src/", menu lists All files and src/app/
    fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
    items = screen.getAllByRole("menuitem").map((i) => i.textContent?.trim());
    expect(items).toEqual(["All files", "src/app/"]);
  });

  it("'× all files' clears the path (test 7)", () => {
    resetUi({ searchPanelOpen: true, path: "src/app/x.ts" });
    renderPanel();
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain(
      "src/app/x.ts",
    );

    fireEvent.click(screen.getByRole("button", { name: "× all files" }));
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("All files");
    expect(screen.queryByRole("button", { name: "× all files" })).toBeNull();
  });

  it("summary shows match count, restates all three axes, context adds ±N, and truncated format (test 8)", () => {
    const session = makeSession({
      commits: [makeCommit({ oid: "c1oid", subject: "c1" })],
      headFiles: [makeFile("src/app/x.ts")],
    });
    const client = renderPanel(session);

    // 1 match, diff mode, head, null path
    client.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "test",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: null,
        hideWhitespace: false,
      }),
      makeSearchResponse([makeSearchResult({ path: "src/app/x.ts", text: "test match" })]),
    );
    type("test");
    settle();
    expect(screen.getByText("1 match · changed lines · All changes")).toBeTruthy();

    // Context mode adds ±3 and path is included
    useUi.setState({ searchMode: "context", searchCtx: 3 });
    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "1 · c1" }));
    // Open path menu and select src/app/x.ts
    // Wait, let's reset with path
    cleanup();
    resetUi({
      searchPanelOpen: true,
      scope: "c1oid",
      path: "src/app/x.ts",
      searchMode: "context",
      searchCtx: 3,
    });
    const client2 = renderPanel(session);
    client2.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "test",
        mode: "context",
        ctx: 3,
        scope: "c1oid",
        path: "src/app/x.ts",
        hideWhitespace: false,
      }),
      makeSearchResponse([
        makeSearchResult({ path: "src/app/x.ts", text: "test match 1" }),
        makeSearchResult({ path: "src/app/x.ts", text: "test match 2" }),
      ]),
    );
    type("test");
    settle();
    expect(screen.getByText("2 matches · + context ±3 · 1 · c1 · src/app/x.ts")).toBeTruthy();

    // Truncated matches
    cleanup();
    resetUi({ searchPanelOpen: true, scope: "head", path: null, searchMode: "diff" });
    const client3 = renderPanel(session);
    client3.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "test",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: null,
        hideWhitespace: false,
      }),
      makeSearchResponse([makeSearchResult()], { truncated: true }),
    );
    type("test");
    settle();
    expect(
      screen.getByText(
        "1+ matches — showing the first 1 · changed lines · All changes · narrow it with a folder or a /regex/",
      ),
    ).toBeTruthy();
  });

  it("empty state restates axes and offers widen buttons when scope ≠ head or path is set (test 9)", () => {
    resetUi({ searchPanelOpen: true, scope: "c1oid", dir: "src/app", path: null });
    const session = makeSession({
      commits: [makeCommit({ oid: "c1oid", subject: "c1" })],
      headFiles: [makeFile("src/app/x.ts")],
    });
    const client = renderPanel(session);
    client.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "nomatch",
        mode: "diff",
        ctx: 3,
        scope: "c1oid",
        path: "src/app/",
        hideWhitespace: false,
      }),
      makeSearchResponse([]),
    );
    client.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "nomatch",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: "src/app/",
        hideWhitespace: false,
      }),
      makeSearchResponse([]),
    );
    client.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "nomatch",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: null,
        hideWhitespace: false,
      }),
      makeSearchResponse([]),
    );
    type("nomatch");
    settle();

    expect(screen.getByText("No matches · changed lines · 1 · c1 · src/app/")).toBeTruthy();
    const widenChanges = screen.getByRole("button", { name: "Search all changes" });
    const widenFiles = screen.getByRole("button", { name: "Search all files" });
    expect(widenChanges).toBeTruthy();
    expect(widenFiles).toBeTruthy();

    // Widen changes sets searchScope to head
    fireEvent.click(widenChanges);
    settle();
    expect(screen.queryByRole("button", { name: "Search all changes" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Search revision/ }).textContent).toContain(
      "All changes",
    );

    // Widen files sets searchPath to null
    fireEvent.click(screen.getByRole("button", { name: "Search all files" }));
    settle();
    expect(screen.queryByRole("button", { name: "Search all files" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("All files");
  });

  it("clicking a result calls jumpToSearchResult with the search scope (test 10)", () => {
    resetUi({ searchPanelOpen: true, scope: "head", path: null });
    const session = makeSession({
      commits: [makeCommit({ oid: "c1oid", subject: "c1" })],
      headFiles: [makeFile("src/widget.ts")],
    });
    const client = renderPanel(session);

    // Switch search scope to c1oid via menu
    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "1 · c1" }));

    client.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "widget",
        mode: "diff",
        ctx: 3,
        scope: "c1oid",
        path: null,
        hideWhitespace: false,
      }),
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
    // Jump switched view scope to the search scope c1oid
    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().focusLine).toBe("RIGHT:4");
    expect(useUi.getState().searchPanelOpen).toBe(false);
  });

  it("Segmented shows Changed lines, + Context, Whole tree; ctx field shows only for + Context (test 11)", () => {
    renderPanel();
    expect(screen.getByRole("radio", { name: "Changed lines" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "+ Context" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Whole tree" })).toBeTruthy();

    expect(screen.queryByRole("spinbutton")).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "+ Context" }));
    expect(useUi.getState().searchMode).toBe("context");
    expect(screen.getByRole("spinbutton")).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "Whole tree" }));
    expect(useUi.getState().searchMode).toBe("repo");
    expect(screen.queryByRole("spinbutton")).toBeNull();
  });

  it("changing the ctx number input persists the value", () => {
    resetUi({ searchPanelOpen: true, searchMode: "context", searchCtx: 3 });
    renderPanel();
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "7" } });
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
      searchKey(fixtureRef, "unbound", {
        q: "widget",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: null,
        hideWhitespace: false,
      }),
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
    expect(screen.getByText("2 matches · changed lines · All changes")).toBeTruthy();
    expect(screen.getByText("src/widget.ts")).toBeTruthy();
    expect(screen.getAllByText("widget", { selector: "mark" })).toHaveLength(2);
  });

  it("ArrowDown/ArrowUp move the active result, and Enter opens the active one", () => {
    const session = makeSession({ headFiles: [makeFile("a.ts"), makeFile("b.ts")] });
    const client = renderPanel(session);
    client.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "x",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: null,
        hideWhitespace: false,
      }),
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
      searchKey(fixtureRef, "unbound", {
        q: "x",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: "a.ts",
        hideWhitespace: false,
      }),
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
      searchKey(fixtureRef, "unbound", {
        q: "x",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: "a.ts",
        hideWhitespace: false,
      }),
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
      searchKey(fixtureRef, "unbound", {
        q: "x",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: "a.ts",
        hideWhitespace: false,
      }),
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
    client.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "nomatch",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: "a.ts",
        hideWhitespace: false,
      }),
      makeSearchResponse([]),
    );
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

    it("Escape closes the path crumb menu before the sheet and restores focus to trigger (item 3)", () => {
      renderPanel();
      const trigger = screen.getByRole("button", { name: /^Search path/ });
      fireEvent.click(trigger);
      expect(screen.getAllByRole("menuitem").length).toBeGreaterThan(0);

      const uninstall = installEscapeClosesPanel();
      try {
        fireEvent.keyDown(document, { key: "Escape" });
        expect(screen.queryByRole("menuitem")).toBeNull();
        expect(useUi.getState().searchPanelOpen).toBe(true);
        expect(screen.getByPlaceholderText("Search…")).toBeTruthy();
        expect(document.activeElement).toBe(trigger);

        fireEvent.keyDown(document, { key: "Escape" });
        expect(useUi.getState().searchPanelOpen).toBe(false);
      } finally {
        uninstall();
      }
    });

    it("Tab inside an open crumb menu popup closes menu and focuses trigger (item 3)", () => {
      renderPanel();
      const trigger = screen.getByRole("button", { name: /^Search path/ });
      fireEvent.click(trigger);
      const items = screen.getAllByRole("menuitem");
      expect(items.length).toBeGreaterThan(0);

      fireEvent.keyDown(items[0]!, { key: "Tab" });
      expect(screen.queryByRole("menuitem")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });

    it("Escape closes the revision crumb menu before the sheet and restores focus to trigger", () => {
      renderPanel();
      const trigger = screen.getByRole("button", { name: /^Search revision/ });
      fireEvent.click(trigger);
      expect(screen.getAllByRole("menuitem").length).toBeGreaterThan(0);

      const uninstall = installEscapeClosesPanel();
      try {
        fireEvent.keyDown(document, { key: "Escape" });
        expect(screen.queryByRole("menuitem")).toBeNull();
        expect(useUi.getState().searchPanelOpen).toBe(true);
        expect(screen.getByPlaceholderText("Search…")).toBeTruthy();
        expect(document.activeElement).toBe(trigger);

        fireEvent.keyDown(document, { key: "Escape" });
        expect(useUi.getState().searchPanelOpen).toBe(false);
      } finally {
        uninstall();
      }
    });
  });

  it("never acts on placeholder results while a new scope search is pending (item 1)", () => {
    resetUi({ searchPanelOpen: true, scope: "head", path: null });
    const session = makeSession({
      commits: [makeCommit({ oid: "c1oid", subject: "commit one" })],
      headFiles: [makeFile("src/widget.ts")],
    });
    // Mock fetch to a never-resolving promise so any new search stays pending
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);

    const client = renderPanel(session);
    // Seed results for key A (head scope)
    client.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "widget",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: null,
        hideWhitespace: false,
      }),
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

    // Verify key A results are showing and enabled
    const resultBtn = screen.getByRole("button", { name: /widget/ });
    expect(resultBtn).toBeTruthy();
    expect(resultBtn.hasAttribute("disabled")).toBe(false);
    expect(screen.getByText("1 match · changed lines · All changes")).toBeTruthy();

    // Change revision crumb to c1oid (key B)
    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /1 · commit one/ }));

    // Now key B is requested. With fetchMock never resolving, key B is pending
    // and TanStack Query sets isPlaceholderData = true with previous results kept.
    expect(screen.getByText("Searching…")).toBeTruthy();
    expect(screen.queryByText(/1 match/)).toBeNull();

    // Result buttons must be disabled
    const buttons = screen.getAllByRole("button", { name: /widget/ });
    expect(buttons[0]!.hasAttribute("disabled")).toBe(true);

    // Enter and Cmd+Enter on the input must not call jumpToSearchResult or change scope
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBeNull();
    expect(useUi.getState().searchPanelOpen).toBe(true);

    fireEvent.keyDown(input(), { key: "Enter", metaKey: true });
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBeNull();
    expect(useUi.getState().searchPanelOpen).toBe(true);
  });

  it("shows Searching… while a new search loads after an empty result set", () => {
    resetUi({ searchPanelOpen: true, scope: "head", path: null });
    const session = makeSession({
      commits: [makeCommit({ oid: "c1oid", subject: "commit one" })],
      headFiles: [makeFile("src/widget.ts")],
    });
    // Mock fetch to a never-resolving promise so any new search stays pending
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);

    const client = renderPanel(session);
    // Seed EMPTY results for key A (head scope)
    client.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "nomatch",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: null,
        hideWhitespace: false,
      }),
      makeSearchResponse([]),
    );

    type("nomatch");
    settle();

    // Verify key A shows empty state
    expect(screen.getByText("No matches · changed lines · All changes")).toBeTruthy();
    expect(screen.queryByText("Searching…")).toBeNull();

    // Change revision crumb to c1oid (key B)
    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /1 · commit one/ }));

    // Assert "Searching…" is shown once and "No matches" is not shown
    const searchingElements = screen.getAllByText("Searching…");
    expect(searchingElements).toHaveLength(1);
    expect(screen.queryByText(/No matches/)).toBeNull();
  });

  it("shows Search failed and disables result buttons when a refetch errors with retained results", async () => {
    resetUi({ pr: fixtureRef, searchPanelOpen: true, scope: "head", path: null });
    const session = makeSession({ headFiles: [makeFile("src/widget.ts")] });
    const client = renderPanel(session);
    const key = searchKey(fixtureRef, "unbound", {
      q: "widget",
      mode: "diff",
      ctx: 3,
      scope: "head",
      path: null,
      hideWhitespace: false,
    });
    client.setQueryData(
      key,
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

    // Verify results are showing and enabled
    const button = screen.getByRole("button", { name: /widget/ });
    expect(button).toBeTruthy();
    expect(button.hasAttribute("disabled")).toBe(false);

    // Mock fetch to reject
    const fetchMock = vi.fn(() => Promise.reject(new Error("network error")));
    vi.stubGlobal("fetch", fetchMock);

    // Invalidate the query to trigger a refetch
    await act(async () => {
      const refreshing = client.invalidateQueries({ queryKey: searchPrefix(fixtureRef) });
      await vi.advanceTimersByTimeAsync(7_001);
      await refreshing;
    });
    settle();
    // Assert that "Search failed" shows and the result buttons are disabled
    expect(screen.getByText("Search failed")).toBeTruthy();
    const resultButton = screen.getByRole("button", { name: /widget/ });
    expect(resultButton.hasAttribute("disabled")).toBe(true);
  });

  it("consumes searchPrefill on open, clears it in effect, and keeps path on subsequent reopen", () => {
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: "src/view.ts",
      searchPanelOpen: false,
    });
    useUi.setState({ searchPrefill: { query: "needle", path: "src/a.ts" } });
    const session = makeSession({ headFiles: [makeFile("src/view.ts"), makeFile("src/a.ts")] });
    renderPanel(session);

    // Now open the panel
    act(() => {
      useUi.setState({ searchPanelOpen: true });
    });

    // Check input shows "needle" and path crumb reads "src/a.ts"
    expect(input().value).toBe("needle");
    const pathTrigger = screen.getByRole("button", { name: /^Search path/ });
    expect(pathTrigger.textContent).toContain("src/a.ts");

    // After the effect, searchPrefill is null
    expect(useUi.getState().searchPrefill).toBeNull();

    // Reopen later: close then reopen
    act(() => {
      useUi.setState({ searchPanelOpen: false, path: "src/view.ts" });
    });
    act(() => {
      useUi.setState({ searchPanelOpen: true });
    });

    const reopenedPathTrigger = screen.getByRole("button", { name: /^Search path/ });
    expect(reopenedPathTrigger.textContent).toContain("src/a.ts");
    expect(useUi.getState().searchPrefill).toBeNull();
  });

  it("consumes searchPrefill when called while the sheet is already open", () => {
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: "src/view.ts",
      searchPanelOpen: true,
    });
    const session = makeSession({ headFiles: [makeFile("src/view.ts"), makeFile("a.ts")] });
    renderPanel(session);

    act(() => {
      openSearchSheet({ query: "x", path: "a.ts" });
    });

    expect(input().value).toBe("x");
    const pathTrigger = screen.getByRole("button", { name: /^Search path/ });
    expect(pathTrigger.textContent).toContain("a.ts");
    expect(useUi.getState().searchPrefill).toBeNull();

    act(() => {
      useUi.setState({ searchPanelOpen: false, path: "src/view.ts" });
    });
    act(() => {
      useUi.setState({ searchPanelOpen: true });
    });

    const reopenedPathTrigger = screen.getByRole("button", { name: /^Search path/ });
    expect(reopenedPathTrigger.textContent).toContain("a.ts");
    expect(useUi.getState().searchPrefill).toBeNull();
  });

  it("reopening keeps the revision and path picked via crumb menus even if the view moved (a)", () => {
    resetUi({
      pr: fixtureRef,
      searchPanelOpen: true,
      scope: "head",
      path: null,
      dir: null,
    });
    const session = makeSession({
      commits: [
        makeCommit({ oid: "c1oid", subject: "commit one" }),
        makeCommit({ oid: "c2oid", subject: "commit two" }),
      ],
      headFiles: [makeFile("src/widget.ts"), makeFile("lib/other.ts")],
    });
    renderPanel(session);

    // Pick c1oid in revision menu
    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    const revItem = screen.getByRole("menuitem", { name: /commit one/ });
    fireEvent.click(revItem);

    // Pick src/ in path menu
    fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
    const pathItem = screen.getByRole("menuitem", { name: /^src\// });
    fireEvent.click(pathItem);

    expect(screen.getByRole("button", { name: /^Search revision/ }).textContent).toContain(
      "commit one",
    );
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("src/");

    // Close panel
    act(() => {
      useUi.setState({ searchPanelOpen: false });
    });

    // Move view in store
    act(() => {
      useUi.setState({ scope: "c2oid", path: "lib/other.ts", dir: "lib" });
    });

    // Reopen panel
    act(() => {
      useUi.setState({ searchPanelOpen: true });
    });

    // The crumbs still show the picked revision and path
    expect(screen.getByRole("button", { name: /^Search revision/ }).textContent).toContain(
      "commit one",
    );
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("src/");
  });

  it("a find hand-off searches the view's revision, not an earlier pick", () => {
    resetUi({ pr: fixtureRef, searchPanelOpen: true, scope: "head", path: null, dir: null });
    const session = makeSession({
      commits: [makeCommit({ oid: "c1oid", subject: "commit one" })],
      headFiles: [makeFile("src/widget.ts")],
    });
    renderPanel(session);
    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /commit one/ }));
    act(() => {
      useUi.setState({ searchPanelOpen: false });
    });

    act(() => {
      openSearchSheet({ query: "needle", path: "src/widget.ts" });
    });

    expect(screen.getByRole("button", { name: /^Search revision/ }).textContent).toContain(
      scopeCrumbLabel(session, "head"),
    );
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain(
      "src/widget.ts",
    );
  });

  it("first open still follows the view even if the view moved between mount and first open (b)", () => {
    resetUi({
      pr: fixtureRef,
      searchPanelOpen: false,
      scope: "c1oid",
      path: "src/initial.ts",
      dir: null,
    });
    const session = makeSession({
      commits: [
        makeCommit({ oid: "c1oid", subject: "commit one" }),
        makeCommit({ oid: "c2oid", subject: "commit two" }),
      ],
      headFiles: [makeFile("src/initial.ts"), makeFile("src/moved.ts")],
    });
    renderPanel(session);

    // View moves between mount and first open
    act(() => {
      useUi.setState({ scope: "c2oid", path: "src/moved.ts" });
    });

    // First open
    act(() => {
      useUi.setState({ searchPanelOpen: true });
    });

    expect(screen.getByRole("button", { name: /^Search revision/ }).textContent).toContain(
      "commit two",
    );
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain(
      "src/moved.ts",
    );
  });

  it("after a PR switch, opening follows the view again (c)", () => {
    const prA = fixtureRef;
    const prB = { owner: "octo", repo: "purr", number: 42 };
    resetUi({
      pr: prA,
      searchPanelOpen: true,
      scope: "head",
      path: null,
      dir: null,
    });
    const sessionA = makeSession({
      pr: { ...makeSession().pr, number: 7 },
      commits: [
        makeCommit({ oid: "c1oid", subject: "commit A1" }),
        makeCommit({ oid: "c2oid", subject: "commit A2" }),
      ],
      headFiles: [makeFile("src/widget.ts"), makeFile("lib/other.ts")],
    });
    const sessionB = makeSession({
      pr: { ...makeSession().pr, number: 42 },
      commits: [makeCommit({ oid: "cBoid", subject: "commit B" })],
      headFiles: [makeFile("src/feature.ts")],
    });

    const client = renderPanel(sessionA);
    client.setQueryData(sessionKey(prB), sessionB);
    queryClient.setQueryData(sessionKey(prB), sessionB);

    // Pick c2oid and src/ on PR A
    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /commit A2/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^src\// }));

    expect(screen.getByRole("button", { name: /^Search revision/ }).textContent).toContain(
      "commit A2",
    );
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("src/");

    // Close panel
    act(() => {
      useUi.setState({ searchPanelOpen: false });
    });

    // Switch PR to prB with different view scope and path
    act(() => {
      useUi.setState({
        pr: prB,
        scope: "cBoid",
        path: "src/feature.ts",
        dir: null,
      });
    });

    // Open panel on prB
    act(() => {
      useUi.setState({ searchPanelOpen: true });
    });

    // Opening follows prB's view again, rather than PR A's picks
    expect(screen.getByRole("button", { name: /^Search revision/ }).textContent).toContain(
      "commit B",
    );
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain(
      "src/feature.ts",
    );
  });
});
