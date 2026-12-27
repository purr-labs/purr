import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { installGitBarrier } from "./helpers/gitBarrier.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import * as git from "../src/git.ts";
import { advanceHistoryGeneration } from "../src/historyGeneration.ts";
import { ancestryBy, parentEntryOf, parentMapOf } from "../src/parentMap.ts";
import { createDisposerScope, type DisposerScope } from "../src/cache.ts";

const ownerOfScope = (scope: DisposerScope) => ({ scope, account: fakeAccount() });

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

void test("a genuine root has no parents and is not shallow", async (t) => {
  const dir = repo(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const root = commit(dir, "a");
  const entry = (
    await parentMapOf({ dir, pr: { commits: [{ oid: root }] }, owner: ownerOfScope(scope) })
  ).get(root);
  assert.deepEqual(entry, { parents: [], shallow: false });
});

void test("an octopus merge lists every parent in order", async (t) => {
  const dir = repo(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const root = commit(dir, "a");
  sh(dir, "git checkout -qb b1");
  const b1 = commit(dir, "b1");
  sh(dir, `git checkout -qb b2 ${root}`);
  const b2 = commit(dir, "b2");
  sh(dir, "git checkout -q main");
  const c = commit(dir, "c");
  sh(dir, `git merge -q --no-edit ${b1} ${b2}`);
  const octopus = sh(dir, "git rev-parse HEAD");
  const map = await parentMapOf({
    dir,
    pr: { commits: [{ oid: octopus }] },
    owner: ownerOfScope(scope),
  });
  assert.deepEqual(map.get(octopus), { parents: [c, b1, b2], shallow: false });
});

void test("a shallow boundary commit is shallow, not a root", async (t) => {
  const origin = repo(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  commit(origin, "a");
  const second = commit(origin, "b");
  const third = commit(origin, "c");
  const clones = tmpDir(t, "purr-parent-map-clone-");
  sh(clones, `git clone -q --no-local --depth=2 ${origin} c`);
  const dir = join(clones, "c");
  const map = await parentMapOf({
    dir,
    pr: { commits: [{ oid: second }, { oid: third }] },
    owner: ownerOfScope(scope),
  });
  assert.deepEqual(map.get(second), { parents: [], shallow: true });
  assert.deepEqual(map.get(third), { parents: [second], shallow: false });
});

void test("a commit the clone doesn't have is shallow with no parents", async (t) => {
  const dir = repo(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const root = commit(dir, "a");
  const absent = "1".repeat(40);
  const map = await parentMapOf({
    dir,
    pr: { commits: [{ oid: root }, { oid: absent }] },
    owner: ownerOfScope(scope),
  });
  assert.deepEqual(map.get(absent), { parents: [], shallow: true });
  assert.deepEqual(map.get(root), { parents: [], shallow: false });
});

void test("the map is read once per session and re-read after invalidation", async (t) => {
  const dir = repo(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const root = commit(dir, "a");
  const session = { dir, pr: { commits: [{ oid: root }] }, owner: ownerOfScope(scope) };
  assert.equal(await parentMapOf(session), await parentMapOf(session));
  const before = await parentMapOf(session);
  advanceHistoryGeneration(session);
  assert.notEqual(await parentMapOf(session), before);
});

/** A depth-2 clone of a three-commit history: the second commit is its boundary. */
const shallowClone = (t: import("node:test").TestContext) => {
  const origin = repo(t);
  const first = commit(origin, "a");
  const second = commit(origin, "b");
  commit(origin, "c");
  const clones = tmpDir(t, "purr-parent-map-clone-");
  sh(clones, `git clone -q --no-local --depth=2 ${origin} c`);
  return { dir: join(clones, "c"), first, second };
};

void test("a history completing mid-read never makes a boundary look like a root", async (t) => {
  const { dir, first, second } = shallowClone(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const session = { dir, pr: { commits: [{ oid: second }] }, owner: ownerOfScope(scope) };
  // The parents are read while shallow; the clone deepens before the read ends.
  const held = installGitBarrier(t, "*--parents*");
  const reading = parentMapOf(session);
  await held.captured();
  sh(dir, "git fetch -q --unshallow origin");
  held.release();
  const entry = (await reading).get(second);
  assert.notDeepEqual(entry, { parents: [], shallow: false }, "a boundary read as a root");
  advanceHistoryGeneration(session);
  assert.deepEqual((await parentMapOf(session)).get(second), {
    parents: [first],
    shallow: false,
  });
});

void test("a read invalidated while it ran is read again, not handed out", async (t) => {
  const { dir, first, second } = shallowClone(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const session = { dir, pr: { commits: [{ oid: second }] }, owner: ownerOfScope(scope) };
  const held = installGitBarrier(t, "*--parents*");
  const reading = parentMapOf(session);
  await held.captured();
  sh(dir, "git fetch -q --unshallow origin");
  advanceHistoryGeneration(session);
  held.release();
  assert.deepEqual((await reading).get(second), { parents: [first], shallow: false });
});

void test("parentEntryOf answers an oid outside the PR commits", async (t) => {
  const dir = repo(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const root = commit(dir, "a");
  const next = commit(dir, "b");
  const session = { dir, pr: { commits: [{ oid: next }] }, owner: ownerOfScope(scope) };
  assert.deepEqual(await parentEntryOf(session, root), { parents: [], shallow: false });
});

void test("missingObjects names exactly the absent oids", async (t) => {
  const dir = repo(t);
  const root = commit(dir, "a");
  const absent = "2".repeat(40);
  assert.deepEqual(await git.missingObjects([root, absent], dir), new Set([absent]));
  assert.deepEqual(await git.missingObjects([], dir), new Set());
});

void test("a commit's ancestors are followed through every parent, and never past history that is missing", () => {
  // `m` merges `b` into `a`; the parents of `old`, which `a` names, are unknown.
  const parents = new Map([
    ["m", ["a", "b"]],
    ["a", ["old"]],
    ["b", ["root"]],
    ["root", []],
  ]);
  const isAncestor = ancestryBy((oid) => parents.get(oid));
  for (const oid of ["m", "a", "b", "root", "old"]) assert.ok(isAncestor(oid, "m"), oid);
  assert.ok(isAncestor("a", "a"));
  assert.ok(!isAncestor("a", "b"));
  assert.ok(!isAncestor("b", "a"));
  assert.ok(!isAncestor("m", "a"));
  assert.ok(!isAncestor("older", "m"));
});
