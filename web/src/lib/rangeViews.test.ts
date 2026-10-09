// Range and since views are their own queries (design 2026-09-29 §1): a
// session refetch refreshes them and never drops them, and readers see the
// session and its views composed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderHook, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import {
  adoptServerSession,
  cachedRangeViews,
  composeSession,
  fetchSession,
  rangeViewKey,
  sessionKey,
  useSession,
} from "../queries.ts";
import { fixtureRef, makeRangeView, makeSession, resetUi } from "../test/fixtures.tsx";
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
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), old);
    const fresh = makeRangeView({ left: "new-left" });
    const calls = stubFetch({ "/session": makeSession(), "/range?": fresh });
    const refetch = client.fetchQuery({
      queryKey: sessionKey(fixtureRef),
      queryFn: () => fetchSession(fixtureRef, client),
      staleTime: 0,
    });
    // During the refetch the view is still readable.
    expect(cachedRangeViews(client, fixtureRef)[RANGE]).toBe(old);
    await refetch;
    expect(cachedRangeViews(client, fixtureRef)[RANGE]).toBe(old);
    expect(calls.some((url) => url.includes("/range?"))).toBe(false);
  });

  it("adoptServerSession marks every cached view of the PR invalidated without refetching", async () => {
    const client = newClient();
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), makeRangeView());
    client.setQueryData(rangeViewKey(fixtureRef, SINCE), makeRangeView());
    const calls = stubFetch({ "/range?": makeRangeView() });
    adoptServerSession(client, fixtureRef, makeSession());
    expect(calls.filter((url) => url.includes("/range?"))).toHaveLength(0);
    expect(client.getQueryState(rangeViewKey(fixtureRef, RANGE))?.isInvalidated).toBe(true);
    expect(client.getQueryState(rangeViewKey(fixtureRef, SINCE))?.isInvalidated).toBe(true);
    expect(client.getQueryData(sessionKey(fixtureRef))).toEqual(makeSession());
  });

  it("scopeRevs reads a fetched scope's two sides from its own view", () => {
    const session = composeSession(makeSession({ head: "session-head" }), {
      [SINCE]: makeRangeView({ left: "t", to: "view-head" }),
    })!;
    expect(scopeRevs(session, SINCE)).toEqual({ base: "t", head: "view-head" });
  });

  it("the session a component reads changes when one of its views lands", async () => {
    resetUi({ pr: fixtureRef });
    const client = newClient();
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useSession().data, { wrapper });
    const before = result.current;
    expect(before?.ranges?.[RANGE]).toBeUndefined();
    act(() => {
      client.setQueryData(rangeViewKey(fixtureRef, RANGE), makeRangeView());
    });
    await waitFor(() => expect(result.current?.ranges?.[RANGE]).toBeDefined());
    expect(result.current).not.toBe(before);
  });
});
