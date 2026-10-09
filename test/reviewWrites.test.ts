// The single review write path (src/reviewWrites.ts) driven through its
// routes: file checks write marks (or acks), every write pins the head,
// failures roll back exactly, and Undo restores the exact record delta.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  FileViewUpdate,
  MarkBatchResponse,
  ReviewedBulkResult,
  ReviewedResult,
  UndoResult,
} from "@purr/api-types";
import { commitTree, scenario } from "./helpers/reviewScenario.ts";
import { flakyCatFile } from "./helpers/flakyGit.ts";
import { commitFile, initRepo, postJson, sessionFor, startPrServer } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { reconcileScopes, sessionsOf } from "../src/server.ts";
import {
  applyCarryOver,
  applyReviewWrite as applyReviewWriteRaw,
  CommittedError,
  reviewKey,
  undoReviewWrite,
  type ReviewWrite,
} from "../src/reviewWrites.ts";
import type { WhitespaceMode } from "@purr/api-types";
import { resetForTests as resetUndo, undoTop } from "../src/reviewUndo.ts";
import { ensureScope } from "../src/scopeResolver.ts";
import { warmMergeCommits, type Session } from "../src/review.ts";
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { BadRequest } from "../src/scope.ts";
import type { CarryOverPlan } from "../src/carryOver.ts";
import * as store from "../src/state.ts";

const applyReviewWrite = (
  session: Session,
  write: Omit<ReviewWrite, "mode"> & { mode?: WhitespaceMode },
) => applyReviewWriteRaw(session, { mode: write.mode ?? "shown", ...write });

const byId = <T extends { id: string }>(a: T, b: T): number => a.id.localeCompare(b.id);

/** Views as comparable rows, in scope order. */
const rows = (views: FileViewUpdate[]): [string, string, boolean, FileViewUpdate["coverage"]][] =>
  views
    .toSorted((a, b) => a.scope.localeCompare(b.scope))
    .map((v) => [v.scope, v.path, v.reviewed, v.coverage]);

void test("after a push, only the pushed lines are unreviewed in All changes", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n2\n3\n" }, { "a.ts": "A\nB\nC\n" }]);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  await s.push({ "a.ts": "A\nX\nC\n" });
  const head = (await s.session()).headFiles.find((f) => f.path === "a.ts")!;
  // 3 deletions stay reviewed (same base blob); additions A and C map cleanly; X is new.
  // B was reviewed and the push took it away, so it stands out.
  assert.deepEqual(head.coverage, { covered: 5, total: 6, outstanding: 1 });
  assert.equal(head.reviewed, false);
});

void test("a check with a stale expectedHead is rejected and writes nothing", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  const res = await s.write("reviewed", {
    path: "a.ts",
    commit: "head",
    reviewed: true,
    expectedHead: s.oids[0],
  });
  assert.equal(res.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const payload = (await res.json()) as { error: string; code?: string };
  assert.equal(payload.code, "stale_revisions");
  assert.deepEqual(s.records().marks, []);
});

void test("a check or bulk check without expectedHead is rejected and writes nothing", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  const single = await s.write("reviewed", { path: "a.ts", commit: "head", reviewed: true });
  assert.equal(single.status, 400);
  assert.match(await single.text(), /expectedHead/);
  const bulk = await s.write("reviewed/bulk", { paths: ["a.ts"], commit: "head", reviewed: true });
  assert.equal(bulk.status, 400);
  assert.match(await bulk.text(), /expectedHead/);
  assert.deepEqual(s.records().marks, []);
  assert.equal((await s.session()).headFiles[0]?.reviewed, false);
});

void test("a bulk check with a stale expectedHead is rejected and writes nothing", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  const res = await s.write("reviewed/bulk", {
    paths: ["a.ts"],
    commit: "head",
    reviewed: true,
    expectedHead: s.oids[0],
  });
  assert.equal(res.status, 400);
  assert.deepEqual(s.records().marks, []);
});

void test("a check covers whitespace-only changed lines", async (t) => {
  const s = await scenario(t, [{ "a.ts": "a\n  b\nc\n" }, { "a.ts": "a\n    b\nC\n" }]);
  await s.check("a.ts", "head", true);
  assert.deepEqual(await s.coverage("head", "a.ts"), { newLines: [2, 3], oldLines: [2, 3] });
});

void test("checking the same file twice adds no records", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n2\n3\n4\n5\n6\n" }, { "a.ts": "1\nX\n3\nY\n5\nZ\n" }]);
  await s.check("a.ts", "head", true);
  const n = s.records().marks.length;
  await s.check("a.ts", "head", true);
  assert.equal(s.records().marks.length, n);
});

void test("a line-less change is checked with an ack and unchecked everywhere in stage 1", async (t) => {
  const s = await scenario(t, [{ "run.sh": "echo\n" }, { "run.sh": { chmod: "+x" } }]);
  await s.check("run.sh", s.oids[1]!, true);
  assert.equal((await s.session()).headFiles.find((f) => f.path === "run.sh")?.reviewed, true);
  const ack = s.records().acks[0];
  assert.equal(ack?.markedAt, s.oids[1]);
  assert.ok(ack?.identityAt, "an ack records where its identity was read");
  await s.check("run.sh", "head", false);
  const session = await s.session();
  assert.equal(session.headFiles.find((f) => f.path === "run.sh")?.reviewed, false);
  assert.equal(session.commits[0]?.files.find((f) => f.path === "run.sh")?.reviewed, false);
  assert.deepEqual(s.records().acks, []);
});

void test("undo restores the exact records an uncheck removed", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  await s.check("a.ts", s.oids[1]!, true);
  const before = s.records().marks;
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const { transactionId } = (await (await s.check("a.ts", "head", false)).json()) as ReviewedResult;
  assert.deepEqual(s.records().marks, []);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const undo = (await (await s.write("review/undo", { transactionId })).json()) as UndoResult;
  assert.equal(undo.undone, true);
  assert.equal(undo.summary.reviewed, 1);
  assert.deepEqual(s.records().marks.toSorted(byId), before.toSorted(byId));
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const again = (await (await s.write("review/undo", { transactionId })).json()) as UndoResult;
  assert.equal(again.undone, false);
  assert.equal(again.reason, "notTop", "the earlier check is the newest now");
});

void test("undo survives a push: records are anchors, projection is read-time", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const { transactionId } = (await (await s.check("a.ts", "head", true)).json()) as ReviewedResult;
  await s.pushInPlace({ "b.ts": "b\n" });
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const undo = (await (await s.write("review/undo", { transactionId })).json()) as UndoResult;
  assert.equal(undo.undone, true);
  assert.deepEqual(s.records().marks, []);
  assert.equal((await s.session()).headFiles.find((f) => f.path === "a.ts")?.reviewed, false);
});

void test("a failed write rolls back and never records a transaction", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const { transactionId } = (await (await s.check("a.ts", "head", true)).json()) as ReviewedResult;
  const before = s.records().marks;
  const { base, head } = { base: s.oids[0]!, head: s.oids[1]! };
  const res = await s.write("marks/batch", {
    scope: "head",
    expectedBase: base,
    expectedHead: head,
    changes: [
      { path: "a.ts", side: "RIGHT", start: 1, end: 1, on: false },
      { path: "missing.ts", side: "RIGHT", start: 1, end: 1, on: false },
    ],
  });
  assert.equal(res.status, 400);
  assert.deepEqual(s.records().marks, before, "a rejected batch leaves the records untouched");
  // The earlier check is still the last transaction: the failed write withdrew nothing.
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const undo = (await (await s.write("review/undo", { transactionId })).json()) as UndoResult;
  assert.equal(undo.undone, true);
});

void test("a bulk check is one transaction: one undo removes every file's records", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "1\n", "b.ts": "1\n" },
    { "a.ts": "2\n", "b.ts": "2\n" },
  ]);
  const res = await s.write("reviewed/bulk", {
    paths: ["a.ts", "b.ts"],
    commit: "head",
    reviewed: true,
    expectedHead: s.oids[1],
  });
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const { transactionId } = (await res.json()) as { transactionId: string };
  assert.equal((await s.session()).summary.reviewed, 2);
  await s.write("review/undo", { transactionId });
  assert.deepEqual(s.records().marks, []);
  assert.equal((await s.session()).summary.reviewed, 0);
});

void test("deleted and added files check both sides", async (t) => {
  const s = await scenario(t, [{ "gone.ts": "x\ny\n" }, { "gone.ts": null, "new.ts": "n\n" }]);
  await s.check("gone.ts", "head", true);
  await s.check("new.ts", "head", true);
  assert.deepEqual(await s.coverage("head", "gone.ts"), { newLines: [], oldLines: [1, 2] });
  assert.deepEqual(await s.coverage("head", "new.ts"), { newLines: [1], oldLines: [] });
});

void test("unchecking in a later commit leaves an earlier commit's marks on its context lines", async (t) => {
  const s = await scenario(t, [
    { "f.txt": "base\n" },
    { "f.txt": "base\n2\n3\n4\n5\n" },
    { "f.txt": "base\n2\n3\n4\n5\n20\n" },
  ]);
  await s.check("f.txt", s.oids[1]!, true);
  await s.check("f.txt", s.oids[2]!, false);
  const session = await s.session();
  assert.equal(session.commits[0]?.files[0]?.reviewed, true, "commit 1 keeps its coverage");
  assert.equal(session.commits[1]?.files[0]?.reviewed, false);
  assert.deepEqual(session.headFiles[0]?.coverage, { covered: 4, total: 5 });
});

void test("unchecking a renamed file at head clears its LEFT marks", async (t) => {
  const s = await scenario(t, [
    { "old.ts": "1\n2\n3\n4\n5\n" },
    { "old.ts": null, "new.ts": "1\n2\n4\n5\n" },
  ]);
  await s.check("new.ts", "head", true);
  assert.deepEqual(await s.coverage("head", "new.ts"), { newLines: [], oldLines: [3] });
  await s.check("new.ts", "head", false);
  assert.deepEqual(await s.coverage("head", "new.ts"), { newLines: [], oldLines: [] });
  assert.deepEqual(s.records().marks, []);
});

void test("checking a pure rename in a since scope writes an ack, not marks", async (t) => {
  const body = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const s = await scenario(t, [
    { "other.txt": "untouched\n" },
    { "old.ts": body },
    { "old.ts": null, "new.ts": body },
  ]);
  const res = await s.check("new.ts", `since:${s.oids[1]}`, true);
  assert.equal(res.status, 200, await res.clone().text());
  const { marks, acks } = s.records();
  assert.deepEqual(marks, [], "a rename-only change has no lines to mark");
  assert.equal(acks.length, 1);
  assert.equal(acks[0]?.change.oldPath, "old.ts");
  assert.equal(acks[0]?.change.newPath, "new.ts");
  // In All changes new.ts is a 10-line add: the since-view ack does not cover it.
  assert.equal((await s.session()).headFiles.find((f) => f.path === "new.ts")?.reviewed, false);
});

void test("a check followed by unmarking one line leaves the rest covered", async (t) => {
  const s = await scenario(t, [
    { "f.txt": "base\n" },
    { "f.txt": "base\n2\n3\n4\n5\n" },
    { "f.txt": "base\n2\n3\n4\n5\n6\n" },
  ]);
  await s.check("f.txt", "head", true);
  const res = await s.lines("head", "f.txt", "RIGHT", 5, 5, false);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await s.coverage("head", "f.txt"), { newLines: [2, 3, 4, 6], oldLines: [] });
});

void test("a write reports every head and commit view the file appears in", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "1\n", "b.ts": "1\n" },
    { "a.ts": "2\n" },
    { "b.ts": "2\n" },
  ]);
  const res = await s.check("a.ts", s.oids[1]!, true);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const result = (await res.json()) as ReviewedResult;
  assert.equal(result.reviewed, true);
  assert.equal(result.headChanged, true);
  const c1 = s.oids[1]!;
  const c2 = s.oids[2]!;
  // Hex oids sort before "head".
  assert.deepEqual(rows(result.views), [
    [c1, "a.ts", true, { covered: 2, total: 2 }],
    ["head", "a.ts", true, { covered: 2, total: 2 }],
  ]);
  // A line write carries the same views.
  const batch = await s.lines("head", "b.ts", "RIGHT", 1, 1, true);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const payload = (await batch.json()) as MarkBatchResponse;
  assert.deepEqual(rows(payload.views), [
    [c2, "b.ts", false, { covered: 1, total: 2 }],
    ["head", "b.ts", false, { covered: 1, total: 2 }],
  ]);
  assert.ok(payload.transactionId);
});

void test("an ack matches its incarnation: the same bytes recreated after a delete are a new check", async (t) => {
  // run.sh: chmod +x (c1), deleted (c2), recreated identical (c3), chmod +x again (c4).
  // c1's and c4's changes have the same ChangeIdentity but are different files.
  const s = await scenario(t, [
    { "run.sh": "echo\n" },
    { "run.sh": { chmod: "+x" } },
    { "run.sh": null },
    { "run.sh": "echo\n" },
    { "run.sh": { chmod: "+x" } },
  ]);
  const [, c1, , , c4] = s.oids;
  await s.check("run.sh", c1!, true);
  assert.equal(s.records().acks.length, 1);
  // Checking in c4 is not a duplicate of c1's ack: it adds one.
  await s.check("run.sh", c4!, true);
  assert.equal(s.records().acks.length, 2);
  let session = await s.session();
  assert.equal(session.commits[0]?.files[0]?.reviewed, true);
  assert.equal(session.commits[3]?.files[0]?.reviewed, true);
  // Unchecking in c4 removes c4's ack only.
  await s.check("run.sh", c4!, false);
  assert.equal(s.records().acks.length, 1);
  session = await s.session();
  assert.equal(session.commits[0]?.files[0]?.reviewed, true, "c1's ack is another file's");
  assert.equal(session.commits[3]?.files[0]?.reviewed, false);
});

void test("checking a file in a range view whose change is only in the range's first commit succeeds", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "1\n", "b.ts": "1\n" },
    { "a.ts": "2\n" },
    { "b.ts": "2\n" },
  ]);
  const range = `${s.oids[1]}..${s.oids[2]}`;
  const res = await s.check("a.ts", range, true);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await s.coverage(range, "a.ts"), { newLines: [1], oldLines: [1] });
});

void test("a check on a file a later commit renamed reports the head transition under the head path", async (t) => {
  const root = initRepo(t, "purr-write-rename-");
  const base = commitTree(root, { "other.txt": "x\n" }, "base");
  const c1 = commitTree(root, { "old.ts": "a\n" }, "c1");
  const c2 = commitTree(root, { "old.ts": null, "new.ts": "a\n" }, "c2");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-rename-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const session = sessionFor(root, [base, c1, c2], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  const { response, headChanges } = await applyReviewWrite(session, {
    scope: c1,
    expectedHead: c1,
    changes: [],
    files: [{ path: "old.ts", reviewed: true }],
  });
  // Renamed after review (spec 2026-10-01 §3, §5): head has a rename item, so new.ts remains unreviewed
  assert.equal(response.files[0]?.headChanged, false);
  assert.equal(response.files[0]?.headReviewed, false);
  assert.deepEqual(headChanges, []);
});

void test("a file rewritten then renamed reports a head transition for each of its head entries", async (t) => {
  // c1 rewrites old.ts entirely; c2 renames it unchanged. Per-commit rename
  // edges keep one incarnation, but base..head has no similarity left and
  // shows deleted old.ts + added new.ts: two head entries of the same file.
  const root = initRepo(t, "purr-write-rewrite-rename-");
  const base = commitTree(root, { "old.ts": "1\n2\n3\n" }, "base");
  const c1 = commitTree(root, { "old.ts": "a\nb\nc\n" }, "c1");
  const c2 = commitTree(root, { "old.ts": null, "new.ts": "a\nb\nc\n" }, "c2");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-rewrite-rename-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const session = sessionFor(root, [base, c1, c2], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  const { response, headChanges } = await applyReviewWrite(session, {
    scope: c1,
    expectedHead: c1,
    changes: [],
    files: [{ path: "old.ts", reviewed: true }],
  });
  assert.equal(response.files[0]?.headChanged, true);
  // old.ts is removed at head so it flips to reviewed; new.ts has a rename item so it stays unreviewed (spec 2026-10-01 §3, §5)
  assert.deepEqual(headChanges, [{ path: "old.ts", reviewed: true }]);
  assert.deepEqual(
    rows(response.views).filter((r) => r[0] === "head"),
    [
      ["head", "new.ts", false, { covered: 3, total: 3, outstanding: 1 }],
      ["head", "old.ts", true, { covered: 3, total: 3 }],
    ],
  );
});

void test("a write under a failing blob lookup is rejected and writes nothing", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": null, "b.ts": "1\n" }]);
  await s.session();
  const git = flakyCatFile(t);
  git.fail();
  const rejected = await s.check("b.ts", "head", true);
  assert.equal(rejected.status, 500, await rejected.clone().text());
  assert.deepEqual(s.records().marks, []);
  assert.deepEqual(s.records().acks, []);
  git.heal();
  const accepted = await s.check("b.ts", "head", true);
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert.equal(s.records().acks.length, 1);
});

void test("PR progress measures the final patch", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "0\n" },
    { "a.ts": "0\n1\n2\n3\n4\n" },
    { "a.ts": "0\n1\n2\nX\nY\n" },
  ]);
  await s.check("a.ts", s.oids[1]!, true);
  // Head adds 1, 2, X, Y; only 1 and 2 are unchanged since c1 was reviewed.
  // 3 and 4, reviewed in c1 and gone at head, count until c2 is reviewed.
  assert.deepEqual((await s.session()).summary.size, { total: 6, reviewed: 2 });
  await s.check("a.ts", s.oids[2]!, true);
  assert.deepEqual((await s.session()).summary.size, { total: 4, reviewed: 4 });
});

void test("GET marks and the file verdict agree for files checked through the write path", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "1\n2\n", "run.sh": "echo\n" },
    { "a.ts": "1\nX\n3\n", "run.sh": { chmod: "+x" } },
  ]);
  await s.check("a.ts", "head", true);
  await s.check("run.sh", "head", true);
  const session = await s.session();
  const file = (path: string) => session.headFiles.find((f) => f.path === path);
  // Text: the marks payload covers every changed line the verdict counts.
  assert.equal(file("a.ts")?.reviewed, true);
  assert.deepEqual(file("a.ts")?.coverage, { covered: 3, total: 3 });
  assert.deepEqual(await s.coverage("head", "a.ts"), { newLines: [2, 3], oldLines: [2] });
  // Line-less: no lines to carry, so the verdict comes from the ack alone.
  assert.equal(file("run.sh")?.reviewed, true);
  assert.deepEqual(await s.coverage("head", "run.sh"), { newLines: [], oldLines: [] });
  assert.deepEqual(session.summary.size, { total: 3, reviewed: 3 });
  assert.equal(session.summary.reviewed, 2);
});

void test("every session of one PR shares its records: a write on the replaced session is in the swapped-in one", async (t) => {
  const root = initRepo(t, "purr-write-shared-");
  const base = commitTree(root, { "a.ts": "1\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "2\n" }, "c1");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-shared-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state = store.load("octo/smoke", 1);
  const replaced = sessionFor(root, [base, c1], state);
  const swappedIn = sessionFor(root, [base, c1], state);
  assert.equal(replaced.state, swappedIn.state, "one state per PR");
  await applyReviewWrite(replaced, {
    scope: "head",
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.ok(swappedIn.state.marks.length > 0, "the swapped-in session has the write");
});

// Uncheck forgets the review (uncheck-forgets spec §2).

type S = Awaited<ReturnType<typeof scenario>>;
const headEntry = async (s: S, path: string) =>
  (await s.session()).summary.changedSinceReview.find((e) => e.headPath === path);
const headFile = async (s: S, path: string) =>
  (await s.session()).headFiles.find((f) => f.path === path)!;
const batch = (s: S, body: Record<string, unknown>) =>
  s.write("marks/batch", {
    scope: "head",
    expectedBase: s.oids[0],
    expectedHead: s.oids.at(-1),
    changes: [],
    ...body,
  });

void test("an All-changes uncheck forgets the review behind a changed-since entry", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n2\n3\n" }, { "a.ts": "A\nB\nC\n" }]);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  await s.push({ "a.ts": "A\nX\nC\n" });
  assert.ok(await headEntry(s, "a.ts"));

  assert.equal((await s.check("a.ts", "head", false)).status, 200);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.deepEqual((await headFile(s, "a.ts")).coverage, { covered: 0, total: 6 });
  assert.deepEqual(s.records().marks, []);

  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  assert.equal((await headFile(s, "a.ts")).reviewed, true);
});

void test("an uncheck clears a rename item too", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  await s.push({ "a.ts": null, "b.ts": "2\n" });
  assert.ok((await headEntry(s, "b.ts"))?.renamedFrom);
  assert.equal((await s.check("b.ts", "head", false)).status, 200);
  assert.equal(await headEntry(s, "b.ts"), undefined);
  assert.deepEqual(s.records().names, []);
  assert.equal((await s.check("b.ts", "head", true)).status, 200);
  assert.equal((await headFile(s, "b.ts")).reviewed, true);
});

void test("an uncheck in All changes also forgets a commit view's marks of the file", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n2\n" }, { "a.ts": "1\nX\n" }, { "a.ts": "1\nY\n" }]);
  const c1 = s.oids[1]!;
  assert.equal((await s.check("a.ts", c1, true)).status, 200);
  assert.equal((await s.check("a.ts", "head", false)).status, 200);
  assert.deepEqual(s.records().marks, []);
  assert.deepEqual(await s.coverage(c1, "a.ts"), { newLines: [], oldLines: [] });
});

void test("a reviewed removal cleared in a commit view is forgotten too", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "1\n2\n3\n" },
    { "a.ts": "1\nB\n3\n" },
    { "a.ts": "1\n3\n" },
  ]);
  const c1 = s.oids[1]!;
  const c2 = s.oids[2]!;
  assert.equal((await s.lines(c1, "a.ts", "RIGHT", 2, 2, true)).status, 200);
  assert.equal((await s.lines(c2, "a.ts", "LEFT", 2, 2, true)).status, 200);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.equal((await s.check("a.ts", "head", false)).status, 200);
  assert.deepEqual(s.records().marks, []);
  assert.deepEqual((await s.coverage(c2, "a.ts")).oldLines, []);
});

void test("Undo of a forgetting uncheck restores every record and the entry", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n2\n3\n" }, { "a.ts": "A\nB\nC\n" }]);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  await s.push({ "a.ts": "A\nX\nC\n" });
  const before = s.records();
  assert.ok(before.names.length > 0);
  assert.equal((await s.check("a.ts", "head", false)).status, 200);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.deepEqual(s.records(), { marks: [], acks: [], names: [], carryOvers: [] });

  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const undo = (await (await s.write("review/undo", {})).json()) as UndoResult;
  assert.equal(undo.undone, true);
  const after = s.records();
  assert.deepEqual(after.marks.toSorted(byId), before.marks.toSorted(byId));
  assert.deepEqual(after.acks.toSorted(byId), before.acks.toSorted(byId));
  assert.deepEqual(after.names.toSorted(byId), before.names.toSorted(byId));
  assert.ok(await headEntry(s, "a.ts"));
});

void test("a bulk uncheck forgets only the named files", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "1\n2\n", "b.ts": "1\n2\n" },
    { "a.ts": "A\nB\n", "b.ts": "A\nB\n" },
  ]);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  assert.equal((await s.check("b.ts", "head", true)).status, 200);
  // A push takes a reviewed line of each away: both carry history an
  // ordinary uncheck leaves behind.
  await s.push({ "a.ts": "A\nX\n", "b.ts": "A\nX\n" });
  assert.ok(await headEntry(s, "a.ts"));
  assert.ok(await headEntry(s, "b.ts"));
  const res = await s.write("reviewed/bulk", {
    paths: ["a.ts"],
    commit: "head",
    reviewed: false,
    expectedHead: s.oids.at(-1),
  });
  assert.equal(res.status, 200);
  const marks = s.records().marks;
  assert.ok(marks.length > 0);
  assert.ok(marks.every((m) => m.path === "b.ts"));
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.ok(await headEntry(s, "b.ts"));
});

void test("an uncheck in a commit view leaves other revisions' records alone", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n2\n" }, { "a.ts": "1\nX\n" }, { "a.ts": "1\nY\n" }]);
  const c1 = s.oids[1]!;
  const c2 = s.oids[2]!;
  assert.equal((await s.check("a.ts", c1, true)).status, 200);
  assert.equal((await s.check("a.ts", c2, true)).status, 200);
  assert.equal((await s.check("a.ts", c2, false)).status, 200);
  assert.notDeepEqual((await s.coverage(c1, "a.ts")).newLines, []);
});

void test("another incarnation of the path keeps its records", async (t) => {
  const s = await scenario(t, [
    { "README.md": "base\n" },
    { "a.ts": "one\n" },
    { "a.ts": null },
    { "a.ts": "two\n" },
  ]);
  const c1 = s.oids[1]!;
  assert.equal((await s.check("a.ts", c1, true)).status, 200);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  assert.equal((await s.check("a.ts", "head", false)).status, 200);
  assert.deepEqual((await s.coverage(c1, "a.ts")).newLines, [1]);
});

void test("a stranded record at the head file's path is forgotten", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  // A rewrite onto a new base (an unrelated change, so its commit is not
  // empty) drops the reviewed revision: the record is stranded.
  await s.rewrite([
    { "a.ts": "1\n", "z.ts": "base2\n" },
    { "a.ts": "3\n", "z.ts": "base2\n" },
  ]);
  const stranded = s.records().marks;
  assert.ok(stranded.length > 0);
  assert.ok(!s.oids.includes(stranded[0]!.markedAt));
  assert.equal((await s.check("a.ts", "head", false)).status, 200);
  assert.deepEqual(s.records().marks, []);
});

void test("a rename-only entry still clears on a check", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  await s.push({ "a.ts": null, "b.ts": "2\n" });
  assert.ok(await headEntry(s, "b.ts"));
  assert.equal((await s.check("b.ts", "head", true)).status, 200);
  assert.equal(await headEntry(s, "b.ts"), undefined);
});

void test("a head write that unchecks a file and marks it is rejected", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n2\n" }, { "a.ts": "3\n4\n" }]);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  const before = s.records();
  const res = await batch(s, {
    changes: [{ path: "a.ts", side: "RIGHT", start: 1, end: 1, on: true }],
    files: [{ path: "a.ts", reviewed: false }],
  });
  assert.equal(res.status, 400);
  assert.deepEqual(s.records(), before);
});

void test("a head write that unchecks a file and writes its name is rejected", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  const before = s.records();
  const res = await batch(s, {
    names: [{ path: "a.ts" }],
    files: [{ path: "a.ts", reviewed: false }],
  });
  assert.equal(res.status, 400);
  assert.deepEqual(s.records(), before);
});

void test("a head write that unchecks one path of a file and checks its other path is rejected", async (t) => {
  // As above: base..head shows deleted old.ts and added new.ts, one incarnation.
  const root = initRepo(t, "purr-write-forget-conflict-");
  const base = commitTree(root, { "old.ts": "1\n2\n3\n" }, "base");
  const c1 = commitTree(root, { "old.ts": "a\nb\nc\n" }, "c1");
  const c2 = commitTree(root, { "old.ts": null, "new.ts": "a\nb\nc\n" }, "c2");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-forget-conflict-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const session = sessionFor(root, [base, c1, c2], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  await applyReviewWrite(session, {
    scope: c1,
    expectedHead: c1,
    changes: [],
    files: [{ path: "old.ts", reviewed: true }],
  });
  const before = structuredClone({
    marks: session.state.marks,
    acks: session.state.acks,
    names: session.state.names,
  });
  await assert.rejects(
    applyReviewWrite(session, {
      scope: "head",
      expectedHead: c2,
      changes: [],
      files: [
        { path: "old.ts", reviewed: false },
        { path: "new.ts", reviewed: true },
      ],
    }),
    /cannot both uncheck/,
  );
  assert.deepEqual(
    { marks: session.state.marks, acks: session.state.acks, names: session.state.names },
    before,
  );
});

// A blocked check writes nothing; answers name what is blocked
// (pending-optimism spec §3.1–3.2).

/** A head file every changed line of which is covered while a reviewed line a push deleted still stands out. */
const blockedA = async (t: TestContext) => {
  const s = await scenario(t, [
    { "a.ts": "1\n2\n3\n", "b.ts": "1\n" },
    { "a.ts": "A\nB\nC\n", "b.ts": "2\n" },
  ]);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  await s.push({ "a.ts": "A\nC\n" });
  assert.ok(await headEntry(s, "a.ts"));
  return s;
};

void test("a batch with a blocked file's check and a line mark elsewhere acknowledges it, undoably", async (t) => {
  const s = await blockedA(t);
  const res = await batch(s, {
    files: [{ path: "a.ts", reviewed: true }],
    changes: [{ path: "b.ts", side: "RIGHT", start: 1, end: 1, on: true }],
  });
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as MarkBatchResponse;
  assert.notEqual(body.transactionId, "");
  assert.deepEqual(body.blocked, []);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.ok(s.records().marks.some((m) => m.path === "b.ts"));
});

void test("a bulk check reviews a blocked file and a reviewable one alike", async (t) => {
  const s = await blockedA(t);
  const res = await s.write("reviewed/bulk", {
    paths: ["a.ts", "b.ts"],
    commit: "head",
    reviewed: true,
    expectedHead: s.oids.at(-1),
  });
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as ReviewedBulkResult;
  assert.deepEqual(body.blocked, []);
  assert.equal((await headFile(s, "a.ts")).reviewed, true);
  assert.equal((await headFile(s, "b.ts")).reviewed, true);
  assert.equal(await headEntry(s, "a.ts"), undefined);
});

void test("blocked names a file renamed since, checked in the commit view under its old path", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  const c1 = s.oids[1]!;
  assert.equal((await s.check("a.ts", c1, true)).status, 200);
  await s.push({ "a.ts": null, "b.ts": "2\n" });
  assert.ok(await headEntry(s, "b.ts"));
  const res = await s.check("a.ts", c1, true);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as ReviewedResult;
  assert.deepEqual(body.blocked, ["b.ts"]);
});

void test("blocked never names a different file that reused a deleted file's path", async (t) => {
  const s = await scenario(t, [
    { "README.md": "base\n" },
    { "a.ts": "one\n" },
    { "a.ts": null },
    { "a.ts": "x\ny\n" },
  ]);
  const c1 = s.oids[1]!;
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  await s.push({ "a.ts": "x\nZ\n" });
  assert.ok(await headEntry(s, "a.ts"));
  const res = await s.check("a.ts", c1, true);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as ReviewedResult;
  assert.deepEqual(body.blocked, []);
});

// One signal per change; a check is enough (changed-since-noise spec §2–3).

void test("a rewritten reviewed line clears once its replacement is reviewed", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "0\n" },
    { "a.ts": "0\nA\nB\nC\n" },
    { "a.ts": "0\nA\nX\nC\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  assert.ok(await headEntry(s, "a.ts"));
  assert.equal((await s.lines("head", "a.ts", "RIGHT", 3, 3, true)).status, 200);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.equal((await headFile(s, "a.ts")).reviewed, true);
});

void test("a rewrite whose replacement is only partly reviewed keeps its entry", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "0\n" },
    { "a.ts": "0\nA\nB\nC\nD\n" },
    { "a.ts": "0\nA\nX\nY\nD\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  assert.equal((await s.lines("head", "a.ts", "RIGHT", 3, 3, true)).status, 200);
  assert.ok(await headEntry(s, "a.ts"));
});

void test("a pure deletion stands with head covered; a check in All changes acknowledges it, undoably", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "0\n" },
    { "a.ts": "0\nA\nB\nC\n" },
    { "a.ts": "0\nA\nC\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  assert.deepEqual((await headFile(s, "a.ts")).coverage?.covered, 2);
  assert.ok(await headEntry(s, "a.ts"));
  const res = await s.check("a.ts", "head", true);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as ReviewedResult;
  assert.notEqual(body.transactionId, "");
  assert.deepEqual(body.blocked, []);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.equal((await headFile(s, "a.ts")).reviewed, true);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const undo = (await (await s.write("review/undo", {})).json()) as UndoResult;
  assert.equal(undo.undone, true);
  assert.ok(await headEntry(s, "a.ts"));
});

void test("checking an acknowledged file again adds no record", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "0\n" },
    { "a.ts": "0\nA\nB\nC\n" },
    { "a.ts": "0\nA\nC\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  const once = s.records().marks.length;
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  assert.equal(s.records().marks.length, once);
});

void test("a reviewed deletion brought back outside base..head is acknowledged by a check", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "0\nK\nZ\n" },
    { "a.ts": "0\nZ\nQ\n" },
    { "a.ts": "0\nK\nZ\nQ\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  assert.ok(await headEntry(s, "a.ts"));
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.equal((await headFile(s, "a.ts")).reviewed, true);
});

void test("an uncheck after an acknowledging check forgets it all; checking again reviews; Undo twice acknowledges again", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "0\n" },
    { "a.ts": "0\nA\nB\nC\n" },
    { "a.ts": "0\nA\nC\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  const acknowledged = s.records().marks.length;
  assert.equal((await s.check("a.ts", "head", false)).status, 200);
  assert.deepEqual(s.records().marks, []);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  assert.equal((await headFile(s, "a.ts")).reviewed, true);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  for (let i = 0; i < 2; i++) {
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    const undo = (await (await s.write("review/undo", {})).json()) as UndoResult;
    assert.equal(undo.undone, true);
  }
  assert.equal(s.records().marks.length, acknowledged);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.equal((await headFile(s, "a.ts")).reviewed, true);
});

void test("a check of a file renamed and rewritten since review acknowledges the entry of its incarnation", async (t) => {
  // c1→c2 is a rename that drops a reviewed line; base..head reads it as a
  // removal of a.ts plus an add of b.ts, one incarnation.
  const s = await scenario(t, [
    { "a.ts": "p\nq\nr\ns\nt\nu\n" },
    { "a.ts": "A\nB\nC\nD\nE\nF\n" },
    { "a.ts": null, "b.ts": "A\nB\nC\nD\nE\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  const listed = (await s.session()).summary.changedSinceReview;
  assert.equal(listed.length, 1);
  const res = await s.check("b.ts", "head", true);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as ReviewedResult;
  assert.deepEqual(body.blocked, []);
  assert.deepEqual((await s.session()).summary.changedSinceReview, []);
  assert.equal((await headFile(s, "b.ts")).reviewed, true);
});

void test("a check of a split's removed row adds no coverage to its added row", async (t) => {
  // base..head reads a.ts removed and b.ts added, one incarnation; c2
  // drops the reviewed F and brings back K, which nobody reviewed in b.ts.
  const s = await scenario(t, [
    { "a.ts": "p\nq\nr\ns\nt\nu\nK\n" },
    { "a.ts": "A\nB\nC\nD\nE\nF\n" },
    { "a.ts": null, "b.ts": "A\nB\nC\nD\nE\nK\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  const before = (await headFile(s, "b.ts")).coverage;
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  assert.deepEqual((await headFile(s, "b.ts")).coverage, before);
});

void test("a check never acknowledges an entry of a different file that reuses a path", async (t) => {
  const s = await scenario(t, [
    { "README.md": "base\n" },
    { "a.ts": "one\ntwo\n" },
    { "a.ts": null, "b.ts": "x\n" },
    { "b.ts": "x\n", "a.ts": "other\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  const before = (await s.session()).summary.changedSinceReview;
  assert.equal(before.length, 1);
  assert.equal((await s.check("b.ts", "head", true)).status, 200);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  assert.deepEqual((await s.session()).summary.changedSinceReview, before);
  assert.equal(
    s.records().marks.filter((m) => m.oldRange !== null && m.newRange === null).length,
    0,
  );
});

void test("a line one of whose reviews cleared is not listed under the other", async (t) => {
  // c1's review pairs B with X and W; the newer one at c2 with X alone.
  const s = await scenario(t, [
    { "a.ts": "0\n" },
    { "a.ts": "0\nA\nB\nC\n" },
    { "a.ts": "0\nA\nB\nW\nC\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  assert.equal((await s.lines("head", "a.ts", "RIGHT", 3, 3, true)).status, 200);
  await s.push({ "a.ts": "0\nA\nX\nW\nC\n" });
  assert.ok(await headEntry(s, "a.ts"));
  assert.equal((await s.lines("head", "a.ts", "RIGHT", 3, 3, true)).status, 200);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.equal((await headFile(s, "a.ts")).reviewed, false);
});

void test("a line reviewed in two views and rewritten is listed once and clears with its replacement", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "0\n" },
    { "a.ts": "0\nA\nB\nC\n" },
    { "a.ts": "0\nA\nB\nC\nD\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  await s.push({ "a.ts": "0\nA\nX\nC\nD\n" });
  const entry = await headEntry(s, "a.ts");
  assert.ok(entry);
  assert.equal(entry.lines, 1);
  assert.equal((await s.lines("head", "a.ts", "RIGHT", 3, 3, true)).status, 200);
  assert.equal(await headEntry(s, "a.ts"), undefined);
});

void test("a write publishes once: revision rises by one, committed === at, undoTop names transaction", async (t) => {
  const root = initRepo(t, "purr-write-publish-");
  const oids = [
    commitTree(root, { "a.ts": "1\n2\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n3\n" }, "c1"),
  ];
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-publish-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, oids, state);
  const revBefore = session.ledger.revision;
  const result = await applyReviewWrite(session, {
    scope: "head",
    expectedHead: oids[1],
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(session.ledger.revision, revBefore + 1);
  assert.equal(result.committed, session.ledger.revision);
  assert.equal(result.response.committed, session.ledger.revision);
  assert.equal(result.response.at, session.ledger.revision);
  assert.ok(result.response.undoTop);
  assert.equal(result.response.undoTop?.id, result.response.transactionId);
});

void test("another publish lands between the write's publish and answer read: at === committed + 1", async (t) => {
  const root = initRepo(t, "purr-write-interleave-");
  const oids = [
    commitTree(root, { "a.ts": "1\n2\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n3\n" }, "c1"),
  ];
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-interleave-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, oids, state);
  const originalRead = session.ledger.read.bind(session.ledger);
  let monkeypatched = false;
  session.ledger.read = async <T>(fn: (s: any) => Promise<T>) => {
    if (!monkeypatched) {
      monkeypatched = true;
      await session.ledger.publish({ install: () => {} });
    }
    return originalRead(fn);
  };
  const result = await applyReviewWrite(session, {
    scope: "head",
    expectedHead: oids[1],
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(result.response.at, result.committed + 1);
});

void test("a write whose persist fails leaves revision, marks, and undoTop unchanged", async (t) => {
  const root = initRepo(t, "purr-write-persist-fail-");
  const oids = [
    commitTree(root, { "a.ts": "1\n2\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n3\n" }, "c1"),
  ];
  const stateDir = tmpDir(t, "purr-write-persist-fail-state-");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    try {
      chmodSync(stateDir, 0o700);
    } catch {}
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, oids, state);
  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: oids[1],
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  const revBefore = session.ledger.revision;
  const marksBefore = [...session.state.marks];
  const topBefore = undoTop(reviewKey(session));

  try {
    chmodSync(stateDir, 0o500);
    await assert.rejects(
      applyReviewWrite(session, {
        scope: "head",
        expectedHead: oids[1],
        changes: [],
        files: [{ path: "a.ts", reviewed: false }],
      }),
    );
  } finally {
    chmodSync(stateDir, 0o700);
  }
  assert.equal(session.ledger.revision, revBefore);
  assert.deepEqual(session.state.marks, marksBefore);
  assert.deepEqual(undoTop(reviewKey(session)), topBefore);
});

void test("a write that changes nothing publishes nothing and carries no before", async (t) => {
  const root = initRepo(t, "purr-write-noop-");
  const oids = [
    commitTree(root, { "a.ts": "1\n2\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n3\n" }, "c1"),
  ];
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-noop-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, oids, state);
  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: oids[1],
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  const revBefore = session.ledger.revision;
  const result = await applyReviewWrite(session, {
    scope: "head",
    expectedHead: oids[1],
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(session.ledger.revision, revBefore);
  assert.equal(result.response.before, undefined);
});

void test("#252: two sessions on one state validates against current session head", async (t) => {
  const root = initRepo(t, "purr-write-stale-head-");
  const base = commitTree(root, { "a.ts": "1\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\n2\n" }, "c1");
  const c2 = commitTree(root, { "a.ts": "1\n2\n3\n" }, "c2");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-stale-head-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const old = sessionFor(root, [base, c1], state);
  const current = sessionFor(root, [base, c1, c2], state);
  await assert.rejects(
    applyReviewWrite(old, {
      scope: "head",
      expectedHead: old.head,
      changes: [],
      files: [{ path: "a.ts", reviewed: true }],
    }),
    (err: unknown) => err instanceof BadRequest,
  );
  const result = await applyReviewWrite(old, {
    scope: "head",
    expectedHead: current.head,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(result.response.files[0]?.reviewed, true);
});

void test("before reports earlier coverage of file checked with partial line marks", async (t) => {
  const root = initRepo(t, "purr-write-before-");
  const base = commitTree(root, { "a.ts": "0\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "0\n1\n2\n3\n4\n" }, "c1");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-before-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, [base, c1], state);
  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: c1,
    changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 3, on: true }],
  });
  const result = await applyReviewWrite(session, {
    scope: "head",
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.ok(result.response.before);
  const beforeHead = result.response.before.find((v) => v.path === "a.ts" && v.scope === "head");
  assert.ok(beforeHead);
  assert.equal(beforeHead.coverage?.covered, 2);
  assert.equal(beforeHead.reviewed, false);
});

void test("Undo publishes once, answers views containing restored file, and the next undoTop", async (t) => {
  const root = initRepo(t, "purr-undo-views-");
  const base = commitTree(root, { "a.ts": "1\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\n2\n" }, "c1");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-undo-views-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, [base, c1], state);
  const w1 = await applyReviewWrite(session, {
    scope: "head",
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: false }],
  });
  const revBefore = session.ledger.revision;
  const undoResult = await undoReviewWrite(session, undefined, "shown");
  assert.equal(undoResult.undone, true);
  assert.equal(session.ledger.revision, revBefore + 1);
  assert.equal(undoResult.committed, session.ledger.revision);
  assert.equal(undoResult.at, session.ledger.revision);
  assert.ok(undoResult.views.some((v) => v.path === "a.ts" && v.scope === "head" && v.reviewed));
  assert.ok(undoResult.undoTop);
  assert.equal(undoResult.undoTop.id, w1.response.transactionId);
});

void test("Carry-over: a plan that changes nothing still publishes (the log rotates): revision rises", async (t) => {
  const root = initRepo(t, "purr-carry-log-");
  const oids = [
    commitTree(root, { "a.ts": "1\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n" }, "c1"),
  ];
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-carry-log-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, oids, state);
  const revBefore = session.ledger.revision;
  const plan: CarryOverPlan = {
    base: session.base,
    head: session.head,
    oldTips: [oids[0]!],
    mode: "content",
    matched: 0,
    unmatched: 0,
    revisions: [],
    sources: [],
    names: [],
  };
  const result = await applyCarryOver(session, plan);
  assert.equal(result.applied, true);
  assert.equal(result.changed, false);
  assert.equal(session.ledger.revision, revBefore + 1);
  assert.equal(session.state.carryOvers?.length, 1);
});

void test("refresh during initial write preparation must refuse the old head", async (t) => {
  resetUndo();
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-adversarial-state-");
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previous;
  });
  const root = initRepo(t, "purr-adversarial-write-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const c2 = commitFile(root, "a.ts", "1\n2\n3\n", "c2");
  const state = { collapsed: [], notes: [], marks: [], acks: [] };
  const old = sessionFor(root, [base.oid, c1.oid], state);
  const next = {
    ...old,
    head: c2.oid,
    pr: { ...old.pr, commits: [...old.pr.commits, { oid: c2.oid, messageHeadline: "c2" }] },
  };
  const writing = applyReviewWrite(old, {
    scope: "head",
    expectedHead: c1.oid,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  }).catch((e) => e);
  await Promise.resolve();
  await old.ledger.publish({ install: () => old.ledger.replace(next) });
  const outcome = await writing;
  assert.equal(state.marks.length, 0, "must not persist a draft validated against a retired head");
  assert.ok(outcome instanceof Error, "write must reject as stale");
});

void test("Undo summary must be read at its advertised at revision", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-undo-summary-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
  });
  const beforeRes = await fetch(`${srv.pr}/session`);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const before = (await beforeRes.json()) as { head: string };
  const writeRes = await postJson(`${srv.pr}/reviewed`, {
    path: "a.ts",
    reviewed: true,
    expectedHead: before.head,
  });
  // oxlint-disable-next-line no-unsafe-type-assertion
  const write = (await writeRes.json()) as { transactionId: string };
  const session = sessionsOf(srv.server)!.peek(srv.ref)!;
  const ledger = session.ledger;
  const read = ledger.read.bind(ledger);
  const fields = {
    marks: session.state.marks,
    acks: session.state.acks,
    names: session.state.names,
  };
  ledger.read = async (fn) => {
    ledger.read = read;
    const answer = await read(fn);
    await ledger.publish({ fields });
    return answer;
  };
  const response = await postJson(`${srv.pr}/review/undo`, {
    transactionId: write.transactionId,
  });
  // oxlint-disable-next-line no-unsafe-type-assertion
  const body = (await response.json()) as { summary: { reviewed: number } };
  assert.equal(
    body.summary.reviewed,
    0,
    "summary at Undo's revision must show the file unreviewed",
  );
});

void test("writes must carry a projection identity for their rows and marks", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const sess = await s.session();
  const resMarks = await postJson(`${s.pr}/marks/batch`, {
    scope: "head",
    expectedBase: sess.base,
    expectedHead: sess.head,
    changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.equal(resMarks.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const marksBody = (await resMarks.json()) as { identities?: Record<string, string> };
  assert.ok(marksBody.identities);
  assert.equal(typeof marksBody.identities.head, "string");
  assert.equal(marksBody.identities.head, sess.identities.head);

  const resReviewed = await postJson(`${s.pr}/reviewed`, {
    path: "a.ts",
    reviewed: true,
    expectedHead: sess.head,
  });
  assert.equal(resReviewed.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const reviewedBody = (await resReviewed.json()) as { identities?: Record<string, string> };
  assert.ok(reviewedBody.identities);
  assert.equal(typeof reviewedBody.identities.head, "string");
  assert.equal(reviewedBody.identities.head, sess.identities.head);
});

void test("write answer geometry must match identities when history settles after commit", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-round2-write-geometry-state-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = tmpDir(t, "purr-round2-write-geometry-");
  const { p2 } = buildShapes(root);
  const shallowFile = join(root, ".git", "shallow");
  writeFileSync(shallowFile, `${p2.change1}\n`);
  const session = sessionFor(root, [p2.base, ...p2.commits], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  await warmMergeCommits(session);
  const scope = { kind: "since" as const, oid: p2.change1 };
  const initial = await ensureScope(session, scope);
  assert.equal(initial.baseline, "approximate");
  const ledger = session.ledger;
  const read = ledger.read.bind(ledger);
  ledger.read = async (fn) => {
    ledger.read = read;
    rmSync(shallowFile);
    await reconcileScopes(
      session,
      async () => true,
      () => {},
    );
    return read(fn);
  };
  const revBefore = session.ledger.revision;
  const writing = applyReviewWrite(session, {
    scope: `since:${p2.change1}`,
    expectedBase: initial.left,
    expectedHead: p2.change3,
    changes: [],
    files: [{ path: "b.txt", reviewed: true }],
  });
  await assert.rejects(
    writing,
    (err: unknown) => err instanceof CommittedError && err.committed === revBefore + 1,
  );
  assert.equal(session.state.marks.length, 1, "mark was persisted");
});

void test("a head write never labels a moved commit view's earlier rows with its new identity", async (t) => {
  resetUndo();
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-round3-head-write-state-");
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previous;
  });
  const root = tmpDir(t, "purr-round3-head-write-");
  const { p2 } = buildShapes(root);
  const shallow = join(root, ".git", "shallow");
  writeFileSync(shallow, `${p2.change1}\n`);
  const session = sessionFor(root, [p2.base, ...p2.commits], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  await warmMergeCommits(session);
  const ledger = session.ledger;
  const read = ledger.read.bind(ledger);
  ledger.read = async (fn) => {
    ledger.read = read;
    rmSync(shallow);
    await reconcileScopes(
      session,
      async () => true,
      () => {},
    );
    return read(fn);
  };
  const revBefore = ledger.revision;
  const writing = applyReviewWrite(session, {
    scope: "head",
    expectedHead: p2.change3,
    changes: [],
    files: [{ path: "b.txt", reviewed: true }],
  });
  await assert.rejects(
    writing,
    (err: unknown) => err instanceof CommittedError && err.committed === revBefore + 1,
  );
  assert.equal(session.state.marks.length, 1, "mark was persisted");
});
