import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { CommitDetailPayload, HighlightPayload, SessionPayload } from "@purr/api-types";
import { GLOBAL_READ_SCOPE, prReadScope } from "../lib/prRef.ts";

import {
  highlightKey,
  repoCommitDetailKey,
  repoHighlightKey,
  repoSearchKey,
  searchKey,
  searchPrefix,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { scopeCrumbLabel } from "../lib/scope.ts";
import { readGlobal } from "../lib/uiState.ts";
import { useFileHighlight } from "../lib/useBlobHighlight.ts";
import {
  emptyChurn,
  fixtureRef,
  makeCommit,
  makeFile,
  makeLastReview,
  makeSearchResponse,
  makeSearchResult,
  makeSession,
  resetUi,
  testRef,
} from "../test/fixtures.tsx";
import {
  closeSearch,
  openFindUses,
  openSearch,
  openSearchSheet,
  openTab,
  useUi,
} from "../store.ts";
import { selectSearchMode, selectSearchOpen } from "../lib/searchTabs.ts";
import { resultLineHtml, SearchPanel, searchResultRecipe } from "./SearchPanel.tsx";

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
  if (event.key === "Escape") closeSearch();
};

/** Installs `closePanelOnEscape` for the duration of a test; returns the
 * matching teardown. */
const installEscapeClosesPanel = (): (() => void) => {
  document.addEventListener("keydown", closePanelOnEscape);
  return () => document.removeEventListener("keydown", closePanelOnEscape);
};

const makeIntersectionEntry = (
  target: Element,
  isIntersecting: boolean,
): IntersectionObserverEntry => ({
  target,
  isIntersecting,
  boundingClientRect: target.getBoundingClientRect(),
  intersectionRatio: isIntersecting ? 1 : 0,
  intersectionRect: target.getBoundingClientRect(),
  rootBounds: null,
  time: 0,
});

describe("SearchPanel", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetUi({ scope: "head", path: null, booted: true, searchMode: "diff" });
    openSearch();
  });

  afterEach(() => {
    vi.useRealTimers();
    queryClient.clear();
  });

  it("renders nothing when closed", () => {
    resetUi({});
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
    expect(tip.getAttribute("data-layer")).toBe("popover");
  });

  it("opens with the view's scope and path (test 1)", () => {
    resetUi({ scope: "c1oid", path: "src/app/x.ts", dir: null });
    openSearch();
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
    resetUi({ dir: "src/app", path: null });
    openSearch();
    renderPanel();
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("src/app/");
    expect(screen.getByRole("button", { name: "Clear the folder: search all files" })).toBeTruthy();

    cleanup();
    resetUi({ dir: "", path: null });
    openSearch();
    renderPanel();
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("All files");
    expect(screen.queryByRole("button", { name: "Clear the folder: search all files" })).toBeNull();
  });

  it("reopen with a surviving query after the view changed keeps scope and path and issues exactly ONE request (test 3)", () => {
    resetUi({
      pr: fixtureRef,
      scope: "c1oid",
      path: "src/a.ts",
      dir: null,
      searchMode: "diff",
    });
    openSearch();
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
      closeSearch();
    });
    // View changes while closed
    useUi.setState({ scope: "head", dir: "lib", path: null });
    client.removeQueries({ queryKey: searchPrefix(fixtureRef) });
    // Reopen panel
    act(() => {
      openSearch();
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
    resetUi({ scope: "head", path: null });
    openSearch();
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
    resetUi({ scope: "a1..b2", path: null });
    openSearch();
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
    const labels = items.map((i) => i.textContent?.trim());
    expect(labels).toEqual(["a1..b2", "All changes", "Since my review · rev1", "1 · c1", "2 · c2"]);
  });

  it("revision menu offers the view's own scope when it is an arbitrary since scope not matching lastReview (item 2)", () => {
    resetUi({ scope: "since:otheroid", path: null });
    openSearch();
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
    const labels = items.map((i) => i.textContent?.trim());
    expect(labels[0]).toBe("Since my review · otheroi");
  });

  it("path menu lists ancestors then subfolders, top-level folders for root, and compressed chains (test 6)", () => {
    // Part A: ancestors then subfolders
    resetUi({ dir: "src/app", path: null });
    openSearch();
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
    resetUi({ dir: null, path: null });
    openSearch();
    renderPanel(sessionA);
    fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
    items = screen.getAllByRole("menuitem").map((i) => i.textContent?.trim());
    expect(items).toEqual(["src/"]);

    // Part C: compressed chain
    cleanup();
    const sessionB = makeSession({
      headFiles: [makeFile("src/app/x.ts"), makeFile("src/app/y.ts")],
    });
    resetUi({ dir: null, path: null });
    openSearch();
    renderPanel(sessionB);
    fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
    items = screen.getAllByRole("menuitem").map((i) => i.textContent?.trim());
    expect(items).toEqual(["src/app/"]);

    // Choosing src/ ancestor from dir: "src/app"
    cleanup();
    resetUi({ dir: "src/app", path: null });
    openSearch();
    renderPanel(sessionB);
    fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
    const srcAncestor = screen.getByRole("menuitem", { name: "src/" });
    fireEvent.click(srcAncestor);

    // Reopen menu: now searchPath is "src/", menu lists All files and src/app/
    fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
    items = screen.getAllByRole("menuitem").map((i) => i.textContent?.trim());
    expect(items).toEqual(["All files", "src/app/"]);
  });

  it("'all files' clears the path (test 7)", () => {
    resetUi({ path: "src/app/x.ts" });
    openSearch();
    renderPanel();
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain(
      "src/app/x.ts",
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear the folder: search all files" }));
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("All files");
    expect(screen.queryByRole("button", { name: "Clear the folder: search all files" })).toBeNull();
  });

  it("a query that can't run says why and sends no request", () => {
    resetUi({});
    openSearch();
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify(makeSearchResponse([])))),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPanel();

    type(String.raw`/foo\nbar/`);
    settle();
    expect(
      screen.getByText("Search matches one line at a time, so \\n never matches."),
    ).toBeTruthy();
    expect(screen.getByText("Search for text within a single line.")).toBeTruthy();

    type("/(unclosed/");
    settle();
    expect(screen.getByText(/^Invalid regex: /)).toBeTruthy();

    const searches = (fetchMock.mock.calls as unknown[][]).filter((call) =>
      String(call[0]).includes("/search?"),
    );
    expect(searches).toEqual([]);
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
      scope: "c1oid",
      path: "src/app/x.ts",
      searchMode: "context",
      searchCtx: 3,
    });
    openSearch();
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
    resetUi({ scope: "head", path: null, searchMode: "diff" });
    openSearch();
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
      makeSearchResponse([makeSearchResult()], { total: 812 }),
    );
    type("test");
    settle();
    expect(
      screen.getByText(
        "812 matches — showing the first 1 · changed lines · All changes · narrow it with a folder or a /regex/",
      ),
    ).toBeTruthy();
  });

  it("says a search that ran out of time shows only what it found, results or none", () => {
    const key = (q: string) =>
      searchKey(fixtureRef, "unbound", {
        q,
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: null,
        hideWhitespace: false,
      });
    resetUi({ scope: "head", path: null, searchMode: "diff" });
    openSearch();
    const client = renderPanel(makeSession({ headFiles: [makeFile("src/app/x.ts")] }));
    client.setQueryData(
      key("/(a+)+$/"),
      makeSearchResponse([makeSearchResult()], { timedOut: true }),
    );
    type("/(a+)+$/");
    settle();
    expect(
      screen.getByText(
        "1 match before the regex took too long, so the search stopped · changed lines · All changes · a simpler regex or a folder may let it finish",
      ),
    ).toBeTruthy();

    cleanup();
    resetUi({ scope: "head", path: null, searchMode: "diff" });
    openSearch();
    const empty = renderPanel(makeSession({ headFiles: [makeFile("src/app/x.ts")] }));
    empty.setQueryData(key("/(b+)+$/"), makeSearchResponse([], { timedOut: true }));
    type("/(b+)+$/");
    settle();
    expect(
      screen.getByText(
        "No matches before the regex took too long, so the search stopped · changed lines · All changes · a simpler regex or a folder may let it finish",
      ),
    ).toBeTruthy();
  });

  it("empty state restates axes and offers widen buttons when scope ≠ head or path is set (test 9)", () => {
    resetUi({ scope: "c1oid", dir: "src/app", path: null });
    openSearch();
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
    resetUi({ scope: "head", path: null });
    openSearch();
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
    expect(selectSearchOpen(useUi.getState())).toBe(true);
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
    resetUi({ searchMode: "context", searchCtx: 3 });
    openSearch();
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
    expect(buttons[1]?.hasAttribute("data-active")).toBe(true);
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useUi.getState().path).toBe("b.ts");
  });

  it("Cmd+Enter on input opens the active result in split view and leaves search open", () => {
    resetUi({ scope: "head", path: "a.ts" });
    openSearch();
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
    expect(selectSearchOpen(useUi.getState())).toBe(true);
    expect(useUi.getState().drawerOpen).toBe(false);
  });

  it("Ctrl+Enter on input opens the active result in split view", () => {
    resetUi({ scope: "head", path: "a.ts" });
    openSearch();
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
    expect(selectSearchOpen(useUi.getState())).toBe(true);
  });

  it("Cmd+Enter on a focused result button opens it in split view", () => {
    resetUi({ scope: "head", path: "a.ts" });
    openSearch();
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
    expect(selectSearchOpen(useUi.getState())).toBe(true);
  });

  it("Cmd+Enter with no search results does not open any file or drawer", () => {
    resetUi({ scope: "head", path: "a.ts" });
    openSearch();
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
    expect(selectSearchOpen(useUi.getState())).toBe(true);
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
        expect(selectSearchOpen(useUi.getState())).toBe(false);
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
        expect(selectSearchOpen(useUi.getState())).toBe(true);

        fireEvent.keyDown(document, { key: "Escape" });
        expect(selectSearchOpen(useUi.getState())).toBe(false);
      } finally {
        uninstall();
      }
    });

    // The `?` is the pill's icon: the xs icon square, round, 22x22 (as a text Button it was sm).
    it("the '?' help pill is the xs round icon button", () => {
      renderPanel();
      const help = screen.getByRole("button", { name: "Search syntax help" });
      expect(help.getAttribute("data-size")).toBe("xs");
      expect(help.className).toContain("ui-btn--shape_pill");
      expect(help.querySelector("[data-button-icon]")?.textContent).toBe("?");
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
        expect(selectSearchOpen(useUi.getState())).toBe(true);
        expect(screen.getByPlaceholderText("Search…")).toBeTruthy();
        expect(document.activeElement).toBe(trigger);

        fireEvent.keyDown(document, { key: "Escape" });
        expect(selectSearchOpen(useUi.getState())).toBe(false);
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
        expect(selectSearchOpen(useUi.getState())).toBe(true);
        expect(screen.getByPlaceholderText("Search…")).toBeTruthy();
        expect(document.activeElement).toBe(trigger);

        fireEvent.keyDown(document, { key: "Escape" });
        expect(selectSearchOpen(useUi.getState())).toBe(false);
      } finally {
        uninstall();
      }
    });
  });

  it("never acts on placeholder results while a new scope search is pending (item 1)", () => {
    resetUi({ scope: "head", path: null });
    openSearch();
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
    expect(selectSearchOpen(useUi.getState())).toBe(true);

    fireEvent.keyDown(input(), { key: "Enter", metaKey: true });
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBeNull();
    expect(selectSearchOpen(useUi.getState())).toBe(true);
  });

  it("shows Searching… while a new search loads after an empty result set", () => {
    resetUi({ scope: "head", path: null });
    openSearch();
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

  it("keeps the result groups, their focus and their elements when a refetch returns the same results", async () => {
    resetUi({ pr: fixtureRef, scope: "head", path: null });
    openSearch();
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
    const response = makeSearchResponse([
      makeSearchResult({
        path: "src/widget.ts",
        line: 4,
        side: "RIGHT",
        text: "const widget = 2;",
        matchStart: 6,
        matchEnd: 12,
        kind: "add",
      }),
    ]);
    client.setQueryData(key, response);

    type("widget");
    settle();
    const before = screen.getByRole("button", { name: /widget/ });
    act(() => before.focus());

    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(JSON.stringify(response), { status: 200 }))),
    );
    await act(async () => {
      const refreshing = client.invalidateQueries({ queryKey: searchPrefix(fixtureRef) });
      await vi.advanceTimersByTimeAsync(7_001);
      await refreshing;
    });
    settle();

    expect(client.getQueryState(key)?.dataUpdatedAt).toBeGreaterThan(0);
    const after = screen.getByRole("button", { name: /widget/ });
    expect(after).toBe(before);
    expect(document.activeElement).toBe(before);
  });

  it("shows Search failed and disables result buttons when a refetch errors with retained results", async () => {
    resetUi({ pr: fixtureRef, scope: "head", path: null });
    openSearch();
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

  it.each([false, true])(
    "a find hand-off fills the query and path, kept on reopening (already open: %s)",
    (alreadyOpen) => {
      resetUi({ pr: fixtureRef, scope: "head", path: "src/view.ts" });
      if (alreadyOpen) openSearch();
      renderPanel(makeSession({ headFiles: [makeFile("src/view.ts"), makeFile("src/a.ts")] }));

      act(() => openSearchSheet({ query: "needle", path: "src/a.ts" }));
      const shown = (): void => {
        expect(input().value).toBe("needle");
        expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain(
          "src/a.ts",
        );
        expect(screen.getByRole("radio", { name: "+ Context" })).toHaveProperty(
          "ariaChecked",
          "true",
        );
      };
      shown();

      act(() => closeSearch());
      act(() => useUi.setState({ path: "src/view.ts" }));
      act(() => openSearch());
      shown();
    },
  );

  /** The searches requested, as `q/mode/path`. */
  const recordSearches = (): string[] => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const params = new URL(url, "http://localhost").searchParams;
        if (params.has("q")) {
          asked.push(`${params.get("q")}/${params.get("mode")}/${params.get("path")}`);
        }
        return Promise.resolve(new Response(JSON.stringify(makeSearchResponse([]))));
      }),
    );
    return asked;
  };

  it("never searches the old query with a prefill's path and mode, or with the mode typing returns to", () => {
    const asked = recordSearches();
    renderPanel();
    type("old");
    settle();
    act(() => openSearchSheet({ query: "needle", path: "src/a.ts" }));
    settle();
    type("needle ");
    settle();
    expect(asked).toEqual(["old/diff/null", "needle/context/src/a.ts"]);
    type("needles");
    settle();
    expect(asked).toEqual(["old/diff/null", "needle/context/src/a.ts", "needles/diff/src/a.ts"]);
  });

  it("each tab shows its own query, and never searches another tab's", () => {
    const asked = recordSearches();
    renderPanel();
    type("inA");
    settle();
    act(() => {
      openTab(testRef(42));
      openSearch();
    });
    expect(input().value).toBe("");
    type("inB");
    settle();
    asked.length = 0;

    act(() => openTab(fixtureRef));
    expect(input().value).toBe("inA");
    settle();
    expect(asked.every((search) => search.startsWith("inA/"))).toBe(true);
  });

  it("another tab's results are gone at once, even while this tab's load", () => {
    const client = renderPanel();
    client.setQueryData(
      searchKey(fixtureRef, "unbound", {
        q: "same",
        mode: "diff",
        ctx: 3,
        scope: "head",
        path: null,
        hideWhitespace: false,
      }),
      makeSearchResponse([makeSearchResult({ path: "a.ts", line: 1, text: "same in A" })]),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    type("same");
    settle();
    expect(screen.getByRole("button", { name: /same in A/ })).toBeTruthy();
    client.setQueryData(sessionKey(testRef(42)), makeSession());
    act(() => {
      openTab(testRef(42));
      openSearch({ query: "same", path: null, mode: "diff" });
    });
    settle();
    expect(input().value).toBe("same");
    expect(screen.queryByRole("button", { name: /same in A/ })).toBeNull();
  });

  it("asking for search again while it is open focuses the input", () => {
    renderPanel();
    screen.getByRole("button", { name: "Close search" }).focus();
    act(() => openSearch());
    expect(document.activeElement).toBe(input());
  });

  it("reopening keeps the revision and path picked via crumb menus even if the view moved (a)", () => {
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: null,
      dir: null,
    });
    openSearch();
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
      closeSearch();
    });

    // Move view in store
    act(() => {
      useUi.setState({ scope: "c2oid", path: "lib/other.ts", dir: "lib" });
    });

    // Reopen panel
    act(() => {
      openSearch();
    });

    // The crumbs still show the picked revision and path
    expect(screen.getByRole("button", { name: /^Search revision/ }).textContent).toContain(
      "commit one",
    );
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain("src/");
  });

  it("a find hand-off searches the view's revision, not an earlier pick", () => {
    resetUi({ pr: fixtureRef, scope: "head", path: null, dir: null });
    openSearch();
    const session = makeSession({
      commits: [makeCommit({ oid: "c1oid", subject: "commit one" })],
      headFiles: [makeFile("src/widget.ts")],
    });
    renderPanel(session);
    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /commit one/ }));
    act(() => {
      closeSearch();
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
      openSearch();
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
    const prB = testRef(42);
    resetUi({
      pr: prA,
      scope: "head",
      path: null,
      dir: null,
    });
    openSearch();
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
      closeSearch();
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
      openSearch();
    });

    // Opening follows prB's view again, rather than PR A's picks
    expect(screen.getByRole("button", { name: /^Search revision/ }).textContent).toContain(
      "commit B",
    );
    expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain(
      "src/feature.ts",
    );
  });

  describe("result line syntax highlighting and diff row marking", () => {
    it("highlights results from a non-view scope using SearchResponse.revs (left rev + old line for del, right rev + new line for add/context/repo), never the view's scope", () => {
      resetUi({
        pr: fixtureRef,
        scope: "head",
        path: null,
        dir: null,
        searchMode: "context",
      });
      openSearch();
      const session = makeSession({
        base: "view-base-rev",
        head: "view-head-rev",
        commits: [
          makeCommit({ oid: "c1oid", left: "c1-left-rev", subject: "commit one" }),
          makeCommit({ oid: "c2oid", left: "c2-left-rev", subject: "commit two" }),
        ],
        headFiles: [makeFile("src/widget.ts")],
      });
      const client = renderPanel(session);

      // Switch search scope to c1oid while view stays at "head"
      fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
      fireEvent.click(screen.getByRole("menuitem", { name: /commit one/ }));
      expect(useUi.getState().scope).toBe("head");

      const searchRevs = { left: "search-left-rev", right: "search-right-rev" };
      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "val",
          mode: "context",
          ctx: 3,
          scope: "c1oid",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse(
          [
            makeSearchResult({
              path: "src/widget.ts",
              blob: "left-blob",
              line: 2,
              side: "LEFT",
              text: "const val = 0;",
              matchStart: 6,
              matchEnd: 9,
              kind: "del",
            }),
            makeSearchResult({
              path: "src/widget.ts",
              blob: "right-blob",
              line: 3,
              side: "RIGHT",
              text: "const val = 1;",
              matchStart: 6,
              matchEnd: 9,
              kind: "add",
            }),
            makeSearchResult({
              path: "src/widget.ts",
              blob: "right-blob",
              line: 4,
              side: "RIGHT",
              text: "return val;",
              matchStart: 7,
              matchEnd: 10,
              kind: "context",
            }),
            makeSearchResult({
              path: "src/widget.ts",
              blob: "right-blob",
              line: 5,
              side: undefined,
              text: "export default val;",
              matchStart: 15,
              matchEnd: 18,
              kind: "repo",
            }),
          ],
          { revs: searchRevs },
        ),
      );

      // Seed poison highlights on the view's revs to prove the panel never reads the view's scope
      client.setQueryData(highlightKey(fixtureRef, "left-blob", "view-base-rev", "src/widget.ts"), {
        blob: "left-blob",
        language: "typescript",
        lines: ["WRONG", '<span class="hl-comment">WRONG_VIEW_LEFT</span>'],
      });
      client.setQueryData(
        highlightKey(fixtureRef, "right-blob", "view-head-rev", "src/widget.ts"),
        {
          blob: "right-blob",
          language: "typescript",
          lines: [
            "WRONG",
            "WRONG",
            '<span class="hl-comment">WRONG_VIEW_RIGHT_3</span>',
            '<span class="hl-comment">WRONG_VIEW_RIGHT_4</span>',
            '<span class="hl-comment">WRONG_VIEW_RIGHT_5</span>',
          ],
        },
      );

      // Seed the searched scope's revs
      client.setQueryData(
        highlightKey(fixtureRef, "left-blob", "search-left-rev", "src/widget.ts"),
        {
          blob: "left-blob",
          language: "typescript",
          lines: [
            "// line 1",
            '<span class="hl-keyword">const</span> <span class="hl-attr">val</span> = 0;',
          ],
        },
      );
      client.setQueryData(
        highlightKey(fixtureRef, "right-blob", "search-right-rev", "src/widget.ts"),
        {
          blob: "right-blob",
          language: "typescript",
          lines: [
            "// line 1",
            "// line 2",
            '<span class="hl-keyword">const</span> <span class="hl-fn">val</span> = 1;',
            '<span class="hl-keyword">return</span> <span class="hl-builtin">val</span>;',
            '<span class="hl-keyword">export</span> <span class="hl-keyword">default</span> <span class="hl-tag">val</span>;',
          ],
        },
      );

      type("val");
      settle();

      const rows = Array.from(document.querySelectorAll<HTMLButtonElement>("button[data-kind]"));
      expect(rows).toHaveLength(4);

      // 1. del row uses search-left-rev line 2
      expect(rows[0]!.getAttribute("data-kind")).toBe("del");
      expect(rows[0]!.querySelector(".hl-attr")?.innerHTML).toBe("<mark>val</mark>");
      expect(rows[0]!.innerHTML).not.toContain("WRONG_VIEW");

      // 2. add row uses search-right-rev line 3
      expect(rows[1]!.getAttribute("data-kind")).toBe("add");
      expect(rows[1]!.querySelector(".hl-fn")?.innerHTML).toBe("<mark>val</mark>");

      // 3. context row uses search-right-rev line 4
      expect(rows[2]!.getAttribute("data-kind")).toBe("context");
      expect(rows[2]!.querySelector(".hl-builtin")?.innerHTML).toBe("<mark>val</mark>");

      // 4. repo row uses search-right-rev line 5
      expect(rows[3]!.getAttribute("data-kind")).toBe("repo");
      expect(rows[3]!.querySelector(".hl-tag")?.innerHTML).toBe("<mark>val</mark>");
    });

    it("tints a whole-tree match on a line the diff adds as added, and leaves the others plain", () => {
      resetUi({
        pr: fixtureRef,
        scope: "head",
        path: null,
        dir: null,
        searchMode: "repo",
      });
      openSearch();
      const client = renderPanel(makeSession({ headFiles: [makeFile("src/widget.ts")] }));
      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "val",
          mode: "repo",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse([
          makeSearchResult({
            path: "src/widget.ts",
            line: 3,
            side: undefined,
            text: "const val = 1;",
            matchStart: 6,
            matchEnd: 9,
            kind: "repo",
            inDiff: true,
            added: true,
          }),
          makeSearchResult({
            path: "src/widget.ts",
            line: 4,
            side: undefined,
            text: "return val;",
            matchStart: 7,
            matchEnd: 10,
            kind: "repo",
            inDiff: true,
          }),
        ]),
      );

      type("val");
      settle();

      const rows = Array.from(document.querySelectorAll<HTMLButtonElement>("button[data-kind]"));
      expect(rows.map((row) => row.getAttribute("data-kind"))).toEqual(["add", "repo"]);
      expect(rows[0]!.textContent).toContain("+");
      expect(rows[1]!.textContent).not.toContain("+");
    });

    it("groups whole-tree results on SearchResult.inDiff into 'Changed in this scope' and 'Not in this scope', and openFindUses pre-fills /\\bname\\b/", () => {
      resetUi({
        pr: fixtureRef,
        scope: "head",
        path: "src/widget.ts",
        dir: null,
        searchMode: "diff",
      });
      const session = makeSession({ headFiles: [makeFile("src/widget.ts")] });
      const client = renderPanel(session);

      act(() => {
        openFindUses("SchedulerOptions");
      });

      expect(selectSearchOpen(useUi.getState())).toBe(true);
      expect(selectSearchMode(useUi.getState())).toBe("repo");
      expect(input().value).toBe(String.raw`/\bSchedulerOptions\b/`);

      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: String.raw`/\bSchedulerOptions\b/`,
          mode: "repo",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse([
          makeSearchResult({
            path: "src/app/boot.ts",
            line: 1,
            side: undefined,
            text: "import { SchedulerOptions } from '../review/scheduler';",
            kind: "repo",
            inDiff: false,
          }),
          makeSearchResult({
            path: "src/widget.ts",
            line: 20,
            side: undefined,
            text: "export interface SchedulerOptions {",
            kind: "repo",
            inDiff: true,
            added: true,
          }),
        ]),
      );

      settle();

      const sections = Array.from(document.querySelectorAll<HTMLElement>("[data-search-section]"));
      expect(sections.map((s) => s.textContent)).toEqual([
        "Changed in this scope · 1 file",
        "Not in this scope · 1 file",
      ]);

      // Changed-in-this-scope group renders before Not-in-this-scope group, and keyboard order matches
      const groupPaths = Array.from(
        document.querySelectorAll<HTMLElement>("[data-group-path]"),
      ).map((g) => g.getAttribute("data-group-path"));
      expect(groupPaths).toEqual(["src/widget.ts", "src/app/boot.ts"]);

      const resultButtons = Array.from(
        document.querySelectorAll<HTMLButtonElement>("button[data-kind]"),
      );
      expect(resultButtons[0]?.hasAttribute("data-active")).toBe(true);
      fireEvent.keyDown(input(), { key: "ArrowDown" });
      expect(resultButtons[1]?.hasAttribute("data-active")).toBe(true);
    });

    it("highlights a del result in a renamed file using oldPath at revs.left while grouping under path", () => {
      resetUi({ pr: fixtureRef, scope: "head", path: null });
      openSearch();
      const session = makeSession({
        headFiles: [makeFile("src/new.ts", { oldPath: "src/old.ts", status: "renamed" })],
      });
      const client = renderPanel(session);
      const revs = { left: "left-rev", right: "right-rev" };

      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "renamed",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse(
          [
            makeSearchResult({
              path: "src/new.ts",
              oldPath: "src/old.ts",
              blob: "old-blob",
              line: 2,
              side: "LEFT",
              text: "const renamed = 1;",
              matchStart: 6,
              matchEnd: 13,
              kind: "del",
            }),
            makeSearchResult({
              path: "src/new.ts",
              blob: "new-blob",
              line: 2,
              side: "RIGHT",
              text: "const renamed = 2;",
              matchStart: 6,
              matchEnd: 13,
              kind: "add",
            }),
          ],
          { revs },
        ),
      );

      // Poison `(left-rev, "src/new.ts")` so requesting the new path at left-rev would show the wrong line
      client.setQueryData(highlightKey(fixtureRef, "old-blob", "left-rev", "src/new.ts"), {
        blob: "old-blob",
        language: "typescript",
        lines: ["// 1", '<span class="hl-comment">WRONG_NEW_PATH_AT_LEFT</span>'],
      });
      // Actual old file at `(left-rev, "src/old.ts")`
      client.setQueryData(highlightKey(fixtureRef, "old-blob", "left-rev", "src/old.ts"), {
        blob: "old-blob",
        language: "typescript",
        lines: [
          "// 1",
          '<span class="hl-keyword">const</span> <span class="hl-attr">renamed</span> = 1;',
        ],
      });
      // New file at `(right-rev, "src/new.ts")`
      client.setQueryData(highlightKey(fixtureRef, "new-blob", "right-rev", "src/new.ts"), {
        blob: "new-blob",
        language: "typescript",
        lines: [
          "// 1",
          '<span class="hl-keyword">const</span> <span class="hl-fn">renamed</span> = 2;',
        ],
      });

      type("renamed");
      settle();

      const rows = Array.from(document.querySelectorAll<HTMLButtonElement>("button[data-kind]"));
      expect(rows).toHaveLength(2);
      expect(rows[0]!.innerHTML).not.toContain("WRONG_NEW_PATH_AT_LEFT");
      expect(rows[0]!.querySelector(".hl-attr")?.innerHTML).toBe("<mark>renamed</mark>");
      expect(rows[1]!.querySelector(".hl-fn")?.innerHTML).toBe("<mark>renamed</mark>");
    });

    it("renders escaped plain text with <mark> first, then swaps to highlighted HTML with <mark> on arrival", () => {
      resetUi({ pr: fixtureRef, scope: "head", path: null });
      openSearch();
      const session = makeSession({ headFiles: [makeFile("src/widget.ts")] });
      const client = renderPanel(session);
      const revs = { left: "left-rev", right: "right-rev" };

      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "a < b",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse(
          [
            makeSearchResult({
              path: "src/widget.ts",
              blob: "right-blob",
              line: 1,
              side: "RIGHT",
              text: "const ok = a < b & c;",
              matchStart: 11,
              matchEnd: 16,
              kind: "add",
            }),
          ],
          { revs },
        ),
      );

      type("a < b");
      settle();

      const firstTextSpan = document.querySelector<HTMLElement>("[data-search-result-text]")!;
      // Before server highlight arrives: escaped text with <mark> around "a < b"
      expect(firstTextSpan.querySelector('[class*="hl-"]')).toBeNull();
      expect(firstTextSpan.querySelector("mark")?.textContent).toBe("a < b");
      expect(firstTextSpan.textContent).toBe("const ok = a < b & c;");

      // Server highlight arrives
      act(() => {
        client.setQueryData(highlightKey(fixtureRef, "right-blob", "right-rev", "src/widget.ts"), {
          blob: "right-blob",
          language: "typescript",
          lines: [
            '<span class="hl-keyword">const</span> ok = <span class="hl-attr">a</span> &lt; <span class="hl-attr">b</span> &amp; c;',
          ],
        });
        vi.advanceTimersByTime(1);
      });

      const updatedTextSpan = document.querySelector<HTMLElement>("[data-search-result-text]")!;
      expect(updatedTextSpan.querySelector(".hl-keyword")?.textContent).toBe("const");
      const marks = Array.from(updatedTextSpan.querySelectorAll("mark"));
      expect(marks.map((m) => m.textContent).join("")).toBe("a < b");
      expect(updatedTextSpan.textContent).toBe("const ok = a < b & c;");
    });

    it("applies tint classes and +/−/empty signs per result kind (add, del, context, repo)", () => {
      resetUi({ pr: fixtureRef, scope: "head", path: null });
      openSearch();
      const session = makeSession({ headFiles: [makeFile("src/widget.ts")] });
      const client = renderPanel(session);

      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "item",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse([
          makeSearchResult({ path: "src/widget.ts", line: 1, text: "item add", kind: "add" }),
          makeSearchResult({
            path: "src/widget.ts",
            line: 2,
            side: "LEFT",
            text: "item del",
            kind: "del",
          }),
          makeSearchResult({
            path: "src/widget.ts",
            line: 3,
            text: "item ctx",
            kind: "context",
          }),
          makeSearchResult({
            path: "src/widget.ts",
            line: 4,
            side: undefined,
            text: "item repo",
            kind: "repo",
          }),
        ]),
      );

      type("item");
      settle();

      const rows = Array.from(document.querySelectorAll<HTMLButtonElement>("button[data-kind]"));
      expect(rows).toHaveLength(4);

      expect(rows[0]!.getAttribute("data-kind")).toBe("add");
      expect(rows[0]!.className).toBe(searchResultRecipe({ kind: "add", active: true }).row);
      expect(rows[0]!.querySelector('[aria-hidden="true"]')?.textContent).toBe("+");

      expect(rows[1]!.getAttribute("data-kind")).toBe("del");
      expect(rows[1]!.className).toBe(searchResultRecipe({ kind: "del", active: false }).row);
      expect(rows[1]!.querySelector('[aria-hidden="true"]')?.textContent).toBe("−");

      expect(rows[2]!.getAttribute("data-kind")).toBe("context");
      expect(rows[2]!.className).toBe(searchResultRecipe({ kind: "context", active: false }).row);
      expect(rows[2]!.querySelector('[aria-hidden="true"]')?.textContent).toBe("");

      expect(rows[3]!.getAttribute("data-kind")).toBe("repo");
      expect(rows[3]!.className).toBe(searchResultRecipe({ kind: "repo", active: false }).row);
      expect(rows[3]!.querySelector('[aria-hidden="true"]')?.textContent).toBe("");

      expect(searchResultRecipe.raw({ kind: "add" })).toMatchObject({
        row: { background: "add.bg" },
        line: { background: "add.gutter" },
        sign: { background: "add.gutter" },
      });
      expect(searchResultRecipe.raw({ kind: "del" })).toMatchObject({
        row: { background: "del.bg" },
        line: { background: "del.gutter" },
        sign: { background: "del.gutter" },
      });
    });

    it("falls back to plain text without issuing a highlight request for unsupported languages or generated files", () => {
      resetUi({ pr: fixtureRef, scope: "head", path: null });
      openSearch();
      const session = makeSession({
        headFiles: [makeFile("notes.txt"), makeFile("dist/bundle.js", { generated: true })],
      });
      const requestedUrls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((reqInput: RequestInfo | URL) => {
          const url =
            typeof reqInput === "string"
              ? reqInput
              : reqInput instanceof URL
                ? reqInput.href
                : reqInput.url;
          requestedUrls.push(url);
          return new Promise<Response>(() => {});
        }),
      );

      const client = renderPanel(session);
      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "plain",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse([
          makeSearchResult({
            path: "notes.txt",
            line: 1,
            text: "plain <text> note",
            matchStart: 0,
            matchEnd: 5,
            kind: "add",
          }),
          makeSearchResult({
            path: "dist/bundle.js",
            line: 1,
            text: "const plain = 1;",
            matchStart: 6,
            matchEnd: 11,
            kind: "add",
          }),
        ]),
      );

      type("plain");
      settle();

      const highlightCalls = requestedUrls.filter((u) => u.includes("/highlight"));
      expect(highlightCalls).toEqual([]);
      const marks = screen.getAllByText("plain", { selector: "mark" });
      expect(marks).toHaveLength(2);
    });

    it("falls back to plain text without issuing a highlight request or adopting cached highlights when a result has no server blob", () => {
      resetUi({ pr: fixtureRef, scope: "head", path: null });
      openSearch();
      const session = makeSession({
        headFiles: [makeFile("src/widget.ts")],
      });
      const requestedUrls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((reqInput: RequestInfo | URL) => {
          const url =
            typeof reqInput === "string"
              ? reqInput
              : reqInput instanceof URL
                ? reqInput.href
                : reqInput.url;
          requestedUrls.push(url);
          return new Promise<Response>(() => {});
        }),
      );

      const client = renderPanel(session);
      const revs = { left: "left-rev", right: "right-rev" };

      // Seed an empty-blob highlight entry to verify an unresolved result cannot adopt it
      client.setQueryData(highlightKey(fixtureRef, "", "right-rev", "src/widget.ts"), {
        blob: "some-blob",
        language: "typescript",
        lines: ['<span class="hl-keyword">const</span> adopted = 1;'],
      });
      client.setQueryData(highlightKey(fixtureRef, "", "left-rev", "src/widget.ts"), {
        blob: "some-left-blob",
        language: "typescript",
        lines: ['<span class="hl-keyword">const</span> adoptedDel = 1;'],
      });

      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "noblob",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse(
          [
            makeSearchResult({
              path: "src/widget.ts",
              blob: undefined,
              line: 1,
              side: "LEFT",
              text: "const noblob = 0;",
              matchStart: 6,
              matchEnd: 12,
              kind: "del",
            }),
            makeSearchResult({
              path: "src/widget.ts",
              blob: undefined,
              line: 1,
              side: "RIGHT",
              text: "const noblob = 1;",
              matchStart: 6,
              matchEnd: 12,
              kind: "add",
            }),
          ],
          { revs },
        ),
      );

      type("noblob");
      settle();

      expect(requestedUrls.filter((u) => u.includes("/highlight"))).toEqual([]);
      const texts = Array.from(document.querySelectorAll<HTMLElement>("[data-search-result-text]"));
      expect(texts).toHaveLength(2);
      expect(texts[0]!.querySelector('[class*="hl-"]')).toBeNull();
      expect(texts[0]!.textContent).toBe("const noblob = 0;");
      expect(texts[1]!.querySelector('[class*="hl-"]')).toBeNull();
      expect(texts[1]!.textContent).toBe("const noblob = 1;");
      expect(screen.getAllByText("noblob", { selector: "mark" })).toHaveLength(2);
    });

    it("requests highlighting only for visible result groups at background priority, and remounts groups as invisible on refreshed result sets, disappear/reappear, and panel close/reopen", () => {
      const callbackByElement = new Map<Element, (entries: IntersectionObserverEntry[]) => void>();
      class ControlledIntersectionObserver {
        readonly observed = new Set<Element>();
        constructor(readonly callback: (entries: IntersectionObserverEntry[]) => void) {}
        observe(el: Element): void {
          this.observed.add(el);
          callbackByElement.set(el, this.callback);
        }
        unobserve(el: Element): void {
          this.observed.delete(el);
          if (callbackByElement.get(el) === this.callback) {
            callbackByElement.delete(el);
          }
        }
        disconnect(): void {
          for (const el of this.observed) {
            if (callbackByElement.get(el) === this.callback) {
              callbackByElement.delete(el);
            }
          }
          this.observed.clear();
        }
      }
      const triggerIntersect = (el: Element, isIntersecting: boolean): void => {
        const cb = callbackByElement.get(el);
        expect(cb).toBeDefined();
        cb!([makeIntersectionEntry(el, isIntersecting)]);
      };
      vi.stubGlobal("IntersectionObserver", ControlledIntersectionObserver);

      const requestedUrls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((reqInput: RequestInfo | URL) => {
          const url =
            typeof reqInput === "string"
              ? reqInput
              : reqInput instanceof URL
                ? reqInput.href
                : reqInput.url;
          requestedUrls.push(url);
          return new Promise<Response>(() => {});
        }),
      );

      resetUi({ pr: fixtureRef, scope: "head", path: null });
      openSearch();
      const session = makeSession({
        headFiles: [
          makeFile("src/visible.ts"),
          makeFile("src/offscreen.ts"),
          makeFile("src/other.ts"),
        ],
      });
      const client = renderPanel(session);
      const revs = { left: "left-rev", right: "right-rev" };

      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "hit",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse(
          [
            makeSearchResult({
              path: "src/visible.ts",
              blob: "blob-vis-1",
              line: 1,
              text: "const hit = 1;",
              kind: "add",
            }),
            makeSearchResult({
              path: "src/offscreen.ts",
              blob: "blob-off-1",
              line: 1,
              text: "const hit = 2;",
              kind: "add",
            }),
          ],
          { revs },
        ),
      );

      type("hit");
      settle();

      // Before IntersectionObserver reports anything intersecting, neither group fires a request
      expect(requestedUrls.filter((u) => u.includes("/highlight"))).toEqual([]);

      const visibleGroupEl = document.querySelector('[data-group-path="src/visible.ts"]')!;
      const offscreenGroupEl = document.querySelector('[data-group-path="src/offscreen.ts"]')!;
      expect(callbackByElement.has(visibleGroupEl)).toBe(true);
      expect(callbackByElement.has(offscreenGroupEl)).toBe(true);

      // Report only src/visible.ts as intersecting; src/offscreen.ts is off-screen
      act(() => {
        triggerIntersect(visibleGroupEl, true);
        triggerIntersect(offscreenGroupEl, false);
      });

      expect(requestedUrls.filter((u) => u.includes("/highlight"))).toEqual([
        "/api/pr/L1/highlight?rev=right-rev&path=src%2Fvisible.ts&priority=background",
      ]);

      // Now scroll src/offscreen.ts into view
      act(() => {
        triggerIntersect(offscreenGroupEl, true);
      });

      expect(requestedUrls.filter((u) => u.includes("/highlight"))).toEqual([
        "/api/pr/L1/highlight?rev=right-rev&path=src%2Fvisible.ts&priority=background",
        "/api/pr/L1/highlight?rev=right-rev&path=src%2Foffscreen.ts&priority=background",
      ]);

      // Refreshed result set retaining the SAME path (moved below new groups, with a different blob):
      // React remounts the group via its resultSetId:path key so it starts invisible and issues NO request
      // until the new observer reports it intersecting.
      requestedUrls.length = 0;
      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "hit",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse(
          [
            makeSearchResult({
              path: "src/other.ts",
              blob: "blob-top-new",
              line: 1,
              text: "const hit = 0;",
              kind: "add",
            }),
            makeSearchResult({
              path: "src/visible.ts",
              blob: "blob-vis-refreshed",
              line: 1,
              text: "const hit = 10;",
              kind: "add",
            }),
          ],
          { revs },
        ),
      );
      act(() => {
        vi.advanceTimersByTime(1);
      });
      const refreshedVisibleEl = document.querySelector('[data-group-path="src/visible.ts"]')!;
      expect(refreshedVisibleEl).toBeTruthy();
      expect(requestedUrls.filter((u) => u.includes("/highlight"))).toEqual([]);
      expect(refreshedVisibleEl).not.toBe(visibleGroupEl);

      act(() => {
        triggerIntersect(refreshedVisibleEl, true);
      });
      expect(requestedUrls.filter((u) => u.includes("/highlight"))).toEqual([
        "/api/pr/L1/highlight?rev=right-rev&path=src%2Fvisible.ts&priority=background",
      ]);

      // Disappear / reappear off-screen:
      // 1. Switch query to "other" where src/visible.ts is absent (so its group unmounts).
      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "other",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse(
          [
            makeSearchResult({
              path: "src/other.ts",
              blob: "blob-other",
              line: 1,
              text: "const other = 1;",
              kind: "add",
            }),
          ],
          { revs },
        ),
      );
      type("other");
      settle();
      expect(document.querySelector('[data-group-path="src/visible.ts"]')).toBeNull();

      // 2. Switch query to "reappear" where src/visible.ts reappears with an uncached blob/rev.
      //    Before IntersectionObserver reports it intersecting, it must NOT issue a request.
      requestedUrls.length = 0;
      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "reappear",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse(
          [
            makeSearchResult({
              path: "src/visible.ts",
              blob: "blob-vis-2",
              line: 1,
              text: "const reappear = 1;",
              kind: "add",
            }),
          ],
          { revs: { left: "left-rev-2", right: "right-rev-2" } },
        ),
      );
      type("reappear");
      settle();
      const reappearedEl = document.querySelector('[data-group-path="src/visible.ts"]')!;
      expect(reappearedEl).toBeTruthy();
      expect(requestedUrls.filter((u) => u.includes("/highlight"))).toEqual([]);

      // Mark the reappeared group intersecting, then close and reopen the panel on another uncached blob/rev:
      // reopening before the first intersection must also issue NO request.
      act(() => {
        triggerIntersect(reappearedEl, true);
      });
      expect(requestedUrls.filter((u) => u.includes("/highlight"))).toEqual([
        "/api/pr/L1/highlight?rev=right-rev-2&path=src%2Fvisible.ts&priority=background",
      ]);

      requestedUrls.length = 0;
      act(() => {
        closeSearch();
      });
      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "reappear",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse(
          [
            makeSearchResult({
              path: "src/visible.ts",
              blob: "blob-vis-3",
              line: 1,
              text: "const reappear = 1;",
              kind: "add",
            }),
          ],
          { revs: { left: "left-rev-3", right: "right-rev-3" } },
        ),
      );
      act(() => {
        openSearch();
      });
      expect(document.querySelector('[data-group-path="src/visible.ts"]')).toBeTruthy();
      expect(requestedUrls.filter((u) => u.includes("/highlight"))).toEqual([]);
    });

    it("deduplicates onto one canonical blob-keyed query when search and a diff row mount concurrently or sequentially", async () => {
      vi.useRealTimers();
      resetUi({ pr: fixtureRef, scope: "head", path: null });
      openSearch();
      const session = makeSession({
        headFiles: [makeFile("src/shared.ts", { blob: "shared-blob" })],
      });
      const revs = { left: "left-rev", right: "right-rev" };

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      client.setQueryData(sessionKey(fixtureRef), session);
      queryClient.setQueryData(sessionKey(fixtureRef), session);
      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "shared",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse(
          [
            makeSearchResult({
              path: "src/shared.ts",
              blob: "shared-blob",
              line: 1,
              text: "const shared = 2;",
              matchStart: 6,
              matchEnd: 12,
              kind: "add",
            }),
          ],
          { revs },
        ),
      );

      const highlightGate = Promise.withResolvers<Response>();
      const requestedUrls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((reqInput: RequestInfo | URL) => {
          const url =
            typeof reqInput === "string"
              ? reqInput
              : reqInput instanceof URL
                ? reqInput.href
                : reqInput.url;
          requestedUrls.push(url);
          if (url.includes("/highlight")) return highlightGate.promise;
          return new Promise<Response>(() => {});
        }),
      );

      const ProbeDiff = () => {
        const diffHighlight = useFileHighlight(
          {
            path: "src/shared.ts",
            oldPath: "src/shared.ts",
            oldBlob: null,
            newBlob: "shared-blob",
            displayPath: "src/shared.ts",
            status: "added",
            binary: false,
            additions: 1,
            deletions: 0,
            hunks: [],
          },
          revs,
          false,
          session,
        );
        return <div data-testid="diff-probe">{diffHighlight.right?.[0] ?? "none"}</div>;
      };

      // Mount SearchPanel and ProbeDiff concurrently in the same tree
      render(
        <QueryClientProvider client={client}>
          <SearchPanel />
          <ProbeDiff />
        </QueryClientProvider>,
      );

      fireEvent.change(input(), { target: { value: "shared" } });
      await new Promise((r) => setTimeout(r, 350));

      // Both SearchPanel and ProbeDiff observe the exact same highlightKey(fixtureRef, "shared-blob", "right-rev", "src/shared.ts"):
      // only ONE network request is issued while both are mounted concurrently.
      expect(requestedUrls.filter((u) => u.includes("/highlight"))).toHaveLength(1);

      highlightGate.resolve(
        new Response(
          JSON.stringify({
            blob: "shared-blob",
            language: "typescript",
            lines: ['<span class="hl-keyword">const</span> <span class="hl-fn">shared</span> = 2;'],
          }),
          { status: 200 },
        ),
      );

      await vi.waitFor(() => {
        const textEl = document.querySelector("[data-search-result-text]");
        expect(textEl?.querySelector(".hl-fn")?.innerHTML).toBe("<mark>shared</mark>");
        expect(screen.getByTestId("diff-probe").textContent).toContain("shared");
      });

      expect(requestedUrls.filter((u) => u.includes("/highlight"))).toHaveLength(1);
    });

    it("keeps malicious content inert in both unhighlighted text and server highlight HTML", () => {
      // 1. Direct unit check on resultLineHtml
      const rawMalicious = resultLineHtml(null, {
        line: 1,
        text: "<img src=x onerror=alert(1)><script>evil()</script>",
        matchStart: 0,
        matchEnd: 4,
      });
      expect(rawMalicious).not.toContain("<script");
      expect(rawMalicious).not.toContain("<img");
      expect(rawMalicious).toContain("<mark>&lt;img</mark>");

      const highlightedMalicious = resultLineHtml(
        [
          '<script>evil()</script><iframe src="https://evil.example"></iframe><span class="hl-keyword danger-zone" onclick="evil()" style="position:fixed">const</span> x = 1;',
        ],
        {
          line: 1,
          text: "const x = 1;",
          matchStart: 0,
          matchEnd: 5,
        },
      );
      expect(highlightedMalicious).not.toContain("<script");
      expect(highlightedMalicious).not.toContain("<iframe");
      expect(highlightedMalicious).not.toContain("onclick");
      expect(highlightedMalicious).not.toContain("style=");
      expect(highlightedMalicious).not.toContain("danger-zone");
      expect(highlightedMalicious).toBe(
        '<span class="hl-keyword"><mark>const</mark></span> x = 1;',
      );

      // 2. Full SearchPanel render check
      resetUi({ pr: fixtureRef, scope: "head", path: null });
      openSearch();
      const session = makeSession({ headFiles: [makeFile("src/widget.ts")] });
      const client = renderPanel(session);
      const revs = { left: "left-rev", right: "right-rev" };

      client.setQueryData(
        searchKey(fixtureRef, "unbound", {
          q: "const",
          mode: "diff",
          ctx: 3,
          scope: "head",
          path: null,
          hideWhitespace: false,
        }),
        makeSearchResponse(
          [
            makeSearchResult({
              path: "src/widget.ts",
              blob: "b1",
              line: 1,
              text: 'const x = "<script>alert(1)</script>";',
              matchStart: 0,
              matchEnd: 5,
              kind: "add",
            }),
          ],
          { revs },
        ),
      );
      client.setQueryData(highlightKey(fixtureRef, "b1", "right-rev", "src/widget.ts"), {
        blob: "b1",
        language: "typescript",
        lines: [
          '<script>alert(1)</script><span class="hl-keyword toolbar-btn" onclick="alert(1)">const</span> x = <span class="hl-string">"&lt;script&gt;alert(1)&lt;/script&gt;"</span>;',
        ],
      });

      type("const");
      settle();

      const textEl = document.querySelector<HTMLElement>("[data-search-result-text]")!;
      expect(textEl.querySelector("script")).toBeNull();
      expect(textEl.querySelector("[onclick]")).toBeNull();
      expect(textEl.querySelector(".toolbar-btn")).toBeNull();
      expect(textEl.querySelector(".hl-keyword")?.innerHTML).toBe("<mark>const</mark>");
    });
  });

  describe("in a commit tab", () => {
    const OID = "c0ffee1234567890";
    const tab = { repoPath: "octo/lib", oid: OID, parent: "p2", tab: "t1" };
    const detail = (owner: string, repo: string): CommitDetailPayload => ({
      owner,
      repo,
      oid: OID,
      short: OID.slice(0, 7),
      subject: "commit",
      body: "",
      author: "a",
      authorTime: "2026-11-01T00:00:00Z",
      parents: ["p2"],
      parent: "p2",
      files: [makeFile("src/app/a.ts"), makeFile("lib/b.ts")],
      churn: emptyChurn,
    });
    const repoResults = makeSearchResponse(
      [
        makeSearchResult({
          path: "src/app/a.ts",
          line: 7,
          side: "RIGHT",
          text: "widget();",
          matchStart: 0,
          matchEnd: 6,
          kind: "repo",
          inDiff: true,
          blob: "a-blob",
        }),
        makeSearchResult({
          path: "src/other.ts",
          line: 12,
          side: "RIGHT",
          text: "use(widget);",
          matchStart: 4,
          matchEnd: 10,
          kind: "repo",
          inDiff: false,
        }),
      ],
      { revs: { left: "p2", right: OID } },
    );
    const params = {
      q: "widget",
      mode: "repo" as const,
      ctx: 3,
      scope: "head",
      path: null,
      hideWhitespace: false,
    };
    const highlight: HighlightPayload = {
      blob: "a-blob",
      language: "typescript",
      lines: ["", "", "", "", "", "", '<span class="hl-fn">widget</span>();'],
    };

    it("with no PR open: searches the commit, lists its folders, groups by the commit's diff, highlights in its repository and opens hits in the commit or at it", () => {
      resetUi({
        pr: null,
        tabs: [],
        activeCommit: tab,
        commitTabs: [tab],
        searchMode: "repo",
        scope: "head",
        path: null,
      });
      openSearch();
      const client = renderPanel();
      act(() => {
        client.setQueryData(
          repoCommitDetailKey(GLOBAL_READ_SCOPE, "octo/lib", OID, "p2"),
          detail("octo", "lib"),
        );
        client.setQueryData(
          repoSearchKey(GLOBAL_READ_SCOPE, "octo/lib", OID, "p2", params),
          repoResults,
        );
        client.setQueryData(
          repoHighlightKey(GLOBAL_READ_SCOPE, "octo/lib", "a-blob", OID, "src/app/a.ts"),
          highlight,
        );
      });
      settle();

      const revTrigger = screen.getByRole("button", { name: /^Search revision/ });
      expect(revTrigger.textContent).toContain("@c0ffee1");
      fireEvent.click(screen.getByRole("button", { name: /^Search path/ }));
      // The commit's own changed folders, not the PR's.
      expect(
        screen
          .getAllByRole("menuitem")
          .map((item) => item.textContent?.trim())
          .toSorted(),
      ).toEqual(["lib/", "src/app/"]);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });

      type("widget");
      settle();
      expect(document.querySelector("[data-search-section='changed']")?.textContent).toBe(
        "Changed in this scope · 1 file",
      );
      expect(document.querySelector("[data-search-section='unchanged']")?.textContent).toBe(
        "Not in this scope · 1 file",
      );
      const changed = document.querySelector<HTMLElement>("[data-group-path='src/app/a.ts']")!;
      expect(changed.querySelector(".hl-fn mark, mark .hl-fn, .hl-fn")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Search all changes" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: /widget\(\);/ }));
      expect(selectSearchOpen(useUi.getState())).toBe(true);
      expect(useUi.getState().activeCommit?.focus).toEqual({
        path: "src/app/a.ts",
        line: 7,
        side: "RIGHT",
        fullContext: true,
        seq: 1,
      });
      fireEvent.click(screen.getByRole("button", { name: /use\(widget\);/ }));
      expect(useUi.getState().activeCommit?.blob).toMatchObject({
        path: "src/other.ts",
        rev: OID,
        line: 12,
      });
      expect(useUi.getState().panels.panels.some((p) => p.kind === "blob")).toBe(false);
    });

    it("with the PR open behind it: searches the commit, not the PR, and a PR's picks don't carry over", () => {
      // Opened from the PR: the tab reads as the PR.
      const sameRepoTab = {
        ...tab,
        repoPath: "octo/purr",
        path: "src/app/a.ts",
        scope: prReadScope(fixtureRef),
      };
      resetUi({
        pr: fixtureRef,
        activeCommit: sameRepoTab,
        commitTabs: [sameRepoTab],
        searchMode: "repo",
        scope: "head",
        path: "src/widget.ts",
      });
      openSearch();
      const client = renderPanel(makeSession({ headFiles: [makeFile("src/widget.ts")] }));
      act(() => {
        client.setQueryData(
          repoCommitDetailKey(prReadScope(fixtureRef), "octo/purr", OID, "p2"),
          detail("octo", "purr"),
        );
        client.setQueryData(
          repoSearchKey(prReadScope(fixtureRef), "octo/purr", OID, "p2", {
            ...params,
            path: "src/app/a.ts",
          }),
          repoResults,
        );
        client.setQueryData(
          searchKey(fixtureRef, "unbound", { ...params, path: "src/app/a.ts" }),
          makeSearchResponse([
            makeSearchResult({ text: "from the PR", matchStart: 0, matchEnd: 4 }),
          ]),
        );
        client.setQueryData(
          repoHighlightKey(prReadScope(fixtureRef), "octo/purr", "a-blob", OID, "src/app/a.ts"),
          highlight,
        );
      });
      // The commit tab's own file is the default path, not the PR view's.
      expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain(
        "src/app/a.ts",
      );
      type("widget");
      settle();
      expect(screen.queryByText(/from the PR/)).toBeNull();
      expect(document.querySelector("[data-search-section='changed']")).toBeTruthy();
      expect(document.querySelector("[data-group-path='src/app/a.ts'] .hl-fn")).toBeTruthy();

      // Back in the PR, the picks follow the PR's view again.
      act(() => {
        useUi.setState({ activeCommit: null });
        openSearch();
      });
      expect(screen.getByRole("button", { name: /^Search path/ }).textContent).toContain(
        "src/widget.ts",
      );
    });
  });
});
