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
): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["recent-prs"], { prs: recents });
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
    fireEvent.mouseDown(options[1]!);
    expect(useUi.getState().pr).toEqual({ owner: "other", repo: "tools", number: 5 });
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
