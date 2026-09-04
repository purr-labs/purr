import { beforeEach, describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent } from "@testing-library/react";
import type { RecentPrsPayload } from "@purr/api-types";

import { resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { Landing } from "./Landing.tsx";

/**
 * The dashboard needs both halves of its cache seeded: recents (the scope
 * chip's own derivation) AND its browse fetch — unseeded, the latter would
 * leave the table honestly showing "Loading…" instead of its empty state.
 */
const renderLanding = (payload: RecentPrsPayload, scope = "all"): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["recent-prs"], payload);
  client.setQueryData(["boot"], { initialPr: null, currentRepo: null, viewer: null });
  client.setQueryData(["pr-browse", scope, "involves", "open", "updated-desc", false, false], {
    rows: [],
    total: 0,
    viewer: null,
    remote: { status: "ok" },
  });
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

  it("renders the toolbar's search button and settings cogwheel, and opens the dialog finder on click", () => {
    renderLanding({ prs: [] });
    expect(useUi.getState().activeModal).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open a pull request" }));
    // `Landing` itself only sets the flag — `App.tsx` is what actually mounts
    // the dialog (see `App.test.tsx`'s own case for that half).
    expect(useUi.getState().activeModal).toBe("selector");
    expect(screen.getByRole("button", { name: "Settings" })).toBeDefined();
  });

  it("shows exactly ONE scope chip — the dashboard's own, shared via landingScope", () => {
    renderLanding(
      { prs: [{ owner: "o", repo: "r", number: 1, title: "first", source: "open" }] },
      "repo:o/r",
    );
    expect(screen.getAllByLabelText("Scope: o/r. Change scope")).toHaveLength(1);
    fireEvent.click(screen.getByLabelText("Widen scope from o/r"));
    expect(screen.getAllByLabelText("Scope: o. Change scope")).toHaveLength(1);
  });
});
