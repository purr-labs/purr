/* oxlint-disable @tanstack/query/exhaustive-deps -- each test has a client and an answer of its own */
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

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
