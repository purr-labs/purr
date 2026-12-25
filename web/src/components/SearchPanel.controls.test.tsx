// The search panel's options (match case, whole word, regex) and its files to include and exclude.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { SearchResult } from "@purr/api-types";
import { MAX_QUERY_LENGTH } from "@purr/search-query";

import { queryClient } from "../queryClient.ts";
import { sessionKey } from "../queries.ts";
import {
  fixtureRef,
  makeFile,
  makeSearchResponse,
  makeSearchResult,
  makeSession,
  resetUi,
  testRef,
} from "../test/fixtures.tsx";
import {
  openFindUses,
  openSearch,
  openSearchSheet,
  openTab,
  setSearchToggles,
  useUi,
} from "../store.ts";
import { selectSearch, selectSearchOpen } from "../lib/searchTabs.ts";
import { readGlobal } from "../lib/uiState.ts";
import { SearchPanel } from "./SearchPanel.tsx";

/** Every search requested, by its own parameters. */
let asked: Record<string, string>[] = [];
/** Answers a search; a status other than 200 answers its error. */
let answer: (params: URLSearchParams) => SearchResult[] | { status: number; error: string };

const hit = (line: number, path = "a.ts"): SearchResult =>
  makeSearchResult({ path, line, text: `widget ${line}`, matchStart: 0, matchEnd: 6 });

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  answer = () => [hit(1), hit(2)];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const { pathname, searchParams } = new URL(url, "http://localhost");
      if (!pathname.endsWith("/search")) return new Promise<Response>(() => {});
      const { mode: _mode, snapshot: _snapshot, ...own } = Object.fromEntries(searchParams);
      asked.push(own);
      const reply = answer(searchParams);
      return Promise.resolve(
        Array.isArray(reply)
          ? new Response(JSON.stringify(makeSearchResponse(reply)))
          : new Response(JSON.stringify({ error: reply.error }), { status: reply.status }),
      );
    }),
  );
  resetUi({ scope: "head", path: null, booted: true, searchMode: "diff" });
  for (const ref of [fixtureRef, testRef(42)]) {
    queryClient.setQueryData(
      sessionKey(ref),
      makeSession({ headFiles: [makeFile("a.ts")], snapshotId: "snap" }),
    );
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  queryClient.clear();
});

const renderPanel = (): void => {
  render(
    <QueryClientProvider client={queryClient}>
      <SearchPanel />
    </QueryClientProvider>,
  );
};

const pass = (ms: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
/** Passes `ms`. The request it leads to starts as that `act` ends, so its answer needs another. */
const wait = async (ms: number): Promise<void> => {
  await pass(ms);
  await pass(0);
};
const settle = (): Promise<void> => wait(300);

const input = (): HTMLInputElement => screen.getByPlaceholderText("Search…");
const type = (field: HTMLInputElement, value: string): void => {
  fireEvent.change(field, { target: { value } });
};
const toggle = (name: string): HTMLElement => screen.getByRole("button", { name });
const TOGGLES = ["Match case", "Whole word", "Regular expression"];
const pressed = (): boolean[] =>
  TOGGLES.map((name) => toggle(name).getAttribute("aria-pressed") === "true");
const field = (name: "include" | "exclude"): HTMLInputElement | null =>
  screen.queryByRole<HTMLInputElement>("textbox", { name: `Files to ${name}` });
const filesButton = (): HTMLElement => screen.getByRole("button", { name: "Files…" });
const option = (line: number): HTMLElement =>
  screen.getByRole("option", { name: new RegExp(`widget ${line}$`) });
const selectedLines = (): (string | null)[] =>
  screen
    .queryAllByRole("option", { selected: true })
    .map((row) => row.querySelector("[data-search-result-text]")!.textContent);
const viewPath = (): string | null => useUi.getState().path;

const searchFor = async (text: string): Promise<void> => {
  type(input(), text);
  await settle();
};

const ALL_ON = { matchCase: true, wholeWord: true, regex: true };

describe("the query's options", () => {
  beforeEach(() => openSearch());

  it("the syntax help says slashes make a regex only while the regex button is off", async () => {
    renderPanel();
    fireEvent.focus(screen.getByRole("button", { name: "Search syntax help" }));
    await wait(1000);
    expect(screen.getByRole("tooltip").textContent).toContain(
      "With the regex button off, /regex/ is",
    );
  });

  it("each toggle shows its state, changes the request at once, and is remembered", async () => {
    renderPanel();
    await searchFor("widget");
    expect(asked).toEqual([{ q: "widget" }]);
    expect(pressed()).toEqual([false, false, false]);

    fireEvent.click(toggle("Match case"));
    await wait(0);
    expect(asked.at(-1)).toEqual({ q: "widget", case: "1" });
    fireEvent.click(toggle("Whole word"));
    await wait(0);
    expect(asked.at(-1)).toEqual({ q: "widget", case: "1", word: "1" });
    fireEvent.click(toggle("Regular expression"));
    await wait(0);
    expect(asked.at(-1)).toEqual({ q: "widget", case: "1", word: "1", regex: "1" });
    expect(pressed()).toEqual([true, true, true]);
    expect(readGlobal().searchToggles).toEqual(ALL_ON);

    fireEvent.click(toggle("Match case"));
    expect(readGlobal().searchToggles).toEqual({ ...ALL_ON, matchCase: false });
  });

  it("reads the whole text as the regex when that toggle is on, and says when it is invalid", async () => {
    renderPanel();
    await searchFor("(widget");
    expect(asked).toHaveLength(1);
    fireEvent.click(toggle("Regular expression"));
    await settle();
    expect(screen.getByText(/^Invalid regex: /)).toBeTruthy();
    expect(asked).toHaveLength(1);
  });

  it.each(["Changed lines", "+ Context", "Whole tree", "Discussion"])(
    "says that a text is too long to search, and keeps all of it (%s)",
    async (mode) => {
      renderPanel();
      fireEvent.click(screen.getByRole("radio", { name: mode }));
      const long = "x".repeat(MAX_QUERY_LENGTH + 1);
      await searchFor(long);
      const reason = `Search takes at most ${MAX_QUERY_LENGTH} characters.`;
      expect(screen.getByText(reason)).toBeTruthy();
      expect(input().value).toBe(long);
      expect(asked).toEqual([]);
      act(() => openFindUses(long));
      await settle();
      expect(screen.getByText(reason)).toBeTruthy();
      expect(asked).toEqual([]);
      await searchFor("x".repeat(MAX_QUERY_LENGTH));
      expect(screen.queryByText(reason)).toBeNull();
    },
  );

  it("are reached by Tab, and a mouse press on one leaves the focus in the input", () => {
    renderPanel();
    act(() => input().focus());
    for (const name of TOGGLES) {
      expect(toggle(name).tabIndex).toBe(0);
      expect(fireEvent.mouseDown(toggle(name))).toBe(false);
    }
  });

  it("changed from another tab, search again on return and keep the selection while its row is there", async () => {
    renderPanel();
    await searchFor("widget");
    fireEvent.click(option(2));
    expect(selectedLines()).toEqual(["widget 2"]);

    act(() => {
      openTab(testRef(42));
      openSearch();
    });
    fireEvent.click(toggle("Match case"));
    answer = () => [hit(2), hit(3)];
    act(() => openTab(fixtureRef));
    await settle();
    expect(pressed()).toEqual([true, false, false]);
    expect(asked.at(-1)).toEqual({ q: "widget", case: "1" });
    expect(selectedLines()).toEqual(["widget 2"]);

    answer = () => [hit(3), hit(4)];
    fireEvent.click(toggle("Whole word"));
    await settle();
    expect(selectedLines()).toEqual(["widget 3"]);
  });
});

describe("the files to include and exclude", () => {
  it("Files… shows both fields and hides them again; the first takes the focus", () => {
    openSearch();
    renderPanel();
    expect(field("include")).toBeNull();
    expect(filesButton().getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(filesButton());
    expect(filesButton().getAttribute("aria-expanded")).toBe("true");
    expect(field("exclude")).toBeTruthy();
    expect(document.activeElement).toBe(field("include"));
    fireEvent.click(filesButton());
    expect(field("include")).toBeNull();
    expect(field("exclude")).toBeNull();
  });

  it("show whenever either has text, which Files… doesn't hide", () => {
    openSearch({ query: "", include: "src/", mode: "diff" });
    renderPanel();
    expect(field("include")!.value).toBe("src/");
    fireEvent.click(filesButton());
    expect(document.activeElement).toBe(field("include"));
    type(field("exclude")!, "dist");
    type(field("include")!, "");
    fireEvent.click(filesButton());
    expect(field("exclude")!.value).toBe("dist");
  });

  it("stay while the reader empties one", () => {
    openSearch({ query: "", include: "src/", mode: "diff" });
    renderPanel();
    type(field("include")!, "");
    expect(field("include")).toBeTruthy();
  });

  it("filter the search, once typing pauses, and All files clears Include at once", async () => {
    openSearch();
    renderPanel();
    await searchFor("widget");
    fireEvent.click(filesButton());
    type(field("include")!, "src/");
    type(field("exclude")!, "*.md");
    await wait(299);
    expect(asked).toHaveLength(1);
    await wait(1);
    expect(asked.at(-1)).toEqual({ q: "widget", include: "src/", exclude: "*.md" });

    fireEvent.click(screen.getByRole("button", { name: "All files" }));
    await wait(0);
    expect(field("include")!.value).toBe("");
    expect(asked.at(-1)).toEqual({ q: "widget", exclude: "*.md" });
    expect(screen.queryByRole("button", { name: "All files" })).toBeNull();
    expect(document.activeElement).toBe(input());
  });

  it("start at the file the view shows, as the pattern that means only it", async () => {
    resetUi({ scope: "head", path: "app/[slug]/page.tsx", searchMode: "diff" });
    openSearch();
    renderPanel();
    expect(field("include")!.value).toBe(String.raw`./app/\[slug\]/page.tsx`);
    await searchFor("widget");
    expect(asked).toEqual([{ q: "widget", include: String.raw`./app/\[slug\]/page.tsx` }]);
  });

  it("take no more than the server does", () => {
    openSearch({ query: "", include: "src/", mode: "diff" });
    renderPanel();
    expect(field("include")!.maxLength).toBe(1000);
    expect(field("exclude")!.maxLength).toBe(1000);
  });

  it.each(["include", "exclude"] as const)(
    "a malformed %s says why and sends nothing",
    async (name) => {
      openSearch();
      renderPanel();
      await searchFor("widget");
      fireEvent.click(filesButton());
      type(field(name)!, "{a,b");
      await settle();
      expect(screen.getByText("Invalid pattern {a,b: { is never closed")).toBeTruthy();
      expect(field(name)!.getAttribute("aria-invalid")).toBe("true");
      const reason = screen.getByRole("status");
      expect(reason.textContent).toBe("Invalid pattern {a,b: { is never closed");
      expect(field(name)!.getAttribute("aria-describedby")).toBe(reason.id);
      const other = field(name === "include" ? "exclude" : "include")!;
      expect(other.getAttribute("aria-invalid")).toBe("false");
      expect(other.hasAttribute("aria-describedby")).toBe(false);
      expect(field(name)!.parentElement!.querySelector("svg")).toBeTruthy();
      expect(other.parentElement!.querySelector("svg")).toBeNull();
      expect(screen.queryAllByRole("option")).toEqual([]);
      expect(asked).toHaveLength(1);
    },
  );

  it("a malformed one isn't marked while the reason shown is the query's", async () => {
    openSearch();
    renderPanel();
    fireEvent.click(filesButton());
    type(field("include")!, "{a,b");
    await searchFor("/(widget/");
    expect(screen.getByRole("status").textContent).toMatch(/^Invalid regex: /);
    expect(field("include")!.getAttribute("aria-invalid")).toBe("false");
    expect(field("include")!.hasAttribute("aria-describedby")).toBe(false);

    await searchFor("widget");
    expect(screen.getByRole("status").textContent).toBe("Invalid pattern {a,b: { is never closed");
    expect(field("include")!.getAttribute("aria-invalid")).toBe("true");
    expect(asked).toEqual([]);
  });

  it("a malformed one says why before anything is searched for, in a region already there", async () => {
    openSearch();
    renderPanel();
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");
    fireEvent.click(filesButton());
    type(field("include")!, "{a,b");
    await settle();
    expect(screen.getByRole("status")).toBe(region);
    expect(region.textContent).toBe("Invalid pattern {a,b: { is never closed");
    expect(screen.queryByText("Type to search.")).toBeNull();

    type(field("include")!, "{a,b}");
    await settle();
    expect(region.textContent).toBe("");
    expect(screen.getByText("Type to search.")).toBeTruthy();
    expect(asked).toEqual([]);
  });

  it("shows the server's reason for refusing them", async () => {
    answer = (params) =>
      params.has("include")
        ? { status: 400, error: "too many file patterns: at most 500" }
        : [hit(1)];
    openSearch({ query: "widget", include: "{a,b}".repeat(10), mode: "diff" });
    renderPanel();
    await settle();
    expect(screen.getByText("Too many file patterns: at most 500")).toBeTruthy();
    expect(screen.queryByText("Search failed")).toBeNull();
    // It doesn't say which field it means.
    for (const name of ["include", "exclude"] as const) {
      expect(field(name)!.getAttribute("aria-invalid")).toBe("false");
    }
  });

  it("Enter in one searches now, and opens nothing", async () => {
    openSearch();
    renderPanel();
    await searchFor("widget");
    fireEvent.click(filesButton());
    type(field("include")!, "src/");
    fireEvent.keyDown(field("include")!, { key: "Enter" });
    expect(viewPath()).toBeNull();
    await wait(0);
    expect(asked.at(-1)).toEqual({ q: "widget", include: "src/" });
    expect(document.activeElement).toBe(field("include"));
    // Nor once its results are in: the reader is in the filter, not the results.
    fireEvent.keyDown(field("include")!, { key: "Enter" });
    expect(viewPath()).toBeNull();
    expect(fireEvent.keyDown(field("include")!, { key: "ArrowDown" })).toBe(true);
    expect(selectedLines()).toEqual(["widget 1"]);
  });

  it("the empty state's Search all files clears both", async () => {
    answer = () => [];
    openSearch();
    renderPanel();
    fireEvent.click(filesButton());
    type(field("exclude")!, "dist");
    await searchFor("widget");
    const widen = screen.getByRole("button", { name: "Search all files" });
    act(() => widen.focus());
    fireEvent.click(widen);
    await wait(0);
    expect(document.activeElement).toBe(input());
    expect(asked.at(-1)).toEqual({ q: "widget" });
  });

  it("the empty state's Search all changes keeps the focus in the panel too", async () => {
    answer = () => [];
    resetUi({ scope: "c1", path: null, booted: true, searchMode: "diff" });
    openSearch();
    renderPanel();
    await searchFor("widget");
    const widen = screen.getByRole("button", { name: "Search all changes" });
    act(() => widen.focus());
    fireEvent.click(widen);
    await wait(0);
    expect(document.activeElement).toBe(input());
  });
});

describe("results of an earlier search", () => {
  it.each<[string, () => void]>([
    ["a toggle", () => fireEvent.click(toggle("Match case"))],
    ["Include", () => type(field("include")!, "src/")],
    ["Exclude", () => type(field("exclude")!, "src/")],
  ])(
    "can't be selected or opened after %s changes, and the input keeps the focus",
    async (_name, change) => {
      openSearch();
      renderPanel();
      await searchFor("widget");
      fireEvent.click(filesButton());
      const unanswered = vi.fn(() => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", unanswered);
      change();
      for (const ms of [0, 300]) {
        await wait(ms);
        expect(option(2).getAttribute("aria-disabled")).toBe("true");
        fireEvent.click(option(2));
        expect(document.activeElement).toBe(input());
        fireEvent.doubleClick(option(2));
        fireEvent.keyDown(input(), { key: "ArrowDown" });
        fireEvent.keyDown(input(), { key: "Enter" });
        fireEvent.keyDown(field("include")!, { key: "Enter", metaKey: true });
        expect(selectedLines()).toEqual(["widget 1"]);
        expect(viewPath()).toBeNull();
      }
      expect(unanswered).toHaveBeenCalled();
      expect(selectSearchOpen(useUi.getState())).toBe(true);
    },
  );
});

describe("a filled-in search", () => {
  it("Find uses runs with every option off and no filters, until a new query", async () => {
    act(() => setSearchToggles(ALL_ON));
    openSearch({ query: "", include: "src/", mode: "diff" });
    renderPanel();
    type(field("exclude")!, "dist");
    act(() => openFindUses("widget"));
    await settle();
    expect(pressed()).toEqual([false, false, false]);
    expect(selectSearch(useUi.getState())).toMatchObject({ include: "", exclude: "" });
    expect(asked).toEqual([{ q: String.raw`/\bwidget\b/` }]);
    expect(option(1)).toBeTruthy();
    expect(readGlobal().searchToggles).toEqual(ALL_ON);

    await searchFor("other");
    expect(pressed()).toEqual([true, true, true]);
    expect(asked.at(-1)).toEqual({ q: "other", case: "1", word: "1", regex: "1" });
  });

  it("keeps its mode while its query is edited, until the reader picks another", async () => {
    useUi.setState({ searchMode: "discussion" });
    renderPanel();
    act(() => openFindUses("widget"));
    await settle();
    const mode = (name: string): string | null =>
      screen.getByRole("radio", { name }).getAttribute("aria-pressed");
    await searchFor(String.raw`/\bwidgets\b/`);
    expect(mode("Whole tree")).toBe("true");
    expect(asked.at(-1)).toEqual({ q: String.raw`/\bwidgets\b/` });
    fireEvent.click(screen.getByRole("radio", { name: "Discussion" }));
    expect(mode("Discussion")).toBe("true");
  });

  it("a toggle pressed on it starts from what it shows, and is remembered", () => {
    act(() => setSearchToggles(ALL_ON));
    renderPanel();
    act(() => openFindUses("widget"));
    fireEvent.click(toggle("Match case"));
    expect(pressed()).toEqual([true, false, false]);
    expect(readGlobal().searchToggles).toEqual({ ...ALL_ON, wholeWord: false, regex: false });
  });

  it("Search whole file… fills Include and clears Exclude", () => {
    openSearch();
    renderPanel();
    fireEvent.click(filesButton());
    type(field("exclude")!, "dist");
    act(() => openSearchSheet({ query: "needle", path: "app/[slug]/page.tsx" }));
    expect(field("include")!.value).toBe(String.raw`./app/\[slug\]/page.tsx`);
    expect(field("exclude")!.value).toBe("");
    expect(document.activeElement).toBe(input());
  });
});
