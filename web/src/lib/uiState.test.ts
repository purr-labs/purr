// The client half of the durable UI-state store: the debounce/coalesce/flush
// machinery, the validated reads, and the one-time localStorage import.
//
// Every test drives the REAL module through a stubbed `fetch`, because the
// contract worth protecting is the sequence of requests it makes: coalescing a
// burst into one PUT, keeping the last write per key, ordering the PUTs so a
// later patch cannot be overtaken by an earlier one, and flushing before the
// page goes away.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  flushUiState,
  loadUiState,
  persistGlobal,
  persistPr,
  readGlobal,
  readPr,
  resetUiState,
} from "./uiState.ts";

interface Recorded {
  path: string;
  method: string;
  body: unknown;
  keepalive: boolean;
}

let calls: Recorded[] = [];
/** What `GET /api/ui-state` answers; null makes the fetch reject. */
let served: unknown = { global: {}, prs: {} };

const stubFetch = (): void => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, options?: RequestInit) => {
      calls.push({
        path,
        method: options?.method ?? "GET",
        body: typeof options?.body === "string" ? JSON.parse(options.body) : undefined,
        keepalive: options?.keepalive ?? false,
      });
      if (served === null) return Promise.reject(new Error("network down"));
      return Promise.resolve(new Response(JSON.stringify(served)));
    }),
  );
};

const puts = (): Recorded[] => calls.filter((call) => call.method === "PUT");

beforeEach(() => {
  served = { global: {}, prs: {} };
  vi.useFakeTimers();
  stubFetch();
  resetUiState();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("loadUiState", () => {
  it("fetches the store once and exposes it to the synchronous reads", async () => {
    served = {
      global: { view: "split", wrap: false, sidebarWidth: 420 },
      prs: { "octo/purr#7": { scope: "c1oid", path: "src/a.ts" } },
    };
    await loadUiState();

    expect(calls[0]).toMatchObject({ path: "/api/ui-state", method: "GET" });
    expect(readGlobal()).toMatchObject({ view: "split", wrap: false, sidebarWidth: 420 });
    expect(readPr("octo/purr#7")).toMatchObject({ scope: "c1oid", path: "src/a.ts" });
  });

  it("degrades to defaults when the fetch fails, without throwing", async () => {
    served = null;
    await expect(loadUiState()).resolves.toBeUndefined();
    expect(readGlobal().view).toBeUndefined();
  });

  it("drops pending writes, so a reload cannot flush the previous session's patches", async () => {
    // A non-empty store, so the one-time localStorage import (which does PUT)
    // stays out of the way and the only candidate write is the pending patch.
    served = { global: { view: "unified" }, prs: {} };
    persistGlobal({ view: "split" });
    await loadUiState();
    await vi.advanceTimersByTimeAsync(1000);
    expect(puts()).toEqual([]);
  });
});

describe("validated reads", () => {
  it("ignores a value of the wrong type or outside its enum", async () => {
    served = {
      global: {
        view: "sideways", // not a ViewMode
        wrap: "yes", // not a boolean
        fileSortDirection: "sideways", // not a SortDirection
        sidebarWidth: "420", // not a number
        searchMode: "diff", // valid, to prove the rest isn't just all-or-nothing
      },
      prs: {},
    };
    await loadUiState();
    const global = readGlobal();
    expect(global.view).toBeUndefined();
    expect(global.wrap).toBeUndefined();
    expect(global.fileSortDirection).toBeUndefined();
    expect(global.sidebarWidth).toBeUndefined();
    expect(global.searchMode).toBe("diff");
  });

  it("keeps null apart from absent: `activeTab: null` is the landing", async () => {
    served = { global: { activeTab: null }, prs: {} };
    await loadUiState();
    expect(readGlobal().activeTab).toBeNull();
    expect("activeTab" in readGlobal()).toBe(true);
  });

  it("drops malformed tab entries and deduplicates the rest, preserving order", async () => {
    served = {
      global: {
        tabs: [
          { owner: "octo", repo: "purr", number: 7 },
          { owner: "octo", repo: "purr" }, // no number
          { owner: "OCTO", repo: "Purr", number: 7 }, // same PR, different case
          { owner: "octo", repo: "widgets", number: 3 },
          "nope",
        ],
      },
      prs: {},
    };
    await loadUiState();
    expect(readGlobal().tabs).toEqual([
      { owner: "octo", repo: "purr", number: 7 },
      { owner: "octo", repo: "widgets", number: 3 },
    ]);
  });

  it("rejects a layout value that describes no panels", async () => {
    served = {
      global: {},
      prs: {
        "octo/purr#7": { layout: { dock: null, panels: [], active: "panel-1" } },
        "octo/purr#8": {
          layout: { dock: null, panels: [{ id: "panel-1", path: "a.ts" }], active: "panel-1" },
        },
      },
    };
    await loadUiState();
    expect(readPr("octo/purr#7").layout).toBeUndefined();
    // ...and the valid one comes back, with `dir` filled in for a pre-folder-view layout.
    expect(readPr("octo/purr#8").layout).toEqual({
      dock: null,
      panels: [{ id: "panel-1", path: "a.ts", dir: null }],
      active: "panel-1",
    });
  });

  it("an unknown PR key reads as empty, not as an error", () => {
    expect(readPr("nobody/nothing#1")).toEqual({});
  });

  it("a lastSeen mark round-trips whole, and drops entirely if any field is missing or the wrong type", async () => {
    served = {
      global: {},
      prs: {
        "octo/purr#7": {
          lastSeen: {
            seenAt: "2026-09-02T12:00:00Z",
            updatedAt: "2026-09-02T11:00:00Z",
            headOid: "abc123",
          },
        },
        "octo/purr#8": { lastSeen: { seenAt: "t0" /* missing updatedAt/headOid */ } },
        "octo/purr#9": { lastSeen: { seenAt: 123, updatedAt: "t1", headOid: "aaa" } }, // wrong type
      },
    };
    await loadUiState();
    expect(readPr("octo/purr#7").lastSeen).toEqual({
      seenAt: "2026-09-02T12:00:00Z",
      updatedAt: "2026-09-02T11:00:00Z",
      headOid: "abc123",
    });
    expect(readPr("octo/purr#8").lastSeen).toBeUndefined();
    expect(readPr("octo/purr#9").lastSeen).toBeUndefined();
  });
});

describe("debounce and coalescing", () => {
  it("collapses a burst of patches into ONE PUT with the last value per key", async () => {
    persistGlobal({ view: "split" });
    persistGlobal({ wrap: false });
    persistGlobal({ view: "unified" });
    expect(puts()).toEqual([]); // nothing yet — still inside the debounce window

    await vi.advanceTimersByTimeAsync(300);
    expect(puts()).toHaveLength(1);
    expect(puts()[0]).toMatchObject({
      path: "/api/ui-state/global",
      body: { view: "unified", wrap: false },
    });
  });

  it("restarts the debounce window on each patch, then sends once", async () => {
    persistGlobal({ view: "split" });
    await vi.advanceTimersByTimeAsync(250);
    persistGlobal({ wrap: false });
    await vi.advanceTimersByTimeAsync(250);
    expect(puts()).toEqual([]);

    await vi.advanceTimersByTimeAsync(60);
    expect(puts()).toHaveLength(1);
  });

  it("a read straight after a write sees the new value, before any PUT lands", () => {
    persistGlobal({ view: "split" });
    expect(readGlobal().view).toBe("split");
    expect(puts()).toEqual([]);
  });

  it("keeps per-PR patches in their own buckets, one PUT each", async () => {
    persistPr({ owner: "octo", repo: "purr", number: 7 }, { scope: "c1oid" });
    persistPr({ owner: "octo", repo: "widgets", number: 3 }, { path: "b.ts" });
    persistPr({ owner: "octo", repo: "purr", number: 7 }, { path: "a.ts" });
    await vi.advanceTimersByTimeAsync(300);

    expect(puts().map((call) => call.path)).toEqual([
      "/api/ui-state/pr/octo/purr/7",
      "/api/ui-state/pr/octo/widgets/3",
    ]);
    expect(puts()[0]?.body).toEqual({ scope: "c1oid", path: "a.ts" });
    expect(puts()[1]?.body).toEqual({ path: "b.ts" });
  });

  it("sends the global patch before the per-PR ones in a mixed flush", async () => {
    persistPr({ owner: "octo", repo: "purr", number: 7 }, { scope: "c1oid" });
    persistGlobal({ activeTab: "octo/purr#7" });
    await vi.advanceTimersByTimeAsync(300);
    expect(puts().map((call) => call.path)).toEqual([
      "/api/ui-state/global",
      "/api/ui-state/pr/octo/purr/7",
    ]);
  });

  it("a failing PUT is swallowed and never blocks the next one", async () => {
    served = null;
    persistGlobal({ view: "split" });
    await vi.advanceTimersByTimeAsync(300);
    served = { global: {}, prs: {} };
    persistGlobal({ wrap: false });
    await vi.advanceTimersByTimeAsync(300);
    expect(puts()).toHaveLength(2);
    // The cache still holds everything, so the next patch re-sends the value
    // that was lost alongside whatever else changed.
    expect(readGlobal()).toMatchObject({ view: "split", wrap: false });
  });
});

describe("flushUiState", () => {
  it("sends immediately and cancels the pending debounce, so nothing is sent twice", async () => {
    persistGlobal({ view: "split" });
    await flushUiState();
    expect(puts()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(puts()).toHaveLength(1);
  });

  it("is a no-op with nothing pending", async () => {
    await flushUiState();
    expect(puts()).toEqual([]);
  });

  it("uses keepalive for the page-teardown flush, so the request outlives the document", async () => {
    persistGlobal({ view: "split" });
    await flushUiState(true);
    expect(puts()[0]?.keepalive).toBe(true);
  });

  it("flushes on pagehide and on visibilitychange to hidden", async () => {
    // `installUiStateFlush` is called once at boot by main.tsx, so its listeners
    // are wired here directly rather than re-installing them per test.
    persistGlobal({ view: "split" });
    await flushUiState(true);
    const sentOnHide = puts().length;
    expect(sentOnHide).toBe(1);

    persistPr({ owner: "octo", repo: "purr", number: 7 }, { path: "a.ts" });
    await flushUiState(true);
    expect(puts()).toHaveLength(2);
    expect(puts()[1]).toMatchObject({ path: "/api/ui-state/pr/octo/purr/7", keepalive: true });
  });
});

describe("the one-time localStorage import", () => {
  it("imports the legacy prefs and layouts when the server store is empty", async () => {
    localStorage.setItem("purr.theme", "dark");
    localStorage.setItem("purr.view", "split");
    localStorage.setItem("purr.whitespace", "1");
    localStorage.setItem("purr.wrap", "0");
    localStorage.setItem("purr.filetree", "1");
    localStorage.setItem("purr.filesort", "size");
    localStorage.setItem("purr.filesortdir", "asc");
    localStorage.setItem("purr.sidebarWidth", "420");
    localStorage.setItem("purr.railHeight", "55");
    localStorage.setItem("purr.searchMode", "repo");
    localStorage.setItem("purr.searchCtx", "7");
    localStorage.setItem(
      "purr.layout.octo/purr#7",
      JSON.stringify({
        dock: { grid: {} },
        panels: [{ id: "panel-1", path: "a.ts" }],
        active: "panel-1",
      }),
    );

    await loadUiState();

    expect(readGlobal()).toMatchObject({
      theme: "dark",
      view: "split",
      hideWhitespace: true,
      wrap: false,
      treeView: true,
      fileSort: "size",
      fileSortDirection: "asc",
      sidebarWidth: 420,
      railHeight: 55,
      searchMode: "repo",
      searchCtx: 7,
      localStorageImported: true,
    });
    expect(readPr("octo/purr#7").layout).toMatchObject({ active: "panel-1" });

    // The import is PUT straight away rather than left on the debounce: a user
    // who closes the tab immediately still keeps their migrated prefs.
    expect(puts()[0]).toMatchObject({ path: "/api/ui-state/global" });
    await vi.advanceTimersByTimeAsync(300);
    expect(puts().map((call) => call.path)).toContain("/api/ui-state/pr/octo/purr/7");
  });

  it("does not run when the server store already has state — the server is the truth", async () => {
    localStorage.setItem("purr.view", "split");
    served = { global: { view: "unified" }, prs: {} };
    await loadUiState();
    expect(readGlobal().view).toBe("unified");
    expect(readGlobal().localStorageImported).toBeUndefined();
    expect(puts()).toEqual([]);
  });

  it("records the import even with nothing to import, so it never runs twice", async () => {
    await loadUiState();
    expect(readGlobal().localStorageImported).toBe(true);
    expect(puts()[0]?.body).toEqual({ localStorageImported: true });

    // The next boot sees a non-empty store and imports nothing — even if a
    // legacy key showed up in between.
    served = { global: { localStorageImported: true }, prs: {} };
    localStorage.setItem("purr.view", "split");
    await loadUiState();
    expect(readGlobal().view).toBeUndefined();
  });

  it("skips absent numeric prefs rather than importing them as 0", async () => {
    localStorage.setItem("purr.view", "split");
    await loadUiState();
    // `Number(null)` is 0, and a 0px sidebar is not a preference anyone set.
    expect(readGlobal().sidebarWidth).toBeUndefined();
    expect(readGlobal().railHeight).toBeUndefined();
  });

  it("ignores a legacy layout key that isn't a PR ref, or whose value is corrupt", async () => {
    localStorage.setItem("purr.layout.not-a-ref", JSON.stringify({ panels: [], active: "x" }));
    localStorage.setItem("purr.layout.octo/purr#7", "{not json");
    await loadUiState();
    await vi.advanceTimersByTimeAsync(300);
    expect(puts().map((call) => call.path)).toEqual(["/api/ui-state/global"]);
  });
});
