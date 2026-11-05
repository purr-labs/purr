import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import type { PatchPayload } from "@purr/api-types";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const asPatchPayload = (v: unknown): PatchPayload => {
  if (
    isRecord(v) &&
    (v.patch === null || typeof v.patch === "string") &&
    typeof v.binary === "boolean"
  ) {
    return { patch: v.patch, binary: v.binary };
  }
  throw new Error("expected PatchPayload");
};

void test("GET /patch whole-PR scope returns unified diff patch", async (t: TestContext) => {
  const repo = initRepo(t, "purr-patch-whole-");
  const base = commitFile(repo, "app.ts", "const a = 1;\nconst b = 2;\n", "base");
  const head = commitFile(repo, "app.ts", "const a = 1;\nconst b = 2;\nconst c = 3;\n", "head");

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });

  const res = await fetch(`${server.pr}/patch?path=app.ts`);
  assert.equal(res.status, 200);
  const data = asPatchPayload(await res.json());
  assert.equal(data.binary, false);
  assert.ok(data.patch !== null);
  assert.ok(data.patch.includes("diff --git a/app.ts b/app.ts"));
  assert.ok(data.patch.includes("+const c = 3;"));
});

void test("GET /patch single-commit scope returns that commit's diff", async (t: TestContext) => {
  const repo = initRepo(t, "purr-patch-commit-");
  const base = commitFile(repo, "app.ts", "line 1\n", "base");
  const c1 = commitFile(repo, "app.ts", "line 1\nline 2\n", "commit 1");
  const c2 = commitFile(repo, "app.ts", "line 1\nline 2\nline 3\n", "commit 2");

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: c2.oid,
    commits: [
      { oid: c1.oid, headline: "commit 1" },
      { oid: c2.oid, headline: "commit 2" },
    ],
  });

  // Whole PR scope contains both additions
  const resWhole = await fetch(`${server.pr}/patch?path=app.ts`);
  assert.equal(resWhole.status, 200);
  const dataWhole = asPatchPayload(await resWhole.json());
  assert.ok(dataWhole.patch !== null);
  assert.ok(dataWhole.patch.includes("+line 2"));
  assert.ok(dataWhole.patch.includes("+line 3"));

  // Single commit c2 only contains line 3
  const resCommit = await fetch(`${server.pr}/patch?path=app.ts&commit=${c2.oid}`);
  assert.equal(resCommit.status, 200);
  const dataCommit = asPatchPayload(await resCommit.json());
  assert.ok(dataCommit.patch !== null);
  assert.ok(!dataCommit.patch.includes("+line 2"));
  assert.ok(dataCommit.patch.includes("+line 3"));
});

void test("GET /patch since-review scope returns diff since reviewed commit", async (t: TestContext) => {
  const repo = initRepo(t, "purr-patch-since-");
  const base = commitFile(repo, "app.ts", "line 1\n", "base");
  const c1 = commitFile(repo, "app.ts", "line 1\nline 2\n", "c1");
  const c2 = commitFile(repo, "app.ts", "line 1\nline 2\nline 3\n", "c2");

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: c2.oid,
    commits: [
      { oid: c1.oid, headline: "c1" },
      { oid: c2.oid, headline: "c2" },
    ],
  });

  const res = await fetch(`${server.pr}/patch?path=app.ts&commit=since:${c1.oid}`);
  assert.equal(res.status, 200);
  const data = asPatchPayload(await res.json());
  assert.equal(data.binary, false);
  assert.ok(data.patch !== null);
  assert.ok(!data.patch.includes("+line 2"));
  assert.ok(data.patch.includes("+line 3"));
});

void test("GET /patch rename produces rename patch (-M)", async (t: TestContext) => {
  const repo = initRepo(t, "purr-patch-rename-");
  const base = commitFile(repo, "old.txt", "hello\nworld\n", "base");

  // Rename old.txt -> new.txt and add a line
  git(repo, "mv", "old.txt", "new.txt");
  commitFile(repo, "new.txt", "hello\npurr\nworld\n", "rename and edit");
  const headOid = git(repo, "rev-parse", "HEAD");

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid,
    commits: [{ oid: headOid, headline: "rename and edit" }],
  });

  const res = await fetch(`${server.pr}/patch?path=new.txt`);
  assert.equal(res.status, 200);
  const data = asPatchPayload(await res.json());
  assert.equal(data.binary, false);
  assert.ok(data.patch !== null);
  assert.ok(data.patch.includes("diff --git a/old.txt b/new.txt"));
  assert.ok(data.patch.includes("rename from old.txt"));
  assert.ok(data.patch.includes("rename to new.txt"));
  assert.ok(data.patch.includes("+purr"));
});

void test("GET /patch file renamed within single commit but added at PR level", async (t: TestContext) => {
  const repo = initRepo(t, "purr-patch-rename-added-");
  const base = commitFile(repo, "readme.txt", "readme\n", "base");
  const c1 = commitFile(repo, "old.txt", "hello\nworld\n", "c1 add old");

  git(repo, "mv", "old.txt", "new.txt");
  commitFile(repo, "new.txt", "hello\npurr\nworld\n", "c2 rename to new");
  const c2Oid = git(repo, "rev-parse", "HEAD");

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: c2Oid,
    commits: [
      { oid: c1.oid, headline: "c1" },
      { oid: c2Oid, headline: "c2" },
    ],
  });

  // At commit c2 scope, it is a rename from old.txt to new.txt
  const res = await fetch(`${server.pr}/patch?path=new.txt&commit=${c2Oid}`);
  assert.equal(res.status, 200);
  const data = asPatchPayload(await res.json());
  assert.equal(data.binary, false);
  assert.ok(data.patch !== null);
  assert.ok(data.patch.includes("diff --git a/old.txt b/new.txt"));
  assert.ok(data.patch.includes("rename from old.txt"));
  assert.ok(data.patch.includes("rename to new.txt"));
  assert.ok(data.patch.includes("+purr"));
});

void test("GET /patch untouched file in scope returns patch: null", async (t: TestContext) => {
  const repo = initRepo(t, "purr-patch-untouched-");
  const base = commitFile(repo, "app.ts", "line 1\n", "base");
  const c1 = commitFile(repo, "other.ts", "other\n", "c1");

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
  });

  const res = await fetch(`${server.pr}/patch?path=app.ts&commit=${c1.oid}`);
  assert.equal(res.status, 200);
  const data = asPatchPayload(await res.json());
  assert.equal(data.binary, false);
  assert.equal(data.patch, null);
});

void test("GET /patch preserves whitespace changes even if ws=hide is passed", async (t: TestContext) => {
  const repo = initRepo(t, "purr-patch-ws-");
  const base = commitFile(repo, "ind.ts", "function f() {\n  return 1;\n}\n", "base");
  const head = commitFile(repo, "ind.ts", "function f() {\n    return 1;\n}\n", "indent");

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "indent" }],
  });

  // Query with ws=hide must still return the whitespace changes in the patch
  const res = await fetch(`${server.pr}/patch?path=ind.ts&ws=hide`);
  assert.equal(res.status, 200);
  const data = asPatchPayload(await res.json());
  assert.equal(data.binary, false);
  assert.ok(data.patch !== null);
  assert.ok(data.patch.includes("-  return 1;"));
  assert.ok(data.patch.includes("+    return 1;"));
});

void test("GET /patch reports binary diff", async (t: TestContext) => {
  const repo = initRepo(t, "purr-patch-bin-");
  const base = commitFile(repo, "app.txt", "text\n", "base");

  // Create binary file in commit
  const binFile = join(repo, "image.png");
  writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  git(repo, "add", "image.png");
  git(repo, "commit", "-qm", "add binary image");
  const headOid = git(repo, "rev-parse", "HEAD");

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid,
    commits: [{ oid: headOid, headline: "add binary image" }],
  });

  const res = await fetch(`${server.pr}/patch?path=image.png`);
  assert.equal(res.status, 200);
  const data = asPatchPayload(await res.json());
  assert.equal(data.binary, true);
});

void test("GET /patch without path returns 400", async (t: TestContext) => {
  const repo = initRepo(t, "purr-patch-err-");
  const base = commitFile(repo, "app.ts", "const a = 1;\n", "base");
  const head = commitFile(repo, "app.ts", "const a = 2;\n", "head");

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });

  const res = await fetch(`${server.pr}/patch`);
  assert.equal(res.status, 400);
});
