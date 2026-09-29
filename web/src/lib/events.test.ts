import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";
import { checkAnnotationsPrefix, movesKey, prKey, sessionKey } from "../queries.ts";
import { resetUi, fixtureRef, makeSession, emptyChurn } from "../test/fixtures.tsx";
import type { SessionWithRanges } from "./scope.ts";
import type { RangeViewPayload } from "@purr/api-types";
import { commentAnchorQuery, ensureRangeView, resetActionLatches } from "../actions.ts";
import {
  handleEventsOpen,
  usePurrEvents,
  COALESCE_WINDOW_MS,
  isCurrentScopeMatch,
  handleMoveIndexUpdated,
  handleCheckAnnotationsUpdated,
  handleSinceBaselineChanged,
  reconcileSinceViews,
} from "./events.ts";

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  listeners: Record<string, EventListener[]> = {};
  readyState: number = 0;
  close = vi.fn(() => {
    this.readyState = 2;
  });

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener): void {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    if (this.listeners[type]) {
      this.listeners[type] = this.listeners[type].filter((l) => l !== listener);
    }
  }

  emit(type: string, data?: unknown): void {
    const event = new MessageEvent(type, {
      data: typeof data === "string" ? data : JSON.stringify(data),
    });
    for (const listener of this.listeners[type] ?? []) {
      listener(event);
    }
  }
}

describe("usePurrEvents EventSource client", () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
    });
    queryClient.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("opens one EventSource on /api/events per session and closes on unmount", () => {
    const { unmount } = renderHook(() => usePurrEvents());

    expect(MockEventSource.instances.length).toBe(1);
    const instance = MockEventSource.instances[0]!;
    expect(instance.url).toBe("/api/events");
    expect(instance.close).not.toHaveBeenCalled();

    unmount();
    expect(instance.close).toHaveBeenCalledTimes(1);
  });

  it("does not re-open EventSource per navigation", () => {
    const { rerender } = renderHook(() => usePurrEvents());
    expect(MockEventSource.instances.length).toBe(1);

    // Simulate navigation: change path
    resetUi({ scope: "head", path: "src/other.ts", booted: true });
    rerender();
    expect(MockEventSource.instances.length).toBe(1);

    // Simulate navigation: change scope
    resetUi({ scope: "since:abc1234", path: "src/other.ts", booted: true });
    rerender();
    expect(MockEventSource.instances.length).toBe(1);
  });

  it("matching event triggers a refetch; non-matching event does not", async () => {
    const session = makeSession({ base: "base-1111", head: "head-2222" });
    queryClient.setQueryData(sessionKey(fixtureRef), session);

    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
    });

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    renderHook(() => usePurrEvents());
    const instance = MockEventSource.instances[0]!;

    // 1. Non-matching owner/repo/number
    instance.emit("move-index-updated", {
      owner: "other-owner",
      repo: fixtureRef.repo,
      number: fixtureRef.number,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 2. Non-matching scope
    instance.emit("move-index-updated", {
      owner: fixtureRef.owner,
      repo: fixtureRef.repo,
      number: fixtureRef.number,
      scope: "different-scope",
      base: "base-1111",
      head: "head-2222",
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 3. Matching event
    instance.emit("move-index-updated", {
      owner: fixtureRef.owner,
      repo: fixtureRef.repo,
      number: fixtureRef.number,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: movesKey(fixtureRef, "head"),
      });
    });
  });

  it("three checkpoint events in rapid succession produce ONE application, not three", async () => {
    const session = makeSession({ base: "base-1111", head: "head-2222" });
    queryClient.setQueryData(sessionKey(fixtureRef), session);

    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
    });

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    renderHook(() => usePurrEvents());
    const instance = MockEventSource.instances[0]!;

    // Emit 3 checkpoint events in rapid succession (e.g. 5ms apart)
    instance.emit("move-index-updated", {
      owner: fixtureRef.owner,
      repo: fixtureRef.repo,
      number: fixtureRef.number,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });
    instance.emit("move-index-updated", {
      owner: fixtureRef.owner,
      repo: fixtureRef.repo,
      number: fixtureRef.number,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });
    instance.emit("move-index-updated", {
      owner: fixtureRef.owner,
      repo: fixtureRef.repo,
      number: fixtureRef.number,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });

    // Invalidation should have been coalesced: exactly 1 call
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: movesKey(fixtureRef, "head"),
    });
  });

  it("a single event with nothing following still applies promptly", async () => {
    const session = makeSession({ base: "base-1111", head: "head-2222" });
    queryClient.setQueryData(sessionKey(fixtureRef), session);

    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
    });

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    renderHook(() => usePurrEvents());
    const instance = MockEventSource.instances[0]!;

    const startTime = Date.now();
    instance.emit("move-index-updated", {
      owner: fixtureRef.owner,
      repo: fixtureRef.repo,
      number: fixtureRef.number,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
    });

    // Verify it applies promptly (within ~COALESCE_WINDOW_MS + generous test runner buffer)
    const elapsed = Date.now() - startTime;
    expect(elapsed).toBeLessThan(COALESCE_WINDOW_MS + 250);
  });

  it("reconnection (open event) triggers fresh data refetch for currently viewed scope", () => {
    const session = makeSession({ base: "base-1111", head: "head-2222" });
    queryClient.setQueryData(sessionKey(fixtureRef), session);

    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
    });

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    renderHook(() => usePurrEvents());
    const instance = MockEventSource.instances[0]!;

    expect(invalidateSpy).not.toHaveBeenCalled();

    // Fire open (as occurs when EventSource establishes connection or reconnects)
    instance.emit("open");

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: movesKey(fixtureRef, "head"),
    });
  });

  describe("check-annotations-updated handling", () => {
    it("invalidates each event's own PR — a background tab's too — even within one window", async () => {
      // Annotations never go stale on their own: a background tab ignored here
      // would come back showing results from before its checks finished.
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
      renderHook(() => usePurrEvents());
      const instance = MockEventSource.instances[0]!;
      const background = { owner: "other-owner", repo: "other", number: 3 };

      instance.emit("check-annotations-updated", { ...background, commit: "b1" });
      instance.emit("check-annotations-updated", {
        owner: fixtureRef.owner,
        repo: fixtureRef.repo,
        number: fixtureRef.number,
        commit: "head123",
      });

      await waitFor(() => {
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey: checkAnnotationsPrefix(background),
        });
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey: checkAnnotationsPrefix(fixtureRef),
        });
      });
    });

    it("re-asks every annotations read when the stream REopens, not on its first open", () => {
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
      renderHook(() => usePurrEvents());
      const instance = MockEventSource.instances[0]!;
      // First open: nothing was missed, and a re-ask would double every fetch.
      instance.emit("open");
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ["check-annotations"] });
      // A reconnect: events sent while the stream was down are gone.
      instance.emit("open");
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["check-annotations"] });
    });

    it("coalesces multiple rapid check-annotations-updated events into one invalidation", async () => {
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
      renderHook(() => usePurrEvents());
      const instance = MockEventSource.instances[0]!;

      instance.emit("check-annotations-updated", {
        owner: fixtureRef.owner,
        repo: fixtureRef.repo,
        number: fixtureRef.number,
        commit: "head123",
      });
      instance.emit("check-annotations-updated", {
        owner: fixtureRef.owner,
        repo: fixtureRef.repo,
        number: fixtureRef.number,
        commit: "head123",
      });

      await waitFor(() => {
        expect(invalidateSpy).toHaveBeenCalledTimes(1);
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: checkAnnotationsPrefix(fixtureRef),
      });
    });

    it("rejects malformed payloads", () => {
      expect(handleCheckAnnotationsUpdated("invalid json")).toBe(false);
      expect(
        handleCheckAnnotationsUpdated(
          JSON.stringify({ owner: fixtureRef.owner, repo: fixtureRef.repo }),
        ),
      ).toBe(false);
    });
  });
});

describe("handleSinceBaselineChanged", () => {
  it("drops the cached since view and invalidates that PR's queries after the coalescing window", () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    client.setQueryData(sessionKey(fixtureRef), {
      ...makeSession(),
      ranges: { "since:c1oid": { from: "old", to: "h", files: [], churn: emptyChurn } },
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const ok = handleSinceBaselineChanged(
      JSON.stringify({ ...fixtureRef, scope: "since:c1oid", from: "new" }),
      client,
    );
    expect(ok).toBe(true);
    vi.advanceTimersByTime(COALESCE_WINDOW_MS);
    const session = client.getQueryData<SessionWithRanges>(sessionKey(fixtureRef));
    expect(session?.ranges?.["since:c1oid"]).toBeUndefined();
    expect(invalidate).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("rejects a malformed payload", () => {
    expect(handleSinceBaselineChanged("{}", new QueryClient())).toBe(false);
  });

  it("a query for a matching since scope with cached data is reset (not merely invalidated) after a NEW `from`, while a same-PR head-scope query and another PR's query keep their data", () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    const otherPr = { owner: "other-owner", repo: "other-repo", number: 9 };
    const sinceScopedKey = ["diff", prKey(fixtureRef), "since:c1oid", "file.ts", 3, false];
    const headScopedKey = ["diff", prKey(fixtureRef), "head", "file.ts", 3, false];
    const otherPrKey = ["diff", prKey(otherPr), "since:c1oid", "file.ts", 3, false];
    client.setQueryData(sessionKey(fixtureRef), {
      ...makeSession(),
      ranges: { "since:c1oid": { from: "old", to: "h", files: [], churn: emptyChurn } },
    });
    client.setQueryData(sinceScopedKey, { files: [] });
    client.setQueryData(headScopedKey, { files: [] });
    client.setQueryData(otherPrKey, { files: [] });

    const ok = handleSinceBaselineChanged(
      JSON.stringify({ ...fixtureRef, scope: "since:c1oid", from: "new" }),
      client,
    );
    expect(ok).toBe(true);
    vi.advanceTimersByTime(COALESCE_WINDOW_MS);

    expect(client.getQueryState(sessionKey(fixtureRef))?.isInvalidated).toBe(true);
    // A reset (not an invalidation) is what actually discards the old data —
    // `getQueryData` returning undefined is the proof; an invalidated-but-not-reset
    // query would still answer with its stale payload.
    expect(client.getQueryData(sinceScopedKey)).toBeUndefined();
    expect(client.getQueryData(headScopedKey)).toEqual({ files: [] });
    expect(client.getQueryData(otherPrKey)).toEqual({ files: [] });
    vi.useRealTimers();
  });

  it("an event whose `from` already matches the cached range view's `from` resets and invalidates nothing, and the range view stays", () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    const sinceScopedKey = ["diff", prKey(fixtureRef), "since:c1oid", "file.ts", 3, false];
    client.setQueryData(sessionKey(fixtureRef), {
      ...makeSession(),
      ranges: { "since:c1oid": { from: "same-T", to: "h", files: [], churn: emptyChurn } },
    });
    client.setQueryData(sinceScopedKey, { files: [] });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const reset = vi.spyOn(client, "resetQueries");

    const ok = handleSinceBaselineChanged(
      JSON.stringify({ ...fixtureRef, scope: "since:c1oid", from: "same-T" }),
      client,
    );
    expect(ok).toBe(true);
    vi.advanceTimersByTime(COALESCE_WINDOW_MS);

    expect(invalidate).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    expect(client.getQueryData(sinceScopedKey)).toEqual({ files: [] });
    expect(
      client.getQueryData<SessionWithRanges>(sessionKey(fixtureRef))?.ranges?.["since:c1oid"],
    ).toEqual({ from: "same-T", to: "h", files: [], churn: emptyChurn });
    vi.useRealTimers();
  });

  it("coalesces two events for the same PR and scope into one reset round", () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const reset = vi.spyOn(client, "resetQueries");

    handleSinceBaselineChanged(
      JSON.stringify({ ...fixtureRef, scope: "since:c1oid", from: "a" }),
      client,
    );
    handleSinceBaselineChanged(
      JSON.stringify({ ...fixtureRef, scope: "since:c1oid", from: "b" }),
      client,
    );
    vi.advanceTimersByTime(COALESCE_WINDOW_MS);

    // One firing issues one invalidateQueries call (the session key) and one
    // resetQueries call (the scoped predicate): one of each means ONE round ran.
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

// The final review of the since-review replay: a baseline change must fence
// out every response requested against the old baseline, reach every key
// shape and spelling that names the scope, and survive a missed event.
const R = "abcd".repeat(10);
const SINCE = `since:${R}`;
const sinceViewFrom = (from: string): RangeViewPayload => ({
  from,
  to: "head-sha",
  baseline: "replayed",
  files: [],
  churn: emptyChurn,
});
/** Delivers one `since-baseline-changed` for SINCE and runs its coalesced handler. */
const fireSinceChanged = (client: QueryClient): void => {
  vi.useFakeTimers();
  try {
    handleSinceBaselineChanged(
      JSON.stringify({ ...fixtureRef, scope: SINCE, from: "new-T" }),
      client,
    );
    vi.advanceTimersByTime(COALESCE_WINDOW_MS);
  } finally {
    vi.useRealTimers();
  }
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const cachedRanges = () =>
  queryClient.getQueryData<SessionWithRanges>(sessionKey(fixtureRef))?.ranges ?? {};

describe("since-baseline-changed fencing and reach", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: null, booted: true });
    resetActionLatches();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
    resetActionLatches();
  });

  it("a range response requested before the change never lands, and the view is asked again", async () => {
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    const answers: ((body: unknown) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (url: string) =>
          new Promise((resolve) => {
            const respond = (body: unknown) => resolve(new Response(JSON.stringify(body)));
            if (url.includes("/range?")) answers.push(respond);
            else respond(makeSession());
          }),
      ),
    );
    ensureRangeView(fixtureRef, SINCE); // asked against the provisional baseline
    fireSinceChanged(queryClient);
    ensureRangeView(fixtureRef, SINCE); // asks again rather than waiting on the obsolete one
    expect(answers).toHaveLength(2);
    answers[0]!(sinceViewFrom("old-T"));
    await settle();
    expect(cachedRanges()[SINCE]).toBeUndefined();
    answers[1]!(sinceViewFrom("new-T"));
    await vi.waitFor(() => expect(cachedRanges()[SINCE]?.from).toBe("new-T"));
  });

  it("a scope-keyed query in flight across the change is cancelled, not left to land", async () => {
    const client = new QueryClient();
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    const key = ["diff", prKey(fixtureRef), SINCE, "src/widget.ts", 3, false];
    let release!: (value: unknown) => void;
    void client.prefetchQuery({
      queryKey: key,
      queryFn: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    fireSinceChanged(client);
    release({ files: [], stale: "diffed against the old baseline" });
    await settle();
    expect(client.getQueryData(key)).toBeUndefined();
    // Reset (not merely invalidated) puts the query back to its initial,
    // no-data state — the stale response landed, but is nowhere to be seen.
    expect(client.getQueryState(key)?.status).toBe("pending");
  });

  it("reaches an abbreviated since link's keys, which the server resolved to the same R", () => {
    const client = new QueryClient();
    client.setQueryData(sessionKey(fixtureRef), {
      ...makeSession(),
      ranges: { "since:abcdabcd": sinceViewFrom("old-T") },
    });
    const short = ["diff", prKey(fixtureRef), "since:abcdabcd", "src/widget.ts", 3, false];
    const other = ["diff", prKey(fixtureRef), "since:ffffffff", "src/widget.ts", 3, false];
    client.setQueryData(short, { files: [] });
    client.setQueryData(other, { files: [] });
    fireSinceChanged(client);
    expect(client.getQueryData(short)).toBeUndefined();
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    expect(
      client.getQueryData<SessionWithRanges>(sessionKey(fixtureRef))?.ranges?.["since:abcdabcd"],
    ).toBeUndefined();
  });

  it("reaches the composer's anchor under its real key", () => {
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    const { queryKey } = commentAnchorQuery(
      fixtureRef,
      SINCE,
      { path: "src/widget.ts", oldPath: "src/widget.ts", displayPath: "src/widget.ts" },
      { side: "LEFT", line: 3 },
    );
    queryClient.setQueryData(queryKey, { path: "src/widget.ts", side: "LEFT", line: 3 });
    fireSinceChanged(queryClient);
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
  });

  it("a reconnect re-fetches each cached since view of a provisional session and drops only the scope whose baseline actually changed; a fetch that fails leaves its scope untouched, and a non-provisional session is never even asked", async () => {
    const client = new QueryClient();
    const otherRef = { owner: "octo", repo: "other", number: 9 };
    const SAME = "since:aaaaaaaa";
    const CHANGED = "since:bbbbbbbb";
    const FAILS = "since:cccccccc";
    const shallow = {
      ...makeSession({ clone: { managed: true, history: "shallow" } }),
      ranges: {
        [SAME]: sinceViewFrom("same-T"),
        [CHANGED]: sinceViewFrom("old-T"),
        [FAILS]: sinceViewFrom("still-T"),
      },
    };
    const complete = {
      ...makeSession({ repo: "octo/other" }),
      ranges: { [SINCE]: sinceViewFrom("T") },
    };
    client.setQueryData(sessionKey(fixtureRef), shallow);
    client.setQueryData(sessionKey(otherRef), complete);
    const diffSame = ["diff", prKey(fixtureRef), SAME, "src/widget.ts", 3, false];
    const diffChanged = ["diff", prKey(fixtureRef), CHANGED, "src/widget.ts", 3, false];
    const diffFails = ["diff", prKey(fixtureRef), FAILS, "src/widget.ts", 3, false];
    client.setQueryData(diffSame, { files: [] });
    client.setQueryData(diffChanged, { files: [] });
    client.setQueryData(diffFails, { files: [] });

    const fetchMock = vi.fn((url: string) => {
      if (url.includes("since=aaaaaaaa")) {
        return Promise.resolve(new Response(JSON.stringify(sinceViewFrom("same-T"))));
      }
      if (url.includes("since=bbbbbbbb")) {
        return Promise.resolve(new Response(JSON.stringify(sinceViewFrom("new-T"))));
      }
      if (url.includes("since=cccccccc")) {
        return Promise.reject(new Error("offline"));
      }
      return Promise.reject(new Error(`unexpected url: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    handleEventsOpen(client, false); // the first open missed nothing
    expect(fetchMock).not.toHaveBeenCalled();

    handleEventsOpen(client, true);
    await settle();

    // Unchanged: the fresh fetch confirmed the same baseline, so nothing was dropped.
    expect(client.getQueryData<SessionWithRanges>(sessionKey(fixtureRef))?.ranges?.[SAME]).toEqual(
      sinceViewFrom("same-T"),
    );
    expect(client.getQueryData(diffSame)).toEqual({ files: [] });

    // Changed: dropped and asked again, exactly like the event-driven path.
    expect(
      client.getQueryData<SessionWithRanges>(sessionKey(fixtureRef))?.ranges?.[CHANGED],
    ).toBeUndefined();
    expect(client.getQueryData(diffChanged)).toBeUndefined();

    // A rejecting fetch changes nothing; the next reconnect or refresh tries again.
    expect(client.getQueryData<SessionWithRanges>(sessionKey(fixtureRef))?.ranges?.[FAILS]).toEqual(
      sinceViewFrom("still-T"),
    );
    expect(client.getQueryData(diffFails)).toEqual({ files: [] });

    // A session whose baselines are no longer provisional is never re-fetched or dropped.
    expect(client.getQueryData<SessionWithRanges>(sessionKey(otherRef))?.ranges?.[SINCE]).toEqual(
      sinceViewFrom("T"),
    );
    expect(client.getQueryState(sessionKey(otherRef))?.isInvalidated).toBe(false);
    // Exactly the provisional session's three cached since scopes were asked —
    // the non-provisional session's own cached since view was never touched.
    expect(fetchMock).toHaveBeenCalledTimes(3);

    vi.unstubAllGlobals();
  });

  it("a since-baseline-changed event landing mid-fetch does not make the reconcile's own (now-stale-snapshotted) resolution drop the just-adopted view", async () => {
    queryClient.setQueryData(sessionKey(fixtureRef), {
      ...makeSession({ clone: { managed: true, history: "shallow" } }),
      ranges: { [SINCE]: sinceViewFrom("old-T") },
    });
    const diffKey = ["diff", prKey(fixtureRef), SINCE, "src/widget.ts", 3, false];
    queryClient.setQueryData(diffKey, { files: [], marker: "pre-event" });

    const answers: ((body: unknown) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (url: string) =>
          new Promise((resolve) => {
            const respond = (body: unknown) => resolve(new Response(JSON.stringify(body)));
            if (url.includes("/range?")) answers.push(respond);
            else respond(makeSession());
          }),
      ),
    );

    reconcileSinceViews(queryClient); // its own /range fetch starts now, against "old-T"
    expect(answers).toHaveLength(1);

    // The event lands WHILE that fetch is still pending, and is fully applied
    // (correctly: the cached "old-T" view really was stale).
    fireSinceChanged(queryClient);
    expect(cachedRanges()[SINCE]).toBeUndefined();

    // A component's own `ensureRangeView` (not the reconcile's) already
    // re-fetched and adopted the fresh view before the reconcile's fetch lands.
    const midFlightSession = queryClient.getQueryData<SessionWithRanges>(sessionKey(fixtureRef));
    queryClient.setQueryData(sessionKey(fixtureRef), {
      ...midFlightSession,
      ranges: { ...midFlightSession?.ranges, [SINCE]: sinceViewFrom("new-T") },
    });
    queryClient.setQueryData(diffKey, { files: [], marker: "adopted after the event" });

    // The reconcile's OWN fetch — started against the OLD baseline — now
    // lands, reporting the SAME "new-T" the event already applied.
    answers[0]!(sinceViewFrom("new-T"));
    await settle();

    // A stale pre-fetch snapshot ("old-T") would see "new-T" !== "old-T" and
    // wrongly drop the just-adopted data; comparing against the CURRENT cache
    // at resolution time sees they already agree and does nothing.
    expect(cachedRanges()[SINCE]).toEqual(sinceViewFrom("new-T"));
    expect(queryClient.getQueryData(diffKey)).toEqual({
      files: [],
      marker: "adopted after the event",
    });
  });
});

describe("isCurrentScopeMatch", () => {
  it("matches a single-commit scope whose resolved base differs from the symbolic rev", () => {
    // The regression this guards: the server resolves a commit scope's base to the
    // PARENT's oid, while scopeRevs yields the symbolic `<oid>^`. Matching on oids
    // therefore never succeeded for a commit scope, every event was dropped, and the
    // status banner stayed at "Move analysis is still running…" indefinitely.
    const parentOid = "53d8cd8e16c9df5beef135dc0e1b32f0733b2d9c";
    const commitOid = "abcd64b91b355d55863a1a518df40062b46c472f";
    const pr = { owner: "octo", repo: "smoke", number: 42 };
    const base = makeSession();
    const session = {
      ...base,
      pr: { ...base.pr, commits: [{ oid: parentOid }, { oid: commitOid }] },
    };

    const payload = {
      ...pr,
      scope: commitOid,
      base: parentOid,
      head: commitOid,
    };

    expect(isCurrentScopeMatch(payload, pr, commitOid, session)).toBe(true);
    expect(payload.base).not.toBe(`${commitOid}^`);
  });

  it("ignores an event for a different scope of the same pull request", () => {
    const pr = { owner: "octo", repo: "smoke", number: 42 };
    const session = makeSession();
    const payload = { ...pr, scope: "deadbeef", base: "a", head: "b" };
    expect(isCurrentScopeMatch(payload, pr, "head", session)).toBe(false);
  });

  it("treats an empty scope as the whole pull request", () => {
    const pr = { owner: "octo", repo: "smoke", number: 42 };
    const session = makeSession();
    const payload = { ...pr, scope: "head", base: "a", head: "b" };
    expect(isCurrentScopeMatch(payload, pr, "", session)).toBe(true);
  });

  it("event matching still works for head, commit, range and since scopes", () => {
    const pr = { owner: "octo", repo: "smoke", number: 42 };
    const session = makeSession();

    // 1. Head scope
    expect(
      isCurrentScopeMatch(
        { ...pr, scope: "head", base: "base-sha", head: "head-sha" },
        pr,
        "head",
        session,
      ),
    ).toBe(true);

    // 2. Commit scope
    const commitOid = "c".repeat(40);
    expect(
      isCurrentScopeMatch(
        { ...pr, scope: commitOid, base: "p".repeat(40), head: commitOid },
        pr,
        commitOid,
        session,
      ),
    ).toBe(true);

    // 3. Range scope
    const rangeScope = `${"a".repeat(40)}..${"b".repeat(40)}`;
    expect(
      isCurrentScopeMatch(
        { ...pr, scope: rangeScope, base: "a".repeat(40), head: "b".repeat(40) },
        pr,
        rangeScope,
        session,
      ),
    ).toBe(true);

    // 4. Since scope
    const sinceScopeStr = `since:${"s".repeat(40)}`;
    expect(
      isCurrentScopeMatch(
        { ...pr, scope: sinceScopeStr, base: "s".repeat(40), head: "head-sha" },
        pr,
        sinceScopeStr,
        session,
      ),
    ).toBe(true);

    // Non-matching scope
    expect(
      isCurrentScopeMatch({ ...pr, scope: "different", base: "a", head: "b" }, pr, "head", session),
    ).toBe(false);
  });

  it("a malformed event payload is rejected by the schema", () => {
    const pr = { owner: "octo", repo: "purr", number: 7 };
    const session = makeSession();
    queryClient.setQueryData(sessionKey(pr), session);
    resetUi({ scope: "head", path: "src/widget.ts", booted: true });

    // Missing scope field
    expect(
      handleMoveIndexUpdated(
        JSON.stringify({ owner: pr.owner, repo: pr.repo, number: pr.number, base: "b", head: "h" }),
      ),
    ).toBe(false);

    // Missing owner field
    expect(
      handleMoveIndexUpdated(
        JSON.stringify({ repo: pr.repo, number: pr.number, scope: "head", base: "b", head: "h" }),
      ),
    ).toBe(false);

    // Number is not a number
    expect(
      handleMoveIndexUpdated(
        JSON.stringify({
          owner: pr.owner,
          repo: pr.repo,
          number: "7",
          scope: "head",
          base: "b",
          head: "h",
        }),
      ),
    ).toBe(false);

    // Not a JSON object
    expect(handleMoveIndexUpdated("null")).toBe(false);
    expect(handleMoveIndexUpdated('"not an object"')).toBe(false);
    expect(handleMoveIndexUpdated("[]")).toBe(false);
    expect(handleMoveIndexUpdated("invalid json {")).toBe(false);
  });
});
