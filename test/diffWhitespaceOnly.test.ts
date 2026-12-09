import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { installGitCallSpy } from "./helpers/gitSpy.ts";
import { flakyGit } from "./helpers/flakyGit.ts";

void test("GET /diff?path=ind.ts&ws=hide answers whitespaceOnly with no second git diff", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-ws-only-");
  const base = commitFile(repo, "ind.ts", "function f() {\n  return 1;\n}\n", "base");
  const head = commitFile(repo, "ind.ts", "function f() {\n    return 1;\n}\n", "indent");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "indent" }],
  });

  const spy = installGitCallSpy(t, "*diff*ind.ts*");
  const res = await fetch(`${server.pr}/diff?path=ind.ts&ws=hide`);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const data = (await res.json()) as { files: unknown[]; whitespaceOnly: boolean };
  assert.deepEqual(data.files, []);
  assert.equal(data.whitespaceOnly, true);
  assert.equal(spy.count(), 1, "sees no second git diff for the emptied path");
});

void test("a hidden diff fails loudly when its git diff cannot be read", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-ws-flaky-");
  const base = commitFile(repo, "ind.ts", "function f() {\n  return 1;\n}\n", "base");
  const head = commitFile(repo, "ind.ts", "function f() {\n    return 1;\n}\n", "indent");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "indent" }],
  });

  // The hidden view derives from the one shown diff; there is no separate `-w` run.
  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  const res = await fetch(`${server.pr}/diff?path=ind.ts&ws=hide`);
  assert.equal(res.status, 500);
});
