import { runDescriptionMutation, runSessionRefresh } from "./sessionMutations.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryObserver } from "@tanstack/react-query";
import { ApiError } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { defineQuery } from "./define.ts";
import {
  getPrefetchedRangeScope,
  markPrefetchedRangeScope,
  resetReviewDemandForTests,
} from "../lib/reviewDemand.ts";
import { handleEventsOpen, handleLastReviewChanged } from "../lib/events.ts";
import { closeTab as closeTabCache } from "../queries.ts";
import { mergeBoxKey, mergeOperationsKey, prKey } from "./keys.ts";
import { sessionQuery } from "./session.ts";
import { elsewhere, markElsewhere, onSnapshotChanged } from "./snapshot.ts";
import { fixtureRef as pr, makeSession, resetUi } from "../test/fixtures.tsx";
import { closeTab, onTabClose, useUi } from "../store.ts";

describe("review reads lifecycle", () => {
  let offTabClose: (() => void) | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    queryClient.clear();
    resetReviewDemandForTests();
    offTabClose = onTabClose((closedPr) => closeTabCache(prKey(closedPr)));
    resetUi({ pr, tabs: [pr], scope: "head" });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
  });
  afterEach(() => {
    offTabClose?.();
    offTabClose = undefined;
    vi.restoreAllMocks();
    resetReviewDemandForTests();
    queryClient.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it("singleton SSE last-review does not fetch a hidden PR", async () => {
    const other = { ...pr, locator: "L99", number: 99 };
    queryClient.setQueryData(sessionQuery(other).queryKey, makeSession());
    expect(handleLastReviewChanged(JSON.stringify({ ...other, anchor: "new-anchor" }))).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("tab close clears prefetched scope while controller has no demands", () => {
    markPrefetchedRangeScope(pr, "since:prefetched");
    expect(getPrefetchedRangeScope(pr)).toBe("since:prefetched");
    closeTab(pr);
    expect(getPrefetchedRangeScope(pr)).toBeUndefined();
  });

  it("provider client reconnect recovers merge queries too", () => {
    queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession());
    queryClient.setQueryData(mergeBoxKey(pr), {});
    queryClient.setQueryData(mergeOperationsKey(pr), {});
    handleEventsOpen(true);
    expect(queryClient.getQueryState(mergeBoxKey(pr))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(mergeOperationsKey(pr))?.isInvalidated).toBe(true);
  });

  it("native clear prevents a write begun without cached data from reviving it", async () => {
    const response = Promise.withResolvers<{ body: string }>();
    const write = runDescriptionMutation(queryClient, pr, "saved", () => response.promise);
    void write.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    queryClient.clear();
    response.resolve({ body: "saved" });
    // Its answer is its own outcome; nothing it carried revives the cleared cache.
    await expect(write).resolves.toEqual({ body: "saved" });
    expect(queryClient.getQueryData(sessionQuery(pr).queryKey)).toBeUndefined();
  });

  it("explicit removal detaches a pending refresh observer and fences adoption", async () => {
    const d = sessionQuery(pr);
    queryClient.setQueryData(d.queryKey, makeSession({ snapshotId: "A" }));
    const response = Promise.withResolvers<ReturnType<typeof makeSession>>();
    const refresh = runSessionRefresh(queryClient, pr, () => response.promise);
    void refresh.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const q = queryClient.getQueryCache().find({ queryKey: d.queryKey })!;
    queryClient.removeQueries({ queryKey: d.queryKey, exact: true });
    expect(q.getObserversCount()).toBe(0);
    response.resolve(makeSession({ snapshotId: "B" }));
    await expect(refresh).resolves.toBeUndefined();
    expect(queryClient.getQueryData(d.queryKey)).toBeUndefined();
  });

  it("once the last enabled reader goes, recovery stops despite passive write observer", async () => {
    let calls = 0;
    const d = defineQuery({
      queryKey: ["global", "passive-scheduler"],
      class: "on-demand",
      account: "local",

      retry: false,
      queryFn: async (): Promise<unknown> => {
        calls++;
        throw new ApiError("fail", 500);
      },
    });
    const passive = new QueryObserver(queryClient, { ...d, enabled: false });
    const offPassive = passive.subscribe(() => {});
    const observer = new QueryObserver(queryClient, d);
    const unsub = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    unsub();
    expect(queryClient.getQueryCache().find({ queryKey: d.queryKey })!.getObserversCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(150_000);
    expect(calls).toBe(1);
    offPassive();
  });

  it("refresh ownership is released and does not block adoption", async () => {
    resetUi({ pr });
    const d = sessionQuery(pr);
    queryClient.setQueryData(d.queryKey, makeSession({ snapshotId: "A" }));
    markElsewhere(pr, "A");
    const response = Promise.withResolvers<ReturnType<typeof makeSession>>();
    const refresh = runSessionRefresh(queryClient, pr, () => response.promise);
    await vi.advanceTimersByTimeAsync(0);
    const q = queryClient.getQueryCache().find({ queryKey: d.queryKey })!;
    expect(q.getObserversCount()).toBe(0);
    response.resolve(makeSession({ snapshotId: "B" }));
    await refresh;
    expect(queryClient.getQueryData(d.queryKey)?.snapshotId).toBe("B");
    expect(elsewhere(pr)).toBeNull();
    expect(q.getObserversCount()).toBe(0);
  });

  it("removing a pending refresh releases its held-event gate", async () => {
    const d = sessionQuery(pr);
    queryClient.setQueryData(d.queryKey, makeSession({ snapshotId: "A" }));
    const response = Promise.withResolvers<ReturnType<typeof makeSession>>();
    const refresh = runSessionRefresh(queryClient, pr, () => response.promise);
    void refresh.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    queryClient.removeQueries({ queryKey: d.queryKey, exact: true });
    response.resolve(makeSession({ snapshotId: "B" }));
    await expect(refresh).resolves.toBeUndefined();
    queryClient.setQueryData(d.queryKey, makeSession({ snapshotId: "A" }));
    onSnapshotChanged({ ...pr, snapshotId: "B" });
    expect(elsewhere(pr)).not.toBeNull();
    expect(useUi.getState().snapshotUi[prKey(pr)]?.refresh).toBeUndefined();
  });

  it.each(["success", "remove"] as const)("refresh %s releases its held notices", async (kind) => {
    const sd = sessionQuery(pr);
    queryClient.setQueryData(sd.queryKey, makeSession({ snapshotId: "A" }));
    const response = Promise.withResolvers<ReturnType<typeof makeSession>>();
    const refresh = runSessionRefresh(queryClient, pr, () => response.promise);
    void refresh.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    if (kind === "remove") queryClient.removeQueries({ queryKey: sd.queryKey, exact: true });
    response.resolve(makeSession({ snapshotId: "B" }));
    await refresh.catch(() => {});
    expect(useUi.getState().snapshotUi[prKey(pr)]?.refresh).toBeUndefined();
    if (kind === "success") expect(queryClient.getQueryData(sd.queryKey)?.snapshotId).toBe("B");
  });
});
