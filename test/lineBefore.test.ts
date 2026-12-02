// "Blame before this change" (design 2026-10-03 Part 4): where a line of a
// commit was in that commit's parent.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { createCorrespondenceService } from "../src/correspondenceService.ts";
import { shallowRoots, standardBlame } from "../src/git.ts";
import { lineBefore, LineBeforeInputError, type StepContext } from "../src/lineHistory.ts";
import {
  filler,
  historyRepo,
  skipIfGitFetchesRegardless,
  partialClone,
} from "./helpers/historyFixtures.ts";
import { tmpDir } from "./helpers/tmp.ts";

const contextFor = async (t: TestContext, dir: string): Promise<StepContext> => {
  const correspond = createCorrespondenceService({ budgetMs: 5000 });
  t.after(() => correspond.terminate());
  return {
    dir,
    deep: false,
    prCommits: new Set(),
    ignored: new Set(),
    shallowRoots: await shallowRoots(dir),
    signal: new AbortController().signal,
    deadline: Date.now() + 60_000,
    correspond,
  };
};

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;

void test("an edited line is likely its parent's line, across a rename", async (t) => {
  const repo = historyRepo(t);
  const body = filler("b", 6);
  const a = repo.commit({ "old.ts": lines(...body) }, "a");
  repo.git("mv", "old.ts", "new.ts");
  const edited = [...body];
  edited[3] = 'const bValue3 = computeSomethingElse(3, "b");';
  const c = repo.commit({ "new.ts": lines(...edited) }, "rename and edit");
  assert.deepEqual(await lineBefore(await contextFor(t, repo.root), c, "new.ts", 4), {
    kind: "likely",
    parent: a,
    path: "old.ts",
    line: 4,
    confidence: "likely",
    shape: "line",
  });
});

void test("an unchanged line is carried by the hunks above it", async (t) => {
  const repo = historyRepo(t);
  const a = repo.commit(
    { "f.ts": lines("one();", "two();", "three();", "four();", "five();", "six();", "seven();") },
    "a",
  );
  const c = repo.commit(
    {
      "f.ts": lines(
        "zero();",
        "zero2();",
        "one();",
        "two();",
        "three(3);",
        "four();",
        "five();",
        "six();",
        "seven();",
      ),
    },
    "insert two lines, edit three",
  );
  const result = await lineBefore(await contextFor(t, repo.root), c, "f.ts", 6);
  assert.deepEqual(result, {
    kind: "exact",
    parent: a,
    path: "f.ts",
    line: 4,
    confidence: "exact",
  });
});

void test("a rewritten line with no accepted match is the nearest line", async (t) => {
  const repo = historyRepo(t);
  const a = repo.commit({ "f.ts": lines("keep();", "fetchData(alpha);", "end();") }, "a");
  const c = repo.commit({ "f.ts": lines("keep();", "renderWidget();", "end();") }, "rewrite");
  assert.deepEqual(await lineBefore(await contextFor(t, repo.root), c, "f.ts", 2), {
    kind: "nearest",
    parent: a,
    path: "f.ts",
    line: 2,
  });
});

void test("a line of a file the commit created, of a root, and of a shallow root is unavailable", async (t) => {
  const repo = historyRepo(t);
  const root = repo.commit({ "f.ts": lines("one();") }, "root");
  const c = repo.commit({ "g.ts": lines("new();") }, "add g");
  const ctx = await contextFor(t, repo.root);
  assert.deepEqual(await lineBefore(ctx, c, "g.ts", 1), { kind: "none", reason: "created" });
  assert.deepEqual(await lineBefore(ctx, root, "f.ts", 1), { kind: "none", reason: "root" });
  const clone = join(tmpDir(t, "purr-line-before-shallow-"), "c");
  execFileSync("git", ["clone", "-q", "--no-local", "--depth=1", repo.root, clone]);
  assert.deepEqual(await lineBefore(await contextFor(t, clone), c, "f.ts", 1), {
    kind: "none",
    reason: "shallow",
  });
});

void test("a merge's line comes from the first parent that has the file, as blame says", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "base.ts": lines("base();") }, "base");
  repo.git("checkout", "-q", "-b", "side");
  const side = repo.commit({ "f.ts": lines("keep();", "fetchData(alpha);", "end();") }, "side");
  repo.git("checkout", "-q", "main");
  repo.commit({ "other.ts": lines("other();") }, "main");
  repo.git("merge", "-q", "--no-commit", "side");
  // An evil merge: edits the file only the second parent has.
  const merge = repo.commit(
    { "f.ts": lines("keep();", "fetchData(alpha, beta);", "end();") },
    "merge",
  );
  const previous = repo
    .git("blame", "--porcelain", "-L", "2,2", merge, "--", "f.ts")
    .split("\n")
    .find((row) => row.startsWith("previous "));
  assert.equal(previous, `previous ${side} f.ts`);
  assert.deepEqual(await lineBefore(await contextFor(t, repo.root), merge, "f.ts", 2), {
    kind: "likely",
    parent: side,
    path: "f.ts",
    line: 2,
    confidence: "likely",
    shape: "line",
  });
});

void test("a comparison out of time is a pause to retry, never a nearest line", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": lines("keep();", "fetchData(alpha);", "end();") }, "a");
  const c = repo.commit({ "f.ts": lines("keep();", "renderWidget();", "end();") }, "rewrite");
  const ctx = await contextFor(t, repo.root);
  const slow = createCorrespondenceService({ budgetMs: 0 });
  t.after(() => slow.terminate());
  assert.deepEqual(await lineBefore({ ...ctx, correspond: slow }, c, "f.ts", 2), {
    kind: "retry",
    reason: "paused",
  });
  // Waiting behind other comparisons counts against the deadline too.
  const stuck = {
    run: (_input: unknown, signal?: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    terminate: () => Promise.resolve(),
  };
  // AbortSignal.timeout doesn't hold the event loop open; a server does.
  const server = setTimeout(() => {}, 10_000);
  t.after(() => clearTimeout(server));
  const started = Date.now();
  assert.deepEqual(
    await lineBefore({ ...ctx, correspond: stuck, deadline: Date.now() + 300 }, c, "f.ts", 2),
    { kind: "retry", reason: "paused" },
  );
  assert.ok(Date.now() - started < 5000);
});

void test("a binary change has no lines to follow", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.bin": "\0one\ntwo\n" }, "a");
  const c = repo.commit({ "f.bin": "\0unrelated\nxxx\n" }, "replace");
  assert.deepEqual(await lineBefore(await contextFor(t, repo.root), c, "f.bin", 2), {
    kind: "none",
    reason: "binary",
  });
});

// Partial clones: whether an object is missing is asked of git, never read off
// a message (git 2.45+ reports a missing blob as a path that isn't there).

const UNAVAILABLE = { kind: "retry", reason: "unavailable" };

void test("an object the clone doesn't have is a retry, as in a line's history", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  repo.commit({ "f.ts": lines("keep();", "fetchData(alpha);") }, "a");
  const c = repo.commit({ "f.ts": lines("keep();", "fetchData(beta);") }, "edit");
  const clone = partialClone(t, repo);
  assert.deepEqual(await lineBefore(await contextFor(t, clone), c, "f.ts", 2), UNAVAILABLE);
});

void test("a file the selected commit didn't change, its blob not downloaded, is a retry", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  repo.commit({ "route1.ts": lines("one();", "two();") }, "a");
  const head = repo.commit({ "other.ts": lines("other();") }, "b");
  const clone = partialClone(t, repo);
  assert.deepEqual(await lineBefore(await contextFor(t, clone), head, "route1.ts", 2), UNAVAILABLE);
});

void test("in a partial clone, a path the commit doesn't have is still a bad request", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  repo.commit({ "deleted.ts": lines("gone();") }, "a");
  repo.commit({ "route1.ts": lines("one();") }, "b");
  const c = repo.commit({ "route1.ts": lines("one(1);"), "deleted.ts": null }, "c");
  const lacked = repo.git("rev-parse", `${c}:route1.ts`);
  const clone = partialClone(t, repo);
  const ctx = await contextFor(t, clone);
  // Never there; deleted (its blob still in history); a pathspec pattern
  // matching a file that is there; named after a blob the clone lacks, which
  // git echoes in its message.
  for (const path of ["nope.ts", "deleted.ts", "route[1].ts", "route?.ts", `assets/${lacked}.js`]) {
    await assert.rejects(lineBefore(ctx, c, path, 1), LineBeforeInputError, path);
  }
});

void test("in a partial clone, a submodule or a file's child is a bad request", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  // An unpopulated submodule (its directory empty), in both commits so the
  // parent's read can't settle it either.
  repo.git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},module`);
  mkdirSync(join(repo.root, "module"));
  repo.commit({ "source.ts": lines("one();") }, "a");
  const c = repo.commit({ "source.ts": lines("one(1);") }, "b");
  const clone = partialClone(t, repo);
  const ctx = await contextFor(t, clone);
  // A submodule has no file to blame, and neither a submodule nor a file
  // (its blob not downloaded) can hold a child: no fetch changes that.
  for (const path of ["module", "module/nested.ts", "source.ts/nested.ts"]) {
    await assert.rejects(lineBefore(ctx, c, path, 1), LineBeforeInputError, path);
  }
});

void test("a directory requested as a file is a bad request, its tree held or not", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  repo.commit({ "dir/file.ts": lines("one();") }, "a");
  const c = repo.commit({ "dir/file.ts": lines("one(1);") }, "b");
  // tree:1 holds the root tree, not dir's; blob:none holds every tree.
  for (const filter of ["tree:1", "blob:none"]) {
    const clone = partialClone(t, repo, { filter });
    await assert.rejects(
      lineBefore(await contextFor(t, clone), c, "dir", 1),
      LineBeforeInputError,
      filter,
    );
  }
});

void test("a checked-out clone without the parent's trees is a retry", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  repo.commit({ "f.ts": lines("one();", "two();"), "sub/g.ts": lines("g();") }, "a");
  const c = repo.commit({ "f.ts": lines("one(1);", "two();") }, "b");
  const clone = partialClone(t, repo, { filter: "tree:0", checkout: true });
  assert.deepEqual(await lineBefore(await contextFor(t, clone), c, "f.ts", 1), UNAVAILABLE);
});

void test("a clone without the commit's trees is a retry, not a missing file", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  repo.commit({ "sub/file.ts": lines("one();", "two();") }, "a");
  const c = repo.commit({ "sub/file.ts": lines("one();", "two(2);") }, "b");
  const clone = partialClone(t, repo, { filter: "tree:0" });
  assert.deepEqual(await lineBefore(await contextFor(t, clone), c, "sub/file.ts", 2), UNAVAILABLE);
});

void test("the blame gutter and line-before name the same reason a line has no earlier version", async (t) => {
  const repo = historyRepo(t);
  const root = repo.commit({ "f.ts": lines("one();") }, "root");
  const created = repo.commit({ "g.ts": lines("new();") }, "add g");
  const ctx = await contextFor(t, repo.root);
  for (const [commit, path, reason] of [
    [root, "f.ts", "root"],
    [created, "g.ts", "created"],
  ] as const) {
    const blamed = (
      await standardBlame(repo.root, commit, path, { from: 1, to: 1 }, { ignoreRevs: false })
    ).lines[0];
    assert.equal(blamed?.noEarlier, reason);
    assert.deepEqual(await lineBefore(ctx, commit, path, 1), { kind: "none", reason });
  }
});

void test("a merge line inherited unchanged from the second parent is that parent's, though both have the file", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": lines("keep();", "fetchData(alpha);", "end();") }, "root");
  repo.git("checkout", "-q", "-b", "side");
  const side = repo.commit(
    { "f.ts": lines("keep();", "fetchData(alpha, beta);", "end();") },
    "side",
  );
  repo.git("checkout", "-q", "main");
  repo.commit({ "other.ts": lines("other();") }, "main");
  repo.git("merge", "-q", "--no-commit", "side");
  const merge = repo.commit({}, "merge");
  assert.deepEqual(await lineBefore(await contextFor(t, repo.root), merge, "f.ts", 2), {
    kind: "exact",
    parent: side,
    path: "f.ts",
    line: 2,
    confidence: "exact",
  });
});

void test("a copied file's line has no earlier version: line-before never searches for copies", async (t) => {
  const repo = historyRepo(t);
  const body = filler("b", 6);
  repo.commit({ "f.ts": lines(...body) }, "a");
  const copy = repo.commit({ "g.ts": lines(...body) }, "copy");
  assert.deepEqual(await lineBefore(await contextFor(t, repo.root), copy, "g.ts", 3), {
    kind: "none",
    reason: "created",
  });
});
