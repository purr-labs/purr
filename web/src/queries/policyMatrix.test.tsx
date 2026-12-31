import { expect, it, vi } from "vitest";
import { plainQuery } from "@purr/search-query";
import { queryClient } from "../queryClient.ts";
import { retryThreadPlacement } from "../actions.ts";
import { dependencyItem } from "../test/dependencyFixtures.tsx";
import { fixtureRef, makeEditSource, makeSession, resetUi } from "../test/fixtures.tsx";
import { GLOBAL_READ_SCOPE, prReadScope, type ReadScope } from "../lib/prRef.ts";
import { actingQuery } from "./acting.ts";
import { activityQuery } from "./activity.ts";
import { assetUrlsQuery, globalAssetUrlsQuery } from "./assetUrls.ts";
import { ghAccountsQuery } from "./auth.ts";
import { fileBlameQuery, repoFileBlameQuery } from "./blame.ts";
import { prBlobQuery, repoBlobQuery } from "./blob.ts";
import { launchQuery } from "./launch.ts";
import { browsePrsQuery } from "./browsePrs.ts";
import { checkAnnotationsQuery } from "./checkAnnotations.ts";
import { artifactContentQuery, artifactsNewestQuery, artifactsQuery } from "./artifacts.ts";
import { artifactSearchQuery } from "./artifactSearch.ts";
import { checksQuery } from "./checks.ts";
import { cloneQuery } from "./clone.ts";
import { commentAnchorQuery } from "./commentAnchor.ts";
import { commitChecksQuery } from "./commitChecks.ts";
import {
  commitDetailQuery,
  commitDiffQuery,
  nextCommitQuery,
  repoCommitDetailQuery,
  repoCommitDiffQuery,
  repoNextCommitQuery,
} from "./commits.ts";
import { hostsQuery } from "./hosts.ts";
import type { BaseQueryDef } from "./define.ts";
import {
  dependencyChangesQuery,
  dependencyInsightQuery,
  dependencyScreenBatchQuery,
} from "./dependencies.ts";
import {
  bulkDiffQuery,
  diffBulkQuery,
  diffQuery,
  diffShapeQuery,
  diffSnippetQuery,
  excerptQuery,
} from "./diff.ts";
import {
  highlightBulkQuery,
  highlightDisabledQuery,
  highlightQuery,
  repoHighlightBulkQuery,
  repoHighlightQuery,
} from "./highlight.ts";
import { highlightSnippetQuery } from "./highlightSnippets.ts";
import { historyQuery, repoHistoryQuery } from "./history.ts";
import { identityQuery, referencesQuery } from "./identity.ts";
import { keyArea, prKey, type SearchParams } from "./keys.ts";
import { lineBeforeQuery } from "./lineBefore.ts";
import {
  lineHistoryQuery,
  lineHistoryStepQuery,
  repoLineHistoryQuery,
  repoLineHistoryStepQuery,
} from "./lineHistory.ts";
import { lineMapQuery } from "./linemap.ts";
import { blobLinesQuery, repoBlobLinesQuery } from "./lines.ts";
import { mentionableQuery } from "./mentions.ts";
import { mergeBoxQuery, mergeOperationsQuery } from "./merge.ts";
import {
  moveComparisonQuery,
  movedSinceReviewComparisonQuery,
  movedSinceReviewQuery,
  movesQuery,
  repoMoveComparisonQuery,
  repoMovesQuery,
} from "./moves.ts";
import { notesQuery } from "./notes.ts";
import { patchQuery } from "./patch.ts";
import { repoSymbolsQuery, symbolsQuery } from "./symbols.ts";
import { prSearchQuery } from "./prSearch.ts";
import { marksQuery } from "./marks.ts";
import { rangeViewQuery } from "./range.ts";
import { rawQuery } from "./raw.ts";
import { recentPrsQuery } from "./recentPrs.ts";
import { resolvePrQuery } from "./resolve.ts";
import { reviewQuery } from "./review.ts";
import { sameEditsQuery } from "./sameEdits.ts";
import { repoSearchQuery, searchQuery } from "./search.ts";
import {
  definitionDisabledQuery,
  definitionQuery,
  definitionsQuery,
  repoDefinitionQuery,
  repoDefinitionsQuery,
} from "./definition.ts";
import { rabbitHoleDisabledQuery, rabbitHoleQuery, repoRabbitHoleQuery } from "./rabbitHole.ts";
import { sessionQuery } from "./session.ts";
import { statusQuery } from "./status.ts";
import { aiOptionsQuery, aiPlacesQuery, aiTurnQuery } from "./ai.ts";
import { storageQuery } from "./storage.ts";
import { usageQuery } from "./usage.ts";
import { userProfileQuery } from "./userProfile.ts";
import { walkthroughQuery } from "./walkthrough.ts";

// oxlint-disable-next-line typescript/no-explicit-any
type AnyQueryDef = BaseQueryDef<any, any, any, any>;

/**
 * A query definition factory. One that reads under a `ReadScope` gives `scoped`, which the
 * table builds under the global scope and the dispatch census under a PR's.
 */
type PolicyEntry = { name: string; route?: string } & (
  | { def: AnyQueryDef; scoped?: never }
  | { scoped: (scope: ReadScope) => AnyQueryDef; def?: never }
);

interface PolicyRow {
  name: string;
  route?: string;
  def: AnyQueryDef;
  scoped?: (scope: ReadScope) => AnyQueryDef;
}

const defaultSearchParams: SearchParams = {
  query: plainQuery("needle"),
  mode: "diff",
  ctx: 3,
  scope: "head",
  include: "",
  exclude: "",
  hideWhitespace: false,
};

const entries: PolicyEntry[] = [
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
    name: "sameEditsQuery",
    route: "GET same-edits",
    def: sameEditsQuery(makeEditSource(), 1),
  },
  {
    name: "bulkDiffQuery",
    route: "POST diff/bulk",
    def: bulkDiffQuery(fixtureRef, "snap-1", "head", 3, false),
  },
  {
    name: "diffBulkQuery",
    route: "POST diff/bulk",
    def: diffBulkQuery(fixtureRef, "snap-1", "head", ["src/file.ts"], 3, false),
  },
  {
    name: "excerptQuery",
    route: "GET diff",
    def: excerptQuery(fixtureRef, "snap-1", "src/file.ts"),
  },
  {
    name: "patchQuery",
    route: "GET patch",
    def: patchQuery(fixtureRef, "snap-1", "head", "src/file.ts"),
  },
  {
    name: "symbolsQuery",
    route: "GET symbols",
    def: symbolsQuery(fixtureRef, "snap-1", "head", "src/file.ts", "shown"),
  },
  {
    name: "rawQuery",
    route: "GET raw",
    def: rawQuery(fixtureRef, "snap-1", "src/file.ts", "head"),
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
      path: "src/file.ts",
      line: 1,
      column: 0,
    }),
  },
  {
    name: "definitionsQuery",
    route: "GET definitions",
    def: definitionsQuery(
      fixtureRef,
      "snap-1",
      {
        commit: "head",
        scope: "head",
        path: "src/file.ts",
        from: 1,
      },
      0,
    ),
  },
  {
    name: "definitionDisabledQuery",
    def: definitionDisabledQuery(),
  },
  {
    name: "repoSearchQuery",
    scoped: (scope) => repoSearchQuery(scope, "octo/purr", "oid", "first", defaultSearchParams),
  },
  {
    name: "repoDefinitionQuery",
    scoped: (scope) =>
      repoDefinitionQuery(scope, "octo/purr", {
        commit: "oid",
        scope: "head",
        path: "src/file.ts",
        line: 1,
        column: 0,
        diffOid: "oid",
      }),
  },
  {
    name: "repoDefinitionsQuery",
    scoped: (scope) =>
      repoDefinitionsQuery(
        scope,
        "octo/purr",
        {
          commit: "oid",
          scope: "head",
          path: "src/file.ts",
          from: 1,
          diffOid: "oid",
        },
        0,
      ),
  },
  {
    name: "rabbitHoleQuery",
    route: "GET rabbit-hole",
    def: rabbitHoleQuery(fixtureRef, "snap-1", {
      commit: "head",
      scope: "head",
      path: "src/file.ts",
      line: 1,
      column: 0,
    }),
  },
  {
    name: "rabbitHoleDisabledQuery",
    def: rabbitHoleDisabledQuery(),
  },
  {
    name: "repoRabbitHoleQuery",
    scoped: (scope) =>
      repoRabbitHoleQuery(scope, "octo/purr", {
        commit: "oid",
        scope: "head",
        path: "src/file.ts",
        line: 1,
        column: 0,
        diffOid: "oid",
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
  { name: "actingQuery", def: actingQuery(fixtureRef) },
  { name: "sessionQuery", def: sessionQuery(fixtureRef) },
  { name: "reviewQuery", def: reviewQuery(fixtureRef) },
  { name: "statusQuery", def: statusQuery(fixtureRef) },
  { name: "checksQuery", def: checksQuery(fixtureRef) },
  { name: "artifactsNewestQuery", def: artifactsNewestQuery(fixtureRef) },
  { name: "artifactsQuery", def: artifactsQuery(fixtureRef, "head") },
  {
    name: "artifactContentQuery",
    def: artifactContentQuery(fixtureRef, "head", "k1", "fp".padEnd(22, "x"), null),
  },
  {
    name: "artifactSearchQuery",
    def: artifactSearchQuery(fixtureRef, null, [], plainQuery("q")),
  },
  { name: "activityQuery", def: activityQuery(["L1"]) },
  { name: "identityQuery", def: identityQuery("L1") },
  { name: "referencesQuery", def: referencesQuery("github.com", "octo/purr#7") },
  { name: "resolvePrQuery", def: resolvePrQuery("locator", "octo/purr#7") },
  { name: "hostsQuery", def: hostsQuery() },
  { name: "storageQuery", def: storageQuery() },
  {
    name: "aiTurnQuery",
    def: aiTurnQuery({ ref: fixtureRef, incarnation: null }, { conversation: "c1", turn: "t1" }),
  },
  {
    name: "aiPlacesQuery",
    route: "POST ai/places",
    def: aiPlacesQuery({ ref: fixtureRef, incarnation: null }, "snap-1", "r1", {
      places: [],
      how: "exact",
    }),
  },
  {
    name: "walkthroughQuery",
    def: walkthroughQuery(
      { ref: fixtureRef, incarnation: null },
      { snapshotId: "snap-1", scope: "head", ws: "shown" },
    ),
  },
  {
    name: "aiOptionsQuery",
    def: aiOptionsQuery({ provider: "claude-code", command: "claude", model: null }),
  },
  { name: "usageQuery", def: usageQuery() },
  { name: "cloneQuery", def: cloneQuery(GLOBAL_READ_SCOPE, "octo/purr") },
  { name: "ghAccountsQuery", def: ghAccountsQuery("github.com") },
  { name: "launchQuery", def: launchQuery() },
  { name: "recentPrsQuery", def: recentPrsQuery() },
  { name: "prSearchQuery", def: prSearchQuery("needle", "involves") },
  {
    name: "browsePrsQuery",
    def: browsePrsQuery({
      scope: "repo:octo/purr",
      filter: "involves",
      state: "open",
      sort: "updated-desc",
      recentlyClosed: false,
      unresolvedThreads: false,
    }),
  },
  { name: "userProfileQuery", scoped: (scope) => userProfileQuery(scope, "user") },
  { name: "mentionableQuery", def: mentionableQuery(fixtureRef, "user") },
  {
    name: "assetUrlsQuery",
    def: assetUrlsQuery(fixtureRef, "i1", ["https://x.test/a.png"], "published"),
  },
  { name: "globalAssetUrlsQuery", def: globalAssetUrlsQuery(["https://x.test/a.png"]) },
  { name: "mergeBoxQuery", def: mergeBoxQuery(fixtureRef) },
  { name: "mergeOperationsQuery", def: mergeOperationsQuery(fixtureRef) },
  {
    name: "dependencyInsightQuery",
    def: dependencyInsightQuery(fixtureRef, dependencyItem().lookup!),
  },
  {
    name: "dependencyScreenBatchQuery",
    def: dependencyScreenBatchQuery(fixtureRef, [dependencyItem()]),
  },
  {
    name: "repoBlobQuery",
    scoped: (scope) => repoBlobQuery(scope, "octo/purr", "src/file.ts", "oid"),
  },
  {
    name: "repoBlobLinesQuery",
    scoped: (scope) => repoBlobLinesQuery(scope, "octo/purr", "oid", "src/file.ts", 1, 10),
  },
  {
    name: "repoSymbolsQuery",
    scoped: (scope) => repoSymbolsQuery(scope, "octo/purr", "oid", "src/file.ts", "shown"),
  },
  {
    name: "repoHistoryQuery",
    scoped: (scope) => repoHistoryQuery(scope, "octo/purr", "src/file.ts", "oid"),
  },
  {
    name: "repoMovesQuery",
    scoped: (scope) => repoMovesQuery(scope, "octo/purr", "oid"),
  },
  {
    name: "repoMoveComparisonQuery",
    scoped: (scope) => repoMoveComparisonQuery(scope, "octo/purr", "oid", "move-1", "base", "oid"),
  },
  {
    name: "repoLineHistoryStepQuery",
    scoped: (scope) => repoLineHistoryStepQuery(scope, "octo/purr", "walk-1", false, 0, "oid"),
  },
  {
    name: "repoLineHistoryQuery",
    scoped: (scope) =>
      repoLineHistoryQuery(
        scope,
        "octo/purr",
        { rev: "oid", path: "src/file.ts", line: 1, side: "RIGHT" },
        { deep: false, ws: "show", ignored: "collapse" },
        0,
        null,
      ),
  },
  {
    name: "repoFileBlameQuery",
    scoped: (scope) => repoFileBlameQuery(scope, "octo/purr", "src/file.ts", "oid"),
  },
  {
    name: "repoNextCommitQuery",
    scoped: (scope) => repoNextCommitQuery(scope, "octo/purr", "oid"),
  },
  {
    name: "repoCommitDetailQuery",
    scoped: (scope) => repoCommitDetailQuery(scope, "octo/purr", "oid"),
  },
  {
    name: "repoCommitDiffQuery",
    scoped: (scope) => repoCommitDiffQuery(scope, "octo/purr", "oid", "src/file.ts", false),
  },
  {
    name: "lineBeforeQuery",
    scoped: (scope) =>
      lineBeforeQuery({
        scope,
        repoPath: "octo/purr",
        rev: "oid",
        path: "src/file.ts",
        line: 1,
        history: "full",
      }),
  },
  {
    name: "commentAnchorQuery",
    def: commentAnchorQuery(
      fixtureRef,
      { ...makeSession({ snapshotId: "snap-1" }), ranges: {} },
      "head",
      { path: "src/file.ts", oldPath: null, displayPath: "src/file.ts" },
      { side: "RIGHT", line: 1 },
    ),
  },
  {
    name: "diffSnippetQuery",
    def: diffSnippetQuery(fixtureRef, "snap-1", "head", "src/file.ts"),
  },
  {
    name: "highlightQuery",
    def: highlightQuery(fixtureRef, "blob", "rev", "src/file.ts"),
  },
  {
    name: "highlightBulkQuery",
    def: highlightBulkQuery(fixtureRef, [{ blob: "blob", rev: "rev", path: "src/file.ts" }]),
  },
  {
    name: "repoHighlightQuery",
    scoped: (scope) => repoHighlightQuery(scope, "octo/purr", "blob", "rev", "src/file.ts"),
  },
  {
    name: "repoHighlightBulkQuery",
    scoped: (scope) =>
      repoHighlightBulkQuery(scope, "octo/purr", [
        { blob: "blob", rev: "rev", path: "src/file.ts" },
      ]),
  },
  {
    name: "highlightDisabledQuery",
    def: highlightDisabledQuery(),
  },
  {
    name: "highlightSnippetQuery",
    def: highlightSnippetQuery({ kind: "pr", pr: fixtureRef }, "typescript", "const x = 1;\n"),
  },
  {
    name: "highlightSnippetQuery",
    scoped: (scope) =>
      highlightSnippetQuery(
        { kind: "repo", scope, repoPath: "octo/purr" },
        "typescript",
        "const x = 1;\n",
      ),
  },
];

const rows: PolicyRow[] = entries.map((entry) =>
  entry.scoped ? { ...entry, def: entry.scoped(GLOBAL_READ_SCOPE) } : entry,
);

const reconnect = new Set([
  "review",
  "notes",
  "status",
  "checks",
  "artifacts",
  "annotations",
  "activity",
  "pr-search",
  "browse",
  "recent-prs",
]);
const histories = new Set(["fileBlame", "history", "lineHistory"]);
const placementRetry = new Set(["lines", "linemap"]);

const queryModules = import.meta.glob<Record<string, unknown>>(
  ["./**/*.ts", "!./**/*.test.ts", "!./keys.ts", "!./define.ts"],
  {
    eager: true,
  },
);
// Exports named *Query that are aliases or wrappers of a row already in the table.
const NOT_DEFINITIONS = new Set([
  "useQuery",
  "blobQuery",
  "mutateNotesQuery",
  "observeMutationQuery",
]);

/**
 * The URL a definition's query function asks for first, or null when it asks nothing at once
 * (a disabled definition, or one waiting on state this table does not seed).
 */
const firstRequest = async (def: AnyQueryDef): Promise<string | null> => {
  const requests: string[] = [];
  const controller = new AbortController();
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      requests.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      return new Promise<Response>(() => {});
    }),
  );
  try {
    const queryFn = def.queryFn;
    if (typeof queryFn !== "function") return null;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a test's query context
    const context = {
      queryKey: def.queryKey,
      signal: controller.signal,
      meta: def.meta,
      client: queryClient,
      pageParam: "initialPageParam" in def ? def.initialPageParam : undefined,
      direction: "forward",
    } as Parameters<typeof queryFn>[0];
    void Promise.resolve()
      .then(() => queryFn(context))
      .catch(() => undefined);
    await vi
      .waitFor(() => expect(requests.length).toBeGreaterThan(0), { timeout: 200 })
      .catch(() => undefined);
    return requests[0] ?? null;
  } finally {
    controller.abort();
    vi.unstubAllGlobals();
  }
};

const LOCATOR = prKey(fixtureRef);
const PR_ROUTE = `/api/pr/${encodeURIComponent(LOCATOR)}/`;
const GLOBAL_ROUTES = [
  "/api/hosts/github.com/repos/",
  "/api/hosts/github.com/user/",
  "/api/asset-proxy",
  "/api/asset-urls",
];
/** Whether a key names the PR: its locator, or (a highlight snippet's) the PR's route. */
const keysLocator = (def: AnyQueryDef): boolean =>
  def.queryKey.some(
    (part: unknown) => part === LOCATOR || (typeof part === "string" && part.startsWith(PR_ROUTE)),
  );

// The client's scope census, by what each definition actually requests: a read under a PR's
// scope asks the PR's route and is keyed by the PR; only the global scope asks a global route.
it("every scoped read asks the PR's route under a PR's scope, and a global one only under the global scope", async () => {
  const observed: Record<string, { pr: string | null; global: string | null }> = {};
  for (const row of rows) {
    if (!row.scoped) continue;
    const underPr = row.scoped(prReadScope(fixtureRef));
    const pr = await firstRequest(underPr);
    const global = await firstRequest(row.def);
    observed[row.name] = { pr, global };
    expect.soft(pr?.startsWith(PR_ROUTE), `${row.name} under a PR asks ${pr}`).toBe(true);
    expect.soft(keysLocator(underPr), `${row.name} under a PR keys its locator`).toBe(true);
    expect
      .soft(
        global !== null && GLOBAL_ROUTES.some((route) => global.startsWith(route)),
        `${row.name} under the global scope asks ${global}`,
      )
      .toBe(true);
    expect.soft(keysLocator(row.def), `${row.name} under the global scope keys no PR`).toBe(false);
  }
  expect(Object.keys(observed).length).toBeGreaterThan(15);
});

it("every PR read is keyed by its PR, and no read keyed by a PR asks a global route", async () => {
  for (const entry of entries) {
    if (!entry.def) continue;
    const url = await firstRequest(entry.def);
    if (url === null) continue;
    if (url.startsWith(PR_ROUTE)) {
      expect
        .soft(keysLocator(entry.def), `${entry.name} asks ${url} without its locator`)
        .toBe(true);
    }
    if (keysLocator(entry.def)) {
      expect
        .soft(
          GLOBAL_ROUTES.some((route) => url.startsWith(route)),
          `${entry.name}, keyed by a PR, asks ${url}`,
        )
        .toBe(false);
    }
  }
});

it("the policy table covers every exported query definition factory", () => {
  const exported = new Set<string>();
  for (const mod of Object.values(queryModules)) {
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value === "function" && name.endsWith("Query") && !NOT_DEFINITIONS.has(name)) {
        exported.add(name);
      }
    }
  }
  const covered = new Set(rows.map((row) => row.name));
  expect([...exported].filter((name) => !covered.has(name)).toSorted()).toEqual([]);
});

it("all canonical policy rows match the former operation groups", () => {
  const table = rows.map(({ name, def }) => ({
    name,
    area: keyArea(def.queryKey),
    key: def.queryKey,
    reconnect: Boolean(def.meta.recoverOnReconnect),
    placement: Boolean(def.meta.placement),
    history: Boolean(def.meta.historyDependent),
  }));

  for (const row of table) {
    expect.soft(row.reconnect, row.name + " reconnect").toBe(reconnect.has(row.area ?? ""));
    expect
      .soft(row.placement, row.name + " placement retry")
      .toBe(placementRetry.has(row.area ?? ""));
    expect.soft(row.history, row.name + " history").toBe(histories.has(row.area ?? ""));
  }
});

it("placement Retry must not also reset failed excerpts", async () => {
  const client = queryClient;
  client.clear();
  let predicate: ((q: unknown) => boolean) | undefined;
  const spy = vi.spyOn(client, "resetQueries").mockImplementation((filter: unknown) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    predicate = (filter as { predicate?: (q: unknown) => boolean }).predicate;
    return Promise.resolve();
  });
  try {
    resetUi({ pr: fixtureRef });
    await retryThreadPlacement();
    const def = excerptQuery(fixtureRef, "pin", "src/file.ts");
    const q = client.getQueryCache().build(client, { queryKey: def.queryKey, meta: def.meta });
    q.setState({ status: "error" });
    expect(predicate!(q)).toBe(false);
  } finally {
    spy.mockRestore();
    client.clear();
  }
});

it("unflagged lookalike families cannot bypass declared policy", async () => {
  const client = queryClient;
  client.clear();
  let pred: ((q: unknown) => boolean) | undefined;
  vi.spyOn(client, "resetQueries").mockImplementation((filter: unknown) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    pred = (filter as { predicate?: (q: unknown) => boolean }).predicate;
    return Promise.resolve();
  });
  try {
    const def = lineMapQuery(fixtureRef, "pin", { rev: "a", path: "a" }, { rev: "b", path: "b" });
    const q = client
      .getQueryCache()
      .build(client, { queryKey: def.queryKey, meta: { ...def.meta, placement: undefined } });
    q.setState({ status: "error" });
    resetUi({ pr: fixtureRef });
    await retryThreadPlacement();
    expect.soft(pred!(q)).toBe(false);
  } finally {
    vi.restoreAllMocks();
    client.clear();
  }
});
