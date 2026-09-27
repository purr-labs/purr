import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { diffKey, highlightKey, prefetchDiff } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeSession } from "../test/fixtures.tsx";
import { fullPrefetchItem, runFullPrefetchBatch } from "./fullPrefetch.ts";

const path = "src/a.ts";
const fullDiff = {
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
    queryClient.setQueryData(diffKey(fixtureRef, "head", path, 100000, true), fullDiff);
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
    queryClient.removeQueries({ queryKey: diffKey(fixtureRef, "head", path, 100000, true) });
    expect(item.done()).toBe(false);
  });

  it("an invalidated Full diff is work again, and a push makes it a new item", async () => {
    const session = makeSession();
    queryClient.setQueryData(diffKey(fixtureRef, "head", path, 100000, true), {
      ...fullDiff,
      files: [{ ...fullDiff.files[0]!, oldBlob: null, newBlob: null }],
    });
    const item = fullPrefetchItem(fixtureRef, session, "head", path, true);
    expect(item.done()).toBe(true);
    await queryClient.invalidateQueries({ queryKey: ["diff"], refetchType: "none" });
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
    const unread = diffKey(fixtureRef, "head", path, 100000, true);
    const read = diffKey(fixtureRef, "head", "src/b.ts", 100000, true);
    await prefetchDiff(fixtureRef, "head", path, 100000, true);
    await prefetchDiff(fixtureRef, "head", "src/b.ts", 100000, true);
    const observer = new QueryObserver(queryClient, { queryKey: read, enabled: false });
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(queryClient.getQueryData(unread)).toBeUndefined();
    expect(queryClient.getQueryData(read)).toBeDefined();
    unsubscribe();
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
});
