import { runSessionRefresh } from "./sessionMutations.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, act } from "@testing-library/react";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { nextEpoch } from "../queries.ts";
import {
  moveComparisonKey,
  movedSinceReviewComparisonKey,
  movedSinceReviewKey,
  movesKey,
} from "./keys.ts";
import { sessionQuery } from "./session.ts";
import {
  invalidateMovedSinceReview,
  rereadMovedSinceReview,
  moveComparisonQuery,
  movedSinceReviewComparisonQuery,
  movedSinceReviewQuery,
  movesQuery,
  useMovedSinceReview,
  useMoves,
} from "./moves.ts";
import { TEST_HOST } from "../test/hosts.ts";

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

describe("moves family query definitions and scope comparison", () => {
  beforeEach(() => {
    nextEpoch(TEST_HOST);
    queryClient.clear();
    resetUi({ pr: fixtureRef, scope: "head" });
    vi.restoreAllMocks();
  });

  it("movesQuery defines a resolution-bound query with required snapshotId", () => {
    const def = movesQuery(fixtureRef, "snap-1", "head");
    expect(def.meta.class).toBe("resolution");
    expect(def.meta.account).toBe("local");
    expect(def.meta.route).toBe("GET moves");
    expect(def.meta.snapshotId).toBe("snap-1");
    expect(def.queryKey).toEqual(movesKey(fixtureRef, "snap-1", "head"));
  });

  it("moveComparisonQuery defines a resolution-bound query with required snapshotId", () => {
    const def = moveComparisonQuery(fixtureRef, "snap-1", "m1", "head", "base1", "head1");
    expect(def.meta.class).toBe("resolution");
    expect(def.meta.account).toBe("local");
    expect(def.meta.route).toBe("GET moves/compare");
    expect(def.meta.snapshotId).toBe("snap-1");
    expect(def.queryKey).toEqual(
      moveComparisonKey(fixtureRef, "snap-1", "m1", "head", "base1", "head1"),
    );
  });

  it("moveComparisonQuery sends a non-head scope as commit, like the moves list", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        urls.push(input);
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );
    const scope = "since:abc1234";
    const listDef = movesQuery(fixtureRef, "snap-1", scope);
    const compareDef = moveComparisonQuery(fixtureRef, "snap-1", "m1", scope, "base1", "head1");
    await queryClient.fetchQuery(listDef).catch(() => undefined);
    await queryClient.fetchQuery(compareDef).catch(() => undefined);
    const [listUrl, compareUrl] = urls.map((u) => new URL(u, "http://x"));
    expect(listUrl?.searchParams.get("commit")).toBeTruthy();
    expect(compareUrl?.searchParams.get("commit")).toBe(listUrl?.searchParams.get("commit"));
    expect(compareUrl?.searchParams.has("scope")).toBe(false);
  });

  it("movesQuery and moveComparisonQuery send ws=hide and isolate keys when whitespace is hidden", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        urls.push(input);
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );
    const listShown = movesQuery(fixtureRef, "snap-1", "head", "shown");
    const listHidden = movesQuery(fixtureRef, "snap-1", "head", "hidden");
    const compareHidden = moveComparisonQuery(
      fixtureRef,
      "snap-1",
      "m1",
      "head",
      "base1",
      "head1",
      "hidden",
    );
    expect(listShown.queryKey).not.toEqual(listHidden.queryKey);
    expect(listHidden.queryKey).toEqual(movesKey(fixtureRef, "snap-1", "head", "hidden"));
    expect(compareHidden.queryKey).toEqual(
      moveComparisonKey(fixtureRef, "snap-1", "m1", "head", "base1", "head1", "hidden"),
    );

    await queryClient.fetchQuery(listShown).catch(() => undefined);
    await queryClient.fetchQuery(listHidden).catch(() => undefined);
    await queryClient.fetchQuery(compareHidden).catch(() => undefined);

    const [shownUrl, hiddenUrl, compareUrl] = urls.map((u) => new URL(u, "http://x"));
    expect(shownUrl?.searchParams.has("ws")).toBe(false);
    expect(hiddenUrl?.searchParams.get("ws")).toBe("hide");
    expect(compareUrl?.searchParams.get("ws")).toBe("hide");
  });

  it("useMoves switches observed query key when hideWhitespace toggles", () => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    resetUi({ pr: fixtureRef, scope: "head", booted: true, hideWhitespace: false });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const shownData = { moves: [{ id: "m-shown" }], complete: true } as any;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const hiddenData = { moves: [{ id: "m-hidden" }], complete: true } as any;
    queryClient.setQueryData(movesKey(fixtureRef, "A", "head", "shown"), shownData);
    queryClient.setQueryData(movesKey(fixtureRef, "A", "head", "hidden"), hiddenData);

    const h = renderHook(() => useMoves({ enabled: false }), { wrapper });
    expect(h.result.current.data).toEqual(shownData);

    act(() => {
      resetUi({ pr: fixtureRef, scope: "head", booted: true, hideWhitespace: true });
    });
    h.rerender();
    expect(h.result.current.data).toEqual(hiddenData);
  });

  it("movedSinceReviewQuery defines a resolution-bound query with required snapshotId", () => {
    const def = movedSinceReviewQuery(fixtureRef, "snap-1");
    expect(def.meta.class).toBe("resolution");
    expect(def.meta.account).toBe("local");
    expect(def.meta.route).toBe("GET moves/since-review");
    expect(def.meta.snapshotId).toBe("snap-1");
    expect(def.queryKey).toEqual(movedSinceReviewKey(fixtureRef, "snap-1"));
  });

  it("reads moves since the review in the reader's whitespace setting, each kept by itself", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        urls.push(input);
        return new Response(JSON.stringify({ moves: [] }), { status: 200 });
      }),
    );
    const shown = movedSinceReviewQuery(fixtureRef, "snap-1");
    const hidden = movedSinceReviewQuery(fixtureRef, "snap-1", "hidden");
    await queryClient.fetchQuery(shown);
    await queryClient.fetchQuery(hidden);
    expect(urls.map((url) => new URL(url, "http://x").searchParams.get("ws"))).toEqual([
      null,
      "hide",
    ]);
    rereadMovedSinceReview(fixtureRef, "snap-1");
    for (const { queryKey } of [shown, hidden])
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
  });

  it("movedSinceReviewComparisonQuery defines an on-demand query with required snapshotId", () => {
    const def = movedSinceReviewComparisonQuery(fixtureRef, "snap-1", "m1");
    expect(def.meta.class).toBe("on-demand");
    expect(def.meta.account).toBe("local");
    expect(def.meta.route).toBe("GET moves/since-review/compare");
    expect(def.meta.snapshotId).toBe("snap-1");
    expect(def.staleTime).toBe(Infinity);
    expect(def.queryKey).toEqual(movedSinceReviewComparisonKey(fixtureRef, "snap-1", "m1"));
  });

  it("useMoves and useMovedSinceReview are disabled until snapshotId is available", () => {
    const movesHook = renderHook(() => useMoves(), { wrapper });
    expect(movesHook.result.current.fetchStatus).toBe("idle");
    expect(movesHook.result.current.status).toBe("pending");

    const sinceHook = renderHook(() => useMovedSinceReview(), { wrapper });
    expect(sinceHook.result.current.fetchStatus).toBe("idle");
    expect(sinceHook.result.current.status).toBe("pending");
  });

  it("C2-refresh-moves-observers-to-new-keys (moves variant): own refresh moves moves and since-review observers", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const movesHook = renderHook(() => useMoves(), { wrapper });
    const sinceHook = renderHook(() => useMovedSinceReview(), { wrapper });

    const keyMovesA = movesKey(fixtureRef, "snap-A", "head");
    const keySinceA = movedSinceReviewKey(fixtureRef, "snap-A");
    expect(
      queryClient.getQueryCache().find({ queryKey: keyMovesA })?.getObserversCount(),
    ).toBeGreaterThanOrEqual(1);
    expect(
      queryClient.getQueryCache().find({ queryKey: keySinceA })?.getObserversCount(),
    ).toBeGreaterThanOrEqual(1);

    // Own refresh moves pinned snapshot to snap-B
    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    movesHook.rerender();
    sinceHook.rerender();

    const keyMovesB = movesKey(fixtureRef, "snap-B", "head");
    const keySinceB = movedSinceReviewKey(fixtureRef, "snap-B");
    expect(
      queryClient.getQueryCache().find({ queryKey: keyMovesB })?.getObserversCount(),
    ).toBeGreaterThanOrEqual(1);
    expect(
      queryClient.getQueryCache().find({ queryKey: keySinceB })?.getObserversCount(),
    ).toBeGreaterThanOrEqual(1);

    expect(queryClient.getQueryCache().find({ queryKey: keyMovesA })?.getObserversCount()).toBe(0);
    expect(queryClient.getQueryCache().find({ queryKey: keySinceA })?.getObserversCount()).toBe(0);

    movesHook.unmount();
    sinceHook.unmount();
  });

  it("disabled moves reader still observes the canonical cached data", () => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const data = { moves: [] } as any;
    queryClient.setQueryData(movesQuery(fixtureRef, "A", "head").queryKey, data);
    const h = renderHook(() => useMoves({ enabled: false }), { wrapper });
    expect(h.result.current.data).toEqual(data);
  });

  it("disabled moves reader does not bootstrap session", async () => {
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify(makeSession({ snapshotId: "A" })), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetcher);
    renderHook(() => useMoves({ enabled: false }), { wrapper });
    await new Promise((r) => setTimeout(r, 0));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("moved since review invalidation targets the loaded pin", async () => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    const d = movedSinceReviewQuery(fixtureRef, "A");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    queryClient.setQueryData(d.queryKey, { moves: [] } as any);
    invalidateMovedSinceReview(fixtureRef);
    await Promise.resolve();
    expect(queryClient.getQueryState(d.queryKey)?.isInvalidated).toBe(true);
  });
});
