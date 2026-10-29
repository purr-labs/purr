// The stack refresh mechanism (design §2.2): forgetting a key set's identity
// answer and re-arming useTabIdentities's next pass to re-ask for it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { render, renderHook, waitFor, act } from "@testing-library/react";
import { createElement } from "react";
import type { ReactElement, ReactNode } from "react";
import type {
  CarryOverEntry,
  DiffResponse,
  PrActivityPayload,
  PrIdentitiesPayload,
  PrIdentity,
  PrRefPayload,
  SessionPayload,
} from "@purr/api-types";
import { queryClient } from "./queryClient.ts";
import { need, resetReviewReads } from "./lib/reviewReads.ts";
import { resetReviewOwners, seeEpoch } from "./lib/reviewOwners.ts";

import { makeRangeView, makeSearchResponse, makeSession, resetUi } from "./test/fixtures.tsx";
import {
  activityKey,
  adoptServerSession,
  diffQueryOptions,
  fetchBulkDiff,
  identityQueryKey,
  identityRequestParam,
  marksKey,
  marksQueryOptions,
  prKey,
  rangeViewKey,
  rangeViewQuery,
  refreshIdentities,
  resetTabIdentityAttempts,
  searchKey,
  sessionKey,
  sessionQueryOptions,
  useImageUrlResolver,
  useSearch,
  useStackIdentityRefresh,
  useTabIdentities,
} from "./queries.ts";
import type { SearchParams } from "./queries.ts";
import { markdown } from "./markdown.ts";
import { openTab, prTabKey, useUi } from "./store.ts";
import { SupersededAnswer } from "./lib/adoption.ts";

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 105 };

const Host = ({ tabs }: { tabs: PrRefPayload[] }): ReactNode => {
  useTabIdentities(tabs);
  return null;
};

const identityRequests = (fetchMock: { mock: { calls: unknown[][] } }): string[] =>
  fetchMock.mock.calls
    .map((call) => (typeof call[0] === "string" ? call[0] : ""))
    .filter((url) => url.startsWith("/api/prs/identity"));

describe("refreshIdentities", () => {
  beforeEach(() => {
    resetUi({ pr: prA, tabs: [prA] });
    resetTabIdentityAttempts();
  });

  afterEach(() => vi.restoreAllMocks());

  it("re-arms a key already marked attempted, so the next render re-asks", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            identities: { [prTabKey(prA)]: { title: "A", asOf: new Date().toISOString() } },
            remote: { status: "ok" },
          } satisfies PrIdentitiesPayload),
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const wrapper = ({ children }: { children: ReactNode }): ReactElement =>
      createElement(QueryClientProvider, { client }, children);

    const { rerender } = render(createElement(Host, { tabs: [prA] }), { wrapper });
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(1));

    // A second render with the SAME tabs must not re-ask — the tab is
    // already marked attempted.
    rerender(createElement(Host, { tabs: [prA] }));
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(1));

    refreshIdentities(client, [prTabKey(prA)]);
    rerender(createElement(Host, { tabs: [prA] }));
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(2));
    expect(client.getQueryData(identityQueryKey(identityRequestParam([prTabKey(prA)])))).toEqual({
      identities: { [prTabKey(prA)]: { title: "A", asOf: expect.any(String) } },
      remote: { status: "ok" },
    });
  });

  it("an empty key list is a no-op", () => {
    const client = new QueryClient();
    const before = client.getQueryCache().getAll().length;
    refreshIdentities(client, []);
    expect(client.getQueryCache().getAll().length).toBe(before);
  });
});

const prB: PrRefPayload = { owner: "octo", repo: "purr", number: 128 };

const stackIdentity = (position: number): PrIdentity => ({
  title: `layer ${position}`,
  asOf: "2026-09-15T00:00:00Z",
  stack: { number: 131, size: 25, position, baseRefName: "main", layers: [] },
});

/** Both stack-refresh tests share this shape: two open tabs in the same
 * stack, a healthy cached identity answer already sitting in the query
 * cache (so "it got evicted" is a real, observable signal), plus whatever
 * `seed` primes before the hook first mounts. */
const renderStackRefresh = (seed: (client: QueryClient) => void): { client: QueryClient } => {
  resetUi({
    pr: prA,
    tabs: [prA, prB],
    identities: { [prTabKey(prA)]: stackIdentity(23), [prTabKey(prB)]: stackIdentity(24) },
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(identityQueryKey(identityRequestParam([prTabKey(prA), prTabKey(prB)])), {
    identities: {},
    remote: { status: "ok" },
  } satisfies PrIdentitiesPayload);
  seed(client);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement =>
    createElement(QueryClientProvider, { client }, children);
  renderHook(() => useStackIdentityRefresh(), { wrapper });
  expect(client.getQueryCache().findAll({ queryKey: ["pr-identity"] })).toHaveLength(1);
  return { client };
};

describe("useStackIdentityRefresh", () => {
  beforeEach(() => resetTabIdentityAttempts());

  it("trigger 1: a fresher active-tab session re-arms every open sibling in its stack", async () => {
    const { client } = renderStackRefresh((seeded) =>
      seeded.setQueryData(sessionKey(prA), makeSession(), { updatedAt: Date.now() - 60_000 }),
    );
    // The refresh success path lands a fresh session.
    act(() => {
      client.setQueryData(sessionKey(prA), makeSession(), { updatedAt: Date.now() });
    });
    await waitFor(() =>
      expect(client.getQueryCache().findAll({ queryKey: ["pr-identity"] })).toHaveLength(0),
    );
  });

  it("trigger 1: the per-PR baseline is not shared across an active-tab switch", async () => {
    const { client } = renderStackRefresh((seeded) =>
      seeded.setQueryData(sessionKey(prA), makeSession(), { updatedAt: 1_000 }),
    );

    // prB's session already has a LARGER `dataUpdatedAt` than prA's baseline,
    // but this is B's FIRST sighting — switching to it must bootstrap B's own
    // watermark, not compare against A's leftover one (which would fire
    // spuriously here).
    client.setQueryData(sessionKey(prB), makeSession(), { updatedAt: 50_000 });
    act(() => {
      openTab(prB);
    });
    // Give any (wrongly) scheduled effect a tick to run, then confirm nothing fired.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.getQueryCache().findAll({ queryKey: ["pr-identity"] })).toHaveLength(1);

    // NOW a genuine rebuild of B (a later, larger timestamp) must fire for
    // B's stack.
    act(() => {
      client.setQueryData(sessionKey(prB), makeSession(), { updatedAt: 60_000 });
    });
    await waitFor(() =>
      expect(client.getQueryCache().findAll({ queryKey: ["pr-identity"] })).toHaveLength(0),
    );
  });

  it("trigger 2: a state/commits event on a stacked tab re-arms the whole group", async () => {
    const quiet: PrActivityPayload = {
      updatedAt: "2026-09-15T00:00:00Z",
      headOid: "aaa",
      checksOverall: "none",
      events: [],
    };
    const { client } = renderStackRefresh((seeded) =>
      seeded.setQueryData(activityKey([prA, prB]), {
        [prTabKey(prA)]: quiet,
        [prTabKey(prB)]: quiet,
      }),
    );
    act(() => {
      client.setQueryData(activityKey([prA, prB]), {
        [prTabKey(prA)]: quiet,
        [prTabKey(prB)]: {
          ...quiet,
          updatedAt: "2026-09-15T00:05:00Z",
          events: [{ type: "state", at: "2026-09-15T00:05:00Z", from: "OPEN", to: "MERGED" }],
        },
      });
    });
    await waitFor(() =>
      expect(client.getQueryCache().findAll({ queryKey: ["pr-identity"] })).toHaveLength(0),
    );
  });

  it("a lower layer's queue event re-arms the whole group (async-merge §3.10)", async () => {
    const quiet: PrActivityPayload = {
      updatedAt: "2026-09-15T00:00:00Z",
      headOid: "aaa",
      checksOverall: "none",
      events: [],
    };
    const { client } = renderStackRefresh((seeded) =>
      seeded.setQueryData(activityKey([prA, prB]), {
        [prTabKey(prA)]: quiet,
        [prTabKey(prB)]: quiet,
      }),
    );
    const summary = { queued: true, position: 1, autoMerge: false };
    act(() => {
      client.setQueryData(activityKey([prA, prB]), {
        [prTabKey(prA)]: {
          ...quiet,
          events: [
            {
              type: "queue",
              at: "2026-09-15T00:05:00Z",
              from: summary,
              to: { ...summary, queued: false, position: null },
            },
          ],
        },
        [prTabKey(prB)]: quiet,
      });
    });
    await waitFor(() =>
      expect(client.getQueryCache().findAll({ queryKey: ["pr-identity"] })).toHaveLength(0),
    );
  });

  it("a non-stack tab's activity events never trigger a refresh", async () => {
    const quiet: PrActivityPayload = {
      updatedAt: "2026-09-15T00:00:00Z",
      headOid: "aaa",
      checksOverall: "none",
      events: [],
    };
    resetUi({ pr: prA, tabs: [prA, prB], identities: {} });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(identityQueryKey(identityRequestParam([prTabKey(prA), prTabKey(prB)])), {
      identities: {},
      remote: { status: "ok" },
    } satisfies PrIdentitiesPayload);
    client.setQueryData(activityKey([prA, prB]), {
      [prTabKey(prA)]: quiet,
      [prTabKey(prB)]: quiet,
    });
    const wrapper = ({ children }: { children: ReactNode }): ReactElement =>
      createElement(QueryClientProvider, { client }, children);
    renderHook(() => useStackIdentityRefresh(), { wrapper });
    expect(client.getQueryCache().findAll({ queryKey: ["pr-identity"] })).toHaveLength(1);

    act(() => {
      client.setQueryData(activityKey([prA, prB]), {
        [prTabKey(prA)]: quiet,
        [prTabKey(prB)]: {
          ...quiet,
          updatedAt: "2026-09-15T00:05:00Z",
          events: [{ type: "commits", at: "2026-09-15T00:05:00Z", from: "aaa", to: "bbb" }],
        },
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.getQueryCache().findAll({ queryKey: ["pr-identity"] })).toHaveLength(1);
  });
});

describe("the session query", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("keeps the cache over an answer a review write overtook", async () => {
    vi.useFakeTimers();
    try {
      resetReviewReads();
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

  it("a session server answering below the cached stamp is read with backoff, not every second", async () => {
    vi.useFakeTimers();
    try {
      resetReviewReads();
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
      expect(gets.length).toBe(5);
      const gaps = gets.slice(1).map((t, i) => t - gets[i]!);
      expect(gaps).toEqual([1000, 2000, 5000, 10000]);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a refused session answer with no need outstanding reads nothing more", async () => {
    vi.useFakeTimers();
    try {
      resetReviewReads();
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
    queryClient.setQueryData(rangeViewKey(prA, scope), cached);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(older) })),
    );
    const read = await queryClient.fetchQuery({ ...rangeViewQuery(prA, scope), staleTime: 0 });
    expect(read.stamp.revision).toBe(5);
    expect(queryClient.getQueryData(rangeViewKey(prA, scope))).toBe(cached);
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
      queryClient.setQueryData(marksKey(prA, "head"), cachedMarks);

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

      await queryClient.fetchQuery({ ...marksQueryOptions(prA, "head"), staleTime: 0 });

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
      resetReviewReads();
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

  it("an adopted server session invalidates search queries for the PR", () => {
    queryClient.clear();
    resetReviewReads();
    resetReviewOwners();
    seeEpoch(prA, 1);
    const cached = makeSession({ stamp: { epoch: 1, revision: 1 } });
    queryClient.setQueryData(sessionKey(prA), cached);

    const searchK = ["search", prKey(prA), "query", "diff", null, "head", null, false] as const;
    queryClient.setQueryData(searchK, makeSearchResponse([]));
    expect(queryClient.getQueryState(searchK)?.isInvalidated).toBe(false);

    const higherEpoch = makeSession({ stamp: { epoch: 2, revision: 1 } });
    adoptServerSession(queryClient, prA, higherEpoch);

    expect(queryClient.getQueryState(searchK)?.isInvalidated).toBe(true);
  });

  it("retries SupersededAnswer and owner_changed up to 5 times with backoff", () => {
    const sessionOpts = sessionQueryOptions(prA);
    const rangeOpts = rangeViewQuery(prA, "c111..c222");
    const marksOpts = marksQueryOptions(prA, "head");

    const err = new SupersededAnswer();
    expect(sessionOpts.retry(0, err)).toBe(true);
    expect(sessionOpts.retry(4, err)).toBe(true);
    expect(sessionOpts.retry(5, err)).toBe(false);
    expect(sessionOpts.retryDelay(2)).toBe(1000);

    expect(rangeOpts.retry(0, err)).toBe(true);
    expect(rangeOpts.retry(5, err)).toBe(false);
    expect(rangeOpts.retryDelay(1)).toBe(500);

    expect(marksOpts.retry(0, err)).toBe(true);
    expect(marksOpts.retry(5, err)).toBe(false);
    expect(marksOpts.retryDelay(0)).toBe(250);
  });
});

describe("diffQueryOptions", () => {
  it("names the same cache entry useDiff reads", () => {
    const ref: PrRefPayload = { owner: "o", repo: "r", number: 7 };
    expect(diffQueryOptions(ref, "head", "a.ts", 3, false).queryKey).toEqual([
      "diff",
      prKey(ref),
      "head",
      "a.ts",
      3,
      false,
    ]);
  });
});

const queryClientWrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

describe("useImageUrlResolver", () => {
  beforeEach(() => {
    queryClient.clear();
  });

  it("routes GitHub attachment and user-content hosts to proxy, but rejects subdomains of github.com", () => {
    const { result } = renderHook(() => useImageUrlResolver(), { wrapper: queryClientWrapper });
    const resolve = result.current;

    expect(resolve("https://sub.github.com/user-attachments/assets/x")).toBe(
      "https://sub.github.com/user-attachments/assets/x",
    );
    expect(resolve("https://github.com/user-attachments/assets/x")).toBe(
      "/api/asset-proxy?url=https%3A%2F%2Fgithub.com%2Fuser-attachments%2Fassets%2Fx",
    );
    expect(resolve("https://private-user-images.githubusercontent.com/x")).toBe(
      "/api/asset-proxy?url=https%3A%2F%2Fprivate-user-images.githubusercontent.com%2Fx",
    );
  });

  it("resolves a tenant attachment image to the proxy URL when the account host is that tenant", () => {
    queryClient.setQueryData(["boot"], {
      initialPr: null,
      currentRepo: null,
      viewer: "octocat",
      historyPolicy: "eager",
      host: "acme.ghe.com",
    });
    const { result } = renderHook(() => useImageUrlResolver(), { wrapper: queryClientWrapper });
    const resolve = result.current;

    // Tenant attachment on the account's tenant is routed to asset proxy
    expect(resolve("https://acme.ghe.com/user-attachments/assets/x")).toBe(
      "/api/asset-proxy?url=https%3A%2F%2Facme.ghe.com%2Fuser-attachments%2Fassets%2Fx",
    );
    // Attachment on another tenant is not proxied
    expect(resolve("https://other.ghe.com/user-attachments/assets/x")).toBe(
      "https://other.ghe.com/user-attachments/assets/x",
    );
    // github.com attachment is still proxied (anonymously)
    expect(resolve("https://github.com/user-attachments/assets/x")).toBe(
      "/api/asset-proxy?url=https%3A%2F%2Fgithub.com%2Fuser-attachments%2Fassets%2Fx",
    );

    // Rendered markdown <img> tag uses the proxied URL for the matching tenant
    const html = markdown(
      "![tenant shot](https://acme.ghe.com/user-attachments/assets/uuid)",
      undefined,
      resolve,
    );
    expect(html).toContain(
      'src="/api/asset-proxy?url=https%3A%2F%2Facme.ghe.com%2Fuser-attachments%2Fassets%2Fuuid"',
    );

    const otherHtml = markdown(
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
      const result = await fetchBulkDiff(prA, "head", 3, false);
      expect(result).toBeNull();
      expect(unhandled).toBe(false);

      const perFileResult = await queryClient.fetchQuery(
        diffQueryOptions(prA, "head", "a.ts", 3, false),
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
    expect(searchKey(prA, contextParams)).toEqual([
      "search",
      prKey(prA),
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
    expect(searchKey(prA, diffParams)).toEqual([
      "search",
      prKey(prA),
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
    expect(searchKey(prA, repoParams)).toEqual([
      "search",
      prKey(prA),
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
    expect(calledUrl.searchParams.has("ws")).toBe(false);
  });
});
