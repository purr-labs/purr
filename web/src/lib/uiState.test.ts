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
  persistSession,
  readBootWhitespaceMode,
  readGlobal,
  readSession,
  readPr,
  installUiStateFlush,
  resetUiState,
  restoreUiStateTransport,
  setUiStateErrorReporter,
  setUiStateTransport,
} from "./uiState.ts";
import { GITHUB_CAPABILITIES } from "../test/fixtures.tsx";
import { scoped } from "../test/scopes.ts";

interface Recorded {
  path: string;
  method: string;
  body: unknown;
  keepalive: boolean;
  signal: AbortSignal | null | undefined;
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
        signal: options?.signal,
      });
      if (served === null) return Promise.reject(new Error("network down"));
      return Promise.resolve(new Response(JSON.stringify(served)));
    }),
  );
};

const puts = (): Recorded[] => calls.filter((call) => call.method === "PUT");

/** A Dockview-blob stand-in past the server's per-value cap. */
const HUGE_LAYOUT = {
  dock: null,
  panels: [{ id: "panel-1", path: "x".repeat(200), dir: null }],
  active: "panel-1",
};

/** A promise plus its resolver, for holding a request open in the middle of a test. */
const deferred = (): { promise: Promise<void>; release: () => void } => {
  const resolvers: (() => void)[] = [];
  const promise = new Promise<void>((resolve) => resolvers.push(resolve));
  return { promise, release: () => resolvers.forEach((resolve) => resolve()) };
};

beforeEach(() => {
  served = { global: {}, prs: {} };
  vi.useFakeTimers();
  stubFetch();
  resetUiState();
  // setup.ts disables the write transport for every test in the suite (see
  // test/persistenceIsolation.test.ts for why). This file is the one that is
  // ABOUT the writes, so it opts back in; the setup disables it again for
  // whatever runs next.
  restoreUiStateTransport();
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
      prs: { L7: { scope: "c1oid", path: "src/a.ts" } },
    };
    await loadUiState();

    expect(calls[0]).toMatchObject({ path: "/api/ui-state", method: "GET" });
    expect(readGlobal()).toMatchObject({ view: "split", wrap: false, sidebarWidth: 420 });
    expect(readPr("L7")).toMatchObject({ scope: "c1oid", path: "src/a.ts" });
  });

  it("round-trips the sidebar split percent", async () => {
    served = { global: { sidebarSplit: 55 }, prs: {} };
    await loadUiState();
    expect(readGlobal()).toMatchObject({ sidebarSplit: 55 });
  });

  it("reads artifactPreviewByDefault as a boolean only", async () => {
    served = { global: { artifactPreviewByDefault: true }, prs: {} };
    await loadUiState();
    expect(readGlobal().artifactPreviewByDefault).toBe(true);
    served = { global: { artifactPreviewByDefault: "yes" }, prs: {} };
    resetUiState();
    await loadUiState();
    expect(readGlobal().artifactPreviewByDefault).toBeUndefined();
  });

  it("fetches /api/whitespace-mode on boot and exposes it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string) => {
        if (path === "/api/whitespace-mode") {
          return Promise.resolve(new Response(JSON.stringify({ mode: "hidden" })));
        }
        return Promise.resolve(new Response(JSON.stringify({ global: {}, prs: {} })));
      }),
    );
    await loadUiState();
    expect(readBootWhitespaceMode()).toBe("hidden");
  });

  it("?whitespace=1 URL parameter calls the setter to enable hidden whitespace", async () => {
    const originalUrl = window.location.href;
    try {
      window.history.replaceState(null, "", "/?whitespace=1");
      const recorded: { path: string; method: string; body?: unknown }[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string, options?: RequestInit) => {
          recorded.push({
            path,
            method: options?.method ?? "GET",
            body: typeof options?.body === "string" ? JSON.parse(options.body) : undefined,
          });
          if (path === "/api/whitespace-mode" && options?.method === "PUT") {
            return Promise.resolve(new Response(JSON.stringify({ mode: "hidden" })));
          }
          return Promise.resolve(new Response(JSON.stringify({ global: {}, prs: {} })));
        }),
      );
      await loadUiState();
      const put = recorded.find((r) => r.path === "/api/whitespace-mode" && r.method === "PUT");
      expect(put).toBeDefined();
      expect(put?.body).toEqual({ mode: "hidden" });
      expect(readBootWhitespaceMode()).toBe("hidden");
    } finally {
      window.history.replaceState(null, "", originalUrl);
    }
  });

  it("?whitespace=1 adopts the mode the PUT answers (a stub answering shown leaves boot mode shown)", async () => {
    const originalUrl = window.location.href;
    try {
      window.history.replaceState(null, "", "/?whitespace=1");
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string, options?: RequestInit) => {
          if (path === "/api/whitespace-mode" && options?.method === "PUT") {
            return Promise.resolve(new Response(JSON.stringify({ mode: "shown" })));
          }
          if (path === "/api/whitespace-mode") {
            return Promise.resolve(new Response(JSON.stringify({ mode: "hidden" })));
          }
          return Promise.resolve(new Response(JSON.stringify({ global: {}, prs: {} })));
        }),
      );
      await loadUiState();
      expect(readBootWhitespaceMode()).toBe("shown");
    } finally {
      window.history.replaceState(null, "", originalUrl);
    }
  });

  it("imports the legacy sidebar split pref", async () => {
    localStorage.setItem("purr.sidebarSplit", "55");
    await loadUiState();
    expect(readGlobal()).toMatchObject({ sidebarSplit: 55 });
  });

  it("degrades to defaults when the fetch fails, without throwing", async () => {
    served = null;
    await expect(loadUiState()).resolves.toBeUndefined();
    expect(readGlobal().view).toBeUndefined();
  });

  it("passes an abort signal, so a stalled server cannot hold the first paint forever", async () => {
    await loadUiState();
    const get = calls.find((call) => call.method === "GET");
    expect(get?.signal).toBeInstanceOf(AbortSignal);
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
        groupByDirectory: "no", // not a boolean
        fileSortDirection: "sideways", // not a SortDirection
        sidebarWidth: "420", // not a number
        searchToggles: { matchCase: true, wholeWord: "yes" }, // not three booleans
        searchMode: "diff", // valid, to prove the rest isn't just all-or-nothing
        lightTheme: "nonsense", // not a LightFamilyId
        darkTheme: "paper", // a real family id, but a LIGHT one — not a DarkFamilyId
      },
      prs: {},
    };
    await loadUiState();
    const global = readGlobal();
    expect(global.view).toBeUndefined();
    expect(global.wrap).toBeUndefined();
    expect(global.groupByDirectory).toBeUndefined();
    expect(global.fileSortDirection).toBeUndefined();
    expect(global.sidebarWidth).toBeUndefined();
    expect(global.searchToggles).toBeUndefined();
    expect(global.searchMode).toBe("diff");
    expect(global.lightTheme).toBeUndefined();
    expect(global.darkTheme).toBeUndefined();
  });

  it("keeps the discussion as a search mode, and no unknown one", async () => {
    served = { global: { searchMode: "discussion" }, prs: {} };
    await loadUiState();
    expect(readGlobal().searchMode).toBe("discussion");
    served = { global: { searchMode: "issues" }, prs: {} };
    await loadUiState();
    expect(readGlobal().searchMode).toBeUndefined();
  });

  it("accepts valid theme family picks", async () => {
    served = { global: { lightTheme: "frost", darkTheme: "nord" }, prs: {} };
    await loadUiState();
    expect(readGlobal()).toMatchObject({ lightTheme: "frost", darkTheme: "nord" });
  });

  it("keeps null apart from absent: `activeTab: null` is the landing", async () => {
    served = { global: {}, prs: {}, session: { activeTab: null } };
    await loadUiState();
    expect(readSession().activeTab).toBeNull();
    expect("activeTab" in readSession()).toBe(true);
  });

  it("drops malformed tab entries and deduplicates the rest, preserving order", async () => {
    served = {
      global: {},
      prs: {},
      session: {
        tabs: [
          { locator: "L7", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
          { locator: "L7", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo" }, // no number
          { repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 }, // no locator
          { locator: "", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 }, // empty locator
          { locator: "L7", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 }, // same locator again
          {
            locator: "L3",
            repoPath: "octo/widgets",
            repoName: "widgets",
            repoOwner: "octo",
            number: 3,
          },
          "nope",
        ],
      },
    };
    await loadUiState();
    expect(readSession().tabs).toEqual([
      { locator: "L7", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
      {
        locator: "L3",
        repoPath: "octo/widgets",
        repoName: "widgets",
        repoOwner: "octo",
        number: 3,
      },
    ]);
  });

  it("rejects a layout value that describes no panels", async () => {
    served = {
      global: {},
      prs: {
        L7: { layout: { dock: null, panels: [], active: "panel-1" } },
        L8: {
          layout: { dock: null, panels: [{ id: "panel-1", path: "a.ts" }], active: "panel-1" },
        },
      },
    };
    await loadUiState();
    expect(readPr("L7").layout).toBeUndefined();
    // ...and the valid one comes back, with `dir` filled in for a pre-folder-view layout.
    expect(readPr("L8").layout).toEqual({
      version: 2,
      dock: null,
      panels: [{ id: "panel-1", path: "a.ts", dir: null }],
      active: "panel-1",
    });
  });

  /* ------------------------------------------- tabIdentities (design §4.1) */

  it("round-trips the open tabs' identity snapshots in ONE session PUT", async () => {
    const tabs = [
      { locator: "L7", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
      {
        locator: "L3",
        repoPath: "octo/widgets",
        repoName: "widgets",
        repoOwner: "octo",
        number: 3,
      },
    ];
    const tabIdentities = {
      L7: {
        title: "Add widgets to the settings modal",
        author: "alice",
        authorIsBot: false,
        state: "OPEN" as const,
        isDraft: false,
        headRefName: "feat/widgets",
        baseRefName: "main",
        updatedAt: "2026-09-02T10:00:00Z",
        asOf: "2026-09-02T11:59:00Z",
      },
      L3: { title: "Rework the gadget rail", asOf: "2026-09-02T11:00:00Z" },
    };
    persistSession({ tabs, activeTab: "L7", tabIdentities });
    await vi.advanceTimersByTimeAsync(400);

    // ONE request, carrying the snapshots ALONGSIDE `tabs` — the whole reason
    // this lives in the session bucket rather than N per-PR buckets.
    expect(puts()).toHaveLength(1);
    expect(puts()[0]?.path).toBe("/api/ui-state/session");
    expect(puts()[0]?.body).toMatchObject({ tabIdentities });

    served = { global: {}, prs: {}, session: { tabs, activeTab: "L7", tabIdentities } };
    await loadUiState();
    expect(readSession().tabIdentities).toEqual(tabIdentities);
  });

  it("an old file with no tabIdentities key reads as undefined, with tabs intact", async () => {
    const tabs = [
      { locator: "L7", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
      {
        locator: "L3",
        repoPath: "octo/widgets",
        repoName: "widgets",
        repoOwner: "octo",
        number: 3,
      },
    ];
    served = { global: {}, prs: {}, session: { tabs, activeTab: "L3" } };
    await loadUiState();
    const session = readSession();
    expect(session.tabIdentities).toBeUndefined();
    expect("tabIdentities" in session).toBe(false);
    expect(session.tabs).toEqual(tabs);
    expect(session.activeTab).toBe("L3");
  });

  it("drops a malformed entry, a bad field, and an entry keyed to a PR that isn't open", async () => {
    served = {
      global: {},
      prs: {},
      session: {
        tabs: [
          { locator: "L7", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
          {
            locator: "L3",
            repoPath: "octo/widgets",
            repoName: "widgets",
            repoOwner: "octo",
            number: 3,
          },
          {
            locator: "L19",
            repoPath: "octo/gadgets",
            repoName: "gadgets",
            repoOwner: "octo",
            number: 9,
          },
        ],
        tabIdentities: {
          L7: { asOf: "2026-09-02T11:00:00Z" }, // no title
          L3: { title: "Kept", asOf: 12345 }, // asOf not a string
          L19: { title: "Kept", asOf: "2026-09-02T11:00:00Z", state: "OPENED" },
          L99: { title: "Not an open tab", asOf: "2026-09-02T11:00:00Z" },
        },
      },
    };
    await loadUiState();
    expect(readSession().tabIdentities).toEqual({
      // The survivor keeps its title and simply has no `state` — invalid = absent.
      L19: { title: "Kept", asOf: "2026-09-02T11:00:00Z" },
    });
  });

  it("reads exactly as today alongside an UNKNOWN future key in the session bucket", async () => {
    // Pins the "old purr reads a new file" argument from the new purr's side:
    // a key this version has never heard of is simply not looked at, and the
    // keys it does know are unaffected.
    const tabs = [
      { locator: "L7", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
    ];
    served = {
      global: {},
      prs: {},
      session: {
        tabs,
        activeTab: "L7",
        tabIdentities: { L7: { title: "Add widgets", asOf: "2026-09-02T11:00:00Z" } },
        somethingFromTheFuture: { whatever: [1, 2, 3] },
      },
    };
    await loadUiState();
    expect(readSession()).toEqual({
      tabs,
      activeTab: "L7",
      tabIdentities: { L7: { title: "Add widgets", asOf: "2026-09-02T11:00:00Z" } },
    });
  });

  it("round-trips scopes, needsAccount, subjectsKey, webLinks and capabilities on saved tabs and ignores invalid values", async () => {
    const validLocal = {
      locator: "testlocal:local:sandbox#1",
      repoPath: "local/sandbox",
      repoName: "sandbox",
      repoOwner: "local",
      number: 1,
      needsAccount: false,
      subjectsKey: "testlocal",
      webLinks: false,
      // A restored local tab still knows what its provider offers before its session answers.
      capabilities: { ...GITHUB_CAPABILITIES, merge: false },
    };
    const validGithub = scoped({
      locator: "github:github.com:octo/purr#7",
      repoPath: "octo/purr",
      repoName: "purr",
      repoOwner: "octo",
      number: 7,
      needsAccount: true,
      subjectsKey: "github",
      webLinks: true,
    });
    const malformed = {
      locator: "github:github.com:octo/purr#8",
      repoPath: "octo/purr",
      repoName: "purr",
      repoOwner: "octo",
      number: 8,
      needsAccount: "yes",
      subjectsKey: "",
      webLinks: 1,
      scopes: { repo: { scope: "repo:github.com/octo/purr", kind: "user", label: "octo/purr" } },
      // A column saved before a capability existed names too few: dropped.
      capabilities: { merge: true },
    };
    served = {
      global: {},
      prs: {},
      session: { tabs: [validLocal, validGithub, malformed], activeTab: validLocal.locator },
    };
    await loadUiState();
    expect(readSession().tabs).toEqual([
      validLocal,
      validGithub,
      {
        locator: "github:github.com:octo/purr#8",
        repoPath: "octo/purr",
        repoName: "purr",
        repoOwner: "octo",
        number: 8,
      },
    ]);
  });

  it("saves tabs without their scopes, which the server adds to each read", async () => {
    const saved = {
      host: "github.com",
      locator: "github:github.com:octo/purr#7",
      repoPath: "octo/purr",
      repoName: "purr",
      repoOwner: "octo",
      number: 7,
    };
    const tab = scoped(saved);
    served = { global: {}, prs: {}, session: { tabs: [tab], activeTab: null } };
    await loadUiState();
    // The strip as it was read: nothing to write.
    persistSession({ tabs: [tab], activeTab: null });
    await vi.runAllTimersAsync();
    expect(puts()).toEqual([]);
    expect(readSession().tabs).toEqual([tab]);
    persistSession({ tabs: [{ ...tab, webLinks: true }] });
    await vi.runAllTimersAsync();
    expect(puts().map((put) => put.body)).toEqual([{ tabs: [{ ...saved, webLinks: true }] }]);
  });

  /* ------------------------------------------------ tabActing (PR 4a) */

  it("tabActing is restored for open tabs only", async () => {
    served = {
      global: {},
      prs: {},
      session: {
        tabs: [
          { locator: "L7", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
          {
            locator: "L3",
            repoPath: "octo/widgets",
            repoName: "widgets",
            repoOwner: "octo",
            number: 3,
          },
          {
            locator: "L19",
            repoPath: "octo/gadgets",
            repoName: "gadgets",
            repoOwner: "octo",
            number: 9,
          },
          {
            locator: "L2",
            repoPath: "octo/levers",
            repoName: "levers",
            repoOwner: "octo",
            number: 2,
          },
          { locator: "L4", repoPath: "octo/crlf", repoName: "crlf", repoOwner: "octo", number: 4 },
          { locator: "L5", repoPath: "octo/wide", repoName: "wide", repoOwner: "octo", number: 5 },
          {
            locator: "L6",
            repoPath: "octo/spaced",
            repoName: "spaced",
            repoOwner: "octo",
            number: 6,
          },
          { locator: "L18", repoPath: "octo/long", repoName: "long", repoOwner: "octo", number: 8 },
        ],
        tabActing: {
          L7: "u-work",
          L3: 42, // not an identity id
          L19: "", // empty: names nobody
          L2: "U_kgDOA1b2c3",
          L99: "u-work", // not an open tab
          // Not header-safe: fetch would throw on X-Purr-Identity.
          L4: "u-work\r\nX-Evil: 1",
          L5: "u-\u0100",
          L6: " u-work",
          L18: "u".repeat(257),
        },
      },
    };
    await loadUiState();
    expect(readSession().tabActing).toEqual({
      L7: "u-work",
      L2: "U_kgDOA1b2c3",
    });
  });

  it("a file without tabActing restores tabs with no remembered identity", async () => {
    const tabs = [
      { locator: "L7", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
    ];
    served = { global: {}, prs: {}, session: { tabs, activeTab: "L7" } };
    await loadUiState();
    const session = readSession();
    expect("tabActing" in session).toBe(false);
    expect(session.tabs).toEqual(tabs);
    // A map that is not a map reads as absent too.
    served = { global: {}, prs: {}, session: { tabs, tabActing: ["u-work"] } };
    await loadUiState();
    expect(readSession().tabActing).toBeUndefined();
  });

  it("reads a PR's comment collapse state, dropping a bad mode and non-boolean overrides", async () => {
    served = {
      global: {},
      prs: {
        L7: { commentsMode: "collapsed", collapsedThreads: { A: true, B: false } },
        L8: { commentsMode: "hidden", collapsedThreads: { A: "yes", B: true } },
        L9: { collapsedThreads: ["A"] },
      },
    };
    await loadUiState();
    expect(readPr("L7")).toMatchObject({
      commentsMode: "collapsed",
      collapsedThreads: { A: true, B: false },
    });
    expect(readPr("L8").commentsMode).toBeUndefined();
    expect(readPr("L8").collapsedThreads).toEqual({ B: true });
    expect(readPr("L9").collapsedThreads).toBeUndefined();
  });

  it("an unknown PR key reads as empty, not as an error", () => {
    expect(readPr("nobody/nothing#1")).toEqual({});
  });

  it("a lastSeen mark round-trips whole, and drops entirely if any field is missing or the wrong type", async () => {
    served = {
      global: {},
      prs: {
        L7: {
          lastSeen: {
            seenAt: "2026-09-02T12:00:00Z",
            updatedAt: "2026-09-02T11:00:00Z",
            headOid: "abc123",
          },
        },
        L8: { lastSeen: { seenAt: "t0" /* missing updatedAt/headOid */ } },
        L9: { lastSeen: { seenAt: 123, updatedAt: "t1", headOid: "aaa" } }, // wrong type
      },
    };
    await loadUiState();
    expect(readPr("L7").lastSeen).toEqual({
      seenAt: "2026-09-02T12:00:00Z",
      updatedAt: "2026-09-02T11:00:00Z",
      headOid: "abc123",
    });
    expect(readPr("L8").lastSeen).toBeUndefined();
    expect(readPr("L9").lastSeen).toBeUndefined();
  });

  it("validates global markdown/svg rendered-vs-raw and image diff modes", async () => {
    served = {
      global: {
        markdownDiffMode: "raw",
        svgDiffMode: "rendered",
        imageDiffMode: "onion-skin",
        imageZoom: "4x",
      },
      prs: {},
    };
    await loadUiState();
    expect(readGlobal()).toMatchObject({
      markdownDiffMode: "raw",
      svgDiffMode: "rendered",
      imageDiffMode: "onion-skin",
      imageZoom: "4x",
    });

    served = {
      global: {
        markdownDiffMode: "bogus",
        svgDiffMode: { "assets/logo.svg": "raw" },
        imageDiffMode: "difference",
        imageZoom: "16x",
      },
      prs: {},
    };
    await loadUiState();
    expect(readGlobal().markdownDiffMode).toBeUndefined();
    expect(readGlobal().svgDiffMode).toBeUndefined();
    expect(readGlobal().imageDiffMode).toBeUndefined();
    expect(readGlobal().imageZoom).toBeUndefined();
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
    persistPr({ locator: "L7" }, { scope: "c1oid" });
    persistPr({ locator: "L3" }, { path: "b.ts" });
    persistPr({ locator: "L7" }, { path: "a.ts" });
    await vi.advanceTimersByTimeAsync(300);

    expect(puts().map((call) => call.path)).toEqual(["/api/ui-state/pr/L7", "/api/ui-state/pr/L3"]);
    expect(puts()[0]?.body).toEqual({ scope: "c1oid", path: "a.ts" });
    expect(puts()[1]?.body).toEqual({ path: "b.ts" });
  });

  it("sends global, then session, then the per-PR patches in a mixed flush", async () => {
    persistPr({ locator: "L7" }, { scope: "c1oid" });
    persistSession({ activeTab: "L7" });
    persistGlobal({ view: "split" });
    await vi.advanceTimersByTimeAsync(300);
    expect(puts().map((call) => call.path)).toEqual([
      "/api/ui-state/global",
      "/api/ui-state/session",
      "/api/ui-state/pr/L7",
    ]);
  });

  it("keeps the session bucket apart from the shared global one", async () => {
    persistSession({ activeTab: "L7" });
    await vi.advanceTimersByTimeAsync(300);
    expect(puts()).toHaveLength(1);
    expect(puts()[0]).toMatchObject({
      path: "/api/ui-state/session",
      body: { activeTab: "L7" },
    });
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

  it("installUiStateFlush really flushes on a dispatched pagehide", async () => {
    installUiStateFlush();
    persistGlobal({ view: "split" });
    expect(puts()).toEqual([]);

    // The handler initiates the request synchronously, so no timer may be
    // advanced here — advancing one would let the ordinary 300ms debounce
    // fire first and the assertion would be about the wrong flush.
    window.dispatchEvent(new Event("pagehide"));
    expect(puts()).toHaveLength(1);
    expect(puts()[0]).toMatchObject({ path: "/api/ui-state/global", keepalive: true });
  });

  it("installUiStateFlush really flushes on visibilitychange to hidden", async () => {
    installUiStateFlush();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      persistPr({ locator: "L7" }, { path: "a.ts" });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(puts()).toHaveLength(1);
      expect(puts()[0]).toMatchObject({ path: "/api/ui-state/pr/L7", keepalive: true });
    } finally {
      visibility.mockRestore();
    }
  });

  it("ignores a visibilitychange that is not to hidden", async () => {
    installUiStateFlush();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      persistGlobal({ view: "split" });
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(50);
      expect(puts()).toEqual([]);
    } finally {
      visibility.mockRestore();
    }
  });

  it("STARTS every teardown request before awaiting any of them", async () => {
    // `keepalive` only protects a request the browser has already begun. The
    // chained path starts request N+1 after N resolves, so on pagehide every PUT
    // after the first never left — the per-PR layout was routinely lost while the
    // global patch ahead of it survived.
    const started: string[] = [];
    const held = deferred();
    setUiStateTransport(async (path) => {
      started.push(path);
      await held.promise;
      return new Response("{}");
    });

    persistGlobal({ view: "split" });
    persistPr({ locator: "L7" }, { path: "a.ts" });
    persistPr({ locator: "L3" }, { path: "b.ts" });
    const flushed = flushUiState(true);

    // All three are in flight while the first is still unresolved.
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(started).toEqual(["/api/ui-state/global", "/api/ui-state/pr/L7", "/api/ui-state/pr/L3"]);
    held.release();
    await flushed;
  });

  it("skips keepalive for a body over the 64KiB cap, rather than guaranteeing rejection", async () => {
    const seen: { path: string; keepalive: boolean; bytes: number }[] = [];
    setUiStateTransport((path, body, keepalive) => {
      seen.push({ path, keepalive, bytes: body.length });
      return Promise.resolve(new Response("{}"));
    });
    // The server allows values up to 128KB; browsers reject keepalive bodies over 64KiB.
    persistPr({ locator: "L7" }, { scope: "x".repeat(70 * 1024) });
    persistGlobal({ view: "split" });
    await flushUiState(true);

    const global = seen.find((entry) => entry.path === "/api/ui-state/global");
    const layout = seen.find((entry) => entry.path.includes("/pr/"));
    expect(global?.keepalive).toBe(true); // small enough — still protected
    expect(layout?.keepalive).toBe(false); // oversized — sent as an ordinary request
    expect(layout?.bytes).toBeGreaterThan(64 * 1024);
  });
});

describe("failed writes", () => {
  it("keeps a patch queued when the server is unreachable, and re-sends it later", async () => {
    let fail = true;
    const paths: string[] = [];
    setUiStateTransport((path) => {
      paths.push(path);
      return fail ? Promise.reject(new Error("down")) : Promise.resolve(new Response("{}"));
    });

    persistGlobal({ view: "split" });
    await vi.advanceTimersByTimeAsync(300);
    expect(paths).toEqual(["/api/ui-state/global"]);

    // The lost patch is still pending, so the next change carries BOTH values.
    fail = false;
    const bodies: unknown[] = [];
    setUiStateTransport((path, body) => {
      paths.push(path);
      bodies.push(JSON.parse(body));
      return Promise.resolve(new Response("{}"));
    });
    persistGlobal({ wrap: false });
    await vi.advanceTimersByTimeAsync(300);
    expect(bodies).toEqual([{ view: "split", wrap: false }]);
  });

  it("a newer value queued during a failed send still wins over the retried one", async () => {
    const held = deferred();
    const bodies: unknown[] = [];
    setUiStateTransport(async (_path, body) => {
      bodies.push(JSON.parse(body));
      await held.promise;
      throw new Error("down");
    });
    persistGlobal({ view: "split" });
    await vi.advanceTimersByTimeAsync(300);
    // While that request is in flight and doomed, the user changes the same key.
    persistGlobal({ view: "unified" });
    held.release();
    await vi.advanceTimersByTimeAsync(300);
    // The requeued (older) patch must not clobber the newer value.
    expect(bodies.at(-1)).toEqual({ view: "unified" });
  });

  /**
   * THE REPRO for "one bad key destroys its siblings". The client coalesces a
   * debounce window into ONE PUT, so an oversized `layout` and a good `path` travel
   * together; the server now judges each key and applies what it can, and the
   * client must keep the accepted ones and report only what was refused.
   */
  it("keeps the accepted keys of a partially-rejected patch, and reports the rest", async () => {
    const messages: string[] = [];
    setUiStateErrorReporter((message) => messages.push(message));
    const bodies: unknown[] = [];
    setUiStateTransport((_path, body) => {
      bodies.push(JSON.parse(body));
      // A partial success, exactly as the server answers it: 200, with the key it
      // refused named in `rejected`.
      return Promise.resolve(
        new Response(
          JSON.stringify({ pr: { path: "a.ts" }, rejected: { layout: "value too large" } }),
        ),
      );
    });
    try {
      const ref = { locator: "L7" };
      persistPr(ref, { layout: HUGE_LAYOUT });
      persistPr(ref, { path: "a.ts" });
      await vi.advanceTimersByTimeAsync(300);

      // One PUT carrying both keys...
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({ path: "a.ts" });

      // ...the refused key is reported...
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("layout");

      // ...and NOTHING is requeued, so the next change carries only itself. The
      // accepted `path` was stored, and the rejected `layout` cannot be fixed by
      // resending it unchanged.
      persistPr(ref, { scope: "head" });
      await vi.advanceTimersByTimeAsync(300);
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toEqual({ scope: "head" });
    } finally {
      setUiStateErrorReporter(null);
    }
  });

  it("reports a second, different failure instead of going quiet after the first", async () => {
    const messages: string[] = [];
    setUiStateErrorReporter((message) => messages.push(message));
    setUiStateTransport((path) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            rejected:
              path === "/api/ui-state/global"
                ? { view: "bad view" }
                : { layout: "value too large" },
          }),
        ),
      ),
    );
    try {
      persistGlobal({ view: "split" });
      await vi.advanceTimersByTimeAsync(300);
      persistPr({ locator: "L7" }, { layout: HUGE_LAYOUT });
      await vi.advanceTimersByTimeAsync(300);
      // Two distinct (bucket, reason) pairs: a once-per-SESSION latch would have
      // swallowed the second and left the user unaware their layout is not saved.
      expect(messages).toHaveLength(2);

      // The same problem again stays quiet, though.
      persistGlobal({ view: "unified" });
      await vi.advanceTimersByTimeAsync(300);
      expect(messages).toHaveLength(2);
    } finally {
      setUiStateErrorReporter(null);
    }
  });

  it("drops a 4xx-rejected patch and reports it exactly once", async () => {
    const messages: string[] = [];
    setUiStateErrorReporter((message) => messages.push(message));
    const bodies: unknown[] = [];
    setUiStateTransport((_path, body) => {
      bodies.push(JSON.parse(body));
      return Promise.resolve(new Response("{}", { status: 400 }));
    });
    try {
      persistGlobal({ view: "split" });
      await vi.advanceTimersByTimeAsync(300);
      persistGlobal({ wrap: false });
      await vi.advanceTimersByTimeAsync(300);

      // Retrying a patch the server has judged unacceptable can only fail again,
      // so it is dropped rather than requeued...
      expect(bodies).toEqual([{ view: "split" }, { wrap: false }]);
      // ...and the user is told once, not on every keystroke.
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("could not save your view state");
    } finally {
      setUiStateErrorReporter(null);
    }
  });

  it("requeues a 5xx, which is transient, instead of dropping it", async () => {
    const bodies: unknown[] = [];
    setUiStateTransport((_path, body) => {
      bodies.push(JSON.parse(body));
      return Promise.resolve(new Response("{}", { status: 503 }));
    });
    persistGlobal({ view: "split" });
    await vi.advanceTimersByTimeAsync(300);
    persistGlobal({ wrap: false });
    await vi.advanceTimersByTimeAsync(300);
    expect(bodies).toEqual([{ view: "split" }, { view: "split", wrap: false }]);
  });
});

describe("the debounce has a ceiling", () => {
  it("flushes at MAX_WAIT_MS even while changes keep arriving", async () => {
    // A held j/k or a divider drag re-arms a plain debounce forever, so the
    // user's place would only ever be saved once they stopped moving.
    for (let tick = 0; tick < 12; tick++) {
      persistGlobal({ searchCtx: tick });
      await vi.advanceTimersByTimeAsync(200); // always inside the 300ms debounce
    }
    expect(puts().length).toBeGreaterThan(0);
    expect(puts().length).toBeLessThan(4); // still coalescing, not one per change
  });
});

describe("the one-time localStorage import", () => {
  it("imports the legacy prefs when the server store is empty", async () => {
    localStorage.setItem("purr.theme", "dark");
    localStorage.setItem("purr.view", "split");
    localStorage.setItem("purr.wrap", "0");
    localStorage.setItem("purr.filetree", "1");
    localStorage.setItem("purr.filesort", "size");
    localStorage.setItem("purr.filesortdir", "asc");
    localStorage.setItem("purr.sidebarWidth", "420");
    localStorage.setItem("purr.railHeight", "55");
    localStorage.setItem("purr.searchMode", "repo");
    localStorage.setItem("purr.searchCtx", "7");

    await loadUiState();

    expect(readGlobal()).toMatchObject({
      theme: "dark",
      view: "split",
      wrap: false,
      treeView: true,
      fileSort: "size",
      fileSortDirection: "asc",
      sidebarWidth: 420,
      railHeight: 55,
      searchMode: "repo",
      searchCtx: 7,
    });

    // The import is PUT straight away rather than left on the debounce: a user
    // who closes the tab immediately still keeps their migrated prefs.
    expect(puts()[0]).toMatchObject({ path: "/api/ui-state/global" });
  });

  it("does not run when the server store already has state — the server is the truth", async () => {
    localStorage.setItem("purr.view", "split");
    served = { global: { view: "unified" }, prs: {} };
    await loadUiState();
    expect(readGlobal().view).toBe("unified");
    expect(puts()).toEqual([]);
  });

  it("writes nothing at all when there is nothing to import", async () => {
    await loadUiState();
    await vi.advanceTimersByTimeAsync(400);
    expect(puts()).toEqual([]);
  });

  it("cannot run twice, because importing anything makes the store non-empty", async () => {
    localStorage.setItem("purr.view", "split");
    await loadUiState();
    expect(readGlobal().view).toBe("split");

    // The next boot reads back what the import wrote, so the guard (an empty
    // global bucket) no longer holds — even with a legacy key still sitting there.
    served = { global: { view: "split" }, prs: {} };
    localStorage.setItem("purr.wrap", "0");
    await loadUiState();
    expect(readGlobal().wrap).toBeUndefined();
  });

  it("skips absent numeric prefs rather than importing them as 0", async () => {
    localStorage.setItem("purr.view", "split");
    localStorage.setItem("purr.searchCtx", "0"); // a real 0 still imports
    await loadUiState();
    expect(readGlobal().searchCtx).toBe(0);
    // `Number(null)` is 0, and a 0px sidebar is not a preference anyone set.
    expect(readGlobal().sidebarWidth).toBeUndefined();
    expect(readGlobal().railHeight).toBeUndefined();
  });

  describe("tabGroups, dismissedBranches, and autoGroupByBranch persistence", () => {
    it("validates and prunes tabGroups: prunes unknown keys, deduplicates, prunes empty groups", async () => {
      const tabs = [
        { locator: "L7", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
        {
          locator: "L3",
          repoPath: "octo/widgets",
          repoName: "widgets",
          repoOwner: "octo",
          number: 3,
        },
      ];
      served = {
        global: { autoGroupByBranch: true, autoGroupByTitle: true },
        prs: {},
        session: {
          tabs,
          tabGroups: [
            {
              id: "group-1",
              name: "Backend",
              color: "blue",
              title: "Backend Title",
              keys: ["L7", "L3", "L98"],
            },
            {
              id: "group-2",
              name: "Duplicate tab",
              color: "green",
              // L7 is already in group-1, L100 is not in tabs -> empty -> pruned!
              keys: ["L7", "L100"],
            },
            {
              id: "group-3",
              name: "Empty group",
              keys: [],
            },
          ],
          dismissedBranches: ["feat/dismissed", "feat/dismissed", "  "],
          dismissedTitles: ["Dismissed Title", "Dismissed Title"],
          collapsedStackKeys: ["octo/purr/stack:10", "octo/widgets/stack:20", ""],
        },
      };
      await loadUiState();
      expect(readGlobal().autoGroupByBranch).toBe(true);
      expect(readGlobal().autoGroupByTitle).toBe(true);

      const session = readSession();
      expect(session.tabGroups).toEqual([
        {
          id: "group-1",
          name: "Backend",
          color: "blue",
          title: "Backend Title",
          keys: ["L7", "L3"],
        },
      ]);
      expect(session.dismissedBranches).toEqual(["feat/dismissed"]);
      expect(session.dismissedTitles).toEqual(["Dismissed Title"]);
      expect(session.collapsedStackKeys).toEqual(["octo/purr/stack:10", "octo/widgets/stack:20"]);
    });
  });

  describe("browseReview migration from browseRefinements", () => {
    it("migrates a single review id from stored browseRefinements", async () => {
      served = {
        global: { browseRefinements: ["approved", "draft"] },
        prs: {},
      };
      await loadUiState();
      const global = readGlobal();
      expect(global.browseReview).toBe("approved");
      expect(global.browseRefinements).toEqual(["draft"]);
      await vi.advanceTimersByTimeAsync(400);
      const put = puts().find((p) => p.path === "/api/ui-state/global");
      expect(put?.body).toMatchObject({
        browseReview: "approved",
        browseRefinements: ["draft"],
      });
    });

    it("migrates the first review id in REFINEMENTS order when several are present, keeping other refinements", async () => {
      served = {
        global: { browseRefinements: ["noReview", "changesRequested", "approved", "stale"] },
        prs: {},
      };
      await loadUiState();
      const global = readGlobal();
      // In REFINEMENTS order: approved, changesRequested, reviewRequired, noReview
      expect(global.browseReview).toBe("approved");
      expect(global.browseRefinements).toEqual(["stale"]);
    });

    it("migrates changesRequested when approved is not present", async () => {
      served = {
        global: { browseRefinements: ["noReview", "changesRequested"] },
        prs: {},
      };
      await loadUiState();
      const global = readGlobal();
      expect(global.browseReview).toBe("changesRequested");
      expect(global.browseRefinements).toEqual([]);
    });

    it("stored browseReview wins over legacy browseRefinements", async () => {
      served = {
        global: { browseReview: "noReview", browseRefinements: ["approved", "draft"] },
        prs: {},
      };
      await loadUiState();
      const global = readGlobal();
      expect(global.browseReview).toBe("noReview");
      expect(global.browseRefinements).toEqual(["draft"]);
      await vi.advanceTimersByTimeAsync(400);
      const put = puts().find((p) => p.path === "/api/ui-state/global");
      expect(put?.body).toMatchObject({
        browseRefinements: ["draft"],
      });
    });
  });
});
