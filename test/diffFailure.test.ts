import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { flakyGit } from "./helpers/flakyGit.ts";

void test("GET /diff when git diff fails answers 500 error, not 200 with empty files", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-fail-plain-");
  const base = commitFile(repo, "f.ts", "const a = 1;\n", "base");
  const head = commitFile(repo, "f.ts", "const a = 2;\n", "change");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "change" }],
  });

  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  const res = await fetch(`${server.pr}/diff?path=f.ts`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- error payload
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /git diff failed/i);
});

// The hidden pane derives from the shown diff and keeps its strictness.
void test("GET /diff?ws=hide when git diff fails answers 500 error, not 200 with empty files", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-fail-ws-");
  const base = commitFile(repo, "f.ts", "const a = 1;\n", "base");
  const head = commitFile(repo, "f.ts", "const a = 2;\n", "change");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "change" }],
  });

  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  const res = await fetch(`${server.pr}/diff?path=f.ts&ws=hide`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- error payload
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /git diff failed/i);
});

void test("GET /commit/diff when git diff fails answers 500 error", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-fail-commit-");
  const base = commitFile(repo, "f.ts", "const a = 1;\n", "base");
  const head = commitFile(repo, "f.ts", "const a = 2;\n", "change");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "change" }],
  });

  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  const res = await fetch(`${server.pr}/commit/diff?oid=${head.oid}`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- error payload
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /git diff failed/i);
});

void test("POST /diff/bulk when git diff fails answers 500 error", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-fail-bulk-");
  const base = commitFile(repo, "f.ts", "const a = 1;\n", "base");
  const head = commitFile(repo, "f.ts", "const a = 2;\n", "change");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "change" }],
  });

  // Warm known paths so requireKnownPath succeeds from cache
  const warm = await fetch(`${server.pr}/session`);
  assert.equal(warm.status, 200);

  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  const res = await fetch(`${server.pr}/diff/bulk`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ paths: ["f.ts"], context: 3 }),
  });
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- error payload
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /git diff failed/i);
});

void test("GET /shape when git diff fails answers 500 error", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-fail-shape-");
  const base = commitFile(repo, "f.ts", "const a = 1;\n", "base");
  const head = commitFile(repo, "f.ts", "const a = 2;\n", "change");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "change" }],
  });

  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  const res = await fetch(`${server.pr}/shape`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- error payload
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /git diff failed/i);
});

void test("GET /shape?ws=hide when git diff fails answers 500 error, then recovers and caches", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-fail-shape-ws-");
  const base = commitFile(repo, "f.ts", "const a = 1;\n", "base");
  const head = commitFile(repo, "f.ts", "const a = 2;\n", "change");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "change" }],
  });

  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  const res = await fetch(`${server.pr}/shape?ws=hide`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- error payload
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /git diff failed/i);

  gits.heal();
  const recovered = await fetch(`${server.pr}/shape?ws=hide`);
  assert.equal(recovered.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- shape payload
  const shape = (await recovered.json()) as { files: { path: string; regions: number[] }[] };
  assert.deepEqual(
    shape.files.map((f) => [f.path, f.regions]),
    [["f.ts", [1, 1, 1, 1]]],
  );
  const calls = gits.calls();
  assert.equal((await fetch(`${server.pr}/shape?ws=hide`)).status, 200);
  assert.equal(gits.calls(), calls, "the recovered shape is cached");
});

void test("GET /search?q=foo&mode=diff when git diff fails answers 500 error", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-fail-search-");
  const base = commitFile(repo, "f.ts", "const a = 1;\n", "base");
  const head = commitFile(repo, "f.ts", "const a = 2;\n", "change");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "change" }],
  });

  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  const res = await fetch(`${server.pr}/search?q=a&mode=diff`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- error payload
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /git diff failed/i);
});

void test("GET /search?q=foo&mode=repo when git diff fails answers 500 error", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-fail-search-repo-");
  const base = commitFile(repo, "f.ts", "const a = 1;\n", "base");
  const head = commitFile(repo, "f.ts", "const a = 2;\n", "change");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "change" }],
  });

  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  const res = await fetch(`${server.pr}/search?q=a&mode=repo`);
  assert.equal(res.status, 500);
  // oxlint-disable-next-line no-unsafe-type-assertion -- error payload
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /git diff failed/i);
});

void test("an honest empty diff for a mode flip answers 200", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-honest-mode-");
  const base = commitFile(repo, "script.sh", "#!/bin/sh\necho hi\n", "base");
  // Change file mode to 755
  execFileSync("chmod", ["+x", `${repo}/script.sh`]);
  execFileSync("git", ["-C", repo, "add", "script.sh"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "chmod"]);
  const headOid = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid,
    commits: [{ oid: headOid, headline: "chmod" }],
  });

  const res = await fetch(`${server.pr}/diff?path=script.sh`);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- diff payload
  const data = (await res.json()) as {
    files: Array<{ oldMode?: string; newMode?: string; hunks: unknown[] }>;
  };
  assert.equal(data.files.length, 1);
  assert.equal(data.files[0]?.hunks.length, 0);
  assert.equal(data.files[0]?.oldMode, "100644");
  assert.equal(data.files[0]?.newMode, "100755");
});

void test("an honest empty diff for whitespace-only with ws=hide answers 200", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-honest-ws-");
  const base = commitFile(repo, "ind.ts", "function f() {\n  return 1;\n}\n", "base");
  const head = commitFile(repo, "ind.ts", "function f() {\n    return 1;\n}\n", "indent");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "indent" }],
  });

  const res = await fetch(`${server.pr}/diff?path=ind.ts&ws=hide`);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- diff payload
  const data = (await res.json()) as { files: unknown[]; whitespaceOnly: boolean };
  assert.deepEqual(data.files, []);
  assert.equal(data.whitespaceOnly, true);
});

void test("a definition looked up while git diff fails is not to be kept, and is right once it works", async (t: TestContext) => {
  const repo = initRepo(t, "purr-diff-fail-definition-");
  const base = commitFile(repo, "f.ts", "function a() {}\na();\n", "base");
  const head = commitFile(repo, "f.ts", "function a() { return 1; }\na();\n", "change");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "change" }],
  });
  const at = `rev=${head.oid}&side=RIGHT&path=f.ts`;
  const read = async (tail: string): Promise<unknown> => {
    const res = await fetch(`${server.pr}/${tail}`);
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  const answer = {
    name: "a",
    candidates: [
      { path: "f.ts", line: 1, kind: "function", name: "a", prStatus: "modified", match: "scope" },
    ],
    complete: true,
  };

  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();
  assert.deepEqual(await read(`definitions?${at}&from=1&to=2`), { answers: [] });
  assert.deepEqual(await read(`definition?${at}&line=2&column=0`), {
    ...answer,
    candidates: [{ ...answer.candidates[0], prStatus: "none" }],
    transient: true,
  });
  gits.heal();
  assert.deepEqual(await read(`definition?${at}&line=2&column=0`), answer);
});
