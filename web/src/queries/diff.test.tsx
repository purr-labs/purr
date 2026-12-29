import { runSessionRefresh } from "./sessionMutations.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { renderHook, act } from "@testing-library/react";
import type { DiffResponse } from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeFile, makeRangeView, makeSession, resetUi } from "../test/fixtures.tsx";
import { nextEpoch } from "../queries.ts";
import { bulkDiffKey, diffKey, excerptKey, rangeViewKey, shapeKey } from "./keys.ts";
import { sessionQuery } from "./session.ts";
import {
  bulkDiffQuery,
  cachedDiff,
  diffQuery,
  diffShapeQuery,
  excerptQuery,
  fetchBulkDiff,
  prefetchDiffs,
  useDiff,
  useExcerptDiff,
} from "./diff.ts";
import { TEST_HOST } from "../test/hosts.ts";

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

describe("diff and shape query definitions and prefetch behavior", () => {
  beforeEach(() => {
    nextEpoch(TEST_HOST);
    queryClient.clear();
    resetUi({ pr: fixtureRef, scope: "head" });
    vi.restoreAllMocks();
  });

  it("diffQuery defines a snapshot-bound query with required snapshotId", () => {
    const def = diffQuery(fixtureRef, "snap-1", "head", "src/file.ts", 3, false);
    expect(def.meta.class).toBe("snapshot");
    expect(def.meta.account).toBe("local");
    expect(def.meta.route).toBe("GET diff");
    expect(def.meta.snapshotId).toBe("snap-1");
    expect(def.queryKey).toEqual(diffKey(fixtureRef, "snap-1", "head", "src/file.ts", 3, false));
  });

  it("cachedDiff accepts canonical diffQuery handle and reads from cacheOps", () => {
    const def = diffQuery(fixtureRef, "snap-1", "head", "src/file.ts", 3, false);
    expect(def.meta.class).toBe("snapshot");
    expect(def.meta.route).toBe("GET diff");
    queryClient.setQueryData(def.queryKey, {
      files: [
        {
          path: "src/file.ts",
          displayPath: "src/file.ts",
          oldPath: null,
          oldBlob: "b1",
          newBlob: "b2",
          status: "modified",
          binary: false,
          hunks: [],
          additions: 1,
          deletions: 0,
        },
      ],
      revs: { left: "base", right: "head" },
      whitespaceOnly: false,
    });
    const result = cachedDiff(def);
    expect(result?.file.path).toBe("src/file.ts");
    expect(result?.revs.left).toBe("base");
  });

  it("cachedDiff rejects incomplete PR-based read without canonical handle", () => {
    // @ts-expect-error PR-based read requires its complete snapshot identity
    expect(cachedDiff(fixtureRef)).toBeUndefined();
  });

  it("diffShapeQuery defines a resolution-bound query with required snapshotId", () => {
    const def = diffShapeQuery(fixtureRef, "snap-1", "head", "headOid", false);
    expect(def.meta.class).toBe("resolution");
    expect(def.meta.account).toBe("local");
    expect(def.meta.route).toBe("GET shape");
    expect(def.meta.snapshotId).toBe("snap-1");
    expect(def.queryKey).toEqual(shapeKey(fixtureRef, "snap-1", "head", "headOid", false));
  });

  it("excerptQuery defines a snapshot-bound query with required snapshotId", () => {
    const def = excerptQuery(fixtureRef, "snap-1", "src/file.ts");
    expect(def.meta.class).toBe("snapshot");
    expect(def.meta.account).toBe("local");
    expect(def.meta.route).toBe("GET diff");
    expect(def.meta.snapshotId).toBe("snap-1");
    expect(def.queryKey).toEqual(excerptKey(fixtureRef, "snap-1", "src/file.ts"));
  });

  it("bulkDiffQuery defines a resolution-bound query with required snapshotId", () => {
    const def = bulkDiffQuery(fixtureRef, "snap-1", "head", 3, false);
    expect(def.meta.class).toBe("resolution");
    expect(def.meta.account).toBe("local");
    expect(def.meta.route).toBe("POST diff/bulk");
    expect(def.meta.snapshotId).toBe("snap-1");
    expect(def.queryKey).toEqual(bulkDiffKey(fixtureRef, "snap-1", "head", 3, false));
  });

  it("useDiff is disabled until snapshotId is available", () => {
    // Session is not seeded, so snapshotId is undefined
    const { result } = renderHook(() => useDiff("src/file.ts"), { wrapper });
    expect(result.current.fetchStatus).toBe("idle");
    expect(result.current.status).toBe("pending");
  });

  it("C2-refresh-moves-observers-to-new-keys (diff variant): own refresh moves diff observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const { unmount, rerender } = renderHook(() => useDiff("src/file.ts"), { wrapper });

    const keyA = diffKey(fixtureRef, "snap-A", "head", "src/file.ts", 3, false);
    const queryA = queryClient.getQueryCache().find({ queryKey: keyA });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    // Own refresh moves pinned snapshot to snap-B
    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    rerender();

    const keyB = diffKey(fixtureRef, "snap-B", "head", "src/file.ts", 3, false);
    const queryB = queryClient.getQueryCache().find({ queryKey: keyB });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("useExcerptDiff is disabled until snapshotId is available", () => {
    const { result } = renderHook(() => useExcerptDiff("src/file.ts", true), { wrapper });
    expect(result.current.fetchStatus).toBe("idle");
    expect(result.current.status).toBe("pending");
  });

  it("C2-refresh-moves-observers-to-new-keys (excerpt variant): own refresh moves excerpt observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const { unmount, rerender } = renderHook(() => useExcerptDiff("src/file.ts", true), {
      wrapper,
    });

    const keyA = excerptKey(fixtureRef, "snap-A", "src/file.ts");
    const queryA = queryClient.getQueryCache().find({ queryKey: keyA });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    // Own refresh moves pinned snapshot to snap-B
    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    rerender();

    const keyB = excerptKey(fixtureRef, "snap-B", "src/file.ts");
    const queryB = queryClient.getQueryCache().find({ queryKey: keyB });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("design §8 test 12: observer orders on real diff definitions and invalidation with disabled readers", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-1" }));

    let fetchCount = 0;
    const sampleDiff: DiffResponse = {
      files: [
        {
          path: "src/file.ts",
          displayPath: "src/file.ts",
          oldPath: null,
          oldBlob: "b1",
          newBlob: "b2",
          status: "modified",
          binary: false,
          hunks: [],
          additions: 1,
          deletions: 0,
        },
      ],
      revs: { left: "base", right: "head" },
      whitespaceOnly: false,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        fetchCount++;
        return new Response(JSON.stringify(sampleDiff), { status: 200 });
      }),
    );

    const def = diffQuery(fixtureRef, "snap-1", "head", "src/file.ts", 3, false);

    // Mount disabled observer first, then enabled observer
    const disabledObs = new QueryObserver(queryClient, { ...def, enabled: false });
    const unsubDisabled = disabledObs.subscribe(() => {});
    expect(fetchCount).toBe(0);

    const enabledObs = new QueryObserver(queryClient, { ...def, enabled: true });
    const unsubEnabled = enabledObs.subscribe(() => {});
    await vi.waitFor(() => expect(fetchCount).toBe(1));
    await vi.waitFor(() => expect(enabledObs.getCurrentResult().data).toEqual(sampleDiff));

    // Unmount enabled observer, keeping only disabled observer
    unsubEnabled();
    expect(queryClient.getQueryCache().find({ queryKey: def.queryKey })?.getObserversCount()).toBe(
      1,
    );

    // Invalidation while only disabled observer is mounted: zero background refetch
    await queryClient.invalidateQueries({ queryKey: def.queryKey, exact: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetchCount).toBe(1);

    unsubDisabled();
  });

  it("design §8 test 12: seed and observer interleaving with promise-backed queryFn", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(
      sDef.queryKey,
      makeSession({
        snapshotId: "snap-1",
        headFiles: [makeFile("src/file.ts")],
      }),
    );

    let resolveBulk!: (resp: DiffResponse) => void;
    const bulkPromise = new Promise<DiffResponse>((res) => {
      resolveBulk = res;
    });

    const sampleDiff: DiffResponse = {
      files: [
        {
          path: "src/file.ts",
          displayPath: "src/file.ts",
          oldPath: null,
          oldBlob: "b1",
          newBlob: "b2",
          status: "modified",
          binary: false,
          hunks: [],
          additions: 1,
          deletions: 0,
        },
      ],
      revs: { left: "base", right: "head" },
      whitespaceOnly: false,
    };

    let singleFetchCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/diff/bulk") || (url.includes("/diff?") && !url.includes("path="))) {
          return new Response(JSON.stringify(await bulkPromise), { status: 200 });
        }
        singleFetchCount++;
        return new Response(JSON.stringify(sampleDiff), { status: 200 });
      }),
    );

    // Start in-flight bulk fetch
    const bulkFetchPromise = fetchBulkDiff(fixtureRef, "snap-1", "head", 3, false);

    // Mounting reader joins while bulk fetch is in flight
    const def = diffQuery(fixtureRef, "snap-1", "head", "src/file.ts", 3, false);
    const observer = new QueryObserver(queryClient, { ...def, enabled: true });
    let observedData: DiffResponse | undefined;
    const unsub = observer.subscribe((result) => {
      observedData = result.data;
    });

    // Observer is initially pending, awaiting bulk seed
    expect(observer.getCurrentResult().isFetching).toBe(true);

    // Settle the bulk fetch
    resolveBulk(sampleDiff);
    await bulkFetchPromise;

    await vi.waitFor(() => expect(observedData).toBeDefined());
    expect(observedData?.files[0]?.path).toBe("src/file.ts");
    // Observer joined the bulk fetch, so no separate single-file fetch was made
    expect(singleFetchCount).toBe(0);

    unsub();
  });

  it("design §8 test 12: bulk seed interrupted by resolution change never lands as fresh for real per-file entries", async () => {
    const scope = "since:" + "b".repeat(40);
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(
      sDef.queryKey,
      makeSession({
        snapshotId: "snap-1",
      }),
    );
    queryClient.setQueryData(
      rangeViewKey(fixtureRef, "snap-1", scope, "shown"),
      makeRangeView({ files: [makeFile("src/file.ts")] }),
    );

    let resolveBulk!: (resp: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((res) => {
            resolveBulk = res;
          }),
      ),
    );

    // Start bulk fetch for a valid range scope
    const bulkFetchPromise = fetchBulkDiff(fixtureRef, "snap-1", scope, 3, false);

    // Resolution changes while bulk seed is in flight
    nextEpoch(TEST_HOST);

    const staleResponse = {
      files: [{ path: "src/file.ts", displayPath: "src/file.ts", hunks: [] }],
      revs: { left: "old-base", right: "old-head" },
    };
    resolveBulk(new Response(JSON.stringify(staleResponse), { status: 200 }));
    await bulkFetchPromise;
    await new Promise((r) => setTimeout(r, 0));

    // The stale bulk diff must not land as fresh data for that resolution
    expect(
      queryClient.getQueryData(diffKey(fixtureRef, "snap-1", scope, "src/file.ts", 3, false)),
    ).toBeUndefined();
  });

  it("real bulk diff prefetch sends snapshot in URL", async () => {
    const client = new QueryClient();
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        urls.push(String(input));
        return new Response(
          JSON.stringify({ diffs: [{ files: [], revs: { left: "l", right: "r" } }] }),
          {
            status: 200,
          },
        );
      }),
    );
    await prefetchDiffs(fixtureRef, "A", "head", ["f"], 3, false);
    expect(new URL(urls[0]!, "http://localhost").searchParams.get("snapshot")).toBe("A");
    client.clear();
  });

  it("bulk promise-backed entry is replaced by canonical queryFn after settle", async () => {
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "A", headFiles: [makeFile("f")] }),
    );
    const response = {
      files: [{ path: "f", displayPath: "f", hunks: [] }],
      revs: { left: "l", right: "r" },
    };
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return new Response(JSON.stringify(response), { status: 200 });
      }),
    );
    await fetchBulkDiff(fixtureRef, "A", "head", 3, false);
    await new Promise((r) => setTimeout(r, 0));
    await queryClient.fetchQuery({
      ...diffQuery(fixtureRef, "A", "head", "f", 3, false),
      staleTime: 0,
    });
    expect(calls).toBe(2);
  });

  it("bulk seed cannot cross a ledger epoch", async () => {
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "A", headFiles: [makeFile("f")] }),
    );
    let resolve!: (r: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((r) => (resolve = r))),
    );
    const pending = fetchBulkDiff(fixtureRef, "A", "head", 3, false);
    nextEpoch(TEST_HOST);
    resolve(
      new Response(
        JSON.stringify({
          files: [{ path: "f", displayPath: "f", hunks: [] }],
          revs: { left: "l", right: "r" },
        }),
        { status: 200 },
      ),
    );
    await pending;
    await new Promise((r) => setTimeout(r, 0));
    expect(
      queryClient.getQueryData(diffKey(fixtureRef, "A", "head", "f", 3, false)),
    ).toBeUndefined();
  });

  it("since-scope reader joins the bulk promise instead of issuing its own GET", async () => {
    const scope = "since:" + "a".repeat(40);
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    queryClient.setQueryData(
      rangeViewKey(fixtureRef, "A", scope, "shown"),
      makeRangeView({ files: [makeFile("f")] }),
    );
    const response = {
      files: [{ path: "f", displayPath: "f", hunks: [] }],
      revs: { left: "l", right: "r" },
    };
    let resolve!: (r: Response) => void;
    let singles = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        if (String(input).includes("path=")) {
          singles++;
          return new Response(JSON.stringify(response), { status: 200 });
        }
        return new Promise<Response>((r) => (resolve = r));
      }),
    );
    const pending = fetchBulkDiff(fixtureRef, "A", scope, 3, false);
    const observer = new QueryObserver(
      queryClient,
      diffQuery(fixtureRef, "A", scope, "f", 3, false),
    );
    const off = observer.subscribe(() => {});
    resolve(new Response(JSON.stringify(response), { status: 200 }));
    await pending;
    expect(singles).toBe(0);
    off();
  });
});
