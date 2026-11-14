import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  commentKey,
  isInflight,
  isReviewWriteOf,
  marksWriteKey,
  replyKey,
  resetInflight,
  resolveKey,
  runExclusive,
  runQueued,
  subscribeInflight,
  whenSettled,
} from "./inflight.ts";
import { fixtureRef } from "../test/fixtures.tsx";

/** A promise plus its resolver, so a test can hold a "request" open. */
const deferred = <T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

afterEach(() => resetInflight());

describe("runExclusive", () => {
  it("returns the SAME promise for a second call with the same key, issuing one request", async () => {
    const gate = deferred<string>();
    const fn = vi.fn(() => gate.promise);
    const first = runExclusive("k", fn);
    const second = runExclusive("k", fn);
    expect(second).toBe(first);
    expect(fn).toHaveBeenCalledTimes(1);
    gate.resolve("done");
    await expect(first).resolves.toBe("done");
    await expect(second).resolves.toBe("done");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("keeps different keys independent", async () => {
    const a = vi.fn(() => Promise.resolve("a"));
    const b = vi.fn(() => Promise.resolve("b"));
    const first = runExclusive("a", a);
    const second = runExclusive("b", b);
    expect(second).not.toBe(first);
    await expect(first).resolves.toBe("a");
    await expect(second).resolves.toBe("b");
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("marks the key in flight only while it runs, clearing on success", async () => {
    const gate = deferred<void>();
    const run = runExclusive("k", () => gate.promise);
    expect(isInflight("k")).toBe(true);
    gate.resolve();
    await run;
    expect(isInflight("k")).toBe(false);
  });

  it("clears the key on failure too, so the action can be retried", async () => {
    const gate = deferred<void>();
    const run = runExclusive("k", () => gate.promise);
    expect(isInflight("k")).toBe(true);
    gate.reject(new Error("boom"));
    await expect(run).rejects.toThrow("boom");
    expect(isInflight("k")).toBe(false);
    // A retry after the failure really runs.
    const retry = vi.fn(() => Promise.resolve("ok"));
    await expect(runExclusive("k", retry)).resolves.toBe("ok");
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("turns a synchronous throw into a rejection and still clears the key", async () => {
    const run = runExclusive("k", () => {
      throw new Error("no PR open");
    });
    await expect(run).rejects.toThrow("no PR open");
    expect(isInflight("k")).toBe(false);
  });

  it("clears the key BEFORE an awaiting continuation resumes, so it can chain", async () => {
    const gate = deferred<void>();
    let inflightWhenResumed: boolean | null = null;
    const run = runExclusive("k", () => gate.promise).then(() => {
      inflightWhenResumed = isInflight("k");
    });
    gate.resolve();
    await run;
    expect(inflightWhenResumed).toBe(false);
  });

  it("notifies subscribers when a key enters and leaves flight", async () => {
    const seen: Array<readonly string[]> = [];
    const gate = deferred<void>();
    const unsubscribe = subscribeInflight((keys) => seen.push([...keys]));
    const run = runExclusive("k", () => gate.promise);
    gate.resolve();
    await run;
    unsubscribe();
    expect(seen).toEqual([["k"], []]);
  });

  it("chains runQueued behind an active runExclusive while still dropping duplicate runExclusive calls", async () => {
    const gate1 = deferred<string>();
    const gate2 = deferred<string>();
    const order: string[] = [];

    const first = runExclusive("k", async () => {
      order.push("start-1");
      const out = await gate1.promise;
      order.push("end-1");
      return out;
    });
    const duplicate = runExclusive("k", async () => {
      order.push("dup");
      return "dup";
    });
    expect(duplicate).toBe(first);

    const queued = runQueued("k", async () => {
      order.push("start-2");
      // Key remains continuously in-flight across the handoff
      expect(isInflight("k")).toBe(true);
      const out = await gate2.promise;
      order.push("end-2");
      return out;
    });

    await Promise.resolve();
    expect(order).toEqual(["start-1"]);

    gate1.resolve("one");
    await expect(first).resolves.toBe("one");
    await vi.waitFor(() => expect(order).toEqual(["start-1", "end-1", "start-2"]));
    expect(isInflight("k")).toBe(true);

    gate2.resolve("two");
    await expect(queued).resolves.toBe("two");
    expect(isInflight("k")).toBe(false);
    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);
  });
});

describe("key builders", () => {
  it("keys a reply and a resolve of the same thread separately", () => {
    expect(replyKey("T_1")).not.toBe(resolveKey("T_1"));
  });

  it("keys two different threads independently", () => {
    expect(resolveKey("T_1")).not.toBe(resolveKey("T_2"));
  });

  it("includes the PR ref where the target id isn't globally unique", () => {
    const other = { owner: "octo", repo: "purr", number: 8 };
    expect(commentKey(fixtureRef, "a.ts", "RIGHT", 3)).not.toBe(
      commentKey(other, "a.ts", "RIGHT", 3),
    );
    expect(marksWriteKey(fixtureRef)).not.toBe(marksWriteKey(other));
  });

  it("keys the same anchor's comment by side and line", () => {
    expect(commentKey(fixtureRef, "a.ts", "RIGHT", 3)).not.toBe(
      commentKey(fixtureRef, "a.ts", "LEFT", 3),
    );
    expect(commentKey(fixtureRef, "a.ts", "RIGHT", 3)).not.toBe(
      commentKey(fixtureRef, "a.ts", "RIGHT", 4),
    );
  });
});

describe("whenSettled", () => {
  beforeEach(() => resetInflight());

  it("waits for the matching mutations in flight when called, either outcome, and ignores others", async () => {
    let releaseA!: () => void;
    let failB!: (error: Error) => void;
    const a = runExclusive("reviewed:o/r#1:a.ts", () => new Promise<void>((r) => (releaseA = r)));
    const b = runQueued("marksWrite:o/r#1", () => new Promise<void>((_r, j) => (failB = j)));
    void b.catch(() => undefined);
    void runExclusive("comment:o/r#1:a.ts:RIGHT:1", () => new Promise<void>(() => {}));
    let settled = false;
    const waiting = whenSettled((key) => !key.startsWith("comment:")).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    releaseA();
    await a;
    await Promise.resolve();
    expect(settled).toBe(false);
    failB(new Error("boom"));
    await waiting;
    expect(settled).toBe(true);
  });

  it("waits for the tail of a queue, not just its first run", async () => {
    const releases: (() => void)[] = [];
    const first = runQueued("marksWrite:o/r#1", () => new Promise<void>((r) => releases.push(r)));
    const second = runQueued("marksWrite:o/r#1", () => new Promise<void>((r) => releases.push(r)));
    let settled = false;
    const waiting = whenSettled((key) => key === "marksWrite:o/r#1").then(() => {
      settled = true;
    });
    releases[0]!();
    await first;
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.waitFor(() => expect(releases.length).toBe(2));
    releases[1]!();
    await second;
    await waiting;
    expect(settled).toBe(true);
  });

  it("isReviewWriteOf matches one PR's review writes only", () => {
    const ref = { owner: "o", repo: "r", number: 1 };
    const other = { owner: "o", repo: "r", number: 12 };
    const match = isReviewWriteOf(ref);
    expect(match(marksWriteKey(ref))).toBe(true);
    expect(match(marksWriteKey(other))).toBe(false);
    expect(match(`comment:o/r#1:a.ts:RIGHT:1`)).toBe(false);
  });
});
