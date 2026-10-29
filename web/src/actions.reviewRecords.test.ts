import { QueryObserver } from "@tanstack/react-query";
import { sessionQuery } from "./queries/session.ts";
// What the client does when the server rewrote a PR's review records on its
// own (a carry-over across a rebase, rebase carry-over spec §4.6, §6): the
// session and marks are re-read, the Undo on screen is withdrawn (the server
// cleared the undo stack), and a carry-over seen for the first time is toasted.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CarryOverEntry, MarksPayload, PrRefPayload, SessionPayload } from "@purr/api-types";

import {
  bumpReviewWriteGenForTests,
  recheckReviewRecords,
  reviewRecordsUpdated,
  setReviewed,
} from "./actions.ts";
import { marksKey, sessionKey } from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { useUi } from "./store.ts";
import { seeEpoch } from "./lib/reviewOwners.ts";
import { resetReviewDemandForTests } from "./lib/reviewDemand.ts";
import { fixtureRef, makeMarks, makeSession, resetUi } from "./test/fixtures.tsx";

const CARRIED: CarryOverEntry = {
  oldTips: ["a".repeat(40)],
  head: "head-sha",
  mode: "commits",
  matched: 3,
  unmatched: 0,
  keptLines: 12,
  lostLines: 1,
  at: "2026-09-28T10:00:00.000Z",
};
const CARRIED_LINE = "Carried your review across the rewrite: 12 lines kept, 1 changed";

const withCarryOver = (entry: CarryOverEntry | null): SessionPayload => {
  const base = makeSession();
  return { ...base, summary: { ...base.summary, carryOver: entry } };
};

const staleMarks: MarksPayload = makeMarks(
  { "src/widget.ts": { newLines: [1], oldLines: [] } },
  { base: "base-sha", head: "head-sha" },
);

type Answer = { ok: boolean; json: () => Promise<unknown> };

/** Answers each URL containing a key with its value; anything else fails. */
const stubFetch = (byUrl: Record<string, unknown>) => {
  const spy = vi.fn((url: string): Promise<Answer> => {
    const hit = Object.entries(byUrl).find(([part]) => url.includes(part));
    if (!hit) return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    return Promise.resolve({ ok: true, json: () => Promise.resolve(hit[1]) });
  });
  vi.stubGlobal("fetch", spy);
  return spy;
};

const sessionReads = (spy: ReturnType<typeof stubFetch>): number =>
  spy.mock.calls.filter(([url]) => url.endsWith("/session")).length;

/** A file check whose answer offers an Undo, so a test can watch it go. */
const offerAnUndo = async (): Promise<void> => {
  const session = makeSession();
  stubFetch({
    "/reviewed": {
      path: "src/widget.ts",
      reviewed: true,
      headChanged: false,
      summary: session.summary,
      views: [],
      transactionId: "tx-1",
      blocked: [],
    },
  });
  await setReviewed("src/widget.ts", true);
  expect(useUi.getState().toast?.action?.label).toBe("Undo");
};

/**
 * `/session` answers `session` only once the returned `release` is called;
 * `/reviewed` answers a file check recording `transactionId`; anything else
 * fails. Lets a test land a review write while a session re-read is out.
 */
const stubSlowSession = (session: SessionPayload, transactionId: string): (() => void) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const checked = {
    path: "src/widget.ts",
    reviewed: true,
    headChanged: false,
    summary: makeSession().summary,
    views: [],
    transactionId,
    blocked: [],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string): Promise<Answer> => {
      if (url.endsWith("/session")) {
        return gate.then(() => ({ ok: true, json: () => Promise.resolve(session) }));
      }
      if (url.includes("/reviewed")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(checked) });
      }
      return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    }),
  );
  return release;
};

/** Lets a reconciling re-read scheduled with `setTimeout(…, 0)` run and settle. */
const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(100);
};

let offSession: (() => void) | undefined;

describe("the server rewrote the review records (review-records-updated)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetReviewDemandForTests();
    seeEpoch(fixtureRef, 1);
    resetUi({ scope: "head", path: "src/widget.ts", booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), withCarryOver(null));
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), staleMarks);
    offSession = new QueryObserver(queryClient, sessionQuery(fixtureRef)).subscribe(() => {});
  });

  afterEach(() => {
    offSession?.();
    offSession = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("re-reads the session and marks, and toasts a carry-over seen for the first time", async () => {
    const spy = stubFetch({ "/session": withCarryOver(CARRIED) });
    await reviewRecordsUpdated(fixtureRef);
    await vi.advanceTimersByTimeAsync(1100);
    expect(sessionReads(spy)).toBe(1);
    const cached = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef));
    expect(cached?.summary.carryOver).toEqual(CARRIED);
    expect(
      queryClient.getQueryState(marksKey(fixtureRef, "unbound", "head", "shown"))?.isInvalidated,
    ).toBe(true);
    expect(useUi.getState().toast?.message).toBe(CARRIED_LINE);
  });

  it("a carry-over already shown is not toasted again", async () => {
    queryClient.setQueryData(sessionKey(fixtureRef), withCarryOver(CARRIED));
    stubFetch({ "/session": withCarryOver(CARRIED) });
    await reviewRecordsUpdated(fixtureRef);
    await vi.advanceTimersByTimeAsync(1100);
    expect(useUi.getState().toast).toBeNull();
  });

  it("a newer carry-over onto the same head is toasted", async () => {
    queryClient.setQueryData(sessionKey(fixtureRef), withCarryOver(CARRIED));
    const newer = { ...CARRIED, keptLines: 4, lostLines: 3, at: "2026-09-28T11:00:00.000Z" };
    stubFetch({ "/session": withCarryOver(newer) });
    await reviewRecordsUpdated(fixtureRef);
    await vi.advanceTimersByTimeAsync(1100);
    expect(useUi.getState().toast?.message).toBe(
      "Carried your review across the rewrite: 4 lines kept, 3 changed",
    );
  });

  it("withdraws the Undo on screen: the server's undo stack is empty now", async () => {
    await offerAnUndo();
    stubFetch({ "/session": withCarryOver(null) });
    await reviewRecordsUpdated(fixtureRef);
    await vi.advanceTimersByTimeAsync(1100);
    expect(useUi.getState().toast).toBeNull();
  });

  it("a background tab's carry-over is re-read but not toasted", async () => {
    const other: PrRefPayload = { owner: "octo", repo: "purr", number: 8 };
    seeEpoch(other, 1);
    queryClient.setQueryData(sessionKey(other), withCarryOver(null));
    stubFetch({ "/session": withCarryOver(CARRIED) });
    await reviewRecordsUpdated(other);
    expect(queryClient.getQueryState(sessionKey(other))?.isInvalidated).toBe(true);
    expect(useUi.getState().toast).toBeNull();
  });

  it("a PR with no session cached reads nothing: its first read is fresh", async () => {
    const other: PrRefPayload = { owner: "octo", repo: "purr", number: 8 };
    const spy = stubFetch({ "/session": withCarryOver(CARRIED) });
    await reviewRecordsUpdated(other);
    await vi.advanceTimersByTimeAsync(1100);
    expect(sessionReads(spy)).toBe(0);
  });

  it("a re-read that fails keeps the session and says nothing, and never rejects", async () => {
    stubFetch({});
    await expect(reviewRecordsUpdated(fixtureRef)).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1100);
    const cached = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef));
    expect(cached?.summary.carryOver).toBeNull();
    expect(useUi.getState().toast).toBeNull();
    expect(
      queryClient.getQueryState(marksKey(fixtureRef, "unbound", "head", "shown"))?.isInvalidated,
    ).toBe(true);
  });

  it("a review write that lands during the re-read keeps its toast and Undo", async () => {
    const release = stubSlowSession(withCarryOver(CARRIED), "tx-2");
    const reading = reviewRecordsUpdated(fixtureRef);
    await vi.advanceTimersByTimeAsync(1_050);
    await setReviewed("src/widget.ts", true);
    release();
    await reading;
    await vi.advanceTimersByTimeAsync(1100);
    await settle();
    expect(useUi.getState().toast?.message).toBe("Marked reviewed");
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
  });
});

describe("after the event stream reconnects (recheckReviewRecords)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetReviewDemandForTests();
    seeEpoch(fixtureRef, 1);
    resetUi({ scope: "head", path: "src/widget.ts", booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), withCarryOver(null));
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), staleMarks);
    offSession = new QueryObserver(queryClient, sessionQuery(fixtureRef)).subscribe(() => {});
  });

  afterEach(() => {
    offSession?.();
    offSession = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("a carry-over the stream missed is finished as the event would have", async () => {
    await offerAnUndo();
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), staleMarks);
    stubFetch({ "/session": withCarryOver(CARRIED) });
    await recheckReviewRecords(fixtureRef);
    await vi.advanceTimersByTimeAsync(1100);
    const cached = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef));
    expect(cached?.summary.carryOver).toEqual(CARRIED);
    expect(
      queryClient.getQueryState(marksKey(fixtureRef, "unbound", "head", "shown"))?.isInvalidated,
    ).toBe(true);
    expect(useUi.getState().toast?.message).toBe(CARRIED_LINE);
  });

  it("with nothing carried meanwhile, the Undo on screen stays and marks are only marked stale", async () => {
    await offerAnUndo();
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), staleMarks);
    stubFetch({ "/session": withCarryOver(null) });
    await recheckReviewRecords(fixtureRef);
    await vi.advanceTimersByTimeAsync(1100);
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
    expect(
      queryClient.getQueryState(marksKey(fixtureRef, "unbound", "head", "shown"))?.isInvalidated,
    ).toBe(true);
  });

  it("a PR with no session cached reads nothing", async () => {
    const other: PrRefPayload = { owner: "octo", repo: "purr", number: 8 };
    const spy = stubFetch({ "/session": withCarryOver(CARRIED) });
    await recheckReviewRecords(other);
    await vi.advanceTimersByTimeAsync(1100);
    expect(sessionReads(spy)).toBe(0);
  });

  it("a review write that lands during the recheck keeps its toast and Undo", async () => {
    await offerAnUndo();
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), staleMarks);
    const release = stubSlowSession(withCarryOver(CARRIED), "tx-2");
    const reading = recheckReviewRecords(fixtureRef);
    await vi.advanceTimersByTimeAsync(1_050);
    await setReviewed("src/widget.ts", true);
    release();
    await reading;
    await vi.advanceTimersByTimeAsync(1100);
    await settle();
    expect(useUi.getState().toast?.message).toBe("Marked reviewed");
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
  });

  it("a review write that starts during the recheck still ends the Undo offered before it", async () => {
    await offerAnUndo();
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), staleMarks);
    const release = stubSlowSession(withCarryOver(CARRIED), "tx-2");
    const reading = recheckReviewRecords(fixtureRef);
    await vi.advanceTimersByTimeAsync(1_050);
    bumpReviewWriteGenForTests();
    release();
    await reading;
    await vi.advanceTimersByTimeAsync(1100);
    await settle();
    expect(useUi.getState().toast).toBeNull();
    expect(
      queryClient.getQueryState(marksKey(fixtureRef, "unbound", "head", "shown"))?.isInvalidated,
    ).toBe(true);
  });
});
