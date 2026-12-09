import { runSessionRefresh } from "./sessionMutations.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  SNAPSHOT_BINDING_ROUTES,
  type CheckAnnotationPayload,
  type DependencyInsightPayload,
  type DependencyScreenPayload,
  type MergeOperationView,
  type MergeReadPayload,
  type PrRefPayload,
} from "@purr/api-types";

import {
  fixtureRef,
  makeRangeView,
  makeSearchResponse,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { createProductionHarness } from "../test/productionHarness.tsx";
import { dependencyItem } from "../test/dependencyFixtures.tsx";
import { defineQuery } from "./define.ts";
import { queryClient } from "../queryClient.ts";
import { installViewReaction, refreshMovedScope } from "../lib/viewReaction.ts";
import { resetMergeOperationsForTests, settleMergeOperation } from "../lib/mergeOperations.ts";
import { FileAnnotationsProvider } from "../components/FileAnnotations.tsx";

// Bound definitions from earlier areas
import { bulkDiffQuery, diffQuery, diffShapeQuery, excerptQuery } from "./diff.ts";
import { patchQuery } from "./patch.ts";
import { opCommentProjectionQuery, scopeOpsQuery } from "./ops.ts";
import { symbolsQuery } from "./symbols.ts";
import {
  moveComparisonQuery,
  movedSinceReviewComparisonQuery,
  movedSinceReviewQuery,
  movesQuery,
} from "./moves.ts";
import { rangeViewQuery } from "./range.ts";
import { marksQuery } from "./marks.ts";
import { fileBlameQuery } from "./blame.ts";
import { lineMapQuery } from "./linemap.ts";
import { blobLinesQuery } from "./lines.ts";
import { historyQuery } from "./history.ts";
import { prBlobQuery } from "./blob.ts";
import { commitDetailQuery, commitDiffQuery, nextCommitQuery } from "./commits.ts";
import { notesQuery } from "./notes.ts";
import { commitChecksQuery } from "./commitChecks.ts";
import { lineHistoryQuery, lineHistoryStepQuery } from "./lineHistory.ts";
import { highlightQuery } from "./highlight.ts";

// 4e definitions and accessors
import { mergeBoxQuery, mergeOperationsQuery, useMergeBox, useMergeOperations } from "./merge.ts";
import {
  dependencyChangesQuery,
  dependencyInsightQuery,
  dependencyScreenBatchQuery,
  retryDependencyInsight,
  useDependencyScreens,
} from "./dependencies.ts";
import { checkAnnotationsQuery, useCheckAnnotations } from "./checkAnnotations.ts";
import { searchQuery, useSearch } from "./search.ts";
import { mentionableQuery } from "./mentions.ts";
import { userProfileQuery } from "./userProfile.ts";
import { bootQuery } from "./boot.ts";
import { recentPrsQuery } from "./recentPrs.ts";
import { prSearchQuery } from "./prSearch.ts";
import { browsePrsQuery } from "./browsePrs.ts";
import {
  bootKey,
  browseKey,
  browsePrefix,
  checkAnnotationsDisabledKey,
  checkAnnotationsKey,
  dependencyChangesDisabledKey,
  dependencyChangesKey,
  dependencyInsightKey,
  keyScope,
  mentionableKey,
  mergeBoxKey,
  mergeOperationsKey,
  prKey,
  prSearchKey,
  rangeViewKey,
  recentPrsKey,
  searchDisabledKey,
  searchKey,
  sessionKey,
  userProfileKey,
  type SearchParams,
} from "./keys.ts";
import { sessionQuery } from "./session.ts";
import { definitionQuery, useDefinition } from "./definition.ts";
import { rabbitHoleQuery } from "./rabbitHole.ts";
import {
  dequeueFromMergeQueue,
  disableAutoMerge,
  enableAutoMerge,
  jumpToAnnotation,
  refreshPr,
} from "../actions.ts";
import { useImageUrlResolver } from "../queries.ts";
import { useUi } from "../store.ts";

const pr: PrRefPayload = fixtureRef;

const toUrlString = (url: string | URL | Request): string =>
  typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;

const createWrapper = (client: QueryClient) => {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
};

const makeMergeOp = (overrides?: Partial<MergeOperationView>): MergeOperationView => ({
  opId: "op-1",
  prKey: `${pr.owner}/${pr.repo}#${pr.number}`,
  revision: "r1",
  clientToken: "tok-1",
  state: "merged",
  origin: "ours",
  startedAt: new Date().toISOString(),
  requested: { action: "merge", bypass: false },
  target: "main",
  layers: null,
  acked: false,
  ...overrides,
});

const defaultSearchParams: SearchParams = {
  q: "needle",
  mode: "diff",
  ctx: 3,
  scope: "head",
  path: null,
  hideWhitespace: false,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  queryClient.clear();
});

describe("merge, dependencies, search, browse, and global queries", () => {
  beforeEach(() => {
    queryClient.clear();
    resetMergeOperationsForTests();
    resetUi({
      pr,
      tabs: [pr],
      scope: "head",
      path: "f",
      booted: true,
      routeSettled: true,
      showDependencyInsights: true,
    });
  });

  describe("C2-route-list-check-throws table test", () => {
    const boundDefinitions: Array<{
      name: string;
      route: string;
      def: {
        meta?: {
          route?: string;
          snapshotId?: string;
          class?: "snapshot" | "resolution" | "live" | "on-demand";
          account?: "viewer" | "github" | "local";
        };
      };
    }> = [
      {
        name: "diffQuery",
        route: "GET diff",
        def: diffQuery(fixtureRef, "snap-1", "head", "src/file.ts", 3, false),
      },
      {
        name: "diffShapeQuery",
        route: "GET shape",
        def: diffShapeQuery(fixtureRef, "snap-1", "head", "c1", false),
      },
      {
        name: "bulkDiffQuery",
        route: "POST diff/bulk",
        def: bulkDiffQuery(fixtureRef, "snap-1", "head", 3, false),
      },
      {
        name: "excerptQuery",
        route: "GET diff",
        def: excerptQuery(fixtureRef, "snap-1", "src/file.ts"),
      },
      {
        name: "movesQuery",
        route: "GET moves",
        def: movesQuery(fixtureRef, "snap-1", "head"),
      },
      {
        name: "moveComparisonQuery",
        route: "GET moves/compare",
        def: moveComparisonQuery(fixtureRef, "snap-1", "m1", "head", "c1", "c2"),
      },
      {
        name: "movedSinceReviewQuery",
        route: "GET moves/since-review",
        def: movedSinceReviewQuery(fixtureRef, "snap-1"),
      },
      {
        name: "movedSinceReviewComparisonQuery",
        route: "GET moves/since-review/compare",
        def: movedSinceReviewComparisonQuery(fixtureRef, "snap-1", "m1"),
      },
      {
        name: "rangeViewQuery",
        route: "GET range",
        def: rangeViewQuery(fixtureRef, "snap-1", "head", "shown"),
      },
      {
        name: "marksQuery",
        route: "GET marks",
        def: marksQuery(fixtureRef, "snap-1", "head", "shown"),
      },
      {
        name: "fileBlameQuery",
        route: "GET blame",
        def: fileBlameQuery(fixtureRef, "snap-1", "src/file.ts", "c1", true),
      },
      {
        name: "lineMapQuery",
        route: "GET linemap",
        def: lineMapQuery(
          fixtureRef,
          "snap-1",
          { rev: "c1", path: "a.ts" },
          { rev: "c2", path: "b.ts" },
        ),
      },
      {
        name: "blobLinesQuery",
        route: "GET lines",
        def: blobLinesQuery(fixtureRef, "snap-1", "c1", "src/file.ts", 1, 10),
      },
      {
        name: "historyQuery",
        route: "GET history",
        def: historyQuery(fixtureRef, "snap-1", "src/file.ts", "c1"),
      },
      {
        name: "prBlobQuery",
        route: "GET blob",
        def: prBlobQuery(fixtureRef, "snap-1", "src/file.ts", "c1"),
      },
      {
        name: "nextCommitQuery",
        route: "GET commit/next",
        def: nextCommitQuery(fixtureRef, "snap-1", "c1"),
      },
      {
        name: "commitDetailQuery",
        route: "GET commit",
        def: commitDetailQuery(fixtureRef, "snap-1", "c1"),
      },
      {
        name: "commitDiffQuery",
        route: "GET commit/diff",
        def: commitDiffQuery(fixtureRef, "snap-1", "c1", "a.ts", false, "first"),
      },
      {
        name: "notesQuery",
        route: "GET notes",
        def: notesQuery(fixtureRef, "snap-1"),
      },
      {
        name: "commitChecksQuery",
        route: "GET commit-checks",
        def: commitChecksQuery(fixtureRef, "snap-1"),
      },
      {
        name: "lineHistoryStepQuery",
        route: "GET line-history",
        def: lineHistoryStepQuery(fixtureRef, "snap-1", "w1", false, 0, "c1"),
      },
      {
        name: "lineHistoryQuery",
        route: "GET line-history",
        def: lineHistoryQuery(
          fixtureRef,
          "snap-1",
          { rev: "c1", path: "a.ts", line: 1, side: "RIGHT" },
          { deep: false, ws: false, ignored: false },
          0,
          "w1",
        ),
      },
      {
        name: "searchQuery",
        route: "GET search",
        def: searchQuery(fixtureRef, "snap-1", defaultSearchParams),
      },
      {
        name: "definitionQuery",
        route: "GET definition",
        def: definitionQuery(fixtureRef, "snap-1", {
          commit: "head",
          scope: "head",
          side: "RIGHT",
          path: "src/file.ts",
          line: 1,
          column: 0,
        }),
      },
      {
        name: "rabbitHoleQuery",
        route: "GET rabbit-hole",
        def: rabbitHoleQuery(fixtureRef, "snap-1", {
          commit: "head",
          scope: "head",
          side: "RIGHT",
          path: "src/file.ts",
          line: 1,
          column: 0,
        }),
      },
      {
        name: "checkAnnotationsQuery",
        route: "GET annotations",
        def: checkAnnotationsQuery(fixtureRef, "snap-1", "head"),
      },
      {
        name: "dependencyChangesQuery",
        route: "GET dependencies",
        def: dependencyChangesQuery(fixtureRef, "snap-1", "head", "c1", "c2"),
      },
      {
        name: "patchQuery",
        route: "GET patch",
        def: patchQuery(fixtureRef, "snap-1", "head", "src/file.ts"),
      },
      {
        name: "scopeOpsQuery",
        route: "GET ops",
        def: scopeOpsQuery(fixtureRef, "snap-1", "head", "shown"),
      },
      {
        name: "opCommentProjectionQuery",
        route: "GET ops/comment-projection",
        def: opCommentProjectionQuery(
          fixtureRef,
          "snap-1",
          "head",
          "op-1",
          "src/file.ts",
          "RIGHT",
          1,
        ),
      },
      {
        name: "symbolsQuery",
        route: "GET symbols",
        def: symbolsQuery(fixtureRef, "snap-1", "head", "src/file.ts", "shown"),
      },
    ];

    it.each(boundDefinitions)(
      "$name declares route $route in SNAPSHOT_BINDING_ROUTES and throws on unbound route",
      ({ route, def }) => {
        expect(def.meta?.route).toBe(route);
        expect(SNAPSHOT_BINDING_ROUTES.has(route)).toBe(true);
        expect(def.meta?.snapshotId).toBe("snap-1");

        expect(() =>
          defineQuery({
            class: def.meta?.class ?? "snapshot",
            account: def.meta?.account ?? "local",
            snapshotId: "snap-1",
            route: "GET invalid/unbound-route",
            queryKey: ["test", "unbound"] as const,
            queryFn: () => Promise.resolve("bad"),
          }),
        ).toThrow(/not a snapshot binding route/i);

        expect(() =>
          defineQuery({
            class: def.meta?.class ?? "snapshot",
            account: def.meta?.account ?? "local",
            snapshotId: "snap-1",
            queryKey: ["test", "no-route"] as const,
            queryFn: () => Promise.resolve("bad"),
          }),
        ).toThrow(/not a snapshot binding route/i);
      },
    );

    it("highlightQuery declares route GET highlight in SNAPSHOT_BINDING_ROUTES", () => {
      const hDef = highlightQuery(fixtureRef, "blob-1", "rev-1", "src/file.ts");
      expect(hDef.meta?.route).toBe("GET highlight");
      expect(SNAPSHOT_BINDING_ROUTES.has(hDef.meta?.route ?? "")).toBe(true);
    });

    it("manifest coverage: every route in SNAPSHOT_BINDING_ROUTES is covered", () => {
      const coveredRoutes = new Set<string>();
      for (const entry of boundDefinitions) {
        if (entry.route) coveredRoutes.add(entry.route);
      }
      coveredRoutes.add(sessionQuery(fixtureRef).meta?.route ?? "");
      coveredRoutes.add(highlightQuery(fixtureRef, "b", "r", "p").meta?.route ?? "");
      coveredRoutes.add("POST highlight/bulk");
      coveredRoutes.add("GET raw");
      // A write, not a query: sent by `toggleOpStepReviewed` with `?snapshot=` (ScopeOpsSublist.test.tsx).
      coveredRoutes.add("POST ops/review");

      for (const route of SNAPSHOT_BINDING_ROUTES) {
        expect(coveredRoutes.has(route), `missing binding route in coverage: ${route}`).toBe(true);
      }
    });

    it("session definition: bootstrap sends no snapshot parameter, refetch sends cached pin", async () => {
      const urls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL | Request) => {
          urls.push(toUrlString(url));
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => makeSession({ snapshotId: "A" }),
          };
        }),
      );

      // 1. Bootstrap: no cached session -> no snapshot parameter sent
      queryClient.clear();
      expect(queryClient.getQueryData(sessionQuery(pr).queryKey)).toBeUndefined();
      await queryClient.fetchQuery({ ...sessionQuery(pr), staleTime: 0 });
      const bootstrapUrl = new URL(urls[0]!, "http://localhost");
      expect(bootstrapUrl.searchParams.has("snapshot")).toBe(false);

      // 2. Refetch: session with pin 'A' in cache -> sends snapshot=A
      urls.length = 0;
      expect(queryClient.getQueryData(sessionQuery(pr).queryKey)?.snapshotId).toBe("A");
      await queryClient.fetchQuery({ ...sessionQuery(pr), staleTime: 0 });
      const refetchUrl = new URL(urls[0]!, "http://localhost");
      expect(refetchUrl.searchParams.get("snapshot")).toBe("A");
    });
  });

  describe("dependency screens stability and annotation jump cache isolation", () => {
    it("dependency screens lookup is stable on an unrelated parent render", () => {
      const items = [dependencyItem({ origin: "lockfile" })];
      queryClient.setQueryData(dependencyScreenBatchQuery(pr, items).queryKey, {
        screens: [{ signals: [], unavailable: [] }],
      });
      const r = renderHook(() => useDependencyScreens(items), {
        wrapper: createWrapper(queryClient),
      });
      const before = r.result.current.screenState;
      r.rerender();
      expect(r.result.current.screenState).toBe(before);
    });

    it("annotation jump does not consume a legacy unbound cache entry before session load", () => {
      const annotation: CheckAnnotationPayload = {
        id: "a",
        checkKey: "c",
        checkName: "CI",
        workflowName: "CI",
        checkUrl: null,
        path: "f",
        startLine: 9,
        endLine: 9,
        startColumn: null,
        endColumn: null,
        level: "WARNING",
        message: "m",
        title: null,
        rawDetails: null,
      };
      queryClient.setQueryData(checkAnnotationsQuery(pr, "unbound", "head").queryKey, {
        scope: "head",
        view: "h",
        head: "h",
        items: [],
        runs: [],
        truncated: [],
        loading: false,
      });
      jumpToAnnotation(annotation);
      expect(useUi.getState().focusLine).not.toBe("RIGHT:9");
    });

    it("loaded annotation jump uses the current pin", () => {
      queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
      queryClient.setQueryData(checkAnnotationsQuery(pr, "A", "head").queryKey, {
        scope: "head",
        view: "h",
        head: "h",
        items: [],
        runs: [],
        truncated: [],
        loading: false,
      });
      const annotation: CheckAnnotationPayload = {
        id: "a",
        checkKey: "c",
        checkName: "CI",
        workflowName: "CI",
        checkUrl: null,
        path: "f",
        startLine: 9,
        endLine: 9,
        startColumn: null,
        endColumn: null,
        level: "WARNING",
        message: "m",
        title: null,
        rawDetails: null,
      };
      jumpToAnnotation(annotation);
      expect(useUi.getState().focusLine).toBe("RIGHT:9");
    });

    it("merge-operation reader settles into its rendering client", async () => {
      const op = {
        opId: "review-op",
        prKey: prKey(pr),
        revision: "r1",
        clientToken: "t",
        state: "merged" as const,
        origin: "ours" as const,
        startedAt: new Date().toISOString(),
        requested: { action: "merge" as const, bypass: false },
        target: "main",
        layers: null,
        acked: true,
      };
      const box = mergeBoxQuery(pr);
      queryClient.setQueryData(box.queryKey, { box: null, boxError: null, operations: [] });
      queryClient.setQueryData(mergeOperationsQuery(pr).queryKey, { operations: [op] });
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise(() => {})),
      );

      renderHook(() => useMergeOperations({ open: false }), {
        wrapper: createWrapper(queryClient),
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(queryClient.getQueryState(box.queryKey)?.isInvalidated).toBe(true);
    });

    it("keyScope decodes supported live and disabled shapes", () => {
      expect(keyScope(searchKey(pr, "A", { ...defaultSearchParams, scope: "since:aaaa" }))).toBe(
        "since:aaaa",
      );
      expect(keyScope(searchDisabledKey())).toBeNull();
      expect(keyScope(checkAnnotationsKey(pr, "A", "since:aaaa"))).toBe("since:aaaa");
      expect(keyScope(checkAnnotationsDisabledKey("since:aaaa"))).toBe("since:aaaa");
      expect(keyScope(dependencyChangesKey(pr, "A", "since:aaaa", "b", "h"))).toBe("since:aaaa");
      expect(keyScope(dependencyChangesDisabledKey("since:aaaa"))).toBe("since:aaaa");
    });

    it("search follows whitespace and Refresh without cache mixing", async () => {
      queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
      const urls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL | Request) => {
          urls.push(toUrlString(url));
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => makeSearchResponse([]),
          };
        }),
      );

      const r = renderHook(({ params }) => useSearch(params, true), {
        wrapper: createWrapper(queryClient),
        initialProps: { params: defaultSearchParams },
      });
      await waitFor(() => expect(r.result.current.isSuccess).toBe(true));

      r.rerender({ params: { ...defaultSearchParams, hideWhitespace: true } });
      await waitFor(() => expect(urls.some((u) => u.includes("ws=hide"))).toBe(true));

      await act(async () => {
        queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "B" }));
      });
      await waitFor(() => expect(urls.some((u) => u.includes("snapshot=B"))).toBe(true));

      expect(urls.filter((u) => u.includes("/search"))).toHaveLength(3);
    });

    it("accepted range resolution re-asks active search", async () => {
      const scope = "since:aaaa";
      resetUi({ pr, scope, booted: true, routeSettled: true });
      queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
      queryClient.setQueryData(
        rangeViewKey(pr, "A", scope, "shown"),
        makeRangeView({ resolution: "R1" }),
      );
      const stop = installViewReaction();
      let calls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          calls++;
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => makeSearchResponse([]),
          };
        }),
      );

      const r = renderHook(() => useSearch({ ...defaultSearchParams, scope }, true), {
        wrapper: createWrapper(queryClient),
      });
      await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
      const before = calls;

      await act(async () => {
        queryClient.setQueryData(
          rangeViewKey(pr, "A", scope, "shown"),
          makeRangeView({ resolution: "R2" }),
        );
      });
      await waitFor(() => expect(calls).toBeGreaterThan(before));
      stop();
    });

    it("a commit tab searches its commit through the repository route, keeping the previous results while the next query loads", async () => {
      queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
      useUi.setState({
        activeCommit: { owner: "octo", repo: "other", oid: "c0ffee", parent: "p2", tab: "t1" },
      });
      const urls: string[] = [];
      let release: (() => void) | null = null;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL | Request) => {
          const href = toUrlString(url);
          urls.push(href);
          if (href.includes("q=second")) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => makeSearchResponse([]),
          };
        }),
      );

      const r = renderHook(({ params }) => useSearch(params, true), {
        wrapper: createWrapper(queryClient),
        initialProps: {
          params: { ...defaultSearchParams, q: "first", scope: "since:abc", path: "src/" },
        },
      });
      await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
      const url = new URL(urls[0]!, "http://localhost");
      expect(url.pathname).toBe("/api/repos/octo/other/search");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        rev: "c0ffee",
        parent: "p2",
        q: "first",
        mode: "diff",
        path: "src/",
      });
      expect(urls.some((u) => u.includes("/api/pr/"))).toBe(false);

      r.rerender({
        params: { ...defaultSearchParams, q: "second", scope: "since:abc", path: "src/" },
      });
      await waitFor(() => expect(urls.some((u) => u.includes("q=second"))).toBe(true));
      expect(r.result.current.isPlaceholderData).toBe(true);
      await act(async () => {
        release?.();
      });
      await waitFor(() => expect(r.result.current.isPlaceholderData).toBe(false));
    });

    it("a commit tab on its first parent sends no parent; leaving it returns to the PR route", async () => {
      queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
      useUi.setState({
        activeCommit: { owner: "octo", repo: "purr", oid: "c0ffee", tab: "t1" },
      });
      const urls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL | Request) => {
          urls.push(toUrlString(url));
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => makeSearchResponse([]),
          };
        }),
      );
      const r = renderHook(() => useSearch({ ...defaultSearchParams, mode: "repo" }, true), {
        wrapper: createWrapper(queryClient),
      });
      await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
      const commitUrl = new URL(urls[0]!, "http://localhost");
      expect(commitUrl.pathname).toBe("/api/repos/octo/purr/search");
      expect(commitUrl.searchParams.has("parent")).toBe(false);

      await act(async () => {
        useUi.setState({ activeCommit: null });
      });
      await waitFor(() =>
        expect(urls.some((u) => u.startsWith("/api/pr/octo/purr/7/search"))).toBe(true),
      );
    });

    it("definition lookups take the PR route in the PR's repository and the repository route elsewhere", async () => {
      queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
      const urls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL | Request) => {
          urls.push(toUrlString(url));
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ name: "x", complete: true, candidates: [] }),
          };
        }),
      );
      const base = { commit: "c1", scope: "head", path: "a.ts", line: 2, column: 4 };
      const r = renderHook(({ p }) => useDefinition(p), {
        wrapper: createWrapper(queryClient),
        initialProps: { p: { ...base, owner: "octo", repo: "purr" } as typeof base },
      });
      await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
      expect(urls.at(-1)).toMatch(/^\/api\/pr\/octo\/purr\/7\/definition\?/);

      // A file of another repository, opened beside the PR.
      r.rerender({ p: { ...base, owner: "octo", repo: "lib" } as typeof base });
      await waitFor(() => expect(urls.at(-1)).toMatch(/^\/api\/repos\/octo\/lib\/definition\?/));

      // A commit tab: its repository, with the diff's commit and parent.
      await act(async () => {
        useUi.setState({
          activeCommit: { owner: "octo", repo: "purr", oid: "c0ffee", parent: "p2", tab: "t1" },
        });
      });
      r.rerender({
        p: { ...base, commit: "p2", side: "LEFT", diffOid: "c0ffee", parent: "p2" } as typeof base,
      });
      await waitFor(() => expect(urls.at(-1)).toMatch(/^\/api\/repos\/octo\/purr\/definition\?/));
      const url = new URL(urls.at(-1)!, "http://localhost");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        rev: "p2",
        side: "LEFT",
        path: "a.ts",
        line: "2",
        column: "4",
        diffOid: "c0ffee",
        parent: "p2",
      });
    });

    it.each(["search", "annotations"])("%s waits for a session pin", async (kind) => {
      const urls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string | URL | Request) => {
          urls.push(toUrlString(url));
          return new Promise(() => {});
        }),
      );

      renderHook(
        () => (kind === "search" ? useSearch(defaultSearchParams, true) : useCheckAnnotations()),
        {
          wrapper: createWrapper(queryClient),
        },
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(urls.filter((u) => u.includes("/search") || u.includes("/annotations"))).toEqual([]);
    });

    it("FileAnnotations manifest reader uses the canonical insight definition", () => {
      const session = makeSession({ snapshotId: "A" });
      const item = dependencyItem({ origin: "manifest" });
      queryClient.setQueryData(sessionQuery(pr).queryKey, session);
      queryClient.setQueryData(dependencyChangesKey(pr, "A", "head", session.base, session.head), {
        scope: "head",
        view: session.head,
        items: [item],
        notes: [],
      });
      queryClient.setQueryData(checkAnnotationsKey(pr, "A", "head"), {
        scope: "head",
        view: session.head,
        head: session.head,
        items: [],
        runs: [],
        truncated: [],
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise(() => {})),
      );

      render(createElement(FileAnnotationsProvider, { scope: "head", children: null }), {
        wrapper: createWrapper(queryClient),
      });

      const def = dependencyInsightQuery(item.lookup!, item.previousLookup, { ref: pr });
      const q = queryClient.getQueryCache().find({ queryKey: def.queryKey });
      expect(q?.meta).toMatchObject({ class: "on-demand", account: "github" });
    });

    it("dependency screen equal-data refetch preserves the lookup reference and render count", async () => {
      const items = [dependencyItem({ origin: "lockfile" })];
      const def = dependencyScreenBatchQuery(pr, items);
      const data: DependencyScreenPayload = { screens: [{ signals: [], unavailable: [] }] };
      queryClient.setQueryData(def.queryKey, data);

      let finish!: (value: unknown) => void;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        ),
      );
      let renders = 0;

      const r = renderHook(
        () => {
          renders++;
          return useDependencyScreens(items);
        },
        { wrapper: createWrapper(queryClient) },
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const before = r.result.current.screenState;
      const count = renders;

      let fetchPromise!: Promise<unknown>;
      await act(async () => {
        fetchPromise = queryClient.fetchQuery({ ...def, staleTime: 0 }).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(renders).toBe(count);

      await act(async () => {
        finish({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => JSON.parse(JSON.stringify(data)),
        });
        await fetchPromise;
        await new Promise((resolve) => setTimeout(resolve, 10));
      });

      expect(renders).toBe(count);
      expect(r.result.current.screenState).toBe(before);
    });

    it("session refetch actually sends its cached pin", async () => {
      queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
      const urls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL | Request) => {
          urls.push(toUrlString(url));
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => makeSession({ snapshotId: "A" }),
          };
        }),
      );

      await queryClient.fetchQuery({ ...sessionQuery(pr), staleTime: 0 });
      const sessionUrl = urls.find((u) => u.includes("/session"));
      expect(new URL(sessionUrl!, "http://localhost").searchParams.get("snapshot")).toBe("A");
    });

    it("annotations observer moves to the new pin on Refresh", async () => {
      queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
      for (const sid of ["A", "B"]) {
        queryClient.setQueryData(checkAnnotationsQuery(pr, sid, "head").queryKey, {
          scope: "head",
          view: sid,
          head: sid,
          items: [],
          runs: [],
          truncated: [],
          loading: false,
        });
      }

      const r = renderHook(() => useCheckAnnotations("head"), {
        wrapper: createWrapper(queryClient),
      });
      expect(r.result.current.data?.head).toBe("A");

      await act(async () => {
        await runSessionRefresh(queryClient, pr, async () => makeSession({ snapshotId: "B" }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      await waitFor(() => expect(r.result.current.data?.head).toBe("B"));
    });

    it("relative PR image URLs carry the pinned snapshot on the raw route", () => {
      queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
      const r = renderHook(() => useImageUrlResolver(), { wrapper: createWrapper(queryClient) });
      const url = new URL(r.result.current("./image.png"), "http://localhost");
      expect(url.searchParams.get("snapshot")).toBe("A");
    });

    it("boot-host image resolver observes updates without bootstrapping", async () => {
      const fetchMock = vi.fn(() => new Promise(() => {}));
      vi.stubGlobal("fetch", fetchMock);

      queryClient.setQueryData(bootQuery().queryKey, {
        host: "github.com",
        initialPr: null,
        currentRepo: null,
        viewer: "octocat",
        historyPolicy: "eager",
      });
      const r = renderHook(() => useImageUrlResolver(), { wrapper: createWrapper(queryClient) });

      const asset = "https://acme.ghe.com/user-attachments/assets/id";
      expect(r.result.current(asset)).toBe(asset);

      await act(async () => {
        queryClient.setQueryData(bootQuery().queryKey, {
          host: "acme.ghe.com",
          initialPr: null,
          currentRepo: null,
          viewer: "octocat",
          historyPolicy: "eager",
        });
        await new Promise((res) => setTimeout(res, 0));
      });

      expect(r.result.current(asset)).toContain("/api/asset-proxy?");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("Search: session adoption and resolution reaction", () => {
    it("session adoption without snapshot change does NOT invalidate search", () => {
      const initialSession = makeSession({ snapshotId: "snap-1" });
      queryClient.setQueryData(sessionKey(pr), initialSession);

      const key = searchKey(pr, "snap-1", defaultSearchParams);
      queryClient.setQueryData(key, makeSearchResponse([]));
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);

      const def = sessionQuery(pr);
      act(() => {
        def.meta?.onAdopt?.({
          prev: initialSession,
          next: initialSession,
          attempt: { undoIntentToken: 1, modeGen: 1 },
        });
      });

      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    });

    it("scope resolution change in viewReaction DOES invalidate search", () => {
      const client = queryClient;
      client.clear();
      client.setQueryData(sessionKey(pr), makeSession({ snapshotId: "snap-1" }));

      const key = searchKey(pr, "snap-1", defaultSearchParams);
      client.setQueryData(key, makeSearchResponse([]));
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);

      act(() => {
        refreshMovedScope(`${pr.owner}/${pr.repo}#${pr.number}`, "head", "snap-1");
      });

      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      client.clear();
    });
  });

  describe("Check annotations: refresh invalidation", () => {
    it("refreshPr does NOT explicitly invalidate checkAnnotationsPrefix on old snapshot", async () => {
      queryClient.clear();
      const oldSession = makeSession({ snapshotId: "snap-old" });
      const newSession = makeSession({ snapshotId: "snap-new" });
      queryClient.setQueryData(sessionKey(pr), oldSession);

      const oldKey = checkAnnotationsKey(pr, "snap-old", "head");
      queryClient.setQueryData(oldKey, {
        scope: "head",
        view: "h1",
        head: "h1",
        items: [],
        runs: [],
        truncated: [],
      });
      expect(queryClient.getQueryState(oldKey)?.isInvalidated).toBe(false);

      const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(newSession))));
      vi.stubGlobal("fetch", fetchMock);

      await refreshPr(pr);

      expect(queryClient.getQueryState(oldKey)?.isInvalidated).toBe(false);
    });
  });

  describe("Dependencies: retry insight forced read", () => {
    it("retryDependencyInsight fetches a fresh answer", async () => {
      const lookup = { ecosystem: "npm", name: "pkg", version: "1.0.0", range: "^1.0.0" };
      const payload: DependencyInsightPayload = {
        ecosystem: "npm",
        name: "pkg",
        version: "1.0.0",
        versionSource: "given",
        publishedAt: null,
        latestVersion: null,
        latestPublishedAt: null,
        deprecated: null,
        license: null,
        repo: null,
        advisories: [],
        fixedByChange: [],
        endOfLife: [],
        links: [],
        details: {
          kind: "npm",
          weeklyDownloads: null,
          firstPublishedAt: null,
          installScripts: null,
          rangeMinVersion: null,
          rangeMinPublishedAt: null,
        },
        signals: [],
        unavailable: [],
        notFound: false,
        versionNotFound: false,
        noMatchingVersion: false,
      };
      const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload))));
      vi.stubGlobal("fetch", fetchMock);

      const fetchFreshSpy = vi.spyOn(queryClient, "fetchQuery");
      const result = await retryDependencyInsight(pr, lookup);

      expect(result).toEqual(payload);
      expect(fetchFreshSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("Merge Box & Operations on cacheOps", () => {
    it("useMergeBox observes mergeBoxQuery with staleTime 0", async () => {
      const payload: MergeReadPayload = {
        box: null,
        boxError: null,
        operations: [],
      };
      const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload))));
      vi.stubGlobal("fetch", fetchMock);

      const client = new QueryClient();
      const { result } = renderHook(() => useMergeBox({ open: true }), {
        wrapper: createWrapper(client),
      });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.data).toEqual(payload);
      expect(mergeBoxQuery(pr).staleTime).toBe(0);
      client.clear();
    });

    it("remounting the real merge hook reads current merge state with two GETs", async () => {
      const h = createProductionHarness();
      try {
        let calls = 0;
        h.network.respond(/\/merge$/, () => {
          calls++;
          return { box: null, boxError: null, operations: [] };
        });
        const first = renderHook(() => useMergeBox({ open: true }), { wrapper: h.wrapper });
        await h.advance(10);
        expect(calls).toBe(1);
        first.unmount();

        renderHook(() => useMergeBox({ open: true }), { wrapper: h.wrapper });
        await h.advance(10);
        expect(calls).toBe(2);
      } finally {
        h.cleanup();
      }
    });

    it("enableAutoMerge, disableAutoMerge, dequeueFromMergeQueue invalidate mergeBoxKey", async () => {
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

      const fetchMock = vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              autoMergeEnabled: true,
              operation: makeMergeOp({ state: "enqueued" }),
            }),
          ),
        ),
      );
      vi.stubGlobal("fetch", fetchMock);

      await enableAutoMerge({
        action: "enable_auto_merge",
        method: "MERGE",
        pin: "p1",
        expectedHeadOid: "h1",
      });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: mergeBoxKey(pr) });

      await disableAutoMerge();
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: mergeBoxKey(pr) });

      await dequeueFromMergeQueue();
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: mergeBoxKey(pr) });
    });

    it("settleMergeOperation invalidates mergeBoxKey, mergeOperationsKey, and browsePrefix", () => {
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

      const op = makeMergeOp({
        opId: "op-settle-1",
        revision: "rev-settle-1",
        state: "merged",
      });

      settleMergeOperation(op);

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: mergeBoxKey(pr) });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: mergeOperationsKey(pr) });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: browsePrefix });
    });
  });

  describe("Global queries: canonical definitions", () => {
    it("recentPrsQuery, prSearchQuery, browsePrsQuery, userProfileQuery, mentionableQuery, bootQuery, dependencyInsightQuery have canonical definitions", () => {
      expect(bootQuery().queryKey).toEqual(bootKey());
      expect(bootQuery().meta.class).toBe("on-demand");

      expect(recentPrsQuery().queryKey).toEqual(recentPrsKey());
      expect(recentPrsQuery().meta.class).toBe("on-demand");

      expect(prSearchQuery("scope1", "term1").queryKey).toEqual(prSearchKey("scope1", "term1"));
      expect(prSearchQuery("scope1", "term1").meta.class).toBe("on-demand");

      const bParams = {
        scope: "head",
        filter: "author" as const,
        state: "open" as const,
        sort: "updated-desc" as const,
        recentlyClosed: false,
        unresolvedThreads: false,
      };
      expect(browsePrsQuery(bParams).queryKey).toEqual(browseKey(bParams));
      expect(browsePrsQuery(bParams).meta.class).toBe("on-demand");

      expect(userProfileQuery("Octocat").queryKey).toEqual(userProfileKey("Octocat"));
      expect(userProfileQuery("Octocat").meta.class).toBe("on-demand");

      expect(mentionableQuery(pr, "dev").queryKey).toEqual(mentionableKey(pr, "dev"));
      expect(mentionableQuery(pr, "dev").meta.class).toBe("on-demand");

      const lookup = { ecosystem: "npm", name: "foo", version: "1.0.0", range: "^1.0.0" };
      expect(dependencyInsightQuery(lookup).queryKey).toEqual(dependencyInsightKey(lookup));
      expect(dependencyInsightQuery(lookup).meta.class).toBe("on-demand");
    });
  });
});
