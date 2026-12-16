// Behavioral ports from github/gh-stack, pinned for reproducibility:
// https://github.com/github/gh-stack/tree/80b6d6e910cc1b7eaa26b961d7721ade21084fed
// Purr has no local stack catalog or reflog. GitHub timeline events supply
// the old parent, and we check the published refs and trees directly.
/*
MIT License

Copyright GitHub, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { answerHistory, rewrite, stackFixture } from "./helpers/stackFixture.ts";
import { tmpDir } from "./helpers/tmp.ts";

// cmd/rebase_test.go, setupAmendedParentRepo and assertIssue250History.
// Keep a child whose patch will apply cleanly even if a naive replay
// mistakenly adds the old parent's file back.
async function amendedParent(t: TestContext) {
  const fixture = await stackFixture(t);
  const { git, commit, dir, layers } = fixture;
  git("switch", "-q", "lower");
  git("reset", "--hard", "main");
  const oldParent = commit("old-parent.txt", "old parent");
  git("switch", "-q", "upper");
  git("reset", "--hard", "lower");
  layers[1]!.headOid = commit("child.txt", "child commit");
  git("switch", "-q", "lower");
  git("rm", "old-parent.txt");
  writeFileSync(join(dir, "new-parent.txt"), "new parent");
  git("add", "new-parent.txt");
  git("commit", "--amend", "-qm", "parent amended");
  const newParent = git("rev-parse", "lower");
  layers[0]!.headOid = newParent;
  git("switch", "-q", "main");
  return { ...fixture, oldParent, newParent };
}

// TestIntegration_AmendedParentRecoversCorruptedBase
void test("gh-stack #250: an amended parent replaces its old file without duplicating the parent", async (t) => {
  const { git, gh, run, oldParent, newParent } = await amendedParent(t);
  answerHistory(gh, "PR2", rewrite(oldParent, newParent));
  assert.deepEqual(await run(), [2]);
  assert.equal(git("log", "--format=%s", "main..upper"), "child commit\nparent amended");
  assert.equal(git("merge-base", "upper", newParent), newParent);
  assert.notEqual(git("merge-base", "upper", oldParent), oldParent);
  assert.equal(git("ls-tree", "--name-only", "upper", "old-parent.txt"), "");
  assert.equal(git("show", "upper:new-parent.txt"), "new parent");
  assert.equal(git("show", "upper:child.txt"), "child commit");
});

// TestIntegration_AmendedParentWithoutForkPointFailsSafely
void test("gh-stack #250: no recoverable fork point leaves both branches alone", async (t) => {
  const { git, run, newParent, layers, pushes } = await amendedParent(t);
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 2 });
  assert.equal(git("rev-parse", "lower"), newParent);
  assert.equal(git("rev-parse", "upper"), layers[1]!.headOid);
  assert.deepEqual(pushes, []);
});

// cmd/rebase_test.go, TestRebase_CascadeRebase
void test("gh-stack: each of three layers lands directly on the rewritten parent", async (t) => {
  const { git, run, layers, commit, trunk } = await stackFixture(t);
  git("switch", "-qc", "third", "upper");
  const headOid = commit("last", "third");
  git("switch", "-q", "main");
  layers.push({
    number: 3,
    changeId: "PR3",
    headName: "third",
    baseName: "upper",
    headOid,
    historyDepth: 2,
  });
  assert.deepEqual(await run(), [1, 2, 3]);
  assert.equal(git("rev-parse", "lower^"), trunk);
  assert.equal(git("rev-parse", "upper^"), git("rev-parse", "lower"));
  assert.equal(git("rev-parse", "third^"), git("rev-parse", "upper"));
  assert.equal(git("log", "--format=%s", "main..third"), "third\nchild\nparent");
});

// internal/git/gitops_test.go, TestIntegration_Push_AtomicLeaseRejection (atomic case)
void test("gh-stack: a competing push from a second clone rejects the whole stack", async (t) => {
  const { git, dir, run, lower, transport, pushes } = await stackFixture(t);
  const other = tmpDir(t, "competing-clone-");
  git("clone", "-q", "--branch", "upper", dir, other);
  const remote = (...args: string[]) =>
    execFileSync("git", args, { cwd: other, encoding: "utf8" }).trim();
  remote(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "--allow-empty",
    "-qm",
    "competing update",
  );
  const competing = remote("rev-parse", "HEAD");
  transport.beforeDispatch = () => remote("push", "-q", "origin", "upper");
  await assert.rejects(run(), { code: "head_moved" });
  assert.equal(pushes.length, 1);
  assert.equal(git("rev-parse", "lower"), lower);
  assert.equal(git("rev-parse", "upper"), competing);
});

// internal/git/gitops_test.go, TestIntegration_WorktreeRebasePreservesOtherRefsAndConfig
void test("gh-stack: rebase preserves unrelated refs, dirty files and local Git settings", async (t) => {
  const { git, dir, run, lower, trunk } = await stackFixture(t);
  git("branch", "excluded", "lower");
  git("config", "rebase.updateRefs", "true");
  git("config", "rebase.autoStash", "true");
  writeFileSync(join(dir, "common"), "local edit");
  git("add", "common");
  writeFileSync(join(dir, "unrelated"), "untracked edit");
  const status = git("status", "--porcelain");
  assert.deepEqual(await run(undefined, dir), [1, 2]);
  assert.equal(git("rev-parse", "excluded"), lower);
  assert.equal(git("rev-parse", "HEAD"), trunk);
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(git("status", "--porcelain"), status);
  assert.equal(git("show", ":common"), "local edit");
  assert.equal(readFileSync(join(dir, "unrelated"), "utf8"), "untracked edit");
  assert.equal(git("config", "--get", "rebase.updateRefs"), "true");
  assert.equal(git("config", "--get", "rebase.autoStash"), "true");
});

// cmd/rebase_test.go, TestRebase_ImportedStackAfterParentAdvance.
// The imported child has no recorded fork point and trunk hasn't moved.
void test("gh-stack: importing after a fast-forward replays only the child", async (t) => {
  const { git, commit, run, layers, lower } = await stackFixture(t);
  git("switch", "-q", "lower");
  git("branch", "-f", "main", lower + "^");
  layers[0]!.headOid = commit("parent-extra.txt", "new parent content");
  git("switch", "-q", "upper");
  git("reset", "--hard", lower);
  layers[1]!.headOid = commit("child.txt", "child only");
  git("switch", "-q", "main");
  assert.deepEqual(await run(), [2]);
  assert.equal(git("merge-base", "lower", "upper"), layers[0]!.headOid);
  assert.equal(git("log", "--format=%s", "lower..upper"), "child only");
  assert.equal(git("show", "upper:parent-extra.txt"), "new parent content");
  assert.equal(git("show", "upper:child.txt"), "child only");
});
