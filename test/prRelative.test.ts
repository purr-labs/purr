import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { buildShapes, patchLines } from "./helpers/prRelativeScenarios.ts";
import { computePrRelativeLeft, defaultPrRelativeDeps } from "../src/prRelative.ts";
import { endpointsOf } from "../src/scopeResolver.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import * as git from "../src/git.ts";
import { createDisposerScope } from "../src/cache.ts";

const sh = (cwd: string, c: string): string =>
  execFileSync("/bin/sh", ["-c", c], { cwd, encoding: "utf8" }).trim();
const G = "git -c user.email=t@t -c user.name=t";

// The GitHub-verified rows (spec §2), exact patch lines.
void test("range across a clean merge from base shows only the author's lines (PR 2)", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-p2-"));
  const r = await computePrRelativeLeft(s.root, s.p2.base, s.p2.change1, s.p2.change3);
  assert.equal(r.baseline, "replayed");
  assert.deepEqual(patchLines(s.root, r.left, s.p2.change3), ["+p2 change 2", "+p2 change 3"]);
});

void test("a clean merge commit alone shows nothing (PR 2)", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-p2m-"));
  const r = await computePrRelativeLeft(s.root, s.p2.base, s.p2.change2, s.p2.merge);
  assert.equal(r.baseline, "replayed");
  assert.equal(r.conflicted, undefined);
  assert.deepEqual(patchLines(s.root, r.left, s.p2.merge), []);
});

void test("a conflict-resolving merge alone shows the resolution against the author's side (PR 8)", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-p8m-"));
  const r = await computePrRelativeLeft(s.root, s.p8.base, s.p8.c1, s.p8.merge);
  assert.equal(r.baseline, "replayed");
  // A content conflict -X ours settled is still a conflicted file: it is labeled.
  assert.equal(r.conflicted?.length, 1);
  assert.deepEqual(patchLines(s.root, r.left, s.p8.merge), ["-two-branch", "+two-resolved"]);
});

void test("a range across that merge shows the resolution and the later edit (PR 8)", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-p8r-"));
  const r = await computePrRelativeLeft(s.root, s.p8.base, s.p8.c1, s.p8.c2);
  assert.deepEqual(patchLines(s.root, r.left, s.p8.c2), [
    "-two-branch",
    "-three",
    "+two-resolved",
    "+three-branch",
  ]);
});

void test("a clean base hunk inside a conflicted file stays hidden (PR 9)", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-p9-"));
  const r = await computePrRelativeLeft(s.root, s.p9.base, s.p9.x, s.p9.merge);
  assert.deepEqual(patchLines(s.root, r.left, s.p9.merge), ["-l2-branch", "+l2-resolved"]);
});

void test("no merge from base inside the range: exact, X itself, and merge-tree never runs", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-exact-"));
  let merged = 0;
  const r = await computePrRelativeLeft(s.root, s.p2.base, s.p2.change1, s.p2.change2, {
    mergeTree: async (...a) => {
      merged += 1;
      return defaultPrRelativeDeps.mergeTree(...a);
    },
  });
  assert.equal(r.baseline, "exact");
  assert.equal(r.left, s.p2.change1);
  assert.equal(merged, 0);
});

void test("merge-tree is called with the author's side FIRST: plain, then -X ours only on a conflict", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-order-"));
  const calls: string[][] = [];
  const deps = {
    mergeTree: async (...a: Parameters<typeof defaultPrRelativeDeps.mergeTree>) => {
      const [ours, theirs, dir, options] = a;
      calls.push([ours, theirs, String(options?.favorOurs === true)]);
      return defaultPrRelativeDeps.mergeTree(ours, theirs, dir, options);
    },
  };
  await computePrRelativeLeft(s.root, s.p8.base, s.p8.c1, s.p8.merge, deps);
  assert.deepEqual(calls, [
    [s.p8.c1, s.p8.base, "false"],
    [s.p8.c1, s.p8.base, "true"],
  ]);
  calls.length = 0;
  await computePrRelativeLeft(s.root, s.p2.base, s.p2.change2, s.p2.merge, deps);
  assert.deepEqual(calls, [[s.p2.change2, s.p2.base, "false"]]);
});

void test("a range starting at the PR's first commit, after a later merge from base, is PR-relative", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-first-"));
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const account = fakeAccount();
  const { x } = await endpointsOf(
    {
      dir: s.root,
      base: s.p2.base,
      head: s.p2.change3,
      pr: { commits: [{ oid: s.p2.change1 }] },
      owner: { scope, account },
      account,
    },
    {
      kind: "commit",
      oid: s.p2.change1,
    },
  ); // from = first commit → X = its parent (in main)
  const r = await computePrRelativeLeft(s.root, s.p2.base, x, s.p2.change3);
  assert.deepEqual(patchLines(s.root, r.left, s.p2.change3), [
    "+p2 change 1",
    "+p2 change 2",
    "+p2 change 3",
  ]);
});

const files = (cwd: string, from: string, to: string): string[] =>
  sh(cwd, `git diff --name-only ${from} ${to}`).split("\n").filter(Boolean);

void test("a path the PR modified and the base deleted keeps the PR's version, labeled; the base's other changes stay out", async (t) => {
  const root = tmpDir(t, "purr-prrel-moddel-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "f.txt"), "f\n");
  writeFileSync(join(root, "other.txt"), "o\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(root, `git checkout -q -b pr && echo pr-edit >> f.txt && ${G} commit -qam 'pr modifies f'`);
  const x = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q main && git rm -q f.txt && echo base >> other.txt`);
  sh(root, `${G} commit -qam 'main deletes f, edits other'`);
  // The author's merge accepts the deletion.
  sh(
    root,
    `git checkout -q pr && (${G} merge -q --no-edit main || true) && git rm -q f.txt && ${G} commit -q --no-edit`,
  );
  const y = sh(root, "git rev-parse HEAD");
  const base = sh(root, `git merge-base ${y} main`);
  const r = await computePrRelativeLeft(root, base, x, y);
  assert.equal(r.baseline, "replayed");
  assert.equal(r.reason, undefined);
  assert.deepEqual(r.conflicted, ["f.txt"]);
  assert.equal(sh(root, `git rev-parse ${r.left}:f.txt`), sh(root, `git rev-parse ${x}:f.txt`));
  assert.deepEqual(files(root, r.left, y), ["f.txt"]);
});

void test("a path the PR deleted and the base modified stays deleted on the left side", async (t) => {
  const root = tmpDir(t, "purr-prrel-struct-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "f.txt"), "f\n");
  writeFileSync(join(root, "keep.txt"), "k\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(root, `git checkout -q -b pr && git rm -q f.txt && ${G} commit -qm 'pr deletes f'`);
  const x = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q main && echo changed >> f.txt && ${G} commit -qam 'main modifies f'`);
  sh(
    root,
    `git checkout -q pr && (${G} merge -q --no-edit main || true) && git rm -q f.txt && ${G} commit -q --no-edit`,
  );
  const y = sh(root, "git rev-parse HEAD");
  const base = sh(root, `git merge-base ${y} main`);
  const r = await computePrRelativeLeft(root, base, x, y);
  assert.equal(r.baseline, "replayed");
  assert.deepEqual(r.conflicted, ["f.txt"]);
  assert.equal(sh(root, `git ls-tree ${r.left} -- f.txt`), "");
  assert.deepEqual(files(root, r.left, y), []);
});

void test("a file the PR added where the base added a directory: the real path is labeled and the author's resolution shows", async (t) => {
  const root = tmpDir(t, "purr-prrel-df-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "keep.txt"), "k\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(
    root,
    `git checkout -q -b pr && echo mine > p && git add p && ${G} commit -qm 'pr adds file p'`,
  );
  const x = sh(root, "git rev-parse HEAD");
  sh(
    root,
    `git checkout -q main && mkdir p && echo base > p/f && git add p && ${G} commit -qm 'main adds p/f'`,
  );
  // The author's merge takes the base's directory and drops the file.
  const y = sh(root, `${G} commit-tree main^{tree} -p ${x} -p main -m merge`);
  assert.equal(
    sh(root, `git ls-tree ${y} -- p`).includes("tree"),
    true,
    "fixture: head keeps the directory",
  );
  const base = sh(root, `git merge-base ${y} main`);
  const r = await computePrRelativeLeft(root, base, x, y);
  assert.equal(r.baseline, "replayed");
  assert.deepEqual(r.conflicted, ["p"]);
  // The left side is the PR's file: the author's deletion of it, and the
  // directory it took, are both in the view.
  assert.equal(sh(root, `git cat-file -t ${r.left}:p`), "blob");
  assert.deepEqual(sh(root, `git diff --name-status ${r.left} ${y}`).split("\n").toSorted(), [
    "A\tp/f",
    "D\tp",
  ]);
});

void test("a directory the PR added where the base added a file: the PR's directory is the left side", async (t) => {
  const root = tmpDir(t, "purr-prrel-fd-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "keep.txt"), "k\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(
    root,
    `git checkout -q -b pr && mkdir p && echo mine > p/f && git add p && ${G} commit -qm 'pr adds p/f'`,
  );
  const x = sh(root, "git rev-parse HEAD");
  sh(
    root,
    `git checkout -q main && echo base > p && git add p && ${G} commit -qm 'main adds file p'`,
  );
  // The author's merge takes the base's file.
  const y = sh(root, `${G} commit-tree main^{tree} -p ${x} -p main -m merge`);
  const base = sh(root, `git merge-base ${y} main`);
  const r = await computePrRelativeLeft(root, base, x, y);
  assert.equal(r.baseline, "replayed");
  assert.deepEqual(r.conflicted, ["p"]);
  assert.equal(sh(root, `git cat-file -t ${r.left}:p`), "tree");
  assert.deepEqual(sh(root, `git diff --name-status ${r.left} ${y}`).split("\n").toSorted(), [
    "A\tp",
    "D\tp/f",
  ]);
});

void test("an aside name purr can't map back to a real path falls back rather than guess", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-aside-"));
  const tree = sh(s.root, `git rev-parse ${s.p8.c1}^{tree}`);
  // A git that names the renamed-aside copy some other way than `<path>~<side>`.
  const r = await computePrRelativeLeft(s.root, s.p8.base, s.p8.c1, s.p8.merge, {
    mergeTree: async () => ({ kind: "conflict", tree, conflicted: ["conf.txt~other-label"] }),
  });
  assert.equal(r.baseline, "approximate");
  assert.equal(r.reason, "conflict");
  assert.equal(r.left, s.p8.c1);
});

void test("a rename/rename conflict replays, labeling the original and both new paths", async (t) => {
  const root = tmpDir(t, "purr-prrel-rr-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a"), "same\n");
  writeFileSync(join(root, "keep.txt"), "k\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(root, `git checkout -q -b pr && git mv a x1 && ${G} commit -qm 'pr renames a'`);
  const x = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q main && git mv a b1 && ${G} commit -qm 'main renames a'`);
  // The author's merge keeps the PR's name.
  const y = sh(root, `${G} commit-tree ${x}^{tree} -p ${x} -p main -m merge`);
  const base = sh(root, `git merge-base ${y} main`);
  const r = await computePrRelativeLeft(root, base, x, y);
  assert.equal(r.baseline, "replayed");
  assert.deepEqual([...(r.conflicted ?? [])].toSorted(), ["a", "b1", "x1"]);
  assert.deepEqual(sh(root, `git diff --name-only ${r.left} ${y}`), "");
});

void test("a rename into a directory where the base renamed to a file keeps the PR's directory", async (t) => {
  const root = tmpDir(t, "purr-prrel-rrdf-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a"), "same\n");
  writeFileSync(join(root, "keep.txt"), "k\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(
    root,
    `git checkout -q -b pr && mkdir d && git mv a d/f && ${G} commit -qm 'pr renames a to d/f'`,
  );
  const x = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q main && git mv a d && ${G} commit -qm 'main renames a to d'`);
  // The author's merge takes the base's name.
  const y = sh(root, `${G} commit-tree main^{tree} -p ${x} -p main -m merge`);
  const base = sh(root, `git merge-base ${y} main`);
  const r = await computePrRelativeLeft(root, base, x, y);
  assert.equal(r.baseline, "replayed");
  assert.equal(sh(root, `git rev-parse ${r.left}:d/f`), sh(root, `git rev-parse ${x}:d/f`));
  // The PR's d/f goes and the merge's d arrives: nothing hidden.
  assert.equal(sh(root, `git diff --no-renames --name-status ${r.left} ${y}`), "A\td\nD\td/f");
});

void test("a real file whose name looks like an aside copy is a real file, and its deletion shows", async (t) => {
  const root = tmpDir(t, "purr-prrel-lookalike-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a"), "same\n");
  writeFileSync(join(root, "keep.txt"), "k\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(root, `git checkout -q -b side && git rm -q a && ${G} commit -qm 'base deletes a'`);
  const b = sh(root, "git rev-parse HEAD");
  // The PR renames a to a real file named exactly like git's aside for the base.
  sh(
    root,
    `git checkout -q main && git checkout -q -b pr && git mv a 'p~${b}' && ${G} commit -qm 'pr renames a'`,
  );
  const x = sh(root, "git rev-parse HEAD");
  // The author's merge deletes that file.
  const y = sh(root, `${G} commit-tree ${b}^{tree} -p ${x} -p ${b} -m merge`);
  const r = await computePrRelativeLeft(root, b, x, y);
  assert.equal(r.baseline, "replayed");
  assert.ok(r.conflicted?.includes(`p~${b}`), "the real name is the label");
  assert.equal(sh(root, `git diff --name-status ${r.left} ${y}`), `D\tp~${b}`);
});

void test("a rename/rename of a file whose name has a ~ replays", async (t) => {
  const root = tmpDir(t, "purr-prrel-tilde-rr-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "foo~bar.txt"), "same\n");
  writeFileSync(join(root, "keep.txt"), "k\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(root, `git checkout -q -b pr && git mv foo~bar.txt x && ${G} commit -qm 'pr renames'`);
  const x = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q main && git mv foo~bar.txt b && ${G} commit -qm 'main renames'`);
  const y = sh(root, `${G} commit-tree ${x}^{tree} -p ${x} -p main -m merge`);
  const base = sh(root, `git merge-base ${y} main`);
  const r = await computePrRelativeLeft(root, base, x, y);
  assert.equal(r.baseline, "replayed");
  assert.equal(sh(root, `git diff --name-only ${r.left} ${y}`), "");
});

void test("a criss-cross base point folds into a virtual base and replays", async (t) => {
  const root = tmpDir(t, "purr-prrel-cc-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a.txt"), "a\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  const init = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q -b m1 && echo 1 > m1.txt && git add -A && ${G} commit -qm m1`);
  const m1 = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q -b m2 ${init} && echo 2 > m2.txt && git add -A && ${G} commit -qm m2`);
  const m2 = sh(root, "git rev-parse HEAD");
  sh(
    root,
    `git checkout -q -b pr ${m1} && ${G} merge -q --no-edit ${m2} && echo p > p.txt && git add -A && ${G} commit -qm pr`,
  );
  const y = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q -b base ${m2} && ${G} merge -q --no-edit ${m1}`);
  const sessionBase = sh(root, "git rev-parse HEAD");
  let merged = 0;
  const r = await computePrRelativeLeft(root, sessionBase, init, y, {
    mergeTree: async (...a) => {
      merged += 1;
      return defaultPrRelativeDeps.mergeTree(...a);
    },
  });
  assert.equal(r.baseline, "replayed");
  assert.equal(r.virtualBase, true);
  assert.equal(merged, 2);
});

void test("a genuine root commit's left endpoint is the empty tree, and exact", async (t) => {
  const root = tmpDir(t, "purr-prrel-root-");
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a.txt"), "a\n");
  sh(root, `git add -A && ${G} commit -qm root`);
  const rootCommit = sh(root, "git rev-parse HEAD");
  const rootAccount = fakeAccount();
  assert.deepEqual(
    await endpointsOf(
      {
        dir: root,
        base: rootCommit,
        head: rootCommit,
        pr: { commits: [{ oid: rootCommit }] },
        owner: { scope, account: rootAccount },
        account: rootAccount,
      },
      {
        kind: "commit",
        oid: rootCommit,
      },
    ),
    {
      x: git.EMPTY_TREE_SHA,
      y: rootCommit,
      cached: false,
    },
  );
  const r = await computePrRelativeLeft(root, rootCommit, git.EMPTY_TREE_SHA, rootCommit);
  assert.equal(r.baseline, "exact");
  assert.equal(r.left, git.EMPTY_TREE_SHA);
});

void test("a parent missing on a shallow clone is approximate/shallow, never a root", async (t) => {
  const origin = tmpDir(t, "purr-prrel-shorigin-");
  const s = buildShapes(origin);
  const clones = tmpDir(t, "purr-prrel-shallow-");
  sh(clones, `git clone -q --no-local --depth=1 --branch p2 ${origin} c`);
  const clone = join(clones, "c");
  const head = sh(clone, "git rev-parse HEAD");
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const cloneAccount = fakeAccount();
  const endpoint = await endpointsOf(
    {
      dir: clone,
      base: s.p2.base,
      head,
      pr: { commits: [{ oid: head }] },
      owner: { scope, account: cloneAccount },
      account: cloneAccount,
    },
    {
      kind: "commit",
      oid: head,
    },
  );
  const r = await computePrRelativeLeft(clone, s.p2.base, endpoint.x, head);
  assert.equal(r.baseline, "approximate", "never 'exact' as a genuine root would be");
  assert.equal(r.reason, "shallow");
});

void test("a backwards merge (first parent is the base) is an endpoint comparison", async (t) => {
  const root = tmpDir(t, "purr-prrel-back-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a.txt"), "a\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(root, `git checkout -q -b feat && echo f > f.txt && git add -A && ${G} commit -qm feat`);
  const feat = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q main && echo u > u.txt && git add -A && ${G} commit -qm up`);
  sh(root, `git checkout -q -b pr && ${G} merge -q --no-edit ${feat}`);
  const merge = sh(root, "git rev-parse HEAD");
  const base = sh(root, `git merge-base ${merge} main`);
  const r = await computePrRelativeLeft(root, base, sh(root, `git rev-parse ${merge}^1`), merge);
  assert.equal(r.baseline, "exact");
  assert.deepEqual(sh(root, `git diff --name-only ${r.left} ${merge}`).split("\n"), ["f.txt"]);
});

void test("an octopus merge's non-base contributions stay visible", async (t) => {
  const root = tmpDir(t, "purr-prrel-oct-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a.txt"), "a\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(root, `git checkout -q -b pr && echo p > p.txt && git add -A && ${G} commit -qm pr`);
  const x = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q -b s1 main && echo 1 > s1.txt && git add -A && ${G} commit -qm s1`);
  sh(root, `git checkout -q -b s2 main && echo 2 > s2.txt && git add -A && ${G} commit -qm s2`);
  sh(root, `git checkout -q pr && ${G} merge -q --no-edit s1 s2`);
  const y = sh(root, "git rev-parse HEAD");
  const r = await computePrRelativeLeft(root, sh(root, `git merge-base ${y} main`), x, y);
  assert.deepEqual(sh(root, `git diff --name-only ${r.left} ${y}`).split("\n").toSorted(), [
    "s1.txt",
    "s2.txt",
  ]);
});

void test("commits reachable only through a merge's second parent stay visible in a range across it", async (t) => {
  const root = tmpDir(t, "purr-prrel-2nd-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a.txt"), "a\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(root, `git checkout -q -b pr && echo p > p.txt && git add -A && ${G} commit -qm pr`);
  const x = sh(root, "git rev-parse HEAD");
  sh(
    root,
    `git checkout -q -b side main && echo s > side.txt && git add -A && ${G} commit -qm side`,
  );
  sh(root, `git checkout -q pr && ${G} merge -q --no-edit side`);
  const y = sh(root, "git rev-parse HEAD");
  const r = await computePrRelativeLeft(root, sh(root, `git merge-base ${y} main`), x, y);
  assert.deepEqual(sh(root, `git diff --name-only ${r.left} ${y}`).split("\n"), ["side.txt"]);
});

void test("a non-contiguous rail selection is the endpoint comparison of from^1 and to", async (t) => {
  const root = tmpDir(t, "purr-prrel-noncontig-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a.txt"), "a\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(root, `git checkout -q -b a && echo a1 > a1.txt && git add -A && ${G} commit -qm a1`);
  const a1 = sh(root, "git rev-parse HEAD");
  sh(root, `echo a2 > a2.txt && git add -A && ${G} commit -qm a2`);
  sh(root, `git checkout -q -b f main && echo f1 > f1.txt && git add -A && ${G} commit -qm f1`);
  sh(root, `echo f2 > f2.txt && git add -A && ${G} commit -qm f2`);
  const f2 = sh(root, "git rev-parse HEAD");
  const base = sh(root, `git merge-base ${f2} main`);
  // Selecting a2..f2 in the rail: X = a1 (a2's first parent), Y = f2.
  const r = await computePrRelativeLeft(root, base, a1, f2);
  assert.equal(r.x, a1);
  assert.deepEqual(sh(root, `git diff --name-only ${r.left} ${f2}`).split("\n").toSorted(), [
    "a1.txt",
    "f1.txt",
    "f2.txt",
  ]);
});

void test("a replay error is approximate/git", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-err-"));
  const r = await computePrRelativeLeft(s.root, s.p2.base, s.p2.change1, s.p2.change3, {
    mergeTree: async () => ({ kind: "error", message: "boom" }),
  });
  assert.equal(r.baseline, "approximate");
  assert.equal(r.reason, "git");
});

void test("an unsupported -X resolves each conflicted file to the author's whole version", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-unsup-"));
  const seen: boolean[] = [];
  const r = await computePrRelativeLeft(s.root, s.p8.base, s.p8.c1, s.p8.merge, {
    mergeTree: async (ours, theirs, dir, options) => {
      seen.push(options?.favorOurs === true);
      return options?.favorOurs
        ? { kind: "unsupported" }
        : git.mergeTreeWriteTree(ours, theirs, dir);
    },
  });
  assert.deepEqual(seen, [false, true]);
  // Without -X, the content conflict resolves the conflicted file to X's whole version.
  assert.equal(r.baseline, "replayed");
  assert.equal(r.conflicted?.length, 1);
  const [path] = r.conflicted ?? [];
  assert.equal(
    sh(s.root, `git rev-parse ${r.left}:${path}`),
    sh(s.root, `git rev-parse ${s.p8.c1}:${path}`),
  );
});

void test("a depth-limited clone never runs merge-tree", async (t) => {
  const origin = tmpDir(t, "purr-prrel-dl-origin-");
  const s = buildShapes(origin);
  const clones = tmpDir(t, "purr-prrel-dl-");
  sh(clones, `git clone -q --no-local --depth=3 --branch p2 ${origin} c`);
  const clone = join(clones, "c");
  let merged = 0;
  const deps = {
    mergeTree: async (...a: Parameters<typeof defaultPrRelativeDeps.mergeTree>) => {
      merged += 1;
      return defaultPrRelativeDeps.mergeTree(...a);
    },
  };
  const r = await computePrRelativeLeft(clone, s.p2.base, s.p2.change1, s.p2.change3, deps);
  assert.equal(merged, 0);
  assert.equal(r.reason, "shallow");
  const r2 = await computePrRelativeLeft(clone, s.p2.base, s.p2.change2, s.p2.change3, deps);
  assert.equal(merged, 0);
  assert.equal(r2.reason, "shallow");
});

void test("a merge-free range on a depth-limited clone is still exact, and never replays", async (t) => {
  const origin = tmpDir(t, "purr-prrel-dl-exact-origin-");
  const s = buildShapes(origin);
  const clones = tmpDir(t, "purr-prrel-dl-exact-");
  sh(clones, `git clone -q --no-local --depth=3 --branch p2 ${origin} c`);
  const clone = join(clones, "c");
  let merged = 0;
  const r = await computePrRelativeLeft(clone, s.p2.base, s.p2.merge, s.p2.change3, {
    mergeTree: async (...a) => {
      merged += 1;
      return defaultPrRelativeDeps.mergeTree(...a);
    },
  });
  assert.equal(r.baseline, "exact");
  assert.equal(r.left, s.p2.merge);
  assert.equal(merged, 0);
});
