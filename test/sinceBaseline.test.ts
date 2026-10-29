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
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { defaultPrRelativeDeps } from "../src/prRelative.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import {
  createScopeResolver,
  ensureScope,
  ensureScopes,
  ensureScopeRevs,
  knownScopeRevs,
  resolvedScope,
  type ScopeDeps,
  type ScopeSession,
} from "../src/scopeResolver.ts";
import * as git from "../src/git.ts";
import { mergeTreeWriteTree } from "../src/git.ts";
import { createDisposerScope } from "../src/cache.ts";

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();
const commit = (cwd: string, message: string): string => {
  sh(cwd, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  return sh(cwd, "git rev-parse HEAD");
};
const mockSession = (
  dir: string,
  base: string,
  head: string,
  reviewed?: string,
  scope = createDisposerScope(),
  account = fakeAccount(),
): ScopeSession => ({
  dir,
  base,
  head,
  pr: { commits: [{ oid: head }, ...(reviewed ? [{ oid: reviewed }] : [])] },
  owner: { scope, account },
  account,
});

const isSession = (s: unknown): s is ScopeSession =>
  typeof s === "object" && s !== null && "head" in s;

const offlineDeps = (
  sessionOrOverrides?: ScopeSession | Partial<ScopeDeps>,
  maybeOverrides?: Partial<ScopeDeps>,
): ScopeDeps => {
  const session = isSession(sessionOrOverrides) ? sessionOrOverrides : undefined;
  const overrides = isSession(sessionOrOverrides) ? maybeOverrides : sessionOrOverrides;
  const account = session?.account ?? overrides?.account ?? fakeAccount();
  const scope = session?.owner?.scope ?? overrides?.scope ?? createDisposerScope();
  const resolver =
    overrides?.resolver ?? (account && scope ? createScopeResolver({ account, scope }) : undefined);
  const result: ScopeDeps = {
    mergeTree: defaultPrRelativeDeps.mergeTree,
    fetchOid: async () => false,
    isOnline: () => true,
    account,
    scope,
    ...(resolver ? { resolver } : {}),
    ...overrides,
  };
  if (overrides) {
    Object.defineProperties(result, Object.getOwnPropertyDescriptors(overrides));
  }
  return result;
};

void test("the seven GitHub-verified scenarios resolve to GitHub's (or the replay's) answer", async (t) => {
  const root = tmpDir(t, "purr-since-scenarios-");
  for (const s of buildSinceScenarios(root)) {
    const r = await ensureScope(
      mockSession(root, s.base, s.head, s.reviewed),
      { kind: "since", oid: s.reviewed },
      offlineDeps(),
    );
    assert.equal(r.baseline, s.expectedBaseline, s.name);
    assert.equal(r.status, s.expectedStatus, s.name);
    assert.deepEqual(patchLines(root, r.left, s.head), s.expectedLines, s.name);
  }
});

void test("a review at head is at-head", async (t) => {
  const root = tmpDir(t, "purr-since-head-");
  const [s1] = buildSinceScenarios(root);
  const r = await ensureScope(
    mockSession(root, s1!.base, s1!.head, s1!.head),
    { kind: "since", oid: s1!.head },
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
  const r = await ensureScope(
    mockSession(root, init, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
  assert.equal(r.baseline, "exact");
  assert.deepEqual(patchLines(root, r.left, head), ["-u2"]);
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
  const r = await ensureScope(
    mockSession(root, squash, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
  assert.equal(r.baseline, "replayed");
  assert.deepEqual(patchLines(root, r.left, head), ["+and an edit"]);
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
  const r = await ensureScope(
    mockSession(root, base, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
  assert.equal(r.baseline, "replayed");
  assert.deepEqual(patchLines(root, r.left, head), ["+pr 2"]);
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
  const r = await ensureScope(
    mockSession(root, newBase, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
  assert.equal(r.baseline, "replayed");
  assert.deepEqual(patchLines(root, r.left, head), ["-x1", "+x2"]);
});

void test("a file R added and the author later deleted: the deletion shows, both paths are known, leftCommit is R", async (t) => {
  const { root, init } = small(t, "purr-since-delete-");
  sh(root, "git checkout -q -b pr");
  writeFileSync(join(root, "obsolete.ts"), "export {};\n");
  const reviewed = commit(root, "add obsolete");
  rmSync(join(root, "obsolete.ts"));
  const head = commit(root, "drop obsolete");
  const r = await ensureScope(
    mockSession(root, init, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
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
  const r = await ensureScope(
    mockSession(root, init, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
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
  const r = await ensureScope(
    mockSession(root, base, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
  assert.equal(r.baseline, "replayed");
  assert.equal(r.leftCommits.get("a.txt"), reviewed);
  assert.equal(r.leftCommits.get("u.txt"), base);
  assert.equal(r.leftCommits.has("both.txt"), false);
});

void test("a since replay with a content conflict now resolves to R's side (replayed, not approximate)", async (t) => {
  // PR 8 shape: R = c1 (two-branch), main changes the same line; the author later resolves and edits.
  const s = buildShapes(tmpDir(t, "purr-since-conflict-x-"));
  const session: any = mockSession(s.root, s.p8.base, s.p8.c2, s.p8.c1);
  const r = await ensureScope(session, { kind: "since", oid: s.p8.c1 }, offlineDeps());
  assert.equal(r.baseline, "replayed");
  assert.deepEqual(patchLines(s.root, r.left, s.p8.c2), [
    "-two-branch",
    "-three",
    "+two-resolved",
    "+three-branch",
  ]);
});

void test("a binary file changed on both sides resolves to R's blob under -X ours", async (t) => {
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
  const r = await ensureScope(
    mockSession(root, newMain, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
  assert.equal(r.baseline, "replayed");
  assert.equal(r.status, "changes");
  assert.ok(r.paths.has("bin.dat"));
  assert.ok(sh(root, `git diff --name-only ${r.left} ${head}`).includes("bin.dat"));
});

void test("a structural conflict resolves to the reviewed side: deleted then, deleted now, nothing new", async (t) => {
  const root = tmpDir(t, "purr-since-struct-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "f.txt"), "f\n");
  writeFileSync(join(root, "keep.txt"), "k\n");
  commit(root, "init");
  sh(root, "git checkout -q -b pr");
  sh(root, "git rm -q f.txt");
  const reviewed = commit(root, "pr deletes f");
  sh(root, "git checkout -q main");
  appendFileSync(join(root, "f.txt"), "changed\n");
  const newMain = commit(root, "main modifies f");
  sh(
    root,
    `git checkout -q pr && (git -c user.email=t@t -c user.name=t merge -q --no-edit main || true) && git rm -q f.txt && git -c user.email=t@t -c user.name=t commit -q --no-edit`,
  );
  const head = sh(root, "git rev-parse HEAD");
  const r = await ensureScope(
    mockSession(root, newMain, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
  assert.equal(r.baseline, "replayed");
  assert.equal(r.reason, undefined);
  assert.deepEqual([...r.conflicted], ["f.txt"]);
  assert.equal(sh(root, `git ls-tree ${r.left} -- f.txt`), "");
  assert.equal(r.status, "unchanged");
});

void test("mergeTree is called with the author's side FIRST (reviewed, base), plain when clean", async (t) => {
  const root = tmpDir(t, "purr-since-order-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session: any = mockSession(root, s2.base, s2.head, s2.reviewed);
  const calls: string[][] = [];
  await ensureScope(
    session,
    { kind: "since", oid: s2.reviewed },
    offlineDeps({
      mergeTree: async (ours, theirs, dir, options) => {
        calls.push([ours, theirs, String(options?.favorOurs === true)]);
        return git.mergeTreeWriteTree(ours, theirs, dir, options);
      },
    }),
  );
  // A clean replay is the plain merge alone: -X ours only runs on a conflict.
  assert.deepEqual(calls, [[s2.reviewed, s2.base, "false"]]);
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
  const r = await ensureScope(
    mockSession(root, init, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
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
  const r = await ensureScope(
    mockSession(root, init, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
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
  const r = await ensureScope(
    mockSession(root, init, head, reviewed),
    { kind: "since", oid: reviewed },
    offlineDeps(),
  );
  assert.equal(r.status, "changes");
  assert.ok(r.paths.has("sub"));
});

void test("an unfetchable R is unavailable/fetch with B..head, status changes even when that diff is empty", async (t) => {
  const { root, init } = small(t, "purr-since-unavailable-");
  const r = await ensureScope(
    mockSession(root, init, init, "a".repeat(40)),
    { kind: "since", oid: "a".repeat(40) },
    offlineDeps(),
  );
  assert.equal(r.baseline, "unavailable");
  assert.equal(r.reason, "fetch");
  assert.equal(r.left, init);
  assert.equal(r.status, "changes");
});

void test("offline, a missing R is unavailable/offline and no fetch is attempted", async (t) => {
  const { root, init } = small(t, "purr-since-offline-");
  let fetched = 0;
  const r = await ensureScope(
    mockSession(root, init, init, "a".repeat(40)),
    { kind: "since", oid: "a".repeat(40) },
    offlineDeps({
      isOnline: () => false,
      fetchOid: async () => {
        fetched += 1;
        return false;
      },
    }),
  );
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
  const r = await ensureScope(
    mockSession(clone, s2.base, s2.head, s2.reviewed),
    { kind: "since", oid: s2.reviewed },
    offlineDeps({
      mergeTree: async (...args) => {
        merged += 1;
        return mergeTreeWriteTree(...args);
      },
      fetchOid: async () => {
        fetched += 1;
        return false;
      },
    }),
  );
  assert.equal(r.baseline, "approximate");
  assert.equal(r.reason, "shallow");
  assert.equal(merged, 0, "merge-tree must never run on a shallow clone");
  assert.equal(fetched, 0, "a shallow clone must never fetch R");
});

void test("ensureScope is single-flight per session and R, and cached for sync readers", async (t) => {
  const root = tmpDir(t, "purr-since-single-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session: any = mockSession(root, s2.base, s2.head, s2.reviewed);
  let merged = 0;
  const deps = offlineDeps(session, {
    mergeTree: async (...args) => {
      merged += 1;
      return mergeTreeWriteTree(...args);
    },
  });
  const [a, b] = await Promise.all([
    ensureScope(session, { kind: "since", oid: s2.reviewed }, deps),
    ensureScope(session, { kind: "since", oid: s2.reviewed }, deps),
  ]);
  assert.equal(merged, 1);
  assert.equal(a, b);
  assert.equal(await resolvedScope(session, `since:${s2.reviewed}`), a);
  assert.ok(knownScopeRevs(session).has(a.left) && knownScopeRevs(session).has(s2.reviewed));
});

void test("a pruned baseline tree is regenerated on the next ensure", async (t) => {
  const root = tmpDir(t, "purr-since-regen-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session: any = mockSession(root, s2.base, s2.head, s2.reviewed);
  let merged = 0;
  const deps = offlineDeps(session, {
    mergeTree: async (...args) => {
      merged += 1;
      return mergeTreeWriteTree(...args);
    },
  });
  const first = await ensureScope(session, { kind: "since", oid: s2.reviewed }, deps);
  rmSync(join(root, ".git", "objects", first.left.slice(0, 2), first.left.slice(2)));
  await ensureScopes(session, [{ kind: "since", oid: s2.reviewed }], deps);
  const second = await resolvedScope(session, `since:${s2.reviewed}`);
  assert.equal(merged, 2);
  assert.equal(second.left, first.left, "the replay is deterministic");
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
    await git.hasCommit(s3.reviewed, clone),
    false,
    "s3.reviewed must not be in shallow clone of s2",
  );
  // Compute base and head locally in the shallow clone
  const head = sh(clone, "git rev-parse HEAD");
  const base = sh(clone, "git rev-parse HEAD^");
  let merged = 0;
  let fetched = 0;
  const r = await ensureScope(
    mockSession(clone, base, head, s3.reviewed),
    { kind: "since", oid: s3.reviewed },
    offlineDeps({
      isOnline: () => true,
      mergeTree: async (...args) => {
        merged += 1;
        return mergeTreeWriteTree(...args);
      },
      fetchOid: async () => {
        fetched += 1;
        return false;
      },
    }),
  );
  assert.equal(r.baseline, "unavailable");
  assert.equal(r.reason, "shallow");
  assert.equal(fetched, 0, "a shallow clone must never fetch R");
  assert.equal(merged, 0, "a shallow clone must never run merge-tree");
});

void test("a pruned R with T still present keeps the replay; a failed re-fetch only drops R's provenance, once", async (t) => {
  const root = tmpDir(t, "purr-since-pruned-r-");
  const s4 = buildSinceScenarios(root)[3]!;
  const session: any = mockSession(root, s4.base, s4.head, s4.reviewed);
  let fetched = 0;
  let merged = 0;
  const deps = offlineDeps(session, {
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
  const first = await ensureScope(session, { kind: "since", oid: s4.reviewed }, deps);
  assert.equal(first.baseline, "replayed");
  assert.equal(first.leftCommits.get("d.txt"), s4.reviewed, "d.txt's left side is R's blob");
  // The rebase left R on no branch, so gc may prune it once it expires.
  rmSync(join(root, ".git", "objects", s4.reviewed.slice(0, 2), s4.reviewed.slice(2)));
  await ensureScopes(session, [{ kind: "since", oid: s4.reviewed }], deps);
  const second = await resolvedScope(session, `since:${s4.reviewed}`);
  assert.equal(fetched, 1, "R is fetched again once");
  assert.equal(second.baseline, "replayed", "T is still readable, so the replay stands");
  assert.equal(second.left, first.left);
  assert.equal(second.status, first.status);
  assert.equal(merged, 1, "nothing is recomputed while T exists");
  assert.equal(
    second.leftCommits.has("d.txt"),
    false,
    "R can no longer back blame or commit anchors",
  );
  assert.equal(await resolvedScope(session, `since:${s4.reviewed}`), second);
  await ensureScopes(session, [{ kind: "since", oid: s4.reviewed }], deps);
  const third = await resolvedScope(session, `since:${s4.reviewed}`);
  assert.equal(fetched, 1, "a failed re-fetch is not retried on every request");
  assert.equal(third, second);
});

void test("a pruned R that re-fetches keeps the replay and its provenance", async (t) => {
  const root = tmpDir(t, "purr-since-pruned-r-ok-");
  const s4 = buildSinceScenarios(root)[3]!;
  const session: any = mockSession(root, s4.base, s4.head, s4.reviewed);
  const objectPath = join(root, ".git", "objects", s4.reviewed.slice(0, 2), s4.reviewed.slice(2));
  const saved = readFileSync(objectPath);
  let fetched = 0;
  const deps = offlineDeps(session, {
    isOnline: () => true,
    fetchOid: async () => {
      fetched += 1;
      writeFileSync(objectPath, saved);
      return true;
    },
  });
  const first = await ensureScope(session, { kind: "since", oid: s4.reviewed }, deps);
  rmSync(objectPath);
  await ensureScopes(session, [{ kind: "since", oid: s4.reviewed }], deps);
  const second = await resolvedScope(session, `since:${s4.reviewed}`);
  assert.equal(fetched, 1);
  assert.equal(second.baseline, "replayed");
  assert.equal(second.left, first.left);
  assert.equal(second.leftCommits.get("d.txt"), s4.reviewed, "R is back, so its provenance stays");
});

void test("ensureScopeRevs regenerates the resolution a revision-only read names", async (t) => {
  const root = tmpDir(t, "purr-since-revs-");
  const [, s2, , s4] = buildSinceScenarios(root);
  const session: any = mockSession(root, s2!.base, s2!.head, s2!.reviewed);
  let merged = 0;
  const deps = offlineDeps(session, {
    mergeTree: async (...args) => {
      merged += 1;
      return mergeTreeWriteTree(...args);
    },
  });
  const resolved = await ensureScope(session, { kind: "since", oid: s2!.reviewed }, deps);
  rmSync(join(root, ".git", "objects", resolved.left.slice(0, 2), resolved.left.slice(2)));
  await ensureScopeRevs(session, [s4!.head, "head"], deps);
  assert.equal(merged, 1, "an unrelated rev re-ensures nothing");
  await ensureScopeRevs(session, [resolved.left], deps);
  assert.equal(merged, 2);
  assert.ok(await git.hasObject(resolved.left, root), "T is back");
});
