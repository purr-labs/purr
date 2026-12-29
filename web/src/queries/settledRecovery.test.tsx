/* oxlint-disable @tanstack/query/exhaustive-deps -- counters model network state */
import { afterEach, beforeEach, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "../api.ts";
import { retryThreadPlacement } from "../actions.ts";
import { createProductionHarness, type ProductionHarness } from "../test/productionHarness.tsx";
import { fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { defineQuery } from "./define.ts";
import { useLineMaps } from "./linemap.ts";
import { useBlobLines } from "./lines.ts";
import { isArea } from "./keys.ts";
import { sessionQuery } from "./session.ts";

let h: ProductionHarness;
beforeEach(() => {
  h = createProductionHarness();
});
afterEach(() => {
  h.cleanup();
  resetUi();
});

it("settles after quick failures without polling and recovers on focus", async () => {
  let calls = 0;
  const def = defineQuery({
    class: "on-demand",
    account: "local",
    queryKey: ["global", "settled-timer"],
    queryFn: async () => {
      calls++;
      if (calls <= 4) throw new ApiError("temporary", 500);
      return "ok";
    },
  });
  const hook = renderHook(() => useQuery(def), { wrapper: h.wrapper });
  await h.advance(7_001);
  expect(calls).toBe(4);
  expect(hook.result.current.isError).toBe(true);
  await h.advance(180_000);
  expect(calls).toBe(4);
  h.setFocused(false);
  h.setFocused(true);
  await h.advance(1);
  expect(calls).toBe(5);
  expect(hook.result.current.data).toBe("ok");
  hook.unmount();
});

it.each(["snapshot", "resolution"] as const)(
  "%s error recovers on focus without refetching success",
  async (queryClass) => {
    let calls = 0;
    const def = defineQuery({
      class: queryClass,
      account: "local",
      queryKey: ["global", "focus", queryClass],
      queryFn: async () => {
        calls++;
        if (calls <= 4) throw new ApiError("temporary", 500);
        return "ok";
      },
    });
    const hook = renderHook(() => useQuery(def), { wrapper: h.wrapper });
    await h.advance(7_001);
    expect(hook.result.current.isError).toBe(true);
    h.setFocused(false);
    await h.advance(70_000);
    expect(calls).toBe(4);
    h.setFocused(true);
    await h.advance(1);
    expect(calls).toBe(5);
    expect(hook.result.current.data).toBe("ok");
    h.setFocused(false);
    h.setFocused(true);
    await h.advance(70_000);
    expect(calls).toBe(5);
    hook.unmount();
  },
);

it("placement Retry immediately refetches a settled line-map error", async () => {
  resetUi({ pr: fixtureRef });
  h.client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession());
  let calls = 0;
  h.network.respond("/linemap?", () => {
    calls++;
    throw new ApiError("unavailable", 500);
  });
  const from = { rev: "base", path: "file.ts" },
    to = { rev: "head", path: "file.ts" };
  const hook = renderHook(() => useLineMaps([{ from, to }]), { wrapper: h.wrapper });
  await h.advance(7_001);
  expect(calls).toBe(4);
  expect(hook.result.current(from, to)).toBe("failed");
  void retryThreadPlacement();
  await h.advance(1);
  expect(calls).toBe(5);
  hook.unmount();
});

it("context Retry immediately refetches a settled blob-lines error", async () => {
  resetUi({ pr: fixtureRef });
  h.client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession());
  let calls = 0;
  h.network.respond("/lines?", () => {
    calls++;
    throw new ApiError("unavailable", 500);
  });
  const request = { rev: "head", path: "file.ts", from: 1, to: 2 };
  const hook = renderHook(() => useBlobLines([request]), { wrapper: h.wrapper });
  await h.advance(7_001);
  expect(calls).toBe(4);
  expect(hook.result.current(request)).toEqual({ status: "failed" });
  void h.client.resetQueries({
    predicate: (query) => isArea(query.queryKey, "lines") && query.state.status === "error",
  });
  await h.advance(1);
  expect(calls).toBe(5);
  hook.unmount();
});

it.each(["snapshot", "resolution"] as const)(
  "%s retries a retained-data error on focus",
  async (queryClass) => {
    let calls = 0;
    const def = defineQuery({
      class: queryClass,
      account: "local",
      queryKey: ["global", "retained-focus", queryClass],
      queryFn: async () => {
        calls++;
        if (calls <= 4) throw new ApiError("temporary", 500);
        return "new";
      },
    });
    h.client.setQueryData(def.queryKey, "old");
    const hook = renderHook(() => useQuery(def), { wrapper: h.wrapper });
    void hook.result.current.refetch();
    await h.advance(7_001);
    expect(calls).toBe(4);
    expect(h.client.getQueryState(def.queryKey)?.status).toBe("error");
    expect(hook.result.current.data).toBe("old");
    h.setFocused(false);
    h.setFocused(true);
    await h.advance(1);
    expect(calls).toBe(5);
    expect(hook.result.current.data).toBe("new");
    hook.unmount();
  },
);

it("does not recover terminal or custom-terminal transient errors", async () => {
  let terminalCalls = 0,
    customCalls = 0;
  const terminal = defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: ["global", "terminal-stop"],
    queryFn: async () => {
      terminalCalls++;
      throw new ApiError("missing", 404);
    },
  });
  const custom = defineQuery({
    class: "resolution",
    account: "local",
    queryKey: ["global", "custom-terminal-stop"],
    terminal: () => true,
    queryFn: async () => {
      customCalls++;
      throw new ApiError("final", 500);
    },
  });
  const a = renderHook(() => useQuery(terminal), { wrapper: h.wrapper });
  const b = renderHook(() => useQuery(custom), { wrapper: h.wrapper });
  await h.advance(1);
  h.setFocused(false);
  await h.advance(120_000);
  h.setFocused(true);
  await h.advance(120_000);
  expect(terminalCalls).toBe(1);
  expect(customCalls).toBe(1);
  a.unmount();
  b.unmount();
});

it("uses a degraded deadline and stops when the next deadline is null", async () => {
  let calls = 0;
  const def = defineQuery({
    class: "on-demand",
    account: "local",
    queryKey: ["global", "degraded-pause"],
    queryFn: async () => {
      calls++;
      return {
        remote: { status: "offline" },
        nextAttemptAt: calls === 1 ? new Date(Date.now() + 20_000).toISOString() : null,
      };
    },
  });
  const hook = renderHook(() => useQuery(def), { wrapper: h.wrapper });
  await h.advance(19_999);
  expect(calls).toBe(1);
  await h.advance(1);
  expect(calls).toBe(2);
  await h.advance(600_000);
  expect(calls).toBe(2);
  hook.unmount();
});

it("deduplicates recovery across observers and stops after the last unmount", async () => {
  let calls = 0;
  const def = defineQuery({
    class: "on-demand",
    account: "local",
    queryKey: ["global", "shared-minute"],
    retry: false,
    queryFn: async () => {
      calls++;
      throw new ApiError("temporary", 500);
    },
  });
  const a = renderHook(() => useQuery(def), { wrapper: h.wrapper });
  const b = renderHook(() => useQuery(def), { wrapper: h.wrapper });
  await h.advance(1);
  expect(calls).toBe(1);
  await h.advance(59_999);
  expect(calls).toBe(1);
  h.setFocused(false);
  h.setFocused(true);
  await h.advance(1);
  expect(calls).toBe(2);
  a.unmount();
  await h.advance(60_000);
  expect(calls).toBe(2);
  b.unmount();
  await h.advance(180_000);
  expect(calls).toBe(2);
});

it("on-demand terminal failures do not poll but retain focus refetch", async () => {
  let calls = 0;
  const def = defineQuery({
    class: "on-demand",
    account: "local",
    queryKey: ["global", "terminal-focus"],
    queryFn: async () => {
      calls++;
      throw new ApiError("missing", 404);
    },
  });
  const hook = renderHook(() => useQuery(def), { wrapper: h.wrapper });
  await h.advance(120_000);
  expect(calls).toBe(1);
  h.setFocused(false);
  h.setFocused(true);
  await h.advance(1);
  expect(calls).toBe(2);
  await h.advance(120_000);
  expect(calls).toBe(2);
  hook.unmount();
});

it("the launch's transient errors retain its configured quick retry delays", async () => {
  const { launchQuery } = await import("./launch.ts");
  let calls = 0;
  h.network.respond("/api/launch", () => {
    calls++;
    throw new ApiError("temporary", 500);
  });
  const hook = renderHook(() => useQuery(launchQuery()), { wrapper: h.wrapper });
  await h.advance(1_751);
  expect(calls).toBe(4);
  expect(hook.result.current.isError).toBe(true);
  hook.unmount();
});
