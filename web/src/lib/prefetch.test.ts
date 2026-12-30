import { describe, expect, it, vi } from "vitest";

import { createPrefetchQueue, prefetchable } from "./prefetch.ts";

const setup = (batchSize = 2) => {
  vi.useFakeTimers();
  /** Stands in for the query cache: what a finished batch put there. */
  const cache = new Set<string>();
  const batches: string[][] = [];
  const finish: (() => void)[] = [];
  const queue = createPrefetchQueue<{ id: string; done: () => boolean }>({
    batchSize,
    idleMs: 150,
    runBatch: (items) => {
      batches.push(items.map((item) => item.id));
      return new Promise<void>((resolve) =>
        finish.push(() => {
          for (const item of items) cache.add(item.id);
          resolve();
        }),
      );
    },
  });
  const item = (id: string) => ({ id, done: () => cache.has(id) });
  const finishNext = async (): Promise<void> => {
    finish.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { queue, batches, item, cache, finishNext };
};

describe("createPrefetchQueue", () => {
  it("waits for idle, then runs one batch at a time", async () => {
    const { queue, batches, item, finishNext } = setup();
    queue.want("pane", [item("a"), item("b"), item("c")]);
    expect(batches).toEqual([]);
    await vi.advanceTimersByTimeAsync(150);
    expect(batches).toEqual([["a", "b"]]);
    await finishNext();
    expect(batches).toEqual([["a", "b"], ["c"]]);
    vi.useRealTimers();
  });

  // Every pane of a PR tab shares one queue: two panes showing overlapping
  // files fetch each file once, in the same batches, not twice in parallel.
  it("serves every pane from one queue, each file once", async () => {
    const { queue, batches, item } = setup(4);
    queue.want("left", [item("a"), item("b")]);
    queue.want("right", [item("b"), item("c")]);
    await vi.advanceTimersByTimeAsync(150);
    expect(batches).toEqual([["a", "b", "c"]]);
    vi.useRealTimers();
  });

  // A pane mounting is itself a busy moment (its rows render): its first
  // wants wait for idle like any others, even if the queue was idle already.
  it("a pane that joins waits for idle, even when the queue already is", async () => {
    const { queue, batches, item, finishNext } = setup(4);
    queue.want("left", [item("a")]);
    await vi.advanceTimersByTimeAsync(150);
    await finishNext();
    queue.want("right", [item("b")]);
    expect(batches).toEqual([["a"]]);
    await vi.advanceTimersByTimeAsync(150);
    expect(batches).toEqual([["a"], ["b"]]);
    vi.useRealTimers();
  });

  it("a pane that goes away takes its wants with it", async () => {
    const { queue, batches, item } = setup(4);
    queue.want("left", [item("a")]);
    queue.want("right", [item("b")]);
    queue.release("left");
    await vi.advanceTimersByTimeAsync(150);
    expect(batches).toEqual([["b"]]);
    vi.useRealTimers();
  });

  it("a scroll postpones everything not yet started", async () => {
    const { queue, batches, item } = setup();
    queue.want("pane", [item("a")]);
    await vi.advanceTimersByTimeAsync(100);
    queue.noteScroll();
    await vi.advanceTimersByTimeAsync(100);
    expect(batches).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);
    expect(batches).toEqual([["a"]]);
    vi.useRealTimers();
  });

  it("drops items no longer wanted, and never runs one twice", async () => {
    const { queue, batches, item, finishNext } = setup(1);
    queue.want("pane", [item("a"), item("b"), item("c")]);
    await vi.advanceTimersByTimeAsync(150);
    queue.want("pane", [item("a"), item("d")]);
    await finishNext();
    await vi.advanceTimersByTimeAsync(150);
    expect(batches).toEqual([["a"], ["d"]]);
    vi.useRealTimers();
  });

  it("the cache decides what is done: an entry that left it is prefetched again", async () => {
    const { queue, batches, item, cache, finishNext } = setup();
    queue.want("pane", [item("a")]);
    await vi.advanceTimersByTimeAsync(150);
    await finishNext();
    queue.want("pane", [item("a")]);
    await vi.advanceTimersByTimeAsync(150);
    expect(batches).toEqual([["a"]]);
    cache.delete("a");
    queue.want("pane", [item("a")]);
    await vi.advanceTimersByTimeAsync(150);
    expect(batches).toEqual([["a"], ["a"]]);
    vi.useRealTimers();
  });

  it("a failed batch is not retried until the next want", async () => {
    vi.useFakeTimers();
    const runBatch = vi.fn(() => Promise.reject(new Error("offline")));
    const queue = createPrefetchQueue({ batchSize: 2, idleMs: 150, runBatch });
    const failing = { id: "x", done: () => false };
    queue.want("pane", [failing]);
    await vi.advanceTimersByTimeAsync(1150);
    expect(runBatch).toHaveBeenCalledTimes(1);
    queue.want("pane", [failing]);
    await vi.advanceTimersByTimeAsync(150);
    expect(runBatch).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("a pane that moves on keeps its batch under way, starts no other, and leaves others' alone", async () => {
    const { queue, batches, item, finishNext } = setup(1);
    queue.want("left", [item("a"), item("b")]);
    queue.want("right", [item("c")]);
    await vi.advanceTimersByTimeAsync(150);
    queue.dropWaiting("left");
    await finishNext();
    expect(batches).toEqual([["a"], ["c"]]);
    await finishNext();
    expect(batches).toEqual([["a"], ["c"]]);
    queue.want("left", [item("a"), item("b")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toEqual([["a"], ["c"], ["b"]]);
    vi.useRealTimers();
  });

  it("a batch that fails is not tried again for a pane that has moved on", async () => {
    vi.useFakeTimers();
    const attempts: { id: string; fail: () => void }[] = [];
    const queue = createPrefetchQueue({
      batchSize: 1,
      idleMs: 150,
      runBatch: ([item]) =>
        new Promise((_, reject) =>
          attempts.push({ id: item!.id, fail: () => reject(new Error("500")) }),
        ),
    });
    const item = (id: string) => ({ id, done: () => false });
    queue.want("left", [item("a")]);
    await vi.advanceTimersByTimeAsync(150);
    queue.dropWaiting("left");
    queue.want("right", [item("b")]);
    await vi.advanceTimersByTimeAsync(150);
    attempts[0]!.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts.map(({ id }) => id)).toEqual(["a", "b"]);
    vi.useRealTimers();
  });

  it("aborts a batch once no pane wants any of it, then goes on to what is wanted", async () => {
    vi.useFakeTimers();
    const started: { ids: string[]; signal: AbortSignal }[] = [];
    const queue = createPrefetchQueue({
      batchSize: 1,
      idleMs: 150,
      runBatch: (items, signal) => {
        started.push({ ids: items.map((item) => item.id), signal });
        return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      },
    });
    const item = (id: string) => ({ id, done: () => false });
    queue.want("left", [item("a")]);
    queue.want("right", [item("a")]);
    await vi.advanceTimersByTimeAsync(150);
    queue.want("left", [item("b")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(started.map(({ ids, signal }) => [ids, signal.aborted])).toEqual([[["a"], false]]);
    queue.release("right");
    await vi.advanceTimersByTimeAsync(0);
    expect(started.map(({ ids, signal }) => [ids, signal.aborted])).toEqual([
      [["a"], true],
      [["b"], false],
    ]);
    queue.stop();
    expect(started[1]?.signal.aborted).toBe(true);
    vi.useRealTimers();
  });
});

describe("prefetchable", () => {
  it("never a generated file; a large one only once loaded", () => {
    const loaded = new Set(["big.ts"]);
    expect(
      prefetchable({ path: "a.ts", generated: false, additions: 10, deletions: 0 }, loaded),
    ).toBe(true);
    expect(
      prefetchable(
        { path: "yarn.lock", generated: true, additions: 1, deletions: 0 },
        new Set(["yarn.lock"]),
      ),
    ).toBe(false);
    expect(
      prefetchable({ path: "huge.ts", generated: false, additions: 6000, deletions: 0 }, loaded),
    ).toBe(false);
    expect(
      prefetchable({ path: "big.ts", generated: false, additions: 6000, deletions: 0 }, loaded),
    ).toBe(true);
  });
});
