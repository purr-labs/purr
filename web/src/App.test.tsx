import { beforeEach, describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { BootPayload } from "@purr/api-types";

import { emptyComments, fixtureRef, makeSession, resetUi } from "./test/fixtures.tsx";
import { commentsKey, sessionKey } from "./queries.ts";
import { useUi } from "./store.ts";
import { App } from "./App.tsx";

const renderApp = (boot: BootPayload): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["boot"], boot);
  client.setQueryData(["recent-prs"], { prs: [] });
  client.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(commentsKey(fixtureRef), emptyComments);
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
};

describe("App routing", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("shows the landing when the server pre-opened nothing", async () => {
    renderApp({ initialPr: null });
    await waitFor(() => expect(screen.getByText(/No pull request open/)).toBeDefined());
    expect(useUi.getState().pr).toBeNull();
  });

  it("navigates into the PR the server pre-opened at launch", async () => {
    renderApp({ initialPr: fixtureRef });
    await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
    expect(screen.getByText("Add widgets")).toBeDefined();
  });
});
