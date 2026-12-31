/* oxlint-disable @tanstack/query/exhaustive-deps -- each test has a client and an answer of its own */
import { onlineManager, QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { defineQuery } from "./define.ts";
import { fetchHeld, holdAnswer } from "./hold.ts";

const setUp = () => {
  const client = new QueryClient();
  const { promise: answered, resolve: answer } = Promise.withResolvers<string>();
  const signals: AbortSignal[] = [];
  const def = defineQuery<string>({
    class: "snapshot",
    account: "local",
    queryKey: ["repo", "held"],
    queryFn: ({ signal }) => {
      signals.push(signal);
      return answered;
    },
  });
  return { client, answer, signals, def };
};

describe("holdAnswer", () => {
  it("cancels a fetch only when the last holder lets go", async () => {
    const { client, answer, signals, def } = setUp();
    const first = vi.fn();
    const second = vi.fn();
    const releaseFirst = holdAnswer(client, def, first);
    const releaseSecond = holdAnswer(client, def, second);
    releaseFirst();
    expect(signals.map((s) => s.aborted)).toEqual([false]);
    answer("defined");
    await vi.waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith("defined"));
    expect(first).not.toHaveBeenCalled();
    releaseSecond();
    expect(client.getQueryData(def.queryKey)).toBe("defined");
  });

  it("cancels the fetch nobody holds any more, leaving no error behind", () => {
    const { client, signals, def } = setUp();
    holdAnswer(client, def)();
    expect(signals.map((s) => s.aborted)).toEqual([true]);
    expect(client.getQueryState(def.queryKey)?.status).toBe("pending");
  });

  it("tells of an answer already cached at once, and asks nothing", () => {
    const { client, signals, def } = setUp();
    client.setQueryData(def.queryKey, "cached");
    const told = vi.fn();
    holdAnswer(client, def, told);
    expect(told).toHaveBeenCalledExactlyOnceWith("cached");
    expect(signals).toEqual([]);
  });
});

describe("fetchHeld", () => {
  const mounted: QueryClient[] = [];
  /** Goes offline with a client that hears the network come back, as the app's does. */
  const goOffline = (client: QueryClient): void => {
    client.mount();
    mounted.push(client);
    onlineManager.setOnline(false);
  };
  afterEach(() => {
    onlineManager.setOnline(true);
    for (const client of mounted.splice(0)) client.unmount();
  });

  it("started offline, it waits for the network and then fetches", async () => {
    const { client, answer, signals, def } = setUp();
    goOffline(client);
    const settled = vi.fn();
    const done = fetchHeld(client, def, new AbortController().signal).then(settled);
    await Promise.resolve();
    expect(client.getQueryState(def.queryKey)?.fetchStatus).toBe("paused");
    expect(settled).not.toHaveBeenCalled();
    onlineManager.setOnline(true);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    answer("defined");
    await done;
    expect(client.getQueryData(def.queryKey)).toBe("defined");
  });

  it("let go of offline, it can be fetched again once back online", async () => {
    const { client, answer, def } = setUp();
    goOffline(client);
    const left = new AbortController();
    const first = fetchHeld(client, def, left.signal);
    left.abort();
    await first;
    const second = fetchHeld(client, def, new AbortController().signal);
    onlineManager.setOnline(true);
    answer("defined");
    await second;
    expect(client.getQueryData(def.queryKey)).toBe("defined");
  });

  it("settles with the answer, and at once when it is cached", async () => {
    const { client, answer, signals, def } = setUp();
    const { signal } = new AbortController();
    const done = fetchHeld(client, def, signal);
    answer("defined");
    await done;
    expect(client.getQueryData(def.queryKey)).toBe("defined");
    await fetchHeld(client, def, signal);
    expect(signals).toHaveLength(1);
  });

  it("an abort settles it, and cancels the fetch only when nobody else waits for it", async () => {
    const { client, signals, def } = setUp();
    const mine = new AbortController();
    const theirs = new AbortController();
    const first = fetchHeld(client, def, mine.signal);
    const second = fetchHeld(client, def, theirs.signal);
    mine.abort();
    await first;
    expect(signals.map((s) => s.aborted)).toEqual([false]);
    theirs.abort();
    await second;
    expect(signals.map((s) => s.aborted)).toEqual([true]);
  });
});
