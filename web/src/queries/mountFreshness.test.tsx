import { beforeEach, afterEach, expect, it } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import { useQuery } from "@tanstack/react-query";
import { createProductionHarness, type ProductionHarness } from "../test/productionHarness.tsx";
import {
  fixtureRef,
  resetUi,
  makeReview,
  makeSession,
  makeChecksPayload,
  makeConversationComment,
} from "../test/fixtures.tsx";
import { ApiError } from "../api.ts";
import { resetAccountRevisionForTests } from "../test/hosts.ts";
import { useUi } from "../store.ts";
import { useReview, reviewQuery } from "./review.ts";
import { notesQuery } from "./notes.ts";
import { sessionQuery } from "./session.ts";
import { checksQuery } from "./checks.ts";
import { diffQuery } from "./diff.ts";
import { movesQuery } from "./moves.ts";
import { launchQuery } from "./launch.ts";
import { recentPrsQuery } from "./recentPrs.ts";
import { checkAnnotationsQuery } from "./checkAnnotations.ts";
let h: ProductionHarness;
beforeEach(() => {
  resetUi();
  resetAccountRevisionForTests();
  h = createProductionHarness();
  useUi.setState({ pr: fixtureRef });
});
afterEach(() => {
  cleanup();
  h.cleanup();
  resetUi();
  resetAccountRevisionForTests();
});
it("real review hook remount fetches the changed review payload", async () => {
  let calls = 0;
  let current = makeReview({ conversation: [makeConversationComment({ body: "old-thread" })] });
  h.network.respond(/\/review$/, () => {
    calls++;
    return current;
  });
  const first = renderHook(() => useReview(), { wrapper: h.wrapper });
  await h.advance(10);
  expect(first.result.current.data?.conversation[0]?.body).toBe("old-thread");
  first.unmount();
  current = makeReview({ conversation: [makeConversationComment({ body: "new-thread" })] });
  const second = renderHook(() => useReview(), { wrapper: h.wrapper });
  await h.advance(10);
  expect({ calls, body: second.result.current.data?.conversation[0]?.body }).toEqual({
    calls: 2,
    body: "new-thread",
  });
});
it("snapshot-changed remains terminal across notes remount", async () => {
  h.client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const first = renderHook(() => useQuery(notesQuery(fixtureRef, "A")), { wrapper: h.wrapper });
  await h.advance(0);
  h.network
    .pending("/notes")[0]!
    .resolve({ error: "snapshot changed", code: "snapshot-changed", snapshotId: "B" }, 409);
  await h.advance(10);
  expect(first.result.current.isError).toBe(true);
  first.unmount();
  renderHook(() => useQuery(notesQuery(fixtureRef, "A")), { wrapper: h.wrapper });
  await h.advance(10);
  expect(h.network.pending("/notes")).toHaveLength(0);
});
it("snapshot owner_changed permits remount after its retry burst", async () => {
  let calls = 0;
  h.network.respond(/\/session/, () => {
    calls++;
    return new Response(JSON.stringify({ error: "owner changed", code: "owner_changed" }), {
      status: 409,
      headers: { "content-type": "application/json" },
    });
  });
  const first = renderHook(() => useQuery(sessionQuery(fixtureRef)), { wrapper: h.wrapper });
  await h.advance(8000);
  expect(calls).toBe(6);
  first.unmount();
  renderHook(() => useQuery(sessionQuery(fixtureRef)), { wrapper: h.wrapper });
  await h.advance(10);
  expect(calls).toBe(7);
});
it("checks keeps its interval after a nonterminal failure and after success", async () => {
  let calls = 0;
  let success = false;
  h.network.respond(/\/checks$/, () => {
    calls++;
    return success
      ? makeChecksPayload()
      : new Response(JSON.stringify({ error: "temporarily unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
  });
  renderHook(() => useQuery(checksQuery(fixtureRef)), { wrapper: h.wrapper });
  await h.advance(8000);
  const before = calls;
  expect(before).toBe(4);
  success = true;
  await h.advance(30000);
  expect(calls).toBeGreaterThan(before);
  const after = calls;
  await h.advance(30000);
  expect(calls).toBeGreaterThan(after);
});
it("diff and moves domain exceptions remain narrow", () => {
  for (const def of [
    diffQuery(fixtureRef, "A", "head", "file.ts", 3, false),
    movesQuery(fixtureRef, "A", "head"),
  ]) {
    const owner = new ApiError("owner changed", 409, "owner_changed");
    expect(def.meta.terminal(owner)).toBe(false);
    expect(typeof def.retry === "function" && def.retry(0, owner)).toBe(true);
    expect(def.meta.terminal(new ApiError("not found", 404, "not_found"))).toBe(true);
    expect(def.meta.terminal(new ApiError("changed", 409, "snapshot-changed"))).toBe(true);
  }
});
it("the four definitions have the inventory staleTime policies", async () => {
  for (const def of [launchQuery(), recentPrsQuery(), checkAnnotationsQuery(fixtureRef, "A")]) {
    expect(def.staleTime).toBe(Infinity);
  }
  expect(reviewQuery(fixtureRef).staleTime).toBe(0);
});
import { useRecentPrs } from "./recentPrs.ts";
import { handleCheckAnnotationsUpdated, COALESCE_WINDOW_MS } from "../lib/events.ts";
import { useCheckAnnotations } from "./checkAnnotations.ts";
it("recent PR hook consumes invalidation made while unmounted", async () => {
  let calls = 0;
  h.network.respond("/api/lists/recent", () => {
    calls++;
    return { sessions: [], open: [] };
  });
  const first = renderHook(() => useRecentPrs(), { wrapper: h.wrapper });
  await h.advance(10);
  expect(calls).toBe(1);
  first.unmount();
  await h.client.invalidateQueries({ queryKey: recentPrsQuery().queryKey });
  renderHook(() => useRecentPrs(), { wrapper: h.wrapper });
  await h.advance(10);
  expect(calls).toBe(2);
});
it("annotations hook consumes invalidation made while unmounted", async () => {
  let calls = 0;
  h.client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  h.network.respond("/annotations", () => {
    calls++;
    return { annotations: [], status: "ok" };
  });
  const first = renderHook(() => useCheckAnnotations("head"), { wrapper: h.wrapper });
  await h.advance(10);
  expect(calls).toBe(1);
  first.unmount();
  expect(handleCheckAnnotationsUpdated(JSON.stringify({ ...fixtureRef, commit: "head" }))).toBe(
    true,
  );
  await h.advance(COALESCE_WINDOW_MS + 10);
  expect(
    h.client.getQueryState(checkAnnotationsQuery(fixtureRef, "A", "head").queryKey)?.isInvalidated,
  ).toBe(true);
  renderHook(() => useCheckAnnotations("head"), { wrapper: h.wrapper });
  await h.advance(10);
  expect(calls).toBe(2);
});
