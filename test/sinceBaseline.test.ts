// The since-review baseline resolver (design 2026-09-24 §4–5, §7 leftCommit,
// §9 lifetime): the seven GitHub-verified scenarios, the history shapes the
// review called out, every fallback, the shallow guard, single-flight, and
// regeneration of a pruned baseline tree.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { buildSinceScenarios, patchLines } from "./helpers/sinceScenarios.ts";
import {
  computeSinceResolution,
  defaultSinceDeps,
  ensureSinceResolution,
  ensureSinceRevs,
  knownSinceRevs,
  sinceResolutionOf,
  type SinceDeps,
} from "../src/sinceBaseline.ts";
import * as git from "../src/git.ts";
import { mergeTreeWriteTree } from "../src/git.ts";

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();
const commit = (cwd: string, message: string): string => {
  sh(cwd, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  return sh(cwd, "git rev-parse HEAD");
};
const offlineDeps = (overrides: Partial<SinceDeps> = {}): SinceDeps => ({
  ...defaultSinceDeps,
  fetchOid: async () => false,
  ...overrides,
});

void test("the seven GitHub-verified scenarios resolve to GitHub's (or the replay's) answer", async (t) => {
  const root = tmpDir(t, "purr-since-scenarios-");
  for (const s of buildSinceScenarios(root)) {
    const r = await computeSinceResolution(
      { dir: root, base: s.base, head: s.head },
      s.reviewed,
      offlineDeps(),
    );
    assert.equal(r.baseline, s.expectedBaseline, s.name);
    assert.equal(r.status, s.expectedStatus, s.name);
    assert.deepEqual(patchLines(root, r.from, s.head), s.expectedLines, s.name);
  }
});

void test("a review at head is at-head", async (t) => {
  const root = tmpDir(t, "purr-since-head-");
  const [s1] = buildSinceScenarios(root);
  const r = await computeSinceResolution(
    { dir: root, base: s1!.base, head: s1!.head },
    s1!.head,
    offlineDeps(),
  );
  assert.equal(r.status, "at-head");
});

/** A repo on main with one file, returning helpers. */
const small = (t: TestContext, prefix: string) => {
  const root = tmpDir(t, prefix);
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a.txt"), "a\n");
  writeFileSync(join(root, "u.txt"), "u1\n");
  const init = commit(root, "init");
  return { root, init };
};

void test("a base force-pushed backwards: exact shortcut, the dropped upstream line shows as a removal (documented)", async (t) => {
  const { root, init } = small(t, "purr-since-backwards-");
  appendFileSync(join(root, "u.txt"), "u2\n");
  commit(root, "main: upstream u2");
  sh(root, "git checkout -q -b pr");
  appendFileSync(join(root, "a.txt"), "pr\n");
  const reviewed = commit(root, "pr change");
  sh(root, `git checkout -q main && git reset -q --hard ${init}`);
  sh(root, `git checkout -q -b pr2 ${init}`);
  appendFileSync(join(root, "a.txt"), "pr\n");
  const head = commit(root, "pr change rebased");
  const r = await computeSinceResolution({ dir: root, base: init, head }, reviewed, offlineDeps());
  assert.equal(r.baseline, "exact");
  assert.deepEqual(patchLines(root, r.from, head), ["-u2"]);
});

void test("a stacked retarget after the lower layer is squash-merged replays exactly", async (t) => {
  const { root, init } = small(t, "purr-since-stack-");
  sh(root, "git checkout -q -b layer1");
  writeFileSync(join(root, "l1.txt"), "layer one\n");
  commit(root, "layer1");
  sh(root, "git checkout -q -b layer2");
  appendFileSync(join(root, "a.txt"), "layer two\n");
  const reviewed = commit(root, "layer2");
  sh(root, "git checkout -q main");
  writeFileSync(join(root, "l1.txt"), "layer one\n");
  const squash = commit(root, "squash of layer1");
  sh(root, `git checkout -q -b layer2b ${squash}`);
  appendFileSync(join(root, "a.txt"), "layer two\nand an edit\n");
  const head = commit(root, "layer2 rebased with an edit");
  const r = await computeSinceResolution(
    { dir: root, base: squash, head },
    reviewed,
    offlineDeps(),
  );
  assert.equal(r.baseline, "replayed");
  assert.deepEqual(patchLines(root, r.from, head), ["+and an edit"]);
  assert.ok(init);
});

void test("a reviewed commit that itself merged main replays onto the newer main", async (t) => {
  const { root } = small(t, "purr-since-reviewed-merge-");
  sh(root, "git checkout -q -b pr");
  appendFileSync(join(root, "a.txt"), "pr 1\n");
  commit(root, "pr 1");
  sh(root, "git checkout -q main");
  appendFileSync(join(root, "u.txt"), "u2\n");
  commit(root, "main u2");
  sh(root, "git checkout -q pr && git -c user.email=t@t -c user.name=t merge -q --no-edit main");
  const reviewed = sh(root, "git rev-parse HEAD");
  sh(root, "git checkout -q main");
  appendFileSync(join(root, "u.txt"), "u3\n");
  commit(root, "main u3");
  sh(root, "git checkout -q pr && git -c user.email=t@t -c user.name=t merge -q --no-edit main");
  appendFileSync(join(root, "a.txt"), "pr 2\n");
  const head = commit(root, "pr 2");
  const base = sh(root, `git merge-base ${head} main`);
  const r = await computeSinceResolution({ dir: root, base, head }, reviewed, offlineDeps());
  assert.equal(r.baseline, "replayed");
  assert.deepEqual(patchLines(root, r.from, head), ["+pr 2"]);
});

void test("criss-cross ancestry still replays cleanly when the sides touch different files", async (t) => {
  const { root, init } = small(t, "purr-since-crisscross-");
  sh(root, "git checkout -q -b x");
  writeFileSync(join(root, "x.txt"), "x1\n");
  const x1 = commit(root, "x1");
  sh(root, `git checkout -q -b y ${init}`);
  writeFileSync(join(root, "y.txt"), "y1\n");
  const y1 = commit(root, "y1");
  sh(root, `git checkout -q x && git -c user.email=t@t -c user.name=t merge -q --no-edit ${y1}`);
  const reviewed = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q y && git -c user.email=t@t -c user.name=t merge -q --no-edit ${x1}`);
  writeFileSync(join(root, "y.txt"), "y2\n");
  const newBase = commit(root, "y2");
  sh(
    root,
    `git checkout -q x && git -c user.email=t@t -c user.name=t merge -q --no-edit ${newBase}`,
  );
  writeFileSync(join(root, "x.txt"), "x2\n");
  const head = commit(root, "x2");
  const r = await computeSinceResolution(
    { dir: root, base: newBase, head },
    reviewed,
    offlineDeps(),
  );
  assert.equal(r.baseline, "replayed");
  assert.deepEqual(patchLines(root, r.from, head), ["-x1", "+x2"]);
});

void test("a file R added and the author later deleted: the deletion shows, both paths are known, leftCommit is R", async (t) => {
  const { root, init } = small(t, "purr-since-delete-");
  sh(root, "git checkout -q -b pr");
  writeFileSync(join(root, "obsolete.ts"), "export {};\n");
  const reviewed = commit(root, "add obsolete");
  rmSync(join(root, "obsolete.ts"));
  const head = commit(root, "drop obsolete");
  const r = await computeSinceResolution({ dir: root, base: init, head }, reviewed, offlineDeps());
  assert.equal(r.baseline, "exact");
  assert.ok(r.paths.has("obsolete.ts"));
  assert.equal(r.leftCommits.get("obsolete.ts"), reviewed);
});

void test("a rename after the review: both paths known, leftCommit keyed by the old path", async (t) => {
  const { root, init } = small(t, "purr-since-rename-");
  sh(root, "git checkout -q -b pr");
  writeFileSync(join(root, "old.ts"), "export const long = 'content that survives a rename';\n");
  const reviewed = commit(root, "add old");
  sh(root, "git mv old.ts new.ts");
  const head = commit(root, "rename");
  const r = await computeSinceResolution({ dir: root, base: init, head }, reviewed, offlineDeps());
  assert.ok(r.paths.has("old.ts") && r.paths.has("new.ts"));
  assert.equal(r.leftCommits.get("old.ts"), reviewed);
});

void test("replayed leftCommit: R where upstream never touched the file, B where only upstream did, absent otherwise", async (t) => {
  const { root } = small(t, "purr-since-leftcommit-");
  writeFileSync(join(root, "both.txt"), "1\n2\n3\n4\n5\n");
  commit(root, "add both");
  sh(root, "git checkout -q -b pr");
  appendFileSync(join(root, "a.txt"), "pr a\n");
  writeFileSync(join(root, "both.txt"), "1\npr\n3\n4\n5\n");
  const reviewed = commit(root, "pr");
  sh(root, "git checkout -q main");
  appendFileSync(join(root, "u.txt"), "u2\n");
  writeFileSync(join(root, "both.txt"), "1\n2\n3\n4\nmain\n");
  const newMain = commit(root, "main moves");
  sh(
    root,
    `git checkout -q pr && git -c user.email=t@t -c user.name=t merge -q --no-edit ${newMain}`,
  );
  appendFileSync(join(root, "a.txt"), "pr a2\n");
  appendFileSync(join(root, "u.txt"), "pr touches u\n");
  writeFileSync(join(root, "both.txt"), "1\npr\n3\n4\nmain\nmore\n");
  const head = commit(root, "pr 2");
  const base = sh(root, `git merge-base ${head} main`);
  const r = await computeSinceResolution({ dir: root, base, head }, reviewed, offlineDeps());
  assert.equal(r.baseline, "replayed");
  assert.equal(r.leftCommits.get("a.txt"), reviewed);
  assert.equal(r.leftCommits.get("u.txt"), base);
  assert.equal(r.leftCommits.has("both.txt"), false);
});

void test("a binary file changed on both sides is a conflict, so approximate/conflict with R..head", async (t) => {
  const { root } = small(t, "purr-since-binary-");
  writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2, 3]));
  commit(root, "bin");
  sh(root, "git checkout -q -b pr");
  writeFileSync(join(root, "bin.dat"), Buffer.from([0, 9, 9, 3]));
  const reviewed = commit(root, "pr bin");
  sh(root, "git checkout -q main");
  writeFileSync(join(root, "bin.dat"), Buffer.from([0, 7, 7, 3]));
  const newMain = commit(root, "main bin");
  sh(root, `git checkout -q -b pr2 ${newMain}`);
  writeFileSync(join(root, "bin.dat"), Buffer.from([5, 5, 5, 5]));
  const head = commit(root, "pr bin again");
  const r = await computeSinceResolution(
    { dir: root, base: newMain, head },
    reviewed,
    offlineDeps(),
  );
  assert.equal(r.baseline, "approximate");
  assert.equal(r.reason, "conflict");
  assert.equal(r.from, reviewed);
  assert.equal(r.status, "changes");
});

void test("a mode-only change is a change, not unchanged", async (t) => {
  const { root, init } = small(t, "purr-since-mode-");
  sh(root, "git checkout -q -b pr");
  writeFileSync(join(root, "run.sh"), "#!/bin/sh\n");
  const reviewed = commit(root, "add");
  chmodSync(join(root, "run.sh"), 0o755);
  const head = commit(root, "chmod");
  assert.equal(
    sh(root, `git diff --numstat ${reviewed} ${head}`),
    "0\t0\trun.sh",
    "zero text churn",
  );
  const r = await computeSinceResolution({ dir: root, base: init, head }, reviewed, offlineDeps());
  assert.equal(r.baseline, "exact");
  assert.equal(r.status, "changes");
  assert.deepEqual([...r.paths], ["run.sh"]);
});

void test("a binary-only change is a change, not unchanged", async (t) => {
  const { root, init } = small(t, "purr-since-binary-only-");
  sh(root, "git checkout -q -b pr");
  // NUL bytes: git's own binary detection, not a text file that happens to be short.
  writeFileSync(join(root, "img.bin"), Buffer.from([0, 1, 2, 3]));
  const reviewed = commit(root, "add");
  writeFileSync(join(root, "img.bin"), Buffer.from([0, 3, 2, 1]));
  const head = commit(root, "binary edit");
  assert.equal(
    sh(root, `git diff --numstat ${reviewed} ${head}`),
    "-\t-\timg.bin",
    "git sees binary",
  );
  const r = await computeSinceResolution({ dir: root, base: init, head }, reviewed, offlineDeps());
  assert.equal(r.baseline, "exact");
  assert.equal(r.status, "changes");
  assert.deepEqual([...r.paths], ["img.bin"]);
});

void test("a gitlink change without the submodule's objects resolves without throwing", async (t) => {
  const { root, init } = small(t, "purr-since-gitlink-");
  sh(root, "git checkout -q -b pr");
  sh(root, `git update-index --add --cacheinfo 160000,${"1".repeat(40)},sub`);
  sh(root, "git -c user.email=t@t -c user.name=t commit -qm 'gitlink'");
  const reviewed = sh(root, "git rev-parse HEAD");
  sh(root, `git update-index --cacheinfo 160000,${"2".repeat(40)},sub`);
  sh(root, "git -c user.email=t@t -c user.name=t commit -qm 'gitlink bump'");
  const head = sh(root, "git rev-parse HEAD");
  const r = await computeSinceResolution({ dir: root, base: init, head }, reviewed, offlineDeps());
  assert.equal(r.status, "changes");
  assert.ok(r.paths.has("sub"));
});

void test("an unfetchable R is unavailable/fetch with B..head, status changes even when that diff is empty", async (t) => {
  const { root, init } = small(t, "purr-since-unavailable-");
  const r = await computeSinceResolution(
    { dir: root, base: init, head: init },
    "a".repeat(40),
    offlineDeps(),
  );
  assert.equal(r.baseline, "unavailable");
  assert.equal(r.reason, "fetch");
  assert.equal(r.from, init);
  assert.equal(r.status, "changes");
});

void test("offline, a missing R is unavailable/offline and no fetch is attempted", async (t) => {
  const { root, init } = small(t, "purr-since-offline-");
  let fetched = 0;
  const r = await computeSinceResolution({ dir: root, base: init, head: init }, "a".repeat(40), {
    ...defaultSinceDeps,
    isOnline: () => false,
    fetchOid: async () => {
      fetched += 1;
      return false;
    },
  });
  assert.equal(r.reason, "offline");
  assert.equal(fetched, 0);
});

void test("a depth-limited clone never runs merge-tree and never fetches: approximate/shallow when R is present", async (t) => {
  const origin = tmpDir(t, "purr-since-shallow-origin-");
  const scenarios = buildSinceScenarios(origin);
  const s2 = scenarios[1]!;
  const clones = tmpDir(t, "purr-since-shallow-");
  sh(clones, `git clone -q --no-local --depth=2 --branch s2 ${origin} c`);
  const clone = join(clones, "c");
  sh(origin, "git config uploadpack.allowAnySHA1InWant true");
  sh(clone, `git fetch -q --depth=1 origin ${s2.reviewed}`);
  let merged = 0;
  let fetched = 0;
  const r = await computeSinceResolution(
    { dir: clone, base: s2.base, head: s2.head },
    s2.reviewed,
    {
      ...defaultSinceDeps,
      mergeTree: async (...args) => {
        merged += 1;
        return mergeTreeWriteTree(...args);
      },
      fetchOid: async () => {
        fetched += 1;
        return false;
      },
    },
  );
  assert.equal(r.baseline, "approximate");
  assert.equal(r.reason, "shallow");
  assert.equal(merged, 0, "merge-tree must never run on a shallow clone");
  assert.equal(fetched, 0, "a shallow clone must never fetch R");
});

void test("ensureSinceResolution is single-flight per session and R, and cached for sync readers", async (t) => {
  const root = tmpDir(t, "purr-since-single-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session = { dir: root, base: s2.base, head: s2.head };
  let merged = 0;
  const deps = offlineDeps({
    mergeTree: async (...args) => {
      merged += 1;
      return mergeTreeWriteTree(...args);
    },
  });
  const [a, b] = await Promise.all([
    ensureSinceResolution(session, s2.reviewed, deps),
    ensureSinceResolution(session, s2.reviewed, deps),
  ]);
  assert.equal(merged, 1);
  assert.equal(a, b);
  assert.equal(sinceResolutionOf(session, s2.reviewed), a);
  assert.ok(knownSinceRevs(session).has(a.from) && knownSinceRevs(session).has(s2.reviewed));
});

void test("a pruned baseline tree is regenerated on the next ensure", async (t) => {
  const root = tmpDir(t, "purr-since-regen-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session = { dir: root, base: s2.base, head: s2.head };
  let merged = 0;
  const deps = offlineDeps({
    mergeTree: async (...args) => {
      merged += 1;
      return mergeTreeWriteTree(...args);
    },
  });
  const first = await ensureSinceResolution(session, s2.reviewed, deps);
  rmSync(join(root, ".git", "objects", first.from.slice(0, 2), first.from.slice(2)));
  const second = await ensureSinceResolution(session, s2.reviewed, deps);
  assert.equal(merged, 2);
  assert.equal(second.from, first.from, "the replay is deterministic");
});

void test("a depth-limited clone missing R never fetches it: unavailable/shallow", async (t) => {
  const origin = tmpDir(t, "purr-since-shallow-missing-origin-");
  const scenarios = buildSinceScenarios(origin);
  const s3 = scenarios[2]!;
  const clones = tmpDir(t, "purr-since-shallow-missing-");
  sh(clones, `git clone -q --no-local --depth=2 --branch s2 ${origin} c`);
  const clone = join(clones, "c");
  // s3.reviewed is on the s3 branch, which is not in the shallow clone (only s2 branch)
  assert.equal(
    git.hasCommit(s3.reviewed, clone),
    false,
    "s3.reviewed must not be in shallow clone of s2",
  );
  // Compute base and head locally in the shallow clone
  const head = sh(clone, "git rev-parse HEAD");
  const base = sh(clone, "git rev-parse HEAD^");
  let merged = 0;
  let fetched = 0;
  const r = await computeSinceResolution({ dir: clone, base, head }, s3.reviewed, {
    ...defaultSinceDeps,
    isOnline: () => true,
    mergeTree: async (...args) => {
      merged += 1;
      return mergeTreeWriteTree(...args);
    },
    fetchOid: async () => {
      fetched += 1;
      return false;
    },
  });
  assert.equal(r.baseline, "unavailable");
  assert.equal(r.reason, "shallow");
  assert.equal(fetched, 0, "a shallow clone must never fetch R");
  assert.equal(merged, 0, "a shallow clone must never run merge-tree");
});

void test("a pruned R with T still present keeps the replay; a failed re-fetch only drops R's provenance, once", async (t) => {
  const root = tmpDir(t, "purr-since-pruned-r-");
  const s4 = buildSinceScenarios(root)[3]!;
  const session = { dir: root, base: s4.base, head: s4.head };
  let fetched = 0;
  let merged = 0;
  const deps = offlineDeps({
    isOnline: () => true,
    fetchOid: async () => {
      fetched += 1;
      return false;
    },
    mergeTree: async (...args) => {
      merged += 1;
      return mergeTreeWriteTree(...args);
    },
  });
  const first = await ensureSinceResolution(session, s4.reviewed, deps);
  assert.equal(first.baseline, "replayed");
  assert.equal(first.leftCommits.get("d.txt"), s4.reviewed, "d.txt's left side is R's blob");
  // The rebase left R on no branch, so gc may prune it once it expires.
  rmSync(join(root, ".git", "objects", s4.reviewed.slice(0, 2), s4.reviewed.slice(2)));
  const second = await ensureSinceResolution(session, s4.reviewed, deps);
  assert.equal(fetched, 1, "R is fetched again once");
  assert.equal(second.baseline, "replayed", "T is still readable, so the replay stands");
  assert.equal(second.from, first.from);
  assert.equal(second.status, first.status);
  assert.equal(merged, 1, "nothing is recomputed while T exists");
  assert.equal(
    second.leftCommits.has("d.txt"),
    false,
    "R can no longer back blame or commit anchors",
  );
  assert.equal(sinceResolutionOf(session, s4.reviewed), second);
  const third = await ensureSinceResolution(session, s4.reviewed, deps);
  assert.equal(fetched, 1, "a failed re-fetch is not retried on every request");
  assert.equal(third, second);
});

void test("a pruned R that re-fetches keeps the replay and its provenance", async (t) => {
  const root = tmpDir(t, "purr-since-pruned-r-ok-");
  const s4 = buildSinceScenarios(root)[3]!;
  const session = { dir: root, base: s4.base, head: s4.head };
  const objectPath = join(root, ".git", "objects", s4.reviewed.slice(0, 2), s4.reviewed.slice(2));
  const saved = readFileSync(objectPath);
  let fetched = 0;
  const deps = offlineDeps({
    isOnline: () => true,
    fetchOid: async () => {
      fetched += 1;
      writeFileSync(objectPath, saved);
      return true;
    },
  });
  const first = await ensureSinceResolution(session, s4.reviewed, deps);
  rmSync(objectPath);
  const second = await ensureSinceResolution(session, s4.reviewed, deps);
  assert.equal(fetched, 1);
  assert.equal(second.baseline, "replayed");
  assert.equal(second.from, first.from);
  assert.equal(second.leftCommits.get("d.txt"), s4.reviewed, "R is back, so its provenance stays");
});

void test("ensureSinceRevs regenerates the resolution a revision-only read names", async (t) => {
  const root = tmpDir(t, "purr-since-revs-");
  const [, s2, , s4] = buildSinceScenarios(root);
  const session = { dir: root, base: s2!.base, head: s2!.head };
  let merged = 0;
  const deps = offlineDeps({
    mergeTree: async (...args) => {
      merged += 1;
      return mergeTreeWriteTree(...args);
    },
  });
  const resolved = await ensureSinceResolution(session, s2!.reviewed, deps);
  rmSync(join(root, ".git", "objects", resolved.from.slice(0, 2), resolved.from.slice(2)));
  await ensureSinceRevs(session, [s4!.head, "head"], deps);
  assert.equal(merged, 1, "an unrelated rev re-ensures nothing");
  await ensureSinceRevs(session, [resolved.from], deps);
  assert.equal(merged, 2);
  assert.ok(git.hasObject(resolved.from, root), "T is back");
});
