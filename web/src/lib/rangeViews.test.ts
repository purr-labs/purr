import { runSessionRefresh } from "../queries/sessionMutations.ts";
// Range and since views are their own queries (design 2026-09-29 §1): a
// session refetch refreshes them and never drops them, and readers see the
// session and its views composed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderHook, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";

import {
  cachedRangeViews,
  composeSession,
  rangeViewQuery,
  sessionKey,
  sessionQuery,
  useSession,
} from "../queries.ts";
import {
  fixtureRef,
  makeRangeView,
  makeSession,
  resetUi,
  seedRangeView,
} from "../test/fixtures.tsx";
import { scopeRevs } from "./scope.ts";

const RANGE = `${"c".repeat(40)}..${"d".repeat(40)}`;
const SINCE = `since:${"a".repeat(40)}`;

const newClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });

const stubFetch = (routes: Record<string, unknown>) => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      for (const [pattern, body] of Object.entries(routes)) {
        if (url.includes(pattern)) return new Response(JSON.stringify(body));
      }
      return new Response("{}", { status: 404 });
    }),
  );
  return calls;
};

beforeEach(() => {
  queryClient.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("range views as queries", () => {
  it("composes the session with its views, and the known revisions as a union", () => {
    const view = makeRangeView({ sinceRevs: ["t-rev"] });
    const composed = composeSession(makeSession({ sinceRevs: ["r-rev"] }), { [RANGE]: view });
    expect(composed?.ranges?.[RANGE]).toBe(view);
    expect(new Set(composed?.sinceRevs)).toEqual(new Set(["r-rev", "t-rev"]));
  });

  it("keeps a cached view through a session refetch without refetching it", async () => {
    const client = newClient();
    const old = makeRangeView({ left: "old-left" });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    seedRangeView(client, fixtureRef, RANGE, old);
    const fresh = makeRangeView({ left: "new-left" });
    const calls = stubFetch({ "/session": makeSession(), "/range?": fresh });
    const refetch = client.fetchQuery({
      ...sessionQuery(fixtureRef),
      staleTime: 0,
    });
    // During the refetch the view is still readable.
    expect(cachedRangeViews(client, fixtureRef)[RANGE]).toBe(old);
    await refetch;
    expect(cachedRangeViews(client, fixtureRef)[RANGE]).toBe(old);
    expect(calls.some((url) => url.includes("/range?"))).toBe(false);
  });

  it("session adoption marks every cached view of the PR invalidated without refetching", async () => {
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    seedRangeView(queryClient, fixtureRef, RANGE, makeRangeView({ resolution: "" }));
    seedRangeView(queryClient, fixtureRef, SINCE, makeRangeView({ resolution: "" }));
    const calls = stubFetch({ "/range?": makeRangeView() });
    const sessionPayload = makeSession({ pr: { ...makeSession().pr, number: fixtureRef.number } });
    await runSessionRefresh(queryClient, fixtureRef, async () => sessionPayload);
    expect(calls.filter((url) => url.includes("/range?"))).toHaveLength(0);
    expect(
      queryClient.getQueryState(rangeViewQuery(fixtureRef, "unbound", RANGE, "shown").queryKey)
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(rangeViewQuery(fixtureRef, "unbound", SINCE, "shown").queryKey)
        ?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryData(sessionKey(fixtureRef))).toEqual(sessionPayload);
  });

  it("refresh without a cached session does not recreate it or invalidate views", async () => {
    seedRangeView(queryClient, fixtureRef, RANGE, makeRangeView({ resolution: "old" }));
    await runSessionRefresh(queryClient, fixtureRef, async () => makeSession());
    expect(queryClient.getQueryData(sessionKey(fixtureRef))).toBeUndefined();
    expect(
      queryClient.getQueryState(rangeViewQuery(fixtureRef, "unbound", RANGE, "shown").queryKey)
        ?.isInvalidated,
    ).toBe(false);
  });

  it("scopeRevs reads a fetched scope's two sides from its own view", () => {
    const session = composeSession(makeSession({ head: "session-head" }), {
      [SINCE]: makeRangeView({ left: "t", to: "view-head" }),
    })!;
    expect(scopeRevs(session, SINCE)).toEqual({ base: "t", head: "view-head" });
  });

  it("the session a component reads changes when one of its views lands", async () => {
    resetUi({ pr: fixtureRef, scope: RANGE });
    const client = newClient();
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useSession().data, { wrapper });
    const before = result.current;
    expect(before?.ranges?.[RANGE]).toBeUndefined();
    act(() => {
      seedRangeView(client, fixtureRef, RANGE, makeRangeView({ resolution: "" }));
    });
    await waitFor(() => expect(result.current?.ranges?.[RANGE]).toBeDefined());
    expect(result.current).not.toBe(before);
  });
});
