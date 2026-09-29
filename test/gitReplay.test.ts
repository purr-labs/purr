// test/gitReplay.test.ts
// The four git primitives the since-review replay stands on (design
// 2026-09-24 §4): object presence, ancestry, an in-memory merge that reports
// clean / conflict / error distinctly, and a by-oid fetch.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { fetchOid, hasObject, isAncestor, mergeTreeWriteTree } from "../src/git.ts";

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();
const commitAll = (cwd: string, message: string): string => {
  sh(cwd, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  return sh(cwd, "git rev-parse HEAD");
};

const repo = (t: Parameters<typeof tmpDir>[0]) => {
  const root = tmpDir(t, "purr-git-replay-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a.txt"), "1\n2\n3\n");
  writeFileSync(join(root, "b.txt"), "x\n");
  const base = commitAll(root, "base");
  return { root, base };
};

void test("hasObject and isAncestor answer from the local object store", (t) => {
  const { root, base } = repo(t);
  writeFileSync(join(root, "a.txt"), "1\n2\n3\n4\n");
  const next = commitAll(root, "next");
  assert.equal(hasObject(next, root), true);
  assert.equal(hasObject("0".repeat(40), root), false);
  assert.equal(isAncestor(base, next, root), true);
  assert.equal(isAncestor(next, base, root), false);
});

void test("mergeTreeWriteTree returns the merged tree for a clean merge", async (t) => {
  const { root, base } = repo(t);
  writeFileSync(join(root, "a.txt"), "1\n2\n3\nours\n");
  const ours = commitAll(root, "ours");
  sh(root, `git checkout -q -b side ${base}`);
  writeFileSync(join(root, "b.txt"), "theirs\n");
  const theirs = commitAll(root, "theirs");
  const result = await mergeTreeWriteTree(ours, theirs, root);
  assert.equal(result.kind, "clean");
  assert.ok(result.kind === "clean" && /^[0-9a-f]{40}$/.test(result.tree));
  if (result.kind === "clean") {
    assert.equal(sh(root, `git show ${result.tree}:a.txt`), "1\n2\n3\nours");
    assert.equal(sh(root, `git show ${result.tree}:b.txt`), "theirs");
  }
});

void test("mergeTreeWriteTree reports a conflict as conflict, not error", async (t) => {
  const { root, base } = repo(t);
  writeFileSync(join(root, "b.txt"), "ours\n");
  const ours = commitAll(root, "ours");
  sh(root, `git checkout -q -b side ${base}`);
  writeFileSync(join(root, "b.txt"), "theirs\n");
  const theirs = commitAll(root, "theirs");
  assert.deepEqual(await mergeTreeWriteTree(ours, theirs, root), { kind: "conflict" });
});

void test("mergeTreeWriteTree reports an unknown revision as error", async (t) => {
  const { root, base } = repo(t);
  const result = await mergeTreeWriteTree(base, "f".repeat(40), root);
  assert.equal(result.kind, "error");
});

void test("fetchOid fetches a commit by oid from origin, and is false when origin lacks it", async (t) => {
  const { root } = repo(t);
  writeFileSync(join(root, "a.txt"), "only on origin\n");
  const onlyOrigin = commitAll(root, "only on origin");
  const clones = tmpDir(t, "purr-git-replay-clone-");
  mkdirSync(join(clones, "c"));
  sh(clones, `git init -q c && git -C c remote add origin ${root}`);
  const clone = join(clones, "c");
  assert.equal(hasObject(onlyOrigin, clone), false);
  sh(root, "git config uploadpack.allowAnySHA1InWant true");
  assert.equal(await fetchOid(onlyOrigin, clone), true);
  assert.equal(hasObject(onlyOrigin, clone), true);
  assert.equal(await fetchOid("e".repeat(40), clone), false);
});
