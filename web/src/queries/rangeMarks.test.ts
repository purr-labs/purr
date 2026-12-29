import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeRangeView, makeSession, resetUi } from "../test/fixtures.tsx";
import { nextEpoch } from "../queries.ts";
import { resetReviewDemandForTests } from "../lib/reviewDemand.ts";
import { seeEpoch, resetReviewOwners } from "../lib/reviewOwners.ts";
import { isArea } from "./keys.ts";
import { sessionQuery } from "./session.ts";
import { rangeViewQuery } from "./range.ts";
import { marksQuery, useMarks } from "./marks.ts";
import { elsewhere } from "./snapshot.ts";
import { useUi } from "../store.ts";
import { setReviewed } from "../actions.ts";
import { TEST_HOST } from "../test/hosts.ts";

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

describe("range views, marks queries, and reviewReads integration on cacheOps", () => {
  beforeEach(() => {
    nextEpoch(TEST_HOST);
    queryClient.clear();
    resetReviewDemandForTests();
    resetReviewOwners();
    seeEpoch(fixtureRef, 1);
    resetUi({ pr: fixtureRef, scope: "head" });
    vi.restoreAllMocks();
  });

  it("C3-familyB-partial-never-baseline: partial review-write responses never become baseline without a read", async () => {
    const sessionDef = sessionQuery(fixtureRef);
    const initialSession = makeSession({ stamp: { epoch: 1, revision: 10 } });
    queryClient.setQueryData(sessionDef.queryKey, initialSession);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        if (url.toString().includes("/reviewed")) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => ({
              at: 11,
              epoch: 1,
              identities: { head: "head-identity" },
              views: [],
              summary: makeSession().summary,
              snapshotId: initialSession.snapshotId,
            }),
            text: async () =>
              JSON.stringify({
                at: 11,
                epoch: 1,
                identities: { head: "head-identity" },
                views: [],
                summary: makeSession().summary,
                snapshotId: initialSession.snapshotId,
              }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    await setReviewed("src/widget.ts", true);

    // The baseline in cacheOps remains the original full read, not the partial response
    const baseline = queryClient.getQueryData(sessionDef.queryKey);
    expect(baseline?.stamp.revision).toBe(10);
    expect(baseline?.headFiles.find((f) => f.path === "src/widget.ts")?.reviewed).toBe(false);
  });

  it("Family B mismatched snapshot response removes layer and marks elsewhere", async () => {
    const sessionDef = sessionQuery(fixtureRef);
    const initialSession = makeSession({ snapshotId: "snap-A", stamp: { epoch: 1, revision: 10 } });
    queryClient.setQueryData(sessionDef.queryKey, initialSession);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        if (url.toString().includes("/reviewed")) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => ({
              at: 11,
              epoch: 1,
              identities: { head: "head-identity" },
              views: [],
              summary: makeSession().summary,
              snapshotId: "snap-B",
            }),
            text: async () =>
              JSON.stringify({
                at: 11,
                epoch: 1,
                identities: { head: "head-identity" },
                views: [],
                summary: makeSession().summary,
                snapshotId: "snap-B",
              }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    await setReviewed("src/widget.ts", true);
    expect(elsewhere(fixtureRef)).toEqual({ pinned: "snap-A" });
  });

  it("design §8 test 13: range recovery without remount loops", async () => {
    const hex40 = "a".repeat(40);
    const scope = `since:${hex40}`;
    let attempts = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string | URL) => {
        if (url.toString().includes(`since=${hex40}`)) {
          attempts++;
          if (attempts === 1) {
            // First attempt fails
            return {
              ok: false,
              status: 500,
              headers: new Headers({ "content-type": "application/json" }),
              json: async () => ({ error: "server error" }),
              text: async () => JSON.stringify({ error: "server error" }),
            };
          }
          // Subsequent attempt recovers
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => makeRangeView({ from: hex40, to: "head-sha" }),
            text: async () => JSON.stringify(makeRangeView({ from: hex40, to: "head-sha" })),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    useUi.setState({ pr: fixtureRef, scope });
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "snap-13" }),
    );

    // 1. Mount observer: first request fails
    const h1 = renderHook(
      () =>
        useQuery({
          ...rangeViewQuery(fixtureRef, "snap-13", scope, "shown"),
          retry: false,
        }),
      { wrapper },
    );

    await waitFor(() =>
      expect(h1.result.current.isError, "h1 should be in error state").toBe(true),
    );
    expect(attempts).toBe(1);

    // 2. Recovery: refetch succeeds
    await act(async () => {
      await h1.result.current.refetch();
    });
    await waitFor(() => expect(h1.result.current.isSuccess).toBe(true));
    expect(attempts).toBe(2);

    // 3. Unmount observer
    h1.unmount();

    // 4. Remount observer: reads from cache without starting a new request or looping
    const h2 = renderHook(
      () =>
        useQuery({
          ...rangeViewQuery(fixtureRef, "snap-13", scope, "shown"),
          retry: false,
        }),
      { wrapper },
    );

    expect(h2.result.current.data, "h2 data should be defined").toBeDefined();
    expect(h2.result.current.isSuccess, "h2 should be in success state").toBe(true);
    expect(attempts).toBe(2);
    h2.unmount();
  });

  it("marks wait for the session snapshot instead of fetching unbound during bootstrap", () => {
    const network = vi.fn((_url: RequestInfo | URL) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", network);
    const h = renderHook(() => useMarks("head"), { wrapper });
    expect(
      network.mock.calls
        .map(([url]) => (typeof url === "string" ? url : "url" in url ? url.url : url.href))
        .filter((x) => x.includes("/marks")),
    ).toHaveLength(0);
    h.unmount();
  });

  it("the mounted marks observer changes its whitespace identity with authoritative mode", () => {
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "A", mode: "shown" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: RequestInfo | URL) => new Promise<Response>(() => {})),
    );
    const h = renderHook(() => useMarks("head"), { wrapper });
    act(() => {
      queryClient.setQueryData(
        sessionQuery(fixtureRef).queryKey,
        makeSession({ snapshotId: "A", mode: "hidden" }),
      );
      useUi.setState({ hideWhitespace: true });
    });
    h.rerender();
    const observed = queryClient
      .getQueryCache()
      .getAll()
      .filter((q) => isArea(q.queryKey, "marks") && q.getObserversCount() > 0);
    expect(observed.map((q) => q.queryKey.at(-1))).toEqual(["hidden"]);
    h.unmount();
  });

  it("range and marks requests bind the cached snapshot", async () => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string | URL) => {
        urls.push(String(u));
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => makeRangeView(),
          text: async () => JSON.stringify(makeRangeView()),
        };
      }),
    );
    await queryClient.fetchQuery({
      ...rangeViewQuery(fixtureRef, "A", "since:abcd", "shown"),
      staleTime: 0,
    });
    await queryClient.fetchQuery({
      ...marksQuery(fixtureRef, "A", "head", "shown"),
      staleTime: 0,
    });
    expect(urls.every((u) => new URL(u, "http://local").searchParams.get("snapshot") === "A")).toBe(
      true,
    );
  });

  it("bound request 409 routes through onSnapshotConflict and marks elsewhere", async () => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 409,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({ code: "snapshot-changed", snapshotId: "B" }),
        text: async () => JSON.stringify({ code: "snapshot-changed", snapshotId: "B" }),
      })),
    );
    await expect(
      queryClient.fetchQuery({
        ...rangeViewQuery(fixtureRef, "A", "since:abcd", "shown"),
        staleTime: 0,
      }),
    ).rejects.toThrow();
    expect(elsewhere(fixtureRef)).toEqual({ pinned: "A" });
  });
});
