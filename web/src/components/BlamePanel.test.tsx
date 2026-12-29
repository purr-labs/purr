import { configure as configureTestingLibrary } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type {
  BlamePayload,
  ClonePayload,
  HistoryPayload,
  LineHistoryEntry,
  LineHistoryRecord,
  Side,
} from "@purr/api-types";

import { QueryClient } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";

import {
  emptyChurn,
  fixtureRef,
  makeAuth,
  makeCommit,
  makeFile,
  makeRangeView,
  makeSession,
  renderWithData,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import type { SessionWithRanges } from "../lib/scope.ts";
import { useUi } from "../store.ts";
import { RowRevsContext } from "../lib/rowRevs.ts";
import { BlamePanel, HistoryPopoverContent, LineBlame } from "./BlamePanel.tsx";
import { resetAccountRevisionForTests, seedAuth } from "../test/hosts.ts";

const session = makeSession({
  repo: "octo/purr",
  base: "base-sha",
  head: "head-sha",
  commits: [
    {
      oid: "c1oid",
      short: "c1oid00",
      author: "octocat",
      date: "2026-08-30",
      subject: "add widget core",
      body: "",
      // The server names each file's left-side commit: here, the parent.
      files: [{ ...makeFile("src/widget.ts"), leftCommit: "c1parent" }],
      reviewedCount: 0,
      fileCount: 1,
      mode: "shown",
      checks: null,
      left: "c1parent",
      baseline: "exact" as const,
      resolution: "fixture-exact",
      churn: emptyChurn,
    },
  ],
});

const blamePayload = (overrides: Partial<BlamePayload> = {}): BlamePayload => ({
  path: "src/widget.ts",
  rev: "head-sha",
  from: 4,
  to: 4,
  ignoredRevs: 0,
  ignoredUnavailable: 0,
  ignoredInvalid: 0,
  ignoreList: null,
  lines: [
    {
      line: 4,
      oid: "c1oid",
      short: "c1oid00",
      author: "Octo Cat",
      authorTime: "2026-08-30T00:00:00.000Z",
      summary: "add widget core",
    },
  ],
  history: "full",
  ...overrides,
});

const historyPayload = (overrides: Partial<HistoryPayload> = {}): HistoryPayload => ({
  path: "src/widget.ts",
  commits: [
    {
      oid: "c1oid",
      short: "c1oid00",
      author: "Octo Cat",
      date: "2026-08-30T00:00:00.000Z",
      subject: "add widget core",
      path: "src/widget.ts",
    },
    {
      oid: "before-pr-oid",
      short: "before1",
      author: "Old Author",
      date: "2026-01-01T00:00:00.000Z",
      subject: "original scaffold",
      path: "src/widget.ts",
    },
  ],
  truncated: false,
  history: "full",
  ...overrides,
});

/**
 * Routes fetches by URL AND records every request made — SHOULD-FIX 6's
 * whole point: the previous version of this mock answered success for
 * anything matching `/blame` or `/history` and never inspected the request
 * itself, so it couldn't tell a correct `rev`/`from`/`to` apart from
 * `scopeRevs` returning garbage (findings 3 and 4 both would have sailed
 * through it). `requests` lets each test assert the exact query string the
 * panel actually sent.
 */
/** Sentinel: this fetch mock rejects (models a network/route failure) instead of answering. */
const FAIL = "FAIL" as const;

/**
 * The line-history stream a blame payload stands for: the walk, the top
 * (standard blame's commit), the walk's entries (its first repeating the top),
 * and the end.
 */
const linePage = (blame: BlamePayload): LineHistoryRecord[] => {
  const line = blame.lines[0];
  if (!line) return [{ kind: "end", reason: "error", nextIndex: 0, message: "no blame" }];
  const entryOf = (
    index: number,
    commit: { oid: string; short: string; author: string; authorTime: string; summary: string },
    inPr: boolean,
  ): LineHistoryEntry => ({
    index,
    commit: { ...commit, inPr },
    kind: index === 0 ? "change" : "first-seen",
    parent: index === 0 ? "before-pr-oid" : null,
    before:
      index === 0 ? { oid: "before-pr-oid", path: blame.path, exists: true, focusLine: 4 } : null,
    after: {
      oid: commit.oid,
      path: blame.path,
      exists: true,
      focusLine: line.originalLine ?? line.line,
    },
    predecessor: null,
    whitespaceOnly: false,
    ignoredByBlame: false,
    rows: [
      { type: "del", oldNumber: 4, newNumber: null, text: "const widget = old();" },
      { type: "add", oldNumber: null, newNumber: 4, text: "const widget = core();" },
    ],
    trackedRow: 1,
    truncated: false,
  });
  const inPr = session.commits.some((c) => c.oid === line.oid);
  const first = entryOf(0, line, inPr);
  const older = entryOf(
    1,
    {
      oid: "before-pr-oid",
      short: "before1",
      author: "Old Author",
      authorTime: "2026-01-01T00:00:00.000Z",
      summary: "original scaffold",
    },
    false,
  );
  return [
    {
      kind: "walk",
      id: "walk-1",
      history: blame.history,
      start: { rev: blame.rev, path: blame.path, line: line.line, side: "RIGHT" },
      deep: false,
    },
    {
      kind: "blame",
      top: {
        blame: line,
        entry: { ...first, index: -1 },
        ignoredRevs: blame.ignoredRevs,
        ignoredUnavailable: blame.ignoredUnavailable,
        ignoredInvalid: blame.ignoredInvalid,
        ignoreList: blame.ignoreList,
        sameAsFirst: true,
      },
    },
    { kind: "entry", entry: first },
    { kind: "entry", entry: older },
    { kind: "end", reason: "first-seen", nextIndex: 2 },
  ];
};

const ndjson = (records: LineHistoryRecord[]): Response =>
  new Response(records.map((record) => JSON.stringify(record)).join("\n") + "\n", {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  });

const routedFetch = (
  requests: string[],
  blame: BlamePayload | typeof FAIL = blamePayload(),
  history: HistoryPayload | typeof FAIL = historyPayload(),
) =>
  vi.fn((url: string) => {
    requests.push(url);
    if (url.includes("/line-history")) {
      if (blame === FAIL) return Promise.reject(new Error("blame fetch failed"));
      return Promise.resolve(ndjson(linePage(blame)));
    }
    if (history === FAIL) return Promise.reject(new Error("history fetch failed"));
    return Promise.resolve({ ok: true, json: () => Promise.resolve(history) });
  });

/** Pulls out one query param from a recorded request URL. */
const paramOf = (url: string, key: string): string | null =>
  new URL(url, "http://x").searchParams.get(key);

/** The URL a real `fetch` spy call was made with, whatever form it was given
 * (a bare string, a `URL`, or a `Request`). */
const requestUrl = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
});

const open = (
  target: { path: string; side: Side | null; line: number | null },
  extra: Parameters<typeof resetUi>[0] = {},
): void => {
  resetUi({ blamePanelOpen: true, blameTarget: target, ...extra });
  seedSession(queryClient, fixtureRef, session);
};

/**
 * The App.tsx global Escape handler resets `blamePanelOpen` (among every
 * other overlay flag) — not exported/renderable in isolation, so this
 * mirrors just that one field, the same convention SearchPanel.test.tsx uses
 * for its own panel-closing Escape check.
 */
const closeOnEscape = (event: KeyboardEvent): void => {
  if (event.key === "Escape") useUi.setState({ blamePanelOpen: false });
};
const installEscapeCloses = (): (() => void) => {
  document.addEventListener("keydown", closeOnEscape);
  return () => document.removeEventListener("keydown", closeOnEscape);
};

// Transient failures settle after the production quick-retry window.
configureTestingLibrary({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

describe("BlamePanel", () => {
  it("renders nothing when closed", () => {
    resetUi({ blamePanelOpen: false, blameTarget: null });
    const { container } = renderWithData(<BlamePanel />, { session });
    expect(container.querySelector("[data-blame-panel]")).toBeNull();
  });

  it("renders nothing without a target even if open", () => {
    resetUi({ blamePanelOpen: true, blameTarget: null });
    const { container } = renderWithData(<BlamePanel />, { session });
    expect(container.querySelector("[data-blame-panel]")).toBeNull();
  });

  it("shows a prompt instead of blame data when opened with no line (header History button)", () => {
    open({ path: "src/widget.ts", side: null, line: null });
    vi.stubGlobal("fetch", routedFetch([]));
    renderWithData(<BlamePanel />, { session });
    expect(screen.getByText(/click a line's/i)).toBeTruthy();
  });

  it("fetches and renders the blamed commit for a specific line, plus the file history", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal("fetch", routedFetch(requests));
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    expect(screen.getByText("Octo Cat")).toBeTruthy();
    // The history list includes both the in-PR commit and the pre-PR one.
    await waitFor(() => expect(screen.getByText("original scaffold")).toBeTruthy());
  });

  describe("rev selection per scope and side (findings 3 and 4)", () => {
    it("head scope + RIGHT: blames at the session head", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 }, { scope: "head" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/line-history"))).toBe(true));
      const blameReq = requests.find((u) => u.includes("/line-history"))!;
      expect(paramOf(blameReq, "path")).toBe("src/widget.ts");
      expect(paramOf(blameReq, "rev")).toBe("head-sha");
      expect(paramOf(blameReq, "line")).toBe("4");
    });

    it("head scope + LEFT: blames at the session base, not the head", async () => {
      open({ path: "src/widget.ts", side: "LEFT", line: 2 }, { scope: "head" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/line-history"))).toBe(true));
      const blameReq = requests.find((u) => u.includes("/line-history"))!;
      expect(paramOf(blameReq, "rev")).toBe("base-sha");
      expect(paramOf(blameReq, "line")).toBe("2");
    });

    it("single-commit scope + RIGHT: blames at the commit itself", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 }, { scope: "c1oid" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/line-history"))).toBe(true));
      expect(
        paramOf(
          requests.find((u) => u.includes("/line-history"))!,
          "rev",
        ),
      ).toBe("c1oid");
    });

    it("single-commit scope + LEFT: blames at the commit the view names for that side", async () => {
      open({ path: "src/widget.ts", side: "LEFT", line: 2 }, { scope: "c1oid" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/line-history"))).toBe(true));
      expect(
        paramOf(
          requests.find((u) => u.includes("/line-history"))!,
          "rev",
        ),
      ).toBe("c1parent");
    });

    // SHOULD-FIX 3's regression: `scopeRevs` used to treat an unrecognized
    // scope (then "overview", now e.g. a stale oid a refresh dropped) as a
    // literal commit oid, requesting `rev=<scope>^` — a guaranteed 400.
    // Blaming at head is the correct fallback: that scope has no diff span.
    it("an unknown scope: falls back to the head span rather than rev=<scope>^", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 }, { scope: "stale-oid" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/line-history"))).toBe(true));
      const blameReq = requests.find((u) => u.includes("/line-history"))!;
      expect(paramOf(blameReq, "rev")).toBe("head-sha");
      expect(paramOf(blameReq, "rev")).not.toContain("stale-oid");
    });
  });

  describe("error branches", () => {
    it("shows a load error for a failed blame fetch", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
      vi.stubGlobal("fetch", routedFetch([], FAIL));
      renderWithData(<BlamePanel />, { session });
      await waitFor(() => expect(screen.getByText(/Couldn't load blame/)).toBeTruthy());
    });

    it("the jump bar's file history shows a load error for a failed history fetch", async () => {
      resetUi();
      seedSession(queryClient, fixtureRef, session);
      vi.stubGlobal("fetch", routedFetch([], blamePayload(), FAIL));
      renderWithData(<HistoryPopoverContent path="src/widget.ts" />, { session });
      await waitFor(() => expect(screen.getByText(/Couldn't load file history/)).toBeTruthy());
    });

    it("a history stream that stops before its end shows a retryable error", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
      const page = linePage(blamePayload()).slice(0, -1);
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(ndjson(page))),
      );
      renderWithData(<BlamePanel />, { session });
      await waitFor(() =>
        expect(screen.getByText(/Couldn't load more history — the connection closed/)).toBeTruthy(),
      );
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      expect(screen.getByText("add widget core"), "what arrived stays shown").toBeTruthy();
    });
  });

  it("the jump bar's truncated file history offers a link to see the rest on GitHub", async () => {
    resetUi();
    seedSession(queryClient, fixtureRef, session);
    vi.stubGlobal("fetch", routedFetch([], blamePayload(), historyPayload({ truncated: true })));
    renderWithData(<HistoryPopoverContent path="src/widget.ts" />, { session });
    await waitFor(() => expect(screen.getByText(/See the full history on GitHub/)).toBeTruthy());
  });

  it("clicking an in-PR commit selects its scope in the rail", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    // c1oid00 is the in-PR commit's short oid; it renders as a button, not a link.
    const button = screen.getAllByRole("button", { name: "c1oid00" })[0];
    expect(button).toBeTruthy();
    fireEvent.click(button!);
    expect(useUi.getState().scope).toBe("c1oid");
  });

  it("offers 'File after' which opens the file at the commit, pinned in a split panel", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getAllByText("add widget core")[0]).toBeTruthy());
    const viewFileBtn = screen.getAllByRole("button", { name: "File after" })[0]!;
    expect(viewFileBtn).toBeTruthy();
    fireEvent.click(viewFileBtn);

    expect(useUi.getState().blamePanelOpen).toBe(false);
    const panels = useUi.getState().panels.panels;
    const blobPanel = panels.find((p) => p.kind === "blob");
    expect(blobPanel).toBeDefined();
    expect(blobPanel?.path).toBe("src/widget.ts");
    expect(blobPanel?.rev).toBe("c1oid");
    expect(blobPanel?.pinned).toBe(true);
  });

  it("offers 'Open commit' which opens a commit session", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    const viewCommitBtn = screen.getAllByRole("button", { name: "Open commit" })[0]!;
    expect(viewCommitBtn).toBeTruthy();
    fireEvent.click(viewCommitBtn);

    expect(useUi.getState().blamePanelOpen).toBe(false);
    expect(useUi.getState().activeCommit?.oid).toBe("c1oid");
    expect(useUi.getState().activeCommit?.repoPath).toBe("octo/purr");
  });

  it("Escape closes the panel (blameTarget survives, so reopening remembers it)", () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    const { container } = renderWithData(<BlamePanel />, { session });
    expect(container.querySelector("[data-blame-panel]")).toBeTruthy();

    const uninstall = installEscapeCloses();
    try {
      fireEvent.keyDown(document, { key: "Escape" });
    } finally {
      uninstall();
    }
    expect(useUi.getState().blamePanelOpen).toBe(false);
    expect(useUi.getState().blameTarget).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 4,
    });
  });

  it("with no PR URL for the repository, links commits on the web origin, and offers none while it is unknown", async () => {
    // A session whose PR carries no URL for this repository (as on a commit surface for
    // another repository): the link is built on the host's web origin, never guessed.
    const noUrl = makeSession({ ...session, pr: { ...session.pr, url: "" } });
    for (const [origin, href] of [
      ["https://ghe.example:8443", "https://ghe.example:8443/octo/purr/commit/before-pr-oid"],
      [undefined, null],
    ] as const) {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
      vi.stubGlobal("fetch", routedFetch([]));
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      if (origin === undefined) resetAccountRevisionForTests();
      else seedAuth(makeAuth({ webOrigin: origin }));
      const { unmount } = renderWithData(<BlamePanel />, { session: noUrl, client });
      await waitFor(() => expect(screen.getByText("original scaffold")).toBeTruthy());
      expect(
        screen.queryByRole("link", { name: "Open before1 on GitHub" })?.getAttribute("href") ??
          null,
      ).toBe(href);
      unmount();
    }
  });

  it("with a provider that has no page for the PR, links no commit, not even on the web origin", async () => {
    const noPage = makeSession({ ...session, pr: { ...session.pr, url: null } });
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedAuth(makeAuth({ webOrigin: "https://ghe.example:8443" }));
    renderWithData(<BlamePanel />, { session: noPage, client });
    await waitFor(() => expect(screen.getByText("original scaffold")).toBeTruthy());
    expect(screen.queryByRole("link", { name: "Open before1 on GitHub" })).toBeNull();
  });

  it("a commit outside the PR opens a commit session in purr and offers an external GitHub link", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("original scaffold")).toBeTruthy());
    const extLink = screen.getByRole("link", { name: "Open before1 on GitHub" });
    expect(extLink.getAttribute("href")).toBe("https://github.com/octo/purr/commit/before-pr-oid");
    expect(extLink.getAttribute("target")).toBe("_blank");

    const shaBtn = screen.getByRole("button", { name: "before1" });
    fireEvent.click(shaBtn);
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().activeCommit).toMatchObject({
      repoPath: "octo/purr",
      oid: "before-pr-oid",
    });
  });
});

/* --------------------------------------- since-review replay (left side) */

/** A session offering `since:cafe11`'s loaded range view — the replayed
 * baseline (`from`) and, optionally, the file's left-side provenance
 * (`leftCommit`), same shape `actions.test.ts` builds for the same feature.
 * The oid is lowercase-hex (unlike this file's usual "c1oid"), because
 * `scope.ts`'s `parseScope` requires `since:<hex>` to be all `[0-9a-f]`. */
const sessionWithSinceView = ({
  from,
  leftCommit,
}: {
  from: string;
  leftCommit?: string;
}): SessionWithRanges => ({
  ...makeSession({ head: "headoid" }),
  ranges: {
    "since:cafe11": makeRangeView({
      from,
      to: "headoid",
      left: "fake-left",
      baseline: "replayed",
      resolution: "fixture-replayed",
      files: [
        {
          ...makeFile("a.ts", { oldPath: "a.ts" }),
          ...(leftCommit ? { leftCommit } : {}),
        },
      ],
      churn: emptyChurn,
    }),
  },
});

describe("LineBlame on a since scope's left side", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a LEFT line in a since scope without leftCommit explains instead of requesting blame", () => {
    const spy = vi.spyOn(globalThis, "fetch");
    resetUi({ scope: "since:cafe11" });
    renderWithData(<LineBlame path="a.ts" side="LEFT" line={3} repo="o/r" />, {
      session: sessionWithSinceView({ from: "tree00" }),
    });
    expect(document.body.textContent).toContain("No commit holds this side, so it has no blame");
    expect(spy.mock.calls.some((call) => requestUrl(call[0]).includes("/line-history"))).toBe(
      false,
    );
  });

  it("before the since view loads it is still loading, not 'no blame' — and requests nothing", () => {
    const spy = vi.spyOn(globalThis, "fetch");
    resetUi({ scope: "since:cafe11" });
    const { ranges: _none, ...withoutView } = sessionWithSinceView({ from: "tree00" });
    renderWithData(<LineBlame path="a.ts" side="LEFT" line={3} repo="o/r" />, {
      session: withoutView,
    });
    expect(document.body.textContent).not.toContain(
      "No commit holds this side, so it has no blame",
    );
    expect(document.body.textContent).toContain("Loading…");
    expect(spy.mock.calls.some((call) => requestUrl(call[0]).includes("/line-history"))).toBe(
      false,
    );
  });
});

describe("LineBlame on a replayed commit scope's left side", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses leftCommit (never the tree oid) for blame on a replayed commit scope with leftCommit", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", routedFetch(requests));
    const replayedCommitSession = makeSession({
      commits: [
        makeCommit({
          oid: "m100000000000000000000000000000000000000",
          left: "tree_oid_000000000000000000000000000000",
          baseline: "replayed",
          resolution: "fixture-replayed",
          files: [
            {
              ...makeFile("a.ts", { oldPath: "a.ts" }),
              leftCommit: "c1_oid_000000000000000000000000000000",
            },
          ],
        }),
      ],
    });
    resetUi({ scope: "m100000000000000000000000000000000000000" });
    renderWithData(<LineBlame path="a.ts" side="LEFT" line={3} repo="o/r" />, {
      session: replayedCommitSession,
    });

    await waitFor(() => expect(requests.some((u) => u.includes("/line-history"))).toBe(true));
    const blameReq = requests.find((u) => u.includes("/line-history"))!;
    expect(paramOf(blameReq, "rev")).toBe("c1_oid_000000000000000000000000000000");
    expect(paramOf(blameReq, "rev")).not.toBe("tree_oid_000000000000000000000000000000");
  });

  it("explains instead of requesting blame with the tree oid on a replayed commit file without leftCommit", () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const replayedCommitSession = makeSession({
      commits: [
        makeCommit({
          oid: "m100000000000000000000000000000000000000",
          left: "tree_oid_000000000000000000000000000000",
          baseline: "replayed",
          resolution: "fixture-replayed",
          files: [makeFile("a.ts", { oldPath: "a.ts" })],
        }),
      ],
    });
    resetUi({ scope: "m100000000000000000000000000000000000000" });
    renderWithData(<LineBlame path="a.ts" side="LEFT" line={3} repo="o/r" />, {
      session: replayedCommitSession,
    });

    expect(document.body.textContent).toContain("No commit holds this side, so it has no blame");
    expect(spy.mock.calls.some((call) => requestUrl(call[0]).includes("/line-history"))).toBe(
      false,
    );
  });
});

/* --------------------------------------- the shallow-clone annotations */

const shallowSession = makeSession({
  ...session,
  clone: { managed: true, history: "shallow" },
});

const clonePayload = (overrides: Partial<ClonePayload> = {}): ClonePayload => ({
  repo: "octo/purr",
  state: "shallow",
  progress: null,
  error: null,
  failure: null,
  bytes: 15 * 1024 * 1024,
  remoteBytes: null,
  finishing: false,
  updatedAt: "2026-09-03T00:00:00.000Z",
  ...overrides,
});

/**
 * `routedFetch` plus the clone route, which the banner reads. Any POST is
 * recorded in `requests` too, so a test can assert Download/Retry fired once.
 */
const routedFetchWithClone = (
  requests: string[],
  clone: ClonePayload,
  blame: BlamePayload = blamePayload(),
  history: HistoryPayload = historyPayload(),
) =>
  vi.fn((url: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (url.includes("/repos/octo/purr/clone")) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(clone) });
    }
    if (url.includes("/line-history")) return Promise.resolve(ndjson(linePage(blame)));
    return Promise.resolve({ ok: true, json: () => Promise.resolve(history) });
  });

describe("BlamePanel on a shallow clone", () => {
  it("renders no banner at all for a complete clone", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal("fetch", routedFetch(requests));
    const { container } = renderWithData(<BlamePanel />, { session });
    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    expect(container.querySelector("[data-blame-clone-banner]")).toBeNull();
    expect(requests.some((request) => request.includes("/repos/octo/purr/clone"))).toBe(false);
  });

  it("drops the banner once the LIVE clone route says full, whatever the session snapshot says", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetchWithClone([], clonePayload({ state: "full" })));
    const { container } = renderWithData(<BlamePanel />, { session: shallowSession });
    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    expect(container.querySelector("[data-blame-clone-banner]")).toBeNull();
  });

  it("marks a shallow-root line `≤ sha` with the uncertainty tooltip, and leaves exact lines alone", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal(
      "fetch",
      routedFetchWithClone(
        [],
        clonePayload(),
        blamePayload({
          history: "shallow",
          lines: [
            {
              line: 4,
              oid: "3d5911c0000000000000000000000000000000aa",
              short: "3d5911c",
              author: "Old Author",
              authorTime: "2024-01-01T00:00:00.000Z",
              summary: "some ancient commit",
              shallow: true,
            },
          ],
        }),
      ),
    );
    renderWithData(<BlamePanel />, { session: shallowSession });
    const sha = await waitFor(() => screen.getByText("≤ 3d5911c"));
    // Hover the LINK, which is the tooltip's trigger — React's mouseEnter does
    // not bubble from the inner span.
    const trigger = sha.closest("[data-blame-commit-link]");
    expect(trigger).toBeTruthy();
    // Focus opens immediately; hover is behind a 400 ms delay (useTooltip).
    fireEvent.focus(trigger!);
    expect(screen.getByRole("tooltip").textContent).toContain(
      "This line's true commit is this one or older",
    );
  });

  const deepeningClone = (percent: number): ClonePayload =>
    clonePayload({
      state: "deepening",
      progress: {
        phase: "receiving",
        percent,
        commitsLocal: 12_041,
        commitsTotal: 28_000,
        objectsDone: 1,
        objectsTotal: 2,
        bytesReceived: 0,
        step: 1,
        startedAt: "2026-09-03T00:00:00.000Z",
      },
    });

  it("shows the download percentage in the banner while a job runs", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetchWithClone([], deepeningClone(43)));
    renderWithData(<BlamePanel />, { session: shallowSession });
    await waitFor(() => expect(screen.getByText("Downloading full history…")).toBeTruthy());
    expect(screen.getByText("43%")).toBeTruthy();
  });

  it("keeps the percentage OUT of the banner's live region, so a poll is not an announcement", async () => {
    // The banner's spinner line is `role=status aria-live=polite`. With the
    // number inside it, every 1 Hz poll changed the live region's text and a
    // screen reader announced a new sentence — for the length of a multi-minute
    // download. Only the STATE belongs in there.
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetchWithClone([], deepeningClone(43)));
    const { container } = renderWithData(<BlamePanel />, { session: shallowSession });
    const live = await waitFor(() => {
      const found = container.querySelector("[data-blame-clone-banner] [role='status']");
      expect(found).toBeTruthy();
      return found!;
    });
    expect(live.textContent).toBe("Downloading full history…");
    expect(live.textContent).not.toContain("43");
    // Still on screen, just not in the region that announces.
    const percent = container.querySelector("[data-blame-clone-progress]");
    expect(percent?.textContent).toBe("43%");
    expect(percent?.getAttribute("aria-hidden")).toBe("true");
  });

  it("polls nothing of its own: the header chip owns the clone route's 1 Hz interval", async () => {
    // Two observers on one query key each arm their OWN refetch interval, so the
    // banner and the chip together asked the server twice a second for the same
    // few hundred bytes. The banner rides the shared cache entry instead.
    vi.useFakeTimers();
    try {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetchWithClone(requests, deepeningClone(43)));
      renderWithData(<BlamePanel />, { session: shallowSession });
      const cloneReads = (): number =>
        requests.filter((request) => request.includes("/repos/octo/purr/clone")).length;
      await vi.waitFor(() => expect(cloneReads()).toBe(1));
      // Well past several poll intervals.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(cloneReads()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms the poll off a shallow answer, so a download the SERVER started shows up", async () => {
    // P-a: the `on-demand` trigger starts the download on the server, on the very
    // blame/history request whose answer this is — and a second window's
    // `Download now` can start one at any moment. The poll only arms once this
    // client's own clone data says `deepening`, and nothing else re-reads it
    // between session payloads, so both surfaces sat on `◌ shallow`, offering to
    // start a download that was already running.
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    // The clone was shallow when first read; the history request below is what
    // makes the server start the job, so every later read says `deepening`.
    let started = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        requests.push(url);
        if (url.includes("/repos/octo/purr/clone")) {
          const payload = started ? deepeningClone(7) : clonePayload();
          started = true;
          return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
        }
        if (url.includes("/line-history")) {
          return Promise.resolve(ndjson(linePage(blamePayload({ history: "shallow" }))));
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(historyPayload({ history: "shallow" })),
        });
      }),
    );
    // The app-wide client, because the invalidation this test is about goes
    // through the same singleton every query in the running app lives in.
    renderWithData(<BlamePanel />, { session: shallowSession, client: queryClient });
    // No click, no POST — the banner follows the server's own job.
    await waitFor(() => expect(screen.getByText("Downloading full history…")).toBeTruthy());
    expect(requests.some((request) => request.startsWith("POST"))).toBe(false);
  });

  it("offers Download full history on a managed shallow clone, and POSTs it once", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal("fetch", routedFetchWithClone(requests, clonePayload()));
    renderWithData(<BlamePanel />, { session: shallowSession });
    const button = await waitFor(() =>
      screen.getByRole("button", { name: "Download full history" }),
    );
    fireEvent.click(button);
    await waitFor(() =>
      expect(
        requests.filter(
          (request) => request === "POST /api/hosts/github.com/repos/octo/purr/clone/deepen",
        ).length,
      ).toBe(1),
    );
  });

  it("offers no button for a clone purr did not create, but still says the blame is uncertain", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    const { container } = renderWithData(<BlamePanel />, {
      session: makeSession({ ...session, clone: { managed: false, history: "shallow" } }),
    });
    await waitFor(() => expect(container.querySelector("[data-blame-clone-banner]")).toBeTruthy());
    expect(screen.getByText(/Only this PR's commits are downloaded/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download full history" })).toBeNull();
  });

  it("shows the failure copy and a Retry that POSTs the same route", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      routedFetchWithClone(
        requests,
        clonePayload({
          state: "failed",
          failure: "disk",
          error: "Not enough disk space to download the full history.",
        }),
      ),
    );
    renderWithData(<BlamePanel />, { session: shallowSession });
    const retry = await waitFor(() => screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByText(/Not enough disk space/)).toBeTruthy();
    fireEvent.click(retry);
    await waitFor(() =>
      expect(requests).toContain("POST /api/hosts/github.com/repos/octo/purr/clone/deepen"),
    );
  });

  it("offers the sized download when purr stopped short of one this big", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      routedFetchWithClone(
        requests,
        clonePayload({
          state: "large",
          remoteBytes: 1_200 * 1024 * 1024,
          error:
            "Downloading the rest of this repo's history needs about 1.2 GB — more than purr downloads on its own.",
        }),
      ),
    );
    renderWithData(<BlamePanel />, { session: shallowSession });
    // Wait for the LARGE state specifically: the plain shallow banner renders
    // first, before the clone query resolves, and it has a button too.
    await waitFor(() =>
      expect(screen.getByText(/more than purr downloads on its own/)).toBeTruthy(),
    );
    const button = screen.getByRole("button", { name: /Download full history/ });
    expect(button.textContent).toContain("1.2 GB");
    fireEvent.click(button);
    await waitFor(() =>
      expect(requests).toContain("POST /api/hosts/github.com/repos/octo/purr/clone/deepen"),
    );
  });

  it("says the rest is coming without a number while finishing, and offers Stop", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      routedFetchWithClone(
        requests,
        clonePayload({
          state: "deepening",
          finishing: true,
          progress: {
            phase: "receiving",
            percent: 99,
            commitsLocal: 12_041,
            commitsTotal: 28_000,
            objectsDone: 1,
            objectsTotal: 2,
            bytesReceived: 0,
            step: 9,
            startedAt: "2026-09-03T00:00:00.000Z",
          },
        }),
      ),
    );
    renderWithData(<BlamePanel />, { session: shallowSession });
    await waitFor(() =>
      expect(screen.getByText("Downloading the rest of the history…")).toBeTruthy(),
    );
    expect(screen.queryByText(/99%/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(requests).toContain("POST /api/hosts/github.com/repos/octo/purr/clone/cancel"),
    );
  });

  it("ends the line's history with `≤ sha` when it reaches a shallow root", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const page = linePage(blamePayload({ history: "shallow" })).map((record) =>
      record.kind === "end" ? { ...record, reason: "shallow" as const } : record,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        url.includes("/line-history")
          ? Promise.resolve(ndjson(page))
          : Promise.resolve({ ok: true, json: () => Promise.resolve(clonePayload()) }),
      ),
    );
    renderWithData(<BlamePanel />, { session: shallowSession });
    await waitFor(() => expect(screen.getByText("≤ before1")).toBeTruthy());
  });
});

// A line blame opened from a row is numbered in that row's blob: it blames
// the rows' revs, even while a push has moved the session's head past them.
describe("blame of a row from before a push", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("blames at the rows' head, not the session's newer one", async () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    const requests: string[] = [];
    vi.stubGlobal("fetch", routedFetch(requests));
    renderWithData(
      <RowRevsContext.Provider
        value={{ left: "base-sha", right: "rows-head", leftCommit: "base-sha" }}
      >
        <LineBlame path="src/widget.ts" side="RIGHT" line={4} repo="octo/purr" />
      </RowRevsContext.Provider>,
      { session },
    );
    await waitFor(() => expect(requests.some((url) => url.includes("/line-history"))).toBe(true));
    expect(
      paramOf(
        requests.find((url) => url.includes("/line-history"))!,
        "rev",
      ),
    ).toBe("rows-head");
  });

  it("blames a LEFT line at the commit the rows' diff names, not the view's", async () => {
    // The view (makeCommit's default) names another commit for this side.
    resetUi({ scope: "c1oid", path: "src/widget.ts" });
    const requests: string[] = [];
    vi.stubGlobal("fetch", routedFetch(requests));
    renderWithData(
      <RowRevsContext.Provider
        value={{ left: "rows-left", right: "c1oid", leftCommit: "rows-left-commit" }}
      >
        <LineBlame path="src/widget.ts" side="LEFT" line={4} repo="octo/purr" />
      </RowRevsContext.Provider>,
      { session },
    );
    await waitFor(() => expect(requests.some((url) => url.includes("/line-history"))).toBe(true));
    expect(
      paramOf(
        requests.find((url) => url.includes("/line-history"))!,
        "rev",
      ),
    ).toBe("rows-left-commit");
  });
});

const top = (
  sha: string,
  extra: Partial<Extract<LineHistoryRecord, { kind: "blame" }>["top"]> = {},
) => ({
  kind: "blame" as const,
  top: {
    blame: {
      line: 4,
      oid: sha.padEnd(40, "0"),
      short: sha,
      author: "Top Author",
      authorTime: "2026-08-30T00:00:00.000Z",
      summary: `top ${sha}`,
    },
    entry: null,
    ignoredRevs: 0,
    ignoredUnavailable: 0,
    ignoredInvalid: 0,
    ignoreList: null,
    sameAsFirst: false,
    ...extra,
  },
});
const walk: LineHistoryRecord = {
  kind: "walk",
  id: "walk-9",
  history: "full",
  start: { rev: "head-sha", path: "src/widget.ts", line: 4, side: "RIGHT" },
  deep: false,
};
const step = (index: number, overrides: Partial<LineHistoryEntry> = {}): LineHistoryRecord => ({
  kind: "entry",
  entry: {
    index,
    commit: {
      oid: `e${index}`.padEnd(40, "0"),
      short: `e${index}`.padEnd(7, "0"),
      author: "Someone",
      authorTime: "2025-01-01T00:00:00.000Z",
      summary: `change ${index}`,
      inPr: false,
    },
    kind: "change",
    parent: "p",
    before: { oid: "p", path: "src/widget.ts", exists: true, focusLine: 4 },
    after: { oid: `e${index}`, path: "src/widget.ts", exists: true, focusLine: 4 },
    predecessor: null,
    whitespaceOnly: false,
    ignoredByBlame: false,
    rows: [{ type: "add", oldNumber: null, newNumber: 4, text: `line at ${index}` }],
    trackedRow: 0,
    truncated: false,
    ...overrides,
  },
});

describe("how this line got here", () => {
  /** Answers each line-history request with the next scripted page; records the URLs. */
  const pages = (requests: string[], ...scripts: LineHistoryRecord[][]) =>
    vi.fn((url: string) => {
      requests.push(url);
      return Promise.resolve(ndjson(scripts.shift() ?? []));
    });

  it("labels each entry with what the server established", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal(
      "fetch",
      pages(
        [],
        [
          walk,
          top("a1"),
          step(0, { confidence: "likely", shape: "line" }),
          step(1, { source: { oid: "s", path: "old/place.ts", line: 9, relation: "moved" } }),
          step(2, { shape: "joined", joinedCount: 2, confidence: "likely" }),
          { kind: "end", reason: "first-seen", nextIndex: 3 },
        ],
      ),
    );
    renderWithData(<BlamePanel />, { session });
    await waitFor(() => expect(screen.getByText("Likely previous version")).toBeTruthy());
    expect(screen.getByText("Moved here from old/place.ts")).toBeTruthy();
    expect(screen.getByText("Joined from 2 lines")).toBeTruthy();
    expect(screen.getByText("First seen in e200000")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Search more files for copies" })).toBeTruthy();
  });

  it("the top states its own label, since the entry it repeats is left out", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const moved = step(0, {
      source: { oid: "s", path: "old/place.ts", line: 9, relation: "moved" },
    });
    const topEntry = moved.kind === "entry" ? { ...moved.entry, index: -1 } : null;
    vi.stubGlobal(
      "fetch",
      pages(
        [],
        [
          walk,
          top("e0", { sameAsFirst: true, entry: topEntry }),
          moved,
          { kind: "end", reason: "first-seen", nextIndex: 1 },
        ],
      ),
    );
    renderWithData(<BlamePanel />, { session });
    await waitFor(() => expect(screen.getByText("Moved here from old/place.ts")).toBeTruthy());
  });

  it("doesn't repeat the top's commit as the first entry", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal(
      "fetch",
      pages(
        [],
        [
          walk,
          top("e0", { sameAsFirst: true }),
          step(0),
          step(1),
          { kind: "end", reason: "first-seen", nextIndex: 2 },
        ],
      ),
    );
    renderWithData(<BlamePanel />, { session });
    await waitFor(() => expect(screen.getByText("change 1")).toBeTruthy());
    expect(screen.queryByText("change 0")).toBeNull();
  });

  it("collapses runs, merging them across pages, and expands one in place", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      pages(
        requests,
        [
          walk,
          top("a1"),
          step(0),
          step(1, { whitespaceOnly: true }),
          { kind: "collapsed", from: 1, to: 2, reason: "whitespace" },
          { kind: "end", reason: "more", nextIndex: 2 },
        ],
        [
          walk,
          step(2, { whitespaceOnly: true }),
          step(3),
          { kind: "collapsed", from: 2, to: 3, reason: "whitespace" },
          { kind: "end", reason: "first-seen", nextIndex: 4 },
        ],
      ),
    );
    renderWithData(<BlamePanel />, { session });
    const older = await waitFor(() => screen.getByRole("button", { name: "Show older" }));
    fireEvent.click(older);
    await waitFor(() => expect(screen.getByText("change 3")).toBeTruthy());
    expect(paramOf(requests[1]!, "from")).toBe("2");
    expect(paramOf(requests[1]!, "walk")).toBe("walk-9");
    const run = screen.getByRole("button", { name: "2 whitespace-only changes" });
    expect(screen.queryByText("change 1")).toBeNull();
    fireEvent.click(run);
    expect(screen.getByText("change 1")).toBeTruthy();
    expect(screen.getByText("change 2")).toBeTruthy();
  });

  it("asks for hidden whitespace when the diff hides it", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 }, { hideWhitespace: true });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      pages(requests, [walk, top("a1"), { kind: "end", reason: "first-seen", nextIndex: 0 }]),
    );
    renderWithData(<BlamePanel />, { session });
    await waitFor(() => expect(requests.length).toBe(1));
    expect(paramOf(requests[0]!, "ws")).toBe("hide");
  });

  it("says what the ignore list did, and shows ignored changes on request", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      pages(
        requests,
        [
          walk,
          top("a1", { ignoredRevs: 2, ignoredUnavailable: 1 }),
          { kind: "end", reason: "first-seen", nextIndex: 0 },
        ],
        [walk, top("b2"), { kind: "end", reason: "first-seen", nextIndex: 0 }],
      ),
    );
    renderWithData(<BlamePanel />, { session });
    await waitFor(() =>
      expect(
        screen.getByText(
          /Ignoring 2 revisions from .git-blame-ignore-revs \(1 not downloaded, so not ignored\)/,
        ),
      ).toBeTruthy(),
    );
    expect(paramOf(requests[0]!, "ignored")).toBe("collapse");
    fireEvent.click(screen.getByRole("button", { name: "Show ignored changes" }));
    await waitFor(() => expect(screen.getByText("top b2")).toBeTruthy());
    expect(paramOf(requests[1]!, "ignored")).toBe("show");
  });

  it("deep search asks for a deep walk", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      pages(
        requests,
        [walk, top("a1"), step(0), { kind: "end", reason: "first-seen", nextIndex: 1 }],
        [
          { ...walk, deep: true },
          top("a1"),
          step(0),
          { kind: "end", reason: "first-seen", nextIndex: 1 },
        ],
      ),
    );
    renderWithData(<BlamePanel />, { session });
    fireEvent.click(
      await waitFor(() => screen.getByRole("button", { name: "Search more files for copies" })),
    );
    await waitFor(() => expect(requests.length).toBe(2));
    expect(paramOf(requests[1]!, "deep")).toBe("1");
  });

  it("a paused page offers Retry, which asks for the same page again", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      pages(
        requests,
        [walk, top("a1"), step(0), { kind: "end", reason: "paused", nextIndex: 1 }],
        [walk, top("a1"), step(0), step(1), { kind: "end", reason: "first-seen", nextIndex: 2 }],
      ),
    );
    renderWithData(<BlamePanel />, { session });
    await waitFor(() => expect(screen.getByText(/Taking longer than expected/)).toBeTruthy());
    expect(screen.getByText("change 0"), "entries already shown stay").toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("change 1")).toBeTruthy());
    expect(paramOf(requests[1]!, "from")).toBe("0");
  });

  it.each(["unavailable", "paused", "error"] as const)(
    "a first page that ends %s before any top offers Retry",
    async (reason) => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
      const requests: string[] = [];
      vi.stubGlobal(
        "fetch",
        pages(
          requests,
          [walk, { kind: "end", reason, nextIndex: 0 }],
          [walk, top("a1"), step(0), { kind: "end", reason: "first-seen", nextIndex: 1 }],
        ),
      );
      renderWithData(<BlamePanel />, { session });
      fireEvent.click(await waitFor(() => screen.getByRole("button", { name: "Retry" })));
      await waitFor(() => expect(screen.getByText("change 0")).toBeTruthy());
      expect(requests).toHaveLength(2);
    },
  );

  it("passes walk navigation on BlameTop's 'Open commit' when sameAsFirst is true so LineSteps survive", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    const first = step(0, {
      commit: {
        oid: "a1".padEnd(40, "0"),
        short: "a100000",
        author: "Ann",
        authorTime: "2026-01-01T00:00:00Z",
        summary: "change 0",
        inPr: false,
      },
    });
    if (first.kind !== "entry") throw new Error("expected entry");
    vi.stubGlobal(
      "fetch",
      pages(requests, [
        walk,
        top("a1", { sameAsFirst: true, entry: first.entry }),
        first,
        step(1),
        { kind: "end", reason: "first-seen", nextIndex: 2 },
      ]),
    );
    renderWithData(<BlamePanel />, { session });
    const openBtns = await waitFor(() => screen.getAllByRole("button", { name: "Open commit" }));
    fireEvent.click(openBtns[0]!);
    expect(useUi.getState().activeCommit).toMatchObject({
      repoPath: "octo/purr",
      oid: "a1".padEnd(40, "0"),
      nav: {
        index: 0,
        walk: expect.objectContaining({ id: walk.id }),
      },
    });
  });

  it("offers 'File before' on modified HistoryRow entries and omits it on added entries", async () => {
    resetUi({
      pr: { locator: "L1", repoPath: "octo/purr", repoName: "purr", repoOwner: "octo", number: 7 },
      activeCommit: null,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            path: "src/widget.ts",
            truncated: false,
            history: "full",
            commits: [
              {
                oid: "c2oid0000000",
                short: "c2oid00",
                author: "Ann",
                date: "2026-05-02T00:00:00Z",
                subject: "rename and edit widget",
                path: "src/widget.ts",
                previousPath: "src/old-widget.ts",
                parent: "c1oid0000000",
                status: "renamed",
              },
              {
                oid: "c1oid0000000",
                short: "c1oid00",
                author: "Ann",
                date: "2026-05-01T00:00:00Z",
                subject: "create widget",
                path: "src/old-widget.ts",
                status: "added",
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );
    renderWithData(<HistoryPopoverContent path="src/widget.ts" />, { session });
    await waitFor(() => expect(screen.getByText("rename and edit widget")).toBeTruthy());

    const beforeBtns = screen.getAllByRole("button", { name: "File before" });
    expect(beforeBtns).toHaveLength(1);
    fireEvent.click(beforeBtns[0]!);

    const blobPanel = useUi.getState().panels.panels.find((p) => p.kind === "blob");
    expect(blobPanel).toMatchObject({
      path: "src/old-widget.ts",
      rev: "c1oid0000000",
    });
  });
});
