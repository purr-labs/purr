import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { REBOUND_TEXT, type PrRefPayload } from "@purr/api-types";
import { ApiError, captureWriteBinding } from "../api.ts";
import { adopts } from "./adoption.ts";
import { installOwnerListener, seeEpoch, resetReviewOwners } from "./reviewOwners.ts";
import {
  acknowledge,
  addPending,
  applyPendingReview,
  pendingFor,
  resetPendingReview,
  type PendingReview,
} from "./pendingReview.ts";
import * as reviewReads from "./reviewDemand.ts";
import { makeFile, makeSession } from "../test/fixtures.tsx";
import {
  busy,
  CHANGE_STALE_TEXT,
  dropQueuedIntents,
  enqueue,
  isWaitingForServer,
  NotSentError,
  OWNED_ELSEWHERE_TEXT,
  recoverNow,
  resetReviewQueue,
  sendReviewWrite,
  useRecovering,
  useWaitingForServer,
  withOperation,
  type Operation,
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
      send: ({ op, epoch }) => {
        opsSent.push(op);
        epochsSent.push(epoch);
        return Promise.resolve({ id: 1 });
      },
      landed: vi.fn(),
    };

    const write2: QueuedWrite<{ id: number }> = {
      intent: fakeIntent,
      send: ({ op, epoch }) => {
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
      send: () => {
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
            json: () => Promise.resolve({ status: "committed", receipt: { committed: 5 } }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const outcomePromise = enqueue(pr, write);
    await vi.advanceTimersByTimeAsync(10);

    const outcome = await outcomePromise;
    expect(outcome).toEqual({ kind: "committed", epoch: 1, receipt: { committed: 5 } });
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
            json: () => Promise.resolve({ status: "committed", receipt: { committed: 3 } }),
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
    expect(out1).toEqual({ kind: "committed", epoch: 1, receipt: { committed: 3 } });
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
            json: () => Promise.resolve({ status: "committed", receipt: { committed: 4 } }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const outcome = await enqueue(pr, write);
    expect(lookupCalled).toBe(true);
    expect(outcome).toEqual({ kind: "committed", epoch: 1, receipt: { committed: 4 } });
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
            json: () => Promise.resolve({ status: "committed", receipt: { committed: 7 } }),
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
    expect(outcome).toEqual({ kind: "committed", epoch: 1, receipt: { committed: 7 } });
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
          const body =
            lookups === 1 ? { files: [] } : { status: "committed", receipt: { committed: 3 } };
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
    expect(await outcomePromise).toEqual({
      kind: "committed",
      epoch: 1,
      receipt: { committed: 3 },
    });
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
            json: () => Promise.resolve({ status: "committed", receipt: { committed: 2 } }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const outcome = await enqueue(pr, write);
    expect(outcome).toEqual({ kind: "committed", epoch: 1, receipt: { committed: 2 } });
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
        send: ({ epoch }) => {
          epochsSent.push(epoch);
          return Promise.reject(new ApiError("stale epoch", 409, "stale_epoch", undefined, 2));
        },
        landed: vi.fn(),
      };

      const write2: QueuedWrite<{ id: number }> = {
        intent: fakeIntent,
        send: ({ epoch }) => {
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

    it("a write sent to the old owner whose lookup answers unknown-owner lands indeterminate and is not resent", async () => {
      let sendCalls = 0;
      let lookupCalls = 0;
      const landed = vi.fn();

      const write: QueuedWrite<{ ok: boolean }> = {
        intent: fakeIntent,
        send: () => {
          sendCalls++;
          return Promise.reject(new Error("network error"));
        },
        landed,
      };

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

      // Another owner and no receipt: not known, never "it did not run".
      expect(outcome).toEqual({ kind: "indeterminate" });
      expect(landed).toHaveBeenCalledWith({ kind: "indeterminate" });
      expect(sendCalls).toBe(1); // Not resent!
      expect(lookupCalls).toBe(1);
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
        receipt: { committed: number };
      };

      const write1: QueuedWrite<DuplicateAnswer> = {
        intent: fakeIntent,
        send: () =>
          Promise.resolve({
            duplicate: true,
            status: "committed",
            receipt: { committed: 5 },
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
              at: outcome.receipt.committed,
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

      expect(landedOutcome).toEqual({ kind: "committed", epoch: 1, receipt: { committed: 5 } });
      expect(out1).toEqual({ kind: "committed", epoch: 1, receipt: { committed: 5 } });
      expect(out2).toEqual({ kind: "answered", answer: { ok: true } });
      expect(needAllSpy).toHaveBeenCalledWith(pr, "fresh");
      expect(write2Sent).toBe(true);

      const acknowledged = pendingFor(pr).find((p) => p.seq === fakeIntent.seq);
      expect(acknowledged?.ack?.rows).toBeUndefined();
    });
  });

  describe("the write protocol's own answers", () => {
    /** A fetch that answers every operation lookup with `answers`, in turn, and counts them. */
    const stubLookups = (...answers: Record<string, unknown>[]) => {
      const lookups: string[] = [];
      const fetchSpy = vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/review/ops/")) {
          lookups.push(url);
          const answer = answers[Math.min(lookups.length - 1, answers.length - 1)];
          return Promise.resolve({ ok: true, json: () => Promise.resolve(answer) });
        }
        if (url.endsWith("/recover") && init?.method === "POST") {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ stamp: { epoch: 2, revision: 1 } }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
      vi.stubGlobal("fetch", fetchSpy);
      return { lookups, fetchSpy };
    };

    const recoveryRefusal = (): ApiError =>
      new ApiError("needs recovery", 503, "change_needs_recovery");

    it("names a write's operation and epoch on its URL", () => {
      expect(withOperation("/api/pr/L7/reviewed", { op: "a b", epoch: 3 })).toBe(
        "/api/pr/L7/reviewed?op=a%20b&epoch=3",
      );
      expect(withOperation("/api/pr/L7/x?y=1", { op: "o", epoch: 1 })).toBe(
        "/api/pr/L7/x?y=1&op=o&epoch=1",
      );
    });

    it("change_needs_recovery holds the PR's queue without polling, and one lookup after the epoch moves resumes it", async () => {
      const { lookups } = stubLookups({ status: "committed", receipt: { committed: 4 } });
      const landed1 = vi.fn();
      const sent2: number[] = [];
      const write1: QueuedWrite<unknown> = {
        intent: fakeIntent,
        send: () => Promise.reject(recoveryRefusal()),
        landed: landed1,
      };
      const write2: QueuedWrite<{ id: number }> = {
        intent: fakeIntent,
        send: ({ epoch }) => {
          sent2.push(epoch);
          return Promise.resolve({ id: 2 });
        },
        landed: vi.fn(),
      };
      const { result: recovering } = renderHook(() => useRecovering(pr));

      const p1 = enqueue(pr, write1);
      const p2 = enqueue(pr, write2);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(recovering.current).toBe(true);
      expect(landed1).not.toHaveBeenCalled();
      expect(lookups).toHaveLength(0);
      expect(sent2).toEqual([]);

      seeEpoch(pr, 2);
      const [out1, out2] = await Promise.all([p1, p2]);

      expect(lookups).toHaveLength(1);
      // Looked up under the epoch it was sent at.
      expect(lookups[0]).toContain("epoch=1");
      expect(out1).toEqual({ kind: "committed", epoch: 1, receipt: { committed: 4 } });
      expect(landed1).toHaveBeenCalledWith(out1);
      expect(out2).toEqual({ kind: "answered", answer: { id: 2 } });
      expect(sent2).toEqual([2]);
      expect(recovering.current).toBe(false);
    });

    it("a write refused for recovery after its epoch already moved is looked up at once", async () => {
      const { lookups } = stubLookups({ status: "committed", receipt: { committed: 5 } });
      const p = enqueue(pr, {
        intent: fakeIntent,
        send: async () => {
          // The new epoch arrives (an event, a re-read) before the write's own 503.
          seeEpoch(pr, 2);
          throw recoveryRefusal();
        },
        landed: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(10);

      await expect(p).resolves.toEqual({ kind: "committed", epoch: 1, receipt: { committed: 5 } });
      expect(lookups).toHaveLength(1);
      expect(lookups[0]).toContain("epoch=1");
    });

    it("an account reset refuses the writes not yet sent and lets the one out land its own answer", async () => {
      const { promise: answer, resolve: answerNow } = Promise.withResolvers<{ ok: true }>();
      const landedOut = vi.fn();
      const out = enqueue(pr, { intent: fakeIntent, send: () => answer, landed: landedOut });
      let sentWaiting = 0;
      const waiting = enqueue(pr, {
        intent: fakeIntent,
        send: () => {
          sentWaiting++;
          return Promise.resolve({ ok: true });
        },
        landed: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(10);

      dropQueuedIntents();
      await expect(waiting).resolves.toMatchObject({ kind: "refused", code: "account-changed" });

      answerNow({ ok: true });
      await expect(out).resolves.toEqual({ kind: "answered", answer: { ok: true } });
      expect(landedOut).toHaveBeenCalledWith({ kind: "answered", answer: { ok: true } });
      expect(sentWaiting).toBe(0);
      expect(busy(pr)).toBe(false);
    });

    it("an account reset leaves a held write sent already to its recovery, and later ones wait", async () => {
      const { lookups } = stubLookups({ status: "refused" });
      let sent3 = 0;
      let settled1: unknown = null;
      const p1 = enqueue(pr, {
        intent: fakeIntent,
        send: () => Promise.reject(recoveryRefusal()),
        landed: vi.fn(),
      });
      void p1.then((outcome) => {
        settled1 = outcome;
      });
      await vi.advanceTimersByTimeAsync(10);

      dropQueuedIntents();
      await vi.advanceTimersByTimeAsync(10);
      // Sent already: never relabelled as the account change.
      expect(settled1).toBeNull();

      const p3 = enqueue(pr, {
        intent: fakeIntent,
        send: () => {
          sent3++;
          return Promise.resolve({ ok: true });
        },
        landed: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent3).toBe(0);
      expect(lookups).toHaveLength(0);

      seeEpoch(pr, 2);
      await expect(p1).resolves.toMatchObject({ kind: "refused", reason: "refused by server" });
      await expect(p3).resolves.toEqual({ kind: "answered", answer: { ok: true } });
      expect(sent3).toBe(1);
      expect(lookups).toHaveLength(1);
    });

    it("a lookup answering recovery-required holds as the 503 does, until the epoch moves", async () => {
      const { lookups } = stubLookups(
        { status: "recovery-required" },
        { status: "committed", receipt: { committed: 9 } },
      );
      const landed = vi.fn();
      const p = enqueue(pr, {
        intent: fakeIntent,
        send: () => Promise.reject(new TypeError("Failed to fetch")),
        landed,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lookups).toHaveLength(1);
      expect(landed).not.toHaveBeenCalled();
      expect(busy(pr)).toBe(true);

      seeEpoch(pr, 2);
      await expect(p).resolves.toEqual({ kind: "committed", epoch: 1, receipt: { committed: 9 } });
      expect(lookups).toHaveLength(2);
    });

    it("Recover now posts the recovery and its new epoch settles the held write", async () => {
      const { lookups, fetchSpy } = stubLookups({ status: "refused" });
      const p = enqueue(pr, {
        intent: fakeIntent,
        send: () => Promise.reject(recoveryRefusal()),
        landed: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(10);

      await recoverNow(pr);

      expect(fetchSpy.mock.calls.some(([url]) => url.endsWith("/api/pr/L7/recover"))).toBe(true);
      await expect(p).resolves.toEqual({ kind: "refused", reason: "refused by server" });
      expect(lookups).toHaveLength(1);
    });

    it("a held write whose PR now acts as another identity is offered again, never sent", async () => {
      stubLookups({ status: "committed", receipt: { committed: 2 } });
      const { setAccountRevision } = await import("../test/hosts.ts");
      await setAccountRevision("rev-a");
      const p1 = enqueue(pr, {
        intent: fakeIntent,
        send: () => Promise.reject(recoveryRefusal()),
        landed: vi.fn(),
      });
      let sent = 0;
      const p2 = enqueue(pr, {
        intent: fakeIntent,
        send: () => {
          sent++;
          return Promise.resolve({ ok: true });
        },
        landed: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(10);
      await setAccountRevision("rev-b");
      seeEpoch(pr, 2);

      await p1;
      await expect(p2).resolves.toEqual({ kind: "refused", reason: REBOUND_TEXT, code: "rebound" });
      expect(sent).toBe(0);
      await setAccountRevision(null);
    });

    it("a queued write whose PR is rebound before its turn is never sent: one check, one text", async () => {
      const { setAccountRevision } = await import("../test/hosts.ts");
      await setAccountRevision("rev-a");
      const first = Promise.withResolvers<{ ok: boolean }>();
      const p1 = enqueue(pr, { intent: fakeIntent, send: () => first.promise, landed: vi.fn() });
      let sent = 0;
      const p2 = enqueue(pr, {
        intent: fakeIntent,
        send: () => {
          sent++;
          return Promise.resolve({ ok: true });
        },
        landed: vi.fn(),
      });
      await setAccountRevision("rev-b");
      first.resolve({ ok: true });
      await p1;
      await expect(p2).resolves.toEqual({ kind: "refused", reason: REBOUND_TEXT, code: "rebound" });
      expect(sent).toBe(0);
      await setAccountRevision(null);
    });

    it("a write the server refuses as rebound lands with the same text", async () => {
      const p = enqueue(pr, {
        intent: fakeIntent,
        send: () => Promise.reject(new ApiError(REBOUND_TEXT, 409, "rebound")),
        landed: vi.fn(),
      });
      await expect(p).resolves.toMatchObject({
        kind: "refused",
        reason: REBOUND_TEXT,
        code: "rebound",
      });
    });

    it("op_issued_ahead is sent again once, at once, under a fresh id: nothing was registered", async () => {
      const ops: string[] = [];
      const p = enqueue(pr, {
        intent: fakeIntent,
        send: ({ op }) => {
          ops.push(op);
          if (ops.length === 1) {
            return Promise.reject(new ApiError("clock ahead", 409, "op_issued_ahead"));
          }
          return Promise.resolve({ ok: true });
        },
        landed: vi.fn(),
      });
      await expect(p).resolves.toEqual({ kind: "answered", answer: { ok: true } });
      expect(ops).toHaveLength(2);
      expect(new Set(ops).size).toBe(2);
    });

    it("op_issued_ahead twice lands refused as the server said, sent no more", async () => {
      const ops: string[] = [];
      const p = enqueue(pr, {
        intent: fakeIntent,
        send: ({ op }) => {
          ops.push(op);
          return Promise.reject(new ApiError("clock ahead", 409, "op_issued_ahead"));
        },
        landed: vi.fn(),
      });
      await expect(p).resolves.toMatchObject({
        kind: "refused",
        reason: "clock ahead",
        code: "op_issued_ahead",
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ops).toHaveLength(2);
    });

    it("change_stale is sent again under a fresh id after 1 s, 2 s and 5 s, then lands refused", async () => {
      const ops: string[] = [];
      const p = enqueue(pr, {
        intent: fakeIntent,
        send: ({ op }) => {
          ops.push(op);
          return Promise.reject(
            new ApiError("stale", 503, "change_stale", undefined, undefined, { retryable: true }),
          );
        },
        landed: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(ops).toHaveLength(1);
      expect(isWaitingForServer(pr)).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(ops).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(2000);
      expect(ops).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(5000);
      expect(ops).toHaveLength(4);

      await expect(p).resolves.toEqual({
        kind: "refused",
        reason: CHANGE_STALE_TEXT,
        code: "change_stale",
      });
      expect(new Set(ops).size).toBe(4);
      expect(isWaitingForServer(pr)).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ops).toHaveLength(4);
    });

    it("waits for nobody once a resend is not sent", async () => {
      let sends = 0;
      const p = enqueue(pr, {
        intent: fakeIntent,
        send: () => {
          sends += 1;
          return Promise.reject(
            sends === 1
              ? new ApiError("stale", 503, "change_stale", undefined, undefined, {
                  retryable: true,
                })
              : new NotSentError("Look at it first"),
          );
        },
        landed: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(isWaitingForServer(pr)).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(p).resolves.toMatchObject({ kind: "refused", reason: "Look at it first" });
      expect(isWaitingForServer(pr)).toBe(false);
    });

    it("a lookup answering unknown lands indeterminate and nothing is resent", async () => {
      const { lookups } = stubLookups({ status: "unknown" });
      let sends = 0;
      const p = enqueue(pr, {
        intent: fakeIntent,
        send: () => {
          sends++;
          return Promise.reject(new TypeError("Failed to fetch"));
        },
        landed: vi.fn(),
      });
      await expect(p).resolves.toEqual({ kind: "indeterminate" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sends).toBe(1);
      expect(lookups).toHaveLength(1);
    });

    it("outcome-unknown lands indeterminate at once: no lookup, no resend", async () => {
      const { lookups } = stubLookups({ status: "committed", receipt: { committed: 1 } });
      let sends = 0;
      const p = enqueue(pr, {
        intent: fakeIntent,
        send: () => {
          sends++;
          return Promise.reject(new ApiError("maybe", 502, "outcome-unknown"));
        },
        landed: vi.fn(),
      });
      await expect(p).resolves.toEqual({ kind: "indeterminate" });
      expect(sends).toBe(1);
      expect(lookups).toHaveLength(0);
    });
  });

  describe("review writes outside the queue", () => {
    const cold: PrRefPayload = { ...pr, locator: "L8", number: 8 };

    it("a PR with no epoch has its session opened first, then the write is sent once at its epoch", async () => {
      const order: string[] = [];
      const outcome = await sendReviewWrite(
        cold,
        ({ epoch }) => {
          order.push(`send@${epoch}`);
          return Promise.resolve({ ok: true });
        },
        () => {
          order.push("open");
          seeEpoch(cold, 4);
          return Promise.resolve();
        },
        captureWriteBinding(cold.locator),
      );
      expect(outcome).toEqual({ kind: "answered", answer: { ok: true } });
      expect(order).toEqual(["open", "send@4"]);
    });

    it("a failed open sends nothing and lands refused with the open's error", async () => {
      const send = vi.fn(() => Promise.resolve({ ok: true }));
      const failure = new ApiError("owned elsewhere", 409, "owned_elsewhere");
      const outcome = await sendReviewWrite(
        cold,
        send,
        () => Promise.reject(failure),
        captureWriteBinding(cold.locator),
      );
      expect(send).not.toHaveBeenCalled();
      expect(outcome).toEqual({
        kind: "refused",
        reason: "owned elsewhere",
        code: "owned_elsewhere",
        error: failure,
      });
    });

    it("stale_epoch naming no epoch after the open lands refused, with no second send", async () => {
      const send = vi.fn(() =>
        Promise.reject(
          new ApiError("other owner", 409, "stale_epoch", undefined, undefined, { epoch: null }),
        ),
      );
      const open = vi.fn(() => {
        seeEpoch(cold, 2);
        return Promise.resolve();
      });
      const outcome = await sendReviewWrite(cold, send, open, captureWriteBinding(cold.locator));
      expect(send).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({ kind: "refused", reason: OWNED_ELSEWHERE_TEXT });
    });

    it("stale_epoch naming an epoch is sent once more, under the same id, at that epoch", async () => {
      const sent: [string, number][] = [];
      const send = vi.fn(({ op, epoch }: Operation) => {
        sent.push([op, epoch]);
        return Promise.reject(
          new ApiError("other owner", 409, "stale_epoch", undefined, 3, { epoch: 3 }),
        );
      });
      const outcome = await sendReviewWrite(
        pr,
        send,
        () => Promise.resolve(),
        captureWriteBinding(pr.locator),
      );
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual([sent[0]![0], 3]);
      expect(outcome).toEqual({ kind: "owner", epoch: 3 });
    });

    it("a PR rebound while its session opens sends nothing: the write lands rebound", async () => {
      const { setAccountRevision } = await import("../test/hosts.ts");
      await setAccountRevision("rev-a");
      const send = vi.fn(() => Promise.resolve({ ok: true }));
      const binding = captureWriteBinding(cold.locator);
      const outcome = await sendReviewWrite(
        cold,
        send,
        async () => {
          await setAccountRevision("rev-b");
          seeEpoch(cold, 4);
        },
        binding,
      );
      expect(send).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ kind: "refused", code: "rebound" });
      await setAccountRevision(null);
    });

    it("a stale_epoch refusal is not sent again once the PR was rebound", async () => {
      const { setAccountRevision } = await import("../test/hosts.ts");
      await setAccountRevision("rev-a");
      const send = vi.fn(async () => {
        await setAccountRevision("rev-b");
        throw new ApiError("other owner", 409, "stale_epoch", undefined, 3, { epoch: 3 });
      });
      const outcome = await sendReviewWrite(
        pr,
        send,
        () => Promise.resolve(),
        captureWriteBinding(pr.locator),
      );
      expect(send).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({ kind: "refused", code: "rebound" });
      await setAccountRevision(null);
    });

    it("owner_changed is not sent again: it lands as the owner outcome", async () => {
      const send = vi.fn(() => Promise.reject(new ApiError("moved", 409, "owner_changed")));
      const outcome = await sendReviewWrite(
        pr,
        send,
        () => Promise.resolve(),
        captureWriteBinding(pr.locator),
      );
      expect(send).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual({ kind: "owner", epoch: null });
    });

    it("waits on the PR's hold before it is sent", async () => {
      stubLookups({ status: "committed", receipt: { committed: 1 } });
      void enqueue(pr, {
        intent: fakeIntent,
        send: () => Promise.reject(recoveryRefusalFor()),
        landed: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(10);
      const send = vi.fn(() => Promise.resolve({ ok: true }));
      const outcome = sendReviewWrite(
        pr,
        send,
        () => Promise.resolve(),
        captureWriteBinding(pr.locator),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(send).not.toHaveBeenCalled();
      seeEpoch(pr, 2);
      await expect(outcome).resolves.toEqual({ kind: "answered", answer: { ok: true } });
    });

    const recoveryRefusalFor = (): ApiError =>
      new ApiError("needs recovery", 503, "change_needs_recovery");
    const stubLookups = (answer: Record<string, unknown>) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(answer) })),
      );
  });
});
