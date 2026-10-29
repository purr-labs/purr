import { runSessionRefresh } from "./sessionMutations.ts";
import { QueryObserver } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as reads from "../lib/reviewDemand.ts";
import { useBlobHighlight } from "../lib/useBlobHighlight.ts";
import { fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { createProductionHarness, type ProductionHarness } from "../test/productionHarness.tsx";
import { highlightDisabledKey } from "./keys.ts";
import { sessionQuery } from "./session.ts";

let h: ProductionHarness;

beforeEach(() => {
  resetUi();
  h = createProductionHarness();
});

afterEach(() => {
  reads.resetReviewDemandForTests();
  h.cleanup();
  resetUi();
  vi.restoreAllMocks();
});

it("the production owner created by main still runs session adoption effects", async () => {
  const def = sessionQuery(fixtureRef);
  h.client.getQueryCache().build(h.client, { queryKey: def.queryKey, meta: def.meta });
  h.client.setQueryData(def.queryKey, makeSession({ stamp: { epoch: 1, revision: 1 } }));
  const need = vi.spyOn(reads, "invalidateReviewViews");
  const cancel = vi.spyOn(h.client, "cancelQueries");
  const promise = h.client.fetchQuery({ ...def, staleTime: 0, retry: false });
  await h.advance(0);
  h.network
    .pending(/\/session/)
    .at(-1)!
    .resolve(makeSession({ mode: "hidden", stamp: { epoch: 1, revision: 2 } }));
  await h.advance(5);
  await promise;
  expect.soft(need).toHaveBeenCalled();
  expect(cancel).toHaveBeenCalled();
});

it("disabled highlight retains the canonical disabled key and makes no request", () => {
  const { unmount } = renderHook(() => useBlobHighlight(null), { wrapper: h.wrapper });
  try {
    expect(h.network.pending()).toHaveLength(0);
    expect(
      h.client
        .getQueryCache()
        .getAll()
        .map((q) => q.queryKey),
    ).toContainEqual(highlightDisabledKey());
  } finally {
    unmount();
  }
});

it("refresh adoption invalidates views on the client", async () => {
  const def = sessionQuery(fixtureRef);
  const need = vi.spyOn(reads, "invalidateReviewViews");
  const cancel = vi.spyOn(h.client, "cancelQueries");
  try {
    const read = h.client.fetchQuery({ ...def, retry: false });
    await h.advance(0);
    h.network
      .pending(/\/session/)
      .at(-1)!
      .resolve(makeSession());
    await h.advance(5);
    await read;
    await runSessionRefresh(h.client, fixtureRef, async () => makeSession());
    expect(need).toHaveBeenCalledWith(fixtureRef);
    expect(cancel).toHaveBeenCalled();
  } finally {
    reads.resetReviewDemandForTests();
  }
});

it("an account filter invalidates the matching query", async () => {
  const def = sessionQuery(fixtureRef);
  h.client.getQueryCache().build(h.client, { queryKey: def.queryKey, meta: def.meta });
  h.client.setQueryData(def.queryKey, makeSession());
  await h.client.invalidateQueries({
    predicate: (query) => query.meta?.account === "github",
    refetchType: "none",
  });
  expect(h.client.getQueryState(def.queryKey)?.isInvalidated).toBe(true);
});

it("refetchType none marks an enabled query stale without dispatch", async () => {
  const d = sessionQuery(fixtureRef);
  h.client.getQueryCache().build(h.client, { queryKey: d.queryKey, meta: d.meta });
  h.client.setQueryData(d.queryKey, makeSession());
  const obs = new QueryObserver(h.client, { ...d, enabled: true, refetchOnMount: false });
  const stop = obs.subscribe(() => {});
  try {
    const done = h.client.invalidateQueries({
      queryKey: d.queryKey,
      exact: true,
      refetchType: "none",
    });
    await h.advance(0);
    expect(h.client.getQueryState(d.queryKey)?.isInvalidated).toBe(true);
    expect(h.network.pending()).toHaveLength(0);
    await done;
  } finally {
    stop();
  }
});
