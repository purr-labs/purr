// `PrBrowser` — the PR dashboard's table (design §3, feedback #18).
//
// A real QueryClient against a stubbed global `fetch`: the mock reads
// `filter=` off the request URL to answer the RIGHT canned payload, so a
// filter click's refetch and a refinement toggle's NON-refetch are both
// observable as fetch-call counts, not just rendered text.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { BrowsePayload, BrowsePrRow } from "@purr/api-types";

import { resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { PrBrowser } from "./PrBrowser.tsx";

const row = (overrides: Partial<BrowsePrRow> = {}): BrowsePrRow => ({
  owner: "octo",
  repo: "purr",
  number: 1,
  source: "search",
  title: "Fix the bug",
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-30T00:00:00Z",
  isDraft: false,
  headRefName: "fix-bug",
  reviewDecision: null,
  checks: null,
  mergeable: "UNKNOWN",
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
  ...overrides,
});

const okPayload = (rows: BrowsePrRow[], total = rows.length): BrowsePayload => ({
  rows,
  total,
  viewer: "octo",
  remote: { status: "ok" },
});

/**
 * Stubs `fetch` for `/api/prs/browse` (the only path this component's own
 * hooks ever call once `boot`/`recent-prs` are pre-seeded): `answerFor` maps
 * the request URL's `filter=` value to a payload. Returns `calls` — every
 * `/api/prs/browse` URL requested, in order — rather than a bare spy, so a
 * test's "does this refetch" question is answered by BROWSE traffic
 * specifically: an incidental call to another path (a debounced `uiState`
 * flush left over from a `persistGlobal` this same click triggers, say)
 * must not read as a second browse fetch.
 */
const stubBrowseFetch = (answerFor: (filter: string) => BrowsePayload): { calls: string[] } => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string) => {
      const url = new URL(path, "http://localhost");
      if (url.pathname !== "/api/prs/browse") {
        // Anything else (a `uiState` PUT, say) is answered harmlessly rather
        // than rejected: this component's own click handlers legitimately
        // persist prefs alongside refetching, and that write is not what
        // these tests are about.
        return Promise.resolve(new Response("{}"));
      }
      calls.push(path);
      const filter = url.searchParams.get("filter") ?? "involves";
      return Promise.resolve(new Response(JSON.stringify(answerFor(filter))));
    }),
  );
  return { calls };
};

const renderBrowser = (
  viewer: string | null = "octo",
): { client: QueryClient; container: HTMLElement } => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["boot"], { initialPr: null, currentRepo: null, viewer });
  client.setQueryData(["recent-prs"], { prs: [] });
  const { container } = render(
    <QueryClientProvider client={client}>
      <PrBrowser />
    </QueryClientProvider>,
  );
  return { client, container };
};

describe("PrBrowser", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [] }));
  afterEach(() => vi.unstubAllGlobals());

  it("filter click refetches with the right key (a different URL, a new call)", async () => {
    const { calls } = stubBrowseFetch((filter) =>
      filter === "author"
        ? okPayload([row({ number: 2, title: "My own PR" })])
        : okPayload([row()]),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(calls).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Created" }));
    await waitFor(() => expect(screen.getByText("My own PR")).toBeDefined());
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1]!, "http://localhost").searchParams.get("filter")).toBe("author");
  });

  it("a refinement toggle never refetches — it's a local predicate only", async () => {
    const { calls } = stubBrowseFetch(() => okPayload([row({ isDraft: true })]));
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(calls).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Draft" }));
    // The refinement narrows to the (still-draft) row, or hides it — either
    // way, no SECOND network call: refinements are pure local predicates.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(1);
  });

  it("Enter opens the active row non-blocking (activates the tab)", async () => {
    stubBrowseFetch(() => okPayload([row()]));
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const browser = container.querySelector(".pr-browser");
    expect(browser).not.toBeNull();
    fireEvent.keyDown(browser!, { key: "Enter" });
    expect(useUi.getState().pr).toEqual({ owner: "octo", repo: "purr", number: 1 });
  });

  it("⌘-click opens in the background and keeps the landing", async () => {
    stubBrowseFetch(() => okPayload([row()]));
    renderBrowser();
    const title = await screen.findByText("Fix the bug");
    const tr = title.closest("tr");
    expect(tr).not.toBeNull();

    fireEvent.click(tr!, { metaKey: true });
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().tabs).toEqual([{ owner: "octo", repo: "purr", number: 1 }]);
  });

  it("empty copy names both the filter and the scope", async () => {
    stubBrowseFetch(() => okPayload([]));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(["boot"], {
      initialPr: null,
      currentRepo: "faux-org/demo",
      viewer: "octo",
    });
    client.setQueryData(["recent-prs"], { prs: [] });
    render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText(/faux-org\/demo/)).toBeDefined());
    expect(screen.getByText(/involved/i)).toBeDefined();
  });

  it("a rate-limited/degraded fetch keeps the last good rows and shows a banner", async () => {
    let degradeNext = false;
    const { calls } = stubBrowseFetch((filter) => {
      if (filter === "involves" && !degradeNext) return okPayload([row({ title: "Still here" })]);
      return { rows: [], total: 0, viewer: "octo", remote: { status: "rate-limited" } };
    });
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Still here")).toBeDefined());

    degradeNext = true;
    fireEvent.click(screen.getByRole("button", { name: "Created" }));
    // Wait for the SETTLED (not merely dispatched) degraded fetch: the
    // banner only renders once the new key's response has actually landed.
    await waitFor(() => expect(screen.getByRole("status")).toBeDefined());
    expect(calls).toHaveLength(2);
    // The NEW key's fetch degraded, but the row from the earlier good fetch
    // stays on screen — "purr already knows this", not a blank table.
    expect(screen.getByText("Still here")).toBeDefined();
  });

  it("with no signed-in viewer, the court column and Waiting-on-you disable rather than crash", async () => {
    stubBrowseFetch(() => okPayload([row()]));
    renderBrowser(null);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const waitingOnYou = screen.getByRole("button", { name: "Waiting on you" });
    expect(waitingOnYou).toHaveProperty("disabled", true);
  });

  it("the Recently closed toggle changes the fetch key (state=closed, recentlyClosed=1)", async () => {
    const { calls } = stubBrowseFetch((filter) =>
      okPayload([row({ title: filter === "involves" ? "Open one" : "n/a" })]),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Open one")).toBeDefined());
    expect(calls).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Recently closed" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    const url = new URL(calls[1]!, "http://localhost");
    expect(url.searchParams.get("state")).toBe("closed");
    expect(url.searchParams.get("recentlyClosed")).toBe("1");
  });

  it("load more fetches the next page with the cursor and appends its rows", async () => {
    // Both the initial fetch AND the imperative "load more" fetch land on
    // `/api/prs/browse` — distinguished here by `after=`, since `answerFor`
    // only sees `filter=`.
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string) => {
        const url = new URL(path, "http://localhost");
        const after = url.searchParams.get("after");
        const payload: BrowsePayload =
          after === "CURSOR2"
            ? {
                rows: [row({ number: 2, title: "Page two" })],
                total: 2,
                viewer: "octo",
                remote: { status: "ok" },
              }
            : {
                rows: [row({ number: 1, title: "Page one" })],
                total: 2,
                cursor: "CURSOR2",
                viewer: "octo",
                remote: { status: "ok" },
              };
        return Promise.resolve(new Response(JSON.stringify(payload)));
      }),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Page one")).toBeDefined());
    expect(screen.getByText(/Showing 1 of 2/)).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "load more" }));
    await waitFor(() => expect(screen.getByText("Page two")).toBeDefined());
    expect(screen.getByText("Page one")).toBeDefined();
  });

  it("the Unresolved refinement adds unresolved=1 only once BOTH it and the Created filter are active", async () => {
    const { calls } = stubBrowseFetch(() => okPayload([row({ author: "octo" })]));
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(new URL(calls[0]!, "http://localhost").searchParams.get("unresolved")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Created" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    const unresolvedButton = screen.getByRole("button", { name: "Unresolved" });
    expect(unresolvedButton).toHaveProperty("disabled", false);

    fireEvent.click(unresolvedButton);
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(new URL(calls[2]!, "http://localhost").searchParams.get("unresolved")).toBe("1");
  });

  it("a degraded fetch pauses the background refresh even past the 60s interval", async () => {
    vi.useFakeTimers();
    try {
      const { calls } = stubBrowseFetch(() => ({
        rows: [],
        total: 0,
        viewer: "octo",
        remote: { status: "rate-limited", resetAt: "2099-01-01T00:00:00Z" },
      }));
      renderBrowser();
      // Under fake timers, `waitFor`'s own real-timer polling can't be used
      // to await the initial fetch — flush the pending microtasks instead.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(calls).toHaveLength(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      // The finder keeps priority: a fetch that itself came back rate-limited
      // must not be retried on the ordinary 60s cadence.
      expect(calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
