import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { queryClient } from "../queryClient.ts";
import { checkAnnotationsPrefix, movesKey, sessionKey } from "../queries.ts";
import { resetUi, fixtureRef, makeSession } from "../test/fixtures.tsx";
import {
  usePurrEvents,
  COALESCE_WINDOW_MS,
  isCurrentScopeMatch,
  handleMoveIndexUpdated,
  handleCheckAnnotationsUpdated,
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
