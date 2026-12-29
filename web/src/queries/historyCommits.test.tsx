import { runSessionRefresh } from "./sessionMutations.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, act, cleanup, waitFor } from "@testing-library/react";
import type { HistoryPayload, LineBeforePayload } from "@purr/api-types";
import { emptyPage } from "../lib/lineHistory.ts";
import { queryClient } from "../queryClient.ts";
import {
  fixtureRef,
  makeSession,
  makeRangeView,
  makeFile,
  makeCommit,
  emptyReview,
  resetUi,
} from "../test/fixtures.tsx";
import { nextEpoch } from "../queries.ts";
import {
  blobKey,
  blobLinesKey,
  commentAnchorKey,
  commitDetailKey,
  commitDiffKey,
  fileBlameKey,
  historyKey,
  lineBeforeKey,
  lineHistoryBase,
  lineHistoryStepKey,
  lineMapKey,
  rangeViewKey,
  repoBlobKey,
  repoCommitDetailKey,
  repoCommitDiffKey,
  repoFileBlameKey,
  repoNextCommitKey,
} from "./keys.ts";
import { sessionQuery } from "./session.ts";
import { historyQuery, useHistory } from "./history.ts";
import { GLOBAL_READ_SCOPE, hostReadScope } from "../lib/prRef.ts";
import { fileBlameQuery, repoFileBlameQuery, useFileBlame } from "./blame.ts";
import { repoBlobQuery, useBlob } from "./blob.ts";
import { blobLinesQuery, useBlobLines } from "./lines.ts";
import { lineMapQuery, useLineMaps } from "./linemap.ts";
import { fetchLineBefore, lineBeforeQuery, useCachedLineBefore } from "./lineBefore.ts";
import {
  lineHistoryQuery,
  useArmClonePoll,
  useLineHistory,
  useLineHistoryStep,
} from "./lineHistory.ts";
import { cloneQuery } from "./clone.ts";
import { createProductionHarness } from "../test/productionHarness.tsx";
import {
  commitDetailQuery,
  commitDiffQuery,
  repoCommitDetailQuery,
  repoCommitDiffQuery,
  repoNextCommitQuery,
  useCommitDetail,
  useCommitDiff,
} from "./commits.ts";
import { commentAnchorQuery, resolveCommentAnchor, useCommentAnchor } from "./commentAnchor.ts";
import { elsewhere } from "./snapshot.ts";
import { resetAccountRevisionForTests, setAccountRevision, TEST_HOST } from "../test/hosts.ts";
import { seeEpoch } from "../lib/reviewOwners.ts";
import { addCommentAt, NOT_AT_HEAD_TOAST, refreshPr, SESSION_LOADING_TOAST } from "../actions.ts";

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

const makeSessionWithCommit = (snapshotId: string, head: string, base: string) =>
  makeSession({
    snapshotId,
    head,
    base,
    commits: [
      {
        oid: "c1",
        short: "c1",
        author: "dev",
        date: "2026-10-01",
        subject: "sub",
        body: "",
        files: [],
        reviewedCount: 0,
        fileCount: 0,
        mode: "shown",
        checks: null,
        left: "parent-1",
        baseline: "exact",
        resolution: "res-1",
        churn: {
          handwritten: { additions: 0, deletions: 0 },
          generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
          suffixes: [],
        },
      },
    ],
  });

const streamResponse = (items: unknown[]) =>
  new Response(items.map((x) => JSON.stringify(x)).join("\n") + "\n", { status: 200 });

describe("history, blame, blob, lines, linemap, and commit query definitions", () => {
  beforeEach(() => {
    nextEpoch(TEST_HOST);
    queryClient.clear();
    resetAccountRevisionForTests();
    resetUi({ pr: fixtureRef, scope: "head" });
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("real streamed chunks stay in their originating keys through Refresh", async () => {
    const start = { rev: "r", path: "f", line: 1, side: "RIGHT" as const };
    const options = { deep: false, ws: "show" as const, ignored: "collapse" as const };
    const walk = (id: string) => ({ kind: "walk", id, history: "full", deep: false, start });
    const end = { kind: "end", reason: "first-seen", nextIndex: 1 };
    const controls = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        const url = String(input);
        urls.push(url);
        const sid = new URL(url, "http://localhost").searchParams.get("snapshot")!;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              controls.set(sid, ctrl);
            },
          }),
          { status: 200 },
        );
      }),
    );
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    const h = renderHook(() => useLineHistory(start, options), { wrapper });
    await waitFor(() => expect(controls.has("A")).toBe(true));
    const emit = (sid: string, data: unknown) =>
      controls.get(sid)!.enqueue(new TextEncoder().encode(JSON.stringify(data) + "\n"));
    await act(async () => {
      emit("A", walk("walk-A"));
    });
    await waitFor(() => expect(h.result.current.pages[0]?.walk?.id).toBe("walk-A"));
    await act(async () => {
      queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "B" }));
    });
    await waitFor(() => expect(controls.has("B")).toBe(true));
    await act(async () => {
      emit("A", { kind: "collapsed", from: 0, to: 99, reason: "ignored" });
      emit("A", end);
      controls.get("A")!.close();
      emit("B", walk("walk-B"));
      emit("B", end);
      controls.get("B")!.close();
    });
    await waitFor(() => expect(h.result.current.pages[0]?.walk?.id).toBe("walk-B"));
    expect(h.result.current.pages[0]?.collapsed).toEqual([]);
    expect(
      queryClient.getQueryData(lineHistoryQuery(fixtureRef, "B", start, options, 0, null).queryKey)
        ?.walk?.id,
    ).toBe("walk-B");
  });

  it("a stale stream restarts and displays the new walk", async () => {
    const start = { rev: "r", path: "f", line: 1, side: "RIGHT" as const };
    const options = { deep: false, ws: "show" as const, ignored: "collapse" as const };
    const walk = (id: string) => ({ kind: "walk", id, history: "full", deep: false, start });
    const end = { kind: "end", reason: "first-seen", nextIndex: 1 };

    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return calls === 1
          ? streamResponse([walk("old"), { kind: "end", reason: "stale", nextIndex: 0 }])
          : streamResponse([walk("new"), end]);
      }),
    );
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    const h = renderHook(() => useLineHistory(start, options), { wrapper });
    await waitFor(() => expect(h.result.current.pages[0]?.walk?.id).toBe("new"));
    expect(calls).toBe(2);
  });

  it("a stream snapshot conflict sets the current pin notice", async () => {
    const start = { rev: "r", path: "f", line: 1, side: "RIGHT" as const };
    const options = { deep: false, ws: "show" as const, ignored: "collapse" as const };
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ code: "snapshot-changed", snapshotId: "B", error: "changed" }),
            { status: 409 },
          ),
      ),
    );
    await queryClient
      .fetchQuery({ ...lineHistoryQuery(fixtureRef, "A", start, options, 0, null), staleTime: 0 })
      .catch(() => {});
    expect(elsewhere(fixtureRef)).toMatchObject({ pinned: "A" });
  });

  it("C2-refresh-moves-observers-to-new-keys (history variant): own refresh moves history observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const { unmount, rerender } = renderHook(() => useHistory("src/file.ts", "head-rev", true), {
      wrapper,
    });

    const keyA = historyKey(fixtureRef, "snap-A", "src/file.ts", "head-rev");
    const queryA = queryClient.getQueryCache().find({ queryKey: keyA });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    rerender();

    const keyB = historyKey(fixtureRef, "snap-B", "src/file.ts", "head-rev");
    const queryB = queryClient.getQueryCache().find({ queryKey: keyB });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("C2-refresh-moves-observers-to-new-keys (blame variant): own refresh moves blame observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const { unmount, rerender } = renderHook(() => useFileBlame("src/file.ts", "head-rev", true), {
      wrapper,
    });

    const keyA = fileBlameKey(fixtureRef, "snap-A", "src/file.ts", "head-rev", true);
    const queryA = queryClient.getQueryCache().find({ queryKey: keyA });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    rerender();

    const keyB = fileBlameKey(fixtureRef, "snap-B", "src/file.ts", "head-rev", true);
    const queryB = queryClient.getQueryCache().find({ queryKey: keyB });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("C2-refresh-moves-observers-to-new-keys (blob variant): own refresh moves blob observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const { unmount, rerender } = renderHook(
      () => useBlob(fixtureRef.repoPath, "src/file.ts", "head-rev", true),
      { wrapper },
    );

    const keyA = blobKey(fixtureRef, "snap-A", "src/file.ts", "head-rev");
    const queryA = queryClient.getQueryCache().find({ queryKey: keyA });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    rerender();

    const keyB = blobKey(fixtureRef, "snap-B", "src/file.ts", "head-rev");
    const queryB = queryClient.getQueryCache().find({ queryKey: keyB });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("C2-refresh-moves-observers-to-new-keys (blobLines variant): own refresh moves lines observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const requests = [{ rev: "rev1", path: "src/file.ts", from: 1, to: 10 }];
    const { unmount, rerender } = renderHook(() => useBlobLines(requests), { wrapper });

    const keyA = blobLinesKey(fixtureRef, "snap-A", "rev1", "src/file.ts", 1, 10);
    const queryA = queryClient.getQueryCache().find({ queryKey: keyA });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    rerender();

    const keyB = blobLinesKey(fixtureRef, "snap-B", "rev1", "src/file.ts", 1, 10);
    const queryB = queryClient.getQueryCache().find({ queryKey: keyB });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("C2-refresh-moves-observers-to-new-keys (lineMap variant): own refresh moves linemap observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const reqs = [{ from: { rev: "r1", path: "p1" }, to: { rev: "r2", path: "p2" } }];
    const { unmount, rerender } = renderHook(() => useLineMaps(reqs), { wrapper });

    const keyA = lineMapKey(
      fixtureRef,
      "snap-A",
      { rev: "r1", path: "p1" },
      { rev: "r2", path: "p2" },
    );
    const queryA = queryClient.getQueryCache().find({ queryKey: keyA });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    rerender();

    const keyB = lineMapKey(
      fixtureRef,
      "snap-B",
      { rev: "r1", path: "p1" },
      { rev: "r2", path: "p2" },
    );
    const queryB = queryClient.getQueryCache().find({ queryKey: keyB });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("C2-refresh-moves-observers-to-new-keys (lineHistoryStep variant): own refresh moves step observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const commit = {
      repoPath: fixtureRef.repoPath,
      oid: "oid123",
      nav: {
        walk: {
          id: "w1",
          deep: false,
          scope: "head",
          start: { rev: "r1", path: "p1", line: 1, side: "RIGHT" as const },
        },
        index: 0,
        label: "Likely previous version",
      },
    };

    const { unmount, rerender } = renderHook(() => useLineHistoryStep(commit), { wrapper });

    const keyA = lineHistoryStepKey(fixtureRef, "snap-A", "w1", false, 0, "oid123");
    const queryA = queryClient.getQueryCache().find({ queryKey: keyA });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    rerender();

    const keyB = lineHistoryStepKey(fixtureRef, "snap-B", "w1", false, 0, "oid123");
    const queryB = queryClient.getQueryCache().find({ queryKey: keyB });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("C2-refresh-moves-observers-to-new-keys (commitDetail variant): own refresh moves commitDetail observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const { unmount, rerender } = renderHook(
      () => useCommitDetail(fixtureRef.repoPath, "c1oid", true),
      { wrapper },
    );

    const keyA = commitDetailKey(fixtureRef, "snap-A", "c1oid", "first");
    const queryA = queryClient.getQueryCache().find({ queryKey: keyA });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    rerender();

    const keyB = commitDetailKey(fixtureRef, "snap-B", "c1oid", "first");
    const queryB = queryClient.getQueryCache().find({ queryKey: keyB });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("C2-refresh-moves-observers-to-new-keys (commitDiff variant): own refresh moves commitDiff observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const { unmount, rerender } = renderHook(
      () =>
        useCommitDiff(fixtureRef.repoPath, "c1oid", {
          path: "file.ts",
          ws: false,
          enabled: true,
        }),
      { wrapper },
    );

    const keyA = commitDiffKey(fixtureRef, "snap-A", "c1oid", "file.ts", false, "first");
    const queryA = queryClient.getQueryCache().find({ queryKey: keyA });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    rerender();

    const keyB = commitDiffKey(fixtureRef, "snap-B", "c1oid", "file.ts", false, "first");
    const queryB = queryClient.getQueryCache().find({ queryKey: keyB });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("C2-refresh-moves-observers-to-new-keys (commentAnchor variant): own refresh moves commentAnchor observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSessionWithCommit("snap-A", "head-A", "base-A"));

    const file = { path: "a.ts", oldPath: "a.ts", displayPath: "a.ts" };
    const target = { side: "RIGHT" as const, line: 3 };

    const { unmount, rerender } = renderHook(
      () => useCommentAnchor(fixtureRef, "commit:c1", file, target),
      { wrapper },
    );

    const keyA = commentAnchorKey(
      fixtureRef,
      "snap-A",
      "commit:c1",
      "head-A",
      "base-A",
      { path: "a.ts", oldPath: "a.ts", displayPath: "a.ts" },
      { side: "RIGHT", line: 3 },
    );
    const queryA = queryClient.getQueryCache().find({ queryKey: keyA });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSessionWithCommit("snap-B", "head-B", "base-B"),
      );
    });
    rerender();

    const keyB = commentAnchorKey(
      fixtureRef,
      "snap-B",
      "commit:c1",
      "head-B",
      "base-B",
      { path: "a.ts", oldPath: "a.ts", displayPath: "a.ts" },
      { side: "RIGHT", line: 3 },
    );
    const queryB = queryClient.getQueryCache().find({ queryKey: keyB });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("repository-only variants keep ['repo', repoPath, ...] identity space without snapshotId", () => {
    const repoBlameDef = repoFileBlameQuery(
      GLOBAL_READ_SCOPE,
      "ownerX/repoY",
      "f.ts",
      "rev1",
      true,
    );
    expect(repoBlameDef.queryKey).toEqual(
      repoFileBlameKey(GLOBAL_READ_SCOPE, "ownerX/repoY", "f.ts", "rev1", true),
    );
    expect(repoBlameDef.queryKey[0]).toBe("repo");
    expect(repoBlameDef.meta.snapshotId).toBeUndefined();

    const repoBlobDef = repoBlobQuery(GLOBAL_READ_SCOPE, "ownerX/repoY", "f.ts", "rev1");
    expect(repoBlobDef.queryKey).toEqual(
      repoBlobKey(GLOBAL_READ_SCOPE, "ownerX/repoY", "f.ts", "rev1"),
    );
    expect(repoBlobDef.queryKey[0]).toBe("repo");
    expect(repoBlobDef.meta.snapshotId).toBeUndefined();

    const repoCommitDef = repoCommitDetailQuery(GLOBAL_READ_SCOPE, "ownerX/repoY", "oid1", "first");
    expect(repoCommitDef.queryKey).toEqual(
      repoCommitDetailKey(GLOBAL_READ_SCOPE, "ownerX/repoY", "oid1", "first"),
    );
    expect(repoCommitDef.queryKey[0]).toBe("repo");
    expect(repoCommitDef.meta.snapshotId).toBeUndefined();

    const repoDiffDef = repoCommitDiffQuery(
      GLOBAL_READ_SCOPE,
      "ownerX/repoY",
      "oid1",
      "f.ts",
      false,
      "first",
    );
    expect(repoDiffDef.queryKey).toEqual(
      repoCommitDiffKey(GLOBAL_READ_SCOPE, "ownerX/repoY", "oid1", "f.ts", false, "first"),
    );
    expect(repoDiffDef.queryKey[0]).toBe("repo");
    expect(repoDiffDef.meta.snapshotId).toBeUndefined();

    const repoNextDef = repoNextCommitQuery(GLOBAL_READ_SCOPE, "ownerX/repoY", "oid1");
    expect(repoNextDef.queryKey).toEqual(
      repoNextCommitKey(GLOBAL_READ_SCOPE, "ownerX/repoY", "oid1"),
    );
    expect(repoNextDef.queryKey[0]).toBe("repo");
    expect(repoNextDef.meta.snapshotId).toBeUndefined();

    const lineBeforeDef = lineBeforeQuery({
      scope: GLOBAL_READ_SCOPE,
      repoPath: "ownerX/repoY",
      rev: "rev1",
      path: "f.ts",
      line: 5,
      history: "full",
    });
    expect(lineBeforeDef.queryKey).toEqual(
      lineBeforeKey({
        scope: GLOBAL_READ_SCOPE,
        repoPath: "ownerX/repoY",
        rev: "rev1",
        path: "f.ts",
        line: 5,
        history: "full",
      }),
    );
    expect(lineBeforeDef.queryKey[0]).toBe("repo");
    expect(lineBeforeDef.meta.snapshotId).toBeUndefined();
  });

  it("lineBefore: fetchLineBefore evicts a retry answer", async () => {
    const ask = {
      scope: GLOBAL_READ_SCOPE,
      repoPath: "ownerX/repoY",
      rev: "rev1",
      path: "f.ts",
      line: 5,
      history: "full",
    };
    const def = lineBeforeQuery(ask);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ kind: "retry", reason: "slow" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const removeSpy = vi.spyOn(queryClient, "removeQueries");

    const answer = await fetchLineBefore(ask);
    expect(answer.kind).toBe("retry");
    expect(removeSpy).toHaveBeenCalledWith({ queryKey: def.queryKey, exact: true });
  });

  it("lineBefore: useCachedLineBefore observer receives updates when cache entry arrives", async () => {
    const ask = {
      scope: GLOBAL_READ_SCOPE,
      repoPath: "ownerX/repoY",
      rev: "rev1",
      path: "f.ts",
      line: 5,
      history: "full",
    };
    const def = lineBeforeQuery(ask);

    const { result, rerender } = renderHook(() => useCachedLineBefore(ask), { wrapper });
    expect(result.current).toBeUndefined();

    act(() => {
      const payload: LineBeforePayload = {
        kind: "exact",
        path: "f.ts",
        parent: "parentOid",
        line: 5,
        confidence: "exact",
      };
      queryClient.setQueryData(def.queryKey, payload);
    });
    rerender();

    expect(result.current).toEqual({
      kind: "exact",
      path: "f.ts",
      parent: "parentOid",
      line: 5,
      confidence: "exact",
    });
  });

  it("lineHistory: stale walk detection resets chain and removes cache entry", async () => {
    const start = { rev: "rev1", path: "file.ts", line: 10, side: "RIGHT" as const };
    const options = { deep: false, ws: "show" as const, ignored: "collapse" as const };

    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const pageDef = lineHistoryQuery(fixtureRef, "snap-A", start, options, 0, null);
    queryClient.setQueryData(pageDef.queryKey, {
      ...emptyPage(),
      end: { reason: "stale", nextIndex: 0 },
    });

    const removeSpy = vi.spyOn(queryClient, "removeQueries");

    renderHook(() => useLineHistory(start, options), { wrapper });

    await vi.waitFor(() => {
      expect(removeSpy).toHaveBeenCalledWith({
        queryKey: lineHistoryBase(fixtureRef, "snap-A", start, options),
      });
    });
  });

  it("shallow history arms clone polling in its provider client", async () => {
    const h = createProductionHarness();
    try {
      const repo = fixtureRef.repoPath;
      const def = cloneQuery(hostReadScope(fixtureRef.host), repo);
      const cloneData = {
        repo,
        state: "shallow" as const,
        progress: null,
        error: null,
        failure: null,
        bytes: 1024,
        remoteBytes: 2048,
        finishing: false,
        updatedAt: null,
      };
      h.client.setQueryData(def.queryKey, cloneData);
      renderHook(() => useArmClonePoll(true, 123), { wrapper: h.wrapper });
      await h.advance(10);
      expect(h.client.getQueryState(def.queryKey)?.isInvalidated).toBe(true);
    } finally {
      queryClient.clear();
      h.cleanup();
    }
  });

  it("refreshPr does not invalidate PR-bound placement queries because snapshotId isolates them", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/refresh")) {
        return Promise.resolve(
          new Response(JSON.stringify(makeSession({ snapshotId: "snap-B" })), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (url.includes("/review")) {
        return Promise.resolve(
          new Response(JSON.stringify(emptyReview), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (url.includes("/activity")) {
        return Promise.resolve(
          new Response(JSON.stringify({}), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
    });

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    await refreshPr(fixtureRef, false, { quiet: true });

    const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(invalidatedKeys.some((k) => Array.isArray(k) && k[0] === "linemap")).toBe(false);
    expect(invalidatedKeys.some((k) => Array.isArray(k) && k[0] === "lines")).toBe(false);
  });

  const request = { rev: "rev", path: "f", from: 1, to: 1 };
  const requests = [request];
  const start = { rev: "rev", path: "f", line: 1, side: "RIGHT" as const };
  const lineOptions = { deep: false, ws: "show" as const, ignored: "collapse" as const };
  const cold = [
    ["history", () => useHistory("f", "rev", true)],
    ["blame", () => useFileBlame("f", "rev", true)],
    ["blob", () => useBlob(fixtureRef.repoPath, "f", "rev")],
    ["lines", () => useBlobLines(requests)],
    [
      "linemap",
      () => useLineMaps([{ from: { rev: "a", path: "f" }, to: { rev: "b", path: "f" } }]),
    ],
    ["commit detail", () => useCommitDetail(fixtureRef.repoPath, "rev")],
    ["commit diff", () => useCommitDiff(fixtureRef.repoPath, "rev")],
    ["line history", () => useLineHistory(start, lineOptions)],
  ] as const;

  it.each(cold)("%s does not dispatch before its session pin loads", async (_, hook) => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        urls.push(String(url));
        return new Promise<Response>(() => {});
      }),
    );
    renderHook(
      () => {
        hook();
        return null;
      },
      { wrapper },
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(urls.filter((x) => !x.includes("/session"))).toEqual([]);
  });

  it("disabled history reader keeps observing cached canonical data", () => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    const def = historyQuery(fixtureRef, "A", "f", "rev");
    const data: HistoryPayload = {
      path: "f",
      commits: [],
      history: "full",
      truncated: false,
    };
    queryClient.setQueryData(def.queryKey, data);
    const h = renderHook(() => useHistory("f", "rev", false), { wrapper });
    expect(h.result.current.data).toEqual(data);
  });

  it("lines reader displays B rather than memoized A when Refresh finds both entries cached", async () => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    for (const sid of ["A", "B"]) {
      queryClient.setQueryData(blobLinesQuery(fixtureRef, sid, "rev", "f", 1, 1).queryKey, {
        ...request,
        lines: [sid],
      });
    }
    const h = renderHook(() => useBlobLines(requests), { wrapper });
    expect(h.result.current(request)).toMatchObject({ payload: { lines: ["A"] } });
    await act(async () => {
      queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "B" }));
    });
    h.rerender();
    expect(h.result.current(request)).toMatchObject({ payload: { lines: ["B"] } });
  });

  it("captured anchor identity cannot map to a later session baseline", async () => {
    const scope = "since:" + "a".repeat(40);
    const sessionA = makeSession({ snapshotId: "A", head: "head-A", base: "base-A" });
    const rangeA = makeRangeView({ left: "left-A", files: [makeFile("f")] });
    const sessionWithRangeA = { ...sessionA, ranges: { [scope]: rangeA } };
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, sessionA);
    queryClient.setQueryData(rangeViewKey(fixtureRef, "A", scope, "shown"), rangeA);
    const def = commentAnchorQuery(
      fixtureRef,
      sessionWithRangeA,
      scope,
      { path: "f", oldPath: "f", displayPath: "f" },
      { side: "LEFT", line: 1 },
    );
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "B", head: "head-B", base: "base-B" }),
    );
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        urls.push(String(url));
        return new Response(JSON.stringify({ status: "same", hunks: [] }), { status: 200 });
      }),
    );
    await queryClient.fetchQuery({ ...def, staleTime: 0 });
    expect(new URL(urls[0]!, "http://localhost").searchParams.get("snapshot")).toBe("A");
    expect(new URL(urls[0]!, "http://localhost").searchParams.get("to")).toBe("base-A");
  });

  it("a failed-only prefix reset clears only failed entries", async () => {
    const failed = ["boundary", "failed"] as const;
    const kept = ["boundary", "kept"] as const;
    queryClient.setQueryData(kept, [1]);
    await queryClient
      .fetchQuery({ queryKey: failed, queryFn: () => Promise.reject(new Error("x")), retry: false })
      .catch(() => {});
    await queryClient.resetQueries({
      queryKey: ["boundary"],
      predicate: (query) => query.state.status === "error",
    });
    expect(queryClient.getQueryState(failed)?.status).toBe("pending");
    expect(queryClient.getQueryData(kept)).toEqual([1]);
  });

  it("anchor resolution does not silently substitute another whitespace baseline", async () => {
    const scope = "since:" + "a".repeat(40);
    resetUi({ pr: fixtureRef, scope, hideWhitespace: true });
    const sessionA = makeSession({ snapshotId: "A", mode: "hidden", base: "base-A" });
    const rangeHidden = makeRangeView({
      left: "hidden-left",
      mode: "hidden",
      files: [makeFile("f")],
    });
    const sessionWithRangeHidden = { ...sessionA, ranges: { [scope]: rangeHidden } };
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, sessionA);
    queryClient.setQueryData(
      rangeViewKey(fixtureRef, "A", scope, "shown"),
      makeRangeView({ left: "shown-only", files: [makeFile("f")] }),
    );
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        urls.push(String(url));
        return new Response(JSON.stringify({ status: "same", hunks: [] }), { status: 200 });
      }),
    );
    await queryClient.fetchQuery({
      ...commentAnchorQuery(
        fixtureRef,
        sessionWithRangeHidden,
        scope,
        { path: "f", oldPath: "f", displayPath: "f" },
        { side: "LEFT", line: 1 },
      ),
      staleTime: 0,
    });
    expect(
      urls.some(
        (url) => new URL(url, "http://localhost").searchParams.get("from") === "shown-only",
      ),
    ).toBe(false);
  });

  it("omitting anchor identity is rejected at compile time and distinct baselines produce distinct keys", () => {
    const scope = "since:" + "a".repeat(40);
    const file = { path: "f", oldPath: "f", displayPath: "f" };
    const target = { side: "LEFT" as const, line: 1 };
    if (false as boolean) {
      // @ts-expect-error omitting anchor identity is rejected at compile time
      commentAnchorQuery(fixtureRef, "since:cafe", file, target);
    }
    const session1 = {
      ...makeSession({ snapshotId: "A", base: "base-A" }),
      ranges: { [scope]: makeRangeView({ left: "left-1", files: [makeFile("f")] }) },
    };
    const session2 = {
      ...makeSession({ snapshotId: "A", base: "base-A" }),
      ranges: { [scope]: makeRangeView({ left: "left-2", files: [makeFile("f")] }) },
    };
    const a = commentAnchorQuery(fixtureRef, session1, scope, file, target);
    const b = commentAnchorQuery(fixtureRef, session2, scope, file, target);
    expect(a.queryKey).not.toEqual(b.queryKey);
  });

  const C1 = "1".repeat(40);
  const C2 = "2".repeat(40);
  const C3 = "3".repeat(40);
  const TREE = "a".repeat(40);
  const probeScope = "since:" + C1;
  const probeFile = { path: "new.ts", oldPath: "middle.ts", displayPath: "new.ts" };

  let probeUrls: string[] = [];
  // oxlint-disable-next-line typescript/no-explicit-any
  let probePosts: any[] = [];

  function probeNetwork(status = "same") {
    probeUrls = [];
    probePosts = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        probeUrls.push(String(url));
        if (init?.method === "POST") {
          probePosts.push(JSON.parse(String(init.body)));
        }
        return new Response(
          JSON.stringify(init?.method === "POST" ? emptyReview : { status, hunks: [] }),
          { status: 200 },
        );
      }),
    );
  }

  function seedProbe(s = probeScope, left = TREE, to = C3) {
    const session = makeSession({
      snapshotId: "A",
      base: "base-A",
      head: C3,
      mode: "hidden",
      headFiles: [makeFile("new.ts", { oldPath: "original.ts" })],
      commits: [makeCommit({ oid: C2 }), makeCommit({ oid: C3 })],
    });
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, session);
    queryClient.setQueryData(
      rangeViewKey(fixtureRef, "A", s, "hidden"),
      makeRangeView({
        left,
        to,
        mode: "hidden",
        files: [makeFile("new.ts", { oldPath: "middle.ts", leftCommit: C2 })],
      }),
    );
    resetUi({ pr: fixtureRef, scope: s, path: "new.ts", booted: true, hideWhitespace: true });
    return session;
  }

  it("hidden since posting maps the LEFT row to the PR original path", async () => {
    seedProbe();
    probeNetwork();
    await addCommentAt(
      probeFile,
      { side: "LEFT", line: 3, revs: { left: TREE, right: C3, leftCommit: C2 } },
      "note",
    );
    const url = probeUrls.find((u) => u.includes("/linemap"));
    expect(new URL(url!, "http://localhost").searchParams.get("toPath")).toBe("original.ts");
  });

  it("synthetic replay tree cannot become the commit of a posted comment", async () => {
    seedProbe();
    probeNetwork("absent");
    await addCommentAt(
      probeFile,
      { side: "LEFT", line: 3, revs: { left: TREE, right: C3, leftCommit: C2 } },
      "note",
    );
    expect(probePosts.some((p) => p.commit === TREE || p.commitId === TREE)).toBe(false);
    expect(probePosts).toMatchObject([{ commit: C2 }]);
  });

  it("explicit range RIGHT rows use the range right revision rather than PR head", async () => {
    const s = C1 + ".." + C2;
    seedProbe(s, TREE, C2);
    probeNetwork();
    await addCommentAt(probeFile, { side: "RIGHT", line: 3 }, "note");
    const url = probeUrls.find((u) => u.includes("/linemap"));
    expect(url).toBeDefined();
    expect(new URL(url!, "http://localhost").searchParams.get("from")).toBe(C2);
  });

  it("commit scope LEFT rows retain their resolved left revision", async () => {
    seedProbe();
    resetUi({ pr: fixtureRef, scope: C2, path: "new.ts", booted: true, hideWhitespace: true });
    probeNetwork();
    await addCommentAt(probeFile, { side: "LEFT", line: 3 }, "note");
    expect(probeUrls.some((u) => u.includes("/linemap"))).toBe(true);
  });

  it("a comment is sent only as the account of its click, never one bound while its anchor resolves", async () => {
    seedProbe();
    resetUi({ pr: fixtureRef, scope: C2, path: "new.ts", booted: true, hideWhitespace: true });
    seeEpoch(fixtureRef, 3);
    const posts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") posts.push(url);
        if (url.includes("/linemap")) {
          // The tab is bound to another account while the anchor is resolved.
          await setAccountRevision("after");
          return new Response(JSON.stringify({ status: "same", hunks: [] }), { status: 200 });
        }
        return new Response(JSON.stringify(emptyReview), { status: 200 });
      }),
    );
    try {
      const outcome = await addCommentAt(probeFile, { side: "LEFT", line: 3 }, "note");
      expect(outcome.posted).toBe(false);
      expect(posts.filter((url) => url.includes("/review/comments"))).toEqual([]);
    } finally {
      resetAccountRevisionForTests();
    }
  });

  it("session resolution retains rename traversal after the viewed commit", async () => {
    const old = { path: "old.ts", oldPath: "old.ts", displayPath: "old.ts" };
    const s = makeSession({
      head: C3,
      commits: [
        makeCommit({ oid: C2, files: [makeFile("old.ts")] }),
        makeCommit({ oid: C3, files: [makeFile("new.ts", { oldPath: "old.ts" })] }),
      ],
      headFiles: [makeFile("new.ts")],
    });
    probeNetwork();
    const result = await resolveCommentAnchor(fixtureRef, s, C2, old, {
      side: "RIGHT",
      line: 2,
      revs: { left: "base-A", right: C2, leftCommit: null },
    });
    expect(result?.path).toBe("new.ts");
  });

  it("missing session is a loading condition, not evidence the line is outside the PR", async () => {
    resetUi({ pr: fixtureRef, scope: probeScope, booted: true });
    probeNetwork();
    const result = await addCommentAt(probeFile, { side: "RIGHT", line: 3 }, "note");
    expect(result.posted).toBe(false);
    expect("reason" in result ? result.reason : undefined).not.toBe(NOT_AT_HEAD_TOAST);
    expect("reason" in result ? result.reason : undefined).toBe(SESSION_LOADING_TOAST);
    expect(probePosts).toEqual([]);
  });

  it.each(["lines", "linemap"] as const)(
    "%s supports a changing request count without React dependency warnings",
    async (kind) => {
      queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const h = renderHook(
        ({ count }) =>
          kind === "lines"
            ? useBlobLines(
                Array.from({ length: count }, (_, i) => ({ ...request, path: "f" + i })),
                false,
              )
            : useLineMaps(
                Array.from({ length: count }, (_, i) => ({
                  from: { rev: "a", path: "f" + i },
                  to: { rev: "b", path: "f" + i },
                })),
                false,
              ),
        { wrapper, initialProps: { count: 1 } },
      );
      h.rerender({ count: 2 });
      h.rerender({ count: 0 });
      expect(error.mock.calls.filter((args) => String(args[0]).includes("changed size"))).toEqual(
        [],
      );
    },
  );

  it("stable requests preserve lines lookup through deep-equal writes", async () => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    const def = blobLinesQuery(fixtureRef, "A", "rev", "f", 1, 1);
    queryClient.setQueryData(def.queryKey, { ...request, lines: ["A"] });
    const h = renderHook(() => useBlobLines(requests, false), { wrapper });
    const before = h.result.current;
    await act(async () => {
      queryClient.setQueryData(def.queryKey, { ...request, lines: ["A"] });
    });
    h.rerender();
    expect(h.result.current).toBe(before);
  });

  it("linemap swaps cached payloads across Refresh and preserves equal-data lookup", async () => {
    const from = { rev: "a", path: "f" };
    const to = { rev: "b", path: "f" };
    const reqs = [{ from, to }];
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    for (const sid of ["A", "B"]) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      queryClient.setQueryData(lineMapQuery(fixtureRef, sid, from, to).queryKey, {
        status: "same",
        marker: sid,
      } as any);
    }
    const h = renderHook(() => useLineMaps(reqs, false), { wrapper });
    expect(h.result.current(from, to)).toMatchObject({ marker: "A" });
    const before = h.result.current;
    await act(async () => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      queryClient.setQueryData(lineMapQuery(fixtureRef, "A", from, to).queryKey, {
        status: "same",
        marker: "A",
      } as any);
    });
    h.rerender();
    expect(h.result.current).toBe(before);
    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "B" }),
      );
    });
    h.rerender();
    expect(h.result.current(from, to)).toMatchObject({ marker: "B" });
  });

  const refreshReaders = [
    [
      "history",
      () => useHistory("f", "rev", true),
      (sid: string) => historyQuery(fixtureRef, sid, "f", "rev").queryKey,
    ],
    [
      "blame",
      () => useFileBlame("f", "rev", true),
      (sid: string) => fileBlameQuery(fixtureRef, sid, "f", "rev").queryKey,
    ],
    [
      "commit detail",
      () => useCommitDetail(fixtureRef.repoPath, "rev"),
      (sid: string) => commitDetailQuery(fixtureRef, sid, "rev").queryKey,
    ],
    [
      "commit diff",
      () => useCommitDiff(fixtureRef.repoPath, "rev"),
      (sid: string) => commitDiffQuery(fixtureRef, sid, "rev", undefined, undefined).queryKey,
    ],
  ] as const;

  it.each(refreshReaders)("%s swaps cached payloads across Refresh", async (_, hook, key) => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    for (const sid of ["A", "B"]) {
      queryClient.setQueryData(key(sid) as readonly unknown[], { marker: sid, history: "full" });
    }
    const h = renderHook(() => hook().data as unknown, { wrapper });
    expect(h.result.current).toMatchObject({ marker: "A" });
    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "B" }),
      );
    });
    h.rerender();
    expect(h.result.current).toMatchObject({ marker: "B" });
  });
});
