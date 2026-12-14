import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import type { DependencyChangeItem } from "@purr/api-types";
import {
  dependencyChangesKey,
  dependencyInsightKey,
  dependencyInsightQuery,
  dependencyScreenBatchKey,
  useDependencyScreens,
} from "./queries.ts";
import { fixtureRef, resetUi } from "./test/fixtures.tsx";

/** A demo change: its package facts are its provider's recorded sample. */
const DEMO_REF = { ...fixtureRef, locator: "demo:local:sandbox#1" };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  focusManager.setFocused(undefined);
});

describe("dependency query keys", () => {
  it("changes are per PR and scope", () => {
    expect(dependencyChangesKey(fixtureRef, "snap-1", "head")).toEqual([
      "pr",
      expect.any(String),
      "dependencies",
      "changes",
      "snap-1",
      "head",
      "",
      "",
      "account",
    ]);
    expect(dependencyChangesKey(fixtureRef, "snap-1", "")).toEqual(
      dependencyChangesKey(fixtureRef, "snap-1", "head"),
    );
  });
  it("two keys for the same PR and scope but different heads differ", () => {
    const k1 = dependencyChangesKey(fixtureRef, "snap-1", "head", "base-sha", "head-1");
    const k2 = dependencyChangesKey(fixtureRef, "snap-1", "head", "base-sha", "head-2");
    expect(k1).not.toEqual(k2);
  });
  it("insight is per change: one change's answer is never another's", () => {
    const lookup = { ecosystem: "npm", name: "x", version: null, range: "^1" };
    expect(dependencyInsightKey(fixtureRef, lookup)).toEqual([
      "pr",
      fixtureRef.locator,
      "dependencies",
      "insight",
      "npm",
      "x",
      "",
      "^1",
      "",
      "",
      "",
      "",
      "account",
    ]);
    expect(dependencyInsightKey(fixtureRef, lookup)).toEqual(
      dependencyInsightKey(fixtureRef.locator, lookup),
    );
    expect(dependencyInsightKey(fixtureRef, lookup)).not.toEqual(
      dependencyInsightKey(DEMO_REF, lookup),
    );
  });
  // A demo change's facts are its recorded sample, a GitHub PR's the public sources': an answer
  // cached for one must never be shown for the other, whichever was asked first.
  for (const [first, second] of [
    [DEMO_REF, fixtureRef],
    [fixtureRef, DEMO_REF],
  ] as const) {
    it(`a lookup cached for ${first.locator} is asked again for ${second.locator}`, async () => {
      const asked: string[] = [];
      vi.stubGlobal("fetch", (url: string) => {
        asked.push(url);
        const sample = url.includes(encodeURIComponent(DEMO_REF.locator));
        return Promise.resolve(
          new Response(JSON.stringify({ name: "typescript", sample }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const lookup = { ecosystem: "npm", name: "typescript", version: "5.9.3", range: "5.9.3" };

      const firstAnswer = await client.fetchQuery(dependencyInsightQuery(first, lookup));
      const secondAnswer = await client.fetchQuery(dependencyInsightQuery(second, lookup));

      expect(asked).toHaveLength(2);
      expect(firstAnswer.sample).toBe(first === DEMO_REF);
      expect(secondAnswer.sample).toBe(second === DEMO_REF);
    });
  }
  it("dependencyInsightKey differs for the same lookup with two different previous lookups", () => {
    const lookup = { ecosystem: "npm", name: "x", version: "2.0.0", range: "^2.0.0" };
    const prev1 = { ecosystem: "npm", name: "x", version: "1.0.0", range: "^1.0.0" };
    const prev2 = { ecosystem: "npm", name: "x", version: "1.1.0", range: "^1.0.0" };
    expect(dependencyInsightKey(fixtureRef, lookup, prev1)).not.toEqual(
      dependencyInsightKey(fixtureRef, lookup, prev2),
    );
  });
  it("two lookups differing only by pin give different keys", () => {
    const l1 = {
      ecosystem: "docker",
      name: "node",
      version: "20",
      range: "20",
      pin: "sha256:aaa",
    };
    const l2 = {
      ecosystem: "docker",
      name: "node",
      version: "20",
      range: "20",
      pin: "sha256:bbb",
    };
    expect(dependencyInsightKey(fixtureRef, l1)).not.toEqual(dependencyInsightKey(fixtureRef, l2));
  });

  it("screen keys distinguish known install script facts", () => {
    const l = { ecosystem: "npm", name: "test-pkg", version: "1.0.0", range: "1.0.0" };
    const item1: DependencyChangeItem = {
      id: "1",
      path: "pnpm-lock.yaml",
      line: 1,
      ecosystem: "npm",
      name: "test-pkg",
      declaredAs: "test-pkg",
      displayName: "test-pkg",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: { ...l, installScripts: true },
      previousLookup: null,
      signals: [],
    };
    const item2: DependencyChangeItem = {
      ...item1,
      lookup: { ...l, installScripts: false },
    };
    expect(dependencyScreenBatchKey(fixtureRef, [item1])).not.toEqual(
      dependencyScreenBatchKey(fixtureRef, [item2]),
    );
  });

  it("dependencyScreenBatchKey reflects lookup and previousLookup properties", () => {
    const l = { ecosystem: "npm", name: "x", version: "1.0.0", range: "1.0.0" };
    const item1: DependencyChangeItem = {
      id: "1",
      path: "pnpm-lock.yaml",
      line: 1,
      ecosystem: "npm",
      name: "x",
      declaredAs: "x",
      displayName: "x",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: l,
      previousLookup: null,
      signals: [],
    };
    expect(dependencyScreenBatchKey(fixtureRef, [item1])).toEqual([
      "pr",
      expect.any(String),
      "dependencies",
      "screens",
      ["dependency-screen|npm|x|1.0.0|1.0.0||||||||"],
      "account",
    ]);
  });

  it("Batching: 150 lockfile items across two files → exactly two dependency-screen requests (100 + 50)", async () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });

    const postBodies: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("dependency-screen") && init?.method === "POST") {
        const bodyStr = typeof init.body === "string" ? init.body : "{}";
        const bodyObj: unknown = JSON.parse(bodyStr);
        postBodies.push(bodyObj);
        const reqItems = isRecord(bodyObj) && Array.isArray(bodyObj.items) ? bodyObj.items : [];
        return new Response(
          JSON.stringify({
            screens: reqItems.map(() => ({
              signals: [],
              unavailable: [],
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });

    const items: DependencyChangeItem[] = [];
    for (let i = 0; i < 80; i++) {
      items.push({
        id: `f1-${i}`,
        path: "file1/pnpm-lock.yaml",
        line: i + 1,
        ecosystem: "npm",
        name: `pkg-a-${i}`,
        declaredAs: `pkg-a-${i}`,
        displayName: `pkg-a-${i}`,
        section: "lockfile",
        change: "added",
        origin: "lockfile",
        spec: "1.0.0",
        previousSpec: null,
        version: "1.0.0",
        previousVersion: null,
        versionSource: "lockfile",
        lockfile: "file1/pnpm-lock.yaml",
        lookup: { ecosystem: "npm", name: `pkg-a-${i}`, version: "1.0.0", range: "1.0.0" },
        previousLookup: null,
        signals: [],
      });
    }
    for (let i = 0; i < 70; i++) {
      items.push({
        id: `f2-${i}`,
        path: "file2/pnpm-lock.yaml",
        line: i + 1,
        ecosystem: "npm",
        name: `pkg-b-${i}`,
        declaredAs: `pkg-b-${i}`,
        displayName: `pkg-b-${i}`,
        section: "lockfile",
        change: "added",
        origin: "lockfile",
        spec: "1.0.0",
        previousSpec: null,
        version: "1.0.0",
        previousVersion: null,
        versionSource: "lockfile",
        lockfile: "file2/pnpm-lock.yaml",
        lookup: { ecosystem: "npm", name: `pkg-b-${i}`, version: "1.0.0", range: "1.0.0" },
        previousLookup: null,
        signals: [],
      });
    }

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);

    renderHook(() => useDependencyScreens(items), { wrapper });

    await waitFor(() => {
      expect(postBodies.length).toBe(2);
    });

    const b1 = postBodies[0];
    const b2 = postBodies[1];
    expect(isRecord(b1) && Array.isArray(b1.items) ? b1.items.length : 0).toBe(100);
    expect(isRecord(b2) && Array.isArray(b2.items) ? b2.items.length : 0).toBe(50);
  });

  it("stale lookup screen does not suppress refresh", async () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    const fetcher = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            screens: [
              {
                signals: [
                  {
                    kind: "malicious",
                    level: "alert",
                    text: "Malicious",
                    detail: null,
                  },
                ],
                unavailable: [],
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetcher);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const item: DependencyChangeItem = {
      id: "lock-stale",
      path: "pnpm-lock.yaml",
      line: 4,
      ecosystem: "npm",
      name: "test-pkg",
      declaredAs: "test-pkg",
      displayName: "test-pkg",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: {
        ecosystem: "npm",
        name: "test-pkg",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: false,
      },
      previousLookup: null,
      signals: [],
    };
    const quiet = { signals: [], unavailable: [] };
    client.setQueryData(
      dependencyScreenBatchKey(fixtureRef, [item]),
      { screens: [quiet] },
      {
        updatedAt: Date.now() - 24 * 60 * 60 * 1000,
      },
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    renderHook(() => useDependencyScreens([item]), { wrapper });
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
  });

  it("a lookup with install scripts does not reuse an earlier quiet screen", async () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    const fetcher = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            screens: [
              {
                signals: [
                  {
                    kind: "install-scripts",
                    level: "caution",
                    text: "Install script",
                    detail: null,
                  },
                ],
                unavailable: [],
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetcher);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const item = {
      id: "lock-1",
      path: "pnpm-lock.yaml",
      line: 4,
      ecosystem: "npm" as const,
      name: "test-pkg",
      declaredAs: "test-pkg",
      displayName: "test-pkg",
      section: "lockfile",
      change: "added" as const,
      origin: "lockfile" as const,
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile" as const,
      lockfile: "pnpm-lock.yaml",
      lookup: {
        ecosystem: "npm",
        name: "test-pkg",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: false,
      },
      previousLookup: null,
      signals: [],
    };
    const quiet = { signals: [], unavailable: [] };
    client.setQueryData(dependencyScreenBatchKey(fixtureRef, [item]), { screens: [quiet] });
    const withScripts = {
      ...item,
      id: "with-scripts",
      lookup: { ...item.lookup, installScripts: true },
    };
    const items = [withScripts];
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const hook = renderHook(() => useDependencyScreens(items), { wrapper });
    await waitFor(() =>
      expect(
        hook.result.current
          .screenState(withScripts)
          .screen?.signals.some((s) => s.kind === "install-scripts"),
      ).toBe(true),
    );
  });

  it("mounted screen refetches after cache invalidation", async () => {
    resetUi({ pr: fixtureRef, routeSettled: true, showDependencyInsights: true });
    let calls = 0;
    const quiet = { signals: [], unavailable: [] };
    const bad = {
      signals: [
        { kind: "malicious" as const, level: "alert" as const, text: "Malicious", detail: null },
      ],
      unavailable: [],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        calls++;
        return Promise.resolve(
          new Response(JSON.stringify({ screens: [calls === 1 ? quiet : bad] }), {
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const item: DependencyChangeItem = {
      id: "lock-refetch",
      path: "pnpm-lock.yaml",
      line: 4,
      ecosystem: "npm",
      name: "test-pkg",
      declaredAs: "test-pkg",
      displayName: "test-pkg",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: { ecosystem: "npm", name: "test-pkg", version: "1.0.0", range: "1.0.0" },
      previousLookup: null,
      signals: [],
    };
    const items = [item];
    const hook = renderHook(() => useDependencyScreens(items), { wrapper });
    await waitFor(() => expect(hook.result.current.screenState(item).screen).toEqual(quiet));
    await act(async () => {
      await client.invalidateQueries({ queryKey: dependencyScreenBatchKey(fixtureRef, items) });
    });
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() => expect(hook.result.current.screenState(item).screen).toEqual(bad));
  });

  it("mounted screen refreshes on focus after its stale time", async () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    let calls = 0;
    const quiet = { signals: [], unavailable: [] };
    const bad = {
      signals: [
        { kind: "malicious" as const, level: "alert" as const, text: "Malicious", detail: null },
      ],
      unavailable: [],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        calls++;
        return Promise.resolve(
          new Response(JSON.stringify({ screens: [calls === 1 ? quiet : bad] }), {
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const item: DependencyChangeItem = {
      id: "lock-focus",
      path: "pnpm-lock.yaml",
      line: 4,
      ecosystem: "npm",
      name: "test-pkg",
      declaredAs: "test-pkg",
      displayName: "test-pkg",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: { ecosystem: "npm", name: "test-pkg", version: "1.0.0", range: "1.0.0" },
      previousLookup: null,
      signals: [],
    };
    const hook = renderHook(() => useDependencyScreens([item]), { wrapper });
    await waitFor(() => expect(hook.result.current.screenState(item).screen).toEqual(quiet));
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 11 * 60 * 1000);
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(calls).toBe(2));
  });
});
