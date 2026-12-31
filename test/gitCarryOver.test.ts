// Git plumbing the rebase carry-over plans with: missing objects, independent
// tips, chain logs, patch ids, range-diff pairs, name-status, async line maps
// and fetching one commit by oid.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as git from "../src/git.ts";
import * as marks from "../src/marks.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[k];

const run = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const repo = (t: TestContext): string => {
  const dir = join(tmpDir(t, "purr-carry-git-"), "w");
  mkdirSync(dir);
  run(dir, "init", "-q", "-b", "main");
  run(dir, "config", "user.name", "tester");
  run(dir, "config", "user.email", "tester@example.com");
  return dir;
};

/** Writes `files`, commits them as `message` (at `date` when given) and returns the oid. */
const commit = (
  dir: string,
  files: Record<string, string>,
  message: string,
  date?: string,
): string => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
    run(dir, "add", path);
  }
  const env = date
    ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
    : process.env;
  execFileSync("git", ["-C", dir, "commit", "-qm", message], { env });
  return run(dir, "rev-parse", "HEAD");
};

const SIX = "1\n2\n3\n4\n5\n6\n";

void test("missingObjects names the oids the clone does not have", async (t) => {
  const dir = repo(t);
  const a = commit(dir, { "a.txt": SIX }, "base");
  const bogus = "f".repeat(40);
  assert.deepEqual(await git.missingObjects([a, bogus], dir), new Set([bogus]));
  assert.deepEqual(await git.missingObjects([], dir), new Set());
});

void test("independentTips drops ancestors and puts the newest tip first", async (t) => {
  const dir = repo(t);
  const b = commit(dir, { "a.txt": SIX }, "base", "2026-01-01T00:00:00Z");
  const older = commit(dir, { "a.txt": `${SIX}x\n` }, "x", "2026-01-02T00:00:00Z");
  run(dir, "checkout", "-q", "-b", "other", b);
  const newer = commit(dir, { "a.txt": `${SIX}y\n` }, "y", "2026-01-03T00:00:00Z");
  assert.deepEqual(await git.independentTips([older, b, newer], dir), [newer, older]);
  assert.deepEqual(await git.independentTips([], dir), []);
});

void test("chainLog lists the chain oldest first, with parents, author and full message", async (t) => {
  const dir = repo(t);
  const b = commit(dir, { "a.txt": SIX }, "base");
  run(dir, "checkout", "-q", "-b", "feature");
  const c1 = commit(dir, { "b.txt": "b\n" }, "subject\n\nbody line\n");
  run(dir, "checkout", "-q", "main");
  const side = commit(dir, { "c.txt": "c\n" }, "side");
  run(dir, "checkout", "-q", "feature");
  run(dir, "merge", "-q", "--no-ff", "-m", "merge main", "main");
  const m = run(dir, "rev-parse", "HEAD");

  const log = await git.chainLog(b, m, dir);
  assert.ok(log);
  assert.deepEqual(new Set(log.map((c) => c.oid)), new Set([c1, side, m]));
  assert.equal(log.at(-1)!.oid, m);
  assert.equal(log.at(-1)!.parents.length, 2);
  const first = log.find((c) => c.oid === c1)!;
  assert.deepEqual(first.parents, [b]);
  assert.equal(first.authorName, "tester");
  assert.equal(first.authorEmail, "tester@example.com");
  assert.equal(first.message.trimEnd(), "subject\n\nbody line");
  assert.equal(await git.chainLog(b, "f".repeat(40), dir), null);
});

void test("patchIds of a change that is too large are none, and of a failure are not known", async (t) => {
  const dir = repo(t);
  const played = async (launch: Parameters<typeof git.setGitLauncherForTests>[0]) => {
    const restore = git.setGitLauncherForTests(launch);
    try {
      return await git.patchIds("a", "b", dir);
    } finally {
      restore();
    }
  };
  // It never stops talking.
  const endless = await played((base) => ({
    ...base,
    spawn: (_, options) => spawn("yes", options),
  }));
  assert.deepEqual(endless, new Map());
  assert.equal(await played((base) => base), null, "no such revisions");
});

void test("patchIds survive a cherry-pick onto a moved base, and skip merges", async (t) => {
  const dir = repo(t);
  const b = commit(dir, { "a.txt": SIX }, "base");
  run(dir, "checkout", "-q", "-b", "old");
  const p = commit(dir, { "a.txt": `${SIX}seven\n` }, "p");
  run(dir, "checkout", "-q", "main");
  const b2 = commit(dir, { "z.txt": "z\n" }, "base2");
  run(dir, "checkout", "-q", "-b", "new");
  run(dir, "cherry-pick", p);
  const p2 = run(dir, "rev-parse", "HEAD");

  const oldIds = await git.patchIds(b, p, dir);
  const newIds = await git.patchIds(b2, p2, dir);
  assert.ok(oldIds && newIds);
  assert.ok(oldIds.get(p));
  assert.equal(newIds.get(p2), oldIds.get(p));

  run(dir, "checkout", "-q", "-b", "topic", b2);
  commit(dir, { "t.txt": "t\n" }, "topic");
  run(dir, "checkout", "-q", "new");
  run(dir, "merge", "-q", "--no-ff", "-m", "merge topic", "topic");
  const m = run(dir, "rev-parse", "HEAD");
  const withMerge = await git.patchIds(b2, m, dir);
  assert.ok(withMerge);
  assert.equal(withMerge.has(m), false);
  assert.deepEqual(await git.patchIds(b2, b2, dir), new Map());
});

void test("rangeDiffPairs pairs a commit whose message and patch both changed", async (t) => {
  const dir = repo(t);
  const b = commit(dir, { "a.txt": SIX }, "base");
  run(dir, "checkout", "-q", "-b", "old");
  const o1 = commit(dir, { "a.txt": `${SIX}seven\neight\n` }, "add seven and eight");
  const o2 = commit(dir, { "b.txt": "x\n" }, "add b");
  run(dir, "checkout", "-q", "-b", "new", b);
  const n1 = commit(dir, { "a.txt": `${SIX}seven\nEIGHT\n` }, "add seven and EIGHT (reworded)");
  const n2 = commit(dir, { "b.txt": "x\n" }, "add b");

  assert.deepEqual(
    await git.rangeDiffPairs(b, o2, b, n2, dir),
    new Map([
      [o1, n1],
      [o2, n2],
    ]),
  );
  assert.equal(await git.rangeDiffPairs(b, "f".repeat(40), b, n2, dir), null);

  // range-diff runs its own log, which reads diff.orderFile: a missing file
  // there must not fail it (design 2026-12-09 §6).
  run(dir, "config", "diff.orderFile", join(dir, "no-such-order-file"));
  assert.deepEqual(
    await git.rangeDiffPairs(b, o2, b, n2, dir),
    new Map([
      [o1, n1],
      [o2, n2],
    ]),
  );
});

void test("rangeDiffPairs pairs a commit whose message is empty", async (t) => {
  const dir = repo(t);
  const b = commit(dir, { "a.txt": SIX }, "base");
  run(dir, "checkout", "-q", "-b", "old");
  writeFileSync(join(dir, "a.txt"), `${SIX}seven\n`);
  run(dir, "commit", "-q", "-a", "--allow-empty-message", "-m", "");
  const o1 = run(dir, "rev-parse", "HEAD");
  run(dir, "checkout", "-q", "-b", "new", b);
  const moved = commit(dir, { "z.txt": "z\n" }, "move the base");
  writeFileSync(join(dir, "a.txt"), `${SIX}seven\n`);
  run(dir, "commit", "-q", "-a", "--allow-empty-message", "-m", "");
  const n1 = run(dir, "rev-parse", "HEAD");
  assert.deepEqual(await git.rangeDiffPairs(b, o1, moved, n1, dir), new Map([[o1, n1]]));
});

void test("nameStatus follows a rename", async (t) => {
  const dir = repo(t);
  const b = commit(dir, { "a.txt": `${SIX}${SIX}` }, "base");
  run(dir, "mv", "a.txt", "moved.txt");
  run(dir, "commit", "-qm", "move");
  const c = run(dir, "rev-parse", "HEAD");
  assert.deepEqual(await git.nameStatus(b, c, dir), [
    { status: "renamed", oldPath: "a.txt", path: "moved.txt" },
  ]);
  assert.equal(await git.nameStatus(b, "f".repeat(40), dir), null);
});

void test("the async line map and diff attribute match the sync ones", async (t) => {
  const dir = repo(t);
  const one = commit(dir, { "a.txt": SIX, ".gitattributes": "*.dat diff\n" }, "one");
  const two = commit(dir, { "a.txt": "1\n2\nthree\n4\n5\n6\n7\n" }, "two");
  const from = run(dir, "rev-parse", `${one}:a.txt`);
  const to = run(dir, "rev-parse", `${two}:a.txt`);
  assert.deepEqual(await git.lineMapBlobs(from, to, dir), await git.lineMapBlobs(from, to, dir));
  assert.equal((await git.lineMapBlobs(from, to, dir)).status, "mapped");
  assert.deepEqual(await git.lineMapBlobs(from, from, dir), { status: "same", hunks: [] });
  assert.deepEqual(await git.lineMapBlobs("absent", to, dir), {
    status: "absent",
    hunks: [],
  });
  assert.equal(await git.diffAttrForcesText("x.dat", dir), true);
  assert.equal(await git.diffAttrForcesText("a.txt", dir), false);
});

void test("a binary blob pair's line map is absent unless an attribute forces text, sync and async", async (t) => {
  const dir = repo(t);
  const one = commit(dir, { "a.bin": "x\0y\n" }, "one");
  const two = commit(dir, { "a.bin": "x\0z\n" }, "two");
  const from = run(dir, "rev-parse", `${one}:a.bin`);
  const to = run(dir, "rev-parse", `${two}:a.bin`);
  const absent = { status: "absent", hunks: [] };
  assert.deepEqual(await git.lineMapBlobs(from, to, dir), absent);
  assert.deepEqual(await git.lineMapBlobs(from, to, dir), absent);
  // Forced to text, the pair maps its one changed line.
  const forced = {
    status: "mapped",
    hunks: [{ fromStart: 1, fromCount: 1, toStart: 1, toCount: 1 }],
  };
  assert.deepEqual(await git.lineMapBlobs(from, to, dir, true), forced);
  assert.deepEqual(await git.lineMapBlobs(from, to, dir, true), forced);
});

void test("fetchOid fetches a commit no ref names, and says why it could not", async (t) => {
  // A proxy in the environment would answer for the dead remote below.
  for (const k of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    const prev = process.env[k];
    delete process.env[k];
    t.after(() => {
      if (prev !== undefined) process.env[k] = prev;
    });
  }
  const root = tmpDir(t, "purr-carry-fetch-");
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  run(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  const work = join(root, "w");
  mkdirSync(work);
  run(work, "init", "-q", "-b", "main");
  run(work, "config", "user.name", "tester");
  run(work, "config", "user.email", "tester@example.com");
  commit(work, { "a.txt": SIX }, "base");
  run(work, "checkout", "-q", "-b", "old");
  const old = commit(work, { "a.txt": `${SIX}seven\n` }, "old");
  run(work, "push", "-q", origin, "main", "old");
  run(origin, "update-ref", "-d", "refs/heads/old");
  const clone = join(root, "clone");
  execFileSync("git", ["clone", "-q", "--no-local", origin, clone], { stdio: "ignore" });

  // purr's clones name the PR head by FETCH_HEAD: a side fetch must leave it.
  const account = fakeAccount({ host: "github.com" });
  run(clone, "fetch", "-q", "origin", "main");
  const fetchHead = readFileSync(join(clone, ".git", "FETCH_HEAD"), "utf8");
  assert.equal(await git.hasCommit(old, clone), false);
  assert.equal(await git.fetchOidOutcome(old, clone, { account }), "fetched");
  assert.equal(await git.hasCommit(old, clone), true);
  assert.equal(readFileSync(join(clone, ".git", "FETCH_HEAD"), "utf8"), fetchHead);
  // The remote answers, without the commit.
  assert.equal(await git.fetchOidOutcome("f".repeat(40), clone, { account }), "failed");
  assert.equal(await git.fetchOid("f".repeat(40), clone, { account }), false);
  // Nothing listens on port 9: git cannot reach the remote at all.
  run(clone, "remote", "set-url", "origin", "https://127.0.0.1:9/x.git");
  const prevProto = process.env.GIT_ALLOW_PROTOCOL;
  process.env.GIT_ALLOW_PROTOCOL = "file:https";
  try {
    assert.equal(await git.fetchOidOutcome("f".repeat(40), clone, { account }), "unreachable");
  } finally {
    if (prevProto === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = prevProto;
  }
});

void test("isShallowRepository and mergeBaseOf", async (t) => {
  const dir = repo(t);
  const b = commit(dir, { "a.txt": SIX }, "base");
  const x = commit(dir, { "a.txt": `${SIX}x\n` }, "x");
  run(dir, "checkout", "-q", "-b", "other", b);
  const y = commit(dir, { "a.txt": `${SIX}y\n` }, "y");
  assert.equal(await git.isShallowRepository(dir), false);
  const shallow = join(tmpDir(t, "purr-carry-shallow-"), "s");
  execFileSync("git", ["clone", "-q", "--depth", "1", `file://${dir}`, shallow]);
  assert.equal(await git.isShallowRepository(shallow), true);
  assert.equal(await git.mergeBaseOf(x, y, dir), b);
  assert.equal(await git.mergeBaseOf(x, "f".repeat(40), dir), null);
});

void test("getBlobLineMap fills the cache getBlobLineMap reads", async (t) => {
  const dir = repo(t);
  const one = commit(dir, { "a.txt": SIX }, "one");
  const two = commit(dir, { "a.txt": "1\n2\nthree\n4\n5\n6\n7\n" }, "two");
  const from = run(dir, "rev-parse", `${one}:a.txt`);
  const to = run(dir, "rev-parse", `${two}:a.txt`);
  const session = sessionFor(dir, [one, two], { marks: [], acks: [], notes: [], collapsed: [] });
  const async = await marks.getBlobLineMap(session, from, to, "a.txt");
  assert.equal(await marks.getBlobLineMap(session, from, to, "a.txt"), async);
  assert.equal(marks.cachedScopeDiff(session, { base: one, head: two }, "shown"), null);
  await marks.prefetchScopeDiff(session, { base: one, head: two }, "shown");
  assert.equal(
    marks.cachedScopeDiff(session, { base: one, head: two }, "shown")?.[0]?.path,
    "a.txt",
  );
});

void test("concurrent getBlobLineMap reads of one pair share one git call", async (t) => {
  const dir = repo(t);
  const one = commit(dir, { "a.txt": SIX }, "one");
  const two = commit(dir, { "a.txt": "1\n2\nthree\n4\n5\n6\n7\n" }, "two");
  const from = run(dir, "rev-parse", `${one}:a.txt`);
  const to = run(dir, "rev-parse", `${two}:a.txt`);
  const session = sessionFor(dir, [one, two], { marks: [], acks: [], notes: [], collapsed: [] });
  const [a, b] = await Promise.all([
    marks.getBlobLineMap(session, from, to, "a.txt"),
    marks.getBlobLineMap(session, from, to, "a.txt"),
  ]);
  // One computation answered both readers: the same payload, not two equal ones.
  assert.equal(a, b);
});
