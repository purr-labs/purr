import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { expect } from "vitest";
import type { BootPayload, MergeBoxPayload, ReviewPayload, SessionPayload } from "@purr/api-types";
import { App } from "../App.tsx";
import { queryClient } from "../queryClient.ts";
import { bootKey, mergeBoxKey, recentPrsKey, reviewKey, sessionKey } from "../queries.ts";
import { useUi } from "../store.ts";
import {
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  mergeRead,
  resetUi,
  setSeededReview,
} from "./fixtures.tsx";

const defaultSession = () =>
  makeSession({
    headFiles: [makeFile("a.ts"), makeFile("b.ts", { reviewed: true })],
  });

const isReviewPayload = (val: SessionPayload | ReviewPayload): val is ReviewPayload =>
  "reviews" in val;

export const renderApp = (
  boot: Omit<BootPayload, "currentRepo" | "viewer" | "historyPolicy"> & Partial<BootPayload>,
  sessionOrReview: SessionPayload | ReviewPayload = defaultSession(),
  seed?: ((client: QueryClient) => void) | MergeBoxPayload,
): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(bootKey(), {
    currentRepo: null,
    viewer: null,
    historyPolicy: "eager",
    ...boot,
  } satisfies BootPayload);
  client.setQueryData(recentPrsKey(), { prs: [] });

  const session = isReviewPayload(sessionOrReview) ? defaultSession() : sessionOrReview;
  const review = isReviewPayload(sessionOrReview) ? sessionOrReview : emptyReview;

  setSeededReview(fixtureRef, review);
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(reviewKey(fixtureRef), review);

  if (typeof seed === "function") {
    seed(client);
    seed(queryClient);
  } else if (seed) {
    client.setQueryData(mergeBoxKey(fixtureRef), mergeRead(seed));
    queryClient.setQueryData(mergeBoxKey(fixtureRef), mergeRead(seed));
  }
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
