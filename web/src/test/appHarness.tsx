import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { afterEach, expect } from "vitest";
import type { BootPayload, MergeBoxPayload, ReviewPayload, SessionPayload } from "@purr/api-types";
import { App } from "../App.tsx";
import { queryClient } from "../queryClient.ts";
import { bootKey, mergeBoxKey, recentPrsKey, reviewKey, sessionKey } from "../queries.ts";
import { useUi } from "../store.ts";
import { getAccountRevision } from "../api.ts";
import { actingKey, installPrScope, type ActingAnswer } from "../queries/acting.ts";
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

let uninstallScope: (() => void) | null = null;
afterEach(() => {
  uninstallScope?.();
  uninstallScope = null;
});

/**
 * The production path: every PR request and key is scoped to its PR's acting
 * answer. The rendered PR's answer is one identity's: served by the default
 * account at the global revision (none while a test never set one, so its
 * keys are the very strings they were before tabs had identities). Another
 * PR a test opens asks for its own through the test's fetch.
 */
const installSingleIdentityScope = (clients: readonly QueryClient[]): void => {
  uninstallScope ??= installPrScope();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a test that never set a revision has none to name
  const answer = {
    identityKey: null,
    login: null,
    revision: getAccountRevision(),
    notice: null,
    choices: [],
    previousRevision: null,
  } as unknown as ActingAnswer;
  for (const client of clients) client.setQueryData(actingKey(fixtureRef), answer);
};

const isReviewPayload = (val: SessionPayload | ReviewPayload): val is ReviewPayload =>
  "reviews" in val;

export const renderApp = (
  boot: Omit<BootPayload, "currentRepo" | "viewer" | "historyPolicy" | "localChanges"> &
    Partial<BootPayload>,
  sessionOrReview: SessionPayload | ReviewPayload = defaultSession(),
  seed?: ((client: QueryClient) => void) | MergeBoxPayload,
): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  installSingleIdentityScope([client, queryClient]);
  client.setQueryData(bootKey(), {
    currentRepo: null,
    localChanges: [],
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
