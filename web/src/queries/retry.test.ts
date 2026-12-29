import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useQuery, MutationObserver } from "@tanstack/react-query";
import { prApiPath } from "@purr/api-types";
import {
  createProductionHarness,
  singleIdentityActing,
  type ProductionHarness,
} from "../test/productionHarness.tsx";
import { defineQuery } from "./define.ts";
import { identityQuery } from "./identity.ts";
import { sessionQuery } from "./session.ts";
import { rangeViewQuery } from "./range.ts";
import { marksQuery } from "./marks.ts";
import { fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import type { KnownPrs } from "../test/lists.ts";
import { ApiError, send } from "../api.ts";

describe("Native query retry & recovery policy", () => {
  let harness: ProductionHarness;

  beforeEach(() => {
    harness = createProductionHarness();
  });

  afterEach(() => {
    harness.cleanup();
  });

  it("identity recovers on focus after quick retries and respects its degraded deadline", async () => {
    let attempts = 0;
    let mode: "fail" | "recover" | "signedOut" = "fail";

    const recoverPayload: KnownPrs = {
      identities: {
        L7: {
          title: "Recovered",
          state: "OPEN",
          asOf: new Date().toISOString(),
        },
      },
      remote: { status: "ok" },
      nextAttemptAt: new Date(Date.now() + 300_000).toISOString(), // 5 minutes
    };

    const signedOutPayload: KnownPrs = {
      identities: {},
      remote: { status: "offline" },
      nextAttemptAt: null, // Paused
    };

    harness.network.respond("/api/lists/identity", () => {
      attempts++;
      if (mode === "fail") {
        throw new ApiError("GitHub 500 error", 500);
      }
      if (mode === "recover") {
        return recoverPayload;
      }
      return signedOutPayload;
    });

    const identDef = identityQuery("L7");
    const { result } = renderHook(() => useQuery(identDef), { wrapper: harness.wrapper });

    // Initial attempt (1) + 3 transient retries (2, 3, 4) at 1s, 2s, 4s = 7s
    await harness.advance(8000);
    expect(attempts).toBe(4);
    expect(result.current.error).toBeInstanceOf(Error);

    // Server recovers while tab stays focused
    mode = "recover";

    // Recovery occurs on focus rather than an error interval.
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    expect(attempts).toBe(5);
    expect(result.current.status).toBe("success");
    expect(result.current.data?.rows[0]?.identity.title).toBe("Recovered");

    // Next attempt comes from live interval (computeIdentityInterval = 300s)
    mode = "signedOut";
    await harness.advance(300_000);
    expect(attempts).toBe(6);
    expect(result.current.data?.hosts[0]?.remote?.status).toBe("offline");

    // nextAttemptAt: null pauses interval; policy does not poll. Advance by 10 minutes
    await harness.advance(600_000);
    expect(attempts).toBe(6);
  });

  it("two observers share focus recovery and stop after unmount", async () => {
    let testAttempts = 0;
    const sharedDef = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["global", "test-shared"] as const,
      retry: false,
      queryFn: () => {
        testAttempts++;
        throw new ApiError("Failed", 500);
      },
    });

    const obs1 = renderHook(() => useQuery(sharedDef), { wrapper: harness.wrapper });
    const obs2 = renderHook(() => useQuery(sharedDef), { wrapper: harness.wrapper });

    await harness.advance(1);
    expect(testAttempts).toBe(1);
    expect(obs1.result.current.isError).toBe(true);
    expect(obs2.result.current.isError).toBe(true);

    // The settled error stays idle; focus recovery is shared across observers
    await harness.advance(59_999);
    expect(testAttempts).toBe(1);
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    expect(testAttempts).toBe(2);

    obs1.unmount();
    obs2.unmount();

    // No requests run after both observers unmount
    await harness.advance(150_000);
    expect(testAttempts).toBe(2);
  });

  it("terminal errors are never scheduled for retry", async () => {
    let terminalAttempts = 0;
    const termDef = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["global", "test-terminal"] as const,
      retry: false,
      queryFn: () => {
        terminalAttempts++;
        throw new ApiError("Not found", 404, "not_found");
      },
    });

    const termObs = renderHook(() => useQuery(termDef), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(terminalAttempts).toBe(1);
    expect(termObs.result.current.status).toBe("error");

    await harness.advance(600_000);
    expect(terminalAttempts).toBe(1);
    termObs.unmount();
  });

  it("owner_changed recovers through the session query domain retry", async () => {
    resetUi({ tabs: [fixtureRef] });
    let sessionAttempts = 0;
    harness.network.respond(`${prApiPath(fixtureRef)}/acting`, singleIdentityActing);
    harness.network.respond(`${prApiPath(fixtureRef)}/session`, () => {
      sessionAttempts++;
      if (sessionAttempts === 1) {
        return {
          status: 409,
          ok: false,
          json: () => Promise.resolve({ error: "Owner changed", code: "owner_changed" }),
        };
      }
      return makeSession();
    });

    const sDef = sessionQuery(fixtureRef);
    const sObs = renderHook(() => useQuery(sDef), { wrapper: harness.wrapper });
    // Domain retry uses 250ms exponential backoff
    await harness.advance(500);
    expect(sessionAttempts).toBe(2);
    expect(sObs.result.current.status).toBe("success");
    sObs.unmount();
  });

  it("degraded 200 responses with nextAttemptAt are re-asked at that time", async () => {
    let degradedAttempts = 0;
    const degradedDef = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["global", "test-degraded"] as const,
      queryFn: () => {
        degradedAttempts++;
        return {
          remote: { status: "budget" },
          nextAttemptAt: new Date(Date.now() + 20_000).toISOString(),
        };
      },
    });

    const degObs = renderHook(() => useQuery(degradedDef), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(degradedAttempts).toBe(1);

    // At 19s: no request yet
    await harness.advance(19_000);
    expect(degradedAttempts).toBe(1);

    // At 20s: re-asked
    await harness.advance(1_000);
    expect(degradedAttempts).toBe(2);
    degObs.unmount();
  });

  it("focus refetch resumes a failed on-demand query after being hidden", async () => {
    let hiddenAttempts = 0;
    const hiddenDef = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["global", "test-hidden-pause"] as const,
      retry: false,
      queryFn: () => {
        hiddenAttempts++;
        throw new ApiError("fail", 500);
      },
    });

    const hiddenObs = renderHook(() => useQuery(hiddenDef), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(hiddenAttempts).toBe(1);

    // Window loses focus / document hidden
    harness.setFocused(false);

    // With retries disabled, waiting hidden does not refetch.
    await harness.advance(40_000);
    expect(hiddenAttempts).toBe(1);

    // Window gains focus
    harness.setFocused(true);
    await harness.advance(0);
    expect(hiddenAttempts).toBe(2);
    hiddenObs.unmount();
  });

  it("focus refetch resumes a failed on-demand query after a longer hidden period", async () => {
    let attempts = 0;
    const def = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["global", "test-hidden-defer"] as const,
      retry: false,
      queryFn: () => {
        attempts++;
        throw new ApiError("failed", 500);
      },
    });

    const { unmount } = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(attempts).toBe(1);

    // Document is unfocused/hidden
    harness.setFocused(false);

    // With retries disabled, waiting hidden does not refetch.
    await harness.advance(50_000);
    expect(attempts).toBe(1);

    // Document becomes focused
    harness.setFocused(true);
    await harness.advance(0);
    expect(attempts).toBe(2);

    unmount();
  });

  it("two observers deduplicate focus recovery requests", async () => {
    let attempts = 0;
    const def = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["global", "test-shared-observers"] as const,
      retry: false,
      retryOnMount: false,
      queryFn: () => {
        attempts++;
        throw new ApiError("failed", 500);
      },
    });

    const obs1 = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(attempts).toBe(1);

    // Second observer mounts
    const obs2 = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(attempts).toBe(1);

    // Each focus event is deduplicated across observers
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    expect(attempts).toBe(2);

    // Another focus event produces one request
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    expect(attempts).toBe(3);

    // A further focus event produces one request
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    expect(attempts).toBe(4);

    obs1.unmount();
    obs2.unmount();
  });

  it("a success stops recovery and a later failure restarts it", async () => {
    let attempts = 0;
    let shouldFail = true;

    const def = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["global", "test-success-reset"] as const,
      retry: false,
      queryFn: () => {
        attempts++;
        if (shouldFail) {
          throw new ApiError("failed", 500);
        }
        return { ok: true, remote: { status: "ok" } };
      },
    });

    const { result, rerender, unmount } = renderHook(() => useQuery(def), {
      wrapper: harness.wrapper,
    });
    await harness.advance(1);
    expect(attempts).toBe(1);
    expect(result.current.isError).toBe(true);

    // Returning to the tab retries and succeeds
    shouldFail = false;
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    rerender();
    expect(attempts).toBe(2);
    expect(result.current.status).toBe("success");

    // Later, query fails again
    shouldFail = true;
    act(() => {
      void result.current.refetch();
    });
    await harness.advance(0);
    rerender();
    expect(attempts).toBe(3);
    expect(result.current.isError).toBe(true);

    // The subsequent settled failure remains idle until focus.
    await harness.advance(60_000);
    expect(attempts).toBe(3);
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    expect(attempts).toBe(4);

    unmount();
  });

  it("the last observer unmounting drops recovery", async () => {
    let attempts = 0;
    const def = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["global", "test-unmount-drop"] as const,
      retry: false,
      queryFn: () => {
        attempts++;
        throw new ApiError("failed", 500);
      },
    });

    const obs1 = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    const obs2 = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(attempts).toBe(1);

    // Unmount obs1: obs2 still active, recovery continues
    obs1.unmount();
    await harness.advance(60_000);
    expect(attempts).toBe(1);
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    expect(attempts).toBe(2);

    // Unmount obs2: last observer unmounted, recovery drops
    obs2.unmount();

    // No request is dispatched after the last observer leaves
    await harness.advance(150_000);
    expect(attempts).toBe(2);
  });

  it("a custom terminal error is never retried", async () => {
    let attempts = 0;
    const def = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["global", "test-term-error"] as const,
      terminal: (err) => err instanceof ApiError && err.status === 422,
      retry: false,
      queryFn: () => {
        attempts++;
        throw new ApiError("Unprocessable", 422);
      },
    });

    const { unmount } = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(attempts).toBe(1);

    await harness.advance(600_000);
    expect(attempts).toBe(1);
    unmount();
  });

  it("degraded clamping at both bounds (1s to 10m)", async () => {
    let lowerAttempts = 0;
    // 1. Lower bound: nextAttemptAt is 100ms in future -> clamped to 1,000ms
    const lowerDef = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["global", "test-clamp-lower"] as const,
      queryFn: () => {
        lowerAttempts++;
        return {
          remote: { status: "budget" },
          nextAttemptAt: new Date(Date.now() + 100).toISOString(),
        };
      },
    });

    const lowerObs = renderHook(() => useQuery(lowerDef), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(lowerAttempts).toBe(1);

    // At 900ms: no request yet (clamped to 1000ms)
    await harness.advance(900);
    expect(lowerAttempts).toBe(1);

    // At 1000ms: request fires
    await harness.advance(100);
    expect(lowerAttempts).toBe(2);
    lowerObs.unmount();

    // 2. Upper bound: nextAttemptAt is 20 minutes in future -> clamped to 10 minutes (600,000ms)
    let upperAttempts = 0;
    const upperDef = defineQuery({
      class: "on-demand",
      account: "github",
      queryKey: ["global", "test-clamp-upper"] as const,
      queryFn: () => {
        upperAttempts++;
        return {
          remote: { status: "budget" },
          nextAttemptAt: new Date(Date.now() + 1_200_000).toISOString(),
        };
      },
    });

    const upperObs = renderHook(() => useQuery(upperDef), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(upperAttempts).toBe(1);

    // At 9 minutes (540,000ms): no request yet
    await harness.advance(540_000);
    expect(upperAttempts).toBe(1);

    // At 10 minutes (600,000ms): request fires
    await harness.advance(60_000);
    expect(upperAttempts).toBe(2);
    upperObs.unmount();
  });

  it("live identity respects server deadline longer than scheduler clamp", async () => {
    let calls = 0;
    harness.network.respond("/api/lists/identity", () => {
      calls++;
      return {
        identities: {},
        remote: { status: "offline" },
        nextAttemptAt: new Date(Date.now() + 1_200_000).toISOString(),
      };
    });
    const { unmount } = renderHook(() => useQuery(identityQuery("L1")), {
      wrapper: harness.wrapper,
    });
    await harness.advance(0);
    expect(calls).toBe(1);
    await harness.advance(600_000);
    expect(calls).toBe(1);
    unmount();
  });

  it("live query keeps its explicit error polling interval", async () => {
    let calls = 0;
    const def = defineQuery({
      queryKey: ["global", "review-live"] as const,
      class: "live",
      account: "github",
      retry: false,
      refetchInterval: 120_000,
      queryFn: async () => {
        calls++;
        throw new ApiError("fail", 500);
      },
    });
    const { unmount } = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    await harness.advance(30_000);
    expect(calls).toBe(1);
    await harness.advance(90_000);
    expect(calls).toBe(2);
    unmount();
  });

  it("accepted degraded update replaces an obsolete retry deadline", async () => {
    let calls = 0;
    const def = defineQuery({
      queryKey: ["global", "review-deadline"] as const,
      class: "on-demand",
      account: "github",
      queryFn: async () => {
        calls++;
        return {
          remote: { status: "offline" },
          nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
        };
      },
    });
    const { unmount } = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    await harness.advance(10_000);
    act(() => {
      harness.client.setQueryData(def.queryKey, {
        remote: { status: "offline" },
        nextAttemptAt: new Date(Date.now() + 120_000).toISOString(),
      });
    });
    await harness.advance(50_000);
    expect(calls).toBe(1);
    await harness.advance(70_000);
    expect(calls).toBe(2);
    unmount();
  });

  it.each(["POST", "PATCH", "DELETE"])("%s mutation transport is not retried", async (method) => {
    let calls = 0;
    harness.network.respond("/api/hosts/github.com/review-mutation", () => {
      calls++;
      return { ok: false, status: 500, json: async () => ({ error: "fail" }) };
    });
    const mutation = new MutationObserver(harness.client, {
      mutationFn: () => send(method, "/api/hosts/github.com/review-mutation"),
    });
    const done = mutation.mutate().catch(() => {});
    await harness.advance(0);
    await done;
    await harness.advance(600_000);
    expect(calls).toBe(1);
  });

  it("a degraded response schedules a new fetch at its deadline", async () => {
    let calls = 0;
    const def = defineQuery({
      queryKey: ["global", "review-streak"] as const,
      class: "on-demand",
      account: "github",
      retry: false,
      queryFn: async () => {
        calls++;
        if (calls === 2) {
          return {
            remote: { status: "offline" },
            nextAttemptAt: new Date(Date.now() + 1000).toISOString(),
          };
        }
        throw new ApiError("fail", 500);
      },
    });
    const { unmount } = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    // Call 1 failed; focus starts the next attempt
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    // Call 2 returned degraded 200 with nextAttemptAt: +1s
    await harness.advance(1_000);
    // Call 3 starts a new fetch after the degraded response.
    // The new failure remains settled without an interval.
    expect(calls).toBe(3);
    await harness.advance(60_000);
    expect(calls).toBe(3);
    unmount();
  });

  it("real identity terminal 404 stays terminal across retry horizons", async () => {
    let calls = 0;
    harness.network.respond("/api/lists/identity", () => {
      calls++;
      return { ok: false, status: 404, json: async () => ({ error: "missing" }) };
    });
    const { unmount } = renderHook(() => useQuery(identityQuery("L1")), {
      wrapper: harness.wrapper,
    });
    await harness.advance(0);
    await harness.advance(1_000_000);
    expect(calls).toBe(1);
    unmount();
  });

  it("a held or paused fetch does not launch overlapping retry work", async () => {
    let calls = 0;
    let finish!: () => void;
    const def = defineQuery({
      queryKey: ["global", "review-held"] as readonly ["global", string],
      class: "on-demand",
      account: "github",
      retry: false,
      queryFn: async () => {
        calls++;
        if (calls === 1) throw new ApiError("fail", 500);
        await new Promise<void>((r) => {
          finish = r;
        });
        return { ok: true };
      },
    });
    const hook = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    expect(calls).toBe(2);
    await harness.advance(600_000);
    expect(calls).toBe(2);
    finish();
    await harness.advance(0);
    hook.unmount();
    harness.setOnline(false);
    const paused = renderHook(
      () => useQuery({ ...def, queryKey: ["global", "review-paused"] as const }),
      { wrapper: harness.wrapper },
    );
    await harness.advance(600_000);
    expect(paused.result.current.fetchStatus).toBe("paused");
    expect(calls).toBe(2);
    paused.unmount();
  });

  it("unrelated observer change cannot postpone hidden overdue degraded work", async () => {
    harness.setFocused(false);
    let calls = 0;
    const def = defineQuery({
      queryKey: ["global", "review-hidden-due"] as const,
      class: "on-demand",
      account: "github",
      queryFn: async () => {
        calls++;
        return {
          remote: { status: "offline" },
          nextAttemptAt: new Date(Date.now() + 1000).toISOString(),
        };
      },
    });
    const hook = renderHook(
      ({ tag }: { tag: number }) => useQuery({ ...def, meta: { ...def.meta, tag } }),
      {
        wrapper: harness.wrapper,
        initialProps: { tag: 1 },
      },
    );
    await harness.advance(2000);
    expect(calls).toBe(1);
    hook.rerender({ tag: 2 });
    harness.setFocused(true);
    await harness.advance(0);
    expect(calls).toBe(2);
    hook.unmount();
  });

  it("unrelated observer change does not prevent focus refetch after an error", async () => {
    harness.setFocused(false);
    let calls = 0;
    const def = defineQuery({
      queryKey: ["global", "review-hidden-error"] as const,
      class: "on-demand",
      account: "github",
      retry: false,
      queryFn: async () => {
        calls++;
        throw new ApiError("fail", 500);
      },
    });
    const hook = renderHook(
      ({ tag }: { tag: number }) => useQuery({ ...def, meta: { ...def.meta, tag } }),
      {
        wrapper: harness.wrapper,
        initialProps: { tag: 1 },
      },
    );
    await harness.advance(60_000);
    expect(calls).toBe(1);
    hook.rerender({ tag: 2 });
    harness.setFocused(true);
    await harness.advance(0);
    expect(calls).toBe(2);
    hook.unmount();
  });

  it("repeated unrelated observer notifications never postpone a due retry", async () => {
    let calls = 0;
    const def = defineQuery({
      queryKey: ["global", "review-unrelated-notif"] as const,
      class: "on-demand",
      account: "github",
      retry: false,
      queryFn: async () => {
        calls++;
        throw new ApiError("fail", 500);
      },
    });
    const hook = renderHook(
      ({ tag }: { tag: number }) => useQuery({ ...def, meta: { ...def.meta, tag } }),
      {
        wrapper: harness.wrapper,
        initialProps: { tag: 1 },
      },
    );
    await harness.advance(0);
    expect(calls).toBe(1);

    // Repeated unrelated observer re-renders at t=20s, t=40s
    await harness.advance(20_000);
    hook.rerender({ tag: 2 });
    expect(calls).toBe(1);

    await harness.advance(20_000);
    hook.rerender({ tag: 3 });
    expect(calls).toBe(1);

    // No automatic retry occurs; focus can still start one
    await harness.advance(20_000);
    expect(calls).toBe(1);
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    expect(calls).toBe(2);
    hook.unmount();
  });

  it("successful snapshot query is never refetched by retry policy", async () => {
    let calls = 0;
    const def = defineQuery({
      class: "snapshot",
      account: "local",
      queryKey: ["test", "snapshot-no-retry"] as const,
      queryFn: () => {
        calls++;
        return Promise.resolve({ ok: true });
      },
    });

    const { unmount } = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(calls).toBe(1);

    // Advance 10 minutes: snapshot query stays resolved and is never refetched
    await harness.advance(600_000);
    expect(calls).toBe(1);
    unmount();
  });

  it("snapshot errors recover on focus", async () => {
    let calls = 0;
    const def = defineQuery({
      class: "snapshot",
      account: "local",
      queryKey: ["test", "snapshot-transient-error"] as const,
      retry: false,
      queryFn: () => {
        calls++;
        throw new ApiError("transient failure", 500);
      },
    });

    const { unmount } = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(calls).toBe(1);

    // A settled error stays idle until focus
    await harness.advance(60_000);
    expect(calls).toBe(1);
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    expect(calls).toBe(2);

    // A second focus event starts another recovery
    harness.setFocused(false);
    harness.setFocused(true);
    await harness.advance(1);
    expect(calls).toBe(3);

    unmount();
  });

  it("terminal failure on snapshot query is never retried", async () => {
    let calls = 0;
    const def = defineQuery({
      class: "snapshot",
      account: "local",
      queryKey: ["test", "snapshot-terminal-error"] as const,
      retry: false,
      queryFn: () => {
        calls++;
        throw new ApiError("not found", 404);
      },
    });

    const { unmount } = renderHook(() => useQuery(def), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(calls).toBe(1);

    // Terminal error stops all recovery
    await harness.advance(600_000);
    expect(calls).toBe(1);
    unmount();
  });

  it("session, range, and marks use declarative recovery", () => {
    const s = sessionQuery(fixtureRef);
    expect(typeof s.refetchInterval).toBe("function");
    expect(typeof s.refetchOnWindowFocus).toBe("function");

    const r = rangeViewQuery(fixtureRef, "snap-1", "head");
    expect(typeof r.refetchInterval).toBe("function");
    expect(typeof r.refetchOnWindowFocus).toBe("function");

    const m = marksQuery(fixtureRef, "snap-1", "head");
    expect(typeof m.refetchInterval).toBe("function");
    expect(typeof m.refetchOnWindowFocus).toBe("function");
  });
});
