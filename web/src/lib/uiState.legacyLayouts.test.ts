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
/** When set, a PR bucket's PUT answers 503: the layout is not stored. */
let prPutDown = false;

const LAYOUT = {
  dock: { grid: {} },
  panels: [{ id: "panel-1", path: "a.ts" }],
  active: "panel-1",
};

beforeEach(() => {
  served = { global: {}, prs: {} };
  resolved = {};
  resolveDown = false;
  prPutDown = false;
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
      if (path.startsWith("/api/ui-state/pr/") && prPutDown) {
        return Promise.resolve(new Response("{}", { status: 503 }));
      }
      if (options?.method === "PUT") return Promise.resolve(new Response("{}"));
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
  ref: { locator, repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
});

const puts = () => calls.filter((call) => call.method === "PUT");
const resolves = () => calls.filter((call) => call.path === "/api/prs/resolve");
const settled = (): unknown => JSON.parse(localStorage.getItem("purr.layoutsImported") ?? "[]");

/** A relaunch of the window on the same origin, the server now holding `next`. */
const reboot = async (next: unknown): Promise<void> => {
  resetUiState();
  restoreUiStateTransport();
  calls = [];
  served = next;
  await loadUiState();
  await vi.advanceTimersByTimeAsync(300);
};

describe("legacy layouts", () => {
  it("lands each layout under the locator the server resolves its text to", async () => {
    localStorage.setItem("purr.layout.octo/purr#7", JSON.stringify(LAYOUT));
    resolved = { "octo/purr#7": ref("L7") };

    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);

    expect(resolves().map((c) => c.body)).toEqual([{ text: "octo/purr#7" }]);
    expect(readPr("L7").layout).toMatchObject({ active: "panel-1" });
    expect(puts().map((call) => [call.path, call.body])).toEqual([
      [
        `/api/ui-state/pr/${encodeURIComponent("L7")}`,
        { layout: expect.objectContaining({ active: "panel-1" }) },
      ],
    ]);
    expect(settled()).toEqual(["octo/purr#7"]);
  });

  it("leaves a layout whose text names no PR, or whose value is corrupt", async () => {
    localStorage.setItem("purr.layout.not-a-ref", JSON.stringify(LAYOUT));
    localStorage.setItem("purr.layout.octo/purr#8", "{not json");
    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);
    expect(resolves().map((c) => c.body)).toEqual([{ text: "not-a-ref" }]);
    // The server answered for it (no PR): nothing to place, and nothing left to try again.
    expect(puts()).toEqual([]);
    expect(settled()).toEqual(["not-a-ref"]);
  });

  it("never overwrites a layout the PR already has", async () => {
    localStorage.setItem("purr.layout.octo/purr#7", JSON.stringify(LAYOUT));
    resolved = { "octo/purr#7": ref("L7") };
    const kept = { ...LAYOUT, panels: [{ id: "panel-1", path: "kept.ts" }] };
    served = { global: {}, prs: { L7: { layout: kept } } };
    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);
    expect(readPr("L7").layout).toMatchObject({ panels: [{ path: "kept.ts" }] });
    expect(puts()).toEqual([]);
    expect(settled()).toEqual(["octo/purr#7"]);
  });

  it("tries again on the next boot when the first reading failed, though the prefs landed", async () => {
    localStorage.setItem("purr.view", "split");
    localStorage.setItem("purr.layout.octo/purr#7", JSON.stringify(LAYOUT));
    resolved = { "octo/purr#7": ref("L7") };

    resolveDown = true;
    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);
    expect(readPr("L7").layout).toBeUndefined();
    expect(puts().map((call) => [call.path, call.body])).toEqual([
      ["/api/ui-state/global", { view: "split" }],
    ]);
    expect(settled()).toEqual([]);

    // The next boot reads back the prefs the first one wrote: the store is no longer empty.
    resolveDown = false;
    await reboot({ global: { view: "split" }, prs: {} });
    expect(readPr("L7").layout).toMatchObject({ active: "panel-1" });
    expect(settled()).toEqual(["octo/purr#7"]);

    // Once every layout is settled, later boots ask the server nothing.
    await reboot({ global: { view: "split" }, prs: { L7: { layout: LAYOUT } } });
    expect(resolves()).toEqual([]);
  });

  it("settles nothing while the layout's write fails, and lands it on the next boot", async () => {
    localStorage.setItem("purr.layout.octo/purr#7", JSON.stringify(LAYOUT));
    resolved = { "octo/purr#7": ref("L7") };

    prPutDown = true;
    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);
    expect(puts().map((call) => call.path)).toEqual([
      `/api/ui-state/pr/${encodeURIComponent("L7")}`,
    ]);
    expect(settled()).toEqual([]);

    // Relaunched: the server never stored it, and the import writes it again.
    prPutDown = false;
    await reboot({ global: {}, prs: {} });
    expect(puts().map((call) => [call.path, call.body])).toEqual([
      [
        `/api/ui-state/pr/${encodeURIComponent("L7")}`,
        { layout: expect.objectContaining({ active: "panel-1" }) },
      ],
    ]);
    expect(readPr("L7").layout).toMatchObject({ active: "panel-1" });
    expect(settled()).toEqual(["octo/purr#7"]);
  });

  it("imports each origin's own layouts: one origin's import does not stand for another's", async () => {
    localStorage.setItem("purr.layout.octo/purr#7", JSON.stringify(LAYOUT));
    resolved = { "octo/purr#7": ref("L7"), "octo/purr#8": ref("L8") };
    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);
    expect(settled()).toEqual(["octo/purr#7"]);
    // Whatever the first origin wrote to the shared global bucket, as the server now holds it.
    const firstGlobal: Record<string, unknown> = {};
    for (const call of puts()) {
      if (call.path === "/api/ui-state/global" && typeof call.body === "object" && call.body) {
        Object.assign(firstGlobal, call.body);
      }
    }

    // Another origin (another port): its own localStorage, the same server store.
    localStorage.clear();
    const other = { ...LAYOUT, panels: [{ id: "panel-1", path: "other.ts" }] };
    localStorage.setItem("purr.layout.octo/purr#8", JSON.stringify(other));
    await reboot({ global: firstGlobal, prs: { L7: { layout: LAYOUT } } });
    expect(puts().map((call) => [call.path, call.body])).toEqual([
      [
        `/api/ui-state/pr/${encodeURIComponent("L8")}`,
        {
          layout: expect.objectContaining({
            panels: [expect.objectContaining({ path: "other.ts" })],
          }),
        },
      ],
    ]);
    expect(settled()).toEqual(["octo/purr#8"]);
  });
});
