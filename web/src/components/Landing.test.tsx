import { beforeEach, describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent } from "@testing-library/react";
import type { RecentPrsPayload } from "@purr/api-types";

import { bootKey, browseKey, recentPrsKey } from "../queries.ts";
import { fixtureRef, resetUi, testRef } from "../test/fixtures.tsx";
import { Landing, landingRecipe } from "./Landing.tsx";

/**
 * The dashboard needs both halves of its cache seeded: recents (the scope
 * chip's own derivation) AND its browse fetch — unseeded, the latter would
 * leave the table honestly showing "Loading…" instead of its empty state.
 */
const renderLanding = (payload: RecentPrsPayload, scope = "all"): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(recentPrsKey(), payload);
  client.setQueryData(bootKey(), {
    initialPr: null,
    localChanges: [],
    currentRepo: null,
    viewer: null,
  });
  client.setQueryData(
    browseKey({
      scope,
      filter: "involves",
      state: "open",
      sort: "updated-desc",
      recentlyClosed: false,
      unresolvedThreads: false,
    }),
    {
      rows: [],
      total: 0,
      viewer: null,
      remote: { status: "ok" },
    },
  );
  render(
    <QueryClientProvider client={client}>
      <Landing />
    </QueryClientProvider>,
  );
};

describe("Landing", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("is the dashboard: no wordmark, no legacy subtitle, no finder embedded inline", () => {
    renderLanding({ prs: [] });
    // The finder combobox never mounts here — it is a `dialog`, opened by
    // `App.tsx` alongside the landing, not by `Landing.tsx` itself.
    expect(screen.queryByRole("combobox", { name: "Open a pull request" })).toBeNull();
    expect(screen.queryByText("purr")).toBeNull();
    expect(screen.queryByText(/No pull request open/)).toBeNull();
  });

  it("shows an empty-state hint when there is nothing to browse", () => {
    renderLanding({ prs: [] });
    expect(screen.getByText(/No involved pull requests/)).toBeDefined();
  });

  it("does not duplicate finder and settings buttons, which are provided by the application toolbar", () => {
    renderLanding({ prs: [] });
    // Finder and settings live in the shared Toolbar, not duplicated in the landing body
    expect(screen.queryByRole("button", { name: "Open a pull request" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
  });

  it("shows exactly ONE scope chip — the dashboard's own, shared via landingScope", () => {
    renderLanding(
      { prs: [{ ...testRef(1, { repoPath: "o/r" }), title: "first", source: "open" }] },
      "repo:o/r",
    );
    expect(screen.getAllByLabelText("Scope: o/r. Change scope")).toHaveLength(1);
    fireEvent.click(screen.getByLabelText("Widen scope from o/r"));
    expect(screen.getAllByLabelText("Scope: o. Change scope")).toHaveLength(1);
  });

  it("renders the Open sessions band when open tabs exist", () => {
    resetUi({ pr: null, tabs: [fixtureRef], booted: false });
    renderLanding({ prs: [] });
    expect(screen.getByRole("heading", { name: "Open sessions 1" })).toBeDefined();
    expect(screen.getByText("octo/purr#7")).toBeDefined();
  });

  it("omits the Open sessions band when tabs is empty", () => {
    resetUi({ pr: null, tabs: [], booted: false });
    renderLanding({ prs: [] });
    expect(screen.queryByRole("heading", { name: /Open sessions/i })).toBeNull();
    expect(document.querySelector("[data-session-list]")).toBeNull();
  });

  it("renders inside its own scroll container so the document never scrolls", () => {
    renderLanding({ prs: [] });
    const scroller = document.querySelector("[data-landing-scroll]");
    expect(scroller).not.toBeNull();
    expect(scroller?.querySelector("main")).not.toBeNull();
    expect(landingRecipe.raw().scroll).toMatchObject({
      overflowY: "auto",
      minHeight: "[0]",
      scrollbarGutter: "stable",
    });
  });
});
