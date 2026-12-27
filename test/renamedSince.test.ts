import { test } from "node:test";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { initRepo, sessionFor } from "./helpers/prServer.ts";
import { commitTree } from "./helpers/reviewScenario.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  applyReviewWrite as applyReviewWriteRaw,
  undoReviewWrite,
  reviewKey,
  type ReviewWrite,
} from "../src/reviewWrites.ts";
import type { WhitespaceMode } from "@purr/api-types";
import { resetForTests as resetUndo, stackDepth } from "../src/reviewUndo.ts";
import { scopeCoverage } from "../src/coverage.ts";
import { changedSinceReview } from "../src/changedSinceReview.ts";
import { importViewedStates, summary, type Session } from "../src/review.ts";
import { BadRequest } from "../src/scope.ts";
import type { ReviewState } from "../src/state.ts";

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

const tenLines = (overrides: Record<number, string> = {}): string =>
  Array.from({ length: 10 }, (_, i) => overrides[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

void test("§6 test 1: PR-added a.ts checked in All changes, push renames to b.ts", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-1-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-1-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "line 1\nline 2\n" }, "add a.ts");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  // Checked in All changes
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal((await scopeCoverage(s1, "head", "shown")).get("a.ts")?.reviewed, true);

  // Push renames to b.ts unchanged
  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "line 1\nline 2\n" }, "rename to b.ts");
  const s2 = sessionFor(root, [base, c1, c2], state);

  // b.ts reads unreviewed with a rename item from a.ts, outstanding 1, size progress < 100%
  const cov = await scopeCoverage(s2, "head", "shown");
  assert.equal(cov.get("b.ts")?.reviewed, false);

  const signal1 = await changedSinceReview(s2);
  assert.equal(signal1.entries.length, 1);
  assert.equal(signal1.entries[0]!.headPath, "b.ts");
  assert.equal(signal1.entries[0]!.renamedFrom, "a.ts");
  assert.equal(signal1.entries[0]!.lines, 0);
  assert.equal(signal1.outstanding.get("b.ts"), 1);

  const summ1 = await summary(s2, "shown");
  assert.ok(summ1.size.reviewed < summ1.size.total, "progress stays below 100%");
  assert.ok(
    summ1.sizeExcludingGenerated.reviewed < summ1.sizeExcludingGenerated.total,
    "progress stays below 100%",
  );

  // Mark reviewed clears it
  const res1 = await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    names: [{ path: "b.ts" }],
  });
  assert.notEqual(res1.response.transactionId, "");
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("b.ts")?.reviewed, true);
  assert.equal((await changedSinceReview(s2)).entries.length, 0);

  // A second Mark reviewed writes nothing and pushes no undo entry
  const res2 = await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    names: [{ path: "b.ts" }],
  });
  assert.equal(res2.response.transactionId, res1.response.transactionId);
  assert.equal(stackDepth(reviewKey(s2)), 2); // 1 check + 1 name write

  // Undo brings the item back
  const undoRes = await undoReviewWrite(s2, res1.response.transactionId, "shown");
  assert.equal(undoRes.undone, true);
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("b.ts")?.reviewed, false);
  const signal2 = await changedSinceReview(s2);
  assert.equal(signal2.entries.length, 1);
  assert.equal(signal2.entries[0]!.headPath, "b.ts");
  assert.equal(signal2.entries[0]!.renamedFrom, "a.ts");
});

void test("§6 test 2: Base file a.ts edited and reviewed in c1; c2 renames to b.ts", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-2-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-2-");
  const base = commitTree(root, { "a.ts": "1\n2\n3\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\nX\n3\n" }, "edit a.ts");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  // Reviewed in c1's commit view
  await applyReviewWrite(s1, {
    scope: c1,
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });

  // c2 renames it to b.ts
  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "1\nX\n3\n" }, "rename to b.ts");
  const s2 = sessionFor(root, [base, c1, c2], state);

  // Rename item; file checkbox in All changes is enabled
  const signal = await changedSinceReview(s2);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]!.headPath, "b.ts");
  assert.equal(signal.entries[0]!.renamedFrom, "a.ts");

  const cov = (await scopeCoverage(s2, "head", "shown")).get("b.ts");
  assert.ok(cov);

  // Checking it clears the item
  await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    files: [{ path: "b.ts", reviewed: true }],
  });
  assert.equal((await changedSinceReview(s2)).entries.length, 0);
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("b.ts")?.reviewed, true);
});

void test("§6 test 3: Cleared instead by acking the pure rename in c2's commit view", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-3-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-3-");
  const base = commitTree(root, { "a.ts": "1\n2\n3\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\nX\n3\n" }, "edit a.ts");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  await applyReviewWrite(s1, {
    scope: c1,
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });

  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "1\nX\n3\n" }, "rename to b.ts");
  const s2 = sessionFor(root, [base, c1, c2], state);

  assert.equal((await changedSinceReview(s2)).entries.length, 1);

  // In c2's commit view, a.ts -> b.ts is a pure rename (lineless change in c1..c2)
  await applyReviewWrite(s2, {
    scope: c2,
    expectedBase: c1,
    expectedHead: c2,
    changes: [],
    files: [{ path: "b.ts", reviewed: true }],
  });

  // Now in All changes the rename item is cleared
  assert.equal((await changedSinceReview(s2)).entries.length, 0);
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("b.ts")?.reviewed, true);
});

void test("§6 test 4: Reviewed in All changes after the rename was pushed: no item", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-4-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-4-");
  const base = commitTree(root, { "a.ts": "1\n2\n3\n" }, "base");
  const c1 = commitTree(root, { "a.ts": null, "b.ts": "1\nX\n3\n" }, "rename and edit");
  const state = emptyState();
  const s = sessionFor(root, [base, c1], state);

  // Reviewed in All changes after push
  await applyReviewWrite(s, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "b.ts", reviewed: true }],
  });

  assert.equal((await changedSinceReview(s)).entries.length, 0);
  assert.equal((await scopeCoverage(s, "head", "shown")).get("b.ts")?.reviewed, true);
});

void test("§6 test 5: A→B→A with normalization: review a, rename to b, check b, rename back to a: no item", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-5-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-5-");
  const base = commitTree(root, { "a.ts": "1\n2\n3\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\nX\n3\n" }, "edit a.ts");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  // Review a in c1
  await applyReviewWrite(s1, {
    scope: c1,
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });

  // Rename to b
  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "1\nX\n3\n" }, "rename to b");
  const s2 = sessionFor(root, [base, c1, c2], state);

  // Check b in All changes (normalizing the a marks)
  await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    files: [{ path: "b.ts", reviewed: true }],
  });

  // Rename back to a
  git(root, "checkout", "-q", "--detach", c2);
  const c3 = commitTree(root, { "b.ts": null, "a.ts": "1\nX\n3\n" }, "rename back to a");
  const s3 = sessionFor(root, [base, c1, c2, c3], state);

  // No rename item: observation on a.ts has seen = "a.ts", which matches head path
  assert.equal((await changedSinceReview(s3)).entries.length, 0);
  assert.equal((await scopeCoverage(s3, "head", "shown")).get("a.ts")?.reviewed, true);
});

void test("§6 test 8: Unchecking the file after Mark reviewed forgets its observations; item does not return", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-8-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-8-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\n2\n" }, "add a.ts");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });

  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "1\n2\n" }, "rename to b.ts");
  const s2 = sessionFor(root, [base, c1, c2], state);

  // Mark reviewed on b.ts
  await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    names: [{ path: "b.ts" }],
  });
  assert.equal((await changedSinceReview(s2)).entries.length, 0);
  const obsCount = s2.state.names?.length ?? 0;
  assert.ok(obsCount > 0);

  // Unchecking the file
  await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    files: [{ path: "b.ts", reviewed: false }],
  });

  // An uncheck in All changes forgets the file's review, observations
  // included (uncheck-forgets spec §2)
  assert.equal(s2.state.names?.length, 0);
  // Item does not return
  assert.equal((await changedSinceReview(s2)).entries.length, 0);
});

void test("§6 test 10: Line-less pure rename at head: no rename item. Never reviewed: none. Removed file: none.", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-10-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-10-");
  const base = commitTree(
    root,
    {
      "a.ts": "hello\n",
      "never.ts": "world\n",
      "removed.ts": "gone\n",
    },
    "base",
  );
  const c1 = commitTree(
    root,
    {
      "a.ts": null,
      "b.ts": "hello\n",
      "never.ts": "world edited\n",
      "removed.ts": null,
    },
    "c1",
  );
  const state = emptyState();
  const s = sessionFor(root, [base, c1], state);

  s.state.names = [
    {
      id: "obs1",
      seen: "a.ts",
      path: "a.ts",
      identityAt: base,
      markedAt: base,
    },
  ];
  s.state.marks = [
    {
      id: "m1",
      oldBlob: blobAt(root, base, "a.ts"),
      newBlob: blobAt(root, base, "a.ts"),
      oldRange: null,
      newRange: [1, 1],
      markedAt: base,
      path: "a.ts",
      identityAt: base,
    },
  ];

  const signal = await changedSinceReview(s);
  assert.equal(signal.entries.length, 0);
});

void test("§6 test 11: Rename plus a gone reviewed line: one entry with both, outstanding 2; a file check clears both", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-11-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-11-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\n2\n3\n" }, "add a.ts");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });

  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "1\n3\n" }, "rename and delete line");
  const s2 = sessionFor(root, [base, c1, c2], state);

  const signal1 = await changedSinceReview(s2);
  assert.equal(signal1.entries.length, 1);
  assert.equal(signal1.entries[0]!.headPath, "b.ts");
  assert.equal(signal1.entries[0]!.renamedFrom, "a.ts");
  assert.equal(signal1.entries[0]!.lines, 1);
  assert.equal(signal1.outstanding.get("b.ts"), 2);

  // A file check on b.ts
  await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    files: [{ path: "b.ts", reviewed: true }],
  });

  // The check clears the rename item, and acknowledges the deleted line
  // too: a check in All changes is enough (changed-since-noise spec §3).
  const signal2 = await changedSinceReview(s2);
  assert.equal(signal2.entries.length, 0);
  assert.equal(signal2.outstanding.get("b.ts") ?? 0, 0);
});

void test("§6 test 12: names on a path not in head view or outside head scope: 400; batch mixing names and changes is atomic", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-12-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-12-");
  const base = commitTree(root, { "a.ts": "1\n2\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\nX\n" }, "c1");
  const state = emptyState();
  const s = sessionFor(root, [base, c1], state);

  // Path not in head view -> 400
  await assert.rejects(
    () =>
      applyReviewWrite(s, {
        scope: "head",
        expectedBase: base,
        expectedHead: c1,
        changes: [],
        names: [{ path: "nonexistent.ts" }],
      }),
    BadRequest,
  );
  assert.equal(s.state.names?.length ?? 0, 0);

  // Outside head scope -> 400
  await assert.rejects(
    () =>
      applyReviewWrite(s, {
        scope: c1,
        expectedBase: base,
        expectedHead: c1,
        changes: [],
        names: [{ path: "a.ts" }],
      }),
    BadRequest,
  );
  assert.equal(s.state.names?.length ?? 0, 0);

  // Batch mixing names and changes is atomic
  await assert.rejects(
    () =>
      applyReviewWrite(s, {
        scope: "head",
        expectedBase: base,
        expectedHead: c1,
        changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 2, on: true }],
        names: [{ path: "nonexistent.ts" }],
      }),
    BadRequest,
  );
  assert.equal(s.state.marks.length, 0);
  assert.equal(s.state.names?.length ?? 0, 0);
});

void test("§6 test 13: Viewed import of b.ts clears the item; undoing earlier manual check leaves import observation", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-13-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-rename-13-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\n2\n" }, "c1");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);
  s1.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };

  const manual = await applyReviewWrite(s1, {
    scope: c1,
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });

  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "1\n2\n" }, "c2");
  const s2 = sessionFor(root, [base, c1, c2], state);
  s2.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };
  assert.equal((await changedSinceReview(s2)).entries.length, 1);

  // Viewed import of b.ts clears the item (imports have no undo entry)
  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "b.ts", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  await importViewedStates(s2);
  assert.equal((await changedSinceReview(s2)).entries.length, 0);

  // Undoing earlier manual check of the file afterwards
  const undoResult = await undoReviewWrite(s2, manual.response.transactionId, "shown");
  assert.equal(undoResult.undone, true);

  // Leaves the import's observation and the item stays cleared!
  assert.ok(s2.state.names?.some((o) => o.seen === "b.ts"));
  assert.equal((await changedSinceReview(s2)).entries.length, 0);
});

void test("§6 test 14: A name observation never counts as an ack: line-less file with only an observation reads unreviewed", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-14-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-14-");
  const base = commitTree(root, { "a.ts": "1\n" }, "base");
  execFileSync("chmod", ["+x", join(root, "a.ts")]);
  execFileSync("git", ["-C", root, "add", "a.ts"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "mode change"]);
  const c1 = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  const state = emptyState();
  state.names = [
    {
      id: "obs1",
      seen: "a.ts",
      path: "a.ts",
      identityAt: c1,
      markedAt: c1,
    },
  ];
  const s = sessionFor(root, [base, c1], state);

  const cov = (await scopeCoverage(s, "head", "shown")).get("a.ts");
  assert.equal(cov?.reviewed ?? false, false);
});

void test("§6 test 15: Dedup safety: observation on a stranded by force-push; new C1 adds a; C2 renames a→b: rename item stands", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-15-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-15-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");

  // Old history: O adds a.ts
  const oldO = commitTree(root, { "a.ts": "old 1\nold 2\n" }, "old add a");
  const state = emptyState();
  const sOld = sessionFor(root, [base, oldO], state);
  await applyReviewWrite(sOld, {
    scope: "head",
    expectedBase: base,
    expectedHead: oldO,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(state.names?.length, 1);
  const oldObs = state.names[0]!;
  assert.equal(oldObs.markedAt, oldO);

  // Force-push: drops oldO.
  // New history: new C1 adds a.ts (checked), C2 renames a.ts -> b.ts
  git(root, "checkout", "-q", "--detach", base);
  const newC1 = commitTree(root, { "a.ts": "1\n2\n" }, "new C1 add a");
  const sNew1 = sessionFor(root, [base, newC1], state);
  await applyReviewWrite(sNew1, {
    scope: "head",
    expectedBase: base,
    expectedHead: newC1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });

  git(root, "checkout", "-q", "--detach", newC1);
  const newC2 = commitTree(root, { "a.ts": null, "b.ts": "1\n2\n" }, "new C2 rename a->b");
  const sNew2 = sessionFor(root, [base, newC1, newC2], state);

  const signal = await changedSinceReview(sNew2);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]!.headPath, "b.ts");
  assert.equal(signal.entries[0]!.renamedFrom, "a.ts");
});

void test("§6 test 18: names on a removed file: 400", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-18-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-18-");
  const base = commitTree(root, { "removed.ts": "bye\n" }, "base");
  const c1 = commitTree(root, { "removed.ts": null }, "delete removed.ts");
  const state = emptyState();
  const s = sessionFor(root, [base, c1], state);

  await assert.rejects(
    () =>
      applyReviewWrite(s, {
        scope: "head",
        expectedBase: base,
        expectedHead: c1,
        changes: [],
        names: [{ path: "removed.ts" }],
      }),
    BadRequest,
  );
});

void test("§6 test 19: Check, then uncheck every line of the file: no rename item (precondition 2), only the other file's observation remains", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-19-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-19-");
  const base = commitTree(root, { "init.txt": "init\n", "other.ts": "other\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\n2\n", "other.ts": "other edited\n" }, "add a.ts");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);

  // Check other.ts and a.ts
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [
      { path: "other.ts", reviewed: true },
      { path: "a.ts", reviewed: true },
    ],
  });
  assert.equal(state.names?.length, 2);

  // Uncheck every line of a.ts
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: false }],
  });

  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "1\n2\n" }, "rename to b.ts");
  const s2 = sessionFor(root, [base, c1, c2], state);

  // The uncheck forgot a.ts's observation (uncheck-forgets spec §2).
  assert.deepEqual(
    state.names?.map((n) => n.path),
    ["other.ts"],
  );
  // Precondition 2: no review records relate to b.ts -> NO rename item for b.ts!
  assert.equal(
    (await changedSinceReview(s2)).entries.filter((e) => e.headPath === "b.ts").length,
    0,
  );
});

void test("§6 test 20: A name-only undo racing a Viewed import fetch: import leaves file as undo left it", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-20-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-rename-20-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\n2\n" }, "c1");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);
  s1.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });

  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "1\n2\n" }, "c2");
  const s2 = sessionFor(root, [base, c1, c2], state);
  s2.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };

  // Name write
  const nameWrite = await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    names: [{ path: "b.ts" }],
  });
  assert.equal((await changedSinceReview(s2)).entries.length, 0);

  // Race: Viewed import fetch held open, undo the name write during the fetch
  const gate = gh.respondWhenGated(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: { nodes: [{ path: "b.ts", viewerViewedState: "VIEWED" }] },
          },
        },
      },
    }),
  );
  const importing = importViewedStates(s2);
  await gate.reached();

  // Undo the name write during fetch
  await undoReviewWrite(s2, nameWrite.response.transactionId, "shown");

  gate.release();
  await importing;

  // The import left the file as the undo left it (unreviewed, rename item stands)
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("b.ts")?.reviewed, false);
  const signal = await changedSinceReview(s2);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]!.headPath, "b.ts");
  assert.equal(signal.entries[0]!.renamedFrom, "a.ts");
});

void test("§6 test 21: Deletion review then rename: deletion marks cover line through rename alias, rename item stands", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-21-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-21-");
  const ten = tenLines();
  const base = commitTree(root, { "a.ts": ten }, "base");

  // D deletes a.ts
  const d = commitTree(root, { "a.ts": null }, "delete a.ts");
  const state = emptyState();
  const sD = sessionFor(root, [base, d], state);

  // D deletes a and is checked
  await applyReviewWrite(sD, {
    scope: "head",
    expectedBase: base,
    expectedHead: d,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(state.names?.length, 1);
  assert.equal(state.names[0]!.seen, "a.ts");

  // Force-push replaces D with commit R: renaming a->b and deleting one line (lines 2..10 remain)
  git(root, "checkout", "-q", "--detach", base);
  const nine = Array.from({ length: 9 }, (_, i) => `line ${i + 2}`).join("\n") + "\n";
  const r = commitTree(root, { "a.ts": null, "b.ts": nine }, "rename a->b and delete line 1");
  const sR = sessionFor(root, [base, r], state);

  // In sR: D is stranded (path mode); marks relate to b.ts through the rename alias
  // Deleted line 1 is covered through the rename alias
  // The rename item stands!
  const signal = await changedSinceReview(sR);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]!.headPath, "b.ts");
  assert.equal(signal.entries[0]!.renamedFrom, "a.ts");
});

void test("§6 test 25: Association survives editing: partial uncheck splits record, keeps nameId; later check normalizes under its own observation", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-rename-25-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-rename-25-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const ten = tenLines();
  const c1 = commitTree(root, { "a.ts": ten }, "c1 add a.ts 10 lines");
  const state = emptyState();
  const s = sessionFor(root, [base, c1], state);

  // Check a.ts in c1
  await applyReviewWrite(s, {
    scope: c1,
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(s.state.names?.length, 1);
  const obs1Id = s.state.names[0]!.id;
  assert.equal(s.state.marks.length, 1);
  assert.ok(s.state.marks.every((m) => m.nameId === obs1Id));

  // Partial uncheck in another view (head) cuts the record: uncheck line 5
  await applyReviewWrite(s, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [{ path: "a.ts", side: "RIGHT", start: 5, end: 5, on: false }],
  });

  // Both pieces keep nameId == obs1Id
  assert.equal(s.state.marks.length, 2);
  assert.equal(s.state.marks[0]!.nameId, obs1Id);
  assert.equal(s.state.marks[1]!.nameId, obs1Id);

  // Later check of the file in c1 normalizes the records under its own observation
  await applyReviewWrite(s, {
    scope: c1,
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });

  // Normalizes the records under its own observation
  assert.equal(s.state.names?.length, 2);
  const obs2Id = s.state.names[1]!.id;
  assert.equal(s.state.marks.length, 1);
  assert.equal(s.state.marks[0]!.nameId, obs2Id);
});

void test("changed-since-noise §6 test 8: Viewed import leaves a blocked file's entry standing, with no Undo", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-noise-8-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-noise-8-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "A\nB\nC\n" }, "c1");
  const state = emptyState();
  const s1 = sessionFor(root, [base, c1], state);
  s1.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });

  git(root, "checkout", "-q", "--detach", c1);
  const c2 = commitTree(root, { "a.ts": "A\nC\n" }, "c2");
  const s2 = sessionFor(root, [base, c1, c2], state);
  s2.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };
  assert.equal((await changedSinceReview(s2)).entries.length, 1);
  const depth = stackDepth(reviewKey(s2));

  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "a.ts", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  await importViewedStates(s2);
  assert.equal((await changedSinceReview(s2)).entries.length, 1);
  assert.equal(stackDepth(reviewKey(s2)), depth);
});
