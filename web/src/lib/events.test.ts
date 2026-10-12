import { windowId } from "./presence.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as actions from "../actions.ts";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import {
  checkAnnotationsPrefix,
  fetchSession,
  marksKey,
  marksQueryOptions,
  movesKey,
  dependencyChangesKey,
  prKey,
  rangeViewKey,
  rangeViewQuery,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { installViewReaction } from "./viewReaction.ts";
import {
  fixtureRef,
  makeCommit,
  makeLastReview,
  makeMarks,
  makeRangeView,
  makeSearchResponse,
  makeSession,
  resetUi,
  seedRangeView,
  seedSession,
} from "../test/fixtures.tsx";
import type { RangeViewPayload, SessionPayload } from "@purr/api-types";
import {
  usePurrEvents,
  COALESCE_WINDOW_MS,
  isCurrentScopeMatch,
  handleMoveIndexUpdated,
  handleCheckAnnotationsUpdated,
  handleLastReviewChanged,
  handleReviewChanged,
  handleReviewPublished,
  handleReviewRecordsUpdated,
  handleScopeBaselineChanged,
  handleWhitespaceModeChanged,
  handleEventsHello,
  handleEventsOpen,
  resetBootIdForTests,
  rereadCachedSessions,
} from "./events.ts";
import { resetReviewOwners, seeEpoch } from "./reviewOwners.ts";
import { need, resetReviewReads } from "./reviewReads.ts";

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
    expect(instance.url).toBe(`/api/events?window=${windowId}`);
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

  describe("review-records-updated handling", () => {
    it("refreshes each event's own PR once per window, a background tab's too", async () => {
      const updated = vi.spyOn(actions, "reviewRecordsUpdated").mockResolvedValue(undefined);
      renderHook(() => usePurrEvents());
      const instance = MockEventSource.instances[0]!;
      const background = { owner: "other-owner", repo: "other", number: 3 };
      const own = { owner: fixtureRef.owner, repo: fixtureRef.repo, number: fixtureRef.number };

      instance.emit("review-records-updated", own);
      instance.emit("review-records-updated", background);
      instance.emit("review-records-updated", own);

      await waitFor(() => expect(updated).toHaveBeenCalledTimes(2));
      expect(updated).toHaveBeenCalledWith(own);
      expect(updated).toHaveBeenCalledWith(background);
    });

    it("rechecks the PR on screen when the stream REopens, not on its first open", () => {
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
      const recheck = vi.spyOn(actions, "recheckReviewRecords").mockResolvedValue(undefined);
      renderHook(() => usePurrEvents());
      const instance = MockEventSource.instances[0]!;
      instance.emit("open");
      expect(recheck).not.toHaveBeenCalled();
      instance.emit("open");
      expect(recheck).toHaveBeenCalledTimes(1);
      expect(recheck).toHaveBeenCalledWith(fixtureRef);
    });

    it("on reconnect, every open tab rechecks: the one on screen first, then the rest one at a time", async () => {
      const background = { owner: "other-owner", repo: "other", number: 3 };
      useUi.setState({ tabs: [background, fixtureRef] });
      let finish!: () => void;
      const recheck = vi.spyOn(actions, "recheckReviewRecords").mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      renderHook(() => usePurrEvents());
      const instance = MockEventSource.instances[0]!;
      instance.emit("open");
      instance.emit("open");
      // The one on screen first; the background tab waits for it to finish.
      expect(recheck.mock.calls).toEqual([[fixtureRef]]);
      finish();
      await waitFor(() => expect(recheck.mock.calls).toEqual([[fixtureRef], [background]]));
      finish();
    });

    it("rejects malformed payloads", () => {
      const updated = vi.spyOn(actions, "reviewRecordsUpdated").mockResolvedValue(undefined);
      expect(handleReviewRecordsUpdated("invalid json")).toBe(false);
      expect(
        handleReviewRecordsUpdated(JSON.stringify({ owner: fixtureRef.owner, repo: "purr" })),
      ).toBe(false);
      expect(updated).not.toHaveBeenCalled();
    });

    it("a burst still pending when the stream closes is dropped", async () => {
      const updated = vi.spyOn(actions, "reviewRecordsUpdated").mockResolvedValue(undefined);
      const { unmount } = renderHook(() => usePurrEvents());
      const instance = MockEventSource.instances[0]!;
      instance.emit("review-records-updated", {
        owner: fixtureRef.owner,
        repo: fixtureRef.repo,
        number: fixtureRef.number,
      });
      unmount();
      await new Promise((resolve) => setTimeout(resolve, COALESCE_WINDOW_MS * 2));
      expect(updated).not.toHaveBeenCalled();
    });
  });

  describe("whitespace-mode handling", () => {
    it("adopts the server mode and refetches the cached session once", async () => {
      const client = newClient();
      seedSession(client, fixtureRef, makeSession({ mode: "shown" }));
      useUi.setState({ hideWhitespace: false });
      const { calls } = stubFetch({ "/session": makeSession({ mode: "hidden" }) });

      expect(handleWhitespaceModeChanged(JSON.stringify({ mode: "hidden" }), client)).toBe(true);

      expect(useUi.getState().hideWhitespace).toBe(true);
      await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    });

    it("rejects invalid json or payload without mode", () => {
      const client = newClient();
      expect(handleWhitespaceModeChanged("not json", client)).toBe(false);
      expect(handleWhitespaceModeChanged(JSON.stringify({ mode: "invalid" }), client)).toBe(false);
    });

    it("receives whitespace-mode from EventSource stream", async () => {
      seedSession(queryClient, fixtureRef, makeSession({ mode: "shown" }));
      useUi.setState({ hideWhitespace: false });
      const { calls } = stubFetch({ "/session": makeSession({ mode: "hidden" }) });

      renderHook(() => usePurrEvents());
      const instance = MockEventSource.instances[0]!;
      instance.emit("whitespace-mode", { mode: "hidden" });

      expect(useUi.getState().hideWhitespace).toBe(true);
      await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    });
  });
});

const MERGE = "a".repeat(40);
const RANGE = `${"c".repeat(40)}..${"d".repeat(40)}`;
const R = "abcd".repeat(10);
const SINCE = `since:${R}`;
const ABBREVIATED = "since:abcdabcd";

const newClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });

/** Routes fetch by URL substring; a function answers per call (for gated responses). */
const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const stubFetch = (routes: Record<string, unknown>): { calls: string[] } => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = urlOf(input);
      calls.push(url);
      for (const [pattern, answer] of Object.entries(routes)) {
        if (!url.includes(pattern)) continue;
        if (isAnswerFn(answer)) return answer(url);
        return new Response(JSON.stringify(answer));
      }
      return new Response("{}", { status: 404 });
    }),
  );
  return { calls };
};

/** A gate a test opens by hand. */
const deferred = (): { promise: Promise<void>; release: () => void } => {
  let open: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, release: () => open?.() };
};

/** A route answered per call, e.g. held behind a gate. */
const isAnswerFn = (value: unknown): value is (url: string) => Promise<Response> =>
  typeof value === "function";

const eventFor = (scope: string, resolution: string): string =>
  JSON.stringify({ ...fixtureRef, scope, from: "logged-left", resolution });

/** Delivers events and runs their coalesced handler, then lets fetches settle. */
const deliver = async (client: QueryClient, ...events: string[]): Promise<void> => {
  vi.useFakeTimers();
  try {
    for (const event of events) expect(handleScopeBaselineChanged(event, client)).toBe(true);
    await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS);
  } finally {
    vi.useRealTimers();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const rangeCalls = (calls: string[]) => calls.filter((url) => url.includes("/range?"));
const sessionCalls = (calls: string[]) => calls.filter((url) => url.endsWith("/session"));

const lastReviewEvent = (anchor: string | null): string =>
  JSON.stringify({ ...fixtureRef, anchor });

describe("handleLastReviewChanged", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("re-reads the session alone when the last review's anchor moved", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession({ lastReview: makeLastReview({ anchor: "old" }) }));
    const { calls } = stubFetch({
      "/session": makeSession({ lastReview: makeLastReview({ anchor: "new" }) }),
    });
    expect(handleLastReviewChanged(lastReviewEvent("new"), client)).toBe(true);
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    await waitFor(() =>
      expect(client.getQueryData<SessionPayload>(sessionKey(fixtureRef))?.lastReview?.anchor).toBe(
        "new",
      ),
    );
    expect(calls.some((url) => url.includes("/range?"))).toBe(false);
  });

  it("asks nothing when the session already has that anchor", async () => {
    const client = newClient();
    seedSession(
      client,
      fixtureRef,
      makeSession({ lastReview: makeLastReview({ anchor: "same" }) }),
    );
    const { calls } = stubFetch({});
    expect(handleLastReviewChanged(lastReviewEvent("same"), client)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);
  });

  it("re-reads when the event lands while the session's first load is still in flight", async () => {
    const client = newClient();
    const answers: ((anchor: string) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            answers.push((anchor) =>
              resolve(
                new Response(
                  JSON.stringify(makeSession({ lastReview: makeLastReview({ anchor }) })),
                ),
              ),
            );
          }),
      ),
    );
    const first = client
      .fetchQuery({
        queryKey: sessionKey(fixtureRef),
        queryFn: () => fetchSession(fixtureRef, client, { views: false }),
      })
      .catch(() => null);
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(handleLastReviewChanged(lastReviewEvent("new"), client)).toBe(true);
    await waitFor(() => expect(answers).toHaveLength(2));
    answers[0]?.("old");
    answers[1]?.("new");
    await first;
    await waitFor(() =>
      expect(client.getQueryData<SessionPayload>(sessionKey(fixtureRef))?.lastReview?.anchor).toBe(
        "new",
      ),
    );
  });

  it("ignores a PR the client never asked for", async () => {
    const client = newClient();
    const { calls } = stubFetch({});
    expect(handleLastReviewChanged(lastReviewEvent("new"), client)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);
  });

  it("rejects a malformed payload", () => {
    expect(handleLastReviewChanged("{}", newClient())).toBe(false);
  });
});

describe("handleReviewChanged", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("invalidates the review query for an open PR tab", () => {
    const client = newClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    useUi.setState({ tabs: [fixtureRef], pr: fixtureRef });

    const event = JSON.stringify({
      owner: fixtureRef.owner,
      repo: fixtureRef.repo,
      number: fixtureRef.number,
    });
    expect(handleReviewChanged(event, client)).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: reviewKey(fixtureRef) });
  });

  it("invalidates the review query for a background open tab", () => {
    const client = newClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const background = { owner: "other-owner", repo: "other", number: 3 };
    useUi.setState({ tabs: [fixtureRef, background], pr: fixtureRef });

    const event = JSON.stringify({
      owner: background.owner,
      repo: background.repo,
      number: background.number,
    });
    expect(handleReviewChanged(event, client)).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: reviewKey(background) });
  });

  it("ignores a PR that does not have an open tab", () => {
    const client = newClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    useUi.setState({ tabs: [fixtureRef], pr: fixtureRef });

    const otherPr = { owner: "other-owner", repo: "other", number: 99 };
    const event = JSON.stringify(otherPr);
    expect(handleReviewChanged(event, client)).toBe(true);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it("rejects a malformed payload", () => {
    const client = newClient();
    expect(handleReviewChanged("invalid json", client)).toBe(false);
    expect(handleReviewChanged("{}", client)).toBe(false);
  });

  it("on reconnect, review queries for every open tab are invalidated", () => {
    const client = newClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const background = { owner: "other-owner", repo: "other", number: 3 };
    useUi.setState({ tabs: [fixtureRef, background], pr: fixtureRef });

    // FIRST open (reconnect = false) does not invalidate review queries
    handleEventsOpen(client, false);
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: reviewKey(fixtureRef) });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: reviewKey(background) });

    // RECONNECT (reconnect = true) invalidates review queries for every open tab
    handleEventsOpen(client, true);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: reviewKey(fixtureRef) });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: reviewKey(background) });
  });
});

describe("handleScopeBaselineChanged", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("an event whose token the cached view already has is a no-op", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession());
    seedRangeView(client, fixtureRef, RANGE, makeRangeView({ resolution: "r1" }));
    const { calls } = stubFetch({});
    await deliver(client, eventFor(RANGE, "r1"));
    expect(calls).toEqual([]);
  });

  it("asks a stale view again in place, and the reaction refreshes its diffs", async () => {
    const client = newClient();
    installViewReaction(client);
    seedSession(client, fixtureRef, makeSession());
    const old = makeRangeView({ resolution: "r1", left: "old" });
    seedRangeView(client, fixtureRef, RANGE, old);
    const diffKey = ["diff", prKey(fixtureRef), RANGE, "src/widget.ts", 3, false];
    client.setQueryData(diffKey, { files: [] });
    const { promise: gate, release } = deferred();
    stubFetch({
      "/range?": async () => {
        await gate;
        return new Response(JSON.stringify(makeRangeView({ resolution: "r2", left: "new" })));
      },
    });
    await deliver(client, eventFor(RANGE, "r2"));
    // Mid-fetch: the old view is still on screen.
    expect(client.getQueryData(rangeViewKey(fixtureRef, RANGE))).toBe(old);
    release();
    await waitFor(() =>
      expect(
        client.getQueryData<RangeViewPayload>(rangeViewKey(fixtureRef, RANGE))?.resolution,
      ).toBe("r2"),
    );
    expect(client.getQueryState(diffKey)?.isInvalidated).toBe(true);
    expect(client.getQueryData(diffKey)).toBeDefined();
  });

  it("a merge commit's event refetches the session unless its commit view already has the token", async () => {
    const client = newClient();
    seedSession(
      client,
      fixtureRef,
      makeSession({ commits: [makeCommit({ oid: MERGE, resolution: "m1" })] }),
    );
    const { calls } = stubFetch({ "/session": makeSession() });
    await deliver(client, eventFor(MERGE, "m1"));
    expect(sessionCalls(calls)).toEqual([]);
    await deliver(client, eventFor(MERGE, "m2"));
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
  });

  it("reaches an abbreviated since link the server resolved to the same R", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession());
    seedRangeView(
      client,
      fixtureRef,
      ABBREVIATED,
      makeRangeView({ reviewed: R, resolution: "old" }),
    );
    const { calls } = stubFetch({ "/range?": makeRangeView({ reviewed: R, resolution: "new" }) });
    await deliver(client, eventFor(SINCE, "new"));
    await waitFor(() => expect(rangeCalls(calls)).toHaveLength(1));
    expect(rangeCalls(calls)[0]).toContain("since=abcdabcd");
  });

  it("never matches a since link by prefix alone: only the server's resolved R counts", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession());
    const elsewhere = `${"abcd".repeat(9)}ffff`;
    seedRangeView(
      client,
      fixtureRef,
      ABBREVIATED,
      makeRangeView({ reviewed: elsewhere, resolution: "old" }),
    );
    const { calls } = stubFetch({});
    await deliver(client, eventFor(SINCE, "new"));
    expect(rangeCalls(calls)).toEqual([]);
  });

  it("asks again for a since view still in flight: it has no reviewed commit to match on yet", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession());
    let answered = 0;
    const gates: (() => void)[] = [];
    stubFetch({
      "/range?": () =>
        new Promise<Response>((resolve) => {
          const n = ++answered;
          gates.push(() =>
            resolve(new Response(JSON.stringify(makeRangeView({ resolution: `answer-${n}` })))),
          );
        }),
    });
    const first = client.fetchQuery(rangeViewQuery(fixtureRef, ABBREVIATED)).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await deliver(client, eventFor(SINCE, "new"));
    expect(answered).toBe(2);
    // The response asked for before the change lands late, and is not kept.
    gates[0]!();
    gates[1]!();
    await first;
    await waitFor(() =>
      expect(
        client.getQueryData<RangeViewPayload>(rangeViewKey(fixtureRef, ABBREVIATED))?.resolution,
      ).toBe("answer-2"),
    );
  });

  it("a since event for the viewer's last review refetches the session", async () => {
    const client = newClient();
    seedSession(
      client,
      fixtureRef,
      makeSession({ lastReview: makeLastReview({ reviewedOid: R }) }),
    );
    const { calls } = stubFetch({ "/session": makeSession() });
    await deliver(client, eventFor(SINCE, "new"));
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
  });

  it("a since event for the viewer's last review asks for its view once", async () => {
    const client = newClient();
    seedSession(
      client,
      fixtureRef,
      makeSession({ lastReview: makeLastReview({ reviewedOid: R }) }),
    );
    seedRangeView(client, fixtureRef, SINCE, makeRangeView({ reviewed: R, resolution: "old" }));
    const { calls } = stubFetch({
      "/session": makeSession({ lastReview: makeLastReview({ reviewedOid: R }) }),
      "/range?": makeRangeView({ reviewed: R, resolution: "new" }),
    });
    await deliver(client, eventFor(SINCE, "new"));
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rangeCalls(calls)).toHaveLength(1);
  });

  it("coalesces two events for the same scope into one round", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession());
    seedRangeView(client, fixtureRef, RANGE, makeRangeView({ resolution: "r1" }));
    const { calls } = stubFetch({ "/range?": makeRangeView({ resolution: "r3" }) });
    await deliver(client, eventFor(RANGE, "r2"), eventFor(RANGE, "r3"));
    await waitFor(() => expect(rangeCalls(calls)).toHaveLength(1));
  });

  it("for a since: scope that has no range query in cache invalidates search after COALESCE_WINDOW_MS", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession());
    const searchKey = ["search", prKey(fixtureRef), "term", "diff", null, "head", null, false];
    client.setQueryData(searchKey, makeSearchResponse([]));
    expect(client.getQueryState(searchKey)?.isInvalidated).toBe(false);

    vi.useFakeTimers();
    try {
      expect(handleScopeBaselineChanged(eventFor(SINCE, "new"), client)).toBe(true);
      expect(client.getQueryState(searchKey)?.isInvalidated).toBe(false);
      await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS);
      expect(client.getQueryState(searchKey)?.isInvalidated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a malformed payload", () => {
    expect(handleScopeBaselineChanged("{}", newClient())).toBe(false);
    expect(handleScopeBaselineChanged("not json", newClient())).toBe(false);
  });

  it("after handleScopeBaselineChanged for a since scope, a seeded dependency-changes query for that PR is invalidated", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession());
    seedRangeView(client, fixtureRef, SINCE, makeRangeView({ reviewed: R, resolution: "old" }));
    const pkgKey = dependencyChangesKey(fixtureRef, SINCE);
    client.setQueryData(pkgKey, { scope: SINCE, view: "old", items: [], notes: [] });
    stubFetch({ "/range?": makeRangeView({ reviewed: R, resolution: "new" }) });
    await deliver(client, eventFor(SINCE, "new"));
    await waitFor(() => {
      expect(client.getQueryState(pkgKey)?.isInvalidated).toBe(true);
    });
  });
});

describe("reconnect and restart", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const twoSessions = (client: QueryClient) => {
    const otherRef = { owner: "octo", repo: "other", number: 9 };
    seedSession(client, fixtureRef, makeSession({ clone: { managed: true, history: "shallow" } }));
    seedRangeView(client, fixtureRef, SINCE, makeRangeView({ resolution: "p" }));
    seedSession(client, otherRef, makeSession({ repo: "octo/other" }));
    seedRangeView(client, otherRef, SINCE, makeRangeView({ resolution: "s" }));
    return otherRef;
  };

  it("a restart asks the settled sessions' views again, and leaves the provisional ones to the reconnect", async () => {
    const client = newClient();
    twoSessions(client);
    const { calls } = stubFetch({
      "/session": makeSession(),
      "/range?": makeRangeView({ resolution: "s" }),
    });
    rereadCachedSessions(client, { kind: "restart" });
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    expect(sessionCalls(calls)[0]).toContain("/pr/octo/other/9/");
    await waitFor(() => expect(rangeCalls(calls)).toHaveLength(1));
    expect(rangeCalls(calls)[0]).toContain("/pr/octo/other/");
  });

  it("a reconnect re-reads the settled sessions alone too: a last-review event may have been missed", async () => {
    const client = newClient();
    twoSessions(client);
    const { calls } = stubFetch({
      "/session": makeSession(),
      "/range?": makeRangeView({ resolution: "p" }),
    });
    handleEventsOpen(client, true);
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(2));
    expect(sessionCalls(calls).some((url) => url.includes("/pr/octo/other/9/"))).toBe(true);
    // Only the provisional session's views are asked again.
    await waitFor(() => expect(rangeCalls(calls)).toHaveLength(1));
    expect(rangeCalls(calls)[0]).toContain(`/pr/${fixtureRef.owner}/${fixtureRef.repo}/`);
  });

  it("a reconnect re-reads a session whose first load is still in flight", async () => {
    const client = newClient();
    const answers: ((anchor: string) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            answers.push((anchor) =>
              resolve(
                new Response(
                  JSON.stringify(makeSession({ lastReview: makeLastReview({ anchor }) })),
                ),
              ),
            );
          }),
      ),
    );
    const first = client
      .fetchQuery({
        queryKey: sessionKey(fixtureRef),
        queryFn: () => fetchSession(fixtureRef, client, { views: false }),
      })
      .catch(() => null);
    await waitFor(() => expect(answers).toHaveLength(1));
    // The stream was down when the last review moved: the event is gone.
    handleEventsOpen(client, true);
    await waitFor(() => expect(answers).toHaveLength(2));
    answers[0]?.("old");
    answers[1]?.("new");
    await first;
    await waitFor(() =>
      expect(client.getQueryData<SessionPayload>(sessionKey(fixtureRef))?.lastReview?.anchor).toBe(
        "new",
      ),
    );
  });

  it("the stream's first open re-reads nothing", async () => {
    const client = newClient();
    twoSessions(client);
    const { calls } = stubFetch({ "/session": makeSession() });
    handleEventsOpen(client, false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sessionCalls(calls)).toEqual([]);
  });

  it("a new boot id asks the settled sessions again too; the same one asks nothing", async () => {
    const client = newClient();
    twoSessions(client);
    const { calls } = stubFetch({
      "/session": makeSession(),
      "/range?": makeRangeView({ resolution: "s" }),
    });
    resetBootIdForTests();
    handleEventsHello(JSON.stringify({ bootId: "boot-1" }), client);
    handleEventsHello(JSON.stringify({ bootId: "boot-1" }), client);
    expect(calls).toEqual([]);
    handleEventsHello(JSON.stringify({ bootId: "boot-2" }), client);
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    expect(sessionCalls(calls)[0]).toContain("/pr/octo/other/9/");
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

  describe("review-published and reconnect", () => {
    beforeEach(() => {
      queryClient.clear();
    });

    it("a review-published from another window raises the shown session's need so it is read within about a second, with no read before the event", async () => {
      vi.useFakeTimers();
      try {
        resetReviewReads();
        resetReviewOwners();
        const pr = { owner: "octo", repo: "purr", number: 7 };
        resetUi({ pr, scope: "head" });
        seedSession(queryClient, pr, makeSession({ stamp: { epoch: 1, revision: 1 } }));
        seeEpoch(pr, 1);

        let sessionReads = 0;
        vi.stubGlobal(
          "fetch",
          vi.fn((url: string) => {
            if (url.includes("/session")) {
              sessionReads++;
              return Promise.resolve({
                ok: true,
                json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 2 } })),
              });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
          }),
        );

        // Advance time before the event: no reads occur.
        await vi.advanceTimersByTimeAsync(3000);
        expect(sessionReads).toBe(0);

        // Event from another window arrives.
        handleReviewPublished(
          JSON.stringify({
            owner: pr.owner,
            repo: pr.repo,
            number: pr.number,
            stamp: { epoch: 1, revision: 2 },
          }),
        );

        // Paced: queue idle delay 500ms, read happens within about a second.
        await vi.advanceTimersByTimeAsync(400);
        expect(sessionReads).toBe(0);
        await vi.advanceTimersByTimeAsync(700);
        expect(sessionReads).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a lower-epoch event is ignored", async () => {
      vi.useFakeTimers();
      try {
        resetReviewReads();
        resetReviewOwners();
        const pr = { owner: "octo", repo: "purr", number: 7 };
        resetUi({ pr, scope: "head" });
        seedSession(queryClient, pr, makeSession({ stamp: { epoch: 2, revision: 5 } }));
        seeEpoch(pr, 2);

        let sessionReads = 0;
        vi.stubGlobal(
          "fetch",
          vi.fn((url: string) => {
            if (url.includes("/session")) {
              sessionReads++;
              return Promise.resolve({
                ok: true,
                json: () => Promise.resolve(makeSession({ stamp: { epoch: 2, revision: 6 } })),
              });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
          }),
        );

        // Lower-epoch event from another window arrives.
        handleReviewPublished(
          JSON.stringify({
            owner: pr.owner,
            repo: pr.repo,
            number: pr.number,
            stamp: { epoch: 1, revision: 10 },
          }),
        );

        // Advance time: no read occurs because event was ignored.
        await vi.advanceTimersByTimeAsync(5000);
        expect(sessionReads).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a reconnect reads every shown entry once", async () => {
      vi.useFakeTimers();
      try {
        resetReviewReads();
        resetReviewOwners();
        const prA = { owner: "octo", repo: "purr", number: 7 };
        const prB = { owner: "octo", repo: "other", number: 9 };
        // User is viewing prA on scope "head"
        resetUi({ pr: prA, scope: "head", tabs: [prA, prB] });
        seedSession(queryClient, prA, makeSession({ stamp: { epoch: 1, revision: 1 } }));
        seedRangeView(
          queryClient,
          prA,
          "c1..c2",
          makeRangeView({ stamp: { epoch: 1, revision: 1 } }),
        );
        seedSession(queryClient, prB, makeSession({ stamp: { epoch: 1, revision: 1 } }));

        let prASessionReads = 0;
        let prARangeReads = 0;
        let prBSessionReads = 0;

        vi.stubGlobal(
          "fetch",
          vi.fn((url: string) => {
            if (url.includes("/pr/octo/purr/7/session")) {
              prASessionReads++;
              return Promise.resolve({
                ok: true,
                json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 2 } })),
              });
            }
            if (url.includes("/range?")) {
              prARangeReads++;
              return Promise.resolve({
                ok: true,
                json: () => Promise.resolve(makeRangeView({ stamp: { epoch: 1, revision: 2 } })),
              });
            }
            if (url.includes("/pr/octo/other/9/session")) {
              prBSessionReads++;
              return Promise.resolve({
                ok: true,
                json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 2 } })),
              });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
          }),
        );

        // Reconnect occurs (open with reconnect = true).
        handleEventsOpen(queryClient, true);

        // Advance time past the read delay (~1000ms).
        await vi.advanceTimersByTimeAsync(1500);

        // Only the shown entry (prA's session) is read eagerly, and exactly once!
        expect(prASessionReads).toBe(1);
        // Unshown entries (prA's range view, prB's session) are only marked stale.
        expect(prARangeReads).toBe(0);
        expect(prBSessionReads).toBe(0);
        expect(queryClient.getQueryState(rangeViewKey(prA, "c1..c2"))?.isInvalidated).toBe(true);
        expect(queryClient.getQueryState(sessionKey(prB))?.isInvalidated).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("hold the first session GET, handleEventsOpen(queryClient, true), release → a second read follows", async () => {
      vi.useFakeTimers();
      try {
        resetReviewReads();
        resetReviewOwners();
        const pr = { owner: "octo", repo: "purr", number: 7 };
        resetUi({ pr, scope: "head", tabs: [pr] });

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

        vi.stubGlobal(
          "fetch",
          vi.fn((url: string) => {
            if (url.includes("/session")) {
              sessionReads++;
              if (sessionReads === 1) return firstReadPromise;
              return Promise.resolve({
                ok: true,
                json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 2 } })),
              });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
          }),
        );

        need(pr, { kind: "session" }, "fresh");
        await vi.advanceTimersByTimeAsync(550);
        expect(sessionReads).toBe(1);

        handleEventsOpen(queryClient, true);

        releaseFirstRead();
        await vi.advanceTimersByTimeAsync(10);

        await vi.advanceTimersByTimeAsync(1500);
        expect(sessionReads).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a cached marks entry with an enabled observer, for the shown PR, is read again after handleEventsOpen(queryClient, true)", async () => {
      vi.useFakeTimers();
      try {
        resetReviewReads();
        resetReviewOwners();
        const pr = { owner: "octo", repo: "purr", number: 7 };
        resetUi({ pr, scope: "head", tabs: [pr] });
        seedSession(queryClient, pr, makeSession({ stamp: { epoch: 1, revision: 1 } }));
        seeEpoch(pr, 1);
        queryClient.setQueryData(
          marksKey(pr, "head"),
          makeMarks(
            { "src/a.ts": { newLines: [1], oldLines: [] } },
            { stamp: { epoch: 1, revision: 1 } },
          ),
        );
        const observer = new QueryObserver(queryClient, marksQueryOptions(pr, "head"));
        const unsubscribe = observer.subscribe(() => {});

        let marksReads = 0;
        vi.stubGlobal(
          "fetch",
          vi.fn((url: string) => {
            if (url.includes("/marks")) {
              marksReads++;
              return Promise.resolve({
                ok: true,
                json: () =>
                  Promise.resolve(
                    makeMarks(
                      { "src/a.ts": { newLines: [1], oldLines: [] } },
                      { stamp: { epoch: 1, revision: 2 } },
                    ),
                  ),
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

        handleEventsOpen(queryClient, true);

        await vi.advanceTimersByTimeAsync(1500);
        expect(marksReads).toBe(1);

        unsubscribe();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
