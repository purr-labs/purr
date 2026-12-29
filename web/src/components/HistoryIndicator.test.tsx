// The header's clone-history chip (design §6, test 26): hidden for a complete
// clone, a percentage while downloading, one POST from the shallow state, no
// action at all for a clone purr did not create — and the invalidation of
// annotated blame/history the moment the download completes.

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { render, screen, waitFor, type RenderResult } from "@testing-library/react";
import { GLOBAL_READ_SCOPE, hostReadScope } from "../lib/prRef.ts";
import type {
  BlamePayload,
  ClonePayload,
  DeepenProgress,
  SessionClonePayload,
} from "@purr/api-types";

import { emptyPage } from "../lib/lineHistory.ts";
import {
  cloneKey,
  fileBlameKey,
  fileBlameQuery,
  repoFileBlameQuery,
  historyQuery,
  lineHistoryQuery,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { makeSession, resetUi, testRef } from "../test/fixtures.tsx";
import {
  loadingHost,
  OTHER_HOST,
  resetAccountRevisionForTests,
  seedHosts,
  TEST_HOST,
} from "../test/hosts.ts";
import { HistoryIndicator } from "./HistoryIndicator.tsx";

const ref = testRef(7);

const progress = (overrides: Partial<DeepenProgress> = {}): DeepenProgress => ({
  phase: "receiving",
  percent: 43,
  commitsLocal: 12_041,
  commitsTotal: 28_000,
  objectsDone: 100,
  objectsTotal: 200,
  bytesReceived: 1024,
  step: 2,
  startedAt: "2026-09-03T00:00:00.000Z",
  ...overrides,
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

/** The shape the fetch spy is called with, so `mock.calls` needs no assertion. */
type FakeFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

type FetchSpy = ReturnType<typeof vi.fn<FakeFetch>>;

/** Every recorded POST to `path`. */
const postsTo = (spy: FetchSpy, path: string): unknown[] =>
  spy.mock.calls.filter(([url, init]) => url === path && init?.method === "POST");

interface Harness {
  client: QueryClient;
  fetchSpy: FetchSpy;
  rendered: RenderResult;
}

/**
 * The app's own singleton client, not a fresh one: the invalidation this
 * component performs on a `full` transition goes through the same shared
 * client every query in the app lives in (same convention as
 * `SettingsModal.test.tsx`), so a test that used its own would be asserting
 * against a client nothing writes to.
 */
const mount = (clone: SessionClonePayload, cloneRoute?: ClonePayload): Harness => {
  const client = queryClient;
  client.setQueryData(sessionKey(ref), makeSession({ repo: "octo/purr", clone }));
  if (cloneRoute) client.setQueryData(cloneKey(hostReadScope(ref.host), "octo/purr"), cloneRoute);
  // Answers the clone route from the LIVE cache: several tests drive the state
  // machine by writing the cache directly, and an invalidation-driven refetch
  // must not clobber what they just set.
  const fetchSpy = vi.fn<FakeFetch>((url) =>
    Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve(
          url.includes("/repos/octo/purr/clone")
            ? (client.getQueryData(cloneKey(hostReadScope(ref.host), "octo/purr")) ??
                cloneRoute ??
                clonePayload())
            : {},
        ),
    }),
  );
  vi.stubGlobal("fetch", fetchSpy);
  const rendered = render(
    <QueryClientProvider client={client}>
      <HistoryIndicator />
    </QueryClientProvider>,
  );
  return { client, fetchSpy, rendered };
};

describe("HistoryIndicator", () => {
  beforeEach(() => {
    queryClient.clear();
    resetAccountRevisionForTests();
    resetUi({ pr: ref, booted: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders nothing at all for a complete clone, and makes no request", () => {
    const { fetchSpy, rendered } = mount({ managed: true, history: "full" });
    expect(rendered.container.querySelector("[data-history-indicator]")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("shows a spinner and the percentage while a download runs", () => {
    mount(
      { managed: true, history: "shallow" },
      clonePayload({ state: "deepening", progress: progress() }),
    );
    expect(screen.getByText("43%")).toBeTruthy();
  });

  it("shows the CURRENT step's receiving progress while there is no whole-job estimate yet", () => {
    // The first step of every job: nothing has been committed locally, so the
    // whole-job numerator is 0 and its estimate is null — but git is already
    // reporting objects, and a repo that finishes in one step (measured:
    // `cli/cli`) would otherwise show a bare "…" for the whole download.
    mount(
      { managed: true, history: "shallow" },
      clonePayload({
        state: "deepening",
        progress: progress({
          percent: null,
          commitsTotal: null,
          commitsLocal: 0,
          objectsDone: 3_000,
          objectsTotal: 4_000,
        }),
      }),
    );
    expect(screen.getByText("75%")).toBeTruthy();
  });

  it("never reads 100% from the step's own objects either — the job is not done", () => {
    // git reports `Receiving objects: 100%` and then spends time resolving
    // deltas, and there may be another step after this one. `full` is the only
    // thing that means finished.
    mount(
      { managed: true, history: "shallow" },
      clonePayload({
        state: "deepening",
        progress: progress({
          phase: "resolving",
          percent: null,
          commitsTotal: null,
          commitsLocal: 0,
          objectsDone: 929_495,
          objectsTotal: 929_495,
        }),
      }),
    );
    expect(screen.queryByText("100%")).toBeNull();
    expect(screen.getByText("99%")).toBeTruthy();
  });

  it("falls back to a commit count when neither a whole-job estimate nor an object count exists", () => {
    mount(
      { managed: true, history: "shallow" },
      clonePayload({
        state: "deepening",
        progress: progress({
          percent: null,
          commitsTotal: null,
          commitsLocal: 1234,
          objectsDone: 0,
          objectsTotal: 0,
        }),
      }),
    );
    // No honest denominator of any kind, so no invented percentage.
    expect(screen.queryByText(/%/)).toBeNull();
    expect(screen.getByText("1,234 commits")).toBeTruthy();
  });

  it("says `starting…` while git is still counting and no commit has been counted yet", () => {
    // A count of 0 is not "this repo has no commits": the depth fetch that
    // opened the PR writes only `FETCH_HEAD`, so until a step lands a ref
    // `rev-list --all` has nothing to count. "0 commits" would be the one
    // actively wrong thing this chip could say.
    mount(
      { managed: true, history: "shallow" },
      clonePayload({
        state: "deepening",
        progress: progress({
          phase: "counting",
          percent: null,
          commitsTotal: null,
          commitsLocal: 0,
          objectsDone: 0,
          objectsTotal: 0,
        }),
      }),
    );
    expect(screen.getByText("starting…")).toBeTruthy();
    expect(screen.queryByText("0 commits")).toBeNull();
  });

  it("still shows a bare ellipsis for the finishing fetch, which has no honest number", () => {
    mount(
      { managed: true, history: "shallow" },
      clonePayload({ state: "deepening", finishing: true, progress: progress({ percent: null }) }),
    );
    expect(screen.getByText("…")).toBeTruthy();
  });

  it("a managed shallow clone offers one click that POSTs the deepen route exactly once", async () => {
    const { fetchSpy } = mount({ managed: true, history: "shallow" }, clonePayload());
    const button = screen.getByRole("button", { name: "Download the full history" });
    button.click();
    await waitFor(() =>
      expect(postsTo(fetchSpy, "/api/hosts/github.com/repos/octo/purr/clone/deepen").length).toBe(
        1,
      ),
    );
  });

  it("re-reads the clone whenever a session payload arrives, so a terminal state cannot go stale", async () => {
    // The query stops polling on `failed` — correctly, a permanent failure is
    // not worth 1 Hz forever. But a session BUILD is exactly when the server
    // re-creates an evicted clone and re-arms a failed job through its
    // `after-open`/`on-demand` triggers, so a cached `failed` from before that
    // build must not survive it.
    const { client, fetchSpy } = mount(
      { managed: true, history: "shallow" },
      clonePayload({
        state: "failed",
        failure: "network",
        error: "Couldn't download the full history — you may be offline. Retry when connected.",
      }),
    );
    const cloneReads = (): number =>
      fetchSpy.mock.calls.filter(
        ([url, init]) => url.includes("/repos/octo/purr/clone") && init?.method === undefined,
      ).length;
    await waitFor(() => expect(screen.getByText("history")).toBeTruthy());
    await waitFor(() =>
      expect(
        client.getQueryState(cloneKey(hostReadScope(ref.host), "octo/purr"))?.fetchStatus,
      ).toBe("idle"),
    );
    const before = cloneReads();

    // A fresh session payload for the same PR — what `POST refresh` produces.
    client.setQueryData(sessionKey(ref), () =>
      makeSession({ repo: "octo/purr", clone: { managed: true, history: "shallow" } }),
    );
    await waitFor(() => expect(cloneReads()).toBeGreaterThan(before));
  });

  it("shows a download started elsewhere as soon as a session payload arrives", async () => {
    // P-a, the other half: the job may have been started by another window, by
    // Settings, or by this server's own `on-demand` trigger. A session payload is
    // the one thing that always arrives afterwards, and it re-reads the clone —
    // which must then arm the 1 Hz poll and show the progress, with nothing
    // client-side having asked for the download.
    const { client } = mount({ managed: true, history: "shallow" }, clonePayload());
    await waitFor(() => expect(screen.getByText("shallow")).toBeTruthy());

    // The server started one; the next session payload is what tells this client.
    client.setQueryData(
      cloneKey(hostReadScope(ref.host), "octo/purr"),
      clonePayload({ state: "deepening", progress: progress() }),
    );
    client.setQueryData(sessionKey(ref), () =>
      makeSession({ repo: "octo/purr", clone: { managed: true, history: "shallow" } }),
    );
    await waitFor(() => expect(screen.getByText("43%")).toBeTruthy());
  });

  it("hides once the LIVE clone route says full, even though the session snapshot still says shallow", () => {
    // The session's snapshot is from build time. A download that finished
    // while the tab stayed open must not keep offering to download history the
    // clone already has.
    const { rendered } = mount(
      { managed: true, history: "shallow" },
      clonePayload({ state: "full" }),
    );
    expect(rendered.container.querySelector("[data-history-indicator]")).toBeNull();
  });

  it("an UNMANAGED shallow clone is reported but offers no action", () => {
    const { rendered } = mount({ managed: false, history: "shallow" });
    expect(rendered.container.querySelector("[data-history-indicator]")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a failed download offers Retry", async () => {
    const { fetchSpy } = mount(
      { managed: true, history: "shallow" },
      clonePayload({
        state: "failed",
        failure: "network",
        error: "Couldn't download the full history — you may be offline. Retry when connected.",
      }),
    );
    const button = screen.getByRole("button", { name: "Retry downloading the full history" });
    button.click();
    await waitFor(() =>
      expect(
        fetchSpy.mock.calls.some(
          ([url]) => url === "/api/hosts/github.com/repos/octo/purr/clone/deepen",
        ),
      ).toBe(true),
    );
  });

  it("invalidates this PR's blame and history the moment the clone reaches full", async () => {
    const { client } = mount(
      { managed: true, history: "shallow" },
      clonePayload({ state: "deepening", progress: progress() }),
    );
    // Annotated answers computed while the clone was shallow.
    const blameDef = fileBlameQuery(ref, "unbound", "h.txt", "head-sha");
    const historyDef = historyQuery(ref, "unbound", "h.txt", "head-sha");
    const lineHistoryDef = lineHistoryQuery(
      ref,
      "unbound",
      { rev: "head-sha", path: "h.txt", line: 1, side: "RIGHT" },
      { deep: false, ws: false, ignored: false },
      0,
      null,
    );
    client.getQueryCache().build(client, { queryKey: blameDef.queryKey, meta: blameDef.meta });
    client.getQueryCache().build(client, { queryKey: historyDef.queryKey, meta: historyDef.meta });
    client.getQueryCache().build(client, {
      queryKey: lineHistoryDef.queryKey,
      meta: lineHistoryDef.meta,
    });
    client.setQueryData(blameDef.queryKey, {
      path: "h.txt",
      rev: "head-sha",
      from: 1,
      to: 1,
      ignoredRevs: 0,
      ignoredUnavailable: 0,
      ignoredInvalid: 0,
      ignoreList: null,
      history: "shallow",
      lines: [],
    });
    client.setQueryData(historyDef.queryKey, {
      path: "h.txt",
      commits: [],
      history: "shallow",
      truncated: false,
    });
    client.setQueryData(lineHistoryDef.queryKey, emptyPage());
    const repoBlame = repoFileBlameQuery(GLOBAL_READ_SCOPE, ref.repoPath, "h.txt", "head-sha");
    client.getQueryCache().build(client, { queryKey: repoBlame.queryKey, meta: repoBlame.meta });
    client.setQueryData(repoBlame.queryKey, client.getQueryData<BlamePayload>(blameDef.queryKey));
    const lookalike = historyQuery(ref, "unbound", "unflagged.txt", "head-sha");
    client.getQueryCache().build(client, {
      queryKey: lookalike.queryKey,
      meta: { ...lookalike.meta, historyDependent: undefined },
    });
    client.setQueryData(lookalike.queryKey, {
      path: "unflagged.txt",
      commits: [],
      history: "shallow",
      truncated: false,
    });
    expect(client.getQueryState(blameDef.queryKey)?.isInvalidated).toBe(false);

    client.setQueryData(
      cloneKey(hostReadScope(ref.host), "octo/purr"),
      clonePayload({ state: "full" }),
    );
    await waitFor(() => {
      expect(client.getQueryState(blameDef.queryKey)?.isInvalidated).toBe(true);
      expect(client.getQueryState(historyDef.queryKey)?.isInvalidated).toBe(true);
      expect(client.getQueryState(lineHistoryDef.queryKey)?.isInvalidated).toBe(true);
      expect(client.getQueryState(repoBlame.queryKey)?.isInvalidated).toBe(true);
      expect(client.getQueryState(lookalike.queryKey)?.isInvalidated).toBe(false);
    });
  });

  it("invalidates the repo's own reads on its server, not another's nor those of another repo", async () => {
    seedHosts(loadingHost(TEST_HOST), loadingHost(OTHER_HOST));
    resetUi({ pr: { ...ref, host: OTHER_HOST }, booted: true });
    const { client } = mount(
      { managed: true, history: "shallow" },
      clonePayload({ state: "deepening", progress: progress() }),
    );
    const [here, elsewhere, another] = [
      [OTHER_HOST, ref.repoPath] as const,
      [TEST_HOST, ref.repoPath] as const,
      [OTHER_HOST, "octo/another"] as const,
    ].map(([host, repoPath]) => {
      const { queryKey, meta } = repoFileBlameQuery(
        hostReadScope(host),
        repoPath,
        "h.txt",
        "head-sha",
      );
      client.getQueryCache().build(client, { queryKey, meta }).setData({});
      return () => client.getQueryState(queryKey)?.isInvalidated;
    });
    client.setQueryData(
      cloneKey(hostReadScope(ref.host), "octo/purr"),
      clonePayload({ state: "full" }),
    );
    await waitFor(() => expect(here?.()).toBe(true));
    expect(elsewhere?.()).toBe(false);
    expect(another?.()).toBe(false);
  });

  it("offers the download with its size when purr stopped short of one this big", async () => {
    const { fetchSpy } = mount(
      { managed: true, history: "shallow" },
      clonePayload({
        state: "large",
        remoteBytes: 1_200 * 1024 * 1024,
        error:
          "Downloading the rest of this repo's history needs about 1.2 GB — more than purr downloads on its own.",
      }),
    );
    // The size is in front of the user BEFORE they consent — the whole point of
    // the state.
    const button = await waitFor(() =>
      screen.getByRole("button", { name: /Download the full history/ }),
    );
    expect(button.getAttribute("aria-label")).toContain("1.2 GB");
    button.click();
    await waitFor(() =>
      expect(postsTo(fetchSpy, "/api/hosts/github.com/repos/octo/purr/clone/deepen").length).toBe(
        1,
      ),
    );
  });

  it("drops the percentage once the download is finishing, and offers Stop throughout", async () => {
    const { fetchSpy } = mount(
      { managed: true, history: "shallow" },
      clonePayload({
        state: "deepening",
        finishing: true,
        // A stale percentage from the last step, which must NOT be shown: there
        // are no more steps to measure against.
        progress: progress({ percent: 99 }),
      }),
    );
    expect(screen.queryByText("99%")).toBeNull();
    expect(screen.getByText("…")).toBeTruthy();
    screen.getByRole("button", { name: "Stop downloading the full history" }).click();
    await waitFor(() =>
      expect(postsTo(fetchSpy, "/api/hosts/github.com/repos/octo/purr/clone/cancel").length).toBe(
        1,
      ),
    );
  });

  it("does not invalidate on the FIRST observation of a full clone (nothing changed)", async () => {
    const { client } = mount(
      { managed: true, history: "shallow" },
      clonePayload({ state: "full" }),
    );
    const blame = fileBlameKey(ref, "unbound", "h.txt", "head-sha");
    client.setQueryData(blame, { path: "h.txt", lines: [], history: "full" });
    await waitFor(() => expect(useUi.getState().pr).toEqual(ref));
    expect(client.getQueryState(blame)?.isInvalidated).toBe(false);
  });
});
