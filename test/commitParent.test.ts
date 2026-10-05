// A commit compared with a chosen parent (design 2026-10-03 Part 3): the
// detail's file list, churn and the diff all follow it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import {
  commitAfter,
  commitDetailFor,
  commitDiffFor,
  commitParentFor,
  UnknownParentError,
} from "../src/review.ts";
import { historyRepo } from "./helpers/historyFixtures.ts";

/** A merge of `side` (which changed b.ts) into main (which changed a.ts). */
const mergeFixture = (t: Parameters<typeof historyRepo>[0]) => {
  const repo = historyRepo(t);
  repo.commit({ "a.ts": "a\n", "b.ts": "b\n" }, "base");
  repo.git("switch", "-q", "-c", "side");
  const side = repo.commit({ "b.ts": "b2\n" }, "side");
  repo.git("switch", "-q", "main");
  const main = repo.commit({ "a.ts": "a2\n" }, "main");
  repo.git("merge", "-q", "--no-ff", "-m", "merge", "side");
  const merge = repo.git("rev-parse", "HEAD");
  return { repo, side, main, merge };
};

void test("a merge's detail lists what it changed against the parent asked for", async (t) => {
  const { repo, side, main, merge } = mergeFixture(t);
  const first = await commitDetailFor(repo.root, merge, "o", "r");
  assert.equal(first.parent, main);
  assert.deepEqual(
    first.files.map((f) => f.path),
    ["b.ts"],
  );
  const second = await commitDetailFor(repo.root, merge, "o", "r", side);
  assert.equal(second.parent, side);
  assert.deepEqual(
    second.files.map((f) => f.path),
    ["a.ts"],
  );
  assert.equal(second.churn.handwritten.additions, 1);
  const abbreviated = await commitDetailFor(repo.root, merge, "o", "r", side.slice(0, 8));
  assert.equal(abbreviated.parent, side);
});

void test("a merge's diff follows the parent asked for", async (t) => {
  const { repo, side, merge } = mergeFixture(t);
  const diff = await commitDiffFor(repo.root, merge, { parent: side });
  assert.deepEqual(
    diff.files.map((f) => f.path),
    ["a.ts"],
  );
  assert.equal(diff.revs?.left, side);
});

void test("a parent that isn't one is refused", async (t) => {
  const { repo, merge } = mergeFixture(t);
  await assert.rejects(
    commitDetailFor(repo.root, merge, "o", "r", "f".repeat(40)),
    UnknownParentError,
  );
  await assert.rejects(commitDiffFor(repo.root, merge, { parent: "abc" }), UnknownParentError);
});

void test("a parent prefix naming two parents is refused, never picked by order", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "a.ts": "a\n" }, "base");
  const tree = repo.git("rev-parse", "HEAD^{tree}");
  // Two commits whose oids share their first four hex digits.
  const seen = new Map<string, string>();
  let pair: [string, string] | null = null;
  for (let i = 0; pair === null; i++) {
    const body = `tree ${tree}\nauthor t <t@t> 1 +0000\ncommitter t <t@t> 1 +0000\n\n${i}\n`;
    const oid = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
      cwd: repo.root,
      input: body,
      encoding: "utf8",
    }).trim();
    const twin = seen.get(oid.slice(0, 4));
    if (twin) pair = [twin, oid];
    else seen.set(oid.slice(0, 4), oid);
  }
  const merge = repo.git("commit-tree", tree, "-p", pair[0], "-p", pair[1], "-m", "merge");
  await assert.rejects(commitParentFor(repo.root, merge, pair[0].slice(0, 4)), UnknownParentError);
  assert.equal((await commitParentFor(repo.root, merge, pair[1])).parent, pair[1]);
});

void test("next is the commit after this one on the tip's first-parent line", async (t) => {
  const repo = historyRepo(t);
  const base = repo.commit({ "a.ts": "a\n" }, "base");
  repo.git("switch", "-q", "-c", "pr");
  const c1 = repo.commit({ "a.ts": "a1\n" }, "c1");
  repo.git("switch", "-q", "main");
  const mainMove = repo.commit({ "m.ts": "m\n" }, "main moves");
  repo.git("switch", "-q", "pr");
  repo.git("merge", "-q", "--no-ff", "-m", "merge main", "main");
  const merge = repo.git("rev-parse", "HEAD");
  const c2 = repo.commit({ "a.ts": "a2\n" }, "c2");
  const next = (oid: string) => commitAfter(repo.root, oid, c2);
  assert.equal(await next(base), c1);
  assert.equal(await next(c1), merge, "the merge from main is the PR's next commit");
  assert.equal(await next(merge), c2);
  assert.equal(await next(c2), null, "the tip has no next");
  assert.equal(await next(mainMove), null, "a commit off the PR's line has none either");
});
