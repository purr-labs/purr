import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initRepo, sessionFor } from "./helpers/prServer.ts";
import { commitTree } from "./helpers/reviewScenario.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  applyReviewWrite as applyReviewWriteRaw,
  undoReviewWrite,
  type ReviewWrite,
} from "../src/reviewWrites.ts";
import type { WhitespaceMode } from "@purr/api-types";
import type { Session } from "../src/review.ts";
import { resetForTests as resetUndo } from "../src/reviewUndo.ts";
import { scopeCoverage } from "../src/coverage.ts";
import { changedSinceReview } from "../src/changedSinceReview.ts";
import { summary } from "../src/review.ts";
import { ABSENT_BLOB, type ReviewState } from "../src/state.ts";
import * as store from "../src/state.ts";

const applyReviewWrite = (
  session: Session,
  write: Omit<ReviewWrite, "mode"> & { mode?: WhitespaceMode },
) => applyReviewWriteRaw(session, { mode: write.mode ?? "shown", ...write });

delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;
delete process.env.GIT_INDEX_FILE;

const git = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

const blobAt = (root: string, oid: string, path: string): string =>
  git(root, "rev-parse", `${oid}:${path}`);

const emptyState = (): ReviewState => ({
  collapsed: [],
  notes: [],
  marks: [],
  acks: [],
  names: [],
});

void test("§5 test 1: run.sh with changed lines checked in All changes, push makes it executable", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-mode-1-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-mode-1-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "run.sh": "echo 1\necho 2\n" }, "add run.sh");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  // Checked in All changes
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "run.sh", reviewed: true }],
  });
  assert.equal((await scopeCoverage(s1, "head", "shown")).get("run.sh")?.reviewed, true);

  // A push makes it executable (mode only)
  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "run.sh": { chmod: "+x" } }, "chmod +x run.sh");
  const s2 = sessionFor(root, [base, c1, c2], state);

  // It reads unreviewed, a seen item with modeFrom = 100644, renamedFrom = null, outstanding 1
  const cov = await scopeCoverage(s2, "head", "shown");
  assert.equal(cov.get("run.sh")?.reviewed, false);

  const signal1 = await changedSinceReview(s2);
  assert.equal(signal1.entries.length, 1);
  assert.equal(signal1.entries[0]!.headPath, "run.sh");
  assert.equal(signal1.entries[0]!.modeFrom, "100644");
  assert.equal(signal1.entries[0]!.renamedFrom, null);
  assert.equal(signal1.entries[0]!.headMode, "100755");
  assert.equal(signal1.entries[0]!.lines, 0);
  assert.equal(signal1.outstanding.get("run.sh"), 1);

  // Mark reviewed clears it
  const res1 = await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    names: [{ path: "run.sh" }],
  });
  assert.notEqual(res1.response.transactionId, "");
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("run.sh")?.reviewed, true);
  assert.equal((await changedSinceReview(s2)).entries.length, 0);

  // Undo brings it back
  const undoRes = await undoReviewWrite(s2, res1.response.transactionId, "shown");
  assert.equal(undoRes.undone, true);
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("run.sh")?.reviewed, false);
  const signal2 = await changedSinceReview(s2);
  assert.equal(signal2.entries.length, 1);
  assert.equal(signal2.entries[0]!.headPath, "run.sh");
  assert.equal(signal2.entries[0]!.modeFrom, "100644");
  assert.equal(signal2.entries[0]!.renamedFrom, null);
});

void test("§5 test 2: Reviewed in c1 commit view at 100644, c2 chmods, checking in All changes clears it", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-mode-2-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-mode-2-");
  const base = commitTree(root, { "run.sh": "echo 1\necho 2\n" }, "base");
  const c1 = commitTree(root, { "run.sh": "echo 1\necho edited\n" }, "edit run.sh");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  // Reviewed in c1's commit view
  await applyReviewWrite(s1, {
    scope: c1,
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "run.sh", reviewed: true }],
  });

  // c2 chmods
  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "run.sh": { chmod: "+x" } }, "chmod +x run.sh");
  const s2 = sessionFor(root, [base, c1, c2], state);

  // Seen item; file checkbox in All changes is enabled
  const signal = await changedSinceReview(s2);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]!.headPath, "run.sh");
  assert.equal(signal.entries[0]!.modeFrom, "100644");
  assert.equal(signal.entries[0]!.renamedFrom, null);

  const cov = (await scopeCoverage(s2, "head", "shown")).get("run.sh");
  assert.ok(cov);

  // Checking the file in All changes clears it
  await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    files: [{ path: "run.sh", reviewed: true }],
  });
  assert.equal((await changedSinceReview(s2)).entries.length, 0);
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("run.sh")?.reviewed, true);
});

void test("§5 test 3: Mode flipped and flipped back after review: no item", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-mode-3-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "run.sh": "echo 1\n" }, "add run.sh");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  // Reviewed at 644
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "run.sh", reviewed: true }],
  });

  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "run.sh": { chmod: "+x" } }, "chmod +x");
  const c3 = commitTree(root, { "run.sh": { chmod: "-x" } }, "chmod -x");
  const s3 = sessionFor(root, [base, c1, c2, c3], state);

  assert.equal((await changedSinceReview(s3)).entries.length, 0);
  assert.equal((await scopeCoverage(s3, "head", "shown")).get("run.sh")?.reviewed, true);
});

void test("§5 test 4: Renamed and re-moded since the review: one item with both parts, outstanding 1", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-mode-4-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.sh": "echo 1\necho 2\n" }, "add a.sh");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.sh", reviewed: true }],
  });

  // Renamed to b.sh and chmod +x
  git(root, "checkout", "-q", "--detach", c1);
  git(root, "mv", "a.sh", "b.sh");
  chmodSync(join(root, "b.sh"), 0o755);
  git(root, "add", "b.sh");
  git(root, "commit", "-qm", "rename to b.sh and chmod +x");
  const c2 = git(root, "rev-parse", "HEAD");
  const s2 = sessionFor(root, [base, c1, c2], state);

  const signal = await changedSinceReview(s2);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]!.headPath, "b.sh");
  assert.equal(signal.entries[0]!.renamedFrom, "a.sh");
  assert.equal(signal.entries[0]!.modeFrom, "100644");
  assert.equal(signal.entries[0]!.headMode, "100755");
  assert.equal(signal.outstanding.get("b.sh"), 1);

  const summ = await summary(s2, "shown");
  assert.ok(summ.size.reviewed < summ.size.total, "progress stays below 100%");
});

void test("§5 test 5: Reviewed under the new name at the old mode, then re-moded", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-mode-5-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.sh": "echo 1\n" }, "add a.sh");
  const c2 = commitTree(root, { "a.sh": null, "b.sh": "echo 1\n" }, "rename a to b");
  const state = emptyState();
  const s2 = sessionFor(root, [base, c1, c2], state);

  // Reviewed under new name b.sh at old mode 100644
  await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    files: [{ path: "b.sh", reviewed: true }],
  });

  // Then re-moded to 100755
  git(root, "checkout", "-q", "--detach", c2);
  const c3 = commitTree(root, { "b.sh": { chmod: "+x" } }, "chmod +x b.sh");
  const s3 = sessionFor(root, [base, c1, c2, c3], state);

  const signal = await changedSinceReview(s3);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]!.headPath, "b.sh");
  assert.equal(signal.entries[0]!.renamedFrom, null);
  assert.equal(signal.entries[0]!.modeFrom, "100644");
  assert.equal(signal.entries[0]!.headMode, "100755");
});

void test("§5 test 6: A line-less mode-only file keeps its ack rule", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-mode-6-");
  const base = commitTree(root, { "empty.sh": "" }, "base with empty file");
  const c1 = commitTree(root, { "empty.sh": { chmod: "+x" } }, "chmod +x empty.sh");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  // Line-less file: no seen item
  assert.equal((await changedSinceReview(s1)).entries.length, 0);
  // Unreviewed until its ack
  assert.equal(
    (await scopeCoverage(s1, "head", "shown")).get("empty.sh")?.reviewed ?? false,
    false,
  );

  // Ack it (file check)
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "empty.sh", reviewed: true }],
  });
  assert.equal((await scopeCoverage(s1, "head", "shown")).get("empty.sh")?.reviewed, true);
});

void test("§5 test 8: An observation without seenMode matches any mode", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-mode-8-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "run.sh": "echo 1\n" }, "add run.sh");
  const c2 = commitTree(root, { "run.sh": { chmod: "+x" } }, "chmod +x");

  const blob = blobAt(root, c1, "run.sh");
  const state: ReviewState = {
    ...emptyState(),
    marks: [
      {
        id: "m1",
        oldBlob: ABSENT_BLOB,
        newBlob: blob,
        oldRange: null,
        newRange: [1, 1],
        markedAt: c1,
        path: "run.sh",
        identityAt: c1,
      },
    ],
    names: [
      {
        id: "n1",
        seen: "run.sh",
        path: "run.sh",
        identityAt: c1,
        markedAt: c1,
        // seenMode is undefined
      },
    ],
  };

  const s2 = sessionFor(root, [base, c1, c2], state);
  assert.equal((await changedSinceReview(s2)).entries.length, 0);
});

void test("§5 test 9: Witness: review b at 100644; rename b->a, chmod 100755, review; rename a->b unreviewed", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-mode-9-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { b: "line 1\nline 2\n" }, "add b");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  // Review b at 100644
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "b", reviewed: true }],
  });

  // Rename b -> a, chmod to 100755
  git(root, "checkout", "-q", "--detach", c1);
  git(root, "mv", "b", "a");
  chmodSync(join(root, "a"), 0o755);
  git(root, "add", "a");
  git(root, "commit", "-qm", "rename b to a and chmod 755");
  const c2 = git(root, "rev-parse", "HEAD");
  const s2 = sessionFor(root, [base, c1, c2], state);

  // Review a at 100755
  await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    files: [{ path: "a", reviewed: true }],
  });

  // Rename a -> b unreviewed (stays 100755)
  git(root, "checkout", "-q", "--detach", c2);
  git(root, "mv", "a", "b");
  git(root, "commit", "-qm", "rename a to b");
  const c3 = git(root, "rev-parse", "HEAD");
  const s3 = sessionFor(root, [base, c1, c2, c3], state);

  // One item with modeFrom = 100644, renamedFrom = null
  const signal = await changedSinceReview(s3);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]!.headPath, "b");
  assert.equal(signal.entries[0]!.modeFrom, "100644");
  assert.equal(signal.entries[0]!.renamedFrom, null);
  assert.equal(signal.entries[0]!.headMode, "100755");
});

void test("§5 test 10: Pure-rename modes: check a pure rename (no mode lines in diff), later chmod raises item", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-mode-10-");
  const base = commitTree(root, { "a.ts": "1\n2\n3\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\nX\n3\n" }, "edit a.ts");
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "1\nX\n3\n" }, "pure rename a to b");
  const state = emptyState();
  const s2 = sessionFor(root, [base, c1, c2], state);

  // In c2's commit view: pure rename (no mode lines in diff)
  await applyReviewWrite(s2, {
    scope: c2,
    expectedBase: c1,
    expectedHead: c2,
    changes: [],
    files: [{ path: "b.ts", reviewed: true }],
  });

  // Its observation has a concrete seenMode
  assert.equal(state.names?.length, 1);
  assert.equal(state.names[0]!.seenMode, "100644");

  // A later chmod raises the item
  git(root, "checkout", "-q", "--detach", c2);
  const c3 = commitTree(root, { "b.ts": { chmod: "+x" } }, "chmod b.ts");
  const s3 = sessionFor(root, [base, c1, c2, c3], state);

  const signal = await changedSinceReview(s3);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]!.headPath, "b.ts");
  assert.equal(signal.entries[0]!.modeFrom, "100644");
  assert.equal(signal.entries[0]!.headMode, "100755");
});

void test("§5 test 11: Pure-rename ack across a mode-changing rebase", async (t) => {
  resetUndo();
  // History 1: pure rename at 100644
  const root1 = initRepo(t, "purr-mode-11-h1-");
  const base1 = commitTree(root1, { "a.txt": "hello\n" }, "base");
  const c1 = commitTree(root1, { "a.txt": null, "b.txt": "hello\n" }, "pure rename at 644");

  const state = emptyState();
  const s1 = sessionFor(root1, [base1, c1], state);

  // Ack made on history 1's 100644 pure rename
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base1,
    expectedHead: c1,
    changes: [],
    files: [{ path: "b.txt", reviewed: true }],
  });
  assert.equal((await scopeCoverage(s1, "head", "shown")).get("b.txt")?.reviewed, true);
  assert.equal(state.acks.length, 1);
  assert.equal(state.acks[0]!.change.oldMode, "100644");
  assert.equal(state.acks[0]!.change.newMode, "100644");

  // History 2: pure rename at 100755 with the same paths and blobs
  const root2 = initRepo(t, "purr-mode-11-h2-");
  writeFileSync(join(root2, "a.txt"), "hello\n");
  chmodSync(join(root2, "a.txt"), 0o755);
  git(root2, "add", "a.txt");
  git(root2, "commit", "-qm", "base at 755");
  const base2 = git(root2, "rev-parse", "HEAD");

  git(root2, "mv", "a.txt", "b.txt");
  git(root2, "commit", "-qm", "pure rename at 755");
  const c2 = git(root2, "rev-parse", "HEAD");

  // Session 2 sharing the SAME state
  const s2 = sessionFor(root2, [base2, c2], state);
  // The ack must not review it!
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("b.txt")?.reviewed ?? false, false);
});

void test("§5 test 12: A mode-only commit's ack in its commit view clears a seen item on the line-full All-changes file", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-mode-12-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "run.sh": "echo 1\necho 2\n" }, "add run.sh");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  // Review run.sh in c1
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "run.sh", reviewed: true }],
  });

  // c2 is a mode-only commit
  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "run.sh": { chmod: "+x" } }, "chmod +x run.sh");
  const s2 = sessionFor(root, [base, c1, c2], state);

  // In All changes: seen item stands
  assert.equal((await changedSinceReview(s2)).entries.length, 1);
  assert.equal((await changedSinceReview(s2)).entries[0]!.modeFrom, "100644");

  // In c2's commit view: ack the line-less mode change
  await applyReviewWrite(s2, {
    scope: c2,
    expectedBase: c1,
    expectedHead: c2,
    changes: [],
    files: [{ path: "run.sh", reviewed: true }],
  });

  // The ack clears the seen item on the line-full All-changes file!
  assert.equal((await changedSinceReview(s2)).entries.length, 0);
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("run.sh")?.reviewed, true);
});

void test("§5 test 13: Mode lookup failure: a write over a scope whose mode completion failed is refused, nothing written", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-mode-13-");
  const base = commitTree(root, { "a.txt": "hello\n" }, "base");
  const c1 = commitTree(root, { "a.txt": null, "b.txt": "hello\n" }, "pure rename");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  // Install a git wrapper that fails on ls-tree
  const bin = tmpDir(t, "purr-fail-ls-tree-");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const script = join(bin, "git");
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      'for arg in "$@"; do',
      '  if [ "$arg" = "ls-tree" ]; then',
      "    exit 1",
      "  fi",
      "done",
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}:${prevPath ?? ""}`;
  t.after(() => {
    process.env.PATH = prevPath;
  });

  // Attempt write: scope diff load fails mode completion, refusing the write
  await assert.rejects(
    () =>
      applyReviewWrite(s1, {
        scope: "head",
        expectedBase: base,
        expectedHead: c1,
        changes: [],
        files: [{ path: "b.txt", reviewed: true }],
      }),
    /nothing written/,
  );

  // Nothing written
  assert.equal(state.marks.length, 0);
  assert.equal(state.acks.length, 0);
  assert.equal(state.names?.length ?? 0, 0);
});

void test("§5 test 15: Mark reviewed with an older seenMode records head mode, second click is no-op, undo restores", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-mode-15-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-mode-15-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  commitTree(root, { "run.sh": "echo 1\n" }, "add run.sh");
  git(root, "update-index", "--chmod=+x", "run.sh");
  git(root, "commit", "--amend", "-C", "HEAD");
  const headOid = git(root, "rev-parse", "HEAD");

  const blob = blobAt(root, headOid, "run.sh");
  const state: ReviewState = {
    ...emptyState(),
    marks: [
      {
        id: "m1",
        oldBlob: ABSENT_BLOB,
        newBlob: blob,
        oldRange: null,
        newRange: [1, 1],
        markedAt: headOid,
        path: "run.sh",
        identityAt: headOid,
      },
    ],
    names: [
      {
        id: "n1",
        seen: "run.sh",
        path: "run.sh",
        identityAt: headOid,
        markedAt: headOid,
        seenMode: "100644",
      },
    ],
  };

  const s = sessionFor(root, [base, headOid], state);

  // Head mode is 100755, older seenMode is 100644: seen item stands
  const signal = await changedSinceReview(s);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]!.modeFrom, "100644");
  assert.equal(signal.entries[0]!.headMode, "100755");

  // First click on Mark reviewed records the head mode
  const res1 = await applyReviewWrite(s, {
    scope: "head",
    expectedBase: base,
    expectedHead: headOid,
    changes: [],
    names: [{ path: "run.sh" }],
  });
  assert.notEqual(res1.response.transactionId, "");
  assert.equal(state.names?.length, 2);
  assert.equal(state.names[1]!.seenMode, "100755");
  assert.equal((await changedSinceReview(s)).entries.length, 0);

  // Second click is a no-op
  const res2 = await applyReviewWrite(s, {
    scope: "head",
    expectedBase: base,
    expectedHead: headOid,
    changes: [],
    names: [{ path: "run.sh" }],
  });
  assert.equal(res2.response.transactionId, res1.response.transactionId);
  assert.equal(state.names?.length, 2);

  // Undo restores the earlier state
  const undoRes = await undoReviewWrite(s, res1.response.transactionId, "shown");
  assert.equal(undoRes.undone, true);
  assert.equal(state.names?.length, 1);
  assert.equal((await changedSinceReview(s)).entries.length, 1);
  assert.equal((await changedSinceReview(s)).entries[0]!.modeFrom, "100644");
});

void test("§5 test 16: seenMode survives persistence/reload and undo", async (t) => {
  resetUndo();
  const dir = tmpDir(t, "purr-mode-16-");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });

  const root = initRepo(t, "purr-mode-16-repo-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  commitTree(root, { "run.sh": "echo 1\n" }, "add run.sh");
  git(root, "update-index", "--chmod=+x", "run.sh");
  git(root, "commit", "--amend", "-C", "HEAD");
  const headOid = git(root, "rev-parse", "HEAD");

  const state = emptyState();
  const s = sessionFor(root, [base, headOid], state);

  // Review creates observation with seenMode 100755
  const res = await applyReviewWrite(s, {
    scope: "head",
    expectedBase: base,
    expectedHead: headOid,
    changes: [],
    files: [{ path: "run.sh", reviewed: true }],
  });
  assert.equal(state.names?.length, 1);
  assert.equal(state.names[0]!.seenMode, "100755");

  // Persistence/reload
  const reloaded = store.load(s.repo, s.pr.number, "github.com");
  assert.equal(reloaded.names?.length, 1);
  assert.equal(reloaded.names[0]!.seenMode, "100755");

  // Undo removes it
  const undoRes = await undoReviewWrite(s, res.response.transactionId, "shown");
  assert.equal(undoRes.undone, true);
  assert.equal(s.state.names?.length, 0);

  const reloadedAfterUndo = store.load(s.repo, s.pr.number, "github.com");
  assert.equal(reloadedAfterUndo.names?.length, 0);
});
