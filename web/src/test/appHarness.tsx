import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { expect } from "vitest";
import type { BootPayload } from "@purr/api-types";
import { App } from "../App.tsx";
import { queryClient } from "../queryClient.ts";
import { reviewKey, sessionKey } from "../queries.ts";
import { useUi } from "../store.ts";
import { emptyReview, fixtureRef, makeFile, makeSession, resetUi } from "./fixtures.tsx";

export const renderApp = (
  boot: Omit<BootPayload, "currentRepo" | "viewer" | "historyPolicy"> & Partial<BootPayload>,
  session = makeSession({
    headFiles: [makeFile("a.ts"), makeFile("b.ts", { reviewed: true })],
  }),
  seed?: (client: QueryClient) => void,
): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["boot"], {
    currentRepo: null,
    viewer: null,
    historyPolicy: "eager",
    ...boot,
  } satisfies BootPayload);
  client.setQueryData(["recent-prs"], { prs: [] });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  seed?.(client);
  seed?.(queryClient);
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
};

export const bootApp = async (
  session?: ReturnType<typeof makeSession>,
  seed?: (client: QueryClient) => void,
): Promise<void> => {
  resetUi({ pr: null, booted: false, activeCommit: null });
  renderApp({ initialPr: fixtureRef }, session, seed);
  await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
};
