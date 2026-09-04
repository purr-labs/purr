import { beforeEach, describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { RecentPrsPayload } from "@purr/api-types";

import { resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { Landing } from "./Landing.tsx";

const renderLanding = (payload: RecentPrsPayload): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["recent-prs"], payload);
  render(
    <QueryClientProvider client={client}>
      <Landing />
    </QueryClientProvider>,
  );
};

describe("Landing", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("lists recent PRs and navigates into one on click", () => {
    renderLanding({
      prs: [
        { owner: "o", repo: "r", number: 1, title: "first", source: "open" },
        { owner: "other", repo: "repo", number: 5, source: "session" },
      ],
    });
    expect(screen.getByText(/o\/r#1 — first/)).toBeDefined();
    screen.getByText(/other\/repo#5/).click();
    expect(useUi.getState().pr).toEqual({ owner: "other", repo: "repo", number: 5 });
    expect(useUi.getState().booted).toBe(false);
  });

  it("shows an empty-state hint when there is nothing recent", () => {
    renderLanding({ prs: [] });
    expect(screen.getByText(/No recent pull requests/)).toBeDefined();
  });
});
