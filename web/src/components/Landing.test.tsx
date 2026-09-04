import { beforeEach, describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent } from "@testing-library/react";
import type { RecentPrsPayload } from "@purr/api-types";

import { resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { Landing } from "./Landing.tsx";

/**
 * The selector is scoped, so the landing needs both halves of its cache seeded:
 * recents AND the `(scope, "")` search whose payload carries the scope's
 * prefetch. Leaving the latter unseeded would leave the selector fetching, and
 * the landing would honestly render "Searching…" instead of its empty state.
 */
const renderLanding = (payload: RecentPrsPayload, scope = "all"): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["recent-prs"], payload);
  client.setQueryData(["boot"], { initialPr: null, currentRepo: null, viewer: null });
  client.setQueryData(["pr-search", scope, ""], { prs: [], remote: { status: "skipped" } });
  // The dashboard's own fetch, same default filter/sort the component starts
  // with (uiState is reset before every test — see test/setup.ts) — unseeded
  // it would sit in its "Loading…" state, which is harmless but noisy.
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

  it("embeds the selector listing recent PRs and navigates into one", () => {
    // Both recents in one repo: with no boot repo, the chip derives from the
    // MRU recents entry, so a cross-repo pair would be filtered by the scope.
    renderLanding(
      {
        prs: [
          { owner: "o", repo: "r", number: 1, title: "first", source: "open" },
          { owner: "o", repo: "r", number: 5, source: "session" },
        ],
      },
      "repo:o/r",
    );
    // Named, not the bare role query: the dashboard's own sort <select>s are
    // ALSO `combobox`-role in testing-library's aria mapping, and would
    // otherwise make this ambiguous.
    expect(screen.getByRole("combobox", { name: "Open a pull request" })).toBeDefined();
    const options = screen.getAllByRole("option");
    expect(options[0]?.textContent).toContain("first");
    fireEvent.mouseDown(options[1]!);
    expect(useUi.getState().pr).toEqual({ owner: "o", repo: "r", number: 5 });
    expect(useUi.getState().booted).toBe(false);
  });

  it("shows an empty-state hint when there is nothing recent", () => {
    renderLanding({ prs: [] });
    expect(screen.getByText(/No recent pull requests/)).toBeDefined();
  });

  it("shares ONE scope chip between the finder and the dashboard — a widen in either moves both", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(["recent-prs"], {
      prs: [{ owner: "o", repo: "r", number: 1, title: "first", source: "open" }],
    });
    client.setQueryData(["boot"], { initialPr: null, currentRepo: null, viewer: null });
    // Both scopes the widen below will pass through must be seeded — the
    // finder's own (scope, "") search AND the dashboard's browse fetch.
    for (const scope of ["repo:o/r", "user:o"]) {
      client.setQueryData(["pr-search", scope, ""], { prs: [], remote: { status: "skipped" } });
      client.setQueryData(["pr-browse", scope, "involves", "open", "updated-desc", false, false], {
        rows: [],
        total: 0,
        viewer: null,
        remote: { status: "ok" },
      });
    }
    render(
      <QueryClientProvider client={client}>
        <Landing />
      </QueryClientProvider>,
    );

    // Both chips start on the same derived scope (the recent's own repo).
    expect(screen.getAllByLabelText("Scope: o/r. Change scope")).toHaveLength(2);

    // Widen through whichever chip renders first (the finder's) — the
    // dashboard's OWN chip must reflect the SAME new scope immediately, no
    // reload, because they are one piece of shared state.
    fireEvent.click(screen.getAllByLabelText("Widen scope from o/r")[0]!);
    expect(screen.getAllByLabelText("Scope: o. Change scope")).toHaveLength(2);
  });
});
