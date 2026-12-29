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
import { BlocksUnavailableError, HighlightService } from "../src/highlightService.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { prApiPath, type BlocksPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { builtLocator } from "./helpers/builtKeys.ts";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeScratchRepo = (root: string): { cloneDir: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "blocksmoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  writeFileSync(join(cloneDir, "README.md"), "# base\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");
  mkdirSync(join(cloneDir, "src"));
  writeFileSync(join(cloneDir, "src/app.ts"), "export function run() {\n  go();\n}\n");
  writeFileSync(join(cloneDir, "src/binary.ts"), "if (a) {\n  go();\n}\n\0");
  writeFileSync(join(cloneDir, "package-lock.json"), '{\n  "lockfileVersion": 3\n}\n');
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "add files");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, headOid };
};

const prJson = (headOid: string): string =>
  rawPrResponse({
    id: "PR_blocksmoke1",
    number: 1,
    title: "Blocks smoke PR",
    body: "",
    url: "https://github.com/octo/blocksmoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 9,
    deletions: 0,
    changedFiles: 3,
    commits: [
      {
        oid: headOid,
        messageHeadline: "add files",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [
      { path: "src/app.ts", additions: 3, deletions: 0 },
      { path: "src/binary.ts", additions: 3, deletions: 0 },
      { path: "package-lock.json", additions: 3, deletions: 0 },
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

void test("GET .../blocks and its repo twin answer a file's blocks, in the background", async (t) => {
  const root = tmpDir(t, "purr-blocks-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepo(root);
  writeStateFile(stateDir, "octo/blocksmoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const highlightService = new HighlightService({ cacheDir: join(root, "cache") });
  const blocks = t.mock.method(highlightService, "blocks");
  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    highlightService,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "blocksmoke", number: 1 }) })}`;
  const repoUrl = `${base}/api/hosts/github.com/repos/octo/blocksmoke`;

  gh.respond(prJson(headOid));
  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());

  const ask = (prefix: string, query: string): Promise<Response> =>
    fetch(`${prefix}/blocks?${query}`);
  const at = (path: string): string => `rev=${headOid}&path=${encodeURIComponent(path)}`;

  // The route takes no priority: one asked for is not heeded.
  const ok = await ask(pr, `${at("src/app.ts")}&priority=foreground`);
  assert.equal(ok.status, 200, await ok.clone().text());
  const payload = await json<BlocksPayload>(ok);
  assert.equal(payload.language, "typescript");
  assert.equal(payload.blob, git(cloneDir, "rev-parse", `${headOid}:src/app.ts`));
  assert.deepEqual(
    payload.blocks?.map((block) => [block.kind, block.start.line, block.close]),
    [["function", 1, 3]],
  );
  assert.deepEqual(
    blocks.mock.calls.map((call) => call.arguments[3]),
    ["background"],
  );

  const repo = await ask(repoUrl, at("src/app.ts"));
  assert.equal(repo.status, 200, await repo.clone().text());
  assert.deepEqual(await json<BlocksPayload>(repo), payload);

  for (const prefix of [pr, repoUrl]) {
    for (const path of ["package-lock.json", "src/binary.ts"]) {
      const answered = await ask(prefix, at(path));
      assert.equal(answered.status, 200, await answered.clone().text());
      assert.equal((await json<BlocksPayload>(answered)).blocks, null, path);
    }
    assert.equal((await ask(prefix, "rev=not-a-rev&path=src%2Fapp.ts")).status, 400);
    assert.equal((await ask(prefix, "path=src%2Fapp.ts")).status, 400);
    assert.equal((await ask(prefix, `rev=${headOid}&path=..%2Fsecret.ts`)).status, 400);
    assert.equal((await ask(prefix, `rev=${headOid}&path=`)).status, 400);
    assert.equal((await ask(prefix, at("src/missing.ts"))).status, 404);
  }

  // Blocks that could not be worked out this time are worth asking for again.
  blocks.mock.mockImplementation(() =>
    Promise.reject(new BlocksUnavailableError("simulated outage")),
  );
  for (const prefix of [pr, repoUrl]) {
    const res = await ask(prefix, at("src/app.ts"));
    assert.equal(res.status, 503, await res.clone().text());
    assert.deepEqual(await res.json(), { error: "simulated outage", code: "blocks_unavailable" });
  }
});
