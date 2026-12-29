import { afterEach, expect, it } from "vitest";
import { QueryObserver } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { onAccountRevisionChange } from "../lib/hostRevisions.ts";
import { resetAccountRevisionForTests, setAccountRevision, TEST_HOST } from "../test/hosts.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeReview, makeSession, resetUi } from "../test/fixtures.tsx";
import { checksQuery } from "./checks.ts";
import { diffQuery } from "./diff.ts";
import { reviewQuery, useReview } from "./review.ts";
import { sessionQuery, useSession } from "./session.ts";
import { elsewhere, holdDuring, markElsewhere, subscribeElsewhere } from "./snapshot.ts";
import { prKey } from "./keys.ts";
import { createProductionHarness } from "../test/productionHarness.tsx";
import { handleAccountRevisionChange } from "../queries.ts";
import { useUi } from "../store.ts";

afterEach(resetAccountRevisionForTests);

it("separates account-dependent answers while retaining local snapshot keys", async () => {
  const client = queryClient;
  client.clear();
  await setAccountRevision("A");
  const sessionA = sessionQuery(fixtureRef).queryKey;
  const checksA = checksQuery(fixtureRef).queryKey;
  const reviewA = reviewQuery(fixtureRef).queryKey;
  const diffA = diffQuery(fixtureRef, "pin", "head", "f", 3, false).queryKey;
  client.setQueryData(sessionA, makeSession({ snapshotId: "pin" }));
  await setAccountRevision("B");
  expect(sessionQuery(fixtureRef).queryKey).not.toEqual(sessionA);
  expect(checksQuery(fixtureRef).queryKey).not.toEqual(checksA);
  expect(reviewQuery(fixtureRef).queryKey).not.toEqual(reviewA);
  expect(diffQuery(fixtureRef, "pin", "head", "f", 3, false).queryKey).toEqual(diffA);
  expect(client.getQueryData(sessionA)?.snapshotId).toBe("pin");
  expect(client.getQueryData(sessionQuery(fixtureRef).queryKey)).toBeUndefined();
  client.clear();
});

it("keeps a mounted GitHub session during the new account read, then shows its terminal error", async () => {
  const h = createProductionHarness();
  try {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], routeSettled: true });
    await setAccountRevision("A");
    // The tab's identity is known, as once its tab has opened.
    await h.readActing(fixtureRef);
    const old = makeSession({ snapshotId: "pin" });
    const oldKey = sessionQuery(fixtureRef).queryKey;
    h.client.setQueryData(oldKey, old);
    const hook = renderHook(() => useSession(), { wrapper: h.wrapper });
    expect(hook.result.current.data?.snapshotId).toBe("pin");
    await act(async () => {
      await setAccountRevision("B");
      await handleAccountRevisionChange(TEST_HOST);
    });
    await h.advance(1);
    expect(hook.result.current.data?.snapshotId).toBe("pin");
    const request = h.network.pending(/\/session/).at(-1);
    expect(request).toBeDefined();
    request!.resolve({ error: "not visible", code: "not-found-or-inaccessible" }, 404, {
      "x-purr-account": "B",
    });
    await h.advance(1);
    expect(hook.result.current.isError).toBe(true);
    expect(hook.result.current.data).toBeUndefined();
    expect(h.client.getQueryData(oldKey)).toEqual(old);
    expect(h.client.getQueryState(sessionQuery(fixtureRef).queryKey)?.status).toBe("error");
    hook.unmount();
  } finally {
    h.cleanup();
    resetUi();
  }
});

it("does not show another account's viewer review during its replacement read", async () => {
  const h = createProductionHarness();
  try {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], routeSettled: true });
    await setAccountRevision("A");
    h.client.setQueryData(reviewQuery(fixtureRef).queryKey, {
      threads: [],
      conversation: [],
      pending: null,
      timeline: [],
    });
    const hook = renderHook(() => useReview(), { wrapper: h.wrapper });
    expect(hook.result.current.data).toBeDefined();
    await act(async () => {
      await setAccountRevision("B");
      await handleAccountRevisionChange(TEST_HOST);
    });
    await h.advance(1);
    expect(hook.result.current.data).toBeUndefined();
    expect(h.client.getQueryState(reviewQuery(fixtureRef).queryKey)?.fetchStatus).toBe("fetching");
    hook.unmount();
  } finally {
    h.cleanup();
    resetUi();
  }
});

it("collecting an old-account session preserves the current account's notice and refresh hold", async () => {
  const client = queryClient;
  client.clear();
  try {
    await setAccountRevision("A");
    const sessionA = sessionQuery(fixtureRef).queryKey;
    client.setQueryData(sessionA, makeSession({ snapshotId: "old" }));
    await setAccountRevision("B");
    const sessionB = sessionQuery(fixtureRef).queryKey;
    client.setQueryData(sessionB, makeSession({ snapshotId: "current" }));
    const token = {};
    markElsewhere(fixtureRef, "current");
    holdDuring(fixtureRef, token);
    const off = subscribeElsewhere(fixtureRef, () => {});
    client.removeQueries({ queryKey: sessionA, exact: true });
    expect(elsewhere(fixtureRef)).toEqual({ pinned: "current" });
    expect(useUi.getState().snapshotUi[prKey(fixtureRef)]?.refresh?.token).toBe(token);
    client.removeQueries({ queryKey: sessionB, exact: true });
    expect(elsewhere(fixtureRef)).toBeNull();
    expect(useUi.getState().snapshotUi[prKey(fixtureRef)]).toBeUndefined();
    off();
  } finally {
    client.clear();
    resetUi();
  }
});

it("overlapping A to B to C account resets keep C's viewer data and active observer intact", async () => {
  const client = queryClient;
  client.clear();
  const offReset = onAccountRevisionChange(() => handleAccountRevisionChange(TEST_HOST));
  let offObserver: (() => void) | undefined;
  try {
    await setAccountRevision("A");
    const keyA = reviewQuery(fixtureRef).queryKey;
    client.setQueryData(keyA, makeReview());
    const transitionB = setAccountRevision("B");
    const keyB = reviewQuery(fixtureRef).queryKey;
    client.setQueryData(keyB, makeReview());
    const transitionC = setAccountRevision("C");
    const defC = reviewQuery(fixtureRef);
    const reviewC = makeReview();
    client.setQueryData(defC.queryKey, reviewC);
    const observer = new QueryObserver(client, { ...defC, staleTime: Infinity });
    offObserver = observer.subscribe(() => {});
    await Promise.all([transitionB, transitionC]);
    expect(client.getQueryData(keyA)).toBeUndefined();
    expect(client.getQueryData(keyB)).toBeUndefined();
    expect(client.getQueryData(defC.queryKey)).toEqual(reviewC);
    expect(observer.getCurrentResult().data).toEqual(reviewC);
    expect(
      client.getQueryCache().find({ queryKey: defC.queryKey, exact: true })?.getObserversCount(),
    ).toBe(1);
  } finally {
    offObserver?.();
    offReset();
    client.clear();
    resetUi();
  }
});

it("strips viewerLogin and lastReview from a transitional session placeholder while keeping PR display data", async () => {
  const h = createProductionHarness();
  try {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef], routeSettled: true });
    await setAccountRevision("A");
    h.client.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({
        snapshotId: "pin",
        viewerLogin: "alice",
        lastReview: {
          anchor: "c1oid",
          reviewedOid: "c1oid",
          reviewedShort: "c1oid",
          submittedAt: "2026-10-01T00:00:00Z",
          state: "APPROVED",
          status: "changes",
          baseline: "exact",
          baseChanged: false,
        },
      }),
    );
    const hook = renderHook(() => useSession(), { wrapper: h.wrapper });
    expect(hook.result.current.data?.viewerLogin).toBe("alice");
    expect(hook.result.current.data?.lastReview?.anchor).toBe("c1oid");
    await act(async () => {
      await setAccountRevision("B");
      await handleAccountRevisionChange(TEST_HOST);
    });
    await h.advance(1);
    expect(hook.result.current.data?.snapshotId).toBe("pin");
    expect(hook.result.current.data?.pr.title).toBe("Add widgets");
    expect(hook.result.current.data?.viewerLogin).toBeNull();
    expect(hook.result.current.data?.lastReview).toBeNull();
    hook.unmount();
  } finally {
    h.cleanup();
    resetUi();
  }
});
