import { test } from "node:test";
import assert from "node:assert/strict";
import {
  modeFlipChanges,
  syncChanges,
  verdictChanges,
  viewedImports,
  type RemoteViewed,
  type Verdict,
  type Verdicts,
} from "../src/viewedPolicy.ts";
import type { FileCoverage } from "../src/coverage.ts";

const map = (entries: [string, Verdict][]): Verdicts => new Map(entries);

void test("verdictChanges reports flips in both directions; absent entries read unreviewed", () => {
  const before = map([
    ["stayed-reviewed", { reviewed: true }],
    ["stayed-unreviewed", { reviewed: false }],
    ["unreviewed-to-reviewed", { reviewed: false }],
    ["reviewed-to-unreviewed", { reviewed: true }],
    ["drop-reviewed", { reviewed: true }],
    ["drop-unreviewed", { reviewed: false }],
  ]);
  const after = map([
    ["stayed-reviewed", { reviewed: true }],
    ["stayed-unreviewed", { reviewed: false }],
    ["unreviewed-to-reviewed", { reviewed: true }],
    ["reviewed-to-unreviewed", { reviewed: false }],
    ["new-reviewed", { reviewed: true }],
    ["new-unreviewed", { reviewed: false }],
  ]);

  const changes = verdictChanges(before, after);
  changes.sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(changes, [
    { path: "drop-reviewed", reviewed: false },
    { path: "new-reviewed", reviewed: true },
    { path: "reviewed-to-unreviewed", reviewed: false },
    { path: "unreviewed-to-reviewed", reviewed: true },
  ]);
});

void test("modeFlipChanges pushes true only and ignores paths with nothingToReview on either side", () => {
  const before = map([
    ["completed", { reviewed: false }],
    ["became-unreviewed", { reviewed: true }],
    ["ws-before", { reviewed: false, nothingToReview: true }],
    ["normal-before", { reviewed: false }],
    ["stayed", { reviewed: true }],
  ]);
  const after = map([
    ["completed", { reviewed: true }],
    ["became-unreviewed", { reviewed: false }],
    ["ws-before", { reviewed: true }],
    ["normal-before", { reviewed: true, nothingToReview: true }],
    ["stayed", { reviewed: true }],
    ["new-absent-before", { reviewed: true }],
  ]);

  const changes = modeFlipChanges(before, after);
  changes.sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(changes, [
    { path: "completed", reviewed: true },
    { path: "new-absent-before", reviewed: true },
  ]);
});

void test("syncChanges skips nothingToReview, reads absent as unreviewed, and returns changes in input order", () => {
  const paths = ["a.ts", "skip.ts", "b.ts", "c.ts"];
  const coverage = new Map<string, FileCoverage>([
    [
      "skip.ts",
      {
        path: "skip.ts",
        covered: 0,
        total: 0,
        outstanding: 0,
        reviewed: false,
        nothingToReview: true,
      },
    ],
    ["c.ts", { path: "c.ts", covered: 5, total: 5, outstanding: 0, reviewed: true }],
  ]);
  const remote: RemoteViewed = {
    "a.ts": "VIEWED",
    "skip.ts": "VIEWED",
    "b.ts": "UNVIEWED",
    "c.ts": "UNVIEWED",
  };

  const { changes, counted } = syncChanges(paths, coverage, remote);
  assert.equal(counted, 3);
  assert.deepEqual(changes, [
    { path: "a.ts", reviewed: false },
    { path: "c.ts", reviewed: true },
  ]);
});

void test("viewedImports imports VIEWED files reviewed in neither mode, ignoring nothingToReview flags", () => {
  const paths = [
    "both-unrev",
    "shown-rev",
    "hidden-rev",
    "pending-unmark",
    "ws-hidden-unrev",
    "remote-unviewed",
  ];
  const shown: Verdicts = new Map([
    ["both-unrev", { reviewed: false }],
    ["shown-rev", { reviewed: true }],
    ["hidden-rev", { reviewed: false }],
    ["pending-unmark", { reviewed: false }],
    ["ws-hidden-unrev", { reviewed: false }],
    ["remote-unviewed", { reviewed: false }],
  ]);
  const hidden: Verdicts = new Map([
    ["both-unrev", { reviewed: false }],
    ["shown-rev", { reviewed: false }],
    ["hidden-rev", { reviewed: true }],
    ["pending-unmark", { reviewed: false }],
    ["ws-hidden-unrev", { reviewed: false, nothingToReview: true }],
    ["remote-unviewed", { reviewed: false }],
  ]);
  const remote: RemoteViewed = {
    "both-unrev": "VIEWED",
    "shown-rev": "VIEWED",
    "hidden-rev": "VIEWED",
    "pending-unmark": "UNVIEWED",
    "ws-hidden-unrev": "VIEWED",
    "remote-unviewed": "UNVIEWED",
  };

  const imported = viewedImports(remote, shown, hidden, paths);
  assert.deepEqual(imported, ["both-unrev", "ws-hidden-unrev"]);
});
