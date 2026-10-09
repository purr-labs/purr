import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrRefPayload, SessionPayload } from "@purr/api-types";
import { ensureRangeView } from "../actions.ts";
import { queryClient } from "../queryClient.ts";
import { prKey, sessionKey, sessionQueryOptions } from "../queries.ts";
import { useUi } from "../store.ts";
import {
  makeRangeView,
  makeSession,
  resetUi,
  seedRangeView,
  seedSession,
} from "../test/fixtures.tsx";
import { seeEpoch } from "./reviewOwners.ts";
import {
  isEntryShown,
  markPrefetchedRangeScope,
  need,
  needAll,
  queueActivity,
  resetReviewReads,
  stopReads,
} from "./reviewReads.ts";

describe("reviewReads", () => {
  const pr: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };
  const scopeRange = "c111..c222";

  beforeEach(() => {
    vi.useFakeTimers();
    resetReviewReads();
    resetUi({ pr, scope: "head" });
    queryClient.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shown-ness is explicit for session, range, and marks", () => {
    // Session is shown for routed PR
    expect(isEntryShown(pr, { kind: "session" })).toBe(true);

    const otherPr: PrRefPayload = { owner: "octo", repo: "purr", number: 99 };
    expect(isEntryShown(otherPr, { kind: "session" })).toBe(false);

    // Range is shown only when matching current scope or prefetched
    expect(isEntryShown(pr, { kind: "range", scope: scopeRange })).toBe(false);
    useUi.setState({ scope: scopeRange });
    expect(isEntryShown(pr, { kind: "range", scope: scopeRange })).toBe(true);

    useUi.setState({ scope: "head" });
    expect(isEntryShown(pr, { kind: "range", scope: scopeRange })).toBe(false);
    markPrefetchedRangeScope(pr, scopeRange);
    expect(isEntryShown(pr, { kind: "range", scope: scopeRange })).toBe(true);
  });

  it("ten checks 150 ms apart read each shown entry once after the burst (<= 2 session reads in total)", async () => {
    let sessionReads = 0;
    const fetchMock = vi.fn((url: string) => {
      if (url.includes("/session")) {
        sessionReads++;
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 10 + sessionReads } })),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchMock);

    // 10 checks 150ms apart
    for (let i = 1; i <= 10; i++) {
      queueActivity(pr, true);
      need(pr, { kind: "session" }, i);
      vi.advanceTimersByTime(100);
      queueActivity(pr, false);
      vi.advanceTimersByTime(50);
    }

    // During burst: pacing prevents reads from firing on every click
    expect(sessionReads).toBeLessThanOrEqual(1);

    // Advance 600ms past the end of the burst (past idle delay 500ms)
    await vi.advanceTimersByTimeAsync(600);

    // After the burst settles, total session reads is <= 2
    expect(sessionReads).toBeLessThanOrEqual(2);
    expect(sessionReads).toBeGreaterThanOrEqual(1);
  });

  it("a steady stream (one write every 300 ms for 5 s) still reads within about a second each time", async () => {
    let sessionReads = 0;
    const fetchMock = vi.fn((url: string) => {
      if (url.includes("/session")) {
        sessionReads++;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: sessionReads } })),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Stream writes every 300ms for 5000ms: queue never idle for 500ms
    for (let t = 0; t < 5000; t += 300) {
      queueActivity(pr, true);
      need(pr, { kind: "session" }, 99);
      queueActivity(pr, false);
      await vi.advanceTimersByTimeAsync(300);
    }

    // Because of the 1000ms deadline, reads fire approximately once every second (~4-5 reads in 5s)
    expect(sessionReads).toBeGreaterThanOrEqual(3);
    expect(sessionReads).toBeLessThanOrEqual(6);
  });

  it("an unshown entry with a need is only marked stale and read when next shown", async () => {
    let rangeReads = 0;
    const unshownScope = "c333..c444";
    const fetchMock = vi.fn((url: string) => {
      if (url.includes("/range?")) {
        rangeReads++;
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              makeRangeView({
                from: "c333",
                to: "c444",
                stamp: { epoch: 1, revision: 5 },
              }),
            ),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Seed session
    queryClient.setQueryData(sessionKey(pr), makeSession({ stamp: { epoch: 1, revision: 1 } }));

    // User is on "head", so unshownScope is unshown
    useUi.setState({ scope: "head" });
    need(pr, { kind: "range", scope: unshownScope }, 5);

    // Should not read while unshown
    await vi.advanceTimersByTimeAsync(3000);
    expect(rangeReads).toBe(0);

    // When shown: switchScope into it
    useUi.setState({ scope: unshownScope });
    await vi.advanceTimersByTimeAsync(1100);

    // Now it reads!
    expect(rangeReads).toBe(1);
  });

  it("revision 1: a head check of a file a cached range shows reads that range within about a second while on screen; off screen it is only invalidated, and next switchScope reads it", async () => {
    let rangeReads = 0;
    const rangeScope = "c111..c222";
    const fetchMock = vi.fn((url: string) => {
      if (url.includes("/range?")) {
        rangeReads++;
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              makeRangeView({
                from: "c111",
                to: "c222",
                stamp: { epoch: 1, revision: rangeReads + 1 },
              }),
            ),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchMock);

    queryClient.setQueryData(sessionKey(pr), makeSession({ stamp: { epoch: 1, revision: 1 } }));
    queryClient.setQueryData(
      ["range", "octo/purr#7", rangeScope],
      makeRangeView({ from: "c111", to: "c222", stamp: { epoch: 1, revision: 1 } }),
    );

    // 1. While on screen:
    useUi.setState({ scope: rangeScope });
    need(pr, { kind: "range", scope: rangeScope }, 2);
    await vi.advanceTimersByTimeAsync(1100);
    expect(rangeReads).toBe(1);

    // 2. Off screen:
    useUi.setState({ scope: "head" });
    need(pr, { kind: "range", scope: rangeScope }, 3);
    await vi.advanceTimersByTimeAsync(2000);
    // Did not read while off screen, only marked invalidated:
    expect(rangeReads).toBe(1);
    expect(queryClient.getQueryState(["range", "octo/purr#7", rangeScope])?.isInvalidated).toBe(
      true,
    );

    // 3. Switch scope into it:
    useUi.setState({ scope: rangeScope });
    await vi.advanceTimersByTimeAsync(1100);
    expect(rangeReads).toBe(2);
  });

  it("a failed read backs off 1, 2, 5 s; any whole answer that reaches the target ends the need", async () => {
    let fetchCount = 0;
    const fetchMock = vi.fn(() => {
      fetchCount++;
      if (fetchCount <= 3) {
        return Promise.reject(new Error("network failure"));
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 5 } })),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    need(pr, { kind: "session" }, 5);

    // Initial read due at 500ms (idle wait)
    await vi.advanceTimersByTimeAsync(550);
    expect(fetchCount).toBe(1);

    // First retry backs off 1s (due at 1500ms)
    await vi.advanceTimersByTimeAsync(800);
    expect(fetchCount).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(fetchCount).toBe(2);

    // Second retry backs off 2s (due at 3500ms)
    await vi.advanceTimersByTimeAsync(1500);
    expect(fetchCount).toBe(2);
    await vi.advanceTimersByTimeAsync(550);
    expect(fetchCount).toBe(3);

    // Third retry backs off 5s (due at 8500ms)
    await vi.advanceTimersByTimeAsync(4000);
    expect(fetchCount).toBe(3);
    await vi.advanceTimersByTimeAsync(1050);
    expect(fetchCount).toBe(4);

    // Succeeded at rev 5: need is ended, no more fetches
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetchCount).toBe(4);
  });

  it("a session answering complete: false forever → reads at ~1, 3, 8, 18 s (not 10 reads in 10 s)", async () => {
    let sessionReads = 0;
    const fetchMock = vi.fn((url: string) => {
      if (url.includes("/session")) {
        sessionReads++;
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              makeSession({
                complete: false,
                stamp: { epoch: 1, revision: 1 },
              }),
            ),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchMock);

    queryClient.setQueryData(sessionKey(pr), makeSession({ stamp: { epoch: 1, revision: 1 } }));

    need(pr, { kind: "session" }, 5);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(sessionReads).toBeLessThanOrEqual(4);
  });

  it("one session need with two cached unshown ranges → 1 session read, 0 range reads", async () => {
    let sessionReads = 0;
    let rangeReads = 0;
    const fetchMock = vi.fn((url: string) => {
      if (url.includes("/session")) {
        sessionReads++;
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              makeSession({
                stamp: { epoch: 1, revision: 2 },
              }),
            ),
        });
      }
      if (url.includes("/range")) {
        rangeReads++;
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              makeRangeView({
                stamp: { epoch: 1, revision: 2 },
              }),
            ),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchMock);

    const scopeA =
      "1111111111111111111111111111111111111111..2222222222222222222222222222222222222222";
    const scopeB =
      "2222222222222222222222222222222222222222..3333333333333333333333333333333333333333";
    queryClient.setQueryData(sessionKey(pr), makeSession({ stamp: { epoch: 1, revision: 1 } }));
    queryClient.setQueryData(
      ["range", prKey(pr), scopeA],
      makeRangeView({
        from: scopeA.slice(0, 40),
        to: scopeA.slice(42),
        stamp: { epoch: 1, revision: 1 },
      }),
    );
    queryClient.setQueryData(
      ["range", prKey(pr), scopeB],
      makeRangeView({
        from: scopeB.slice(0, 40),
        to: scopeB.slice(42),
        stamp: { epoch: 1, revision: 1 },
      }),
    );

    useUi.setState({ scope: "head" });
    need(pr, { kind: "session" }, 2);

    await vi.advanceTimersByTimeAsync(2000);

    expect(sessionReads).toBe(1);
    expect(rangeReads).toBe(0);
  });

  it("hold the session GET, raise fresh, release → a second read follows", async () => {
    let sessionReads = 0;
    let releaseGet!: () => void;
    const getPromise = new Promise<{ ok: boolean; json: () => Promise<SessionPayload> }>(
      (resolve) => {
        releaseGet = () =>
          resolve({
            ok: true,
            json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 1 } })),
          });
      },
    );

    const fetchMock = vi.fn((url: string) => {
      if (url.includes("/session")) {
        sessionReads++;
        if (sessionReads === 1) {
          return getPromise;
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 2 } })),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchMock);

    queryClient.setQueryData(sessionKey(pr), makeSession({ stamp: { epoch: 1, revision: 1 } }));

    need(pr, { kind: "session" }, 1);
    await vi.advanceTimersByTimeAsync(550);
    expect(sessionReads).toBe(1);

    need(pr, { kind: "session" }, "fresh");

    releaseGet();
    await vi.advanceTimersByTimeAsync(10);

    await vi.advanceTimersByTimeAsync(1500);
    expect(sessionReads).toBe(2);
  });

  it("revision 8: a read already out when the need is raised is followed by one more read", async () => {
    let sessionReads = 0;
    let releaseFirstRead!: () => void;
    const firstReadPromise = new Promise<{ ok: boolean; json: () => Promise<SessionPayload> }>(
      (resolve) => {
        releaseFirstRead = () =>
          resolve({
            ok: true,
            json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 1 } })),
          });
      },
    );

    const fetchMock = vi.fn((url: string) => {
      if (url.includes("/session")) {
        sessionReads++;
        if (sessionReads === 1) {
          return firstReadPromise;
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 5 } })),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Start a session fetch directly (already in flight)
    void queryClient.fetchQuery({ ...sessionQueryOptions(pr), staleTime: 0 });
    expect(sessionReads).toBe(1);

    // Need is raised to revision 5 while the first fetch is out
    need(pr, { kind: "session" }, 5);

    // First fetch resolves with revision 1
    releaseFirstRead();
    await vi.advanceTimersByTimeAsync(10);

    // The in-flight read did not count as reader's start for the floor and did not meet rev 5 need.
    // One more read follows!
    await vi.advanceTimersByTimeAsync(1100);
    expect(sessionReads).toBe(2);
  });

  it("stopReads stops readers and marks entries invalidated on tab close", async () => {
    let sessionReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        sessionReads++;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(makeSession()),
        });
      }),
    );

    queryClient.setQueryData(sessionKey(pr), makeSession());
    need(pr, { kind: "session" }, 5);

    stopReads(pr);

    // Advancing timers does not trigger the cancelled reader
    await vi.advanceTimersByTimeAsync(2000);
    expect(sessionReads).toBe(0);
    expect(queryClient.getQueryState(sessionKey(pr))?.isInvalidated).toBe(true);
  });

  it("needAll raises need on all cached entries for the PR", () => {
    queryClient.setQueryData(sessionKey(pr), makeSession({ stamp: { epoch: 1, revision: 1 } }));
    queryClient.setQueryData(
      ["range", "octo/purr#7", scopeRange],
      makeRangeView({ stamp: { epoch: 1, revision: 1 } }),
    );

    needAll(pr, 5);

    expect(queryClient.getQueryState(["range", "octo/purr#7", scopeRange])?.isInvalidated).toBe(
      true,
    );
  });

  it("visit range A..B through ensureRangeView, go back to head, raise needAll(pr, n) above the snapshot → 0 reads of A..B's range view", async () => {
    const oidA = "a".repeat(40);
    const oidB = "b".repeat(40);
    const rangeAB = `${oidA}..${oidB}`;

    seedSession(queryClient, pr, makeSession({ stamp: { epoch: 1, revision: 1 } }));
    seedRangeView(queryClient, pr, rangeAB, makeRangeView({ stamp: { epoch: 1, revision: 1 } }));
    seeEpoch(pr, 1);

    let rangeReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/range?")) {
          rangeReads++;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeRangeView({ stamp: { epoch: 1, revision: 2 } })),
          });
        }
        if (url.includes("/session")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 2 } })),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    // Visit range A..B through ensureRangeView
    ensureRangeView(pr, rangeAB);

    // Go back to head
    useUi.setState({ scope: "head" });

    // Raise needAll(pr, n) above the snapshot
    needAll(pr, 2);

    await vi.advanceTimersByTimeAsync(1500);

    // 0 reads of A..B's range view
    expect(rangeReads).toBe(0);
  });

  it("the current since prefetch is still read", async () => {
    const oidA = "a".repeat(40);
    const sinceScope = `since:${oidA}`;

    seedSession(queryClient, pr, makeSession({ stamp: { epoch: 1, revision: 1 } }));
    seedRangeView(queryClient, pr, sinceScope, makeRangeView({ stamp: { epoch: 1, revision: 1 } }));
    seeEpoch(pr, 1);
    useUi.setState({ scope: "head" });

    let sinceReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/range?") && url.includes(`since=${oidA}`)) {
          sinceReads++;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeRangeView({ stamp: { epoch: 1, revision: 2 } })),
          });
        }
        if (url.includes("/session")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 2 } })),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    markPrefetchedRangeScope(pr, sinceScope);
    needAll(pr, 2);

    await vi.advanceTimersByTimeAsync(1500);

    expect(sinceReads).toBe(1);
  });

  it("after since changes, the old since scope is not read", async () => {
    const oidA = "a".repeat(40);
    const oidB = "b".repeat(40);
    const sinceA = `since:${oidA}`;
    const sinceB = `since:${oidB}`;

    seedSession(queryClient, pr, makeSession({ stamp: { epoch: 1, revision: 1 } }));
    seedRangeView(queryClient, pr, sinceA, makeRangeView({ stamp: { epoch: 1, revision: 1 } }));
    seedRangeView(queryClient, pr, sinceB, makeRangeView({ stamp: { epoch: 1, revision: 1 } }));
    seeEpoch(pr, 1);
    useUi.setState({ scope: "head" });

    let readsA = 0;
    let readsB = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes(`since=${oidA}`)) {
          readsA++;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeRangeView({ stamp: { epoch: 1, revision: 2 } })),
          });
        }
        if (url.includes(`since=${oidB}`)) {
          readsB++;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeRangeView({ stamp: { epoch: 1, revision: 2 } })),
          });
        }
        if (url.includes("/session")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 2 } })),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    // Initially sinceA is prefetched
    markPrefetchedRangeScope(pr, sinceA);

    // Since changes to sinceB
    markPrefetchedRangeScope(pr, sinceB);

    // Raise needAll
    needAll(pr, 2);

    await vi.advanceTimersByTimeAsync(1500);

    // Old since scope is NOT read, new since scope IS read
    expect(readsA).toBe(0);
    expect(readsB).toBe(1);
  });
});
