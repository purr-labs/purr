// The whole app with two servers in use: what is of one server stands while an account of the other
// moves.

import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostEntry, PrRefPayload, RecentPr } from "@purr/api-types";

import { setReviewed } from "./actions.ts";
import { App } from "./App.tsx";
import { handleAuthChanged } from "./lib/events.ts";
import { hostReadScope } from "./lib/prRef.ts";
import { conversationDraftKey } from "./lib/drafts.ts";
import { launchKey, recentPrsKey, reviewKey, sessionKey } from "./queries.ts";
import { actingKey, installPrScope, type ActingAnswer } from "./queries/acting.ts";
import { userProfileKey } from "./queries/keys.ts";
import type { RecentsList } from "./queries/recentPrs.ts";
import { queryClient } from "./queryClient.ts";
import { useUi } from "./store.ts";
import {
  emptyReview,
  makeSession,
  resetUi,
  seedSession,
  stubResizeObserver,
  testRef,
} from "./test/fixtures.tsx";
import {
  authOn,
  hostsAnswer,
  isHostsUrl,
  launchAnswer,
  OTHER_HOST as GHE,
  readyHost,
  seedHosts,
  TEST_HOST as DOTCOM,
} from "./test/hosts.ts";
import { stampsNow } from "./test/lists.ts";

const LOGINS = { [DOTCOM]: "octocat", [GHE]: "mona" } as const;
type Host = keyof typeof LOGINS;
const keyOn = (host: Host): string => `github:${host}:${LOGINS[host]}`;
const smokeOn = (host: Host): PrRefPayload => ({
  ...testRef(1, { repoPath: "octo/smoke", locator: `${host}/smoke/1` }),
  host,
});
const signedIn = (host: Host, revision = `${host}.1`): HostEntry =>
  readyHost(authOn(host, LOGINS[host], { revision }));
const onDotcom = smokeOn(DOTCOM);
const onGhe = smokeOn(GHE);
const recentOn = (host: Host): RecentPr => ({
  ...smokeOn(host),
  source: "session",
});

let uninstallScope: () => void;
beforeEach(() => {
  uninstallScope = installPrScope();
  stubResizeObserver();
});
afterEach(() => {
  cleanup();
  uninstallScope();
  queryClient.clear();
  vi.unstubAllGlobals();
});

it("switching account on one server keeps the other's draft, tab, pending write and cached answers", async () => {
  let hosts = [signedIn(DOTCOM), signedIn(GHE)];
  seedHosts(...hosts);
  resetUi({
    booted: true,
    routeSettled: true,
    pr: onDotcom,
    tabs: [onDotcom, onGhe],
    conversationOpen: true,
  });
  queryClient.setQueryData(launchKey, launchAnswer());
  const recents: RecentsList = {
    rows: [recentOn(DOTCOM), recentOn(GHE)],
    hosts: [DOTCOM, GHE].map((host) => ({ host, status: "ok" })),
    stamps: stampsNow(),
  };
  queryClient.setQueryData(recentPrsKey(), recents);
  for (const [pr, host] of [
    [onDotcom, DOTCOM],
    [onGhe, GHE],
  ] as const) {
    const acting: ActingAnswer = {
      identityKey: keyOn(host),
      login: LOGINS[host],
      revision: `${host}.1`,
      notice: null,
      choices: [],
      scopes: {
        repo: { key: "smoke", label: "octo/smoke" },
        owner: { key: "octo", label: "octo" },
      },
      previousRevision: null,
      incarnation: null,
    };
    queryClient.setQueryData(actingKey(pr), acting);
    seedSession(queryClient, pr, makeSession({ ref: pr, repo: "octo/smoke" }));
    queryClient.setQueryData(reviewKey(pr), emptyReview);
    queryClient.setQueryData(userProfileKey(hostReadScope(host), "alice"), { login: "alice" });
  }
  // As the accounts are now: a key says who its answer was read as.
  const ofDotcom = [
    sessionKey(onDotcom),
    reviewKey(onDotcom),
    userProfileKey(hostReadScope(DOTCOM), "alice"),
  ];
  const reviewOfGhe = reviewKey(onGhe);
  const held = (): unknown[] => ofDotcom.map((key) => queryClient.getQueryData(key));

  const writes: { path: string; settle: (response: Response) => void }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      if (isHostsUrl(path)) return Promise.resolve(Response.json(hostsAnswer(...hosts)));
      if (path.startsWith("/api/pr/") && init?.method !== undefined && init.method !== "GET") {
        const { promise, resolve } = Promise.withResolvers<Response>();
        writes.push({ path, settle: resolve });
        return promise;
      }
      return new Promise<Response>(() => {});
    }),
  );
  render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  );
  const composer = await screen.findByPlaceholderText<HTMLTextAreaElement>(/^Leave a comment/);
  fireEvent.input(composer, { target: { value: "half a thought" } });
  fireEvent.blur(composer);
  // One write is with the server, and the next one waits for it.
  let landed = 0;
  act(() => {
    void setReviewed("src/widget.ts", true).then(() => landed++);
    void setReviewed("README.md", false).then(() => landed++);
  });
  await waitFor(() => expect(writes).toHaveLength(1));
  const before = held();
  expect([...before, queryClient.getQueryData(reviewOfGhe)]).not.toContain(undefined);

  // Another window switches the account of the second server.
  hosts = [signedIn(DOTCOM), signedIn(GHE, `${GHE}.2`)];
  await act(async () => {
    handleAuthChanged(JSON.stringify({ host: GHE }));
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  // What only that account may see is gone, and nothing of the other server's.
  expect(queryClient.getQueryData(reviewOfGhe)).toBeUndefined();
  expect(held().map((answer, i) => answer === before[i])).toEqual([true, true, true]);
  const shown = queryClient.getQueriesData<RecentsList>({
    predicate: ({ queryKey }) => queryKey[2] === "recent-prs",
  });
  expect(shown.map(([, list]) => list?.rows.map(({ host }) => host))).toEqual([[DOTCOM]]);
  const { pr, tabs, drafts } = useUi.getState();
  expect([pr, tabs]).toEqual([onDotcom, [onDotcom, onGhe]]);
  expect(drafts[conversationDraftKey()]).toBe("half a thought");
  expect(screen.getByPlaceholderText(/^Leave a comment/)).toBe(composer);
  expect(composer.value).toBe("half a thought");
  // The write that was out lands, and the one behind it is sent.
  await act(async () => writes[0]!.settle(Response.json({ ok: true })));
  await waitFor(() => expect(writes).toHaveLength(2));
  await act(async () => writes[1]!.settle(Response.json({ ok: true })));
  await waitFor(() => expect(landed).toBe(2));
});
