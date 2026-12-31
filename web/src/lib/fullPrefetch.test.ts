import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  closeTab,
  diffKey,
  diffPrefix,
  highlightQuery,
  highlightKey,
  prefetchDiff,
  prefetchDiffs,
  prefetchHighlights,
  prKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeSession } from "../test/fixtures.tsx";
import { fullPrefetchItem, fullPrefetchQueueFor, runFullPrefetchBatch } from "./fullPrefetch.ts";
import { refreshMovedScope } from "./viewReaction.ts";

const path = "src/a.ts";
const fullDiff = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      oldBlob: "old-blob",
      newBlob: "new-blob",
      displayPath: path,
      status: "modified",
      binary: false,
      additions: 0,
      deletions: 0,
      hunks: [],
    },
  ],
};

describe("fullPrefetchItem", () => {
  afterEach(() => queryClient.clear());

  it("is done while the cache holds the Full diff and both sides' highlighting, and not once it drops them", () => {
    const session = makeSession();
    const item = fullPrefetchItem(fixtureRef, session, "head", path, true);
    expect(item.done()).toBe(false);
    queryClient.setQueryData(
      diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", path, 100000, true),
      fullDiff,
    );
    expect(item.done()).toBe(false);
    for (const [blob, rev] of [
      ["old-blob", session.base],
      ["new-blob", session.head],
    ] as const) {
      queryClient.setQueryData(highlightKey(fixtureRef, blob, rev, path), {
        blob,
        language: null,
        lines: null,
      });
    }
    expect(item.done()).toBe(true);
    queryClient.removeQueries({
      queryKey: diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", path, 100000, true),
    });
    expect(item.done()).toBe(false);
  });

  it("an invalidated Full diff is work again, and a push makes it a new item", async () => {
    const session = makeSession();
    queryClient.setQueryData(
      diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", path, 100000, true),
      {
        ...fullDiff,
        files: [{ ...fullDiff.files[0]!, oldBlob: null, newBlob: null }],
      },
    );
    const item = fullPrefetchItem(fixtureRef, session, "head", path, true);
    expect(item.done()).toBe(true);
    await queryClient.invalidateQueries({ queryKey: diffPrefix(fixtureRef), refetchType: "none" });
    expect(item.done()).toBe(false);
    const pushed = fullPrefetchItem(fixtureRef, { ...session, head: "pushed" }, "head", path, true);
    expect(pushed.id).not.toBe(item.id);
  });
});

describe("prefetchDiff", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  // The app's cache keeps everything a pane reads for the whole session; a
  // prefetch nobody went on to read must not ride on that, or a long pass
  // through a big folder keeps every file's Full diff in memory.
  it("drops a prefetched diff nobody reads after its gc window, and keeps one a pane reads", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(fullDiff), { status: 200 })),
    );
    const unread = diffKey(fixtureRef, "unbound", "head", path, 100000, true);
    const read = diffKey(fixtureRef, "unbound", "head", "src/b.ts", 100000, true);
    await prefetchDiff(fixtureRef, "unbound", "head", path, 100000, true);
    await prefetchDiff(fixtureRef, "unbound", "head", "src/b.ts", 100000, true);
    const observer = new QueryObserver(queryClient, { queryKey: read, enabled: false });
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(queryClient.getQueryData(unread)).toBeUndefined();
    expect(queryClient.getQueryData(read)).toBeDefined();
    unsubscribe();
  });

  it("tab close stops and drops its full-prefetch queue", () => {
    const key = prKey(fixtureRef);
    const queue = fullPrefetchQueueFor(key);
    const stop = vi.spyOn(queue, "stop");
    closeTab(key);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(fullPrefetchQueueFor(key)).not.toBe(queue);
  });
});

/** A bulk request's JSON body. No cast: `JSON.parse` returns `any`, which the return type annotates. */
const bulkBody = (
  init?: RequestInit,
): { paths?: string[]; sides?: { rev: string; path: string }[] } =>
  typeof init?.body === "string" ? JSON.parse(init.body) : {};

describe("runFullPrefetchBatch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  // Each in-view file used to cost two requests of its own (its Full diff,
  // then one per side's highlighting); a batch is two requests in all.
  it("fetches a batch's Full diffs in one request and all their highlighting in another", async () => {
    const session = makeSession();
    const paths = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const fileFor = (p: string) => ({
      ...fullDiff.files[0]!,
      oldPath: p,
      path: p,
      displayPath: p,
      oldBlob: `old-${p}`,
      newBlob: `new-${p}`,
    });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        requests.push(input);
        const body = bulkBody(init);
        const payload = input.includes("/diff/bulk")
          ? {
              diffs: (body.paths ?? []).map((p) => ({
                revs: { left: "base-sha", right: "head-sha" },
                whitespaceOnly: false,
                files: [fileFor(p)],
              })),
            }
          : {
              sides: (body.sides ?? []).map((side) => ({
                blob: `${side.rev === session.base ? "old" : "new"}-${side.path}`,
                language: "typescript",
                lines: ["x"],
              })),
            };
        return new Response(JSON.stringify(payload), { status: 200 });
      }),
    );
    const items = paths.map((p) => fullPrefetchItem(fixtureRef, session, "head", p, true));
    await runFullPrefetchBatch(items);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain("/diff/bulk");
    expect(requests[1]).toContain("/highlight/bulk");
    expect(items.every((item) => item.done())).toBe(true);
  });

  it("a row that mounts while the batch's highlighting is in flight sends its own GET to promote and resolves before the batch", async () => {
    const session = makeSession();
    queryClient.setQueryData(
      diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", path, 100000, true),
      fullDiff,
    );
    const requests: string[] = [];
    const reply: { resolve?: (response: Response) => void } = {};
    const lines = ["<b>new</b>"];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        requests.push(input);
        if (input.includes("/highlight/bulk")) {
          return new Promise<Response>((resolve) => {
            reply.resolve = resolve;
          });
        }
        if (input.includes("/highlight?")) {
          return Promise.resolve(
            new Response(JSON.stringify({ blob: "new-blob", language: "typescript", lines }), {
              status: 200,
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      }),
    );
    let batchSettled = false;
    const batch = runFullPrefetchBatch([
      fullPrefetchItem(fixtureRef, session, "head", path, true),
    ]).then(() => {
      batchSettled = true;
    });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    // The row's own query, as `useBlobHighlight` asks it.
    const observer = new QueryObserver(queryClient, {
      ...highlightQuery(fixtureRef, "new-blob", session.head, path),
      staleTime: Infinity,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    await vi.waitFor(() => expect(observer.getCurrentResult().data?.lines).toEqual(lines));
    expect(batchSettled).toBe(false);
    expect(requests.filter((url) => url.includes("/highlight?"))).toHaveLength(1);
    reply.resolve?.(
      new Response(
        JSON.stringify({
          sides: [
            { blob: "old-blob", language: "typescript", lines: ["<b>old</b>"] },
            { blob: "new-blob", language: "typescript", lines },
          ],
        }),
        { status: 200 },
      ),
    );
    await batch;
    unsubscribe();
  });

  // The diff never waits for highlighting: a prefetched diff lands at once,
  // even in place of a cached one, and asks for no highlighting itself.
  it("a prefetched diff that replaces a cached one lands at once, asking no highlighting", async () => {
    const key = diffKey(fixtureRef, "unbound", "head", path, 100000, true);
    queryClient.setQueryData(key, fullDiff);
    const pushed = {
      ...fullDiff,
      revs: { left: "base-sha", right: "new-head" },
      files: [{ ...fullDiff.files[0]!, newBlob: "pushed-blob" }],
    };
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        asked.push(input);
        if (input.includes("/diff/bulk")) {
          return Promise.resolve(
            new Response(JSON.stringify({ diffs: [pushed] }), { status: 200 }),
          );
        }
        return new Promise<Response>(() => {});
      }),
    );
    void queryClient.invalidateQueries({ queryKey: key, refetchType: "none" });
    await prefetchDiffs(fixtureRef, "unbound", "head", [path], 100000, true);
    expect(queryClient.getQueryData(key)).toEqual(pushed);
    expect(asked.filter((url) => url.includes("/highlight"))).toEqual([]);
  });
});

// Every writer of a per-file diff entry lands through a query fetch, and a
// highlight batch's failures never leave a row without its own way to ask.
describe("bulk prefetch writes and highlight batches", () => {
  afterEach(() => {
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  const cached = (p: string) => ({
    ...fullDiff,
    files: [{ ...fullDiff.files[0]!, path: p, displayPath: p, oldPath: p }],
  });
  const pushed = (p: string) => ({
    ...fullDiff,
    revs: { left: "base-sha", right: "new-head" },
    files: [{ ...fullDiff.files[0]!, path: p, displayPath: p, oldPath: p, newBlob: `pushed-${p}` }],
  });
  const seedStale = async (p: string, scope = "head"): Promise<readonly unknown[]> => {
    const key = diffKey(fixtureRef, "unbound", scope, p, 100000, true);
    queryClient.setQueryData(key, cached(p));
    await queryClient.invalidateQueries({ queryKey: key, refetchType: "none" });
    return key;
  };

  it("a bulk replacement asked before its view moved never lands as fresh", async () => {
    const key = await seedStale(path, "c1oid");
    const reply: { resolve?: (response: Response) => void } = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            reply.resolve = resolve;
          }),
      ),
    );
    const prefetch = prefetchDiffs(fixtureRef, "unbound", "c1oid", [path], 100000, true);
    await vi.waitFor(() => expect(reply.resolve).toBeDefined());
    // The scope's resolution moves while the batch is in flight.
    refreshMovedScope(prKey(fixtureRef), "c1oid");
    reply.resolve?.(new Response(JSON.stringify({ diffs: [pushed(path)] })));
    await prefetch;
    await vi.waitFor(() => expect(queryClient.getQueryState(key)?.fetchStatus).toBe("idle"));
    // The batch's answer was for the old resolution: it is not the entry's
    // data, and the entry is still due a refetch.
    expect(queryClient.getQueryData(key)).toEqual(cached(path));
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it("a failed highlight batch leaves a row that joined it to ask on its own", async () => {
    const side = { blob: "new-blob", rev: "head-sha", path };
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        asked.push(input);
        if (input.includes("/highlight/bulk")) throw new Error("offline");
        return new Response(
          JSON.stringify({ blob: "new-blob", language: "typescript", lines: ["x"] }),
        );
      }),
    );
    const batch = prefetchHighlights(fixtureRef, [side]);
    const observer = new QueryObserver(queryClient, {
      ...highlightQuery(fixtureRef, side.blob, side.rev, side.path),
      staleTime: Infinity,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    await batch;
    await vi.waitFor(() => expect(observer.getCurrentResult().data?.lines).toEqual(["x"]));
    unsubscribe();
    expect(asked.filter((url) => url.includes("/highlight?"))).toHaveLength(1);
  });

  it("a side the batch has no file for is no highlighting, not a failure", async () => {
    const side = { blob: "new-blob", rev: "head-sha", path };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ sides: [null] }))),
    );
    await prefetchHighlights(fixtureRef, [side]);
    const state = queryClient.getQueryState(highlightKey(fixtureRef, side.blob, side.rev, path));
    expect(state?.status).toBe("success");
    expect(state?.data).toEqual({ blob: "new-blob", language: null, lines: null });
  });
});
