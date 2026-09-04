import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  expandAncestors,
  markAllInScope,
  moveFile,
  refresh,
  selectScope,
  setReviewed,
} from "./actions.ts";
import { sessionKey } from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { fixtureRef, makeFile, makeSession, resetUi } from "./test/fixtures.tsx";
import { useUi } from "./store.ts";

describe("moveFile in tree mode", () => {
  beforeEach(() => {
    resetUi({ treeView: true, path: "src/a.ts" });
    queryClient.setQueryData(
      sessionKey(fixtureRef),
      makeSession({
        headFiles: [
          makeFile("src/a.ts"),
          makeFile("src/b.ts"),
          makeFile("web/c.ts"),
          makeFile("web/d.ts"),
        ],
      }),
    );
  });

  it("traverses tree order, skipping files inside a collapsed directory", () => {
    useUi.setState({ collapsedDirs: new Set(["src"]) });
    // "src" is collapsed, so from src/a.ts (still selected) the next visible file is web/c.ts.
    moveFile(1);
    expect(useUi.getState().path).toBe("web/c.ts");
  });

  it("moves within the same directory when nothing is collapsed", () => {
    moveFile(1);
    expect(useUi.getState().path).toBe("src/b.ts");
  });

  it("ignores collapse state while filtering", () => {
    useUi.setState({ collapsedDirs: new Set(["src"]), filter: "src" });
    moveFile(1);
    expect(useUi.getState().path).toBe("src/b.ts");
  });
});

describe("expandAncestors", () => {
  beforeEach(() => {
    resetUi({ treeView: true, path: null });
    queryClient.setQueryData(
      sessionKey(fixtureRef),
      makeSession({
        headFiles: [makeFile("src/lib/a.ts"), makeFile("web/b.ts")],
      }),
    );
  });

  it("opens a collapsed ancestor directory so the selected file is visible", () => {
    useUi.setState({ collapsedDirs: new Set(["src/lib"]) });
    expandAncestors("src/lib/a.ts");
    expect(useUi.getState().collapsedDirs.has("src/lib")).toBe(false);
  });

  it("leaves unrelated collapsed directories alone", () => {
    useUi.setState({ collapsedDirs: new Set(["web"]) });
    expandAncestors("src/lib/a.ts");
    expect(useUi.getState().collapsedDirs.has("web")).toBe(true);
  });

  it("is a no-op for a path with no directory", () => {
    useUi.setState({ collapsedDirs: new Set() });
    const before = useUi.getState().collapsedDirs;
    expandAncestors("nope.ts");
    expect(useUi.getState().collapsedDirs).toBe(before);
  });
});

describe("selectScope in tree mode", () => {
  it("expands a collapsed ancestor when the scope's picked file lands inside it", () => {
    resetUi({ treeView: true, scope: "overview", path: null, collapsedDirs: new Set(["src"]) });
    queryClient.setQueryData(
      sessionKey(fixtureRef),
      makeSession({ headFiles: [makeFile("src/a.ts")] }),
    );
    selectScope("head");
    expect(useUi.getState().path).toBe("src/a.ts");
    expect(useUi.getState().collapsedDirs.has("src")).toBe(false);
  });
});

describe("refresh in tree mode", () => {
  it("expands a collapsed ancestor when the stale path's replacement lands inside it", async () => {
    resetUi({ treeView: true, scope: "head", path: "gone.ts", collapsedDirs: new Set(["src"]) });
    queryClient.setQueryData(
      sessionKey(fixtureRef),
      makeSession({ headFiles: [makeFile("src/a.ts")] }),
    );
    const refreshedSession = makeSession({ headFiles: [makeFile("src/a.ts")] });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const body = url.includes("/comments") ? { review: [], issue: [] } : refreshedSession;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
      }),
    );
    try {
      await refresh();
      expect(useUi.getState().path).toBe("src/a.ts");
      expect(useUi.getState().collapsedDirs.has("src")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("setReviewed advance in tree mode", () => {
  beforeEach(() => {
    resetUi({ treeView: true, scope: "head", path: "b/current.ts" });
    queryClient.setQueryData(
      sessionKey(fixtureRef),
      // Deliberately not path-sorted: headFiles mirrors git-diff order, which need not
      // match the tree's alphabetized-directory render order.
      makeSession({
        headFiles: [makeFile("b/current.ts"), makeFile("a/wrong.ts"), makeFile("b/next.ts")],
      }),
    );
  });

  it("advances to the file below in tree render order, not flat/session order", async () => {
    // Tree order is a/wrong.ts, b/current.ts, b/next.ts — the file right after
    // b/current.ts in the rendered tree is b/next.ts, not a/wrong.ts (which renders
    // above it, despite coming right after b/current.ts in headFiles).
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            path: "b/current.ts",
            blob: "blob-b/current.ts",
            reviewed: true,
            summary: { total: 3, reviewed: 1, remaining: 2 },
          }),
      }),
    );
    try {
      await setReviewed("b/current.ts", true, { advance: true });
      expect(useUi.getState().path).toBe("b/next.ts");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** Routes a fake fetch by which endpoint the URL hits; unmatched requests 404. */
const stubFetch = (byUrl: Record<string, unknown>): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const hit = Object.entries(byUrl).find(([suffix]) => url.includes(suffix));
      if (!hit) return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
      return Promise.resolve({ ok: true, json: () => Promise.resolve(hit[1]) });
    }),
  );
};

describe("implicit viewed sync", () => {
  beforeEach(() => {
    resetUi({ path: "src/widget.ts" });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("stays quiet right after a reviewed toggle that kicked off a push — implicit means quiet", async () => {
    vi.useFakeTimers();
    stubFetch({
      "/sync-status": { pending: [], failed: [] },
      "/reviewed": {
        path: "src/widget.ts",
        blob: "blob-src/widget.ts",
        reviewed: true,
        headChanged: true,
        summary: { total: 2, reviewed: 2, remaining: 0 },
      },
    });
    await setReviewed("src/widget.ts", true);
    expect(useUi.getState().toast).toBeNull();
  });

  it("toasts a failure once the delayed status check reports the pushed path failed", async () => {
    vi.useFakeTimers();
    stubFetch({
      "/sync-status": { pending: [], failed: ["src/widget.ts"] },
      "/reviewed": {
        path: "src/widget.ts",
        blob: "blob-src/widget.ts",
        reviewed: true,
        headChanged: true,
        summary: { total: 2, reviewed: 2, remaining: 0 },
      },
    });
    await setReviewed("src/widget.ts", true);
    expect(useUi.getState().toast).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(useUi.getState().toast).toMatch(/couldn't sync/i);
  });

  it("never checks sync-status when the toggle reported no head-status change", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn((url: string) => {
      if (url.includes("/sync-status")) throw new Error("must not be called");
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            path: "src/widget.ts",
            blob: "blob-src/widget.ts",
            reviewed: true,
            headChanged: false,
            summary: { total: 2, reviewed: 2, remaining: 0 },
          }),
      });
    });
    vi.stubGlobal("fetch", fetchSpy);
    await setReviewed("src/widget.ts", true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(useUi.getState().toast).toBeNull();
  });

  it("checks sync-status for every path a bulk mark's push covered", async () => {
    vi.useFakeTimers();
    stubFetch({
      "/sync-status": { pending: [], failed: ["README.md"] },
      "/reviewed/bulk": {
        summary: { total: 2, reviewed: 2, remaining: 0 },
        syncPaths: ["README.md"],
      },
      "/session": makeSession({ summary: { total: 2, reviewed: 2, remaining: 0 } }),
    });
    await markAllInScope();
    expect(useUi.getState().toast).toMatch(/marked/i);
    await vi.advanceTimersByTimeAsync(2000);
    expect(useUi.getState().toast).toMatch(/couldn't sync/i);
  });
});
