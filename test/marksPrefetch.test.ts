import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as git from "../src/git.ts";
import { prefetchScopeDiff, scopeDiffLoad } from "../src/marks.ts";
import { commitFile, initRepo, postJson, sessionFor, startPrServer } from "./helpers/prServer.ts";
import { countGitAll, countGitCatFileBatchCheck, countGitDiff } from "./helpers/gitSpy.ts";

void test("a modified file's blobs come from its diff's index line, with no blob lookup", async (t) => {
  const root = initRepo(t, "purr-a1-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const session = sessionFor(root, [base.oid, head.oid], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  const revs = { base: base.oid, head: head.oid };

  // Baseline from parseDiff directly
  const raw = await git.rawDiffOrNull({
    base: revs.base,
    head: revs.head,
    context: 0,
    dir: session.dir,
  });
  assert.notEqual(raw, null);
  assert.ok(raw !== null);
  const [parsed] = git.parseDiff(raw);
  assert.ok(parsed);
  assert.ok(parsed.oldBlob, "parseDiff should populate oldBlob from index line");
  assert.ok(parsed.newBlob, "parseDiff should populate newBlob from index line");

  // Spy to count git cat-file --batch-check
  const spy = countGitCatFileBatchCheck(t);

  const { files, cached } = await scopeDiffLoad(session, revs, "shown");
  assert.equal(cached, true);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.oldBlob, parsed.oldBlob);
  assert.equal(files[0]?.blob, parsed.newBlob);
  assert.equal(
    spy.count(),
    0,
    "blobsAtChecked should not be called when every file has an index line",
  );
});

void test("a pure rename, which has no index line, gets its blobs from a lookup", async (t) => {
  const root = initRepo(t, "purr-a2-");
  const base = commitFile(root, "old.txt", "exact content unchanged\n", "base");
  execFileSync("git", ["-C", root, "mv", "old.txt", "new.txt"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "rename"]);
  const headOid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const session = sessionFor(root, [base.oid, headOid], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  const revs = { base: base.oid, head: headOid };

  // Verify that parseDiff has NO oldBlob/newBlob for pure rename
  const raw = await git.rawDiffOrNull({
    base: revs.base,
    head: revs.head,
    context: 0,
    dir: session.dir,
  });
  assert.notEqual(raw, null);
  assert.ok(raw !== null);
  const [parsed] = git.parseDiff(raw);
  assert.ok(parsed);
  assert.equal(parsed.oldBlob, null);
  assert.equal(parsed.newBlob, null);

  const { files, cached } = await scopeDiffLoad(session, revs, "shown");
  assert.equal(cached, true);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.status, "renamed");
  assert.equal(files[0]?.oldPath, "old.txt");
  assert.equal(files[0]?.path, "new.txt");
  assert.match(files[0]?.oldBlob ?? "", /^[0-9a-f]{40}$/);
  assert.match(files[0]?.blob ?? "", /^[0-9a-f]{40}$/);
  assert.equal(files[0]?.oldBlob, base.blob);
  assert.equal(files[0]?.blob, base.blob);
});

void test("the async diff and blob lookups answer null when git fails", async (t) => {
  const root = initRepo(t, "purr-b1-");
  const res = await git.rawDiffOrNull({
    base: "0000000000000000000000000000000000000001",
    head: "0000000000000000000000000000000000000002",
    dir: root,
  });
  assert.equal(res, null);

  const blobs = await git.blobsAtChecked("HEAD", ["a.ts"], "/nonexistent-purr-path");
  assert.equal(blobs, null);
});

void test("a prefetched scope diff loads from the cache without running git", async (t) => {
  const root = initRepo(t, "purr-b2-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const session = sessionFor(root, [base.oid, head.oid], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  const revs = { base: base.oid, head: head.oid };

  await prefetchScopeDiff(session, revs, "shown");

  const gitSpy = countGitAll(t);
  const { files, cached } = await scopeDiffLoad(session, revs, "shown");
  assert.equal(cached, true);
  assert.equal(files.length, 1);
  assert.equal(files[0]?.path, "file.txt");
  assert.equal(gitSpy.count(), 0, "scopeDiffLoad should spawn zero git processes on cache hit");
});

void test("concurrent prefetches of one scope run its diff once", async (t) => {
  const root = initRepo(t, "purr-b3-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const session = sessionFor(root, [base.oid, head.oid], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  const revs = { base: base.oid, head: head.oid };

  const diffSpy = countGitDiff(t);
  await Promise.all([
    prefetchScopeDiff(session, revs, "shown"),
    prefetchScopeDiff(session, revs, "shown"),
  ]);
  assert.equal(
    diffSpy.count(),
    1,
    "concurrent prefetch should share the in-flight promise and run diff once",
  );
});

void test("a failed prefetch caches nothing", async (t) => {
  const root = initRepo(t, "purr-b4-");
  const session = sessionFor(
    root,
    ["0000000000000000000000000000000000000001", "0000000000000000000000000000000000000002"],
    {
      collapsed: [],
      notes: [],
      marks: [],
      acks: [],
    },
  );
  const revs = {
    base: "0000000000000000000000000000000000000001",
    head: "0000000000000000000000000000000000000002",
  };

  await prefetchScopeDiff(session, revs, "shown");

  const { cached } = await scopeDiffLoad(session, revs, "shown");
  assert.equal(cached, false, "failed prefetch should not cache");
});

void test("the marks routes write and read through the async prefetch", async (t) => {
  const root = initRepo(t, "purr-server-prefetch-");
  const base = commitFile(root, "file.txt", "1\n2\n", "base");
  const head = commitFile(root, "file.txt", "1\n2\n3\n", "head");
  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });

  const postRes = await postJson(`${pr}/marks`, {
    expectedBase: base.oid,
    expectedHead: head.oid,
    scope: head.oid,
    path: "file.txt",
    side: "RIGHT",
    start: 3,
    end: 3,
    on: true,
  });
  assert.equal(postRes.status, 200);

  const getRes = await fetch(`${pr}/marks?scope=${head.oid}`);
  assert.equal(getRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const getBody = (await getRes.json()) as { coverage: Record<string, unknown> };
  assert.ok(getBody.coverage);
});
