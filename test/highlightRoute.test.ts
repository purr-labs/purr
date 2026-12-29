import { EventEmitter } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";
import type { Worker } from "node:worker_threads";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { startServer } from "../src/server.ts";
import { HighlightService } from "../src/highlightService.ts";
import type { HighlightJob, HighlightResult } from "../src/highlightWorker.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import {
  MAX_HIGHLIGHT_SNIPPETS,
  MAX_HIGHLIGHT_SNIPPETS_CHARS,
  MAX_HIGHLIGHT_SNIPPET_CHARS,
  prApiPath,
  type DiffBulkPayload,
  type HighlightBulkPayload,
  type HighlightPayload,
  type HighlightSnippetsPayload,
} from "@purr/api-types";
import { escapeHtml } from "@purr/highlight";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { builtLocator } from "./helpers/builtKeys.ts";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeScratchRepos = (
  root: string,
): { cloneDir: string; baseOid: string; headOid: string; outsideOid: string } => {
  const originDir = join(root, "github.com", "octo", "mapsmoke.git");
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

  // Commit outside the PR on a side branch.
  git(cloneDir, "checkout", "-qB", "side", baseOid);
  mkdirSync(join(cloneDir, "src"), { recursive: true });
  writeFileSync(join(cloneDir, "src/outside.py"), "def outside():\n    return 1\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "outside commit");
  const outsideOid = git(cloneDir, "rev-parse", "HEAD");

  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, baseOid, headOid, outsideOid };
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

const postBulk = (prefix: string, sides: unknown): Promise<Response> =>
  fetch(`${prefix}/highlight/bulk`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sides }),
  });

const postSnippets = (prefix: string, body: unknown): Promise<Response> =>
  fetch(`${prefix}/highlight/snippets`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

void test("GET .../highlight and POST .../highlight/bulk: any-rev validation, repo-scoped twins, and snippets routes", async (t) => {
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

  const { cloneDir, baseOid, headOid, outsideOid } = makeScratchRepos(root);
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
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "mapsmoke", number: 1 }) })}`;
  const repoUrl = `${base}/api/hosts/github.com/repos/octo/mapsmoke`;

  gh.respond(prJson(headOid));
  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());

  // 1. GET …/highlight?rev=<head>&path=<a .ts path in the PR> answers 200 with lines.length equal
  // to the file's line count at head and lines[0] containing hl-.
  const ok = await fetch(`${pr}/highlight?rev=${headOid}&path=src%2Fapp.ts`);
  assert.equal(ok.status, 200, await ok.clone().text());
  const payload = await json<HighlightPayload>(ok);
  assert.equal(payload.language, "typescript");
  assert.ok(payload.blob.length > 0);
  assert.equal(payload.lines?.length, 3);
  assert.match(payload.lines?.[0] ?? "", /hl-/);

  // 2. For a path the fixture marks generated (package-lock.json), lines is null.
  const genRes = await fetch(`${pr}/highlight?rev=${headOid}&path=package-lock.json`);
  assert.equal(genRes.status, 200, await genRes.clone().text());
  const genPayload = await json<HighlightPayload>(genRes);
  assert.equal(genPayload.language, "json");
  assert.equal(genPayload.lines, null);

  // 3. Any revision the repository resolves is accepted: including untouched files (README.md at baseOid)
  // and commits outside the PR (`outsideOid`).
  const readmeRes = await fetch(`${pr}/highlight?rev=${baseOid}&path=README.md`);
  assert.equal(readmeRes.status, 200, await readmeRes.clone().text());
  const readmePayload = await json<HighlightPayload>(readmeRes);
  assert.equal(readmePayload.language, "markdown");
  assert.equal(readmePayload.lines?.length, 1);

  const outsideRes = await fetch(`${pr}/highlight?rev=${outsideOid}&path=src%2Foutside.py`);
  assert.equal(outsideRes.status, 200, await outsideRes.clone().text());
  const outsidePayload = await json<HighlightPayload>(outsideRes);
  assert.equal(outsidePayload.language, "python");
  assert.equal(outsidePayload.lines?.length, 2);
  assert.match(outsidePayload.lines?.[0] ?? "", /hl-keyword/);

  // Invalid revision or invalid path answers 400; missing file at valid rev answers 404.
  assert.equal((await fetch(`${pr}/highlight?rev=not-a-rev&path=src%2Fapp.ts`)).status, 400);
  assert.equal((await fetch(`${pr}/highlight?path=src%2Fapp.ts`)).status, 400);
  assert.equal((await fetch(`${pr}/highlight?rev=${headOid}&path=..%2Fsecret.ts`)).status, 400);
  assert.equal((await fetch(`${pr}/highlight?rev=${headOid}&path=`)).status, 400);
  assert.equal((await fetch(`${pr}/highlight?rev=${headOid}&path=src%2Fmissing.ts`)).status, 404);

  // 4. POST …/highlight/bulk answers many sides at once, in order, validated
  // as the GET validates one.
  const bulk = await postBulk(pr, [
    { rev: headOid, path: "src/app.ts" },
    { rev: headOid, path: "package-lock.json" },
    { rev: outsideOid, path: "src/outside.py" },
    { rev: headOid, path: "src/missing.ts" },
  ]);
  assert.equal(bulk.status, 200, await bulk.clone().text());
  const bulkPayload = await json<HighlightBulkPayload>(bulk);
  assert.deepEqual(bulkPayload.sides, [payload, genPayload, outsidePayload, null]);
  assert.equal((await postBulk(pr, [{ rev: "not-a-rev", path: "src/app.ts" }])).status, 400);
  assert.equal((await postBulk(pr, [{ rev: headOid, path: "../secret.ts" }])).status, 400);
  assert.equal(
    (
      await postBulk(
        pr,
        Array.from({ length: 41 }, () => ({ rev: headOid, path: "src/app.ts" })),
      )
    ).status,
    400,
  );

  // 5. Repo-scoped twins: GET /api/hosts/<host>/repos/:owner/:repo/highlight and POST .../highlight/bulk.
  const repoGet = await fetch(`${repoUrl}/highlight?rev=${headOid}&path=src%2Fapp.ts`);
  assert.equal(repoGet.status, 200, await repoGet.clone().text());
  assert.deepEqual(await json<HighlightPayload>(repoGet), payload);

  const repoOutside = await fetch(`${repoUrl}/highlight?rev=${outsideOid}&path=src%2Foutside.py`);
  assert.equal(repoOutside.status, 200, await repoOutside.clone().text());
  assert.deepEqual(await json<HighlightPayload>(repoOutside), outsidePayload);

  assert.equal((await fetch(`${repoUrl}/highlight?rev=not-a-rev&path=src%2Fapp.ts`)).status, 400);
  assert.equal((await fetch(`${repoUrl}/highlight?rev=${headOid}&path=..%2Fsecret`)).status, 400);
  assert.equal((await fetch(`${repoUrl}/highlight?rev=${headOid}&path=missing.ts`)).status, 404);
  assert.equal(
    (
      await fetch(
        `${base}/api/hosts/github.com/repos/octo/unknown-repo/highlight?rev=${headOid}&path=src%2Fapp.ts`,
      )
    ).status,
    404,
  );

  const repoBulk = await postBulk(repoUrl, [
    { rev: headOid, path: "src/app.ts" },
    { rev: outsideOid, path: "src/outside.py" },
    { rev: headOid, path: "missing.ts" },
  ]);
  assert.equal(repoBulk.status, 200, await repoBulk.clone().text());
  assert.deepEqual(await json<HighlightBulkPayload>(repoBulk), {
    sides: [payload, outsidePayload, null],
  });
  assert.equal((await postBulk(repoUrl, [{ rev: "not-a-rev", path: "src/app.ts" }])).status, 400);
  assert.equal((await postBulk(repoUrl, [{ rev: headOid, path: "../secret" }])).status, 400);
  assert.equal(
    (
      await postBulk(
        repoUrl,
        Array.from({ length: 41 }, () => ({ rev: headOid, path: "src/app.ts" })),
      )
    ).status,
    400,
  );

  // 6. Snippets on both PR-scoped and repo-scoped prefixes: ok, plain, limits (count, total chars, per-snippet plain).
  for (const prefix of [pr, repoUrl]) {
    const oversizedSnippet = "a".repeat(MAX_HIGHLIGHT_SNIPPET_CHARS + 1);
    const snipRes = await postSnippets(prefix, {
      snippets: [
        { language: "ts", text: "const x = 1;\n" },
        { language: "python", text: "def f():\n    return 2\n" },
        { language: "unknown", text: "some plain text\n" },
        { language: "ts", text: oversizedSnippet },
        { language: "blood", text: "fn probe() needs { Clock } {}\n" },
      ],
    });
    assert.equal(snipRes.status, 200, await snipRes.clone().text());
    const snipPayload = await json<HighlightSnippetsPayload>(snipRes);
    assert.equal(snipPayload.snippets.length, 5);
    assert.equal(snipPayload.snippets[0]?.status, "ok");
    if (snipPayload.snippets[0]?.status === "ok") {
      assert.equal(snipPayload.snippets[0].lines.length, 1);
      assert.match(snipPayload.snippets[0].lines[0] ?? "", /hl-keyword/);
    }
    assert.equal(snipPayload.snippets[1]?.status, "ok");
    if (snipPayload.snippets[1]?.status === "ok") {
      assert.equal(snipPayload.snippets[1].lines.length, 2);
      assert.match(snipPayload.snippets[1].lines[0] ?? "", /hl-keyword/);
    }
    assert.deepEqual(snipPayload.snippets[2], { status: "plain" });
    assert.deepEqual(snipPayload.snippets[3], { status: "plain" });
    assert.equal(snipPayload.snippets[4]?.status, "ok");
    if (snipPayload.snippets[4]?.status === "ok") {
      assert.match(
        snipPayload.snippets[4].lines[0] ?? "",
        /<span class="hl-fn">probe<\/span>\(\) <span class="hl-keyword">needs<\/span>/,
      );
    }

    // Count limit: > MAX_HIGHLIGHT_SNIPPETS (40) -> 400
    const tooMany = Array.from({ length: MAX_HIGHLIGHT_SNIPPETS + 1 }, () => ({
      language: "ts",
      text: "const a = 1;",
    }));
    assert.equal((await postSnippets(prefix, { snippets: tooMany })).status, 400);

    // Total chars limit: > MAX_HIGHLIGHT_SNIPPETS_CHARS (256 KB) across <= 40 snippets -> 400
    const chunk64k = "x".repeat(MAX_HIGHLIGHT_SNIPPET_CHARS);
    const overTotalChars = [
      { language: "ts", text: chunk64k },
      { language: "ts", text: chunk64k },
      { language: "ts", text: chunk64k },
      { language: "ts", text: chunk64k },
      { language: "ts", text: "y" },
    ];
    assert.equal(
      overTotalChars.reduce((sum, s) => sum + s.text.length, 0),
      MAX_HIGHLIGHT_SNIPPETS_CHARS + 1,
    );
    assert.equal((await postSnippets(prefix, { snippets: overTotalChars })).status, 400);

    // Malformed bodies -> 400
    assert.equal((await postSnippets(prefix, {})).status, 400);
    assert.equal((await postSnippets(prefix, { snippets: [null] })).status, 400);
    assert.equal((await postSnippets(prefix, { snippets: [{ language: "ts" }] })).status, 400);
  }

  // 7. POST …/diff/bulk: for each path exactly what its own GET …/diff answers.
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

void test("POST .../highlight/snippets: aborting the HTTP request drops still-queued snippet jobs", async (t) => {
  const cacheDir = tmpDir(t, "purr-snippet-http-abort-");
  const dispatched: HighlightJob[] = [];
  const pending: { job: HighlightJob; flush: () => void }[] = [];
  let firstDispatched = Promise.withResolvers<void>();

  const createWorker = (): Worker => {
    const emitter = new EventEmitter();
    const worker = Object.assign(emitter, {
      ref: () => worker,
      unref: () => worker,
      terminate: () => Promise.resolve(0),
      postMessage: (job: HighlightJob) => {
        dispatched.push(job);
        firstDispatched.resolve();
        pending.push({
          job,
          flush: () => {
            const result: HighlightResult = {
              id: job.id,
              lines: [escapeHtml(job.text.trimEnd())],
            };
            emitter.emit("message", result);
          },
        });
      },
    });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake Worker double
    return worker as unknown as Worker;
  };

  const highlightService = new HighlightService({
    cacheDir,
    poolSize: 1,
    createWorker,
  });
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

  const controller = new AbortController();
  const reqPromise = fetch(`${base}/api/hosts/github.com/repos/octo/mapsmoke/highlight/snippets`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      snippets: [
        { language: "ts", text: "const firstInFlight = 1;\n" },
        { language: "ts", text: "const secondQueued = 2;\n" },
        { language: "ts", text: "const thirdQueued = 3;\n" },
      ],
    }),
    signal: controller.signal,
  }).catch(() => null);

  // Wait until the first snippet is dispatched to the worker (so snippets 2 and 3 are queued).
  await firstDispatched.promise;
  assert.equal(dispatched.length, 1);

  // Abort the HTTP request and wait for the server to observe the closed response.
  controller.abort();
  await reqPromise;
  await new Promise((r) => setTimeout(r, 20));

  // Finish the first running job: snippets 2 and 3 must have been removed from the queue and never dispatch.
  while (pending.length > 0) {
    pending.shift()?.flush();
  }
  assert.deepEqual(
    dispatched.map((j) => j.text),
    ["const firstInFlight = 1;\n"],
  );
});

void test("GET .../highlight jumps ahead of queued POST .../highlight/bulk jobs and promotes shared blobs", async (t) => {
  const root = tmpDir(t, "purr-highlight-route-prio-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, headOid, outsideOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/mapsmoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const dispatched: HighlightJob[] = [];
  const pending: { job: HighlightJob; flush: () => void }[] = [];
  const firstDispatched = Promise.withResolvers<void>();

  const createWorker = (): Worker => {
    const emitter = new EventEmitter();
    const worker = Object.assign(emitter, {
      ref: () => worker,
      unref: () => worker,
      terminate: () => Promise.resolve(0),
      postMessage: (job: HighlightJob) => {
        dispatched.push(job);
        firstDispatched.resolve();
        pending.push({
          job,
          flush: () => {
            const result: HighlightResult = {
              id: job.id,
              lines: job.text
                .trimEnd()
                .split("\n")
                .map((l) => `<span class="hl-keyword">${escapeHtml(l)}</span>`),
            };
            emitter.emit("message", result);
          },
        });
      },
    });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake Worker double
    return worker as unknown as Worker;
  };

  const highlightService = new HighlightService({
    cacheDir: join(root, "cache"),
    poolSize: 1,
    createWorker,
  });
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
  const pr = `${base}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "mapsmoke", number: 1 }) })}`;

  gh.respond(prJson(headOid));
  assert.equal((await fetch(`${pr}/session`)).status, 200);

  // 1. Occupy the single worker slot with src/outside.py at outsideOid.
  const outsidePromise = fetch(`${pr}/highlight?rev=${outsideOid}&path=src%2Foutside.py`);
  await firstDispatched.promise;
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]?.language, "python");

  // 2. Send a POST .../highlight/bulk batch for [src/app.ts, README.md] at headOid.
  //    highlightSides.resolve resolves both in one rev batch and enqueues them in
  //    backgroundQueue in request order: [typescript (src/app.ts), markdown (README.md)].
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- inspecting internal queues in test
  const queues = highlightService as unknown as {
    queue: unknown[];
    backgroundQueue: unknown[];
  };

  let bulkSettled = false;
  const bulkPromise = postBulk(pr, [
    { rev: headOid, path: "src/app.ts" },
    { rev: headOid, path: "README.md" },
  ]).then((res) => {
    bulkSettled = true;
    return res;
  });
  for (let waited = 0; queues.backgroundQueue.length < 2 && waited < 2000; waited += 10) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(queues.backgroundQueue.length, 2);

  // 3. Now send GET .../highlight for README.md@headOid (the second item in the bulk batch).
  //    It must promote README.md to the foreground queue ahead of src/app.ts without duplicating it.
  const fgPromise = fetch(`${pr}/highlight?rev=${headOid}&path=README.md`);
  for (let waited = 0; queues.queue.length < 1 && waited < 200; waited += 10) {
    await new Promise((r) => setTimeout(r, 10));
  }

  // 4. Flush the initial running job (python), which dispatches the promoted job (markdown),
  //    then flush markdown while leaving typescript (src/app.ts) still pending on the worker.
  pending.shift()?.flush();
  await new Promise((r) => setImmediate(r));
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1]?.language, "markdown");

  pending.shift()?.flush();
  const [outsideRes, fgRes] = await Promise.all([outsidePromise, fgPromise]);
  assert.equal(outsideRes.status, 200);
  assert.equal(fgRes.status, 200);
  assert.equal(
    bulkSettled,
    false,
    "foreground GET resolved before the rest of the bulk batch finished",
  );

  // 5. Now flush the remaining background job (typescript) so the bulk batch completes.
  while (pending.length > 0) {
    pending.shift()?.flush();
    await new Promise((r) => setImmediate(r));
  }
  const bulkRes = await bulkPromise;
  assert.equal(bulkRes.status, 200);

  // Only 3 jobs dispatched in total (dedup preserved), and README.md dispatched before src/app.ts.
  assert.deepEqual(
    dispatched.map((j) => j.language),
    ["python", "markdown", "typescript"],
  );
});

void test("GET .../highlight?priority=background queues in backgroundQueue behind foreground GET .../highlight", async (t) => {
  const root = tmpDir(t, "purr-highlight-bg-get-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, headOid, outsideOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/mapsmoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const dispatched: HighlightJob[] = [];
  const pending: { job: HighlightJob; flush: () => void }[] = [];
  const firstDispatched = Promise.withResolvers<void>();

  const createWorker = (): Worker => {
    const emitter = new EventEmitter();
    const worker = Object.assign(emitter, {
      ref: () => worker,
      unref: () => worker,
      terminate: () => Promise.resolve(0),
      postMessage: (job: HighlightJob) => {
        dispatched.push(job);
        firstDispatched.resolve();
        pending.push({
          job,
          flush: () => {
            const result: HighlightResult = {
              id: job.id,
              lines: job.text
                .trimEnd()
                .split("\n")
                .map((l) => `<span class="hl-keyword">${escapeHtml(l)}</span>`),
            };
            emitter.emit("message", result);
          },
        });
      },
    });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fake Worker double
    return worker as unknown as Worker;
  };

  const highlightService = new HighlightService({
    cacheDir: join(root, "cache"),
    poolSize: 1,
    createWorker,
  });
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
  const pr = `${base}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "mapsmoke", number: 1 }) })}`;

  gh.respond(prJson(headOid));
  assert.equal((await fetch(`${pr}/session`)).status, 200);

  // 1. Occupy the single worker slot with src/outside.py at outsideOid.
  const outsidePromise = fetch(`${pr}/highlight?rev=${outsideOid}&path=src%2Foutside.py`);
  await firstDispatched.promise;

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- inspecting internal queues in test
  const queues = highlightService as unknown as {
    queue: unknown[];
    backgroundQueue: unknown[];
  };

  // 2. Request src/app.ts via GET with priority=background (as SearchPanel does).
  let bgSettled = false;
  const bgPromise = fetch(
    `${pr}/highlight?rev=${headOid}&path=src%2Fapp.ts&priority=background`,
  ).then((res) => {
    bgSettled = true;
    return res;
  });
  for (let waited = 0; queues.backgroundQueue.length < 1 && waited < 2000; waited += 10) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(queues.backgroundQueue.length, 1);

  // 3. Request README.md via foreground GET (as the active DiffPane does).
  const fgPromise = fetch(`${pr}/highlight?rev=${headOid}&path=README.md`);
  for (let waited = 0; queues.queue.length < 1 && waited < 200; waited += 10) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(queues.queue.length, 1);

  // 4. Finish python, then markdown (foreground) must dispatch and settle BEFORE typescript (background).
  pending.shift()?.flush();
  await new Promise((r) => setImmediate(r));
  assert.equal(dispatched[1]?.language, "markdown");

  pending.shift()?.flush();
  const [outsideRes, fgRes] = await Promise.all([outsidePromise, fgPromise]);
  assert.equal(outsideRes.status, 200);
  assert.equal(fgRes.status, 200);
  assert.equal(bgSettled, false);

  pending.shift()?.flush();
  const bgRes = await bgPromise;
  assert.equal(bgRes.status, 200);
  assert.deepEqual(
    dispatched.map((j) => j.language),
    ["python", "markdown", "typescript"],
  );
});
