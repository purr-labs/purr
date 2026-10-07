// The stack refresh mechanism (design §2.2): forgetting a key set's identity
// answer and re-arming useTabIdentities's next pass to re-ask for it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook, waitFor, act } from "@testing-library/react";
import { createElement } from "react";
import type { ReactElement, ReactNode } from "react";
import type {
  PrActivityPayload,
  PrIdentitiesPayload,
  PrIdentity,
  PrRefPayload,
  SessionPayload,
} from "@purr/api-types";
import { queryClient } from "./queryClient.ts";

import { makeSession, resetUi } from "./test/fixtures.tsx";
import {
  activityKey,
  bumpReviewWriteGen,
  diffQueryOptions,
  identityQueryKey,
  identityRequestParam,
  prKey,
  refreshIdentities,
  resetReviewWriteGens,
  resetTabIdentityAttempts,
  sessionKey,
  sessionQueryOptions,
  useImageUrlResolver,
  useStackIdentityRefresh,
  useTabIdentities,
} from "./queries.ts";
import { openTab, prTabKey } from "./store.ts";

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
    resetReviewWriteGens();
  });

  it("keeps the cache over an answer a review write overtook, and reads again", async () => {
    const cached = makeSession({ head: "after-write" });
    const stale = makeSession({ head: "before-write" });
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
    await waitFor(() => expect(release).toBeDefined());
    bumpReviewWriteGen(prA);
    release?.();
    expect((await read).head).toBe("after-write");
    expect(queryClient.getQueryData<SessionPayload>(sessionKey(prA))?.head).toBe("after-write");
    await waitFor(() =>
      expect(queryClient.getQueryState(sessionKey(prA))?.isInvalidated).toBe(true),
    );
  });

  it("adopts an answer no review write overtook", async () => {
    queryClient.setQueryData(sessionKey(prA), makeSession({ head: "old" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({ ok: true, json: () => Promise.resolve(makeSession({ head: "new" })) }),
      ),
    );
    const read = await queryClient.fetchQuery({ ...sessionQueryOptions(prA), staleTime: 0 });
    expect(read.head).toBe("new");
    expect(queryClient.getQueryState(sessionKey(prA))?.isInvalidated).toBe(false);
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

describe("useImageUrlResolver", () => {
  it("routes GitHub attachment and user-content hosts to proxy, but rejects subdomains of github.com", () => {
    const { result } = renderHook(() => useImageUrlResolver());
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
});
