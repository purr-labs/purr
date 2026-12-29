import { runSessionRefresh } from "./sessionMutations.ts";
import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { closeTab, onTabClose, useUi } from "../store.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef as pr, makeSession, makeCommit, resetUi } from "../test/fixtures.tsx";
import { defineQuery } from "./define.ts";
import { sessionQuery } from "./session.ts";
import { markElsewhere, holdDuring, pinned } from "./snapshot.ts";
import { installViewReaction, debugViewReaction } from "../lib/viewReaction.ts";
import {
  getPrefetchedRangeScope,
  markPrefetchedRangeScope,
  usePrefetchedRangeScope,
} from "../lib/reviewDemand.ts";
import { act, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { closeTab as closeTabCache, handleAccountRevisionChange, nextEpoch } from "../queries.ts";
import { bulkDiffKey, checksKey, diffKey, keyPr, prKey, shapeKey } from "./keys.ts";
import { resetAccountRevisionForTests, TEST_HOST } from "../test/hosts.ts";
const cleanups: (() => void)[] = [];
beforeEach(() => {
  queryClient.clear();
  resetAccountRevisionForTests();
  cleanups.push(onTabClose((closedPr) => closeTabCache(prKey(closedPr))));
});
afterEach(() => {
  for (const f of cleanups.splice(0).toReversed()) f();
  queryClient.clear();
  vi.unstubAllGlobals();
});
const prepare = () => {
  queryClient.setQueryData(
    sessionQuery(pr).queryKey,
    makeSession({
      snapshotId: "A",
      commits: [makeCommit({ oid: "a".repeat(40), resolution: "r1" })],
    }),
  );
  const moved = vi.fn();
  cleanups.push(installViewReaction(moved));
  return moved;
};
it("real UI close preserves active snapshot cleanup and installed reaction cleanup", () => {
  resetUi({ pr, tabs: [pr] });
  prepare();
  const key = prKey(pr);
  markElsewhere(pr, "A");
  holdDuring(pr, {});
  expect(debugViewReaction(key).lastSeenCount).toBe(1);
  closeTab(pr);
  expect(useUi.getState().snapshotUi[key]?.notice).toBeUndefined();
  expect(useUi.getState().snapshotUi[key]?.refresh).toBeUndefined();
  expect(debugViewReaction(key)).toMatchObject({ lastSeenCount: 0, hasTombstone: true });
});
it("account change clears its prefetched scope", async () => {
  resetUi({ pr, tabs: [pr] });
  markPrefetchedRangeScope(pr, "head");
  await handleAccountRevisionChange(TEST_HOST);
  expect(getPrefetchedRangeScope(pr)).toBeUndefined();
});
it("account reset clears active snapshot notices and holds", async () => {
  resetUi({ pr, tabs: [pr] });
  markElsewhere(pr, "A");
  holdDuring(pr, {});
  await handleAccountRevisionChange(TEST_HOST);
  const key = prKey(pr);
  expect(useUi.getState().snapshotUi[key]?.notice).toBeUndefined();
  expect(useUi.getState().snapshotUi[key]?.refresh).toBeUndefined();
});
it("real UI close updates the closed scope and preserves another PR", () => {
  const other = { ...pr, locator: "L-other", number: pr.number + 1 };
  resetUi({ pr, tabs: [pr, other] });
  markPrefetchedRangeScope(pr, "head");
  markPrefetchedRangeScope(other, "head");
  let renders = 0;
  const hook = renderHook(
    () => {
      renders++;
      return usePrefetchedRangeScope(pr);
    },
    {
      wrapper: ({ children }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    },
  );
  const before = renders;
  act(() => closeTab(pr));
  expect(hook.result.current).toBeUndefined();
  expect(renders - before).toBe(1);
  expect(getPrefetchedRangeScope(other)).toBe("head");
  hook.unmount();
});
it("pin reads see the adopted snapshot during refresh publication", async () => {
  const def = sessionQuery(pr);
  queryClient.setQueryData(def.queryKey, makeSession({ snapshotId: "A" }));
  const seen: (string | undefined)[] = [];
  const off = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success") seen.push(pinned(pr));
  });
  await runSessionRefresh(queryClient, pr, async () => makeSession({ snapshotId: "B" }));
  expect(seen).toContain("B");
  off();
});

it("direct nextEpoch preserves prefetched scopes outside account orchestration", () => {
  markPrefetchedRangeScope(pr, "head");
  nextEpoch(TEST_HOST);
  expect(getPrefetchedRangeScope(pr)).toBe("head");
});

it("class-filtered invalidation covers all four classes", async () => {
  const snapshotDef = defineQuery({
    queryKey: diffKey("owner/repo#42", "snap-1", "head", "p.ts", 3, false),
    class: "snapshot",
    account: "github",
    queryFn: async () => ({}),
  });
  const resolutionDef = defineQuery({
    queryKey: shapeKey("owner/repo#42", "snap-1", "head", "oid", false),
    class: "resolution",
    account: "github",
    queryFn: async () => ({}),
  });
  const liveDef = defineQuery({
    queryKey: checksKey("owner/repo#42"),
    class: "live",
    account: "github",
    queryFn: async () => ({}),
  });
  const onDemandDef = defineQuery({
    queryKey: bulkDiffKey("owner/repo#42", "snap-1", "head", 3, false),
    class: "on-demand",
    account: "github",
    queryFn: async () => ({}),
  });
  await queryClient.prefetchQuery(snapshotDef);
  await queryClient.prefetchQuery(resolutionDef);
  await queryClient.prefetchQuery(liveDef);
  await queryClient.prefetchQuery(onDemandDef);
  await queryClient.invalidateQueries({
    predicate: (query) =>
      keyPr(query.queryKey) === "owner/repo#42" &&
      (query.meta?.class === "live" || query.meta?.class === "on-demand"),
  });
  expect(queryClient.getQueryState(liveDef.queryKey)?.isInvalidated).toBe(true);
  expect(queryClient.getQueryState(onDemandDef.queryKey)?.isInvalidated).toBe(true);
  expect(queryClient.getQueryState(snapshotDef.queryKey)?.isInvalidated).toBe(false);
  expect(queryClient.getQueryState(resolutionDef.queryKey)?.isInvalidated).toBe(false);
});

it("calling native clear() twice on client is safe and idempotent", () => {
  const def = sessionQuery(pr);
  queryClient.setQueryData(def.queryKey, makeSession());
  queryClient.clear();
  expect(queryClient.getQueryData(def.queryKey)).toBeUndefined();
  expect(() => queryClient.clear()).not.toThrow();
  expect(queryClient.getQueryData(def.queryKey)).toBeUndefined();
});
