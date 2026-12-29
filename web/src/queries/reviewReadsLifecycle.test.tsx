import { beforeEach, afterEach, expect, it } from "vitest";
import { QueryObserver } from "@tanstack/react-query";
import { createProductionHarness, type ProductionHarness } from "../test/productionHarness.tsx";
import { fixtureRef as pr, makeSession, resetUi } from "../test/fixtures.tsx";
import { getReviewDemand, need, resetReviewDemandForTests } from "../lib/reviewDemand.ts";
import { refreshPr } from "../actions.ts";
import { seeEpoch } from "../lib/reviewOwners.ts";
import { sessionQuery } from "./session.ts";
import { markElsewhere, elsewhere, holdDuring } from "./snapshot.ts";
import { handleAccountRevisionChange } from "../queries.ts";
import { closeTab, useUi } from "../store.ts";
import { resetAccountRevisionForTests, TEST_HOST } from "../test/hosts.ts";
let h: ProductionHarness;
let off: (() => void) | undefined;
beforeEach(() => {
  resetUi({ pr, tabs: [pr], scope: "head" });
  resetAccountRevisionForTests();
  h = createProductionHarness();
  seeEpoch(pr, 1);
  h.client.setQueryData(
    sessionQuery(pr).queryKey,
    makeSession({ snapshotId: "A", stamp: { epoch: 1, revision: 1 } }),
  );
});
afterEach(() => {
  off?.();
  off = undefined;
  resetReviewDemandForTests();
  h.cleanup();
  resetUi();
  resetAccountRevisionForTests();
});
it("reviewReads preserves a numeric demand across declared nonterminal owner_changed", async () => {
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return new Response(JSON.stringify({ code: "owner_changed", error: "owner is releasing" }), {
      status: 409,
      headers: { "content-type": "application/json" },
    });
  });
  off = new QueryObserver(h.client, sessionQuery(pr)).subscribe(() => {});
  need(pr, { kind: "session" }, 10, 1);
  await h.advance(9000);
  expect(calls).toBeGreaterThanOrEqual(6);
  expect(getReviewDemand(pr)?.required?.revision).toBe(10);
});
it("own Refresh does not leave a paused session claim without a timer", async () => {
  need(pr, { kind: "session" }, 10, 1);
  markElsewhere(pr, "A");
  await h.advance(1100);
  h.network.respond("/refresh", () =>
    makeSession({ snapshotId: "B", stamp: { epoch: 1, revision: 20 } }),
  );
  h.network.respond("/review", () => ({
    threads: [],
    conversation: [],
    pending: null,
    timeline: [],
  }));
  h.network.respond("/api/lists/activity", () => ({}));
  const refreshing = refreshPr(pr, true);
  await h.advance(100);
  await refreshing;
  expect(elsewhere(pr)).toBeNull();
  await h.advance(2000);
});
it("account reset keeps tabs and clears notice without removing retained session", async () => {
  markElsewhere(pr, "A");
  await handleAccountRevisionChange(TEST_HOST);
  await h.advance(0);
  expect(useUi.getState().tabs).toEqual([pr]);
  expect(h.client.getQueryData(sessionQuery(pr).queryKey)).toBeDefined();
  expect(elsewhere(pr)).toBeNull();
  off = new QueryObserver(h.client, sessionQuery(pr)).subscribe(() => {});
  need(pr, { kind: "session" }, "fresh");
  await h.advance(1100);
  expect(h.network.pending("/session").length).toBeGreaterThan(0);
});
it("tab close and session removal clear notice and held refresh state", () => {
  markElsewhere(pr, "A");
  holdDuring(pr, {});
  closeTab(pr);
  expect(elsewhere(pr)).toBeNull();
  expect(useUi.getState().tabs).toHaveLength(0);
  h.client.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
  markElsewhere(pr, "A");
  h.client.removeQueries({ queryKey: sessionQuery(pr).queryKey, exact: true });
  expect(elsewhere(pr)).toBeNull();
});

it("a transient session failure after own Refresh recovers on focus without new demand", async () => {
  h.client.mount();
  off = new QueryObserver(h.client, sessionQuery(pr)).subscribe(() => {});
  need(pr, { kind: "session" }, 10, 1);
  markElsewhere(pr, "A");
  await h.advance(1100);
  h.network.respond("/refresh", () =>
    makeSession({ snapshotId: "B", stamp: { epoch: 1, revision: 20 } }),
  );
  h.network.respond("/review", () => ({
    threads: [],
    conversation: [],
    pending: null,
    timeline: [],
  }));
  h.network.respond("/api/lists/activity", () => ({}));
  const refreshing = refreshPr(pr, true);
  await h.advance(100);
  await refreshing;
  await h.advance(2000);
  let calls = 0;
  h.network.respond("/session", () => {
    calls++;
    return new Response(JSON.stringify({ error: "temporary failure" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  });
  const failed = h.client.fetchQuery({ ...sessionQuery(pr), staleTime: 0 }).catch(() => {});
  await h.advance(2_000);
  await failed;
  const before = calls;
  expect(before).toBeGreaterThanOrEqual(1);
  await h.advance(60_000);
  expect(calls).toBe(before);
  h.setFocused(false);
  h.setFocused(true);
  await h.advance(1);
  expect(calls).toBeGreaterThan(before);
  h.client.unmount();
});
