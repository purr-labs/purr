import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import type { PrRefPayload } from "@purr/api-types";
import { ApiError } from "../api.ts";
import { adopts } from "./adoption.ts";
import { installOwnerListener, seeEpoch, resetReviewOwners } from "./reviewOwners.ts";
import {
  acknowledge,
  addPending,
  applyPendingReview,
  pendingFor,
  removePending,
  resetPendingReview,
  type PendingReview,
} from "./pendingReview.ts";
import * as reviewReads from "./reviewDemand.ts";
import { makeFile, makeSession } from "../test/fixtures.tsx";
import { toast, useUi } from "../store.ts";
import {
  busy,
  enqueue,
  isWaitingForServer,
  resetReviewQueue,
  useWaitingForServer,
  type QueuedWrite,
  type WriteOutcome,
} from "./reviewQueue.ts";

describe("reviewQueue", () => {
  const pr: PrRefPayload = {
    locator: "L7",
    repoPath: "octo/purr",
    repoName: "purr",
    repoOwner: "octo",
    number: 7,
  };

  const fakeIntent = {
    scope: "head",
    revs: { base: "base-sha", head: "head-sha" },
    headRevs: { base: "base-sha", head: "head-sha" },
    change: { kind: "check" as const, verdicts: new Map([["a.ts", true]]) },
    seq: 1,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    resetReviewQueue();
    resetReviewOwners();
    resetPendingReview();
    installOwnerListener();
    seeEpoch(pr, 1);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends writes in FIFO order with unique op ids and the current epoch", async () => {
    const opsSent: string[] = [];
    const epochsSent: number[] = [];

    const write1: QueuedWrite<{ id: number }> = {
      intent: fakeIntent,
      send: (op, epoch) => {
        opsSent.push(op);
        epochsSent.push(epoch);
        return Promise.resolve({ id: 1 });
      },
      landed: vi.fn(),
    };

    const write2: QueuedWrite<{ id: number }> = {
      intent: fakeIntent,
      send: (op, epoch) => {
        opsSent.push(op);
        epochsSent.push(epoch);
        return Promise.resolve({ id: 2 });
      },
      landed: vi.fn(),
    };

    const p1 = enqueue(pr, write1);
    const p2 = enqueue(pr, write2);

    const [res1, res2] = await Promise.all([p1, p2]);

    expect(res1).toEqual({ kind: "answered", answer: { id: 1 } });
    expect(res2).toEqual({ kind: "answered", answer: { id: 2 } });
    expect(opsSent).toHaveLength(2);
    expect(opsSent[0]).not.toBe(opsSent[1]);
    expect(epochsSent).toEqual([1, 1]);
  });

  it("spec item 17: connection lost while queued on server — stays shown until lookup says committed, never resent", async () => {
    let sendCalls = 0;
    let lookupCalls = 0;

    const write: QueuedWrite<{ ok: boolean }> = {
      intent: fakeIntent,
      send: (_op, _epoch) => {
        sendCalls++;
        return Promise.reject(new TypeError("Failed to fetch")); // network error
      },
      landed: vi.fn(),
    };

    // Fake fetch for lookup
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/review/ops/")) {
          lookupCalls++;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ status: "committed", committed: 5 }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const outcomePromise = enqueue(pr, write);
    await vi.advanceTimersByTimeAsync(10);

    const outcome = await outcomePromise;
    expect(outcome).toEqual({ kind: "committed", committed: 5, epoch: 1 });
    expect(sendCalls).toBe(1); // Never resent!
    expect(lookupCalls).toBe(1);
    expect(write.landed).toHaveBeenCalledWith(outcome);
  });

  it("spec item 17 (refused): write refused by server lookup drops the intent", async () => {
    const write: QueuedWrite<{ ok: boolean }> = {
      intent: fakeIntent,
      send: () => Promise.reject(new Error("network timeout")),
      landed: vi.fn(),
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/review/ops/")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ status: "refused" }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const outcome = await enqueue(pr, write);
    expect(outcome).toEqual({ kind: "refused", reason: "refused by server" });
    expect(write.landed).toHaveBeenCalledWith(outcome);
  });

  it("spec item 18: while outcome is unknown, later writes wait; waitingForServer is true while lookup fails", async () => {
    let lookupAttempts = 0;
    let sendCalls2 = 0;

    const write1: QueuedWrite<{ ok: boolean }> = {
      intent: fakeIntent,
      send: () => Promise.reject(new Error("network cut")),
      landed: vi.fn(),
    };

    const write2: QueuedWrite<{ second: boolean }> = {
      intent: fakeIntent,
      send: () => {
        sendCalls2++;
        return Promise.resolve({ second: true });
      },
      landed: vi.fn(),
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/review/ops/")) {
          lookupAttempts++;
          if (lookupAttempts === 1) {
            return Promise.reject(new Error("still offline"));
          }
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ status: "committed", committed: 3 }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const { result: hookResult } = renderHook(() => useWaitingForServer(pr));
    const p1 = enqueue(pr, write1);
    const p2 = enqueue(pr, write2);

    await vi.advanceTimersByTimeAsync(10);
    // Lookup failed on first attempt: waiting for server is true!
    expect(isWaitingForServer(pr)).toBe(true);
    expect(hookResult.current).toBe(true);
    expect(sendCalls2).toBe(0); // write2 is NOT sent yet!

    // Advance past lookup backoff (1s)
    await vi.advanceTimersByTimeAsync(1100);

    const [out1, out2] = await Promise.all([p1, p2]);
    expect(isWaitingForServer(pr)).toBe(false);
    expect(hookResult.current).toBe(false);
    expect(out1).toEqual({ kind: "committed", committed: 3, epoch: 1 });
    expect(out2).toEqual({ kind: "answered", answer: { second: true } });
    expect(sendCalls2).toBe(1);
  });

  it("a 409 pending duplicate is looked up and not adopted directly", async () => {
    let lookupCalled = false;
    const write: QueuedWrite<unknown> = {
      intent: fakeIntent,
      send: () => Promise.reject(new ApiError("in flight", 409, "pending")),
      landed: vi.fn(),
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/review/ops/")) {
          lookupCalled = true;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ status: "committed", committed: 4 }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const outcome = await enqueue(pr, write);
    expect(lookupCalled).toBe(true);
    expect(outcome).toEqual({ kind: "committed", committed: 4, epoch: 1 });
  });

  it("a pending lookup is asked again after one second without backoff", async () => {
    let lookups = 0;
    const write: QueuedWrite<unknown> = {
      intent: fakeIntent,
      send: () => Promise.reject(new Error("lost")),
      landed: vi.fn(),
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/review/ops/")) {
          lookups++;
          if (lookups === 1) {
            return Promise.resolve({
              ok: true,
              json: () => Promise.resolve({ status: "pending" }),
            });
          }
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ status: "committed", committed: 7 }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const outcomePromise = enqueue(pr, write);
    await vi.advanceTimersByTimeAsync(10);
    expect(lookups).toBe(1);

    // Pending asks again after 1s
    await vi.advanceTimersByTimeAsync(1050);
    expect(lookups).toBe(2);

    const outcome = await outcomePromise;
    expect(outcome).toEqual({ kind: "committed", committed: 7, epoch: 1 });
  });

  it("a lookup answer with an unrecognised status is retried with backoff, never in a tight loop", async () => {
    let lookups = 0;
    const write: QueuedWrite<unknown> = {
      intent: fakeIntent,
      send: () => Promise.reject(new Error("lost")),
      landed: vi.fn(),
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/review/ops/")) {
          lookups++;
          // A runaway loop must fail the test rather than hang it.
          if (lookups > 50) throw new Error("lookup retried without waiting");
          const body = lookups === 1 ? { files: [] } : { status: "committed", committed: 3 };
          return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const outcomePromise = enqueue(pr, write);
    await vi.advanceTimersByTimeAsync(10);
    expect(lookups).toBe(1);
    expect(isWaitingForServer(pr)).toBe(true);

    // The first backoff step is one second.
    await vi.advanceTimersByTimeAsync(1050);
    expect(lookups).toBe(2);
    expect(await outcomePromise).toEqual({ kind: "committed", committed: 3, epoch: 1 });
  });

  it("a reset stops a running drain: a send answered after it lands nothing, and the dropped queue is not drained further", async () => {
    const sent: { answer?: (value: unknown) => void } = {};
    const first: QueuedWrite<unknown> = {
      intent: fakeIntent,
      send: () =>
        new Promise((resolve) => {
          sent.answer = resolve;
        }),
      landed: vi.fn(),
    };
    const second: QueuedWrite<unknown> = {
      intent: fakeIntent,
      send: vi.fn(() => Promise.resolve({})),
      landed: vi.fn(),
    };

    void enqueue(pr, first);
    void enqueue(pr, second);
    await vi.advanceTimersByTimeAsync(10);

    resetReviewQueue();
    expect(sent.answer).toBeDefined();
    sent.answer?.({});
    await vi.advanceTimersByTimeAsync(60_000);

    expect(first.landed).not.toHaveBeenCalled();
    expect(second.send).not.toHaveBeenCalled();
    expect(second.landed).not.toHaveBeenCalled();
    expect(busy(pr)).toBe(false);
  });

  it("a reset stops a running lookup: no retry fires after it", async () => {
    let lookups = 0;
    const write: QueuedWrite<unknown> = {
      intent: fakeIntent,
      send: () => Promise.reject(new Error("lost")),
      landed: vi.fn(),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/review/ops/")) lookups++;
        return Promise.reject(new TypeError("offline"));
      }),
    );

    void enqueue(pr, write);
    await vi.advanceTimersByTimeAsync(10);
    expect(lookups).toBe(1);

    resetReviewQueue();
    // Every backoff step there is: a lookup still running would ask again.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lookups).toBe(1);
    expect(isWaitingForServer(pr)).toBe(false);
    expect(write.landed).not.toHaveBeenCalled();
  });

  it("a non-JSON 2xx body is treated as an unknown outcome", async () => {
    const write: QueuedWrite<unknown> = {
      intent: fakeIntent,
      send: () => Promise.reject(new SyntaxError("Unexpected token < in JSON at position 0")),
      landed: vi.fn(),
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/review/ops/")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ status: "committed", committed: 2 }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const outcome = await enqueue(pr, write);
    expect(outcome).toEqual({ kind: "committed", committed: 2, epoch: 1 });
  });

  it("a 409 stale_epoch outcome resolves to owner outcome", async () => {
    const write: QueuedWrite<unknown> = {
      intent: fakeIntent,
      send: () => Promise.reject(new ApiError("new owner", 409, "stale_epoch", undefined, 2)),
      landed: vi.fn(),
    };

    const outcome = await enqueue(pr, write);
    expect(outcome).toEqual({ kind: "owner", epoch: 2 });
  });

  it("busy(pr) excludes the write whose landed is running", async () => {
    let busyDuringLanded = true;
    let resolveSend!: (val: { done: boolean }) => void;
    const sendPromise = new Promise<{ done: boolean }>((res) => (resolveSend = res));

    const write: QueuedWrite<{ done: boolean }> = {
      intent: fakeIntent,
      send: () => sendPromise,
      landed: () => {
        busyDuringLanded = busy(pr);
      },
    };

    expect(busy(pr)).toBe(false);
    const p = enqueue(pr, write);
    expect(busy(pr)).toBe(true);

    resolveSend({ done: true });
    await vi.advanceTimersByTimeAsync(10);
    await p;

    // During landed with no other write in queue, busy is false!
    expect(busyDuringLanded).toBe(false);
    expect(busy(pr)).toBe(false);
  });

  describe("owner transitions (spec item 13)", () => {
    it("a lower-epoch answer arriving after a higher one is ignored", () => {
      seeEpoch(pr, 2);
      expect(seeEpoch(pr, 1)).toBe("lower");
      const current = makeSession({ stamp: { epoch: 2, revision: 1 } });
      const lower = makeSession({ stamp: { epoch: 1, revision: 10 } });
      expect(adopts(pr, current, lower)).toBe(false);
    });

    it("acknowledged layers drop on the first new-epoch snapshot", () => {
      seeEpoch(pr, 1);
      const layer: PendingReview = {
        scope: "head",
        revs: { base: "base-sha", head: "head-sha" },
        headRevs: { base: "base-sha", head: "head-sha" },
        change: { kind: "check", verdicts: new Map([["a.ts", true]]) },
        ack: {
          at: 2,
          epoch: 1,
          identities: { head: "head-id-1" },
          rows: [
            { scope: "head", path: "a.ts", reviewed: true, coverage: { covered: 1, total: 1 } },
          ],
        },
        seq: 1,
      };
      addPending(pr, layer);
      expect(pendingFor(pr)).toHaveLength(1);

      // Higher epoch arrives: owner change occurs
      seeEpoch(pr, 2);

      // Acknowledged layers from the old epoch drop
      expect(pendingFor(pr)).toHaveLength(0);
      const s = makeSession({
        stamp: { epoch: 2, revision: 1 },
        headFiles: [makeFile("a.ts", { reviewed: false })],
      });
      const composed = applyPendingReview(s, pendingFor(pr));
      expect(composed.headFiles.find((f) => f.path === "a.ts")?.reviewed).toBe(false);
    });

    it("a queued, unsent write is sent with the new epoch", async () => {
      seeEpoch(pr, 1);
      const epochsSent: number[] = [];
      const write1: QueuedWrite<{ id: number }> = {
        intent: fakeIntent,
        send: (_op, epoch) => {
          epochsSent.push(epoch);
          return Promise.reject(new ApiError("stale epoch", 409, "stale_epoch", undefined, 2));
        },
        landed: vi.fn(),
      };

      const write2: QueuedWrite<{ id: number }> = {
        intent: fakeIntent,
        send: (_op, epoch) => {
          epochsSent.push(epoch);
          return Promise.resolve({ id: 2 });
        },
        landed: vi.fn(),
      };

      const p1 = enqueue(pr, write1);
      const p2 = enqueue(pr, write2);

      const [res1, res2] = await Promise.all([p1, p2]);
      expect(res1).toEqual({ kind: "owner", epoch: 2 });
      expect(res2).toEqual({ kind: "answered", answer: { id: 2 } });
      expect(epochsSent).toEqual([1, 2]);
    });

    it("a write sent to the old owner whose lookup answers unknown-owner drops with the toast and is not resent", async () => {
      let sendCalls = 0;
      let lookupCalls = 0;

      const write: QueuedWrite<{ ok: boolean }> = {
        intent: fakeIntent,
        send: () => {
          sendCalls++;
          return Promise.reject(new Error("network error"));
        },
        landed: vi.fn((outcome) => {
          if (outcome.kind === "owner") {
            removePending(pr, fakeIntent);
            toast("Your change wasn't saved: purr restarted. Try again.");
          }
        }),
      };

      addPending(pr, fakeIntent);
      expect(pendingFor(pr)).toHaveLength(1);

      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url.includes("/review/ops/")) {
            lookupCalls++;
            return Promise.resolve({
              ok: true,
              json: () => Promise.resolve({ status: "unknown-owner" }),
            });
          }
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }),
      );

      const outcomePromise = enqueue(pr, write);
      await vi.advanceTimersByTimeAsync(10);
      const outcome = await outcomePromise;

      expect(outcome).toEqual({ kind: "owner", epoch: null });
      expect(sendCalls).toBe(1); // Not resent!
      expect(lookupCalls).toBe(1);
      expect(pendingFor(pr)).toHaveLength(0); // Dropped!
      expect(useUi.getState().toast?.message).toBe(
        "Your change wasn't saved: purr restarted. Try again.",
      );
    });

    it("a landed that throws → send called once, queue moves on, busy false", async () => {
      let sendCalls1 = 0;
      let sendCalls2 = 0;

      const write1: QueuedWrite<{ id: number }> = {
        intent: fakeIntent,
        send: () => {
          sendCalls1++;
          return Promise.resolve({ id: 1 });
        },
        landed: () => {
          throw new Error("unhandled error in landed");
        },
      };

      const write2: QueuedWrite<{ id: number }> = {
        intent: fakeIntent,
        send: () => {
          sendCalls2++;
          return Promise.resolve({ id: 2 });
        },
        landed: vi.fn(),
      };

      const p1 = enqueue(pr, write1);
      const p2 = enqueue(pr, write2);

      const [res1, res2] = await Promise.all([p1, p2]);
      expect(res1).toEqual({ kind: "answered", answer: { id: 1 } });
      expect(res2).toEqual({ kind: "answered", answer: { id: 2 } });
      expect(sendCalls1).toBe(1);
      expect(sendCalls2).toBe(1);
      expect(busy(pr)).toBe(false);
    });

    it("send resolves with a duplicate body → landed gets no rows/at acknowledgement, a fresh read is raised, the queue moves on", async () => {
      let landedOutcome: WriteOutcome<unknown> | null = null;
      let write2Sent = false;
      const needAllSpy = vi.spyOn(reviewReads, "needAll");

      addPending(pr, fakeIntent);

      type DuplicateAnswer = {
        duplicate: boolean;
        status: string;
        committed: number;
      };

      const write1: QueuedWrite<DuplicateAnswer> = {
        intent: fakeIntent,
        send: () =>
          Promise.resolve({
            duplicate: true,
            status: "committed",
            committed: 5,
          }),
        landed: (outcome) => {
          landedOutcome = outcome;
          if (outcome.kind === "answered") {
            acknowledge(pr, fakeIntent, {
              at: 0,
              epoch: 1,
              identities: {},
            });
          } else if (outcome.kind === "committed") {
            acknowledge(pr, fakeIntent, {
              at: outcome.committed,
              epoch: outcome.epoch,
              identities: {},
            });
          }
        },
      };

      const write2: QueuedWrite<unknown> = {
        intent: fakeIntent,
        send: () => {
          write2Sent = true;
          return Promise.resolve({ ok: true });
        },
        landed: vi.fn(),
      };

      const p1 = enqueue(pr, write1);
      const p2 = enqueue(pr, write2);

      const [out1, out2] = await Promise.all([p1, p2]);

      expect(landedOutcome).toEqual({ kind: "committed", committed: 5, epoch: 1 });
      expect(out1).toEqual({ kind: "committed", committed: 5, epoch: 1 });
      expect(out2).toEqual({ kind: "answered", answer: { ok: true } });
      expect(needAllSpy).toHaveBeenCalledWith(pr, "fresh");
      expect(write2Sent).toBe(true);

      const acknowledged = pendingFor(pr).find((p) => p.seq === fakeIntent.seq);
      expect(acknowledged?.ack?.rows).toBeUndefined();
    });
  });
});
