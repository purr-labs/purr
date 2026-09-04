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
  client.setQueryData(["boot"], { initialPr: null, currentRepo: null });
  client.setQueryData(["pr-search", scope, ""], { prs: [], remote: { status: "skipped" } });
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
    expect(screen.getByRole("combobox")).toBeDefined();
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
});
