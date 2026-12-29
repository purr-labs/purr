import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { SearchMode, SearchResponse, SearchResult } from "@purr/api-types";
import { plainQuery } from "@purr/search-query";

import * as actions from "../actions.ts";
import { codeResultId } from "../lib/searchResults.ts";
import { selectSearch, selectSearchOpen } from "../lib/searchTabs.ts";
import { prReadScope } from "../lib/prRef.ts";
import { repoSearchKey, searchKey, searchPrefix, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { closeSearch, openSearch, updateSearch, useUi } from "../store.ts";
import {
  fixtureRef,
  makeFile,
  makeSearchResponse,
  makeSearchResult,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { layOutResults, ROW_PX, scrollList } from "../test/resultList.ts";
import { SearchCodePreview } from "./SearchCodePreview.tsx";
import { SearchPanel } from "./SearchPanel.tsx";

const REVS = { left: "left-rev", right: "right-rev" };

/** A ResizeObserver that reports only what `sizePreview` says. */
class ManualResizeObserver implements ResizeObserver {
  static readonly live = new Set<ManualResizeObserver>();
  readonly targets = new Set<Element>();
  readonly callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    ManualResizeObserver.live.add(this);
  }
  observe(target: Element): void {
    this.targets.add(target);
  }
  unobserve(target: Element): void {
    this.targets.delete(target);
  }
  disconnect(): void {
    ManualResizeObserver.live.delete(this);
  }
}

const preview = (): HTMLElement => screen.getByRole("region", { name: "Preview" });

const sizePreview = (width: number): void =>
  act(() => {
    const target = preview();
    for (const observer of ManualResizeObserver.live) {
      if (!observer.targets.has(target)) continue;
      const entry = { target, contentRect: new DOMRect(0, 0, width, width && 200) };
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only what the preview reads
      observer.callback([entry as unknown as ResizeObserverEntry], observer);
    }
  });

/** Lets timers fire and answered requests land. */
const pass = (ms: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

let requested: URL[] = [];
let linesFail = false;
let lineText = (line: number): string => `line ${line}`;
const linesRequests = (): URL[] => requested.filter((url) => url.pathname.endsWith("/lines"));
const lastLines = (): Record<string, string> => {
  const url = linesRequests().at(-1)!;
  return { route: url.pathname, ...Object.fromEntries(url.searchParams) };
};

const answer = (url: URL): Response => {
  if (!url.pathname.endsWith("/lines") || linesFail) {
    return new Response(JSON.stringify({ error: "no" }), { status: 400 });
  }
  const from = Number(url.searchParams.get("from"));
  const to = Number(url.searchParams.get("to"));
  const lines = Array.from({ length: to - from + 1 }, (_, i) => lineText(from + i));
  return new Response(
    JSON.stringify({ rev: url.searchParams.get("rev"), path: "p", from, to, lines }),
    { status: 200 },
  );
};

const PR_ROUTE = `/api/pr/${encodeURIComponent(fixtureRef.locator)}`;
const REPO_ROUTE = `${PR_ROUTE}/repo/${fixtureRef.repoPath}`;

beforeEach(() => {
  vi.useFakeTimers();
  requested = [];
  linesFail = false;
  lineText = (line) => `line ${line}`;
  ManualResizeObserver.live.clear();
  vi.stubGlobal("ResizeObserver", ManualResizeObserver);
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input, "http://localhost");
      requested.push(url);
      return Promise.resolve(answer(url));
    }),
  );
  resetUi({ scope: "head", path: null, booted: true, searchMode: "diff" });
  queryClient.setQueryData(
    sessionKey(fixtureRef),
    makeSession({ headFiles: [makeFile("a.txt")], snapshotId: "snap" }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const renderPreview = (result: SearchResult): void => {
  render(
    <QueryClientProvider client={queryClient}>
      <SearchCodePreview result={result} revs={REVS} />
    </QueryClientProvider>,
  );
};

const previewLines = (): string[] =>
  Array.from(preview().querySelectorAll("[data-preview-line]"), (row) => row.textContent ?? "");

describe("SearchCodePreview", () => {
  it("shows twelve lines either side of the match, which it marks", async () => {
    renderPreview(
      makeSearchResult({ path: "a.txt", line: 40, text: "line 40", matchStart: 5, matchEnd: 7 }),
    );
    sizePreview(500);
    await pass(0);
    expect(lastLines()).toMatchObject({
      route: `${PR_ROUTE}/lines`,
      rev: "right-rev",
      path: "a.txt",
      from: "28",
      to: "52",
    });
    expect(previewLines()).toHaveLength(25);
    expect(previewLines()[0]).toBe("28line 28");
    const match = preview().querySelector("[data-preview-match]")!;
    expect(match.getAttribute("data-preview-line")).toBe("40");
    expect(match.querySelector("mark")?.textContent).toBe("40");
  });

  it("starts at line 1 near the top of a file", async () => {
    renderPreview(makeSearchResult({ path: "a.txt", line: 3 }));
    sizePreview(500);
    await pass(0);
    expect(lastLines()).toMatchObject({ from: "1", to: "15" });
  });

  it("reads a deleted line of a renamed file at its old path and revision", async () => {
    renderPreview(
      makeSearchResult({ kind: "del", side: "LEFT", path: "new.txt", oldPath: "old.txt", line: 5 }),
    );
    sizePreview(500);
    await pass(0);
    expect(lastLines()).toMatchObject({
      route: `${PR_ROUTE}/lines`,
      rev: "left-rev",
      path: "old.txt",
    });
  });

  it.each([
    ["outside the diff through the repository", false, `${REPO_ROUTE}/lines`],
    ["in the diff through the PR", true, `${PR_ROUTE}/lines`],
  ])("reads a whole-tree result %s", async (_name, inDiff, route) => {
    renderPreview(makeSearchResult({ kind: "repo", side: undefined, path: "far.txt", inDiff }));
    sizePreview(500);
    await pass(0);
    expect(lastLines()).toMatchObject({ route, rev: "right-rev", path: "far.txt" });
  });

  it("reads a renamed repository by the name its session opened at, not the PR's old one", async () => {
    queryClient.setQueryData(
      sessionKey(fixtureRef),
      makeSession({ repo: "octo/renamed", snapshotId: "snap" }),
    );
    // As the server does: another name than the session's is refused.
    const fetched = vi.fn((input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input, "http://localhost");
      requested.push(url);
      return Promise.resolve(
        url.pathname.startsWith(REPO_ROUTE)
          ? new Response(JSON.stringify({ error: "other repository", code: "repo-mismatch" }), {
              status: 400,
            })
          : answer(url),
      );
    });
    vi.stubGlobal("fetch", fetched);
    renderPreview(
      makeSearchResult({ kind: "repo", side: undefined, path: "far.txt", line: 40, inDiff: false }),
    );
    sizePreview(500);
    await pass(30_000);
    expect(requested.map((url) => url.pathname)).toEqual([`${PR_ROUTE}/repo/octo/renamed/lines`]);
    expect(previewLines()).toHaveLength(25);
  });

  it("shows the matched line alone when its lines can't be read", async () => {
    linesFail = true;
    renderPreview(makeSearchResult({ path: "a.txt", line: 40, text: "the match" }));
    sizePreview(500);
    await pass(30_000);
    expect(linesRequests().length).toBeGreaterThan(0);
    expect(previewLines()).toEqual(["40the match"]);
  });

  const commitResults: [string, Partial<SearchResult>, string, string][] = [
    ["a changed", { kind: "add" }, "right-rev", "a.txt"],
    ["a deleted", { kind: "del", side: "LEFT", oldPath: "old.txt" }, "left-rev", "old.txt"],
    ["a context", { kind: "context" }, "right-rev", "a.txt"],
    ["a whole-tree", { kind: "repo", side: undefined, inDiff: true }, "right-rev", "a.txt"],
    ["an outside", { kind: "repo", side: undefined, inDiff: false }, "right-rev", "a.txt"],
  ];
  it.each(commitResults.flatMap((row) => [[...row, true] as const, [...row, false] as const]))(
    "in a commit tab reads %s result through the repository (%o, %s, %s, PR behind: %s)",
    async (_name, overrides, rev, path, withPr) => {
      const commit = {
        repoPath: "octo/lib",
        oid: "c0ffee",
        parent: "p2",
        tab: "t1",
        ...(withPr ? { scope: prReadScope(fixtureRef) } : {}),
      };
      resetUi({ pr: withPr ? fixtureRef : null, activeCommit: commit, commitTabs: [commit] });
      renderPreview(makeSearchResult({ path: "a.txt", ...overrides }));
      sizePreview(500);
      await pass(0);
      expect(linesRequests()).toHaveLength(1);
      expect(lastLines()).toMatchObject({
        route: withPr
          ? `${PR_ROUTE}/repo/octo/lib/lines`
          : "/api/hosts/github.com/repos/octo/lib/lines",
        rev,
        path,
      });
    },
  );

  it("requests nothing while hidden, and reads its lines once shown", async () => {
    renderPreview(makeSearchResult({ path: "a.ts", blob: "blob-a" }));
    await pass(500);
    expect(requested).toEqual([]);
    sizePreview(0);
    await pass(500);
    expect(requested).toEqual([]);
    sizePreview(500);
    await pass(0);
    expect(linesRequests()).toHaveLength(1);
  });

  it("stops reading for new selections once hidden again", async () => {
    const view = (line: number) => (
      <QueryClientProvider client={queryClient}>
        <SearchCodePreview result={makeSearchResult({ path: "a.txt", line })} revs={REVS} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(40));
    sizePreview(500);
    await pass(200);
    sizePreview(0);
    rerender(view(90));
    await pass(500);
    expect(linesRequests()).toHaveLength(1);
  });

  it("centres the match in its own scroller", async () => {
    const box = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function boxOf(this: Element) {
        if (this.tagName === "MARK") return new DOMRect(0, 240, 20, 20);
        return new DOMRect(0, 0, 400, 200);
      });
    renderPreview(makeSearchResult({ path: "a.txt", line: 40 }));
    sizePreview(500);
    await pass(0);
    expect(screen.getByRole("group", { name: "Code" }).scrollTop).toBe(150);
    box.mockRestore();
  });

  it("centres another match of the same line", async () => {
    const at = (matchStart: number): SearchResult =>
      makeSearchResult({
        path: "a.txt",
        line: 40,
        text: "match, and match",
        matchStart,
        matchEnd: matchStart + 5,
      });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function boxOf(
      this: Element,
    ) {
      if (this.tagName !== "MARK") return new DOMRect(0, 0, 400, 200);
      return new DOMRect(0, this.previousSibling?.textContent ? 640 : 90, 20, 20);
    });
    const tree = (result: SearchResult) => (
      <QueryClientProvider client={queryClient}>
        <SearchCodePreview result={result} revs={REVS} />
      </QueryClientProvider>
    );
    const { rerender } = render(tree(at(0)));
    sizePreview(500);
    await pass(0);
    const code = screen.getByRole("group", { name: "Code" });
    expect(code.scrollTop).toBe(0);
    rerender(tree(at(11)));
    await pass(200);
    expect(preview().querySelector("mark")!.previousSibling!.textContent).toBe("match, and ");
    expect(code.scrollTop).toBe(550);
  });

  it("shows an excerpt of a very long line, uncoloured, around the match or from its start", async () => {
    const far = 500_000;
    const long = `${"a<b;".repeat(far / 4)}needle${"c>d;".repeat(far / 4)}`;
    lineText = (line) => (line === 40 || line === 41 ? long : `line ${line}`);
    renderPreview(
      makeSearchResult({
        path: "a.ts",
        line: 40,
        text: long,
        matchStart: far,
        matchEnd: far + 6,
      }),
    );
    sizePreview(500);
    await pass(0);
    const [matched, after] = [40, 41].map((line) =>
      preview().querySelector(`[data-preview-line="${line}"]`)!,
    );
    expect(matched!.querySelector("mark")!.textContent).toBe("needle");
    expect(matched!.textContent).toMatch(/^40….*a<b;needlec>d;.*…$/);
    expect(after!.textContent).toMatch(/^41a<b;a<b;.*…$/);
    expect(after!.textContent.length).toBeLessThan(1100);
    expect(previewLines()[0]).toBe("28line 28");
  });
});

describe("selecting and opening results", () => {
  const textOf = (line: number): string => `needle ${line}`;
  const resultAt = (line: number): SearchResult =>
    makeSearchResult({
      path: "a.txt",
      line,
      text: textOf(line),
      matchStart: 0,
      matchEnd: 6,
    });
  const paramsOf = (q: string, mode: SearchMode = "diff") => ({
    query: plainQuery(q),
    mode,
    ctx: 3,
    scope: "head",
    include: "",
    exclude: "",
    hideWhitespace: false,
  });
  const seed = (response: SearchResponse, q = "needle", mode: SearchMode = "diff"): void => {
    queryClient.setQueryData(searchKey(fixtureRef, "snap", paramsOf(q, mode)), response);
  };
  const responseOf = (...lines: number[]): SearchResponse =>
    makeSearchResponse(lines.map(resultAt), { revs: REVS });

  const input = (): HTMLInputElement => screen.getByPlaceholderText("Search…");
  const option = (line: number): HTMLElement =>
    screen.getByRole("option", { name: new RegExp(`${textOf(line)}$`) });
  const selectedText = (): (string | null | undefined)[] =>
    screen
      .queryAllByRole("option", { selected: true })
      .map((row) => row.querySelector("[data-search-result-text]")?.textContent);
  const type = (text: string): void => {
    fireEvent.change(input(), { target: { value: text } });
  };
  const arrow = (key: "ArrowDown" | "ArrowUp"): boolean => fireEvent.keyDown(input(), { key });

  const jump = () => vi.spyOn(actions, "jumpToSearchResult").mockImplementation(() => {});

  const tree = (
    <QueryClientProvider client={queryClient}>
      <div data-testid="diff">
        <SearchPanel />
      </div>
    </QueryClientProvider>
  );

  /** The panel with `needle` searched, its preview shown and settled. */
  const openWith = async (response: SearchResponse): Promise<void> => {
    queryClient.setDefaultOptions({ queries: { retry: false } });
    seed(response);
    render(tree);
    act(() => openSearch());
    type("needle");
    await pass(300);
    sizePreview(500);
    await pass(200);
  };

  const defaults = queryClient.getDefaultOptions();
  afterEach(() => queryClient.setDefaultOptions(defaults));

  beforeEach(() => {
    // The seeded search refetches in the background; it answers what is cached.
    vi.stubGlobal(
      "fetch",
      vi.fn((raw: RequestInfo | URL) => {
        const url = new URL(raw instanceof Request ? raw.url : raw, "http://localhost");
        requested.push(url);
        if (!url.pathname.endsWith("/search")) return Promise.resolve(answer(url));
        const mode = url.searchParams.get("mode");
        const cached = queryClient.getQueryData(
          searchKey(
            fixtureRef,
            "snap",
            paramsOf(url.searchParams.get("q") ?? "", mode === "context" ? "context" : "diff"),
          ),
        );
        if (cached === undefined) return new Promise<Response>(() => {});
        return Promise.resolve(new Response(JSON.stringify(cached), { status: 200 }));
      }),
    );
  });

  it("previews on arrow keys and clicks, without opening or scrolling the diff", async () => {
    const opened = jump();
    const intoView = vi.spyOn(Element.prototype, "scrollIntoView");
    await openWith(responseOf(40, 80, 120));
    const diff = screen.getByTestId("diff");
    diff.scrollTop = 70;
    expect(preview().textContent).toContain("a.txt:40");

    arrow("ArrowDown");
    expect(selectedText()).toEqual(["needle 80"]);
    expect(input().getAttribute("aria-activedescendant")).toBe(option(80).id);
    await pass(200);
    expect(preview().textContent).toContain("a.txt:80");

    fireEvent.click(option(120));
    expect(selectedText()).toEqual(["needle 120"]);
    expect(document.activeElement).toBe(input());
    await pass(200);
    expect(preview().textContent).toContain("a.txt:120");

    arrow("ArrowDown");
    expect(selectedText()).toEqual(["needle 120"]);
    expect(opened).not.toHaveBeenCalled();
    expect(intoView).not.toHaveBeenCalled();
    expect(diff.scrollTop).toBe(70);
  });

  it("scrolls only the list to keep the selected row in view", async () => {
    await openWith(responseOf(40, 80));
    const row = option(80);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function boxOf(
      this: Element,
    ) {
      return this === row ? new DOMRect(0, 130, 100, 20) : new DOMRect(0, 0, 100, 100);
    });
    arrow("ArrowDown");
    expect(screen.getByRole("listbox", { name: "Search results" }).scrollTop).toBe(50);
    expect(screen.getByTestId("diff").scrollTop).toBe(0);
  });

  it.each([
    ["the first row of a list scrolled slightly", 40, 10],
    ["a row cut by the list's top edge", 80, 30],
    ["a row cut by the list's bottom edge", 280, 30],
  ])("a double-click on %s lands on it: the list doesn't move", async (_name, line, top) => {
    const opened = jump();
    await openWith(responseOf(...Array.from({ length: 11 }, (_, i) => (i + 1) * 40)));
    const list = layOutResults(100).list();
    arrow("ArrowDown");
    arrow("ArrowDown");
    scrollList(list, top);
    fireEvent.click(option(line), { detail: 1 });
    expect(selectedText()).toEqual([`needle ${line}`]);
    expect(list.scrollTop).toBe(top);
    fireEvent.doubleClick(option(line), { detail: 2 });
    expect(opened.mock.calls[0]![0]).toEqual(resultAt(line));
    // The keyboard still brings its row in view.
    arrow("ArrowDown");
    arrow("ArrowUp");
    const at = (line / 40 - 1) * ROW_PX;
    expect(list.scrollTop).toBeLessThanOrEqual(at);
    expect(list.scrollTop + 100).toBeGreaterThanOrEqual(at + ROW_PX);
  });

  it.each([
    ["Enter", () => fireEvent.keyDown(input(), { key: "Enter" }), false],
    ["⌘Enter", () => fireEvent.keyDown(input(), { key: "Enter", metaKey: true }), true],
    [
      "a double-click",
      () => {
        for (const detail of [1, 2]) fireEvent.click(option(80), { detail });
        fireEvent.doubleClick(option(80), { detail: 2 });
      },
      false,
    ],
    ["⌘-click", () => fireEvent.click(option(80), { metaKey: true, detail: 1 }), true],
    [
      "⌘-double-click",
      () => {
        for (const detail of [1, 2]) fireEvent.click(option(80), { metaKey: true, detail });
        fireEvent.doubleClick(option(80), { metaKey: true, detail: 2 });
      },
      true,
    ],
  ])("%s opens the result once and keeps the panel and its focus", async (_name, open, split) => {
    const opened = jump();
    await openWith(responseOf(40, 80));
    arrow("ArrowDown");
    open();
    expect(opened).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledWith(resultAt(80), { scope: "head", revs: REVS, split });
    expect(selectSearchOpen(useUi.getState())).toBe(true);
    expect(document.activeElement).toBe(input());
  });

  it("a click on a result gives the input the focus, never the row", async () => {
    await openWith(responseOf(40));
    expect(fireEvent.mouseDown(option(40))).toBe(false);
    act(() => input().blur());
    fireEvent.click(option(40));
    expect(document.activeElement).toBe(input());
  });

  it("holding an arrow key reads only the last result's lines", async () => {
    await openWith(responseOf(...Array.from({ length: 11 }, (_, i) => (i + 1) * 40)));
    const before = linesRequests().length;
    for (let i = 0; i < 10; i++) {
      arrow("ArrowDown");
      await pass(30);
    }
    expect(linesRequests()).toHaveLength(before);
    await pass(100);
    expect(linesRequests()).toHaveLength(before + 1);
    expect(lastLines()).toMatchObject({ from: "428", to: "452" });
  });

  it("keeps the selection through a refetch, or takes the nearest by position", async () => {
    await openWith(responseOf(40, 80, 120));
    const refetchTo = (response: SearchResponse): Promise<void> => {
      seed(response);
      return pass(0);
    };
    arrow("ArrowDown");
    await refetchTo(responseOf(40, 80, 120));
    expect(selectedText()).toEqual(["needle 80"]);
    await refetchTo(responseOf(10, 40, 80, 120));
    expect(selectedText()).toEqual(["needle 80"]);
    expect(option(10)).toBeTruthy();
    await refetchTo(responseOf(10, 40, 120));
    expect(selectedText()).toEqual(["needle 120"]);
    await refetchTo(responseOf(10));
    expect(selectedText()).toEqual(["needle 10"]);
  });

  it("starts another query at its first result", async () => {
    await openWith(responseOf(40, 80));
    seed(responseOf(40, 80), "needles");
    arrow("ArrowDown");
    type("needles");
    await pass(300);
    expect(selectedText()).toEqual(["needle 40"]);
  });

  it("keeps the selection in another mode only where the result exists", async () => {
    await openWith(responseOf(40, 80, 120));
    seed(
      makeSearchResponse([{ ...resultAt(7), kind: "context" }, resultAt(80)], { revs: REVS }),
      "needle",
      "context",
    );
    arrow("ArrowDown");
    fireEvent.click(screen.getByRole("radio", { name: "+ Context" }));
    await pass(300);
    expect(selectedText()).toEqual(["needle 80"]);
    fireEvent.click(screen.getByRole("radio", { name: "Changed lines" }));
    await pass(300);
    arrow("ArrowDown");
    expect(selectedText()).toEqual(["needle 120"]);
    fireEvent.click(screen.getByRole("radio", { name: "+ Context" }));
    await pass(300);
    expect(selectedText()).toEqual(["needle 7"]);
  });

  it("starts at the first result when a query typed before closing is searched after it", async () => {
    await openWith(responseOf(40, 80));
    seed(responseOf(40, 80), "needles");
    arrow("ArrowDown");
    type("needles");
    act(() => closeSearch());
    act(() => openSearch());
    await pass(300);
    expect(selectedText()).toEqual(["needle 40"]);
  });

  it("keeps the selection when the panel closes and opens again", async () => {
    await openWith(responseOf(40, 80, 120));
    arrow("ArrowDown");
    act(() => closeSearch());
    act(() => openSearch());
    expect(selectedText()).toEqual(["needle 80"]);
  });

  it("keeps the selection when a commit tab names the parent it already showed", async () => {
    const commit = { repoPath: "octo/lib", oid: "c0ffee", tab: "t1" };
    resetUi({ pr: null, tabs: [], activeCommit: commit, commitTabs: [commit], searchMode: "diff" });
    const scope = { kind: "global" } as const;
    for (const parent of ["first", "p1"]) {
      queryClient.setQueryData(
        repoSearchKey(scope, "octo/lib", "c0ffee", parent, paramsOf("needle")),
        responseOf(40, 80),
      );
    }
    render(tree);
    act(() => {
      openSearch();
      updateSearch({
        query: "needle",
        selected: codeResultId(resultAt(80)),
        selectedFor: "needle",
      });
    });
    await pass(300);
    expect(selectedText()).toEqual(["needle 80"]);
    act(() =>
      useUi.setState((state) => ({
        activeCommit: { ...commit, parent: "p1" },
        searches: Object.fromEntries(
          Object.entries(state.searches).map(([key, tab]) => [
            key,
            { ...tab, target: "c0ffee^p1" },
          ]),
        ),
      })),
    );
    await pass(300);
    expect(selectedText()).toEqual(["needle 80"]);
    expect(selectSearch(useUi.getState())?.selected).toBe(codeResultId(resultAt(80)));
  });

  it.each([
    ["while typing settles", () => type("another"), 0],
    ["while the next search loads", () => type("another"), 300],
    [
      "after a failed refresh",
      () => {
        vi.stubGlobal(
          "fetch",
          vi.fn(() => Promise.reject(new Error("offline"))),
        );
        void queryClient.invalidateQueries({ queryKey: searchPrefix(fixtureRef) });
      },
      30_000,
    ],
  ])("%s, old rows take no focus, no selection and no tooltip", async (_name, make, wait) => {
    const opened = jump();
    await openWith(responseOf(40, 80));
    act(() => input().focus());
    act(make);
    await pass(wait);
    const list = screen.getByRole("listbox", { name: "Search results" });
    const row = option(80);
    expect(
      list.querySelectorAll('[tabindex="0"], :not([tabindex="-1"]):is(button, a)'),
    ).toHaveLength(0);
    expect(row.parentElement?.getAttribute("role")).toBe("group");
    expect(row.getAttribute("aria-disabled")).toBe("true");

    // A prevented press is what keeps the browser from moving the focus.
    expect(fireEvent.mouseDown(row)).toBe(false);
    fireEvent.click(row, { detail: 1 });
    fireEvent.click(row, { metaKey: true, detail: 1 });
    fireEvent.doubleClick(row, { detail: 2 });
    expect(selectedText()).toEqual(["needle 40"]);
    expect(opened).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input());

    fireEvent.mouseEnter(row);
    fireEvent.mouseEnter(row.parentElement!);
    await pass(1000);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("opens and selects nothing among an earlier query's results", async () => {
    const opened = jump();
    await openWith(responseOf(40, 80));
    const tryAll = (): void => {
      fireEvent.keyDown(input(), { key: "Enter" });
      fireEvent.keyDown(input(), { key: "Enter", metaKey: true });
      arrow("ArrowDown");
      fireEvent.doubleClick(option(80));
    };
    type("another");
    tryAll();
    await pass(300);
    expect(screen.getByText("Searching…")).toBeTruthy();
    tryAll();
    expect(opened).not.toHaveBeenCalled();
    expect(selectedText()).toEqual(["needle 40"]);
  });
});
