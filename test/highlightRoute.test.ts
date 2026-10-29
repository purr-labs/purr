import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import type { DiffBulkPayload, HighlightBulkPayload, HighlightPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeScratchRepos = (root: string): { cloneDir: string; baseOid: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "mapsmoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  writeFileSync(join(cloneDir, "README.md"), "base\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");
  mkdirSync(join(cloneDir, "src"));
  writeFileSync(
    join(cloneDir, "src/app.ts"),
    "const greeting = 'hello';\nexport const count = 42;\nfunction run() {}\n",
  );
  writeFileSync(
    join(cloneDir, "package-lock.json"),
    '{\n  "name": "smoke",\n  "lockfileVersion": 3\n}\n',
  );
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "add app.ts and package-lock.json");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, baseOid, headOid };
};

const prJson = (headOid: string): string =>
  rawPrResponse({
    id: "PR_mapsmoke1",
    number: 1,
    title: "Line map smoke PR",
    body: "",
    url: "https://github.com/octo/mapsmoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 7,
    deletions: 0,
    changedFiles: 2,
    commits: [
      {
        oid: headOid,
        messageHeadline: "add app.ts and package-lock.json",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [
      { path: "src/app.ts", additions: 3, deletions: 0 },
      { path: "package-lock.json", additions: 4, deletions: 0 },
    ],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:01:00Z",
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("GET .../highlight: highlights blob at rev/path, returns null for generated, 400 for unknown path", async (t) => {
  const root = tmpDir(t, "purr-highlight-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/mapsmoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}/api/pr/octo/mapsmoke/1`;

  gh.respond(prJson(headOid));
  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());

  // 1. GET …/highlight?rev=<head>&path=<a .ts path in the PR> answers 200 with lines.length equal
  // to the file's line count at head and lines[0] containing hljs-.
  const ok = await fetch(`${pr}/highlight?rev=head&path=src%2Fapp.ts`);
  assert.equal(ok.status, 200, await ok.clone().text());
  const payload = await json<HighlightPayload>(ok);
  assert.equal(payload.language, "typescript");
  assert.ok(payload.blob.length > 0);
  assert.equal(payload.lines?.length, 3);
  assert.match(payload.lines?.[0] ?? "", /hljs-/);

  // 2. For a path the fixture marks generated (package-lock.json), lines is null.
  const genRes = await fetch(`${pr}/highlight?rev=head&path=package-lock.json`);
  assert.equal(genRes.status, 200, await genRes.clone().text());
  const genPayload = await json<HighlightPayload>(genRes);
  assert.equal(genPayload.language, "json");
  assert.equal(genPayload.lines, null);

  // 3. For a path not in the PR, 400.
  const badPath = await fetch(`${pr}/highlight?rev=head&path=README.md`);
  assert.equal(badPath.status, 400);

  // 4. POST …/highlight/bulk answers many sides at once, in order, validated
  // as the GET validates one.
  const post = (sides: unknown): Promise<Response> =>
    fetch(`${pr}/highlight/bulk`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sides }),
    });
  const bulk = await post([
    { rev: "head", path: "src/app.ts" },
    { rev: "head", path: "package-lock.json" },
  ]);
  assert.equal(bulk.status, 200, await bulk.clone().text());
  const bulkPayload = await json<HighlightBulkPayload>(bulk);
  assert.deepEqual(bulkPayload.sides[0], payload);
  assert.deepEqual(bulkPayload.sides[1], genPayload);
  assert.equal((await post([{ rev: "head", path: "README.md" }])).status, 400);
  assert.equal(
    (await post(Array.from({ length: 41 }, () => ({ rev: "head", path: "src/app.ts" })))).status,
    400,
  );

  // 5. POST …/diff/bulk: for each path exactly what its own GET …/diff answers.
  const bulkDiff = (body: unknown): Promise<Response> =>
    fetch(`${pr}/diff/bulk`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  for (const ws of [undefined, "hide"] as const) {
    const paths = ["src/app.ts", "package-lock.json"];
    const answered = await bulkDiff({ paths, context: 100000, ws });
    assert.equal(answered.status, 200, await answered.clone().text());
    const { diffs } = await json<DiffBulkPayload>(answered);
    const own = await Promise.all(
      paths.map(async (path) => {
        const params = new URLSearchParams({ path, context: "100000" });
        if (ws) params.set("ws", ws);
        return json<unknown>(await fetch(`${pr}/diff?${params}`));
      }),
    );
    assert.deepEqual(diffs, own);
  }
  assert.equal((await bulkDiff({ paths: ["README.md"], context: 3 })).status, 400);
});
