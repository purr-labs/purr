import { configure } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider, QueryObserver, hashKey } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { PrActingPayload, PrRefPayload } from "@purr/api-types";
import { plainQuery, querySpecKey } from "@purr/search-query";
import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyMarks,
  fixtureRef,
  makeChecksPayload,
  makeSession,
  resetUi,
  testRef,
} from "../test/fixtures.tsx";
import { commentAnchorQuery } from "../actions.ts";
import { fetchLineMap } from "./linemap.ts";
import { checksQuery } from "./checks.ts";
import { sessionQuery } from "./session.ts";
import { diffBulkQuery, diffQuery, prefetchDiffs } from "./diff.ts";
import { marksQuery } from "./marks.ts";
import { accountsFingerprint, hostsFingerprint } from "../lib/hostRevisions.ts";
import { resetAccountRevisionForTests, setAccountRevision } from "../test/hosts.ts";
import { actingKey, adoptActing, installPrScope } from "./acting.ts";
import { blobLinesQuery } from "./lines.ts";
import { moveComparisonQuery } from "./moves.ts";
import { refreshMovedScope } from "../lib/viewReaction.ts";
import { MoveComparison } from "../components/MoveComparison.tsx";
import {
  activityKey,
  blobKey,
  blobLinesKey,
  blobLinesPrefix,
  blobPrefix,
  launchKey,
  browseKey,
  browsePrefix,
  bulkDiffKey,
  bulkDiffPrefix,
  checkAnnotationsKey,
  checkAnnotationsPrefix,
  checksKey,
  checksPrefix,
  cloneKey,
  commentAnchorKey,
  commentAnchorPrefix,
  artifactContentKey,
  artifactSearchKey,
  artifactsKey,
  artifactsNewestKey,
  artifactsPrefix,
  commitChecksKey,
  commitChecksPrefix,
  commitDetailKey,
  commitDiffKey,
  heldHostsKey,
  hostKey,
  hostsKey,
  decodeKeyIdentity,
  dependencyChangesKey,
  dependencyChangesPrefix,
  dependencyInsightKey,
  dependencyInsightPrefix,
  dependencyScreenBatchKey,
  dependencyScreensPrefix,
  diffKey,
  diffBulkKey,
  diffKeyPath,
  diffPathOfKey,
  diffPrefix,
  excerptKey,
  excerptPrefix,
  fileBlameKey,
  fileBlamePrefix,
  highlightBulkKey,
  blocksKey,
  repoBlocksKey,
  highlightKey,
  highlightPrefix,
  highlightSnippetKey,
  historyKey,
  historyPrefix,
  identityPrefix,
  identityQueryKey,
  referencesKey,
  isArea,
  type KeyArea,
  keyActivityPrs,
  keyArea,
  keyPr,
  keyScope,
  keySnapshotId,
  keyWhitespace,
  lineBeforeKey,
  lineHistoryBase,
  lineHistoryPageKey,
  lineHistoryPrefix,
  lineHistoryStepKey,
  lineMapKey,
  lineMapPrefix,
  marksKey,
  marksPrefix,
  mentionableKey,
  mentionablePrefix,
  mergeBoxKey,
  mergeBoxPrefix,
  mergeOperationsKey,
  mergeOperationsPrefix,
  moveComparisonKey,
  moveComparisonPrefix,
  movedSinceReviewComparisonKey,
  movedSinceReviewKey,
  movedSinceReviewPrefix,
  movesKey,
  movesPrefix,
  nextCommitKey,
  notesKey,
  notesPrefix,
  patchKey,
  prKey,
  prPrefix,
  prSearchKey,
  prSearchPrefix,
  rangePrefix,
  rangeViewKey,
  rangeViewsKey,
  rawKey,
  recentPrsKey,
  repoBlobKey,
  repoDefinitionKey,
  repoDefinitionsKey,
  repoParentParam,
  repoSearchKey,
  repoCommitDetailKey,
  repoCommitDiffKey,
  repoFileBlameKey,
  repoFileBlamePrefix,
  repoHighlightBulkKey,
  repoHighlightKey,
  repoHighlightPrefix,
  repoNextCommitKey,
  reviewKey,
  reviewPrefix,
  searchKey,
  searchPrefix,
  definitionKey,
  definitionsKey,
  definitionPrefix,
  sessionKey,
  sessionPrefix,
  shapeKey,
  shapePrefix,
  statusKey,
  statusPrefix,
  storageKey,
  storagePrefix,
  symbolsDisabledKey,
  symbolsKey,
  symbolsPrefix,
  userProfileKey,
  usageKey,
  // Disabled accessors
  activityDisabledKey,
  blobDisabledKey,
  blobLinesDisabledKey,
  bulkDiffDisabledKey,
  checkAnnotationsDisabledKey,
  checksDisabledKey,
  cloneDisabledKey,
  commentAnchorDisabledKey,
  commitChecksDisabledKey,
  commitDetailDisabledKey,
  commitDiffDisabledKey,
  dependencyChangesDisabledKey,
  dependencyInsightDisabledKey,
  diffDisabledKey,
  excerptDisabledKey,
  fileBlameDisabledKey,
  highlightDisabledKey,
  historyDisabledKey,
  identityDisabledKey,
  lineBeforeDisabledKey,
  lineHistoryDisabledKey,
  lineMapDisabledKey,
  marksDisabledKey,
  mentionableDisabledKey,
  mergeBoxDisabledKey,
  mergeOperationsDisabledKey,
  moveComparisonDisabledKey,
  movedSinceReviewComparisonDisabledKey,
  movedSinceReviewDisabledKey,
  movesDisabledKey,
  nextCommitDisabledKey,
  notesDisabledKey,
  rangeDisabledKey,
  reviewDisabledKey,
  searchDisabledKey,
  definitionDisabledKey,
  sessionDisabledKey,
  shapeDisabledKey,
  statusDisabledKey,
} from "./keys.ts";

describe("a search's options in its key", () => {
  const pr = testRef(42);
  const params = {
    query: plainQuery("foo"),
    mode: "diff" as const,
    ctx: 3,
    scope: "c1..c2",
    include: "",
    exclude: "",
    hideWhitespace: false,
  };
  const variants = [
    params,
    { ...params, query: { ...params.query, matchCase: true } },
    { ...params, query: { ...params.query, wholeWord: true } },
    { ...params, query: { ...params.query, regex: true } },
    { ...params, include: "src" },
    { ...params, exclude: "src" },
  ];

  it("gives the same text with other options or filters a key of its own", () => {
    const own = variants.map((p) => hashKey(searchKey(pr, "snap-1", p)));
    expect(new Set(own).size).toBe(variants.length);
    const repo = variants.map((p) =>
      hashKey(repoSearchKey(GLOBAL_READ_SCOPE, "o/r", "c1", "first", p)),
    );
    expect(new Set(repo).size).toBe(variants.length);
  });

  it("leaves its scope and snapshot where they are read", () => {
    for (const p of variants) {
      expect(keyScope(searchKey(pr, "snap-1", p))).toBe("c1..c2");
      expect(keySnapshotId(searchKey(pr, "snap-1", p))).toBe("snap-1");
      // A commit's search has neither: the commit is its scope.
      const repo = repoSearchKey(GLOBAL_READ_SCOPE, "o/r", "c1", "first", p);
      expect(keyScope(repo)).toBeNull();
      expect(keySnapshotId(repo)).toBeNull();
    }
  });
});

describe("Contract 1 hierarchical query key shapes", () => {
  const pr: PrRefPayload = {
    locator: "L42",
    repoPath: "owner/repo",
    repoName: "repo",
    repoOwner: "owner",
    number: 42,
  };

  it("produces Contract 1 hierarchical shapes for all query keys", () => {
    expect(prKey(pr)).toBe("L42");
    expect(prPrefix(pr)).toEqual(["pr", "L42"]);
    expect(sessionKey(pr)).toEqual(["pr", "L42", "session", "account"]);
    expect(sessionPrefix(pr)).toEqual(["pr", "L42", "session"]);
    expect(reviewKey(pr)).toEqual(["pr", "L42", "review", "account"]);
    expect(reviewPrefix(pr)).toEqual(["pr", "L42", "review"]);
    expect(notesKey(pr, "unbound")).toEqual(["pr", "L42", "notes", "unbound"]);
    expect(notesKey(pr, "snap-1")).toEqual(["pr", "L42", "notes", "snap-1"]);
    expect(notesPrefix(pr)).toEqual(["pr", "L42", "notes"]);
    expect(notesPrefix(pr, "snap-1")).toEqual(["pr", "L42", "notes", "snap-1"]);
    expect(marksKey(pr, "snap-1", "head", "shown")).toEqual([
      "pr",
      "L42",
      "marks",
      "snap-1",
      "head",
      "shown",
    ]);
    expect(marksPrefix(pr)).toEqual(["pr", "L42", "marks"]);
    expect(marksPrefix(pr, "snap-1")).toEqual(["pr", "L42", "marks", "snap-1"]);
    expect(marksPrefix(pr, "snap-1", "head")).toEqual(["pr", "L42", "marks", "snap-1", "head"]);
    expect(statusKey(pr)).toEqual(["pr", "L42", "status", "account"]);
    expect(statusPrefix(pr)).toEqual(["pr", "L42", "status"]);
    expect(checksKey(pr)).toEqual(["pr", "L42", "checks", "account"]);
    expect(checksPrefix(pr)).toEqual(["pr", "L42", "checks"]);
    expect(commitChecksKey(pr, "snap-1")).toEqual([
      "pr",
      "L42",
      "commit-checks",
      "snap-1",
      "account",
    ]);
    expect(commitChecksPrefix(pr)).toEqual(["pr", "L42", "commit-checks"]);
    expect(commitChecksPrefix(pr, "snap-1")).toEqual(["pr", "L42", "commit-checks", "snap-1"]);
    expect(mergeBoxKey(pr)).toEqual(["pr", "L42", "merge", "box", "account"]);
    expect(mergeBoxPrefix(pr)).toEqual(["pr", "L42", "merge", "box"]);
    expect(mergeOperationsKey(pr)).toEqual(["pr", "L42", "merge", "operations"]);
    expect(mergeOperationsPrefix(pr)).toEqual(["pr", "L42", "merge", "operations"]);
    expect(checkAnnotationsKey(pr, "snap-1", "head")).toEqual([
      "pr",
      "L42",
      "annotations",
      "snap-1",
      "head",
      "account",
    ]);
    expect(checkAnnotationsPrefix(pr)).toEqual(["pr", "L42", "annotations"]);
    expect(checkAnnotationsPrefix(pr, "snap-1")).toEqual(["pr", "L42", "annotations", "snap-1"]);
    expect(dependencyChangesKey(pr, "snap-1", "head", "base1", "head1")).toEqual([
      "pr",
      "L42",
      "dependencies",
      "changes",
      "snap-1",
      "head",
      "base1",
      "head1",
      "account",
    ]);
    expect(dependencyChangesPrefix(pr)).toEqual(["pr", "L42", "dependencies", "changes"]);
    expect(dependencyChangesPrefix(pr, "snap-1")).toEqual([
      "pr",
      "L42",
      "dependencies",
      "changes",
      "snap-1",
    ]);
    expect(
      dependencyInsightKey("L42", {
        ecosystem: "npm",
        name: "foo",
        version: "1.0.0",
        range: "^1.0.0",
      }),
    ).toEqual([
      "pr",
      "L42",
      "dependencies",
      "insight",
      "npm",
      "foo",
      "1.0.0",
      "^1.0.0",
      "",
      "",
      "",
      "",
      "account",
    ]);
    expect(
      dependencyScreenBatchKey(pr, [
        {
          id: "1",
          path: "package.json",
          line: 1,
          ecosystem: "npm",
          name: "bar",
          declaredAs: "bar",
          displayName: "bar",
          section: "dependencies",
          change: "added",
          origin: "manifest",
          spec: "^2.0.0",
          previousSpec: null,
          version: "2.0.0",
          previousVersion: null,
          versionSource: "lockfile",
          lockfile: "package-lock.json",
          signals: [],
          lookup: { ecosystem: "npm", name: "bar", version: "2.0.0", range: "^2.0.0" },
          previousLookup: null,
        },
      ]),
    ).toEqual([
      "pr",
      "L42",
      "dependencies",
      "screens",
      ["dependency-screen|npm|bar|2.0.0|^2.0.0||||||||"],
      "account",
    ]);
    expect(rangeViewKey(pr, "snap-1", "head", "shown")).toEqual([
      "pr",
      "L42",
      "range",
      "snap-1",
      "head",
      "shown",
      "account",
    ]);
    expect(rangeViewsKey(pr)).toEqual(["pr", "L42", "range"]);
    expect(rangePrefix(pr)).toEqual(["pr", "L42", "range"]);
    expect(rangePrefix(pr, "snap-1")).toEqual(["pr", "L42", "range", "snap-1"]);
    const fingerprint = hostsFingerprint();
    expect(activityKey([pr])).toEqual(["hosts", fingerprint, "activity", "L42"]);
    expect(identityQueryKey("L42")).toEqual(["hosts", fingerprint, "identity", "prs", "L42"]);
    expect(referencesKey("github.com", "o/r#1")).toEqual([
      "hosts",
      fingerprint,
      "identity",
      "refs",
      "github.com",
      "o/r#1",
    ]);
    expect(identityPrefix()).toEqual(["hosts", fingerprint, "identity"]);
    expect(heldHostsKey).toEqual(["global", "hosts"]);
    expect(diffKey(pr, "snap-1", "head", "file.ts", 3, true)).toEqual([
      "pr",
      "L42",
      "diff",
      "snap-1",
      "head",
      "file.ts",
      3,
      true,
    ]);
    expect(diffKeyPath(diffKey(pr, "snap-1", "head", "file.ts", 3, true))).toBe("file.ts");
    expect(diffPathOfKey(diffKey(pr, "snap-1", "head", "file.ts", 3, true))).toBe("file.ts");
    expect(diffPathOfKey(diffBulkKey(pr, "snap-1", "head", ["file.ts"], 3, true))).toBeNull();
    expect(diffPathOfKey(diffPrefix(pr, "snap-1"))).toBeNull();
    expect(diffPrefix(pr)).toEqual(["pr", "L42", "diff"]);
    expect(diffPrefix(pr, "snap-1")).toEqual(["pr", "L42", "diff", "snap-1"]);
    expect(movesKey(pr, "snap-1", "head")).toEqual([
      "pr",
      "L42",
      "moves",
      "snap-1",
      "head",
      "shown",
    ]);
    expect(movesKey(pr, "snap-1", "head", "hidden")).toEqual([
      "pr",
      "L42",
      "moves",
      "snap-1",
      "head",
      "hidden",
    ]);
    expect(movesPrefix(pr)).toEqual(["pr", "L42", "moves"]);
    expect(movesPrefix(pr, "snap-1")).toEqual(["pr", "L42", "moves", "snap-1"]);
    expect(moveComparisonKey(pr, "snap-1", "m1", "head", "base1", "head1")).toEqual([
      "pr",
      "L42",
      "move-compare",
      "snap-1",
      "m1",
      "head",
      "base1",
      "head1",
      "shown",
    ]);
    expect(moveComparisonKey(pr, "snap-1", "m1", "head", "base1", "head1", "hidden")).toEqual([
      "pr",
      "L42",
      "move-compare",
      "snap-1",
      "m1",
      "head",
      "base1",
      "head1",
      "hidden",
    ]);
    expect(movedSinceReviewKey(pr, "snap-1")).toEqual([
      "pr",
      "L42",
      "moves-since-review",
      "snap-1",
    ]);
    expect(movedSinceReviewPrefix(pr)).toEqual(["pr", "L42", "moves-since-review"]);
    expect(movedSinceReviewPrefix(pr, "snap-1")).toEqual([
      "pr",
      "L42",
      "moves-since-review",
      "snap-1",
    ]);
    expect(movedSinceReviewComparisonKey(pr, "snap-1", "m1")).toEqual([
      "pr",
      "L42",
      "moves-since-review-compare",
      "snap-1",
      "m1",
    ]);
    expect(moveComparisonPrefix(pr)).toEqual(["pr", "L42", "move-compare"]);
    expect(moveComparisonPrefix(pr, "snap-1")).toEqual(["pr", "L42", "move-compare", "snap-1"]);
    expect(shapeKey(pr, "snap-1", "head", "headOid", false)).toEqual([
      "pr",
      "L42",
      "shape",
      "snap-1",
      "head",
      "headOid",
      false,
    ]);
    expect(shapePrefix(pr)).toEqual(["pr", "L42", "shape"]);
    expect(shapePrefix(pr, "snap-1")).toEqual(["pr", "L42", "shape", "snap-1"]);
    expect(bulkDiffKey(pr, "snap-1", "head", 3, true)).toEqual([
      "pr",
      "L42",
      "diff-bulk",
      "snap-1",
      "head",
      3,
      true,
    ]);
    expect(bulkDiffPrefix(pr)).toEqual(["pr", "L42", "diff-bulk"]);
    expect(bulkDiffPrefix(pr, "snap-1")).toEqual(["pr", "L42", "diff-bulk", "snap-1"]);
    expect(excerptKey(pr, "snap-1", "file.ts")).toEqual([
      "pr",
      "L42",
      "excerpt",
      "snap-1",
      "file.ts",
    ]);
    expect(excerptPrefix(pr)).toEqual(["pr", "L42", "excerpt"]);
    expect(excerptPrefix(pr, "snap-1")).toEqual(["pr", "L42", "excerpt", "snap-1"]);
    expect(lineMapKey(pr, "snap-1", { rev: "r1", path: "p1" }, { rev: "r2", path: "p2" })).toEqual([
      "pr",
      "L42",
      "linemap",
      "snap-1",
      "r1",
      "p1",
      "r2",
      "p2",
    ]);
    expect(lineMapPrefix(pr)).toEqual(["pr", "L42", "linemap"]);
    expect(lineMapPrefix(pr, "snap-1")).toEqual(["pr", "L42", "linemap", "snap-1"]);
    expect(blobLinesKey(pr, "snap-1", "r1", "p1", 1, 10)).toEqual([
      "pr",
      "L42",
      "lines",
      "snap-1",
      "r1",
      "p1",
      1,
      10,
    ]);
    expect(blobLinesPrefix(pr)).toEqual(["pr", "L42", "lines"]);
    expect(blobLinesPrefix(pr, "snap-1")).toEqual(["pr", "L42", "lines", "snap-1"]);
    expect(cloneKey(GLOBAL_READ_SCOPE, "Owner/repo")).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "clone",
    ]);
    expect(lineHistoryStepKey(pr, "snap-1", "w1", true, 0, "oid1")).toEqual([
      "pr",
      "L42",
      "lineHistory",
      "snap-1",
      "step",
      "w1",
      true,
      0,
      "oid1",
    ]);
    expect(
      lineHistoryBase(
        pr,
        "snap-1",
        { rev: "r1", path: "p1", line: 1, side: "RIGHT" },
        { deep: false, ws: false, ignored: false },
      ),
    ).toEqual(["pr", "L42", "lineHistory", "snap-1", "r1", "p1", 1, "RIGHT", false, false, false]);
    expect(lineHistoryPrefix(pr)).toEqual(["pr", "L42", "lineHistory"]);
    expect(fileBlameKey(pr, "snap-1", "p1", "r1", true)).toEqual([
      "pr",
      "L42",
      "blame",
      "snap-1",
      "p1",
      "r1",
      "ignore",
    ]);
    expect(fileBlamePrefix(pr)).toEqual(["pr", "L42", "blame"]);
    expect(repoFileBlameKey(GLOBAL_READ_SCOPE, "owner/repo", "p1", "r1", false)).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "blame",
      "p1",
      "r1",
      "plain",
    ]);
    expect(repoFileBlamePrefix(GLOBAL_READ_SCOPE, "owner/repo")).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "blame",
    ]);
    expect(
      lineBeforeKey({
        scope: GLOBAL_READ_SCOPE,
        repoPath: "owner/repo",
        rev: "r1",
        path: "p1",
        line: 10,
        history: "h1",
      }),
    ).toEqual(["repo", "github.com", "owner/repo", "lineBefore", "r1", "p1", 10, "h1"]);
    expect(blobKey(pr, "snap-1", "p1", "r1")).toEqual(["pr", "L42", "blob", "snap-1", "p1", "r1"]);
    expect(blobPrefix(pr)).toEqual(["pr", "L42", "blob"]);
    expect(repoBlobKey(GLOBAL_READ_SCOPE, "owner/repo", "p1", "r1")).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "blob",
      "p1",
      "r1",
    ]);
    expect(nextCommitKey(pr, "snap-1", "oid1")).toEqual([
      "pr",
      "L42",
      "nextCommit",
      "snap-1",
      "oid1",
    ]);
    expect(repoNextCommitKey(GLOBAL_READ_SCOPE, "owner/repo", "oid1")).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "nextCommit",
      "oid1",
    ]);
    expect(commitDetailKey(pr, "snap-1", "oid1")).toEqual([
      "pr",
      "L42",
      "commit",
      "snap-1",
      "oid1",
      "first",
    ]);
    expect(repoCommitDetailKey(GLOBAL_READ_SCOPE, "owner/repo", "oid1")).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "commit",
      "oid1",
      "first",
    ]);
    expect(commitDiffKey(pr, "snap-1", "oid1", "p1", false)).toEqual([
      "pr",
      "L42",
      "commitDiff",
      "snap-1",
      "oid1",
      "p1",
      false,
      "first",
    ]);
    expect(repoCommitDiffKey(GLOBAL_READ_SCOPE, "owner/repo", "oid1", "p1", false)).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "commitDiff",
      "oid1",
      "p1",
      false,
      "first",
    ]);
    expect(historyKey(pr, "snap-1", "p1", "r1")).toEqual([
      "pr",
      "L42",
      "history",
      "snap-1",
      "p1",
      "r1",
    ]);
    expect(historyPrefix(pr)).toEqual(["pr", "L42", "history"]);
    expect(mentionableKey(pr, "q1")).toEqual(["pr", "L42", "mentionable", "q1", "account"]);
    expect(mentionablePrefix(pr)).toEqual(["pr", "L42", "mentionable"]);
    expect(userProfileKey(GLOBAL_READ_SCOPE, "User1")).toEqual([
      "host",
      "github.com",
      null,
      "user-profile",
      "user1",
    ]);
    expect(launchKey).toEqual(["global", "launch"]);
    expect(hostKey("github.com", "user-profile")).toEqual([
      "host",
      "github.com",
      null,
      "user-profile",
    ]);
    expect(hostsKey("recent-prs")).toEqual(["hosts", hostsFingerprint(), "recent-prs"]);
    expect(recentPrsKey()).toEqual(hostsKey("recent-prs"));
    expect(prSearchKey("head", "query")).toEqual(hostsKey("pr-search", "head", "query"));
    expect(prSearchPrefix()).toEqual(hostsKey("pr-search"));
    expect(
      searchKey(pr, "snap-1", {
        query: plainQuery("foo"),
        mode: "diff",
        ctx: 3,
        scope: "head",
        include: "",
        exclude: "",
        hideWhitespace: true,
      }),
    ).toEqual([
      "pr",
      "L42",
      "search",
      "snap-1",
      querySpecKey(plainQuery("foo")),
      "diff",
      null,
      "head",
      "",
      "",
      true,
    ]);
    expect(searchPrefix(pr)).toEqual(["pr", "L42", "search"]);
    expect(
      definitionKey(pr, "snap-1", {
        commit: "c1",
        scope: "head",
        path: "src/a.ts",
        line: 5,
        column: 2,
      }),
    ).toEqual(["pr", "L42", "definition", "snap-1", "head", "c1", "RIGHT", "src/a.ts", 5, 2]);
    expect(
      definitionsKey(pr, "snap-1", { commit: "c1", scope: "head", path: "src/a.ts", from: 101 }),
    ).toEqual([
      "pr",
      "L42",
      "definition",
      "snap-1",
      "head",
      "block",
      "c1",
      "RIGHT",
      "src/a.ts",
      101,
    ]);
    expect(definitionPrefix(pr)).toEqual(["pr", "L42", "definition"]);
    expect(definitionPrefix(pr, "snap-1")).toEqual(["pr", "L42", "definition", "snap-1"]);
    expect(definitionDisabledKey()).toEqual(["pr", "none", "definition"]);
    expect(
      repoSearchKey(GLOBAL_READ_SCOPE, "owner/repo", "oid1", "first", {
        query: plainQuery("foo"),
        mode: "context",
        ctx: 2,
        scope: "head",
        include: "./src/",
        exclude: "",
        hideWhitespace: true,
      }),
    ).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "search",
      "oid1",
      "",
      querySpecKey(plainQuery("foo")),
      "context",
      2,
      "./src/",
      "",
      true,
    ]);
    // The first parent reads the same whether it is named "first" or left out;
    // the scope is not part of a commit search (the commit is the scope).
    expect(
      repoSearchKey(GLOBAL_READ_SCOPE, "owner/repo", "oid1", "", {
        query: plainQuery("foo"),
        mode: "repo",
        ctx: 2,
        scope: "since:abc",
        include: "",
        exclude: "",
        hideWhitespace: true,
      }),
    ).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "search",
      "oid1",
      "",
      querySpecKey(plainQuery("foo")),
      "repo",
      null,
      "",
      "",
      null,
    ]);
    expect(
      repoSearchKey(GLOBAL_READ_SCOPE, "owner/repo", "oid1", "p2", {
        query: plainQuery("foo"),
        mode: "diff",
        ctx: 3,
        scope: "head",
        include: "",
        exclude: "",
        hideWhitespace: false,
      })[5],
    ).toBe("p2");
    expect(
      repoDefinitionKey(GLOBAL_READ_SCOPE, "owner/repo", {
        commit: "c1",
        scope: "head",
        path: "src/a.ts",
        line: 5,
        column: 2,
      }),
    ).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "definition",
      "c1",
      "RIGHT",
      "src/a.ts",
      5,
      2,
      "",
      "",
    ]);
    expect(
      repoDefinitionKey(GLOBAL_READ_SCOPE, "owner/repo", {
        commit: "p2",
        scope: "head",
        side: "LEFT",
        path: "src/a.ts",
        line: 5,
        column: 2,
        diffOid: "oid1",
        parent: "p2",
      }),
    ).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "definition",
      "p2",
      "LEFT",
      "src/a.ts",
      5,
      2,
      "oid1",
      "p2",
    ]);
    expect(
      repoDefinitionsKey(GLOBAL_READ_SCOPE, "owner/repo", {
        commit: "p2",
        scope: "head",
        side: "LEFT",
        path: "src/a.ts",
        from: 101,
        diffOid: "oid1",
        parent: "p2",
      }),
    ).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "definition",
      "block",
      "p2",
      "LEFT",
      "src/a.ts",
      101,
      "oid1",
      "p2",
    ]);
    expect(repoParentParam(undefined)).toBe("");
    expect(repoParentParam("first")).toBe("");
    expect(repoParentParam("p2")).toBe("p2");
    expect(
      browseKey({
        scope: "author",
        filter: "author",
        state: "open",
        sort: "updated-desc",
        recentlyClosed: true,
        unresolvedThreads: false,
      }),
    ).toEqual([
      "hosts",
      accountsFingerprint(),
      "browse",
      "author",
      "author",
      "open",
      "updated-desc",
      true,
      false,
    ]);
    expect(browsePrefix()).toEqual(["hosts", accountsFingerprint(), "browse"]);
    expect(storageKey).toEqual(["global", "storage"]);
    expect(highlightKey(pr, "b1", "r1", "p1")).toEqual([
      "global",
      "highlight",
      "L42",
      "b1",
      "r1",
      "p1",
    ]);
    expect(highlightPrefix).toEqual(["global", "highlight"]);
    expect(highlightBulkKey(pr, [{ rev: "r1", path: "p1" }])).toEqual([
      "global",
      "highlight",
      "L42",
      "bulk",
      ["r1:p1"],
      "account",
    ]);
    expect(repoHighlightKey(GLOBAL_READ_SCOPE, "owner/repo", "b1", "r1", "p1")).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "highlight",
      "b1",
      "r1",
      "p1",
    ]);
    expect(repoHighlightPrefix(GLOBAL_READ_SCOPE, "owner/repo")).toEqual([
      "repo",
      "github.com",
      "owner/repo",
      "highlight",
    ]);
    expect(
      repoHighlightBulkKey(GLOBAL_READ_SCOPE, "owner/repo", [{ rev: "r1", path: "p1" }]),
    ).toEqual(["repo", "github.com", "owner/repo", "highlight", "bulk", ["r1:p1"], "account"]);
    expect(
      highlightSnippetKey(
        "/api/pr/owner/repo/42/highlight/snippets",
        "typescript",
        "const x = 1;\n",
      ),
    ).toEqual([
      "global",
      "highlight",
      "snippet",
      "/api/pr/owner/repo/42/highlight/snippets",
      "typescript",
      "const x = 1;\n",
    ]);
    expect(
      commentAnchorKey(
        pr,
        "snap-1",
        "head",
        "h1",
        "b1",
        { path: "p1", oldPath: null, displayPath: "p1" },
        { side: "RIGHT", line: 1 },
      ),
    ).toEqual([
      "pr",
      "L42",
      "comment-anchor",
      "snap-1",
      "head",
      "h1",
      "b1",
      { path: "p1", oldPath: null, displayPath: "p1" },
      { side: "RIGHT", line: 1 },
    ]);
    expect(commentAnchorPrefix(pr)).toEqual(["pr", "L42", "comment-anchor"]);
  });
});

describe("key matchers", () => {
  const pr: PrRefPayload = {
    locator: "L42",
    repoPath: "owner/repo",
    repoName: "repo",
    repoOwner: "owner",
    number: 42,
  };

  it("extracts KeyArea correctly across areas", () => {
    expect(keyArea(sessionKey(pr))).toBe("session");
    expect(keyArea(reviewKey(pr))).toBe("review");
    expect(keyArea(statusKey(pr))).toBe("status");
    expect(keyArea(checksKey(pr))).toBe("checks");
    expect(keyArea(commitChecksKey(pr, "snap-1"))).toBe("commit-checks");
    expect(keyArea(mergeBoxKey(pr))).toBe("merge");
    expect(keyArea(mergeOperationsKey(pr))).toBe("merge-operations");
    expect(keyArea(checkAnnotationsKey(pr, "snap-1", "head"))).toBe("annotations");
    expect(keyArea(dependencyChangesKey(pr, "snap-1", "head"))).toBe("dependency-changes");
    expect(keyArea(rangeViewKey(pr, "snap-1", "head", "shown"))).toBe("range");
    expect(keyArea(activityKey([pr]))).toBe("activity");
    expect(keyArea(identityQueryKey("L42"))).toBe("identity");
    expect(keyArea(diffKey(pr, "snap-1", "head", "p.ts", 3, true))).toBe("diff");
    expect(keyArea(movesKey(pr, "snap-1", "head"))).toBe("moves");
    expect(keyWhitespace(movesKey(pr, "snap-1", "head", "hidden"))).toBe("hidden");
    expect(
      keyWhitespace(moveComparisonKey(pr, "snap-1", "m1", "head", "base1", "head1", "hidden")),
    ).toBe("hidden");
    expect(decodeKeyIdentity(movesKey(pr, "snap-1", "head", "hidden")).hideWhitespace).toBe(true);
    expect(decodeKeyIdentity(movesKey(pr, "snap-1", "head", "shown")).hideWhitespace).toBe(false);
    expect(
      decodeKeyIdentity(moveComparisonKey(pr, "snap-1", "m1", "head", "base1", "head1", "hidden"))
        .hideWhitespace,
    ).toBe(true);
    expect(keyArea(shapeKey(pr, "snap-1", "head", "h", false))).toBe("shape");
    expect(keyArea(bulkDiffKey(pr, "snap-1", "head", 3, false))).toBe("diff-bulk");
    expect(keyArea(launchKey)).toBe("launch");
    expect(keyArea(heldHostsKey)).toBe("hosts");
    expect(keyArea(hostKey("github.com", "user-profile"))).toBe("user-profile");
    expect(keyArea(hostsKey("recent-prs"))).toBe("recent-prs");
    expect(keyArea(storageKey)).toBe("storage");
    expect(keyArea(rawKey(pr, "snap-1", "p.ts", "head"))).toBe("raw");
    expect(keyArea(patchKey(pr, "snap-1", "head", "p.ts"))).toBe("patch");
    expect(keyArea(symbolsKey(pr, "snap-1", "head", "p.ts", "shown"))).toBe("symbols");
    expect(keyArea(symbolsPrefix(pr, "snap-1", "head"))).toBe("symbols");
    expect(keyArea(symbolsDisabledKey("snap-1", "head", "p.ts", "hidden"))).toBe("symbols");
    expect(keyWhitespace(symbolsKey(pr, "snap-1", "head", "p.ts", "hidden"))).toBe("hidden");
    expect(keyScope(symbolsKey(pr, "snap-1", "head", "p.ts", "shown"))).toBe("head");
    expect(keySnapshotId(symbolsKey(pr, "snap-1", "head", "p.ts", "shown"))).toBe("snap-1");
    expect(keyArea([])).toBeNull();
    expect(keyArea(["unknown-kind"])).toBeNull();
  });

  it("isArea matches correctly", () => {
    expect(isArea(sessionKey(pr), "session")).toBe(true);
    expect(isArea(sessionKey(pr), "review")).toBe(false);
    expect(isArea(checkAnnotationsKey(pr, "snap-1", "head"), "annotations")).toBe(true);
  });

  it("extracts keyPr correctly", () => {
    expect(keyPr(sessionKey(pr))).toBe("L42");
    expect(keyPr(rangeViewKey(pr, "snap-1", "head", "shown"))).toBe("L42");
    expect(keyPr(diffKey(pr, "snap-1", "head", "p.ts", 3, false))).toBe("L42");
    expect(keyPr(blobKey(pr, "snap-1", "p.ts", "r1"))).toBe("L42");
    expect(keyPr(repoBlobKey(GLOBAL_READ_SCOPE, "owner/repo", "p.ts", "r1"))).toBeNull();
    expect(keyPr(commitDetailKey(pr, "snap-1", "o1"))).toBe("L42");
    expect(keyPr(repoCommitDetailKey(GLOBAL_READ_SCOPE, "owner/repo", "o1"))).toBeNull();
    expect(keyPr(launchKey)).toBeNull();
    expect(keyPr(heldHostsKey)).toBeNull();
    expect(keyPr(cloneKey(GLOBAL_READ_SCOPE, "owner/repo"))).toBeNull();
    expect(keyPr(["pr", "none", "session"])).toBeNull();
  });

  it("extracts keyScope correctly", () => {
    expect(keyScope(rangeViewKey(pr, "snap-1", "head", "shown"))).toBe("head");
    expect(keyScope(rangeViewKey(pr, "snap-1", "base..head", "shown"))).toBe("base..head");
    expect(keyScope(rangeViewsKey(pr))).toBeNull();
    expect(keyScope(marksKey(pr, "snap-1", "head", "shown"))).toBe("head");
    expect(keyScope(marksPrefix(pr))).toBeNull();
    expect(keyScope(diffKey(pr, "snap-1", "head", "p.ts", 3, false))).toBe("head");
    expect(keyScope(movesKey(pr, "snap-1", "head"))).toBe("head");
    expect(keyScope(moveComparisonKey(pr, "snap-1", "m1", "head", "b", "h"))).toBe("head");
    expect(keyScope(shapeKey(pr, "snap-1", "head", "h", false))).toBe("head");
    expect(keyScope(bulkDiffKey(pr, "snap-1", "head", 3, false))).toBe("head");
    expect(keyScope(checkAnnotationsKey(pr, "snap-1", "head"))).toBe("head");
    expect(keyScope(dependencyChangesKey(pr, "snap-1", "head"))).toBe("head");
    expect(keyScope(sessionKey(pr))).toBeNull();
    expect(keyScope(launchKey)).toBeNull();
  });

  it("extracts keySnapshotId correctly", () => {
    expect(keySnapshotId(checkAnnotationsKey(pr, "snap-1", "head"))).toBe("snap-1");
    expect(keySnapshotId(dependencyChangesKey(pr, "snap-1", "head"))).toBe("snap-1");
    expect(
      keySnapshotId(
        searchKey(pr, "snap-1", {
          query: plainQuery("foo"),
          mode: "diff",
          ctx: 3,
          scope: "head",
          include: "",
          exclude: "",
          hideWhitespace: true,
        }),
      ),
    ).toBe("snap-1");
    expect(keySnapshotId(searchDisabledKey())).toBeNull();
  });
});

describe("matchers table test across all keys.ts exports", () => {
  const pr: PrRefPayload = {
    locator: "L42",
    repoPath: "owner/repo",
    repoName: "repo",
    repoOwner: "owner",
    number: 42,
  };

  const table: {
    name: string;
    key: readonly unknown[];
    expectedArea: KeyArea | null;
    expectedPr: string | null;
    expectedScope: string | null;
  }[] = [
    {
      name: "prPrefix",
      key: prPrefix(pr),
      expectedArea: null,
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "sessionKey",
      key: sessionKey(pr),
      expectedArea: "session",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "sessionPrefix",
      key: sessionPrefix(pr),
      expectedArea: "session",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "reviewKey",
      key: reviewKey(pr),
      expectedArea: "review",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "reviewPrefix",
      key: reviewPrefix(pr),
      expectedArea: "review",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "notesKey",
      key: notesKey(pr, "unbound"),
      expectedArea: "notes",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "notesPrefix",
      key: notesPrefix(pr),
      expectedArea: "notes",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "marksKey",
      key: marksKey(pr, "snap-1", "head", "shown"),
      expectedArea: "marks",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "marksPrefix",
      key: marksPrefix(pr),
      expectedArea: "marks",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "statusKey",
      key: statusKey(pr),
      expectedArea: "status",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "statusPrefix",
      key: statusPrefix(pr),
      expectedArea: "status",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "checksKey",
      key: checksKey(pr),
      expectedArea: "checks",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "checksPrefix",
      key: checksPrefix(pr),
      expectedArea: "checks",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "artifactsNewestKey",
      key: artifactsNewestKey(pr),
      expectedArea: "artifacts",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "artifactsKey",
      key: artifactsKey(pr, "head"),
      expectedArea: "artifacts",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "artifactsPrefix",
      key: artifactsPrefix(pr),
      expectedArea: "artifacts",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "artifactContentKey",
      key: artifactContentKey(pr, "k1", "fp", null),
      expectedArea: "artifact-content",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "artifactSearchKey",
      key: artifactSearchKey(pr, null, [], plainQuery("q")),
      expectedArea: "artifact-search",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "commitChecksKey",
      key: commitChecksKey(pr, "snap-1"),
      expectedArea: "commit-checks",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "commitChecksPrefix",
      key: commitChecksPrefix(pr),
      expectedArea: "commit-checks",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "mergeBoxKey",
      key: mergeBoxKey(pr),
      expectedArea: "merge",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "mergeBoxPrefix",
      key: mergeBoxPrefix(pr),
      expectedArea: "merge",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "mergeOperationsKey",
      key: mergeOperationsKey(pr),
      expectedArea: "merge-operations",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "mergeOperationsPrefix",
      key: mergeOperationsPrefix(pr),
      expectedArea: "merge-operations",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "checkAnnotationsKey",
      key: checkAnnotationsKey(pr, "snap-1", "head"),
      expectedArea: "annotations",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "checkAnnotationsPrefix",
      key: checkAnnotationsPrefix(pr),
      expectedArea: "annotations",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "dependencyChangesKey",
      key: dependencyChangesKey(pr, "snap-1", "head"),
      expectedArea: "dependency-changes",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "dependencyChangesPrefix",
      key: dependencyChangesPrefix(pr),
      expectedArea: "dependency-changes",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "dependencyInsightKey",
      key: dependencyInsightKey("L42", { ecosystem: "npm", name: "foo", version: "1", range: "1" }),
      expectedArea: "dependency-insight",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "dependencyScreenBatchKey",
      key: dependencyScreenBatchKey(pr, []),
      expectedArea: "dependency-screens",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "rangeViewKey",
      key: rangeViewKey(pr, "snap-1", "head", "shown"),
      expectedArea: "range",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "rangeViewsKey",
      key: rangeViewsKey(pr),
      expectedArea: "range",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "rangePrefix",
      key: rangePrefix(pr),
      expectedArea: "range",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "activityKey",
      key: activityKey([pr]),
      expectedArea: "activity",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "identityQueryKey",
      key: identityQueryKey("1"),
      expectedArea: "identity",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "identityPrefix",
      key: identityPrefix(),
      expectedArea: "identity",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "heldHostsKey",
      key: heldHostsKey,
      expectedArea: "hosts",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "diffKey",
      key: diffKey(pr, "snap-1", "head", "a.ts", 3, true),
      expectedArea: "diff",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "diffPrefix",
      key: diffPrefix(pr),
      expectedArea: "diff",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "movesKey",
      key: movesKey(pr, "snap-1", "head"),
      expectedArea: "moves",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "movesPrefix",
      key: movesPrefix(pr),
      expectedArea: "moves",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "moveComparisonKey",
      key: moveComparisonKey(pr, "snap-1", "m1", "head", "b", "h"),
      expectedArea: "move-compare",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "moveComparisonPrefix",
      key: moveComparisonPrefix(pr, "snap-1"),
      expectedArea: "move-compare",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "movedSinceReviewKey",
      key: movedSinceReviewKey(pr, "snap-1"),
      expectedArea: "moves-since-review",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "movedSinceReviewComparisonKey",
      key: movedSinceReviewComparisonKey(pr, "snap-1", "m1"),
      expectedArea: "moves-since-review-compare",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "shapeKey",
      key: shapeKey(pr, "snap-1", "head", "h", false),
      expectedArea: "shape",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "shapePrefix",
      key: shapePrefix(pr),
      expectedArea: "shape",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "bulkDiffKey",
      key: bulkDiffKey(pr, "snap-1", "head", 3, false),
      expectedArea: "diff-bulk",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "bulkDiffPrefix",
      key: bulkDiffPrefix(pr),
      expectedArea: "diff-bulk",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "excerptKey",
      key: excerptKey(pr, "snap-1", "a.ts"),
      expectedArea: "excerpt",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "excerptPrefix",
      key: excerptPrefix(pr),
      expectedArea: "excerpt",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "lineMapKey",
      key: lineMapKey(pr, "snap-1", { rev: "1", path: "a" }, { rev: "2", path: "b" }),
      expectedArea: "linemap",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "lineMapPrefix",
      key: lineMapPrefix(pr),
      expectedArea: "linemap",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "blobLinesKey",
      key: blobLinesKey(pr, "snap-1", "1", "a", 1, 10),
      expectedArea: "lines",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "blobLinesPrefix",
      key: blobLinesPrefix(pr),
      expectedArea: "lines",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "cloneKey",
      key: cloneKey(GLOBAL_READ_SCOPE, "o/r"),
      expectedArea: "clone",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "lineHistoryStepKey",
      key: lineHistoryStepKey(pr, "snap-1", "w1", true, 0, "o1"),
      expectedArea: "lineHistory",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "lineHistoryBase",
      key: lineHistoryBase(
        pr,
        "snap-1",
        { rev: "1", path: "a", line: 1, side: "RIGHT" },
        { deep: false, ws: false, ignored: false },
      ),
      expectedArea: "lineHistory",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "lineHistoryPageKey",
      key: lineHistoryPageKey(
        pr,
        "snap-1",
        { rev: "1", path: "a", line: 1, side: "RIGHT" },
        { deep: false, ws: false, ignored: false },
        0,
        null,
      ),
      expectedArea: "lineHistory",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "lineHistoryPrefix",
      key: lineHistoryPrefix(pr),
      expectedArea: "lineHistory",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "fileBlameKey",
      key: fileBlameKey(pr, "snap-1", "a", "1", true),
      expectedArea: "fileBlame",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "repoFileBlameKey",
      key: repoFileBlameKey(GLOBAL_READ_SCOPE, "o/r", "a", "1", true),
      expectedArea: "fileBlame",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "fileBlamePrefix",
      key: fileBlamePrefix(pr),
      expectedArea: "fileBlame",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "lineBeforeKey",
      key: lineBeforeKey({
        scope: GLOBAL_READ_SCOPE,
        repoPath: "o/r",
        rev: "1",
        path: "a",
        line: 1,
        history: "h",
      }),
      expectedArea: "lineBefore",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "blobKey",
      key: blobKey(pr, "snap-1", "a", "1"),
      expectedArea: "blob",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "repoBlobKey",
      key: repoBlobKey(GLOBAL_READ_SCOPE, "o/r", "a", "1"),
      expectedArea: "blob",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "nextCommitKey",
      key: nextCommitKey(pr, "snap-1", "o1"),
      expectedArea: "nextCommit",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "repoNextCommitKey",
      key: repoNextCommitKey(GLOBAL_READ_SCOPE, "o/r", "o1"),
      expectedArea: "nextCommit",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "commitDetailKey",
      key: commitDetailKey(pr, "snap-1", "o1"),
      expectedArea: "commitDetail",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "repoCommitDetailKey",
      key: repoCommitDetailKey(GLOBAL_READ_SCOPE, "o/r", "o1"),
      expectedArea: "commitDetail",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "commitDiffKey",
      key: commitDiffKey(pr, "snap-1", "o1", "a", false),
      expectedArea: "commitDiff",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "repoCommitDiffKey",
      key: repoCommitDiffKey(GLOBAL_READ_SCOPE, "o/r", "o1", "a", false),
      expectedArea: "commitDiff",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "historyKey",
      key: historyKey(pr, "snap-1", "a", "1"),
      expectedArea: "history",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "historyPrefix",
      key: historyPrefix(pr),
      expectedArea: "history",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "searchKey",
      key: searchKey(pr, "snap-1", {
        query: plainQuery("foo"),
        mode: "diff",
        ctx: 3,
        scope: "head",
        include: "",
        exclude: "",
        hideWhitespace: true,
      }),
      expectedArea: "search",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "searchPrefix",
      key: searchPrefix(pr),
      expectedArea: "search",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "definitionsKey",
      key: definitionsKey(pr, "snap-1", {
        commit: "c1",
        scope: "head",
        path: "src/a.ts",
        from: 101,
      }),
      expectedArea: "definition",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "definitionKey",
      key: definitionKey(pr, "snap-1", {
        commit: "c1",
        scope: "head",
        path: "src/a.ts",
        line: 5,
        column: 2,
      }),
      expectedArea: "definition",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "definitionPrefix",
      key: definitionPrefix(pr),
      expectedArea: "definition",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "definitionDisabledKey",
      key: definitionDisabledKey(),
      expectedArea: "definition",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "repoDefinitionsKey",
      key: repoDefinitionsKey(GLOBAL_READ_SCOPE, "o/r", {
        commit: "c1",
        scope: "head",
        path: "src/a.ts",
        from: 101,
      }),
      expectedArea: "definition",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "repoDefinitionKey",
      key: repoDefinitionKey(GLOBAL_READ_SCOPE, "o/r", {
        commit: "c1",
        scope: "head",
        path: "src/a.ts",
        line: 5,
        column: 2,
        diffOid: "c1",
      }),
      expectedArea: "definition",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "repoSearchKey",
      key: repoSearchKey(GLOBAL_READ_SCOPE, "o/r", "c1", "first", {
        query: plainQuery("foo"),
        mode: "diff",
        ctx: 3,
        scope: "head",
        include: "",
        exclude: "",
        hideWhitespace: true,
      }),
      expectedArea: "search",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "mentionableKey",
      key: mentionableKey(pr, "q"),
      expectedArea: "mentionable",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "userProfileKey",
      key: userProfileKey(GLOBAL_READ_SCOPE, "u"),
      expectedArea: "user-profile",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "launchKey",
      key: launchKey,
      expectedArea: "launch",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "hostKey",
      key: hostKey("github.com", "user-profile"),
      expectedArea: "user-profile",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "recentPrsKey",
      key: recentPrsKey(),
      expectedArea: "recent-prs",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "prSearchKey",
      key: prSearchKey("s", "q"),
      expectedArea: "pr-search",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "prSearchPrefix",
      key: prSearchPrefix(),
      expectedArea: "pr-search",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "browseKey",
      key: browseKey({
        scope: "a",
        filter: "author",
        state: "open",
        sort: "updated-desc",
        recentlyClosed: false,
        unresolvedThreads: false,
      }),
      expectedArea: "browse",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "browsePrefix",
      key: browsePrefix(),
      expectedArea: "browse",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "storageKey",
      key: storageKey,
      expectedArea: "storage",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "highlightKey",
      key: highlightKey(pr, "b", "r", "p"),
      expectedArea: "highlight",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "repoHighlightKey",
      key: repoHighlightKey(GLOBAL_READ_SCOPE, "o/r", "b", "rev", "p"),
      expectedArea: "highlight",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "highlightSnippetKey",
      key: highlightSnippetKey(
        "/api/pr/owner/repo/42/highlight/snippets",
        "typescript",
        "const x = 1;\n",
      ),
      expectedArea: "highlight",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "repoHighlightPrefix",
      key: repoHighlightPrefix(GLOBAL_READ_SCOPE, "o/r"),
      expectedArea: "highlight",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "blocksKey",
      key: blocksKey(pr, "b", "r", "p"),
      expectedArea: "blocks",
      expectedPr: "L42",
      expectedScope: null,
    },
    {
      name: "repoBlocksKey",
      key: repoBlocksKey(GLOBAL_READ_SCOPE, "o/r", "b", "r", "p"),
      expectedArea: "blocks",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "commentAnchorKey",
      key: commentAnchorKey(
        pr,
        "snap-1",
        "head",
        "h",
        "b",
        { path: "a", oldPath: null },
        { side: "RIGHT", line: 1 },
      ),
      expectedArea: "comment-anchor",
      expectedPr: "L42",
      expectedScope: "head",
    },
    {
      name: "sessionDisabledKey",
      key: sessionDisabledKey(),
      expectedArea: "session",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "reviewDisabledKey",
      key: reviewDisabledKey(),
      expectedArea: "review",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "notesDisabledKey",
      key: notesDisabledKey(),
      expectedArea: "notes",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "marksDisabledKey",
      key: marksDisabledKey("head"),
      expectedArea: "marks",
      expectedPr: null,
      expectedScope: "head",
    },
    {
      name: "statusDisabledKey",
      key: statusDisabledKey(),
      expectedArea: "status",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "checksDisabledKey",
      key: checksDisabledKey(),
      expectedArea: "checks",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "commitChecksDisabledKey",
      key: commitChecksDisabledKey(),
      expectedArea: "commit-checks",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "mergeBoxDisabledKey",
      key: mergeBoxDisabledKey(),
      expectedArea: "merge",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "mergeOperationsDisabledKey",
      key: mergeOperationsDisabledKey(),
      expectedArea: "merge-operations",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "checkAnnotationsDisabledKey",
      key: checkAnnotationsDisabledKey("head"),
      expectedArea: "annotations",
      expectedPr: null,
      expectedScope: "head",
    },
    {
      name: "dependencyChangesDisabledKey",
      key: dependencyChangesDisabledKey("head"),
      expectedArea: "dependency-changes",
      expectedPr: null,
      expectedScope: "head",
    },
    {
      name: "dependencyInsightDisabledKey",
      key: dependencyInsightDisabledKey(),
      expectedArea: "dependency-insight",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "rangeDisabledKey",
      key: rangeDisabledKey(),
      expectedArea: "range",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "diffDisabledKey",
      key: diffDisabledKey("snap-1", "head", "a.ts", 3, true),
      expectedArea: "diff",
      expectedPr: null,
      expectedScope: "head",
    },
    {
      name: "diffDisabledKey(bare)",
      key: diffDisabledKey(),
      expectedArea: "diff",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "movesDisabledKey",
      key: movesDisabledKey(),
      expectedArea: "moves",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "moveComparisonDisabledKey",
      key: moveComparisonDisabledKey(),
      expectedArea: "move-compare",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "movedSinceReviewDisabledKey",
      key: movedSinceReviewDisabledKey(),
      expectedArea: "moves-since-review",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "movedSinceReviewComparisonDisabledKey",
      key: movedSinceReviewComparisonDisabledKey(),
      expectedArea: "moves-since-review-compare",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "shapeDisabledKey",
      key: shapeDisabledKey(),
      expectedArea: "shape",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "excerptDisabledKey",
      key: excerptDisabledKey(),
      expectedArea: "excerpt",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "lineMapDisabledKey",
      key: lineMapDisabledKey({ rev: "1", path: "a" }, { rev: "2", path: "b" }),
      expectedArea: "linemap",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "blobLinesDisabledKey",
      key: blobLinesDisabledKey("1", "a", 1, 10),
      expectedArea: "lines",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "cloneDisabledKey",
      key: cloneDisabledKey(),
      expectedArea: "clone",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "lineHistoryDisabledKey",
      key: lineHistoryDisabledKey(),
      expectedArea: "lineHistory",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "fileBlameDisabledKey",
      key: fileBlameDisabledKey(),
      expectedArea: "fileBlame",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "blobDisabledKey",
      key: blobDisabledKey(),
      expectedArea: "blob",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "commitDetailDisabledKey",
      key: commitDetailDisabledKey(),
      expectedArea: "commitDetail",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "commitDiffDisabledKey",
      key: commitDiffDisabledKey(),
      expectedArea: "commitDiff",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "historyDisabledKey",
      key: historyDisabledKey(),
      expectedArea: "history",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "searchDisabledKey",
      key: searchDisabledKey(),
      expectedArea: "search",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "mentionableDisabledKey",
      key: mentionableDisabledKey("foo"),
      expectedArea: "mentionable",
      expectedPr: null,
      expectedScope: null,
    },
    {
      name: "highlightDisabledKey",
      key: highlightDisabledKey(),
      expectedArea: "highlight",
      expectedPr: null,
      expectedScope: null,
    },
  ];

  it.each(table)("$name decodes correctly", ({ key, expectedArea, expectedPr, expectedScope }) => {
    expect(keyArea(key)).toBe(expectedArea);
    if (expectedArea) {
      expect(isArea(key, expectedArea)).toBe(true);
    }
    expect(keyPr(key)).toBe(expectedPr);
    expect(keyScope(key)).toBe(expectedScope);
  });
});

describe("accessors return fresh arrays per call without module-level caching", () => {
  const pr: PrRefPayload = {
    locator: "L42",
    repoPath: "owner/repo",
    repoName: "repo",
    repoOwner: "owner",
    number: 42,
  };

  it("returns fresh array instances", () => {
    expect(diffKey(pr, "snap-1", "head", "a.ts", 3, true)).not.toBe(
      diffKey(pr, "snap-1", "head", "a.ts", 3, true),
    );
    expect(rangeViewKey(pr, "snap-1", "head", "shown")).not.toBe(
      rangeViewKey(pr, "snap-1", "head", "shown"),
    );
    expect(marksKey(pr, "snap-1", "head", "shown")).not.toBe(
      marksKey(pr, "snap-1", "head", "shown"),
    );
    expect(highlightKey(pr, "b1", "r1", "p1")).not.toBe(highlightKey(pr, "b1", "r1", "p1"));
    expect(marksPrefix(pr)).not.toBe(marksPrefix(pr));
    expect(rangeViewsKey(pr)).not.toBe(rangeViewsKey(pr));
  });
});

describe("disabled key accessors follow Contract 1 prefix hierarchy roots", () => {
  it("retains Contract 1 prefix hierarchy roots", () => {
    expect(sessionDisabledKey()).toEqual(["pr", "none", "session", "account"]);
    expect(reviewDisabledKey()).toEqual(["pr", "none", "review", "account"]);
    expect(notesDisabledKey()).toEqual(["pr", "none", "notes"]);
    expect(marksDisabledKey("head")).toEqual(["pr", "none", "marks", "head"]);
    expect(statusDisabledKey()).toEqual(["pr", "none", "status", "account"]);
    expect(checksDisabledKey()).toEqual(["pr", "none", "checks", "account"]);
    expect(commitChecksDisabledKey()).toEqual(["pr", "none", "commit-checks"]);
    expect(mergeBoxDisabledKey()).toEqual(["pr", "none", "merge", "box"]);
    expect(mergeOperationsDisabledKey()).toEqual(["pr", "none", "merge", "operations"]);
    expect(checkAnnotationsDisabledKey("head")).toEqual(["pr", "none", "annotations", "head"]);
    expect(dependencyChangesDisabledKey("head")).toEqual([
      "pr",
      "none",
      "dependencies",
      "changes",
      "head",
      "",
      "",
    ]);
    expect(dependencyInsightDisabledKey()).toEqual([
      "pr",
      "none",
      "dependencies",
      "insight",
      "none",
      "",
      "",
      "",
      "",
      "",
      "",
    ]);
    expect(rangeDisabledKey()).toEqual(["pr", "none", "range"]);
    expect(diffDisabledKey("snap-1", "head", "a.ts", 3, true)).toEqual([
      "pr",
      "none",
      "diff",
      "snap-1",
      "head",
      "a.ts",
      3,
      true,
    ]);
    expect(diffDisabledKey()).toEqual(["pr", "none", "diff"]);
    expect(movesDisabledKey()).toEqual(["pr", "none", "moves"]);
    expect(moveComparisonDisabledKey()).toEqual(["pr", "none", "move-compare"]);
    expect(movedSinceReviewDisabledKey()).toEqual(["pr", "none", "moves-since-review"]);
    expect(movedSinceReviewComparisonDisabledKey()).toEqual([
      "pr",
      "none",
      "moves-since-review-compare",
    ]);
    expect(shapeDisabledKey()).toEqual(["pr", "none", "shape"]);
    expect(bulkDiffDisabledKey()).toEqual(["pr", "none", "diff-bulk"]);
    expect(excerptDisabledKey()).toEqual(["pr", "none", "excerpt"]);
    expect(lineMapDisabledKey({ rev: "1", path: "a" }, { rev: "2", path: "b" })).toEqual([
      "pr",
      "none",
      "linemap",
      "1",
      "2",
    ]);
    expect(blobLinesDisabledKey("r1", "p1", 1, 10)).toEqual([
      "pr",
      "none",
      "lines",
      "r1",
      "p1",
      1,
      10,
    ]);
    expect(cloneDisabledKey()).toEqual(["global", "clone", "none"]);
    expect(lineHistoryDisabledKey()).toEqual(["pr", "none", "lineHistory"]);
    expect(fileBlameDisabledKey()).toEqual(["pr", "none", "blame"]);
    expect(blobDisabledKey()).toEqual(["pr", "none", "blob"]);
    expect(commitDetailDisabledKey()).toEqual(["pr", "none", "commit"]);
    expect(commitDiffDisabledKey()).toEqual(["pr", "none", "commitDiff"]);
    expect(historyDisabledKey()).toEqual(["pr", "none", "history"]);
    expect(searchDisabledKey()).toEqual(["pr", "none", "search"]);
    expect(mentionableDisabledKey("foo")).toEqual(["pr", "none", "mentionable", "foo"]);
    expect(lineBeforeDisabledKey()).toEqual(["pr", "none", "lineBefore"]);
    expect(nextCommitDisabledKey()).toEqual(["pr", "none", "nextCommit"]);
    expect(commentAnchorDisabledKey()).toEqual(["pr", "none", "comment-anchor"]);
    expect(highlightDisabledKey()).toEqual(["global", "highlight", "none"]);
    expect(activityDisabledKey()).toEqual(["global", "activity", "none"]);
    expect(identityDisabledKey()).toEqual(["global", "identity", "none"]);
  });

  it("negative types: explicit pins require canonical complete inputs and reset exposes no Query", () => {
    if (false as boolean) {
      // @ts-expect-error explicit pin requires a destination
      void fetchLineMap(fixtureRef, "A", { rev: "r", path: "f" });
      // @ts-expect-error explicit pin overload requires target
      commentAnchorQuery(fixtureRef, "A", "head", { path: "f", oldPath: "f", displayPath: "f" });
      // @ts-expect-error snapshot-bound commitChecksKey requires an explicit snapshotId pin
      commitChecksKey(fixtureRef);
    }
  });
});

describe("every accessor output starts with its hierarchy root", () => {
  const pr: PrRefPayload = {
    locator: "L42",
    repoPath: "owner/repo",
    repoName: "repo",
    repoOwner: "owner",
    number: 42,
  };

  const prScopedKeys: readonly (readonly unknown[])[] = [
    prPrefix(pr),
    dependencyInsightKey(pr, { ecosystem: "npm", name: "foo", version: "1", range: "1" }),
    dependencyInsightPrefix(pr),
    dependencyInsightDisabledKey(),
    sessionKey(pr),
    sessionPrefix(pr),
    reviewKey(pr),
    reviewPrefix(pr),
    notesKey(pr, "unbound"),
    notesKey(pr, "snap-1"),
    notesPrefix(pr),
    notesPrefix(pr, "snap-1"),
    marksKey(pr, "snap-1", "head", "shown"),
    marksPrefix(pr),
    marksPrefix(pr, "snap-1"),
    marksPrefix(pr, "snap-1", "head"),
    statusKey(pr),
    statusPrefix(pr),
    checksKey(pr),
    checksPrefix(pr),
    commitChecksKey(pr, "snap-1"),
    commitChecksPrefix(pr),
    commitChecksPrefix(pr, "snap-1"),
    mergeBoxKey(pr),
    mergeBoxPrefix(pr),
    mergeOperationsKey(pr),
    mergeOperationsPrefix(pr),
    checkAnnotationsKey(pr, "snap-1", "head"),
    checkAnnotationsPrefix(pr),
    checkAnnotationsPrefix(pr, "snap-1"),
    dependencyChangesKey(pr, "snap-1", "head"),
    dependencyChangesPrefix(pr),
    dependencyChangesPrefix(pr, "snap-1"),
    dependencyScreenBatchKey(pr, []),
    dependencyScreensPrefix(pr),
    rangeViewKey(pr, "snap-1", "head", "shown"),
    rangeViewsKey(pr),
    rangePrefix(pr),
    rangePrefix(pr, "snap-1"),
    diffKey(pr, "snap-1", "head", "a.ts", 3, true),
    diffPrefix(pr),
    diffPrefix(pr, "snap-1"),
    shapeKey(pr, "snap-1", "head", "h", false),
    shapePrefix(pr),
    shapePrefix(pr, "snap-1"),
    bulkDiffKey(pr, "snap-1", "head", 3, false),
    bulkDiffPrefix(pr),
    bulkDiffPrefix(pr, "snap-1"),
    movesKey(pr, "snap-1", "head"),
    movesPrefix(pr),
    movesPrefix(pr, "snap-1"),
    moveComparisonKey(pr, "snap-1", "m1", "head", "b", "h"),
    moveComparisonPrefix(pr),
    moveComparisonPrefix(pr, "snap-1"),
    movedSinceReviewKey(pr, "snap-1"),
    movedSinceReviewPrefix(pr),
    movedSinceReviewPrefix(pr, "snap-1"),
    movedSinceReviewComparisonKey(pr, "snap-1", "m1"),
    excerptKey(pr, "snap-1", "a.ts"),
    excerptPrefix(pr),
    excerptPrefix(pr, "snap-1"),
    lineMapKey(pr, "snap-1", { rev: "1", path: "a" }, { rev: "2", path: "b" }),
    lineMapPrefix(pr),
    lineMapPrefix(pr, "snap-1"),
    blobLinesKey(pr, "snap-1", "1", "a", 1, 10),
    blobLinesPrefix(pr),
    blobLinesPrefix(pr, "snap-1"),
    lineHistoryStepKey(pr, "snap-1", "w1", true, 0, "o1"),
    lineHistoryBase(
      pr,
      "snap-1",
      { rev: "1", path: "a", line: 1, side: "RIGHT" },
      { deep: false, ws: false, ignored: false },
    ),
    lineHistoryPageKey(
      pr,
      "snap-1",
      { rev: "1", path: "a", line: 1, side: "RIGHT" },
      { deep: false, ws: false, ignored: false },
      0,
      null,
    ),
    lineHistoryPrefix(pr),
    fileBlameKey(pr, "snap-1", "a", "1", true),
    fileBlamePrefix(pr),
    fileBlamePrefix(pr, "snap-1"),
    blobKey(pr, "snap-1", "a", "1"),
    blobPrefix(pr),
    blobPrefix(pr, "snap-1"),
    nextCommitKey(pr, "snap-1", "o1"),
    commitDetailKey(pr, "snap-1", "o1"),
    commitDiffKey(pr, "snap-1", "o1", "a", false),
    historyKey(pr, "snap-1", "a", "1"),
    historyPrefix(pr),
    historyPrefix(pr, "snap-1"),
    searchKey(pr, "snap-1", {
      query: plainQuery("q"),
      mode: "diff",
      ctx: 3,
      scope: "head",
      include: "",
      exclude: "",
      hideWhitespace: false,
    }),
    searchPrefix(pr),
    searchPrefix(pr, "snap-1"),
    mentionableKey(pr, "q"),
    mentionablePrefix(pr),
    commentAnchorKey(
      pr,
      "snap-1",
      "head",
      "h",
      "b",
      { path: "a", oldPath: null },
      { side: "RIGHT", line: 1 },
    ),
    commentAnchorPrefix(pr),
    commentAnchorPrefix(pr, "snap-1"),
    sessionDisabledKey(),
    reviewDisabledKey(),
    notesDisabledKey(),
    marksDisabledKey("head"),
    statusDisabledKey(),
    checksDisabledKey(),
    commitChecksDisabledKey(),
    mergeBoxDisabledKey(),
    mergeOperationsDisabledKey(),
    checkAnnotationsDisabledKey("head"),
    dependencyChangesDisabledKey("head"),
    rangeDisabledKey(),
    diffDisabledKey("snap-1", "head", "a.ts", 3, true),
    diffDisabledKey(),
    movesDisabledKey(),
    moveComparisonDisabledKey(),
    movedSinceReviewDisabledKey(),
    movedSinceReviewComparisonDisabledKey(),
    shapeDisabledKey(),
    bulkDiffDisabledKey(),
    excerptDisabledKey(),
    lineMapDisabledKey(),
    blobLinesDisabledKey(),
    lineHistoryDisabledKey(),
    fileBlameDisabledKey(),
    blobDisabledKey(),
    commitDetailDisabledKey(),
    commitDiffDisabledKey(),
    historyDisabledKey(),
    searchDisabledKey(),
    mentionableDisabledKey(),
    nextCommitDisabledKey(),
    commentAnchorDisabledKey(),
  ];

  it.each(prScopedKeys.map((k, i) => [i, k] as const))(
    "PR-scoped key index %i starts with 'pr'",
    (_idx, key) => {
      expect(key[0]).toBe("pr");
    },
  );

  const repoScopedKeys: readonly (readonly unknown[])[] = [
    repoFileBlameKey(GLOBAL_READ_SCOPE, "o/r", "a", "1", true),
    repoFileBlamePrefix(GLOBAL_READ_SCOPE, "o/r"),
    lineBeforeKey({
      scope: GLOBAL_READ_SCOPE,
      repoPath: "o/r",
      rev: "1",
      path: "a",
      line: 1,
      history: "h",
    }),
    repoBlobKey(GLOBAL_READ_SCOPE, "o/r", "a", "1"),
    repoHighlightKey(GLOBAL_READ_SCOPE, "o/r", "b", "1", "a"),
    repoHighlightPrefix(GLOBAL_READ_SCOPE, "o/r"),
    repoHighlightBulkKey(GLOBAL_READ_SCOPE, "o/r", [{ rev: "1", path: "a" }]),
    repoNextCommitKey(GLOBAL_READ_SCOPE, "o/r", "o1"),
    repoCommitDetailKey(GLOBAL_READ_SCOPE, "o/r", "o1"),
    repoCommitDiffKey(GLOBAL_READ_SCOPE, "o/r", "o1", "a", false),
    repoDefinitionsKey(GLOBAL_READ_SCOPE, "o/r", {
      commit: "c1",
      scope: "head",
      path: "a",
      from: 1,
    }),
    repoDefinitionKey(GLOBAL_READ_SCOPE, "o/r", {
      commit: "c1",
      scope: "head",
      path: "a",
      line: 1,
      column: 0,
    }),
    repoSearchKey(GLOBAL_READ_SCOPE, "o/r", "c1", "first", {
      query: plainQuery("q"),
      mode: "repo",
      ctx: 3,
      scope: "head",
      include: "",
      exclude: "",
      hideWhitespace: false,
    }),
  ];

  it.each(repoScopedKeys.map((k, i) => [i, k] as const))(
    "repo-scoped key index %i starts with 'repo'",
    (_idx, key) => {
      expect(key[0]).toBe("repo");
    },
  );

  const globalScopedKeys: readonly (readonly unknown[])[] = [
    heldHostsKey,
    launchKey,
    storageKey,
    storagePrefix,
    highlightKey(pr, "b", "r", "p"),
    highlightPrefix,
    cloneDisabledKey(),
    highlightDisabledKey(),
    activityDisabledKey(),
    identityDisabledKey(),
  ];

  it.each(globalScopedKeys.map((k, i) => [i, k] as const))(
    "global-scoped key index %i starts with 'global'",
    (_idx, key) => {
      expect(key[0]).toBe("global");
    },
  );

  it("the keys of a list over every server start with 'hosts'", () => {
    const list = browseKey({
      scope: "a",
      filter: "author",
      state: "open",
      sort: "updated-desc",
      recentlyClosed: false,
      unresolvedThreads: false,
    });
    expect([list[0], browsePrefix()[0]]).toEqual(["hosts", "hosts"]);
  });
});

const checkRoundTrip = (
  key: readonly unknown[],
  expected: {
    family: KeyArea | null;
    prKey: string | null;
    scope?: string | null;
    snapshotId?: string | null;
    whitespace?: "shown" | "hidden" | null;
  },
) => {
  expect(keyArea(key)).toBe(expected.family);
  if (expected.family) {
    expect(isArea(key, expected.family)).toBe(true);
  }
  expect(keyPr(key)).toBe(expected.prKey);
  if (expected.scope !== undefined) {
    expect(keyScope(key)).toBe(expected.scope);
  }
  if (expected.snapshotId !== undefined) {
    expect(keySnapshotId(key)).toBe(expected.snapshotId);
  }
  if (expected.whitespace !== undefined) {
    expect(keyWhitespace(key)).toBe(expected.whitespace);
  }
  const decoded = decodeKeyIdentity(key);
  expect(decoded.family).toBe(expected.family);
  expect(decoded.prKey).toBe(expected.prKey);
  if (expected.scope !== undefined) {
    expect(decoded.scope).toBe(expected.scope);
  }
  if (expected.snapshotId !== undefined) {
    expect(decoded.snapshotId).toBe(expected.snapshotId);
  }
};

interface RoundTripCase {
  name: string;
  key: readonly unknown[];
  expected: {
    family: KeyArea | null;
    prKey: string | null;
    scope?: string | null;
    snapshotId?: string | null;
    whitespace?: "shown" | "hidden" | null;
  };
}

describe("every decoder round-trips every accessor output", () => {
  const pr: PrRefPayload = {
    locator: "L42",
    repoPath: "owner/repo",
    repoName: "repo",
    repoOwner: "owner",
    number: 42,
  };

  const roundTripCases: readonly RoundTripCase[] = [
    // Live PR-scoped
    {
      name: "sessionKey",
      key: sessionKey(pr),
      expected: { family: "session", prKey: "L42", scope: null, snapshotId: null },
    },
    {
      name: "reviewKey",
      key: reviewKey(pr),
      expected: { family: "review", prKey: "L42", scope: null, snapshotId: null },
    },
    {
      name: "notesKey(unbound)",
      key: notesKey(pr, "unbound"),
      expected: { family: "notes", prKey: "L42", scope: null, snapshotId: "unbound" },
    },
    {
      name: "notesKey(pinned)",
      key: notesKey(pr, "snap-1"),
      expected: { family: "notes", prKey: "L42", scope: null, snapshotId: "snap-1" },
    },
    {
      name: "marksKey(shown)",
      key: marksKey(pr, "snap-1", "head", "shown"),
      expected: {
        family: "marks",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
        whitespace: "shown",
      },
    },
    {
      name: "marksKey(hidden)",
      key: marksKey(pr, "snap-1", "head", "hidden"),
      expected: {
        family: "marks",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
        whitespace: "hidden",
      },
    },
    {
      name: "statusKey",
      key: statusKey(pr),
      expected: { family: "status", prKey: "L42", scope: null, snapshotId: null },
    },
    {
      name: "checksKey",
      key: checksKey(pr),
      expected: { family: "checks", prKey: "L42", scope: null, snapshotId: null },
    },
    {
      name: "commitChecksKey",
      key: commitChecksKey(pr, "snap-1"),
      expected: {
        family: "commit-checks",
        prKey: "L42",
        scope: null,
        snapshotId: "snap-1",
      },
    },
    {
      name: "mergeBoxKey",
      key: mergeBoxKey(pr),
      expected: { family: "merge", prKey: "L42", scope: null, snapshotId: null },
    },
    {
      name: "mergeOperationsKey",
      key: mergeOperationsKey(pr),
      expected: {
        family: "merge-operations",
        prKey: "L42",
        scope: null,
        snapshotId: null,
      },
    },
    {
      name: "checkAnnotationsKey",
      key: checkAnnotationsKey(pr, "snap-1", "head"),
      expected: {
        family: "annotations",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
      },
    },
    {
      name: "dependencyChangesKey",
      key: dependencyChangesKey(pr, "snap-1", "head", "b", "h"),
      expected: {
        family: "dependency-changes",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
      },
    },
    {
      name: "dependencyInsightKey",
      key: dependencyInsightKey("L42", { ecosystem: "npm", name: "foo", version: "1", range: "1" }),
      expected: { family: "dependency-insight", prKey: "L42", scope: null, snapshotId: null },
    },
    {
      name: "dependencyScreenBatchKey",
      key: dependencyScreenBatchKey(pr, []),
      expected: {
        family: "dependency-screens",
        prKey: "L42",
        scope: null,
        snapshotId: null,
      },
    },
    {
      name: "rangeViewKey(shown)",
      key: rangeViewKey(pr, "snap-1", "head", "shown"),
      expected: {
        family: "range",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
        whitespace: "shown",
      },
    },
    {
      name: "rangeViewKey(hidden)",
      key: rangeViewKey(pr, "snap-1", "head", "hidden"),
      expected: {
        family: "range",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
        whitespace: "hidden",
      },
    },
    {
      name: "movesKey",
      key: movesKey(pr, "snap-1", "head"),
      expected: {
        family: "moves",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
        whitespace: "shown",
      },
    },
    {
      name: "movesKey(hidden)",
      key: movesKey(pr, "snap-1", "head", "hidden"),
      expected: {
        family: "moves",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
        whitespace: "hidden",
      },
    },
    {
      name: "moveComparisonKey",
      key: moveComparisonKey(pr, "snap-1", "m1", "head", "b", "h"),
      expected: {
        family: "move-compare",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
        whitespace: "shown",
      },
    },
    {
      name: "moveComparisonKey(hidden)",
      key: moveComparisonKey(pr, "snap-1", "m1", "head", "b", "h", "hidden"),
      expected: {
        family: "move-compare",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
        whitespace: "hidden",
      },
    },
    {
      name: "movedSinceReviewKey",
      key: movedSinceReviewKey(pr, "snap-1"),
      expected: {
        family: "moves-since-review",
        prKey: "L42",
        scope: null,
        snapshotId: "snap-1",
      },
    },
    {
      name: "movedSinceReviewComparisonKey",
      key: movedSinceReviewComparisonKey(pr, "snap-1", "m1"),
      expected: {
        family: "moves-since-review-compare",
        prKey: "L42",
        scope: null,
        snapshotId: "snap-1",
      },
    },
    {
      name: "diffKey",
      key: diffKey(pr, "snap-1", "head", "a.ts", 3, true),
      expected: { family: "diff", prKey: "L42", scope: "head", snapshotId: "snap-1" },
    },
    {
      name: "shapeKey",
      key: shapeKey(pr, "snap-1", "head", "h", false),
      expected: { family: "shape", prKey: "L42", scope: "head", snapshotId: "snap-1" },
    },
    {
      name: "bulkDiffKey",
      key: bulkDiffKey(pr, "snap-1", "head", 3, false),
      expected: {
        family: "diff-bulk",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
      },
    },
    {
      name: "excerptKey",
      key: excerptKey(pr, "snap-1", "a.ts"),
      expected: { family: "excerpt", prKey: "L42", scope: null, snapshotId: "snap-1" },
    },
    {
      name: "lineMapKey",
      key: lineMapKey(pr, "snap-1", { rev: "1", path: "a" }, { rev: "2", path: "b" }),
      expected: { family: "linemap", prKey: "L42", scope: null, snapshotId: "snap-1" },
    },
    {
      name: "blobLinesKey",
      key: blobLinesKey(pr, "snap-1", "r1", "p1", 1, 10),
      expected: { family: "lines", prKey: "L42", scope: null, snapshotId: "snap-1" },
    },
    {
      name: "lineHistoryStepKey",
      key: lineHistoryStepKey(pr, "snap-1", "w1", true, 0, "o1"),
      expected: {
        family: "lineHistory",
        prKey: "L42",
        scope: null,
        snapshotId: "snap-1",
      },
    },
    {
      name: "lineHistoryBase",
      key: lineHistoryBase(
        pr,
        "snap-1",
        { rev: "1", path: "a", line: 1, side: "RIGHT" },
        { deep: false, ws: false, ignored: false },
      ),
      expected: {
        family: "lineHistory",
        prKey: "L42",
        scope: null,
        snapshotId: "snap-1",
      },
    },
    {
      name: "fileBlameKey",
      key: fileBlameKey(pr, "snap-1", "a", "1", true),
      expected: { family: "fileBlame", prKey: "L42", scope: null, snapshotId: "snap-1" },
    },
    {
      name: "blobKey",
      key: blobKey(pr, "snap-1", "a", "1"),
      expected: { family: "blob", prKey: "L42", scope: null, snapshotId: "snap-1" },
    },
    {
      name: "nextCommitKey",
      key: nextCommitKey(pr, "snap-1", "o1"),
      expected: { family: "nextCommit", prKey: "L42", scope: null, snapshotId: "snap-1" },
    },
    {
      name: "commitDetailKey",
      key: commitDetailKey(pr, "snap-1", "o1"),
      expected: {
        family: "commitDetail",
        prKey: "L42",
        scope: null,
        snapshotId: "snap-1",
      },
    },
    {
      name: "commitDiffKey",
      key: commitDiffKey(pr, "snap-1", "o1", "a", false),
      expected: { family: "commitDiff", prKey: "L42", scope: null, snapshotId: "snap-1" },
    },
    {
      name: "historyKey",
      key: historyKey(pr, "snap-1", "a", "1"),
      expected: { family: "history", prKey: "L42", scope: null, snapshotId: "snap-1" },
    },
    {
      name: "searchKey",
      key: searchKey(pr, "snap-1", {
        query: plainQuery("foo"),
        mode: "diff",
        ctx: 3,
        scope: "head",
        include: "",
        exclude: "",
        hideWhitespace: true,
      }),
      expected: { family: "search", prKey: "L42", scope: "head", snapshotId: "snap-1" },
    },
    {
      name: "definitionsKey",
      key: definitionsKey(pr, "snap-1", {
        commit: "c1",
        scope: "head",
        path: "src/a.ts",
        from: 101,
      }),
      expected: { family: "definition", prKey: "L42", scope: "head", snapshotId: "snap-1" },
    },
    {
      name: "definitionKey",
      key: definitionKey(pr, "snap-1", {
        commit: "c1",
        scope: "head",
        path: "src/a.ts",
        line: 5,
        column: 2,
      }),
      expected: {
        family: "definition",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
      },
    },
    {
      name: "mentionableKey",
      key: mentionableKey(pr, "q"),
      expected: { family: "mentionable", prKey: "L42", scope: null, snapshotId: null },
    },
    {
      name: "commentAnchorKey",
      key: commentAnchorKey(
        pr,
        "snap-1",
        "head",
        "h",
        "b",
        { path: "a", oldPath: null },
        { side: "RIGHT", line: 1 },
      ),
      expected: {
        family: "comment-anchor",
        prKey: "L42",
        scope: "head",
        snapshotId: "snap-1",
      },
    },

    // Live Repo-scoped
    {
      name: "repoFileBlameKey",
      key: repoFileBlameKey(GLOBAL_READ_SCOPE, "o/r", "a", "1", true),
      expected: { family: "fileBlame", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "lineBeforeKey",
      key: lineBeforeKey({
        scope: GLOBAL_READ_SCOPE,
        repoPath: "o/r",
        rev: "1",
        path: "a",
        line: 1,
        history: "h",
      }),
      expected: { family: "lineBefore", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "repoBlobKey",
      key: repoBlobKey(GLOBAL_READ_SCOPE, "o/r", "a", "1"),
      expected: { family: "blob", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "repoNextCommitKey",
      key: repoNextCommitKey(GLOBAL_READ_SCOPE, "o/r", "o1"),
      expected: { family: "nextCommit", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "repoCommitDetailKey",
      key: repoCommitDetailKey(GLOBAL_READ_SCOPE, "o/r", "o1"),
      expected: { family: "commitDetail", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "repoDefinitionsKey",
      key: repoDefinitionsKey(GLOBAL_READ_SCOPE, "o/r", {
        commit: "c1",
        scope: "head",
        path: "src/a.ts",
        from: 101,
      }),
      expected: { family: "definition", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "repoDefinitionKey",
      key: repoDefinitionKey(GLOBAL_READ_SCOPE, "o/r", {
        commit: "c1",
        scope: "head",
        path: "a",
        line: 1,
        column: 0,
      }),
      expected: { family: "definition", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "repoSearchKey",
      key: repoSearchKey(GLOBAL_READ_SCOPE, "o/r", "c1", "first", {
        query: plainQuery("q"),
        mode: "repo",
        ctx: 3,
        scope: "head",
        include: "",
        exclude: "",
        hideWhitespace: false,
      }),
      expected: { family: "search", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "repoCommitDiffKey",
      key: repoCommitDiffKey(GLOBAL_READ_SCOPE, "o/r", "o1", "a", false),
      expected: { family: "commitDiff", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "repoHighlightKey",
      key: repoHighlightKey(GLOBAL_READ_SCOPE, "o/r", "b", "rev", "a"),
      expected: { family: "highlight", prKey: null, scope: null, snapshotId: null },
    },

    // Live Global-scoped
    {
      name: "activityKey",
      key: activityKey([pr]),
      expected: { family: "activity", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "identityQueryKey",
      key: identityQueryKey("L42"),
      expected: { family: "identity", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "heldHostsKey",
      key: heldHostsKey,
      expected: { family: "hosts", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "cloneKey",
      key: cloneKey(GLOBAL_READ_SCOPE, "o/r"),
      expected: { family: "clone", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "userProfileKey",
      key: userProfileKey(GLOBAL_READ_SCOPE, "user"),
      expected: { family: "user-profile", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "launchKey",
      key: launchKey,
      expected: { family: "launch", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "hostsKey",
      key: hostsKey("recent-prs"),
      expected: { family: "recent-prs", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "recentPrsKey",
      key: recentPrsKey(),
      expected: { family: "recent-prs", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "prSearchKey",
      key: prSearchKey("s", "q"),
      expected: { family: "pr-search", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "browseKey",
      key: browseKey({
        scope: "a",
        filter: "author",
        state: "open",
        sort: "updated-desc",
        recentlyClosed: false,
        unresolvedThreads: false,
      }),
      expected: { family: "browse", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "storageKey",
      key: storageKey,
      expected: { family: "storage", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "highlightKey",
      key: highlightKey(pr, "b", "r", "p"),
      expected: { family: "highlight", prKey: "L42", scope: null, snapshotId: null },
    },
    {
      name: "blocksKey",
      key: blocksKey(pr, "b", "r", "p"),
      expected: { family: "blocks", prKey: "L42", scope: null, snapshotId: null },
    },

    // Disabled
    {
      name: "sessionDisabledKey",
      key: sessionDisabledKey(),
      expected: { family: "session", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "reviewDisabledKey",
      key: reviewDisabledKey(),
      expected: { family: "review", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "notesDisabledKey",
      key: notesDisabledKey(),
      expected: { family: "notes", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "marksDisabledKey",
      key: marksDisabledKey("head"),
      expected: { family: "marks", prKey: null, scope: "head", snapshotId: null },
    },
    {
      name: "statusDisabledKey",
      key: statusDisabledKey(),
      expected: { family: "status", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "checksDisabledKey",
      key: checksDisabledKey(),
      expected: { family: "checks", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "commitChecksDisabledKey",
      key: commitChecksDisabledKey(),
      expected: { family: "commit-checks", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "mergeBoxDisabledKey",
      key: mergeBoxDisabledKey(),
      expected: { family: "merge", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "mergeOperationsDisabledKey",
      key: mergeOperationsDisabledKey(),
      expected: { family: "merge-operations", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "checkAnnotationsDisabledKey",
      key: checkAnnotationsDisabledKey("head"),
      expected: { family: "annotations", prKey: null, scope: "head", snapshotId: null },
    },
    {
      name: "dependencyChangesDisabledKey",
      key: dependencyChangesDisabledKey("head"),
      expected: { family: "dependency-changes", prKey: null, scope: "head", snapshotId: null },
    },
    {
      name: "dependencyInsightDisabledKey",
      key: dependencyInsightDisabledKey(),
      expected: { family: "dependency-insight", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "rangeDisabledKey",
      key: rangeDisabledKey(),
      expected: { family: "range", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "diffDisabledKey(params)",
      key: diffDisabledKey("snap-1", "head", "a.ts", 3, true),
      expected: { family: "diff", prKey: null, scope: "head", snapshotId: "snap-1" },
    },
    {
      name: "diffDisabledKey(bare)",
      key: diffDisabledKey(),
      expected: { family: "diff", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "movesDisabledKey(params)",
      key: movesDisabledKey("snap-1", "head"),
      expected: { family: "moves", prKey: null, scope: "head", snapshotId: "snap-1" },
    },
    {
      name: "movesDisabledKey(bare)",
      key: movesDisabledKey(),
      expected: { family: "moves", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "moveComparisonDisabledKey",
      key: moveComparisonDisabledKey(),
      expected: { family: "move-compare", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "movedSinceReviewDisabledKey",
      key: movedSinceReviewDisabledKey(),
      expected: { family: "moves-since-review", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "movedSinceReviewComparisonDisabledKey",
      key: movedSinceReviewComparisonDisabledKey(),
      expected: {
        family: "moves-since-review-compare",
        prKey: null,
        scope: null,
        snapshotId: null,
      },
    },
    {
      name: "shapeDisabledKey",
      key: shapeDisabledKey(),
      expected: { family: "shape", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "bulkDiffDisabledKey",
      key: bulkDiffDisabledKey(),
      expected: { family: "diff-bulk", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "excerptDisabledKey(params)",
      key: excerptDisabledKey("snap-1", "a.ts"),
      expected: { family: "excerpt", prKey: null, scope: null, snapshotId: "snap-1" },
    },
    {
      name: "excerptDisabledKey(bare)",
      key: excerptDisabledKey(),
      expected: { family: "excerpt", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "lineMapDisabledKey(params)",
      key: lineMapDisabledKey({ rev: "r1", path: "f" }, { rev: "r2", path: "f" }),
      expected: { family: "linemap", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "lineMapDisabledKey(bare)",
      key: lineMapDisabledKey(),
      expected: { family: "linemap", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "blobLinesDisabledKey(params)",
      key: blobLinesDisabledKey("r", "f", 1, 2),
      expected: { family: "lines", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "blobLinesDisabledKey(bare)",
      key: blobLinesDisabledKey(),
      expected: { family: "lines", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "cloneDisabledKey",
      key: cloneDisabledKey(),
      expected: { family: "clone", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "lineHistoryDisabledKey",
      key: lineHistoryDisabledKey(),
      expected: { family: "lineHistory", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "fileBlameDisabledKey",
      key: fileBlameDisabledKey(),
      expected: { family: "fileBlame", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "blobDisabledKey",
      key: blobDisabledKey(),
      expected: { family: "blob", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "commitDetailDisabledKey",
      key: commitDetailDisabledKey(),
      expected: { family: "commitDetail", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "commitDiffDisabledKey",
      key: commitDiffDisabledKey(),
      expected: { family: "commitDiff", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "historyDisabledKey",
      key: historyDisabledKey(),
      expected: { family: "history", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "searchDisabledKey",
      key: searchDisabledKey(),
      expected: { family: "search", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "mentionableDisabledKey(params)",
      key: mentionableDisabledKey("foo"),
      expected: { family: "mentionable", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "mentionableDisabledKey(bare)",
      key: mentionableDisabledKey(),
      expected: { family: "mentionable", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "lineBeforeDisabledKey",
      key: lineBeforeDisabledKey(),
      expected: { family: "lineBefore", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "nextCommitDisabledKey",
      key: nextCommitDisabledKey(),
      expected: { family: "nextCommit", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "commentAnchorDisabledKey",
      key: commentAnchorDisabledKey(),
      expected: { family: "comment-anchor", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "highlightDisabledKey",
      key: highlightDisabledKey(),
      expected: { family: "highlight", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "activityDisabledKey",
      key: activityDisabledKey(),
      expected: { family: "activity", prKey: null, scope: null, snapshotId: null },
    },
    {
      name: "identityDisabledKey",
      key: identityDisabledKey(),
      expected: { family: "identity", prKey: null, scope: null, snapshotId: null },
    },
  ];

  it.each(roundTripCases)("$name round-trips completely through decoders", ({ key, expected }) => {
    checkRoundTrip(key, expected);
  });

  it("decodes activity query key PRs correctly", () => {
    const actKey = activityKey([pr]);
    expect(keyArea(actKey)).toBe("activity");
    expect(keyPr(actKey)).toBeNull();
    expect(keyActivityPrs(actKey)).toBe("L42");
  });
});

describe("pr-prefix invalidation reaches all areas of the target PR and nothing else", () => {
  it("a pr-prefix invalidation invalidates all areas for target PR, leaving other PRs and global untouched", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const pr1: PrRefPayload = {
      locator: "L1",
      repoPath: "owner/repo",
      repoName: "repo",
      repoOwner: "owner",
      number: 1,
    };
    const pr2: PrRefPayload = {
      locator: "L2",
      repoPath: "owner/repo",
      repoName: "repo",
      repoOwner: "owner",
      number: 2,
    };

    // Seed PR 1 queries across all areas
    const pr1Keys = [
      sessionKey(pr1),
      reviewKey(pr1),
      notesKey(pr1, "snap-1"),
      marksKey(pr1, "snap-1", "head", "shown"),
      rangeViewKey(pr1, "snap-1", "head", "shown"),
      statusKey(pr1),
      checksKey(pr1),
      commitChecksKey(pr1, "snap-1"),
      diffKey(pr1, "snap-1", "head", "a.ts", 3, true),
      shapeKey(pr1, "snap-1", "head", "head-oid", false),
      bulkDiffKey(pr1, "snap-1", "head", 3, false),
      movesKey(pr1, "snap-1", "head"),
      moveComparisonKey(pr1, "snap-1", "m1", "head", "base", "head"),
      movedSinceReviewKey(pr1, "snap-1"),
      excerptKey(pr1, "snap-1", "a.ts"),
      checkAnnotationsKey(pr1, "snap-1", "head"),
      dependencyChangesKey(pr1, "snap-1", "head"),
      mergeBoxKey(pr1),
      mergeOperationsKey(pr1),
      mentionableKey(pr1, "user"),
      blobKey(pr1, "snap-1", "a.ts", "rev1"),
      historyKey(pr1, "snap-1", "a.ts", "rev1"),
      fileBlameKey(pr1, "snap-1", "a.ts", "rev1"),
      nextCommitKey(pr1, "snap-1", "oid1"),
      commitDetailKey(pr1, "snap-1", "oid1"),
      commitDiffKey(pr1, "snap-1", "oid1"),
      lineMapKey(pr1, "snap-1", { rev: "1", path: "a" }, { rev: "2", path: "b" }),
      blobLinesKey(pr1, "snap-1", "rev", "path", 1, 10),
      searchKey(pr1, "snap-1", {
        query: plainQuery("test"),
        mode: "diff",
        ctx: 3,
        scope: "head",
        include: "",
        exclude: "",
        hideWhitespace: false,
      }),
      commentAnchorKey(
        pr1,
        "snap-1",
        "head",
        null,
        null,
        { path: "a.ts", oldPath: null },
        { side: "RIGHT", line: 1 },
      ),
    ];

    for (const key of pr1Keys) {
      client.setQueryData(key, { data: 1 });
    }

    // Seed PR 2 queries
    const pr2Keys = [
      sessionKey(pr2),
      reviewKey(pr2),
      diffKey(pr2, "snap-2", "head", "a.ts", 3, true),
      marksKey(pr2, "snap-2", "head", "shown"),
    ];

    for (const key of pr2Keys) {
      client.setQueryData(key, { data: 2 });
    }

    // Seed global queries
    const globalKeys = [
      launchKey,
      storageKey,
      recentPrsKey(),
      activityKey([pr1, pr2]),
      identityQueryKey("L1"),
      browseKey({
        scope: "head",
        filter: "author",
        state: "open",
        sort: "updated-desc",
        recentlyClosed: false,
        unresolvedThreads: false,
      }),
      userProfileKey(GLOBAL_READ_SCOPE, "octocat"),
    ];

    for (const key of globalKeys) {
      client.setQueryData(key, { global: true });
    }

    // Seed repo queries
    const repoKeys = [
      lineBeforeKey({
        scope: GLOBAL_READ_SCOPE,
        repoPath: "owner/repo",
        rev: "r",
        path: "a.ts",
        line: 1,
        history: "full",
      }),
      repoBlobKey(GLOBAL_READ_SCOPE, "owner/repo", "a.ts", "r"),
    ];

    for (const key of repoKeys) {
      client.setQueryData(key, { repo: true });
    }

    // Invalidate PR 1 using hierarchical prPrefix
    await client.invalidateQueries({ queryKey: prPrefix(pr1) });

    // Every PR 1 query MUST be invalidated
    for (const key of pr1Keys) {
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    }

    // Every PR 2 query MUST NOT be invalidated
    for (const key of pr2Keys) {
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    }

    // Every global query MUST NOT be invalidated
    for (const key of globalKeys) {
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    }

    // Every repo query MUST NOT be invalidated
    for (const key of repoKeys) {
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    }

    client.clear();
  });
});

describe("query-filter cross-PR sweep invalidation", () => {
  it("invalidates an area across all PRs without touching other areas or global", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const pr1: PrRefPayload = {
      locator: "L1",
      repoPath: "owner/repo",
      repoName: "repo",
      repoOwner: "owner",
      number: 1,
    };
    const pr2: PrRefPayload = {
      locator: "L2",
      repoPath: "owner/repo",
      repoName: "repo",
      repoOwner: "owner",
      number: 2,
    };

    const review1 = reviewKey(pr1);
    const review2 = reviewKey(pr2);
    const session1 = sessionKey(pr1);
    const session2 = sessionKey(pr2);
    const diff1 = diffKey(pr1, "snap-1", "head", "a.ts", 3, true);

    client.setQueryData(review1, { review: 1 });
    client.setQueryData(review2, { review: 2 });
    client.setQueryData(session1, { session: 1 });
    client.setQueryData(session2, { session: 2 });
    client.setQueryData(diff1, { diff: 1 });
    client.setQueryData(launchKey, { launch: 1 });

    // Invalidate review queries across PRs
    await client.invalidateQueries({ predicate: (query) => isArea(query.queryKey, "review") });

    expect(client.getQueryState(review1)?.isInvalidated).toBe(true);
    expect(client.getQueryState(review2)?.isInvalidated).toBe(true);
    expect(client.getQueryState(session1)?.isInvalidated).toBe(false);
    expect(client.getQueryState(session2)?.isInvalidated).toBe(false);
    expect(client.getQueryState(diff1)?.isInvalidated).toBe(false);
    expect(client.getQueryState(launchKey)?.isInvalidated).toBe(false);

    client.clear();
  });
});

describe("area matcher boundaries and predicate isolation", () => {
  it("the checks filter does not invalidate snapshots", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pr = fixtureRef;
    const checks = checksQuery(pr);
    const session = sessionQuery(pr);
    client.setQueryData(checks.queryKey, makeChecksPayload());
    client.setQueryData(session.queryKey, makeSession());
    await client.invalidateQueries({
      predicate: (query) => isArea(query.queryKey, "checks"),
      refetchType: "none",
    });
    expect(client.getQueryState(session.queryKey)?.isInvalidated).toBe(false);
    client.clear();
  });

  it.each(["compare", "since-review", "since-review-compare"])(
    "moves round-trips opaque snapshot %s",
    (snapshot) => {
      const pr = fixtureRef;
      const key = movesKey(pr, snapshot, "head");
      expect(keyArea(key)).toBe("moves");
      expect(keyScope(key)).toBe("head");
      expect(keySnapshotId(key)).toBe(snapshot);
    },
  );

  it("per-PR moves prefix does not broaden into comparison and since-review families", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pr = fixtureRef;
    const base = movesKey(pr, "A", "head");
    const compare = moveComparisonKey(pr, "A", "m", "head", "b", "h");
    const since = movedSinceReviewKey(pr, "A");
    for (const key of [base, compare, since]) client.setQueryData(key, {});
    await client.invalidateQueries({ queryKey: movesPrefix(pr), refetchType: "none" });
    expect(client.getQueryState(base)?.isInvalidated).toBe(true);
    expect(client.getQueryState(compare)?.isInvalidated).toBe(false);
    expect(client.getQueryState(since)?.isInvalidated).toBe(false);
    client.clear();
  });

  it("the lines filter reaches actual line queries", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pr = fixtureRef;
    const key = blobLinesKey(pr, "A", "r", "f", 1, 2);
    client.setQueryData(key, {});
    await client.invalidateQueries({
      predicate: (query) => isArea(query.queryKey, "lines"),
      refetchType: "none",
    });
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    client.clear();
  });

  it.each([
    ["marks", marksDisabledKey("head")],
    ["annotations", checkAnnotationsDisabledKey("head")],
    ["dependency changes", dependencyChangesDisabledKey("head")],
    ["linemap", lineMapDisabledKey({ rev: "r1", path: "f" }, { rev: "r2", path: "f" })],
    ["lines", blobLinesDisabledKey("r", "f", 1, 2)],
  ])("%s disabled key does not invent a snapshot", (_, key) => {
    expect(keySnapshotId(key as readonly unknown[])).toBeNull();
  });

  it.each(["definition", "area"])(
    "cancel via %s revokes pending bulk seed authority",
    async (kind) => {
      queryClient.clear();
      const pr = fixtureRef;
      const d = diffQuery(pr, "A", "head", "f", 3, false);
      const response = Promise.withResolvers<Response>();
      vi.stubGlobal(
        "fetch",
        vi.fn(() => response.promise),
      );
      const seed = prefetchDiffs(pr, "A", "head", ["f"], 3, false);
      const bulk = diffBulkQuery(pr, "A", "head", ["f"], 3, false);
      await queryClient.cancelQueries(
        kind === "definition"
          ? { queryKey: bulk.queryKey, exact: true }
          : { predicate: (query) => isArea(query.queryKey, "diff") },
      );
      response.resolve(
        new Response(
          JSON.stringify({
            diffs: [{ files: [], revs: { left: "late", right: "r" }, whitespaceOnly: false }],
          }),
        ),
      );
      await seed;
      await new Promise((r) => setTimeout(r, 0));
      expect(queryClient.getQueryData(d.queryKey)).toBeUndefined();
      queryClient.clear();
    },
  );

  it("MoveComparison failed-line retry reaches the failed line entry", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pr = fixtureRef;
    const d = blobLinesQuery(pr, "A", "r", "f", 1, 2);
    await client
      .fetchQuery({
        ...d,
        queryFn: async () => {
          throw new Error("failed lines");
        },
      })
      .catch(() => {});
    expect(client.getQueryState(d.queryKey)?.status).toBe("error");
    await client.resetQueries({
      predicate: (query) => isArea(query.queryKey, "lines") && query.state.status === "error",
    });
    expect(client.getQueryState(d.queryKey)?.error).toBeNull();
    client.clear();
  });

  it.each(["invalidate", "remove", "reset", "cancel"])(
    "the %s filter reaches exactly both PRs in its family",
    async (operation) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const pr = fixtureRef;
      const refs = [pr, testRef(pr.number + 1)];
      const defs = refs.map(checksQuery);
      const other = sessionQuery(pr);
      for (const d of defs) client.setQueryData(d.queryKey, makeChecksPayload());
      client.setQueryData(other.queryKey, makeSession());
      if (operation === "cancel") {
        const aborted: string[] = [];
        for (const d of [...defs, other])
          void client
            .fetchQuery({
              queryKey: d.queryKey,
              staleTime: 0,
              queryFn: ({ signal }: { signal: AbortSignal }) =>
                new Promise<never>((_resolve) => {
                  signal.addEventListener("abort", () => aborted.push(hashKey(d.queryKey)));
                }),
            })
            .catch(() => {});
        await client.cancelQueries({ predicate: (query) => isArea(query.queryKey, "checks") });
        expect(aborted.toSorted()).toEqual(defs.map((d) => hashKey(d.queryKey)).toSorted());
      } else {
        if (operation === "invalidate")
          await client.invalidateQueries({
            predicate: (query) => isArea(query.queryKey, "checks"),
            refetchType: "none",
          });
        else if (operation === "reset")
          await client.resetQueries({ predicate: (query) => isArea(query.queryKey, "checks") });
        else client.removeQueries({ predicate: (query) => isArea(query.queryKey, "checks") });
        for (const d of defs) {
          if (operation === "invalidate")
            expect(client.getQueryState(d.queryKey)?.isInvalidated).toBe(true);
          else expect(client.getQueryData(d.queryKey)).toBeUndefined();
        }
        expect(client.getQueryData(other.queryKey)).toEqual(makeSession());
        expect(client.getQueryState(other.queryKey)?.isInvalidated).toBe(false);
      }
      client.clear();
    },
  );

  it("moves and moved-since accessors do not merge previously distinct identities", () => {
    const pr = fixtureRef;
    expect(movesKey(pr, "since-review", "head")).not.toEqual(movedSinceReviewKey(pr, "head"));
  });

  it("resolution refresh does not clear marks for a different legacy pin", () => {
    queryClient.clear();
    const pr = fixtureRef;
    queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
    const old = marksQuery(pr, "unbound", "head", "shown");
    queryClient.setQueryData(old.queryKey, emptyMarks);
    refreshMovedScope(prKey(pr), "head", "A");
    expect(queryClient.getQueryData(old.queryKey)).toEqual(emptyMarks);
    queryClient.clear();
  });

  it("resolution refresh starts only one read for an active marks variant", async () => {
    queryClient.clear();
    const pr = fixtureRef;
    queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
    const d = marksQuery(pr, "A", "head", "shown");
    queryClient.setQueryData(d.queryKey, emptyMarks);
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: unknown) => {
        urls.push(String(url));
        return new Promise<Response>(() => {});
      }),
    );
    const observer = new QueryObserver(queryClient, d);
    const off = observer.subscribe(() => {});
    refreshMovedScope(prKey(pr), "head", "A");
    await new Promise((r) => setTimeout(r, 0));
    off();
    vi.unstubAllGlobals();
    expect(urls.filter((u) => u.includes("/marks"))).toHaveLength(1);
    queryClient.clear();
  });

  describe("disabled key identity and snapshot retention", () => {
    it.each([
      ["diff", diffDisabledKey("A", "head", "f", 3, true)],
      ["moves", movesDisabledKey("A", "head")],
      ["excerpt", excerptDisabledKey("A", "f")],
    ])("%s disabled accessor retains the snapshot actually supplied", (_, key) => {
      expect(keySnapshotId(key)).toBe("A");
    });

    it("parameterized disabled diff retains path/context/whitespace", () => {
      expect(decodeKeyIdentity(diffDisabledKey("A", "head", "f", 3, true))).toMatchObject({
        snapshotId: "A",
        scope: "head",
        path: "f",
        context: 3,
        hideWhitespace: true,
      });
    });

    it("actual MoveComparison Retry retains the parents all-PR failed-lines reach", async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      resetUi({ pr: fixtureRef, scope: "head", path: "src.ts", booted: true, routeSettled: true });
      client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
      client.setQueryData(marksQuery(fixtureRef, "A", "head", "shown").queryKey, emptyMarks);
      const move = {
        id: "r2-move",
        kind: "exact" as const,
        source: { path: "src.ts", startLine: 10, endLine: 12 },
        target: { path: "dst.ts", startLine: 50, endLine: 52 },
      };
      client.setQueryData(
        moveComparisonQuery(fixtureRef, "A", move.id, "head", "base1", "head1").queryKey,
        {
          base: "base1",
          head: "head1",
          move,
          sourceLines: ["a", "b", "c"],
          targetLines: ["a", "b", "c"],
        },
      );
      const other = testRef(fixtureRef.number + 1);
      const otherDef = blobLinesQuery(other, "B", "r", "other.ts", 1, 2);
      await client
        .fetchQuery({
          ...otherDef,
          queryFn: async () => {
            throw new Error("other PR lines failed");
          },
        })
        .catch(() => {});
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({
          ok: false,
          status: 500,
          headers: new Headers(),
          json: async () => ({ error: "lines failed" }),
        })),
      );
      render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(MoveComparison, {
            move,
            expectedBase: "base1",
            expectedHead: "head1",
            onClose: () => {},
          }),
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));
      await waitFor(() =>
        expect(screen.getByText("Failed to load surrounding context.")).toBeTruthy(),
      );
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(client.getQueryState(otherDef.queryKey)?.error).toBeNull();
      client.clear();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it("without a PR the normal comparison has no failed-lines Retry branch", () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      resetUi({ pr: null, scope: "head", booted: true, routeSettled: true });
      const move = {
        id: "r2-move",
        kind: "exact" as const,
        source: { path: "src.ts", startLine: 10, endLine: 12 },
        target: { path: "dst.ts", startLine: 50, endLine: 52 },
      };
      const fetch = vi.fn(() => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", fetch);
      render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(MoveComparison, {
            move,
            expectedBase: "base1",
            expectedHead: "head1",
            onClose: () => {},
          }),
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      client.clear();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it("failedOnly area reset preserves successful entries while clearing failed ones", async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const failed = blobLinesQuery(fixtureRef, "A", "r", "failed", 1, 2);
      const ok = blobLinesQuery(fixtureRef, "A", "r", "ok", 1, 2);
      client.setQueryData(ok.queryKey, {
        rev: "r",
        path: "ok",
        from: 1,
        to: 2,
        lines: ["one", "two"],
      });
      await client
        .fetchQuery({
          ...failed,
          queryFn: async () => {
            throw new Error("failed");
          },
        })
        .catch(() => {});
      await client.resetQueries({
        predicate: (query) => isArea(query.queryKey, "lines") && query.state.status === "error",
      });
      expect(client.getQueryState(failed.queryKey)?.error).toBeNull();
      expect(client.getQueryData(ok.queryKey)).toEqual({
        rev: "r",
        path: "ok",
        from: 1,
        to: 2,
        lines: ["one", "two"],
      });
      client.clear();
    });
  });
});

describe("account segments follow the PR's identity", () => {
  const work: PrActingPayload = {
    identityKey: "u-work",
    login: "work",
    revision: "rev-work",
    notice: null,
    choices: [],
    scopes: {
      repo: { key: "octo/purr", label: "octo/purr" },
      owner: { key: "octo", label: "octo" },
    },
  };

  it("PR keys carry the PR's revision", async () => {
    const uninstall = installPrScope();
    try {
      await setAccountRevision("rev-global");
      queryClient.setQueryData(actingKey(fixtureRef), adoptActing(fixtureRef, work));
      for (const key of [
        sessionKey(fixtureRef),
        reviewKey(fixtureRef),
        statusKey(fixtureRef),
        checksKey(fixtureRef),
        mergeBoxKey(fixtureRef),
        rangeViewKey(fixtureRef, "snap", "head"),
      ])
        expect(key.at(-1)).toBe("account:rev-work");
      // A PR with no acting answer yet names no revision.
      expect(sessionKey(testRef(8)).at(-1)).toBe("account");
    } finally {
      uninstall();
      resetAccountRevisionForTests();
    }
  });

  it("a PR key built under the revision its hook read never looks the PR's answer up", async () => {
    const uninstall = installPrScope();
    try {
      await setAccountRevision("rev-global");
      queryClient.setQueryData(actingKey(fixtureRef), adoptActing(fixtureRef, work));
      const lookups = vi.spyOn(queryClient, "getQueryData");
      for (const key of [
        sessionKey(fixtureRef, "rev-read"),
        reviewKey(fixtureRef, "rev-read"),
        rangeViewKey(fixtureRef, "snap", "head", "shown", "rev-read"),
        mentionableKey(fixtureRef, "", "rev-read"),
      ])
        expect(key.at(-1)).toBe("account:rev-read");
      expect(sessionKey(fixtureRef, null).at(-1)).toBe("account");
      expect(lookups).not.toHaveBeenCalled();
      // Not read yet: the PR's own answer, as before.
      expect(sessionKey(fixtureRef, undefined).at(-1)).toBe("account:rev-work");
      lookups.mockRestore();
    } finally {
      uninstall();
      resetAccountRevisionForTests();
    }
  });

  it("the lists over every server carry every account's revision", async () => {
    const uninstall = installPrScope();
    try {
      await setAccountRevision("rev-global");
      queryClient.setQueryData(actingKey(fixtureRef), adoptActing(fixtureRef, work));
      for (const key of [usageKey(), recentPrsKey(), activityKey([fixtureRef])])
        expect(key.slice(0, 2)).toEqual(["hosts", expect.stringContaining("rev-global")]);
      // The "no PR" keys too.
      expect(sessionDisabledKey().at(-1)).toBe("account:rev-global");
    } finally {
      uninstall();
      resetAccountRevisionForTests();
    }
  });

  it("without PR scoping PR keys keep the global revision", async () => {
    await setAccountRevision("rev-global");
    try {
      expect(sessionKey(fixtureRef).at(-1)).toBe("account:rev-global");
    } finally {
      resetAccountRevisionForTests();
    }
  });
});

// Transient query failures settle after the native quick retries.
configure({ asyncUtilTimeout: 9000 });
vi.setConfig({ testTimeout: 15000 });
