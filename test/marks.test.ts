// Line-level review marks: state CRUD, interval algebra, request validation,
// pure projection with hand-built line maps, and batch route execution.

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DiffFile, LineMapPayload, MarkBatchResponse, MarksPayload } from "@purr/api-types";
import {
  addInterval,
  clipToChangedLines,
  mergeIntervals,
  projectMarks,
  serializeCoverage,
  subtractInterval,
  unplacedReviewCount,
  updateMarksForBlobPair,
  scopeDiffLoad,
} from "../src/marks.ts";
import {
  fileIncarnation,
  relationTarget,
  sessionIncarnations,
  type RelationTarget,
} from "../src/incarnations.ts";
import { asMarkBatchBody, asMarkBody, asMarkChange } from "../src/writeBodies.ts";
import { startServer } from "../src/server.ts";
import { ABSENT_BLOB, load, type ReviewState } from "../src/state.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";
import * as review from "../src/review.ts";
import { type Session } from "../src/review.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { resetForTests as resetViewedSync } from "../src/viewedSync.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { commitFile, initRepo, postJson, sessionFor, startPrServer } from "./helpers/prServer.ts";
import { testLedger, withLedger } from "./helpers/ledger.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";

/* ------------------------------------------------------------- state / isolation */

const freshState = (): ReviewState => ({
  collapsed: [],
  notes: [],
  marks: [],
  acks: [],
});

/* ----------------------------------------------------------- interval algebra */

void test("mergeIntervals collapses overlapping and adjacent ranges", () => {
  assert.deepEqual(mergeIntervals([]), []);
  assert.deepEqual(mergeIntervals([[1, 3]]), [[1, 3]]);
  // Overlapping
  assert.deepEqual(
    mergeIntervals([
      [1, 4],
      [3, 7],
    ]),
    [[1, 7]],
  );
  // Adjacent (1-based lines: [1, 3] touches [4, 5])
  assert.deepEqual(
    mergeIntervals([
      [1, 3],
      [4, 5],
    ]),
    [[1, 5]],
  );
  // Disjoint
  assert.deepEqual(
    mergeIntervals([
      [1, 3],
      [5, 7],
    ]),
    [
      [1, 3],
      [5, 7],
    ],
  );
  // Unsorted input
  assert.deepEqual(
    mergeIntervals([
      [10, 12],
      [1, 3],
      [4, 6],
      [2, 5],
    ]),
    [
      [1, 6],
      [10, 12],
    ],
  );
});

void test("addInterval adds a range and returns merged intervals", () => {
  const initial = [
    [1, 3],
    [7, 10],
  ] as const;
  assert.deepEqual(addInterval(initial, [4, 6]), [[1, 10]]);
  assert.deepEqual(addInterval(initial, [2, 5]), [
    [1, 5],
    [7, 10],
  ]);
  assert.deepEqual(addInterval(initial, [12, 15]), [
    [1, 3],
    [7, 10],
    [12, 15],
  ]);
});

void test("subtractInterval punches holes and splits ranges correctly", () => {
  // Disjoint
  assert.deepEqual(subtractInterval([[5, 10]], [1, 3]), [[5, 10]]);
  assert.deepEqual(subtractInterval([[5, 10]], [12, 15]), [[5, 10]]);
  // Fully covered
  assert.deepEqual(subtractInterval([[5, 10]], [5, 10]), []);
  assert.deepEqual(subtractInterval([[5, 10]], [1, 20]), []);
  // Truncate start
  assert.deepEqual(subtractInterval([[5, 10]], [1, 6]), [[7, 10]]);
  assert.deepEqual(subtractInterval([[5, 10]], [5, 7]), [[8, 10]]);
  // Truncate end
  assert.deepEqual(subtractInterval([[5, 10]], [8, 15]), [[5, 7]]);
  assert.deepEqual(subtractInterval([[5, 10]], [8, 10]), [[5, 7]]);
  // Split in middle
  assert.deepEqual(subtractInterval([[5, 10]], [7, 8]), [
    [5, 6],
    [9, 10],
  ]);
  // Split multiple intervals
  assert.deepEqual(
    subtractInterval(
      [
        [1, 5],
        [10, 20],
      ],
      [4, 15],
    ),
    [
      [1, 3],
      [16, 20],
    ],
  );
});

/* ---------------------------------------------------------- normalization & model */

const targetFor = (
  path: string,
  incarnation: string | null = null,
  claimed?: Set<string>,
): RelationTarget => ({
  incarnation,
  path,
  oldPath: null,
  claimed: claimed ?? new Set([path]),
});

void test("updateMarksForBlobPair merges adjacent ranges into one mark on on=true", async () => {
  const state = freshState();
  await updateMarksForBlobPair(state, {
    oldBlob: "old1",
    newBlob: "new1",
    changes: [
      { side: "RIGHT", start: 1, end: 5, on: true },
      { side: "RIGHT", start: 6, end: 10, on: true },
    ],
    markedAt: "commit1",
    path: "src/a.ts",
    context: "all",
    target: targetFor("src/a.ts"),
  });

  assert.equal(state.marks.length, 1);
  assert.deepEqual(state.marks[0]?.newRange, [1, 10]);
  assert.equal(state.marks[0]?.oldRange, null);
  assert.equal(state.marks[0]?.oldBlob, "old1");
  assert.equal(state.marks[0]?.newBlob, "new1");
});

void test("updateMarksForBlobPair splits a mark into two marks when unmarking the middle", async () => {
  const state = freshState();
  await updateMarksForBlobPair(state, {
    oldBlob: "old1",
    newBlob: "new1",
    changes: [{ side: "RIGHT", start: 1, end: 10, on: true }],
    markedAt: "commit1",
    path: "src/a.ts",
    context: "all",
    target: targetFor("src/a.ts"),
  });

  await updateMarksForBlobPair(state, {
    oldBlob: "old1",
    newBlob: "new1",
    changes: [{ side: "RIGHT", start: 4, end: 6, on: false }],
    markedAt: "commit1",
    path: "src/a.ts",
    context: "all",
    target: targetFor("src/a.ts"),
  });

  assert.equal(state.marks.length, 2);
  const ranges = state.marks.map((m) => m.newRange);
  assert.deepEqual(ranges, [
    [1, 3],
    [7, 10],
  ]);
});

void test("updateMarksForBlobPair operates independently on LEFT and RIGHT sides without mixing offsets", async () => {
  const state = freshState();
  await updateMarksForBlobPair(state, {
    oldBlob: "old1",
    newBlob: "new1",
    changes: [
      { side: "LEFT", start: 10, end: 15, on: true },
      { side: "RIGHT", start: 20, end: 30, on: true },
    ],
    markedAt: "commit1",
    path: "src/a.ts",
    context: "all",
    target: targetFor("src/a.ts"),
  });

  // Coverage is represented as one-sided marks
  const leftMarks = state.marks.filter((m) => m.oldRange !== null);
  const rightMarks = state.marks.filter((m) => m.newRange !== null);
  assert.equal(leftMarks.length, 1);
  assert.deepEqual(leftMarks[0]?.oldRange, [10, 15]);
  assert.equal(rightMarks.length, 1);
  assert.deepEqual(rightMarks[0]?.newRange, [20, 30]);

  // Unmarking part of RIGHT side leaves LEFT completely untouched
  await updateMarksForBlobPair(state, {
    oldBlob: "old1",
    newBlob: "new1",
    changes: [{ side: "RIGHT", start: 25, end: 27, on: false }],
    markedAt: "commit1",
    path: "src/a.ts",
    context: "all",
    target: targetFor("src/a.ts"),
  });

  const leftAfter = state.marks.filter((m) => m.oldRange !== null);
  const rightAfter = state.marks.filter((m) => m.newRange !== null);
  assert.equal(leftAfter.length, 1);
  assert.deepEqual(leftAfter[0]?.oldRange, [10, 15]);
  assert.equal(rightAfter.length, 2);
  assert.deepEqual(
    rightAfter.map((m) => m.newRange),
    [
      [20, 24],
      [28, 30],
    ],
  );
});

void test("unmarking entire range deletes mark completely", async () => {
  const state = freshState();
  await updateMarksForBlobPair(state, {
    oldBlob: "old1",
    newBlob: "new1",
    changes: [{ side: "RIGHT", start: 5, end: 10, on: true }],
    markedAt: "commit1",
    path: "src/a.ts",
    context: "all",
    target: targetFor("src/a.ts"),
  });
  assert.equal(state.marks.length, 1);

  await updateMarksForBlobPair(state, {
    oldBlob: "old1",
    newBlob: "new1",
    changes: [{ side: "RIGHT", start: 1, end: 20, on: false }],
    markedAt: "commit1",
    path: "src/a.ts",
    context: "all",
    target: targetFor("src/a.ts"),
  });
  assert.equal(state.marks.length, 0);
});

/** `[context, newRange]` for every mark, sorted for stable comparison. */
const sortedOwners = (state: ReviewState): unknown[][] =>
  state.marks
    .map((m) => [m.context, m.newRange])
    .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

void test("marking an already-covered line from a second context keeps both owners", async () => {
  const state = freshState();
  const args = {
    oldBlob: "o",
    newBlob: "n",
    markedAt: "h",
    path: "a.ts",
    target: targetFor("a.ts"),
  };
  await updateMarksForBlobPair(state, {
    ...args,
    context: "all",
    changes: [{ side: "RIGHT", start: 1, end: 3, on: true }],
  });
  await updateMarksForBlobPair(state, {
    ...args,
    context: "pair:x..y",
    changes: [{ side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.deepEqual(sortedOwners(state), [
    ["all", [1, 3]],
    ["pair:x..y", [2, 2]],
  ]);
});

void test("serializeCoverage lists each covered line's owners parallel to its lines", () => {
  const payload = serializeCoverage(
    new Map([
      [
        "a.ts",
        {
          newLines: new Set([3, 1]),
          oldLines: new Set([2]),
          newOwners: new Map([
            [3, new Set(["pair:x..y", "all"])],
            [1, new Set(["all"])],
          ]),
          oldOwners: new Map([[2, new Set(["since:z"])]]),
        },
      ],
    ]),
  );
  assert.deepEqual(payload["a.ts"], {
    newLines: [1, 3],
    oldLines: [2],
    newOwners: [["all"], ["all", "pair:x..y"]],
    oldOwners: [["since:z"]],
  });
});

void test("marks for files named __proto__ and constructor appear in serializeCoverage output", () => {
  const coverage = new Map([
    [
      "__proto__",
      {
        newLines: new Set([1]),
        oldLines: new Set<number>(),
        newOwners: new Map([[1, new Set(["all"] as const)]]),
        oldOwners: new Map<number, Set<"all">>(),
      },
    ],
    [
      "constructor",
      {
        newLines: new Set([2]),
        oldLines: new Set<number>(),
        newOwners: new Map([[2, new Set(["all"] as const)]]),
        oldOwners: new Map<number, Set<"all">>(),
      },
    ],
  ]);

  const payload = serializeCoverage(coverage);

  // Own-property semantics on the returned Record:
  assert.equal(Object.hasOwn(payload, "__proto__"), true, "__proto__ must be an own property");
  assert.equal(Object.hasOwn(payload, "constructor"), true, "constructor must be an own property");
  assert.deepEqual(payload["__proto__"], {
    newLines: [1],
    oldLines: [],
    newOwners: [["all"]],
    oldOwners: [],
  });
  assert.deepEqual(payload["constructor"], {
    newLines: [2],
    oldLines: [],
    newOwners: [["all"]],
    oldOwners: [],
  });

  // JSON round-trip must include both files:
  const jsonStr = JSON.stringify(payload);
  const parsed: unknown = JSON.parse(jsonStr);
  assert.ok(
    typeof parsed === "object" && parsed !== null && Object.hasOwn(parsed, "__proto__"),
    "JSON.stringify/parse must contain __proto__",
  );
  assert.ok(
    typeof parsed === "object" && parsed !== null && Object.hasOwn(parsed, "constructor"),
    "JSON.stringify/parse must contain constructor",
  );
});

void test("stage-1 unmark removes the line from every owner", async () => {
  const state = freshState();
  const args = {
    oldBlob: "o",
    newBlob: "n",
    markedAt: "h",
    path: "a.ts",
    target: targetFor("a.ts"),
  };
  await updateMarksForBlobPair(state, {
    ...args,
    context: "all",
    changes: [{ side: "RIGHT", start: 1, end: 3, on: true }],
  });
  await updateMarksForBlobPair(state, {
    ...args,
    context: "pair:x..y",
    changes: [{ side: "RIGHT", start: 2, end: 2, on: true }],
  });

  // Establish the premise: two owners both cover line 2 before any unmark.
  assert.deepEqual(sortedOwners(state), [
    ["all", [1, 3]],
    ["pair:x..y", [2, 2]],
  ]);

  await updateMarksForBlobPair(state, {
    ...args,
    context: "all",
    changes: [{ side: "RIGHT", start: 2, end: 2, on: false }],
  });

  // Unmarking from the "all" view removes line 2 from every owner: "all"'s
  // [1, 3] splits around the hole into [1, 1] and [3, 3], and "pair:x..y"'s
  // [2, 2] is fully consumed and leaves no record.
  assert.deepEqual(sortedOwners(state), [
    ["all", [1, 1]],
    ["all", [3, 3]],
  ]);
});

/* ------------------------------------------------------------- validation */

const SHA = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

void test("asMarkChange validates individual line range change", () => {
  assert.deepEqual(asMarkChange({ path: "src/a.ts", side: "RIGHT", start: 1, end: 5, on: true }), {
    path: "src/a.ts",
    side: "RIGHT",
    start: 1,
    end: 5,
    on: true,
  });

  assert.throws(
    () => asMarkChange({ path: "", side: "RIGHT", start: 1, end: 5, on: true }),
    /must not be empty/,
  );
  assert.throws(
    () => asMarkChange({ path: "a", side: "BOTH", start: 1, end: 5, on: true }),
    /LEFT or RIGHT/,
  );
  assert.throws(
    () => asMarkChange({ path: "a", side: "RIGHT", start: 0, end: 5, on: true }),
    /must be a positive integer/,
  );
  assert.throws(
    () => asMarkChange({ path: "a", side: "RIGHT", start: 6, end: 5, on: true }),
    /must be <= end/,
  );
  assert.throws(
    () => asMarkChange({ path: "a", side: "RIGHT", start: 1, end: 5, on: "yes" }),
    /must be a boolean/,
  );
});

void test("asMarkBatchBody accepts well-formed batch request", () => {
  const parsed = asMarkBatchBody({
    scope: "head",
    expectedBase: SHA,
    expectedHead: SHA,
    mode: "shown",
    changes: [
      { path: "src/a.ts", side: "RIGHT", start: 1, end: 5, on: true },
      { path: "src/b.ts", side: "LEFT", start: 10, end: 15, on: true },
    ],
  });
  assert.equal(parsed.scope, "head");
  assert.equal(parsed.expectedBase, SHA);
  assert.equal(parsed.expectedHead, SHA);
  assert.equal(parsed.mode, "shown");
  assert.equal(parsed.changes.length, 2);
});

void test("asMarkBatchBody takes the setting that lines were read with, for lines alone", () => {
  const body = {
    expectedBase: "b",
    expectedHead: "h",
    mode: "hidden",
    linesMode: "shown",
    changes: [{ path: "a.ts", side: "LEFT", start: 1, end: 1, on: true }],
  };
  assert.equal(asMarkBatchBody(body).linesMode, "shown");
  assert.throws(() => asMarkBatchBody({ ...body, linesMode: "both" }), /mode must be/);
  const files = [{ path: "a.ts", reviewed: true }];
  assert.throws(() => asMarkBatchBody({ ...body, files }), /linesMode is for changes alone/);
});

void test("asMarkBatchBody allows overlapping same-value changes (idempotent)", () => {
  const parsed = asMarkBatchBody({
    expectedBase: SHA,
    expectedHead: SHA,
    mode: "shown",
    changes: [
      { path: "src/a.ts", side: "RIGHT", start: 1, end: 5, on: true },
      { path: "src/a.ts", side: "RIGHT", start: 3, end: 7, on: true },
    ],
  });
  assert.equal(parsed.changes.length, 2);
});

void test("asMarkBatchBody rejects contradictory overlapping on/off operations", () => {
  assert.throws(
    () =>
      asMarkBatchBody({
        expectedBase: SHA,
        expectedHead: SHA,
        mode: "shown",
        changes: [
          { path: "src/a.ts", side: "RIGHT", start: 1, end: 5, on: true },
          { path: "src/a.ts", side: "RIGHT", start: 3, end: 7, on: false },
        ],
      }),
    /contradictory overlapping operations/,
  );
});

void test("asMarkBody parses single-range convenience body into single-item batch shape", () => {
  const single = asMarkBody({
    expectedBase: SHA,
    expectedHead: SHA,
    mode: "shown",
    path: "src/a.ts",
    side: "RIGHT",
    start: 3,
    end: 3,
    on: true,
  });
  assert.equal(single.path, "src/a.ts");
  assert.equal(single.side, "RIGHT");
  assert.equal(single.start, 3);
  assert.equal(single.end, 3);
  assert.equal(single.on, true);
});

/* ------------------------------------------------ pure projection with line maps */

const dummySession = (state: ReviewState): Session => {
  const scope = createDisposerScope();
  const account = fakeAccount();
  return {
    snapshotId: "snapshot-test",
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "pr_1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "base_sha",
    head: "head_sha",
    state,
    ledger: testLedger(state, { repo: "o/r", number: 1 }),
    dir: "",
    owner: { scope, account },
    account,
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };
};

void test("projectMarks identity: lines in newRange covered when target blob is identical", async () => {
  const state = freshState();
  state.marks.push({
    id: "m1",
    oldBlob: "old_blob",
    newBlob: "blob_1",
    oldRange: null,
    newRange: [2, 4],
    markedAt: "head",
    path: "src/foo.ts",
  });

  const session = dummySession(state);
  const diffFiles: DiffFile[] = [
    {
      path: "src/foo.ts",
      oldPath: "src/foo.ts",
      oldBlob: null,
      newBlob: null,
      status: "modified",
      binary: false,
      additions: 3,
      deletions: 0,
      displayPath: "src/foo.ts",
      hunks: [
        {
          header: "@@ -1,1 +1,4 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "c" },
            { type: "add", oldNumber: null, newNumber: 2, text: "+2" },
            { type: "add", oldNumber: null, newNumber: 3, text: "+3" },
            { type: "add", oldNumber: null, newNumber: 4, text: "+4" },
          ],
        },
      ],
    },
  ];

  const coverage = await projectMarks(session, undefined, "shown", {
    diffFiles: [{ ...diffFiles[0]!, blob: "blob_1", oldBlob: "old_blob" }],
  });

  const fileCov = coverage.get("src/foo.ts");
  assert.ok(fileCov);
  assert.deepEqual(Array.from(fileCov.newLines), [2, 3, 4]);
  assert.deepEqual(Array.from(fileCov.oldLines), []);
});

void test("projectMarks insert inside range: shifted line mapped, inserted line not covered", async () => {
  const state = freshState();
  // Mark was on lines [2, 3] of blob_v1
  state.marks.push({
    id: "m1",
    oldBlob: "old_blob",
    newBlob: "blob_v1",
    oldRange: null,
    newRange: [2, 3],
    markedAt: "commit1",
    path: "src/foo.ts",
  });

  const session = dummySession(state);
  // In blob_v2, line was inserted at line 2. So line 2 of v1 becomes line 3 of v2, line 3 becomes line 4
  const lineMapPayload: LineMapPayload = {
    status: "mapped",
    hunks: [{ fromStart: 1, fromCount: 0, toStart: 2, toCount: 1 }],
  };

  const diffFiles: DiffFile[] = [
    {
      path: "src/foo.ts",
      oldPath: "src/foo.ts",
      oldBlob: null,
      newBlob: null,
      status: "modified",
      binary: false,
      additions: 4,
      deletions: 0,
      displayPath: "src/foo.ts",
      hunks: [
        {
          header: "@@ -1,1 +1,5 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "c" },
            { type: "add", oldNumber: null, newNumber: 2, text: "+inserted" },
            { type: "add", oldNumber: null, newNumber: 3, text: "+shifted2" },
            { type: "add", oldNumber: null, newNumber: 4, text: "+shifted3" },
            { type: "add", oldNumber: null, newNumber: 5, text: "+other" },
          ],
        },
      ],
    },
  ];

  const coverage = await projectMarks(session, undefined, "shown", {
    diffFiles: [{ ...diffFiles[0]!, blob: "blob_v2", oldBlob: "old_blob" }],
    lineMapFn: (from, to) => {
      if (from === "blob_v1" && to === "blob_v2") return lineMapPayload;
      return { status: "absent", hunks: [] };
    },
  });

  const fileCov = coverage.get("src/foo.ts");
  assert.ok(fileCov);
  // Lines 2 and 3 of v1 map to 3 and 4 of v2. Line 2 (the inserted line) is NOT covered.
  assert.deepEqual(Array.from(fileCov.newLines), [3, 4]);
});

void test("projectMarks delete inside range: deleted line has no counterpart, surviving lines covered", async () => {
  const state = freshState();
  // Mark on lines 2..4 of blob_v1
  state.marks.push({
    id: "m1",
    oldBlob: "old_blob",
    newBlob: "blob_v1",
    oldRange: null,
    newRange: [2, 4],
    markedAt: "commit1",
    path: "src/foo.ts",
  });

  const session = dummySession(state);
  // In blob_v2, line 3 was deleted
  const lineMapPayload: LineMapPayload = {
    status: "mapped",
    hunks: [{ fromStart: 3, fromCount: 1, toStart: 3, toCount: 0 }],
  };

  const diffFiles: DiffFile[] = [
    {
      path: "src/foo.ts",
      oldPath: "src/foo.ts",
      oldBlob: null,
      newBlob: null,
      status: "modified",
      binary: false,
      additions: 2,
      deletions: 0,
      displayPath: "src/foo.ts",
      hunks: [
        {
          header: "@@ -1,1 +1,3 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "c" },
            { type: "add", oldNumber: null, newNumber: 2, text: "+2" },
            { type: "add", oldNumber: null, newNumber: 3, text: "+4_shifted" },
          ],
        },
      ],
    },
  ];

  const coverage = await projectMarks(session, undefined, "shown", {
    diffFiles: [{ ...diffFiles[0]!, blob: "blob_v2", oldBlob: "old_blob" }],
    lineMapFn: (from, to) => {
      if (from === "blob_v1" && to === "blob_v2") return lineMapPayload;
      return { status: "absent", hunks: [] };
    },
  });

  const fileCov = coverage.get("src/foo.ts");
  assert.ok(fileCov);
  // Line 2 maps to 2; line 3 deleted (null); line 4 maps to 3
  assert.deepEqual(Array.from(fileCov.newLines), [2, 3]);
});

void test("projectMarks change at range edge: modified line loses coverage, unchanged lines map cleanly", async () => {
  const state = freshState();
  // Mark on lines 2..4 of blob_v1
  state.marks.push({
    id: "m1",
    oldBlob: "old_blob",
    newBlob: "blob_v1",
    oldRange: null,
    newRange: [2, 4],
    markedAt: "commit1",
    path: "src/foo.ts",
  });

  const session = dummySession(state);
  // In blob_v2, line 4 was rewritten
  const lineMapPayload: LineMapPayload = {
    status: "mapped",
    hunks: [{ fromStart: 4, fromCount: 1, toStart: 4, toCount: 1 }],
  };

  const diffFiles: DiffFile[] = [
    {
      path: "src/foo.ts",
      oldPath: "src/foo.ts",
      oldBlob: null,
      newBlob: null,
      status: "modified",
      binary: false,
      additions: 3,
      deletions: 0,
      displayPath: "src/foo.ts",
      hunks: [
        {
          header: "@@ -1,1 +1,4 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "c" },
            { type: "add", oldNumber: null, newNumber: 2, text: "+2" },
            { type: "add", oldNumber: null, newNumber: 3, text: "+3" },
            { type: "add", oldNumber: null, newNumber: 4, text: "+4_modified" },
          ],
        },
      ],
    },
  ];

  const coverage = await projectMarks(session, undefined, "shown", {
    diffFiles: [{ ...diffFiles[0]!, blob: "blob_v2", oldBlob: "old_blob" }],
    lineMapFn: (from, to) => {
      if (from === "blob_v1" && to === "blob_v2") return lineMapPayload;
      return { status: "absent", hunks: [] };
    },
  });

  const fileCov = coverage.get("src/foo.ts");
  assert.ok(fileCov);
  // Lines 2 and 3 map cleanly; line 4 was rewritten so it loses coverage
  assert.deepEqual(Array.from(fileCov.newLines), [2, 3]);
});

void test("projectMarks rename: coverage follows rename lineage onto new file path", async () => {
  const state = freshState();
  state.marks.push({
    id: "m1",
    oldBlob: "old_pre",
    newBlob: "old_post",
    oldRange: null,
    newRange: [1, 2],
    markedAt: "commit1",
    path: "src/oldName.ts",
  });

  const session = dummySession(state);
  const diffFiles: DiffFile[] = [
    {
      path: "src/newName.ts",
      oldPath: "src/oldName.ts",
      oldBlob: null,
      newBlob: null,
      status: "renamed",
      binary: false,
      additions: 2,
      deletions: 0,
      displayPath: "src/newName.ts",
      hunks: [
        {
          header: "@@ -0,0 +1,2 @@",
          oldStart: 0,
          newStart: 1,
          lines: [
            { type: "add", oldNumber: null, newNumber: 1, text: "+line1" },
            { type: "add", oldNumber: null, newNumber: 2, text: "+line2" },
          ],
        },
      ],
    },
  ];

  const coverage = await projectMarks(session, undefined, "shown", {
    diffFiles: [{ ...diffFiles[0]!, blob: "old_post", oldBlob: "old_pre" }],
  });

  const fileCov = coverage.get("src/newName.ts");
  assert.ok(fileCov);
  assert.deepEqual(Array.from(fileCov.newLines), [1, 2]);
});

void test("projectMarks binary (absent): covers nothing", async () => {
  const state = freshState();
  state.marks.push({
    id: "m1",
    oldBlob: "bin_old",
    newBlob: "bin_new",
    oldRange: null,
    newRange: [1, 5],
    markedAt: "head",
    path: "image.png",
  });

  const session = dummySession(state);
  const diffFiles: DiffFile[] = [
    {
      path: "image.png",
      oldPath: "image.png",
      oldBlob: null,
      newBlob: null,
      status: "modified",
      binary: true,
      additions: 0,
      deletions: 0,
      displayPath: "image.png",
      hunks: [],
    },
  ];

  const coverage = await projectMarks(session, undefined, "shown", {
    diffFiles: [{ ...diffFiles[0]!, blob: "bin_new2", oldBlob: "bin_old" }],
    lineMapFn: () => ({ status: "absent", hunks: [] }),
  });

  const fileCov = coverage.get("image.png");
  assert.ok(fileCov);
  assert.equal(fileCov.newLines.size, 0);
  assert.equal(fileCov.oldLines.size, 0);
});

void test("projectMarks context lines are never included in coverage", async () => {
  const state = freshState();
  // Mark range covers lines 1..3
  state.marks.push({
    id: "m1",
    oldBlob: "pre",
    newBlob: "post",
    oldRange: null,
    newRange: [1, 3],
    markedAt: "head",
    path: "src/foo.ts",
  });

  const session = dummySession(state);
  const diffFiles: DiffFile[] = [
    {
      path: "src/foo.ts",
      oldPath: "src/foo.ts",
      oldBlob: null,
      newBlob: null,
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 0,
      displayPath: "src/foo.ts",
      hunks: [
        {
          header: "@@ -1,3 +1,3 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "line1" },
            { type: "add", oldNumber: null, newNumber: 2, text: "+line2" },
            { type: "context", oldNumber: 2, newNumber: 3, text: "line3" },
          ],
        },
      ],
    },
  ];

  const coverage = await projectMarks(session, undefined, "shown", {
    diffFiles: [{ ...diffFiles[0]!, blob: "post", oldBlob: "pre" }],
  });

  const fileCov = coverage.get("src/foo.ts");
  assert.ok(fileCov);
  // Only line 2 (the add line) is covered; context lines 1 and 3 are NOT in coverage
  assert.deepEqual(Array.from(fileCov.newLines), [2]);
});

/* --------------------------------------------------- batch API routes & atomicity */

void test("POST /api/pr/.../marks/batch applies marks atomically and returns projected coverage", async (t) => {
  const root = initRepo(t, "purr-marks-route-");
  const base = commitFile(root, "file.ts", "line 1\nline 2\nline 3\n", "initial");
  const head = commitFile(root, "file.ts", "line 1\nline 2 mod\nline 3\nline 4 new\n", "update");
  const baseOid = base.oid;
  const headOid = head.oid;

  const { pr, refresh } = await startPrServer(t, {
    repoDir: root,
    baseOid,
    headOid,
    commits: [
      { oid: baseOid, headline: "initial" },
      { oid: headOid, headline: "update" },
    ],
    additions: 2,
    deletions: 1,
    changedFiles: 1,
    files: [{ path: "file.ts", additions: 2, deletions: 1 }],
  });

  // 1. GET /marks returns empty coverage
  const getRes = await fetch(`${pr}/marks?scope=head`);
  assert.equal(getRes.status, 200, await getRes.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const getPayload = (await getRes.json()) as MarksPayload;
  assert.equal(getPayload.base, baseOid);
  assert.equal(getPayload.head, headOid);
  assert.equal(Object.hasOwn(getPayload, "staleCount"), false);

  // 2. POST /marks/batch with stale expectedBase is rejected with 400
  const staleRes = await postJson(`${pr}/marks/batch`, {
    scope: "head",
    expectedBase: "0000000000000000000000000000000000000000",
    expectedHead: headOid,
    changes: [{ path: "file.ts", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.equal(staleRes.status, 400);

  // 3. POST /marks/batch with valid revisions marks line 2
  const postRes = await postJson(`${pr}/marks/batch`, {
    scope: "head",
    expectedBase: baseOid,
    expectedHead: headOid,
    changes: [{ path: "file.ts", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.equal(postRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const postPayload = (await postRes.json()) as MarkBatchResponse;
  assert.deepEqual(postPayload.coverage["file.ts"]?.newLines, [2]);
  assert.equal(postPayload.files[0]?.path, "file.ts");
  assert.equal(postPayload.files[0]?.reviewed, false); // partial coverage (1 of 3 lines)

  // 4. Persistence check
  const persistedState = load("octo/smoke", 1, "github.com");
  assert.equal(persistedState.marks.length, 1);
  assert.deepEqual(persistedState.marks[0]?.newRange, [2, 2]);

  // 5. POST /marks single convenience route marks line 4
  const singleRes = await postJson(`${pr}/marks`, {
    scope: "head",
    expectedBase: baseOid,
    expectedHead: headOid,
    path: "file.ts",
    side: "RIGHT",
    start: 4,
    end: 4,
    on: true,
  });
  assert.equal(singleRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const singlePayload = (await singleRes.json()) as MarkBatchResponse;
  assert.deepEqual(singlePayload.coverage["file.ts"]?.newLines, [2, 4]);

  // 6. Now mark line 2 on LEFT (the deleted line) -> all 3 lines covered -> file becomes reviewed
  const fullRes = await postJson(`${pr}/marks/batch`, {
    scope: "head",
    expectedBase: baseOid,
    expectedHead: headOid,
    changes: [{ path: "file.ts", side: "LEFT", start: 2, end: 2, on: true }],
  });
  assert.equal(fullRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const fullPayload = (await fullRes.json()) as MarkBatchResponse;
  assert.equal(fullPayload.files[0]?.reviewed, true);
  assert.equal(fullPayload.files[0]?.headChanged, true);
  assert.equal(fullPayload.summary.reviewed, 1);

  // 7. Commit-scoped batch where expectedBase is the resolved 40-hex parent OID (baseOid),
  // while the route resolves scope to headOid^.
  // Must SUCCEED and write the marks.
  const commitScopeRes = await postJson(`${pr}/marks/batch`, {
    scope: headOid,
    expectedBase: baseOid, // 40-hex parent oid, not `${headOid}^`
    expectedHead: headOid,
    changes: [{ path: "file.ts", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.equal(commitScopeRes.status, 200, await commitScopeRes.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const commitScopePayload = (await commitScopeRes.json()) as MarkBatchResponse;
  assert.ok(commitScopePayload.coverage["file.ts"]?.newLines.includes(2));

  // 8. The same request with a genuinely wrong expectedBase must still 400
  const wrongBaseRes = await postJson(`${pr}/marks/batch`, {
    scope: headOid,
    expectedBase: "1111111111111111111111111111111111111111", // genuinely stale/different commit
    expectedHead: headOid,
    changes: [{ path: "file.ts", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.equal(wrongBaseRes.status, 400);

  // 9. A garbage expectedBase (not a valid rev) must still 400
  const garbageBaseRes = await postJson(`${pr}/marks/batch`, {
    scope: headOid,
    expectedBase: "not-a-valid-sha-or-rev",
    expectedHead: headOid,
    changes: [{ path: "file.ts", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.equal(garbageBaseRes.status, 400);

  // 10. The existing empty-tree / first-commit path: root commit (baseOid) has no parents in git
  // Merge baseOid..headOid onto an unrelated base branch so baseOid (a root commit) is in base..head.
  execFileSync("git", ["-C", root, "checkout", "-q", "--orphan", "unrelated-base"]);
  const unrelatedBase = commitFile(root, "other.ts", "base\n", "unrelated base");
  execFileSync("git", [
    "-C",
    root,
    "merge",
    "-q",
    "--allow-unrelated-histories",
    "-m",
    "merge root history",
    headOid,
  ]);
  const mergedHeadOid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  execFileSync("git", [
    "-C",
    root,
    "push",
    "-qf",
    "origin",
    `${unrelatedBase.oid}:refs/heads/main`,
  ]);
  await refresh(mergedHeadOid, [
    { oid: baseOid, headline: "initial" },
    { oid: headOid, headline: "update" },
    { oid: mergedHeadOid, headline: "merge root history" },
  ]);

  // When scope is baseOid, revs.base resolves to EMPTY_TREE_SHA and expectedBase is baseOid^
  const emptyTreeRes = await postJson(`${pr}/marks/batch`, {
    scope: baseOid,
    expectedBase: `${baseOid}^`, // symbolic root parent matching EMPTY_TREE_SHA
    expectedHead: baseOid,
    changes: [{ path: "file.ts", side: "RIGHT", start: 1, end: 1, on: true }],
  });
  assert.equal(emptyTreeRes.status, 200, await emptyTreeRes.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const emptyTreePayload = (await emptyTreeRes.json()) as MarkBatchResponse;
  assert.deepEqual(emptyTreePayload.coverage["file.ts"]?.newLines, [1]);
});

void test("check, unmark, and re-mark in the same view normalizes into that view's context (no context-less residue)", async (t) => {
  const root = initRepo(t, "purr-marks-check-remark-");
  const base = commitFile(root, "file.ts", "line 1\n", "initial");
  const head = commitFile(root, "file.ts", "line 1\nline 2\nline 3\n", "update");
  const baseOid = base.oid;
  const headOid = head.oid;

  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid,
    headOid,
    commits: [
      { oid: baseOid, headline: "initial" },
      { oid: headOid, headline: "update" },
    ],
    additions: 2,
    deletions: 0,
    changedFiles: 1,
    files: [{ path: "file.ts", additions: 2, deletions: 0 }],
  });

  // 1. Check the file at head: marks on every changed line, in this view's context.
  const reviewedRes = await postJson(`${pr}/reviewed`, {
    path: "file.ts",
    reviewed: true,
    expectedHead: headOid,
  });
  assert.equal(reviewedRes.status, 200, await reviewedRes.clone().text());

  // 2. Unmark line 3. The check's marks carry this view's context, so the
  // unmark normalizes against them.
  const unmarkRes = await postJson(`${pr}/marks/batch`, {
    scope: "head",
    expectedBase: baseOid,
    expectedHead: headOid,
    changes: [{ path: "file.ts", side: "RIGHT", start: 3, end: 3, on: false }],
  });
  assert.equal(unmarkRes.status, 200, await unmarkRes.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const unmarkPayload = (await unmarkRes.json()) as MarkBatchResponse;
  assert.deepEqual(unmarkPayload.coverage["file.ts"]?.newLines, [2]);

  // 3. Re-mark line 3 in the SAME view. If the check's marks kept a context
  // different from this write's (or none at all), this would create a
  // second, disjoint owner instead of restoring full coverage.
  const remarkRes = await postJson(`${pr}/marks/batch`, {
    scope: "head",
    expectedBase: baseOid,
    expectedHead: headOid,
    changes: [{ path: "file.ts", side: "RIGHT", start: 3, end: 3, on: true }],
  });
  assert.equal(remarkRes.status, 200, await remarkRes.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const remarkPayload = (await remarkRes.json()) as MarkBatchResponse;
  assert.deepEqual(remarkPayload.coverage["file.ts"]?.newLines, [2, 3]);

  // 4. No context-less residue: the checked-then-unmarked-then-remarked
  // coverage normalized into exactly one owner's record, carrying this
  // view's context.
  const persistedState = load("octo/smoke", 1, "github.com");
  const fileMarks = persistedState.marks.filter((m) => m.path === "file.ts");
  assert.equal(fileMarks.length, 1, "the check and the re-mark must normalize into one record");
  assert.equal(fileMarks[0]?.context, "all");
  assert.deepEqual(fileMarks[0]?.newRange, [2, 3]);
});

void test("clipToChangedLines keeps only changed lines in both directions", () => {
  const adds = new Set([2, 4]);
  const dels = new Set<number>();
  assert.deepEqual(clipToChangedLines({ side: "RIGHT", start: 2, end: 4, on: false }, adds, dels), [
    { side: "RIGHT", start: 2, end: 2, on: false },
    { side: "RIGHT", start: 4, end: 4, on: false },
  ]);
  assert.deepEqual(
    clipToChangedLines({ side: "LEFT", start: 1, end: 9, on: true }, adds, dels),
    [],
  );
});

void test("hunk unmark in a commit view keeps another commit's coverage of its context line", async (t) => {
  const root = initRepo(t, "purr-clip-");
  const base = commitFile(root, "a.ts", "l1\nl2\nl3\nl4\nl5\n", "base");
  const c1 = commitFile(root, "a.ts", "l1\nl2\nNEW3\nl4\nl5\n", "c1");
  const c2 = commitFile(root, "a.ts", "l1\nNEW2\nNEW3\nNEW4\nl5\n", "c2");
  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c2.oid,
    commits: [
      { oid: c1.oid, headline: "c1" },
      { oid: c2.oid, headline: "c2" },
    ],
  });
  const post = (body: Record<string, unknown>) => postJson(`${pr}/marks/batch`, body);
  // Review c1's line 3.
  let res = await post({
    scope: c1.oid,
    expectedBase: base.oid,
    expectedHead: c1.oid,
    changes: [{ path: "a.ts", side: "RIGHT", start: 3, end: 3, on: true }],
  });
  assert.equal(res.status, 200, await res.clone().text());
  // In c2, line 3 is context between changed lines 2 and 4. A hunk toggle sends 2..4.
  res = await post({
    scope: c2.oid,
    expectedBase: c1.oid,
    expectedHead: c2.oid,
    changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 4, on: false }],
  });
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const c1Marks = (await (await fetch(`${pr}/marks?scope=${c1.oid}`)).json()) as MarksPayload;
  assert.deepEqual(c1Marks.coverage["a.ts"]?.newLines, [3]);
});

void test("marks on byte-identical files do not hijack each other", async () => {
  const state = freshState();
  const targetA = targetFor("src/a.ts", "c1:src/a.ts", new Set(["src/a.ts", "src/b.ts"]));
  const targetB = targetFor("src/b.ts", "c1:src/b.ts", new Set(["src/a.ts", "src/b.ts"]));
  // Mark file A (empty file, newBlob = "empty_sha")
  await updateMarksForBlobPair(state, {
    oldBlob: ABSENT_BLOB,
    newBlob: "empty_sha",
    changes: [{ side: "RIGHT", start: 1, end: 1, on: true }],
    markedAt: "head",
    path: "src/a.ts",
    context: "all",
    target: targetA,
    identityAt: "c1",
  });

  // Mark file B (also empty file, newBlob = "empty_sha")
  await updateMarksForBlobPair(state, {
    oldBlob: ABSENT_BLOB,
    newBlob: "empty_sha",
    changes: [{ side: "RIGHT", start: 1, end: 1, on: true }],
    markedAt: "head",
    path: "src/b.ts",
    context: "all",
    target: targetB,
    identityAt: "c1",
  });

  assert.equal(state.marks.length, 2);
  const markA = state.marks.find((m) => m.path === "src/a.ts");
  const markB = state.marks.find((m) => m.path === "src/b.ts");
  assert.ok(markA);
  assert.ok(markB);
  assert.equal(markA.path, "src/a.ts");
  assert.equal(markB.path, "src/b.ts");

  // Unmarking file A leaves file B completely untouched
  await updateMarksForBlobPair(state, {
    oldBlob: ABSENT_BLOB,
    newBlob: "empty_sha",
    changes: [{ side: "RIGHT", start: 1, end: 1, on: false }],
    markedAt: "head",
    path: "src/a.ts",
    context: "all",
    target: targetA,
    identityAt: "c1",
  });

  assert.equal(state.marks.length, 1);
  assert.equal(state.marks[0]?.path, "src/b.ts");
});

void test("renamed file with recreated old pathname resolves LEFT path to renamed source", async () => {
  const state = freshState();
  const diffFiles: DiffFile[] = [
    {
      path: "src/new.ts",
      oldPath: "src/old.ts",
      oldBlob: null,
      newBlob: null,
      status: "renamed",
      binary: false,
      additions: 1,
      deletions: 1,
      displayPath: "src/new.ts",
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", oldNumber: 1, newNumber: null, text: "-old line" },
            { type: "add", oldNumber: null, newNumber: 1, text: "+new line" },
          ],
        },
      ],
    },
    {
      path: "src/old.ts",
      oldPath: null,
      oldBlob: null,
      newBlob: null,
      status: "added",
      binary: false,
      additions: 2,
      deletions: 0,
      displayPath: "src/old.ts",
      hunks: [
        {
          header: "@@ -0,0 +1,2 @@",
          oldStart: 0,
          newStart: 1,
          lines: [
            { type: "add", oldNumber: null, newNumber: 1, text: "+recreated 1" },
            { type: "add", oldNumber: null, newNumber: 2, text: "+recreated 2" },
          ],
        },
      ],
    },
  ];

  // Mark deletion on renamed file (old.ts -> new.ts) using its pre-image
  state.marks.push({
    id: "m1",
    oldBlob: "old_source_blob",
    newBlob: "new_source_blob",
    oldRange: [1, 1],
    newRange: null,
    markedAt: "head",
    // A write names a renamed file by its destination path.
    path: "src/new.ts",
  });

  const session = dummySession(state);
  const coverage = await projectMarks(session, undefined, "shown", {
    diffFiles: [
      { ...diffFiles[0]!, blob: "new_source_blob", oldBlob: "old_source_blob" },
      { ...diffFiles[1]!, blob: "recreated_blob", oldBlob: ABSENT_BLOB },
    ],
  });

  // The deletion lands on the renamed file's pre-image, never on the file
  // recreated at the old path.
  const newCov = coverage.get("src/new.ts");
  const recreatedCov = coverage.get("src/old.ts");
  assert.ok(newCov);
  assert.deepEqual(Array.from(newCov.oldLines), [1]);
  assert.ok(recreatedCov);
  assert.deepEqual(Array.from(recreatedCov.newLines), []);
});

void test("POST /marks/batch handles LEFT marks on renamed file using destination path", async (t) => {
  const root = tmpDir(t, "purr-marks-rename-route-");
  const stateDirectory = join(root, "state");
  mkdirSync(stateDirectory);
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDirectory;
  resetConnectivity();
  resetViewedSync();

  const originDir = join(root, "github.com", "octo", "renamesmoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", "-b", "main", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir]);
  execFileSync("git", ["-C", cloneDir, "config", "user.name", "tester"]);
  execFileSync("git", ["-C", cloneDir, "config", "user.email", "tester@example.com"]);
  const contentOld = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  writeFileSync(join(cloneDir, "old.ts"), contentOld);
  execFileSync("git", ["-C", cloneDir, "add", "old.ts"]);
  execFileSync("git", ["-C", cloneDir, "commit", "-qm", "initial"]);
  const baseOid = execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  execFileSync("git", ["-C", cloneDir, "mv", "old.ts", "new.ts"]);
  const contentNew =
    Array.from({ length: 10 }, (_, i) => (i === 4 ? null : `line ${i + 1}`))
      .filter(Boolean)
      .join("\n") + "\nline 11\n";
  writeFileSync(join(cloneDir, "new.ts"), contentNew);
  execFileSync("git", ["-C", cloneDir, "commit", "-aqm", "rename and edit"]);
  const headOid = execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  execFileSync("git", ["-C", cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`]);
  execFileSync("git", ["-C", cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`]);
  execFileSync("git", ["-C", cloneDir, "checkout", "-qB", "main", baseOid]);

  writeStateFile(stateDirectory, "octo/renamesmoke", 1, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(async () => {
    resetViewedSync();
    resetConnectivity();
    process.env.PURR_STATE_DIR = prev;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "renamesmoke", number: 1 }) })}`;

  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({
      data: {
        viewer: { login: "author" },
        repository: { pullRequest: { reviews: { nodes: [] } } },
      },
    }),
  );

  const prPayload = rawPrResponse({
    id: "PR_smoke1",
    number: 1,
    title: "PR 1",
    body: "",
    url: "https://github.com/octo/renamesmoke/pull/1",
    author: { login: "author" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    commits: [
      {
        oid: headOid,
        messageHeadline: "rename and edit",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "author" }],
      },
    ],
    files: [{ path: "new.ts", additions: 1, deletions: 1 }],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:01:00Z",
  });
  gh.respondWhen("PurrPullRequest", prPayload);

  // Mark LEFT side (the deletion at line 5) passing the display path "new.ts"
  const res = await postJson(`${pr}/marks/batch`, {
    scope: "head",
    expectedBase: baseOid,
    expectedHead: headOid,
    changes: [{ path: "new.ts", side: "LEFT", start: 5, end: 5, on: true }],
  });
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const payload = (await res.json()) as MarkBatchResponse;
  assert.deepEqual(payload.coverage["new.ts"]?.oldLines, [5]);
});

void test("a file recreated at a renamed-away path does not inherit the renamed file's coverage", async (t) => {
  const root = initRepo(t, "purr-marks-recreated-");
  const base = commitFile(root, "a.ts", "a1\n", "base");
  const c1 = commitFile(root, "a.ts", "a1\nA2\nA3\n", "c1");
  execFileSync("git", ["-C", root, "mv", "a.ts", "b.ts"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "c2 rename"]);
  const c2Oid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  // The new a.ts shares the renamed file's lines, so a path-keyed record
  // would line-map onto it.
  const c3 = commitFile(root, "a.ts", "a1\nA2\nA3\nextra\n", "c3 recreate");
  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c3.oid,
    commits: [
      { oid: c1.oid, headline: "c1" },
      { oid: c2Oid, headline: "c2 rename" },
      { oid: c3.oid, headline: "c3 recreate" },
    ],
  });

  // Mark a.ts's added lines in the base..c1 view.
  const res = await postJson(`${pr}/marks/batch`, {
    scope: c1.oid,
    expectedBase: base.oid,
    expectedHead: c1.oid,
    changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 3, on: true }],
  });
  assert.equal(res.status, 200, await res.clone().text());

  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const head = (await (await fetch(`${pr}/marks?scope=head`)).json()) as MarksPayload;
  assert.deepEqual(head.coverage["b.ts"]?.newLines, [2, 3], "coverage follows the rename");
  assert.deepEqual(
    head.coverage["a.ts"]?.newLines ?? [],
    [],
    "the recreated a.ts is a different file",
  );
});

void test("marks made in a merged side-branch commit's view still cover its file at head", async (t) => {
  const root = initRepo(t, "purr-marks-merge-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const base = commitFile(root, "x.ts", "x1\n", "base");
  const c1 = commitFile(root, "x.ts", "x1\nx2\n", "c1");
  git("checkout", "-qb", "side", base.oid);
  const side = commitFile(root, "a.ts", "a1\na2\n", "side adds a.ts");
  git("checkout", "-q", "-");
  git("merge", "-q", "--no-ff", "-m", "merge side", "side");
  const merge = git("rev-parse", "HEAD");
  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: merge,
    commits: [
      { oid: c1.oid, headline: "c1" },
      { oid: side.oid, headline: "side adds a.ts" },
      { oid: merge, headline: "merge side" },
    ],
  });

  const res = await postJson(`${pr}/marks/batch`, {
    scope: side.oid,
    expectedBase: base.oid,
    expectedHead: side.oid,
    changes: [{ path: "a.ts", side: "RIGHT", start: 1, end: 2, on: true }],
  });
  assert.equal(res.status, 200, await res.clone().text());

  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const head = (await (await fetch(`${pr}/marks?scope=head`)).json()) as MarksPayload;
  assert.deepEqual(head.coverage["a.ts"]?.newLines, [1, 2]);
});

void test("marks on a side branch's recreated file still cover it after a merge git calls a modify", async (t) => {
  const root = initRepo(t, "purr-marks-merge-recreated-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  writeFileSync(join(root, "a.ts"), "a1\na2\n");
  git("add", "a.ts");
  const base = commitFile(root, "x.ts", "x1\n", "base");
  const c1 = commitFile(root, "x.ts", "x1\nx2\n", "c1");
  git("checkout", "-qb", "side", base.oid);
  const s = commitFile(root, "a.ts", null, "S deletes a.ts");
  const tc = commitFile(root, "a.ts", "t1\nt2\n", "T recreates a.ts");
  git("checkout", "-q", "-");
  git("merge", "-q", "--no-ff", "-m", "merge side", "side");
  const merge = git("rev-parse", "HEAD");
  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: merge,
    commits: [
      { oid: c1.oid, headline: "c1" },
      { oid: s.oid, headline: "S deletes a.ts" },
      { oid: tc.oid, headline: "T recreates a.ts" },
      { oid: merge, headline: "merge side" },
    ],
  });

  const res = await postJson(`${pr}/marks/batch`, {
    scope: tc.oid,
    expectedBase: s.oid,
    expectedHead: tc.oid,
    changes: [{ path: "a.ts", side: "RIGHT", start: 1, end: 2, on: true }],
  });
  assert.equal(res.status, 200, await res.clone().text());

  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const head = (await (await fetch(`${pr}/marks?scope=head`)).json()) as MarksPayload;
  assert.deepEqual(head.coverage["a.ts"]?.newLines, [1, 2]);
});

void test("a file removed by a first commit whose parent is not the session base keeps its incarnation", async (t) => {
  // session.base is the base branch tip, ahead of the merge base the PR's
  // first commit sits on — so that commit view's base is off the chain.
  const root = tmpDir(t, "purr-marks-offchain-parent-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "tester");
  git("config", "user.email", "tester@example.com");
  writeFileSync(join(root, "a.ts"), "a1\na2\n");
  writeFileSync(join(root, "keep.ts"), "k\n");
  git("add", ".");
  git("commit", "-qm", "merge base");
  const mergeBase = git("rev-parse", "HEAD");
  writeFileSync(join(root, "keep.ts"), "k\nk2\n");
  git("commit", "-qam", "main moves on");
  const baseTip = git("rev-parse", "HEAD");
  git("checkout", "-qb", "feature", mergeBase);
  git("rm", "-q", "a.ts");
  git("commit", "-qm", "c1 removes a.ts");
  const c1 = git("rev-parse", "HEAD");

  const session: Session = {
    repo: "octo/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "pr_1",
      number: 1,
      commits: [{ oid: c1, messageHeadline: "c1" }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: baseTip,
    head: c1,
    ...withLedger(freshState(), { repo: "octo/repo", number: 1 }),
    dir: root,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
    account: fakeAccount(),
  };
  assert.equal(
    fileIncarnation(
      await sessionIncarnations(session),
      { status: "removed", oldPath: "a.ts", path: null },
      { base: mergeBase, head: c1 },
    ),
    "base:a.ts",
  );
});

void test("an incarnation-less mark does not cover a byte-identical file or fall to its unmark", async (t) => {
  const root = tmpDir(t, "purr-marks-legacy-identical-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "tester");
  git("config", "user.email", "tester@example.com");
  writeFileSync(join(root, "base.txt"), "base\n");
  git("add", "base.txt");
  git("commit", "-qm", "base");
  const baseOid = git("rev-parse", "HEAD");
  writeFileSync(join(root, "a.ts"), "same\n");
  writeFileSync(join(root, "b.ts"), "same\n");
  git("add", "a.ts", "b.ts");
  git("commit", "-qm", "c1 adds two identical files");
  const c1 = git("rev-parse", "HEAD");
  const blob = git("rev-parse", `${c1}:a.ts`);

  const state = freshState();
  // Written before incarnations existed: path and markedAt, no incarnation.
  state.marks.push({
    id: "legacy-a",
    oldBlob: ABSENT_BLOB,
    newBlob: blob,
    oldRange: null,
    newRange: [1, 1],
    markedAt: c1,
    path: "a.ts",
    context: "all",
  });
  const session: Session = {
    snapshotId: "snapshot-test",
    repo: "octo/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "pr_1",
      number: 1,
      commits: [{ oid: c1, messageHeadline: "c1" }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: baseOid,
    head: c1,
    state,
    ledger: testLedger(state, { repo: "octo/repo", number: 1 }),
    dir: root,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
    account: fakeAccount(),
  };

  const cov = await projectMarks(session, "head", "shown");
  assert.deepEqual(Array.from(cov.get("a.ts")?.newLines ?? []), [1]);
  assert.deepEqual(Array.from(cov.get("b.ts")?.newLines ?? []), []);

  // Unmarking b.ts (as another owner, so no normalisation) punches only b.ts.
  await updateMarksForBlobPair(
    session.state,
    {
      oldBlob: ABSENT_BLOB,
      newBlob: blob,
      changes: [{ side: "RIGHT", start: 1, end: 1, on: false }],
      markedAt: c1,
      path: "b.ts",
      context: `commit:${c1}`,
      target: relationTarget(
        await sessionIncarnations(session),
        { status: "added", path: "b.ts" },
        { base: baseOid, head: c1 },
        new Set(["a.ts", "b.ts"]),
      ),
      identityAt: c1,
    },
    session,
  );
  assert.deepEqual(
    session.state.marks.map((m) => m.id),
    ["legacy-a"],
  );
});

void test("unplacedReviewCount places a review on a file removed at head by the base's blob", async (t) => {
  const root = tmpDir(t, "purr-marks-deleted-file-");
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  execFileSync("git", ["-C", root, "config", "user.name", "tester"]);
  execFileSync("git", ["-C", root, "config", "user.email", "tester@example.com"]);

  writeFileSync(join(root, "deleted.txt"), "to be deleted\n");
  execFileSync("git", ["-C", root, "add", "deleted.txt"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "base commit"]);
  const baseOid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const deletedOldBlob = execFileSync("git", ["-C", root, "rev-parse", `${baseOid}:deleted.txt`], {
    encoding: "utf8",
  }).trim();

  execFileSync("git", ["-C", root, "rm", "-q", "deleted.txt"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "remove deleted.txt"]);
  const headOid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  const state = freshState();
  // Mark on deleted file (LEFT side: deleted line 1)
  state.marks.push({
    id: "m_del",
    oldBlob: deletedOldBlob,
    newBlob: ABSENT_BLOB,
    oldRange: [1, 1],
    newRange: null,
    markedAt: headOid,
    path: "deleted.txt",
  });

  const session: Session = {
    snapshotId: "snapshot-test",
    repo: "octo/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "pr_1",
      number: 1,
      commits: [{ oid: headOid, messageHeadline: "remove" }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: baseOid,
    head: headOid,
    state,
    ledger: testLedger(state, { repo: "octo/repo", number: 1 }),
    dir: root,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
    account: fakeAccount(),
  };

  // The pre-image at base places it.
  assert.equal(await unplacedReviewCount(session), 0);
});

void test("cross-scope unmark removes coverage from marks created in earlier commits sharing blob", async (t) => {
  const root = tmpDir(t, "purr-marks-cross-scope-");
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  execFileSync("git", ["-C", root, "config", "user.name", "tester"]);
  execFileSync("git", ["-C", root, "config", "user.email", "tester@example.com"]);

  writeFileSync(join(root, "a.ts"), "base\n");
  execFileSync("git", ["-C", root, "add", "a.ts"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "base commit"]);
  const baseOid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  // Commit 1: adds lines 2-10
  writeFileSync(join(root, "a.ts"), "base\nline 2\nline 3\nline 4\nline 5\nline 6\n");
  execFileSync("git", ["-C", root, "commit", "-aqm", "commit 1"]);
  const c1Oid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const c1Blob = execFileSync("git", ["-C", root, "rev-parse", `${c1Oid}:a.ts`], {
    encoding: "utf8",
  }).trim();
  const baseBlob = execFileSync("git", ["-C", root, "rev-parse", `${baseOid}:a.ts`], {
    encoding: "utf8",
  }).trim();

  // Commit 2: touches another file b.ts, leaves a.ts untouched (same blob as c1)
  writeFileSync(join(root, "b.ts"), "b content\n");
  execFileSync("git", ["-C", root, "add", "b.ts"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "commit 2"]);
  const c2Oid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  const state = freshState();
  // Mark lines 4-6 in commit 1
  state.marks.push({
    id: "m_c1",
    oldBlob: baseBlob,
    newBlob: c1Blob,
    oldRange: null,
    newRange: [4, 6],
    markedAt: c1Oid,
    path: "a.ts",
    identityAt: c1Oid,
  });

  const session: Session = {
    snapshotId: "snapshot-test",
    repo: "octo/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "pr_1",
      number: 1,
      commits: [
        { oid: c1Oid, messageHeadline: "c1" },
        { oid: c2Oid, messageHeadline: "c2" },
      ],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: baseOid,
    head: c2Oid,
    state,
    ledger: testLedger(state),
    dir: root,
    owner: { scope: createDisposerScope(), account: fakeAccount() },
    account: fakeAccount(),
  };

  // Initially, line 5 is covered at head (c2)
  let cov = await projectMarks(session, "head", "shown");
  assert.equal(cov.get("a.ts")?.newLines.has(5), true);

  // Unmark line 5 at head
  const headBlob = c1Blob; // since a.ts is unchanged in c2
  await updateMarksForBlobPair(
    session.state,
    {
      oldBlob: baseBlob,
      newBlob: headBlob,
      changes: [{ side: "RIGHT", start: 5, end: 5, on: false }],
      markedAt: c2Oid,
      path: "a.ts",
      context: "all",
      target: relationTarget(
        await sessionIncarnations(session),
        { status: "modified", path: "a.ts" },
        { base: baseOid, head: c2Oid },
        new Set(["a.ts"]),
      ),
      identityAt: c2Oid,
    },
    session,
  );

  // After unmarking, line 5 must no longer be covered at head!
  cov = await projectMarks(session, "head", "shown");
  assert.equal(
    cov.get("a.ts")?.newLines.has(5),
    false,
    "line 5 must be uncovered after cross-scope unmark",
  );
  assert.equal(cov.get("a.ts")?.newLines.has(4), true, "line 4 must still be covered");
  assert.equal(cov.get("a.ts")?.newLines.has(6), true, "line 6 must still be covered");
});

void test("unmarking a commit view's last covering record reports zero head coverage, not none", async (t) => {
  const root = initRepo(t, "purr-marks-head-zero-");
  const base = commitFile(root, "a.ts", "a0\n", "base");
  const c1 = commitFile(root, "a.ts", "a0\na1\na2\na3\n", "c1");
  const c2 = commitFile(root, "b.ts", "b1\n", "c2");
  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c2.oid,
    commits: [
      { oid: c1.oid, headline: "c1" },
      { oid: c2.oid, headline: "c2" },
    ],
  });
  const write = async (on: boolean): Promise<MarkBatchResponse> => {
    const res = await postJson(`${pr}/marks/batch`, {
      scope: c1.oid,
      expectedBase: base.oid,
      expectedHead: c1.oid,
      changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 4, on }],
    });
    assert.equal(res.status, 200, await res.clone().text());
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    return (await res.json()) as MarkBatchResponse;
  };

  const marked = await write(true);
  assert.equal(marked.files[0]?.headReviewed, true);
  assert.deepEqual(marked.files[0]?.headCoverage, { covered: 3, total: 3 });

  const unmarked = await write(false);
  assert.equal(unmarked.files[0]?.headChanged, true);
  assert.equal(unmarked.files[0]?.headReviewed, false);
  assert.deepEqual(unmarked.files[0]?.headCoverage, { covered: 0, total: 3 });
});

void test("PR files named __proto__ and constructor keep their churn counts, blobs and modes", async (t) => {
  const root = initRepo(t, "purr-proto-ctor-");
  commitFile(root, ".gitattributes", "__proto__ linguist-generated=true\n", "add attrs");
  commitFile(root, "__proto__", "p1\n", "base proto");
  const base = commitFile(root, "constructor", "c1\n", "base constructor");
  commitFile(root, "__proto__", "p1\np2\np3\n", "modify proto");
  const head = commitFile(root, "constructor", "c1\nc2\nc3\n", "modify constructor");

  const state = freshState();
  const session = sessionFor(root, [base.oid, head.oid], state);

  // 1. Churn payload: headView, summary, and churnBreakdown
  const headFiles = await review.headView(session, "shown");
  const protoView = headFiles.find((f) => f.path === "__proto__");
  const ctorView = headFiles.find((f) => f.path === "constructor");

  assert.ok(protoView, "headFiles must include __proto__");
  assert.equal(protoView.additions, 2);
  assert.notEqual(protoView.blob, ABSENT_BLOB);
  assert.equal(protoView.generated, true, "__proto__ must be recognized as generated");

  assert.ok(ctorView, "headFiles must include constructor");
  assert.equal(ctorView.additions, 2);
  assert.notEqual(ctorView.blob, ABSENT_BLOB);
  assert.equal(ctorView.generated, false, "constructor must not be recognized as generated");

  const churn = await review.churnBreakdown(session);
  assert.equal(churn.generated.totalFiles, 1, "__proto__ must be in generatedFiles");
  assert.equal(churn.handwritten.additions, 2, "handwritten additions must only count constructor");

  // 2. Blob and mode merges: scopeDiffLoad -> withBlobs -> mergeFileBlobs & mergeFileModes
  const { files: diffFiles } = await scopeDiffLoad(
    session,
    { base: base.oid, head: head.oid },
    "shown",
  );
  const protoDiff = diffFiles.find((f) => f.path === "__proto__");
  const ctorDiff = diffFiles.find((f) => f.path === "constructor");

  assert.ok(protoDiff, "diffFiles must include __proto__");
  assert.equal(typeof protoDiff.blob, "string");
  assert.notEqual(protoDiff.blob, ABSENT_BLOB);
  assert.equal(typeof protoDiff.oldBlob, "string");
  assert.notEqual(protoDiff.oldBlob, ABSENT_BLOB);
  assert.equal(protoDiff.newMode, "100644");
  assert.equal(protoDiff.oldMode, "100644");

  assert.ok(ctorDiff, "diffFiles must include constructor");
  assert.equal(typeof ctorDiff.blob, "string");
  assert.notEqual(ctorDiff.blob, ABSENT_BLOB);
  assert.equal(typeof ctorDiff.oldBlob, "string");
  assert.notEqual(ctorDiff.oldBlob, ABSENT_BLOB);
  assert.equal(ctorDiff.newMode, "100644");
  assert.equal(ctorDiff.oldMode, "100644");
});
