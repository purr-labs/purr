// `mergeBrowsePages` (@purr/api-types): the one browse-row merge, run by the server per merged
// answer and by the client across Load-more pages (PR 5b, Task B1).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeBrowsePages, type BrowsePrRow, type BrowseSource } from "@purr/api-types";

const row = (number: number, overrides: Partial<BrowsePrRow> = {}): BrowsePrRow => ({
  owner: "octo",
  repo: "smoke",
  number,
  source: "search",
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-20T00:00:00Z",
  isDraft: false,
  headRefName: "x",
  reviewDecision: null,
  checks: null,
  mergeable: "UNKNOWN",
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  baseRefName: "main",
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
  ...overrides,
});

const SOURCES: readonly BrowseSource[] = [
  { userId: "U_octocat", status: "ok" },
  { userId: "U_hubot", status: "ok" },
];

void test("pages without sources dedupe as dedupeByKey: the first copy wins, keyed as spelled", () => {
  const first = row(1, { title: "first" });
  const later = row(1, { title: "later", searchRank: 0 });
  const otherSpelling = row(1, { owner: "Octo", title: "other spelling" });
  const two = row(2);
  const merged = mergeBrowsePages([{ rows: [first, two] }, { rows: [later, otherSpelling] }]);
  assert.equal(merged.length, 3);
  assert.equal(merged[0], first, "the first copy is the same object");
  assert.equal(merged[1], two);
  assert.equal(merged[2], otherSpelling, "another spelling is another key, as dedupeByKey keys");
});

void test("a row nothing merges into is returned as the same object (I5)", () => {
  const a = row(1, { as: ["U_octocat"], via: ["U_octocat"] });
  const b = row(2, { as: ["U_hubot"] });
  const page = [a, b];
  const merged = mergeBrowsePages([{ rows: page, sources: SOURCES }]);
  assert.equal(merged[0], a);
  assert.equal(merged[1], b);
  // A copy that adds nothing (same identity, no smaller rank) keeps the same object too.
  const again = mergeBrowsePages([
    { rows: page, sources: SOURCES },
    { rows: [row(1, { as: ["U_octocat"] })], sources: SOURCES },
  ]);
  assert.equal(again[0], a);
});

void test("as unions in first-seen order; the first copy's fields win", () => {
  const merged = mergeBrowsePages([
    { rows: [row(1, { as: ["U_hubot"], title: "hubot's copy" })], sources: SOURCES },
    { rows: [row(1, { as: ["U_octocat"], title: "octocat's copy" })], sources: SOURCES },
    { rows: [row(1, { as: ["U_carol", "U_hubot"] })], sources: SOURCES },
  ]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]?.as, ["U_hubot", "U_octocat", "U_carol"]);
  assert.equal(merged[0]?.title, "hubot's copy");
});

void test("a row whose merged as differs from its via loses the via (R2)", () => {
  const firstPage = row(1, { as: ["U_octocat"], via: ["U_octocat"] });
  const merged = mergeBrowsePages([
    { rows: [firstPage], sources: SOURCES },
    { rows: [row(1, { as: ["U_hubot"] })], sources: SOURCES },
  ]);
  assert.deepEqual(merged[0]?.as, ["U_octocat", "U_hubot"]);
  assert.equal(merged[0]?.via, undefined, "the grown row still decides");
  assert.deepEqual(firstPage.via, ["U_octocat"], "the input row is not changed");

  // A two-identity via survives a copy that adds nothing new to it.
  const both = row(2, { as: ["U_octocat", "U_hubot"], via: ["U_octocat", "U_hubot"] });
  const kept = mergeBrowsePages([
    { rows: [both], sources: SOURCES },
    { rows: [row(2, { as: ["U_hubot"], searchRank: 0 })], sources: SOURCES },
  ]);
  assert.deepEqual(kept[0]?.via, ["U_octocat", "U_hubot"]);
});

void test("a merged copy keeps the smallest searchRank", () => {
  const merged = mergeBrowsePages([
    { rows: [row(1, { as: ["U_octocat"], searchRank: 3 })], sources: SOURCES },
    { rows: [row(1, { as: ["U_hubot"], searchRank: 1 })], sources: SOURCES },
  ]);
  assert.equal(merged[0]?.searchRank, 1);
  const unranked = mergeBrowsePages([
    { rows: [row(1, { as: ["U_octocat"] })], sources: SOURCES },
    { rows: [row(1, { as: ["U_hubot"], searchRank: 4 })], sources: SOURCES },
  ]);
  assert.equal(unranked[0]?.searchRank, 4);
});
