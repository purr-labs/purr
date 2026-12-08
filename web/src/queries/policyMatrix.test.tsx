import { expect, it, vi } from "vitest";
import { queryClient } from "../queryClient.ts";
import { retryThreadPlacement } from "../actions.ts";
import { dependencyItem } from "../test/dependencyFixtures.tsx";
import { fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { actingQuery } from "./acting.ts";
import { activityQuery } from "./activity.ts";
import { assetUrlsQuery } from "./assetUrls.ts";
import { authQuery, ghAccountsQuery } from "./auth.ts";
import { fileBlameQuery, repoFileBlameQuery } from "./blame.ts";
import { prBlobQuery, repoBlobQuery } from "./blob.ts";
import { bootQuery } from "./boot.ts";
import { browsePrsQuery } from "./browsePrs.ts";
import { checkAnnotationsQuery } from "./checkAnnotations.ts";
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
import { connectivityQuery } from "./connectivity.ts";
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
import { identityQuery } from "./identity.ts";
import { keyArea, type SearchParams } from "./keys.ts";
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
import { repoSearchQuery, searchQuery } from "./search.ts";
import { definitionDisabledQuery, definitionQuery, repoDefinitionQuery } from "./definition.ts";
import { rabbitHoleDisabledQuery, rabbitHoleQuery, repoRabbitHoleQuery } from "./rabbitHole.ts";
import { sessionQuery } from "./session.ts";
import { statusQuery } from "./status.ts";
import { storageQuery } from "./storage.ts";
import { usageQuery } from "./usage.ts";
import { userProfileQuery } from "./userProfile.ts";

interface PolicyRow {
  name: string;
  route?: string;
  // oxlint-disable-next-line typescript/no-explicit-any
  def: BaseQueryDef<any, any, any, any>;
}

const defaultSearchParams: SearchParams = {
  q: "needle",
  mode: "diff",
  ctx: 3,
  scope: "head",
  path: null,
  hideWhitespace: false,
};

const rows: PolicyRow[] = [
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
    name: "definitionDisabledQuery",
    def: definitionDisabledQuery(),
  },
  {
    name: "repoSearchQuery",
    def: repoSearchQuery(GLOBAL_READ_SCOPE, "octo/purr", "oid", "first", defaultSearchParams),
  },
  {
    name: "repoDefinitionQuery",
    def: repoDefinitionQuery(GLOBAL_READ_SCOPE, "octo/purr", {
      commit: "oid",
      scope: "head",
      path: "src/file.ts",
      line: 1,
      column: 0,
      diffOid: "oid",
    }),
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
    def: repoRabbitHoleQuery(GLOBAL_READ_SCOPE, "octo/purr", {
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
  { name: "activityQuery", def: activityQuery(["L1"]) },
  { name: "identityQuery", def: identityQuery("prs", "L1") },
  { name: "resolvePrQuery", def: resolvePrQuery("octo/purr#7") },
  { name: "connectivityQuery", def: connectivityQuery() },
  { name: "storageQuery", def: storageQuery() },
  { name: "usageQuery", def: usageQuery() },
  { name: "cloneQuery", def: cloneQuery("octo/purr") },
  { name: "authQuery", def: authQuery() },
  { name: "ghAccountsQuery", def: ghAccountsQuery() },
  { name: "bootQuery", def: bootQuery() },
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
  { name: "userProfileQuery", def: userProfileQuery(GLOBAL_READ_SCOPE, "user") },
  { name: "mentionableQuery", def: mentionableQuery(fixtureRef, "user") },
  { name: "assetUrlsQuery", def: assetUrlsQuery(fixtureRef, "i1", ["https://x.test/a.png"]) },
  { name: "mergeBoxQuery", def: mergeBoxQuery(fixtureRef) },
  { name: "mergeOperationsQuery", def: mergeOperationsQuery(fixtureRef) },
  { name: "dependencyInsightQuery", def: dependencyInsightQuery(dependencyItem().lookup!) },
  {
    name: "dependencyScreenBatchQuery",
    def: dependencyScreenBatchQuery(fixtureRef, [dependencyItem()]),
  },
  {
    name: "repoBlobQuery",
    def: repoBlobQuery(GLOBAL_READ_SCOPE, "octo/purr", "src/file.ts", "oid"),
  },
  {
    name: "repoBlobLinesQuery",
    def: repoBlobLinesQuery(GLOBAL_READ_SCOPE, "octo/purr", "oid", "src/file.ts", 1, 10),
  },
  {
    name: "repoSymbolsQuery",
    def: repoSymbolsQuery(GLOBAL_READ_SCOPE, "octo/purr", "oid", "src/file.ts", "shown"),
  },
  {
    name: "repoHistoryQuery",
    def: repoHistoryQuery(GLOBAL_READ_SCOPE, "octo/purr", "src/file.ts", "oid"),
  },
  {
    name: "repoMovesQuery",
    def: repoMovesQuery(GLOBAL_READ_SCOPE, "octo/purr", "oid"),
  },
  {
    name: "repoMoveComparisonQuery",
    def: repoMoveComparisonQuery(GLOBAL_READ_SCOPE, "octo/purr", "oid", "move-1", "base", "oid"),
  },
  {
    name: "repoLineHistoryStepQuery",
    def: repoLineHistoryStepQuery(GLOBAL_READ_SCOPE, "octo/purr", "walk-1", false, 0, "oid"),
  },
  {
    name: "repoLineHistoryQuery",
    def: repoLineHistoryQuery(
      GLOBAL_READ_SCOPE,
      "octo/purr",
      { rev: "oid", path: "src/file.ts", line: 1, side: "RIGHT" },
      { deep: false, ws: "show", ignored: "collapse" },
      0,
      null,
    ),
  },
  {
    name: "repoFileBlameQuery",
    def: repoFileBlameQuery(GLOBAL_READ_SCOPE, "octo/purr", "src/file.ts", "oid"),
  },
  { name: "repoNextCommitQuery", def: repoNextCommitQuery(GLOBAL_READ_SCOPE, "octo/purr", "oid") },
  {
    name: "repoCommitDetailQuery",
    def: repoCommitDetailQuery(GLOBAL_READ_SCOPE, "octo/purr", "oid"),
  },
  {
    name: "repoCommitDiffQuery",
    def: repoCommitDiffQuery(GLOBAL_READ_SCOPE, "octo/purr", "oid", "src/file.ts", false),
  },
  {
    name: "lineBeforeQuery",
    def: lineBeforeQuery({
      scope: GLOBAL_READ_SCOPE,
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
    def: repoHighlightQuery(GLOBAL_READ_SCOPE, "octo/purr", "blob", "rev", "src/file.ts"),
  },
  {
    name: "repoHighlightBulkQuery",
    def: repoHighlightBulkQuery(GLOBAL_READ_SCOPE, "octo/purr", [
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
];

const reconnect = new Set([
  "review",
  "notes",
  "status",
  "checks",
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
