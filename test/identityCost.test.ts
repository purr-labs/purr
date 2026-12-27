import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { changedSinceReview } from "../src/changedSinceReview.ts";
import { scopeCoverage } from "../src/coverage.ts";
import { advanceHistoryGeneration, historyGeneration } from "../src/historyGeneration.ts";
import { projectMarks } from "../src/marks.ts";
import * as review from "../src/review.ts";
import { applyReviewWrite } from "../src/reviewWrites.ts";
import { reconcileScopes } from "../src/reconcileScopes.ts";
import { installGitCallSpy } from "./helpers/gitSpy.ts";
import { commitFile, initRepo, sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

void test("F4, spec §6 test 15: a real repo PR with no records builds no chain and computes no line maps", async (t) => {
  const root = initRepo(t, "purr-f4-cost-");
  const base = commitFile(root, "a.ts", "base\n", "base");
  const c1 = commitFile(root, "a.ts", "c1\n", "c1");
  const s = sessionFor(root, [base.oid, c1.oid], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });

  const chainSpy = installGitCallSpy(t, '*"diff-tree --stdin"*');
  const lineMapSpy = installGitCallSpy(t, '*"-U0"*');

  await projectMarks(s, "head", "shown");
  await scopeCoverage(s, "head", "shown");
  await changedSinceReview(s);
  await projectMarks(s, c1.oid, "shown");
  await scopeCoverage(s, c1.oid, "shown");

  assert.equal(chainSpy.count(), 0, "chain build count is 0");
  assert.equal(lineMapSpy.count(), 0, "line map count is 0");
});

void test("F6, spec §6 test 17: warm coverage caches invalidate on history generation advance", async (t) => {
  const root = initRepo(t, "purr-f6-invalidation-");
  const base = commitFile(root, "a.ts", "base\n", "base");
  const c1 = commitFile(root, "a.ts", "hello\n", "c1");

  // A blob whose content is known but has NOT been written to the git store yet
  const futureContent = "hello\nextra\n";
  const futureBlob = execFileSync("git", ["hash-object", "--stdin"], {
    input: futureContent,
    encoding: "utf8",
  }).trim();

  const state = {
    collapsed: [],
    notes: [],
    marks: [
      {
        id: "m1",
        oldBlob: base.blob,
        newBlob: futureBlob,
        oldRange: null,
        newRange: [1, 1] as [number, number],
        markedAt: c1.oid,
        path: "a.ts",
        context: `pair:${base.oid}..${c1.oid}`,
        identityAt: c1.oid,
      },
    ],
    acks: [],
  };

  const s = sessionFor(root, [base.oid, c1.oid], state);

  // Warm the caches: line map is absent because futureBlob is not in the object store yet
  const coldCoverage = await scopeCoverage(s, "head", "shown");
  const coldMarks = await projectMarks(s, "head", "shown");
  assert.equal(coldCoverage.get("a.ts")?.covered, 0);
  assert.equal(coldMarks.get("a.ts")?.newLines.size ?? 0, 0);

  // Make the blob available in git
  execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], {
    input: futureContent,
  });

  // Advance history generation
  advanceHistoryGeneration(s);

  // Read again without changing endpoints or record arrays
  const warmCoverage = await scopeCoverage(s, "head", "shown");
  const warmMarks = await projectMarks(s, "head", "shown");

  // A fresh session on the same repo and state
  const freshSession = sessionFor(root, [base.oid, c1.oid], state);
  const freshCoverage = await scopeCoverage(freshSession, "head", "shown");
  const freshMarks = await projectMarks(freshSession, "head", "shown");

  assert.equal(warmCoverage.get("a.ts")?.covered, 1);
  assert.deepEqual(warmCoverage, freshCoverage);
  assert.deepEqual(warmMarks, freshMarks);
});

void test("F6 triggers: invalidateCommitShapes and reconcileOnce advance history generation", async (t) => {
  const root = initRepo(t, "purr-f6-triggers-");
  const base = commitFile(root, "a.ts", "0\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n", "c1");
  const s = sessionFor(root, [base.oid, c1.oid], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });

  // 1. review.invalidateCommitShapes(s) advances historyGeneration(s)
  assert.equal(historyGeneration(s), 0);
  await review.invalidateCommitShapes(s);
  assert.equal(historyGeneration(s), 1);
  await review.invalidateCommitShapes(s);
  assert.equal(historyGeneration(s), 2);

  // 2. reconcileScopes with historyComplete returning true advances once and not again on next reconcile
  const s2 = sessionFor(root, [base.oid, c1.oid], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  assert.equal(historyGeneration(s2), 0);
  await reconcileScopes(
    s2,
    () => true,
    () => {},
  );
  assert.equal(historyGeneration(s2), 1);
  await reconcileScopes(
    s2,
    () => true,
    () => {},
  );
  assert.equal(historyGeneration(s2), 1);
});

void test("changed-since reads line maps lazily: a removal the first record clears asks git for no other record's map", async (t) => {
  // One line added and removed, reviewed each time, in 12 cycles; unrelated
  // footer edits give every revision its own blob. The first removal record
  // already clears each gone line, so the search must stop there: reading
  // every record's map up front costs O(cycles²) cold `git diff` calls.
  const root = initRepo(t, "purr-lazy-line-maps-");
  const cycles = 12;
  let prev = commitFile(root, "f.txt", "anchor\nfooter 0\n", "base");
  const oids = [prev.oid];
  const writes: { at: string; side: "LEFT" | "RIGHT" }[] = [];
  for (let i = 1; i <= cycles; i++) {
    const add = commitFile(root, "f.txt", `anchor\nX\nfooter ${i}\n`, `add ${i}`);
    const del = commitFile(root, "f.txt", `anchor\nfooter ${i}\n`, `del ${i}`);
    oids.push(add.oid, del.oid);
    writes.push({ at: add.oid, side: "RIGHT" }, { at: del.oid, side: "LEFT" });
    prev = del;
  }
  const prevState = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-lazy-line-maps-state-");
  t.after(() => {
    if (prevState === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prevState;
  });
  const warm = sessionFor(root, oids, { collapsed: [], notes: [], marks: [], acks: [] });
  for (const { at, side } of writes) {
    await applyReviewWrite(warm, {
      scope: at,
      expectedHead: at,
      changes: [{ path: "f.txt", side, start: 2, end: 2, on: true }],
      files: [],
      mode: "shown",
    });
  }
  assert.equal(warm.state.marks.length, 2 * cycles);

  // A fresh session: every line map is cold, as after a force-push rebuild.
  const s = sessionFor(root, oids, warm.state);
  const lineMapSpy = installGitCallSpy(t, '*"-U0"*');
  const result = await changedSinceReview(s);

  assert.deepEqual(result.entries, []);
  assert.ok(
    lineMapSpy.count() <= 3 * cycles,
    `${lineMapSpy.count()} line maps for ${cycles} cycles: the search did not stop at its first hit`,
  );
});
