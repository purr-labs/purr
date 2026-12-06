import { runSessionRefresh } from "./queries/sessionMutations.ts";
// The stack refresh mechanism (design §2.2): forgetting a key set's identity
// answer and re-arming useTabIdentities's next pass to re-ask for it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import type { CarryOverEntry, DiffResponse, PrRefPayload, SessionPayload } from "@purr/api-types";
import { queryClient } from "./queryClient.ts";
import { need, resetReviewDemandForTests, reviewGeneration } from "./lib/reviewDemand.ts";
import { elsewhere, markElsewhere } from "./queries/snapshot.ts";
import { resetReviewOwners, seeEpoch } from "./lib/reviewOwners.ts";

import {
  makeAuth,
  makeRangeView,
  makeSearchResponse,
  makeSession,
  resetUi,
} from "./test/fixtures.tsx";
import { authKey } from "./queries/keys.ts";
import { PrRevisionProvider } from "./components/PrRevisionProvider.tsx";
import {
  bootKey,
  diffKey,
  diffQueryOptions,
  fetchBulkDiff,
  handleAccountRevisionChange,
  marksKey,
  marksQueryOptions,
  prKey,
  rangeViewKey,
  rangeViewQuery,
  reviewKey,
  searchKey,
  sessionKey,
  sessionQueryOptions,
  useImageUrlResolver,
  useSearch,
} from "./queries.ts";
import type { SearchParams } from "./queries.ts";
import { markdown } from "./markdown.ts";
import { useUi } from "./store.ts";
import { SupersededAnswer } from "./lib/adoption.ts";
import { resetAccountRevisionForTests, setAccountRevision } from "./api.ts";
import { actingKey, adoptActing, ensureActing, installPrScope } from "./queries/acting.ts";
import { enqueue, resetReviewQueue, type WriteOutcome } from "./lib/reviewQueue.ts";

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 105 };

describe("the session query", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("keeps the cache over an answer a review write overtook", async () => {
    vi.useFakeTimers();
    try {
      resetReviewDemandForTests();
      resetReviewOwners();
      seeEpoch(prA, 1);
      resetUi({ pr: prA, scope: "head" });

      const cached = makeSession({ head: "after-write", stamp: { epoch: 1, revision: 2 } });
      const stale = makeSession({ head: "before-write", stamp: { epoch: 1, revision: 1 } });
      queryClient.setQueryData(sessionKey(prA), cached);
      let release: (() => void) | undefined;
      const fetchMock = vi.fn(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ ok: true, json: () => Promise.resolve(stale) });
          }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const read = queryClient.fetchQuery({ ...sessionQueryOptions(prA), staleTime: 0 });
      release?.();
      expect((await read).head).toBe("after-write");
      expect(queryClient.getQueryData<SessionPayload>(sessionKey(prA))?.head).toBe("after-write");
      await vi.advanceTimersByTimeAsync(1100);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("adopts an answer no review write overtook", async () => {
    queryClient.setQueryData(
      sessionKey(prA),
      makeSession({ head: "old", stamp: { epoch: 1, revision: 1 } }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(makeSession({ head: "new", stamp: { epoch: 1, revision: 2 } })),
        }),
      ),
    );
    const read = await queryClient.fetchQuery({ ...sessionQueryOptions(prA), staleTime: 0 });
    expect(read.head).toBe("new");
    expect(queryClient.getQueryState(sessionKey(prA))?.isInvalidated).toBe(false);
  });

  it("a session read answering revision 3 after revision 5 is cached leaves 5", async () => {
    const cached = makeSession({ head: "head-5", stamp: { epoch: 1, revision: 5 } });
    const older = makeSession({ head: "head-3", stamp: { epoch: 1, revision: 3 } });
    queryClient.setQueryData(sessionKey(prA), cached);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(older) })),
    );
    const read = await queryClient.fetchQuery({ ...sessionQueryOptions(prA), staleTime: 0 });
    expect(read.head).toBe("head-5");
    expect(read.stamp.revision).toBe(5);
    expect(queryClient.getQueryData<SessionPayload>(sessionKey(prA))?.stamp.revision).toBe(5);
  });

  it("an answer below the required revision is retried once per second", async () => {
    vi.useFakeTimers();
    try {
      resetReviewDemandForTests();
      resetReviewOwners();
      seeEpoch(prA, 1);
      resetUi({ pr: prA, scope: "head" });

      const cached = makeSession({ stamp: { epoch: 1, revision: 5 } });
      queryClient.setQueryData(sessionKey(prA), cached);

      const gets: number[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url.includes("/session")) {
            gets.push(Date.now());
            return Promise.resolve({
              ok: true,
              json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 3 } })),
            });
          }
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }),
      );

      const observer = new QueryObserver(queryClient, sessionQueryOptions(prA));
      const unsubscribe = observer.subscribe(() => {});

      need(prA, { kind: "session" }, 6);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(gets.length).toBe(20);
      const gaps = gets.slice(1).map((t, i) => t - gets[i]!);
      expect(gaps.every((gap) => gap === 1000)).toBe(true);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a refused session answer with no need outstanding reads nothing more", async () => {
    vi.useFakeTimers();
    try {
      resetReviewDemandForTests();
      resetReviewOwners();
      seeEpoch(prA, 1);
      resetUi({ pr: prA, scope: "head" });

      const cached = makeSession({ stamp: { epoch: 1, revision: 5 } });
      queryClient.setQueryData(sessionKey(prA), cached);

      let sessionGets = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url.includes("/session")) {
            sessionGets++;
            return Promise.resolve({
              ok: true,
              json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 3 } })),
            });
          }
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }),
      );

      const observer = new QueryObserver(queryClient, sessionQueryOptions(prA));
      const unsubscribe = observer.subscribe(() => {});

      await queryClient.fetchQuery({ ...sessionQueryOptions(prA), staleTime: 0 });
      expect(sessionGets).toBe(1);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(sessionGets).toBe(1);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a range read at an older revision leaves the newer one", async () => {
    const scope = "c111..c222";
    const cached = makeRangeView({ files: [], stamp: { epoch: 1, revision: 5 } });
    const older = makeRangeView({ files: [], stamp: { epoch: 1, revision: 3 } });
    queryClient.setQueryData(rangeViewKey(prA, "unbound", scope, "shown"), cached);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(older) })),
    );
    const read = await queryClient.fetchQuery({
      ...rangeViewQuery(prA, "unbound", scope, "shown"),
      staleTime: 0,
    });
    expect(read.stamp.revision).toBe(5);
    expect(queryClient.getQueryData(rangeViewKey(prA, "unbound", scope, "shown"))).toBe(cached);
  });

  it("a stale marks answer → 0 session reads", async () => {
    vi.useFakeTimers();
    try {
      const cachedSession = makeSession({ stamp: { epoch: 1, revision: 5 } });
      const cachedMarks = {
        base: "b",
        head: "h",
        coverage: {},
        stamp: { epoch: 1, revision: 5 },
      };
      const staleMarks = {
        base: "b",
        head: "h",
        coverage: {},
        stamp: { epoch: 1, revision: 3 },
      };

      queryClient.setQueryData(sessionKey(prA), cachedSession);
      queryClient.setQueryData(marksKey(prA, "unbound", "head", "shown"), cachedMarks);

      let sessionReads = 0;
      const fetchMock = vi.fn((url: string) => {
        if (url.includes("/session")) {
          sessionReads++;
          return Promise.resolve({ ok: true, json: () => Promise.resolve(cachedSession) });
        }
        if (url.includes("/marks")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(staleMarks) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
      vi.stubGlobal("fetch", fetchMock);

      const observer = new QueryObserver(queryClient, sessionQueryOptions(prA));
      const unsubscribe = observer.subscribe(() => {});

      await queryClient.fetchQuery({
        ...marksQueryOptions(prA, "unbound", "head", "shown"),
        staleTime: 0,
      });

      await vi.advanceTimersByTimeAsync(100);

      expect(sessionReads).toBe(0);
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("first load with a carry-over does not toast; adoption of different carryOver over cached snapshot toasts once and does not re-read session", async () => {
    vi.useFakeTimers();
    try {
      queryClient.clear();
      resetReviewDemandForTests();
      resetReviewOwners();
      seeEpoch(prA, 1);
      resetUi({ pr: prA, scope: "head" });

      const carried1: CarryOverEntry = {
        oldTips: ["a".repeat(40)],
        head: "head-sha",
        mode: "commits",
        matched: 3,
        unmatched: 0,
        keptLines: 12,
        lostLines: 1,
        at: "2026-09-28T10:00:00.000Z",
      };
      const carried2: CarryOverEntry = {
        ...carried1,
        keptLines: 4,
        at: "2026-09-28T11:00:00.000Z",
      };

      let sessionReads = 0;
      let nextSession = makeSession({
        stamp: { epoch: 1, revision: 1 },
        summary: { ...makeSession().summary, carryOver: carried1 },
      });

      const fetchMock = vi.fn((url: string) => {
        if (url.includes("/session")) {
          sessionReads++;
          return Promise.resolve({ ok: true, json: () => Promise.resolve(nextSession) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
      vi.stubGlobal("fetch", fetchMock);

      // 1. One session read with carry-over on empty cache -> no toast
      await queryClient.fetchQuery({ ...sessionQueryOptions(prA), staleTime: 0 });
      expect(sessionReads).toBe(1);
      expect(useUi.getState().toast).toBeNull();

      // 2. An adoption with a different carryOver over cached snapshot -> toasts once
      nextSession = makeSession({
        stamp: { epoch: 1, revision: 2 },
        summary: { ...makeSession().summary, carryOver: carried2 },
      });

      await queryClient.fetchQuery({ ...sessionQueryOptions(prA), staleTime: 0 });
      expect(sessionReads).toBe(2);
      expect(useUi.getState().toast?.message).toBe(
        "Carried your review across the rewrite: 4 lines kept, 1 changed",
      );

      // 3. And no second session read follows from raising needs!
      await vi.advanceTimersByTimeAsync(3000);
      expect(sessionReads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a lower-epoch answer with nothing cached rejects with SupersededAnswer", async () => {
    seeEpoch(prA, 2);
    const lowerEpoch = makeSession({ stamp: { epoch: 1, revision: 10 } });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(lowerEpoch) })),
    );
    await expect(
      queryClient.fetchQuery({ ...sessionQueryOptions(prA), retry: false, staleTime: 0 }),
    ).rejects.toThrow(SupersededAnswer);
  });

  it("an adopted server session does not invalidate search queries for the PR", async () => {
    queryClient.clear();
    resetReviewDemandForTests();
    resetReviewOwners();
    seeEpoch(prA, 1);
    const cached = makeSession({ stamp: { epoch: 1, revision: 1 } });
    queryClient.setQueryData(sessionKey(prA), cached);

    const searchK = searchKey(prA, cached.snapshotId ?? "unbound", {
      q: "query",
      mode: "diff",
      ctx: 3,
      scope: "head",
      path: null,
      hideWhitespace: false,
    });
    queryClient.setQueryData(searchK, makeSearchResponse([]));
    expect(queryClient.getQueryState(searchK)?.isInvalidated).toBe(false);

    const higherEpoch = makeSession({ stamp: { epoch: 2, revision: 1 } });
    await runSessionRefresh(queryClient, prA, async () => higherEpoch);

    expect(queryClient.getQueryState(searchK)?.isInvalidated).toBe(false);
  });

  it("retries SupersededAnswer and owner_changed up to 5 times with backoff", () => {
    const sessionOpts = sessionQueryOptions(prA);
    const rangeOpts = rangeViewQuery(prA, "unbound", "c111..c222", "shown");
    const marksOpts = marksQueryOptions(prA, "unbound", "head", "shown");

    const err = new SupersededAnswer();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const sessionRetry = sessionOpts.retry as (n: number, err: unknown) => boolean;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const sessionRetryDelay = sessionOpts.retryDelay as (n: number) => number;
    expect(sessionRetry(0, err)).toBe(true);
    expect(sessionRetry(4, err)).toBe(true);
    expect(sessionRetry(5, err)).toBe(false);
    expect(sessionRetryDelay(2)).toBe(1000);

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const rangeRetry = rangeOpts.retry as (n: number, err: unknown) => boolean;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const rangeRetryDelay = rangeOpts.retryDelay as (n: number) => number;
    expect(rangeRetry(0, err)).toBe(true);
    expect(rangeRetry(5, err)).toBe(false);
    expect(rangeRetryDelay(1)).toBe(500);

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const marksRetry = marksOpts.retry as (n: number, err: unknown) => boolean;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const marksRetryDelay = marksOpts.retryDelay as (n: number) => number;
    expect(marksRetry(0, err)).toBe(true);
    expect(marksRetry(5, err)).toBe(false);
    expect(marksRetryDelay(0)).toBe(250);
  });
});

describe("diffQueryOptions", () => {
  it("names the same cache entry useDiff reads", () => {
    const ref: PrRefPayload = { owner: "o", repo: "r", number: 7 };
    expect(diffQueryOptions(ref, "snap-1", "head", "a.ts", 3, false).queryKey).toEqual(
      diffKey(ref, "snap-1", "head", "a.ts", 3, false),
    );
  });
});

const queryClientWrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

/** The shared client under the app root's providers (its cached auth answer included). */
const appRootWrapper = ({ children }: { children: ReactNode }) =>
  createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(PrRevisionProvider, null, children),
  );

describe("useImageUrlResolver", () => {
  beforeEach(() => {
    queryClient.clear();
    // The routed PR the proxy URLs name (`&pr=`), set here so the block runs alone too.
    resetUi({ pr: prA, scope: "head", routeSettled: true });
  });

  it("routes GitHub attachment and user-content hosts to proxy, but rejects subdomains of github.com", () => {
    const pending = /^data:image\/gif/;
    const resolve = renderHook(() => useImageUrlResolver(), { wrapper: queryClientWrapper }).result
      .current;
    // User content is proxied anonymously whatever the host.
    expect(resolve("https://private-user-images.githubusercontent.com/x")).toBe(
      "/api/asset-proxy?url=https%3A%2F%2Fprivate-user-images.githubusercontent.com%2Fx&pr=octo%2Fpurr%23105",
    );
    // No host known yet: none is guessed, so every attachment waits for it, rather than load
    // from its host directly or share a cache entry with a private answer.
    expect(resolve("https://github.com/user-attachments/assets/x")).toMatch(pending);
    expect(resolve("https://acme.ghe.com/user-attachments/assets/x")).toMatch(pending);
    expect(resolve("https://sub.github.com/user-attachments/assets/x")).toMatch(pending);

    queryClient.setQueryData(bootKey(), {
      initialPr: null,
      currentRepo: null,
      viewer: "octocat",
      historyPolicy: "eager",
      host: "github.com",
    });
    const onGithub = renderHook(() => useImageUrlResolver(), { wrapper: queryClientWrapper }).result
      .current;
    expect(onGithub("https://sub.github.com/user-attachments/assets/x")).toBe(
      "https://sub.github.com/user-attachments/assets/x",
    );
  });

  it("reads the configured host from the cached auth answer when there is no boot answer", () => {
    // No boot payload at all: the auth answer the app root observes names the host.
    queryClient.setQueryData(
      authKey(),
      makeAuth({ host: "acme.ghe.com", webOrigin: "https://acme.ghe.com" }),
    );
    const resolve = renderHook(() => useImageUrlResolver(), { wrapper: appRootWrapper }).result
      .current;
    expect(resolve("https://acme.ghe.com/user-attachments/assets/x")).toBe(
      "/api/asset-proxy?url=https%3A%2F%2Facme.ghe.com%2Fuser-attachments%2Fassets%2Fx&pr=octo%2Fpurr%23105&acct=rev.1",
    );
  });

  // The browser caches by URL: a token-bearing attachment's URL names the account revision it
  // is fetched as, which moves with the identity and its credential, so one account's
  // attachment is never served from cache to another. The PR's acting answer, else the auth
  // answer (no PR, or signed out).
  describe("names the account revision a token-bearing attachment is fetched as", () => {
    const attachment = "https://github.com/user-attachments/assets/x";
    const proxied = (acct: string) =>
      `/api/asset-proxy?url=https%3A%2F%2Fgithub.com%2Fuser-attachments%2Fassets%2Fx&pr=octo%2Fpurr%23105&acct=${acct}`;
    let uninstall: () => void = () => {};
    afterEach(() => {
      uninstall();
      vi.unstubAllGlobals();
    });
    const resolveWith = () =>
      renderHook(() => useImageUrlResolver(), { wrapper: appRootWrapper }).result.current;
    const acting = (userId: string | null, revision: string) =>
      queryClient.setQueryData(
        actingKey(prA),
        adoptActing(prA, { userId, login: userId, revision, notice: null, choices: [] }),
      );

    it("the PR's acting answer, bound or not", () => {
      uninstall = installPrScope();
      queryClient.setQueryData(authKey(), makeAuth({ revision: "default.1" }));
      acting("u-hubot", "hubot.3");
      expect(resolveWith()(attachment)).toBe(proxied("hubot.3"));
      acting(null, "default.1");
      expect(resolveWith()(attachment)).toBe(proxied("default.1"));
    });

    it("the auth answer when signed out, without waiting on an acting answer", () => {
      uninstall = installPrScope();
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise<Response>(() => {})),
      );
      queryClient.setQueryData(
        authKey(),
        makeAuth({ state: "signed-out", revision: "default.2", identities: [] }),
      );
      expect(resolveWith()(attachment)).toBe(proxied("default.2"));
    });

    it("a PR bound to a working account follows its acting answer while the default is signed out", async () => {
      uninstall = installPrScope();
      queryClient.setQueryData(
        authKey(),
        makeAuth({ state: "signed-out", revision: "default.2", identities: [] }),
      );
      acting("u-hubot", "hubot.3");
      const { result } = renderHook(() => useImageUrlResolver(), { wrapper: appRootWrapper });
      expect(result.current(attachment)).toBe(proxied("hubot.3"));
      // The pinned account's credential changes: the mounted image's URL changes with it.
      act(() => {
        acting("u-hubot", "hubot.4");
      });
      await waitFor(() => expect(result.current(attachment)).toBe(proxied("hubot.4")));
    });

    it("leaves an acting answer a signed-out re-read refused, though its data is kept", async () => {
      uninstall = installPrScope();
      queryClient.setQueryData(authKey(), makeAuth({ revision: "default.1" }));
      acting(null, "default.1");
      const { result } = renderHook(() => useImageUrlResolver(), { wrapper: appRootWrapper });
      expect(result.current(attachment)).toBe(proxied("default.1"));

      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(
            new Response(JSON.stringify({ error: "signed out", code: "signed-out" }), {
              status: 401,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      );
      await act(async () => {
        queryClient.setQueryData(
          authKey(),
          makeAuth({ state: "signed-out", revision: "default.2", identities: [] }),
        );
        await queryClient.refetchQueries({ queryKey: actingKey(prA) }).catch(() => {});
      });
      const state = queryClient.getQueryState(actingKey(prA));
      expect(state?.status).toBe("error");
      expect(state?.data).toBeDefined();
      await waitFor(() => expect(result.current(attachment)).toBe(proxied("default.2")));
    });

    it("waits while the acting answer is unknown, and names nobody on shared images", () => {
      uninstall = installPrScope();
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise<Response>(() => {})),
      );
      queryClient.setQueryData(authKey(), makeAuth());
      const resolve = resolveWith();
      expect(resolve(attachment)).toMatch(/^data:image\/gif/);
      expect(resolve("https://avatars.githubusercontent.com/u/1")).toBe(
        "/api/asset-proxy?url=https%3A%2F%2Favatars.githubusercontent.com%2Fu%2F1&pr=octo%2Fpurr%23105",
      );
    });
  });

  it("holds a tenant attachment while the host is unknown, then proxies it on that tenant", async () => {
    const tenant = "https://acme.ghe.com/user-attachments/assets/x";
    const { result } = renderHook(() => useImageUrlResolver(), { wrapper: appRootWrapper });
    // Unknown host: never loaded from the tenant directly, though it may be the account's.
    expect(result.current(tenant)).toMatch(/^data:image\/gif/);
    act(() => {
      queryClient.setQueryData(
        authKey(),
        makeAuth({ host: "acme.ghe.com", webOrigin: "https://acme.ghe.com" }),
      );
    });
    await waitFor(() =>
      expect(result.current(tenant)).toBe(
        `/api/asset-proxy?url=${encodeURIComponent(tenant)}&pr=octo%2Fpurr%23105&acct=rev.1`,
      ),
    );
  });

  it("decides by the configured host, never the web origin, and leaves a :8443 attachment unproxied", () => {
    queryClient.setQueryData(bootKey(), {
      initialPr: null,
      currentRepo: null,
      viewer: "octocat",
      historyPolicy: "eager",
      host: "acme.ghe.com",
      webOrigin: "https://acme.ghe.com",
    });
    const resolve = renderHook(() => useImageUrlResolver(), { wrapper: queryClientWrapper }).result
      .current;
    // A standard-HTTPS tenant attachment on the account's host stays eligible; with no
    // auth answer yet, the identity it is fetched as is unknown, so it waits.
    expect(resolve("https://acme.ghe.com/user-attachments/assets/x")).toMatch(/^data:image\/gif/);

    queryClient.setQueryData(bootKey(), {
      initialPr: null,
      currentRepo: null,
      viewer: "octocat",
      historyPolicy: "eager",
      host: "ghe.example:8443",
      webOrigin: "https://ghe.example:8443",
    });
    const onPort = renderHook(() => useImageUrlResolver(), { wrapper: queryClientWrapper }).result
      .current;
    // Navigable on the origin, but never proxied: not plain HTTPS.
    expect(onPort("https://ghe.example:8443/user-attachments/assets/x")).toBe(
      "https://ghe.example:8443/user-attachments/assets/x",
    );
  });

  it("resolves a tenant attachment image to the proxy URL when the account host is that tenant", () => {
    queryClient.setQueryData(
      authKey(),
      makeAuth({ host: "acme.ghe.com", webOrigin: "https://acme.ghe.com" }),
    );
    const { result } = renderHook(() => useImageUrlResolver(), { wrapper: appRootWrapper });
    const resolve = result.current;

    // Tenant attachment on the account's tenant is routed to the asset proxy, as the
    // identity it is fetched as.
    expect(resolve("https://acme.ghe.com/user-attachments/assets/x")).toBe(
      "/api/asset-proxy?url=https%3A%2F%2Facme.ghe.com%2Fuser-attachments%2Fassets%2Fx&pr=octo%2Fpurr%23105&acct=rev.1",
    );
    // Attachment on another tenant is not proxied
    expect(resolve("https://other.ghe.com/user-attachments/assets/x")).toBe(
      "https://other.ghe.com/user-attachments/assets/x",
    );
    // github.com attachment is still proxied, anonymously: an empty `acct` names no account
    expect(resolve("https://github.com/user-attachments/assets/x")).toBe(
      "/api/asset-proxy?url=https%3A%2F%2Fgithub.com%2Fuser-attachments%2Fassets%2Fx&pr=octo%2Fpurr%23105&acct=",
    );

    // Rendered markdown <img> tag uses the proxied URL for the matching tenant
    const { html } = markdown(
      "![tenant shot](https://acme.ghe.com/user-attachments/assets/uuid)",
      undefined,
      resolve,
    );
    expect(html).toContain(
      'src="/api/asset-proxy?url=https%3A%2F%2Facme.ghe.com%2Fuser-attachments%2Fassets%2Fuuid&amp;pr=octo%2Fpurr%23105&amp;acct=rev.1"',
    );

    const { html: otherHtml } = markdown(
      "![other shot](https://other.ghe.com/user-attachments/assets/uuid)",
      undefined,
      resolve,
    );
    expect(otherHtml).toContain('src="https://other.ghe.com/user-attachments/assets/uuid"');
  });
});

describe("fetchBulkDiff", () => {
  beforeEach(() => {
    queryClient.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("produces no unhandled rejection when route answers 500 and per-file diffs still load", async () => {
    const singleDiff: DiffResponse = {
      files: [
        {
          path: "a.ts",
          displayPath: "a.ts",
          oldPath: null,
          oldBlob: "b1",
          newBlob: "b2",
          status: "modified",
          binary: false,
          hunks: [],
          additions: 0,
          deletions: 0,
        },
      ],
      revs: { left: "base", right: "head" },
      whitespaceOnly: false,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      // Bulk diff route (no path param) answers 500
      if (url.includes("/diff?") && !url.includes("path=")) {
        return new Response(JSON.stringify({ error: "git diff failed" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      // Per-file diff route answers 200
      if (url.includes("/diff?") && url.includes("path=a.ts")) {
        return new Response(JSON.stringify(singleDiff), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    let unhandled = false;
    const onUnhandled = () => {
      unhandled = true;
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const result = await fetchBulkDiff(prA, "unbound", "head", 3, false);
      expect(result).toBeNull();
      expect(unhandled).toBe(false);

      const perFileResult = await queryClient.fetchQuery(
        diffQueryOptions(prA, "unbound", "head", "a.ts", 3, false),
      );
      expect(perFileResult).toEqual(singleDiff);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("searchKey", () => {
  it("drops ctx outside context mode and includes scope, path, ws", () => {
    const contextParams: SearchParams = {
      q: "needle",
      mode: "context",
      ctx: 5,
      scope: "c1..c2",
      path: "src/file.ts",
      hideWhitespace: true,
    };
    expect(searchKey(prA, "snap-1", contextParams)).toEqual([
      "pr",
      prKey(prA),
      "search",
      "snap-1",
      "needle",
      "context",
      5,
      "c1..c2",
      "src/file.ts",
      true,
    ]);

    const diffParams: SearchParams = {
      q: "needle",
      mode: "diff",
      ctx: 5,
      scope: "head",
      path: null,
      hideWhitespace: false,
    };
    expect(searchKey(prA, "snap-1", diffParams)).toEqual([
      "pr",
      prKey(prA),
      "search",
      "snap-1",
      "needle",
      "diff",
      null,
      "head",
      null,
      false,
    ]);

    const repoParams: SearchParams = {
      q: "needle",
      mode: "repo",
      ctx: 5,
      scope: "head",
      path: "src/file.ts",
      hideWhitespace: true,
    };
    expect(searchKey(prA, "snap-1", repoParams)).toEqual([
      "pr",
      prKey(prA),
      "search",
      "snap-1",
      "needle",
      "repo",
      null,
      "head",
      "src/file.ts",
      null,
    ]);
  });
});

describe("useSearch", () => {
  beforeEach(() => {
    resetUi({ pr: prA, tabs: [prA] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requests /search with query parameters, omitting head scope, null path, and false ws", async () => {
    const payload = makeSearchResponse([]);
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload))));
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(sessionKey(prA), makeSession({ snapshotId: "snap-1" }));
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(
      () =>
        useSearch(
          {
            q: "needle",
            mode: "diff",
            ctx: 3,
            scope: "head",
            path: null,
            hideWhitespace: false,
          },
          true,
        ),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = (fetchMock.mock.calls as unknown[][])[0]!;
    const calledUrl = new URL(String(firstCall[0]), "http://localhost");
    expect(calledUrl.pathname).toBe(`/api/pr/${prA.owner}/${prA.repo}/${prA.number}/search`);
    expect(calledUrl.searchParams.get("snapshot")).toBe("snap-1");
    expect(calledUrl.searchParams.get("q")).toBe("needle");
    expect(calledUrl.searchParams.get("mode")).toBe("diff");
    expect(calledUrl.searchParams.has("ctx")).toBe(false);
    expect(calledUrl.searchParams.has("scope")).toBe(false);
    expect(calledUrl.searchParams.has("path")).toBe(false);
    expect(calledUrl.searchParams.has("ws")).toBe(false);
  });

  it("includes ctx in context mode, non-head scope, path, and ws=hide when hidden", async () => {
    const payload = makeSearchResponse([]);
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload))));
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(sessionKey(prA), makeSession({ snapshotId: "snap-1" }));
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(
      () =>
        useSearch(
          {
            q: "needle",
            mode: "context",
            ctx: 7,
            scope: "c1..c2",
            path: "web/src/a.ts",
            hideWhitespace: true,
          },
          true,
        ),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = (fetchMock.mock.calls as unknown[][])[0]!;
    const calledUrl = new URL(String(firstCall[0]), "http://localhost");
    expect(calledUrl.pathname).toBe(`/api/pr/${prA.owner}/${prA.repo}/${prA.number}/search`);
    expect(calledUrl.searchParams.get("snapshot")).toBe("snap-1");
    expect(calledUrl.searchParams.get("q")).toBe("needle");
    expect(calledUrl.searchParams.get("mode")).toBe("context");
    expect(calledUrl.searchParams.get("ctx")).toBe("7");
    expect(calledUrl.searchParams.get("scope")).toBe("c1..c2");
    expect(calledUrl.searchParams.get("path")).toBe("web/src/a.ts");
    expect(calledUrl.searchParams.get("ws")).toBe("hide");
  });

  it("omits ws parameter in repo mode even when hideWhitespace is true", async () => {
    const payload = makeSearchResponse([]);
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload))));
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(sessionKey(prA), makeSession({ snapshotId: "snap-1" }));
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(
      () =>
        useSearch(
          {
            q: "needle",
            mode: "repo",
            ctx: 3,
            scope: "head",
            path: null,
            hideWhitespace: true,
          },
          true,
        ),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = (fetchMock.mock.calls as unknown[][])[0]!;
    const calledUrl = new URL(String(firstCall[0]), "http://localhost");
    expect(calledUrl.searchParams.get("snapshot")).toBe("snap-1");
    expect(calledUrl.searchParams.has("ws")).toBe(false);
  });
});

const actingOf = (userId: string, revision: string) => ({
  userId,
  login: userId,
  revision,
  notice: null,
  choices: [],
});
const answer = (body: unknown, revision?: string): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json",
      ...(revision === undefined ? {} : { "x-purr-account": revision }),
    },
  });
const intent = {
  scope: "head",
  revs: { base: "b", head: "h" },
  headRevs: { base: "b", head: "h" },
  change: { kind: "check" as const, verdicts: new Map([["a.ts", true]]) },
  seq: 1,
};
const queued = (ref: PrRefPayload) => {
  let outcome: WriteOutcome<unknown> | null = null;
  void enqueue(ref, {
    intent,
    send: () => new Promise<never>(() => {}),
    landed: () => {},
  }).then((settled) => {
    outcome = settled;
  });
  return () => outcome;
};
const pending = (ref: PrRefPayload) => {
  const mutation = queryClient.getMutationCache().build(queryClient, {
    mutationKey: [...reviewKey(ref), "write"],
    mutationFn: () => new Promise<never>(() => {}),
  });
  void mutation.execute(undefined).catch(() => {});
  return () =>
    queryClient
      .getMutationCache()
      .find({ predicate: (m) => m.mutationId === mutation.mutationId }) !== undefined;
};

describe("a global account change across identities", () => {
  const work: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };
  const home: PrRefPayload = { owner: "octo", repo: "purr", number: 8 };
  let uninstall: (() => void) | undefined;
  beforeEach(async () => {
    uninstall = installPrScope();
    resetUi({ pr: null, tabs: [] });
    resetReviewQueue();
    await setAccountRevision("rev-1");
    // #7 is served by the default account (its revision is the global one), #8 by another identity.
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const path =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (path === "/api/pr/octo/purr/7/acting")
          return Promise.resolve(answer(actingOf("u-me", "rev-1"), "rev-1"));
        if (path === "/api/pr/octo/purr/8/acting")
          return Promise.resolve(answer(actingOf("u-home", "rev-home"), "rev-home"));
        return Promise.resolve(answer({}));
      }),
    );
    await ensureActing(work);
    await ensureActing(home);
  });
  afterEach(() => {
    uninstall?.();
    resetReviewQueue();
    resetAccountRevisionForTests();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("a global revision change keeps another identity's pending mutation and queued intents", async () => {
    const homeReview = reviewKey(home);
    queryClient.setQueryData(homeReview, { reviews: [] });
    queryClient.setQueryData(sessionKey(home), makeSession());
    markElsewhere(home, "pin-1");
    const mutation = pending(home);
    const intentOutcome = queued(home);
    const generation = reviewGeneration(home);
    await setAccountRevision("rev-2");
    await handleAccountRevisionChange();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mutation()).toBe(true);
    expect(intentOutcome()).toBeNull();
    expect(queryClient.getQueryData(homeReview)).toBeDefined();
    expect(reviewGeneration(home)).toBe(generation);
    expect(elsewhere(home)).not.toBeNull();
  });

  it("a global revision change resets a PR served by the default account", async () => {
    const workReview = reviewKey(work);
    queryClient.setQueryData(workReview, { reviews: [] });
    const mutation = pending(work);
    const intentOutcome = queued(work);
    await setAccountRevision("rev-2");
    await handleAccountRevisionChange();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mutation()).toBe(false);
    expect(intentOutcome()).toMatchObject({ kind: "refused", code: "account-changed" });
    expect(queryClient.getQueryState(workReview)).toBeUndefined();
  });
});
