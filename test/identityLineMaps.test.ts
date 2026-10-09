import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { advanceHistoryGeneration } from "../src/historyGeneration.ts";
import {
  getBlobLineMap,
  prefetchLineMaps,
  prepareUntilStable,
  projectMarks,
} from "../src/marks.ts";
import { applyReviewWrite, prefetchWriteDiffs } from "../src/reviewWrites.ts";
import type { ReviewState } from "../src/state.ts";
import type { Mark } from "@purr/api-types";
import { installGitCallSpy } from "./helpers/gitSpy.ts";
import { commitFile, initRepo, sessionFor } from "./helpers/prServer.ts";
import { commitTree } from "./helpers/reviewScenario.ts";
import { tmpDir } from "./helpers/tmp.ts";

delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;
delete process.env.GIT_INDEX_FILE;

const emptyState = (): ReviewState => ({ collapsed: [], notes: [], marks: [], acks: [] });

void test("spec §6 test 16: 50 records on different blobs prefetched asynchronously, 0 synchronous calls during projection", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-test16-state-");
  const root = initRepo(t, "purr-test16-");
  const base = commitFile(root, "a.txt", "base\n", "base");

  // Build 50 commits editing a.txt on a separate line of history
  const marksList: Mark[] = [];
  for (let i = 0; i < 50; i++) {
    const oid = commitTree(root, { "a.txt": `version ${i}\n` }, `outside ${i}`);
    const blob = execFileSync("git", ["-C", root, "rev-parse", `${oid}:a.txt`], {
      encoding: "utf8",
    }).trim();
    marksList.push({
      id: `m${i}`,
      oldBlob: "0000000000000000000000000000000000000000",
      newBlob: blob,
      oldRange: null,
      newRange: [1, 1],
      markedAt: oid, // Commit NOT in session's chain -> path mode
      path: "a.txt",
      context: `pair:${oid}`,
    });
  }

  // Switch back to base and commit head
  execFileSync("git", ["-C", root, "checkout", "-q", "--detach", base.oid]);
  const head = commitTree(root, { "a.txt": "head version\n" }, "head");

  const s = sessionFor(root, [base.oid, head], {
    collapsed: [],
    notes: [],
    marks: marksList,
    acks: [],
  });

  const spy = installGitCallSpy(t, '*"-U0"*');
  await prefetchLineMaps(s, ["head"], [], "shown");
  const prefetchedCount = spy.count();
  assert.ok(prefetchedCount > 0, `prefetch spawned line-map commands (${prefetchedCount} > 0)`);

  const countBeforeProject = spy.count();
  await projectMarks(s, "head", "shown");
  const countAfterProject = spy.count();
  assert.equal(
    countAfterProject - countBeforeProject,
    0,
    "projectMarks spawned 0 line-map commands",
  );
});

void test("spec §6 test 23a: partial check whose new mark needs a map for another commit view spawns 0 line-map commands", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-test23a-state-");
  const root = initRepo(t, "purr-test23a-");
  const base = commitTree(root, { "a.txt": "line 1\nline 2\nline 3\n" }, "base");
  const c1 = commitTree(root, { "a.txt": "line 1 in c1\nline 2\nline 3\n" }, "c1");
  const c2 = commitTree(root, { "a.txt": "line 1 in c1\nline 2 in c2\nline 3\n" }, "c2");

  const s = sessionFor(root, [base, c1, c2], emptyState());
  const write = {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [
      {
        path: "a.txt",
        side: "RIGHT" as const,
        start: 2,
        end: 2,
        on: true,
      },
    ],
    mode: "shown" as const,
  };

  await prepareUntilStable(s, () => prefetchWriteDiffs(s, write));

  const spy = installGitCallSpy(t, '*"-U0"*');
  await applyReviewWrite(s, write);
  assert.equal(spy.count(), 0, "applyReviewWrite spawned 0 line-map commands");
});

void test("spec §6 test 23b/27: prepareUntilStable retries on marks change up to 3 times", async (t) => {
  const root = initRepo(t, "purr-test23b-");
  const base = commitFile(root, "a.txt", "base\n", "base");
  const c1 = commitFile(root, "a.txt", "c1\n", "c1");
  const s = sessionFor(root, [base.oid, c1.oid], emptyState());

  let calls1 = 0;
  await prepareUntilStable(s, async () => {
    calls1++;
    if (calls1 === 1) {
      s.state.marks = [...s.state.marks];
    }
  });
  assert.equal(calls1, 2, "runs twice when marks change on first call");

  let calls2 = 0;
  await prepareUntilStable(s, async () => {
    calls2++;
    s.state.marks = [...s.state.marks];
  });
  assert.equal(calls2, 3, "runs exactly three times when marks change every call and returns");
});

void test("spec §6 test 23c: getBlobLineMap drops absent result when generation advances before resolution", async (t) => {
  const root = initRepo(t, "purr-test23c-");
  const base = commitFile(root, "a.txt", "base\n", "base");
  const c1 = commitFile(root, "a.txt", "c1\n", "c1");
  const s = sessionFor(root, [base.oid, c1.oid], emptyState());

  const missingBlob = "0123456789abcdef0123456789abcdef01234567";
  const existingBlob = base.blob;

  const promise = getBlobLineMap(s, existingBlob, missingBlob, "a.txt");
  advanceHistoryGeneration(s);
  const result = await promise;
  assert.equal(result.status, "absent");

  const spy = installGitCallSpy(t, '*"-U0"*');
  const syncResult = await getBlobLineMap(s, existingBlob, missingBlob, "a.txt");
  assert.equal(syncResult.status, "absent");
  assert.equal(
    spy.count(),
    1,
    "sync getBlobLineMap recomputes rather than reading stale absent entry",
  );
});
