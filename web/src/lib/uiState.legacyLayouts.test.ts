// The one-time localStorage import's per-PR layouts: saved under `owner/repo#n` text, which only
// the server reads, so each goes through `POST /api/prs/resolve` and lands under the locator the
// answer names.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadUiState, readPr, resetUiState, restoreUiStateTransport } from "./uiState.ts";

interface Recorded {
  path: string;
  method: string;
  body: unknown;
}

let calls: Recorded[] = [];
/** What `GET /api/ui-state` answers. */
let served: unknown = { global: {}, prs: {} };
/** What `POST /api/prs/resolve` answers, by the text asked about. */
let resolved: Record<string, unknown> = {};
/** When set, `POST /api/prs/resolve` answers 503: the server could not read the text now. */
let resolveDown = false;

const LAYOUT = {
  dock: { grid: {} },
  panels: [{ id: "panel-1", path: "a.ts" }],
  active: "panel-1",
};

beforeEach(() => {
  served = { global: {}, prs: {} };
  resolved = {};
  resolveDown = false;
  calls = [];
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, options?: RequestInit) => {
      const body: unknown =
        typeof options?.body === "string" ? JSON.parse(options.body) : undefined;
      calls.push({ path, method: options?.method ?? "GET", body });
      if (path === "/api/prs/resolve" && resolveDown) {
        return Promise.resolve(new Response("{}", { status: 503 }));
      }
      if (path === "/api/prs/resolve") {
        const text =
          typeof body === "object" && body !== null && "text" in body ? String(body.text) : "";
        const answer = resolved[text] ?? { ref: null, refusal: "not-a-pr", reason: "no" };
        return Promise.resolve(new Response(JSON.stringify(answer)));
      }
      return Promise.resolve(new Response(JSON.stringify(served)));
    }),
  );
  resetUiState();
  restoreUiStateTransport();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const ref = (locator: string) => ({
  ref: { locator, repoPath: "octo/purr", repoName: "purr", number: 7 },
});

describe("legacy layouts", () => {
  it("lands each layout under the locator the server resolves its text to", async () => {
    localStorage.setItem("purr.layout.octo/purr#7", JSON.stringify(LAYOUT));
    resolved = { "octo/purr#7": ref("L7") };

    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);

    expect(calls.filter((call) => call.path === "/api/prs/resolve").map((c) => c.body)).toEqual([
      { text: "octo/purr#7" },
    ]);
    expect(readPr("L7").layout).toMatchObject({ active: "panel-1" });
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.path)).toEqual([
      "/api/ui-state/global",
      `/api/ui-state/pr/${encodeURIComponent("L7")}`,
    ]);
  });

  it("leaves a layout whose text names no PR, or whose value is corrupt", async () => {
    localStorage.setItem("purr.layout.not-a-ref", JSON.stringify(LAYOUT));
    localStorage.setItem("purr.layout.octo/purr#8", "{not json");
    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);
    expect(calls.filter((call) => call.path === "/api/prs/resolve").map((c) => c.body)).toEqual([
      { text: "not-a-ref" },
    ]);
    // The server answered for it (no PR): nothing to place, and nothing left to try again.
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([
      { legacyLayoutsImported: true },
    ]);
  });

  it("never overwrites a layout the PR already has", async () => {
    localStorage.setItem("purr.layout.octo/purr#7", JSON.stringify(LAYOUT));
    resolved = { "octo/purr#7": ref("L7") };
    const kept = { ...LAYOUT, panels: [{ id: "panel-1", path: "kept.ts" }] };
    served = { global: {}, prs: { L7: { layout: kept } } };
    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);
    expect(readPr("L7").layout).toMatchObject({ panels: [{ path: "kept.ts" }] });
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.path)).toEqual([
      "/api/ui-state/global",
    ]);
  });

  it("tries again on the next boot when the first reading failed, though the prefs landed", async () => {
    localStorage.setItem("purr.view", "split");
    localStorage.setItem("purr.layout.octo/purr#7", JSON.stringify(LAYOUT));
    resolved = { "octo/purr#7": ref("L7") };
    const puts = () => calls.filter((call) => call.method === "PUT");

    resolveDown = true;
    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);
    expect(readPr("L7").layout).toBeUndefined();
    // Everything the first boot wrote to the global bucket, as the server now holds it.
    const firstGlobal: Record<string, unknown> = {};
    for (const call of puts()) {
      if (call.path === "/api/ui-state/global" && typeof call.body === "object" && call.body) {
        Object.assign(firstGlobal, call.body);
      }
    }
    expect(firstGlobal).toEqual({ view: "split" });

    // The next boot reads back the prefs the first one wrote: the store is no longer empty.
    resetUiState();
    restoreUiStateTransport();
    calls = [];
    resolveDown = false;
    served = { global: firstGlobal, prs: {} };
    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);
    expect(readPr("L7").layout).toMatchObject({ active: "panel-1" });
    expect(puts().map((call) => call.body)).toContainEqual({ legacyLayoutsImported: true });

    // Once every layout is placed, later boots ask the server nothing.
    resetUiState();
    restoreUiStateTransport();
    calls = [];
    served = { global: { ...firstGlobal, legacyLayoutsImported: true }, prs: {} };
    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);
    expect(calls.filter((call) => call.path === "/api/prs/resolve")).toEqual([]);
  });
});
