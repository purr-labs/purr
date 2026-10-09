import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { initRepo, sessionFor } from "./helpers/prServer.ts";
import { commitTree } from "./helpers/reviewScenario.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { applyReviewWrite } from "../src/reviewWrites.ts";
import { scopeCoverage } from "../src/coverage.ts";
import { ensureScope, resolvedScope } from "../src/scopeResolver.ts";
import { warmMergeCommits } from "../src/review.ts";
import {
  claimedPaths,
  recordIdentity,
  recordRelates,
  relationTarget,
  sessionIncarnations,
} from "../src/incarnations.ts";
import { projectMarks } from "../src/marks.ts";
import type { ReviewState } from "../src/state.ts";
import type { DiffFile } from "@purr/api-types";

delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;
delete process.env.GIT_INDEX_FILE;

const git = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

const emptyState = (): ReviewState => ({ collapsed: [], notes: [], marks: [], acks: [] });

const tenLines = (overrides: Record<number, string> = {}): string =>
  Array.from({ length: 10 }, (_, i) => overrides[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

void test("§6 test 1: replayed since view", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rel-state-1-");
  const root = initRepo(t, "purr-rel-1-");
  const base = commitTree(root, { "f.txt": "f\n", "g.txt": "g\n" }, "base");
  const c1 = commitTree(root, { "g.txt": "g edited\n" }, "c1 edits g");

  git(root, "checkout", "-q", "--detach", base);
  const main = commitTree(root, { "h.txt": "h\n" }, "main adds h");

  git(root, "checkout", "-q", "--detach", c1);
  git(root, "merge", "-q", "--no-edit", main);
  const merge = git(root, "rev-parse", "HEAD");

  const c2 = commitTree(root, { "f.txt": null }, "c2 deletes f");

  const s = sessionFor(root, [main, c1, merge, c2], emptyState());
  await warmMergeCommits(s);

  await applyReviewWrite(s, {
    scope: "head",
    expectedBase: main,
    expectedHead: c2,
    changes: [],
    files: [{ path: "f.txt", reviewed: true }],
    mode: "shown",
  });

  await ensureScope(s, { kind: "since", oid: c1 });
  const resolved = await resolvedScope(s, "since:" + c1);
  assert.equal(resolved.baseline, "replayed");
  const cov = await scopeCoverage(s, "since:" + c1, "shown");
  assert.equal(cov.get("f.txt")?.reviewed, true);
});

void test("§6 test 2: record written before a merge of main renaming a->b", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rel-state-2-");
  const root = initRepo(t, "purr-rel-2-");
  const O = commitTree(root, { a: "1\n2\n3\n" }, "O");
  const P = commitTree(root, { a: "1\n2\n3\n4\n" }, "P");

  const state = emptyState();
  const s1 = sessionFor(root, [O, P], state);
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: O,
    expectedHead: P,
    changes: [],
    files: [{ path: "a", reviewed: true }],
    mode: "shown",
  });
  assert.equal((await scopeCoverage(s1, "head", "shown")).get("a")?.reviewed, true);

  git(root, "checkout", "-q", "--detach", O);
  const N = commitTree(root, { a: null, b: "1\n2\n3\n" }, "N renames a->b");

  git(root, "checkout", "-q", "--detach", P);
  git(root, "merge", "-q", "--no-edit", N);
  const M = git(root, "rev-parse", "HEAD");

  const s2 = sessionFor(root, [N, P, M], state);
  await warmMergeCommits(s2);
  const cov2 = (await scopeCoverage(s2, "head", "shown")).get("b");
  assert.equal(cov2?.covered, cov2?.total);
  // Renamed since review (spec 2026-10-01 §3, §5): reads unreviewed until the rename is reviewed
  assert.equal(cov2?.reviewed, false);
  assert.equal(cov2?.outstanding, 1);
});

void test("§6 test 4: rebase keeps unchanged lines", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rel-state-4-");
  const root = initRepo(t, "purr-rel-4-");

  const base = commitTree(root, { "g.txt": tenLines() }, "base");
  const c1 = commitTree(root, { "g.txt": tenLines({ 2: "edit 2", 8: "edit 8" }) }, "c1");

  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "g.txt", reviewed: true }],
    mode: "shown",
  });
  assert.equal((await scopeCoverage(s1, "head", "shown")).get("g.txt")?.reviewed, true);

  git(root, "checkout", "-q", "--detach", base);
  const mainPrime = commitTree(root, { "g.txt": tenLines({ 5: "main edit 5" }) }, "main'");
  const c1Prime = commitTree(
    root,
    { "g.txt": tenLines({ 2: "edit 2", 5: "main edit 5", 8: "edit 8" }) },
    "c1'",
  );

  const s2 = sessionFor(root, [mainPrime, c1Prime], state);
  const cov2 = (await scopeCoverage(s2, "head", "shown")).get("g.txt");
  assert.equal(cov2?.covered, 4);
  assert.equal(cov2?.total, 4);
  assert.equal(cov2?.reviewed, true);
});

void test("§6 test 6: twins", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rel-state-6-");
  const root = initRepo(t, "purr-rel-6-");
  const base = commitTree(root, { "base.txt": "base\n" }, "base");
  const c1 = commitTree(root, { "a.txt": "identical\n", "b.txt": "identical\n" }, "c1");

  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [
      { path: "a.txt", reviewed: true },
      { path: "b.txt", reviewed: true },
    ],
    mode: "shown",
  });
  assert.equal((await scopeCoverage(s1, "head", "shown")).get("a.txt")?.reviewed, true);
  assert.equal((await scopeCoverage(s1, "head", "shown")).get("b.txt")?.reviewed, true);

  // Force-push / rewrite: new base drops c1
  git(root, "checkout", "-q", "--detach", base);
  const base2 = commitTree(root, { "other.txt": "diff\n" }, "base2");
  const c1Prime = commitTree(root, { "a.txt": "identical\n", "b.txt": "identical\n" }, "c1'");

  const s2 = sessionFor(root, [base2, c1Prime], state);
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("a.txt")?.reviewed, true);
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("b.txt")?.reviewed, true);

  // Uncheck a.txt in head
  await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base2,
    expectedHead: c1Prime,
    changes: [],
    files: [{ path: "a.txt", reviewed: false }],
    mode: "shown",
  });

  const covAfter = await scopeCoverage(s2, "head", "shown");
  assert.equal(covAfter.get("a.txt")?.reviewed, false);
  assert.equal(covAfter.get("b.txt")?.reviewed, true);
});

void test("§6 test 7: different path, same blob", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rel-state-7-");
  const root = initRepo(t, "purr-rel-7-");
  const base = commitTree(root, { "base.txt": "base\n" }, "base");
  const c1 = commitTree(root, { "a.txt": "hello world\n" }, "c1");

  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.txt", reviewed: true }],
    mode: "shown",
  });
  assert.equal((await scopeCoverage(s1, "head", "shown")).get("a.txt")?.reviewed, true);

  // New history has c.txt with a.txt's blob, and no a.txt
  git(root, "checkout", "-q", "--detach", base);
  const base2 = commitTree(root, { "other.txt": "diff\n" }, "base2");
  const c1Prime = commitTree(root, { "c.txt": "hello world\n" }, "c1'");

  const s2 = sessionFor(root, [base2, c1Prime], state);
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("c.txt")?.reviewed, false);
});

void test("§6 test 8: rename fan-out with both file orders", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rel-state-8-");
  const root = initRepo(t, "purr-rel-8-");
  const base = commitTree(root, { "a.txt": "line 1\nline 2\n" }, "base");
  const c1 = commitTree(root, { "a.txt": "line 1\nline 2 edited\n" }, "c1");

  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.txt", reviewed: true }],
    mode: "shown",
  });
  assert.equal((await scopeCoverage(s1, "head", "shown")).get("a.txt")?.reviewed, true);

  // Build the fan-out view by a commit that renames a->b and adds a new a
  git(root, "checkout", "-q", "--detach", base);
  const base2 = commitTree(root, { "base2.txt": "base2\n", "a.txt": "line 1\nline 2\n" }, "base2");
  git(root, "mv", "a.txt", "b.txt");
  const c2 = commitTree(root, { "a.txt": "line 1\nline 2 new\n" }, "c2: rename a->b and add new a");

  const s2 = sessionFor(root, [base2, c2], state);
  // View c2 shows a->b (renamed) and a (added)
  // b.txt must NOT be reviewed (record on a.txt relates to new a.txt only, not to b.txt)
  const cov = await scopeCoverage(s2, c2, "shown");
  assert.equal(cov.get("b.txt")?.reviewed, false);

  const fileA: DiffFile = {
    path: "a.txt",
    oldPath: null,
    oldBlob: null,
    newBlob: null,
    status: "added",
    binary: false,
    additions: 2,
    deletions: 0,
    displayPath: "a.txt",
    hunks: [
      {
        header: "@@ -0,0 +1,2 @@",
        oldStart: 0,
        newStart: 1,
        lines: [
          { type: "add", oldNumber: null, newNumber: 1, text: "+line 1" },
          { type: "add", oldNumber: null, newNumber: 2, text: "+line 2 new" },
        ],
      },
    ],
  };
  const fileB: DiffFile = {
    path: "b.txt",
    oldPath: "a.txt",
    oldBlob: null,
    newBlob: null,
    status: "renamed",
    binary: false,
    additions: 1,
    deletions: 1,
    displayPath: "b.txt",
    hunks: [
      {
        header: "@@ -1,2 +1,2 @@",
        oldStart: 1,
        newStart: 1,
        lines: [
          { type: "del", oldNumber: 2, newNumber: null, text: "-line 2" },
          { type: "add", oldNumber: null, newNumber: 2, text: "+line 2 edited" },
        ],
      },
    ],
  };

  const aBlob = git(root, "rev-parse", `${c2}:a.txt`);
  const bBlob = git(root, "rev-parse", `${c2}:b.txt`);
  const baseBlob = git(root, "rev-parse", `${base2}:a.txt`);
  const inc = await sessionIncarnations(s2);
  const revs = { base: base2, head: c2 };

  // Order 1: [fileA, fileB]
  const targetA1 = relationTarget(inc, fileA, revs, claimedPaths([fileA, fileB]));
  const targetB1 = relationTarget(inc, fileB, revs, claimedPaths([fileA, fileB]));
  const recordA = state.marks.find((m) => m.path === "a.txt")!;
  assert.equal(recordRelates(inc, recordA, targetA1), true, "relates to new a in order [A, B]");
  assert.equal(
    recordRelates(inc, recordA, targetB1),
    false,
    "does not relate to b in order [A, B]",
  );

  const covAB = await projectMarks(s2, undefined, "shown", {
    diffFiles: [
      { ...fileA, blob: aBlob, oldBlob: "absent" },
      { ...fileB, blob: bBlob, oldBlob: baseBlob },
    ],
  });
  assert.equal(covAB.get("b.txt")?.newLines.size, 0);

  // Order 2: [fileB, fileA]
  const targetA2 = relationTarget(inc, fileA, revs, claimedPaths([fileB, fileA]));
  const targetB2 = relationTarget(inc, fileB, revs, claimedPaths([fileB, fileA]));
  assert.equal(recordRelates(inc, recordA, targetA2), true, "relates to new a in order [B, A]");
  assert.equal(
    recordRelates(inc, recordA, targetB2),
    false,
    "does not relate to b in order [B, A]",
  );

  const covBA = await projectMarks(s2, undefined, "shown", {
    diffFiles: [
      { ...fileB, blob: bBlob, oldBlob: baseBlob },
      { ...fileA, blob: aBlob, oldBlob: "absent" },
    ],
  });
  assert.equal(covBA.get("b.txt")?.newLines.size, 0);
});

void test("§6 test 9: normalization does not absorb a different path's record", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rel-state-9-");
  const root = initRepo(t, "purr-rel-9-");
  const base = commitTree(root, { "base.txt": "base\n" }, "base");
  const C = commitTree(root, { a: "line 1\nline 2\n" }, "C adds a");
  const D = commitTree(root, { "other.txt": "other\n" }, "D");

  const state = emptyState();
  const s1 = sessionFor(root, [base, C, D], state);
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: D,
    changes: [],
    files: [{ path: "a", reviewed: true }],
    mode: "shown",
  });
  assert.equal(state.marks.length, 1);
  assert.equal(state.marks[0]?.path, "a");

  // Force-push keeps C, drops D, renames a->b in new commit E
  git(root, "checkout", "-q", "--detach", C);
  const E = commitTree(root, { a: null, b: "line 1\nline 2\n" }, "E renames a->b");

  const s2 = sessionFor(root, [base, C, E], state);
  await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: E,
    changes: [{ path: "b", side: "RIGHT", start: 1, end: 1, on: true }],
    mode: "shown",
  });

  const markA = state.marks.find((m) => m.path === "a");
  assert.ok(markA, "record on a must not be absorbed");
  assert.deepEqual(markA.newRange, [1, 2]);
  const markB = state.marks.find((m) => m.path === "b");
  assert.ok(markB, "record on b was created");
  assert.deepEqual(markB.newRange, [1, 1]);
});

void test("§6 test 10: deletion record from synthetic since view relates to deletion in head", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rel-state-10-");
  const root = initRepo(t, "purr-rel-10-");
  const base = commitTree(root, { "f.txt": "f\n", "g.txt": "g\n" }, "base");
  const c1 = commitTree(root, { "g.txt": "g edited\n" }, "c1 edits g");

  git(root, "checkout", "-q", "--detach", base);
  const main = commitTree(root, { "h.txt": "h\n" }, "main adds h");

  git(root, "checkout", "-q", "--detach", c1);
  git(root, "merge", "-q", "--no-edit", main);
  const merge = git(root, "rev-parse", "HEAD");

  const c2 = commitTree(root, { "f.txt": null }, "c2 deletes f");

  const s = sessionFor(root, [main, c1, merge, c2], emptyState());
  await warmMergeCommits(s);
  await ensureScope(s, { kind: "since", oid: c1 });

  // Check deletion of f.txt in synthetic since:c1 view
  await applyReviewWrite(s, {
    scope: "since:" + c1,
    expectedHead: c2,
    changes: [],
    files: [{ path: "f.txt", reviewed: true }],
    mode: "shown",
  });

  // Deletion record relates to the same path's deletion in head (All changes)
  const headCov = await scopeCoverage(s, "head", "shown");
  assert.equal(headCov.get("f.txt")?.reviewed, true);
});

void test("§6 test 19: dropped deletion stays path mode; restoring D's oid makes it identified again", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rel-state-19-");
  const root = initRepo(t, "purr-rel-19-");
  const B = commitTree(root, { a: "U\n" }, "B");
  const D = commitTree(root, { a: null }, "D deletes a");

  const state = emptyState();
  const s1 = sessionFor(root, [B, D], state);
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: B,
    expectedHead: D,
    changes: [],
    files: [{ path: "a", reviewed: true }],
    mode: "shown",
  });
  assert.equal(state.marks.length, 1);
  const record = state.marks[0]!;
  assert.equal(record.path, "a");
  assert.equal(record.identityAt, B);
  assert.equal(record.markedAt, D);

  const inc1 = await sessionIncarnations(s1);
  assert.equal(recordIdentity(inc1, record), "base:a");

  // Force-push to B -> R(rename a->b) -> A(add a=U) -> E(delete a)
  git(root, "checkout", "-q", "--detach", B);
  const R = commitTree(root, { a: null, b: "U\n" }, "R renames a->b");
  const A = commitTree(root, { a: "U\n" }, "A adds a=U");
  const E = commitTree(root, { a: null }, "E deletes a");

  const s2 = sessionFor(root, [B, R, A, E], state);
  const inc2 = await sessionIncarnations(s2);
  // D was dropped, so markedAt (D) does not survive: recordIdentity must be null (path mode)
  assert.equal(recordIdentity(inc2, record), null);
  // In path mode, E's deletion of a is reviewed
  assert.equal((await scopeCoverage(s2, E, "shown")).get("a")?.reviewed, true);

  // Restore D's original oid by a second force-push
  const s3 = sessionFor(root, [B, D], state);
  const inc3 = await sessionIncarnations(s3);
  // Restoring D makes it identified again
  assert.equal(recordIdentity(inc3, record), "base:a");
});

void test("§6 test 22: partial uncheck leaves untouched fragment's identityAt and markedAt unchanged", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rel-state-22-");
  const root = initRepo(t, "purr-rel-22-");
  const base = commitTree(root, { "f.txt": "1\n2\n3\n4\n5\n" }, "base");
  const c1 = commitTree(root, { "f.txt": null }, "c1 deletes f.txt");

  const state = emptyState();
  const s = sessionFor(root, [base, c1], state);
  await applyReviewWrite(s, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "f.txt", reviewed: true }],
    mode: "shown",
  });
  assert.equal(state.marks.length, 1);
  const originalMark = state.marks[0]!;
  assert.equal(originalMark.identityAt, base);
  assert.equal(originalMark.markedAt, c1);
  assert.deepEqual(originalMark.oldRange, [1, 5]);

  // Partial uncheck: uncheck lines 1..2 on LEFT
  await applyReviewWrite(s, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [{ path: "f.txt", side: "LEFT", start: 1, end: 2, on: false }],
    mode: "shown",
  });

  assert.equal(state.marks.length, 1);
  const fragment = state.marks[0]!;
  assert.deepEqual(fragment.oldRange, [3, 5]);
  assert.equal(fragment.identityAt, base);
  assert.equal(fragment.markedAt, c1);
});

void test("§6 test 24: path-mode record in two commit views reports both on uncheck", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rel-state-24-");
  const root = initRepo(t, "purr-rel-24-");
  const base = commitTree(root, { "base.txt": "base\n" }, "base");
  const c1 = commitTree(root, { "a.txt": "line 1\n" }, "c1 adds a.txt");
  const c2 = commitTree(root, { "a.txt": null }, "c2 deletes a.txt");
  const c3 = commitTree(root, { "a.txt": "line 1\n" }, "c3 re-adds a.txt");

  const state = emptyState();
  // A path-mode record on a.txt covering line 1
  state.marks.push({
    id: "m-path",
    path: "a.txt",
    oldBlob: "absent",
    newBlob: git(root, "rev-parse", `${c1}:a.txt`),
    oldRange: null,
    newRange: [1, 1],
    markedAt: "0".repeat(40), // dropped revision -> path mode
    context: "all",
  });

  const s = sessionFor(root, [base, c1, c2, c3], state);
  assert.equal((await scopeCoverage(s, c1, "shown")).get("a.txt")?.reviewed, true);
  assert.equal((await scopeCoverage(s, c3, "shown")).get("a.txt")?.reviewed, true);

  const res = await applyReviewWrite(s, {
    scope: c1,
    expectedBase: base,
    expectedHead: c1,
    changes: [{ path: "a.txt", side: "RIGHT", start: 1, end: 1, on: false }],
    mode: "shown",
  });

  assert.ok(
    res.response.views.some((v) => v.scope === c1 && v.path === "a.txt"),
    "reports c1 view",
  );
  assert.ok(
    res.response.views.some((v) => v.scope === c3 && v.path === "a.txt"),
    "reports c3 view",
  );
});
