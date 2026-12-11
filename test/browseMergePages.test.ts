// `mergeBrowsePages` (@purr/api-types): the one browse-row merge, run by the server per merged
// answer and by the client across Load-more pages (PR 5b, Task B1).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mergeBrowsePages,
  type BrowsePrRow,
  type BrowseSource,
  type PrStackSummaryRead,
} from "@purr/api-types";
import type { PrRef } from "@purr/github-refs";

import { legacyKeyAsGiven } from "../src/providers/github/prKeys.ts";

/** A browse row as the server merges it, before the wire names it by locator. */
type RowRead = BrowsePrRow<PrRef, PrStackSummaryRead>;

const row = (number: number, overrides: Partial<RowRead> = {}): RowRead => ({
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

const timed = (readAt: string): readonly BrowseSource[] => [
  { identityKey: "U_octocat", status: "ok", readAt: "2026-11-30T12:00:00Z" },
  { identityKey: "U_hubot", status: "ok", readAt },
];

const SOURCES: readonly BrowseSource[] = [
  { identityKey: "U_octocat", status: "ok" },
  { identityKey: "U_hubot", status: "ok" },
];

void test("pages without sources dedupe as dedupeByKey: the first copy wins, keyed as spelled", () => {
  const first = row(1, { title: "first" });
  const later = row(1, { title: "later", searchRank: 0 });
  const otherSpelling = row(1, { owner: "Octo", title: "other spelling" });
  const two = row(2);
  const merged = mergeBrowsePages(
    [{ rows: [first, two] }, { rows: [later, otherSpelling] }],
    legacyKeyAsGiven,
  );
  assert.equal(merged.length, 3);
  assert.equal(merged[0], first, "the first copy is the same object");
  assert.equal(merged[1], two);
  assert.equal(merged[2], otherSpelling, "another spelling is another key, as dedupeByKey keys");
});

void test("a row nothing merges into is returned as the same object (I5)", () => {
  const a = row(1, { as: ["U_octocat"], via: ["U_octocat"] });
  const b = row(2, { as: ["U_hubot"] });
  const page = [a, b];
  const merged = mergeBrowsePages([{ rows: page, sources: SOURCES }], legacyKeyAsGiven);
  assert.equal(merged[0], a);
  assert.equal(merged[1], b);
  // A copy that adds nothing (same identity, no smaller rank) keeps the same object too.
  const again = mergeBrowsePages(
    [
      { rows: page, sources: SOURCES },
      { rows: [row(1, { as: ["U_octocat"] })], sources: SOURCES },
    ],
    legacyKeyAsGiven,
  );
  assert.equal(again[0], a);
});

void test("as unions in first-seen order; the first copy's fields win", () => {
  const merged = mergeBrowsePages(
    [
      { rows: [row(1, { as: ["U_hubot"], title: "hubot's copy" })], sources: SOURCES },
      { rows: [row(1, { as: ["U_octocat"], title: "octocat's copy" })], sources: SOURCES },
      { rows: [row(1, { as: ["U_carol", "U_hubot"] })], sources: SOURCES },
    ],
    legacyKeyAsGiven,
  );
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]?.as, ["U_hubot", "U_octocat", "U_carol"]);
  assert.equal(merged[0]?.title, "hubot's copy");
});

void test("a row whose merged as differs from its via loses the via (R2)", () => {
  const firstPage = row(1, { as: ["U_octocat"], via: ["U_octocat"] });
  const merged = mergeBrowsePages(
    [
      { rows: [firstPage], sources: SOURCES },
      { rows: [row(1, { as: ["U_hubot"] })], sources: SOURCES },
    ],
    legacyKeyAsGiven,
  );
  assert.deepEqual(merged[0]?.as, ["U_octocat", "U_hubot"]);
  assert.equal(merged[0]?.via, undefined, "the grown row still decides");
  assert.deepEqual(firstPage.via, ["U_octocat"], "the input row is not changed");

  // A two-identity via survives a copy that adds nothing new to it.
  const both = row(2, { as: ["U_octocat", "U_hubot"], via: ["U_octocat", "U_hubot"] });
  const kept = mergeBrowsePages(
    [
      { rows: [both], sources: SOURCES },
      { rows: [row(2, { as: ["U_hubot"], searchRank: 0 })], sources: SOURCES },
    ],
    legacyKeyAsGiven,
  );
  assert.deepEqual(kept[0]?.via, ["U_octocat", "U_hubot"]);
});

void test("a merged copy keeps the smallest searchRank", () => {
  const merged = mergeBrowsePages(
    [
      { rows: [row(1, { as: ["U_octocat"], searchRank: 3 })], sources: SOURCES },
      { rows: [row(1, { as: ["U_hubot"], searchRank: 1 })], sources: SOURCES },
    ],
    legacyKeyAsGiven,
  );
  assert.equal(merged[0]?.searchRank, 1);
  const unranked = mergeBrowsePages(
    [
      { rows: [row(1, { as: ["U_octocat"] })], sources: SOURCES },
      { rows: [row(1, { as: ["U_hubot"], searchRank: 4 })], sources: SOURCES },
    ],
    legacyKeyAsGiven,
  );
  assert.equal(unranked[0]?.searchRank, 4);
});

void test("a row's fields come from its freshest copy; as, rank and via keep their rules", () => {
  const degraded: readonly BrowseSource[] = [
    { identityKey: "U_octocat", status: "offline", lastGoodAt: "2026-11-19T00:00:00Z" },
    { identityKey: "U_hubot", status: "ok" },
  ];
  // A copy read now beats a degraded identity's last good copy, even one updated later.
  const stale = mergeBrowsePages(
    [
      {
        rows: [
          row(1, { as: ["U_octocat"], title: "old title", updatedAt: "2026-11-21T00:00:00Z" }),
        ],
        sources: degraded,
      },
      {
        rows: [row(1, { as: ["U_hubot"], title: "new title", searchRank: 2 })],
        sources: degraded,
      },
    ],
    legacyKeyAsGiven,
  );
  assert.equal(stale[0]?.title, "new title");
  assert.deepEqual(stale[0]?.as, ["U_octocat", "U_hubot"], "as keeps first-seen order");
  assert.equal(stale[0]?.searchRank, 2);

  // Between copies both read now, the later updatedAt wins; the first copy's via still follows
  // the merged as.
  const both = row(2, { as: ["U_octocat", "U_hubot"], via: ["U_octocat", "U_hubot"] });
  const newer = mergeBrowsePages(
    [
      { rows: [both], sources: SOURCES },
      {
        rows: [row(2, { as: ["U_hubot"], title: "newer", updatedAt: "2026-11-22T00:00:00Z" })],
        sources: SOURCES,
      },
    ],
    legacyKeyAsGiven,
  );
  assert.equal(newer[0]?.title, "newer");
  assert.deepEqual(newer[0]?.via, ["U_octocat", "U_hubot"]);
  // Between copies both read now, the source read later wins even when updatedAt is equal.
  const later = mergeBrowsePages(
    [
      {
        rows: [row(4, { as: ["U_octocat"], title: "pending" })],
        sources: timed("2026-11-30T12:00:50Z"),
      },
      {
        rows: [row(4, { as: ["U_hubot"], title: "passed" })],
        sources: timed("2026-11-30T12:00:50Z"),
      },
    ],
    legacyKeyAsGiven,
  );
  assert.equal(later[0]?.title, "passed");
  assert.deepEqual(later[0]?.as, ["U_octocat", "U_hubot"]);
  // A copy that is not fresher changes no field.
  const older = mergeBrowsePages(
    [
      { rows: [row(3, { as: ["U_octocat"], title: "kept" })], sources: SOURCES },
      {
        rows: [row(3, { as: ["U_hubot"], title: "older", updatedAt: "2026-11-10T00:00:00Z" })],
        sources: SOURCES,
      },
    ],
    legacyKeyAsGiven,
  );
  assert.equal(older[0]?.title, "kept");
});

void test("a degraded copy never erases a known read time, wherever it comes", () => {
  const sources: readonly BrowseSource[] = [
    { identityKey: "U_a", status: "ok", readAt: "2026-11-30T12:00:00Z" },
    { identityKey: "U_b", status: "offline", lastGoodAt: "2026-11-30T11:59:00Z" },
    { identityKey: "U_c", status: "ok", readAt: "2026-11-30T12:00:50Z" },
  ];
  const copies = {
    a: row(5, { as: ["U_a"], checks: "PENDING", searchRank: 3, via: ["U_a"] }),
    b: row(5, { as: ["U_b"], checks: "PENDING", searchRank: 1 }),
    c: row(5, { as: ["U_c"], checks: "SUCCESS", searchRank: 2 }),
  };
  const orders: (keyof typeof copies)[][] = [
    ["a", "b", "c"],
    ["b", "a", "c"],
    ["a", "c", "b"],
  ];
  for (const order of orders) {
    const merged = mergeBrowsePages(
      order.map((key) => ({ rows: [copies[key]], sources })),
      legacyKeyAsGiven,
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.checks, "SUCCESS", `order ${order.join("")}: the newer read wins`);
    assert.deepEqual(
      merged[0]?.as,
      order.map((key) => `U_${key}`),
      "as keeps first-seen order",
    );
    assert.equal(merged[0]?.searchRank, 1, "the smallest rank");
    assert.equal(merged[0]?.via, undefined, "a via unlike the merged as is dropped");
  }
});
