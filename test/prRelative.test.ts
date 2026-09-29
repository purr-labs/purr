import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { buildShapes, patchLines } from "./helpers/prRelativeScenarios.ts";
import { computePrRelativeLeft, defaultPrRelativeDeps } from "../src/prRelative.ts";
import { endpointsOf } from "../src/scopeResolver.ts";
import * as git from "../src/git.ts";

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
  assert.deepEqual(patchLines(s.root, r.left, s.p2.merge), []);
});

void test("a conflict-resolving merge alone shows the resolution against the author's side (PR 8)", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-p8m-"));
  const r = await computePrRelativeLeft(s.root, s.p8.base, s.p8.c1, s.p8.merge);
  assert.equal(r.baseline, "replayed");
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

void test("merge-tree is called with the author's side FIRST (argument order)", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-order-"));
  const calls: string[][] = [];
  await computePrRelativeLeft(s.root, s.p8.base, s.p8.c1, s.p8.merge, {
    mergeTree: async (ours, theirs, dir, options) => {
      calls.push([ours, theirs, String(options?.favorOurs)]);
      return defaultPrRelativeDeps.mergeTree(ours, theirs, dir, options);
    },
  });
  assert.deepEqual(calls, [[s.p8.c1, s.p8.base, "true"]]);
});

void test("a range starting at the PR's first commit, after a later merge from base, is PR-relative", async (t) => {
  const s = buildShapes(tmpDir(t, "purr-prrel-first-"));
  const { x } = endpointsOf(
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    { dir: s.root, pr: { commits: [{ oid: s.p2.change1 }] } } as any,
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

void test("structural conflicts fall back to approximate/conflict with the plain left side", async (t) => {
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
  assert.equal(r.baseline, "approximate");
  assert.equal(r.reason, "conflict");
  assert.equal(r.left, x);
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
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a.txt"), "a\n");
  sh(root, `git add -A && ${G} commit -qm root`);
  const rootCommit = sh(root, "git rev-parse HEAD");
  assert.deepEqual(
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    endpointsOf({ dir: root, pr: { commits: [{ oid: rootCommit }] } } as any, {
      kind: "commit",
      oid: rootCommit,
    }),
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
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  const endpoint = endpointsOf({ dir: clone, pr: { commits: [{ oid: head }] } } as any, {
    kind: "commit",
    oid: head,
  });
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

void test("an unsupported -X retries once without it; a conflict then falls back", async (t) => {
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
  assert.deepEqual(seen, [true, false]);
  assert.equal(r.baseline, "approximate");
  assert.equal(r.reason, "conflict");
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
