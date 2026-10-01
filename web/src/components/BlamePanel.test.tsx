import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { BlamePayload, ClonePayload, HistoryPayload, Side } from "@purr/api-types";

import { queryClient } from "../queryClient.ts";
import {
  emptyChurn,
  fixtureRef,
  makeCommit,
  makeFile,
  makeSession,
  renderWithData,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import type { SessionWithRanges } from "../lib/scope.ts";
import { useUi } from "../store.ts";
import { RowRevsContext } from "../lib/rowRevs.ts";
import { BlamePanel, BlameSection } from "./BlamePanel.tsx";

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

const routedFetch = (
  requests: string[],
  blame: BlamePayload | typeof FAIL = blamePayload(),
  history: HistoryPayload | typeof FAIL = historyPayload(),
) =>
  vi.fn((url: string) => {
    requests.push(url);
    if (url.includes("/blame")) {
      if (blame === FAIL) return Promise.reject(new Error("blame fetch failed"));
      return Promise.resolve({ ok: true, json: () => Promise.resolve(blame) });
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

describe("BlamePanel", () => {
  it("renders nothing when closed", () => {
    resetUi({ blamePanelOpen: false, blameTarget: null });
    const { container } = renderWithData(<BlamePanel />, { session });
    expect(container.querySelector(".blame-panel")).toBeNull();
  });

  it("renders nothing without a target even if open", () => {
    resetUi({ blamePanelOpen: true, blameTarget: null });
    const { container } = renderWithData(<BlamePanel />, { session });
    expect(container.querySelector(".blame-panel")).toBeNull();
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

      await waitFor(() => expect(requests.some((u) => u.includes("/blame"))).toBe(true));
      const blameReq = requests.find((u) => u.includes("/blame"))!;
      expect(paramOf(blameReq, "path")).toBe("src/widget.ts");
      expect(paramOf(blameReq, "rev")).toBe("head-sha");
      expect(paramOf(blameReq, "from")).toBe("4");
      expect(paramOf(blameReq, "to")).toBe("4");
    });

    it("head scope + LEFT: blames at the session base, not the head", async () => {
      open({ path: "src/widget.ts", side: "LEFT", line: 2 }, { scope: "head" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/blame"))).toBe(true));
      const blameReq = requests.find((u) => u.includes("/blame"))!;
      expect(paramOf(blameReq, "rev")).toBe("base-sha");
      expect(paramOf(blameReq, "from")).toBe("2");
    });

    it("single-commit scope + RIGHT: blames at the commit itself", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 }, { scope: "c1oid" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/blame"))).toBe(true));
      expect(
        paramOf(
          requests.find((u) => u.includes("/blame"))!,
          "rev",
        ),
      ).toBe("c1oid");
    });

    it("single-commit scope + LEFT: blames at the commit the view names for that side", async () => {
      open({ path: "src/widget.ts", side: "LEFT", line: 2 }, { scope: "c1oid" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/blame"))).toBe(true));
      expect(
        paramOf(
          requests.find((u) => u.includes("/blame"))!,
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

      await waitFor(() => expect(requests.some((u) => u.includes("/blame"))).toBe(true));
      const blameReq = requests.find((u) => u.includes("/blame"))!;
      expect(paramOf(blameReq, "rev")).toBe("head-sha");
      expect(paramOf(blameReq, "rev")).not.toContain("stale-oid");
      const historyReq = requests.find((u) => u.includes("/history"))!;
      expect(paramOf(historyReq, "rev")).toBe("head-sha");
    });
  });

  describe("error branches", () => {
    it("shows a load error for a failed blame fetch", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
      vi.stubGlobal("fetch", routedFetch([], FAIL));
      renderWithData(<BlamePanel />, { session });
      await waitFor(() => expect(screen.getByText(/Couldn't load blame/)).toBeTruthy());
    });

    it("shows a load error for a failed history fetch", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
      vi.stubGlobal("fetch", routedFetch([], blamePayload(), FAIL));
      renderWithData(<BlamePanel />, { session });
      await waitFor(() => expect(screen.getByText(/Couldn't load file history/)).toBeTruthy());
    });
  });

  it("a truncated history offers a link to see the rest on GitHub", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([], blamePayload(), historyPayload({ truncated: true })));
    renderWithData(<BlamePanel />, { session });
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

  it("offers 'View file at commit' which opens a pinned blob split panel", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    const viewFileBtn = screen.getAllByRole("button", { name: "View file at commit" })[0]!;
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

  it("offers 'View commit changes' which opens a commit session", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    const viewCommitBtn = screen.getAllByRole("button", { name: "View commit changes" })[0]!;
    expect(viewCommitBtn).toBeTruthy();
    fireEvent.click(viewCommitBtn);

    expect(useUi.getState().blamePanelOpen).toBe(false);
    expect(useUi.getState().activeCommit?.oid).toBe("c1oid");
    expect(useUi.getState().activeCommit?.owner).toBe("octo");
    expect(useUi.getState().activeCommit?.repo).toBe("purr");
  });

  it("Escape closes the panel (blameTarget survives, so reopening remembers it)", () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    const { container } = renderWithData(<BlamePanel />, { session });
    expect(container.querySelector(".blame-panel")).toBeTruthy();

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

  it("a commit outside the PR renders as a GitHub link, not a scope-selecting button", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("original scaffold")).toBeTruthy());
    const link = screen.getByRole("link", { name: "before1" });
    expect(link.getAttribute("href")).toBe("https://github.com/octo/purr/commit/before-pr-oid");
    expect(link.getAttribute("target")).toBe("_blank");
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
    "since:cafe11": {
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
    },
  },
});

describe("BlameSection on a since scope's left side", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a LEFT line in a since scope without leftCommit explains instead of requesting blame", () => {
    const spy = vi.spyOn(globalThis, "fetch");
    resetUi({ scope: "since:cafe11" });
    renderWithData(
      <BlameSection path="a.ts" side="LEFT" line={3} repo="o/r" prCommitOids={new Set()} />,
      { session: sessionWithSinceView({ from: "tree00" }) },
    );
    expect(document.body.textContent).toContain("No commit holds this side, so it has no blame");
    expect(spy.mock.calls.some((call) => requestUrl(call[0]).includes("/blame"))).toBe(false);
  });

  it("before the since view loads it is still loading, not 'no blame' — and requests nothing", () => {
    const spy = vi.spyOn(globalThis, "fetch");
    resetUi({ scope: "since:cafe11" });
    const { ranges: _none, ...withoutView } = sessionWithSinceView({ from: "tree00" });
    renderWithData(
      <BlameSection path="a.ts" side="LEFT" line={3} repo="o/r" prCommitOids={new Set()} />,
      { session: withoutView },
    );
    expect(document.body.textContent).not.toContain(
      "No commit holds this side, so it has no blame",
    );
    expect(document.body.textContent).toContain("Loading…");
    expect(spy.mock.calls.some((call) => requestUrl(call[0]).includes("/blame"))).toBe(false);
  });
});

describe("BlameSection on a replayed commit scope's left side", () => {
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
    renderWithData(
      <BlameSection path="a.ts" side="LEFT" line={3} repo="o/r" prCommitOids={new Set()} />,
      { session: replayedCommitSession },
    );

    await waitFor(() => expect(requests.some((u) => u.includes("/blame"))).toBe(true));
    const blameReq = requests.find((u) => u.includes("/blame"))!;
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
    renderWithData(
      <BlameSection path="a.ts" side="LEFT" line={3} repo="o/r" prCommitOids={new Set()} />,
      { session: replayedCommitSession },
    );

    expect(document.body.textContent).toContain("No commit holds this side, so it has no blame");
    expect(spy.mock.calls.some((call) => requestUrl(call[0]).includes("/blame"))).toBe(false);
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
    if (url.includes("/api/storage/clone")) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(clone) });
    }
    if (url.includes("/blame")) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(blame) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve(history) });
  });

describe("BlamePanel on a shallow clone", () => {
  it("renders no banner at all for a complete clone", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal("fetch", routedFetch(requests));
    const { container } = renderWithData(<BlamePanel />, { session });
    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    expect(container.querySelector(".blame-clone-banner")).toBeNull();
    expect(requests.some((request) => request.includes("/api/storage/clone"))).toBe(false);
  });

  it("drops the banner once the LIVE clone route says full, whatever the session snapshot says", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetchWithClone([], clonePayload({ state: "full" })));
    const { container } = renderWithData(<BlamePanel />, { session: shallowSession });
    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    expect(container.querySelector(".blame-clone-banner")).toBeNull();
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
    const trigger = sha.closest(".blame-commit-link");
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
      const found = container.querySelector(".blame-clone-banner [role='status']");
      expect(found).toBeTruthy();
      return found!;
    });
    expect(live.textContent).toBe("Downloading full history…");
    expect(live.textContent).not.toContain("43");
    // Still on screen, just not in the region that announces.
    const percent = container.querySelector(".blame-clone-progress");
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
        requests.filter((request) => request.includes("/api/storage/clone")).length;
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
        if (url.includes("/api/storage/clone")) {
          const payload = started ? deepeningClone(7) : clonePayload();
          started = true;
          return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
        }
        if (url.includes("/blame")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(blamePayload({ history: "shallow" })),
          });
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
        requests.filter((request) => request === "POST /api/storage/clone/octo/purr/deepen").length,
      ).toBe(1),
    );
  });

  it("offers no button for a clone purr did not create, but still says the blame is uncertain", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
    const { container } = renderWithData(<BlamePanel />, {
      session: makeSession({ ...session, clone: { managed: false, history: "shallow" } }),
    });
    await waitFor(() => expect(container.querySelector(".blame-clone-banner")).toBeTruthy());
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
    await waitFor(() => expect(requests).toContain("POST /api/storage/clone/octo/purr/deepen"));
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
    await waitFor(() => expect(requests).toContain("POST /api/storage/clone/octo/purr/deepen"));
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
    await waitFor(() => expect(requests).toContain("POST /api/storage/clone/octo/purr/cancel"));
  });

  it("says so in the history footer when the list ends at a shallow root", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal(
      "fetch",
      routedFetchWithClone(
        [],
        clonePayload(),
        blamePayload(),
        historyPayload({ history: "shallow" }),
      ),
    );
    renderWithData(<BlamePanel />, { session: shallowSession });
    await waitFor(() => expect(screen.getByText("Older history not downloaded yet")).toBeTruthy());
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
        <BlameSection
          path="src/widget.ts"
          side="RIGHT"
          line={4}
          repo="octo/purr"
          prCommitOids={new Set()}
        />
      </RowRevsContext.Provider>,
      { session },
    );
    await waitFor(() => expect(requests.some((url) => url.includes("/blame"))).toBe(true));
    expect(
      paramOf(
        requests.find((url) => url.includes("/blame"))!,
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
        <BlameSection
          path="src/widget.ts"
          side="LEFT"
          line={4}
          repo="octo/purr"
          prCommitOids={new Set()}
        />
      </RowRevsContext.Provider>,
      { session },
    );
    await waitFor(() => expect(requests.some((url) => url.includes("/blame"))).toBe(true));
    expect(
      paramOf(
        requests.find((url) => url.includes("/blame"))!,
        "rev",
      ),
    ).toBe("rows-left-commit");
  });
});
