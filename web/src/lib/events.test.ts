import { configure as configureTestingLibrary } from "@testing-library/react";
import { useSession } from "../queries/session.ts";
import { windowId } from "./presence.ts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import * as actions from "../actions.ts";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, QueryObserver, useQuery } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import {
  checkAnnotationsPrefix,
  dependencyChangesKey,
  diffKey,
  marksKey,
  marksQueryOptions,
  movesKey,
  rangeViewKey,
  rangeViewQuery,
  reviewKey,
  searchKey,
  sessionKey,
} from "../queries.ts";
import { sessionQuery } from "../queries/session.ts";
import { actingOf, ensureActing, installPrScope } from "../queries/acting.ts";
import { referencesQuery, useTabIdentities } from "../queries/identity.ts";
import { launchQuery } from "../queries/launch.ts";
import { hostsQuery } from "../queries/hosts.ts";
import {
  hostsAnswerAs,
  setAccountRevision,
  launchAnswer,
  loadingHost,
  makeAuth,
  readyHost,
  seedHosts,
} from "../test/hosts.ts";
import { identityAnswer } from "../test/lists.ts";
import {
  aiPlacesKey,
  aiWalkthroughKey,
  artifactContentKey,
  artifactsKey,
  artifactsNewestKey,
  launchKey,
  identityPrefix,
  identityQueryKey,
  statusKey,
  symbolsKey,
  symbolsPrefix,
} from "../queries/keys.ts";
import { elsewhere as elsewhereNotice, nextEpochSnapshot } from "../queries/snapshot.ts";
import { resetRequestedRangeScopesForTests } from "../queries/range.ts";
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
import type { AuthPayload, PrIdentity, RangeViewPayload, SessionPayload } from "@purr/api-types";
import { plainQuery } from "@purr/search-query";
import {
  usePurrEvents,
  COALESCE_WINDOW_MS,
  isCurrentScopeMatch,
  handleMoveIndexUpdated,
  handleCheckAnnotationsUpdated,
  handleLastReviewChanged,
  handleReviewChanged,
  handleStatusChanged,
  handleAuthChanged,
  handlePrActing,
  handleReviewPublished,
  handleReviewRecordsUpdated,
  handleScopeBaselineChanged,
  handleWhitespaceModeChanged,
  handleEventsHello,
  handleEventsOpen,
  handleSnapshotChanged,
  resetBootIdForTests,
  rereadCachedSessions,
} from "./events.ts";
import { resetReviewOwners, seeEpoch } from "./reviewOwners.ts";
import { need, resetReviewDemandForTests } from "./reviewDemand.ts";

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

const isAnnotationsPredicate = (call: unknown[]): boolean => {
  const filters = call[0];
  if (!filters || typeof filters !== "object" || !("predicate" in filters)) return false;
  const pred = (filters as { predicate?: unknown }).predicate;
  if (typeof pred !== "function") return false;
  return pred({ queryKey: ["pr", "owner/repo#1", "annotations"] }) === true;
};

// These event tests exercise the visible view's enabled query observers.
configureTestingLibrary({ asyncUtilTimeout: 3_000 });
vi.setConfig({ testTimeout: 10_000 });
const visibleReaders = new Map<QueryClient, () => void>();
const observeVisible = (client: QueryClient): void => {
  if (visibleReaders.has(client)) return;
  const hook = renderHook(() => useSession(), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children),
  });
  visibleReaders.set(client, hook.unmount);
};
afterEach(() => {
  for (const off of visibleReaders.values()) off();
  visibleReaders.clear();
});

const queryWrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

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
    const { unmount } = renderHook(() => usePurrEvents(), { wrapper: queryWrapper });

    expect(MockEventSource.instances.length).toBe(1);
    const instance = MockEventSource.instances[0]!;
    expect(instance.url).toBe(`/api/events?window=${windowId}`);
    expect(instance.close).not.toHaveBeenCalled();

    unmount();
    expect(instance.close).toHaveBeenCalledTimes(1);
  });

  it("does not re-open EventSource per navigation", () => {
    const { rerender } = renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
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

  it("a status-changed event on the stream marks the open tab's status stale", () => {
    resetUi({ booted: true });
    useUi.setState({ tabs: [fixtureRef], pr: fixtureRef });
    queryClient.setQueryData(statusKey(fixtureRef), {
      changed: false,
      headMoved: false,
      baseMoved: false,
      updatedAt: "2026-01-01T00:00:00Z",
    });
    renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
    MockEventSource.instances[0]!.emit("status-changed", fixtureRef);
    expect(queryClient.getQueryState(statusKey(fixtureRef))?.isInvalidated).toBe(true);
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
    renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
    const instance = MockEventSource.instances[0]!;

    // 1. Non-matching owner/repo/number
    instance.emit("move-index-updated", {
      locator: "L99",
      repoPath: "other-owner/purr",
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 2. Non-matching scope
    instance.emit("move-index-updated", {
      locator: fixtureRef.locator,
      repoPath: fixtureRef.repoPath,
      scope: "different-scope",
      base: "base-1111",
      head: "head-2222",
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 3. Matching event
    instance.emit("move-index-updated", {
      locator: fixtureRef.locator,
      repoPath: fixtureRef.repoPath,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: movesKey(fixtureRef, "unbound", "head"),
        exact: true,
      });
    });

    // 4. Matching hidden-whitespace event invalidates the hidden variant
    invalidateSpy.mockClear();
    instance.emit("move-index-updated", {
      locator: fixtureRef.locator,
      repoPath: fixtureRef.repoPath,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
      mode: "hidden",
    });
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: movesKey(fixtureRef, "unbound", "head", "hidden"),
        exact: true,
      });
    });

    // 5. Concurrent hidden + shown events within the same coalesce window invalidate BOTH (neither clobbers the other)
    invalidateSpy.mockClear();
    instance.emit("move-index-updated", {
      locator: fixtureRef.locator,
      repoPath: fixtureRef.repoPath,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
      mode: "hidden",
    });
    instance.emit("move-index-updated", {
      locator: fixtureRef.locator,
      repoPath: fixtureRef.repoPath,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: movesKey(fixtureRef, "unbound", "head", "hidden"),
        exact: true,
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: movesKey(fixtureRef, "unbound", "head", "shown"),
        exact: true,
      });
    });
  });

  it("moved code that is found has the walkthrough on screen read again, also a first read under way", async () => {
    const session = makeSession({ base: "base-1111", head: "head-2222" });
    queryClient.setQueryData(sessionKey(fixtureRef), session);
    resetUi({ scope: "head", path: "src/widget.ts", booted: true });
    let reads = 0;
    const early = Promise.withResolvers<string>();
    const queryKey = aiWalkthroughKey(fixtureRef, null, "unbound", "head", "shown");
    const { result } = renderHook(
      () => {
        usePurrEvents();
        // oxlint-disable-next-line purr/query-definitions -- stands for the page's own
        return useQuery({
          queryKey,
          queryFn: () => (++reads === 1 ? early.promise : Promise.resolve(`read ${reads}`)),
        });
      },
      { wrapper: queryWrapper },
    );
    const found = (scope: string) =>
      MockEventSource.instances[0]!.emit("move-index-updated", {
        locator: fixtureRef.locator,
        repoPath: fixtureRef.repoPath,
        scope,
        base: "base-1111",
        head: "head-2222",
      });
    found("head");
    await waitFor(() => expect(result.current.data).toBe("read 2"));
    early.resolve("read before the moves were known");
    found("another-scope");
    found("head");
    await waitFor(() => expect(result.current.data).toBe("read 3"));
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
    renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
    const instance = MockEventSource.instances[0]!;

    // Emit 3 checkpoint events in rapid succession (e.g. 5ms apart)
    instance.emit("move-index-updated", {
      locator: fixtureRef.locator,
      repoPath: fixtureRef.repoPath,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });
    instance.emit("move-index-updated", {
      locator: fixtureRef.locator,
      repoPath: fixtureRef.repoPath,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });
    instance.emit("move-index-updated", {
      locator: fixtureRef.locator,
      repoPath: fixtureRef.repoPath,
      scope: "head",
      base: "base-1111",
      head: "head-2222",
    });

    // Invalidation should have been coalesced: exactly 1 call
    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: movesKey(fixtureRef, "unbound", "head"),
      exact: true,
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
    renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
    const instance = MockEventSource.instances[0]!;

    const startTime = Date.now();
    instance.emit("move-index-updated", {
      locator: fixtureRef.locator,
      repoPath: fixtureRef.repoPath,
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
    renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
    const instance = MockEventSource.instances[0]!;

    expect(invalidateSpy).not.toHaveBeenCalled();

    // Fire open (as occurs when EventSource establishes connection or reconnects)
    instance.emit("open");

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: movesKey(fixtureRef, "unbound", "head"),
      exact: true,
    });
  });

  describe("check-annotations-updated handling", () => {
    it("invalidates each event's own PR — a background tab's too — even within one window", async () => {
      // Annotations never go stale on their own: a background tab ignored here
      // would come back showing results from before its checks finished.
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
      renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
      const instance = MockEventSource.instances[0]!;
      const background = {
        locator: "L3",
        repoPath: "other-owner/other",
        repoName: "other",
        repoOwner: "other-owner",
        number: 3,
      };

      instance.emit("check-annotations-updated", { ...background, commit: "b1" });
      instance.emit("check-annotations-updated", {
        locator: fixtureRef.locator,
        repoPath: fixtureRef.repoPath,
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
      renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
      const instance = MockEventSource.instances[0]!;
      // First open: nothing was missed, and a re-ask would double every fetch.
      instance.emit("open");
      expect(invalidateSpy.mock.calls.some(isAnnotationsPredicate)).toBe(false);
      // A reconnect: events sent while the stream was down are gone.
      instance.emit("open");
      expect(invalidateSpy.mock.calls.some(isAnnotationsPredicate)).toBe(true);
    });

    it("coalesces multiple rapid check-annotations-updated events into one invalidation", async () => {
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
      renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
      const instance = MockEventSource.instances[0]!;

      instance.emit("check-annotations-updated", {
        locator: fixtureRef.locator,
        repoPath: fixtureRef.repoPath,
        commit: "head123",
      });
      instance.emit("check-annotations-updated", {
        locator: fixtureRef.locator,
        repoPath: fixtureRef.repoPath,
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
          JSON.stringify({ repoPath: fixtureRef.repoPath, commit: 42 }),
        ),
      ).toBe(false);
    });
  });

  describe("review-records-updated handling", () => {
    it("refreshes each event's own PR once per window, a background tab's too", async () => {
      const updated = vi.spyOn(actions, "reviewRecordsUpdated").mockResolvedValue(undefined);
      renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
      const instance = MockEventSource.instances[0]!;
      const background = {
        locator: "L3",
        repoPath: "other-owner/other",
        repoName: "other",
        repoOwner: "other-owner",
        number: 3,
      };
      const own = { locator: fixtureRef.locator };

      instance.emit("review-records-updated", own);
      instance.emit("review-records-updated", background);
      instance.emit("review-records-updated", own);

      await waitFor(() => expect(updated).toHaveBeenCalledTimes(2));
      expect(updated).toHaveBeenCalledWith(own);
      expect(updated).toHaveBeenCalledWith({ locator: background.locator });
    });

    it("rechecks the PR on screen when the stream REopens, not on its first open", () => {
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
      const recheck = vi.spyOn(actions, "recheckReviewRecords").mockResolvedValue(undefined);
      renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
      const instance = MockEventSource.instances[0]!;
      instance.emit("open");
      expect(recheck).not.toHaveBeenCalled();
      instance.emit("open");
      expect(recheck).toHaveBeenCalledTimes(1);
      expect(recheck).toHaveBeenCalledWith(fixtureRef);
    });

    it("on reconnect, every open tab rechecks: the one on screen first, then the rest one at a time", async () => {
      const background = {
        locator: "L3",
        repoPath: "other-owner/other",
        repoName: "other",
        repoOwner: "other-owner",
        number: 3,
      };
      seedSession(queryClient, fixtureRef, makeSession());
      seedSession(queryClient, background, makeSession());
      useUi.setState({ tabs: [background, fixtureRef] });
      let finish!: () => void;
      const recheck = vi.spyOn(actions, "recheckReviewRecords").mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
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
        handleReviewRecordsUpdated(JSON.stringify({ repoPath: fixtureRef.repoPath, number: 7 })),
      ).toBe(false);
      expect(updated).not.toHaveBeenCalled();
    });

    it("a burst still pending when the stream closes is dropped", async () => {
      const updated = vi.spyOn(actions, "reviewRecordsUpdated").mockResolvedValue(undefined);
      const { unmount } = renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
      const instance = MockEventSource.instances[0]!;
      instance.emit("review-records-updated", {
        locator: fixtureRef.locator,
        repoPath: fixtureRef.repoPath,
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

      observeVisible(client);
      expect(handleWhitespaceModeChanged(JSON.stringify({ mode: "hidden" }))).toBe(true);

      expect(useUi.getState().hideWhitespace).toBe(true);
      await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    });

    it("rejects invalid json or payload without mode", () => {
      expect(handleWhitespaceModeChanged("not json")).toBe(false);
      expect(handleWhitespaceModeChanged(JSON.stringify({ mode: "invalid" }))).toBe(false);
    });

    it("receives whitespace-mode from EventSource stream", async () => {
      seedSession(queryClient, fixtureRef, makeSession({ mode: "shown" }));
      useUi.setState({ hideWhitespace: false });
      const { calls } = stubFetch({ "/session": makeSession({ mode: "hidden" }) });

      observeVisible(queryClient);
      renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
      const instance = MockEventSource.instances[0]!;
      instance.emit("whitespace-mode", { mode: "hidden" });

      expect(useUi.getState().hideWhitespace).toBe(true);
      await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    });

    it("receives snapshot-changed from EventSource stream and marks elsewhere", () => {
      expect(handleSnapshotChanged("not json")).toBe(false);
      expect(handleSnapshotChanged(JSON.stringify({ owner: "a", repo: "b" }))).toBe(false);

      const session = makeSession({ snapshotId: "A" });
      queryClient.setQueryData(sessionKey(fixtureRef), session);
      nextEpochSnapshot();

      renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
      const instance = MockEventSource.instances[0]!;
      act(() => {
        instance.emit("snapshot-changed", {
          locator: fixtureRef.locator,
          repoPath: fixtureRef.repoPath,
          snapshotId: "B",
        });
      });

      expect(elsewhereNotice(fixtureRef)?.pinned).toBe("A");
    });

    it("invalidates cached symbols queries on move-index-updated and whitespace-mode", async () => {
      const session = makeSession({ base: "base-1111", head: "head-2222", mode: "shown" });
      queryClient.setQueryData(sessionKey(fixtureRef), session);
      queryClient.setQueryData(
        symbolsKey(fixtureRef, "unbound", "head", "src/widget.ts", "shown"),
        {
          oldOutline: null,
          newOutline: null,
          changed: [],
          formattingOnlyRuns: [],
        },
      );

      resetUi({
        scope: "head",
        path: "src/widget.ts",
        booted: true,
      });

      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
      renderHook(() => usePurrEvents(), { wrapper: queryWrapper });
      const instance = MockEventSource.instances[0]!;

      instance.emit("move-index-updated", {
        locator: fixtureRef.locator,
        repoPath: fixtureRef.repoPath,
        scope: "head",
        base: "base-1111",
        head: "head-2222",
      });

      await waitFor(() => {
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey: symbolsPrefix(fixtureRef, "unbound", "head"),
        });
      });

      invalidateSpy.mockClear();
      stubFetch({ "/session": makeSession({ mode: "hidden" }) });
      instance.emit("whitespace-mode", { mode: "hidden" });

      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: symbolsPrefix(fixtureRef),
      });
    });
  });
});

const MERGE = "a".repeat(40);
const RANGE = `${"c".repeat(40)}..${"d".repeat(40)}`;
const R = "abcd".repeat(10);
const SINCE = `since:${R}`;
const ABBREVIATED = "since:abcdabcd";

const newClient = () => {
  queryClient.clear();
  return queryClient;
};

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

/** What AI was told of a range the page has not loaded. */
const aiPlacesOf = (pr: { locator: string }): readonly unknown[] =>
  aiPlacesKey(pr, "unbound", "snap-1", "", { places: [], how: "nearest", scope: SINCE });

/** Delivers events and runs their coalesced handler, then lets fetches settle. */
const deliver = async (_client: QueryClient, ...events: string[]): Promise<void> => {
  vi.useFakeTimers();
  try {
    for (const event of events) expect(handleScopeBaselineChanged(event)).toBe(true);
    await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS + 1200);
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
  beforeEach(() => {
    resetUi({ pr: fixtureRef, scope: "head", path: "src/widget.ts", booted: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("re-reads the session alone when the last review's anchor moved", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession({ lastReview: makeLastReview({ anchor: "old" }) }));
    const { calls } = stubFetch({
      "/session": makeSession({ lastReview: makeLastReview({ anchor: "new" }) }),
    });
    observeVisible(client);
    expect(handleLastReviewChanged(lastReviewEvent("new"))).toBe(true);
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
    expect(handleLastReviewChanged(lastReviewEvent("same"))).toBe(true);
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
    observeVisible(client);
    const first = client
      .fetchQuery({
        ...sessionQuery(fixtureRef),
        staleTime: 0,
      })
      .catch(() => null);
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(handleLastReviewChanged(lastReviewEvent("new"))).toBe(true);
    answers[0]?.("old");
    await waitFor(() => expect(answers).toHaveLength(2));
    answers[1]?.("new");
    await first;
    await waitFor(() =>
      expect(client.getQueryData<SessionPayload>(sessionKey(fixtureRef))?.lastReview?.anchor).toBe(
        "new",
      ),
    );
  });

  it("ignores a PR the client never asked for", async () => {
    newClient();
    const { calls } = stubFetch({});
    expect(handleLastReviewChanged(lastReviewEvent("new"))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);
  });

  it("rejects a malformed payload", () => {
    expect(handleLastReviewChanged("{}")).toBe(false);
  });
});

describe("handleStatusChanged", () => {
  const status = {
    changed: false,
    headMoved: false,
    baseMoved: false,
    updatedAt: "2026-01-01T00:00:00Z",
  };

  it("marks an open tab's status stale, so the drift dot refetches now", () => {
    const client = newClient();
    useUi.setState({ tabs: [fixtureRef], pr: fixtureRef });
    client.setQueryData(statusKey(fixtureRef), status);

    expect(handleStatusChanged(JSON.stringify(fixtureRef))).toBe(true);
    expect(client.getQueryState(statusKey(fixtureRef))?.isInvalidated).toBe(true);
  });

  it("marks an open tab's artifact lists stale, and never a version's content", () => {
    const client = newClient();
    useUi.setState({ tabs: [fixtureRef], pr: fixtureRef });
    const lists = [artifactsNewestKey(fixtureRef), artifactsKey(fixtureRef, "head")];
    const content = artifactContentKey(fixtureRef, "k1", "AAAAAAAAAAAAAAAAAAAAAA", null);
    for (const key of [...lists, content]) client.setQueryData(key, {});

    expect(handleStatusChanged(JSON.stringify(fixtureRef))).toBe(true);
    for (const key of lists) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    expect(client.getQueryState(content)?.isInvalidated).toBe(false);
  });

  it("reads the landing data again when it offers the change, and only then", async () => {
    const client = newClient();
    useUi.setState({ tabs: [], pr: null });
    const offered = { ...fixtureRef, locator: "demo:local:sandbox#1" };
    client.setQueryData(
      launchKey,
      launchAnswer({ localChanges: [{ ref: offered, title: "Demo", tour: true }] }),
    );

    expect(handleStatusChanged(JSON.stringify({ locator: "github:octo/other#9" }))).toBe(true);
    expect(client.getQueryState(launchKey)?.isInvalidated).toBe(false);
    expect(handleStatusChanged(JSON.stringify({ locator: offered.locator }))).toBe(true);
    await waitFor(() => expect(client.getQueryState(launchKey)?.isInvalidated).toBe(true));
  });

  it("leaves a PR without an open tab alone", () => {
    const client = newClient();
    const other = {
      locator: "L99",
      repoPath: "other-owner/other",
      repoName: "other",
      repoOwner: "other-owner",
      number: 99,
    };
    useUi.setState({ tabs: [fixtureRef], pr: fixtureRef });
    client.setQueryData(statusKey(other), status);

    expect(handleStatusChanged(JSON.stringify(other))).toBe(true);
    expect(client.getQueryState(statusKey(other))?.isInvalidated).toBe(false);
  });

  it("rejects a malformed payload", () => {
    newClient();
    expect(handleStatusChanged("invalid json")).toBe(false);
    expect(handleStatusChanged("{}")).toBe(false);
  });
});

describe("handleAuthChanged", () => {
  it("re-reads the auth answer whichever modal is open", async () => {
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        reads.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return Promise.resolve(
          new Response(JSON.stringify(hostsAnswerAs("r")), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );
    const observer = new QueryObserver(queryClient, hostsQuery());
    const unsubscribe = observer.subscribe(() => {});
    try {
      await waitFor(() => expect(reads).toContain("/api/hosts"));
      reads.length = 0;
      useUi.setState({ activeModal: null });
      handleAuthChanged(JSON.stringify({ host: "github.com" }));
      await waitFor(() => expect(reads).toContain("/api/hosts/github.com"));
    } finally {
      unsubscribe();
    }
  });
});

describe("handlePrActing", () => {
  it("a pr-acting event re-reads that PR's identity", async () => {
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        reads.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return Promise.resolve(
          new Response(
            JSON.stringify({
              identityKey: "u",
              login: "u",
              revision: "r",
              notice: null,
              choices: [],
            }),
            { status: 200, headers: { "content-type": "application/json", "x-purr-account": "r" } },
          ),
        );
      }),
    );
    const other = {
      ...fixtureRef,
      locator: `L${fixtureRef.number + 1}`,
      number: fixtureRef.number + 1,
    };
    const uninstall = installPrScope();
    await ensureActing(fixtureRef);
    await ensureActing(other);
    reads.length = 0;
    try {
      expect(handlePrActing(JSON.stringify(fixtureRef))).toBe(true);
      await waitFor(() => expect(reads).toContain(`/api/pr/${fixtureRef.locator}/acting`));
      expect(reads).not.toContain(`/api/pr/${other.locator}/acting`);
      expect(handlePrActing("{}")).toBe(false);
    } finally {
      uninstall();
    }
  });

  it("an open Settings re-reads the auth answer on pr-acting (reach changes publish only pr-acting)", async () => {
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        reads.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return Promise.resolve(
          new Response(JSON.stringify(hostsAnswerAs("r")), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );
    await setAccountRevision("r");
    const observer = new QueryObserver(queryClient, hostsQuery());
    const unsubscribe = observer.subscribe(() => {});
    try {
      await waitFor(() => expect(reads).toContain("/api/hosts"));
      reads.length = 0;
      // Settings closed: the auth answer is not asked again.
      expect(handlePrActing(JSON.stringify(fixtureRef))).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reads).not.toContain("/api/hosts");
      useUi.setState({ activeModal: "settings" });
      expect(handlePrActing(JSON.stringify(fixtureRef))).toBe(true);
      await waitFor(() => expect(reads).toContain("/api/hosts"));
    } finally {
      unsubscribe();
      useUi.setState({ activeModal: null });
    }
  });

  it("pr-acting for an open tab with no acting answer re-reads the tab strip identities; with an answer it re-reads only acting", async () => {
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        reads.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return Promise.resolve(
          new Response(
            JSON.stringify({
              identityKey: "u",
              login: "u",
              revision: "r",
              notice: null,
              choices: [],
            }),
            { status: 200, headers: { "content-type": "application/json", "x-purr-account": "r" } },
          ),
        );
      }),
    );
    const restored = {
      ...fixtureRef,
      locator: `L${fixtureRef.number + 1}`,
      number: fixtureRef.number + 1,
    };
    const closed = {
      ...fixtureRef,
      locator: `L${fixtureRef.number + 2}`,
      number: fixtureRef.number + 2,
    };
    useUi.setState({ pr: fixtureRef, tabs: [fixtureRef, restored] });
    const strip = identityQueryKey(`${fixtureRef.locator},${restored.locator}`);
    const seedStrip = (): void => {
      queryClient.setQueryData(strip, { identities: {}, nextAttemptAt: null });
    };
    const stripInvalidated = (): boolean =>
      queryClient.getQueryState(strip)?.isInvalidated ?? false;
    const uninstall = installPrScope();
    try {
      await ensureActing(fixtureRef);
      seedStrip();
      reads.length = 0;
      // A PR no tab shows: nothing is read again.
      expect(handlePrActing(JSON.stringify(closed))).toBe(true);
      expect(stripInvalidated()).toBe(false);
      // The active tab has an answer: only its acting answer is read again.
      expect(handlePrActing(JSON.stringify(fixtureRef))).toBe(true);
      expect(stripInvalidated()).toBe(false);
      await waitFor(() => expect(reads).toContain(`/api/pr/${fixtureRef.locator}/acting`));
      // A restored tab never opened has none: the tab strip identities are read again.
      expect(handlePrActing(JSON.stringify(restored))).toBe(true);
      expect(stripInvalidated()).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reads).not.toContain(`/api/pr/${restored.locator}/acting`);
    } finally {
      uninstall();
    }
  });
});

describe("a pr-acting the page could miss", () => {
  const second = { ...fixtureRef, locator: `L${fixtureRef.number + 1}` };
  const TITLES = "/api/lists/identity";
  const ACTING = `/api/pr/${fixtureRef.locator}/acting`;
  const HUBOT = "2";
  const twoAccounts = makeAuth({
    identities: [
      ...makeAuth().identities,
      { identityKey: HUBOT, login: "hubot", source: "gh", status: "available", confirmed: true },
    ],
  });

  /**
   * The page of `auth` with two tabs restored, the first in view. Purr reads both as octocat until
   * `purr.as` says otherwise; `hold` keeps the answers to a path from arriving until released.
   * `known` is the server as the page's first launch answer had it.
   */
  const pageOf = (auth: AuthPayload, known = readyHost(auth)) => {
    resetUi({ booted: true });
    useUi.setState({ pr: fixtureRef, tabs: [fixtureRef, second], identities: {} });
    queryClient.clear();
    seedHosts(known);
    queryClient.setQueryData(launchKey, launchAnswer({ hosts: [known] }));
    const asked: string[] = [];
    const signals: (AbortSignal | null | undefined)[] = [];
    const purr = { as: "octocat", launchFails: false };
    const held = new Map<string, Promise<void>>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        asked.push(path);
        if (path === TITLES) signals.push(init?.signal);
        const { as, launchFails } = purr;
        if (path === "/api/launch" && launchFails) {
          return Response.json({ error: "no" }, { status: 400 });
        }
        await held.get(path);
        const identity: PrIdentity = {
          title: `read as ${as}`,
          state: "OPEN",
          asOf: new Date().toISOString(),
        };
        const answer =
          path === TITLES
            ? identityAnswer({ identities: { [second.locator]: identity } })
            : path === ACTING
              ? { identityKey: as, login: as, revision: "rev.1", notice: null, choices: [] }
              : launchAnswer({ hosts: [readyHost(auth)] });
        return Response.json(answer);
      }),
    );
    const hold = (path: string): (() => void) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      held.set(path, promise);
      return () => {
        held.delete(path);
        resolve();
      };
    };
    const uninstall = installPrScope();
    const stops = [uninstall];
    onTestFinished(() => {
      for (const stop of stops) stop();
      queryClient.clear();
      vi.unstubAllGlobals();
    });
    return {
      asked,
      signals,
      purr,
      hold,
      /** As the app does, which is why the launch is read again at all. */
      showLaunch: () =>
        void stops.push(new QueryObserver(queryClient, launchQuery()).subscribe(() => {})),
      showStrip: () => {
        const { tabs } = useUi.getState();
        const strip = renderHook(() => useTabIdentities(tabs), { wrapper: queryWrapper });
        stops.push(strip.unmount);
      },
      title: () => useUi.getState().identities[second.locator]?.title,
      timesAsked: (path: string) => asked.filter((each) => each === path).length,
    };
  };
  const settled = () => new Promise((resolve) => setTimeout(resolve, 30));

  it("the titles read before it are read again, once, and so is the acting answer", async () => {
    const page = pageOf(twoAccounts);
    page.showStrip();
    await waitFor(() => expect(page.title()).toBe("read as octocat"));
    await ensureActing(fixtureRef);
    page.purr.as = "hubot";
    handleEventsOpen(false);
    await waitFor(() => expect(page.title()).toBe("read as hubot"));
    await waitFor(() => expect(actingOf(fixtureRef)?.login).toBe("hubot"));
    await settled();
    expect([page.timesAsked(TITLES), page.timesAsked(ACTING)]).toEqual([2, 2]);
  });

  it("a titles read still in flight is not taken for an answer from after it", async () => {
    const page = pageOf(twoAccounts);
    const release = page.hold(TITLES);
    page.showStrip();
    await waitFor(() => expect(page.timesAsked(TITLES)).toBe(1));
    page.purr.as = "hubot";
    handleEventsOpen(false);
    release();
    await waitFor(() => expect(page.title()).toBe("read as hubot"));
    await settled();
    expect([page.title(), page.timesAsked(TITLES)]).toEqual(["read as hubot", 2]);
  });

  it("an acting read still in flight is let land, and read again", async () => {
    const page = pageOf(twoAccounts);
    const release = page.hold(ACTING);
    const first = ensureActing(fixtureRef);
    await waitFor(() => expect(page.timesAsked(ACTING)).toBe(1));
    page.purr.as = "hubot";
    handleEventsOpen(false);
    await settled();
    expect(page.timesAsked(ACTING)).toBe(1);
    release();
    expect((await first)?.login).toBe("octocat");
    await waitFor(() => expect(actingOf(fixtureRef)?.login).toBe("hubot"));
    expect(page.timesAsked(ACTING)).toBe(2);
  });

  it("accounts learned only as the stream opens count: a server was still loading", async () => {
    const page = pageOf(twoAccounts, loadingHost());
    page.showStrip();
    await waitFor(() => expect(page.title()).toBe("read as octocat"));
    await ensureActing(fixtureRef);
    page.showLaunch();
    page.purr.as = "hubot";
    handleEventsOpen(false);
    await waitFor(() => expect(actingOf(fixtureRef)?.login).toBe("hubot"));
    await waitFor(() => expect(page.title()).toBe("read as hubot"));
    await settled();
    expect([page.timesAsked(TITLES), page.timesAsked(ACTING)]).toEqual([2, 2]);
  });

  it("when the launch can't be read, the accounts held count", async () => {
    const page = pageOf(twoAccounts);
    await ensureActing(fixtureRef);
    page.showLaunch();
    page.purr.as = "hubot";
    page.purr.launchFails = true;
    handleEventsOpen(false);
    await waitFor(() => expect(actingOf(fixtureRef)?.login).toBe("hubot"));
  });

  it("a pr-acting that comes while the acting answer is read has it read again", async () => {
    const page = pageOf(twoAccounts);
    const release = page.hold(ACTING);
    const first = ensureActing(fixtureRef);
    await waitFor(() => expect(page.timesAsked(ACTING)).toBe(1));
    page.purr.as = "hubot";
    handlePrActing(JSON.stringify(fixtureRef));
    release();
    expect((await first)?.login).toBe("octocat");
    await waitFor(() => expect(actingOf(fixtureRef)?.login).toBe("hubot"));
    expect(page.timesAsked(ACTING)).toBe(2);
  });

  it("of a burst of pr-acting only the last titles read goes on", async () => {
    const page = pageOf(twoAccounts);
    const release = page.hold(TITLES);
    page.showStrip();
    await waitFor(() => expect(page.timesAsked(TITLES)).toBe(1));
    for (let i = 2; i < 5; i++) {
      handlePrActing(JSON.stringify(second));
      // oxlint-disable-next-line no-await-in-loop -- one event after the other
      await waitFor(() => expect(page.timesAsked(TITLES)).toBe(i));
    }
    expect(page.signals.map((signal) => signal?.aborted)).toEqual([true, true, true, false]);
    release();
    await waitFor(() => expect(page.title()).toBe("read as octocat"));
  });

  it("a references read that is given up is ended too", async () => {
    const page = pageOf(twoAccounts);
    page.hold(TITLES);
    const refs = new QueryObserver(queryClient, referencesQuery("github.com", "octo/purr#1"));
    onTestFinished(refs.subscribe(() => {}));
    await waitFor(() => expect(page.timesAsked(TITLES)).toBe(1));
    await queryClient.cancelQueries({ queryKey: identityPrefix() });
    expect(page.signals.map((signal) => signal?.aborted)).toEqual([true]);
  });

  it("with an acting answer for every open tab the titles stand", async () => {
    const page = pageOf(twoAccounts);
    useUi.setState({ tabs: [fixtureRef] });
    page.showStrip();
    await waitFor(() => expect(page.timesAsked(TITLES)).toBe(1));
    await ensureActing(fixtureRef);
    handleEventsOpen(false);
    await settled();
    expect([page.timesAsked(TITLES), page.timesAsked(ACTING)]).toEqual([1, 2]);
  });

  it("with one account nothing is asked again", async () => {
    const page = pageOf(makeAuth());
    page.showStrip();
    await waitFor(() => expect(page.title()).toBe("read as octocat"));
    await ensureActing(fixtureRef);
    page.asked.length = 0;
    handleEventsOpen(false);
    await settled();
    expect(page.asked.filter((path) => path !== "/api/launch")).toEqual([]);
  });

  it("a reconnect asks for neither", async () => {
    const page = pageOf(twoAccounts);
    page.showStrip();
    await waitFor(() => expect(page.title()).toBe("read as octocat"));
    await ensureActing(fixtureRef);
    handleEventsOpen(true);
    await settled();
    expect([page.timesAsked(TITLES), page.timesAsked(ACTING)]).toEqual([1, 1]);
  });
});

describe("handleReviewChanged", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("invalidates the review query for an open PR tab", () => {
    const client = newClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    useUi.setState({ tabs: [fixtureRef], pr: fixtureRef });

    const event = JSON.stringify({
      locator: fixtureRef.locator,
      repoPath: fixtureRef.repoPath,
    });
    expect(handleReviewChanged(event)).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: reviewKey(fixtureRef) });
  });

  it("invalidates the review query for a background open tab", () => {
    const client = newClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const background = {
      locator: "L3",
      repoPath: "other-owner/other",
      repoName: "other",
      repoOwner: "other-owner",
      number: 3,
    };
    useUi.setState({ tabs: [fixtureRef, background], pr: fixtureRef });

    const event = JSON.stringify({
      locator: background.locator,
    });
    expect(handleReviewChanged(event)).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: reviewKey(background) });
  });

  it("ignores a PR that does not have an open tab", () => {
    const client = newClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    useUi.setState({ tabs: [fixtureRef], pr: fixtureRef });

    const otherPr = {
      locator: "L99",
      repoPath: "other-owner/other",
      repoName: "other",
      repoOwner: "other-owner",
      number: 99,
    };
    const event = JSON.stringify(otherPr);
    expect(handleReviewChanged(event)).toBe(true);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it("rejects a malformed payload", () => {
    newClient();
    expect(handleReviewChanged("invalid json")).toBe(false);
    expect(handleReviewChanged("{}")).toBe(false);
  });

  it("on reconnect, review queries for every open tab are invalidated", () => {
    const client = newClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const background = {
      locator: "L3",
      repoPath: "other-owner/other",
      repoName: "other",
      repoOwner: "other-owner",
      number: 3,
    };
    useUi.setState({ tabs: [fixtureRef, background], pr: fixtureRef });

    // FIRST open (reconnect = false) does not invalidate review queries
    handleEventsOpen(false);
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: reviewKey(fixtureRef) });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: reviewKey(background) });

    // RECONNECT (reconnect = true) invalidates review queries for every open tab
    handleEventsOpen(true);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: reviewKey(fixtureRef) });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: reviewKey(background) });
    client.clear();
  });
});

describe("handleScopeBaselineChanged", () => {
  afterEach(() => {
    resetReviewDemandForTests();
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
    installViewReaction();
    seedSession(client, fixtureRef, makeSession({ mode: "shown" }));
    const old = makeRangeView({ resolution: "r1", left: "old", mode: "shown" });
    seedRangeView(client, fixtureRef, RANGE, old);
    useUi.setState({ pr: fixtureRef, scope: RANGE });
    const diff = diffKey(fixtureRef, "unbound", RANGE, "src/widget.ts", 3, false);
    client.setQueryData(diff, { files: [] });
    const { promise: gate, release } = deferred();
    stubFetch({
      "/range?": async () => {
        await gate;
        return new Response(
          JSON.stringify(makeRangeView({ resolution: "r2", left: "new", mode: "shown" })),
        );
      },
    });
    observeVisible(client);
    await deliver(client, eventFor(RANGE, "r2"));
    // Mid-fetch: the old view is still on screen.
    expect(client.getQueryData(rangeViewKey(fixtureRef, "unbound", RANGE, "shown"))).toBe(old);
    release();
    await waitFor(() =>
      expect(
        client.getQueryData<RangeViewPayload>(rangeViewKey(fixtureRef, "unbound", RANGE, "shown"))
          ?.resolution,
      ).toBe("r2"),
    );
    expect(client.getQueryState(diff)?.isInvalidated).toBe(true);
    expect(client.getQueryData(diff)).toBeDefined();
  });

  it("a merge commit's event refetches the session unless its commit view already has the token", async () => {
    const client = newClient();
    seedSession(
      client,
      fixtureRef,
      makeSession({ commits: [makeCommit({ oid: MERGE, resolution: "m1" })] }),
    );
    const { calls } = stubFetch({ "/session": makeSession() });
    observeVisible(client);
    await deliver(client, eventFor(MERGE, "m1"));
    expect(sessionCalls(calls)).toEqual([]);
    await deliver(client, eventFor(MERGE, "m2"));
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
  });

  it("reaches an abbreviated since link the server resolved to the same R", async () => {
    const client = newClient();
    useUi.setState({ pr: fixtureRef, scope: ABBREVIATED });
    seedSession(client, fixtureRef, makeSession());
    seedRangeView(
      client,
      fixtureRef,
      ABBREVIATED,
      makeRangeView({ reviewed: R, resolution: "old" }),
    );
    const { calls } = stubFetch({ "/range?": makeRangeView({ reviewed: R, resolution: "new" }) });
    observeVisible(client);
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
    useUi.setState({ pr: fixtureRef, scope: ABBREVIATED });
    seedSession(client, fixtureRef, makeSession({ mode: "shown" }));
    let answered = 0;
    const gates: (() => void)[] = [];
    stubFetch({
      "/range?": () =>
        new Promise<Response>((resolve) => {
          const n = ++answered;
          gates.push(() =>
            resolve(
              new Response(
                JSON.stringify(makeRangeView({ resolution: `answer-${n}`, mode: "shown" })),
              ),
            ),
          );
        }),
    });
    observeVisible(client);
    const first = client
      .fetchQuery(rangeViewQuery(fixtureRef, "unbound", ABBREVIATED, "shown"))
      .catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await deliver(client, eventFor(SINCE, "new"));
    gates[0]!();
    await waitFor(() => expect(answered).toBe(2));
    // The response asked for before the change lands late, and is not kept.
    gates[1]!();
    await first;
    await waitFor(() =>
      expect(
        client.getQueryData<RangeViewPayload>(
          rangeViewKey(fixtureRef, "unbound", ABBREVIATED, "shown"),
        )?.resolution,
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
    observeVisible(client);
    await deliver(client, eventFor(SINCE, "new"));
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
  });

  it("a since event for the viewer's last review asks for its view once", async () => {
    const client = newClient();
    useUi.setState({ pr: fixtureRef, scope: SINCE });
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
    observeVisible(client);
    await deliver(client, eventFor(SINCE, "new"));
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rangeCalls(calls)).toHaveLength(1);
  });

  it("coalesces two events for the same scope into one round", async () => {
    const client = newClient();
    useUi.setState({ pr: fixtureRef, scope: RANGE });
    seedSession(client, fixtureRef, makeSession());
    seedRangeView(client, fixtureRef, RANGE, makeRangeView({ resolution: "r1" }));
    const { calls } = stubFetch({ "/range?": makeRangeView({ resolution: "r3" }) });
    observeVisible(client);
    await deliver(client, eventFor(RANGE, "r2"), eventFor(RANGE, "r3"));
    await waitFor(() => expect(rangeCalls(calls)).toHaveLength(1));
  });

  it("for a since: scope that has no range query in cache invalidates search after COALESCE_WINDOW_MS", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession());
    const search = searchKey(fixtureRef, "unbound", {
      query: plainQuery("term"),
      mode: "diff",
      ctx: 3,
      scope: "head",
      include: "",
      exclude: "",
      hideWhitespace: false,
    });
    client.setQueryData(search, makeSearchResponse([]));
    expect(client.getQueryState(search)?.isInvalidated).toBe(false);

    vi.useFakeTimers();
    try {
      expect(handleScopeBaselineChanged(eventFor(SINCE, "new"))).toBe(true);
      expect(client.getQueryState(search)?.isInvalidated).toBe(false);
      await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS);
      expect(client.getQueryState(search)?.isInvalidated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a malformed payload", () => {
    expect(handleScopeBaselineChanged("{}")).toBe(false);
    expect(handleScopeBaselineChanged("not json")).toBe(false);
  });

  it("what AI knows of a range that was never loaded is read again", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession());
    const [mine, others] = [fixtureRef, { locator: "L9" }].map((pr) => aiPlacesOf(pr));
    for (const key of [mine!, others!]) client.setQueryData(key, { places: [] });
    await deliver(client, eventFor(SINCE, "new"));
    expect(client.getQueryState(mine!)?.isInvalidated).toBe(true);
    expect(client.getQueryState(others!)?.isInvalidated).toBe(false);
  });

  it("after handleScopeBaselineChanged for a since scope, a seeded dependency-changes query for that PR is invalidated", async () => {
    const client = newClient();
    seedSession(client, fixtureRef, makeSession());
    seedRangeView(client, fixtureRef, SINCE, makeRangeView({ reviewed: R, resolution: "old" }));
    const pkgKey = dependencyChangesKey(fixtureRef, "unbound", SINCE);
    client.setQueryData(pkgKey, { scope: SINCE, view: "old", items: [], notes: [] });
    stubFetch({ "/range?": makeRangeView({ reviewed: R, resolution: "new" }) });
    await deliver(client, eventFor(SINCE, "new"));
    await waitFor(() => {
      expect(client.getQueryState(pkgKey)?.isInvalidated).toBe(true);
    });
    client.clear();
  });
});

describe("reconnect and restart", () => {
  beforeEach(() => {
    queryClient.clear();
    resetReviewDemandForTests();
    resetRequestedRangeScopesForTests();
    resetUi({ pr: fixtureRef, scope: "head", path: "src/widget.ts", booted: true });
  });

  afterEach(() => {
    queryClient.clear();
    resetReviewDemandForTests();
    resetRequestedRangeScopesForTests();
    vi.unstubAllGlobals();
  });

  const twoSessions = (client: QueryClient) => {
    const otherRef = {
      locator: "L9",
      repoPath: "octo/other",
      repoName: "other",
      repoOwner: "octo",
      number: 9,
    };
    seedSession(client, fixtureRef, makeSession({ clone: { managed: true, history: "shallow" } }));
    seedRangeView(client, fixtureRef, SINCE, makeRangeView({ resolution: "p" }));
    seedSession(client, otherRef, makeSession({ repo: "octo/other" }));
    seedRangeView(client, otherRef, SINCE, makeRangeView({ resolution: "s" }));
    return otherRef;
  };

  it("a restart asks the settled sessions' views again, and leaves the provisional ones to the reconnect", async () => {
    const client = newClient();
    const otherRef = twoSessions(client);
    useUi.setState({ pr: otherRef, scope: SINCE });
    const { calls } = stubFetch({
      "/session": makeSession(),
      "/range?": makeRangeView({ resolution: "s" }),
    });
    observeVisible(client);
    rereadCachedSessions({ kind: "restart" });
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    expect(sessionCalls(calls)[0]).toContain("/pr/L9/");
    await waitFor(() => expect(rangeCalls(calls)).toHaveLength(1));
    expect(rangeCalls(calls)[0]).toContain("/pr/L9/");
    client.clear();
  });

  it("a reconnect re-reads the settled sessions alone too: a last-review event may have been missed", async () => {
    const client = newClient();
    const otherRef = twoSessions(client);
    useUi.setState({ pr: fixtureRef, tabs: [fixtureRef, otherRef], scope: SINCE });
    const { calls } = stubFetch({
      "/session": makeSession(),
      "/range?": makeRangeView({ resolution: "p" }),
    });
    observeVisible(client);
    handleEventsOpen(true);
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    // Only the provisional session's views are asked again.
    await waitFor(() => expect(rangeCalls(calls)).toHaveLength(1));
    expect(rangeCalls(calls)[0]).toContain(`/pr/${fixtureRef.locator}/`);

    // Switching to the settled session re-reads it.
    useUi.setState({ pr: otherRef, scope: SINCE });
    await waitFor(() => {
      console.log("ALL CALLS:", JSON.stringify(calls));
      expect(sessionCalls(calls)).toHaveLength(2);
    });
    expect(sessionCalls(calls).some((url) => url.includes("/pr/L9/"))).toBe(true);
    client.clear();
  });

  it("what AI knows of ranges is read again with the views of a session", async () => {
    const client = newClient();
    const otherRef = twoSessions(client);
    const [provisional, settled] = [fixtureRef, otherRef].map(aiPlacesOf);
    for (const key of [provisional!, settled!]) client.setQueryData(key, { places: [] });
    stubFetch({ "/session": makeSession(), "/range?": makeRangeView({ resolution: "p" }) });
    const isRead = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated;
    rereadCachedSessions({ kind: "reconnect" });
    expect([isRead(provisional!), isRead(settled!)]).toEqual([true, false]);
    rereadCachedSessions({ kind: "restart" });
    expect(isRead(settled!)).toBe(true);
    client.clear();
  });

  it("a reconnect re-reads a session whose first load is still in flight", async () => {
    const client = newClient();
    useUi.setState({ pr: fixtureRef, scope: "head" });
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
    observeVisible(client);
    const first = client
      .fetchQuery({
        ...sessionQuery(fixtureRef),
        staleTime: 0,
      })
      .catch(() => null);
    await waitFor(() => expect(answers).toHaveLength(1));
    // The stream was down when the last review moved: the event is gone.
    handleEventsOpen(true);
    answers[0]?.("old");
    await waitFor(() => expect(answers).toHaveLength(2));
    answers[1]?.("new");
    await first;
    await waitFor(() =>
      expect(client.getQueryData<SessionPayload>(sessionKey(fixtureRef))?.lastReview?.anchor).toBe(
        "new",
      ),
    );
    client.clear();
  });

  it("the stream's first open re-reads nothing", async () => {
    const client = newClient();
    twoSessions(client);
    const { calls } = stubFetch({ "/session": makeSession() });
    handleEventsOpen(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sessionCalls(calls)).toEqual([]);
    client.clear();
  });

  it("a new boot id asks the settled sessions again too; the same one asks nothing", async () => {
    const client = newClient();
    const otherRef = twoSessions(client);
    useUi.setState({ pr: otherRef, scope: SINCE });
    const { calls } = stubFetch({
      "/session": makeSession(),
      "/range?": makeRangeView({ resolution: "s" }),
    });
    observeVisible(client);
    resetBootIdForTests();
    handleEventsHello(JSON.stringify({ bootId: "boot-1" }));
    handleEventsHello(JSON.stringify({ bootId: "boot-1" }));
    expect(calls).toEqual([]);
    handleEventsHello(JSON.stringify({ bootId: "boot-2" }));
    await waitFor(() => expect(sessionCalls(calls)).toHaveLength(1));
    expect(sessionCalls(calls)[0]).toContain("/pr/L9/");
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
    const pr = {
      locator: "L42",
      repoPath: "octo/smoke",
      repoName: "smoke",
      repoOwner: "octo",
      number: 42,
    };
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
    const pr = {
      locator: "L42",
      repoPath: "octo/smoke",
      repoName: "smoke",
      repoOwner: "octo",
      number: 42,
    };
    const session = makeSession();
    const payload = { ...pr, scope: "deadbeef", base: "a", head: "b" };
    expect(isCurrentScopeMatch(payload, pr, "head", session)).toBe(false);
  });

  it("treats an empty scope as the whole pull request", () => {
    const pr = {
      locator: "L42",
      repoPath: "octo/smoke",
      repoName: "smoke",
      repoOwner: "octo",
      number: 42,
    };
    const session = makeSession();
    const payload = { ...pr, scope: "head", base: "a", head: "b" };
    expect(isCurrentScopeMatch(payload, pr, "", session)).toBe(true);
  });

  it("event matching still works for head, commit, range and since scopes", () => {
    const pr = {
      locator: "L42",
      repoPath: "octo/smoke",
      repoName: "smoke",
      repoOwner: "octo",
      number: 42,
    };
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
    const pr = fixtureRef;
    const session = makeSession();
    queryClient.setQueryData(sessionKey(pr), session);
    resetUi({ scope: "head", path: "src/widget.ts", booted: true });

    // Missing scope field
    expect(
      handleMoveIndexUpdated(
        JSON.stringify({ locator: pr.locator, repoPath: pr.repoPath, base: "b", head: "h" }),
      ),
    ).toBe(false);

    // Missing repoPath field
    expect(
      handleMoveIndexUpdated(
        JSON.stringify({ locator: pr.locator, scope: "head", base: "b", head: "h" }),
      ),
    ).toBe(false);

    // Locator is not a string
    expect(
      handleMoveIndexUpdated(
        JSON.stringify({
          locator: 7,
          repoPath: pr.repoPath,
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
        resetReviewDemandForTests();
        resetReviewOwners();
        const pr = fixtureRef;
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

        observeVisible(queryClient);
        // Advance time before the event: no reads occur.
        await vi.advanceTimersByTimeAsync(3000);
        expect(sessionReads).toBe(0);

        // Event from another window arrives.
        handleReviewPublished(
          JSON.stringify({
            locator: pr.locator,
            repoPath: pr.repoPath,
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
        resetReviewDemandForTests();
        resetReviewOwners();
        const pr = fixtureRef;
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
            locator: pr.locator,
            repoPath: pr.repoPath,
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
        resetReviewDemandForTests();
        resetReviewOwners();
        const prA = fixtureRef;
        const prB = {
          locator: "L9",
          repoPath: "octo/other",
          repoName: "other",
          repoOwner: "octo",
          number: 9,
        };
        // User is viewing prA on scope "head"
        resetUi({ pr: prA, scope: "head", tabs: [prA, prB] });
        seedSession(queryClient, prA, makeSession({ stamp: { epoch: 1, revision: 1 } }));
        const c1c2View = makeRangeView({ resolution: "", stamp: { epoch: 1, revision: 1 } });
        seedRangeView(queryClient, prA, "c1..c2", c1c2View);
        seedSession(queryClient, prB, makeSession({ stamp: { epoch: 1, revision: 1 } }));

        let prASessionReads = 0;
        let prARangeReads = 0;
        let prBSessionReads = 0;

        vi.stubGlobal(
          "fetch",
          vi.fn((url: string) => {
            if (url.includes("/pr/L1/session")) {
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
            if (url.includes("/pr/L9/session")) {
              prBSessionReads++;
              return Promise.resolve({
                ok: true,
                json: () => Promise.resolve(makeSession({ stamp: { epoch: 1, revision: 2 } })),
              });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
          }),
        );

        observeVisible(queryClient);
        // Reconnect occurs (open with reconnect = true).
        handleEventsOpen(true);

        // Advance time past the read delay (~1000ms).
        await vi.advanceTimersByTimeAsync(1500);

        // Only the shown entry (prA's session) is read eagerly, and exactly once!
        expect(prASessionReads).toBe(1);
        // Unshown entries (prA's range view, prB's session) are only marked stale.
        expect(prARangeReads).toBe(0);
        expect(prBSessionReads).toBe(0);
        expect(
          queryClient.getQueryState(rangeViewKey(prA, "unbound", "c1..c2", "shown"))?.isInvalidated,
        ).toBe(true);
        expect(queryClient.getQueryState(sessionKey(prB))?.isInvalidated).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("hold the first session GET, handleEventsOpen(queryClient, true), release → a second read follows", async () => {
      vi.useFakeTimers();
      try {
        resetReviewDemandForTests();
        resetReviewOwners();
        const pr = fixtureRef;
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

        observeVisible(queryClient);
        need(pr, { kind: "session" }, "fresh");
        await vi.advanceTimersByTimeAsync(1_050);
        expect(sessionReads).toBe(1);

        handleEventsOpen(true);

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
        resetReviewDemandForTests();
        resetReviewOwners();
        const pr = fixtureRef;
        resetUi({ pr, scope: "head", tabs: [pr] });
        seedSession(queryClient, pr, makeSession({ stamp: { epoch: 1, revision: 1 } }));
        seeEpoch(pr, 1);
        queryClient.setQueryData(
          marksKey(pr, "unbound", "head", "shown"),
          makeMarks(
            { "src/a.ts": { newLines: [1], oldLines: [] } },
            { stamp: { epoch: 1, revision: 1 } },
          ),
        );
        const observer = new QueryObserver(
          queryClient,
          marksQueryOptions(pr, "unbound", "head", "shown"),
        );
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

        handleEventsOpen(true);

        await vi.advanceTimersByTimeAsync(1500);
        expect(marksReads).toBe(1);

        unsubscribe();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
