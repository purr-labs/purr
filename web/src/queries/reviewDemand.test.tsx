/* oxlint-disable @tanstack/query/exhaustive-deps -- counts describe requests */
import { afterEach, beforeEach, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryObserver, useQuery } from "@tanstack/react-query";
import { ApiError } from "../api.ts";
import { closeTab as closeTabCache, handleAccountRevisionChange } from "../queries.ts";
import { getReviewDemand, markPrefetchedRangeScope, need, needAll } from "../lib/reviewDemand.ts";
import { seeEpoch } from "../lib/reviewOwners.ts";
import { prApiPath } from "@purr/api-types";
import {
  createProductionHarness,
  singleIdentityActing,
  type ProductionHarness,
} from "../test/productionHarness.tsx";
import {
  fixtureRef,
  makeMarks,
  makeRangeView,
  makeSession,
  resetUi,
  testRef,
} from "../test/fixtures.tsx";
import { sessionQuery, useRangeViews, useSession } from "./session.ts";
import { rangeViewQuery } from "./range.ts";
import { marksQuery, useMarks } from "./marks.ts";
import { prKey } from "./keys.ts";
import { closeTab, openTab, useUi } from "../store.ts";
import { TEST_HOST } from "../test/hosts.ts";

let h: ProductionHarness;
beforeEach(async () => {
  h = createProductionHarness();
  // The PR's acting route by its locator path: one identity at the global revision.
  h.network.respond(`${prApiPath(fixtureRef)}/acting`, singleIdentityActing);
  resetUi({ pr: fixtureRef, tabs: [fixtureRef], scope: "head", routeSettled: true });
  // The tab's identity is known before its views mount, as when a tab opens.
  await h.readActing(fixtureRef);
  seeEpoch(fixtureRef, 1);
  h.client.setQueryData(
    sessionQuery(fixtureRef).queryKey,
    makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 1 } }),
  );
});
afterEach(() => {
  h.cleanup();
  resetUi();
});

it("an unversioned event during a read requires exactly one later read", async () => {
  let calls = 0;
  const first = Promise.withResolvers<ReturnType<typeof makeSession>>();
  h.network.respond("/session", () => {
    calls++;
    return calls === 1
      ? first.promise
      : makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 2 } });
  });
  const hook = renderHook(() => useQuery(sessionQuery(fixtureRef)), { wrapper: h.wrapper });
  void hook.result.current.refetch();
  await h.advance(1);
  expect(calls).toBe(1);
  need(fixtureRef, { kind: "session" }, "fresh");
  closeTabCache(prKey(testRef(99)));
  first.resolve(makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 1 } }));
  await h.advance(1_001);
  expect(calls).toBe(2);
  await h.advance(3_000);
  expect(calls).toBe(2);
  hook.unmount();
});

it("a burst of unversioned events coalesces into one or two reads", async () => {
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 1 + calls } });
  });
  const off = new QueryObserver(h.client, sessionQuery(fixtureRef)).subscribe(() => {});
  for (let i = 0; i < 10; i++) {
    need(fixtureRef, { kind: "session" }, "fresh");
    await h.advance(150);
  }
  await h.advance(1_500);
  expect(calls).toBeGreaterThanOrEqual(1);
  expect(calls).toBeLessThanOrEqual(2);
  off();
});

it("sustained unversioned events still make progress", async () => {
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 1 + calls } });
  });
  const off = new QueryObserver(h.client, sessionQuery(fixtureRef)).subscribe(() => {});
  for (let i = 0; i < 17; i++) {
    need(fixtureRef, { kind: "session" }, "fresh");
    await h.advance(300);
  }
  expect(calls).toBeGreaterThanOrEqual(3);
  expect(calls).toBeLessThanOrEqual(6);
  off();
});

it("waits for a complete answer at the required current revision, and keeps the floor", async () => {
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return makeSession({
      snapshotId: "A",
      stamp: { epoch: 1, revision: calls === 1 ? 2 : 4 },
      complete: calls !== 2,
    });
  });
  const hook = renderHook(() => useSession(), { wrapper: h.wrapper });
  need(fixtureRef, { kind: "session" }, 4, 1);
  await h.advance(1_000);
  expect(calls).toBe(1);
  await h.advance(1_000);
  expect(calls).toBe(2);
  await h.advance(1_000);
  expect(calls).toBe(3);
  await h.advance(1);
  expect(h.client.getQueryData(sessionQuery(fixtureRef).queryKey)?.stamp.revision).toBe(4);
  expect(getReviewDemand(fixtureRef)?.required?.revision).toBe(4);
  await h.advance(3_000);
  expect(calls).toBe(3);
  hook.unmount();
});

it("does not fetch a hidden range when a revision is demanded", async () => {
  let calls = 0;
  const def = rangeViewQuery(fixtureRef, "A", "since:old");
  h.client.setQueryData(def.queryKey, makeRangeView({ stamp: { epoch: 1, revision: 1 } }));
  h.network.respond("/range?", () => {
    calls++;
    return makeRangeView({ stamp: { epoch: 1, revision: 4 } });
  });
  need(fixtureRef, { kind: "range", scope: "since:old" }, 4, 1);
  await h.advance(5_000);
  expect(calls).toBe(0);
  expect(h.client.getQueryState(def.queryKey)?.isInvalidated).toBe(true);
});

it("a hidden range catches up to the revision floor after the visible session", async () => {
  const session = sessionQuery(fixtureRef);
  const range = rangeViewQuery(fixtureRef, "A", "since:abcdef", "shown");
  h.client.setQueryData(range.queryKey, makeRangeView({ stamp: { epoch: 1, revision: 1 } }));
  let calls = 0;
  h.network.respond("/session", () =>
    makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 4 } }),
  );
  h.network.respond("/range?", () =>
    makeRangeView({ stamp: { epoch: 1, revision: ++calls === 1 ? 2 : 4 } }),
  );
  const stopSession = new QueryObserver(h.client, session).subscribe(() => {});
  needAll(fixtureRef, 4, 1);
  await h.advance(1_100);
  expect(calls).toBe(0);
  expect(h.client.getQueryData(session.queryKey)?.stamp.revision).toBe(4);
  const stopRange = new QueryObserver(h.client, range).subscribe(() => {});
  await h.advance(1);
  expect(calls).toBe(1);
  expect(h.client.getQueryData(range.queryKey)?.stamp?.revision).toBe(2);
  await h.advance(3_000);
  expect(calls).toBe(2);
  expect(h.client.getQueryData(range.queryKey)?.stamp?.revision).toBe(4);
  expect(getReviewDemand(fixtureRef)?.required?.revision).toBe(4);
  stopRange();
  stopSession();
});

it("a fresh demand after account reset does not accept a previous counter's answer", async () => {
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 1 + calls } });
  });
  const off = new QueryObserver(h.client, sessionQuery(fixtureRef)).subscribe(() => {});
  for (let i = 0; i < 3; i++) need(fixtureRef, { kind: "session" }, "fresh");
  await h.advance(1_000);
  expect(calls).toBe(1);
  await handleAccountRevisionChange(TEST_HOST);
  expect(getReviewDemand(fixtureRef)?.generation).toBe(4);
  await h.advance(1_000);
  expect(calls).toBe(2);
  await h.advance(2_000);
  expect(calls).toBe(2);
  off();
});

it("closing and reopening a tab removes cached answers and allocates a newer generation", async () => {
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 1 + calls } });
  });
  const def = sessionQuery(fixtureRef);
  const off = new QueryObserver(h.client, def).subscribe(() => {});
  for (let i = 0; i < 3; i++) need(fixtureRef, { kind: "session" }, "fresh");
  await h.advance(1_000);
  expect(calls).toBe(1);
  const previousGeneration = getReviewDemand(fixtureRef)!.generation;
  off();
  closeTab(fixtureRef);
  expect(h.client.getQueryData(def.queryKey)).toBeUndefined();
  expect(getReviewDemand(fixtureRef)).toBeUndefined();
  openTab(fixtureRef);
  const reopened = new QueryObserver(h.client, def).subscribe(() => {});
  await h.advance(1);
  expect(calls).toBe(2);
  need(fixtureRef, { kind: "session" }, "fresh");
  expect(getReviewDemand(fixtureRef)!.generation).toBeGreaterThan(previousGeneration);
  await h.advance(1_000);
  expect(calls).toBe(3);
  reopened();
});

it("keeps a revision demand while each shown read becomes complete and current", async () => {
  const marks = marksQuery(fixtureRef, "A", "head");
  h.client.setQueryData(marks.queryKey, makeMarks({}, { stamp: { epoch: 1, revision: 1 } }));
  let sessionCalls = 0,
    marksCalls = 0;
  h.network.respond("/session", () => {
    sessionCalls++;
    return makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 4 } });
  });
  h.network.respond("/marks", () => {
    marksCalls++;
    return makeMarks({}, { stamp: { epoch: 1, revision: marksCalls === 1 ? 2 : 4 } });
  });
  const hook = renderHook(() => ({ session: useSession(), marks: useMarks("head") }), {
    wrapper: h.wrapper,
  });
  needAll(fixtureRef, 4, 1);
  await h.advance(1_001);
  expect(sessionCalls).toBe(1);
  expect(marksCalls).toBe(1);
  expect(getReviewDemand(fixtureRef)?.required?.revision).toBe(4);
  await h.advance(1_001);
  expect(marksCalls).toBe(2);
  expect(getReviewDemand(fixtureRef)?.required?.revision).toBe(4);
  hook.unmount();
});

it("a hidden prefetched range reads while shown and stops after its prefetch is cleared", async () => {
  const scope = "since:abcdef";
  let calls = 0;
  h.network.respond("/range?", () => {
    calls++;
    return makeRangeView({ stamp: { epoch: 1, revision: 1 + calls } });
  });
  markPrefetchedRangeScope(fixtureRef, scope);
  const hook = renderHook(
    () => useRangeViews(fixtureRef, { session: makeSession({ snapshotId: "A" }) }),
    { wrapper: h.wrapper },
  );
  await h.advance(1);
  expect(calls).toBe(1);
  need(fixtureRef, { kind: "range", scope }, "fresh");
  await h.advance(1_000);
  expect(calls).toBe(2);
  markPrefetchedRangeScope(fixtureRef, null);
  await h.advance(1);
  need(fixtureRef, { kind: "range", scope }, "fresh");
  await h.advance(3_000);
  expect(calls).toBe(2);
  hook.unmount();
});

it("switching a prefetch leaves the old range idle", async () => {
  const calls: string[] = [];
  h.network.respond("/range?", (url) => {
    calls.push(url);
    return makeRangeView({ stamp: { epoch: 1, revision: 4 } });
  });
  const old = "since:aaaaaa",
    next = "since:bbbbbb";
  markPrefetchedRangeScope(fixtureRef, old);
  const hook = renderHook(
    () => useRangeViews(fixtureRef, { session: makeSession({ snapshotId: "A" }) }),
    { wrapper: h.wrapper },
  );
  await h.advance(1);
  expect(calls).toHaveLength(1);
  markPrefetchedRangeScope(fixtureRef, next);
  await h.advance(1);
  expect(calls).toHaveLength(2);
  need(fixtureRef, { kind: "range", scope: old }, "fresh");
  await h.advance(2_000);
  expect(calls).toHaveLength(2);
  hook.unmount();
});

it("a revision demand invalidates only this PR's review reads", () => {
  const other = testRef(fixtureRef.number + 1);
  const own = [
    sessionQuery(fixtureRef),
    rangeViewQuery(fixtureRef, "A", "since:aaa"),
    marksQuery(fixtureRef, "A", "head"),
  ];
  const unrelated = sessionQuery(other);
  h.client.setQueryData(own[0]!.queryKey, makeSession());
  h.client.setQueryData(own[1]!.queryKey, makeRangeView());
  h.client.setQueryData(own[2]!.queryKey, makeMarks());
  h.client.setQueryData(unrelated.queryKey, makeSession());
  h.client.setQueryData(["unrelated"], {});
  needAll(fixtureRef, 4, 1);
  for (const def of own) expect(h.client.getQueryState(def.queryKey)?.isInvalidated).toBe(true);
  expect(h.client.getQueryState(unrelated.queryKey)?.isInvalidated).toBe(false);
  expect(h.client.getQueryState(["unrelated"])?.isInvalidated).toBe(false);
});

it("does not accept an old-epoch answer for a current-epoch revision demand", async () => {
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return makeSession({ snapshotId: "A", stamp: { epoch: calls === 1 ? 0 : 1, revision: 4 } });
  });
  const hook = renderHook(() => useSession(), { wrapper: h.wrapper });
  need(fixtureRef, { kind: "session" }, 4, 1);
  await h.advance(1_000);
  expect(calls).toBe(1);
  expect(h.client.getQueryData(sessionQuery(fixtureRef).queryKey)?.stamp.epoch).toBe(1);
  expect(h.client.getQueryData(sessionQuery(fixtureRef).queryKey)?.stamp.revision).toBe(1);
  await h.advance(1_001);
  expect(calls).toBe(2);
  expect(h.client.getQueryData(sessionQuery(fixtureRef).queryKey)?.stamp.revision).toBe(4);
  hook.unmount();
});

it("an observer-started fetch does not continue after its last enabled observer leaves", async () => {
  let calls = 0;
  h.client.removeQueries({ queryKey: sessionQuery(fixtureRef).queryKey, exact: true });
  h.network.respond("/session", () => {
    calls++;
    throw new ApiError("offline", 500);
  });
  const def = sessionQuery(fixtureRef);
  const offPassive = new QueryObserver(h.client, { ...def, enabled: false }).subscribe(() => {});
  const offActive = new QueryObserver(h.client, def).subscribe(() => {});
  await h.advance(1_000);
  expect(calls).toBe(3);
  void h.client.fetchQuery({ ...def, staleTime: 0 }).catch(() => {});
  offActive();
  await h.advance(750_000);
  expect(calls).toBe(4);
  offPassive();
});

it("a hidden invalidated range fetches only after it becomes visible", async () => {
  const scope = "since:abcdef";
  let calls = 0;
  const session = makeSession({ snapshotId: "A" });
  const def = rangeViewQuery(fixtureRef, "A", scope);
  h.client.setQueryData(def.queryKey, makeRangeView({ stamp: { epoch: 1, revision: 1 } }));
  h.network.respond("/range?", () => {
    calls++;
    return makeRangeView({ stamp: { epoch: 1, revision: 4 } });
  });
  const hook = renderHook(() => useRangeViews(fixtureRef, { session }), { wrapper: h.wrapper });
  need(fixtureRef, { kind: "range", scope }, 4, 1);
  await h.advance(3_000);
  expect(calls).toBe(0);
  useUi.setState({ scope });
  await h.advance(1);
  expect(calls).toBe(1);
  await h.advance(3_000);
  expect(calls).toBe(1);
  hook.unmount();
});

it("keeps asking once per second while an observed answer remains incomplete", async () => {
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 4 }, complete: false });
  });
  const hook = renderHook(() => useSession(), { wrapper: h.wrapper });
  need(fixtureRef, { kind: "session" }, 4, 1);
  await h.advance(5_000);
  expect(calls).toBe(5);
  expect(getReviewDemand(fixtureRef)?.required?.revision).toBe(4);
  hook.unmount();
  await h.advance(3_000);
  expect(calls).toBe(5);
});

it("a newer review publication uses its server revision without incrementing the fresh counter", async () => {
  const { handleReviewPublished } = await import("../lib/events.ts");
  const { installOwnerListener } = await import("../lib/reviewOwners.ts");
  const off = installOwnerListener();
  expect(
    handleReviewPublished(JSON.stringify({ ...fixtureRef, stamp: { epoch: 2, revision: 8 } })),
  ).toBe(true);
  expect(getReviewDemand(fixtureRef)).toEqual({
    generation: 0,
    required: { epoch: 2, revision: 8 },
  });
  off();
});

it("keeps a revision already met by every visible read without polling", async () => {
  h.client.setQueryData(
    sessionQuery(fixtureRef).queryKey,
    makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 4 } }),
  );
  const hook = renderHook(() => useSession(), { wrapper: h.wrapper });
  need(fixtureRef, { kind: "session" }, 4, 1);
  await h.advance(1);
  expect(getReviewDemand(fixtureRef)?.required?.revision).toBe(4);
  hook.unmount();
});

it("keeps the highest ledger floor across out-of-order demands", () => {
  needAll(fixtureRef, 8, 2);
  needAll(fixtureRef, 99, 1);
  needAll(fixtureRef, 7, 2);
  expect(getReviewDemand(fixtureRef)?.required).toEqual({
    epoch: 2,
    revision: 8,
  });
  needAll(fixtureRef, 9, 2);
  expect(getReviewDemand(fixtureRef)?.required).toEqual({
    epoch: 2,
    revision: 9,
  });
});

it("ignores a revision demand from an older epoch without changing the generation", () => {
  seeEpoch(fixtureRef, 2);
  need(fixtureRef, { kind: "session" }, 99, 1);
  expect(getReviewDemand(fixtureRef)).toBeUndefined();
});

it("a hidden PR remains idle until its session has an enabled observer", async () => {
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 2 } });
  });
  useUi.setState({ pr: testRef(99) });
  need(fixtureRef, { kind: "session" }, "fresh");
  await h.advance(2_000);
  expect(calls).toBe(0);
  useUi.setState({ pr: fixtureRef });
  const off = new QueryObserver(h.client, sessionQuery(fixtureRef)).subscribe(() => {});
  await h.advance(1);
  expect(calls).toBe(1);
  off();
});

it("removing an old pinned range does not cancel the current pinned range's demand", async () => {
  const scope = "since:abcdef";
  const session = makeSession({ snapshotId: "B" });
  h.client.setQueryData(sessionQuery(fixtureRef).queryKey, session);
  const old = rangeViewQuery(fixtureRef, "A", scope, "shown");
  const current = rangeViewQuery(fixtureRef, "B", scope, "shown");
  h.client.setQueryData(old.queryKey, makeRangeView({ stamp: { epoch: 1, revision: 1 } }));
  h.client.setQueryData(current.queryKey, makeRangeView({ stamp: { epoch: 1, revision: 1 } }));
  let calls = 0;
  h.network.respond("/range?", () => {
    calls++;
    return makeRangeView({ stamp: { epoch: 1, revision: 2 } });
  });
  useUi.setState({ scope });
  const hook = renderHook(() => useRangeViews(fixtureRef, { session }), { wrapper: h.wrapper });
  need(fixtureRef, { kind: "range", scope }, "fresh");
  h.client.removeQueries({ queryKey: old.queryKey, exact: true });
  await h.advance(1_001);
  expect(calls).toBe(1);
  expect(h.client.getQueryData(current.queryKey)?.stamp.revision).toBe(2);
  hook.unmount();
});

it("retains the revision floor once the only stale observer unmounts", async () => {
  const marks = marksQuery(fixtureRef, "A", "head", "shown");
  h.client.setQueryData(marks.queryKey, makeMarks({}, { stamp: { epoch: 1, revision: 1 } }));
  h.client.setQueryData(
    sessionQuery(fixtureRef).queryKey,
    makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 4 } }),
  );
  const session = new QueryObserver(h.client, sessionQuery(fixtureRef)).subscribe(() => {});
  const marksOff = new QueryObserver(h.client, marks).subscribe(() => {});
  needAll(fixtureRef, 4, 1);
  expect(getReviewDemand(fixtureRef)?.required?.revision).toBe(4);
  marksOff();
  expect(getReviewDemand(fixtureRef)?.required?.revision).toBe(4);
  session();
});

it("closing a mounted tab removes its queries and does not resurrect them", async () => {
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 1 + calls } });
  });
  const hook = renderHook(() => useSession(), { wrapper: h.wrapper });
  need(fixtureRef, { kind: "session" }, "fresh");
  await h.advance(1_001);
  expect(calls).toBe(1);
  act(() => closeTab(fixtureRef));
  await h.advance(5_000);
  expect(calls).toBe(1);
  expect(h.client.getQueryData(sessionQuery(fixtureRef).queryKey)).toBeUndefined();
  expect(getReviewDemand(fixtureRef)).toBeUndefined();
  hook.unmount();
});

it("preserves the server answer's public shape and settles an unchanged fresh read", async () => {
  const answer = makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 1 } });
  h.client.setQueryData(sessionQuery(fixtureRef).queryKey, answer);
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return answer;
  });
  const off = new QueryObserver(h.client, sessionQuery(fixtureRef)).subscribe(() => {});
  need(fixtureRef, { kind: "session" }, "fresh");
  await h.advance(1_001);
  expect(h.client.getQueryData(sessionQuery(fixtureRef).queryKey)).toEqual(answer);
  await h.advance(3_000);
  expect(calls).toBe(1);
  off();
});
