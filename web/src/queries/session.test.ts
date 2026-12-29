import { beforeEach, describe, expect, it, vi } from "vitest";
import { prApiPath, type ArtifactsPayload, type PrRefPayload } from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import { makeCommit, makeRangeView, makeSession, resetUi, testRef } from "../test/fixtures.tsx";
import { identityPrefix, rangeViewKey, prKey } from "./keys.ts";
import { createElement, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { useUi } from "../store.ts";
import { renderHook, act } from "@testing-library/react";
import {
  sessionQuery,
  useSnapshotId,
  useCachedSession,
  useConsumerSession,
  useRangeViews,
  SessionContext,
} from "./session.ts";
import { useDiffShapes } from "./diff.ts";
import { artifactsNewestQuery, artifactsQuery } from "./artifacts.ts";
import { rangeViewQuery, useRangeViewFailed } from "./range.ts";
import { markPrefetchedRangeScope } from "../lib/reviewDemand.ts";
import { refreshPr } from "../actions.ts";
import { elsewhere, onSnapshotChanged } from "./snapshot.ts";
import { cachedSession, nextEpoch } from "../queries.ts";
import { scopeResolutionOf } from "../lib/scope.ts";
import { createProductionHarness, singleIdentityActing } from "../test/productionHarness.tsx";
import { TEST_HOST } from "../test/hosts.ts";

const fixtureRef: PrRefPayload = testRef(42);

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

describe("session query definition and lifecycle adoption", () => {
  beforeEach(() => {
    nextEpoch(TEST_HOST);
    queryClient.clear();
    resetUi({ pr: fixtureRef, scope: "head" });
    vi.restoreAllMocks();
  });

  it("C2-bootstrap-no-param: session bootstrap fetch sends no snapshot parameter", async () => {
    let requestedUrl = "";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string | URL) => {
        requestedUrl = url.toString();
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({ ...makeSession(), snapshotId: "snap-bootstrap" }),
          text: async () => JSON.stringify({ ...makeSession(), snapshotId: "snap-bootstrap" }),
        };
      }),
    );

    expect(queryClient.getQueryData(sessionQuery(fixtureRef).queryKey)).toBeUndefined();
    await queryClient.fetchQuery(sessionQuery(fixtureRef));

    expect(requestedUrl).toMatch(/\/session$/);
    expect(requestedUrl).not.toContain("snapshot=");

    const { result } = renderHook(() => useSnapshotId(fixtureRef), { wrapper });
    expect(result.current).toBe("snap-bootstrap");
  });

  it("an answer for a background tab a link opened by its locator alone gives it its details", async () => {
    const other = testRef(43);
    resetUi({ pr: fixtureRef, tabs: [fixtureRef, { locator: other.locator }], scope: "head" });
    const body = makeSession({ ref: other });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => body,
        text: async () => JSON.stringify(body),
      })),
    );
    await queryClient.fetchQuery(sessionQuery({ locator: other.locator }));
    expect(useUi.getState().tabs).toEqual([fixtureRef, other]);
    expect(useUi.getState().pr).toEqual(fixtureRef);
  });

  it("C2-refetch-sends-pin: session refetch with cached snapshot sends pinned snapshotId", async () => {
    let requestedUrl = "";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string | URL) => {
        requestedUrl = url.toString();
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({ ...makeSession(), snapshotId: "snap-pinned" }),
          text: async () => JSON.stringify({ ...makeSession(), snapshotId: "snap-pinned" }),
        };
      }),
    );

    // Seed session with a pinned snapshotId
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, {
      ...makeSession(),
      snapshotId: "snap-pinned",
    });

    await queryClient.fetchQuery({ ...sessionQuery(fixtureRef), staleTime: 0 });

    expect(requestedUrl).toContain("/session?snapshot=snap-pinned");
  });

  it("holds a snapshot event before posting this window's refresh", async () => {
    let posted = false;
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "snap-old" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string | URL, init?: RequestInit) => {
        if (url.toString().includes("/refresh") && init?.method === "POST") {
          posted = true;
          onSnapshotChanged({ ...fixtureRef, snapshotId: "snap-new" });
          expect(elsewhere(fixtureRef)).toBeNull();
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ ...makeSession(), snapshotId: "snap-new" }),
        };
      }),
    );
    await refreshPr(fixtureRef, false, { quiet: true });
    expect(posted).toBe(true);
    expect(elsewhere(fixtureRef)).toBeNull();
  });

  it("refreshPr invalidates identityPrefix so stack membership updates in the session switcher", async () => {
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "snap-old" }),
    );
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ ...makeSession(), snapshotId: "snap-stack-refresh" }),
      })),
    );
    try {
      await refreshPr(fixtureRef, false, { quiet: true });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: identityPrefix() });
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  describe("artifact lists follow session replacement", () => {
    const listUrls = (fetchMock: ReturnType<typeof vi.fn>): string[] =>
      fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/artifacts"));

    /** A refresh answering `next`, with the reader's two lists cached and observed. */
    const refreshWithListsOpen = async (
      next: Partial<ReturnType<typeof makeSession>>,
      prev: Partial<ReturnType<typeof makeSession>> = {},
    ) => {
      queryClient.setQueryData(
        sessionQuery(fixtureRef).queryKey,
        makeSession({ snapshotId: "snap-a", head: "a".repeat(40), ...prev }),
      );
      const scoped = artifactsQuery(fixtureRef, "head");
      const newest = artifactsNewestQuery(fixtureRef);
      const lists = [scoped.queryKey, newest.queryKey];
      const listed: ArtifactsPayload = {
        commit: "a".repeat(40),
        displayedHead: "a".repeat(40),
        artifacts: [],
        truncated: false,
      };
      for (const key of lists) queryClient.setQueryData(key, listed);
      const unsubscribe = [
        new QueryObserver(queryClient, { ...scoped, staleTime: Infinity }).subscribe(() => {}),
        new QueryObserver(queryClient, { ...newest, staleTime: Infinity }).subscribe(() => {}),
      ];
      const fetchMock = vi.fn(async (url: string | URL) => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () =>
          String(url).includes("/artifacts") ? listed : { ...makeSession(), ...next },
      }));
      vi.stubGlobal("fetch", fetchMock);
      try {
        await refreshPr(fixtureRef, false, { quiet: true });
        await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
      } finally {
        for (const stop of unsubscribe) stop();
      }
      return { fetchMock, lists };
    };

    it("a refresh that adopts a new head reads the shown artifact lists again", async () => {
      const { fetchMock } = await refreshWithListsOpen({
        snapshotId: "snap-b",
        head: "b".repeat(40),
      });
      expect(listUrls(fetchMock).toSorted()).toEqual([
        expect.stringMatching(/\/artifacts\/newest$/),
        expect.stringMatching(/\/artifacts\?scope=head$/),
      ]);
    });

    it("a refresh that adopts a new snapshot at the same head reads them again too", async () => {
      const { fetchMock } = await refreshWithListsOpen({
        snapshotId: "snap-b",
        head: "a".repeat(40),
      });
      expect(listUrls(fetchMock)).toHaveLength(2);
    });

    it("a refresh whose commit list finished paging, same head and snapshot, reads them again", async () => {
      // Paging completes with the snapshot kept (`keepSnapshotId`): the server judged versions
      // against an incomplete list (`unknown-commit`), and judges them against the whole one now.
      const first = [makeCommit({ oid: "c1" })];
      const { fetchMock } = await refreshWithListsOpen(
        {
          snapshotId: "snap-a",
          head: "a".repeat(40),
          commits: [...first, makeCommit({ oid: "c2" })],
          commitsLoading: false,
          commitsTotal: 2,
        },
        { commits: first, commitsLoading: true, commitsTotal: 2 },
      );
      expect(listUrls(fetchMock)).toHaveLength(2);
    });

    it("a refresh whose failed paging completed on a retry reads them again too", async () => {
      // A failed page and its retry both answer `commitsLoading: false` to a reader that missed
      // the retry's loading state: the list growing is what says it completed.
      const first = [makeCommit({ oid: "c1" })];
      const { fetchMock } = await refreshWithListsOpen(
        {
          snapshotId: "snap-a",
          head: "a".repeat(40),
          commits: [...first, makeCommit({ oid: "c2" })],
          commitsTotal: 2,
        },
        { commits: first, commitsTotal: 2 },
      );
      expect(listUrls(fetchMock)).toHaveLength(2);
    });

    it("a first list read still in flight on the old head is dropped and read again after a refresh", async () => {
      // Nothing cached yet, so TanStack would reuse the running read (cancelRefetch cancels only
      // a query that has data) and its old-head answer would clear the invalidation.
      queryClient.setQueryData(
        sessionQuery(fixtureRef).queryKey,
        makeSession({ snapshotId: "snap-a", head: "a".repeat(40) }),
      );
      const listedAt = (head: string): ArtifactsPayload => ({
        commit: head,
        displayedHead: head,
        artifacts: [],
        truncated: false,
      });
      const oldHead = "a".repeat(40);
      const newHead = "b".repeat(40);
      const heldReads: Array<() => void> = [];
      const fetchMock = vi.fn(async (url: string | URL) => {
        const isList = String(url).includes("/artifacts");
        // The first read of each list answers for the old head, and only when released.
        const held = isList && heldReads.length < 2;
        if (held) await new Promise<void>((resolve) => heldReads.push(resolve));
        const head = held ? oldHead : newHead;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () =>
            isList ? listedAt(head) : makeSession({ snapshotId: "snap-b", head: newHead }),
        };
      });
      vi.stubGlobal("fetch", fetchMock);
      const scoped = artifactsQuery(fixtureRef, "head");
      const newest = artifactsNewestQuery(fixtureRef);
      const lists = [scoped.queryKey, newest.queryKey];
      const unsubscribe = [
        new QueryObserver(queryClient, { ...scoped, staleTime: Infinity }).subscribe(() => {}),
        new QueryObserver(queryClient, { ...newest, staleTime: Infinity }).subscribe(() => {}),
      ];
      try {
        await vi.waitFor(() => expect(heldReads).toHaveLength(2));
        // The refresh joins the shown reads it invalidated, so it settles only once they answer.
        const refreshed = refreshPr(fixtureRef, false, { quiet: true });
        await vi.waitFor(() =>
          expect(queryClient.getQueryData(sessionQuery(fixtureRef).queryKey)?.head).toBe(newHead),
        );
        for (const release of heldReads) release();
        await refreshed;
        await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
      } finally {
        for (const stop of unsubscribe) stop();
      }
      expect(listUrls(fetchMock)).toHaveLength(4);
      for (const key of lists) {
        expect(queryClient.getQueryData<ArtifactsPayload>(key)?.displayedHead).toBe(newHead);
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
      }
    });

    it("a refresh that keeps the head and snapshot leaves the artifact lists alone", async () => {
      const { fetchMock, lists } = await refreshWithListsOpen({
        snapshotId: "snap-a",
        head: "a".repeat(40),
      });
      expect(listUrls(fetchMock)).toEqual([]);
      for (const key of lists) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    });
  });

  it("C5-aggregate-ranges-gc-after-panel-close: range observer count drops to 0 when scope panel closes, collected after gcTime", async () => {
    const harness = createProductionHarness();
    try {
      const scope = "since:abcd";
      act(() => {
        useUi.setState({ pr: fixtureRef, scope });
      });

      harness.client.setQueryData(
        sessionQuery(fixtureRef).queryKey,
        makeSession({ snapshotId: "snap-c5" }),
      );
      harness.client.setQueryData(
        rangeViewKey(fixtureRef, "snap-c5", scope, "shown"),
        makeRangeView({ from: "abcd", to: "head-sha" }),
      );

      const { unmount, rerender } = renderHook(() => useCachedSession(fixtureRef), {
        wrapper: harness.wrapper,
      });

      const query = harness.client.getQueryCache().find({
        queryKey: rangeViewKey(fixtureRef, "snap-c5", scope, "shown"),
      });
      expect(query).toBeDefined();
      expect(query?.getObserversCount()).toBeGreaterThanOrEqual(1);

      // Switch scope away from the since scope (closing/leaving that panel scope)
      act(() => {
        useUi.setState({ scope: "head" });
      });
      rerender();

      expect(query?.getObserversCount()).toBe(0);

      // Advance timers past gcTime (5 minutes)
      await harness.advance(5 * 60 * 1000 + 1000);

      // Entry is collected by GC
      const afterGc = harness.client.getQueryCache().find({
        queryKey: rangeViewKey(fixtureRef, "snap-c5", scope, "shown"),
      });
      expect(afterGc).toBeUndefined();
      unmount();
    } finally {
      harness.cleanup();
    }
  });

  it("aggregate observers do not import unobserved closed scopes", () => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    queryClient.setQueryData(
      rangeViewKey(fixtureRef, "A", "since:closed", "shown"),
      makeRangeView(),
    );
    const h = renderHook(() => useRangeViews(fixtureRef), { wrapper });
    expect(h.result.current["since:closed"]).toBeUndefined();
    h.unmount();
  });

  it("a cache-only aggregate re-renders when the session lands after mount", async () => {
    const scope = `since:${"a".repeat(40)}`;
    resetUi({ pr: fixtureRef, scope });
    queryClient.setQueryData(rangeViewKey(fixtureRef, "A", scope, "shown"), makeRangeView());
    const h = renderHook(() => useRangeViews(fixtureRef, { enabled: false }), { wrapper });
    expect(h.result.current[scope]).toBeUndefined();
    await act(async () => {
      queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(h.result.current[scope]).toBeDefined();
    h.unmount();
  });

  it("a newly prefetched range gains an aggregate observer with unchanged current scope", () => {
    const h = renderHook(() => useRangeViews(fixtureRef), { wrapper });
    act(() => markPrefetchedRangeScope(fixtureRef, "since:new"));
    h.rerender();
    const q = queryClient
      .getQueryCache()
      .find({ queryKey: rangeViewKey(fixtureRef, "unbound", "since:new", "shown") });
    expect(q?.getObserversCount() ?? 0).toBeGreaterThan(0);
    h.unmount();
  });

  it("cache-only session read does not bootstrap a cold session", () => {
    const network = vi.fn((_url: RequestInfo | URL) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", network);
    const h = renderHook(() => useCachedSession(fixtureRef), { wrapper });
    expect(network).not.toHaveBeenCalled();
    h.unmount();
  });

  it("imperative composed session excludes ranges from an older snapshot", () => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "B" }));
    queryClient.setQueryData(rangeViewKey(fixtureRef, "A", "since:abcd", "shown"), makeRangeView());
    expect(cachedSession(queryClient, fixtureRef)?.ranges?.["since:abcd"]).toBeUndefined();
  });

  it("imperative composition does not import a shown view into a hidden-mode session", () => {
    const scope = `since:${"a".repeat(40)}`;
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "A", mode: "hidden" }),
    );
    queryClient.setQueryData(
      rangeViewKey(fixtureRef, "A", scope, "shown"),
      makeRangeView({ resolution: "R1", mode: "shown" }),
    );
    expect(cachedSession(queryClient, fixtureRef)?.ranges?.[scope]).toBeUndefined();
  });

  const a = "a".repeat(40);
  const b = "b".repeat(40);

  it.each([`since:${a}`, `${a}..${b}`])(
    "authoritative range at %s remains visible without a fake empty-token alias",
    (scope) => {
      resetUi({ pr: fixtureRef, scope });
      queryClient.setQueryData(
        sessionQuery(fixtureRef).queryKey,
        makeSession({ snapshotId: "A", mode: "shown" }),
      );
      const view = makeRangeView({ resolution: "server-token", mode: "shown" });
      queryClient.setQueryData(rangeViewQuery(fixtureRef, "A", scope, "shown").queryKey, view);
      expect(cachedSession(queryClient, fixtureRef)?.ranges?.[scope]).toEqual(view);
    },
  );

  it("head has no fetched range token; commits including merge views use server token", () => {
    const session = makeSession();
    const commit = {
      ...session.commits[0]!,
      oid: a,
      resolution: "merge-server-token",
      parents: [b, "c".repeat(40)],
    };
    const root = { ...session, commits: [commit] };
    expect(scopeResolutionOf(root, "head")).toBe("");
    expect(scopeResolutionOf(root, a)).toBe("merge-server-token");
  });

  it("a cache-only range error reader does not start a request", () => {
    const network = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => makeRangeView(),
      text: async () => JSON.stringify(makeRangeView()),
    }));
    vi.stubGlobal("fetch", network);
    const h = renderHook(() => useRangeViewFailed(fixtureRef, "since:abcd"), { wrapper });
    expect(network).not.toHaveBeenCalled();
    h.unmount();
  });

  it("a context for PR A does not supply the snapshot for PR B", () => {
    const other = { ...fixtureRef, locator: "L43", number: fixtureRef.number + 1 };
    queryClient.setQueryData(sessionQuery(other).queryKey, makeSession({ snapshotId: "B" }));
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const w = ({ children }: { children: ReactNode }) =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          SessionContext.Provider,
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          { value: { ...makeSession({ snapshotId: "A" }), ranges: {} } as any },
          children,
        ),
      );
    const h = renderHook(() => useSnapshotId(other, { enabled: false }), { wrapper: w });
    expect(h.result.current).toBe("B");
  });

  it("snapshot context can become available without changing hook order", () => {
    let session: any = undefined;
    const w = ({ children }: { children: ReactNode }) =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(SessionContext.Provider, { value: session }, children),
      );
    const h = renderHook(
      () => {
        const sid = useSnapshotId(fixtureRef, { enabled: false });
        useState(0);
        return sid;
      },
      { wrapper: w },
    );
    session = { ...makeSession({ snapshotId: "A" }), ranges: {} };
    expect(() => h.rerender()).not.toThrow();
  });

  it("shape session prop can load without changing hook order", () => {
    let session: any = undefined;
    const h = renderHook(() => useDiffShapes(true, { session }), { wrapper });
    session = makeSession({ snapshotId: "A" });
    expect(() => h.rerender()).not.toThrow();
  });

  it.each(["absent", "different"])(
    "consumer session falls back to a real observer when context is %s",
    (kind) => {
      const other = { ...fixtureRef, locator: "L43", number: fixtureRef.number + 1 };
      queryClient.setQueryData(
        sessionQuery(fixtureRef).queryKey,
        makeSession({ snapshotId: "target" }),
      );
      const context =
        kind === "different"
          ? {
              prKey: prKey(other),
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion
              session: { ...makeSession({ snapshotId: "other" }), ranges: {} } as any,
            }
          : undefined;
      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const w = ({ children }: { children: ReactNode }) =>
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(SessionContext.Provider, { value: context }, children),
        );
      const h = renderHook(() => useConsumerSession(fixtureRef), { wrapper: w });
      expect({
        pin: h.result.current?.snapshotId,
        observers: queryClient
          .getQueryCache()
          .find({ queryKey: sessionQuery(fixtureRef).queryKey })
          ?.getObserversCount(),
      }).toEqual({ pin: "target", observers: 1 });
    },
  );

  it("range aggregate uses the known requested identity when context belongs to another PR", () => {
    const other = { ...fixtureRef, locator: "L43", number: fixtureRef.number + 1 };
    const scope = "since:" + "a".repeat(40);
    resetUi({ pr: other, scope });
    queryClient.setQueryData(sessionQuery(other).queryKey, makeSession({ snapshotId: "B" }));
    const view = makeRangeView();
    queryClient.setQueryData(rangeViewKey(other, "B", scope, "shown"), view);
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const w = ({ children }: { children: ReactNode }) =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          SessionContext.Provider,
          {
            value: {
              prKey: prKey(fixtureRef),
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion
              session: { ...makeSession({ snapshotId: "A" }), ranges: {} } as any,
            },
          },
          children,
        ),
      );
    const h = renderHook(() => useRangeViews(other, { enabled: false }), { wrapper: w });
    expect(h.result.current[scope]).toEqual(view);
  });

  it("consumer fallback includes the observed active range", () => {
    queryClient.clear();
    const scope = "since:" + "a".repeat(40);
    resetUi({ pr: fixtureRef, scope });
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    const range = makeRangeView();
    queryClient.setQueryData(rangeViewKey(fixtureRef, "A", scope, "shown"), range);
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const w = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const h = renderHook(() => useConsumerSession(fixtureRef), { wrapper: w });
    expect(h.result.current?.ranges?.[scope]).toEqual(range);
  });

  it("cold since reader waits for the session pin before requesting its range", async () => {
    queryClient.clear();
    resetUi({ pr: fixtureRef, scope: "since:" + "a".repeat(40) });
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        urls.push(String(url));
        return new Promise<Response>(() => {});
      }),
    );
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const w = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const h = renderHook(() => useConsumerSession(fixtureRef), { wrapper: w });
    await new Promise((r) => setTimeout(r, 0));
    h.unmount();
    vi.unstubAllGlobals();
    queryClient.clear();
    expect(urls.filter((x) => x.includes("/range?"))).toEqual([]);
  });

  it("session uses the native snapshot error focus policy", () => {
    expect(typeof sessionQuery(fixtureRef).refetchOnWindowFocus).toBe("function");
  });

  it("release does not refetch an invalidated session on focus", async () => {
    const c = new QueryClient();
    const def = sessionQuery(fixtureRef);
    const data = makeSession();
    c.setQueryData(def.queryKey, data);
    const mockFetch = vi.fn(async () => data);
    const o = new QueryObserver(c, { ...def, queryFn: mockFetch });
    const stop = o.subscribe(() => {});
    await c.invalidateQueries({ queryKey: def.queryKey, refetchType: "none" });
    c.getQueryCache().onFocus();
    try {
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      stop();
      c.clear();
    }
  });

  it("session owner_changed settles after its domain retries and recovers on Retry", async () => {
    const h = createProductionHarness();
    try {
      let calls = 0;
      let shouldRecover = false;
      h.network.respond(prApiPath(fixtureRef) + "/acting", singleIdentityActing);
      h.network.respond(/\/session/, () => {
        calls++;
        if (shouldRecover) {
          return makeSession({ snapshotId: "recovered-id" });
        }
        return new Response(JSON.stringify({ error: "owner changed", code: "owner_changed" }), {
          status: 409,
          headers: { "content-type": "application/json" },
        });
      });

      const hook = renderHook(() => useConsumerSession(fixtureRef), { wrapper: h.wrapper });
      await h.advance(100_000);
      expect(calls).toBe(6);

      // Server recovers after an explicit Retry.
      shouldRecover = true;
      void h.client.refetchQueries({ queryKey: sessionQuery(fixtureRef).queryKey, exact: true });
      await h.advance(1);
      expect(hook.result.current?.snapshotId).toBe("recovered-id");
    } finally {
      h.cleanup();
    }
  });
});
