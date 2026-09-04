import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { RecentPr, SearchPrsPayload } from "@purr/api-types";

import { resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { PrSelector } from "./PrSelector.tsx";

const recents: RecentPr[] = [
  {
    owner: "faux-org",
    repo: "purr",
    number: 42,
    title: "Theme switcher",
    branch: "theme-switch",
    updatedAt: new Date().toISOString(),
    source: "open",
  },
  { owner: "other", repo: "tools", number: 5, title: "Fix flaky tests", source: "session" },
];

const renderSelector = (
  variant: "inline" | "dialog" = "inline",
  searchPayloads: Record<string, SearchPrsPayload> = {},
  currentRepo: string | null = "faux-org/demo",
  recentPrs: RecentPr[] = recents,
): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["recent-prs"], { prs: recentPrs });
  client.setQueryData(["boot"], { initialPr: null, currentRepo });
  for (const [query, payload] of Object.entries(searchPayloads)) {
    client.setQueryData(["pr-search", query], payload);
  }
  render(
    <QueryClientProvider client={client}>
      <PrSelector variant={variant} />
    </QueryClientProvider>,
  );
};

const input = (): HTMLInputElement => screen.getByRole("combobox");

const type = (text: string): void => {
  fireEvent.change(input(), { target: { value: text } });
};

const settle = (): void => {
  act(() => {
    vi.advanceTimersByTime(300);
  });
};

describe("PrSelector", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("lists recents on an empty query and opens one on click", () => {
    renderSelector();
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]?.textContent).toContain("faux-org/demo");
    expect(options[0]?.textContent).toContain("#42");
    expect(options[0]?.textContent).toContain("theme-switch");
    expect(options[1]?.textContent).toContain("saved session");
    // #3: a saved session's row must show its title too, not just the chip —
    // this was the actual bug (the server never sent one for a session-
    // sourced recent; see `sessions.test.ts`'s `mergeRecentPrs` coverage).
    expect(options[1]?.textContent).toContain("Fix flaky tests");
    fireEvent.mouseDown(options[1]!);
    expect(useUi.getState().pr).toEqual({ owner: "other", repo: "tools", number: 5 });
  });

  it("renders a titleless saved session honestly — repo and number, no fabricated title", () => {
    renderSelector("inline", {}, "faux-org/demo", [
      { owner: "other", repo: "tools", number: 9, source: "session" },
    ]);
    const [option] = screen.getAllByRole("option");
    expect(option?.textContent).toContain("other/tools");
    expect(option?.textContent).toContain("#9");
    expect(option?.textContent).toContain("saved session");
  });

  it("fuzzy-filters instantly as the user types", () => {
    renderSelector();
    type("theme");
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain("#42");
  });

  it("navigates with arrows and opens the active option on Enter", () => {
    renderSelector();
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toContain("-1");
    fireEvent.keyDown(input(), { key: "ArrowDown" }); // wraps back to the first
    expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input(), { key: "ArrowUp" }); // wraps to the last
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useUi.getState().pr).toEqual({ owner: "other", repo: "tools", number: 5 });
  });

  describe("with fake timers past the debounce", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("merges debounced server results after the local recents", () => {
      renderSelector("inline", {
        purr: {
          prs: [
            {
              owner: "faux-org",
              repo: "purr",
              number: 42,
              title: "Theme switcher",
              source: "open",
            },
            {
              owner: "cli",
              repo: "purrfect",
              number: 9,
              title: "New purr thing",
              source: "search",
            },
          ],
        },
      });
      type("purr");
      settle();
      const options = screen.getAllByRole("option");
      expect(options.length).toBe(2); // #42 deduped between recents and search
      expect(options.map((option) => option.textContent).join(" ")).toContain("purrfect");
    });

    it("shows a degraded-search warning without dropping local results", () => {
      renderSelector("inline", {
        theme: { prs: [], remoteError: "gh exploded" },
      });
      type("theme");
      settle();
      expect(screen.getByRole("alert").textContent).toContain("gh exploded");
      expect(screen.getAllByRole("option")).toHaveLength(1); // local fuzzy match survives
    });

    it("drops stale remote results and warnings the moment the query clears", () => {
      renderSelector("inline", {
        zebra: {
          prs: [{ owner: "zoo", repo: "zebra", number: 3, title: "Zebra", source: "search" }],
          remoteError: "gh exploded",
        },
      });
      type("zebra");
      settle();
      expect(screen.getByRole("alert")).toBeDefined();
      type(""); // asserted before the debounce settles — recents-only instantly
      expect(screen.queryByRole("alert")).toBeNull();
      const options = screen.getAllByRole("option");
      expect(options).toHaveLength(2); // just the recents, no zoo/zebra
      expect(options.map((option) => option.textContent).join(" ")).not.toContain("zebra");
    });
  });

  it("opens free text through POST /api/pr/open and surfaces its failure", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ error: "cannot parse PR reference: nonsense" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      renderSelector();
      type("nonsense-query-zzz");
      expect(screen.queryAllByRole("option")).toHaveLength(0);
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(fetchMock).toHaveBeenCalledWith("/api/pr/open", expect.anything());
      expect((await screen.findByRole("alert")).textContent).toContain("cannot parse");
      expect(useUi.getState().pr).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders an immediate Open row for a pasted PR URL — no search round-trip", () => {
    renderSelector();
    type("https://github.com/faux-org/demo/pull/48");
    const options = screen.getAllByRole("option");
    expect(options[0]?.textContent).toContain("Open faux-org/demo#48");
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    // The list never says "no matches" for a parseable ref.
    expect(screen.queryByText(/No matches/)).toBeNull();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useUi.getState().pr).toEqual({ owner: "faux-org", repo: "demo", number: 48 });
    expect(useUi.getState().selectorOpen).toBe(false);
  });

  it("renders the immediate row for owner/repo#N and dedupes a matching result", () => {
    renderSelector();
    type("faux-org/demo#42"); // #42 is also in recents
    const options = screen.getAllByRole("option");
    const texts = options.map((option) => option.textContent ?? "");
    expect(texts[0]).toContain("Open faux-org/demo#42");
    // The recents duplicate of the same PR is dropped, not listed twice.
    expect(texts.filter((text) => text.includes("42"))).toHaveLength(1);
  });

  it("scopes a bare number to the boot repo, deduped against its recents row", () => {
    renderSelector();
    type("#42"); // the same PR is in recents
    const options = screen.getAllByRole("option");
    expect(options[0]?.textContent).toContain("Open faux-org/demo#42");
    // One row, one tab — never the pasted row PLUS its recents duplicate.
    expect(options.filter((option) => option.textContent?.includes("42"))).toHaveLength(1);
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useUi.getState().pr).toEqual({ owner: "faux-org", repo: "demo", number: 42 });
  });

  it("renders no bare-number row when the server has no current repo to scope it to", () => {
    renderSelector("inline", {}, null);
    type("#77"); // matches nothing in recents either
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  describe("hard recency tiers", () => {
    const tab = { owner: "faux-org", repo: "demo", number: 99 };

    it("open tabs rank above recents, which rank above remote hits", () => {
      resetUi({ pr: null, booted: false, tabs: [tab] });
      renderSelector("inline", {
        purr: {
          prs: [
            // A remote hit with the strongest possible match on the query.
            { owner: "cli", repo: "purr", number: 7, title: "purr", source: "search" },
          ],
        },
      });
      vi.useFakeTimers();
      try {
        type("purr");
        settle();
        const texts = screen.getAllByRole("option").map((option) => option.textContent ?? "");
        expect(texts[0]).toContain("#99"); // tier 1: the open tab
        expect(texts[1]).toContain("#42"); // tier 2: the recents hit
        expect(texts.at(-1)).toContain("#7"); // tier 3: the remote hit, below
      } finally {
        vi.useRealTimers();
      }
    });

    it("streamed-in remote results append below without moving a non-zero selection", () => {
      vi.useFakeTimers();
      try {
        renderSelector("inline", {
          t: {
            prs: [
              // Strongest possible remote match — must still land BELOW.
              { owner: "cli", repo: "t", number: 9, title: "t", source: "search" },
            ],
          },
        });
        type("t"); // matches BOTH local recents: tools#5 (repo) and purr#42 (title)
        const local = screen.getAllByRole("option");
        expect(local).toHaveLength(2);
        // Arrow onto the SECOND local row — a non-zero index, so an
        // index-clamping regression can't hide at 0.
        fireEvent.keyDown(input(), { key: "ArrowDown" });
        const selectedText = local.find(
          (option) => option.getAttribute("aria-selected") === "true",
        )?.textContent;
        expect(selectedText).toContain("#42");
        settle(); // the remote tier streams in
        const options = screen.getAllByRole("option");
        expect(options).toHaveLength(3);
        const after = options.find((option) => option.getAttribute("aria-selected") === "true");
        expect(after?.textContent).toBe(selectedText);
        expect(options.at(-1)?.textContent).toContain("#9"); // remote appended below
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the selection on its PR when a search-data backfill reorders its own tier", () => {
      // The mutation-killer for index-based selection: the selected row's
      // score CHANGES when the debounced search backfills the title its
      // recents entry lacked, so it moves WITHIN the recents tier. A keyed
      // selection follows the PR; a preserved index would land on another.
      const locals: RecentPr[] = [
        { owner: "o", repo: "alpha", number: 1, title: "Theme alpha", source: "open" },
        { owner: "o", repo: "beta", number: 2, branch: "theme-b", source: "session" },
      ];
      vi.useFakeTimers();
      try {
        renderSelector(
          "inline",
          {
            theme: {
              prs: [
                // Backfills beta#2's missing title with an EXACT match…
                { owner: "o", repo: "beta", number: 2, title: "theme", source: "search" },
                // …and streams a remote hit in below both tiers.
                { owner: "x", repo: "y", number: 9, title: "theme stuff", source: "search" },
              ],
            },
          },
          "faux-org/demo",
          locals,
        );
        type("theme");
        // Pre-debounce order: alpha#1 (title prefix) above beta#2 (branch).
        const before = screen.getAllByRole("option").map((option) => option.textContent ?? "");
        expect(before[0]).toContain("#1");
        expect(before[1]).toContain("#2");
        fireEvent.keyDown(input(), { key: "ArrowDown" }); // select beta#2 at index 1
        settle();
        const options = screen.getAllByRole("option");
        const texts = options.map((option) => option.textContent ?? "");
        // The backfilled exact title lifts beta#2 above alpha#1 within the tier.
        expect(texts[0]).toContain("#2");
        expect(texts[1]).toContain("#1");
        expect(texts.at(-1)).toContain("#9");
        // The selection FOLLOWED beta#2 to its new position.
        const selected = options.find((option) => option.getAttribute("aria-selected") === "true");
        expect(selected?.textContent).toContain("#2");
      } finally {
        vi.useRealTimers();
      }
    });

    it("refetches recents whenever the selector (re)appears — a just-closed PR joins the tier", async () => {
      // The server recomputes MRU per request, but ["recent-prs"] has
      // staleTime Infinity: without an explicit invalidation, a PR opened
      // and closed after page load would appear in NO tier until a reload.
      // The cache holds the stale list; the "server" now also knows #7.
      vi.useRealTimers();
      const fresh = [
        ...recents,
        { owner: "other", repo: "tools", number: 7, title: "Just closed", source: "session" },
      ];
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ prs: fresh }),
      });
      vi.stubGlobal("fetch", fetchMock);
      try {
        renderSelector();
        expect(await screen.findByText(/Just closed/)).toBeDefined();
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/prs/recent"))).toBe(
          true,
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it("renders the dialog variant with a backdrop that closes it", () => {
    resetUi({ pr: null, booted: false, selectorOpen: true });
    renderSelector("dialog");
    fireEvent.click(screen.getByLabelText("Close the PR selector"));
    expect(useUi.getState().selectorOpen).toBe(false);
  });

  it("consumes a selector-open request as focus when inline", () => {
    renderSelector();
    input().blur();
    act(() => useUi.setState({ selectorOpen: true }));
    expect(document.activeElement).toBe(input());
    expect(useUi.getState().selectorOpen).toBe(false);
  });
});
