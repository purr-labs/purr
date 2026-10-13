// Commit shapes build a few commits at once (one refresh pays for the PR's
// commits in rounds, not one by one), in the PR's order, off one parent read.
// `src/git.ts` captures `promisify(execFile)` on load, so the counting shim is
// installed first and every `src/` import below is dynamic. Node only
// (`*.node.test.ts`): Bun's built-ins do not reflect the patched exports,
// so every count would pass for the wrong reason.

import assert from "node:assert/strict";
import cp, { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { installGitBarrier } from "./helpers/gitBarrier.ts";
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { sessionFor } from "./helpers/sinceScenarios.ts";
import { tmpDir } from "./helpers/tmp.ts";

const spawned: string[] = [];
const count = (cmd: unknown, args: unknown): void => {
  if (cmd === "git") spawned.push(Array.isArray(args) ? args.join(" ") : "");
};
type Callable = ((...args: unknown[]) => unknown) & { [promisify.custom]?: Callable };
for (const name of ["spawnSync", "execFileSync", "execFile", "spawn"] as const) {
  // oxlint-disable-next-line no-unsafe-type-assertion -- counting shim over the builtin
  const original = cp[name] as Callable;
  const shim: Callable = function (this: unknown, cmd: unknown, ...rest: unknown[]) {
    count(cmd, rest[0]);
    return original.call(this, cmd, ...rest);
  };
  const custom = original[promisify.custom];
  if (custom) {
    shim[promisify.custom] = function (this: unknown, cmd: unknown, ...rest: unknown[]) {
      count(cmd, rest[0]);
      return custom.call(this, cmd, ...rest);
    };
  }
  // oxlint-disable-next-line no-unsafe-type-assertion -- counting shim over the builtin
  (cp as unknown as Record<string, unknown>)[name] = shim;
}
syncBuiltinESMExports();

delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;
delete process.env.GIT_INDEX_FILE;

const { commitShapes, warmMergeCommits } = await import("../src/review.ts");
const { parentEntryOf, parentMapOf } = await import("../src/parentMap.ts");
const { advanceHistoryGeneration } = await import("../src/historyGeneration.ts");

const PARENTS_READ = "rev-list --no-walk=unsorted --parents --stdin";

/** A commit's own file list: the call `buildCommitShapes` makes per commit, ending in its oid. */
const nameStatusOf = (oid: string): string => `*"diff --name-status -z -M "*" ${oid}"`;

/** A PR of `n` plain commits, each touching its own file. */
const linearPr = (t: TestContext, n: number) => {
  const dir = tmpDir(t, "purr-shape-pool-");
  const sh = (c: string): string =>
    execFileSync("/bin/sh", ["-c", c], { cwd: dir, encoding: "utf8" }).trim();
  sh("git init -q -b main");
  writeFileSync(join(dir, "base.txt"), "base\n");
  sh("git add -A && git -c user.email=t@t -c user.name=t commit -qm base");
  const base = sh("git rev-parse HEAD");
  const commits: string[] = [];
  for (let i = 0; i < n; i += 1) {
    appendFileSync(join(dir, `f${i}.txt`), `change ${i}\n`);
    sh(`git add -A && git -c user.email=t@t -c user.name=t commit -qm 'c${i}'`);
    commits.push(sh("git rev-parse HEAD"));
  }
  const session = sessionFor(dir, { base, head: commits.at(-1)! }, []);
  session.pr = { ...session.pr, commits: commits.map((oid) => ({ oid })) };
  return { commits, session };
};

/** Whether `oid`'s own numstat — the step after its file list — has been spawned. */
const numstatStartedFor = (oid: string): boolean =>
  spawned.some((args) => args.includes("diff --numstat -z -M ") && args.endsWith(` ${oid}`));

/** Whether `spawned` holds a call matching the glob's literal parts for `oid`. */
const startedFor = (oid: string): boolean =>
  spawned.some((args) => args.includes("diff --name-status -z -M ") && args.endsWith(` ${oid}`));

void test("a later commit's shape starts while an earlier commit's git is still out, and the PR's order holds", async (t) => {
  const dir = tmpDir(t, "purr-shape-pool-merge-");
  const p2 = buildShapes(dir).p2;
  const commits = [p2.change1, p2.change2, p2.merge, p2.change3];
  const session = sessionFor(dir, { base: p2.base, head: p2.change3 }, []);
  session.pr = { ...session.pr, commits: commits.map((oid) => ({ oid })) };
  await warmMergeCommits(session);
  const first = installGitBarrier(t, nameStatusOf(p2.change1));
  const last = installGitBarrier(t, nameStatusOf(p2.change3));
  const shapes = commitShapes(session);
  try {
    await first.captured();
    // The first commit is held: the last one starting proves they overlap.
    await last.captured();
    // The last commit gets further first — on to its numstat, after the file
    // list — and the shapes still come back in PR order.
    last.release();
    for (let i = 0; i < 3000 && !numstatStartedFor(p2.change3); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(numstatStartedFor(p2.change3), "the last commit moved on while the first was held");
  } finally {
    // Released here, not left to `t.after`: the barrier's directory is removed
    // before its own release runs, which would strand a held git.
    first.release();
    last.release();
    // And the build is let finish before the test's directories go: a git
    // spawned through a removed barrier would never return.
    await shapes.catch(() => {});
  }
  assert.deepEqual(
    (await shapes).map((shape) => shape.oid),
    commits,
  );
});

void test("commit shapes run at most four commits at once", async (t) => {
  const { commits, session } = linearPr(t, 6);
  const held = commits.slice(0, 4).map((oid) => installGitBarrier(t, nameStatusOf(oid)));
  const shapes = commitShapes(session);
  try {
    for (const barrier of held) await barrier.captured();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(startedFor(commits[4]!), false, "a fifth commit started beside four running");
  } finally {
    for (const barrier of held) barrier.release();
    await shapes.catch(() => {});
  }
  assert.deepEqual(
    (await shapes).map((shape) => shape.oid),
    commits,
  );
});

void test("a session's commit shapes read the PR's parents once, not once per worker", async (t) => {
  const { session } = linearPr(t, 6);
  const start = spawned.length;
  await commitShapes(session);
  const reads = spawned.slice(start).filter((args) => args.includes(PARENTS_READ));
  assert.equal(reads.length, 1, reads.join(" | "));
});

void test("parent reads asked together under one history generation share one git read", async (t) => {
  const { commits, session } = linearPr(t, 4);
  const readsDuring = async (fn: () => Promise<unknown>): Promise<number> => {
    const start = spawned.length;
    await fn();
    return spawned.slice(start).filter((args) => args.includes(PARENTS_READ)).length;
  };
  assert.equal(
    await readsDuring(() => Promise.all(commits.map(() => parentMapOf(session)))),
    1,
    "a fresh session's first readers",
  );
  // A history change mid-build (a deepen finishing, a fetch) makes the map
  // stale for every worker at once: they re-read it together, once.
  advanceHistoryGeneration(session);
  assert.equal(
    await readsDuring(() => Promise.all(commits.map((oid) => parentEntryOf(session, oid)))),
    1,
    "readers after the history changed",
  );
});

void test("a commit git cannot read fails the build, and the next ask builds again", async (t) => {
  const { commits, session } = linearPr(t, 3);
  const missing = "0".repeat(40);
  session.pr = {
    ...session.pr,
    commits: [commits[0]!, missing, commits[2]!].map((oid) => ({ oid })),
  };
  await assert.rejects(commitShapes(session));
  session.pr = { ...session.pr, commits: commits.map((oid) => ({ oid })) };
  assert.deepEqual(
    (await commitShapes(session)).map((shape) => shape.oid),
    commits,
  );
});
