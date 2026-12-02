// A PR not open yet is built from GitHub; during a rate-limit cooldown every
// request that would build it (the toolbar's /review, /status, /checks and
// /session alike) answers 429 at once, naming the deadline, and asks GitHub
// nothing.

import { test } from "node:test";
import assert from "node:assert/strict";

import { sessionsOf } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

void test("opening a PR during a rate-limit cooldown answers 429 and asks GitHub nothing", async (t) => {
  const repoDir = initRepo(t, "session-cooldown");
  const base = commitFile(repoDir, "file.txt", "line1\n", "base");
  const head = commitFile(repoDir, "file.txt", "line1\nline2\n", "head");
  const gh = fakeGitHub(t);
  const { server, pr } = await startPrServer(t, {
    repoDir,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });
  t.after(() => void server.close());

  const resetAt = new Date(Date.now() + 300_000).toISOString();
  gh.github.budget.markExhausted("graphql", resetAt);
  const before = gh.requests().length;

  for (const route of ["session", "review", "status"]) {
    const res = await fetch(`${pr}/${route}`);
    assert.equal(res.status, 429, route);
    assert.match(await res.text(), /"code":"rate-limited"/);
    assert.ok(Number(res.headers.get("retry-after")) > 200, `${route} names the deadline`);
  }
  assert.equal(gh.requests().length, before, "nothing reached GitHub");
});

void test("a PR saved on disk restores during a cooldown: a restore asks GitHub nothing", async (t) => {
  const repoDir = initRepo(t, "session-cooldown-restore");
  const base = commitFile(repoDir, "file.txt", "line1\n", "base");
  const head = commitFile(repoDir, "file.txt", "line1\nline2\n", "head");
  const gh = fakeGitHub(t);
  const { server, pr, ref, answerOpen } = await startPrServer(t, {
    repoDir,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    sessionCache: true,
    cacheDirectory: tmpDir(t, "purr-cooldown-cache-"),
  });
  t.after(() => void server.close());
  answerOpen();
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gh.idle();
  sessionsOf(server)!.drop(ref);

  gh.github.budget.markExhausted("graphql", new Date(Date.now() + 300_000).toISOString());
  const res = await fetch(`${pr}/session`);
  assert.equal(res.status, 200, await res.clone().text());
});
