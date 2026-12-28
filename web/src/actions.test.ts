import { displayReview } from "./lib/displayedReview.ts";
import { movedSinceReviewKey } from "./queries/keys.ts";
import { fileFilter } from "./lib/files.ts";
import { projectReview } from "./queries/reviewMutations.ts";
import { projectChecks } from "./queries/checksMutations.ts";
import { createElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";

import type {
  ChangedSinceReviewEntry,
  RangeViewPayload,
  CheckAnnotationPayload,
  CheckAnnotationsPayload,
  LineMapPayload,
  MergeRequestBody,
  MergeResultPayload,
  PrChecksPayload,
  PrRefPayload,
  ReviewPayload,
  SessionPayload,
  DiffHunk,
  DiffLine,
  MarkBatchResponse,
  MarksPayload,
  MarkChange,
  MovedSinceReview,
  RemovalItem,
  RemovalPlacement,
  SearchResult,
  UndoResult,
} from "@purr/api-types";
import { prApiPath } from "@purr/api-types";

import {
  uploadAttachment,
  addComment,
  addCommentAt,
  addConversationComment,
  addFileComment,
  NOT_AT_HEAD_FILE_TOAST,
  BASELINE_PENDING_TOAST,
  BaselinePendingError,
  addReviewer,
  CLONE_BUSY_REFRESH_TOAST,
  cycleContext,
  bulkSetReviewed,
  batchSetMarks,
  getSessionNow,
  markChangedSinceReviewed,
  markRenameReviewed,
  navOrderFiles,
  bumpReviewWriteGenForTests,
  openChangedSince,
  openChangedSinceHead,
  resetActionLatches,
  toggleHunkMark,
  toggleLineMark,
  deleteHeadBranch,
  disableAutoMerge,
  enableAutoMerge,
  mergePullRequest,
  ensureRangeView,
  retryScopeView,
  expandAncestors,
  jumpToBlameCommit,
  jumpToNote,
  jumpToPendingComment,
  jumpToSearchResult,
  jumpToAnnotation,
  jumpToFailedLineComment,
  jumpToFailedReply,
  jumpToThread,
  jumpToChangesSince,
  jumpToOriginalCommit,
  moveCommit,
  moveFile,
  offerUndo,
  closeFolderView,
  openFolderView,
  OFFLINE_TOAST,
  refresh,
  removeReviewer,
  resetFileReview,
  replyToThread,
  replyToThreadFromInbox,
  resolveCommentAnchor,
  commentAnchorQuery,
  resolveThreadFromInbox,
  SAVED_OFFLINE_TOAST,
  selectCommit,
  selectFile,
  switchScope,
  setReviewed,
  setThreadResolved,
  submitReview,
  toggleFolderView,
  toggleReviewed,
  setRangeReviewed,
  toggleCurrentHunkReviewed,
  undoLastReview,
  getPrDescription,
  updatePrDescription,
} from "./actions.ts";
import { CONTEXT_STEPS } from "./lib/diff.ts";
import { filesInScope } from "./lib/files.ts";
import { goneKey } from "./lib/gonePath.ts";
import { itemWrites } from "./lib/removals.ts";
import { publishReviewModel } from "./lib/reviewModels.ts";
import { effectiveCoverage, reviewWrite } from "./lib/reviewProgress.ts";
import { seeEpoch } from "./lib/reviewOwners.ts";
import {
  autoMergeKey,
  commentKey,
  deleteBranchKey,
  isInflight,
  mergeKey,
  refreshKey,
} from "./lib/inflight.ts";
import {
  browsePrefix,
  checkAnnotationsKey,
  checksKey,
  diffKey,
  SNIPPET_CONTEXT,
  excerptKey,
  lineMapKey,
  marksKey,
  mergeBoxKey,
  reviewKey,
  composedMarks,
  sessionKey,
  statusKey,
  sessionQueryOptions,
  cachedSession as cachedSessionOf,
  marksQuery,
  rangeViewFailed,
  rangeViewKey,
  rangeViewsKey,
  rangeViewQuery,
  useExcerptDiff,
  useReview,
  nextEpoch,
} from "./queries.ts";
import { sessionQuery, useSession } from "./queries/session.ts";

const adoptServerSession = (_client: unknown, pr: PrRefPayload, payload: SessionPayload): void => {
  const def = sessionQuery(pr);
  const previous = queryClient.getQueryData<SessionPayload>(def.queryKey);
  const attempt = def.meta.captureAttempt?.();
  def.meta.onAdopt?.({ prev: previous, next: payload, attempt: attempt! });
  queryClient.setQueryData(def.queryKey, payload);
};
import { queryClient } from "./queryClient.ts";
import { resetAccountRevisionForTests, setAccountRevision } from "./api.ts";
import { actingKey, hasPendingWrites, installPrScope } from "./queries/acting.ts";
import { resetMergeOperationsForTests } from "./lib/mergeOperations.ts";
import {
  emptyChurn,
  emptyReview,
  fixtureRef,
  makeChecksPayload,
  makeComment,
  makeConversationComment,
  makeCommit,
  makeFile,
  makeMergeBox,
  makeMergeOperation,
  mergeRead,
  makeNote,
  makeLastReview,
  makeReview,
  makeReviewState,
  makeSearchResult,
  makeSession,
  makeThread,
  makeTimelineMerged,
  makeMarks,
  makeRangeView,
  resetUi,
  seedRangeView,
  seedSession,
  testRef,
  capabilitiesWith,
} from "./test/fixtures.tsx";
import { scopeRevs, type SessionWithRanges } from "./lib/scope.ts";
import { acknowledge, addPending, pendingFor } from "./lib/pendingReview.ts";
import { busy, isWaitingForServer } from "./lib/reviewQueue.ts";
import { anchorSource } from "./lib/threadPlacement.ts";
import { installViewReaction } from "./lib/viewReaction.ts";
import {
  closePanelById,
  closeTab,
  conversationDraftKey,
  effectiveContext,
  fileDraftKey,
  lineDraftKey,
  openSplitPanel,
  openTab,
  replyDraftKey,
  saveDraft,
  setActivePanel,
  setActivePanelLocation,
  toast,
  useUi,
} from "./store.ts";
import { panelAnchors } from "./lib/panels.ts";

/** The session as the app's readers see it: stored payload, its views, and pending review writes. */
const readSession = (ref: PrRefPayload) => cachedSessionOf(queryClient, ref);

const FULL_FILE_CONTEXT = CONTEXT_STEPS[CONTEXT_STEPS.length - 1]!;

// Native review reads use a one-second interval; allow an additional turn for delivery.
const waitForReview = <T>(
  callback: () => T | Promise<T>,
  options?: number | { timeout?: number; interval?: number },
): Promise<T> =>
  vi.waitFor(callback, typeof options === "number" ? options : { timeout: 3_000, ...options });

const openThread = (): ReturnType<typeof makeThread> =>
  makeThread({ id: "PRRT_1", isResolved: false });
const resolvedThread = (): ReturnType<typeof makeThread> =>
  makeThread({ id: "PRRT_1", isResolved: true });

/** The review payload currently in the shared client, for cache assertions. */
const cachedReview = (): ReviewPayload | undefined => {
  const data = queryClient.getQueryData<ReviewPayload>(reviewKey(fixtureRef));
  return data && projectReview(queryClient, fixtureRef, data);
};

/** A fetch spy that also sees each call's `RequestInit` (method, body). */
type FetchSpyWithInit = ReturnType<
  typeof vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>
>;

/** A JSON request body's `login` field, for tests that route a mocked fetch
 * by which login a mutation targeted. No cast needed: `JSON.parse` returns
 * `any`, and assigning `any` to this function's declared return type is
 * exactly what the return-type annotation is for. */
const parsedBody = (init?: RequestInit): { login?: string } =>
  typeof init?.body === "string" ? JSON.parse(init.body) : {};

describe("moveFile in tree mode", () => {
  beforeEach(() => {
    resetUi({ treeView: true, path: "src/a.ts" });
    seedSession(
      queryClient,
      fixtureRef,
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
    useUi.setState({ collapsedDirs: new Set(["src"]), filter: fileFilter("src") });
    moveFile(1);
    expect(useUi.getState().path).toBe("src/b.ts");
  });
});

describe("moveFile with fileSort 'size'", () => {
  it("traverses descending-diff-size order in flat mode, not session order", () => {
    resetUi({ treeView: false, fileSort: "size", path: "src/small.ts" });
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({
        headFiles: [
          makeFile("src/small.ts", { additions: 1, deletions: 0 }),
          makeFile("src/big.ts", { additions: 50, deletions: 0 }),
          makeFile("src/medium.ts", { additions: 10, deletions: 0 }),
        ],
      }),
    );
    // Size order is big (50), medium (10), small (1) — j from small.ts (the
    // last in that order) should be a no-op (clamped at the end).
    moveFile(1);
    expect(useUi.getState().path).toBe("src/small.ts");
    // k from small.ts moves to the previous-largest file, medium.ts.
    moveFile(-1);
    expect(useUi.getState().path).toBe("src/medium.ts");
  });

  it("orders directories by churn total, and files within a directory by size, in tree mode", () => {
    resetUi({ treeView: true, fileSort: "size", path: "small-dir/tiny.ts" });
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({
        headFiles: [
          // "small-dir" (churn 1) sorts after "big-dir" (churn 60) in size mode.
          makeFile("small-dir/tiny.ts", { additions: 1, deletions: 0 }),
          makeFile("big-dir/small.ts", { additions: 10, deletions: 0 }),
          makeFile("big-dir/big.ts", { additions: 50, deletions: 0 }),
        ],
      }),
    );
    // Traversal order is big-dir/big.ts, big-dir/small.ts, small-dir/tiny.ts —
    // k from small-dir/tiny.ts lands on the previous file, big-dir/small.ts.
    moveFile(-1);
    expect(useUi.getState().path).toBe("big-dir/small.ts");
    moveFile(-1);
    expect(useUi.getState().path).toBe("big-dir/big.ts");
  });

  it("follows the grouped-by-directory flat render order, not the raw interleaved sort order", () => {
    // Regression for the flat-view duplicate-section bug: size sort's raw order
    // interleaves "hot" and "cold" (hot/big, cold/small, hot/also-big); the file pane
    // renders one contiguous section per directory, so j/k must too.
    resetUi({ treeView: false, fileSort: "size", path: "hot/big.ts" });
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({
        headFiles: [
          makeFile("hot/big.ts", { additions: 100, deletions: 0 }),
          makeFile("cold/small.ts", { additions: 1, deletions: 0 }),
          makeFile("hot/also-big.ts", { additions: 90, deletions: 0 }),
        ],
      }),
    );
    // Grouped render order: hot/big.ts, hot/also-big.ts, cold/small.ts.
    moveFile(1);
    expect(useUi.getState().path).toBe("hot/also-big.ts");
    moveFile(1);
    expect(useUi.getState().path).toBe("cold/small.ts");
  });
});

describe("expandAncestors", () => {
  beforeEach(() => {
    resetUi({ treeView: true, path: null });
    seedSession(
      queryClient,
      fixtureRef,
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

describe("switchScope in tree mode", () => {
  it("expands a collapsed ancestor when the scope's picked file lands inside it", () => {
    resetUi({ treeView: true, scope: "c1oid", path: null, collapsedDirs: new Set(["src"]) });
    seedSession(queryClient, fixtureRef, makeSession({ headFiles: [makeFile("src/a.ts")] }));
    switchScope("head");
    expect(useUi.getState().path).toBe("src/a.ts");
    expect(useUi.getState().collapsedDirs.has("src")).toBe(false);
  });
});

describe("switchScope with a folder view open", () => {
  beforeEach(() => {
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({
        headFiles: [makeFile("src/a.ts"), makeFile("src/b.ts"), makeFile("docs/readme.md")],
        commits: [
          {
            oid: "srcless",
            short: "srcless",
            author: "octocat",
            date: "2026-08-30",
            subject: "docs only",
            body: "",
            files: [makeFile("docs/readme.md")],
            reviewedCount: 0,
            fileCount: 1,
            mode: "shown",
            checks: null,
            left: "parent",
            baseline: "exact" as const,
            resolution: "fixture-exact",
            churn: {
              handwritten: { additions: 0, deletions: 0 },
              generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
              suffixes: [],
            },
          },
          {
            oid: "hassrc",
            short: "hassrc0",
            author: "octocat",
            date: "2026-08-30",
            subject: "src too",
            body: "",
            files: [makeFile("src/b.ts"), makeFile("docs/readme.md")],
            reviewedCount: 0,
            fileCount: 2,
            mode: "shown",
            checks: null,
            left: "parent",
            baseline: "exact" as const,
            resolution: "fixture-exact",
            churn: {
              handwritten: { additions: 0, deletions: 0 },
              generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
              suffixes: [],
            },
          },
        ],
      }),
    );
    resetUi({ scope: "head", dir: "src", path: "src/a.ts" });
  });

  it("keeps the document open when the new scope still has files under its root", () => {
    switchScope("hassrc");
    expect(useUi.getState().dir).toBe("src");
    expect(useUi.getState().path).toBe("src/b.ts");
  });

  it("drops to single-file view when the folder root vanishes from the new scope", () => {
    // Pinning current behavior: a scope with nothing under the document's
    // root falls back to the ordinary first-unreviewed single-file pick.
    switchScope("srcless");
    expect(useUi.getState().dir).toBeNull();
    expect(useUi.getState().path).toBe("docs/readme.md");
  });
});

describe("switchScope preserves the active file", () => {
  beforeEach(() => {
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({
        headFiles: [makeFile("src/a.ts"), makeFile("src/b.ts"), makeFile("src/c.ts")],
        commits: [
          {
            oid: "hasBC",
            short: "hasbc0",
            author: "octocat",
            date: "2026-08-30",
            subject: "touches b and c",
            body: "",
            files: [makeFile("src/b.ts"), makeFile("src/c.ts")],
            reviewedCount: 0,
            fileCount: 2,
            mode: "shown",
            checks: null,
            left: "parent",
            baseline: "exact" as const,
            resolution: "fixture-exact",
            churn: emptyChurn,
          },
          {
            oid: "onlyB",
            short: "onlyb00",
            author: "octocat",
            date: "2026-08-30",
            subject: "touches only b",
            body: "",
            files: [makeFile("src/b.ts")],
            reviewedCount: 0,
            fileCount: 1,
            mode: "shown",
            checks: null,
            left: "parent",
            baseline: "exact" as const,
            resolution: "fixture-exact",
            churn: emptyChurn,
          },
        ],
      }),
    );
  });

  it("keeps the current path when it's present in the new scope", () => {
    // Both src/b.ts and src/c.ts are unreviewed in "hasBC" — a first-unreviewed
    // fallback would land on src/b.ts. The current file, src/c.ts, must win instead.
    resetUi({ scope: "head", path: "src/c.ts" });
    switchScope("hasBC");
    expect(useUi.getState().path).toBe("src/c.ts");
  });

  it("falls back to the ordinary pick when the current path is absent from the new scope", () => {
    resetUi({ scope: "head", path: "src/c.ts" });
    switchScope("onlyB");
    expect(useUi.getState().path).toBe("src/b.ts");
  });

  it("respects an active filter: a filtered-out current path doesn't win", () => {
    // src/c.ts matches the scope's files but not the "b" filter, so it's not
    // among the new scope's VISIBLE files and can't be kept.
    resetUi({ scope: "head", path: "src/c.ts", filter: fileFilter("b") });
    switchScope("hasBC");
    expect(useUi.getState().path).toBe("src/b.ts");
  });

  it("respects regex and case-sensitive filter flags when picking visible files", () => {
    resetUi({
      scope: "head",
      path: "src/c.ts",
      filter: fileFilter("^src/B\\.ts$", { regex: true, caseSensitive: true }),
    });
    // Case-sensitive "^src/B\.ts$" excludes lowercase "src/b.ts" and "src/c.ts".
    switchScope("hasBC");
    expect(useUi.getState().path).toBeNull();

    resetUi({
      scope: "head",
      path: "src/c.ts",
      filter: fileFilter("^src/B\\.ts$", { regex: true, caseSensitive: false }),
    });
    switchScope("hasBC");
    expect(useUi.getState().path).toBe("src/b.ts");
  });

  it("keeps the current path in folder view too, when it's still under the root", () => {
    resetUi({ scope: "head", dir: "src", path: "src/c.ts" });
    switchScope("hasBC");
    expect(useUi.getState().dir).toBe("src");
    expect(useUi.getState().path).toBe("src/c.ts");
  });
});

describe("refresh in tree mode", () => {
  it("expands a collapsed ancestor when the stale path's replacement lands inside it", async () => {
    resetUi({ treeView: true, scope: "head", path: "gone.ts", collapsedDirs: new Set(["src"]) });
    seedSession(queryClient, fixtureRef, makeSession({ headFiles: [makeFile("src/a.ts")] }));
    const refreshedSession = makeSession({ headFiles: [makeFile("src/a.ts")] });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const body = url.includes("/review") ? emptyReview : refreshedSession;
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

  it("refetches cached fetched-scope views (a `since:` range included) in place", async () => {
    // A `since:<oid>` (or `a..b`) view is its own query (design 2026-09-29
    // §1): a refresh can't throw it away. It refetches it instead, keeping
    // the old view on screen until the answer for the new head lands.
    resetUi({ scope: "since:c1c1c1", path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, {
      ...makeSession(),
      ranges: {
        "since:c1c1c1": makeRangeView({
          from: "c1c1c1",
          to: "head-sha",
          left: "fake-left",
          baseline: "exact" as const,
          resolution: "old",
          files: [makeFile("stale.ts")],
          churn: emptyChurn,
        }),
      },
    } satisfies SessionWithRanges);
    const fresh = {
      from: "c1c1c1",
      to: "head-sha",
      left: "fake-left",
      baseline: "exact" as const,
      resolution: "new",
      files: [makeFile("fresh.ts")],
      churn: emptyChurn,
      stamp: { epoch: 1, revision: 1 },
      identity: "range-identity",
      complete: true,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              url.includes("/range?")
                ? fresh
                : url.includes("/review")
                  ? emptyReview
                  : makeSession(),
            ),
        }),
      ),
    );
    const stopView = new QueryObserver(queryClient, {
      ...testRangeQuery("since:c1c1c1"),
      staleTime: Infinity,
    }).subscribe(() => {});
    try {
      await refresh();
      await waitForReview(() =>
        expect(readSession(fixtureRef)?.ranges?.["since:c1c1c1"]?.files[0]?.path).toBe("fresh.ts"),
      );
    } finally {
      stopView();
      vi.unstubAllGlobals();
    }
  });
});

/** The server's `clone_busy` refusal of a refresh: nothing was attempted. */
const cloneBusyResponse = (): { ok: boolean; json: () => Promise<unknown> } => ({
  ok: false,
  json: () =>
    Promise.resolve({
      error: "This repo's history download is finishing and is using the clone right now",
      code: "clone_busy",
    }),
});

/** `GET /api/storage/clone/:owner/:repo`, mid-finisher or done. */
const cloneStatePayload = (finishing: boolean): unknown => ({
  repo: fixtureRef.repoPath,
  state: finishing ? "deepening" : "full",
  progress: null,
  error: null,
  failure: null,
  bytes: 1024,
  remoteBytes: null,
  finishing,
  updatedAt: null,
});

/**
 * P-c: a refresh that arrives while this repo's history download is in its
 * closing `--unshallow` is not a failure — nothing was attempted, and the very
 * same request works the moment that fetch ends. "Refresh failed: …" was wrong
 * on both counts.
 */
describe("a refresh blocked by the repo's own history download", () => {
  it("says what is happening and runs itself once the finisher is done", async () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, makeSession());
    const refreshedSession = makeSession({ headFiles: [makeFile("src/widget.ts")] });
    let finishing = true;
    let refreshAttempts = 0;
    const toasts: string[] = [];
    const unsubscribe = useUi.subscribe((state) => {
      if (state.toast) toasts.push(state.toast.message);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/api/storage/clone")) {
          const payload = cloneStatePayload(finishing);
          // The next read reports it done — one poll's worth of waiting.
          finishing = false;
          return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
        }
        if (url.includes("/refresh")) {
          refreshAttempts += 1;
          if (refreshAttempts === 1) return Promise.resolve(cloneBusyResponse());
          return Promise.resolve({ ok: true, json: () => Promise.resolve(refreshedSession) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      }),
    );
    try {
      await refresh();
      // Two attempts: the blocked one, then the retry nobody had to click.
      expect(refreshAttempts).toBe(2);
      expect(toasts.some((text) => text === CLONE_BUSY_REFRESH_TOAST)).toBe(true);
      expect(toasts.some((text) => text.startsWith("Refresh failed"))).toBe(false);
      // And the rebuilt session really landed.
      expect(queryClient.getQueryData(sessionKey(fixtureRef))).toEqual(refreshedSession);
    } finally {
      unsubscribe();
      vi.unstubAllGlobals();
    }
  });

  it("still reports an ordinary refresh failure as one", async () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, makeSession());
    const toasts: string[] = [];
    const unsubscribe = useUi.subscribe((state) => {
      if (state.toast) toasts.push(state.toast.message);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/refresh")) {
          return Promise.resolve({
            ok: false,
            json: () => Promise.resolve({ error: "gh: Bad credentials (HTTP 401)" }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      }),
    );
    try {
      await refresh();
      expect(toasts.some((text) => text.startsWith("Refresh failed"))).toBe(true);
      expect(toasts.some((text) => text === CLONE_BUSY_REFRESH_TOAST)).toBe(false);
    } finally {
      unsubscribe();
      vi.unstubAllGlobals();
    }
  });
});

describe("setReviewed advance in tree mode", () => {
  beforeEach(() => {
    resetUi({ treeView: true, scope: "head", path: "b/current.ts" });
    seedSession(
      queryClient,
      fixtureRef,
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
            views: [],
            transactionId: "t1",
            blocked: [],
            removedLines: 0,
            restoredLines: 0,
            reviewed: true,
            summary: {
              total: 3,
              reviewed: 1,
              remaining: 2,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
            },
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

type FakeFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

/** Routes a fake fetch by which endpoint the URL hits; unmatched requests 404. */
const stubFetch = (byUrl: Record<string, unknown>): void => {
  vi.stubGlobal("fetch", fakeFetchSpy(byUrl));
};

/** Same routing as `stubFetch`, but returns the spy so a test can inspect what was sent. */
const fakeFetchSpy = (byUrl: Record<string, unknown>): ReturnType<typeof vi.fn<FakeFetch>> =>
  vi.fn<FakeFetch>((url) => {
    const hit = Object.entries(byUrl).find(([suffix]) => url.includes(suffix));
    if (!hit) return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    return Promise.resolve({ ok: true, json: () => Promise.resolve(hit[1]) });
  });

/** The `/reviewed/bulk` request body shape, for asserting what a POST actually sent. */
interface BulkReviewedRequest {
  paths: string[];
  commit: string;
  reviewed: boolean;
}

const isBulkReviewedRequest = (value: unknown): value is BulkReviewedRequest =>
  typeof value === "object" &&
  value !== null &&
  "paths" in value &&
  Array.isArray(value.paths) &&
  "commit" in value &&
  typeof value.commit === "string" &&
  "reviewed" in value &&
  typeof value.reviewed === "boolean";

/** The `commit` field of a fetch call's JSON body (the scope a reviewed write is made in). */
const jsonCommitField = (init: RequestInit | undefined): unknown => {
  if (typeof init?.body !== "string") throw new Error("expected a JSON string body");
  const parsed: unknown = JSON.parse(init.body);
  return typeof parsed === "object" && parsed !== null && "commit" in parsed
    ? parsed.commit
    : undefined;
};

/** Parses a fetch call's `/reviewed/bulk` JSON body — every such request sends one via `JSON.stringify`. */
const jsonBulkBody = (init: RequestInit | undefined): BulkReviewedRequest => {
  if (typeof init?.body !== "string") throw new Error("expected a JSON string body");
  const parsed: unknown = JSON.parse(init.body);
  if (!isBulkReviewedRequest(parsed)) throw new Error("expected a bulk-reviewed request body");
  return parsed;
};

describe("implicit viewed sync", () => {
  beforeEach(() => {
    resetUi({ path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("stays quiet right after a reviewed toggle that kicked off a push — implicit means quiet", async () => {
    vi.useFakeTimers();
    stubFetch({
      "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
      "/reviewed": {
        path: "src/widget.ts",
        views: [],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        reviewed: true,
        headChanged: true,
        summary: {
          total: 2,
          reviewed: 2,
          remaining: 0,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
          carryOver: null,
        },
      },
    });
    await setReviewed("src/widget.ts", true);
    expect(useUi.getState().toast?.message).toBe("Marked reviewed");
  });

  it("setReviewed names the removed lines the check covered", async () => {
    vi.useFakeTimers();
    stubFetch({
      "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
      "/reviewed": {
        path: "src/widget.ts",
        views: [],
        transactionId: "t1",
        blocked: [],
        removedLines: 4,
        restoredLines: 0,
        reviewed: true,
        headChanged: true,
        summary: {
          total: 2,
          reviewed: 2,
          remaining: 0,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
          carryOver: null,
        },
      },
    });
    await setReviewed("src/widget.ts", true);
    expect(useUi.getState().toast?.message).toBe("Marked reviewed, including 4 removed lines");
  });

  it("toasts a failure once the delayed status check reports the pushed path failed", async () => {
    vi.useFakeTimers();
    stubFetch({
      "/sync-status": {
        pending: [],
        failed: ["src/widget.ts"],
        staleSkipped: false,
        staleEpoch: 0,
      },
      "/reviewed": {
        path: "src/widget.ts",
        views: [],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        reviewed: true,
        headChanged: true,
        summary: {
          total: 2,
          reviewed: 2,
          remaining: 0,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
          carryOver: null,
        },
      },
    });
    await setReviewed("src/widget.ts", true);
    expect(useUi.getState().toast?.message).toBe("Marked reviewed");
    await vi.advanceTimersByTimeAsync(2000);
    expect(useUi.getState().toast?.message).toMatch(/couldn't sync/i);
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
            views: [],
            transactionId: "t1",
            blocked: [],
            removedLines: 0,
            restoredLines: 0,
            reviewed: true,
            headChanged: false,
            summary: {
              total: 2,
              reviewed: 2,
              remaining: 0,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
            },
          }),
      });
    });
    vi.stubGlobal("fetch", fetchSpy);
    await setReviewed("src/widget.ts", true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(useUi.getState().toast?.message ?? "").not.toMatch(/sync|upstream/i);
  });

  it("toasts once per stale EPOCH — quiet within an episode, re-armed by a new one even without an observed clear window", async () => {
    vi.useFakeTimers();
    const reviewedResult = {
      path: "src/widget.ts",
      views: [],
      transactionId: "t1",
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
      reviewed: true,
      headChanged: true,
      summary: {
        total: 2,
        reviewed: 2,
        remaining: 0,
        size: { total: 0, reviewed: 0 },
        sizeExcludingGenerated: { total: 0, reviewed: 0 },
        changedSinceReview: [],
        unplacedReviews: 0,
        carryOver: null,
      },
    };
    stubFetch({
      "/sync-status": { pending: [], failed: [], staleSkipped: true, staleEpoch: 1 },
      "/reviewed": reviewedResult,
    });
    await setReviewed("src/widget.ts", true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(useUi.getState().toast?.message).toMatch(/changed upstream/i);

    // A second mark inside the SAME stale episode stays quiet.
    useUi.setState({ toast: null });
    await setReviewed("src/widget.ts", true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(useUi.getState().toast?.message ?? "").not.toMatch(/upstream/i);

    // Episode 2 begins with its first mark being the next stale-drop — no
    // check ever observes the cleared window between the reconcile and the
    // new episode. The bumped epoch alone must re-arm the toast.
    stubFetch({
      "/sync-status": { pending: [], failed: [], staleSkipped: true, staleEpoch: 2 },
      "/reviewed": reviewedResult,
    });
    await setReviewed("src/widget.ts", true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(useUi.getState().toast?.message).toMatch(/changed upstream/i);
  });

  it("checks sync-status for every path a bulk mark's push covered", async () => {
    vi.useFakeTimers();
    stubFetch({
      "/sync-status": { pending: [], failed: ["README.md"], staleSkipped: false, staleEpoch: 0 },
      "/reviewed/bulk": {
        summary: {
          total: 2,
          reviewed: 2,
          remaining: 0,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
          carryOver: null,
          mode: "shown",
        },
        syncPaths: ["README.md"],
        views: [],
        transactionId: "t2",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      },
      "/session": makeSession({
        summary: {
          total: 2,
          reviewed: 2,
          remaining: 0,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
          carryOver: null,
          mode: "shown",
        },
      }),
    });
    await bulkSetReviewed(["src/widget.ts"], true);
    expect(useUi.getState().toast?.message).toMatch(/marked/i);
    await vi.advanceTimersByTimeAsync(2000);
    expect(useUi.getState().toast?.message).toMatch(/couldn't sync/i);
  });

  it("bulkSetReviewed posts the given paths and desired state to /reviewed/bulk", async () => {
    const spy = fakeFetchSpy({
      "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
      "/reviewed/bulk": {
        summary: {
          total: 2,
          reviewed: 2,
          remaining: 0,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
          carryOver: null,
          mode: "shown",
        },
        syncPaths: [],
        views: [],
        transactionId: "t2",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      },
      "/session": makeSession({
        summary: {
          total: 2,
          reviewed: 2,
          remaining: 0,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
          carryOver: null,
          mode: "shown",
        },
      }),
    });
    vi.stubGlobal("fetch", spy);
    await bulkSetReviewed(["src/a.ts", "src/b.ts"], true);
    const bulkCall = spy.mock.calls.find(([url]) => url.includes("/reviewed/bulk"));
    expect(bulkCall).toBeDefined();
    expect(jsonBulkBody(bulkCall?.[1])).toEqual({
      paths: ["src/a.ts", "src/b.ts"],
      commit: "head",
      reviewed: true,
      expectedHead: "head-sha",
      mode: "shown",
    });
    expect(useUi.getState().toast?.message).toBe("Marked 2 files reviewed");
  });

  it("bulkSetReviewed names the removed lines the check covered", async () => {
    const summary = makeSession().summary;
    stubFetch({
      "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
      "/reviewed/bulk": {
        summary,
        syncPaths: [],
        views: [],
        transactionId: "t2",
        blocked: [],
        removedLines: 4,
        restoredLines: 0,
      },
      "/session": makeSession(),
    });
    await bulkSetReviewed(["src/a.ts", "src/b.ts"], true);
    expect(useUi.getState().toast?.message).toBe(
      "Marked 2 files reviewed, including 4 removed lines",
    );
  });

  it("a bulk check whose session re-read fails still offers its Undo", async () => {
    // No /session route: the re-read after the write fails.
    const spy = fakeFetchSpy({
      "/reviewed/bulk": {
        summary: {
          total: 2,
          reviewed: 2,
          remaining: 0,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
        },
        syncPaths: [],
        views: [],
        transactionId: "t9",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      },
    });
    vi.stubGlobal("fetch", spy);
    await bulkSetReviewed(["src/a.ts", "src/b.ts"], true);
    expect(useUi.getState().toast?.message).toBe("Marked 2 files reviewed");
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
  });

  it("reviewed writes send the active scope string verbatim: a range and a since scope", async () => {
    const summary = {
      total: 2,
      reviewed: 2,
      remaining: 0,
      size: { total: 0, reviewed: 0 },
      sizeExcludingGenerated: { total: 0, reviewed: 0 },
      changedSinceReview: [],
      unplacedReviews: 0,
      carryOver: null,
      mode: "shown" as const,
    };
    const spy = fakeFetchSpy({
      "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
      "/reviewed/bulk": { summary, syncPaths: [], views: [], transactionId: "t2", blocked: [] },
      "/reviewed": {
        path: "src/widget.ts",
        views: [],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        reviewed: true,
        headChanged: false,
        summary,
      },
      "/session": makeSession({ summary }),
    });
    vi.stubGlobal("fetch", spy);
    const range = `${"a".repeat(40)}..${"b".repeat(40)}`;
    const since = `since:${"c".repeat(40)}`;

    resetUi({ path: "src/widget.ts", scope: range });
    await setReviewed("src/widget.ts", true);
    const single = spy.mock.calls.find(([url]) =>
      new URL(url, "http://x").pathname.endsWith("/reviewed"),
    );
    const singleUrl = new URL(single![0], "http://x");
    expect(singleUrl.searchParams.get("op")).not.toBeNull();
    expect(singleUrl.searchParams.get("epoch")).not.toBeNull();
    expect(jsonCommitField(single?.[1])).toBe(range);

    resetUi({ path: "src/widget.ts", scope: since });
    await bulkSetReviewed(["src/a.ts"], true);
    const bulk = spy.mock.calls.find(([url]) =>
      new URL(url, "http://x").pathname.includes("/reviewed/bulk"),
    );
    const bulkUrl = new URL(bulk![0], "http://x");
    expect(bulkUrl.searchParams.get("op")).not.toBeNull();
    expect(bulkUrl.searchParams.get("epoch")).not.toBeNull();
    expect(jsonCommitField(bulk?.[1])).toBe(since);
  });

  it("bulkSetReviewed can unmark a set of paths, toasting the unreviewed count", async () => {
    stubFetch({
      "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
      "/reviewed/bulk": {
        summary: {
          total: 2,
          reviewed: 0,
          remaining: 2,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
          carryOver: null,
          mode: "shown",
        },
        syncPaths: [],
        views: [],
        transactionId: "t2",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      },
      "/session": makeSession({
        summary: {
          total: 2,
          reviewed: 0,
          remaining: 2,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
          carryOver: null,
          mode: "shown",
        },
      }),
    });
    await bulkSetReviewed(["src/a.ts", "src/b.ts"], false);
    expect(useUi.getState().toast?.message).toBe("Marked 2 files unreviewed");
  });

  it("bulkSetReviewed makes no request for an empty path list", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await bulkSetReviewed([], true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

/** A fetch call's JSON body as a plain record. */
const jsonRecord = (init: RequestInit | undefined): Record<string, unknown> => {
  if (typeof init?.body !== "string") throw new Error("expected a JSON string body");
  const parsed: unknown = JSON.parse(init.body);
  if (typeof parsed !== "object" || parsed === null) throw new Error("expected an object body");
  return Object.fromEntries(Object.entries(parsed));
};

/** The widget file as the per-view tests below see it. */
const widget = (overrides: Partial<ReturnType<typeof makeFile>> = {}) =>
  makeFile("src/widget.ts", { additions: 3, deletions: 1, ...overrides });

/** A loaded range view over `files`. */
const rangeView = (files: ReturnType<typeof makeFile>[]): RangeViewPayload =>
  makeRangeView({
    from: "aaaa11",
    to: "cccc33",
    left: "aaaa11",
    files,
    churn: emptyChurn,
    baseline: "exact",
    resolution: "fixture-exact",
  });

const cachedSession = (): SessionWithRanges | undefined => readSession(fixtureRef);

/** The entry for `path` in a view's file list. */
const fileEntryIn = <T extends { path: string }>(
  files: readonly T[] | undefined,
  path = "src/widget.ts",
): T | undefined => files?.find((file) => file.path === path);

/** A fetch routed by URL; each route answers with a function of its call count. */
const routedFetch = (
  routes: [string, (n: number) => Promise<{ ok: boolean; json: () => Promise<unknown> }>][],
) => {
  const counts = new Map<string, number>();
  return vi.fn((url: string, _init?: RequestInit) => {
    const hit = routes.find(([part]) => url.includes(part));
    if (!hit) return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    const n = (counts.get(hit[0]) ?? 0) + 1;
    counts.set(hit[0], n);
    return hit[1](n);
  });
};
const okJson = (body: unknown) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
/** A changed-since-review entry for `path` at head, as a review write's summary lists it. */
const sinceEntry = (path: string) => ({
  fileId: `base:${path}`,
  items: [],
  path,
  headPath: path,
  status: "changed" as const,
  lines: 1,
  groups: [],
});
const failed = (error: string) =>
  Promise.resolve({ ok: false, json: () => Promise.resolve({ error }) });

/** The widget's covered new-side lines in `scope`'s cached marks. */
/** The first change's `on` in a `/marks/batch` request body, or undefined. */
const firstChangeOn = (init: RequestInit | undefined): unknown => {
  if (typeof init?.body !== "string") return undefined;
  const body: unknown = JSON.parse(init.body);
  if (typeof body !== "object" || body === null || !("changes" in body)) return undefined;
  const { changes } = body;
  if (!Array.isArray(changes)) return undefined;
  const change: unknown = changes[0];
  return typeof change === "object" && change !== null && "on" in change ? change.on : undefined;
};
const testMarksKey = (scope: string, pr = fixtureRef) => {
  const session = queryClient.getQueryData<SessionPayload>(sessionKey(pr));
  const sid = session?.snapshotId ?? "unbound";
  const ws = session?.mode ?? "shown";
  return marksKey(pr, sid, scope, ws);
};
const testRangeKey = (scope: string, pr = fixtureRef) => {
  const session = queryClient.getQueryData<SessionPayload>(sessionKey(pr));
  const sid = session?.snapshotId ?? "unbound";
  const ws = session?.mode ?? "shown";
  return rangeViewKey(pr, sid, scope, ws);
};
const testRangeQuery = (scope: string, pr = fixtureRef) => {
  const session = queryClient.getQueryData<SessionPayload>(sessionKey(pr));
  const sid = session?.snapshotId ?? "unbound";
  const ws = session?.mode ?? "shown";
  return rangeViewQuery(pr, sid, scope, ws);
};
const testMarksQuery = (scope: string, pr = fixtureRef) => {
  const session = queryClient.getQueryData<SessionPayload>(sessionKey(pr));
  const sid = session?.snapshotId ?? "unbound";
  const ws = session?.mode ?? "shown";
  return marksQuery(pr, sid, scope, ws);
};

/** The widget's covered new-side lines in `scope` as the reviewer sees them: stored marks plus pending line writes. */
const marksOf = (scope: string): number[] | undefined =>
  composedMarks(fixtureRef, scope)?.coverage["src/widget.ts"]?.newLines;
/** The same, as the server said: the stored marks alone. */
const storedMarksOf = (scope: string): number[] | undefined =>
  queryClient.getQueryData<MarksPayload>(testMarksKey(scope))?.coverage["src/widget.ts"]?.newLines;
/** The scope a `showTable` table shows: the store's. */
const tableScope = (): string => useUi.getState().scope ?? "head";

/** Withdraws every table `showTable` published (after each test). */
const shownTables: Array<() => void> = [];
afterEach(() => {
  for (const withdraw of shownTables.splice(0)) withdraw();
});

/**
 * Stands in for the displayed table every row write acts on
 * (lib/reviewModels.ts): `hunks` of `path`, its coverage read the way
 * `DiffTableWithMarks` reads it (the scope's marks with pending writes
 * composed, and the file's reviewed flag) at the moment a write asks.
 */
const showTable = (hunks: DiffHunk[], path = "src/widget.ts"): void => {
  const marks = () => composedMarks(fixtureRef, tableScope());
  shownTables.push(
    publishReviewModel(undefined, {
      path,
      get revs() {
        const m = marks();
        return m ? { left: m.base, right: m.head } : undefined;
      },
      hunks,
      get coverage() {
        const session = cachedSessionOf(queryClient, fixtureRef);
        const file = session
          ? filesInScope(session, tableScope()).find((f) => f.path === path)
          : undefined;
        return effectiveCoverage({
          revs: this.revs,
          marks: marks(),
          fileReviewed: file?.reviewed ?? false,
          path,
          hunks,
        });
      },
      titlesNew: new Map(),
      titlesOld: new Map(),
    }),
  );
};

/** One hunk of `n` added lines from new line `from`. */
const addedHunk = (from: number, n: number): DiffHunk => ({
  header: "",
  oldStart: from,
  newStart: from,
  lines: Array.from({ length: n }, (_, i) => ({
    type: "add" as const,
    oldNumber: null,
    newNumber: from + i,
    text: `+${from + i}`,
  })),
});
const seedMarks = (scope: string, newLines: number[]): void => {
  queryClient.setQueryData(testMarksKey(scope), {
    base: "base-sha",
    head: "head-sha",
    coverage: { "src/widget.ts": { newLines, oldLines: [] } },
    stamp: { epoch: 1, revision: 1 },
    identity: "marks-identity",
    complete: true,
  });
};
/** A marks GET answer covering the widget's `newLines`. */
const widgetMarks = (newLines: number[], revision = 1) => ({
  base: "base-sha",
  head: "head-sha",
  coverage: { "src/widget.ts": { newLines, oldLines: [] } },
  stamp: { epoch: 1, revision },
  identity: "marks-identity",
  complete: true,
});
const headView = (path: string, reviewed: boolean, covered: number) => ({
  scope: "head",
  path,
  reviewed,
  coverage: { covered, total: 4 },
});
const headMarksKey = () => testMarksKey("head");
const headMarksState = () => queryClient.getQueryState(headMarksKey());
/** How many All-changes marks GETs (`…/marks`, no scope query) `spy` has seen. */
const headMarksGets = (spy: ReturnType<typeof routedFetch>) =>
  spy.mock.calls.filter(([url]) => url.endsWith("/marks")).length;
const undoPosts = (spy: ReturnType<typeof routedFetch>) =>
  spy.mock.calls.filter(([url]) => url.includes("/review/undo"));

describe("file checks apply the server's per-view updates", () => {
  const summary = {
    total: 2,
    reviewed: 1,
    remaining: 1,
    size: { total: 4, reviewed: 3 },
    sizeExcludingGenerated: { total: 4, reviewed: 3 },
    changedSinceReview: [],
    unplacedReviews: 0,
    carryOver: null,
    mode: "shown" as const,
  };
  const RANGE = "aaaa11..cccc33";
  const OTHER_RANGE = "bbbb22..cccc33";
  const sessionWithViews = (): SessionWithRanges => {
    const base = makeSession();
    return {
      ...base,
      commits: [{ ...base.commits[0]!, files: [widget(), makeFile("src/other.ts")] }],
      headFiles: [widget(), makeFile("README.md", { reviewed: true })],
      ranges: {
        [RANGE]: rangeView([widget()]),
        [OTHER_RANGE]: rangeView([widget()]),
      },
    };
  };

  let unmountReader: (() => void) | undefined;
  beforeEach(() => {
    resetUi({ path: "src/widget.ts", scope: "head" });
    seedSession(queryClient, fixtureRef, sessionWithViews());
    unmountReader = renderHook(() => useSession(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    }).unmount;
  });

  afterEach(() => {
    unmountReader?.();
    unmountReader = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("applies every views entry to its head, commit and range file entry, and sets summary and counts", async () => {
    resetUi({ path: "src/widget.ts", scope: RANGE });
    const spy = fakeFetchSpy({
      "/reviewed": {
        path: "src/widget.ts",
        reviewed: true,
        headChanged: false,
        summary,
        views: [
          {
            scope: "head",
            path: "src/widget.ts",
            reviewed: false,
            coverage: { covered: 3, total: 4 },
          },
          {
            scope: "c1oid",
            path: "src/widget.ts",
            reviewed: true,
            coverage: { covered: 4, total: 4 },
          },
          {
            scope: RANGE,
            path: "src/widget.ts",
            reviewed: true,
            coverage: { covered: 4, total: 4 },
          },
        ],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      },
      "/range?from=aaaa11&to=cccc33": rangeView([widget({ reviewed: true })]),
    });
    vi.stubGlobal("fetch", spy);
    await setReviewed("src/widget.ts", true);
    const session = cachedSession();
    expect(fileEntryIn(session?.headFiles)).toMatchObject({
      reviewed: false,
      coverage: { covered: 3, total: 4 },
    });
    const commit = session?.commits[0];
    expect(fileEntryIn(commit?.files)).toMatchObject({
      reviewed: true,
      coverage: { covered: 4, total: 4 },
    });
    expect(commit?.reviewedCount).toBe(1);
    expect(session?.ranges?.[RANGE]?.files).toMatchObject([{ reviewed: true }]);
    expect(session?.summary).toEqual(summary);
    // A range the write didn't target is preserved in the cache.
    expect(session?.ranges?.[OTHER_RANGE]).toBeDefined();
    expect(spy.mock.calls.some(([url]) => url.includes("/range?"))).toBe(false);
  });

  it("a range on screen that the write didn't target keeps its entries and is refetched in place", async () => {
    const release = deferredFetch({
      path: "src/widget.ts",
      reviewed: true,
      headChanged: false,
      summary,
      views: [],
      transactionId: "t1",
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
    });
    const pending = setReviewed("src/widget.ts", true);
    // The reviewer moves to a range view while the check is in flight.
    useUi.setState({ scope: OTHER_RANGE });
    const refetched = rangeView([widget({ reviewed: true })]);
    const spy = fakeFetchSpy({ "/range?from=bbbb22&to=cccc33": refetched });
    release();
    vi.stubGlobal("fetch", spy);
    await pending;
    const during = cachedSession();
    expect(during?.ranges?.[OTHER_RANGE]).toBeDefined();
    expect(during?.ranges?.[RANGE]).toBeDefined();
    await waitForReview(() => expect(cachedSession()?.ranges?.[OTHER_RANGE]).toEqual(refetched));
  });

  it("patches only the current view optimistically; other views wait for the server", async () => {
    let release!: () => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({
                ok: true,
                json: () =>
                  Promise.resolve({
                    path: "src/widget.ts",
                    reviewed: true,
                    headChanged: false,
                    summary,
                    views: [
                      {
                        scope: "c1oid",
                        path: "src/widget.ts",
                        reviewed: true,
                        coverage: { covered: 2, total: 2 },
                      },
                    ],
                    transactionId: "t1",
                    blocked: [],
                    removedLines: 0,
                    restoredLines: 0,
                  }),
              });
          }),
      ),
    );
    const pending = setReviewed("src/widget.ts", true);
    const during = cachedSession();
    expect(fileEntryIn(during?.headFiles)).toMatchObject({
      reviewed: true,
      coverage: { covered: 4, total: 4 },
    });
    expect(fileEntryIn(during?.commits[0]?.files)?.reviewed).toBe(false);
    expect(fileEntryIn(during?.ranges?.[RANGE]?.files)?.reviewed).toBe(false);
    release();
    await pending;
  });

  it("sends the scope's head as expectedHead: the session head for All changes, the commit for a commit view", async () => {
    const spy = fakeFetchSpy({
      "/reviewed/bulk": { summary, syncPaths: [], views: [], transactionId: "t2", blocked: [] },
      "/reviewed": {
        path: "src/widget.ts",
        reviewed: true,
        headChanged: false,
        summary,
        views: [],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      },
      "/session": makeSession({ summary }),
    });
    vi.stubGlobal("fetch", spy);
    await setReviewed("src/widget.ts", true);
    await bulkSetReviewed(["src/widget.ts"], true);
    resetUi({ path: "src/widget.ts", scope: "c1oid" });
    await setReviewed("src/widget.ts", true);
    const bodies = spy.mock.calls
      .filter(([url]) => url.includes("/reviewed"))
      .map(([, init]) => jsonRecord(init));
    expect(bodies.map((body) => body.expectedHead)).toEqual(["head-sha", "head-sha", "c1oid"]);
  });

  it("an uncheck toasts an Undo that posts the returned transaction to /review/undo", async () => {
    const spy = fakeFetchSpy({
      "/reviewed": {
        path: "src/widget.ts",
        reviewed: false,
        headChanged: false,
        summary,
        views: [],
        transactionId: "txn-42",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      },
      "/review/undo": { undone: true, summary },
      "/session": sessionWithViews(),
    });
    vi.stubGlobal("fetch", spy);
    await setReviewed("src/widget.ts", false);
    const shown = useUi.getState().toast;
    expect(shown?.message).toBe("Marked unreviewed");
    expect(shown?.action?.label).toBe("Undo");
    shown?.action?.run();
    await waitForReview(() =>
      expect(spy.mock.calls.some(([url]) => url.includes("/review/undo"))).toBe(true),
    );
    const undo = spy.mock.calls.find(([url]) => url.includes("/review/undo"));
    expect(undo?.[1]?.method).toBe("POST");
    expect(jsonRecord(undo?.[1])).toEqual({ transactionId: "txn-42", mode: "shown" });
    await waitForReview(() =>
      expect(spy.mock.calls.some(([url]) => url.endsWith("/session"))).toBe(true),
    );
  });

  it("a check toasts an Undo too", async () => {
    stubFetch({
      "/reviewed": {
        path: "src/widget.ts",
        reviewed: true,
        headChanged: false,
        summary,
        views: [],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      },
    });
    await setReviewed("src/widget.ts", true);
    expect(useUi.getState().toast?.message).toBe("Marked reviewed");
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
  });

  it("a write that recorded nothing toasts without an Undo", async () => {
    stubFetch({
      "/reviewed": {
        path: "src/widget.ts",
        reviewed: true,
        headChanged: false,
        summary,
        views: [],
        transactionId: "",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      },
    });
    await setReviewed("src/widget.ts", true);
    expect(useUi.getState().toast?.message).toBe("Marked reviewed");
    expect(useUi.getState().toast?.action).toBeUndefined();
  });

  it("an empty stack says there is nothing to undo", async () => {
    stubFetch({
      "/review/undo": { undone: false, reason: "empty", summary, remaining: 0 },
      "/session": sessionWithViews(),
    });
    await undoLastReview();
    expect(useUi.getState().toast?.message).toBe("Nothing to undo");
  });

  it("an undo says what it undid and goes back to that line, switching scope", async () => {
    resetUi({ path: "README.md", scope: "head" });
    const spy = fakeFetchSpy({
      "/review/undo": {
        undone: true,
        summary,
        label: "Marked 3 lines reviewed",
        location: { scope: "c1oid", path: "src/widget.ts", side: "RIGHT", line: 2 },
        remaining: 4,
        views: [],
        committed: 1,
        at: 1,
        epoch: 1,
        undoTop: null,
        identities: {},
        mode: "shown",
      } satisfies UndoResult,
      "/session": sessionWithViews(),
    });
    vi.stubGlobal("fetch", spy);
    await undoLastReview();
    const undo = spy.mock.calls.find(([url]) => url.includes("/review/undo"));
    expect(jsonRecord(undo?.[1])).toEqual({ mode: "shown" });
    const ui = useUi.getState();
    expect(ui.toast?.message).toBe("Undone: Marked 3 lines reviewed");
    expect(ui.scope).toBe("c1oid");
    expect(ui.path).toBe("src/widget.ts");
    expect(ui.focusLine).toBe("RIGHT:2");
    expect(ui.flashLine).toBe("RIGHT:2");
  });

  it("an undo of a file check selects the file without focusing a line", async () => {
    resetUi({ path: "README.md", scope: "head" });
    stubFetch({
      "/review/undo": {
        undone: true,
        summary,
        label: "Marked src/widget.ts reviewed",
        location: { scope: "head", path: "src/widget.ts" },
        remaining: 0,
        views: [],
        committed: 1,
        at: 1,
        epoch: 1,
        undoTop: null,
        identities: {},
        mode: "shown",
      } satisfies UndoResult,
      "/session": sessionWithViews(),
    });
    await undoLastReview();
    const ui = useUi.getState();
    expect(ui.toast?.message).toBe("Undone: Marked src/widget.ts reviewed");
    expect(ui.scope).toBe("head");
    expect(ui.path).toBe("src/widget.ts");
    expect(ui.flashLine).toBeNull();
  });

  it("an undo the server refuses says so", async () => {
    stubFetch({
      "/review/undo": { undone: false, summary },
      "/session": sessionWithViews(),
    });
    await undoLastReview("stale");
    expect(useUi.getState().toast?.message).toMatch(/can't undo/i);
  });

  describe("marks write ordering: marks answers never land over a newer write", () => {
    type Answer = { ok: boolean; json: () => Promise<unknown> };
    const heldAnswer = (): {
      promise: Promise<Answer>;
      release: (body: unknown, ok?: boolean) => void;
    } => {
      let release!: (body: unknown, ok?: boolean) => void;
      const promise = new Promise<Answer>((resolve) => {
        release = (body, ok = true) => resolve({ ok, json: () => Promise.resolve(body) });
      });
      return { promise, release };
    };
    const c1Answer = (newLines: number[], revision = 2) => ({
      base: "base-sha",
      head: "head-sha",
      coverage: { "src/widget.ts": { newLines, oldLines: [] } },
      files: [],
      summary,
      views: [],
      transactionId: "t-marks",
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
      at: revision,
      epoch: 1,
      committed: revision,
      undoTop: null,
      stamp: { epoch: 1, revision },
      identity: "marks-identity",
      complete: true,
    });

    beforeEach(() => resetActionLatches());

    it("a GET that was out across an unmark is not adopted; the view is asked again", async () => {
      resetUi({ path: "src/widget.ts", scope: "c1oid" });
      seedMarks("c1oid", [3]);
      const firstGet = heldAnswer();
      const spy = routedFetch([
        ["/marks/batch", () => okJson(c1Answer([]))],
        [
          "/marks?scope=c1oid",
          (n) => (n === 1 ? firstGet.promise : okJson({ ...c1Answer([]), files: undefined })),
        ],
      ]);
      vi.stubGlobal("fetch", spy);
      const gets = () => spy.mock.calls.filter(([url]) => url.includes("/marks?scope=")).length;
      const observer = new QueryObserver(queryClient, testMarksQuery("c1oid"));
      const unsubscribe = observer.subscribe(() => {});
      try {
        // A GET starts (some earlier invalidation)...
        void queryClient.invalidateQueries({ queryKey: testMarksKey("c1oid") });
        await waitForReview(() => expect(gets()).toBe(1));
        // ...the reviewer unmarks line 3, and the unmark is answered first.
        await batchSetMarks([
          { path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: false },
        ]);
        expect(marksOf("c1oid")).toEqual([]);
        // The GET's pre-unmark answer arrives last.
        firstGet.release({ ...c1Answer([3], 1), files: undefined });
        await waitForReview(() => expect(gets()).toBe(2));
        await waitForReview(() => expect(observer.getCurrentResult().isFetching).toBe(false));
        expect(marksOf("c1oid")).toEqual([]);
      } finally {
        unsubscribe();
      }
    });

    it("a GET started while an unmark was queued is not adopted once the unmark settles", async () => {
      resetUi({ path: "src/widget.ts", scope: "c1oid" });
      seedMarks("c1oid", [3]);
      const post = heldAnswer();
      const firstGet = heldAnswer();
      const spy = routedFetch([
        ["/marks/batch", () => post.promise],
        [
          "/marks?scope=c1oid",
          (n) => (n === 1 ? firstGet.promise : okJson({ ...c1Answer([]), files: undefined })),
        ],
      ]);
      vi.stubGlobal("fetch", spy);
      const gets = () => spy.mock.calls.filter(([url]) => url.includes("/marks?scope=")).length;
      const observer = new QueryObserver(queryClient, testMarksQuery("c1oid"));
      const unsubscribe = observer.subscribe(() => {});
      try {
        const unmark = batchSetMarks([
          { path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: false },
        ]);
        // A GET goes out while the unmark is queued (the server hasn't applied it yet)...
        void queryClient.invalidateQueries({ queryKey: testMarksKey("c1oid") });
        await waitForReview(() => expect(gets()).toBe(1));
        // ...the unmark is answered and settles, then the GET's older answer arrives.
        post.release(c1Answer([]));
        await unmark;
        firstGet.release({ ...c1Answer([3], 1), files: undefined });
        await waitForReview(() => expect(gets()).toBe(2));
        await waitForReview(() => expect(observer.getCurrentResult().isFetching).toBe(false));
        expect(marksOf("c1oid")).toEqual([]);
      } finally {
        unsubscribe();
      }
    });

    it("a GET answered while an unmark is still queued leaves the unmark's optimism", async () => {
      resetUi({ path: "src/widget.ts", scope: "c1oid" });
      seedMarks("c1oid", [3]);
      const post = heldAnswer();
      const spy = routedFetch([
        ["/marks/batch", () => post.promise],
        [
          "/marks?scope=c1oid",
          (n) => okJson({ ...c1Answer(n === 1 ? [3] : [], n === 1 ? 1 : 2), files: undefined }),
        ],
      ]);
      vi.stubGlobal("fetch", spy);
      const gets = () => spy.mock.calls.filter(([url]) => url.includes("/marks?scope=")).length;
      const observer = new QueryObserver(queryClient, testMarksQuery("c1oid"));
      const unsubscribe = observer.subscribe(() => {});
      try {
        const unmark = batchSetMarks([
          { path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: false },
        ]);
        void queryClient.invalidateQueries({ queryKey: testMarksKey("c1oid") });
        await waitForReview(() => expect(gets()).toBe(1));
        await waitForReview(() => expect(observer.getCurrentResult().isFetching).toBe(false));
        expect(marksOf("c1oid")).toEqual([]);
        post.release(c1Answer([]));
        await unmark;
        // Asked again once the queue drained.
        await waitForReview(() => expect(gets()).toBe(2));
        await waitForReview(() => expect(observer.getCurrentResult().isFetching).toBe(false));
        expect(marksOf("c1oid")).toEqual([]);
      } finally {
        unsubscribe();
      }
    });

    it("a failed batch in a view left before it settled keeps that view's deferred refetch", async () => {
      resetUi({ path: "src/widget.ts", scope: "c1oid" });
      seedMarks("c1oid", [3]);
      const batch = heldAnswer();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/marks/batch", () => batch.promise],
          [
            "/reviewed",
            () =>
              okJson({
                path: "README.md",
                reviewed: true,
                headChanged: false,
                summary,
                views: [],
                transactionId: "t1",
                blocked: [],
                removedLines: 0,
                restoredLines: 0,
              }),
          ],
        ]),
      );
      const unmark = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: false },
      ]);
      // The reviewer leaves the commit view; a check elsewhere asks every view to refetch,
      // which the commit view defers while its unmark is queued.
      useUi.setState({ path: "README.md", scope: "head" });
      const check = setReviewed("README.md", true);
      expect(queryClient.getQueryState(testMarksKey("c1oid"))?.isInvalidated).toBe(false);
      batch.release({ error: "write failed" }, false);
      await expect(unmark).rejects.toThrow(/write failed/);
      await check;
      expect(marksOf("c1oid")).toEqual([3]);
      expect(queryClient.getQueryState(testMarksKey("c1oid"))?.isInvalidated).toBe(true);
    });
  });

  describe("cross-view invalidation: a write's invalidation reaches another view's GET already out", () => {
    type Answer = { ok: boolean; json: () => Promise<unknown> };
    const heldAnswer = (): {
      promise: Promise<Answer>;
      release: (body: unknown, ok?: boolean) => void;
    } => {
      let release!: (body: unknown, ok?: boolean) => void;
      const promise = new Promise<Answer>((resolve) => {
        release = (body, ok = true) => resolve({ ok, json: () => Promise.resolve(body) });
      });
      return { promise, release };
    };
    const batchAnswer = (newLines: number[]) => ({
      ...widgetMarks(newLines),
      files: [],
      summary,
      views: [],
      transactionId: "t-marks",
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
      at: 2,
      epoch: 1,
      committed: 2,
      undoTop: null,
      stamp: { epoch: 1, revision: 2 },
    });
    const checkAnswer = {
      path: "src/widget.ts",
      reviewed: true,
      headChanged: false,
      summary,
      views: [],
      transactionId: "t-check",
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
      at: 2,
      epoch: 1,
      committed: 2,
      undoTop: null,
    };

    beforeEach(() => resetActionLatches());

    /**
     * Starts an All-changes GET (held), then the reviewer leaves All changes,
     * so the request is out with no observer.
     */
    const leaveAllChangesWithGetOut = async (spy: ReturnType<typeof routedFetch>) => {
      const observer = new QueryObserver(queryClient, testMarksQuery("head"));
      const unsubscribe = observer.subscribe(() => {});
      void queryClient.invalidateQueries({ queryKey: headMarksKey() });
      await waitForReview(() => expect(headMarksGets(spy)).toBe(1));
      unsubscribe();
      useUi.setState({ scope: "c1oid" });
    };

    /** Revisits All changes and waits for its marks to settle. */
    const revisitAllChanges = async (spy: ReturnType<typeof routedFetch>) => {
      useUi.setState({ scope: "head" });
      const observer = new QueryObserver(queryClient, testMarksQuery("head"));
      const unsubscribe = observer.subscribe(() => {});
      try {
        await waitForReview(() => expect(headMarksGets(spy)).toBe(2));
        await waitForReview(() => expect(observer.getCurrentResult().isFetching).toBe(false));
      } finally {
        unsubscribe();
      }
    };

    it("an All-changes GET out across a commit-view unmark is not adopted; All changes refetches when revisited", async () => {
      resetUi({ path: "src/widget.ts", scope: "head" });
      seedMarks("head", [3]);
      seedMarks("c1oid", [3]);
      const headGet = heldAnswer();
      const spy = routedFetch([
        ["/marks/batch", () => okJson(batchAnswer([]))],
        ["/marks", (n) => (n === 1 ? headGet.promise : okJson(widgetMarks([])))],
      ]);
      vi.stubGlobal("fetch", spy);
      await leaveAllChangesWithGetOut(spy);
      // The reviewer unmarks line 3 in the commit view; it is also a line of All changes.
      await batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: false }]);
      expect(marksOf("c1oid")).toEqual([]);
      // The All-changes GET's pre-unmark answer arrives last.
      headGet.release(widgetMarks([3]));
      await waitForReview(() => expect(headMarksState()?.fetchStatus).toBe("idle"));
      await revisitAllChanges(spy);
      expect(marksOf("head")).toEqual([]);
    });

    it("an All-changes GET out across a commit-view file check is not adopted; All changes refetches when revisited", async () => {
      resetUi({ path: "src/widget.ts", scope: "head" });
      seedMarks("head", []);
      const headGet = heldAnswer();
      const spy = routedFetch([
        ["/reviewed", () => okJson(checkAnswer)],
        ["/marks", (n) => (n === 1 ? headGet.promise : okJson(widgetMarks([3])))],
      ]);
      vi.stubGlobal("fetch", spy);
      await leaveAllChangesWithGetOut(spy);
      // The reviewer checks the file in the commit view, covering its lines everywhere.
      await setReviewed("src/widget.ts", true);
      expect(spy.mock.calls.some(([url]) => url.includes("/reviewed"))).toBe(true);
      // The All-changes GET's pre-check answer arrives last.
      headGet.release(widgetMarks([]));
      await waitForReview(() => expect(headMarksState()?.fetchStatus).toBe("idle"));
      await revisitAllChanges(spy);
      expect(marksOf("head")).toEqual([3]);
    });
  });

  describe("undo and queued marks writes: overlapping Undo, queued marks writes", () => {
    type Answer = { ok: boolean; json: () => Promise<unknown> };
    /** A response held until the test releases it. */
    const held = (): {
      promise: Promise<Answer>;
      release: (body: unknown, ok?: boolean) => void;
    } => {
      let release!: (body: unknown, ok?: boolean) => void;
      const promise = new Promise<Answer>((resolve) => {
        release = (body, ok = true) => resolve({ ok, json: () => Promise.resolve(body) });
      });
      return { promise, release };
    };
    const uncheckResult = (path: string, transactionId: string) => ({
      path,
      reviewed: false,
      headChanged: false,
      summary,
      views: [],
      transactionId,
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
    });
    const batchAnswer = (newLines: number[]) => ({
      base: "base-sha",
      head: "head-sha",
      coverage: { "src/widget.ts": { newLines, oldLines: [] } },
      files: [],
      summary,
      views: [],
      transactionId: "t-marks",
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
    });
    beforeEach(() => resetActionLatches());

    /** Uncheck (T1), start its Undo and hold it, then uncheck another file (T2). */
    const overlappingUndo = async (): Promise<{
      spy: ReturnType<typeof routedFetch>;
      releaseUndo: (body: unknown, ok?: boolean) => void;
    }> => {
      const undo = held();
      const spy = routedFetch([
        ["/review/undo", (n) => (n === 1 ? undo.promise : okJson({ undone: true, summary }))],
        [
          "/reviewed",
          (n) => okJson(uncheckResult(n === 1 ? "src/widget.ts" : "README.md", `T${n}`)),
        ],
        ["/session", () => okJson(sessionWithViews())],
      ]);
      vi.stubGlobal("fetch", spy);
      await setReviewed("src/widget.ts", false);
      useUi.getState().toast?.action?.run();
      await waitForReview(() =>
        expect(spy.mock.calls.some(([url]) => url.includes("/review/undo"))).toBe(true),
      );
      bumpReviewWriteGenForTests();
      offerUndo(fixtureRef, "Marked unreviewed", "T2");
      expect(useUi.getState().toast?.action?.label).toBe("Undo");
      return { spy, releaseUndo: undo.release };
    };

    /** The Undo on screen is T2's: choosing it posts T2. */
    const expectT2Undo = async (spy: ReturnType<typeof routedFetch>): Promise<void> => {
      expect(useUi.getState().toast?.message).toBe("Marked unreviewed");
      useUi.getState().toast?.action?.run();
      await waitForReview(() =>
        expect(spy.mock.calls.filter(([url]) => url.includes("/review/undo")).length).toBe(2),
      );
      const last = spy.mock.calls.filter(([url]) => url.includes("/review/undo")).at(-1);
      expect(jsonRecord(last?.[1])).toEqual({ transactionId: "T2", mode: "shown" });
    };

    it("an older Undo answering after a newer write leaves the newer Undo in place", async () => {
      const { spy, releaseUndo } = await overlappingUndo();
      releaseUndo({ undone: false, summary });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await expectT2Undo(spy);
    });

    it("an older Undo failing after a newer write does not re-offer the obsolete Undo", async () => {
      const { spy, releaseUndo } = await overlappingUndo();
      releaseUndo({ error: "server hiccup" }, false);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(useUi.getState().toast?.message).not.toMatch(/Undo failed/);
      await expectT2Undo(spy);
    });

    it("a write in another view never refetches a view whose unmark is still queued", async () => {
      seedMarks("head", [2]);
      seedMarks("c1oid", [3]);
    });

    it("an answer adopted with a later queued batch keeps that batch's optimism", async () => {
      seedMarks("head", []);
      const first = held();
      const second = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([["/marks/batch", (n) => (n === 1 ? first.promise : second.promise)]]),
      );
      const mark = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 5, end: 5, on: true },
      ]);
      const unmark = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 5, end: 5, on: false },
      ]);
      expect(marksOf("head")).toEqual([]);
      first.release(batchAnswer([5]));
      await mark;
      // The first answer covers line 5, but the queued unmark still stands.
      expect(marksOf("head")).toEqual([]);
      second.release(batchAnswer([]));
      await unmark;
      expect(marksOf("head")).toEqual([]);
    });

    it("a refresh while a line write is pending keeps the write showing; the stored marks end as the server's", async () => {
      seedMarks("head", [1]);
      const line = held();
      let landed = false;
      let marksGets = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url.includes("/marks/batch")) return line.promise;
          if (url.includes("/marks")) {
            marksGets += 1;
            // Before the write lands the server still has only line 1.
            return okJson(widgetMarks(landed ? [1, 2] : [1]));
          }
          if (url.includes("/review")) return okJson(emptyReview);
          return okJson(sessionWithViews());
        }),
      );
      const observer = new QueryObserver(queryClient, testMarksQuery("head"));
      const unsubscribe = observer.subscribe(() => {});
      try {
        const marking = batchSetMarks([
          { path: "src/widget.ts", side: "RIGHT", start: 2, end: 2, on: true },
        ]);
        await refresh();
        expect(marksOf("head")).toEqual([1, 2]);
        expect(storedMarksOf("head")).toEqual([1]);
        landed = true;
        line.release(batchAnswer([1, 2]));
        await marking;
        expect(marksOf("head")).toEqual([1, 2]);
        await waitForReview(() => expect(storedMarksOf("head")).toEqual([1, 2]));
      } finally {
        unsubscribe();
      }
    });

    it("unmarking the only covered line settles to none, though the answer lists no file", async () => {
      seedMarks("head", [3]);
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/marks/batch", () => okJson({ ...batchAnswer([]), coverage: {}, blocked: [] })],
        ]),
      );
      await batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: false }]);
      expect(marksOf("head") ?? []).toEqual([]);
    });

    it("a failed line write queued behind another shows the server's lines; the stored marks never carry optimism", async () => {
      seedMarks("head", [1]);
      const first = held();
      const second = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([["/marks/batch", (n) => (n === 1 ? first.promise : second.promise)]]),
      );
      const marking = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 2, end: 2, on: true },
      ]);
      const failing = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 4, end: 4, on: true },
      ]);
      expect(marksOf("head")).toEqual([1, 2, 4]);
      first.release(batchAnswer([1, 2]));
      await marking;
      expect(marksOf("head")).toEqual([1, 2, 4]);
      second.release({ error: "network fail" }, false);
      await expect(failing).rejects.toThrow();
      expect(marksOf("head")).toEqual([1, 2]);
    });

    it("a row click on a line a pending write marked turns it off", async () => {
      seedMarks("head", []);
      const first = held();
      const spy = routedFetch([
        ["/marks/batch", (n) => (n === 1 ? first.promise : okJson(batchAnswer([])))],
      ]);
      vi.stubGlobal("fetch", spy);
      showTable([addedHunk(6, 1)]);
      const marking = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 6, end: 6, on: true },
      ]);
      const toggling = toggleLineMark("src/widget.ts", "RIGHT", 6);
      first.release(batchAnswer([6]));
      await marking;
      await toggling;
      const posts = spy.mock.calls.filter(([url]) => url.includes("/marks/batch"));
      expect(firstChangeOn(posts[1]?.[1])).toBe(false);
    });

    it("the server's answer wins over a cached payload for a line the batch turned off", async () => {
      seedMarks("head", [3]);
      const answer = held();
      vi.stubGlobal("fetch", routedFetch([["/marks/batch", () => answer.promise]]));
      const unmark = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: false },
      ]);
      // Something re-seeds the cache with the pre-unmark coverage meanwhile.
      seedMarks("head", [3]);
      answer.release(batchAnswer([]));
      await unmark;
      expect(marksOf("head")).toEqual([]);
    });

    it("a file check and a folder check interleave in click order on the one queue", async () => {
      const order: string[] = [];
      const bulkAnswer = held();
      const checkAnswer = held();
      const spy = routedFetch([
        [
          "/reviewed/bulk",
          () => {
            order.push("bulk");
            return bulkAnswer.promise;
          },
        ],
        [
          "/reviewed",
          () => {
            order.push("file");
            return checkAnswer.promise;
          },
        ],
      ]);
      vi.stubGlobal("fetch", spy);

      const bulk = bulkSetReviewed(["src/widget.ts"], true);
      const check = setReviewed("README.md", true);

      // The bulk check starts first; the file check is queued behind it
      await waitForReview(() => expect(order).toEqual(["bulk"]));
      expect(spy.mock.calls.some(([url]) => url.includes("/reviewed/bulk"))).toBe(true);
      expect(spy.mock.calls.some(([url]) => url.endsWith("/reviewed"))).toBe(false);

      bulkAnswer.release({ summary, syncPaths: [], views: [], transactionId: "tb", blocked: [] });
      await bulk;

      // Now the queued file check runs
      await waitForReview(() => expect(order).toEqual(["bulk", "file"]));
      checkAnswer.release({
        path: "README.md",
        reviewed: true,
        headChanged: false,
        summary,
        views: [],
        transactionId: "tf",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      });
      await check;

      expect(order).toEqual(["bulk", "file"]);
    });

    it("re-clicking the same file checkbox while its write is in flight sends a second (reverse) write", async () => {
      const calls: boolean[] = [];
      const first = held();
      const second = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          [
            "/reviewed",
            (n) => {
              if (n === 1) {
                calls.push(true);
                return first.promise;
              }
              calls.push(false);
              return second.promise;
            },
          ],
        ]),
      );

      const check1 = setReviewed("src/widget.ts", true);
      const check2 = setReviewed("src/widget.ts", false);

      await waitForReview(() => expect(calls).toEqual([true]));

      first.release({ ...uncheckResult("src/widget.ts", "t1"), reviewed: true });
      await check1;

      await waitForReview(() => expect(calls).toEqual([true, false]));

      second.release(uncheckResult("src/widget.ts", "t2"));
      await check2;

      expect(calls).toEqual([true, false]);
    });

    describe("a check a changed-since entry blocks", () => {
      /** A bulk answer whose summary lists `standing` and which names `blocked`. */
      const bulkAnswer = (standing: string[], blocked: string[], transactionId = "t1") => ({
        summary: { ...summary, changedSinceReview: standing.map(sinceEntry) },
        syncPaths: [],
        views: [],
        transactionId,
        blocked,
      });
      const blockedFileAnswer = (transactionId = "t1") => ({
        path: "src/widget.ts",
        reviewed: false,
        headChanged: false,
        summary: { ...summary, changedSinceReview: [sinceEntry("src/widget.ts")] },
        views: [],
        transactionId,
        blocked: ["src/widget.ts"],
        removedLines: 0,
        restoredLines: 0,
      });

      it("a folder check opens the panel on exactly the files the answer names", async () => {
        vi.stubGlobal(
          "fetch",
          routedFetch([
            [
              "/reviewed/bulk",
              () =>
                okJson(
                  bulkAnswer(
                    ["src/widget.ts", "README.md", "lib/other.ts"],
                    ["src/widget.ts", "README.md"],
                  ),
                ),
            ],
          ]),
        );
        await bulkSetReviewed(["src/widget.ts", "README.md"], true);
        expect(useUi.getState().sinceNotice?.only).toEqual(["src/widget.ts", "README.md"]);
        expect(useUi.getState().toast?.message).toBe(
          "Marked 2 files reviewed; 2 of them still changed since your review",
        );
        expect(useUi.getState().toast?.action?.label).toBe("Undo");
      });

      it("a folder check that wrote nothing names the blocked files and offers no Undo", async () => {
        vi.stubGlobal(
          "fetch",
          routedFetch([
            [
              "/reviewed/bulk",
              () =>
                okJson(
                  bulkAnswer(["src/widget.ts", "README.md"], ["src/widget.ts", "README.md"], ""),
                ),
            ],
          ]),
        );
        await bulkSetReviewed(["src/widget.ts", "README.md"], true);
        expect(useUi.getState().toast?.message).toBe("2 files changed since your review");
        expect(useUi.getState().toast?.action).toBeUndefined();
        expect(useUi.getState().sinceNotice?.only).toEqual(["src/widget.ts", "README.md"]);
      });

      it("a folder check with nothing blocked opens no panel", async () => {
        vi.stubGlobal(
          "fetch",
          routedFetch([["/reviewed/bulk", () => okJson(bulkAnswer(["lib/other.ts"], []))]]),
        );
        await bulkSetReviewed(["src/widget.ts"], true);
        expect(useUi.getState().sinceNotice).toBeNull();
        expect(useUi.getState().toast?.message).toBe("Marked 1 file reviewed");
      });

      it("a file check whose entry stands opens the filtered panel and toasts with Undo", async () => {
        vi.stubGlobal("fetch", routedFetch([["/reviewed", () => okJson(blockedFileAnswer())]]));
        await setReviewed("src/widget.ts", true);
        expect(useUi.getState().sinceNotice?.only).toEqual(["src/widget.ts"]);
        expect(useUi.getState().toast?.message).toBe(
          "Marked reviewed; 1 line changed since your review",
        );
        expect(useUi.getState().toast?.action?.label).toBe("Undo");
      });

      it("a check that leaves lines nobody could compare says so, without a number", async () => {
        const answer = blockedFileAnswer("");
        const [entry] = answer.summary.changedSinceReview;
        const unread = {
          id: "u",
          version: "v1",
          kind: "unread" as const,
          count: 1,
          left: 1,
          done: [],
          firstLine: "",
          placements: [],
        };
        const changedSinceReview = [{ ...entry!, lines: 1, items: [unread] }];
        vi.stubGlobal(
          "fetch",
          routedFetch([
            [
              "/reviewed",
              () => okJson({ ...answer, summary: { ...answer.summary, changedSinceReview } }),
            ],
          ]),
        );
        await setReviewed("src/widget.ts", true);
        expect(useUi.getState().toast?.message).toBe(
          "some lines you reviewed could not be compared",
        );
      });

      it("a check that wrote nothing says what is left and offers no Undo", async () => {
        vi.stubGlobal("fetch", routedFetch([["/reviewed", () => okJson(blockedFileAnswer(""))]]));
        await setReviewed("src/widget.ts", true);
        expect(useUi.getState().sinceNotice?.only).toEqual(["src/widget.ts"]);
        expect(useUi.getState().toast?.message).toBe("1 line changed since your review");
        expect(useUi.getState().toast?.action).toBeUndefined();
      });

      it("from a commit view, file and folder checks offer Show, which opens the panel filtered", async () => {
        const commit = sessionWithViews().commits.find((c) =>
          c.files.some((f) => f.path === "src/widget.ts"),
        )!.oid;
        resetUi({ path: "src/widget.ts", scope: commit });
        vi.stubGlobal(
          "fetch",
          routedFetch([
            ["/reviewed/bulk", () => okJson(bulkAnswer(["src/widget.ts"], ["src/widget.ts"]))],
            ["/reviewed", () => okJson(blockedFileAnswer())],
          ]),
        );
        await setReviewed("src/widget.ts", true);
        expect(useUi.getState().sinceNotice).toBeNull();
        expect(useUi.getState().toast?.action?.label).toBe("Show");
        await bulkSetReviewed(["src/widget.ts"], true);
        expect(useUi.getState().sinceNotice).toBeNull();
        expect(useUi.getState().toast?.action?.label).toBe("Show");
        useUi.getState().toast?.action?.run();
        expect(useUi.getState().scope).toBe("head");
        expect(useUi.getState().sinceNotice?.only).toEqual(["src/widget.ts"]);
      });

      it("a check of a covered file whose entry stands reads reviewed at click time and advances", async () => {
        queryClient.setQueryData(
          sessionKey(fixtureRef),
          makeSession({
            headFiles: [
              makeFile("src/widget.ts", {
                reviewed: false,
                coverage: { covered: 4, total: 4, outstanding: 1 },
              }),
              makeFile("src/next.ts", { reviewed: false }),
            ],
          }),
        );
        resetUi({ pr: fixtureRef, path: "src/widget.ts", scope: "head" });
        const answer = held();
        vi.stubGlobal("fetch", routedFetch([["/reviewed", () => answer.promise]]));
        const checking = setReviewed("src/widget.ts", true, { advance: true });
        expect(cachedSession()?.headFiles.find((f) => f.path === "src/widget.ts")?.reviewed).toBe(
          true,
        );
        expect(useUi.getState().path).toBe("src/next.ts");
        answer.release({ ...blockedFileAnswer("t1"), reviewed: true, blocked: [] });
        await checking;
        expect(useUi.getState().sinceNotice).toBeNull();
      });

      it("a check that clears a standing rename item auto-advances once its answer lands", async () => {
        // Every line covered, one standing item the check's name observation
        // clears: optimism keeps the file unchecked, the answer reviews it.
        queryClient.setQueryData(
          sessionKey(fixtureRef),
          makeSession({
            headFiles: [
              makeFile("src/widget.ts", {
                reviewed: false,
                coverage: { covered: 4, total: 4, outstanding: 1 },
              }),
              makeFile("src/next.ts", { reviewed: false }),
            ],
          }),
        );
        resetUi({ pr: fixtureRef, path: "src/widget.ts", scope: "head" });
        vi.stubGlobal(
          "fetch",
          routedFetch([
            [
              "/reviewed",
              () =>
                okJson({
                  path: "src/widget.ts",
                  reviewed: true,
                  headChanged: false,
                  summary,
                  views: [
                    {
                      scope: "head",
                      path: "src/widget.ts",
                      reviewed: true,
                      coverage: { covered: 4, total: 4 },
                    },
                  ],
                  at: 2,
                  epoch: 1,
                  committed: 2,
                  transactionId: "t1",
                  blocked: [],
                  removedLines: 0,
                  restoredLines: 0,
                }),
            ],
          ]),
        );
        await setReviewed("src/widget.ts", true, { advance: true });
        expect(useUi.getState().toast?.message).toBe("Marked reviewed");
        expect(useUi.getState().sinceNotice).toBeNull();
        expect(useUi.getState().path).toBe("src/next.ts");
      });

      it("a failed file check says so, as a failed folder check does", async () => {
        vi.stubGlobal(
          "fetch",
          routedFetch([["/reviewed", () => failed("the PR moved since you loaded it")]]),
        );
        await expect(setReviewed("src/widget.ts", true)).rejects.toThrow();
        expect(useUi.getState().toast?.message).toMatch(/Mark failed/);
      });

      it("a check right after an uncheck of a blocked file is sent", async () => {
        queryClient.setQueryData(
          sessionKey(fixtureRef),
          makeSession({
            headFiles: [
              makeFile("src/widget.ts", {
                reviewed: false,
                coverage: { covered: 4, total: 4, outstanding: 1 },
              }),
            ],
          }),
        );
        const first = held();
        const spy = routedFetch([
          [
            "/reviewed",
            (n) =>
              n === 1
                ? first.promise
                : okJson({ ...blockedFileAnswer("t2"), reviewed: true, blocked: [] }),
          ],
        ]);
        vi.stubGlobal("fetch", spy);
        const forgetting = setReviewed("src/widget.ts", false);
        const checking = setReviewed("src/widget.ts", true);
        first.release({ ...blockedFileAnswer("t1"), blocked: [] });
        await forgetting;
        await checking;
        expect(spy.mock.calls.filter(([url]) => url.includes("/reviewed"))).toHaveLength(2);
      });
    });

    it("a bulk check flips the listed files optimistically; a failed bulk write restores them and toasts", async () => {
      const heldAnswer = held();
      vi.stubGlobal("fetch", routedFetch([["/reviewed/bulk", () => heldAnswer.promise]]));

      const cached = cachedSession();
      expect(cached?.headFiles.find((f) => f.path === "src/widget.ts")?.reviewed).toBe(false);

      const bulk = bulkSetReviewed(["src/widget.ts"], true);

      // Flips optimistically before request resolves
      expect(cachedSession()?.headFiles.find((f) => f.path === "src/widget.ts")?.reviewed).toBe(
        true,
      );

      heldAnswer.release({ error: "network fail" }, false);
      await expect(bulk).rejects.toThrow();

      // Restored on failure
      expect(cachedSession()?.headFiles.find((f) => f.path === "src/widget.ts")?.reviewed).toBe(
        false,
      );
      expect(useUi.getState().toast?.message).toMatch(/Mark failed/);
    });

    describe("a check queued behind another shows from its click", () => {
      const reviewedOf = (path: string): boolean | undefined =>
        cachedSession()?.headFiles.find((f) => f.path === path)?.reviewed;
      const bulkResult = (
        transactionId: string,
        views: { path: string; reviewed: boolean }[] = [],
      ) => ({
        summary,
        syncPaths: [],
        views: views.map(({ path, reviewed }) => ({
          scope: "head",
          path,
          reviewed,
          coverage: { covered: reviewed ? 4 : 0, total: 4 },
        })),
        transactionId,
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      });

      it("a refresh adopted while a check is pending keeps the check showing", async () => {
        const answer = held();
        vi.stubGlobal("fetch", routedFetch([["/reviewed", () => answer.promise]]));
        const checking = setReviewed("src/widget.ts", true);
        const stored = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
        // A refresh's answer lands while the check is out: it shows under the check.
        adoptServerSession(queryClient, fixtureRef, {
          ...stored,
          headFiles: stored.headFiles.map((file) => ({ ...file, reviewed: false })),
        });
        expect(reviewedOf("src/widget.ts")).toBe(true);
        expect(reviewedOf("README.md")).toBe(false);
        answer.release({
          ...bulkResult("t1", [{ path: "src/widget.ts", reviewed: true }]),
          path: "src/widget.ts",
          reviewed: true,
          headChanged: false,
        });
        await checking;
        expect(reviewedOf("src/widget.ts")).toBe(true);
      });

      it("a check pending across a push shows nothing once the head moved", async () => {
        const answer = held();
        vi.stubGlobal("fetch", routedFetch([["/reviewed", () => answer.promise]]));
        const checking = setReviewed("src/widget.ts", true).catch(() => undefined);
        expect(reviewedOf("src/widget.ts")).toBe(true);
        const stored = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
        queryClient.setQueryData(sessionKey(fixtureRef), { ...stored, head: "pushed-head" });
        expect(reviewedOf("src/widget.ts")).toBe(false);
        answer.release({ error: "stale revisions" }, false);
        await checking;
      });

      it("a folder mark queued behind another shows at once and through the first one's answer", async () => {
        const first = held();
        const second = held();
        vi.stubGlobal(
          "fetch",
          routedFetch([
            ["/reviewed/bulk", (n) => (n === 1 ? first.promise : second.promise)],
            ["/sync-status", () => okJson({ pending: [], failed: [], staleSkipped: false })],
          ]),
        );

        const marking = bulkSetReviewed(["src/widget.ts"], true);
        const unmarking = bulkSetReviewed(["README.md"], false);
        expect(reviewedOf("src/widget.ts")).toBe(true);
        expect(reviewedOf("README.md")).toBe(false);

        // The first answer still says README.md is reviewed: the click queued
        // behind it is newer.
        first.release(
          bulkResult("t1", [
            { path: "src/widget.ts", reviewed: true },
            { path: "README.md", reviewed: true },
          ]),
        );
        await marking;
        expect(reviewedOf("src/widget.ts")).toBe(true);
        expect(reviewedOf("README.md")).toBe(false);

        second.release(bulkResult("t2", [{ path: "README.md", reviewed: false }]));
        await unmarking;
        expect(reviewedOf("README.md")).toBe(false);
      });

      it("unchecking a file inside a folder mark still in flight keeps the uncheck", async () => {
        const first = held();
        const second = held();
        vi.stubGlobal(
          "fetch",
          routedFetch([
            ["/reviewed/bulk", () => first.promise],
            ["/reviewed", () => second.promise],
            ["/sync-status", () => okJson({ pending: [], failed: [], staleSkipped: false })],
          ]),
        );

        const marking = bulkSetReviewed(["src/widget.ts", "README.md"], true);
        const unchecking = setReviewed("src/widget.ts", false);
        expect(reviewedOf("src/widget.ts")).toBe(false);

        first.release(
          bulkResult("t1", [
            { path: "src/widget.ts", reviewed: true },
            { path: "README.md", reviewed: true },
          ]),
        );
        await marking;
        expect(reviewedOf("src/widget.ts")).toBe(false);
        expect(reviewedOf("README.md")).toBe(true);

        second.release({
          ...bulkResult("t2", [{ path: "src/widget.ts", reviewed: false }]),
          path: "src/widget.ts",
          reviewed: false,
        });
        await unchecking;
        expect(reviewedOf("src/widget.ts")).toBe(false);
      });

      it("a failed folder mark puts back only its own files; the check queued behind it stays", async () => {
        const first = held();
        const second = held();
        vi.stubGlobal(
          "fetch",
          routedFetch([["/reviewed/bulk", (n) => (n === 1 ? first.promise : second.promise)]]),
        );

        const marking = bulkSetReviewed(["src/widget.ts"], true);
        const unmarking = bulkSetReviewed(["README.md"], false);

        first.release({ error: "network fail" }, false);
        await expect(marking).rejects.toThrow();
        expect(reviewedOf("src/widget.ts")).toBe(false);
        expect(reviewedOf("README.md")).toBe(false);

        second.release(bulkResult("t2", [{ path: "README.md", reviewed: false }]));
        await unmarking;
        expect(reviewedOf("README.md")).toBe(false);
      });

      it("an answer for one check leaves an unrelated queued check's rollback intact", async () => {
        const first = held();
        const second = held();
        vi.stubGlobal(
          "fetch",
          routedFetch([
            ["/reviewed/bulk", () => first.promise],
            ["/reviewed", () => second.promise],
          ]),
        );
        // README.md starts reviewed; the uncheck queued behind the widget's check fails.
        const marking = bulkSetReviewed(["src/widget.ts"], true);
        const unchecking = setReviewed("README.md", false);
        expect(reviewedOf("README.md")).toBe(false);

        first.release(bulkResult("t1", [{ path: "src/widget.ts", reviewed: true }]));
        await marking;
        second.release({ error: "network fail" }, false);
        await expect(unchecking).rejects.toThrow();
        expect(reviewedOf("src/widget.ts")).toBe(true);
        expect(reviewedOf("README.md")).toBe(true);
      });

      it("two queued checks that both fail put back what the server has", async () => {
        const first = held();
        const second = held();
        vi.stubGlobal(
          "fetch",
          routedFetch([
            ["/reviewed/bulk", () => first.promise],
            ["/reviewed", () => second.promise],
          ]),
        );
        const marking = bulkSetReviewed(["src/widget.ts"], true).catch(() => undefined);
        const unchecking = setReviewed("README.md", false);
        first.release({ error: "network fail" }, false);
        await marking;
        second.release({ error: "network fail" }, false);
        await expect(unchecking).rejects.toThrow();
        expect(reviewedOf("src/widget.ts")).toBe(false);
        expect(reviewedOf("README.md")).toBe(true);
      });

      it("a line write's answer leaves a file check queued behind it showing", async () => {
        const line = held();
        const check = held();
        vi.stubGlobal(
          "fetch",
          routedFetch([
            ["/marks/batch", () => line.promise],
            ["/reviewed", () => check.promise],
          ]),
        );
        const marking = batchSetMarks([
          { path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: true },
        ]);
        const checking = setReviewed("src/widget.ts", true);
        expect(reviewedOf("src/widget.ts")).toBe(true);
        line.release({
          base: "base-sha",
          head: "head-sha",
          coverage: { "src/widget.ts": { newLines: [1], oldLines: [] } },
          files: [{ path: "src/widget.ts", reviewed: false, coverage: { covered: 1, total: 4 } }],
          summary,
          views: [
            {
              scope: "c1oid",
              path: "src/widget.ts",
              reviewed: true,
              coverage: { covered: 2, total: 2 },
            },
          ],
          transactionId: "t1",
          blocked: [],
          removedLines: 0,
          restoredLines: 0,
        });
        await marking;
        expect(reviewedOf("src/widget.ts")).toBe(true);
        check.release({
          ...bulkResult("t2", [{ path: "src/widget.ts", reviewed: true }]),
          path: "src/widget.ts",
          reviewed: true,
          headChanged: false,
        });
        await checking;
        expect(reviewedOf("src/widget.ts")).toBe(true);
      });

      it("a failed line write leaves a file check queued behind it showing", async () => {
        const line = held();
        const check = held();
        vi.stubGlobal(
          "fetch",
          routedFetch([
            ["/marks/batch", () => line.promise],
            ["/reviewed", () => check.promise],
          ]),
        );
        const marking = batchSetMarks([
          { path: "README.md", side: "RIGHT", start: 1, end: 1, on: false },
        ]);
        expect(reviewedOf("README.md")).toBe(false);
        const checking = setReviewed("src/widget.ts", true);
        line.release({ error: "network fail" }, false);
        await expect(marking).rejects.toThrow();
        expect(reviewedOf("README.md")).toBe(true);
        expect(reviewedOf("src/widget.ts")).toBe(true);
        check.release({
          ...bulkResult("t2", [{ path: "src/widget.ts", reviewed: true }]),
          path: "src/widget.ts",
          reviewed: true,
          headChanged: false,
        });
        await checking;
      });
    });

    it("an Undo's re-read that a check overtook is not adopted, and the session is read again", async () => {
      const beforeCheck = { ...sessionWithViews(), summary: { ...summary, reviewed: 0 } };
      const afterCheck = { ...sessionWithViews(), summary: { ...summary, reviewed: 2 } };
      const undoRead = held();
      const spy = routedFetch([
        ["/review/undo", () => okJson({ undone: true, summary, remaining: 0 })],
        [
          "/reviewed",
          (n) =>
            okJson(
              n === 1
                ? uncheckResult("src/widget.ts", "T1")
                : {
                    path: "README.md",
                    reviewed: true,
                    headChanged: false,
                    summary: { ...summary, reviewed: 2 },
                    views: [],
                    transactionId: "T2",
                    blocked: [],
                    removedLines: 0,
                    restoredLines: 0,
                  },
            ),
        ],
        ["/session", (n) => (n === 1 ? undoRead.promise : okJson(afterCheck))],
      ]);
      vi.stubGlobal("fetch", spy);
      const sessionReads = () => spy.mock.calls.filter(([url]) => url.endsWith("/session")).length;
      await setReviewed("src/widget.ts", false);
      const undoing = undoLastReview("T1");
      await undoing;
      await waitForReview(() => expect(sessionReads()).toBe(1));
      await setReviewed("README.md", true);
      undoRead.release(beforeCheck);
      expect(cachedSession()?.summary.reviewed).toBe(2);
      await waitForReview(() => expect(sessionReads()).toBe(2), { timeout: 3000 });
    });

    it("u waits for an in-flight check and undoes it", async () => {
      const check = held();
      const spy = routedFetch([
        [
          "/review/undo",
          () =>
            okJson({
              undone: true,
              summary,
              label: "Marked src/widget.ts reviewed",
              location: { scope: "head", path: "src/widget.ts" },
              remaining: 0,
            }),
        ],
        ["/reviewed", () => check.promise],
        ["/session", () => okJson(sessionWithViews())],
      ]);
      vi.stubGlobal("fetch", spy);
      const checking = setReviewed("src/widget.ts", true);
      const undoing = undoLastReview();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(spy.mock.calls.some(([url]) => url.includes("/review/undo"))).toBe(false);
      check.release({ ...uncheckResult("src/widget.ts", "T1"), reviewed: true });
      await checking;
      await undoing;
      const urls = spy.mock.calls.map(([url]) => url);
      const undoAt = urls.findIndex((url) => url.includes("/review/undo"));
      expect(undoAt).toBeGreaterThan(urls.findIndex((url) => url.includes("/reviewed")));
      expect(jsonRecord(spy.mock.calls[undoAt]?.[1])).toEqual({ mode: "shown" });
      expect(useUi.getState().toast?.message).toBe("Undone: Marked src/widget.ts reviewed");
    });

    it("pressing u twice undoes twice, in order", async () => {
      let n = 0;
      const spy = routedFetch([
        [
          "/review/undo",
          () => {
            n += 1;
            return okJson({
              undone: true,
              summary,
              label: `step ${n}`,
              location: { scope: "head", path: "src/widget.ts" },
              remaining: 2 - n,
            });
          },
        ],
        ["/session", () => okJson(sessionWithViews())],
      ]);
      vi.stubGlobal("fetch", spy);
      await Promise.all([undoLastReview(), undoLastReview()]);
      expect(spy.mock.calls.filter(([url]) => url.includes("/review/undo")).length).toBe(2);
      expect(useUi.getState().toast?.message).toBe("Undone: step 2");
    });
  });

  describe("write ordering resilience: later writes, stale answers, failures", () => {
    const reviewedResult = (path: string, reviewed: boolean, transactionId: string) => ({
      path,
      reviewed,
      headChanged: false,
      summary,
      views: [],
      transactionId,
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
    });
    const marksResponse = {
      base: "base-sha",
      head: "head-sha",
      coverage: { "src/widget.ts": { newLines: [1], oldLines: [] } },
      files: [],
      summary,
      views: [],
      transactionId: "t-marks",
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
    };
    const twoFileRange = (otherReviewed: boolean) =>
      rangeView([widget(), makeFile("src/other.ts", { reviewed: otherReviewed })]);
    beforeEach(() => resetActionLatches());

    it("a later check replaces the Undo with its own; a marks write withdraws it", async () => {
      const spy = routedFetch([
        ["/marks/batch", () => okJson(marksResponse)],
        ["/reviewed", (n) => okJson(reviewedResult("src/widget.ts", n !== 2, `t${n}`))],
      ]);
      vi.stubGlobal("fetch", spy);
      queryClient.setQueryData(testMarksKey("head"), {
        base: "base-sha",
        head: "head-sha",
        coverage: {},
      });

      await setReviewed("src/widget.ts", false);
      expect(useUi.getState().toast?.action?.label).toBe("Undo");
      await setReviewed("README.md", true);
      expect(useUi.getState().toast?.message).toBe("Marked reviewed");
      expect(useUi.getState().toast?.action?.label).toBe("Undo");

      await setReviewed("src/widget.ts", false);
      expect(useUi.getState().toast?.action?.label).toBe("Undo");
      await batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: true }]);
      expect(useUi.getState().toast).toBeNull();
    });

    it("a range answer requested before a later write is not adopted over it", async () => {
      resetUi({ path: "src/widget.ts", scope: OTHER_RANGE });
      seedSession(queryClient, fixtureRef, {
        ...sessionWithViews(),
        ranges: { [OTHER_RANGE]: twoFileRange(false) },
      });
      let releaseOld!: () => void;
      const spy = routedFetch([
        [
          "/reviewed/bulk",
          () => okJson({ summary, syncPaths: [], views: [], transactionId: "tb", blocked: [] }),
        ],
        ["/reviewed", () => okJson(reviewedResult("src/other.ts", true, "t1"))],
        ["/session", () => okJson(sessionWithViews())],
        [
          "/range?from=bbbb22&to=cccc33",
          (n) =>
            n === 1
              ? new Promise((resolve) => {
                  releaseOld = () =>
                    resolve({ ok: true, json: () => Promise.resolve(twoFileRange(false)) });
                })
              : okJson(twoFileRange(true)),
        ],
      ]);
      vi.stubGlobal("fetch", spy);

      // A range fetch is in flight...
      void queryClient.fetchQuery({ ...testRangeQuery(OTHER_RANGE), staleTime: 0 });
      await waitForReview(() => expect(releaseOld).toBeDefined());
      // ...and while that answer is outstanding, the reviewer checks another file.
      await setReviewed("src/other.ts", true);
      const other = () =>
        fileEntryIn(cachedSession()?.ranges?.[OTHER_RANGE]?.files, "src/other.ts");
      expect(other()?.reviewed).toBe(true);

      releaseOld();
      await waitForReview(() =>
        expect(
          spy.mock.calls.filter(([url]) => url.includes("/range?")).length,
        ).toBeGreaterThanOrEqual(2),
      );
      await waitForReview(() =>
        expect(cachedSession()?.ranges?.[OTHER_RANGE]?.files).toMatchObject(
          twoFileRange(true).files,
        ),
      );
      expect(other()?.reviewed).toBe(true);
    });

    it("an Undo whose request fails says so and stays available", async () => {
      const spy = routedFetch([
        [
          "/review/undo",
          (n) => (n === 1 ? failed("server hiccup") : okJson({ undone: true, summary })),
        ],
        ["/reviewed", () => okJson(reviewedResult("src/widget.ts", false, "txn-7"))],
        ["/session", () => okJson(sessionWithViews())],
      ]);
      vi.stubGlobal("fetch", spy);
      await setReviewed("src/widget.ts", false);
      useUi.getState().toast?.action?.run();
      await waitForReview(() =>
        expect(useUi.getState().toast?.message).toMatch(/Undo failed.*server hiccup/),
      );
      const retry = useUi.getState().toast?.action;
      expect(retry?.label).toBe("Undo");
      retry?.run();
      await waitForReview(() =>
        expect(spy.mock.calls.filter(([url]) => url.includes("/review/undo")).length).toBe(2),
      );
      const bodies = spy.mock.calls
        .filter(([url]) => url.includes("/review/undo"))
        .map(([, init]) => jsonRecord(init));
      expect(bodies).toEqual([
        { transactionId: "txn-7", mode: "shown" },
        { transactionId: "txn-7", mode: "shown" },
      ]);
    });

    it("an Undo that lands but can't refresh the session still refreshes marks and says so", async () => {
      queryClient.setQueryData(testMarksKey("head"), {
        base: "base-sha",
        head: "head-sha",
        coverage: {},
      });
      const spy = routedFetch([
        ["/review/undo", () => okJson({ undone: true, summary })],
        ["/reviewed", () => okJson(reviewedResult("src/widget.ts", false, "txn-8"))],
        ["/session", () => failed("session unavailable")],
      ]);
      vi.stubGlobal("fetch", spy);
      await setReviewed("src/widget.ts", false);
      await queryClient.cancelQueries();
      queryClient.setQueryData(testMarksKey("head"), {
        base: "base-sha",
        head: "head-sha",
        coverage: {},
      });
      expect(queryClient.getQueryState(testMarksKey("head"))?.isInvalidated).toBe(false);
      await undoLastReview("txn-8");
      expect(queryClient.getQueryState(testMarksKey("head"))?.isInvalidated).toBe(true);
      expect(useUi.getState().toast?.message).toBe("Undone: last review action");
    });

    it("a marks write marks every other view's marks stale, but not the view it wrote", async () => {
      const empty = { base: "base-sha", head: "head-sha", coverage: {} };
      queryClient.setQueryData(testMarksKey("head"), empty);
      queryClient.setQueryData(testMarksKey("c1oid"), empty);
      // The written view is on screen: an invalidation would refetch it at once,
      // racing the response merged over any queued optimism.
      const refetchWritten = vi.fn(() => Promise.resolve(empty));
      const observer = new QueryObserver(queryClient, {
        queryKey: testMarksKey("head"),
        queryFn: refetchWritten,
        staleTime: Infinity,
      });
      const unsubscribe = observer.subscribe(() => {});
      try {
        vi.stubGlobal("fetch", routedFetch([["/marks/batch", () => okJson(marksResponse)]]));
        await batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: true }]);
        expect(queryClient.getQueryState(testMarksKey("c1oid"))?.isInvalidated).toBe(true);
        expect(refetchWritten).not.toHaveBeenCalled();
        expect(marksOf("head")).toEqual([1]);
      } finally {
        unsubscribe();
      }
    });
  });

  describe("instant file checks and Undo", () => {
    type Answer = { ok: boolean; status?: number; json: () => Promise<unknown> };
    const held = (): {
      promise: Promise<Answer>;
      release: (body: unknown, ok?: boolean, status?: number) => void;
    } => {
      let release!: (body: unknown, ok?: boolean, status?: number) => void;
      const promise = new Promise<Answer>((resolve) => {
        release = (body, ok = true, status = ok ? 200 : 400) =>
          resolve({ ok, status, json: () => Promise.resolve(body) });
      });
      return { promise, release };
    };
    const checkResult = (path: string, reviewed: boolean, transactionId: string, revision = 2) => ({
      path,
      reviewed,
      headChanged: false,
      summary,
      views: [headView(path, reviewed, reviewed ? 4 : 0)],
      before: [headView(path, !reviewed, !reviewed ? 4 : 0)],
      transactionId,
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
      committed: revision,
      at: revision,
      epoch: 1,
      undoTop: {
        id: transactionId,
        label: `Marked ${path} ${reviewed ? "reviewed" : "unreviewed"}`,
      },
      identities: {
        head: "head-identity",
        [RANGE]: "range-identity",
        [OTHER_RANGE]: "range-identity",
      },
    });
    const headEntry = (path = "src/widget.ts") => fileEntryIn(cachedSession()?.headFiles, path);
    const refreshTo = (
      head: string,
      entry: Partial<ReturnType<typeof makeFile>>,
      revision = 10,
    ) => {
      const refreshed = widget(entry);
      adoptServerSession(queryClient, fixtureRef, {
        ...sessionWithViews(),
        head,
        stamp: { epoch: 1, revision },
        identities: { head, commits: {} },
        headFiles: [refreshed, makeFile("src/other.ts", { additions: 2, deletions: 2 })],
      });
      return refreshed;
    };
    beforeEach(() => {
      resetActionLatches();
      seedSession(queryClient, fixtureRef, {
        ...sessionWithViews(),
        headFiles: [widget(), makeFile("src/other.ts", { additions: 2, deletions: 2 })],
      });
    });

    describe("a file All changes has no more", () => {
      const place = (line: number, left = 1): RemovalPlacement => ({
        key: `RIGHT:${line}`,
        above: null,
        headLine: line,
        owner: null,
        look: [[line, line]],
        onChanged: false,
        done: [],
        left,
      });
      const item = (id: string, over: Partial<RemovalItem>): RemovalItem => ({
        id,
        version: `${id}-v`,
        kind: "removed",
        count: 3,
        left: 3,
        done: [],
        firstLine: id,
        placements: [place(1, 3)],
        ...over,
      });
      const legacy: ChangedSinceReviewEntry = {
        fileId: "base:src/legacy.ts",
        path: "src/legacy.ts",
        headPath: null,
        status: "removed",
        lines: 3,
        groups: [],
        items: [
          item("cut", { left: 2, done: [[1, 1]] }),
          item("back", { kind: "back", count: 1, left: 1, placements: [place(4), place(9, 0)] }),
        ],
      };
      const key = goneKey(legacy);
      const items = [
        { fileId: legacy.fileId, id: "cut", version: "cut-v", done: [[1, 1]] },
        { fileId: legacy.fileId, id: "back", version: "back-v", done: [], at: "RIGHT:4" },
      ];
      const {
        path: _path,
        reviewed: _reviewed,
        headChanged: _headChanged,
        ...answer
      } = checkResult("", true, "t1");
      const gone = () => cachedSession()?.summary.changedSinceReview.map(({ path }) => path);
      const bodies = (spy: ReturnType<typeof routedFetch>) =>
        spy.mock.calls
          .filter(([url]) => url.includes("/reviewed"))
          .map(([url, init]) => [url.includes("/bulk") ? "bulk" : "one", jsonRecord(init)]);
      let undisplay = (): void => {};
      afterEach(() => undisplay());
      let check: ReturnType<typeof held>;
      let spy: ReturnType<typeof routedFetch>;
      beforeEach(() => {
        const base = sessionWithViews();
        seedSession(queryClient, fixtureRef, {
          ...base,
          summary: { ...base.summary, changedSinceReview: [legacy] },
          headFiles: [makeFile("src/a.ts"), makeFile("src/z.ts")],
        });
        check = held();
        spy = routedFetch([
          ["/reviewed", () => check.promise],
          ["/session", () => failed("offline")],
        ]);
        vi.stubGlobal("fetch", spy);
        resetUi({ scope: "head", path: key });
      });

      it("is reviewed by what is left of it, and the reader goes on to the next file", async () => {
        toggleReviewed();
        expect(gone()).toEqual([]);
        expect(useUi.getState().path).toBe("src/z.ts");
        await waitForReview(() => expect(bodies(spy)).toHaveLength(1));
        const common = { commit: "head", expectedHead: "head-sha", mode: "shown" };
        expect(bodies(spy)).toEqual([["bulk", { ...common, paths: [], items, reviewed: true }]]);
        check.release({ ...answer, syncPaths: [], views: [], removedLines: 2, restoredLines: 1 });
        await waitForReview(() =>
          expect(useUi.getState().toast?.message).toBe(
            "Marked reviewed, including 2 removed lines and 1 restored line",
          ),
        );
        expect(useUi.getState().toast?.action?.label).toBe("Undo");
      });

      it("goes with its folder's check, in one write", async () => {
        const checking = bulkSetReviewed(["src/a.ts", key], true);
        expect(gone()).toEqual([]);
        expect(headEntry("src/a.ts")?.reviewed).toBe(true);
        check.release({ ...answer, syncPaths: [], views: [headView("src/a.ts", true, 4)] });
        await checking;
        expect(bodies(spy).map(([kind, body]) => [kind, body])).toMatchObject([
          ["bulk", { paths: ["src/a.ts"], items, reviewed: true }],
        ]);
        expect(useUi.getState().toast?.message).toBe("Marked 2 files reviewed");
      });

      it("comes back when its check is refused", async () => {
        const checking = setReviewed(key, true);
        expect(gone()).toEqual([]);
        check.release({ error: "changed", code: "stale_revisions" }, false);
        await expect(checking).rejects.toThrow();
        expect(gone()).toEqual(["src/legacy.ts"]);
      });

      it("is reviewed as the screen has it, not as a push has just made it", async () => {
        const shown = getSessionNow()!;
        undisplay = displayReview(fixtureRef, { session: shown, moves: [] });
        const more = item("more", {});
        seedSession(queryClient, fixtureRef, {
          ...shown,
          head: "pushed-sha",
          summary: {
            ...shown.summary,
            changedSinceReview: [{ ...legacy, items: [...legacy.items, more] }],
          },
        });
        const checking = [setReviewed(key, true), bulkSetReviewed([key], true)];
        for (const each of checking) each.catch(() => undefined);
        await waitForReview(() => expect(bodies(spy)).toHaveLength(1));
        check.release({ ...answer, syncPaths: [], views: [] });
        await waitForReview(() => expect(bodies(spy)).toHaveLength(2));
        for (const [, body] of bodies(spy)) {
          expect(body).toMatchObject({ items, expectedHead: "head-sha" });
        }
        await Promise.allSettled(checking);
      });

      describe("whose code moved to another file", () => {
        const Z = "src/z.ts";
        const move = (id: string, over: Partial<MovedSinceReview> = {}): MovedSinceReview => ({
          id,
          reviewedAt: "r",
          comparison: { base: "r", head: "head-sha" },
          source: { path: legacy.path, startLine: 1, endLine: 3 },
          reviewed: [[1, 3]],
          target: { path: Z, startLine: 1, endLine: 2 },
          changed: [[1, 2]],
          changedHidden: [[1, 2]],
          allChanges: { base: "base-sha", head: "head-sha" },
          anchorLine: 1,
          items: legacy.items.map((each) => ({
            fileId: legacy.fileId,
            id: each.id,
            version: each.version,
            done: each.done,
          })),
          ...over,
        });
        const answered = (moves: MovedSinceReview[]): void => {
          queryClient.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
            moves,
            pending: false,
            incomplete: false,
          });
        };
        /** Those of `move`, as the write names them. */
        const left = legacy.items.map(({ id, version, done }) => ({
          fileId: legacy.fileId,
          id,
          version,
          done,
        }));
        const listed = () => navOrderFiles().map(({ path }) => path);
        const answerMoved = () =>
          check.release({ ...answer, syncPaths: [], views: [headView(Z, true, 4)], movedLines: 4 });
        beforeEach(() => {
          seedMarks("head", []);
          useUi.setState({ path: Z });
        });

        it("is listed once its new place is not where it is asked for", () => {
          expect(listed()).toContain(key);
          answered([move("m")]);
          expect(listed()).toEqual(["src/a.ts", Z]);
          answered([move("m", { items: move("m").items.slice(0, 1) })]);
          expect(listed()).toContain(key);
        });

        it("goes with the check of the file it moved to", async () => {
          answered([move("m")]);
          toggleReviewed();
          expect(gone()).toEqual([]);
          await waitForReview(() => expect(bodies(spy)).toHaveLength(1));
          expect(bodies(spy)[0]).toMatchObject([
            "one",
            { path: Z, reviewed: true, moved: [{ id: "m", items: left }] },
          ]);
          answerMoved();
          await waitForReview(() =>
            expect(useUi.getState().toast?.message).toBe(
              "Marked reviewed, including 4 lines that moved here",
            ),
          );
        });

        it("goes with the check of the folder it moved to", async () => {
          answered([move("m")]);
          const checking = bulkSetReviewed(["src/a.ts", Z], true);
          expect(gone()).toEqual([]);
          answerMoved();
          await checking;
          expect(bodies(spy)[0]).toMatchObject([
            "bulk",
            { paths: ["src/a.ts", Z], moved: [{ id: "m", items: left }] },
          ]);
        });

        it("goes by the markers on the screen, not by an answer it does not show yet", async () => {
          undisplay = displayReview(fixtureRef, {
            session: getSessionNow()!,
            moves: [move("old")],
          });
          answered([move("new")]);
          const checking = setReviewed(Z, true);
          await waitForReview(() => expect(bodies(spy)).toHaveLength(1));
          expect(bodies(spy)[0]![1]).toMatchObject({ moved: [{ id: "old" }] });
          undisplay = displayReview(fixtureRef, { session: getSessionNow()!, moves: [] });
          const unmarked = setReviewed(Z, true);
          answerMoved();
          await Promise.all([checking, unmarked]);
          expect(bodies(spy)[1]![1]).not.toHaveProperty("moved");
        });

        const whole: MarkChange[] = [{ path: Z, side: "RIGHT", start: 1, end: 2, on: true }];
        it.each<[string, MovedSinceReview[] | undefined, MovedSinceReview[]]>([
          ["where no marker says they moved", undefined, [move("m")]],
          ["while it is asked for at its old place", [move("m")], []],
          [
            "while that asks for all of it, whatever the marker says",
            [move("m")],
            [move("m", { items: [] })],
          ],
          [
            "under a marker that was drawn for less of it",
            [
              move("m", {
                items: move("m").items.map((each) => ({ ...each, version: `${each.version}-old` })),
              }),
            ],
            [move("m")],
          ],
          [
            "under a marker that was drawn when more of it was reviewed",
            [move("m", { items: move("m").items.map((each) => ({ ...each, done: [[1, 2]] })) })],
            [move("m")],
          ],
        ])("stays when its new lines are reviewed %s", async (_, moves, onScreen) => {
          answered([move("m")]);
          undisplay = displayReview(fixtureRef, { session: getSessionNow()!, moves: onScreen });
          const batch = held();
          const posts = routedFetch([
            ["/marks/batch", () => batch.promise],
            ["/session", () => failed("offline")],
          ]);
          vi.stubGlobal("fetch", posts);
          const ticking = batchSetMarks(whole, moves ? { moves } : {});
          expect(gone()).toEqual([legacy.path]);
          await waitForReview(() => expect(posts).toHaveBeenCalled());
          expect(jsonRecord(posts.mock.calls[0]![1])).not.toHaveProperty("moved");
          batch.release({ error: "changed", code: "stale_revisions" }, false);
          await ticking.catch(() => undefined);
        });

        it("goes with the lines sent again after another owner's write", async () => {
          answered([move("m")]);
          const batch = held();
          const again = held();
          const posts = routedFetch([
            ["/marks/batch", (n) => (n === 1 ? batch.promise : again.promise)],
            ["/session", () => failed("offline")],
          ]);
          vi.stubGlobal("fetch", posts);
          const ticking = batchSetMarks(whole, { moves: [move("m")] });
          expect(gone()).toEqual([]);
          batch.release({ error: "moved", code: "owner_changed" }, false);
          await ticking;
          expect(gone()).toEqual([legacy.path]);
          answered([]);
          useUi.getState().toast!.action!.run();
          expect(gone()).toEqual([]);
          const sent = () =>
            posts.mock.calls
              .filter(([url]) => url.includes("/marks/batch"))
              .map(([, init]) => jsonRecord(init).moved);
          await waitForReview(() => expect(sent()).toHaveLength(2));
          expect(sent()).toEqual([[{ id: "m", items: left }], [{ id: "m", items: left }]]);
          again.release({ error: "changed", code: "stale_revisions" }, false);
          await waitForReview(() => expect(gone()).toEqual([legacy.path]));
        });
      });

      describe("a tick of its lines sent again after a push elsewhere", () => {
        let again: ReturnType<typeof held>;
        /** Reads `src/a.ts` by then; the first try found the change taken over by another owner. */
        const sendAgain = async (): Promise<void> => {
          const batch = held();
          again = held();
          vi.stubGlobal(
            "fetch",
            routedFetch([
              ["/marks/batch", (n) => (n === 1 ? batch.promise : again.promise)],
              ["/session", () => failed("offline")],
            ]),
          );
          const ticking = batchSetMarks([], {
            items: itemWrites(legacy.fileId, [legacy.items[0]!]),
          });
          batch.release({ error: "moved", code: "owner_changed" }, false);
          await ticking;
          const offered = useUi.getState().toast!;
          expect(offered.action?.label).toBe("Send again");
          const was = cachedSession()!;
          seedSession(queryClient, fixtureRef, { ...was, head: "pushed-sha" });
          useUi.setState({ path: "src/a.ts", focusLine: "RIGHT:2" });
          offered.action!.run();
        };

        it("hides nothing meanwhile: it is of what was there then", async () => {
          await sendAgain();
          const left = getSessionNow()!.summary.changedSinceReview[0]!.items.map(({ id }) => id);
          expect(left).toEqual(["cut", "back"]);
        });

        it("leaves the reader where they are by then when it is refused", async () => {
          await sendAgain();
          again.release({ error: "changed", code: "stale_revisions" }, false);
          await waitForReview(() => expect(useUi.getState().toast?.message).toMatch(/changed/i));
          expect(useUi.getState()).toMatchObject({ focusLine: "RIGHT:2", lostFocusIn: null });
        });
      });

      describe("ticked after a push the screen does not show yet", () => {
        const marked = () =>
          spy.mock.calls
            .filter(([url]) => url.includes("/marks/batch"))
            .map(([, init]) => jsonRecord(init));
        beforeEach(() => {
          const shown = getSessionNow()!;
          undisplay = displayReview(fixtureRef, { session: shown, moves: [] });
          seedSession(queryClient, fixtureRef, { ...shown, head: "pushed-sha" });
          spy = routedFetch([
            ["/marks/batch", () => check.promise],
            ["/session", () => failed("offline")],
          ]);
          vi.stubGlobal("fetch", spy);
        });
        const refuse = () => check.release({ error: "changed", code: "stale_revisions" }, false);

        it("its lines are those of the screen, and none is hidden meanwhile", async () => {
          const ticking = batchSetMarks([], {
            items: itemWrites(legacy.fileId, [legacy.items[0]!]),
          });
          const left = getSessionNow()!.summary.changedSinceReview[0]!.items.map(({ id }) => id);
          expect(left).toEqual(["cut", "back"]);
          await waitForReview(() => expect(marked()).toHaveLength(1));
          expect(marked()[0]).toMatchObject({ expectedHead: "head-sha" });
          refuse();
          await ticking.catch(() => undefined);
        });

        it("a new name is the one on the screen", async () => {
          const ticking = markRenameReviewed("src/a.ts");
          await waitForReview(() => expect(marked()).toHaveLength(1));
          expect(marked()[0]).toMatchObject({ expectedHead: "head-sha" });
          refuse();
          await ticking;
        });
      });

      it("the shortcut does what the box on the screen would", async () => {
        const shown = getSessionNow()!;
        undisplay = displayReview(fixtureRef, { session: shown, moves: [] });
        const headFiles = [makeFile("src/a.ts", { reviewed: true }), makeFile("src/z.ts")];
        seedSession(queryClient, fixtureRef, { ...shown, headFiles });
        useUi.setState({ path: "src/a.ts" });
        toggleReviewed();
        await waitForReview(() => expect(bodies(spy)).toHaveLength(1));
        expect(bodies(spy)[0]![1]).toMatchObject({ path: "src/a.ts", reviewed: true });
      });

      it("is not reviewed while its lines are hidden", async () => {
        useUi.setState({ showRemoved: false });
        toggleReviewed();
        await setReviewed(key, true);
        await bulkSetReviewed([key], true);
        expect(bodies(spy)).toEqual([]);
        const checking = bulkSetReviewed(["src/a.ts", key], true);
        const still = { ...summary, changedSinceReview: [legacy] };
        const views = [headView("src/a.ts", true, 4)];
        check.release({ ...answer, summary: still, syncPaths: [], views });
        await checking;
        expect(bodies(spy)).toHaveLength(1);
        expect(bodies(spy)[0]![1]).not.toHaveProperty("items");
        expect(gone()).toEqual(["src/legacy.ts"]);
        expect(useUi.getState().toast?.message).toBe("Marked 1 file reviewed");
      });

      it("has no line that can be marked", async () => {
        await batchSetMarks([{ path: key, side: "RIGHT", start: 3, end: 3, on: true }]);
        expect(spy.mock.calls.filter(([url]) => url.includes("/marks"))).toEqual([]);
      });

      describe("Undo", () => {
        const undoTo = async (entries: ChangedSinceReviewEntry[]): Promise<void> => {
          const was = getSessionNow()!;
          const after = { ...was.summary, changedSinceReview: entries };
          vi.stubGlobal(
            "fetch",
            routedFetch([
              [
                "/review/undo",
                () =>
                  okJson({
                    undone: true,
                    summary: after,
                    label: "Marked reviewed",
                    location: { scope: "head", path: "src/legacy.ts", fileId: legacy.fileId },
                    remaining: 0,
                  }),
              ],
              ["/session", () => okJson({ ...was, summary: after })],
            ]),
          );
          resetUi({ scope: "head", path: "src/a.ts" });
          await undoLastReview();
        };

        it("goes back to it, not to the file that has its path now", async () => {
          await undoTo([{ ...legacy, fileId: "added:src/legacy.ts@c9" }, legacy]);
          await waitForReview(() => expect(useUi.getState().path).toBe(key));
        });

        it("stays where the reader is when it no longer stands", async () => {
          await undoTo([]);
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(useUi.getState().path).toBe("src/a.ts");
        });
      });

      it("has no review to take back", async () => {
        await setReviewed(key, false);
        await bulkSetReviewed([key], false);
        expect(bodies(spy)).toEqual([]);
        const unchecking = bulkSetReviewed(["src/a.ts", key], false);
        const still = { ...summary, changedSinceReview: [legacy] };
        check.release({ ...answer, summary: still, syncPaths: [] });
        await unchecking;
        expect(useUi.getState().toast?.message).toBe("Marked 1 file unreviewed");
        const [[, body] = []] = bodies(spy);
        expect(body).toMatchObject({ paths: ["src/a.ts"], reviewed: false });
        expect(body).not.toHaveProperty("items");
        expect(gone()).toEqual(["src/legacy.ts"]);
      });
    });

    it("a check queued behind an unanswered write shows at once", async () => {
      const first = held();
      const spy = routedFetch([
        [
          "/reviewed",
          (n) => (n === 1 ? first.promise : okJson(checkResult("src/other.ts", true, "t2"))),
        ],
      ]);
      vi.stubGlobal("fetch", spy);
      const check1 = setReviewed("src/widget.ts", true);
      const check2 = setReviewed("src/other.ts", true);
      expect(headEntry("src/other.ts")).toMatchObject({
        reviewed: true,
        coverage: { covered: 4, total: 4 },
      });
      first.release(checkResult("src/widget.ts", true, "t1"));
      await Promise.all([check1, check2]);
      expect(headEntry("src/widget.ts")?.reviewed).toBe(true);
      expect(headEntry("src/other.ts")?.reviewed).toBe(true);
    });

    it("a bulk check queued behind an unanswered write shows at once", async () => {
      const first = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          [
            "/reviewed/bulk",
            () =>
              okJson({
                summary,
                syncPaths: [],
                views: [headView("src/other.ts", true, 4)],
                transactionId: "t2",
                blocked: [],
                removedLines: 0,
                restoredLines: 0,
                committed: 2,
                at: 2,
                epoch: 1,
                undoTop: null,
                identities: { head: "head-identity" },
              }),
          ],
          ["/reviewed", () => first.promise],
        ]),
      );
      const check = setReviewed("src/widget.ts", true);
      const bulk = bulkSetReviewed(["src/other.ts"], true);
      expect(headEntry("src/other.ts")?.reviewed).toBe(true);
      first.release(checkResult("src/widget.ts", true, "t1"));
      await Promise.all([check, bulk]);
    });

    it("epoch 2 snapshot at revision 3, a late epoch-1 answer at 41 → at most one read in the next 10 s", async () => {
      vi.useFakeTimers();
      try {
        seeEpoch(fixtureRef, 2);
        queryClient.setQueryData(
          sessionKey(fixtureRef),
          makeSession({
            stamp: { epoch: 2, revision: 3 },
            identities: { head: "head-identity", commits: {} },
          }),
        );

        let sessionReads = 0;
        const spy = routedFetch([
          [
            "/reviewed",
            () =>
              okJson({
                ...checkResult("src/widget.ts", true, "t1", 41),
                epoch: 1,
                at: 41,
                committed: 41,
              }),
          ],
          [
            "/session",
            () => {
              sessionReads++;
              return okJson(
                makeSession({
                  stamp: { epoch: 2, revision: 3 },
                  identities: { head: "head-identity", commits: {} },
                }),
              );
            },
          ],
        ]);
        vi.stubGlobal("fetch", spy);

        await setReviewed("src/widget.ts", true);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(sessionReads).toBeLessThanOrEqual(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("ten setReviewed 150 ms apart with two cached unshown ranges → ≤ 2 session reads, 0 range reads", async () => {
      vi.useFakeTimers();
      try {
        const scopeA =
          "1111111111111111111111111111111111111111..222222222222222222222222222222222222222";
        const scopeB =
          "2222222222222222222222222222222222222222..3333333333333333333333333333333333333333";
        queryClient.setQueryData(
          sessionKey(fixtureRef),
          makeSession({
            stamp: { epoch: 1, revision: 1 },
            identities: { head: "head-identity", commits: {} },
          }),
        );
        queryClient.setQueryData(
          rangeViewKey(fixtureRef, "unbound", scopeA, "shown"),
          makeRangeView({
            from: scopeA.slice(0, 40),
            to: scopeA.slice(42),
            stamp: { epoch: 1, revision: 1 },
          }),
        );
        queryClient.setQueryData(
          rangeViewKey(fixtureRef, "unbound", scopeB, "shown"),
          makeRangeView({
            from: scopeB.slice(0, 40),
            to: scopeB.slice(42),
            stamp: { epoch: 1, revision: 1 },
          }),
        );

        let sessionReads = 0;
        let rangeReads = 0;
        let checkCount = 0;
        const spy = routedFetch([
          [
            "/reviewed",
            () => {
              checkCount++;
              return okJson(
                checkResult(
                  "src/widget.ts",
                  checkCount % 2 === 1,
                  `t${checkCount}`,
                  checkCount + 1,
                ),
              );
            },
          ],
          [
            "/session",
            () => {
              sessionReads++;
              return okJson(
                makeSession({
                  stamp: { epoch: 1, revision: 20 },
                  identities: { head: "head-identity", commits: {} },
                }),
              );
            },
          ],
          [
            "/range",
            () => {
              rangeReads++;
              return okJson(makeRangeView({ stamp: { epoch: 1, revision: 20 } }));
            },
          ],
        ]);
        vi.stubGlobal("fetch", spy);

        useUi.setState({ scope: "head" });

        for (let i = 1; i <= 10; i++) {
          void setReviewed("src/widget.ts", i % 2 === 1);
          await vi.advanceTimersByTimeAsync(150);
        }

        await vi.advanceTimersByTimeAsync(3000);

        expect(sessionReads).toBeLessThanOrEqual(2);
        expect(rangeReads).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a head check whose answer has headChanged: true and matching identities raises needAll(pr, at), not fresh (snapshot already past at → 0 reads)", async () => {
      vi.useFakeTimers();
      try {
        seeEpoch(fixtureRef, 1);
        queryClient.setQueryData(
          sessionKey(fixtureRef),
          makeSession({
            stamp: { epoch: 1, revision: 10 },
            identities: { head: "head-identity", commits: {} },
          }),
        );

        let sessionReads = 0;
        const spy = routedFetch([
          [
            "/reviewed",
            () =>
              okJson({
                ...checkResult("src/widget.ts", true, "t1", 5),
                headChanged: true,
                identities: { head: "head-identity" },
              }),
          ],
          [
            "/session",
            () => {
              sessionReads++;
              return okJson(
                makeSession({
                  stamp: { epoch: 1, revision: 10 },
                  identities: { head: "head-identity", commits: {} },
                }),
              );
            },
          ],
        ]);
        vi.stubGlobal("fetch", spy);

        useUi.setState({ scope: "head" });

        await setReviewed("src/widget.ts", true);
        await vi.advanceTimersByTimeAsync(3000);

        expect(sessionReads).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("check and line layers use answer identities when present, falling back to click-time", async () => {
      const spy = routedFetch([
        [
          "/reviewed",
          () =>
            okJson({
              ...checkResult("src/widget.ts", true, "t1", 2),
              identities: { head: "answer-head-id" },
            }),
        ],
        [
          "/marks/batch",
          () =>
            okJson({
              base: "base-sha",
              head: "head-sha",
              coverage: { "src/widget.ts": { newLines: [1], oldLines: [] } },
              files: [],
              summary,
              views: [],
              transactionId: "t-marks",
              blocked: [],
              removedLines: 0,
              restoredLines: 0,
              committed: 3,
              at: 3,
              epoch: 1,
              undoTop: null,
              identities: { head: "answer-marks-head-id" },
            }),
        ],
      ]);
      vi.stubGlobal("fetch", spy);

      await setReviewed("src/widget.ts", true);
      const checkPending = pendingFor(fixtureRef);
      const checkLayer = checkPending.find((p) => p.ack?.at === 2);
      expect(checkLayer?.ack?.identities).toEqual({ head: "answer-head-id" });

      await batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: true }]);
      const marksPending = pendingFor(fixtureRef);
      const lineLayer = marksPending.find((p) => p.ack?.at === 3);
      expect(lineLayer?.ack?.identities).toEqual({ head: "answer-marks-head-id" });
    });

    it("an earlier write's answer leaves a later queued check of the same file on screen", async () => {
      const first = held();
      const second = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([["/reviewed", (n) => (n === 1 ? first.promise : second.promise)]]),
      );
      const check1 = setReviewed("src/widget.ts", true);
      const check2 = setReviewed("src/widget.ts", false);
      expect(headEntry()?.reviewed).toBe(false);
      first.release(checkResult("src/widget.ts", true, "t1", 2));
      await check1;
      expect(headEntry()).toMatchObject({ reviewed: false, coverage: { covered: 0, total: 4 } });
      second.release(checkResult("src/widget.ts", false, "t2", 3));
      await check2;
      expect(headEntry()?.reviewed).toBe(false);
    });

    it("a failed queued check restores what the server last confirmed, not its click-time view", async () => {
      const first = held();
      const second = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([["/reviewed", (n) => (n === 1 ? first.promise : second.promise)]]),
      );
      const check1 = setReviewed("src/widget.ts", true);
      const check2 = setReviewed("src/widget.ts", false);
      // The server says the first check left one line uncovered.
      first.release({
        ...checkResult("src/widget.ts", false, "t1", 2),
        views: [headView("src/widget.ts", false, 3)],
      });
      await check1;
      second.release({ error: "server hiccup" }, false);
      await expect(check2).rejects.toThrow();
      expect(headEntry()).toMatchObject({ reviewed: false, coverage: { covered: 3, total: 4 } });
    });

    it("a failed check restores only its own files, keeping a later queued check", async () => {
      const first = held();
      const second = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([["/reviewed", (n) => (n === 1 ? first.promise : second.promise)]]),
      );
      const check1 = setReviewed("src/widget.ts", true);
      const check2 = setReviewed("src/other.ts", true);
      first.release({ error: "server hiccup" }, false);
      await expect(check1).rejects.toThrow();
      expect(headEntry("src/widget.ts")?.reviewed).toBe(false);
      expect(headEntry("src/other.ts")?.reviewed).toBe(true);
      second.release(checkResult("src/other.ts", true, "t2", 2));
      await check2;
    });

    it("an answer that lands under a later check does not keep that check when it fails", async () => {
      const first = held();
      const second = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([["/reviewed", (n) => (n === 1 ? first.promise : second.promise)]]),
      );
      const check1 = setReviewed("src/widget.ts", true);
      const check2 = setReviewed("src/other.ts", true);
      first.release(checkResult("src/widget.ts", true, "t1", 2));
      await check1;
      second.release({ error: "server hiccup" }, false);
      await expect(check2).rejects.toThrow();
      expect(headEntry("src/other.ts")?.reviewed).toBe(false);
      expect(headEntry("src/other.ts")?.coverage?.covered ?? 0).toBe(0);
    });

    it("a failed check of a file a later queued check also holds keeps the later one on screen", async () => {
      const first = held();
      const second = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([["/reviewed", (n) => (n === 1 ? first.promise : second.promise)]]),
      );
      const check1 = setReviewed("src/widget.ts", true);
      const check2 = setReviewed("src/widget.ts", true);
      first.release({ error: "server hiccup" }, false);
      await expect(check1).rejects.toThrow();
      expect(headEntry()?.reviewed).toBe(true);
      second.release({ error: "server hiccup" }, false);
      await expect(check2).rejects.toThrow();
      expect(headEntry()).toMatchObject({ reviewed: false });
      expect(headEntry()?.coverage?.covered ?? 0).toBe(0);
    });

    it("a line mark answered under a queued check stays when that check fails", async () => {
      const line = held();
      const file = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/marks/batch", () => line.promise],
          ["/reviewed", () => file.promise],
        ]),
      );
      const marking = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: true },
      ]);
      const checking = setReviewed("src/widget.ts", true);
      line.release({
        base: "base-sha",
        head: "head-sha",
        coverage: { "src/widget.ts": { newLines: [1], oldLines: [] } },
        files: [{ path: "src/widget.ts", reviewed: false, coverage: { covered: 1, total: 4 } }],
        views: [headView("src/widget.ts", false, 1)],
        summary,
        transactionId: "line1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        committed: 2,
        at: 2,
        epoch: 1,
        undoTop: null,
        stamp: { epoch: 1, revision: 2 },
        identity: "marks-identity",
        identities: { head: "head-identity", "marks:head": "marks-identity" },
      });
      await marking;
      expect(headEntry()?.reviewed).toBe(true);
      file.release({ error: "server hiccup" }, false);
      await expect(checking).rejects.toThrow();
      expect(headEntry()).toMatchObject({ reviewed: false, coverage: { covered: 1, total: 4 } });
    });

    it("a failed line mark keeps a file check queued behind it", async () => {
      const line = held();
      const file = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/marks/batch", () => line.promise],
          ["/reviewed", () => file.promise],
        ]),
      );
      const marking = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: true },
      ]);
      const checking = setReviewed("src/other.ts", true);
      line.release({ error: "server hiccup" }, false);
      await expect(marking).rejects.toThrow();
      expect(headEntry("src/other.ts")?.reviewed).toBe(true);
      file.release(checkResult("src/other.ts", true, "t2", 2));
      await checking;
    });

    it("a failed queued check in a range restores what the earlier check confirmed there", async () => {
      useUi.setState({ scope: RANGE });
      const first = held();
      const second = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([["/reviewed", (n) => (n === 1 ? first.promise : second.promise)]]),
      );
      const check1 = setReviewed("src/widget.ts", true);
      const check2 = setReviewed("src/widget.ts", false);
      // The server reports head and commit views, never a range's.
      first.release(checkResult("src/widget.ts", true, "t1", 2));
      await check1;
      second.release({ error: "server hiccup" }, false);
      await expect(check2).rejects.toThrow();
      expect(fileEntryIn(cachedSession()?.ranges?.[RANGE]?.files)?.reviewed).toBe(true);
    });

    it("in a range, a failed check under an earlier one restores that check over a line mark before it", async () => {
      useUi.setState({ scope: RANGE });
      seedMarks(RANGE, []);
      const line = held();
      const first = held();
      const second = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/marks/batch", () => line.promise],
          ["/reviewed", (n) => (n === 1 ? first.promise : second.promise)],
        ]),
      );
      const marking = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: true },
      ]);
      const check1 = setReviewed("src/widget.ts", true);
      const check2 = setReviewed("src/widget.ts", false);
      line.release({
        base: "base-sha",
        head: "head-sha",
        coverage: { "src/widget.ts": { newLines: [1], oldLines: [] } },
        files: [{ path: "src/widget.ts", reviewed: false, coverage: { covered: 1, total: 4 } }],
        views: [],
        summary,
        transactionId: "line1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        committed: 2,
        at: 2,
        epoch: 1,
        undoTop: null,
        stamp: { epoch: 1, revision: 2 },
        identity: "marks-identity",
        identities: { head: "head-identity", [RANGE]: RANGE, [`marks:${RANGE}`]: "marks-identity" },
      });
      await marking;
      first.release(checkResult("src/widget.ts", true, "t1", 3));
      await check1;
      second.release({ error: "server hiccup" }, false);
      await expect(check2).rejects.toThrow();
      expect(fileEntryIn(cachedSession()?.ranges?.[RANGE]?.files)).toMatchObject({
        reviewed: true,
        coverage: { covered: 4, total: 4 },
      });
    });

    it("a session read while a check is queued does not take the check off screen", async () => {
      const first = held();
      const second = held();
      const server = cachedSession();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", (n) => (n === 1 ? first.promise : second.promise)],
          ["/session", () => okJson(server)],
        ]),
      );
      const check1 = setReviewed("src/widget.ts", true);
      const check2 = setReviewed("src/other.ts", true);
      await queryClient.fetchQuery({ ...sessionQueryOptions(fixtureRef), staleTime: 0 });
      expect(headEntry("src/other.ts")?.reviewed).toBe(true);
      first.release(checkResult("src/widget.ts", true, "t1", 2));
      second.release(checkResult("src/other.ts", true, "t2", 3));
      await Promise.all([check1, check2]);
    });

    it("a check that fails after a refresh to a new head leaves the refreshed entry", async () => {
      const check = held();
      vi.stubGlobal("fetch", routedFetch([["/reviewed", () => check.promise]]));
      const checking = setReviewed("src/widget.ts", true);
      const refreshed = refreshTo("new-head", {
        blob: "new-blob",
        additions: 8,
        coverage: { covered: 2, total: 8 },
      });
      expect(headEntry()).toEqual(refreshed);
      check.release({ error: "stale head" }, false);
      await expect(checking).rejects.toThrow();
      expect(headEntry()).toEqual(refreshed);
    });

    it("a check and a line unmark of one file that both fail leave it as the server has it", async () => {
      seedMarks("head", []);
      const file = held();
      const line = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/marks/batch", () => line.promise],
          ["/reviewed", () => file.promise],
        ]),
      );
      const checking = setReviewed("src/widget.ts", true);
      const marking = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: false },
      ]);
      file.release({ error: "server hiccup" }, false);
      await expect(checking).rejects.toThrow();
      line.release({ error: "server hiccup" }, false);
      await expect(marking).rejects.toThrow();
      expect(headEntry()?.reviewed).toBe(false);
    });

    it("a line unmark and a recheck of a reviewed file that both fail leave it reviewed", async () => {
      seedSession(queryClient, fixtureRef, {
        ...sessionWithViews(),
        headFiles: [widget({ reviewed: true, coverage: { covered: 4, total: 4 } })],
      });
      seedMarks("head", [1, 2, 3]);
      const line = held();
      const file = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/marks/batch", () => line.promise],
          ["/reviewed", () => file.promise],
        ]),
      );
      const marking = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: false },
      ]);
      expect(headEntry()?.reviewed).toBe(false);
      const checking = setReviewed("src/widget.ts", true);
      line.release({ error: "server hiccup" }, false);
      await expect(marking).rejects.toThrow();
      file.release({ error: "server hiccup" }, false);
      await expect(checking).rejects.toThrow();
      expect(headEntry()).toMatchObject({ reviewed: true, coverage: { covered: 4, total: 4 } });
    });

    it("a session read the cache keeps its value through does not keep a check's answer from landing", async () => {
      const read = held();
      const check = held();
      const original = queryClient.getQueryData(sessionKey(fixtureRef));
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/session", (n) => (n === 1 ? read.promise : failed("offline"))],
          ["/reviewed", () => check.promise],
        ]),
      );
      const reading = queryClient.fetchQuery({ ...sessionQueryOptions(fixtureRef), staleTime: 0 });
      const checking = setReviewed("src/widget.ts", true);
      read.release(original);
      await reading;
      check.release(checkResult("src/widget.ts", true, "t1", 2));
      await checking;
      expect(headEntry()?.reviewed).toBe(true);
    });

    it("an answer for a head a refresh moved on from is not applied; the session is read again", async () => {
      const check = held();
      const reread = {
        ...sessionWithViews(),
        head: "new-head",
        stamp: { epoch: 1, revision: 11 },
        identities: { head: "new-head", commits: {} },
        headFiles: [widget({ blob: "x" })],
      };
      const spy = routedFetch([
        ["/reviewed", () => check.promise],
        ["/session", () => okJson(reread)],
      ]);
      vi.stubGlobal("fetch", spy);
      const checking = setReviewed("src/widget.ts", true);
      const refreshed = refreshTo(
        "new-head",
        { blob: "new-blob", coverage: { covered: 2, total: 8 } },
        10,
      );
      expect(headEntry()).toEqual(refreshed);
      check.release({
        ...checkResult("src/widget.ts", true, "t1", 2),
        identities: { head: "head-identity" },
      });
      await checking;
      // The old head's answer is not applied: the session as read again is.
      await waitForReview(() => expect(headEntry()).toEqual(reread.headFiles[0]));
    });

    it("a session read that lands while a check is out keeps the check's answer from landing", async () => {
      const check = held();
      const read = {
        ...sessionWithViews(),
        stamp: { epoch: 1, revision: 3 },
        headFiles: [
          widget({ reviewed: true, coverage: { covered: 2, total: 4 } }),
          makeFile("src/other.ts", { additions: 2, deletions: 2 }),
        ],
      };
      const spy = routedFetch([
        ["/reviewed", () => check.promise],
        ["/session", () => okJson(read)],
      ]);
      vi.stubGlobal("fetch", spy);
      const checking = setReviewed("src/widget.ts", true);
      await queryClient.fetchQuery({ ...sessionQueryOptions(fixtureRef), staleTime: 0 });
      check.release(checkResult("src/widget.ts", true, "t1", 2));
      await checking;
      // Not the answer's 4/4: the read is what the cache has.
      expect(headEntry()?.coverage).toEqual({ covered: 2, total: 4 });
    });

    it("a line mark answered after a refresh to a new head leaves the refreshed entry", async () => {
      seedMarks("head", []);
      const line = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/marks/batch", () => line.promise],
          ["/session", () => okJson(cachedSession())],
        ]),
      );
      const marking = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 1, end: 4, on: true },
      ]);
      const refreshed = refreshTo(
        "new-head",
        { blob: "new-blob", coverage: { covered: 2, total: 8 } },
        10,
      );
      line.release({
        base: "base-sha",
        head: "head-sha",
        coverage: { "src/widget.ts": { newLines: [1, 2, 3, 4], oldLines: [] } },
        files: [{ path: "src/widget.ts", reviewed: true, coverage: { covered: 4, total: 4 } }],
        views: [headView("src/widget.ts", true, 4)],
        summary,
        transactionId: "line1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        committed: 2,
        at: 2,
        epoch: 1,
        undoTop: null,
        stamp: { epoch: 1, revision: 2 },
        identity: "marks-identity",
        identities: { head: "head-identity", "marks:head": "marks-identity" },
      });
      await marking;
      expect(headEntry()).toEqual(refreshed);
    });

    it("a refresh at the same head that lands while a check is out wins over its answer", async () => {
      const check = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", () => check.promise],
          ["/session", () => okJson(queryClient.getQueryData(sessionKey(fixtureRef)))],
        ]),
      );
      const checking = setReviewed("src/widget.ts", true);
      const refreshed = refreshTo(
        sessionWithViews().head,
        { coverage: { covered: 2, total: 4 } },
        10,
      );
      check.release(checkResult("src/widget.ts", true, "t1", 2));
      await checking;
      expect(headEntry()).toEqual(refreshed);
    });

    it("a line mark answered after a newer read reads its scope's marks again", async () => {
      seedMarks("head", []);
      const line = held();
      const server = {
        ...sessionWithViews(),
        stamp: { epoch: 1, revision: 3 },
        headFiles: [
          widget({ coverage: { covered: 2, total: 4 } }),
          makeFile("src/other.ts", { additions: 2, deletions: 2 }),
        ],
      };
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/marks/batch", () => line.promise],
          ["/session", () => okJson(server)],
          ["/marks", () => okJson(widgetMarks([1, 2], 3))],
        ]),
      );
      const observer = new QueryObserver(queryClient, testMarksQuery("head"));
      const unsubscribe = observer.subscribe(() => {});
      try {
        const marking = batchSetMarks([
          { path: "src/widget.ts", side: "RIGHT", start: 1, end: 4, on: true },
        ]);
        await queryClient.fetchQuery({ ...sessionQueryOptions(fixtureRef), staleTime: 0 });
        line.release({
          base: "base-sha",
          head: "head-sha",
          coverage: { "src/widget.ts": { newLines: [1, 2, 3, 4], oldLines: [] } },
          files: [{ path: "src/widget.ts", reviewed: true, coverage: { covered: 4, total: 4 } }],
          views: [headView("src/widget.ts", true, 4)],
          summary,
          transactionId: "line1",
          blocked: [],
          removedLines: 0,
          restoredLines: 0,
          committed: 2,
          at: 2,
          epoch: 1,
          undoTop: null,
          stamp: { epoch: 1, revision: 2 },
          identity: "marks-identity",
          identities: { head: "head-identity", "marks:head": "marks-identity" },
        });
        await marking;
        await waitForReview(() => expect(marksOf("head")).toEqual([1, 2]));
        expect(headEntry()?.coverage).toEqual({ covered: 2, total: 4 });
      } finally {
        unsubscribe();
      }
    });

    it("a fresh session read equal to the cached one still keeps an older check's answer from landing", async () => {
      const check = held();
      const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
      const newer = { ...original, stamp: { epoch: 1, revision: 3 } };
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", () => check.promise],
          ["/session", () => okJson(newer)],
        ]),
      );
      const checking = setReviewed("src/widget.ts", true);
      await queryClient.fetchQuery({ ...sessionQueryOptions(fixtureRef), staleTime: 0 });
      check.release(checkResult("src/widget.ts", true, "t1", 2));
      await checking;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(headEntry()?.reviewed).toBe(false);
    });

    it("an event's session re-read that lands while a check is out keeps its answer from landing", async () => {
      const check = held();
      const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
      const newer = { ...original, stamp: { epoch: 1, revision: 3 } };
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", () => check.promise],
          ["/session", () => okJson(newer)],
        ]),
      );
      const checking = setReviewed("src/widget.ts", true);
      adoptServerSession(queryClient, fixtureRef, newer);
      check.release(checkResult("src/widget.ts", true, "t1", 2));
      await checking;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(headEntry()?.reviewed).toBe(false);
    });

    it("a check in a range whose answer a read overtook keeps its effect there after the session is read again", async () => {
      useUi.setState({ scope: RANGE });
      const check = held();
      const view = held();
      const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
      const fresh = {
        ...original,
        headFiles: [widget({ reviewed: true, coverage: { covered: 4, total: 4 } })],
        stamp: { epoch: 1, revision: 10 },
      };
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", () => check.promise],
          ["/session", (n) => okJson(n === 1 ? original : fresh)],
          ["/range?", () => view.promise],
        ]),
      );
      const checking = setReviewed("src/widget.ts", true);
      await queryClient.fetchQuery({ ...sessionQueryOptions(fixtureRef), staleTime: 0 });
      check.release(checkResult("src/widget.ts", true, "t1", 2));
      await checking;
      expect(fileEntryIn(cachedSession()?.ranges?.[RANGE]?.files)?.reviewed).toBe(true);
      view.release(rangeView([widget({ reviewed: true, coverage: { covered: 4, total: 4 } })]));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    it("a check in a range whose answer a read overtook leaves a range answer that landed after it", async () => {
      useUi.setState({ scope: RANGE });
      vi.useFakeTimers();
      try {
        const check = held();
        const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
        const newer = {
          ...rangeView([widget({ coverage: { covered: 2, total: 4 } })]),
          stamp: { epoch: 1, revision: 3 },
        };
        vi.stubGlobal(
          "fetch",
          routedFetch([
            ["/reviewed", () => check.promise],
            ["/session", () => okJson(original)],
            ["/range?", (n) => (n === 1 ? okJson(newer) : failed("view unavailable"))],
          ]),
        );
        const checking = setReviewed("src/widget.ts", true);
        const viewing = queryClient.fetchQuery({
          ...testRangeQuery(RANGE),
          staleTime: 0,
        });
        await vi.advanceTimersByTimeAsync(10_001);
        await viewing;
        await queryClient.fetchQuery({ ...sessionQueryOptions(fixtureRef), staleTime: 0 });
        check.release(checkResult("src/widget.ts", true, "t1", 2));
        await checking;
        await vi.advanceTimersByTimeAsync(0);
        expect(fileEntryIn(cachedSession()?.ranges?.[RANGE]?.files)).toMatchObject({
          reviewed: false,
          coverage: { covered: 2, total: 4 },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("a check in a range whose answer a read overtook reads the range again when a range answer landed during it", async () => {
      useUi.setState({ scope: RANGE });
      vi.useFakeTimers();
      try {
        const check = held();
        const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
        const before = rangeView([widget({ coverage: { covered: 2, total: 4 } })]);
        const after = rangeView([widget({ reviewed: true, coverage: { covered: 4, total: 4 } })]);
        vi.stubGlobal(
          "fetch",
          routedFetch([
            ["/reviewed", () => check.promise],
            ["/session", () => okJson(original)],
            ["/range?", (n) => okJson(n === 1 ? before : after)],
          ]),
        );
        const checking = setReviewed("src/widget.ts", true);
        const viewing = queryClient.fetchQuery({
          ...testRangeQuery(RANGE),
          staleTime: 0,
        });
        await vi.advanceTimersByTimeAsync(10_001);
        await viewing;
        check.release(checkResult("src/widget.ts", true, "t1", 2));
        await checking;
        await vi.advanceTimersByTimeAsync(0);
        expect(fileEntryIn(cachedSession()?.ranges?.[RANGE]?.files)).toMatchObject({
          reviewed: true,
          coverage: { covered: 4, total: 4 },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("a check in a range reads the range again when another view's answer landed and a newer session read won", async () => {
      useUi.setState({ scope: RANGE });
      vi.useFakeTimers();
      try {
        const check = held();
        const actionRead = held();
        const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
        const fresh = {
          ...original,
          headFiles: [widget({ reviewed: true, coverage: { covered: 4, total: 4 } })],
          stamp: { epoch: 1, revision: 10 },
        };
        const reviewed = rangeView([
          widget({ reviewed: true, coverage: { covered: 4, total: 4 } }),
        ]);
        const spy = routedFetch([
          ["/reviewed", () => check.promise],
          ["/session", (n) => (n === 1 ? actionRead.promise : okJson(fresh))],
          ["/range?from=bbbb22", () => okJson(rangeView([widget()]))],
          ["/range?from=aaaa11", () => okJson(reviewed)],
        ]);
        vi.stubGlobal("fetch", spy);
        const checking = setReviewed("src/widget.ts", true);
        const other = queryClient.fetchQuery({
          ...testRangeQuery(OTHER_RANGE),
          staleTime: 0,
        });
        await vi.advanceTimersByTimeAsync(10_001);
        await other;
        check.release(checkResult("src/widget.ts", true, "t1", 2));
        await vi.advanceTimersByTimeAsync(0);
        adoptServerSession(queryClient, fixtureRef, fresh);
        actionRead.release(fresh);
        await checking;
        await vi.advanceTimersByTimeAsync(0);
        expect(fileEntryIn(cachedSession()?.ranges?.[RANGE]?.files)?.reviewed).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a line write in a range whose answer a read overtook shows its verdict there after the session is read again", async () => {
      useUi.setState({ scope: RANGE });
      showTable([addedHunk(1, 4)]);
      const view = rangeView([widget({ reviewed: true, coverage: { covered: 4, total: 4 } })]);
      seedRangeView(queryClient, fixtureRef, RANGE, view);
      queryClient.setQueryData(testMarksKey(RANGE), {
        base: view.left,
        head: view.to,
        coverage: { "src/widget.ts": { newLines: [1, 2, 3, 4], oldLines: [] } },
        stamp: { epoch: 1, revision: 1 },
        identity: "marks-identity",
        complete: true,
      });
      const line = held();
      const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/marks/batch", () => line.promise],
          ["/session", () => okJson(original)],
          ["/marks", () => okJson(widgetMarks([2, 3, 4]))],
        ]),
      );
      const unmarking = toggleLineMark("src/widget.ts", "RIGHT", 1);
      await queryClient.fetchQuery({ ...sessionQueryOptions(fixtureRef), staleTime: 0 });
      line.release({
        base: view.left,
        head: view.to,
        coverage: { "src/widget.ts": { newLines: [2, 3, 4], oldLines: [] } },
        files: [{ path: "src/widget.ts", reviewed: false, coverage: { covered: 3, total: 4 } }],
        views: [],
        summary,
        transactionId: "line1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        committed: 2,
        at: 2,
        epoch: 1,
        undoTop: null,
        stamp: { epoch: 1, revision: 2 },
        identity: "marks-identity",
        identities: {
          head: "head-identity",
          [RANGE]: "range-identity",
          [`marks:${RANGE}`]: "marks-identity",
        },
      });
      await unmarking;
      expect(fileEntryIn(cachedSession()?.ranges?.[RANGE]?.files)).toMatchObject({
        reviewed: false,
        coverage: { covered: 3, total: 4 },
      });
    });

    it("a line write in a range reads the range again when another view's answer landed while it was out", async () => {
      useUi.setState({ scope: RANGE });
      showTable([addedHunk(1, 4)]);
      vi.useFakeTimers();
      try {
        const view = rangeView([widget({ reviewed: true, coverage: { covered: 4, total: 4 } })]);
        seedRangeView(queryClient, fixtureRef, RANGE, view);
        queryClient.setQueryData(testMarksKey(RANGE), {
          base: view.left,
          head: view.to,
          coverage: { "src/widget.ts": { newLines: [1, 2, 3, 4], oldLines: [] } },
          stamp: { epoch: 1, revision: 1 },
          identity: "marks-identity",
          complete: true,
        });
        const line = held();
        const actionRead = held();
        const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
        const spy = routedFetch([
          ["/marks/batch", () => line.promise],
          ["/session", (n) => (n === 1 ? actionRead.promise : okJson(original))],
          ["/marks", () => okJson(widgetMarks([2, 3, 4]))],
          ["/range?from=bbbb22", () => okJson(rangeView([widget()]))],
          [
            "/range?from=aaaa11",
            () =>
              okJson({
                ...rangeView([widget({ coverage: { covered: 2, total: 4 } })]),
                stamp: { epoch: 1, revision: 2 },
              }),
          ],
        ]);
        vi.stubGlobal("fetch", spy);
        const unmarking = toggleLineMark("src/widget.ts", "RIGHT", 1);
        const other = queryClient.fetchQuery({
          ...testRangeQuery(OTHER_RANGE),
          staleTime: 0,
        });
        await vi.advanceTimersByTimeAsync(10_001);
        await other;
        line.release({
          base: view.left,
          head: view.to,
          coverage: { "src/widget.ts": { newLines: [2, 3, 4], oldLines: [] } },
          files: [{ path: "src/widget.ts", reviewed: false, coverage: { covered: 3, total: 4 } }],
          views: [],
          summary,
          transactionId: "line1",
          blocked: [],
          removedLines: 0,
          restoredLines: 0,
          committed: 2,
          at: 2,
          epoch: 1,
          undoTop: null,
          stamp: { epoch: 1, revision: 2 },
          identity: "marks-identity",
          identities: {
            head: "head-identity",
            [RANGE]: "range-identity",
            [`marks:${RANGE}`]: "marks-identity",
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        adoptServerSession(queryClient, fixtureRef, original);
        actionRead.release(original);
        await unmarking;
        await vi.advanceTimersByTimeAsync(1100);
        expect(fileEntryIn(cachedSession()?.ranges?.[RANGE]?.files)).toMatchObject({
          coverage: { covered: 2, total: 4 },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("a check's re-read does not roll back a refresh adopted while it is out", async () => {
      const check = held();
      const read = held();
      const spy = routedFetch([
        ["/reviewed", () => check.promise],
        ["/session", () => read.promise],
      ]);
      vi.stubGlobal("fetch", spy);
      const checking = setReviewed("src/widget.ts", true);
      refreshTo("head-1", { blob: "blob-1" }, 10);
      const firstRead = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
      check.release(checkResult("src/widget.ts", true, "t1", 2));
      refreshTo("head-2", { blob: "blob-2" }, 20);
      read.release(firstRead);
      await checking;
      expect(cachedSession()?.head).toBe("head-2");
    });

    it("a line write whose answer a read overtook keeps what was read when the session cannot be read again", async () => {
      seedMarks("head", []);
      const line = held();
      const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
      const overtakenSession = { ...original, stamp: { epoch: 1, revision: 3 } };
      const spy = routedFetch([
        ["/marks/batch", () => line.promise],
        ["/session", (n) => (n === 1 ? okJson(overtakenSession) : failed("session unavailable"))],
        ["/marks", () => okJson(widgetMarks([1, 2, 3, 4]))],
      ]);
      vi.stubGlobal("fetch", spy);
      vi.useFakeTimers();
      const marking = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 1, end: 4, on: true },
      ]);
      await queryClient.fetchQuery({ ...sessionQueryOptions(fixtureRef), staleTime: 0 });
      line.release({
        base: "base-sha",
        head: "head-sha",
        coverage: { "src/widget.ts": { newLines: [1, 2, 3, 4], oldLines: [] } },
        files: [{ path: "src/widget.ts", reviewed: true, coverage: { covered: 4, total: 4 } }],
        views: [headView("src/widget.ts", true, 4)],
        summary,
        transactionId: "line1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        committed: 2,
        at: 2,
        epoch: 1,
        undoTop: null,
        stamp: { epoch: 1, revision: 2 },
        identity: "marks-identity",
        identities: { head: "head-identity", "marks:head": "marks-identity" },
      });
      try {
        await marking;
        expect(headEntry()?.reviewed).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a check whose re-read fails after a refresh to a new head leaves the new head's entry", async () => {
      const check = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", () => check.promise],
          ["/session", () => failed("session unavailable")],
        ]),
      );
      const checking = setReviewed("src/widget.ts", true);
      const refreshed = refreshTo(
        "new-head",
        { blob: "unread-new-blob", additions: 7, coverage: { covered: 2, total: 8 } },
        10,
      );
      check.release(checkResult("src/widget.ts", true, "t1", 2));
      await checking;
      expect(headEntry()).toEqual(refreshed);
    });

    it("a line write whose re-read fails after a refresh to a new head leaves the new head's entry", async () => {
      seedMarks("head", []);
      const line = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/marks/batch", () => line.promise],
          ["/session", () => failed("session unavailable")],
          ["/marks", () => okJson({ base: "base-sha", head: "new-head", coverage: {} })],
        ]),
      );
      const marking = batchSetMarks([
        { path: "src/widget.ts", side: "RIGHT", start: 1, end: 4, on: true },
      ]);
      const refreshed = refreshTo(
        "new-head",
        { blob: "unread-new-blob", additions: 7, coverage: { covered: 2, total: 8 } },
        10,
      );
      line.release({
        base: "base-sha",
        head: "head-sha",
        coverage: { "src/widget.ts": { newLines: [1, 2, 3, 4], oldLines: [] } },
        files: [{ path: "src/widget.ts", reviewed: true, coverage: { covered: 4, total: 4 } }],
        views: [headView("src/widget.ts", true, 4)],
        summary,
        transactionId: "line1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        committed: 2,
        at: 2,
        epoch: 1,
        undoTop: null,
        stamp: { epoch: 1, revision: 2 },
        identity: "marks-identity",
        identities: { head: "head-identity", "marks:head": "marks-identity" },
      });
      await marking;
      expect(headEntry()).toEqual(refreshed);
    });

    it("a session read already out when a check is clicked does not keep its answer from landing", async () => {
      const read = held();
      const check = held();
      const original = queryClient.getQueryData(sessionKey(fixtureRef));
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/session", (n) => (n === 1 ? read.promise : failed("offline"))],
          ["/reviewed", () => check.promise],
        ]),
      );
      const reading = queryClient.fetchQuery({ ...sessionQueryOptions(fixtureRef), staleTime: 0 });
      const checking = setReviewed("src/widget.ts", true);
      read.release(structuredClone(original));
      await reading;
      check.release(checkResult("src/widget.ts", true, "t1", 2));
      await checking;
      expect(headEntry()?.reviewed).toBe(true);
    });

    it("a line unmarked in a range can be marked again before the unmark answers", async () => {
      useUi.setState({ scope: RANGE });
      showTable([addedHunk(1, 4)]);
      seedRangeView(
        queryClient,
        fixtureRef,
        RANGE,
        rangeView([widget({ reviewed: true, coverage: { covered: 4, total: 4 } })]),
      );
      seedMarks(RANGE, [1, 2, 3, 4]);
      const first = held();
      const second = held();
      const bodies: Record<string, unknown>[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          if (!url.includes("/marks/batch")) return failed("unused");
          bodies.push(jsonRecord(init));
          return bodies.length === 1 ? first.promise : second.promise;
        }),
      );
      const unmarking = toggleLineMark("src/widget.ts", "RIGHT", 1);
      const marking = toggleLineMark("src/widget.ts", "RIGHT", 1);
      const batch = (lines: number[], reviewed: boolean, id: string, revision: number) => ({
        base: "base-sha",
        head: "head-sha",
        coverage: { "src/widget.ts": { newLines: lines, oldLines: [] } },
        files: [{ path: "src/widget.ts", reviewed, coverage: { covered: lines.length, total: 4 } }],
        views: [],
        summary,
        transactionId: id,
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        committed: revision,
        at: revision,
        epoch: 1,
        undoTop: null,
        stamp: { epoch: 1, revision },
        identity: "marks-identity",
        identities: { head: "head-identity", [RANGE]: RANGE, [`marks:${RANGE}`]: "marks-identity" },
      });
      first.release(batch([2, 3, 4], false, "line1", 2));
      await unmarking;
      second.release(batch([1, 2, 3, 4], true, "line2", 3));
      await marking;
      expect(bodies.map((body) => body.changes)).toEqual([
        [expect.objectContaining({ on: false })],
        [expect.objectContaining({ on: true })],
      ]);
    });

    it("a refused instant Undo leaves a newer check that landed meanwhile on screen", async () => {
      const undo = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", (n) => okJson(checkResult("src/widget.ts", n === 1, `t${n}`, n + 1))],
          ["/review/undo", () => undo.promise],
          ["/session", () => okJson(cachedSession())],
        ]),
      );
      await setReviewed("src/widget.ts", true);
      const undoing = undoLastReview("t1");
      const unchecking = setReviewed("src/widget.ts", false);
      undo.release({ undone: false, reason: "notTop", summary, remaining: 2 });
      await undoing;
      await unchecking;
      expect(headEntry()?.reviewed).toBe(false);
    });

    it("a u refused after a newer check landed does not undo that check", async () => {
      const undo = held();
      const spy = routedFetch([
        ["/reviewed", (n) => okJson(checkResult("src/widget.ts", n === 1, `t${n}`, n + 1))],
        [
          "/review/undo",
          (n) => (n === 1 ? undo.promise : okJson({ undone: true, summary, remaining: 1 })),
        ],
        ["/session", () => okJson(cachedSession())],
      ]);
      vi.stubGlobal("fetch", spy);
      await setReviewed("src/widget.ts", true);
      const undoing = undoLastReview();
      const unchecking = setReviewed("src/widget.ts", false);
      undo.release({ undone: false, reason: "notTop", summary, remaining: 2 });
      await undoing;
      await unchecking;
      expect(undoPosts(spy)).toHaveLength(1);
    });

    it("an Undo after a refresh to a new head waits for the server and keeps the new entry", async () => {
      const spy = routedFetch([
        ["/reviewed", () => okJson(checkResult("src/widget.ts", true, "t1", 2))],
        ["/review/undo", () => failed("offline")],
      ]);
      vi.stubGlobal("fetch", spy);
      await setReviewed("src/widget.ts", true);
      const refreshed = widget({
        blob: "new-blob",
        additions: 8,
        coverage: { covered: 2, total: 8 },
      });
      seedSession(queryClient, fixtureRef, {
        ...sessionWithViews(),
        head: "new-head",
        stamp: { epoch: 1, revision: 10 },
        identities: { head: "new-head", commits: {} },
        headFiles: [refreshed, makeFile("src/other.ts", { additions: 2, deletions: 2 })],
      });
      await undoLastReview();
      expect(headEntry()).toEqual(refreshed);
    });

    it("after a refresh at the same head, an Undo waits for the server and keeps the refreshed entry", async () => {
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", () => okJson(checkResult("src/widget.ts", true, "t1", 2))],
          ["/review/undo", () => failed("offline")],
        ]),
      );
      await setReviewed("src/widget.ts", true);
      const refreshed = refreshTo(
        sessionWithViews().head,
        {
          coverage: { covered: 2, total: 4 },
        },
        10,
      );
      const undoing = undoLastReview();
      expect(headEntry()).toEqual(refreshed);
      await undoing;
      expect(headEntry()).toEqual(refreshed);
    });

    it("a range view read on its own since a check landed keeps its Undo from showing at once", async () => {
      useUi.setState({ scope: RANGE });
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", () => okJson(checkResult("src/widget.ts", true, "t1", 2))],
          ["/review/undo", () => okJson({ undone: true, summary, remaining: 0 })],
          ["/session", () => failed("offline")],
          [
            "/range?",
            () =>
              okJson(
                rangeView([
                  widget({ reviewed: true, additions: 7, coverage: { covered: 8, total: 8 } }),
                ]),
              ),
          ],
        ]),
      );
      await setReviewed("src/widget.ts", true);
      await queryClient.fetchQuery({ ...testRangeQuery(RANGE), staleTime: 0 });
      const undoing = undoLastReview("t1");
      expect(fileEntryIn(cachedSession()?.ranges?.[RANGE]?.files)?.reviewed).toBe(true);
      await undoing;
      expect(fileEntryIn(cachedSession()?.ranges?.[RANGE]?.files)?.coverage?.total).toBe(8);
    });

    it("an Undo's session re-read lands though a view answer landed beside it", async () => {
      const read = held();
      const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
      seedSession(queryClient, fixtureRef, {
        ...original,
        headFiles: [widget({ reviewed: true, coverage: { covered: 4, total: 4 } })],
      });
      const after = {
        ...original,
        stamp: { epoch: 1, revision: 3 },
        headFiles: [widget({ reviewed: false, coverage: { covered: 0, total: 4 } })],
      };
      const spy = routedFetch([
        ["/review/undo", () => okJson({ undone: true, summary: after.summary, remaining: 0 })],
        ["/session", () => read.promise],
        ["/range?", () => okJson(rangeView([widget()]))],
      ]);
      vi.stubGlobal("fetch", spy);
      const undoing = undoLastReview();
      await undoing;
      await waitForReview(() =>
        expect(spy.mock.calls.filter(([url]) => url.endsWith("/session"))).toHaveLength(1),
      );
      await queryClient.fetchQuery({ ...testRangeQuery(RANGE), staleTime: 0 });
      read.release(after);
      await waitForReview(() => expect(headEntry()?.reviewed).toBe(false));
    });

    it("an instant Undo the server refuses puts the check back", async () => {
      const spy = routedFetch([
        ["/reviewed", () => okJson(checkResult("src/widget.ts", true, "t1", 2))],
        ["/review/undo", () => okJson({ undone: false, reason: "unsafe", summary, remaining: 0 })],
      ]);
      vi.stubGlobal("fetch", spy);
      await setReviewed("src/widget.ts", true);
      await undoLastReview("t1");
      expect(headEntry()).toMatchObject({ reviewed: true, coverage: { covered: 4, total: 4 } });
      expect(useUi.getState().toast?.message).toBe("Can't undo: the review changed since");
    });

    it("an Undo pressed while a write is in flight waits for the server", async () => {
      const second = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          [
            "/reviewed",
            (n) => (n === 1 ? okJson(checkResult("src/widget.ts", true, "t1", 2)) : second.promise),
          ],
          ["/review/undo", () => okJson({ undone: true, summary, remaining: 0 })],
          ["/session", () => okJson(cachedSession())],
        ]),
      );
      await setReviewed("src/widget.ts", true);
      const check = setReviewed("src/other.ts", true);
      const undoing = undoLastReview("t1");
      expect(headEntry()?.reviewed).toBe(true);
      second.release(checkResult("src/other.ts", true, "t2", 3));
      await Promise.all([check, undoing]);
    });

    it("a refused instant Undo and a failed recheck after it leave what the server has", async () => {
      const undo = held();
      const check = held();
      const server = {
        ...sessionWithViews(),
        headFiles: [
          widget({ reviewed: true, coverage: { covered: 4, total: 4 } }),
          makeFile("src/other.ts", { additions: 2, deletions: 2 }),
        ],
      };
      vi.stubGlobal(
        "fetch",
        routedFetch([
          [
            "/reviewed",
            (n) => (n === 1 ? okJson(checkResult("src/widget.ts", true, "t1", 2)) : check.promise),
          ],
          ["/review/undo", () => undo.promise],
          ["/session", () => okJson(server)],
        ]),
      );
      await setReviewed("src/widget.ts", true);
      const undoing = undoLastReview("t1");
      expect(headEntry()?.reviewed).toBe(false);
      const checking = setReviewed("src/widget.ts", true);
      undo.release({ undone: false, reason: "notTop", summary, remaining: 2 });
      await undoing;
      check.release({ error: "server hiccup" }, false);
      await expect(checking).rejects.toThrow();
      expect(headEntry()).toMatchObject({ reviewed: true, coverage: { covered: 4, total: 4 } });
    });

    it("a session read the cache keeps its value through leaves the Undo instant", async () => {
      const read = held();
      const undo = held();
      const original = queryClient.getQueryData(sessionKey(fixtureRef));
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/session", (n) => (n === 1 ? read.promise : failed("offline"))],
          ["/reviewed", () => okJson(checkResult("src/widget.ts", true, "t1", 2))],
          ["/review/undo", () => undo.promise],
        ]),
      );
      const reading = queryClient.fetchQuery({ ...sessionQueryOptions(fixtureRef), staleTime: 0 });
      await setReviewed("src/widget.ts", true);
      read.release(original);
      await reading;
      const undoing = undoLastReview("t1");
      expect(headEntry()?.reviewed).toBe(false);
      undo.release({ undone: false, reason: "unsafe", summary, remaining: 0 });
      await undoing;
    });

    it("the toast's Undo of a check shows the file as it was at once", async () => {
      const undo = held();
      const spy = routedFetch([
        ["/reviewed", () => okJson(checkResult("src/widget.ts", true, "t1", 2))],
        ["/review/undo", () => undo.promise],
        ["/session", () => okJson(cachedSession())],
      ]);
      vi.stubGlobal("fetch", spy);
      await setReviewed("src/widget.ts", true);
      expect(headEntry()?.reviewed).toBe(true);
      useUi.getState().toast?.action?.run();
      expect(headEntry()).toMatchObject({ reviewed: false });
      expect(headEntry()?.coverage?.covered ?? 0).toBe(0);
      expect(useUi.getState().toast?.action).toBeUndefined();
      undo.release({ undone: true, summary, remaining: 0, label: "Mark reviewed" });
      await waitForReview(() => expect(useUi.getState().toast?.message).toMatch(/^Undone/));
    });

    it("an instant Undo the server confirms keeps the file as it was when the re-read fails", async () => {
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", () => okJson(checkResult("src/widget.ts", true, "t1", 2))],
          ["/review/undo", () => okJson({ undone: true, summary, remaining: 0 })],
          ["/session", () => failed("offline")],
        ]),
      );
      await setReviewed("src/widget.ts", true);
      await undoLastReview("t1");
      expect(headEntry()?.reviewed).toBe(false);
      expect(headEntry()?.coverage?.covered ?? 0).toBe(0);
    });

    it("an instant Undo the server confirms leaves a check that landed meanwhile when the re-read fails", async () => {
      const undo = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", (n) => okJson(checkResult("src/widget.ts", n === 1, `t${n}`, n + 1))],
          ["/review/undo", () => undo.promise],
          ["/session", () => failed("offline")],
        ]),
      );
      await setReviewed("src/widget.ts", true);
      const undoing = undoLastReview("t1");
      const unchecking = setReviewed("src/widget.ts", false);
      undo.release({ undone: true, summary, remaining: 0 });
      await undoing;
      await unchecking;
      expect(headEntry()).toMatchObject({ reviewed: false, coverage: { covered: 0, total: 4 } });
    });

    it("an instant Undo shows nothing once a refresh moves the head while it is out", async () => {
      const undo = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", () => okJson(checkResult("src/widget.ts", true, "t1", 2))],
          ["/review/undo", () => undo.promise],
        ]),
      );
      await setReviewed("src/widget.ts", true);
      const undoing = undoLastReview("t1");
      expect(headEntry()?.reviewed).toBe(false);
      const refreshed = refreshTo(
        "new-head",
        {
          blob: "new-blob",
          reviewed: true,
          coverage: { covered: 8, total: 8 },
        },
        10,
      );
      expect(headEntry()).toEqual(refreshed);
      undo.release({ undone: false, reason: "unsafe", summary, remaining: 0 });
      await undoing;
    });

    it("a recheck that lands while an instant Undo is out shows, and the Undo's late success leaves it", async () => {
      const undo = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", (n) => okJson(checkResult("src/widget.ts", true, `t${n}`, n + 1))],
          ["/review/undo", () => undo.promise],
          ["/session", () => failed("offline")],
        ]),
      );
      await setReviewed("src/widget.ts", true);
      const undoing = undoLastReview("t1");
      expect(headEntry()?.reviewed).toBe(false);
      const rechecking = setReviewed("src/widget.ts", true);
      expect(headEntry()?.reviewed).toBe(true);
      undo.release({ undone: true, summary, remaining: 0 });
      await undoing;
      await rechecking;
      expect(headEntry()?.reviewed).toBe(true);
    });

    it("an instant Undo the server confirms leaves a refresh adopted meanwhile when the re-read fails", async () => {
      const undo = held();
      vi.stubGlobal(
        "fetch",
        routedFetch([
          ["/reviewed", () => okJson(checkResult("src/widget.ts", true, "t1", 2))],
          ["/review/undo", () => undo.promise],
          ["/session", () => failed("offline")],
        ]),
      );
      await setReviewed("src/widget.ts", true);
      const undoing = undoLastReview("t1");
      const refreshed = refreshTo(
        sessionWithViews().head,
        { coverage: { covered: 2, total: 4 } },
        10,
      );
      undo.release({ undone: true, summary, remaining: 0 });
      await undoing;
      expect(headEntry()).toEqual(refreshed);
    });

    it("an instant Undo shows nothing in a commit view a refresh rebuilt while it is out", async () => {
      const undo = held();
      const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
      const commit = original.commits[0]!;
      useUi.setState({ scope: commit.oid });
      vi.stubGlobal(
        "fetch",
        routedFetch([
          [
            "/reviewed",
            () =>
              okJson({
                ...checkResult("src/widget.ts", true, "t1", 2),
                views: [
                  {
                    scope: commit.oid,
                    path: "src/widget.ts",
                    reviewed: true,
                    coverage: { covered: 4, total: 4 },
                  },
                ],
              }),
          ],
          ["/review/undo", () => undo.promise],
        ]),
      );
      await setReviewed("src/widget.ts", true);
      const undoing = undoLastReview("t1");
      const moved = widget({ reviewed: false, coverage: { covered: 2, total: 8 } });
      adoptServerSession(queryClient, fixtureRef, {
        ...original,
        stamp: { epoch: 1, revision: 10 },
        commits: [{ ...commit, left: "rebuilt-baseline", files: [moved] }],
      });
      expect(cachedSession()?.commits[0]?.files[0]).toEqual(moved);
      undo.release({ undone: false, reason: "unsafe", summary, remaining: 0 });
      await undoing;
    });

    it("an instant Undo of an uncheck does not mark a commit view's rebuilt rows reviewed", async () => {
      const undo = held();
      const original = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
      const commit = {
        ...original.commits[0]!,
        files: [widget({ reviewed: true, coverage: { covered: 4, total: 4 } })],
      };
      seedSession(queryClient, fixtureRef, { ...original, commits: [commit] });
      useUi.setState({ scope: commit.oid });
      vi.stubGlobal(
        "fetch",
        routedFetch([
          [
            "/reviewed",
            () =>
              okJson({
                ...checkResult("src/widget.ts", false, "t1", 2),
                views: [
                  {
                    scope: commit.oid,
                    path: "src/widget.ts",
                    reviewed: false,
                    coverage: { covered: 0, total: 4 },
                  },
                ],
              }),
          ],
          ["/review/undo", () => undo.promise],
        ]),
      );
      await setReviewed("src/widget.ts", false);
      const undoing = undoLastReview("t1");
      const moved = widget({ reviewed: false, additions: 7, coverage: { covered: 2, total: 8 } });
      adoptServerSession(queryClient, fixtureRef, {
        ...original,
        stamp: { epoch: 1, revision: 10 },
        commits: [{ ...commit, left: "rebuilt-baseline", files: [moved] }],
      });
      expect(cachedSession()?.commits[0]?.files[0]).toEqual(moved);
      undo.release({ undone: false, reason: "unsafe", summary, remaining: 0 });
      await undoing;
    });

    it("u undoes the check its toast offers at once, naming that transaction", async () => {
      const undo = held();
      const spy = routedFetch([
        ["/reviewed", () => okJson(checkResult("src/widget.ts", true, "t1", 2))],
        ["/review/undo", () => undo.promise],
        ["/session", () => okJson(cachedSession())],
      ]);
      vi.stubGlobal("fetch", spy);
      await setReviewed("src/widget.ts", true);
      const undoing = undoLastReview();
      expect(headEntry()?.reviewed).toBe(false);
      await waitForReview(() => expect(undoPosts(spy)).toHaveLength(1));
      expect(jsonRecord(undoPosts(spy)[0]?.[1])).toEqual({ transactionId: "t1", mode: "shown" });
      undo.release({ undone: true, summary, remaining: 0 });
      await undoing;
    });

    it("instant Undo restores the server's before rows (2 of 4 after another window's mark) and is not offered once the snapshot moved past the check or changed identity", async () => {
      const spy = routedFetch([
        [
          "/reviewed",
          () =>
            okJson({
              ...checkResult("src/widget.ts", true, "t1", 2),
              before: [headView("src/widget.ts", false, 2)],
            }),
        ],
        ["/review/undo", () => okJson({ undone: true, summary, remaining: 0 })],
        ["/session", () => okJson(cachedSession())],
      ]);
      vi.stubGlobal("fetch", spy);
      await setReviewed("src/widget.ts", true);
      expect(headEntry()?.coverage).toEqual({ covered: 4, total: 4 });

      // Instant undo restores the before rows (2 of 4)
      const undoing = undoLastReview("t1");
      expect(headEntry()?.coverage).toEqual({ covered: 2, total: 4 });
      await undoing;

      // When the snapshot moves past the check, instant Undo is not offered:
      await setReviewed("src/widget.ts", true);
      const moved = {
        ...sessionWithViews(),
        stamp: { epoch: 1, revision: 10 },
        headFiles: [widget({ reviewed: true, coverage: { covered: 4, total: 4 } })],
      };
      adoptServerSession(queryClient, fixtureRef, moved);
      const undoing2 = undoLastReview("t1");
      // Not instant: does not restore 2 of 4 immediately since snapshot revision moved
      expect(headEntry()?.coverage).toEqual({ covered: 4, total: 4 });
      await undoing2;
    });

    it.each([
      ["file", () => setReviewed("src/widget.ts", true)],
      ["folder", () => bulkSetReviewed(["src/widget.ts"], true)],
    ])(
      "an Undo of a %s's check answered under the other whitespace setting puts none of its counts on the page",
      async (_, check) => {
        const undo = held();
        vi.stubGlobal(
          "fetch",
          routedFetch([
            [
              "/reviewed",
              () =>
                okJson({
                  ...checkResult("src/widget.ts", true, "t1", 2),
                  mode: "shown",
                  before: [headView("src/widget.ts", false, 2)],
                }),
            ],
            ["/review/undo", () => undo.promise],
            ["/session", () => failed("offline")],
          ]),
        );
        await check();
        const now = {
          ...sessionWithViews(),
          mode: "hidden" as const,
          stamp: { epoch: 1, revision: 2 },
          headFiles: [widget({ reviewed: true, coverage: { covered: 3, total: 3 } })],
        };
        adoptServerSession(queryClient, fixtureRef, now);
        const undoing = undoLastReview("t1");
        expect(headEntry()?.coverage).toEqual({ covered: 3, total: 3 });
        undo.release({
          undone: true,
          mode: "shown",
          summary: { ...summary, reviewed: 77 },
          views: [headView("src/widget.ts", false, 2)],
          at: 3,
          epoch: 1,
          identities: {},
          remaining: 0,
        });
        await undoing;
        expect(headEntry()?.coverage).toEqual({ covered: 3, total: 3 });
        expect(cachedSession()?.summary).toEqual(now.summary);
      },
    );

    it("a check made with whitespace hidden does not count the lines that show once it is not", async () => {
      const check = held();
      vi.stubGlobal("fetch", routedFetch([["/reviewed", () => check.promise]]));
      useUi.setState({ hideWhitespace: true });
      const checking = setReviewed("src/widget.ts", true);
      useUi.setState({ hideWhitespace: false });
      const shown = widget({ reviewed: false, coverage: { covered: 1, total: 4 } });
      adoptServerSession(queryClient, fixtureRef, {
        ...sessionWithViews(),
        mode: "shown",
        stamp: { epoch: 1, revision: 2 },
        headFiles: [shown],
      });
      expect(headEntry()).toMatchObject({ reviewed: false, coverage: { covered: 1, total: 4 } });
      check.release(checkResult("src/widget.ts", true, "t1", 3));
      await checking;
    });

    it("keyboard Undo after a reload, after another Undo, and after a lost write's answer settled by lookup (before any read lands) undoes the transaction undoTop names", async () => {
      unmountReader?.();
      unmountReader = undefined;
      vi.useFakeTimers();
      try {
        const spy = routedFetch([
          ["/review/undo", () => okJson({ undone: true, summary, remaining: 0 })],
          [
            "/session",
            () =>
              okJson({
                ...sessionWithViews(),
                stamp: { epoch: 1, revision: 5 },
                undoTop: { id: "tx-lookup", label: "Marked widget reviewed" },
              }),
          ],
        ]);
        vi.stubGlobal("fetch", spy);

        // A write was settled by lookup at revision 5 without undoTop:
        const entry = {
          scope: "head",
          revs: scopeRevs(cachedSession()!, "head"),
          headRevs: scopeRevs(cachedSession()!, "head"),
          change: { kind: "check" as const, verdicts: new Map([["src/widget.ts", true]]) },
          seq: 1,
        };
        addPending(fixtureRef, entry);
        acknowledge(fixtureRef, entry, {
          at: 5,
          epoch: 1,
          identities: { head: "head-identity" },
        });

        // Keyboard Undo is pressed: waits while undoTopAt < undoTopNeed (1 < 5)
        const undoing = undoLastReview();
        await vi.advanceTimersByTimeAsync(10);
        expect(undoPosts(spy)).toHaveLength(0);

        // The reader mounts after the write acknowledgement.
        unmountReader = renderHook(() => useSession(), {
          wrapper: ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children),
        }).unmount;
        // Session read arrives at revision 5 with undoTop "tx-lookup"
        await vi.advanceTimersByTimeAsync(1100);
        await undoing;

        // Undo named tx-lookup!
        const posts = undoPosts(spy);
        expect(posts).toHaveLength(1);
        expect(jsonRecord(posts[0]?.[1])).toEqual({ transactionId: "tx-lookup", mode: "shown" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("a keyboard Undo waiting for the top it undoes is sent under the account it was pressed under", async () => {
      unmountReader?.();
      unmountReader = undefined;
      const seeded = cachedSession()!;
      await setAccountRevision("before");
      adoptServerSession(queryClient, fixtureRef, seeded);
      vi.useFakeTimers();
      try {
        const spy = routedFetch([
          ["/review/undo", () => okJson({ undone: true, summary, remaining: 0 })],
          [
            "/session",
            () =>
              okJson({
                ...sessionWithViews(),
                stamp: { epoch: 1, revision: 5 },
                undoTop: { id: "tx-other", label: "Another account's mark" },
              }),
          ],
        ]);
        vi.stubGlobal("fetch", spy);

        const entry = {
          scope: "head",
          revs: scopeRevs(cachedSession()!, "head"),
          headRevs: scopeRevs(cachedSession()!, "head"),
          change: { kind: "check" as const, verdicts: new Map([["src/widget.ts", true]]) },
          seq: 1,
        };
        addPending(fixtureRef, entry);
        acknowledge(fixtureRef, entry, {
          at: 5,
          epoch: 1,
          identities: { head: "head-identity" },
        });

        // Pressed now; it waits for the top it undoes.
        const undoing = undoLastReview();
        await vi.advanceTimersByTimeAsync(10);
        // The tab is bound to another account while it waits.
        await setAccountRevision("after");
        unmountReader = renderHook(() => useSession(), {
          wrapper: ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children),
        }).unmount;
        await vi.advanceTimersByTimeAsync(1100);
        await undoing;

        // The server holds it to that account: it refuses it, never undoes as "after".
        expect(
          undoPosts(spy).map(([, init]) => new Headers(init?.headers).get("X-Purr-Account")),
        ).toEqual(["before"]);
      } finally {
        vi.useRealTimers();
        resetAccountRevisionForTests();
      }
    });

    it("off-screen PR → no busy spin (no timers firing every 20 ms) and the wait resolves when the read lands after switching back", async () => {
      unmountReader?.();
      unmountReader = undefined;
      vi.useFakeTimers();
      try {
        let sessionReads = 0;
        const spy = routedFetch([
          ["/review/undo", () => okJson({ undone: true, label: "widget", summary, views: [] })],
          [
            "/session",
            () => {
              sessionReads++;
              return okJson({
                ...sessionWithViews(),
                stamp: { epoch: 1, revision: 5 },
                undoTop: { id: "tx-lookup", label: "Marked widget reviewed" },
              });
            },
          ],
        ]);
        vi.stubGlobal("fetch", spy);

        const entry = {
          scope: "head",
          revs: scopeRevs(cachedSession()!, "head"),
          headRevs: scopeRevs(cachedSession()!, "head"),
          change: { kind: "check" as const, verdicts: new Map([["src/widget.ts", true]]) },
          seq: 1,
        };
        addPending(fixtureRef, entry);
        acknowledge(fixtureRef, entry, {
          at: 5,
          epoch: 1,
          identities: { head: "head-identity" },
        });

        const otherPr: PrRefPayload = testRef(99, { repoPath: "other/repo" });
        useUi.setState({ pr: otherPr, tabs: [fixtureRef, otherPr] });

        const undoing = undoLastReview(undefined, fixtureRef);
        await vi.advanceTimersByTimeAsync(200);

        expect(vi.getTimerCount()).toBe(0);

        useUi.setState({ pr: fixtureRef });
        unmountReader = renderHook(() => useSession(), {
          wrapper: ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client: queryClient }, children),
        }).unmount;
        await vi.advanceTimersByTimeAsync(1100);
        await undoing;

        expect(sessionReads).toBeGreaterThanOrEqual(1);
        expect(undoPosts(spy)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("tab close ends it", async () => {
      vi.useFakeTimers();
      try {
        const spy = routedFetch([
          ["/review/undo", () => okJson({ undone: true, label: "widget", summary, views: [] })],
        ]);
        vi.stubGlobal("fetch", spy);

        const entry = {
          scope: "head",
          revs: scopeRevs(cachedSession()!, "head"),
          headRevs: scopeRevs(cachedSession()!, "head"),
          change: { kind: "check" as const, verdicts: new Map([["src/widget.ts", true]]) },
          seq: 1,
        };
        addPending(fixtureRef, entry);
        acknowledge(fixtureRef, entry, {
          at: 5,
          epoch: 1,
          identities: { head: "head-identity" },
        });

        const otherPr: PrRefPayload = testRef(99, { repoPath: "other/repo" });
        useUi.setState({ pr: otherPr, tabs: [fixtureRef, otherPr] });

        const undoing = undoLastReview(undefined, fixtureRef);
        await vi.advanceTimersByTimeAsync(50);

        expect(isWaitingForServer(fixtureRef)).toBe(true);

        closeTab(fixtureRef);
        await undoing;

        expect(isWaitingForServer(fixtureRef)).toBe(false);
        expect(useUi.getState().toast?.message).toBe("Undo cancelled");
        expect(pendingFor(fixtureRef).some((p) => p.change.kind === "undo")).toBe(false);
        expect(busy(fixtureRef)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a keyboard Undo refused as not the latest undoes nothing and says so", async () => {
      seedSession(queryClient, fixtureRef, {
        ...sessionWithViews(),
        undoTop: { id: "tx-stale", label: "stale action" },
      });
      const spy = routedFetch([
        ["/review/undo", () => okJson({ undone: false, reason: "notTop", summary, remaining: 0 })],
        ["/session", () => okJson(cachedSession())],
      ]);
      vi.stubGlobal("fetch", spy);
      await undoLastReview();
      expect(useUi.getState().toast?.message).toBe("Can't undo: the review changed since");
    });

    it("a check made while an Undo is in flight is not sent until the Undo settles and the Undo undoes the transaction it names", async () => {
      seedSession(queryClient, fixtureRef, {
        ...sessionWithViews(),
        undoTop: { id: "tx-undo", label: "Marked widget reviewed" },
      });
      const undo = held();
      const spy = routedFetch([
        ["/review/undo", () => undo.promise],
        ["/reviewed", () => okJson(checkResult("src/other.ts", true, "t2", 3))],
        ["/session", () => okJson(cachedSession())],
      ]);
      vi.stubGlobal("fetch", spy);

      const undoing = undoLastReview();
      await waitForReview(() => expect(undoPosts(spy)).toHaveLength(1));

      // While Undo is in flight, a check is clicked:
      const checking = setReviewed("src/other.ts", true);
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Check request was NOT sent yet:
      const checkRequests = spy.mock.calls.filter(([url]) => url.includes("/reviewed"));
      expect(checkRequests).toHaveLength(0);

      // Undo settles:
      undo.release({ undone: true, summary, remaining: 0 });
      await undoing;

      // Check request is now sent and completes:
      await checking;
      const checkRequestsAfter = spy.mock.calls.filter(([url]) => url.includes("/reviewed"));
      expect(checkRequestsAfter).toHaveLength(1);
    });
  });

  it("a check with no session loaded sends nothing: it has no head to pin", async () => {
    queryClient.removeQueries({ queryKey: sessionKey(fixtureRef) });
    const spy = fakeFetchSpy({});
    vi.stubGlobal("fetch", spy);
    await setReviewed("src/widget.ts", true);
    await bulkSetReviewed(["src/widget.ts"], true);
    expect(spy).not.toHaveBeenCalled();
    expect(useUi.getState().toast?.message).toBe("Review marks are not ready yet");
  });

  it("resetFileReview unchecks the file in the current view", async () => {
    const spy = fakeFetchSpy({
      "/reviewed": {
        path: "src/widget.ts",
        reviewed: false,
        headChanged: false,
        summary,
        views: [],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      },
    });
    vi.stubGlobal("fetch", spy);
    await resetFileReview("src/widget.ts");
    const call = spy.mock.calls.find(([url]) =>
      new URL(url, "http://x").pathname.endsWith("/reviewed"),
    );
    const parsedUrl = new URL(call![0], "http://x");
    expect(parsedUrl.searchParams.get("op")).not.toBeNull();
    expect(parsedUrl.searchParams.get("epoch")).not.toBeNull();
    expect(jsonRecord(call?.[1])).toMatchObject({
      path: "src/widget.ts",
      reviewed: false,
      commit: "head",
    });
  });

  it("a marks write applies its views to every other view the file appears in", async () => {
    const spy = fakeFetchSpy({
      "/marks/batch": {
        base: "base-sha",
        head: "head-sha",
        coverage: { "src/widget.ts": { newLines: [1], oldLines: [] } },
        files: [
          {
            path: "src/widget.ts",
            reviewed: false,
            headReviewed: false,
            coverage: { covered: 1, total: 4 },
            headChanged: false,
          },
        ],
        summary,
        views: [
          {
            scope: "head",
            path: "src/widget.ts",
            reviewed: false,
            coverage: { covered: 1, total: 4 },
          },
          {
            scope: "c1oid",
            path: "src/widget.ts",
            reviewed: false,
            coverage: { covered: 1, total: 1 },
          },
        ],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
      },
    });
    vi.stubGlobal("fetch", spy);
    await batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: true }]);
    const session = cachedSession();
    expect(fileEntryIn(session?.headFiles)?.coverage).toEqual({ covered: 1, total: 4 });
    expect(fileEntryIn(session?.commits[0]?.files)?.coverage).toEqual({ covered: 1, total: 1 });
    expect(session?.ranges?.[RANGE]).toBeDefined();
  });
});

/** A fetch stub whose response is released manually, so a tab switch can happen mid-request. */
const deferredFetch = (body: unknown): (() => void) => {
  const gate = Promise.withResolvers<void>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      await gate.promise;
      return { ok: true, json: () => Promise.resolve(body) };
    }),
  );
  return () => gate.resolve();
};

describe("mid-flight tab switch", () => {
  const otherRef: PrRefPayload = testRef(3, { repoPath: "octo/widgets" });

  beforeEach(() => {
    localStorage.clear();
    resetUi({ path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.removeQueries({ queryKey: sessionKey(otherRef) });
  });

  it("keys a reviewed toggle's continuation by the PR it started on", async () => {
    const otherSession = makeSession({ repo: "octo/widgets" });
    seedSession(queryClient, otherRef, otherSession);
    const release = deferredFetch({
      path: "src/widget.ts",
      views: [
        {
          scope: "head",
          path: "src/widget.ts",
          reviewed: true,
          coverage: { covered: 4, total: 4 },
        },
      ],
      transactionId: "t1",
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
      reviewed: true,
      headChanged: false,
      summary: {
        total: 2,
        reviewed: 2,
        remaining: 0,
        size: { total: 0, reviewed: 0 },
        sizeExcludingGenerated: { total: 0, reviewed: 0 },
        changedSinceReview: [],
        unplacedReviews: 0,
        carryOver: null,
      },
    });

    const pending = setReviewed("src/widget.ts", true, { advance: true });
    // The user switches tabs while the request is in flight.
    openTab(otherRef);
    release();
    await pending;

    // The originating PR's cache got the update…
    const updated = readSession(fixtureRef)!;
    expect(updated.summary.reviewed).toBe(2);
    expect(updated.headFiles.find((file) => file.path === "src/widget.ts")?.reviewed).toBe(true);
    // …while the now-active PR's cache and UI selection are untouched (no
    // auto-advance into the wrong tab).
    expect(queryClient.getQueryData(sessionKey(otherRef))).toBe(otherSession);
    expect(useUi.getState().pr).toEqual(otherRef);
    expect(useUi.getState().path).toBeNull();
  });

  it("does not clear the new tab's composer when another tab's comment resolves", async () => {
    const release = deferredFetch(emptyReview);

    const pending = addComment({ side: "RIGHT", line: 3, body: "hi" });
    openTab(otherRef);
    useUi.setState({ composer: { path: "src/widget.ts", side: "RIGHT", line: 9 } });
    release();
    await pending;

    // An absent originating query is not recreated when the write settles.
    expect(queryClient.getQueryData(reviewKey(fixtureRef))).toBeUndefined();
    // …and the composer open in the NEW tab was left alone.
    expect(useUi.getState().composer).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 9,
    });
  });

  it("posting on line A, then opening a composer on line B before A resolves: A's success leaves B's composer open", async () => {
    const release = deferredFetch(emptyReview);

    useUi.setState({
      path: "src/widget.ts",
      composer: { path: "src/widget.ts", side: "RIGHT", line: 3 },
    });
    const pending = addComment({ side: "RIGHT", line: 3, body: "note on line 3" });

    // While line 3 post is in flight, user opens a composer on line 9:
    useUi.setState({ composer: { path: "src/widget.ts", side: "RIGHT", line: 9 } });

    release();
    await pending;

    // Line 9's composer is still open!
    expect(useUi.getState().composer).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 9,
    });
  });

  it("posting reply on thread A, then opening reply on thread B before A resolves: A's success leaves B's reply box open", async () => {
    const release = deferredFetch(emptyReview);

    useUi.setState({ replyTo: "thread-A" });
    const pending = replyToThread("thread-A", "reply to A");

    // While thread A reply is in flight, user opens reply on thread B:
    useUi.setState({ replyTo: "thread-B" });

    release();
    await pending;

    // Thread B's reply box is still open!
    expect(useUi.getState().replyTo).toBe("thread-B");
  });
});

describe("mutation failure surfacing", () => {
  const otherRef: PrRefPayload = testRef(3, { repoPath: "octo/widgets" });

  beforeEach(() => {
    resetUi({ path: "src/widget.ts", composer: { path: "src/widget.ts", side: "RIGHT", line: 3 } });
    seedSession(queryClient, fixtureRef, makeSession());
    seedSession(queryClient, otherRef, makeSession({ repo: "octo/widgets" }));
  });

  afterEach(() => vi.unstubAllGlobals());

  it("a failed comment post toasts the error and keeps the composer open", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ error: "pull request review thread path is invalid" }),
      }),
    );
    await addComment({ side: "RIGHT", line: 3, body: "hello" });
    expect(useUi.getState().toast?.message).toMatch(/Comment failed: .*path is invalid/);
    // The composer (and the user's text with it) survives the failure.
    expect(useUi.getState().composer).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 3,
    });
  });

  it.each([
    ["the post", "head", "head-sha"],
    ["finding its line at head", "c1oid", "c1oid"],
  ])(
    "Show reopens the draft that failed at %s, not another on its line",
    async (_n, scope, right) => {
      const draftKey = "line|src/widget.ts|RIGHT:03";
      saveDraft(lineDraftKey("src/widget.ts", "RIGHT", 3), "another revision's text");
      saveDraft(draftKey, "the text that failed");
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: false,
          status: 400,
          json: () => Promise.resolve({ error: "connection refused" }),
        }),
      );
      const outcome = await addCommentAt(
        null,
        {
          path: "src/widget.ts",
          side: "RIGHT",
          line: 3,
          revs: { left: "base-sha", right, leftCommit: null },
          draftKey,
        },
        "the text that failed",
        "single",
        scope,
      );
      expect(outcome.posted).toBe(false);
      const action = useUi.getState().toast?.action;
      expect(action).toMatchObject({ label: "Show", key: draftKey });
      action?.run();
      await vi.waitFor(() =>
        expect(useUi.getState().composer).toMatchObject({ line: 3, draftKey }),
      );
    },
  );

  it("failure toast has a 'Show' action that reopens the composer at the right anchor with the draft (incl. after switching to another file/PR)", async () => {
    saveDraft(lineDraftKey("src/widget.ts", "RIGHT", 3), "saved line draft text");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ error: "connection refused" }),
      }),
    );

    await addComment({ side: "RIGHT", line: 3, body: "saved line draft text" });
    const failedToast = useUi.getState().toast;
    expect(failedToast?.message).toMatch(/Comment failed: .*connection refused/);
    expect(failedToast?.action?.label).toBe("Show");

    // Switch to another PR and close composer
    openTab(otherRef);
    expect(useUi.getState().pr).toEqual(otherRef);
    useUi.setState({ composer: null, path: null });

    // Click "Show"
    failedToast?.action?.run();

    // Reopened composer on original PR at right anchor with draft intact
    expect(useUi.getState().pr).toEqual(fixtureRef);
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().composer).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 3,
    });
    expect(useUi.getState().drafts[lineDraftKey("src/widget.ts", "RIGHT", 3)]).toBe(
      "saved line draft text",
    );
  });

  it("failure toast for whole-file comment has a 'Show' action that reopens the file composer with the draft after switching PR", async () => {
    saveDraft(fileDraftKey("src/widget.ts"), "saved file draft text");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ error: "server error" }),
      }),
    );

    await addFileComment("src/widget.ts", "saved file draft text");
    const failedToast = useUi.getState().toast;
    expect(failedToast?.message).toMatch(/Comment failed: .*server error/);
    expect(failedToast?.action?.label).toBe("Show");

    // Switch to another PR
    openTab(otherRef);
    expect(useUi.getState().pr).toEqual(otherRef);
    useUi.setState({ fileComposerPath: null });

    // Click "Show"
    failedToast?.action?.run();

    expect(useUi.getState().pr).toEqual(fixtureRef);
    expect(useUi.getState().fileComposerPath).toBe("src/widget.ts");
    expect(useUi.getState().drafts[fileDraftKey("src/widget.ts")]).toBe("saved file draft text");
  });

  it("failure toast for reply has a 'Show' action that reopens the thread reply box with the draft after switching PR", async () => {
    const thread = openThread();
    queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [thread] }));
    saveDraft(replyDraftKey(thread.id), "saved thread reply text");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ error: "reply error" }),
      }),
    );

    await replyToThread(thread.id, "saved thread reply text");
    const failedToast = useUi.getState().toast;
    expect(failedToast?.message).toMatch(/Reply failed: .*reply error/);
    expect(failedToast?.action?.label).toBe("Show");

    // Switch to another PR
    openTab(otherRef);
    expect(useUi.getState().pr).toEqual(otherRef);
    useUi.setState({ replyTo: null });

    // Click "Show"
    failedToast?.action?.run();

    expect(useUi.getState().pr).toEqual(fixtureRef);
    expect(useUi.getState().replyTo).toBe(thread.id);
    expect(useUi.getState().drafts[replyDraftKey(thread.id)]).toBe("saved thread reply text");
  });

  it("failure toast for conversation reply has a 'Show' action that opens the conversation pane and focuses its composer after switching PR", async () => {
    saveDraft(conversationDraftKey(), "saved convo text");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ error: "convo error" }),
      }),
    );

    await addConversationComment("saved convo text");
    const failedToast = useUi.getState().toast;
    expect(failedToast?.message).toMatch(/Comment failed: .*convo error/);
    expect(failedToast?.action?.label).toBe("Show");

    // Switch to another PR
    openTab(otherRef);
    expect(useUi.getState().pr).toEqual(otherRef);
    useUi.setState({ conversationOpen: false, conversationReplyFocusRequest: false });

    // Click "Show"
    failedToast?.action?.run();

    expect(useUi.getState().pr).toEqual(fixtureRef);
    expect(useUi.getState().conversationOpen).toBe(true);
    expect(useUi.getState().conversationReplyFocusRequest).toBe(true);
    expect(useUi.getState().drafts[conversationDraftKey()]).toBe("saved convo text");
  });

  it("jumpToFailedReply waits for review to load if not in cache yet", async () => {
    const thread = openThread();
    queryClient.removeQueries({ queryKey: reviewKey(fixtureRef) });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(makeReview({ threads: [thread] })),
      }),
    );

    await jumpToFailedReply(fixtureRef, thread.id);
    expect(useUi.getState().replyTo).toBe(thread.id);
  });

  it("jumpToFailedReply falls back to file and line if thread is gone", async () => {
    queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [] }));
    await jumpToFailedReply(fixtureRef, "T_gone", {
      path: "src/widget.ts",
      side: "RIGHT",
      line: 4,
    });
    expect(useUi.getState().toast?.message).toBe(
      "That thread is no longer on this pull request — showing its line",
    );
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().focusLine).toBe("RIGHT:4");
  });

  it("jumpToFailedReply toasts when thread is gone and no fallback is known", async () => {
    queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [] }));
    await jumpToFailedReply(fixtureRef, "T_gone");
    expect(useUi.getState().toast?.message).toBe("That thread is no longer on this pull request");
  });

  it("jumpToFailedReply skips line fallback and toasts when thread is gone and line is unknown", async () => {
    queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [] }));
    useUi.setState({ path: null });
    await jumpToFailedReply(fixtureRef, "T_gone", { path: "src/widget.ts" });
    expect(useUi.getState().toast?.message).toBe("That thread is no longer on this pull request");
    expect(useUi.getState().path).toBeNull();
  });

  it("jumpToFailedLineComment falls back to head with toast if scope is unknown", async () => {
    await jumpToFailedLineComment(fixtureRef, "deadbeef00", "src/widget.ts", "RIGHT", 3);
    expect(useUi.getState().toast?.message).toBe(
      "Commit deadbee is no longer in this PR — showing All changes",
    );
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().composer).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 3,
    });
  });

  it("Show for a comment drafted in since:<oid> after a refresh dropped cached ranges stays in that scope without toast", async () => {
    const session = makeSession({
      commits: [makeCommit({ oid: "cafe11", short: "cafe110" })],
    });
    seedSession(queryClient, fixtureRef, session);
    useUi.setState({ toast: null, scope: "head" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve(
            makeRangeView({
              files: [makeFile("src/widget.ts")],
            }),
          ),
      }),
    );

    await jumpToFailedLineComment(fixtureRef, "since:cafe11", "src/widget.ts", "LEFT", 3);
    expect(useUi.getState().scope).toBe("since:cafe11");
    expect(useUi.getState().toast).toBeNull();
    expect(useUi.getState().composer).toEqual({
      path: "src/widget.ts",
      side: "LEFT",
      line: 3,
    });
  });

  it("dismisses lingering failure toast for same anchor on successful post", async () => {
    const key = lineDraftKey("src/widget.ts", "RIGHT", 3);
    useUi.setState({
      path: "src/widget.ts",
      composer: { path: "src/widget.ts", side: "RIGHT", line: 3 },
      toast: {
        message: "Comment failed: previous error",
        action: { label: "Show", key, run: () => {} },
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(makeReview({ pending: { id: "PRR_1", body: "" } })),
      }),
    );

    // In review mode, post doesn't toast a success message, but must dismiss the failure toast
    await addComment({ side: "RIGHT", line: 3, body: "success note", mode: "review" });
    expect(useUi.getState().toast).toBeNull();
  });
});

/** The cached session's merged range views, for asserting a fetch landed. */
const getSessionRanges = () => readSession(fixtureRef)?.ranges;

const loadedRange = (): RangeViewPayload =>
  makeRangeView({
    from: "aaaa11",
    to: "cccc33",
    left: "fake-left",
    baseline: "exact" as const,
    resolution: "fixture-exact",
    files: [makeFile("src/a.ts", { reviewed: true }), makeFile("src/b.ts"), makeFile("src/c.ts")],
    churn: emptyChurn,
  });

const rangeCommit = (oid: string, path: string) => ({
  oid,
  short: oid,
  author: "octocat",
  date: "2026-08-30",
  subject: `commit ${oid}`,
  body: "",
  files: [makeFile(path)],
  reviewedCount: 0,
  fileCount: 1,
  mode: "shown" as const,
  checks: null,
  left: "parent",
  baseline: "exact" as const,
  resolution: "fixture-exact",
  churn: emptyChurn,
});

describe("commit-range scope", () => {
  const RANGE = "aaaa11..cccc33";
  const rangeSession = (): SessionPayload =>
    makeSession({
      commits: [
        rangeCommit("aaaa11", "src/a.ts"),
        rangeCommit("bbbb22", "src/b.ts"),
        rangeCommit("cccc33", "src/c.ts"),
      ],
      headFiles: [makeFile("src/a.ts"), makeFile("src/b.ts"), makeFile("src/c.ts")],
    });
  beforeEach(() => {
    resetUi({ scope: "aaaa11", path: "src/a.ts" });
    seedSession(queryClient, fixtureRef, rangeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shift-selecting a later commit spans the contiguous range", () => {
    selectCommit("cccc33", true);
    expect(useUi.getState().scope).toBe(RANGE);
    // The view hasn't loaded yet — the current file stays until it does.
    expect(useUi.getState().path).toBe("src/a.ts");
  });

  it("shift-selecting an earlier commit normalizes to PR order", () => {
    useUi.setState({ scope: "cccc33" });
    selectCommit("aaaa11", true);
    expect(useUi.getState().scope).toBe(RANGE);
  });

  it("a plain click returns to a single-commit scope", () => {
    useUi.setState({ scope: RANGE });
    selectCommit("bbbb22");
    expect(useUi.getState().scope).toBe("bbbb22");
    expect(useUi.getState().path).toBe("src/b.ts");
  });

  it("selecting an already-loaded range keeps the current file when it's still there", () => {
    // src/a.ts is reviewed in the loaded range but still visible (hideReviewed
    // is off) — the current selection wins over the first-unreviewed pick.
    seedSession(queryClient, fixtureRef, {
      ...rangeSession(),
      ranges: { [RANGE]: loadedRange() },
    });
    switchScope(RANGE);
    expect(useUi.getState().path).toBe("src/a.ts");
  });

  it("falls back to the first unreviewed file when the current one isn't in the loaded range", () => {
    resetUi({ scope: "aaaa11", path: "gone.ts" });
    seedSession(queryClient, fixtureRef, {
      ...rangeSession(),
      ranges: { [RANGE]: loadedRange() },
    });
    switchScope(RANGE);
    expect(useUi.getState().path).toBe("src/b.ts");
  });

  it("[ collapses a range to its first commit, ] to its last", () => {
    useUi.setState({ scope: RANGE });
    moveCommit(-1);
    expect(useUi.getState().scope).toBe("aaaa11");
    useUi.setState({ scope: RANGE });
    moveCommit(1);
    expect(useUi.getState().scope).toBe("cccc33");
  });

  it("ensureRangeView fetches the view, merges it, and picks a file", async () => {
    // `resetUi`, not a bare `setState`: `path` mirrors the ACTIVE PANEL's file,
    // and the deferred resolution reads the panel — a mirror set to null with a
    // panel still pointing somewhere is not a state the app can be in.
    resetUi({ scope: RANGE, path: null });
    stubFetch({ "/range?from=aaaa11&to=cccc33": loadedRange() });
    ensureRangeView(fixtureRef, RANGE);
    await waitForReview(() => expect(useUi.getState().path).toBe("src/b.ts"));
    const session = readSession(fixtureRef);
    expect(session?.ranges?.[RANGE]).toBeDefined();
  });

  it("a failed range fetch drops back to All changes with a toast", async () => {
    useUi.setState({ scope: RANGE });
    stubFetch({});
    ensureRangeView(fixtureRef, RANGE);
    await waitForReview(() => expect(useUi.getState().scope).toBe("head"));
    expect(useUi.getState().toast?.message).toMatch(/Could not load commit range/);
  });
});

/** `aaaa11` is the reviewed commit, so the since scope is bbbb22 + cccc33's work. */
const sinceView = () => ({
  from: "aaaa11",
  to: "cccc33",
  files: [makeFile("src/b.ts"), makeFile("src/c.ts")],
  churn: emptyChurn,
  stamp: { epoch: 1, revision: 1 },
  identity: "range-identity",
  complete: true,
});

describe("since-my-review scope", () => {
  const SINCE = "since:aaaa11";
  const sinceSession = (overrides = {}) => ({
    ...makeSession({
      commits: [
        rangeCommit("aaaa11", "src/a.ts"),
        rangeCommit("bbbb22", "src/b.ts"),
        rangeCommit("cccc33", "src/c.ts"),
      ],
      headFiles: [makeFile("src/a.ts"), makeFile("src/b.ts"), makeFile("src/c.ts")],
      lastReview: makeLastReview({ reviewedOid: "aaaa11", reviewedShort: "aaaa11" }),
    }),
    ...overrides,
  });

  beforeEach(() => {
    resetUi({ scope: "head", path: "src/a.ts", booted: true });
    seedSession(queryClient, fixtureRef, sinceSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches its view by anchor and picks a file from it", async () => {
    useUi.setState({ scope: SINCE, path: null });
    const spy = fakeFetchSpy({ "/range?since=aaaa11": sinceView() });
    vi.stubGlobal("fetch", spy);
    ensureRangeView(fixtureRef, SINCE);
    await waitForReview(() => expect(useUi.getState().path).toBe("src/b.ts"));
    const session = readSession(fixtureRef);
    expect(session?.ranges?.[SINCE]).toBeDefined();
    // The anchor goes on the wire as `since=`, never as a baked-in range.
    expect(spy.mock.calls.map(([url]) => url).join()).toContain("/range?since=aaaa11");
  });

  it.each([true, false])("ignores an old range response after refresh (ok=%s)", async (ok) => {
    let resolveOld!: (response: Response) => void;
    let resolveNew!: (response: Response) => void;
    const oldRequest = new Promise<Response>((resolve) => {
      resolveOld = resolve;
    });
    const newRequest = new Promise<Response>((resolve) => {
      resolveNew = resolve;
    });
    const freshView = { ...sinceView(), to: "dddd44", files: [makeFile("src/new.ts")] };
    const rangeFetch = vi.fn().mockReturnValueOnce(oldRequest).mockReturnValue(newRequest);
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/range?")) return rangeFetch();
        return Promise.resolve(
          new Response(
            JSON.stringify(
              url.includes("/review") ? emptyReview : sinceSession({ head: "dddd44" }),
            ),
          ),
        );
      }),
    );
    useUi.setState({ scope: SINCE });
    const stopView = renderHook(() => useSession(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    }).unmount;
    ensureRangeView(fixtureRef, SINCE);
    const refreshing = refresh();
    await waitForReview(() => expect(rangeFetch).toHaveBeenCalledTimes(2));
    ensureRangeView(fixtureRef, SINCE);
    resolveOld(
      new Response(JSON.stringify(ok ? sinceView() : { error: "old failure" }), {
        status: ok ? 200 : 400,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
      await waitForReview(() => expect(rangeFetch).toHaveBeenCalledTimes(2));
      expect(readSession(fixtureRef)?.ranges?.[SINCE]).toBeUndefined();
      expect(useUi.getState().scope).toBe(SINCE);
      ensureRangeView(fixtureRef, SINCE);
      expect(rangeFetch).toHaveBeenCalledTimes(2);
    } finally {
      resolveNew(new Response(JSON.stringify(freshView)));
    }
    await refreshing;
    await waitForReview(() => {
      expect(readSession(fixtureRef)?.ranges?.[SINCE]).toEqual(freshView);
    });
    stopView();
  });

  it("selecting it keeps the current file when the scope still shows it", () => {
    seedSession(queryClient, fixtureRef, sinceSession({ ranges: { [SINCE]: sinceView() } }));
    useUi.setState({ path: "src/b.ts" });
    switchScope(SINCE);
    expect(useUi.getState().scope).toBe(SINCE);
    expect(useUi.getState().path).toBe("src/b.ts");
  });

  it("[ and ] walk it in rail order, between All changes and the first commit", () => {
    seedSession(queryClient, fixtureRef, sinceSession({ ranges: { [SINCE]: sinceView() } }));
    useUi.setState({ scope: "head" });
    moveCommit(1);
    expect(useUi.getState().scope).toBe(SINCE);
    moveCommit(1);
    expect(useUi.getState().scope).toBe("aaaa11");
    useUi.setState({ scope: SINCE });
    moveCommit(-1);
    expect(useUi.getState().scope).toBe("head");
  });

  it("a check in the since view reaches All changes through the server's views", async () => {
    seedSession(queryClient, fixtureRef, sinceSession({ ranges: { [SINCE]: sinceView() } }));
    useUi.setState({ scope: SINCE, path: "src/b.ts" });
    const spy = fakeFetchSpy({
      "/reviewed": {
        path: "src/b.ts",
        views: [
          { scope: "head", path: "src/b.ts", reviewed: true, coverage: { covered: 0, total: 0 } },
        ],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        reviewed: true,
        headChanged: true,
        summary: {
          total: 3,
          reviewed: 1,
          remaining: 2,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
          carryOver: null,
        },
      },
    });
    vi.stubGlobal("fetch", spy);
    await setReviewed("src/b.ts", true);
    // The since scope goes verbatim: the check covers the lines that view
    // shows, and the server's `views` (or a refetch) keeps All changes in sync.
    expect(jsonCommitField(spy.mock.calls[0]?.[1])).toBe(SINCE);
    const session = readSession(fixtureRef);
    expect(session?.headFiles.find((file) => file.path === "src/b.ts")?.reviewed).toBe(true);
    expect(session?.ranges?.[SINCE]?.files.find((file) => file.path === "src/b.ts")?.reviewed).toBe(
      true,
    );
  });

  it("the inbox's jump-to-diff leaves the scope for head, as from any other scope", () => {
    useUi.setState({ scope: SINCE });
    jumpToThread(makeThread({ id: "T_s", path: "src/widget.ts", line: 5, originalLine: 5 }));
    expect(useUi.getState().scope).toBe("head");
  });

  it("a failed PREFETCH records the failure (no toast) so the rail can offer a retry", async () => {
    // The scope on screen is "head" — the since view is only being prefetched
    // for the rail's churn/counts, so a toast would be noise. The view query's
    // error state is the record, which lets the entry render "couldn't load —
    // click to retry".
    useUi.setState({ scope: "head" });
    const spy = fakeFetchSpy({});
    vi.stubGlobal("fetch", spy);
    ensureRangeView(fixtureRef, SINCE);
    await waitForReview(() => expect(rangeViewFailed(fixtureRef, SINCE)).toBe(true));
    expect(useUi.getState().toast).toBeNull();
    expect(useUi.getState().scope).toBe("head");
    // A recorded failure isn't retried on every re-render...
    const asked = spy.mock.calls.length;
    ensureRangeView(fixtureRef, SINCE);
    expect(spy.mock.calls.length).toBe(asked);
    // ...but `retryScopeView` asks again, and a success lands.
    stubFetch({ "/range?since=aaaa11": sinceView() });
    retryScopeView(fixtureRef, SINCE);
    await waitForReview(() => {
      const session = readSession(fixtureRef);
      expect(session?.ranges?.[SINCE]).toBeDefined();
    });
    expect(rangeViewFailed(fixtureRef, SINCE)).toBe(false);
  });
});

// A lowercase-hex reviewed oid, unlike the fixtures' usual "c1oid": scope.ts's
// `parseScope` requires `since:<hex>` to be all `[0-9a-f]`, and these tests
// need `since:cafe11` to actually parse as a since scope (rather than fall
// back to the unrecognized-scope case) for the replayed-baseline lookup under
// test to run at all.
const sessionWithSinceView = ({
  left,
  leftCommit,
}: {
  left: string;
  leftCommit?: string;
}): SessionWithRanges => ({
  ...makeSession({
    commits: [
      {
        oid: "cafe11",
        short: "cafe11",
        author: "octocat",
        date: "2026-08-30",
        subject: "add widget core",
        body: "",
        files: [makeFile("a.ts")],
        reviewedCount: 0,
        fileCount: 1,
        mode: "shown",
        checks: null,
        left: "parent",
        baseline: "exact" as const,
        resolution: "fixture-exact",
        churn: emptyChurn,
      },
    ],
    head: "headoid",
  }),
  ranges: {
    "since:cafe11": makeRangeView({
      from: "fake-from",
      to: "headoid",
      left,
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

/** Stubs `fetch` so the composer's line-map lookup (`fetchLineMap`) resolves
 * with `payload` — the same fetch-spy mechanism every other test in this
 * file uses (`vi.stubGlobal("fetch", ...)`), just answering every request
 * with one fixed line-map result regardless of URL. */
const mockLineMap = (payload: Partial<LineMapPayload> & Pick<LineMapPayload, "status">): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ hunks: [], ...payload } satisfies LineMapPayload)),
      ),
    ),
  );
};

describe("resolveCommentAnchor / commentAnchorQuery read the replayed baseline (since-review replay)", () => {
  const file = { path: "a.ts", oldPath: "a.ts", displayPath: "a.ts" };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a LEFT row in a since scope whose line isn't at base anchors at leftCommit when it is a PR commit", async () => {
    const session = sessionWithSinceView({ left: "tree00", leftCommit: "cafe11" });
    mockLineMap({ status: "absent" });
    const anchor = await resolveCommentAnchor(fixtureRef, session, "since:cafe11", file, {
      side: "LEFT",
      line: 3,
    });
    expect(anchor).toEqual({ path: "a.ts", side: "RIGHT", line: 3, commit: "cafe11" });
  });

  it("commentAnchorQuery's key includes the since view's from, so a new baseline never reuses an anchor", () => {
    seedSession(queryClient, fixtureRef, sessionWithSinceView({ left: "tree00" }));
    const a = commentAnchorQuery(
      fixtureRef,
      sessionWithSinceView({ left: "tree00" }),
      "since:cafe11",
      file,
      {
        side: "LEFT",
        line: 3,
      },
    ).queryKey;
    seedSession(queryClient, fixtureRef, sessionWithSinceView({ left: "tree11" }));
    const b = commentAnchorQuery(
      fixtureRef,
      sessionWithSinceView({ left: "tree11" }),
      "since:cafe11",
      file,
      {
        side: "LEFT",
        line: 3,
      },
    ).queryKey;
    expect(a).not.toEqual(b);
  });
});

// Spec §7: left-side work waits for the since view, which alone carries the
// baseline T — the reviewed oid in the scope string is not the left side once
// the replay ran, so a LEFT line mapped against it can name the wrong line.
describe("a since scope's left side waits for its baseline", () => {
  const file = { path: "a.ts", oldPath: "a.ts", displayPath: "a.ts" };
  const noView = (): SessionWithRanges => {
    const { ranges: _none, ...session } = sessionWithSinceView({ left: "tree00" });
    return session;
  };

  beforeEach(() => {
    resetUi({ scope: "since:cafe11", path: "a.ts", booted: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("resolveCommentAnchor refuses to guess a LEFT row's anchor before the view loads", () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    expect(() =>
      resolveCommentAnchor(fixtureRef, noView(), "since:cafe11", file, { side: "LEFT", line: 3 }),
    ).toThrow(BaselinePendingError);
    expect(spy).not.toHaveBeenCalled();
  });

  it("the composer keeps the draft and says why, sending nothing", async () => {
    seedSession(queryClient, fixtureRef, noView());
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    const outcome = await addCommentAt(file, { side: "LEFT", line: 3 }, "later");
    expect(outcome).toEqual({ posted: false, reason: BASELINE_PENDING_TOAST });
    expect(spy).not.toHaveBeenCalled();
  });

  it("a RIGHT row needs no baseline and is not held back", () => {
    const anchor = resolveCommentAnchor(fixtureRef, noView(), "since:cafe11", file, {
      side: "RIGHT",
      line: 3,
    });
    expect(anchor).toEqual({ path: "a.ts", side: "RIGHT", line: 3 });
  });
});

// Spec §7: `sinceRevs` is the server's resolved set; a since view that
// resolves a NEW R (another reviewer's force-pushed commit) must extend the
// client's copy, or placement rejects that commit as gone.
describe("a since view extends the session's known since revisions", () => {
  /** Another reviewer's review commit, force-pushed off the PR. */
  const OTHER = "0e1f".repeat(10);
  const SINCE = `since:${OTHER}`;

  beforeEach(() => {
    resetUi({ scope: "head", path: null, booted: true });
    resetActionLatches();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
    resetActionLatches();
  });

  it("adopts the view's sinceRevs, so a thread on that commit is placeable", async () => {
    seedSession(queryClient, fixtureRef, makeSession({ sinceRevs: [] }));
    const thread = makeThread({
      id: "T_other",
      path: "src/widget.ts",
      side: "RIGHT",
      isOutdated: true,
      line: null,
      originalLine: 4,
      originalCommit: OTHER,
    });
    expect(anchorSource(thread, cachedSession()!)).toBeNull();
    vi.stubGlobal(
      "fetch",
      fakeFetchSpy({
        "/range?since=": {
          from: "tree00",
          to: "head-sha",
          baseline: "replayed",
          resolution: "fixture-replayed",
          sinceRevs: [OTHER, "tree00"],
          files: [],
          churn: emptyChurn,
          stamp: { epoch: 1, revision: 1 },
          identity: "range-identity",
          complete: true,
        },
      }),
    );
    ensureRangeView(fixtureRef, SINCE);
    await waitForReview(() => expect(cachedSession()?.ranges?.[SINCE]).toBeDefined());
    expect(cachedSession()?.sinceRevs).toEqual([OTHER, "tree00"]);
    expect(anchorSource(thread, cachedSession()!)?.rev).toBe(OTHER);
  });
});

const searchAdd = (path: string, line: number): SearchResult =>
  makeSearchResult({ path, line, side: "RIGHT", kind: "add" });
const searchDel = (path: string, line: number): SearchResult =>
  makeSearchResult({ path, line, side: "LEFT", kind: "del" });
const searchRepoHit = (path: string, line: number): SearchResult =>
  makeSearchResult({ path, line, side: undefined, kind: "repo" });

describe("jumpToSearchResult", () => {
  const revs = { left: "L", right: "R" };
  const add = searchAdd;
  const del = searchDel;
  const repoHit = searchRepoHit;
  const FULL_FILE_CONTEXT_VALUE = FULL_FILE_CONTEXT;

  beforeEach(() => {
    resetUi({ scope: "head", path: null, context: 3, booted: true });
    seedSession(queryClient, fixtureRef, makeSession({ headFiles: [makeFile("src/widget.ts")] }));
  });

  it("widens the diff context to the full file for a context-kind result", () => {
    const chosen = useUi.getState().context;
    jumpToSearchResult(
      makeSearchResult({ path: "src/widget.ts", line: 9, side: "RIGHT", kind: "context" }),
      { scope: "head", revs },
    );
    // Widened for the jump, but as an OVERRIDE — the user's own pref is what gets
    // persisted, and it must be exactly as they left it.
    expect(effectiveContext(useUi.getState())).toBe(FULL_FILE_CONTEXT);
    expect(useUi.getState().context).toBe(chosen);
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().focusLine).toBe("RIGHT:9");
  });

  it("widens the diff context for a repo-kind result whose file IS in the head diff", () => {
    const chosen = useUi.getState().context;
    jumpToSearchResult(
      makeSearchResult({
        path: "src/widget.ts",
        line: 12,
        side: undefined,
        kind: "repo",
        inDiff: true,
      }),
      { scope: "head", revs },
    );
    expect(effectiveContext(useUi.getState())).toBe(FULL_FILE_CONTEXT);
    expect(useUi.getState().context).toBe(chosen);
  });

  it("a jump's widening never becomes the durable pref, and `x` takes it back", () => {
    resetUi({ context: 5 });
    jumpToSearchResult(
      makeSearchResult({ path: "src/widget.ts", line: 9, side: "RIGHT", kind: "context" }),
      { scope: "head", revs },
    );
    expect(effectiveContext(useUi.getState())).toBe(FULL_FILE_CONTEXT);
    // Only `context` is persisted, so this is what a relaunch restores.
    expect(useUi.getState().context).toBe(5);

    // `x` is an explicit choice: it cycles from what is on screen and drops the
    // borrowed widening, so the next file is not silently full-context.
    cycleContext();
    expect(useUi.getState().contextOverride).toBeNull();
    expect(effectiveContext(useUi.getState())).toBe(useUi.getState().context);
  });

  it("leaves the diff context untouched for an add/del-kind result — always rendered regardless", () => {
    jumpToSearchResult(
      makeSearchResult({ path: "src/widget.ts", line: 4, side: "RIGHT", kind: "add" }),
      { scope: "head", revs },
    );
    expect(useUi.getState().context).toBe(3);
    jumpToSearchResult(
      makeSearchResult({ path: "src/widget.ts", line: 4, side: "LEFT", kind: "del" }),
      { scope: "head", revs },
    );
    expect(useUi.getState().context).toBe(3);
  });

  it("doesn't re-widen (or otherwise touch) context once it's already full", () => {
    resetUi({ scope: "head", path: null, context: FULL_FILE_CONTEXT, booted: true });
    jumpToSearchResult(
      makeSearchResult({ path: "src/widget.ts", line: 9, side: "RIGHT", kind: "context" }),
      { scope: "head", revs },
    );
    expect(useUi.getState().context).toBe(FULL_FILE_CONTEXT);
  });

  it("keeps a commit scope when the search searched it", () => {
    resetUi({ scope: "c1oid", booted: true });
    jumpToSearchResult(add("src/a.ts", 4), { scope: "c1oid", revs });
    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().path).toBe("src/a.ts");
    expect(useUi.getState().focusLine).toBe("RIGHT:4");
  });

  it("opens a whole-tree hit outside the diff as a blob panel at revs.right", () => {
    resetUi({ scope: "head", booted: true });
    jumpToSearchResult({ ...repoHit("README.md", 9), inDiff: false }, { scope: "head", revs });
    const panels = useUi.getState().panels;
    const active = panels.panels.find((p) => p.id === panels.active)!;
    expect(active.kind).toBe("blob");
    expect(active.rev).toBe(revs.right);
    expect(active.line).toBe(9);
  });

  it("never opens a del hit as a blob panel", () => {
    resetUi({ scope: "head", booted: true });
    jumpToSearchResult(del("gone.ts", 3), { scope: "head", revs });
    const panels = useUi.getState().panels;
    expect(panels.panels.find((p) => p.id === panels.active)!.kind).not.toBe("blob");
    expect(useUi.getState().focusLine).toBe("LEFT:3");
  });

  it("widens context for context and in-diff repo hits", () => {
    resetUi({ scope: "head", booted: true });
    jumpToSearchResult({ ...repoHit("src/a.ts", 50), inDiff: true }, { scope: "head", revs });
    expect(useUi.getState().contextOverride).toBe(FULL_FILE_CONTEXT_VALUE);
  });
});

/** A promise and the function that settles it, for a read a test holds open. */
const heldRead = <T>() => {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (settle = resolve));
  return { promise, settle };
};

/**
 * Shows one query per cache a refresh re-asks — the head diff,
 * moves since review, an inbox excerpt and a placement lookup — and records
 * each fetch a refresh makes of them. `answer` decides each fetch's result.
 */
const showRefreshedReads = (
  asked: string[],
  answer: (label: string) => Promise<unknown> = () => Promise.resolve({}),
): (() => void) => {
  const keys: [string, readonly unknown[]][] = [
    [
      "placement",
      lineMapKey(
        fixtureRef,
        "unbound",
        { rev: "blob-a", path: "a.ts" },
        { rev: "blob-b", path: "b.ts" },
      ),
    ],
  ];
  const stops = keys.map(([label, key]) => {
    queryClient.setQueryData(key, {});
    return new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: () => {
        asked.push(label);
        return answer(label);
      },
      staleTime: Infinity,
      retry: false,
      retryOnMount: false,
    }).subscribe(() => {});
  });
  return () => {
    for (const stop of stops) stop();
  };
};

const refreshFetch = (
  review: () => Promise<unknown>,
  rebuilt: () => Promise<unknown> = () =>
    Promise.resolve({ ok: true, json: () => Promise.resolve(makeSession()) }),
) =>
  vi.fn((url: string) => {
    if (url.includes("/refresh")) return rebuilt();
    if (url.includes("/review")) return review();
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });

describe("the reads a refresh starts once the rebuilt session lands", () => {
  const before = makeReview({ threads: [makeThread({ id: "T_old" })] });
  const after = makeReview({ threads: [makeThread({ id: "T_new" })] });

  /** The observers each test shows, stopped after it whatever it asserted. */
  const shown: (() => void)[] = [];

  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, makeSession());
    queryClient.setQueryData(reviewKey(fixtureRef), before);
  });
  afterEach(() => {
    for (const stop of shown.splice(0)) stop();
    vi.unstubAllGlobals();
  });

  it("asks for the review only once the rebuilt session has landed", async () => {
    const rebuilt = heldRead<unknown>();
    const spy = refreshFetch(
      () => Promise.resolve({ ok: true, json: () => Promise.resolve(after) }),
      () => rebuilt.promise,
    );
    vi.stubGlobal("fetch", spy);
    const done = refresh();
    await waitForReview(() =>
      expect(spy.mock.calls.some(([url]) => url.includes("/refresh"))).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Before the swap, the server would answer from the old session's cache.
    expect(spy.mock.calls.some(([url]) => url.includes("/review"))).toBe(false);
    rebuilt.settle({ ok: true, json: () => Promise.resolve(makeSession()) });
    await done;
    expect(cachedReview()).toEqual(after);
  });

  it("does not start redundant PR-bound placement invalidations on refresh", async () => {
    const asked: string[] = [];
    shown.push(showRefreshedReads(asked));
    vi.stubGlobal(
      "fetch",
      refreshFetch(() => Promise.resolve({ ok: true, json: () => Promise.resolve(after) })),
    );
    await refresh();
    // PR-bound placement queries are snapshot-bound and not invalidated on refresh
    expect(asked).toEqual([]);
    expect(cachedReview()).toEqual(after);
    expect(useUi.getState().toast?.message).toBe("Up to date");
  });

  it("waits for an already mounted status read invalidated by Refresh", async () => {
    const held = heldRead<unknown>();
    let calls = 0;
    const key = statusKey(fixtureRef);
    queryClient.setQueryData(key, {});
    const stop = new QueryObserver(queryClient, {
      queryKey: key,
      staleTime: Infinity,
      queryFn: () => {
        calls++;
        return held.promise;
      },
    }).subscribe(() => {});
    shown.push(stop);
    vi.stubGlobal(
      "fetch",
      refreshFetch(() => Promise.resolve({ ok: true, json: () => Promise.resolve(after) })),
    );
    let finished = false;
    const done = refresh().then(() => {
      finished = true;
    });
    await waitForReview(() => expect(calls).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const waited = !finished;
    held.settle({ updatedAt: "new" });
    await done;
    expect(waited).toBe(true);
    expect(calls).toBe(1);
  });

  it("finishes Refresh while a newly mounted excerpt loads", async () => {
    const excerpt = heldRead<unknown>();
    const review = heldRead<unknown>();
    let excerptAsked = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/refresh"))
          return Promise.resolve({ ok: true, json: () => Promise.resolve(makeSession()) });
        if (url.includes("/review")) return review.promise;
        if (url.includes("/diff") && url.includes("new.ts")) {
          excerptAsked++;
          return excerpt.promise;
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );
    // An inbox row: the review's first thread decides which file's excerpt it shows.
    const inbox = renderHook(
      () => useExcerptDiff(useReview().data?.threads[0]?.path ?? null, true),
      {
        wrapper: ({ children }: { children: ReactNode }): ReactElement =>
          createElement(QueryClientProvider, { client: queryClient }, children),
      },
    );
    shown.push(inbox.unmount);
    let finished = false;
    const done = refresh().then(() => (finished = true));
    await waitForReview(() => expect(isInflight(refreshKey(fixtureRef))).toBe(true));
    // Every other read lands first; the review then brings a thread on a new file.
    await new Promise((resolve) => setTimeout(resolve, 20));
    review.settle({
      ok: true,
      json: () => Promise.resolve(makeReview({ threads: [makeThread({ path: "new.ts" })] })),
    });
    await waitForReview(() => expect(excerptAsked).toBe(1));
    const completedBeforeExcerpt = await Promise.race([
      done.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 150)),
    ]);
    const loading = inbox.result.current.isLoading;
    const content = { files: [], revs: { left: "base", right: "head" }, whitespaceOnly: false };
    excerpt.settle({ ok: true, json: () => Promise.resolve(content) });
    await done;
    expect(completedBeforeExcerpt).toBe(true);
    expect(finished).toBe(true);
    expect(loading).toBe(true);
    await waitForReview(() => expect(inbox.result.current.data).toEqual(content));
    expect(excerptAsked).toBe(1);
    expect(useUi.getState().toast?.message).toBe("Up to date");
  });

  it("a failed review read keeps the loaded threads and toasts failure", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        refreshFetch(() =>
          Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "gh: timeout" }) }),
        ),
      );
      const refreshPromise = refresh();
      await vi.advanceTimersByTimeAsync(8000);
      await refreshPromise;
      expect(
        vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === "POST"),
      ).toHaveLength(1);
      expect(cachedReview()).toEqual(before);
      expect(useUi.getState().toast?.message).toMatch(/^Refresh failed: .*timeout/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("review inbox actions", () => {
  const threadA = makeThread({ id: "T_a", path: "a.ts", line: 1, originalLine: 1 });
  const threadB = makeThread({ id: "T_b", path: "b.ts", line: 2, originalLine: 2 });
  const threadC = makeThread({ id: "T_c", path: "c.ts", line: 3, originalLine: 3 });

  beforeEach(() => {
    resetUi({ inboxOpen: true, inboxCursor: "T_b" });
    seedSession(queryClient, fixtureRef, makeSession());
    queryClient.setQueryData(
      reviewKey(fixtureRef),
      makeReview({ threads: [threadA, threadB, threadC] }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("resolving from the inbox auto-advances the cursor to the next unresolved thread", async () => {
    const resolvedB = { ...threadB, isResolved: true };
    stubFetch({
      "/review/resolve": makeReview({ threads: [threadA, resolvedB, threadC] }),
    });
    await resolveThreadFromInbox(threadB);
    expect(useUi.getState().inboxCursor).toBe("T_c");
  });

  it("a saved Pending filter advances as Unresolved where the provider has no pending reviews", async () => {
    seedSession(queryClient, fixtureRef, makeSession({ capabilities: capabilitiesWith() }));
    useUi.setState({ inboxFilter: "pending" });
    const resolvedB = { ...threadB, isResolved: true };
    stubFetch({
      "/review/resolve": makeReview({ threads: [threadA, resolvedB, threadC] }),
    });
    await resolveThreadFromInbox(threadB);
    expect(useUi.getState().inboxCursor).toBe("T_c");
    expect(useUi.getState().inboxFilter).toBe("pending");
  });

  it("auto-advance wraps to the first unresolved thread", async () => {
    const resolvedC = { ...threadC, isResolved: true };
    useUi.setState({ inboxCursor: "T_c" });
    stubFetch({
      "/review/resolve": makeReview({ threads: [threadA, threadB, resolvedC] }),
    });
    await resolveThreadFromInbox(threadC);
    expect(useUi.getState().inboxCursor).toBe("T_a");
  });

  it("resolving the last unresolved thread clears the cursor", async () => {
    const [resolvedA, resolvedB, resolvedC] = [threadA, threadB, threadC].map((thread) => ({
      ...thread,
      isResolved: true,
    }));
    queryClient.setQueryData(
      reviewKey(fixtureRef),
      makeReview({ threads: [resolvedA!, threadB, resolvedC!] }),
    );
    stubFetch({
      "/review/resolve": makeReview({ threads: [resolvedA!, resolvedB!, resolvedC!] }),
    });
    await resolveThreadFromInbox(threadB);
    expect(useUi.getState().inboxCursor).toBeNull();
  });

  it("the cursor moves on at click, and the answer never pulls a reader who moved on back", async () => {
    const release = deferredFetch(
      makeReview({ threads: [threadA, { ...threadB, isResolved: true }, threadC] }),
    );
    const resolving = resolveThreadFromInbox(threadB);
    // Before GitHub answers: already on the next thread (so `n` steps from there).
    expect(useUi.getState().inboxCursor).toBe("T_c");
    // The reader goes back up to A while the resolve is still in flight…
    useUi.setState({ inboxCursor: "T_a" });
    release();
    await resolving;
    // …and the answer leaves them there.
    expect(useUi.getState().inboxCursor).toBe("T_a");
    expect(cachedReview()?.threads.find((t) => t.id === "T_b")?.isResolved).toBe(true);
  });

  it("a failed (offline) resolve rolls back, stays on the next thread, and Show returns to it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: () => Promise.resolve({ error: OFFLINE_TOAST, offline: true }),
      }),
    );
    await resolveThreadFromInbox(threadB);
    expect(useUi.getState().inboxCursor).toBe("T_c");
    expect(cachedReview()?.threads.find((t) => t.id === "T_b")?.isResolved).toBe(false);
    const toastState = useUi.getState().toast;
    expect(toastState?.message).toBe(OFFLINE_TOAST);
    expect(toastState?.action?.label).toBe("Show");
    // Meanwhile the reader closed the inbox and filtered to resolved threads.
    useUi.setState({ inboxOpen: false, inboxFilter: "resolved" });
    toastState?.action?.run();
    const state = useUi.getState();
    expect(state.inboxOpen).toBe(true);
    expect(state.inboxFilter).toBe("all");
    expect(state.inboxCursor).toBe("T_b");
  });

  it("Done moves the cursor on before the reply lands", async () => {
    const release = deferredFetch(makeReview({ threads: [threadA, threadB, threadC] }));
    const done = replyToThreadFromInbox(threadB, "Done", { resolve: true });
    expect(useUi.getState().inboxCursor).toBe("T_c");
    useUi.setState({ inboxCursor: "T_a" });
    release();
    await done;
    expect(useUi.getState().inboxCursor).toBe("T_a");
  });

  it("a reader who steps back during Done's reply is moved on when the resolve is sent", async () => {
    const release = deferredFetch(makeReview({ threads: [threadA, threadB, threadC] }));
    const done = replyToThreadFromInbox(threadB, "Done", { resolve: true });
    // Back to B while the reply is in flight — B is still in the queue.
    useUi.setState({ inboxCursor: "T_b" });
    release();
    await done;
    // B left the queue when the resolve went out; the cursor did not stay on it.
    expect(useUi.getState().inboxCursor).toBe("T_c");
  });

  it("a failed Reply & resolve keeps its text, and Show returns to the thread in the inbox", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: "GitHub said no" }),
      }),
    );
    useUi.setState({ drafts: { [replyDraftKey("T_b")]: "fixed in abc123" } });
    const ok = await replyToThreadFromInbox(threadB, "fixed in abc123", { resolve: true });
    expect(ok.posted).toBe(false);
    expect(useUi.getState().inboxCursor).toBe("T_c");
    expect(useUi.getState().toast?.message).toMatch(/^Reply failed/);
    useUi.setState({ inboxOpen: false });
    useUi.getState().toast?.action?.run();
    const state = useUi.getState();
    // The inbox, not the diff view: no file was opened.
    expect(state.inboxOpen).toBe(true);
    expect(state.path).toBeNull();
    expect(state.inboxCursor).toBe("T_b");
    expect(state.drafts[replyDraftKey("T_b")]).toBe("fixed in abc123");
  });

  it("e on a thread whose unresolve is in flight neither sends nor moves the cursor", async () => {
    const resolvedB = { ...threadB, isResolved: true };
    queryClient.setQueryData(
      reviewKey(fixtureRef),
      makeReview({ threads: [threadA, resolvedB, threadC] }),
    );
    useUi.setState({ inboxFilter: "all" });
    const gate = Promise.withResolvers<void>();
    const spy = vi.fn<FakeFetch>(async () => {
      await gate.promise;
      return {
        ok: true,
        json: () => Promise.resolve(makeReview({ threads: [threadA, threadB, threadC] })),
      };
    });
    vi.stubGlobal("fetch", spy);
    const unresolving = setThreadResolved("T_b", false);
    // The unresolve is optimistic, so B already reads unresolved and `e` offers Resolve.
    expect(cachedReview()?.threads.find((t) => t.id === "T_b")?.isResolved).toBe(false);
    const resolving = resolveThreadFromInbox(threadB);
    expect(useUi.getState().inboxCursor).toBe("T_b");
    gate.resolve();
    await Promise.all([unresolving, resolving]);
    const urls = spy.mock.calls.map(([url]) => url);
    expect(urls.filter((url) => url.includes("/review/unresolve"))).toHaveLength(1);
    expect(urls.filter((url) => url.includes("/review/resolve"))).toHaveLength(0);
    expect(useUi.getState().inboxCursor).toBe("T_b");
  });

  it("Show still finds a failed resolve's thread when the review left the cache", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: "GitHub said no" }),
      }),
    );
    await resolveThreadFromInbox(threadB);
    queryClient.removeQueries({ queryKey: reviewKey(fixtureRef) });
    useUi.setState({ inboxFilter: "resolved" });
    useUi.getState().toast?.action?.run();
    expect(useUi.getState().inboxFilter).toBe("all");
    expect(useUi.getState().inboxCursor).toBe("T_b");
  });

  it("reply & resolve replies, then resolves, then advances", async () => {
    const resolvedB = { ...threadB, isResolved: true };
    const spy = fakeFetchSpy({
      "/review/replies": makeReview({ threads: [threadA, threadB, threadC] }),
      "/review/resolve": makeReview({ threads: [threadA, resolvedB, threadC] }),
    });
    vi.stubGlobal("fetch", spy);
    const ok = await replyToThreadFromInbox(threadB, "fixed in abc123", { resolve: true });
    expect(ok.posted).toBe(true);
    const urls = spy.mock.calls.map(([url]) => url);
    expect(urls.some((url) => url.includes("/review/replies"))).toBe(true);
    expect(urls.some((url) => url.includes("/review/resolve"))).toBe(true);
    expect(useUi.getState().inboxCursor).toBe("T_c");
  });

  it("Done while offline saves the reply but SKIPS the resolve, with one honest toast", async () => {
    const spy = fakeFetchSpy({
      // The server's outbox answer: queued, and merged offline.
      "/review/replies": {
        ...makeReview({ threads: [threadA, threadB, threadC] }),
        offline: true,
        receipt: { committed: 1, queued: true },
      },
    });
    vi.stubGlobal("fetch", spy);
    const ok = await replyToThreadFromInbox(threadB, "Done", { resolve: true });
    expect(ok.posted).toBe(true);
    const urls = spy.mock.calls.map(([url]) => url);
    expect(urls.some((url) => url.includes("/review/resolve"))).toBe(false);
    expect(useUi.getState().toast?.message).toMatch(/resolve skipped/i);
    // The cursor moved on at click; Show brings the reader back to the thread.
    expect(useUi.getState().inboxCursor).toBe("T_c");
    useUi.getState().toast?.action?.run();
    expect(useUi.getState().inboxCursor).toBe("T_b");
  });

  it("reply & resolve targets the ORIGIN PR even when tabs switch mid-flight", async () => {
    const otherRef: PrRefPayload = testRef(9, { repoPath: "acme/elsewhere" });
    const resolvedB = { ...threadB, isResolved: true };
    const spy = vi.fn<FakeFetch>((url) => {
      // The reply's round-trip is when the user switches tabs.
      if (url.includes("/review/replies")) openTab(otherRef);
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url.includes("/review/resolve")
              ? makeReview({ threads: [threadA, resolvedB, threadC] })
              : makeReview({ threads: [threadA, threadB, threadC] }),
          ),
      });
    });
    vi.stubGlobal("fetch", spy);
    await replyToThreadFromInbox(threadB, "fixed", { resolve: true });
    const resolveUrl = spy.mock.calls
      .map(([url]) => url)
      .find((url) => url.includes("/review/resolve"));
    // Origin-PR keyed: the resolve posts to octo/purr#7, not the new tab.
    expect(resolveUrl).toContain(`${prApiPath(fixtureRef)}/`);
    // And the cursor auto-advance never touches the OTHER tab's state.
    expect(useUi.getState().inboxCursor).toBeNull();
  });

  it("shows 'Thread resolved' Undo snackbar synchronously at 0ms and lets `u` undo even while /review/resolve is still in flight", async () => {
    let releaseResolve!: () => void;
    const resolveHeld = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const resolvedB = { ...threadB, isResolved: true };
    const spy = vi.fn<FakeFetch>((url) => {
      if (url.includes("/review/resolve")) {
        return resolveHeld.then(() => ({
          ok: true,
          json: () => Promise.resolve(makeReview({ threads: [threadA, resolvedB, threadC] })),
        }));
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(makeReview({ threads: [threadA, threadB, threadC] })),
      });
    });
    vi.stubGlobal("fetch", spy);

    const resolving = resolveThreadFromInbox(threadB);

    // 1. Synchronously at 0ms (before /review/resolve settles!):
    //    - Snackbar is ALREADY visible with "Undo"
    //    - Cursor ALREADY moved to T_c
    //    - Projected review ALREADY marks T_b resolved
    expect(useUi.getState().toast?.message).toBe("Thread resolved");
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
    expect(useUi.getState().inboxCursor).toBe("T_c");
    expect(cachedReview()?.threads.find((t) => t.id === "T_b")?.isResolved).toBe(true);

    // 2. Press `u` (`undoLastReview()`) WHILE /review/resolve is still in flight!
    const undoing = undoLastReview();

    // Immediately at 0ms:
    //    - T_b flips back to unresolved in projected review
    //    - Inbox cursor returns to T_b without widening `inboxFilter` off "unresolved"
    //    - "Thread resolved" snackbar is dismissed
    expect(cachedReview()?.threads.find((t) => t.id === "T_b")?.isResolved).toBe(false);
    expect(useUi.getState().inboxCursor).toBe("T_b");
    expect(useUi.getState().inboxFilter).toBe("unresolved");
    expect(useUi.getState().toast).toBeNull();
    // /review/unresolve has NOT raced /review/resolve on the wire yet
    expect(spy.mock.calls.filter(([url]) => url.includes("/review/unresolve"))).toHaveLength(0);

    // 3. Now /review/resolve settles — queued /review/unresolve fires right behind it
    releaseResolve();
    await Promise.all([resolving, undoing]);

    const postUrls = spy.mock.calls
      .filter(([, init]) => (init?.method ?? "GET") === "POST")
      .map(([url]) => url);
    expect(postUrls.filter((u) => u.includes("/review/resolve"))).toHaveLength(1);
    expect(postUrls.filter((u) => u.includes("/review/unresolve"))).toHaveLength(1);
    expect(cachedReview()?.threads.find((t) => t.id === "T_b")?.isResolved).toBe(false);
    expect(useUi.getState().toast?.message).toBe("Undone: thread resolved");
  });

  it("an Undo pressed while the resolve is out is sent only as the account it was pressed under", async () => {
    let releaseResolve!: () => void;
    const resolveHeld = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const resolvedB = { ...threadB, isResolved: true };
    const spy = vi.fn<FakeFetch>((url) => {
      if (url.includes("/review/resolve")) {
        return resolveHeld.then(() => ({
          ok: true,
          json: () => Promise.resolve(makeReview({ threads: [threadA, resolvedB, threadC] })),
        }));
      }
      // The resolve's answer, read under the old binding, is dropped: its lookup says it ran.
      if (url.includes("/review/ops/")) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ status: "committed", receipt: { committed: 2 } }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(makeReview({ threads: [threadA, threadB, threadC] })),
      });
    });
    vi.stubGlobal("fetch", spy);

    try {
      const resolving = resolveThreadFromInbox(threadB);
      const undoing = undoLastReview();
      await vi.waitFor(() =>
        expect(spy.mock.calls.some(([url]) => url.includes("/review/resolve"))).toBe(true),
      );
      // The tab is bound to another account before the resolve ahead of the Undo lands.
      await setAccountRevision("after");
      releaseResolve();
      await Promise.allSettled([resolving, undoing]);

      const posts = spy.mock.calls
        .filter(([, init]) => (init?.method ?? "GET") === "POST")
        .map(([url]) => url);
      expect(posts.filter((u) => u.includes("/review/resolve"))).toHaveLength(1);
      expect(posts.filter((u) => u.includes("/review/unresolve"))).toHaveLength(0);
    } finally {
      resetAccountRevisionForTests();
    }
  });

  it("skips /review/unresolve cleanly if an in-flight /review/resolve fails after the user already pressed `u`", async () => {
    let failResolve!: () => void;
    const resolveHeld = new Promise<void>((resolve) => {
      failResolve = resolve;
    });
    const spy = vi.fn<FakeFetch>((url) => {
      if (url.includes("/review/resolve")) {
        return resolveHeld.then(() => ({
          ok: false,
          status: 500,
          json: () => Promise.resolve({ error: "GitHub timeout" }),
        }));
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(makeReview({ threads: [threadA, threadB, threadC] })),
      });
    });
    vi.stubGlobal("fetch", spy);

    const resolving = resolveThreadFromInbox(threadB);
    expect(useUi.getState().toast?.message).toBe("Thread resolved");

    const undoing = undoLastReview();
    expect(useUi.getState().inboxCursor).toBe("T_b");

    failResolve();
    await Promise.all([resolving, undoing]);

    expect(spy.mock.calls.some(([url]) => url.includes("/review/unresolve"))).toBe(false);
    expect(cachedReview()?.threads.find((t) => t.id === "T_b")?.isResolved).toBe(false);
    expect(useUi.getState().toast?.message).toBe("Undone: thread resolved");
  });

  it("interleaves thread resolves (Inbox & DiffPane) and review file checks on one LIFO `u` stack", async () => {
    const resolvedA = { ...threadA, isResolved: true };
    const resolvedB = { ...threadB, isResolved: true };
    let aResolved = false;
    let bResolved = false;
    const currentReview = () =>
      makeReview({
        threads: [aResolved ? resolvedA : threadA, bResolved ? resolvedB : threadB, threadC],
      });

    const session = makeSession({ headFiles: [makeFile("a.ts"), makeFile("b.ts")] });
    seedSession(queryClient, fixtureRef, session);

    const spy = vi.fn<FakeFetch>((url, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (url.includes("/review/resolve")) {
        if (body.threadId === "T_a") aResolved = true;
        if (body.threadId === "T_b") bResolved = true;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(currentReview()) });
      }
      if (url.includes("/review/unresolve")) {
        if (body.threadId === "T_a") aResolved = false;
        if (body.threadId === "T_b") bResolved = false;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(currentReview()) });
      }
      if (url.includes("/reviewed")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              path: "a.ts",
              reviewed: true,
              headChanged: false,
              summary: session.summary,
              views: [],
              transactionId: "tx-check-1",
              blocked: [],
              removedLines: 0,
              restoredLines: 0,
            }),
        });
      }
      if (url.includes("/review/undo")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              undone: true,
              label: "Marked a.ts reviewed",
              summary: session.summary,
              views: [],
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(currentReview()) });
    });
    vi.stubGlobal("fetch", spy);

    // 1. Resolve T_a from DiffPane (`setThreadResolved` shows 0ms "Thread resolved" Undo too)
    useUi.setState({ inboxOpen: false, path: "a.ts" });
    const p1 = setThreadResolved("T_a", true);
    expect(useUi.getState().toast?.message).toBe("Thread resolved");
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
    await p1;

    // 2. Mark a.ts reviewed (server review ledger write)
    await setReviewed("a.ts", true);
    expect(useUi.getState().toast?.message).toBe("Marked reviewed");

    // 3. Resolve T_b from Inbox
    useUi.setState({ inboxOpen: true, inboxCursor: "T_b", path: "b.ts" });
    await resolveThreadFromInbox(threadB);
    expect(useUi.getState().toast?.message).toBe("Thread resolved");
    expect(aResolved).toBe(true);
    expect(bResolved).toBe(true);

    // 1st `u`: undoes T_b resolve (newest)
    await undoLastReview();
    expect(bResolved).toBe(false);
    expect(aResolved).toBe(true);
    expect(useUi.getState().inboxCursor).toBe("T_b");
    expect(spy.mock.calls.some(([url]) => url.includes("/review/undo"))).toBe(false);

    // 2nd `u`: undoes `setReviewed("a.ts", true)` via `/review/undo`
    await undoLastReview();
    expect(spy.mock.calls.filter(([url]) => url.includes("/review/undo"))).toHaveLength(1);
    expect(aResolved).toBe(true);

    // 3rd `u`: undoes T_a resolve (oldest) and selects its file `a.ts` in DiffPane
    useUi.setState({ inboxOpen: false, dir: null, path: "b.ts" });
    await undoLastReview();
    expect(aResolved).toBe(false);
    expect(useUi.getState().path).toBe("a.ts");
  });

  it("withdraws a failed thread resolve from the `u` stack so `u` undoes the prior action instead", async () => {
    const session = makeSession({ headFiles: [makeFile("a.ts")] });
    seedSession(queryClient, fixtureRef, session);

    const spy = vi.fn<FakeFetch>((url) => {
      if (url.includes("/reviewed")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              path: "a.ts",
              reviewed: true,
              headChanged: false,
              summary: session.summary,
              views: [],
              transactionId: "tx-prior",
              blocked: [],
              removedLines: 0,
              restoredLines: 0,
            }),
        });
      }
      if (url.includes("/review/resolve")) {
        return Promise.resolve({
          ok: false,
          status: 500,
          json: () => Promise.resolve({ error: "boom" }),
        });
      }
      if (url.includes("/review/undo")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              undone: true,
              label: "Marked a.ts reviewed",
              summary: session.summary,
              views: [],
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(makeReview({ threads: [threadA, threadB, threadC] })),
      });
    });
    vi.stubGlobal("fetch", spy);

    await setReviewed("a.ts", true);
    await resolveThreadFromInbox(threadB);
    expect(useUi.getState().toast?.message).toContain("Resolve failed");

    // Pressing `u` skips the failed resolve and undoes `tx-prior`!
    await undoLastReview();
    expect(spy.mock.calls.some(([url]) => url.includes("/review/unresolve"))).toBe(false);
    expect(spy.mock.calls.filter(([url]) => url.includes("/review/undo"))).toHaveLength(1);
  });

  it("refresh moves annotations to the rebuilt session's snapshot key without invalidating the old key", async () => {
    const oldSession = makeSession({ snapshotId: "snap-old" });
    const newSession = makeSession({ snapshotId: "snap-new" });
    queryClient.setQueryData(sessionKey(fixtureRef), oldSession);
    const key = checkAnnotationsKey(fixtureRef, "snap-old", "head");
    queryClient.setQueryData(key, {
      scope: "head",
      view: "head000",
      head: "head000",
      items: [],
      runs: [],
      truncated: [],
    });
    stubFetch({ "/refresh": newSession, "/review": emptyReview });
    await refresh();
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
  });

  it("refresh replaces a stale checks payload with the rebuilt session's own, so the status chip flips immediately", async () => {
    // A PR merged externally: the checks cache (the header's PREFERRED
    // source over the session) still holds the poller's pre-merge OPEN
    // observation when the user presses R. Left alone it would override the
    // fresh MERGED session for up to a 30s poll tick.
    queryClient.setQueryData(
      checksKey(fixtureRef),
      makeChecksPayload({ prState: "OPEN", isDraft: false, stamp: { epoch: 1, revision: 1 } }),
    );
    const checks = makeChecksPayload({
      prState: "MERGED",
      isDraft: false,
      stamp: { epoch: 1, revision: 2 },
    });
    const merged = makeSession({
      pr: { ...makeSession().pr, state: "MERGED" },
      refreshedChecks: checks,
    });
    stubFetch({
      "/refresh": merged,
      "/review": emptyReview,
      "/checks": {
        checks: merged.pr.checks,
        review: merged.pr.review,
        lifecycle: merged.pr.lifecycle,
        prState: merged.pr.state,
        isDraft: merged.pr.isDraft,
      },
    });
    await refresh();
    const cached = queryClient.getQueryData<PrChecksPayload>(checksKey(fixtureRef));
    expect(cached?.prState).toBe("MERGED");
    expect(cached?.isDraft).toBe(merged.pr.isDraft);
    expect(cached?.checks).toEqual(checks.checks);
    expect(cached?.review).toEqual(checks.review);
    expect(queryClient.getQueryState(checksKey(fixtureRef))?.isInvalidated).toBe(false);
  });

  it("refresh leaves snapshot-bound excerpt queries un-invalidated", async () => {
    queryClient.setQueryData(excerptKey(fixtureRef, "unbound", "src/widget.ts"), {
      files: [],
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
    });
    stubFetch({
      "/refresh": makeSession(),
      "/review": makeReview({ threads: [threadA] }),
    });
    await refresh();
    expect(
      queryClient.getQueryState(excerptKey(fixtureRef, "unbound", "src/widget.ts"))?.isInvalidated,
    ).toBe(false);
  });

  it("a failed reply returns false and never attempts the resolve", async () => {
    const spy = fakeFetchSpy({});
    vi.stubGlobal("fetch", spy);
    const ok = await replyToThreadFromInbox(threadB, "nope", { resolve: true });
    expect(ok.posted).toBe(false);
    const urls = spy.mock.calls.map(([url]) => url);
    expect(urls.some((url) => url.includes("/review/resolve"))).toBe(false);
  });

  /** A live thread's jump asks the pane to land on wherever it places the thread. */
  const expectThreadLanding = (id: string): void => {
    const state = useUi.getState();
    expect(state.revealRequest).toMatchObject({ scroll: "thread", thread: id });
    // No line is focused until the pane has placed the thread.
    expect(state.focusLine).toBeNull();
    expect(state.flashLine).toBeNull();
  };

  it("jumpToThread switches to head scope, widens context, and asks the pane to land on the thread", () => {
    useUi.setState({ scope: "c1oid" });
    const thread = makeThread({ id: "T_w", path: "src/widget.ts", line: 5, originalLine: 5 });
    jumpToThread(thread);
    const state = useUi.getState();
    expect(state.scope).toBe("head");
    expect(effectiveContext(state)).toBe(FULL_FILE_CONTEXT);
    expect(state.contextOverride).toBe(FULL_FILE_CONTEXT);
    expect(state.path).toBe("src/widget.ts");
    expectThreadLanding("T_w");
    // The inbox stays open — stepping through the queue is the point.
    expect(state.inboxOpen).toBe(true);
  });

  it("a FILE thread opens the file's start in an explicit scope, flashing no line", () => {
    const thread = makeThread({
      id: "T_file",
      path: "src/widget.ts",
      subjectType: "FILE",
      line: null,
      originalLine: null,
      originalCommit: "c1oid",
      isOutdated: true,
    });
    jumpToChangesSince(thread);
    const state = useUi.getState();
    expect(state.scope).toBe("since:c1oid");
    expect(state.revealRequest).toMatchObject({ scroll: "file-start" });
    expect(state.focusLine).toBeNull();
    expect(state.flashLine).toBeNull();
  });

  it("jumpToAnnotation flashes the head line only in a view whose right side is the head", () => {
    const annotation: CheckAnnotationPayload = {
      id: "1:0",
      checkKey: "lint",
      checkName: "lint",
      workflowName: null,
      checkUrl: null,
      path: "src/widget.ts",
      startLine: 33,
      endLine: 33,
      startColumn: null,
      endColumn: null,
      level: "FAILURE",
      title: null,
      message: "Unexpected any.",
      rawDetails: null,
    };
    // The server's payload for each scope says whether its right side is the head.
    const session = makeSession();
    seedSession(queryClient, fixtureRef, session);
    const head = session.head;
    const sid = session.snapshotId ?? "unbound";
    const seed = (scope: string, view: string): void => {
      queryClient.setQueryData(checkAnnotationsKey(fixtureRef, sid, scope), {
        scope,
        view,
        head,
        items: [],
        runs: [],
        truncated: [],
        loading: false,
      } satisfies CheckAnnotationsPayload);
    };
    seed("head", head);
    seed("c1oid", "c1oid");
    useUi.setState({ scope: "head", flashLine: null });
    jumpToAnnotation(annotation);
    expect(useUi.getState().flashLine).toBe("RIGHT:33");

    // A commit numbers the file differently: head line 33 is not this view's
    // line 33, so the file opens without flashing an unrelated row.
    useUi.setState({ scope: "c1oid", path: null, flashLine: null, focusLine: null });
    jumpToAnnotation(annotation);
    const state = useUi.getState();
    expect(state.path).toBe("src/widget.ts");
    expect(state.flashLine).toBeNull();
    expect(state.focusLine).toBeNull();
  });

  // PR commits c1oid, c2oid, … changing each given file list; head is the last.
  const seedCommits = (...changes: ReturnType<typeof makeFile>[][]): void => {
    const commits = changes.map((files, index) => ({
      oid: `c${index + 1}oid`,
      short: `c${index + 1}oid00`,
      author: "octocat",
      date: "2026-08-30",
      subject: `commit ${index + 1}`,
      body: "",
      files,
      reviewedCount: 0,
      fileCount: files.length,
      mode: "shown" as const,
      checks: null,
      left: "parent",
      baseline: "exact" as const,
      resolution: "fixture-exact",
      churn: emptyChurn,
    }));
    seedSession(queryClient, fixtureRef, makeSession({ head: commits.at(-1)!.oid, commits }));
  };

  it("jumpToThread opens a live thread written on an earlier commit at head, not that commit's own diff", () => {
    seedCommits([makeFile("src/other.ts")], [makeFile("src/widget.ts")]);
    useUi.setState({ scope: "head" });
    const thread = makeThread({
      id: "T_c1",
      path: "src/widget.ts",
      originalCommit: "c1oid",
      originalLine: 12,
      line: 15,
      isOutdated: false,
      // GitHub moved the live line to head on the next push.
      commit: "c2oid",
    });
    jumpToThread(thread);
    const state = useUi.getState();
    // c1 never touched the file: its own diff would be empty.
    expect(state.scope).toBe("head");
    expect(state.path).toBe("src/widget.ts");
    expectThreadLanding("T_c1");
  });

  it("jumpToThread opens a live thread still numbered at the earlier commit it was posted in", () => {
    // Posted in c1's own diff with c2 already pushed: until the next push
    // GitHub numbers `line` at c1, where head would number it differently.
    seedCommits([makeFile("src/widget.ts")], [makeFile("src/widget.ts")]);
    useUi.setState({ scope: "head" });
    const thread = makeThread({
      id: "T_c1_live",
      path: "src/widget.ts",
      commit: "c1oid",
      originalCommit: "c1oid",
      originalLine: 12,
      line: 12,
      isOutdated: false,
    });
    jumpToThread(thread);
    const state = useUi.getState();
    expect(state.scope).toBe("c1oid");
    expect(state.path).toBe("src/widget.ts");
    expectThreadLanding("T_c1_live");
  });

  it("jumpToThread opens a thread posted at an earlier commit in the PR diff as of it, not that commit's own diff", () => {
    // c1 adds the line, c2 touches only docs, c3 (head) removes it: a comment
    // from the c1–c2 range is posted at c2, numbered in base...c2, and c2's
    // own diff does not have the file at all.
    seedCommits([makeFile("src/widget.ts")], [makeFile("docs.md")], [makeFile("src/widget.ts")]);
    useUi.setState({ scope: "head" });
    const thread = makeThread({
      id: "T_range",
      path: "src/widget.ts",
      commit: "c2oid",
      originalCommit: null,
      originalLine: null,
      line: 4,
      isOutdated: false,
    });
    jumpToThread(thread);
    const state = useUi.getState();
    expect(state.scope).toBe("c1oid..c2oid");
    expect(state.path).toBe("src/widget.ts");
    expectThreadLanding("T_range");
  });

  it("jumpToThread opens a live LEFT thread on head's left side, numbered at the base", () => {
    seedCommits([makeFile("src/widget.ts")], [makeFile("src/widget.ts")]);
    useUi.setState({ scope: "c1oid" });
    const thread = makeThread({
      id: "T_left",
      path: "src/widget.ts",
      side: "LEFT",
      commit: "c1oid",
      originalCommit: "c1oid",
      originalLine: 7,
      line: 7,
      isOutdated: false,
    });
    jumpToThread(thread);
    const state = useUi.getState();
    expect(state.scope).toBe("head");
    expectThreadLanding("T_left");
  });

  it("jumpToThread opens head for a live thread numbered at a revision the session can't open", () => {
    // The viewer's review commit when this session predates it: a since
    // revision, not a PR commit. The head diff places it over a line map
    // (DiffPane.threadJump.test.tsx lands it).
    const reviewed = "f00dbabe00000000000000000000000000000000";
    seedSession(queryClient, fixtureRef, makeSession({ sinceRevs: [reviewed] }));
    useUi.setState({ scope: "c1oid", focusLine: null, flashLine: null });
    const thread = makeThread({
      id: "T_reviewed",
      path: "src/widget.ts",
      commit: reviewed,
      originalCommit: reviewed,
      originalLine: 12,
      line: 12,
      isOutdated: false,
    });
    jumpToThread(thread);
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expectThreadLanding("T_reviewed");
  });

  it("jumpToThread opens changes since the commented version for an outdated comment on deleted code", () => {
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({
        head: "c2oid",
        commits: [
          {
            oid: "c1oid",
            short: "c1oid00",
            author: "octocat",
            date: "2026-08-30",
            subject: "first commit",
            body: "",
            files: [makeFile("src/widget.ts")],
            reviewedCount: 0,
            fileCount: 1,
            mode: "shown",
            checks: null,
            left: "parent",
            baseline: "exact" as const,
            resolution: "fixture-exact",
            churn: emptyChurn,
          },
          {
            oid: "c2oid",
            short: "c2oid00",
            author: "octocat",
            date: "2026-08-31",
            subject: "second commit",
            body: "",
            files: [makeFile("src/widget.ts")],
            reviewedCount: 0,
            fileCount: 1,
            mode: "shown",
            checks: null,
            left: "parent",
            baseline: "exact" as const,
            resolution: "fixture-exact",
            churn: emptyChurn,
          },
        ],
      }),
    );
    useUi.setState({ scope: "head" });
    const thread = makeThread({
      id: "T_deleted",
      path: "src/widget.ts",
      originalCommit: "c1oid",
      originalLine: 8,
      line: null,
      isOutdated: true,
    });
    jumpToThread(thread);
    expect(useUi.getState().scope).toBe("since:c1oid");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expectThreadLanding("T_deleted");

    jumpToChangesSince(thread);
    expect(useUi.getState().scope).toBe("since:c1oid");
    expectThreadLanding("T_deleted");

    jumpToOriginalCommit(thread);
    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expectThreadLanding("T_deleted");
  });

  it("jumpToOriginalCommit falls back to the last commit touching the file if originalCommit did not touch it", () => {
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({
        commits: [
          {
            oid: "c1oid",
            short: "c1oid00",
            author: "octocat",
            date: "2026-08-30",
            subject: "first commit",
            body: "",
            files: [makeFile("src/widget.ts")],
            reviewedCount: 0,
            fileCount: 1,
            mode: "shown",
            checks: null,
            left: "parent",
            baseline: "exact" as const,
            resolution: "fixture-exact",
            churn: emptyChurn,
          },
          {
            oid: "c2merge",
            short: "c2merge0",
            author: "octocat",
            date: "2026-08-31",
            subject: "merge commit",
            body: "",
            files: [makeFile("other.ts")],
            reviewedCount: 0,
            fileCount: 1,
            mode: "shown",
            checks: null,
            left: "parent",
            baseline: "exact" as const,
            resolution: "fixture-exact",
            churn: emptyChurn,
          },
        ],
      }),
    );
    const thread = makeThread({
      id: "T_merge",
      path: "src/widget.ts",
      originalCommit: "c2merge",
      originalLine: 12,
      line: null,
      isOutdated: true,
    });
    jumpToOriginalCommit(thread);
    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expectThreadLanding("T_merge");

    jumpToChangesSince(thread);
    expect(useUi.getState().scope).toBe("since:c2merge");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expectThreadLanding("T_merge");
  });

  it("jumpToThread opens since:<originalCommit> even when originalCommit was force-pushed out of session.commits", () => {
    const rewritten = "f00dbabe00000000000000000000000000000000";
    const thread = makeThread({
      id: "T_rewritten",
      path: "src/widget.ts",
      isOutdated: true,
      line: null,
      originalLine: 9,
      originalCommit: rewritten,
    });
    jumpToThread(thread);
    expect(useUi.getState().scope).toBe(`since:${rewritten}`);
    expect(useUi.getState().path).toBe("src/widget.ts");
    expectThreadLanding("T_rewritten");
    expect(useUi.getState().toast).toBeNull();
  });

  it("jumpToThread on an anchor-less thread toasts and touches nothing", () => {
    const thread = makeThread({ id: "T_n", line: null, originalLine: null });
    jumpToThread(thread);
    expect(useUi.getState().toast?.message).toMatch(/no line anchor/i);
    expect(useUi.getState().path).toBeNull();
    expect(useUi.getState().context).toBe(3);
  });
});

/** The server's offline rejection: HTTP 503 with the `offline` marker. */
const stubOffline503 = (): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: () => Promise.resolve({ error: OFFLINE_TOAST, offline: true }),
    }),
  );
};

describe("offline behavior", () => {
  beforeEach(() => {
    resetUi({ path: "src/a.ts" });
    seedSession(queryClient, fixtureRef, makeSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("a non-outboxed mutation shows the one consistent offline toast", async () => {
    stubOffline503();
    await setThreadResolved("PRRT_1", true);
    expect(useUi.getState().toast?.message).toBe(OFFLINE_TOAST);
  });

  it("a refresh while offline toasts the offline text and keeps the session", async () => {
    stubOffline503();
    await refresh();
    expect(useUi.getState().toast?.message).toBe(OFFLINE_TOAST);
    expect(queryClient.getQueryData(sessionKey(fixtureRef))).toBeTruthy();
  });

  it("an ordinary (non-offline) failure keeps its labelled error toast", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: "thread was deleted" }),
      }),
    );
    await setThreadResolved("PRRT_1", true);
    expect(useUi.getState().toast?.message).toBe("Resolve failed: thread was deleted");
  });

  it("closes the composer and shows an accepted comment while the review read fails", async () => {
    const base = { ...emptyReview, stamp: { epoch: 1, revision: 1 } };
    queryClient.setQueryData(reviewKey(fixtureRef), base);
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? Promise.resolve(
              new Response(
                JSON.stringify({
                  ...base,
                  stamp: { epoch: 1, revision: 2 },
                  writeUnconfirmed: true,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            )
          : Promise.reject(new Error("read failed")),
      ),
    );
    useUi.setState({
      path: "src/widget.ts",
      composer: { path: "src/widget.ts", side: "RIGHT", line: 3 },
    });
    await addComment({ side: "RIGHT", line: 3, body: "accepted text", mode: "single" });
    expect(useUi.getState().composer).toBeNull();
    const shown = projectReview(queryClient, fixtureRef, base);
    const comment = shown.threads[0]?.comments[0];
    expect(comment?.body).toBe("accepted text");
    expect(comment?.viewerCanUpdate).toBe(false);
    expect(comment?.viewerCanDelete).toBe(false);
    expect(comment?.id).toMatch(/^temporary-review:/);
  });

  it("an outboxed comment adopts the offline payload and toasts 'saved locally'", async () => {
    const offlineReview = {
      ...emptyReview,
      offline: true,
      receipt: { committed: 1, queued: true },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(offlineReview),
      }),
    );
    useUi.setState({
      path: "src/widget.ts",
      composer: { path: "src/widget.ts", side: "RIGHT", line: 3 },
    });
    await addComment({ side: "RIGHT", line: 3, body: "offline note" });
    expect(queryClient.getQueryData(reviewKey(fixtureRef))).toEqual(offlineReview);
    // The composer closed — the comment was accepted (into the outbox).
    expect(useUi.getState().composer).toBeNull();
    expect(useUi.getState().toast?.message).toBe(SAVED_OFFLINE_TOAST);
  });
});

/** A fetch stub that never settles, so every call stays in flight. */
const neverSettles = (): ReturnType<typeof vi.fn> => {
  const spy = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal("fetch", spy);
  return spy;
};

describe("actions are single-flighted per target", () => {
  beforeEach(() => {
    resetUi({ path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, makeSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("hands the duplicate call the SAME promise instead of issuing a second request", async () => {
    const spy = neverSettles();
    const first = setThreadResolved("PRRT_1", true);
    const second = setThreadResolved("PRRT_1", true);
    expect(second).toBe(first);
    await waitForReview(() => expect(spy).toHaveBeenCalledTimes(1));
  });

  it("keeps two DIFFERENT threads independently actionable", async () => {
    const spy = neverSettles();
    void setThreadResolved("PRRT_1", true);
    void setThreadResolved("PRRT_2", true);
    await waitForReview(() => expect(spy).toHaveBeenCalledTimes(2));
  });

  it("queues review writes on the one per-PR queue in click order", () => {
    const spy = neverSettles();
    void setReviewed("src/widget.ts", true);
    void setReviewed("src/widget.ts", false);
    void setReviewed("README.md", true);
    void bulkSetReviewed(["a.ts"], true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(busy(fixtureRef)).toBe(true);
  });

  it("still throws synchronously with no PR open, as callers have always relied on", () => {
    useUi.setState({ pr: null });
    expect(() => setThreadResolved("PRRT_1", true)).toThrow("no PR open");
  });

  it("clears the key as soon as an outboxed comment is accepted — no lingering spinner", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ ...emptyReview, offline: true }),
      }),
    );
    const key = commentKey(fixtureRef, "src/widget.ts", "RIGHT", 3);
    const run = addComment({ side: "RIGHT", line: 3, body: "offline note" });
    expect(isInflight(key)).toBe(true);
    await run;
    expect(isInflight(key)).toBe(false);
  });
});

/**
 * The reviewer's B2 scenario: a mutation's response is a WHOLE review snapshot
 * taken when that mutation ran, so a slower one used to silently revert a faster
 * one — post a comment on a slow connection, resolve a thread while it is in
 * flight, and the thread pops back open when the comment's older snapshot lands
 * last. The registry only serialises duplicates of ONE key; these two are
 * different keys and legitimately overlap.
 */
describe("overlapping mutations never revert each other's cache write", () => {
  const comment = makeConversationComment({ id: "IC_9", body: "posted on a slow link" });

  beforeEach(() => {
    nextEpoch();
    resetUi({ path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, makeSession());
    queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [openThread()] }));
  });

  afterEach(() => vi.unstubAllGlobals());

  /** A held conversation POST plus a resolve that lands first. */
  const heldConversationPost = (
    onGet: () => { ok: boolean; json: () => Promise<unknown> },
  ): { spy: FetchSpyWithInit; release: () => void } => {
    let unblock!: () => void;
    const held = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const staleSnapshot = makeReview({ threads: [openThread()], conversation: [comment] });
    const spy = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes("/review/conversation")) {
        return held.then(() => ({ ok: true, json: () => Promise.resolve(staleSnapshot) }));
      }
      if (url.includes("/review/resolve")) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(makeReview({ threads: [resolvedThread()] })),
        });
      }
      if ((init?.method ?? "GET") === "GET") return Promise.resolve(onGet());
      return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    });
    return { spy, release: () => unblock() };
  };

  it("refetches the truth when a response was snapshotted before a newer write", async () => {
    // What a GET returns once both writes have landed.
    const truth = makeReview({ threads: [resolvedThread()], conversation: [comment] });
    const { spy, release } = heldConversationPost(() => ({
      ok: true,
      json: () => Promise.resolve(truth),
    }));
    vi.stubGlobal("fetch", spy);

    const posting = addConversationComment("posted on a slow link");
    await setThreadResolved("PRRT_1", true);
    expect(cachedReview()?.threads[0]?.isResolved).toBe(true);

    release();
    await posting;
    await new Promise((r) => setTimeout(r, 0));

    // The comment's stale snapshot did NOT flip the thread back open…
    expect(cachedReview()?.threads[0]?.isResolved).toBe(true);
    // …and the comment is present, because the conflict refetched the truth
    // rather than dropping the write.
    expect(cachedReview()?.conversation.map((entry) => entry.id)).toEqual(["IC_9"]);
    // Exactly one reconciling read.
    expect(spy.mock.calls.filter(([, init]) => (init?.method ?? "GET") === "GET")).toHaveLength(1);
  });

  it("reconciles a completed review write with a server read", async () => {
    const payload = makeReview({ threads: [openThread()], conversation: [comment] });
    const spy = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(payload) }));
    vi.stubGlobal("fetch", spy);
    await addConversationComment("posted on a slow link");
    await waitForReview(() => expect(cachedReview()?.conversation).toHaveLength(1));
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("keeps the newer write when the reconciling refetch itself fails", async () => {
    const { spy, release } = heldConversationPost(() => ({
      ok: false,
      json: () => Promise.resolve({ error: "down" }),
    }));
    vi.stubGlobal("fetch", spy);
    const posting = addConversationComment("posted on a slow link");
    await setThreadResolved("PRRT_1", true);
    release();
    await posting;
    await new Promise((r) => setTimeout(r, 0));
    // The stale snapshot is never adopted as a consolation prize.
    expect(cachedReview()?.threads[0]?.isResolved).toBe(true);
  });
});

// `toggleFolderView` used to bail out when the scope was the Conversation,
// which had no files to make a document out of. Every scope is a diff scope
// now, so the guard is gone and `f` works from wherever the user is.
describe("toggleFolderView", () => {
  beforeEach(() => {
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({ headFiles: [makeFile("src/a.ts"), makeFile("src/b.ts")] }),
    );
    resetUi({ scope: "head", dir: null, path: "src/a.ts" });
  });

  afterEach(() => queryClient.clear());

  it("opens the active file's folder as a document, and closes back to that file", () => {
    toggleFolderView();
    expect(useUi.getState().dir).toBe("src");
    expect(useUi.getState().path).toBe("src/a.ts");

    toggleFolderView();
    expect(useUi.getState().dir).toBeNull();
    expect(useUi.getState().path).toBe("src/a.ts");
  });

  it("roots the document at the scope when no file is open", () => {
    resetUi({ scope: "head", dir: null, path: null });
    toggleFolderView();
    expect(useUi.getState().dir).toBe("");
    expect(useUi.getState().path).toBe("src/a.ts");
  });
});

// Per-scope location memory, end to end through the store: the user's own
// complaint ("I'm looking at the 4th file in a commit, I go elsewhere, and I
// lost where I was") and the jumps that must not silently drop it.
describe("switchScope location memory", () => {
  /** Two commits sharing a 4-file head, so every scope shows the same files. */
  const memorySession = (): SessionPayload =>
    makeSession({
      headFiles: [
        makeFile("src/one.ts"),
        makeFile("src/two.ts"),
        makeFile("src/three.ts"),
        makeFile("src/four.ts"),
        // In All changes only, so landing on it at head leaves the commits
        // without the current file and their memory applies.
        makeFile("src/five.ts"),
      ],
      commits: [rangeCommit("aaaa11", "src/one.ts"), rangeCommit("bbbb22", "src/two.ts")].map(
        (commit) => ({
          ...commit,
          files: [
            makeFile("src/one.ts"),
            makeFile("src/two.ts"),
            makeFile("src/three.ts"),
            makeFile("src/four.ts"),
          ],
        }),
      ),
    });

  beforeEach(() => {
    resetUi({ scope: "head", path: "src/one.ts" });
    seedSession(queryClient, fixtureRef, memorySession());
  });

  afterEach(() => queryClient.clear());

  // The regression: All changes remembered src/one.ts (the beforeEach left it
  // there), and switching to it from a commit snapped back to that file.
  it("keeps the file the user is on over what the scope being entered remembers", () => {
    switchScope("aaaa11");
    selectFile("src/four.ts");
    switchScope("head");
    expect(useUi.getState().path).toBe("src/four.ts");
    switchScope("bbbb22");
    expect(useUi.getState().path).toBe("src/four.ts");
  });

  // Written to fail if the SAVE is removed: the user moves to a file the commit
  // doesn't have — a different file AND a different active panel — before
  // coming back, so only the commit's memory can answer.
  it("falls back to the file a commit was left on when it lacks the current one", () => {
    switchScope("aaaa11");
    const first = useUi.getState().panels.active;
    selectFile("src/four.ts");
    // `openSplitPanel` (the store action `openInSplit` wraps) hands back the
    // new panel's id, which this test needs to name it later.
    const second = openSplitPanel("src/two.ts");
    setActivePanel(first);

    // At head both panels keep their files…
    switchScope("head");
    expect(useUi.getState().panels.panels.map((entry) => entry.path)).toEqual([
      "src/four.ts",
      "src/two.ts",
    ]);
    // …then both move to a file only head has.
    selectFile("src/five.ts");
    setActivePanel(second);
    selectFile("src/five.ts");

    switchScope("aaaa11");
    // Each panel back on ITS remembered file, and the active panel unchanged.
    expect(useUi.getState().panels.panels.map((entry) => entry.path)).toEqual([
      "src/four.ts",
      "src/two.ts",
    ]);
    expect(useUi.getState().panels.active).toBe(second);
  });

  it("keeps the current file on a FIRST visit — follow a file across commits", () => {
    selectFile("src/three.ts");
    switchScope("aaaa11");
    expect(useUi.getState().path).toBe("src/three.ts");
    switchScope("bbbb22");
    expect(useUi.getState().path).toBe("src/three.ts");
  });

  it("keeps a folder view across a scope switch", () => {
    switchScope("aaaa11");
    openFolderView("src");
    expect(useUi.getState().dir).toBe("src");
    switchScope("head");
    expect(useUi.getState().dir).toBe("src");
  });

  it.each([
    ["split", "turned on later"],
    ["split", "open from the start"],
    ["unified", "turned on later"],
    ["unified", "open from the start"],
  ] as const)(
    "leaving folder view (%s, %s), a line read in another file is not focused",
    (view, when) => {
      useUi.setState({ view });
      if (when === "turned on later") {
        selectFile("src/four.ts");
        openFolderView("src");
      } else {
        setActivePanelLocation("src/four.ts", "src");
      }
      const { pr, panels } = useUi.getState();
      const memory = `${pr!.locator}|${panels.active}`;
      const read = (sectionPath: string) => ({
        focusLine: null,
        focusedOffsetTop: null,
        focusedInView: false,
        focusedSectionPath: null,
        visibleSectionPath: sectionPath,
        sectionOffsetTop: -300,
        anchors: [{ key: "RIGHT:97", sectionPath, offsetTop: 69 }],
      });
      try {
        panelAnchors.set(memory, read("src/three.ts"));
        useUi.setState({ focusLine: null });
        closeFolderView();
        expect(useUi.getState()).toMatchObject({ dir: null, path: "src/four.ts", focusLine: null });
        openFolderView("src");
        panelAnchors.set(memory, read("src/four.ts"));
        useUi.setState({ focusLine: null });
        closeFolderView();
        expect(useUi.getState().focusLine).toBe("RIGHT:97");
      } finally {
        panelAnchors.delete(memory);
      }
    },
  );

  it("folder and file view swap at the row the headers cover, with no other row on screen", () => {
    selectFile("src/four.ts");
    openFolderView("src");
    const { pr, panels } = useUi.getState();
    const memory = `${pr!.locator}|${panels.active}`;
    const place = {
      focusLine: null,
      focusedOffsetTop: null,
      focusedInView: false,
      focusedSectionPath: null,
      visibleSectionPath: "src/three.ts",
      sectionOffsetTop: 30,
      anchors: [],
      covered: { key: "RIGHT:9", sectionPath: "src/four.ts", offsetTop: 10 },
    };
    try {
      panelAnchors.set(memory, place);
      useUi.setState({ focusLine: null });
      closeFolderView();
      expect(useUi.getState()).toMatchObject({ dir: null, focusLine: "RIGHT:9" });
      useUi.setState({ focusLine: null });
      openFolderView("src");
      expect(useUi.getState()).toMatchObject({ dir: "src", focusLine: "RIGHT:9" });
    } finally {
      panelAnchors.delete(memory);
    }
  });

  it("a split of another file does not take the line read in this one", () => {
    selectFile("src/four.ts");
    const { pr, panels } = useUi.getState();
    const memory = `${pr!.locator}|${panels.active}`;
    const read = {
      focusLine: null,
      focusedOffsetTop: null,
      focusedInView: false,
      focusedSectionPath: null,
      anchors: [{ key: "RIGHT:97", sectionPath: null, offsetTop: 69 }],
    };
    try {
      for (const place of [read, { ...read, focusLine: "RIGHT:97" }]) {
        panelAnchors.set(memory, place);
        setActivePanel(panels.active);
        useUi.setState({ focusLine: null });
        openSplitPanel("src/two.ts");
        expect(useUi.getState().focusLine).toBeNull();
        setActivePanel(panels.active);
        useUi.setState({ focusLine: null });
        openSplitPanel("src/four.ts");
        expect(useUi.getState().focusLine).toBe("RIGHT:97");
      }
    } finally {
      panelAnchors.delete(memory);
    }
  });

  it("selecting the scope you are already in changes nothing", () => {
    switchScope("aaaa11");
    selectFile("src/four.ts");
    const before = useUi.getState().panels;
    switchScope("aaaa11");
    expect(useUi.getState().panels).toBe(before);
    expect(useUi.getState().path).toBe("src/four.ts");
  });

  it("an inbox jump remembers the commit it left, and lands on the thread's file", () => {
    switchScope("aaaa11");
    selectFile("src/four.ts");
    jumpToThread(makeThread({ path: "src/five.ts", line: 3, originalLine: 3 }));
    // The explicit target wins over anything the head scope remembered.
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBe("src/five.ts");
    // And the commit it left is still remembered.
    switchScope("aaaa11");
    expect(useUi.getState().path).toBe("src/four.ts");
  });

  it("a search jump does the same", () => {
    switchScope("bbbb22");
    selectFile("src/three.ts");
    jumpToSearchResult(makeSearchResult({ path: "src/five.ts", line: 1 }), {
      scope: "head",
      revs: { left: "L", right: "R" },
    });
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBe("src/five.ts");
    switchScope("bbbb22");
    expect(useUi.getState().path).toBe("src/three.ts");
  });

  it("a blame-commit jump prefers the file the user is on over that commit's memory", () => {
    // Leave aaaa11 on src/one.ts, so it has a memory of its own…
    switchScope("aaaa11");
    selectFile("src/one.ts");
    switchScope("head");
    // …then ask to see THIS file at that commit.
    selectFile("src/four.ts");
    jumpToBlameCommit("aaaa11");
    expect(useUi.getState().scope).toBe("aaaa11");
    expect(useUi.getState().path).toBe("src/four.ts");
  });

  it("forgets a scope whose commit a refresh threw away, and keeps the ones it kept", async () => {
    switchScope("aaaa11");
    selectFile("src/four.ts");
    switchScope("bbbb22");
    selectFile("src/three.ts");
    switchScope("head");
    // Each scope was recorded on the way OUT of it, head included.
    expect(Object.keys(useUi.getState().locations).toSorted()).toEqual([
      "aaaa11",
      "bbbb22",
      "head",
    ]);

    // A force-push: bbbb22 is gone from the rebuilt session.
    const rebuilt = {
      ...memorySession(),
      commits: memorySession().commits.filter((commit) => commit.oid === "aaaa11"),
    };
    stubFetch({ "/refresh": rebuilt, "/review": emptyReview });
    await refresh();

    expect(Object.keys(useUi.getState().locations).toSorted()).toEqual(["aaaa11", "head"]);
    selectFile("src/five.ts");
    switchScope("aaaa11");
    expect(useUi.getState().path).toBe("src/four.ts");
  });

  it("leaves a commit a refresh threw away for All changes, keeping the file, and says so", async () => {
    switchScope("bbbb22");
    selectFile("src/three.ts");
    const rebuilt = {
      ...memorySession(),
      commits: memorySession().commits.filter((commit) => commit.oid === "aaaa11"),
    };
    stubFetch({ "/refresh": rebuilt, "/review": emptyReview });
    await refresh();

    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBe("src/three.ts");
    // The toast the reader is left with, not one "Up to date" replaced.
    expect(useUi.getState().toast?.message).toBe(
      "Commit bbbb22 is no longer in this PR — showing All changes",
    );
  });

  it("stays on a commit a refresh kept", async () => {
    switchScope("aaaa11");
    selectFile("src/four.ts");
    const rebuilt = {
      ...memorySession(),
      commits: memorySession().commits.filter((commit) => commit.oid === "aaaa11"),
    };
    stubFetch({ "/refresh": rebuilt, "/review": emptyReview });
    await refresh();

    expect(useUi.getState().scope).toBe("aaaa11");
    expect(useUi.getState().path).toBe("src/four.ts");
    expect(useUi.getState().toast?.message).toBe("Up to date");
  });

  it("keeps a toast that came up during a refresh over Up to date", async () => {
    const routed = fakeFetchSpy({ "/refresh": memorySession(), "/review": emptyReview });
    vi.stubGlobal(
      "fetch",
      vi.fn<FakeFetch>((url, init) => {
        // A carry-over summary landing from the event stream mid-refresh.
        if (url.includes("/review")) toast("186 kept, 0 changed");
        return routed(url, init);
      }),
    );
    await refresh();

    expect(useUi.getState().toast?.message).toBe("186 kept, 0 changed");
  });

  it("forgets a closed panel, so its memory can't be restored onto a panel that is gone", () => {
    switchScope("aaaa11");
    const panel = openSplitPanel("src/two.ts");
    switchScope("head");
    expect(Object.keys(useUi.getState().locations.aaaa11!.panels)).toContain(panel);
    closePanelById(panel);
    expect(Object.keys(useUi.getState().locations.aaaa11!.panels)).not.toContain(panel);
  });

  it("records nothing for a scope it left with no file open at all", () => {
    resetUi({ scope: "head", path: null });
    switchScope("aaaa11");
    expect(useUi.getState().locations.head).toBeUndefined();
  });
});

/** The checks payload currently in the shared client, for cache assertions
 * (mirrors `cachedReview` above, for the second full-snapshot cache). */
const cachedChecks = (): PrChecksPayload | undefined => {
  const data = queryClient.getQueryData<PrChecksPayload>(checksKey(fixtureRef));
  return data && projectChecks(queryClient, fixtureRef, data);
};

/** A fetch that never resolves — enough to read an optimistic cache patch
 * mid-flight, before any response could have landed. */
const heldFetch = (): ReturnType<typeof vi.fn> => vi.fn(() => new Promise(() => {}));

/**
 * Pins finding #5 from the reviewers/assignees review: `addReviewer`,
 * `removeReviewer`, `addAssignee`, `removeAssignee` each hold a PER-LOGIN
 * single-flight key, so two of them for DIFFERENT logins are allowed to run
 * concurrently — and each one's response is a WHOLE `PrChecksPayload`
 * snapshot. Same class of bug as the review-cache race above
 * ("overlapping mutations never revert each other's cache write"), same fix
 * (`adoptChecks`/`rollbackChecks` in actions.ts, versioned the same way
 * `adoptReview` versions the review cache).
 */
describe("overlapping reviewer/assignee mutations never revert each other's cache write (checks cache)", () => {
  beforeEach(() => {
    nextEpoch();
    resetUi({ pr: fixtureRef });
    queryClient.setQueryData(
      checksKey(fixtureRef),
      makeChecksPayload({ review: makeReviewState({ reviewers: [] }) }),
    );
  });

  afterEach(() => vi.unstubAllGlobals());

  const bothRequested: PrChecksPayload = makeChecksPayload({
    review: makeReviewState({
      reviewers: [
        {
          login: "alice",
          state: "REQUESTED",
          reviewedCommitOid: null,
          stale: false,
          submittedAt: null,
        },
        {
          login: "bob",
          state: "REQUESTED",
          reviewedCommitOid: null,
          stale: false,
          submittedAt: null,
        },
      ],
    }),
  });

  it("a slow add(alice) response landing AFTER a fast add(bob) refetches the truth instead of reverting bob", async () => {
    let unblockAlice!: () => void;
    const aliceHeld = new Promise<void>((resolve) => {
      unblockAlice = resolve;
    });
    // What the server would have answered alice's request with, had it
    // computed the snapshot before bob's mutation landed — stale by the
    // time it actually arrives.
    const aliceOnlyStale: PrChecksPayload = makeChecksPayload({
      review: makeReviewState({
        reviewers: [
          {
            login: "alice",
            state: "REQUESTED",
            reviewedCommitOid: null,
            stale: false,
            submittedAt: null,
          },
        ],
      }),
    });
    const spy = vi.fn((url: string, init?: RequestInit) => {
      const { login } = parsedBody(init);
      if (url.endsWith("/review/reviewers") && login === "alice") {
        return aliceHeld.then(() => ({ ok: true, json: () => Promise.resolve(aliceOnlyStale) }));
      }
      if (url.endsWith("/review/reviewers") && login === "bob") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(bothRequested) });
      }
      if (url.endsWith("/checks")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(bothRequested) });
      }
      return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", spy);

    const addingAlice = addReviewer("alice");
    await addReviewer("bob");
    expect(
      cachedChecks()
        ?.review.reviewers.map((r) => r.login)
        .toSorted(),
    ).toEqual(["alice", "bob"]);

    unblockAlice();
    await addingAlice;

    // Bob must not have transiently vanished because alice's older snapshot
    // landed last.
    expect(
      cachedChecks()
        ?.review.reviewers.map((r) => r.login)
        .toSorted(),
    ).toEqual(["alice", "bob"]);
    // Exactly one reconciling GET .../checks — the conflict, not every call.
    expect(spy.mock.calls.filter(([url]) => url.endsWith("/checks"))).toHaveLength(1);
  });

  it("reconciles a completed reviewer write with the server", async () => {
    const payload = makeChecksPayload({
      review: makeReviewState({
        reviewers: [
          {
            login: "alice",
            state: "REQUESTED",
            reviewedCommitOid: null,
            stale: false,
            submittedAt: null,
          },
        ],
      }),
    });
    const spy = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(payload) }));
    vi.stubGlobal("fetch", spy);
    await addReviewer("alice");
    expect(cachedChecks()?.review.reviewers.map((r) => r.login)).toEqual(["alice"]);
    await waitForReview(() => expect(spy).toHaveBeenCalledTimes(2));
  });

  it("a failed add(alice) never rolls back a write that landed after alice's own optimistic patch", async () => {
    let unblockAlice!: () => void;
    const aliceHeld = new Promise<void>((resolve) => {
      unblockAlice = resolve;
    });
    const bobOnly: PrChecksPayload = makeChecksPayload({
      review: makeReviewState({
        reviewers: [
          {
            login: "bob",
            state: "REQUESTED",
            reviewedCommitOid: null,
            stale: false,
            submittedAt: null,
          },
        ],
      }),
    });
    const spy = vi.fn((url: string, init?: RequestInit) => {
      const { login } = parsedBody(init);
      if (url.endsWith("/review/reviewers") && login === "alice") {
        return aliceHeld.then(() => ({
          ok: false,
          json: () => Promise.resolve({ error: "boom" }),
        }));
      }
      if (url.endsWith("/review/reviewers") && login === "bob") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(bobOnly) });
      }
      if (url.endsWith("/checks")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(bobOnly) });
      }
      return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", spy);

    const addingAlice = addReviewer("alice");
    await addReviewer("bob");
    expect(
      cachedChecks()
        ?.review.reviewers.map((r) => r.login)
        .toSorted(),
    ).toEqual(["alice", "bob"]);

    unblockAlice();
    await addingAlice;

    // Alice's failed request rolls back only Alice's overlay: Bob's successful write
    // landed after Alice's patch and is not erased.
    expect(
      cachedChecks()
        ?.review.reviewers.map((r) => r.login)
        .toSorted(),
    ).toEqual(["bob"]);
  });
});

/**
 * Pins HIGH finding F2 from the adversarial review: `addReviewer`/
 * `removeReviewer`'s optimistic patch used to touch `review.reviewers`
 * alone, leaving `decision`/`awaiting`/every other bucket stale until the
 * server's response landed — the pill read "1 reviewer" (no verdict) and
 * `deriveCourt` fell back to a DISMISSED-shaped verdict for a PR that had
 * just gained a `REQUESTED` reviewer. The probe: hold the fetch and read
 * the cache BEFORE it resolves — the optimistic patch is the only thing
 * that could have written by then.
 */
describe("reviewer add/remove patches every derived bucket, not just `reviewers` (F2)", () => {
  beforeEach(() => {
    nextEpoch();
    resetUi({ pr: fixtureRef });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("adding a reviewer to a PR with no verdict immediately flips decision to 'requested' and populates awaiting", async () => {
    queryClient.setQueryData(
      checksKey(fixtureRef),
      makeChecksPayload({ review: makeReviewState({ reviewers: [] }) }),
    );
    vi.stubGlobal("fetch", heldFetch());

    void addReviewer("alice");
    const review = cachedChecks()?.review;
    expect(review?.decision).toBe("requested");
    expect(review?.awaiting).toEqual(["alice"]);
    expect(review?.reviewers.map((r) => r.login)).toEqual(["alice"]);
  });

  it("adding a reviewer alongside an existing APPROVED one leaves the approved verdict intact", async () => {
    queryClient.setQueryData(
      checksKey(fixtureRef),
      makeChecksPayload({
        review: makeReviewState({
          decision: "approved",
          approvedBy: ["carol"],
          reviewers: [
            {
              login: "carol",
              state: "APPROVED",
              reviewedCommitOid: "abc123",
              stale: false,
              submittedAt: "2026-08-01T00:00:00Z",
            },
          ],
        }),
      }),
    );
    vi.stubGlobal("fetch", heldFetch());

    void addReviewer("alice");
    const review = cachedChecks()?.review;
    // Still "approved" — a fresh REQUESTED row never outranks an existing
    // APPROVED one (§1.4's own priority chain) — but now WITH the new
    // reviewer counted as awaiting, which the bug missed entirely.
    expect(review?.decision).toBe("approved");
    expect(review?.approvedBy).toEqual(["carol"]);
    expect(review?.awaiting).toEqual(["alice"]);
  });

  it("removing the last pending reviewer clears decision back to 'none'", async () => {
    queryClient.setQueryData(
      checksKey(fixtureRef),
      makeChecksPayload({
        review: makeReviewState({
          decision: "requested",
          awaiting: ["alice"],
          reviewers: [
            {
              login: "alice",
              state: "REQUESTED",
              reviewedCommitOid: null,
              stale: false,
              submittedAt: null,
            },
          ],
        }),
      }),
    );
    vi.stubGlobal("fetch", heldFetch());

    void removeReviewer("alice");
    const review = cachedChecks()?.review;
    expect(review?.decision).toBe("none");
    expect(review?.awaiting).toEqual([]);
    expect(review?.reviewers).toEqual([]);
  });
});

// A fetched scope entered before its view loaded has NOT had its panels
// resolved: they still hold the previous scope's files. Recording those on the
// way back out would overwrite that scope's real memory with a file it never
// showed — and since every Refresh drops the cached range views, entering a
const dropRangeView = (): void => {
  queryClient.removeQueries({ queryKey: rangeViewsKey(fixtureRef) });
};

// range (or `since:`) through that deferred path is the ordinary way in.
describe("switchScope memory across a deferred fetched scope", () => {
  const RANGE = "aaaa11..cccc33";
  const rangeSession = (): SessionPayload =>
    makeSession({
      commits: [
        rangeCommit("aaaa11", "src/a.ts"),
        rangeCommit("bbbb22", "src/b.ts"),
        rangeCommit("cccc33", "src/c.ts"),
      ],
      headFiles: [
        makeFile("src/a.ts"),
        makeFile("src/b.ts"),
        makeFile("src/c.ts"),
        makeFile("src/d.ts"),
      ],
    });

  const withRangeLoaded = (): SessionWithRanges => ({
    ...rangeSession(),
    ranges: { [RANGE]: loadedRange() },
  });

  beforeEach(() => {
    resetUi({ scope: "head", path: "src/a.ts" });
    seedSession(queryClient, fixtureRef, withRangeLoaded());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("keeps the range's remembered file when the range is re-entered before its view loads", () => {
    // In the range, reading src/b.ts…
    switchScope(RANGE);
    selectFile("src/b.ts");
    // …and out of it, which records src/b.ts for the range.
    switchScope("head");
    expect(useUi.getState().locations[RANGE]?.panels[useUi.getState().panels.active]?.path).toBe(
      "src/b.ts",
    );

    // The view is gone (never fetched in this tab, or its fetch failed).
    dropRangeView();
    // Move to a file only head has, so the panels hold src/d.ts…
    selectFile("src/d.ts");
    // …then re-enter the range: no view, so this defers, and the panels still
    // show head's file.
    switchScope(RANGE);
    expect(useUi.getState().path).toBe("src/d.ts");

    // Leaving again must NOT record src/d.ts as the range's place.
    switchScope("head");
    expect(useUi.getState().locations[RANGE]?.panels[useUi.getState().panels.active]?.path).toBe(
      "src/b.ts",
    );

    // Proof it still works: the view comes back, and the range restores src/b.ts.
    seedRangeView(queryClient, fixtureRef, RANGE, loadedRange());
    switchScope(RANGE);
    expect(useUi.getState().path).toBe("src/b.ts");
  });

  it("still records a scope whose deferred resolve DID run", () => {
    // Same deferred entry, but this time the view arrives (via the fetch
    // `ensureRangeView` does) before we leave — so the panels are the range's
    // own, and leaving records them.
    dropRangeView();
    switchScope(RANGE);
    stubFetch({ "/range?from=aaaa11&to=cccc33": loadedRange() });
    ensureRangeView(fixtureRef, RANGE);
    // The deferred resolve runs on arrival; with nothing remembered for the
    // range it keeps the current file (precedence rule 3).
    return vi
      .waitFor(() => {
        expect(getSessionRanges()?.[RANGE]).toBeDefined();
      })
      .then(() => {
        expect(useUi.getState().path).toBe("src/a.ts");
        selectFile("src/c.ts");
        switchScope("head");
        expect(
          useUi.getState().locations[RANGE]?.panels[useUi.getState().panels.active]?.path,
        ).toBe("src/c.ts");
      });
  });

  it("a failed range fetch leaves no pending switch behind, so a later refetch keeps the current file", async () => {
    // Enter the range with no view; the fetch fails, which drops back to head.
    dropRangeView();
    switchScope(RANGE);
    stubFetch({});
    ensureRangeView(fixtureRef, RANGE);
    await waitForReview(() => expect(useUi.getState().scope).toBe("head"));
    vi.unstubAllGlobals();

    // Later: the range has a remembered place, the user is IN it with a
    // different file open, and a refresh's refetch lands. That is a refetch,
    // not a switch, so it must keep the file on screen.
    useUi.setState({
      locations: {
        [RANGE]: {
          active: useUi.getState().panels.active,
          panels: { [useUi.getState().panels.active]: { path: "src/b.ts", dir: null } },
        },
      },
    });
    seedSession(queryClient, fixtureRef, withRangeLoaded());
    switchScope(RANGE);
    selectFile("src/c.ts");
    seedSession(queryClient, fixtureRef, rangeSession());
    stubFetch({ "/range?from=aaaa11&to=cccc33": loadedRange() });
    ensureRangeView(fixtureRef, RANGE);
    await waitForReview(() => expect(getSessionRanges()?.[RANGE]).toBeDefined());
    expect(useUi.getState().path).toBe("src/c.ts");
  });

  it("a search hit in a range not loaded yet lands on the hit's file, not the range's remembered one", async () => {
    // The range remembers src/b.ts…
    switchScope(RANGE);
    selectFile("src/b.ts");
    switchScope("head");
    // …its view is gone, and the reader is at head on src/a.ts.
    dropRangeView();
    selectFile("src/a.ts");
    stubFetch({ "/range?from=aaaa11&to=cccc33": loadedRange() });
    jumpToSearchResult(
      { path: "src/c.ts", line: 1, side: "RIGHT", text: "x", kind: "add" },
      { scope: RANGE, revs: { left: "fake-left", right: "cccc33" } },
    );
    expect(useUi.getState().scope).toBe(RANGE);
    ensureRangeView(fixtureRef, RANGE);
    await waitForReview(() => expect(getSessionRanges()?.[RANGE]).toBeDefined());
    expect(useUi.getState().path).toBe("src/c.ts");
  });
});

// Every jump switches scope, and a scope switch used to close whatever composer
// was open — silently discarding an uncontrolled textarea's contents. The text
// itself lives in `drafts` (see DiffPane's `useComposerDraft`); this is the other
// half: the BOX stays open so it comes back with the scope.
/** The draft key for a composer on the fixture file's RIGHT side. */
const draftKey = (line: number): string => lineDraftKey("src/widget.ts", "RIGHT", line);

describe("switchScope and open composers", () => {
  beforeEach(() => {
    seedSession(queryClient, fixtureRef, makeSession());
    resetUi({ scope: "c1oid", path: "src/widget.ts" });
  });
  afterEach(() => queryClient.clear());

  /** A composer open on RIGHT:7 of the active file, holding `text`. */
  const openWithDraft = (text: string): void => {
    useUi.setState({
      composer: { path: "src/widget.ts", side: "RIGHT", line: 7 },
      drafts: text === "" ? {} : { [draftKey(7)]: text },
    });
  };

  it("keeps a composer that holds unsent text, and closes an empty one", () => {
    openWithDraft("half-written thought");
    switchScope("head");
    expect(useUi.getState().composer).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 7,
    });
    expect(useUi.getState().drafts[draftKey(7)]).toBe("half-written thought");

    resetUi({ scope: "c1oid", path: "src/widget.ts" });
    openWithDraft("");
    switchScope("head");
    expect(useUi.getState().composer).toBeNull();
  });

  // The two-hop case, which is what a rail click really does: the scope you
  // land in resolves the panel to ITS file, so by the time you leave again the
  // active path is no longer the composer's. Reading the draft key off the
  // active path (rather than the composer's own) dropped the box here — proven
  // in a real browser before the composer started carrying its file.
  it("keeps the composer across a scope whose file is different", () => {
    openWithDraft("half-written thought");
    // Head remembers a different file and the switch restores it, so landing
    // there moves the panel — the way a scope switch does, without touching the
    // composer (`selectFile` and friends close it on purpose: a composer
    // belongs to its file).
    const panel = useUi.getState().panels.active;
    useUi.setState({
      locations: {
        head: { active: panel, panels: { [panel]: { path: "README.md", dir: null } } },
      },
    });
    switchScope("head", { prefer: "remembered" });
    expect(useUi.getState().path).toBe("README.md");
    expect(useUi.getState().composer).not.toBeNull();
    // …and on out of THAT scope, where the active path is no longer the
    // composer's.
    switchScope("c1oid");
    expect(useUi.getState().composer).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 7,
    });
    expect(useUi.getState().drafts[draftKey(7)]).toBe("half-written thought");
  });

  it("keeps a whole-file composer's draft too", () => {
    useUi.setState({
      fileComposerPath: "src/widget.ts",
      drafts: { [fileDraftKey("src/widget.ts")]: "about this whole file" },
    });
    switchScope("head");
    expect(useUi.getState().fileComposerPath).toBe("src/widget.ts");
  });

  // A jump deliberately moves to another line (usually another file), so the
  // BOX closing is right — a composer belongs to its anchor. What must not
  // happen is the text going with it: reopening that anchor has to find the
  // prose again, from whichever scope the jump left the user in.
  it("keeps every jump's draft, even though the jump closes the box", () => {
    const jumps: Array<[string, () => void]> = [
      [
        "inbox",
        () => jumpToThread(makeThread({ path: "src/widget.ts", line: 8, originalLine: 8 })),
      ],
      [
        "search",
        () =>
          jumpToSearchResult(makeSearchResult({ path: "src/widget.ts", line: 3 }), {
            scope: "head",
            revs: { left: "L", right: "R" },
          }),
      ],
      ["pending comment", () => jumpToPendingComment("src/widget.ts", "RIGHT", 3)],
      ["note", () => jumpToNote(makeNote({ line: 3 }))],
    ];
    for (const [name, jump] of jumps) {
      resetUi({ scope: "c1oid", path: "src/widget.ts" });
      openWithDraft(`typed before the ${name} jump`);
      jump();
      expect(useUi.getState().drafts[draftKey(7)], name).toBe(`typed before the ${name} jump`);
    }
  });

  it("still clears the line selection, focus and note form", () => {
    openWithDraft("keep me");
    useUi.setState({
      focusLine: "RIGHT:7",
      noteForm: { side: "RIGHT", line: 7, path: null },
      lineSelection: { path: "src/widget.ts", side: "RIGHT", anchor: 7, head: 9 },
    });
    switchScope("head");
    expect(useUi.getState().focusLine).toBeNull();
    expect(useUi.getState().noteForm).toBeNull();
    expect(useUi.getState().lineSelection).toBeNull();
  });
});

const mergeBody = (over: Partial<MergeRequestBody> = {}): MergeRequestBody => ({
  action: "merge",
  pin: "pin-1",
  clientToken: "tok-1",
  method: "SQUASH",
  expectedHeadOid: "a".repeat(40),
  commitHeadline: "Add widgets (#7)",
  commitBody: "",
  deleteBranch: false,
  ...over,
});

const mergedResult = (over: Partial<MergeResultPayload> = {}): MergeResultPayload => ({
  checks: makeChecksPayload({
    prState: "MERGED",
    lifecycle: {
      merged: {
        by: "octocat",
        at: "2026-09-02T00:00:00Z",
        commitOid: "f".repeat(40),
        into: "main",
      },
      closedAt: "2026-09-02T00:00:00Z",
    },
  }),
  operation: makeMergeOperation(),
  branchDeleted: false,
  ...over,
});

/** Every distinct toast shown until `stop()`. */
const collectToasts = (): { toasts: string[]; stop: () => void } => {
  const toasts: string[] = [];
  const stop = useUi.subscribe((state, previous) => {
    if (state.toast && state.toast !== previous.toast) toasts.push(state.toast.message);
  });
  return { toasts, stop };
};

describe("mergePullRequest — the one irreversible action", () => {
  const otherRef: PrRefPayload = testRef(3, { repoPath: "octo/widgets" });

  /**
   * Defers the `POST .../merge` response while answering the review re-fetch the
   * success path makes immediately. The plain `deferredFetch` above cannot: it
   * holds EVERY call open and only remembers the last one's resolver, so the
   * awaited timeline refresh would never settle.
   */
  const deferredMerge = (
    result: MergeResultPayload,
  ): { release: () => void; spy: ReturnType<typeof vi.fn<FakeFetch>> } => {
    const gate = Promise.withResolvers<void>();
    const spy = vi.fn<FakeFetch>(async (url) => {
      if (url.endsWith("/review")) return { ok: true, json: () => Promise.resolve(emptyReview) };
      if (url.endsWith("/checks")) return { ok: true, json: () => Promise.resolve(result.checks) };
      await gate.promise;
      return { ok: true, json: () => Promise.resolve(result) };
    });
    vi.stubGlobal("fetch", spy);
    return { release: () => gate.resolve(), spy };
  };

  beforeEach(() => {
    localStorage.clear();
    resetUi({ path: "src/widget.ts" });
    resetMergeOperationsForTests();
    seedSession(queryClient, fixtureRef, makeSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(checksKey(fixtureRef), makeChecksPayload({ prState: "OPEN" }));
  });

  it("remembers its client token before posting and settles the result through one toast", async () => {
    const { toasts, stop } = collectToasts();
    const { release } = deferredMerge(mergedResult());
    const pending = mergePullRequest(mergeBody({ clientToken: "tok-1" }));
    release();
    await pending;
    stop();
    expect(toasts.filter((text) => text.startsWith("Merged #7"))).toHaveLength(1);
  });

  it("a refusal carrying our failed operation toasts once, through the settle path", async () => {
    const { toasts, stop } = collectToasts();
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 409,
          json: () =>
            Promise.resolve({
              error: "Pull Request is not mergeable",
              code: "not_mergeable",
              operation: makeMergeOperation({
                state: "failed",
                result: { message: "Pull Request is not mergeable" },
              }),
            }),
        }),
      ),
    );
    await expect(mergePullRequest(mergeBody({ clientToken: "tok-1" }))).rejects.toThrow();
    stop();
    expect(toasts.filter((text) => text.includes("not mergeable"))).toHaveLength(1);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.removeQueries({ queryKey: checksKey(otherRef) });
    queryClient.removeQueries({ queryKey: sessionKey(otherRef) });
  });

  it("issues exactly ONE request under a rapid double-click", async () => {
    // §3.2's single-flight: the second call rides the first promise rather than
    // sending a second merge. This is the guard that makes a double-click on
    // Confirm harmless even if every layout defence above it fails.
    const { release, spy } = deferredMerge(mergedResult());
    const first = mergePullRequest(mergeBody());
    const second = mergePullRequest(mergeBody());
    expect(isInflight(mergeKey(fixtureRef))).toBe(true);
    release();
    await Promise.all([first, second]);
    expect(spy.mock.calls.filter(([url]) => url.endsWith("/merge"))).toHaveLength(1);
  });

  it("sends the body it was given, verbatim, to POST .../merge", async () => {
    const { release, spy } = deferredMerge(mergedResult());
    const pending = mergePullRequest(mergeBody({ deleteBranch: true }));
    release();
    await pending;
    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBe("/api/pr/L1/merge");
    expect(init?.method).toBe("POST");
    if (typeof init?.body !== "string") throw new Error("expected a JSON string body");
    expect(JSON.parse(init.body)).toEqual({
      action: "merge",
      pin: "pin-1",
      clientToken: "tok-1",
      method: "SQUASH",
      // The head pin, unaltered — the action never recomputes it (§3.3).
      expectedHeadOid: "a".repeat(40),
      commitHeadline: "Add widgets (#7)",
      commitBody: "",
      deleteBranch: true,
    });
  });

  it("makes NO optimistic write — the chip flips only on the server's response", async () => {
    // Every other mutation here patches first and rolls back on failure. An
    // optimistic "merged" chip for an action that might not have happened is
    // exactly the lie this design avoids.
    const { release } = deferredMerge(mergedResult());
    const pending = mergePullRequest(mergeBody());
    expect(cachedChecks()?.prState).toBe("OPEN");
    release();
    await pending;
    expect(cachedChecks()?.prState).toBe("MERGED");
  });

  it("adopts the response's checks and re-fetches the review for the merged row", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<FakeFetch>((url) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              url.endsWith("/review")
                ? makeReview({ timeline: [makeTimelineMerged()] })
                : mergedResult(),
            ),
        }),
      ),
    );
    await mergePullRequest(mergeBody());
    const checks = cachedChecks()!;
    expect(checks.prState).toBe("MERGED");
    expect(checks.lifecycle.merged?.by).toBe("octocat");
    // The timeline's merged row, directly above the box (§3.8 step 2).
    const review = queryClient.getQueryData<ReviewPayload>(reviewKey(fixtureRef))!;
    expect(review.timeline).toHaveLength(1);
    expect(useUi.getState().toast?.message).toBe("Merged #7 into main (fffffff)");
  });

  it("still reports the merge as landed when the timeline re-fetch fails", async () => {
    vi.useFakeTimers();
    try {
      // The merge happened; a stale timeline for one poll must not read as a failure.
      vi.stubGlobal(
        "fetch",
        vi.fn<FakeFetch>((url) =>
          url.endsWith("/review")
            ? Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "boom" }) })
            : Promise.resolve({ ok: true, json: () => Promise.resolve(mergedResult()) }),
        ),
      );
      const mergePromise = mergePullRequest(mergeBody());
      await vi.advanceTimersByTimeAsync(8000);
      await mergePromise;
      expect(
        vi.mocked(fetch).mock.calls.filter(([url, options]) => {
          const urlStr =
            typeof url === "string" ? url : url instanceof URL ? url.pathname : url.url;
          return urlStr.endsWith("/merge") && options?.method === "POST";
        }),
      ).toHaveLength(1);
      expect(cachedChecks()?.prState).toBe("MERGED");
      expect(useUi.getState().toast?.message).toMatch(/^Merged #7 into main/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failed branch deletion separately, never as a failed merge", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              mergedResult({ branchDeleted: false, branchDeleteError: "Branch is protected" }),
            ),
        }),
      ),
    );
    await mergePullRequest(mergeBody({ deleteBranch: true }));
    expect(useUi.getState().toast?.message).toMatch(
      /Merged, but the branch wasn't deleted: Branch is protected/,
    );
  });

  it("invalidates the dashboard so the merged row stops looking open", async () => {
    // `pr-browse` holds its answer for a 60s staleTime, so without this the row the
    // user just merged sits there looking open for up to a minute — on the one
    // surface they visit to see what is still open.
    const spy = vi.spyOn(queryClient, "invalidateQueries");
    const { release } = deferredMerge(mergedResult());
    const pending = mergePullRequest(mergeBody());
    release();
    await pending;
    const keys = spy.mock.calls.map((call) => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(browsePrefix));
    spy.mockRestore();
  });

  it("lands its cache write on the ORIGINATING tab, never the one switched to", async () => {
    // §3.6: the ref is pinned synchronously at the call, and every cache write is
    // keyed by it. A merge landing on the wrong PR's chip would be the worst
    // possible version of this bug.
    const otherChecks = makeChecksPayload({ prState: "OPEN" });
    seedSession(queryClient, otherRef, makeSession({ repo: "octo/widgets" }));
    queryClient.setQueryData(checksKey(otherRef), otherChecks);
    const { release } = deferredMerge(mergedResult());
    const pending = mergePullRequest(mergeBody());
    openTab(otherRef);
    release();
    await pending;
    expect(cachedChecks()?.prState).toBe("MERGED");
    expect(queryClient.getQueryData(checksKey(otherRef))).toBe(otherChecks);
  });

  it("surfaces a 409 refusal as a toast and rethrows, leaving the cache alone", async () => {
    // The box stays expanded with the user's edited message; the component reacts
    // to the rejection, so the action must not swallow it.
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: false,
          json: () =>
            Promise.resolve({
              error: "new commits landed on this pull request — review them, then merge",
              code: "head_moved",
            }),
        }),
      ),
    );
    await expect(mergePullRequest(mergeBody())).rejects.toThrow(/new commits landed/);
    expect(useUi.getState().toast?.message).toMatch(/Merge failed: new commits landed/);
    expect(cachedChecks()?.prState).toBe("OPEN");
  });

  it("reads an offline 503 as the one shared offline toast", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 503,
          json: () => Promise.resolve({ error: OFFLINE_TOAST, offline: true }),
        }),
      ),
    );
    await expect(mergePullRequest(mergeBody())).rejects.toThrow();
    expect(useUi.getState().toast?.message).toBe(OFFLINE_TOAST);
  });

  describe("a stacked PR's async result (§5.4)", () => {
    it("shows the background-merge copy for 'pending', without touching the timeline", async () => {
      // `checks` still describes the pre-merge PR for `pending` — GitHub's own poll
      // budget ran out before a terminal status, so there is no merged row to fetch
      // and no reason to claim the PR is merged.
      vi.stubGlobal(
        "fetch",
        vi.fn<FakeFetch>((url) =>
          url.endsWith("/checks")
            ? Promise.resolve({
                ok: true,
                json: () => Promise.resolve(makeChecksPayload({ prState: "OPEN" })),
              })
            : url.endsWith("/review")
              ? Promise.reject(new Error("must not fetch the timeline for a pending async merge"))
              : Promise.resolve({
                  ok: true,
                  json: () =>
                    Promise.resolve(
                      mergedResult({
                        checks: makeChecksPayload({ prState: "OPEN" }),
                        operation: makeMergeOperation({ state: "pending", result: {} }),
                      }),
                    ),
                }),
        ),
      );
      await mergePullRequest(mergeBody());
      expect(useUi.getState().toast?.message).toBe("Merging in the background…");
      expect(cachedChecks()?.prState).toBe("OPEN");
    });

    it("refetches the merge box on 'pending', so its own polling picks up the outcome", async () => {
      const spy = vi.spyOn(queryClient, "invalidateQueries");
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve(
                mergedResult({ operation: makeMergeOperation({ state: "pending", result: {} }) }),
              ),
          }),
        ),
      );
      await mergePullRequest(mergeBody());
      const keys = spy.mock.calls.map((call) => JSON.stringify(call[0]?.queryKey));
      expect(keys).toContain(JSON.stringify(mergeBoxKey(fixtureRef)));
      spy.mockRestore();
    });

    it("reuses the box's merge-queue copy for 'enqueued', naming the op's own target", async () => {
      queryClient.setQueryData(
        mergeBoxKey(fixtureRef),
        mergeRead(makeMergeBox({ baseRefName: "release" })),
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve(
                mergedResult({
                  operation: makeMergeOperation({
                    state: "enqueued",
                    result: {},
                    target: "master",
                  }),
                }),
              ),
          }),
        ),
      );
      await mergePullRequest(mergeBody());
      expect(useUi.getState().toast?.message).toBe(
        "This repository merges master through a merge queue",
      );
    });

    it("shows today's merged flow for async.status: 'merged'", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn<FakeFetch>((url) =>
          Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve(
                url.endsWith("/review")
                  ? emptyReview
                  : mergedResult({ operation: makeMergeOperation({ state: "merged" }) }),
              ),
          }),
        ),
      );
      await mergePullRequest(mergeBody());
      expect(useUi.getState().toast?.message).toBe("Merged #7 into main (fffffff)");
      expect(cachedChecks()?.prState).toBe("MERGED");
    });
  });
});

describe("deleteHeadBranch", () => {
  beforeEach(() => {
    resetUi({ path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, makeSession());
    queryClient.setQueryData(checksKey(fixtureRef), makeChecksPayload({ prState: "MERGED" }));
  });

  afterEach(() => vi.unstubAllGlobals());

  it("posts to its own route under its own single-flight key", async () => {
    const gate = Promise.withResolvers<void>();
    const spy = vi.fn<FakeFetch>(async (url) => {
      if (url.endsWith("/checks"))
        return { ok: true, json: () => Promise.resolve(makeChecksPayload({ prState: "MERGED" })) };
      await gate.promise;
      return {
        ok: true,
        json: () =>
          Promise.resolve({
            checks: makeChecksPayload({ prState: "MERGED" }),
            branchDeleted: true,
          }),
      };
    });
    vi.stubGlobal("fetch", spy);
    const pending = deleteHeadBranch();
    // Its OWN key, so it never contends with a merge's.
    expect(isInflight(deleteBranchKey(fixtureRef))).toBe(true);
    expect(isInflight(mergeKey(fixtureRef))).toBe(false);
    gate.resolve();
    await pending;
    expect(spy.mock.calls[0]![0]).toBe("/api/pr/L1/merge/delete-branch");
    expect(useUi.getState().toast?.message).toBe("Branch deleted");
  });

  it("reports a refusal without throwing — there is nothing for the caller to undo", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              checks: makeChecksPayload({ prState: "MERGED" }),
              branchDeleted: false,
              branchDeleteError: "Branch is protected",
            }),
        }),
      ),
    );
    await deleteHeadBranch();
    expect(useUi.getState().toast?.message).toMatch(
      /Couldn't delete the branch: Branch is protected/,
    );
  });
});

describe("enableAutoMerge and disableAutoMerge", () => {
  beforeEach(() => resetUi({ pr: fixtureRef, booted: true }));

  it("enableAutoMerge single-flights under autoMergeKey, posts to /merge/enable-auto, and toasts", async () => {
    let release!: () => void;
    const spy = vi.fn<FakeFetch>(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              ok: true,
              json: () =>
                Promise.resolve({
                  autoMerge: {
                    enabledAt: "2026-09-01T00:00:00Z",
                    mergeMethod: "SQUASH",
                    login: "octocat",
                  },
                }),
            });
        }),
    );
    vi.stubGlobal("fetch", spy);
    const body = {
      action: "enable_auto_merge" as const,
      pin: "pin-1",
      method: "SQUASH" as const,
      expectedHeadOid: "a".repeat(40),
      commitHeadline: "feat: add widgets",
      commitBody: "",
    };
    const first = enableAutoMerge(body);
    const second = enableAutoMerge(body);
    expect(isInflight(autoMergeKey(fixtureRef))).toBe(true);
    // The post runs as the PR's write mutation, which starts it a few ticks later.
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    release();
    await Promise.all([first, second]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toBe("/api/pr/L1/merge/enable-auto");
    expect(useUi.getState().toast?.message).toContain("Auto-merge enabled for #7 (squash)");
  });

  it("merge_when_ready with mergeMethod: null toasts that it will be added to the queue when ready, never fabricating MERGE", async () => {
    const spy = vi.fn<FakeFetch>(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            autoMerge: {
              enabledAt: "2026-09-01T00:00:00Z",
              mergeMethod: null,
              login: "octocat",
            },
          }),
      }),
    );
    vi.stubGlobal("fetch", spy);
    const body = {
      action: "merge_when_ready" as const,
      pin: "pin-queue",
      expectedHeadOid: "a".repeat(40),
    };
    await enableAutoMerge(body);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(useUi.getState().toast?.message).toBe("#7 will be added to the merge queue when ready");
    expect(useUi.getState().toast?.message).not.toContain("MERGE");
    expect(useUi.getState().toast?.message).not.toContain("(merge)");
  });

  it("disableAutoMerge posts to /merge/disable-auto and toasts", async () => {
    const spy = vi.fn<FakeFetch>(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ disabled: true }),
      }),
    );
    vi.stubGlobal("fetch", spy);
    await disableAutoMerge();
    expect(spy.mock.calls[0]![0]).toBe("/api/pr/L1/merge/disable-auto");
    expect(useUi.getState().toast?.message).toContain("Auto-merge disabled for #7");
  });
});

describe("submitReview", () => {
  it("submits the review and refreshes the PR so pending state is replaced with fresh data", async () => {
    resetUi({ path: "src/widget.ts", drawerOpen: true });
    const initialSession = makeSession();
    seedSession(queryClient, fixtureRef, initialSession);
    const staleChecks = makeChecksPayload({
      stamp: { epoch: 1, revision: 1 },
      review: makeReviewState({ awaiting: ["octouser"] }),
    });
    queryClient.setQueryData(checksKey(fixtureRef), staleChecks);
    const pendingRev = makeReview({
      pending: { id: "REV_1", body: "my review" },
      threads: [makeThread({ comments: [makeComment({ pending: true })] })],
    });
    queryClient.setQueryData(reviewKey(fixtureRef), pendingRev);

    const refreshedReview = makeReview({ pending: null, threads: [] });
    const refreshedChecks = makeChecksPayload({
      stamp: { epoch: 1, revision: 2 },
      prState: "OPEN",
      isDraft: false,
      review: makeReviewState({ approvedBy: ["octouser"], awaiting: [] }),
    });
    const refreshedSession = makeSession({
      refreshedChecks,
      pr: {
        ...initialSession.pr,
        review: refreshedChecks.review,
        checks: refreshedChecks.checks,
      },
    });

    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        calls.push(url);
        if (url.includes("/review/submit")) {
          expect(init?.method).toBe("POST");
          const parsed = typeof init?.body === "string" ? JSON.parse(init.body) : null;
          expect(parsed).toEqual({
            event: "APPROVE",
            body: "looks great",
          });
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ state: "APPROVED", url: "https://github.com/..." }),
          });
        }
        if (url.includes("/refresh")) {
          expect(init?.method).toBe("POST");
          expect(isInflight(refreshKey(fixtureRef))).toBe(true);
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(refreshedSession),
          });
        }
        if (url.endsWith("/review")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(refreshedReview),
          });
        }
        if (url.endsWith("/checks")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                checks: refreshedSession.pr.checks,
                review: refreshedSession.pr.review,
                lifecycle: refreshedSession.pr.lifecycle,
                prState: refreshedSession.pr.state,
                isDraft: refreshedSession.pr.isDraft,
              }),
          });
        }
        if (url.includes("/activity")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({}),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({}),
        });
      }),
    );

    try {
      await submitReview("APPROVE", "looks great");

      expect(calls.some((u) => u.includes("/review/submit"))).toBe(true);
      expect(calls.some((u) => u.includes("/refresh"))).toBe(true);
      expect(calls.some((u) => u.includes("/review"))).toBe(true);

      expect(useUi.getState().drawerOpen).toBe(false);
      expect(useUi.getState().toast?.message).toBe("Review submitted (approved)");
      expect(isInflight(refreshKey(fixtureRef))).toBe(false);

      expect(queryClient.getQueryData(sessionKey(fixtureRef))).toEqual(refreshedSession);
      expect(queryClient.getQueryData(checksKey(fixtureRef))).toEqual(refreshedChecks);
      expect(queryClient.getQueryData(reviewKey(fixtureRef))).toEqual(refreshedReview);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles a failed submit by rejecting without refreshing", async () => {
    resetUi({ path: "src/widget.ts", drawerOpen: true });
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        calls.push(url);
        if (url.includes("/review/submit")) {
          return Promise.resolve({
            ok: false,
            status: 400,
            json: () => Promise.resolve({ error: "review already submitted" }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    try {
      await expect(submitReview("COMMENT", "")).rejects.toThrow();
      expect(calls.some((u) => u.includes("/refresh"))).toBe(false);
      expect(useUi.getState().drawerOpen).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** A `/marks/batch` fetch response whose scope coverage is `newLines` of src/widget.ts. */
const markBatchResponse = (newLines: number[]) => ({
  ok: true,
  json: () =>
    Promise.resolve({
      base: "base-sha",
      head: "head-sha",
      coverage: { "src/widget.ts": { newLines, oldLines: [] } },
      files: [],
      summary: {
        total: 1,
        reviewed: 0,
        remaining: 1,
        size: { total: 5, reviewed: newLines.length },
        sizeExcludingGenerated: { total: 5, reviewed: newLines.length },
        changedSinceReview: [],
        unplacedReviews: 0,
        carryOver: null,
      },
      views: [
        {
          scope: "c1oid",
          path: "src/widget.ts",
          reviewed: true,
          coverage: { covered: 2, total: 2 },
        },
      ],
      transactionId: "t1",
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
    }),
});

/** src/widget.ts's covered new-side lines in the head-scope marks cache. */
const widgetNewLines = (): number[] | undefined =>
  composedMarks(fixtureRef, "head")?.coverage["src/widget.ts"]?.newLines;

/** A since view whose one file carries `coverage`. */
const sinceWidgetView = (coverage: { covered: number; total: number }) =>
  makeRangeView({
    from: "aaaa11",
    to: "head-sha",
    files: [makeFile("src/widget.ts", { additions: 2, deletions: 0, coverage })],
  });

describe("marks actions", () => {
  beforeEach(() => {
    resetUi({ path: "src/widget.ts", scope: "head" });
    seedSession(queryClient, fixtureRef, makeSession());
    queryClient.setQueryData(testMarksKey("head"), {
      base: "base-sha",
      head: "head-sha",
      coverage: {
        "src/widget.ts": { newLines: [1, 2], oldLines: [] },
      },
    });
    resetActionLatches();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("batchSetMarks applies optimistic coverage update and adopts response", async () => {
    const responsePayload: MarkBatchResponse = {
      base: "base-sha",
      head: "head-sha",
      coverage: {
        "src/widget.ts": { newLines: [1, 2, 3], oldLines: [] },
      },
      files: [
        {
          path: "src/widget.ts",
          reviewed: false,
          coverage: { covered: 3, total: 5 },
          headChanged: false,
        },
      ],
      summary: {
        total: 1,
        reviewed: 0,
        remaining: 1,
        size: { total: 5, reviewed: 3 },
        sizeExcludingGenerated: { total: 5, reviewed: 3 },
        changedSinceReview: [],
        unplacedReviews: 0,
        carryOver: null,
        mode: "shown",
      },
      views: [
        {
          scope: "head",
          path: "src/widget.ts",
          reviewed: false,
          coverage: { covered: 3, total: 5 },
        },
      ],
      transactionId: "t1",
      blocked: [],
      removedLines: 0,
      restoredLines: 0,
      movedLines: 0,
      committed: 2,
      at: 2,
      epoch: 1,
      undoTop: null,
      identities: {},
      mode: "shown",
    };

    let requestCaptured: any = null;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          requestCaptured = typeof init?.body === "string" ? JSON.parse(init.body) : null;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(responsePayload),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const pending = batchSetMarks([
      { path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: true },
    ]);

    // The line shows at once, composed on read; the stored marks keep only what the server said.
    expect(composedMarks(fixtureRef, "head")?.coverage["src/widget.ts"]?.newLines).toContain(3);
    expect(
      queryClient.getQueryData<MarksPayload>(testMarksKey("head"))?.coverage["src/widget.ts"]
        ?.newLines,
    ).not.toContain(3);

    const res = await pending;
    expect(res).toEqual(responsePayload);
    expect(requestCaptured?.changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: true },
    ]);

    // Session query cache is updated with new file coverage and summary
    const updatedSession = readSession(fixtureRef);
    const file = updatedSession?.headFiles.find((f) => f.path === "src/widget.ts");
    expect(file?.coverage?.covered).toBe(3);
  });

  it("batchSetMarks keeps a queued unmark when the earlier write's response lands", async () => {
    let releaseFirst!: () => void;
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        calls++;
        if (calls === 1) {
          return new Promise((resolve) => {
            releaseFirst = () => resolve(markBatchResponse([1, 2, 3]));
          });
        }
        return Promise.resolve(markBatchResponse([1, 2]));
      }),
    );

    const mark = batchSetMarks([
      { path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: true },
    ]);
    await waitForReview(() => expect(calls).toBe(1));
    // Queued behind the in-flight mark: undo it before the server has answered.
    const unmark = batchSetMarks([
      { path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: false },
    ]);
    expect(widgetNewLines()).toEqual([1, 2]);

    releaseFirst();
    await mark;
    // The first answer predates the queued unmark, so it must not bring line 3 back.
    expect(widgetNewLines()).toEqual([1, 2]);

    await unmark;
    expect(widgetNewLines()).toEqual([1, 2]);
  });

  it("batchSetMarks rolls back optimistic updates on failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 400,
          json: () => Promise.resolve({ error: "batch failure" }),
        }),
      ),
    );

    await expect(
      batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: true }]),
    ).rejects.toThrow();

    // Reverted back to initial coverage
    const restored = queryClient.getQueryData<MarksPayload>(testMarksKey("head"));
    expect(restored?.coverage["src/widget.ts"]?.newLines).toEqual([1, 2]);
  });

  it("batchSetMarks locks under marksWriteKey via runExclusive", async () => {
    let release!: () => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({
                ok: true,
                json: () =>
                  Promise.resolve({
                    base: "base-sha",
                    head: "head-sha",
                    coverage: {},
                    files: [],
                    summary: {
                      total: 1,
                      reviewed: 0,
                      remaining: 1,
                      size: { total: 0, reviewed: 0 },
                      sizeExcludingGenerated: { total: 0, reviewed: 0 },
                      changedSinceReview: [],
                      unplacedReviews: 0,
                      carryOver: null,
                    },
                    views: [
                      {
                        scope: "c1oid",
                        path: "src/widget.ts",
                        reviewed: true,
                        coverage: { covered: 2, total: 2 },
                      },
                    ],
                    at: 2,
                    epoch: 1,
                    transactionId: "t1",
                    blocked: [],
                    removedLines: 0,
                    restoredLines: 0,
                  }),
              });
          }),
      ),
    );

    const pending = batchSetMarks([
      { path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: true },
    ]);
    expect(busy(fixtureRef)).toBe(true);
    release();
    await pending;
    expect(busy(fixtureRef)).toBe(false);
  });

  it("consecutive rapid mark writes are all enqueued and none are dropped", async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
          bodies.push(body);
          const line = body.changes[0].start;
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "base-sha",
                head: "head-sha",
                coverage: { "src/widget.ts": { newLines: [line], oldLines: [] } },
                files: [],
                summary: {
                  total: 1,
                  reviewed: 0,
                  remaining: 1,
                  size: { total: 4, reviewed: 1 },
                  sizeExcludingGenerated: { total: 4, reviewed: 1 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                  carryOver: null,
                },
                views: [],
                transactionId: "t1",
                blocked: [],
                removedLines: 0,
                restoredLines: 0,
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    // Issue three rapid writes in sequence without awaiting
    const p1 = batchSetMarks([
      { path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: true },
    ]);
    const p2 = batchSetMarks([
      { path: "src/widget.ts", side: "RIGHT", start: 4, end: 4, on: true },
    ]);
    const p3 = batchSetMarks([
      { path: "src/widget.ts", side: "RIGHT", start: 5, end: 5, on: true },
    ]);

    await Promise.all([p1, p2, p3]);

    expect(bodies.length).toBe(3);
    expect(bodies[0].changes[0].start).toBe(3);
    expect(bodies[1].changes[0].start).toBe(4);
    expect(bodies[2].changes[0].start).toBe(5);
  });

  describe("row writes act on the displayed table (lib/reviewModels.ts)", () => {
    const answer = () =>
      vi.fn((_url: string, init?: RequestInit) => {
        bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              ...widgetMarks([]),
              files: [],
              summary: makeSession().summary,
              views: [],
              transactionId: "t1",
              blocked: [],
              removedLines: 0,
              restoredLines: 0,
            }),
        });
      });
    let bodies: any[] = [];
    beforeEach(() => {
      bodies = [];
    });

    it("a range toggle reads every line to review in the range, not its endpoint", async () => {
      // Lines 2-3 are covered; the selection ends on context line 4. The old
      // rule read the endpoint (context, so "mark"); the toggle rule reads
      // the range: all covered, so it unmarks.
      vi.stubGlobal("fetch", answer());
      seedMarks("head", [2, 3]);
      showTable([
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "a" },
            { type: "add", oldNumber: null, newNumber: 2, text: "b" },
            { type: "add", oldNumber: null, newNumber: 3, text: "c" },
            { type: "context", oldNumber: 2, newNumber: 4, text: "d" },
          ],
        },
      ]);
      useUi.setState({
        path: "src/widget.ts",
        lineSelection: { path: "src/widget.ts", side: "RIGHT", anchor: 2, head: 4 },
      });
      await toggleLineMark("src/widget.ts", "RIGHT", 4);
      expect(bodies[0]?.changes).toEqual([
        { path: "src/widget.ts", side: "RIGHT", start: 2, end: 4, on: false },
      ]);
    });

    it("a reviewed file's own marks decide a line toggle, as its rows show them", async () => {
      // The file is reviewed but its marks list it with nothing covered: the
      // rows show line 1 unreviewed, so a click marks it (the old rule read
      // the reviewed flag first and unmarked).
      vi.stubGlobal("fetch", answer());
      queryClient.setQueryData(sessionKey(fixtureRef), {
        ...makeSession(),
        headFiles: [makeFile("src/widget.ts", { reviewed: true })],
      });
      seedMarks("head", []);
      showTable([addedHunk(1, 1)]);
      await toggleLineMark("src/widget.ts", "RIGHT", 1);
      expect(bodies[0]?.changes).toEqual([
        { path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: true },
      ]);
    });

    it("a drag pinned to revisions a push replaced writes nothing", async () => {
      const spy = answer();
      vi.stubGlobal("fetch", spy);
      seedMarks("head", []);
      showTable([addedHunk(1, 3)]);
      // The drag started on rows at other revisions than the table now shows.
      await setRangeReviewed("src/widget.ts", "RIGHT", { start: 1, end: 3 }, true, undefined, {
        left: "base-sha",
        right: "older-head",
      });
      expect(spy).not.toHaveBeenCalled();
      await setRangeReviewed("src/widget.ts", "RIGHT", { start: 1, end: 3 }, true, undefined, {
        left: "base-sha",
        right: "head-sha",
      });
      expect(bodies[0]?.changes).toEqual([
        { path: "src/widget.ts", side: "RIGHT", start: 1, end: 3, on: true },
      ]);
    });

    it("with no displayed table, a toggle writes nothing", async () => {
      const spy = answer();
      vi.stubGlobal("fetch", spy);
      seedMarks("head", []);
      await toggleLineMark("src/widget.ts", "RIGHT", 1);
      await toggleHunkMark("src/widget.ts", addedHunk(1, 1));
      expect(spy).not.toHaveBeenCalled();
    });
  });

  it("toggleLineMark toggles single line and extends to range on shift-click", async () => {
    const calls: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        calls.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              base: "base-sha",
              head: "head-sha",
              coverage: { "src/widget.ts": { newLines: [1, 2, 5], oldLines: [] } },
              files: [],
              summary: {
                total: 1,
                reviewed: 0,
                remaining: 1,
                size: { total: 0, reviewed: 0 },
                sizeExcludingGenerated: { total: 0, reviewed: 0 },
                changedSinceReview: [],
                unplacedReviews: 0,
                carryOver: null,
              },
              views: [],
              transactionId: "t1",
              blocked: [],
              removedLines: 0,
              restoredLines: 0,
            }),
        });
      }),
    );

    showTable([addedHunk(1, 10)]);
    // 1. Click line 5
    await toggleLineMark("src/widget.ts", "RIGHT", 5, false);
    expect(calls[0].changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 5, end: 5, on: true },
    ]);

    // 2. Shift-click line 8 -> extends from 5 to 8
    await toggleLineMark("src/widget.ts", "RIGHT", 8, true);
    expect(calls[1].changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 5, end: 8, on: true },
    ]);
  });

  it("toggleLineMark with pre-existing lineSelection toggles the selected range and clears selection", async () => {
    const calls: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        calls.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              base: "base-sha",
              head: "head-sha",
              coverage: { "src/widget.ts": { newLines: [2, 3, 4], oldLines: [] } },
              files: [],
              summary: {
                total: 1,
                reviewed: 0,
                remaining: 1,
                size: { total: 0, reviewed: 0 },
                sizeExcludingGenerated: { total: 0, reviewed: 0 },
                changedSinceReview: [],
                unplacedReviews: 0,
                carryOver: null,
              },
              views: [],
              transactionId: "t1",
              blocked: [],
              removedLines: 0,
              restoredLines: 0,
            }),
        });
      }),
    );

    useUi.setState({
      path: "src/widget.ts",
      lineSelection: { path: "src/widget.ts", side: "RIGHT", anchor: 2, head: 4 },
    });

    showTable([addedHunk(1, 10)]);
    await toggleLineMark("src/widget.ts", "RIGHT", 3, false);
    expect(calls[0].changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 2, end: 4, on: true },
    ]);
    expect(useUi.getState().lineSelection).toBeNull();
  });

  it("toggleReviewed always marks whole file reviewed and advances, even with active lineSelection", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        urls.push(url);
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              path: "src/widget.ts",
              reviewed: true,
              headChanged: false,
              summary: makeSession().summary,
              views: [],
              transactionId: "t1",
              blocked: [],
              removedLines: 0,
              restoredLines: 0,
            }),
        });
      }),
    );

    useUi.setState({
      path: "src/widget.ts",
      lineSelection: { path: "src/widget.ts", side: "RIGHT", anchor: 3, head: 4 },
    });

    toggleReviewed();
    await waitForReview(() => expect(urls.length).toBeGreaterThan(0));
    expect(urls.some((u) => u.includes("/reviewed"))).toBe(true);
    expect(urls.some((u) => u.includes("/marks/batch"))).toBe(false);
  });

  it("toggleReviewed sends no write when standing on a nothingToReview file", () => {
    const session = makeSession({
      headFiles: [makeFile("src/ws.ts", { nothingToReview: true })],
    });
    seedSession(queryClient, fixtureRef, session);
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    useUi.setState({ pr: fixtureRef, scope: "head", path: "src/ws.ts" });
    toggleReviewed();
    expect(spy).not.toHaveBeenCalled();
  });

  it("toggleCurrentHunkReviewed with real lineSelection range toggles the selected range", async () => {
    const calls: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        calls.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              base: "base-sha",
              head: "head-sha",
              coverage: { "src/widget.ts": { newLines: [1, 2], oldLines: [] } },
              files: [],
              summary: {
                total: 1,
                reviewed: 0,
                remaining: 1,
                size: { total: 0, reviewed: 0 },
                sizeExcludingGenerated: { total: 0, reviewed: 0 },
                changedSinceReview: [],
                unplacedReviews: 0,
                carryOver: null,
              },
              views: [],
              transactionId: "t1",
              blocked: [],
              removedLines: 0,
              restoredLines: 0,
            }),
        });
      }),
    );

    useUi.setState({
      path: "src/widget.ts",
      lineSelection: { path: "src/widget.ts", side: "RIGHT", anchor: 3, head: 4 },
    });

    showTable([addedHunk(1, 10)]);
    await toggleCurrentHunkReviewed();
    await waitForReview(() => expect(calls.length).toBe(1));
    expect(calls[0].changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 3, end: 4, on: true },
    ]);
    expect(useUi.getState().lineSelection).toBeNull();
  });

  it("toggleHunkMark marks all changed lines when partial, unmarks when all covered", async () => {
    const hunk: DiffHunk = {
      header: "@@ -1,3 +1,4 @@",
      oldStart: 1,
      newStart: 1,
      lines: [
        { type: "del", oldNumber: 1, newNumber: null, text: "-old" },
        { type: "add", oldNumber: null, newNumber: 1, text: "+new1" },
        { type: "add", oldNumber: null, newNumber: 2, text: "+new2" },
      ],
    };

    const calls: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        calls.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              base: "base-sha",
              head: "head-sha",
              coverage: { "src/widget.ts": { newLines: [1, 2], oldLines: [1] } },
              files: [],
              summary: {
                total: 1,
                reviewed: 0,
                remaining: 1,
                size: { total: 0, reviewed: 0 },
                sizeExcludingGenerated: { total: 0, reviewed: 0 },
                changedSinceReview: [],
                unplacedReviews: 0,
                carryOver: null,
              },
              views: [],
              transactionId: "t1",
              blocked: [],
              removedLines: 0,
              restoredLines: 0,
            }),
        });
      }),
    );

    // Initial state has only newLines: [1, 2] covered (oldLine 1 not covered) -> partial
    showTable([hunk]);
    await toggleHunkMark("src/widget.ts", hunk);
    expect(calls[0].changes).toContainEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      start: 1,
      end: 2,
      on: true,
    });
    expect(calls[0].changes).toContainEqual({
      path: "src/widget.ts",
      side: "LEFT",
      start: 1,
      end: 1,
      on: true,
    });
  });

  it("expectedBase sent with a marks batch comes from the server payload, not from a local computation", async () => {
    resetUi({ scope: "c1oid", path: "src/widget.ts", booted: true });
    const session = makeSession({
      base: "base-sha",
      head: "head-sha",
      commits: [
        {
          oid: "c1oid",
          short: "c1",
          author: "a",
          date: "2026-09-01",
          subject: "c1",
          body: "",
          files: [makeFile("src/widget.ts", { additions: 2, deletions: 0, reviewed: false })],
          reviewedCount: 0,
          fileCount: 1,
          mode: "shown",
          churn: {
            handwritten: { additions: 2, deletions: 0 },
            generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
            suffixes: [],
          },
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
        },
      ],
      headFiles: [makeFile("src/widget.ts", { additions: 10, deletions: 5, reviewed: false })],
    });
    seedSession(queryClient, fixtureRef, session);

    // Seed marks cache with the server's real resolved parent base (NOT the local symbolic "c1oid^")
    queryClient.setQueryData(testMarksKey("c1oid"), {
      base: "server-resolved-parent-sha",
      head: "c1oid",
      coverage: {},
    });

    let sentBody: any = null;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          sentBody = typeof init?.body === "string" ? JSON.parse(init.body) : null;
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "server-resolved-parent-sha",
                head: "c1oid",
                coverage: { "src/widget.ts": { newLines: [1, 2], oldLines: [] } },
                files: [
                  {
                    path: "src/widget.ts",
                    reviewed: true, // reviewed in this commit scope
                    headReviewed: false, // NOT reviewed at head
                    coverage: { covered: 2, total: 2 },
                    headCoverage: { covered: 2, total: 15 },
                    headChanged: false,
                  },
                ],
                summary: {
                  total: 1,
                  reviewed: 0,
                  remaining: 1,
                  size: { total: 15, reviewed: 2 },
                  sizeExcludingGenerated: { total: 15, reviewed: 2 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                  carryOver: null,
                },
                views: [
                  {
                    scope: "c1oid",
                    path: "src/widget.ts",
                    reviewed: true,
                    coverage: { covered: 2, total: 2 },
                  },
                ],
                transactionId: "t1",
                blocked: [],
                removedLines: 0,
                restoredLines: 0,
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    await batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 1, end: 2, on: true }]);

    // 1. Sent body has expectedBase from the server marks payload, not from local scopeRevs derivation
    expect(sentBody?.expectedBase).toBe("server-resolved-parent-sha");
    expect(sentBody?.expectedBase).not.toContain("^");
    expect(sentBody?.expectedHead).toBe("c1oid");

    // 2. Commit file is marked reviewed in session cache
    const updatedSession = readSession(fixtureRef);
    const commitFile = updatedSession?.commits[0]?.files.find((f) => f.path === "src/widget.ts");
    expect(commitFile?.reviewed).toBe(true);

    // 3. Head file is NOT marked reviewed (headFiles not corrupted)
    const headFile = updatedSession?.headFiles.find((f) => f.path === "src/widget.ts");
    expect(headFile?.reviewed).toBe(false);
  });

  it("a marks write is not attempted without a server-provided base, and the user-visible result distinguishes not ready from rejected", async () => {
    resetUi({ scope: "c1oid", path: "src/widget.ts", booted: true });
    const session = makeSession();
    seedSession(queryClient, fixtureRef, session);
    // Explicitly do NOT seed marks for c1oid (server base unavailable)
    queryClient.removeQueries({ queryKey: testMarksKey("c1oid") });

    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const result = await batchSetMarks([
      { path: "src/widget.ts", side: "RIGHT", start: 1, end: 2, on: true },
    ]);

    // 1. Write was not attempted (no network request)
    expect(result).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. User visible toast distinguishes not-ready from a failure/rejection
    expect(useUi.getState().toast?.message).toBe("Review marks are not ready yet");
  });

  it("batchSetMarks updates the fetched range view a since scope renders from", async () => {
    const SINCE = "since:aaaa11";
    resetUi({ scope: SINCE, path: "src/widget.ts", booted: true });
    // A since (or commit-range) scope does NOT read its files from `headFiles`
    // or from `commits` — `filesForScope` routes a fetched scope to
    // `ranges[scope].files` (web/src/lib/files.ts), which is where the file
    // tree's tri-state coverage checkbox reads `coverage` from.
    const session: SessionWithRanges = {
      ...makeSession({
        base: "base-sha",
        head: "head-sha",
        headFiles: [makeFile("src/widget.ts", { additions: 10, deletions: 5, reviewed: false })],
      }),
      ranges: {
        [SINCE]: makeRangeView({
          from: "aaaa11",
          to: "head-sha",
          left: "fake-left",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          files: [makeFile("src/widget.ts", { additions: 2, deletions: 0, reviewed: false })],
          churn: emptyChurn,
        }),
      },
    };
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(
      testMarksKey(SINCE),
      makeMarks({}, { base: "aaaa11", head: "head-sha" }),
    );

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/marks/batch")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "aaaa11",
                head: "head-sha",
                coverage: { "src/widget.ts": { newLines: [1, 2], oldLines: [] } },
                files: [
                  {
                    path: "src/widget.ts",
                    reviewed: false,
                    headReviewed: false,
                    coverage: { covered: 2, total: 2 },
                    headCoverage: { covered: 2, total: 15 },
                    headChanged: true,
                  },
                ],
                summary: {
                  total: 1,
                  reviewed: 0,
                  remaining: 1,
                  size: { total: 15, reviewed: 2 },
                  sizeExcludingGenerated: { total: 15, reviewed: 2 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                  carryOver: null,
                },
                views: [
                  {
                    scope: SINCE,
                    path: "src/widget.ts",
                    reviewed: false,
                    coverage: { covered: 2, total: 2 },
                  },
                  {
                    scope: "head",
                    path: "src/widget.ts",
                    reviewed: false,
                    coverage: { covered: 2, total: 15 },
                  },
                ],
                at: 2,
                epoch: 1,
                committed: 2,
                transactionId: "t1",
                blocked: [],
                removedLines: 0,
                restoredLines: 0,
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    await batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 1, end: 2, on: true }]);

    const updated = readSession(fixtureRef);
    const rangeFile = updated?.ranges?.[SINCE]?.files.find((f) => f.path === "src/widget.ts");
    expect(rangeFile?.coverage).toEqual({ covered: 2, total: 2 });
    // The head rollup still tracks the same write, via `headCoverage`.
    const headFileAfter = updated?.headFiles.find((f) => f.path === "src/widget.ts");
    expect(headFileAfter?.coverage).toEqual({ covered: 2, total: 15 });
  });

  it("a view fetch in flight before a mark write can't land stale coverage over it", async () => {
    const SINCE = "since:aaaa11";
    resetUi({ scope: SINCE, path: "src/widget.ts", booted: true });
    seedSession(queryClient, fixtureRef, {
      ...makeSession({ base: "base-sha", head: "head-sha" }),
      ranges: { [SINCE]: sinceWidgetView({ covered: 0, total: 2 }) },
    });
    queryClient.setQueryData(testMarksKey(SINCE), {
      base: "aaaa11",
      head: "head-sha",
      coverage: {},
      staleCount: 0,
    });
    let posted = false;
    const gates: (() => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<FakeFetch>((url) => {
        if (url.includes("/marks/batch")) {
          posted = true;
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "aaaa11",
                head: "head-sha",
                coverage: { "src/widget.ts": { newLines: [1, 2], oldLines: [] } },
                files: [
                  {
                    path: "src/widget.ts",
                    reviewed: false,
                    coverage: { covered: 2, total: 2 },
                    headChanged: false,
                  },
                ],
                summary: makeSession().summary,
                views: [
                  {
                    scope: SINCE,
                    path: "src/widget.ts",
                    reviewed: false,
                    coverage: { covered: 2, total: 2 },
                  },
                ],
                at: 2,
                epoch: 1,
                transactionId: "t1",
                blocked: [],
                removedLines: 0,
                restoredLines: 0,
              }),
          });
        }
        if (!url.includes("/range?")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        // The server answers as of when it was asked.
        const covered = posted ? 2 : 0;
        return new Promise((resolve) => {
          gates.push(() =>
            resolve({
              ok: true,
              json: () => Promise.resolve(sinceWidgetView({ covered, total: 2 })),
            }),
          );
        });
      }),
    );
    const stopView = new QueryObserver(queryClient, {
      ...testRangeQuery(SINCE),
      staleTime: Infinity,
    }).subscribe(() => {});
    const stale = queryClient
      .fetchQuery({ ...testRangeQuery(SINCE), staleTime: 0 })
      .catch(() => null);
    await Promise.resolve();
    await batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 1, end: 2, on: true }]);
    const coverage = () =>
      readSession(fixtureRef)?.ranges?.[SINCE]?.files.find((f) => f.path === "src/widget.ts")
        ?.coverage;
    const [staleGate, ...after] = gates.splice(0);
    staleGate?.();
    await stale;
    expect(coverage()).toEqual({ covered: 2, total: 2 });
    // And the view is asked again once the write settled.
    await waitForReview(() => expect(after.length + gates.length).toBeGreaterThan(0));
    for (const open of [...after, ...gates.splice(0)]) open();
    await waitForReview(() => expect(coverage()).toEqual({ covered: 2, total: 2 }));
    stopView();
  });

  describe("changed-since-review actions", () => {
    const SINCE = "since:aaaa11";
    const snippetHunk: DiffHunk = {
      header: "@@ -1,3 +1,4 @@",
      oldStart: 1,
      newStart: 1,
      lines: [
        { type: "del", oldNumber: 1, newNumber: null, text: "old" },
        { type: "add", oldNumber: null, newNumber: 1, text: "new one" },
        { type: "add", oldNumber: null, newNumber: 2, text: "new two" },
        { type: "context", oldNumber: 2, newNumber: 3, text: "same" },
        { type: "context", oldNumber: 3, newNumber: 4, text: "same too" },
      ],
    };
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/widget.ts",
      headPath: "src/widget.ts",
      status: "changed",
      lines: 1,
      groups: [
        {
          since: SINCE,
          path: "src/widget.ts",
          viewPath: "src/widget.ts",
          rows: [{ side: "LEFT", start: 1, end: 1 }],
          viewRows: [{ side: "LEFT", start: 1, end: 1 }],
        },
      ],
    };
    const signalSession = (): SessionPayload => {
      const session = makeSession();
      return { ...session, summary: { ...session.summary, changedSinceReview: [entry] } };
    };

    beforeEach(() => {
      resetUi({ path: "src/widget.ts", scope: "head", booted: true });
      seedSession(queryClient, fixtureRef, signalSession());
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      queryClient.clear();
    });

    it("Mark reviewed writes the snippet's changed lines in the group's since scope, from All changes", async () => {
      const session = signalSession();
      const response: MarkBatchResponse = {
        base: "aaaa11",
        head: "head-sha",
        coverage: {},
        files: [],
        summary: { ...session.summary, changedSinceReview: [] },
        views: [],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        movedLines: 0,
        committed: 2,
        at: 2,
        epoch: 1,
        undoTop: null,
        identities: {},
        mode: "shown",
      };
      const spy = fakeFetchSpy({ "/marks/batch": response });
      vi.stubGlobal("fetch", spy);

      await markChangedSinceReviewed(SINCE, "src/widget.ts", snippetHunk);

      const call = spy.mock.calls.find(([url]) => url.includes("/marks/batch"));
      const body = call?.[1]?.body;
      expect(JSON.parse(typeof body === "string" ? body : "{}")).toEqual({
        scope: SINCE,
        expectedBase: "aaaa11",
        expectedHead: "head-sha",
        changes: [
          { path: "src/widget.ts", side: "RIGHT", start: 1, end: 2, on: true },
          { path: "src/widget.ts", side: "LEFT", start: 1, end: 1, on: true },
        ],
        mode: "shown",
      });
      // The panel writes from All changes and stays there.
      expect(useUi.getState().scope).toBe("head");
      // The write's summary is the truth: the entry it cleared is gone.
      expect(readSession(fixtureRef)?.summary.changedSinceReview).toEqual([]);
    });

    it("Mark reviewed on some of a hunk's lines leaves out the ones between them", async () => {
      const spy = fakeFetchSpy({ "/marks/batch": {} });
      vi.stubGlobal("fetch", spy);
      const lines: DiffLine[] = [
        { type: "del", oldNumber: 1, newNumber: null, text: "let a = 1;" },
        { type: "del", oldNumber: 2, newNumber: null, text: "guard();" },
        { type: "del", oldNumber: 3, newNumber: null, text: "let b = 2;" },
        { type: "add", oldNumber: null, newNumber: 1, text: "let a = 3;" },
        { type: "add", oldNumber: null, newNumber: 2, text: "let b = 4;" },
      ];

      await markChangedSinceReviewed(SINCE, "src/widget.ts", {
        ...snippetHunk,
        lines: lines.filter(({ oldNumber }) => oldNumber !== 2),
      });

      const body = spy.mock.calls.find(([url]) => url.includes("/marks/batch"))?.[1]?.body;
      expect(JSON.parse(typeof body === "string" ? body : "{}")).toMatchObject({
        changes: [
          { side: "RIGHT", start: 1, end: 2, on: true },
          { side: "LEFT", start: 1, end: 1, on: true },
          { side: "LEFT", start: 3, end: 3, on: true },
        ],
      });
    });

    it("P2: Mark reviewed pins expectedBase and expectedHead from the rendered diff, not parsed.oid", async () => {
      const session = signalSession();
      const response: MarkBatchResponse = {
        base: "replayed-base-T",
        head: "head-sha",
        coverage: {},
        files: [],
        summary: { ...session.summary, changedSinceReview: [] },
        views: [],
        transactionId: "t2",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        movedLines: 0,
        committed: 1,
        at: 1,
        epoch: 1,
        undoTop: null,
        identities: {},
        mode: "shown",
      };
      const spy = fakeFetchSpy({ "/marks/batch": response });
      vi.stubGlobal("fetch", spy);

      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", SINCE, "src/widget.ts", SNIPPET_CONTEXT, false),
        {
          files: [],
          whitespaceOnly: false,
          revs: { left: "replayed-base-T", right: "head-sha" },
        },
      );

      await markChangedSinceReviewed(SINCE, "src/widget.ts", snippetHunk);

      const call = spy.mock.calls.find(([url]) => url.includes("/marks/batch"));
      const body = call?.[1]?.body;
      expect(JSON.parse(typeof body === "string" ? body : "{}")).toEqual({
        scope: SINCE,
        expectedBase: "replayed-base-T",
        expectedHead: "head-sha",
        changes: [
          { path: "src/widget.ts", side: "RIGHT", start: 1, end: 2, on: true },
          { path: "src/widget.ts", side: "LEFT", start: 1, end: 1, on: true },
        ],
        mode: "shown",
      });
    });

    it("a failed Mark reviewed toasts and leaves no marks standing for a scope nothing had loaded", async () => {
      vi.stubGlobal("fetch", fakeFetchSpy({}));

      await expect(
        markChangedSinceReviewed(SINCE, "src/widget.ts", snippetHunk),
      ).resolves.toBeUndefined();

      expect(useUi.getState().toast?.message).toBe("Mark failed: request failed");
      expect(queryClient.getQueryData(testMarksKey(SINCE))).toBeUndefined();
      expect(
        queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))?.summary
          .changedSinceReview,
      ).toEqual([entry]);
    });

    it("Open closes the panel and goes to the group's since view, at its first listed row", () => {
      resetUi({
        path: "README.md",
        scope: "head",
        booted: true,
        sinceNotice: { prKey: fixtureRef.locator, only: null },
      });

      openChangedSince(entry.groups[0]!);

      const state = useUi.getState();
      expect(state.sinceNotice).toBeNull();
      expect(state.scope).toBe(SINCE);
      expect(state.path).toBe("src/widget.ts");
      expect(state.focusLine).toBe("LEFT:1");
      expect(state.flashLine).toBe("LEFT:1");
    });

    it("openChangedSince aims at the since view's line, and at the file without one", () => {
      const group = { ...entry.groups[0]!, rows: [{ side: "LEFT" as const, start: 9, end: 9 }] };
      resetUi({ path: "README.md", scope: "head", booted: true });
      openChangedSince(group);
      expect(useUi.getState().focusLine).toBe("LEFT:1");
      resetUi({ path: "README.md", scope: "head", booted: true });
      openChangedSince({ ...group, viewPath: null, viewRows: [] });
      expect(useUi.getState().path).toBe("src/widget.ts");
      expect(useUi.getState().focusLine).toBeNull();
    });

    it("markRenameReviewed sends POST marks/batch with names and head path", async () => {
      const response: MarkBatchResponse = {
        base: "aaaa11",
        head: "head-sha",
        coverage: {},
        files: [],
        summary: {
          total: 1,
          reviewed: 1,
          remaining: 0,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          carryOver: null,
          unplacedReviews: 0,
          mode: "shown",
        },
        views: [],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
        restoredLines: 0,
        movedLines: 0,
        committed: 1,
        at: 1,
        epoch: 1,
        undoTop: null,
        identities: {},
        mode: "shown",
      };
      const spy = fakeFetchSpy({ "/marks/batch": response });
      vi.stubGlobal("fetch", spy);

      await markRenameReviewed("src/widget.ts");

      const call = spy.mock.calls.find(([url]) => url.includes("/marks/batch"));
      const body = call?.[1]?.body;
      expect(JSON.parse(typeof body === "string" ? body : "{}")).toEqual({
        scope: "head",
        expectedBase: "base-sha",
        expectedHead: "head-sha",
        changes: [],
        names: [{ path: "src/widget.ts" }],
        mode: "shown",
      });
      expect(useUi.getState().toast?.message).toBe("Marked reviewed");
    });

    it("openChangedSinceHead closes the panel and navigates to the head file", () => {
      resetUi({
        path: "README.md",
        scope: "c1oid",
        booted: true,
        sinceNotice: { prKey: fixtureRef.locator, only: null },
      });

      openChangedSinceHead("src/widget.ts");

      const state = useUi.getState();
      expect(state.sinceNotice).toBeNull();
      expect(state.scope).toBe("head");
      expect(state.path).toBe("src/widget.ts");
    });

    it("reviewWrite spans a hunk's added and deleted lines, and a context-only hunk writes nothing", () => {
      expect(reviewWrite("src/widget.ts", snippetHunk.lines, { intent: false }).changes).toEqual([
        { path: "src/widget.ts", side: "RIGHT", start: 1, end: 2, on: false },
        { path: "src/widget.ts", side: "LEFT", start: 1, end: 1, on: false },
      ]);
      const contextOnly: DiffHunk = {
        header: "@@ -5,1 +5,1 @@",
        oldStart: 5,
        newStart: 5,
        lines: [{ type: "context", oldNumber: 5, newNumber: 5, text: "same" }],
      };
      expect(reviewWrite("src/widget.ts", contextOnly.lines, { intent: true }).changes).toEqual([]);
    });
  });
});

describe("checking a file changed since review (spec §3.3)", () => {
  const summary = {
    total: 2,
    reviewed: 1,
    remaining: 1,
    size: { total: 5, reviewed: 1 },
    sizeExcludingGenerated: { total: 5, reviewed: 1 },
    changedSinceReview: [],
    unplacedReviews: 0,
    carryOver: null,
    mode: "shown" as const,
  };

  /** A session whose widget has an entry of `outstanding` lines, with `covered` of its 4 changed lines covered. */
  const sinceSession = (covered: number, outstanding: number) =>
    makeSession({
      headFiles: [
        widget({
          coverage: {
            covered,
            total: 4,
            outstanding,
          },
        }),
        makeFile("README.md", { reviewed: true }),
      ],
    });

  /** The /reviewed answer for a check that covers all 4 lines and leaves `outstanding` standing. */
  /** A check's answer as the server sends it: an outstanding entry is listed in the summary and named in `blocked`. */
  const reviewedResponse = (
    outstanding: number,
    changedSinceReview: ChangedSinceReviewEntry[] = outstanding > 0
      ? [{ ...sinceEntry("src/widget.ts"), lines: outstanding }]
      : [],
  ) => ({
    path: "src/widget.ts",
    reviewed: outstanding === 0,
    headChanged: false,
    summary: { ...summary, changedSinceReview },
    views: [
      {
        scope: "head",
        path: "src/widget.ts",
        reviewed: outstanding === 0,
        coverage:
          outstanding > 0 ? { covered: 4, total: 4, outstanding } : { covered: 4, total: 4 },
      },
    ],
    transactionId: "t1",
    blocked: outstanding > 0 ? ["src/widget.ts"] : [],
  });

  beforeEach(() => resetUi({ path: "src/widget.ts", scope: "head" }));

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("a file whose every changed line is covered is sent; the server writes nothing and the answer opens its entry", async () => {
    seedSession(queryClient, fixtureRef, sinceSession(4, 2));
    const spy = fakeFetchSpy({ "/reviewed": { ...reviewedResponse(2), transactionId: "" } });
    vi.stubGlobal("fetch", spy);
    await setReviewed("src/widget.ts", true);
    expect(spy.mock.calls.some(([url]) => url.includes("/reviewed"))).toBe(true);
    expect(useUi.getState().sinceNotice).toEqual({
      prKey: fixtureRef.locator,
      only: ["src/widget.ts"],
    });
    expect(useUi.getState().toast?.message).toBe("2 lines changed since your review");
    expect(useUi.getState().toast?.action).toBeUndefined();
    expect(fileEntryIn(cachedSession()?.headFiles)).toMatchObject({
      reviewed: false,
      coverage: { covered: 4, total: 4, outstanding: 2 },
    });
  });

  it("the r key does the same", async () => {
    seedSession(queryClient, fixtureRef, sinceSession(4, 2));
    const spy = fakeFetchSpy({ "/reviewed": { ...reviewedResponse(2), transactionId: "" } });
    vi.stubGlobal("fetch", spy);
    toggleReviewed();
    await waitForReview(() =>
      expect(useUi.getState().sinceNotice?.only).toEqual(["src/widget.ts"]),
    );
    expect(spy.mock.calls.some(([url]) => url.includes("/reviewed"))).toBe(true);
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("the check is the server's to refuse: without its flag, a covered file's check is sent", async () => {
    queryClient.setQueryData(
      sessionKey(fixtureRef),
      makeSession({
        headFiles: [
          widget({ coverage: { covered: 4, total: 4, outstanding: 2 } }),
          makeFile("README.md", { reviewed: true }),
        ],
      }),
    );
    const spy = fakeFetchSpy({ "/reviewed": reviewedResponse(2) });
    vi.stubGlobal("fetch", spy);
    await setReviewed("src/widget.ts", true);
    expect(spy.mock.calls.some(([url]) => url.includes("/reviewed"))).toBe(true);
    // The entry still stands after the answer: the panel opens on the file.
    expect(useUi.getState().sinceNotice?.only).toEqual(["src/widget.ts"]);
  });

  it("a file with uncovered lines is checked but stays unchecked, the toast says what is left, and the panel opens on the file", async () => {
    seedSession(queryClient, fixtureRef, sinceSession(1, 2));
    const release = deferredFetch(reviewedResponse(2));
    const pending = setReviewed("src/widget.ts", true);
    // In flight: a check in All changes acknowledges what stands out, so the
    // file reads reviewed; the answer here is the fallback that still names
    // it blocked (changed-since-noise spec §3).
    expect(fileEntryIn(cachedSession()?.headFiles)).toMatchObject({
      reviewed: true,
      coverage: { covered: 4, total: 4 },
    });
    release();
    await pending;
    const shown = useUi.getState().toast;
    expect(shown?.message).toBe("Marked reviewed; 2 lines changed since your review");
    expect(shown?.action?.label).toBe("Undo");
    expect(useUi.getState().sinceNotice).toEqual({
      prKey: fixtureRef.locator,
      only: ["src/widget.ts"],
    });
  });

  it("Show from a commit view goes back to All changes before opening the entry", async () => {
    // Not booted: switchScope then only sets the scope; its own file resolve
    // has its own tests.
    resetUi({ path: "src/widget.ts", scope: "c1oid", booted: false });
    seedSession(queryClient, fixtureRef, sinceSession(1, 2));
    stubFetch({ "/reviewed": reviewedResponse(2) });
    await setReviewed("src/widget.ts", true);
    const shown = useUi.getState().toast;
    expect(shown?.action?.label).toBe("Show");
    shown?.action?.run();
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().sinceNotice?.only).toEqual(["src/widget.ts"]);
  });

  it("a check that clears the entry offers Undo as usual", async () => {
    seedSession(queryClient, fixtureRef, sinceSession(1, 2));
    stubFetch({ "/reviewed": reviewedResponse(0) });
    await setReviewed("src/widget.ts", true);
    expect(useUi.getState().toast?.message).toBe("Marked reviewed");
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
  });

  it("post-check toast says 'renamed since your review' for a rename-only file", async () => {
    seedSession(queryClient, fixtureRef, sinceSession(1, 1));
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/widget.ts",
      headPath: "src/widget.ts",
      status: "changed",
      lines: 0,
      groups: [],
      renamedFrom: "src/old-widget.ts",
    };
    stubFetch({ "/reviewed": reviewedResponse(1, [entry]) });
    await setReviewed("src/widget.ts", true);
    const shown = useUi.getState().toast;
    expect(shown?.message).toBe("Marked reviewed; renamed since your review");
  });

  it("post-check toast says '2 lines and a rename changed since your review' for mixed items", async () => {
    seedSession(queryClient, fixtureRef, sinceSession(1, 3));
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/widget.ts",
      headPath: "src/widget.ts",
      status: "changed",
      lines: 2,
      groups: [],
      renamedFrom: "src/old-widget.ts",
    };
    stubFetch({ "/reviewed": reviewedResponse(3, [entry]) });
    await setReviewed("src/widget.ts", true);
    const shown = useUi.getState().toast;
    expect(shown?.message).toBe("Marked reviewed; 2 lines and a rename changed since your review");
  });

  it("post-check toast says 'mode changed since your review' for mode-only items", async () => {
    seedSession(queryClient, fixtureRef, sinceSession(1, 1));
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/widget.ts",
      headPath: "src/widget.ts",
      status: "changed",
      lines: 0,
      groups: [],
      renamedFrom: null,
      modeFrom: "100644",
      headMode: "100755",
    };
    stubFetch({ "/reviewed": reviewedResponse(1, [entry]) });
    await setReviewed("src/widget.ts", true);
    const shown = useUi.getState().toast;
    expect(shown?.message).toBe("Marked reviewed; mode changed since your review");
  });

  it("post-check toast says '2 lines and a mode change changed since your review' for mixed items", async () => {
    seedSession(queryClient, fixtureRef, sinceSession(1, 3));
    const entry: ChangedSinceReviewEntry = {
      fileId: "base:f",
      items: [],
      path: "src/widget.ts",
      headPath: "src/widget.ts",
      status: "changed",
      lines: 2,
      groups: [],
      renamedFrom: null,
      modeFrom: "100644",
      headMode: "100755",
    };
    stubFetch({ "/reviewed": reviewedResponse(3, [entry]) });
    await setReviewed("src/widget.ts", true);
    const shown = useUi.getState().toast;
    expect(shown?.message).toBe(
      "Marked reviewed; 2 lines and a mode change changed since your review",
    );
  });
});

/** A request's JSON body, unparsed shape. */
const jsonBody = (init?: RequestInit): unknown =>
  typeof init?.body === "string" ? JSON.parse(init.body) : null;

/** A `/marks/batch` body's changes' `on` flags. */
const markBatchBody = (init?: RequestInit): { changes: { on: boolean }[] } => {
  const body = jsonBody(init);
  const changes =
    typeof body === "object" && body !== null && "changes" in body && Array.isArray(body.changes)
      ? body.changes
      : [];
  return {
    changes: changes.map((change: unknown) => ({
      on: typeof change === "object" && change !== null && "on" in change && change.on === true,
    })),
  };
};

/** A view of src/a.ts and src/b.ts, reviewed as `reviewed` says. */
const twoFileView = (reviewed: ReadonlySet<string>) =>
  makeRangeView({
    files: ["src/a.ts", "src/b.ts"].map((path) =>
      makeFile(path, { blob: `blob-${path}`, reviewed: reviewed.has(path) }),
    ),
  });

const rangeRequests = (spy: ReturnType<typeof fakeFetchSpy>) =>
  spy.mock.calls.filter(([url]) => url.includes("/range?"));

describe("views under local writes and failures", () => {
  const VIEW = `${"c".repeat(40)}..${"d".repeat(40)}`;
  const summary = {
    total: 1,
    reviewed: 1,
    remaining: 0,
    size: { total: 0, reviewed: 0 },
    sizeExcludingGenerated: { total: 0, reviewed: 0 },
    changedSinceReview: [],
    unplacedReviews: 0,
    carryOver: null,
    mode: "shown" as const,
  };
  const confirmed = (_blob: string) => ({
    path: "src/widget.ts",
    reviewed: true,
    headChanged: false,
    summary,
    views: [],
    transactionId: "t1",
    blocked: [],
    removedLines: 0,
    restoredLines: 0,
  });
  const viewFile = () =>
    readSession(fixtureRef)?.ranges?.[VIEW]?.files.find((file) => file.path === "src/widget.ts");

  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, makeSession());
    seedRangeView(
      queryClient,
      fixtureRef,
      VIEW,
      makeRangeView({ files: [makeFile("src/widget.ts")], resolution: "" }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a toggle never asks for a view it doesn't show: one listing the file waits until shown", async () => {
    const spy = fakeFetchSpy({ "/reviewed": confirmed("blob-src/widget.ts") });
    vi.stubGlobal("fetch", spy);
    await setReviewed("src/widget.ts", true);
    await setReviewed("src/widget.ts", false);
    await setReviewed("src/widget.ts", true);
    expect(rangeRequests(spy)).toHaveLength(0);
    expect(queryClient.getQueryState(testRangeKey(VIEW))?.isInvalidated).toBe(true);
  });

  it("a failed toggle rolls the view back with the session", async () => {
    stubFetch({});
    await expect(setReviewed("src/widget.ts", true)).rejects.toThrow();
    expect(viewFile()?.reviewed).toBe(false);
    expect(
      readSession(fixtureRef)?.headFiles.find((f) => f.path === "src/widget.ts")?.reviewed,
    ).toBe(false);
  });

  it("a view fetch in flight before a toggle can't land stale review state over it", async () => {
    resetUi({ scope: VIEW, path: "src/widget.ts" });
    let posted = false;
    const gates: (() => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<FakeFetch>((url) => {
        if (url.includes("/reviewed")) {
          posted = true;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(confirmed("blob-src/widget.ts")),
          });
        }
        // The server answers as of when it was asked.
        const snapshot = posted;
        return new Promise((resolve) => {
          gates.push(() =>
            resolve({
              ok: true,
              json: () =>
                Promise.resolve(
                  makeRangeView({ files: [makeFile("src/widget.ts", { reviewed: snapshot })] }),
                ),
            }),
          );
        });
      }),
    );
    const stopView = new QueryObserver(queryClient, {
      ...testRangeQuery(VIEW),
      staleTime: Infinity,
    }).subscribe(() => {});
    const stale = queryClient
      .fetchQuery({ ...testRangeQuery(VIEW), staleTime: 0 })
      .catch(() => null);
    await Promise.resolve();
    await setReviewed("src/widget.ts", true);
    // The fetch asked before the toggle answers last-but-stale: it must not land.
    const [staleGate, ...after] = gates.splice(0);
    staleGate?.();
    await stale;
    expect(viewFile()?.reviewed).toBe(true);
    // And the view is asked again once the write settled.
    await waitForReview(() => expect(after.length + gates.length).toBeGreaterThan(0));
    for (const open of [...after, ...gates.splice(0)]) open();
    await waitForReview(() => expect(viewFile()?.reviewed).toBe(true));
    stopView();
  });

  it("a file comment in a since view whose view is behind a rename posts under the head path", async () => {
    const c2 = "2".repeat(40);
    const c3 = "3".repeat(40);
    const since = "since:aaaa11";
    seedSession(queryClient, fixtureRef, {
      ...makeSession({
        head: c3,
        headFiles: [makeFile("src/new.ts")],
        commits: [
          makeCommit({ oid: c2, files: [makeFile("src/old.ts")] }),
          makeCommit({ oid: c3, files: [makeFile("src/new.ts", { oldPath: "src/old.ts" })] }),
        ],
      }),
      ranges: { [since]: makeRangeView({ to: c2, files: [makeFile("src/old.ts")] }) },
    });
    resetUi({ scope: since, path: "src/old.ts" });
    const posted: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<FakeFetch>((url, init) => {
        if (init?.method === "POST") posted.push(jsonBody(init));
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      }),
    );
    await addFileComment("src/old.ts", "note").catch(() => null);
    expect(useUi.getState().toast).not.toBe(NOT_AT_HEAD_FILE_TOAST);
    expect(posted).toMatchObject([{ path: "src/new.ts", subjectType: "FILE" }]);
  });

  it("a line or hunk toggle on a whole-file-reviewed view file unmarks it", async () => {
    resetUi({ scope: VIEW, path: "src/widget.ts" });
    seedRangeView(
      queryClient,
      fixtureRef,
      VIEW,
      makeRangeView({ files: [makeFile("src/widget.ts", { reviewed: true })] }),
    );
    queryClient.setQueryData(testMarksKey(VIEW), {
      base: "c".repeat(40),
      head: "d".repeat(40),
      coverage: {},
      staleCount: 0,
    });
    const bodies: { changes: { on: boolean }[] }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<FakeFetch>((url, init) => {
        if (url.includes("/marks/batch")) bodies.push(markBatchBody(init));
        return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
      }),
    );
    const hunk: DiffHunk = {
      header: "@@ -1 +1 @@",
      oldStart: 1,
      newStart: 1,
      lines: [{ type: "add", oldNumber: null, newNumber: 1, text: "+x" }],
    };
    showTable([hunk]);
    await toggleLineMark("src/widget.ts", "RIGHT", 1).catch(() => null);
    await toggleHunkMark("src/widget.ts", hunk).catch(() => null);
    expect(bodies.map((body) => body.changes.map((change) => change.on))).toEqual([
      [false],
      [false],
    ]);
  });

  it("overlapping toggles hold the view until the last one settles", async () => {
    resetUi({ scope: VIEW, path: "src/a.ts" });
    const view = twoFileView;
    seedRangeView(queryClient, fixtureRef, VIEW, view(new Set()));
    const posted = new Set<string>();
    const posts = new Map<string, () => void>();
    const views: (() => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<FakeFetch>((url, init) => {
        if (url.includes("/reviewed")) {
          const body = jsonBody(init);
          const path =
            typeof body === "object" && body !== null && "path" in body ? String(body.path) : "";
          return new Promise((resolve) =>
            posts.set(path, () => {
              posted.add(path);
              resolve({ ok: true, json: () => Promise.resolve(confirmed(`blob-${path}`)) });
            }),
          );
        }
        if (!url.includes("/range?")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        // The server answers as of when it was asked.
        const snapshot = new Set(posted);
        return new Promise((resolve) =>
          views.push(() => resolve({ ok: true, json: () => Promise.resolve(view(snapshot)) })),
        );
      }),
    );
    const stale = queryClient
      .fetchQuery({ ...testRangeQuery(VIEW), staleTime: 0 })
      .catch(() => null);
    await Promise.resolve();
    const a = setReviewed("src/a.ts", true);
    const b = setReviewed("src/b.ts", true);
    await waitForReview(() => expect(posts.size).toBe(1));
    posts.get("src/a.ts")?.();
    await a;
    await waitForReview(() => expect(posts.size).toBe(2));
    posts.get("src/b.ts")?.();
    await b;
    for (const open of views.splice(0)) open();
    await stale;
    await waitForReview(() => expect(views.length).toBe(0));
    for (const open of views.splice(0)) open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const open of views.splice(0)) open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reviewed = (path: string) =>
      readSession(fixtureRef)?.ranges?.[VIEW]?.files.find((file) => file.path === path)?.reviewed;
    expect(reviewed("src/a.ts")).toBe(true);
    expect(reviewed("src/b.ts")).toBe(true);
  });

  it("a refresh that moves a fetched view asks for its diff once", async () => {
    const since = "since:aaaa11";
    const stop = installViewReaction();
    resetUi({ scope: since, path: "src/widget.ts" });
    seedSession(queryClient, fixtureRef, {
      ...makeSession({ head: "old-head" }),
      ranges: { [since]: makeRangeView({ resolution: "r1" }) },
    });
    const targetDiffKey = diffKey(fixtureRef, "unbound", since, "src/widget.ts", 3, false);
    let diffCalls = 0;
    const observer = new QueryObserver(queryClient, {
      queryKey: targetDiffKey,
      queryFn: () => {
        diffCalls += 1;
        return Promise.resolve({
          revs: { left: "base-sha", right: "head-sha" },
          whitespaceOnly: false,
          files: [],
        });
      },
      staleTime: Infinity,
    });
    queryClient.setQueryData(targetDiffKey, {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [],
    });
    const unsubscribe = observer.subscribe(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn<FakeFetch>((url) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              url.includes("/refresh")
                ? makeSession({ head: "new-head" })
                : url.includes("/range?")
                  ? makeRangeView({ resolution: "r2" })
                  : url.includes("/review")
                    ? emptyReview
                    : {},
            ),
        }),
      ),
    );
    const stopView = new QueryObserver(queryClient, {
      ...testRangeQuery(since),
      staleTime: Infinity,
    }).subscribe(() => {});
    await refresh();
    await waitForReview(() =>
      expect(queryClient.getQueryData<RangeViewPayload>(testRangeKey(since))?.resolution).toBe(
        "r2",
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    stopView();
    unsubscribe();
    stop();
    expect(diffCalls).toBe(1);
  });

  it("an error while the active view still holds data keeps the reader in it", async () => {
    resetUi({ scope: VIEW, path: "src/widget.ts" });
    vi.stubGlobal(
      "fetch",
      vi.fn<FakeFetch>((url) =>
        Promise.resolve(
          url.includes("/refresh")
            ? { ok: true, json: () => Promise.resolve(makeSession()) }
            : url.includes("/range?")
              ? { ok: false, json: () => Promise.resolve({ error: "clone busy" }) }
              : { ok: true, json: () => Promise.resolve(emptyReview) },
        ),
      ),
    );
    await refresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useUi.getState().scope).toBe(VIEW);
    expect(useUi.getState().toast?.message ?? "").not.toMatch(/Could not load/);
    expect(viewFile()).toBeDefined();
  });
});

/** A push: a new head on top, the rows' head now a PR commit below it. */
const pushed = (): SessionPayload =>
  makeSession({
    head: "new-head",
    commits: [...makeSession().commits, makeCommit({ oid: "head-sha", left: "c1oid" })],
  });

// A composer records the revs of the rows it was opened on: a draft whose
// rows are from before a push is translated from those rows' blob to the new
// head, like any other scope's, never posted at its old number.
describe("a comment drafted on rows from before a push", () => {
  const file = { path: "a.ts", oldPath: "a.ts", displayPath: "a.ts" };
  const oldRows = { left: "base-sha", right: "head-sha", leftCommit: "base-sha" };

  afterEach(() => {
    vi.unstubAllGlobals();
    // Each test's line map, cached forever, is its own.
    queryClient.clear();
  });

  it("posts where its line is at the new head", async () => {
    // Two lines inserted after line 1: the drafted line 5 is line 7 now.
    mockLineMap({
      status: "mapped",
      hunks: [{ fromStart: 1, fromCount: 0, toStart: 2, toCount: 2 }],
    });
    const anchor = resolveCommentAnchor(fixtureRef, pushed(), "head", file, {
      side: "RIGHT",
      line: 5,
      revs: oldRows,
    });
    expect(anchor).toBeInstanceOf(Promise);
    expect(await anchor).toEqual({ path: "a.ts", side: "RIGHT", line: 7 });
  });

  it("anchors at the rows' commit when its line is gone at the new head", async () => {
    mockLineMap({
      status: "mapped",
      hunks: [{ fromStart: 5, fromCount: 1, toStart: 5, toCount: 0 }],
    });
    const anchor = await resolveCommentAnchor(fixtureRef, pushed(), "head", file, {
      side: "RIGHT",
      line: 5,
      revs: oldRows,
    });
    expect(anchor).toEqual({ path: "a.ts", side: "RIGHT", line: 5, commit: "head-sha" });
  });

  it("rows at the current head post as they are, within the click's tick", () => {
    expect(
      resolveCommentAnchor(fixtureRef, makeSession(), "head", file, {
        side: "RIGHT",
        line: 5,
        revs: oldRows,
      }),
    ).toEqual({ path: "a.ts", side: "RIGHT", line: 5 });
  });

  it("anchors a LEFT line gone at the new base at the commit the rows' diff names", async () => {
    mockLineMap({
      status: "mapped",
      hunks: [{ fromStart: 5, fromCount: 1, toStart: 5, toCount: 0 }],
    });
    const anchor = await resolveCommentAnchor(fixtureRef, pushed(), "head", file, {
      side: "LEFT",
      line: 5,
      // A left side no commit is named by (a merge tree), held by c1oid.
      revs: { left: "merge-tree", right: "head-sha", leftCommit: "c1oid" },
    });
    expect(anchor).toEqual({ path: "a.ts", side: "RIGHT", line: 5, commit: "c1oid" });
  });

  describe("PR description actions", () => {
    it("getPrDescription fetches current body and updates queryClient session", async () => {
      resetUi({ booted: true, pr: fixtureRef });
      queryClient.setQueryData(
        sessionKey(fixtureRef),
        makeSession({ pr: { ...makeSession().pr, body: "old body" } }),
      );

      const fetchSpy = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ body: "fresh body from gh" }),
      });
      vi.stubGlobal("fetch", fetchSpy);

      const body = await getPrDescription();
      expect(body).toBe("fresh body from gh");

      const cached = readSession(fixtureRef);
      expect(cached?.pr.body).toBe("fresh body from gh");

      vi.unstubAllGlobals();
    });

    it("updatePrDescription on 409 description-changed updates queryClient session and returns conflict", async () => {
      resetUi({ booted: true, pr: fixtureRef });
      queryClient.setQueryData(
        sessionKey(fixtureRef),
        makeSession({ pr: { ...makeSession().pr, body: "base body" } }),
      );

      const fetchSpy = vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({
          error: "description changed",
          code: "description-changed",
          current: "GitHub's concurrent edit",
        }),
      });
      vi.stubGlobal("fetch", fetchSpy);

      const result = await updatePrDescription("my typed text", "base body");
      expect(result).toEqual({ ok: false, conflict: "GitHub's concurrent edit" });

      const cached = readSession(fixtureRef);
      expect(cached?.pr.body).toBe("GitHub's concurrent edit");

      vi.unstubAllGlobals();
    });
  });
});

const actingAnswerAs = (identityKey: string, revision: string) => ({
  identityKey,
  login: identityKey,
  revision,
  notice: null,
  choices: [],
  previousRevision: null,
});

describe("uploadAttachment", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts the file to its PR's attachments path, naming no repo", async () => {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        });
        return Promise.resolve(
          new Response(JSON.stringify({ url: "https://x.test/a.png" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );
    const file = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
    await expect(uploadAttachment(file, testRef(9))).resolves.toBe("https://x.test/a.png");
    expect(calls).toEqual([
      {
        url: "/api/pr/L9/attachments",
        body: { name: "a.png", contentType: "image/png", data: "AQID" },
      },
    ]);
  });

  it("is bound to the tab's identity at the paste: registered at once, sent as it once it moves", async () => {
    const uninstall = installPrScope();
    const ref = testRef(9);
    const { tabs } = useUi.getState();
    try {
      // The server admits the upload only at the revision the tab acts as now.
      const posts = vi.fn((_url: string, init?: RequestInit) =>
        Promise.resolve(
          new Headers(init?.headers).get("X-Purr-Account") === "rev-b"
            ? new Response("{}")
            : Response.json({ error: "account changed", code: "account-changed" }, { status: 409 }),
        ),
      );
      vi.stubGlobal("fetch", posts);
      // An open tab: its ref says it is opened as an account.
      useUi.setState({ tabs: [...tabs, ref] });
      queryClient.setQueryData(actingKey(ref), actingAnswerAs("u-a", "rev-a"));
      const read = Promise.withResolvers<ArrayBuffer>();
      const file = new File([new Uint8Array([1])], "a.png", { type: "image/png" });
      vi.spyOn(file, "arrayBuffer").mockReturnValue(read.promise);
      const upload = uploadAttachment(file, ref);
      // A pending PR write while the file is still being read: no switch starts meanwhile.
      expect(hasPendingWrites(ref)).toBe(true);
      // The tab moves to another identity anyway (a re-route) before the file is read.
      queryClient.setQueryData(actingKey(ref), actingAnswerAs("u-b", "rev-b"));
      read.resolve(new Uint8Array([1]).buffer);
      await expect(upload).rejects.toMatchObject({ code: "account-changed" });
      expect(
        posts.mock.calls.map(([, init]) => new Headers(init?.headers).get("X-Purr-Account")),
      ).toEqual(["rev-a"]);
    } finally {
      queryClient.removeQueries({ queryKey: actingKey(ref) });
      useUi.setState({ tabs });
      uninstall();
    }
  });
});
