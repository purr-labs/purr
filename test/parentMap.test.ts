import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import * as git from "../src/git.ts";
import { invalidateParentMap, parentEntryOf, parentMapOf } from "../src/parentMap.ts";

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();

const commit = (dir: string, file: string): string => {
  sh(dir, `echo ${file} > ${file} && git add ${file} && git commit -qm ${file}`);
  return sh(dir, "git rev-parse HEAD");
};

const repo = (t: import("node:test").TestContext): string => {
  const dir = tmpDir(t, "purr-parent-map-");
  sh(dir, "git init -q -b main && git config user.email t@t && git config user.name t");
  return dir;
};

void test("a genuine root has no parents and is not shallow", (t) => {
  const dir = repo(t);
  const root = commit(dir, "a");
  const entry = parentMapOf({ dir, pr: { commits: [{ oid: root }] } }).get(root);
  assert.deepEqual(entry, { parents: [], shallow: false });
});

void test("an octopus merge lists every parent in order", (t) => {
  const dir = repo(t);
  const root = commit(dir, "a");
  sh(dir, "git checkout -qb b1");
  const b1 = commit(dir, "b1");
  sh(dir, `git checkout -qb b2 ${root}`);
  const b2 = commit(dir, "b2");
  sh(dir, "git checkout -q main");
  const c = commit(dir, "c");
  sh(dir, `git merge -q --no-edit ${b1} ${b2}`);
  const octopus = sh(dir, "git rev-parse HEAD");
  const map = parentMapOf({ dir, pr: { commits: [{ oid: octopus }] } });
  assert.deepEqual(map.get(octopus), { parents: [c, b1, b2], shallow: false });
});

void test("a shallow boundary commit is shallow, not a root", (t) => {
  const origin = repo(t);
  commit(origin, "a");
  const second = commit(origin, "b");
  const third = commit(origin, "c");
  const clones = tmpDir(t, "purr-parent-map-clone-");
  sh(clones, `git clone -q --no-local --depth=2 ${origin} c`);
  const dir = join(clones, "c");
  const map = parentMapOf({ dir, pr: { commits: [{ oid: second }, { oid: third }] } });
  assert.deepEqual(map.get(second), { parents: [], shallow: true });
  assert.deepEqual(map.get(third), { parents: [second], shallow: false });
});

void test("a commit the clone doesn't have is shallow with no parents", (t) => {
  const dir = repo(t);
  const root = commit(dir, "a");
  const absent = "1".repeat(40);
  const map = parentMapOf({ dir, pr: { commits: [{ oid: root }, { oid: absent }] } });
  assert.deepEqual(map.get(absent), { parents: [], shallow: true });
  assert.deepEqual(map.get(root), { parents: [], shallow: false });
});

void test("the map is read once per session and re-read after invalidation", (t) => {
  const dir = repo(t);
  const root = commit(dir, "a");
  const session = { dir, pr: { commits: [{ oid: root }] } };
  assert.equal(parentMapOf(session), parentMapOf(session));
  const before = parentMapOf(session);
  invalidateParentMap(session);
  assert.notEqual(parentMapOf(session), before);
});

void test("parentEntryOf answers an oid outside the PR commits", (t) => {
  const dir = repo(t);
  const root = commit(dir, "a");
  const next = commit(dir, "b");
  const session = { dir, pr: { commits: [{ oid: next }] } };
  assert.deepEqual(parentEntryOf(session, root), { parents: [], shallow: false });
});

void test("missingObjects names exactly the absent oids", (t) => {
  const dir = repo(t);
  const root = commit(dir, "a");
  const absent = "2".repeat(40);
  assert.deepEqual(git.missingObjects([root, absent], dir), new Set([absent]));
  assert.deepEqual(git.missingObjects([], dir), new Set());
});
