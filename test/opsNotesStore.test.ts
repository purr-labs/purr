import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  OPS_NOTES_REF,
  createRepoBlobStore,
  createWasmGrammarProvider,
  executeOpInWorktree,
  hashObjectWrite,
  readBundleFromNotes,
  rewriteOpsAfterCommits,
  sealWorktreeCommit,
  stitchOpsForSpan,
  syncNotesWithRemote,
} from "@purr/ops";
import { getBuilderEnv } from "./helpers/fixtureGit.ts";
import { tmpDir } from "./helpers/tmp.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: getBuilderEnv({ fixedIdentity: true }),
  }).trim();

const initBaseRepo = (dir: string, files: Record<string, string>): string => {
  git(dir, "init", "-q", "-b", "main");
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "initial");
  return git(dir, "rev-parse", "HEAD");
};

const grammarsPromise = createWasmGrammarProvider();

void test("notesStore: seals wip.json into refs/notes/ops with zero working-tree or commit-message changes", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-seal-");
  initBaseRepo(repo, {
    "a.ts": "export function run(Session: string) {\n  return Session;\n}\n",
  });

  const opRes = await executeOpInWorktree(
    repo,
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "Lease",
      targets: [{ path: "a.ts" }],
    },
    grammars,
  );
  assert.equal(opRes.ok, true);

  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "plain user commit message");
  const commitMsg = git(repo, "log", "-1", "--pretty=%B");
  assert.equal(commitMsg, "plain user commit message");

  const headOid = git(repo, "rev-parse", "HEAD");
  const sealRes = await sealWorktreeCommit(repo, headOid);
  assert.ok(sealRes);
  assert.equal(git(repo, "status", "--porcelain"), "");
  assert.equal(git(repo, "log", "-1", "--pretty=%B"), "plain user commit message");

  const loaded = await readBundleFromNotes(repo, OPS_NOTES_REF, sealRes.bundleOid);
  assert.ok(loaded);
  assert.equal(loaded.steps.length, 1);
  assert.equal(loaded.steps[0]!.op.kind, "rename_id");
});

void test("notesStore: intermediate blobs not in any commit tree remain reachable via refs/notes/ops:blobs/ after git gc --prune=now", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-gc-");
  initBaseRepo(repo, {
    "a.ts":
      "export function f(Session: string) {\n  return Session;\n}\nexport function helper() {\n  return 1;\n}\n",
  });

  // Op 1 creates intermediate blob B1
  const r1 = await executeOpInWorktree(
    repo,
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "Lease",
      targets: [{ path: "a.ts" }],
    },
    grammars,
  );
  assert.equal(r1.ok, true);
  if (!r1.ok) return;
  const intermediateOid = r1.step.outputs["a.ts"]!;

  // Op 2 overwrites a.ts -> B2, so B1 is not in HEAD or HEAD^!
  const r2 = await executeOpInWorktree(
    repo,
    {
      kind: "delete_span",
      path: "a.ts",
      range: [4, 6],
    },
    grammars,
  );
  assert.equal(r2.ok, true);

  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "two ops in one commit");
  const sealRes = await sealWorktreeCommit(repo, "HEAD");
  assert.ok(sealRes);

  // Expire reflogs and prune aggressively
  git(repo, "reflog", "expire", "--expire=now", "--all");
  git(repo, "gc", "--prune=now", "--quiet");

  // Intermediate blob must still exist in the object database!
  const type = git(repo, "cat-file", "-t", intermediateOid);
  assert.equal(type, "blob");

  const fanoutPath = `blobs/${intermediateOid.slice(0, 2)}/${intermediateOid}`;
  const treeEntry = git(repo, "ls-tree", OPS_NOTES_REF, fanoutPath);
  assert.ok(treeEntry.includes(intermediateOid));
});

void test("stitch: 3 sequential commits (Move -> Rename -> Delete) squashed into 1 commit with rewritten message and unrelated main commits still reconstructs and verifies all 3 ops", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-squash-");
  const baseCommit = initBaseRepo(repo, {
    "a.ts": [
      "export function keep(Session: string) {",
      "  return Session;",
      "}",
      "export function movedFn() {",
      "  return 42;",
      "}",
      "export function deadFn() {",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
    "main_only.ts": "export const v = 1;\n",
  });

  git(repo, "checkout", "-qb", "feature");

  // Commit 1: Move movedFn -> moved.ts
  await executeOpInWorktree(
    repo,
    {
      kind: "move_span",
      srcPath: "a.ts",
      srcRange: [4, 6],
      dstPath: "moved.ts",
      dstInsertLine: 1,
    },
    grammars,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c1 move");
  await sealWorktreeCommit(repo, "HEAD");

  // Commit 2: Rename Session -> Lease
  await executeOpInWorktree(
    repo,
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "Lease",
      targets: [{ path: "a.ts" }],
    },
    grammars,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c2 rename");
  await sealWorktreeCommit(repo, "HEAD");

  // Commit 3: Delete deadFn (now lines 4..6 in a.ts)
  await executeOpInWorktree(
    repo,
    {
      kind: "delete_span",
      path: "a.ts",
      range: [4, 6],
    },
    grammars,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "c3 delete");
  await sealWorktreeCommit(repo, "HEAD");

  const finalAText = readFileSync(join(repo, "a.ts"), "utf8");
  const finalMovedText = readFileSync(join(repo, "moved.ts"), "utf8");

  // Advance main on unrelated file and create a GitHub-style Squash-and-Merge commit with brand-new message
  git(repo, "checkout", "-q", "main");
  writeFileSync(join(repo, "main_only.ts"), "export const v = 2;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "unrelated main commit");
  const mainParent = git(repo, "rev-parse", "HEAD");

  // Delete feature branch so only the squashed commit + refs/notes/ops remain
  git(repo, "branch", "-D", "feature");
  writeFileSync(join(repo, "a.ts"), finalAText);
  writeFileSync(join(repo, "moved.ts"), finalMovedText);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "Squashed PR #42 (#42)\n\nCompletely rewritten PR body");
  const squashedCommit = git(repo, "rev-parse", "HEAD");
  void baseCommit;

  const stitched = await stitchOpsForSpan(
    repo,
    mainParent,
    squashedCommit,
    createRepoBlobStore(repo),
    grammars,
  );
  assert.equal(stitched.verified, true);
  assert.equal(stitched.verifiedSteps.length, 3);
  assert.equal(stitched.residuals.length, 0);
  assert.deepEqual(
    stitched.verifiedSteps.map((s) => s.step.op.kind),
    ["move_span", "rename_id", "delete_span"],
  );
});

void test("stitch: post-rewrite re-anchors RenameIdentifier when git rebase merges an upstream change in the same file", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-rebase-");
  initBaseRepo(repo, {
    "srv.ts": [
      "export function first(Session: string) {",
      "  return Session;",
      "}",
      "",
      "export function tail() {",
      "  return 1;",
      "}",
      "",
    ].join("\n"),
  });

  git(repo, "checkout", "-qb", "feature");
  await executeOpInWorktree(
    repo,
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "Lease",
      targets: [{ path: "srv.ts" }],
    },
    grammars,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "rename Session -> Lease");
  const oldCommit = git(repo, "rev-parse", "HEAD");
  await sealWorktreeCommit(repo, oldCommit);

  // Upstream main edits tail() in the same file srv.ts
  git(repo, "checkout", "-q", "main");
  writeFileSync(
    join(repo, "srv.ts"),
    [
      "export function first(Session: string) {",
      "  return Session;",
      "}",
      "",
      "export function tail() {",
      "  return 99;",
      "}",
      "",
    ].join("\n"),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "upstream tail edit");
  const upstreamMain = git(repo, "rev-parse", "HEAD");

  git(repo, "checkout", "-q", "feature");
  git(repo, "rebase", "main");
  const newCommit = git(repo, "rev-parse", "HEAD");
  assert.notEqual(newCommit, oldCommit);

  await rewriteOpsAfterCommits(repo, [{ oldCommit, newCommit }], grammars);

  const stitched = await stitchOpsForSpan(
    repo,
    upstreamMain,
    newCommit,
    createRepoBlobStore(repo),
    grammars,
  );
  assert.equal(stitched.verified, true);
  assert.equal(stitched.verifiedSteps.length, 1);
  assert.equal(stitched.verifiedSteps[0]!.step.op.kind, "rename_id");
  assert.equal(stitched.residuals.length, 0);
});

void test("stitch: recipe fallback verifies RenameIdentifier after a simulated Web-UI rebase without local hooks", async (t) => {
  const grammars = await grammarsPromise;
  const repo = tmpDir(t, "purr-ops-recipe-");
  initBaseRepo(repo, {
    "srv.ts": [
      "export function first(Session: string) {",
      "  return Session;",
      "}",
      "",
      "export function tail() {",
      "  return 1;",
      "}",
      "",
    ].join("\n"),
  });

  git(repo, "checkout", "-qb", "feature");
  await executeOpInWorktree(
    repo,
    {
      kind: "rename_id",
      oldName: "Session",
      newName: "Lease",
      targets: [{ path: "srv.ts" }],
    },
    grammars,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "rename Session -> Lease");
  await sealWorktreeCommit(repo, "HEAD");

  // Upstream edits tail() in srv.ts
  git(repo, "checkout", "-q", "main");
  writeFileSync(
    join(repo, "srv.ts"),
    [
      "export function first(Session: string) {",
      "  return Session;",
      "}",
      "",
      "export function tail() {",
      "  return 2;",
      "}",
      "",
    ].join("\n"),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "upstream tail edit");
  const upstreamMain = git(repo, "rev-parse", "HEAD");

  // Simulate Web-UI Rebase and Merge WITHOUT running post-rewrite hook!
  git(repo, "checkout", "-q", "feature");
  git(repo, "rebase", "main");
  const rebasedCommit = git(repo, "rev-parse", "HEAD");

  const stitched = await stitchOpsForSpan(
    repo,
    upstreamMain,
    rebasedCommit,
    createRepoBlobStore(repo),
    grammars,
  );
  assert.equal(stitched.verified, true);
  assert.equal(stitched.verifiedSteps.length, 1);
  assert.equal(stitched.verifiedSteps[0]!.step.op.kind, "rename_id");
  assert.equal(stitched.residuals.length, 0);
});

void test("notesStore: two concurrent clones pushing disjoint bundles union-merge refs/notes/ops without conflict or working-tree touch", async (t) => {
  const grammars = await grammarsPromise;
  const root = tmpDir(t, "purr-ops-sync-");
  const bare = join(root, "origin.git");
  const cloneA = join(root, "cloneA");
  const cloneB = join(root, "cloneB");
  mkdirSync(bare, { recursive: true });
  git(bare, "init", "--bare", "-q", "-b", "main");

  const seed = join(root, "seed");
  mkdirSync(seed, { recursive: true });
  initBaseRepo(seed, {
    "a.ts": "export function fnA(OldA: number) { return OldA; }\n",
    "b.ts": "export function fnB(OldB: number) { return OldB; }\n",
  });
  git(seed, "remote", "add", "origin", bare);
  git(seed, "push", "-q", "-u", "origin", "main");

  git(root, "clone", "-q", bare, cloneA);
  git(root, "clone", "-q", bare, cloneB);

  // Clone A does op on a.ts and seals + syncs
  await executeOpInWorktree(
    cloneA,
    { kind: "rename_id", oldName: "OldA", newName: "NewA", targets: [{ path: "a.ts" }] },
    grammars,
  );
  git(cloneA, "add", "-A");
  git(cloneA, "commit", "-qm", "cloneA op");
  const sealA = await sealWorktreeCommit(cloneA, "HEAD");
  assert.ok(sealA);

  // Clone B concurrently does disjoint op on b.ts and seals
  await executeOpInWorktree(
    cloneB,
    { kind: "rename_id", oldName: "OldB", newName: "NewB", targets: [{ path: "b.ts" }] },
    grammars,
  );
  git(cloneB, "add", "-A");
  git(cloneB, "commit", "-qm", "cloneB op");
  const sealB = await sealWorktreeCommit(cloneB, "HEAD");
  assert.ok(sealB);

  // Clone A syncs first, then Clone B syncs (unrelated histories -> union merge!)
  await syncNotesWithRemote(cloneA, "origin");
  await syncNotesWithRemote(cloneB, "origin");
  await syncNotesWithRemote(cloneA, "origin");

  assert.equal(git(cloneA, "status", "--porcelain"), "");
  assert.equal(git(cloneB, "status", "--porcelain"), "");

  // Both bundles must exist on origin and in both clones!
  const bundleAOnB = await readBundleFromNotes(cloneB, OPS_NOTES_REF, sealA.bundleOid);
  const bundleBOnA = await readBundleFromNotes(cloneA, OPS_NOTES_REF, sealB.bundleOid);
  assert.ok(bundleAOnB);
  assert.ok(bundleBOnA);

  // Unused imports check
  void hashObjectWrite;
});
