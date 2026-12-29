import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import { useQuery } from "@tanstack/react-query";
import { ApiError, NetworkError, OfflineError, api } from "../api.ts";
import { createProductionQueryClient, queryClient } from "../queryClient.ts";
import { defineQuery, isTerminalError } from "./define.ts";
import { createProductionHarness, type ProductionHarness } from "../test/productionHarness.tsx";

/** A rate-limited answer whose limit lifts at `resetAt`. */
const limited = (resetAt: string): ApiError =>
  new ApiError("GitHub's rate limit is reached", 429, "rate-limited", undefined, undefined, {
    resetAt,
  });

describe("defineQuery & production defaults factory", () => {
  it("a numeric retry lowers how often a passing failure is retried, and nothing else", () => {
    const { retry } = defineQuery({
      class: "snapshot",
      account: "local",
      queryKey: ["test", "once"] as const,
      retry: 1,
      queryFn: () => Promise.resolve("once"),
    });
    if (typeof retry !== "function") throw new Error("expected a retry function");
    const passing = new NetworkError("down");
    expect([retry(0, passing), retry(1, passing)]).toEqual([true, false]);
    expect(retry(0, new ApiError("no such file", 404))).toBe(false);
  });

  it("each class derives its options", () => {
    const snapshot = defineQuery({
      class: "snapshot",
      account: "local",
      queryKey: ["test", "snapshot"] as const,
      queryFn: () => Promise.resolve("snap"),
    });
    expect(snapshot.staleTime).toBe(Infinity);
    expect(typeof snapshot.retryOnMount).toBe("function");
    expect(snapshot.refetchOnMount).toBe(false);
    expect(typeof snapshot.refetchOnWindowFocus).toBe("function");
    expect(snapshot.refetchOnReconnect).toBe(false);

    const resolution = defineQuery({
      class: "resolution",
      account: "github",
      queryKey: ["test", "resolution"] as const,
      queryFn: () => Promise.resolve("res"),
    });
    expect(resolution.staleTime).toBe(Infinity);
    expect(resolution.retryOnMount).toBe(false);
    expect(resolution.refetchOnMount).toBe(false);
    expect(typeof resolution.refetchOnWindowFocus).toBe("function");
    expect(resolution.refetchOnReconnect).toBe(false);

    const live = defineQuery({
      class: "live",
      account: "github",
      queryKey: ["test", "live"] as const,
      queryFn: () => Promise.resolve("live"),
    });
    expect(live.staleTime).toBe(0);
    expect(live.refetchOnWindowFocus).toBe(true);

    const onDemand = defineQuery({
      class: "on-demand",
      account: "viewer",
      queryKey: ["test", "on-demand"] as const,
      queryFn: () => Promise.resolve("ondemand"),
    });
    expect(onDemand.staleTime).toBe(0);

    // Explicit overrides in def take precedence
    const overridden = defineQuery({
      class: "snapshot",
      account: "local",
      staleTime: 1000,
      refetchOnWindowFocus: true,
      queryKey: ["test", "overridden"] as const,
      queryFn: () => Promise.resolve("override"),
    });
    expect(overridden.staleTime).toBe(1000);
    expect(overridden.refetchOnWindowFocus).toBe(true);
  });

  it("a rate limit holds focus and remount back until its deadline, never a quick retry", () => {
    const inForce = limited(new Date(Date.now() + 120_000).toISOString());
    expect(isTerminalError(inForce)).toBe(true);
    const rateLimited = limited(new Date(Date.now() - 1_000).toISOString());
    expect(isTerminalError(rateLimited)).toBe(false);
    const snapshot = defineQuery({
      class: "snapshot",
      account: "local",
      queryKey: ["test", "rate-limited"] as const,
      queryFn: () => Promise.resolve("snap"),
    });
    expect(typeof snapshot.retry === "function" && snapshot.retry(0, rateLimited)).toBe(false);
    const failed = { state: { status: "error", error: rateLimited }, meta: undefined, options: {} };
    const onFocus = snapshot.refetchOnWindowFocus;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the slice of Query the predicate reads
    const query = failed as unknown as Parameters<Extract<typeof onFocus, Function>>[0];
    expect(typeof onFocus === "function" && onFocus(query)).toBe(true);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
    const early = {
      ...failed,
      state: { status: "error", error: inForce },
    } as unknown as typeof query;
    expect(typeof onFocus === "function" && onFocus(early)).toBe(false);
  });

  it("terminal defaults include snapshot-changed", () => {
    // 4xx status is terminal
    expect(isTerminalError(new ApiError("Not found", 404, "not_found"))).toBe(true);
    expect(isTerminalError(new ApiError("Bad", 400, "bad_request"))).toBe(true);
    expect(isTerminalError(new ApiError("Unprocessable", 422, "validation"))).toBe(true);

    // snapshot-changed is terminal (HTTP 409 or error code)
    expect(isTerminalError(new ApiError("Snapshot changed", 409, "snapshot-changed"))).toBe(true);
    expect(isTerminalError({ code: "snapshot-changed" })).toBe(true);
    expect(
      isTerminalError(Object.assign(new Error("snapshot-changed"), { code: "snapshot-changed" })),
    ).toBe(true);

    // signed-out, account-changed, deepen_disabled are terminal
    expect(isTerminalError({ code: "signed-out" })).toBe(true);
    expect(isTerminalError({ code: "account-changed" })).toBe(true);
    expect(isTerminalError({ code: "deepen_disabled" })).toBe(true);

    // 5xx and transient errors are NOT terminal
    expect(isTerminalError(new ApiError("Error", 500, "internal"))).toBe(false);
    expect(isTerminalError(new ApiError("Unavailable", 503, "unavailable"))).toBe(false);
    expect(isTerminalError(new OfflineError("offline"))).toBe(false);
    expect(isTerminalError(new NetworkError("network"))).toBe(false);

    // Default terminal function on meta uses isTerminalError
    const def = defineQuery({
      class: "on-demand",
      account: "viewer",
      queryKey: ["test", "terminal"] as const,
      queryFn: () => Promise.resolve("ok"),
    });
    expect(def.meta.terminal({ code: "snapshot-changed" })).toBe(true);
    expect(def.meta.terminal(new ApiError("Not found", 404, "not_found"))).toBe(true);
    expect(def.meta.terminal(new ApiError("Error", 500, "err"))).toBe(false);
  });

  it("the factory produces production defaults", () => {
    const prodClient = createProductionQueryClient();
    const defaults = prodClient.getDefaultOptions().queries;

    expect(defaults?.staleTime).toBe(0);
    expect(defaults?.gcTime).toBe(5 * 60_000);
    expect(defaults?.refetchOnMount).toBe(true);
    expect(defaults?.refetchOnWindowFocus).toBe(true);
    expect(defaults?.refetchOnReconnect).toBe(true);

    // Test transient-only retry
    const retryFn = defaults?.retry;
    expect(typeof retryFn).toBe("function");

    const transientErr = new OfflineError("offline");
    const nonTransientErr = new ApiError("Not found", 404, "not_found");

    // Retries transient error when n < 3
    if (typeof retryFn === "function") {
      expect(retryFn(0, transientErr)).toBe(true);
      expect(retryFn(1, transientErr)).toBe(true);
      expect(retryFn(2, transientErr)).toBe(true);
      expect(retryFn(3, transientErr)).toBe(false);

      // Does not retry non-transient error
      expect(retryFn(0, nonTransientErr)).toBe(false);
    }
  });

  it("the live singleton has production defaults", () => {
    const defaults = queryClient.getDefaultOptions().queries;
    expect(typeof defaults?.retry).toBe("function");
    expect(defaults?.staleTime).toBe(0);
    expect(defaults?.gcTime).toBe(5 * 60_000);
    expect(defaults?.refetchOnMount).toBe(true);
    expect(defaults?.refetchOnWindowFocus).toBe(true);
    expect(defaults?.refetchOnReconnect).toBe(true);
  });

  it("a snapshot definition naming an unbound route throws", () => {
    expect(() =>
      defineQuery({
        class: "snapshot",
        account: "local",
        snapshotId: "snap-1",
        route: "GET unbound/route",
        queryKey: ["test", "unbound"] as const,
        queryFn: () => Promise.resolve("bad"),
      }),
    ).toThrow(/not a snapshot binding route/i);

    expect(() =>
      defineQuery({
        class: "snapshot",
        account: "local",
        snapshotId: "snap-1",
        queryKey: ["test", "no-route"] as const,
        queryFn: () => Promise.resolve("bad"),
      }),
    ).toThrow(/not a snapshot binding route/i);
  });

  it("GET line-history is accepted as a binding route", () => {
    expect(() =>
      defineQuery({
        class: "snapshot",
        account: "local",
        snapshotId: "snap-1",
        route: "GET line-history",
        stream: true,
        queryKey: ["test", "line-history"] as const,
        queryFn: () => Promise.resolve("ok"),
      }),
    ).not.toThrow();

    expect(() =>
      defineQuery({
        class: "snapshot",
        account: "local",
        snapshotId: "snap-1",
        route: "GET diff",
        queryKey: ["test", "diff"] as const,
        queryFn: () => Promise.resolve("ok"),
      }),
    ).not.toThrow();
  });

  describe("production harness with fake timers and controllable network", () => {
    let harness: ProductionHarness;

    beforeEach(() => {
      harness = createProductionHarness();
    });

    afterEach(() => {
      harness.cleanup();
    });

    it("observer orders [disabled, enabled] with controlled network settlement", async () => {
      const def = defineQuery({
        class: "live",
        account: "github",
        queryKey: ["harness", "disabled-enabled"] as const,
        queryFn: () => api<{ message: string }>("/api/hosts/github.com/test/disabled-enabled"),
      });

      // Mount Observer 1: disabled
      const observer1 = renderHook(() => useQuery({ ...def, enabled: false }), {
        wrapper: harness.wrapper,
      });
      await harness.advance(0);
      expect(harness.network.pending("/api/hosts/github.com/test/disabled-enabled")).toHaveLength(
        0,
      );
      expect(observer1.result.current.data).toBeUndefined();

      // Mount Observer 2: enabled
      const observer2 = renderHook(() => useQuery({ ...def, enabled: true }), {
        wrapper: harness.wrapper,
      });
      await harness.advance(0);

      // Verify a request is now pending
      const pending = harness.network.pending("/api/hosts/github.com/test/disabled-enabled");
      expect(pending).toHaveLength(1);

      // Explicitly resolve the pending request
      pending[0]!.resolve({ message: "controlled result" });
      await harness.advance(0);

      expect(observer2.result.current.data).toEqual({ message: "controlled result" });
      expect(observer1.result.current.data).toEqual({ message: "controlled result" });

      // Unmount Observer 2 (enabled). Observer 1 (disabled) remains.
      observer2.unmount();

      // Trigger focus; disabled-only observer must not trigger a refetch
      harness.setFocused(true);
      await harness.advance(100);

      expect(harness.network.pending("/api/hosts/github.com/test/disabled-enabled")).toHaveLength(
        0,
      );
    });

    it("observer orders [enabled, disabled] with controlled network settlement", async () => {
      const def = defineQuery({
        class: "live",
        account: "github",
        queryKey: ["harness", "enabled-disabled"] as const,
        queryFn: () => api<{ message: string }>("/api/hosts/github.com/test/enabled-disabled"),
      });

      // Mount Observer 1: enabled
      const observer1 = renderHook(() => useQuery({ ...def, enabled: true }), {
        wrapper: harness.wrapper,
      });
      await harness.advance(0);

      const pending = harness.network.pending("/api/hosts/github.com/test/enabled-disabled");
      expect(pending).toHaveLength(1);

      pending[0]!.resolve({ message: "enabled first" });
      await harness.advance(0);

      expect(observer1.result.current.data).toEqual({ message: "enabled first" });

      // Mount Observer 2: disabled
      const observer2 = renderHook(() => useQuery({ ...def, enabled: false }), {
        wrapper: harness.wrapper,
      });
      await harness.advance(0);

      // Observer 2 reads cached data immediately without new network requests
      expect(observer2.result.current.data).toEqual({ message: "enabled first" });
      expect(harness.network.pending("/api/hosts/github.com/test/enabled-disabled")).toHaveLength(
        0,
      );

      // Unmount Observer 1 (enabled). Observer 2 (disabled) remains.
      observer1.unmount();

      // Trigger focus
      harness.setFocused(true);
      await harness.advance(100);

      expect(harness.network.pending("/api/hosts/github.com/test/enabled-disabled")).toHaveLength(
        0,
      );
    });

    it("positive control: refetch on focus for an on-demand query", async () => {
      const def = defineQuery({
        class: "on-demand",
        account: "viewer",
        queryKey: ["harness", "on-demand-focus"] as const,
        queryFn: () => api<{ count: number }>("/api/hosts/github.com/test/on-demand-focus"),
      });

      const observer = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
      await harness.advance(0);

      const req1 = harness.network.pending("/api/hosts/github.com/test/on-demand-focus");
      expect(req1).toHaveLength(1);
      req1[0]!.resolve({ count: 1 });
      await harness.advance(0);

      expect(observer.result.current.data).toEqual({ count: 1 });

      // Focus triggers a refetch because on-demand queries have staleTime: 0 and refetchOnWindowFocus: true
      harness.setFocused(false);
      await harness.advance(10);
      harness.setFocused(true);
      await harness.advance(0);

      const req2 = harness.network.pending("/api/hosts/github.com/test/on-demand-focus");
      expect(req2).toHaveLength(1);
      req2[0]!.resolve({ count: 2 });
      await harness.advance(0);

      expect(observer.result.current.data).toEqual({ count: 2 });
    });

    it("positive control: no refetch on focus for a snapshot query", async () => {
      const def = defineQuery({
        class: "snapshot",
        account: "local",
        queryKey: ["harness", "snapshot-no-focus"] as const,
        queryFn: () => api<{ file: string }>("/api/hosts/github.com/test/snapshot-no-focus"),
      });

      const observer = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
      await harness.advance(0);

      const req1 = harness.network.pending("/api/hosts/github.com/test/snapshot-no-focus");
      expect(req1).toHaveLength(1);
      req1[0]!.resolve({ file: "a.ts" });
      await harness.advance(0);

      expect(observer.result.current.data).toEqual({ file: "a.ts" });

      // Focus does NOT trigger a refetch on a snapshot query
      harness.setFocused(false);
      await harness.advance(10);
      harness.setFocused(true);
      await harness.advance(100);

      expect(harness.network.pending("/api/hosts/github.com/test/snapshot-no-focus")).toHaveLength(
        0,
      );
      expect(observer.result.current.data).toEqual({ file: "a.ts" });
    });

    it("advance(0) neither fires a 60 000 ms timeout nor moves the clock", async () => {
      let fired = false;
      const start = Date.now();
      setTimeout(() => {
        fired = true;
      }, 60_000);

      await harness.advance(0);

      expect(fired).toBe(false);
      expect(Date.now() - start).toBe(0);
    });

    it("advance(0) keeps a seeded inactive query (no GC)", async () => {
      const def = defineQuery({
        class: "on-demand",
        account: "github",
        queryKey: ["harness", "gc-seeded"] as const,
        queryFn: () => Promise.resolve("seeded-value"),
      });

      harness.client.setQueryData(def.queryKey, "seeded-value");
      expect(harness.client.getQueryData(def.queryKey)).toBe("seeded-value");

      await harness.advance(0);
      expect(harness.client.getQueryData(def.queryKey)).toBe("seeded-value");
    });

    it("GC happens at gcTime, not 1 ms earlier", async () => {
      const def = defineQuery({
        class: "on-demand",
        account: "github",
        queryKey: ["harness", "gc-timing"] as const,
        queryFn: () => Promise.resolve("gc-target"),
      });

      // Seed query with no active observers (gcTime is 5 min = 300_000 ms)
      harness.client.setQueryData(def.queryKey, "gc-target");
      expect(harness.client.getQueryData(def.queryKey)).toBe("gc-target");

      // Advance 299_999 ms (1 ms before gcTime)
      await harness.advance(299_999);
      expect(harness.client.getQueryData(def.queryKey)).toBe("gc-target");

      // Advance 1 ms (reaching gcTime: 300_000 ms)
      await harness.advance(1);
      expect(harness.client.getQueryData(def.queryKey)).toBeUndefined();
    });

    it("positive control: transient error retried 3 times with exact delay checking", async () => {
      let callCount = 0;
      const def = defineQuery({
        class: "on-demand",
        account: "github",
        queryKey: ["harness", "transient-retry"] as const,
        queryFn: () => {
          callCount++;
          return api<{ status: string }>("/api/hosts/github.com/test/transient-retry");
        },
      });

      const observer = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
      await harness.advance(0);

      // Attempt 1: fail with 500 (transient error)
      const p1 = harness.network.pending("/api/hosts/github.com/test/transient-retry");
      expect(p1).toHaveLength(1);
      p1[0]!.resolve({ error: "server error" }, 500);
      await harness.advance(0);
      expect(callCount).toBe(1);

      // Retry 1: delay is min(1000 * 2 ** 0, 30000) = 1000 ms
      // 1 ms before delay: no retry request
      await harness.advance(999);
      expect(harness.network.pending("/api/hosts/github.com/test/transient-retry")).toHaveLength(0);
      expect(callCount).toBe(1);

      // At 1000 ms: exactly one retry request
      await harness.advance(1);
      const p2 = harness.network.pending("/api/hosts/github.com/test/transient-retry");
      expect(p2).toHaveLength(1);
      p2[0]!.resolve({ error: "server error" }, 500);
      await harness.advance(0);
      expect(callCount).toBe(2);

      // Retry 2: delay is min(1000 * 2 ** 1, 30000) = 2000 ms
      // 1 ms before delay: no retry request
      await harness.advance(1999);
      expect(harness.network.pending("/api/hosts/github.com/test/transient-retry")).toHaveLength(0);
      expect(callCount).toBe(2);

      // At 2000 ms: exactly one retry request
      await harness.advance(1);
      const p3 = harness.network.pending("/api/hosts/github.com/test/transient-retry");
      expect(p3).toHaveLength(1);
      p3[0]!.resolve({ error: "server error" }, 500);
      await harness.advance(0);
      expect(callCount).toBe(3);

      // Retry 3: delay is min(1000 * 2 ** 2, 30000) = 4000 ms
      // 1 ms before delay: no retry request
      await harness.advance(3999);
      expect(harness.network.pending("/api/hosts/github.com/test/transient-retry")).toHaveLength(0);
      expect(callCount).toBe(3);

      // At 4000 ms: exactly one retry request
      await harness.advance(1);
      const p4 = harness.network.pending("/api/hosts/github.com/test/transient-retry");
      expect(p4).toHaveLength(1);
      p4[0]!.resolve({ error: "server error" }, 500);
      await harness.advance(0);
      expect(callCount).toBe(4);

      // A settled error stays idle until a focus event requests recovery.
      await harness.advance(60_000);
      expect(harness.network.pending("/api/hosts/github.com/test/transient-retry")).toHaveLength(0);
      expect(callCount).toBe(4);
      expect(observer.result.current.error).toBeInstanceOf(ApiError);
      harness.setFocused(false);
      harness.setFocused(true);
      await harness.advance(1);
      expect(harness.network.pending("/api/hosts/github.com/test/transient-retry")).toHaveLength(1);
      expect(callCount).toBe(5);
    });

    it("positive control: 4xx error is not retried", async () => {
      let callCount = 0;
      const def = defineQuery({
        class: "on-demand",
        account: "github",
        queryKey: ["harness", "4xx-no-retry"] as const,
        queryFn: () => {
          callCount++;
          return api<{ status: string }>("/api/hosts/github.com/test/4xx-no-retry");
        },
      });

      const observer = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
      await harness.advance(0);

      // Attempt 1: fail with 404 (non-transient 4xx)
      const p1 = harness.network.pending("/api/hosts/github.com/test/4xx-no-retry");
      expect(p1).toHaveLength(1);
      p1[0]!.resolve({ code: "not_found", message: "Not found" }, 404);
      await harness.advance(0);

      // Advance timers; 4xx must not retry
      await harness.advance(10000);
      expect(harness.network.pending("/api/hosts/github.com/test/4xx-no-retry")).toHaveLength(0);
      expect(callCount).toBe(1);
      expect(observer.result.current.error).toBeInstanceOf(ApiError);
    });
  });
});
