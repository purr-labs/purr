// The file view's size limit: `GET blob` (PR and repository routes) answers a
// file past `MAX_BLOB_VIEW_BYTES` with its size and `tooLarge`, never its
// content, and whole-file blame (`all=true`) refuses it, by the same check.
// A real server against a scratch origin + clone, as blameRoute.test.ts does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { prApiPath, type BlobPayload } from "@purr/api-types";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { fileBlobAt, MAX_BLOB_VIEW_BYTES } from "../src/git.ts";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

/** `bytes` bytes of short lines. */
const textOf = (bytes: number): string => {
  const line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n";
  return line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
};

const OVER = MAX_BLOB_VIEW_BYTES + 1;

/** base, then one PR commit adding `big.txt` (one byte past the limit) and `edge.txt` (exactly at it). */
const makeRepos = (root: string): { cloneDir: string; baseOid: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "bigfile.git");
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
  writeFileSync(join(cloneDir, "big.txt"), textOf(OVER));
  writeFileSync(join(cloneDir, "edge.txt"), textOf(MAX_BLOB_VIEW_BYTES));
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "add big files");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, baseOid, headOid };
};

const prJson = (headOid: string): string =>
  rawPrResponse({
    id: "PR_bigfile1",
    number: 1,
    title: "Big file PR",
    body: "",
    url: "https://github.com/octo/bigfile/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 2,
    deletions: 0,
    changedFiles: 2,
    commits: [
      {
        oid: headOid,
        messageHeadline: "add big files",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [
      { path: "big.txt", additions: 1, deletions: 0 },
      { path: "edge.txt", additions: 1, deletions: 0 },
    ],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const blobOf = async (response: Response): Promise<BlobPayload> => {
  assert.equal(response.status, 200, await response.clone().text());
  return json<BlobPayload>(response);
};

void test("the file view refuses a file past MAX_BLOB_VIEW_BYTES: GET blob and blame all", async (t) => {
  const root = tmpDir(t, "purr-blob-limit-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeRepos(root);
  writeStateFile(stateDir, "octo/bigfile", 1, { collapsed: [], notes: [], repoPath: cloneDir });

  // The git layer: past the limit, the size and the blob's oid; no content read.
  const big = await fileBlobAt(headOid, "big.txt", cloneDir);
  assert.deepEqual(big, {
    tooLarge: true,
    oid: git(cloneDir, "rev-parse", `${headOid}:big.txt`),
    size: OVER,
  });
  const edge = await fileBlobAt(headOid, "edge.txt", cloneDir);
  assert.ok(edge && !edge.tooLarge, "a file exactly at the limit is read");
  assert.equal(edge.size, MAX_BLOB_VIEW_BYTES);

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
  const pr = `${base}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "bigfile", number: 1 }) })}`;
  const repo = `${base}/api/repos/octo/bigfile`;
  gh.respond(prJson(headOid));
  assert.equal((await fetch(`${pr}/session`)).status, 200);

  for (const [route, prefix] of [
    ["PR", pr],
    ["repository", repo],
  ] as const) {
    const tooLarge = await blobOf(await fetch(`${prefix}/blob?path=big.txt&rev=${headOid}`));
    assert.deepEqual(
      tooLarge,
      {
        owner: "octo",
        repo: "bigfile",
        rev: headOid,
        oid: headOid,
        path: "big.txt",
        tooLarge: true,
        size: OVER,
      },
      `${route} GET blob: the size, no content or lines`,
    );

    const shown = await blobOf(await fetch(`${prefix}/blob?path=edge.txt&rev=${headOid}`));
    assert.ok(!shown.tooLarge, `${route} GET blob: a file at the limit is shown`);
    assert.equal(shown.size, MAX_BLOB_VIEW_BYTES);
    assert.equal(shown.content.length, MAX_BLOB_VIEW_BYTES);
    assert.equal(shown.totalLines, shown.lines.length);

    const blameAll = await fetch(`${prefix}/blame?path=big.txt&rev=${headOid}&all=true`);
    assert.equal(blameAll.status, 400, `${route} blame all refuses a too-large file`);
    assert.match(
      (await json<{ error: string }>(blameAll)).error,
      new RegExp(`too large.*${OVER} bytes`),
    );
  }
});
