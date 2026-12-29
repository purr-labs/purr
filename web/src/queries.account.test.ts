import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachmentPayload } from "@purr/api-types";
import { QueryObserver, environmentManager, focusManager } from "@tanstack/react-query";
import { queryClient } from "./queryClient.ts";
import { fixtureRef, makeMarks, makeReview, makeSession } from "./test/fixtures.tsx";
import {
  launchQuery,
  prKey,
  reviewQuery,
  sessionQuery,
  mergeBoxQuery,
  marksQuery,
} from "./queries.ts";
import { useUi } from "./store.ts";
import { send } from "./api.ts";
import { onAccountRevisionChange } from "./lib/hostRevisions.ts";
import {
  setAccountRevision,
  resetAccountRevisionForTests,
  TEST_HOST,
  accountRevision,
} from "./test/hosts.ts";
import { enqueue, resetReviewQueue } from "./lib/reviewQueue.ts";
import { browsePrsQuery, handleAccountRevisionChange } from "./queries.ts";
import { startServer } from "../../src/server.ts";
import * as store from "../../src/state.ts";
import { fakeGitHub } from "../../test/helpers/fakeGitHub.ts";
import { GitHubNetworkError } from "../../src/githubErrors.ts";
import { moreBrowsePrs } from "./queries/browsePrs.ts";
import type { BrowseParams } from "./queries/keys.ts";
import { storageRoot } from "../../src/hostStorage.ts";
import { homedir } from "node:os";
import { join } from "node:path";

describe("queries account revision protocol", () => {
  it("runs its in-process server against scratch state and cache, never the developer's", () => {
    expect(storageRoot("state", "github.com").startsWith(join(homedir(), ".local", "state"))).toBe(
      false,
    );
    expect(storageRoot("cache", "github.com").startsWith(join(homedir(), ".cache"))).toBe(false);
  });

  let unsubAccount: (() => void) | undefined;
  beforeEach(() => {
    unsubAccount = onAccountRevisionChange(() => handleAccountRevisionChange(TEST_HOST));
  });

  afterEach(() => {
    unsubAccount?.();
    unsubAccount = undefined;
    environmentManager.setIsServer(() => true);
    focusManager.setFocused(undefined);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetAccountRevisionForTests();
    resetReviewQueue();
    queryClient.clear();
  });

  it("seed reviewKey(ref) and the other real keys, switch revision -> viewer undefined immediately, github kept until replaced", async () => {
    await setAccountRevision("rev-A");
    const pr = fixtureRef;
    const rDef = reviewQuery(pr);
    const sDef = sessionQuery(pr);
    const mDef = mergeBoxQuery(pr);
    const mkDef = marksQuery(pr, "unbound", "head", "shown");

    queryClient.getQueryCache().build(queryClient, { queryKey: rDef.queryKey, meta: rDef.meta });
    queryClient.setQueryData(rDef.queryKey, makeReview());

    queryClient.getQueryCache().build(queryClient, { queryKey: sDef.queryKey, meta: sDef.meta });
    queryClient.setQueryData(sDef.queryKey, makeSession());

    queryClient.getQueryCache().build(queryClient, { queryKey: mDef.queryKey, meta: mDef.meta });
    queryClient.setQueryData(mDef.queryKey, { box: null, boxError: null, operations: [] });

    queryClient.getQueryCache().build(queryClient, { queryKey: mkDef.queryKey, meta: mkDef.meta });
    queryClient.setQueryData(mkDef.queryKey, makeMarks());

    expect(queryClient.getQueryData(rDef.queryKey)).toBeDefined();
    expect(queryClient.getQueryData(sDef.queryKey)).toBeDefined();
    expect(queryClient.getQueryData(mDef.queryKey)).toBeDefined();
    expect(queryClient.getQueryData(mkDef.queryKey)).toBeDefined();

    // Stub fetch to reject if refetch happens
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network error on refetch")));

    // Switch revision to B
    await setAccountRevision("rev-B");

    // Viewer queries are immediately removed
    expect(queryClient.getQueryData(rDef.queryKey)).toBeUndefined();
    expect(queryClient.getQueryData(mDef.queryKey)).toBeUndefined();
    // GitHub queries stay shown until replaced
    expect(queryClient.getQueryData(sDef.queryKey)).toBeDefined();
    expect(queryClient.getQueryData(mkDef.queryKey)).toBeDefined();
  });

  it("composer draft text survives an account revision switch", async () => {
    await setAccountRevision("rev-A");
    useUi.setState({
      drafts: {
        "src/widget.ts:RIGHT:3": "my draft comment",
      },
    });

    await setAccountRevision("rev-B");

    expect(useUi.getState().drafts["src/widget.ts:RIGHT:3"]).toBe("my draft comment");
  });

  it("drops queued intents in reviewQueue with a toast", async () => {
    await setAccountRevision("rev-A");
    const pr = fixtureRef;

    const fakeIntent = {
      scope: "head",
      revs: { base: "base-sha", head: "head-sha" },
      headRevs: { base: "base-sha", head: "head-sha" },
      change: { kind: "check" as const, verdicts: new Map([["a.ts", true]]) },
      seq: 1,
    };

    // One intent out (its send never settles), one waiting behind it.
    void enqueue(pr, {
      intent: fakeIntent,
      send: vi.fn().mockReturnValue(new Promise(() => {})),
      landed: vi.fn(),
    });
    const promise = enqueue(pr, {
      intent: fakeIntent,
      send: vi.fn().mockReturnValue(new Promise(() => {})),
      landed: vi.fn(),
    });

    useUi.setState({ toast: null });
    await setAccountRevision("rev-B");

    const outcome = await promise;
    expect(outcome.kind).toBe("refused");
    expect(useUi.getState().toast?.message).toMatch(/account changed|dropped/i);
  });

  it("handleAccountRevisionChange keeps tab identity snapshots in useUi", async () => {
    await setAccountRevision("rev-A");
    const pr = fixtureRef;
    const key = prKey(pr);

    useUi.setState({
      identities: {
        [key]: { title: "PR Title", state: "OPEN", asOf: new Date().toISOString() },
      },
    });
    expect(Object.keys(useUi.getState().identities)).toHaveLength(1);

    await setAccountRevision("rev-B");

    // Keeps tab identity snapshots:
    expect(Object.keys(useUi.getState().identities)).toHaveLength(1);
    expect(useUi.getState().identities[key]?.title).toBe("PR Title");
  });

  it("end-to-end in the web test harness against a real in-process server: boot as A, switch the server's fake account to B, a real polled query under queryClient discovers the revision change by itself, review key data is removed, and next GitHub-writing POST carries B and is accepted", async () => {
    environmentManager.setIsServer(() => false);
    focusManager.setFocused(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    const gh = fakeGitHub();
    store.save("octo/widgets", 1, { collapsed: [], notes: [], marks: [], acks: [] }, "github.com");
    gh.respondAlways(
      "repository(owner:",
      JSON.stringify({ data: { repository: { id: "R_123" } } }),
    );
    gh.respondAlways(
      "/user-attachments/assets",
      JSON.stringify({ url: "https://github.com/user-attachments/assets/xyz" }),
    );

    const server = await startServer({
      initial: null,
      port: 0,
      github: gh.github,
      connectivity: gh.connectivity,
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no server address");
    const base = `http://127.0.0.1:${addr.port}`;

    const origFetch = globalThis.fetch;
    const fetchCalls: { url: string; headers: Record<string, string>; status?: number }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const targetUrl = path.startsWith("/") ? `${base}${path}` : path;
        const headers: Record<string, string> = {};
        if (init?.headers) {
          if (init.headers instanceof Headers) {
            init.headers.forEach((v, k) => {
              headers[k] = v;
            });
          } else if (Array.isArray(init.headers)) {
            for (const [k, v] of init.headers) headers[k] = v;
          } else {
            Object.assign(headers, init.headers);
          }
        }
        const callRecord = { url: targetUrl, headers, status: undefined as number | undefined };
        fetchCalls.push(callRecord);
        const res = await origFetch(targetUrl, init);
        callRecord.status = res.status;
        return res;
      }),
    );

    let observerUnsub: (() => void) | undefined;
    try {
      // 1. Boot as A
      await queryClient.fetchQuery(launchQuery());
      const revA = gh.account.revision();
      expect(accountRevision()).toBe(revA);

      // Seed real queries under A
      const pr = fixtureRef;
      const rDef = reviewQuery(pr);
      queryClient.getQueryCache().build(queryClient, { queryKey: rDef.queryKey, meta: rDef.meta });
      queryClient.setQueryData(rDef.queryKey, makeReview());
      expect(queryClient.getQueryData(rDef.queryKey)).toBeDefined();

      // Setup a real polled query under queryClient
      gh.respondAlways(
        "search(query:",
        JSON.stringify({
          data: {
            search: {
              issueCount: 0,
              pageInfo: { hasNextPage: false },
              nodes: [],
            },
          },
        }),
      );

      const observer = new QueryObserver(queryClient, {
        ...browsePrsQuery({
          scope: "all",
          filter: "involves",
          state: "open",
          sort: "updated-desc",
          recentlyClosed: false,
          unresolvedThreads: false,
        }),
        // Past the server's 60s first-page browse cache: a shorter poll can be
        // answered from that cache without taking a lease, so it would not
        // reach the account at all.
        refetchInterval: 70_000,
        refetchIntervalInBackground: true,
      });
      observerUnsub = observer.subscribe(() => {});

      // Await the observer's initial success under account A BEFORE switching
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().status).toBe("success");
      });
      const browseCallsBeforeSwitch = fetchCalls.filter((c) =>
        c.url.includes("/api/lists/browse"),
      ).length;
      expect(browseCallsBeforeSwitch).toBe(1);
      expect(accountRevision()).toBe(revA);

      // 2. Switch the server's fake account to B, advance clock past TTL (NO manual lease call!)
      // The user changes identity (purr told to use gh's account bob); a bare
      // `gh auth switch` no longer changes purr's identity (spec §6).
      await gh.account.switchUser("token_switched_bob", { id: "U_bob", login: "bob" });
      gh.account.advance(65_000);

      // 3. Advance fake timers so the poll fires on queryClient past browse cache TTL
      await vi.advanceTimersByTimeAsync(75_000);

      // Assert a second /api/lists/browse request happened after the switch and discovered the new revision
      await vi.waitFor(() => {
        const browseCalls = fetchCalls.filter((c) => c.url.includes("/api/lists/browse"));
        expect(browseCalls.length).toBeGreaterThan(browseCallsBeforeSwitch);
        expect(browseCalls.at(-1)?.status).toBe(200);
        expect(gh.account.revision()).not.toBe(revA);
      });

      const revB = gh.account.revision();
      expect(revB).not.toBe(revA);

      // Web reaches revision B by itself (no direct store write, no reload):
      await vi.waitFor(() => {
        expect(accountRevision()).toBe(revB);
      });

      // Old review key's data is removed:
      expect(queryClient.getQueryData(rDef.queryKey)).toBeUndefined();

      // 4. Next GitHub-writing POST carries B AND the server accepts it (assert response status):
      const attachmentRes = await send<AttachmentPayload>(
        "POST",
        `/api/pr/${encodeURIComponent("github:github.com:octo/widgets#1")}/attachments`,
        {
          name: "shot.png",
          contentType: "image/png",
          data: "aGVsbG8=",
        },
      );

      const attachmentCall = fetchCalls.find((c) => c.url.includes("/attachments"));
      expect(attachmentCall).toBeDefined();
      expect(attachmentCall?.headers["X-Purr-Account"]).toBe(revB);
      expect(attachmentCall?.status).toBe(200);
      expect(attachmentRes.url).toBe("https://github.com/user-attachments/assets/xyz");
    } finally {
      observerUnsub?.();
      vi.useRealTimers();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("a first run whose account GitHub hasn't named yet shows its pull requests, and goes on in them", async () => {
    environmentManager.setIsServer(() => false);
    const gh = fakeGitHub(undefined, {
      legacyAuto: true,
      fingerprintKnown: false,
      fetchViewer: () => Promise.reject(new GitHubNetworkError("network down")),
    });
    gh.respondAlways("search(query:", ({ body }) => {
      const further = JSON.stringify(body).includes("PLACE");
      return JSON.stringify({
        data: {
          search: {
            issueCount: 60,
            pageInfo: { hasNextPage: !further, endCursor: further ? null : "PLACE" },
            nodes: [
              {
                __typename: "PullRequest",
                number: further ? 2 : 1,
                title: "A pull request",
                repository: { nameWithOwner: "octo/widgets" },
                updatedAt: "2026-08-30T00:00:00Z",
                createdAt: "2026-08-30T00:00:00Z",
                commits: { nodes: [] },
              },
            ],
          },
        },
      });
    });
    const server = await startServer({
      initial: null,
      port: 0,
      github: gh.github,
      connectivity: gh.connectivity,
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no server address");
    const origFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      origFetch(`http://127.0.0.1:${addr.port}${path}`, init),
    );
    try {
      await queryClient.fetchQuery(launchQuery());
      expect(gh.account.state().kind).toBe("unverified");
      expect(gh.account.storedUserId()).toBeNull();
      const params: BrowseParams = {
        scope: "all",
        filter: "involves",
        state: "open",
        sort: "updated-desc",
        recentlyClosed: false,
        unresolvedThreads: false,
      };
      const first = await queryClient.fetchQuery(browsePrsQuery(params));
      expect(first.rows.map(({ number }) => number)).toEqual([1]);
      const more = await moreBrowsePrs(params, first.next!);
      expect(more.rows.map(({ number }) => number)).toEqual([2]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
