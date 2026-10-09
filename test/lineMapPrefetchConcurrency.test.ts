// A refresh prepares every scope's line maps (head and each commit) a few
// scopes at a time, not one after another, and leaves projection with no git
// left to ask.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test, { type TestContext } from "node:test";

import type { Mark } from "@purr/api-types";
import { prefetchLineMaps, projectMarks, type ScopeArg } from "../src/marks.ts";
import type { Session } from "../src/review.ts";
import { installGitBarrier } from "./helpers/gitBarrier.ts";
import { installGitCallSpy } from "./helpers/gitSpy.ts";
import { commitFile, initRepo, sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;
delete process.env.GIT_INDEX_FILE;

/** A scope's `-U1` diff: `prefetchScopeDiff`'s one call, ending in the scope's right side. */
const scopeDiffOf = (oid: string): string =>
  `*"diff --unified=1 -M --no-color --full-index "*" ${oid}"`;

/**
 * A PR of `n` commits, each rewriting a.txt's first line, with a mark on the
 * first commit's line 1: every later scope needs a line map to place it.
 */
const markedPr = (t: TestContext, n: number) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-prefetch-pool-state-");
  const root = initRepo(t, "purr-prefetch-pool-");
  const base = commitFile(root, "a.txt", "line 1\nline 2\nline 3\n", "base").oid;
  const commits: string[] = [];
  for (let i = 0; i < n; i += 1) {
    commits.push(commitFile(root, "a.txt", `line 1 v${i}\nline 2\nline 3\n`, `c${i}`).oid);
  }
  const blob = execFileSync("git", ["-C", root, "rev-parse", `${commits[0]}:a.txt`], {
    encoding: "utf8",
  }).trim();
  const mark: Mark = {
    id: "m1",
    oldBlob: "0000000000000000000000000000000000000000",
    newBlob: blob,
    oldRange: null,
    newRange: [1, 3],
    markedAt: commits[0]!,
    path: "a.txt",
  };
  const session: Session = sessionFor(root, [base, ...commits], {
    collapsed: [],
    notes: [],
    marks: [mark],
    acks: [],
  });
  const scopes: ScopeArg[] = [
    undefined,
    ...commits.map((oid) => ({ kind: "commit" as const, oid })),
  ];
  return { commits, session, scopes };
};

void test("a later scope's diff starts while an earlier scope's is still out", async (t) => {
  const { commits, session, scopes } = markedPr(t, 3);
  // Scope order: head (ends at c2), c0, c1, c2. Hold c0's; c1's must start.
  const first = installGitBarrier(t, scopeDiffOf(commits[0]!));
  const second = installGitBarrier(t, scopeDiffOf(commits[1]!));
  const prepared = prefetchLineMaps(session, scopes, [], "shown");
  try {
    await first.captured();
    await second.captured();
  } finally {
    // Released here, and the prefetch let finish, before the barriers'
    // directories go: a git spawned through a removed barrier never returns.
    first.release();
    second.release();
    await prepared.catch(() => {});
  }
});

void test("scopes are prepared at most four at once", async (t) => {
  const { commits, session, scopes } = markedPr(t, 5);
  // Scope order: head (ends at c4), c0, c1, c2, c3, c4. The first four held;
  // c3's own diff must wait for one of them.
  const held = [commits[4]!, commits[0]!, commits[1]!, commits[2]!].map((oid) =>
    installGitBarrier(t, scopeDiffOf(oid)),
  );
  const fifth = installGitCallSpy(t, scopeDiffOf(commits[3]!));
  const prepared = prefetchLineMaps(session, scopes, [], "shown");
  try {
    for (const barrier of held) await barrier.captured();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(fifth.count(), 0, "a fifth scope started beside four running");
  } finally {
    for (const barrier of held) barrier.release();
    await prepared.catch(() => {});
  }
});

void test("after the prefetch, projecting every scope asks git for no line map", async (t) => {
  const { session, scopes } = markedPr(t, 5);
  await prefetchLineMaps(session, scopes, [], "shown");
  const lineMaps = installGitCallSpy(t, '*"-U0"*');
  for (const scope of scopes) await projectMarks(session, scope, "shown");
  assert.equal(lineMaps.count(), 0, "projection spawned a line-map read the prefetch missed");
});

void test("line maps are read at most eight at once", async (t) => {
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-prefetch-maps-state-");
  const root = initRepo(t, "purr-prefetch-maps-");
  const files = Array.from({ length: 10 }, (_, i) => `f${i}.txt`);
  let base = "";
  for (const file of files) base = commitFile(root, file, `a ${file}\nb\nc\n`, `base ${file}`).oid;
  // The first commit's blobs carry the marks; the second rewrites every file,
  // so placing them at head needs ten distinct line maps.
  const marked: Mark[] = [];
  let c0 = "";
  for (const [i, file] of files.entries()) {
    const at = commitFile(root, file, `a v0 ${file}\nb\nc\n`, `c0 ${file}`);
    c0 = at.oid;
    marked.push({
      id: `m${i}`,
      oldBlob: "0000000000000000000000000000000000000000",
      newBlob: at.blob,
      oldRange: null,
      newRange: [1, 3],
      markedAt: "",
      path: file,
    });
  }
  const targets: string[] = [];
  let c1 = "";
  for (const file of files) {
    const at = commitFile(root, file, `a v1 ${file}\nb\nc\n`, `c1 ${file}`);
    c1 = at.oid;
    targets.push(at.blob);
  }
  for (const mark of marked) mark.markedAt = c0;
  const session: Session = sessionFor(root, [base, c0, c1], {
    collapsed: [],
    notes: [],
    marks: marked,
    acks: [],
  });
  const held = targets.map((blob) => installGitBarrier(t, `*"-U0"*" ${blob}"`));
  const reads = installGitCallSpy(t, '*"-U0"*');
  const prepared = prefetchLineMaps(session, [undefined], [], "shown");
  try {
    for (let i = 0; i < 3000 && reads.count() < 8; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(reads.count(), 8, "line-map reads running at once");
  } finally {
    for (const barrier of held) barrier.release();
    await prepared.catch(() => {});
  }
});
