import { test } from "node:test";
import { githubChangeRef, type ChangeRef } from "../src/providers/dispatch.ts";
import { localChangeDir } from "../src/providers/local/namespace.ts";
import { testChangeId } from "./helpers/localProvider.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Server } from "node:http";

import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { postJson } from "./helpers/prServer.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { createDisposerScope } from "../src/cache.ts";
import {
  MoveService as BaseMoveService,
  StaleScopeError,
  MoveNotFoundError,
  DETECTOR_VERSION,
  type MoveServiceOptions,
} from "../src/moveService.ts";

class MoveService extends BaseMoveService {
  constructor(options: Partial<MoveServiceOptions> = {}) {
    super({ scope: options.scope ?? createDisposerScope(), ...options });
  }
}
import { MoveCache, defaultMoveCacheDeps, getMoveCacheFilePath } from "../src/moveCache.ts";
import { startServer } from "../src/server.ts";
import type {
  MovesResponse,
  MoveComparisonResponse,
  MarkBatchResponse,
  CodeMove,
} from "@purr/api-types";
import { changeDisplay, type ChangeEventBody, type PurrEventPayloadMap } from "../src/events.ts";

/** A move-index event as the service publishes it (the PR's ref; the broker adds the locator). */
type MoveIndexUpdatedEvent = PurrEventPayloadMap["move-index-updated"];

/** A published move-index body with its change's owner, repo and number beside it. */
const withDisplay = (
  body: ChangeEventBody<"move-index-updated">,
  change: ChangeRef,
): MoveIndexUpdatedEvent => ({ ...body, ...changeDisplay(change) });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

const testPrRef = { owner: "octo", repo: "movesmoke", number: 1 } as const;

/**
 * Moves are cached on disk under PURR_CACHE_DIR (else the user's own cache):
 * each test gets a cache of its own, so none is answered from another's and
 * none writes into the real one.
 */
const isolateMoveCache = (t: TestContext): void => {
  const previous = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = tmpDir(t, "purr-moves-cache-");
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = previous;
  });
};

const buildRepoFixture = (t: TestContext) => {
  isolateMoveCache(t);
  const root = tmpDir(t, "purr-moves-repo-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  const oid = () => shell(root, "git rev-parse HEAD").trim();

  shell(root, "git init -q -b main");

  // Base commit with a function in old.ts
  writeFileSync(
    join(root, "old.ts"),
    `export function calculateMetrics(items: number[]): number {
  let total = 0;
  for (const item of items) {
    total += item * 2;
  }
  return total;
}

export const unused = 42;
`,
  );
  writeFileSync(join(root, "new.ts"), `export const empty = true;\n`);
  commit("base");
  const base = oid();

  // Commit c1: function is removed from old.ts and inserted into new.ts (exact move)
  writeFileSync(join(root, "old.ts"), `export const unused = 42;\n`);
  writeFileSync(
    join(root, "new.ts"),
    `export const empty = true;

export function calculateMetrics(items: number[]): number {
  let total = 0;
  for (const item of items) {
    total += item * 2;
  }
  return total;
}
`,
  );
  commit("c1");
  const c1 = oid();

  // Commit c2: a deletion-only commit removing unused from old.ts
  writeFileSync(join(root, "old.ts"), ``);
  commit("c2");
  const c2 = oid();

  const prRef = { owner: "octo", repo: basename(root), number: 1 };
  return { root, base, c1, c2, prRef };
};

const makeScratchRepos = (root: string) => {
  const originDir = join(root, "github.com", "octo", "movesmoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  shell(cloneDir, "git config user.email s@s && git config user.name smoke");

  // Base commit:
  writeFileSync(
    join(cloneDir, "old.ts"),
    `export function calculateMetrics(items: number[]): number {
  let total = 0;
  for (const item of items) {
    total += item * 2;
  }
  return total;
}

export const unused = 42;
`,
  );
  writeFileSync(join(cloneDir, "new.ts"), `export const empty = true;\n`);
  shell(cloneDir, "git add . && git commit -qm 'base'");
  const baseOid = shell(cloneDir, "git rev-parse HEAD").trim();

  // Commit c1: moved function to new.ts
  writeFileSync(join(cloneDir, "old.ts"), `export const unused = 42;\n`);
  writeFileSync(
    join(cloneDir, "new.ts"),
    `export const empty = true;

export function calculateMetrics(items: number[]): number {
  let total = 0;
  for (const item of items) {
    total += item * 2;
  }
  return total;
}
`,
  );
  shell(cloneDir, "git add . && git commit -qm 'c1'");
  const c1Oid = shell(cloneDir, "git rev-parse HEAD").trim();

  // Commit c2: deletion only
  writeFileSync(join(cloneDir, "old.ts"), ``);
  shell(cloneDir, "git add . && git commit -qm 'c2'");
  const c2Oid = shell(cloneDir, "git rev-parse HEAD").trim();

  shell(cloneDir, `git push -q origin ${baseOid}:refs/heads/main`);
  shell(cloneDir, `git push -q origin ${c2Oid}:refs/pull/1/head`);
  shell(cloneDir, `git checkout -qB main ${baseOid}`);

  return { cloneDir, baseOid, c1Oid, c2Oid };
};

const prJson = (baseOid: string, c1Oid: string, c2Oid: string): string =>
  rawPrResponse({
    id: "PR_movesmoke1",
    number: 1,
    title: "Move smoke PR",
    body: "",
    url: "https://github.com/octo/movesmoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: c2Oid,
    isDraft: false,
    state: "OPEN",
    additions: 10,
    deletions: 10,
    changedFiles: 2,
    commits: [
      {
        oid: c1Oid,
        messageHeadline: "move function",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
      {
        oid: c2Oid,
        messageHeadline: "delete unused",
        messageBody: "",
        authoredDate: "2026-09-01T00:01:00Z",
        committedDate: "2026-09-01T00:01:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [
      { path: "old.ts", additions: 0, deletions: 10 },
      { path: "new.ts", additions: 10, deletions: 0 },
    ],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:01:00Z",
  });

void test("real-git: detectMoves finds moved function across files and comparison returns exact lines", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  const result = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });

  assert.equal(result.base, base);
  assert.equal(result.head, c1);
  assert.equal(result.limited, false);
  assert.equal(result.skippedFiles, 0);
  assert.equal(result.moves.length, 1);

  const move = result.moves[0]!;
  assert.equal(move.kind, "exact");
  assert.equal(move.source.path, "old.ts");
  assert.equal(move.target.path, "new.ts");
  assert.equal(move.source.startLine, 1);
  assert.equal(move.source.endLine, 7);
  assert.equal(move.target.startLine, 3);
  assert.equal(move.target.endLine, 9);

  // Compare should return exact line content for source and target
  const comparison = await service.getMoveComparison({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    id: move.id,
    expectedBase: base,
    expectedHead: c1,
    prRef: githubChangeRef("github.com", prRef),
  });

  assert.equal(comparison.base, base);
  assert.equal(comparison.head, c1);
  assert.equal(comparison.move.id, move.id);
  assert.equal(comparison.sourceLines.length, 7);
  assert.equal(comparison.targetLines.length, 7);
  assert.deepEqual(comparison.sourceLines, comparison.targetLines);
  assert.equal(
    comparison.sourceLines[0],
    "export function calculateMetrics(items: number[]): number {",
  );
  assert.equal(comparison.sourceLines[6], "}");
});

void test("real-git: deletion-only commit produces no moves", async (t) => {
  const { root, c1, c2, prRef } = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  // c1..c2 only deletes unused from old.ts, no destination
  const result = await service.getMoves({
    repoDir: root,
    baseRev: c1,
    headRev: c2,
    prRef: githubChangeRef("github.com", prRef),
  });

  assert.equal(result.moves.length, 0);
  assert.equal(result.limited, false);
  assert.equal(result.skippedFiles, 0);
});

void test("cache and in-flight deduplication: concurrent requests reuse single run and cache", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  // Trigger two concurrent requests for the exact same scope
  const [res1, res2] = await Promise.all([
    service.getMoves({
      repoDir: root,
      baseRev: base,
      headRev: c1,
      prRef: githubChangeRef("github.com", prRef),
    }),
    service.getMoves({
      repoDir: root,
      baseRev: base,
      headRev: c1,
      prRef: githubChangeRef("github.com", prRef),
    }),
  ]);

  assert.deepEqual(res1, res2);

  // Subsequent call hits cache
  const cached = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.deepEqual(cached, res1);
});

void test("independent repositories do not collide in cache", async (t) => {
  const repo1 = buildRepoFixture(t);
  const repo2 = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  const res1 = await service.getMoves({
    repoDir: repo1.root,
    baseRev: repo1.base,
    headRev: repo1.c1,
    prRef: githubChangeRef("github.com", repo1.prRef),
  });
  const res2 = await service.getMoves({
    repoDir: repo2.root,
    baseRev: repo2.base,
    headRev: repo2.c1,
    prRef: githubChangeRef("github.com", repo2.prRef),
  });

  assert.equal(res1.moves.length, 1);
  assert.equal(res2.moves.length, 1);
});

void test("stale scope check in getMoveComparison rejects mismatched revisions", async (t) => {
  const { root, base, c1, c2, prRef } = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  const movesRes = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });
  const moveId = movesRes.moves[0]!.id;

  // Stale expected base
  await assert.rejects(
    () =>
      service.getMoveComparison({
        repoDir: root,
        baseRev: base,
        headRev: c1,
        id: moveId,
        expectedBase: c2, // mismatch
        expectedHead: c1,
        prRef: githubChangeRef("github.com", prRef),
      }),
    (err: unknown) => err instanceof StaleScopeError,
  );

  // Stale expected head
  await assert.rejects(
    () =>
      service.getMoveComparison({
        repoDir: root,
        baseRev: base,
        headRev: c1,
        id: moveId,
        expectedBase: base,
        expectedHead: c2, // mismatch
        prRef: githubChangeRef("github.com", prRef),
      }),
    (err: unknown) => err instanceof StaleScopeError,
  );
});

void test("unknown move id in getMoveComparison throws MoveNotFoundError", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  await assert.rejects(
    () =>
      service.getMoveComparison({
        repoDir: root,
        baseRev: base,
        headRev: c1,
        id: "non-existent-move-id",
        expectedBase: base,
        expectedHead: c1,
        prRef: githubChangeRef("github.com", prRef),
      }),
    (err: unknown) => err instanceof MoveNotFoundError,
  );
});

void test("git errors reject cleanly and do not return fake empty results", async (t) => {
  const service = new MoveService();
  t.after(() => service.terminate());

  await assert.rejects(
    () =>
      service.getMoves({
        repoDir: "/tmp/non-existent-purr-repo-dir",
        baseRev: "0123456789abcdef0123456789abcdef01234567",
        headRev: "abcdef0123456789abcdef0123456789abcdef01",
        prRef: githubChangeRef("github.com", { owner: "octo", repo: "non-existent", number: 1 }),
      }),
    /fatal:|cannot change to|No such file or directory/i,
  );
});

// The worker is made slower than the timeout (`cpuBurnMs`): a bare 1ms
// timeout raced a real worker, and lost whenever the test process's event
// loop was busy long enough for the worker to answer first.
const SLOWER_THAN_TIMEOUT = { cpuBurnMs: 5000 };

void test("worker timeout rejects cleanly", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const service = new MoveService({ timeoutMs: 50 });
  t.after(() => service.terminate());

  await assert.rejects(
    () =>
      service.getMoves({
        repoDir: root,
        baseRev: base,
        headRev: c1,
        options: SLOWER_THAN_TIMEOUT,
        timeoutMs: 50,
        prRef: githubChangeRef("github.com", prRef),
      }),
    /timed out/i,
  );
});

void test("worker timeout reschedules non-expired collateral tasks on replacement worker without failing them", async (t) => {
  const { root, base, c1, c2, prRef } = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  // Task 1: short timeout of 1ms (will time out and terminate worker)
  const task1 = service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    options: { minLines: 3 },
    timeoutMs: 1,
    prRef: githubChangeRef("github.com", prRef),
  });

  // Task 2: concurrent collateral task with different options and normal timeout
  const task2 = service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c2,
    options: { minLines: 4 },
    timeoutMs: 15_000,
    prRef: githubChangeRef("github.com", prRef),
  });

  // Task 3: concurrent duplicate of Task 2 to verify in-flight deduplication across worker restart
  const task3 = service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c2,
    options: { minLines: 4 },
    timeoutMs: 15_000,
    prRef: githubChangeRef("github.com", prRef),
  });

  const [res1, res2, res3] = await Promise.allSettled([task1, task2, task3]);

  // Task 1 must fail due to its own timeout
  assert.equal(res1.status, "rejected");
  if (res1.status === "rejected") {
    const message = res1.reason instanceof Error ? res1.reason.message : String(res1.reason);
    assert.match(message, /timed out/i);
  }

  // Task 2 must succeed on the replacement worker!
  assert.equal(res2.status, "fulfilled");
  if (res2.status === "fulfilled") {
    assert.equal(res2.value.head, c2);
  }

  // Task 3 must also succeed and share the identical result with Task 2
  assert.equal(res3.status, "fulfilled");
  if (res3.status === "fulfilled" && res2.status === "fulfilled") {
    assert.deepEqual(res3.value, res2.value);
  }
});

void test("HTTP routes: GET /api/pr/:locator/moves and moves/compare", async (t) => {
  const root = tmpDir(t, "purr-moves-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, baseOid, c1Oid, c2Oid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/movesmoke", 1, {
    collapsed: [],
    notes: [],
    marks: [],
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
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const pr = `${baseUrl}/api/pr/${encodeURIComponent(builtLocator("github.com", testPrRef))}`;

  // Respond to session request with 2 commits past base
  gh.respond(prJson(baseOid, c1Oid, c2Oid));

  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());

  // 1. GET moves for head scope (base..head)
  const headMovesRes = await fetch(`${pr}/moves`);
  assert.equal(headMovesRes.status, 200, await headMovesRes.clone().text());
  const headMoves = await json<MovesResponse>(headMovesRes);
  assert.equal(headMoves.base, baseOid);
  assert.equal(headMoves.head, c2Oid);
  assert.equal(headMoves.moves.length, 1);

  const move = headMoves.moves[0]!;
  assert.equal(move.kind, "exact");
  assert.equal(move.source.path, "old.ts");
  assert.equal(move.target.path, "new.ts");

  // 1b. GET moves for explicit commit=head must match omitted commit param
  const explicitHeadMovesRes = await fetch(`${pr}/moves?commit=head`);
  assert.equal(explicitHeadMovesRes.status, 200, await explicitHeadMovesRes.clone().text());
  const explicitHeadMoves = await json<MovesResponse>(explicitHeadMovesRes);
  assert.equal(explicitHeadMoves.base, headMoves.base);
  assert.equal(explicitHeadMoves.head, headMoves.head);
  assert.deepEqual(explicitHeadMoves.moves, headMoves.moves);
  assert.equal(explicitHeadMoves.limited, headMoves.limited);

  // 1c. GET moves/compare with omitted commit vs explicit commit=head must match
  const headCompareUrl = `${pr}/moves/compare?id=${move.id}&base=${baseOid}&head=${c2Oid}`;
  const headCompareRes = await fetch(headCompareUrl);
  assert.equal(headCompareRes.status, 200, await headCompareRes.clone().text());
  const headCompareData = await json<MoveComparisonResponse>(headCompareRes);

  const explicitHeadCompareUrl = `${pr}/moves/compare?commit=head&id=${move.id}&base=${baseOid}&head=${c2Oid}`;
  const explicitHeadCompareRes = await fetch(explicitHeadCompareUrl);
  assert.equal(explicitHeadCompareRes.status, 200, await explicitHeadCompareRes.clone().text());
  const explicitHeadCompareData = await json<MoveComparisonResponse>(explicitHeadCompareRes);
  assert.deepEqual(explicitHeadCompareData, headCompareData);

  // 2. GET moves for single commit c1 (?commit=c1)
  const c1MovesRes = await fetch(`${pr}/moves?commit=${c1Oid}`);
  assert.equal(c1MovesRes.status, 200, await c1MovesRes.clone().text());
  const c1Moves = await json<MovesResponse>(c1MovesRes);
  assert.equal(c1Moves.base, baseOid);
  assert.equal(c1Moves.head, c1Oid);
  assert.equal(c1Moves.moves.length, 1);

  // 3. GET moves/compare with valid params
  const compareUrl = `${pr}/moves/compare?commit=${c1Oid}&id=${move.id}&base=${baseOid}&head=${c1Oid}`;
  const compareRes = await fetch(compareUrl);
  assert.equal(compareRes.status, 200, await compareRes.clone().text());
  const compareData = await json<MoveComparisonResponse>(compareRes);
  assert.equal(compareData.move.id, move.id);
  assert.equal(compareData.sourceLines.length, 7);
  assert.equal(compareData.targetLines.length, 7);
  assert.deepEqual(compareData.sourceLines, compareData.targetLines);

  // 4. GET moves/compare with stale revisions -> 400 with stale error
  const staleCompareUrl = `${pr}/moves/compare?commit=${c1Oid}&id=${move.id}&base=${c2Oid}&head=${c1Oid}`;
  const staleRes = await fetch(staleCompareUrl);
  assert.equal(staleRes.status, 400);
  const staleJson = await json<{ error: string }>(staleRes);
  assert.match(staleJson.error, /stale/i);

  // 5. GET moves/compare with unknown move id -> 404
  const unknownIdUrl = `${pr}/moves/compare?commit=${c1Oid}&id=bogus-id&base=${baseOid}&head=${c1Oid}`;
  const unknownRes = await fetch(unknownIdUrl);
  assert.equal(unknownRes.status, 404);

  // 6. GET moves/compare missing params -> 400
  const missingParamsUrl = `${pr}/moves/compare?commit=${c1Oid}`;
  const missingRes = await fetch(missingParamsUrl);
  assert.equal(missingRes.status, 400);

  // 7. GET moves with commit range (?commit=c1..c2)
  const rangeMovesRes = await fetch(`${pr}/moves?commit=${c1Oid}..${c2Oid}`);
  assert.equal(rangeMovesRes.status, 200, await rangeMovesRes.clone().text());
  const rangeMoves = await json<MovesResponse>(rangeMovesRes);
  assert.equal(rangeMoves.base, baseOid);
  assert.equal(rangeMoves.head, c2Oid);

  // 8. GET moves with since-review scope (?commit=since:<oid>)
  const sinceMovesRes = await fetch(`${pr}/moves?commit=since:${c1Oid}`);
  assert.equal(sinceMovesRes.status, 200, await sinceMovesRes.clone().text());
  const sinceMoves = await json<MovesResponse>(sinceMovesRes);
  assert.equal(sinceMoves.base, c1Oid);
  assert.equal(sinceMoves.head, c2Oid);

  // 9. POST marks/batch to mark the moved code reviewed on both endpoints
  const markBatchRes = await postJson(`${pr}/marks/batch`, {
    expectedBase: baseOid,
    expectedHead: c2Oid,
    changes: [
      {
        path: move.source.path,
        side: "LEFT",
        start: move.source.startLine,
        end: move.source.endLine,
        on: true,
      },
      {
        path: move.target.path,
        side: "RIGHT",
        start: move.target.startLine,
        end: move.target.endLine,
        on: true,
      },
    ],
  });
  assert.equal(markBatchRes.status, 200, await markBatchRes.clone().text());
  const markBatchData = await json<MarkBatchResponse>(markBatchRes);
  assert.equal(markBatchData.base, baseOid);
  assert.equal(markBatchData.head, c2Oid);
  assert.ok((markBatchData.coverage["old.ts"]?.oldLines.length ?? 0) >= 7);
  assert.ok((markBatchData.coverage["new.ts"]?.newLines.length ?? 0) >= 7);
});

void test("cache keys distinguish different budget options", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  // With minLines = 3 (default), 7-line function is detected
  const resDefault = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(resDefault.moves.length, 1);

  // With minLines = 10, the 7-line function should NOT be detected
  const resHighMinLines = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    options: { minLines: 10 },
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(resHighMinLines.moves.length, 0);

  // Re-request default: should still return 1 from its separate cache entry
  const resDefault2 = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(resDefault2.moves.length, 1);
});

void test("clearCache purges cached results for a repository or entirely", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  const res1 = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(res1.moves.length, 1);

  service.clearCache(root);

  const res2 = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(res2.moves.length, 1);
});

void test("getMoveComparison rejects out-of-bounds or invalid line slices instead of returning blank slices", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  const movesRes = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });
  const move = movesRes.moves[0]!;

  // Corrupt the move to ask for lines past the file's length
  const corruptedMove = {
    ...move,
    source: { ...move.source, startLine: 100, endLine: 200 },
  };

  // Mock-find the corrupted move in cache by replacing it
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  (movesRes.moves as unknown[])[0] = corruptedMove;

  await assert.rejects(
    () =>
      service.getMoveComparison({
        repoDir: root,
        baseRev: base,
        headRev: c1,
        id: move.id,
        expectedBase: base,
        expectedHead: c1,
        prRef: githubChangeRef("github.com", prRef),
      }),
    /out of bounds|Invalid line range/i,
  );
});

void test("per-instance MoveService isolation: terminating one service does not affect another service", async (t) => {
  const repo1 = buildRepoFixture(t);
  const service1 = new MoveService();
  const service2 = new MoveService();
  t.after(async () => {
    await service1.terminate();
    await service2.terminate();
  });

  const p1 = service1.getMoves({
    repoDir: repo1.root,
    baseRev: repo1.base,
    headRev: repo1.c1,
    prRef: githubChangeRef("github.com", repo1.prRef),
    options: { cpuBurnMs: 200 },
  });
  const p2 = service2.getMoves({
    repoDir: repo1.root,
    baseRev: repo1.base,
    headRev: repo1.c1,
    prRef: githubChangeRef("github.com", repo1.prRef),
  });

  // Expect p1 to reject upon service1 termination
  const p1Rejection = assert.rejects(p1, /MoveService terminated/);

  // Terminate service1
  await service1.terminate();
  await p1Rejection;

  // service2 should still resolve successfully
  const res2 = await p2;
  assert.equal(res2.moves.length, 1);
});

void test("old worker termination does not cancel tasks on a newer worker", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  // Trigger a request that will time out and kill the first worker
  const timeoutPromise = service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    options: SLOWER_THAN_TIMEOUT,
    timeoutMs: 50,
    prRef: githubChangeRef("github.com", prRef),
  });

  await assert.rejects(timeoutPromise, /timed out/i);

  // Subsequent request spawns a new worker and succeeds cleanly
  const successRes = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    timeoutMs: 15_000,
    prRef: githubChangeRef("github.com", prRef),
  });

  assert.equal(successRes.moves.length, 1);
});

const buildMultiMoveFixture = (t: TestContext) => {
  isolateMoveCache(t);
  const root = tmpDir(t, "purr-multi-moves-repo-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  const oid = () => shell(root, "git rev-parse HEAD").trim();

  shell(root, "git init -q -b main");

  writeFileSync(
    join(root, "old1.ts"),
    `export function calculateAlpha(items: number[]): number {
  let total = 0;
  for (const item of items) {
    total += item * 2;
  }
  return total;
}
`,
  );
  writeFileSync(join(root, "new1.ts"), `export const empty1 = true;\n`);

  writeFileSync(
    join(root, "old2.ts"),
    `export function calculateBeta(items: number[]): number {
  let total = 0;
  for (const item of items) {
    total += item * 3;
  }
  return total;
}
`,
  );
  writeFileSync(join(root, "new2.ts"), `export const empty2 = true;\n`);
  commit("base");
  const base = oid();

  writeFileSync(join(root, "old1.ts"), ``);
  writeFileSync(
    join(root, "new1.ts"),
    `export const empty1 = true;

export function calculateAlpha(items: number[]): number {
  let total = 0;
  for (const item of items) {
    total += item * 2;
  }
  return total;
}
`,
  );

  writeFileSync(join(root, "old2.ts"), ``);
  writeFileSync(
    join(root, "new2.ts"),
    `export const empty2 = true;

export function calculateBeta(items: number[]): number {
  let total = 0;
  for (const item of items) {
    total += item * 3;
  }
  return total;
}
`,
  );
  commit("c1");
  const c1 = oid();

  const prRef = { owner: "octo", repo: basename(root), number: 1 };
  return { root, base, c1, prRef };
};

void test("two-phase: phase A returns immediately with complete: false; phase B later supersedes it with complete: true", async (t) => {
  const { root, base, c1 } = buildRepoFixture(t);

  let resolvePublishedEvent: (event: MoveIndexUpdatedEvent) => void;
  const publishedEventPromise = new Promise<MoveIndexUpdatedEvent>((resolve) => {
    resolvePublishedEvent = resolve;
  });

  const service = new MoveService({
    publish: (body, change) => resolvePublishedEvent(withDisplay(body, change)),
  });
  t.after(() => service.terminate());

  // Initial call returns Phase A immediately with complete: false
  const resA = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", testPrRef),
  });

  assert.equal(resA.base, base);
  assert.equal(resA.head, c1);
  assert.equal(resA.complete, false);
  assert.equal(resA.limited, false);
  assert.equal(resA.moves.length, 1);

  // Wait for background Phase B to complete and publish the update event
  const event = await publishedEventPromise;
  assert.equal(event.base, base);
  assert.equal(event.head, c1);

  // Subsequent call gets the superseded Phase B result with complete: true
  const resB = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", testPrRef),
  });

  assert.equal(resB.base, base);
  assert.equal(resB.head, c1);
  assert.equal(resB.complete, true);
  assert.equal(resB.limited, false);
  assert.equal(resB.moves.length, 1);
});

void test("curtailed phase A reports limited: false; phase B that hits a ceiling reports limited: true", async (t) => {
  const { root, base, c1 } = buildMultiMoveFixture(t);

  let resolvePublishedEvent: (event: MoveIndexUpdatedEvent) => void;
  const publishedEventPromise = new Promise<MoveIndexUpdatedEvent>((resolve) => {
    resolvePublishedEvent = resolve;
  });

  const service = new MoveService({
    publish: (body, change) => resolvePublishedEvent(withDisplay(body, change)),
  });
  t.after(() => service.terminate());

  // Request with a hard cap maxMoves: 1 when the diff contains 2 moves
  const resA = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    options: { maxMoves: 1 },
    prRef: githubChangeRef("github.com", testPrRef),
  });

  // Curtailed phase A must NOT surface as limited: limited is false while complete is false
  assert.equal(resA.complete, false);
  assert.equal(resA.limited, false);
  assert.equal(resA.moves.length, 1);

  // Wait for Phase B to finish in background
  const event = await publishedEventPromise;
  assert.equal(event.base, base);
  assert.equal(event.head, c1);

  // Final phase B hit the ceiling, so limited is true when complete is true
  const resB = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    options: { maxMoves: 1 },
    prRef: githubChangeRef("github.com", testPrRef),
  });

  assert.equal(resB.complete, true);
  assert.equal(resB.limited, true);
  assert.equal(resB.moves.length, 1);
});

void test("warm disk cache serves without spawning a worker at all", async (t) => {
  const { root, base, c1 } = buildRepoFixture(t);
  const cacheRoot = tmpDir(t, "purr-cache-warm-");

  const moveCache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });

  // Write a complete result directly to the on-disk cache
  const cachedResponse: MovesResponse = {
    base,
    head: c1,
    moves: [
      {
        id: "disk-cached-move-id",
        source: { path: "old.ts", startLine: 1, endLine: 7 },
        target: { path: "new.ts", startLine: 3, endLine: 9 },
        kind: "exact",
      },
    ],
    limited: false,
    complete: true,
    skippedFiles: 0,
    skippedPaths: [],
  };

  moveCache.write("test/repo", base, c1, DETECTOR_VERSION, cachedResponse);

  // Instantiate service pointing at this disk cache
  const service = new MoveService({
    moveCache,
  });
  t.after(() => service.terminate());

  // Worker is NOT spawned yet
  assert.equal(service.isWorkerSpawned, false);

  const res = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    repo: "test/repo",
    prRef: githubChangeRef("github.com", testPrRef),
  });

  // Result served from disk cache
  assert.equal(res.complete, true);
  assert.equal(res.moves[0]!.id, "disk-cached-move-id");

  // Worker was NEVER spawned
  assert.equal(service.isWorkerSpawned, false);
});

void test("a local change's moves are cached and announced as its own, apart from GitHub's PR of the same name", async (t) => {
  const { root, base, c1 } = buildRepoFixture(t);
  const cacheRoot = tmpDir(t, "purr-cache-local-");
  const deps = { ...defaultMoveCacheDeps, cacheDir: () => cacheRoot };
  const moveCache = new MoveCache({ skipStartupSweep: true, deps });
  // GitHub's PR octo/movesmoke#1 has a complete result on disk for these very commits.
  moveCache.write("octo/movesmoke", base, c1, DETECTOR_VERSION, {
    base,
    head: c1,
    moves: [
      {
        id: "github-cached-move-id",
        source: { path: "old.ts", startLine: 1, endLine: 7 },
        target: { path: "new.ts", startLine: 3, endLine: 9 },
        kind: "exact",
      },
    ],
    limited: false,
    complete: true,
    skippedFiles: 0,
    skippedPaths: [],
  });
  const local = await testChangeId("movesmoke", 1, { owner: "octo", repo: "movesmoke" });

  const announced: ChangeRef[] = [];
  const completed = Promise.withResolvers<void>();
  const localService = new MoveService({
    moveCache,
    publish: (_event, change) => {
      announced.push(change);
      completed.resolve();
    },
  });
  t.after(() => localService.terminate());
  const first = await localService.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: local,
  });
  // The PR's cached file is not the local change's.
  assert.notEqual(first.moves[0]?.id, "github-cached-move-id");
  await completed.promise;
  assert.deepEqual(new Set(announced), new Set([local]));
  // Its own result lands in its provider's namespace of the cache.
  const own = getMoveCacheFilePath(
    { dir: localChangeDir("cache", local.provider, local.name, local.number) },
    base,
    c1,
    DETECTOR_VERSION,
    deps,
  );
  for (let i = 0; i < 200 && !existsSync(own); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(existsSync(own), own);

  // GitHub's PR still reads its own file.
  const githubService = new MoveService({ moveCache });
  t.after(() => githubService.terminate());
  const github = await githubService.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", testPrRef),
  });
  assert.equal(github.moves[0]?.id, "github-cached-move-id");
});

void test("a local change's moves stay its own when its display repo is given, and after a restart", async (t) => {
  const { root, base, c1 } = buildRepoFixture(t);
  const cacheRoot = tmpDir(t, "purr-cache-local-restart-");
  const deps = { ...defaultMoveCacheDeps, cacheDir: () => cacheRoot };
  const moveCache = new MoveCache({ skipStartupSweep: true, deps });
  moveCache.write("octo/movesmoke", base, c1, DETECTOR_VERSION, {
    base,
    head: c1,
    moves: [
      {
        id: "github-cached-move-id",
        source: { path: "old.ts", startLine: 1, endLine: 7 },
        target: { path: "new.ts", startLine: 3, endLine: 9 },
        kind: "exact",
      },
    ],
    limited: false,
    complete: true,
    skippedFiles: 0,
    skippedPaths: [],
  });
  const local = await testChangeId("movesmoke", 1, { owner: "octo", repo: "movesmoke" });

  const completed = Promise.withResolvers<void>();
  const first = new MoveService({ moveCache, publish: () => completed.resolve() });
  t.after(() => first.terminate());
  // The display repo, as a reader naming the change by its rows would pass it.
  const answer = await first.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    repo: "octo/movesmoke",
    prRef: local,
  });
  assert.notEqual(answer.moves[0]?.id, "github-cached-move-id");
  await completed.promise;
  const own = getMoveCacheFilePath(
    { dir: localChangeDir("cache", local.provider, local.name, local.number) },
    base,
    c1,
    DETECTOR_VERSION,
    deps,
  );
  for (let i = 0; i < 200 && !existsSync(own); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(existsSync(own), own);

  // After a restart: nothing in memory, each change reads its own file.
  const restarted = new MoveService({ moveCache });
  t.after(() => restarted.terminate());
  const pair = { repoDir: root, baseRev: base, headRev: c1 };
  const peeked = await restarted.peek({ ...pair, prRef: local });
  assert.ok(peeked);
  assert.notEqual(peeked.moves[0]?.id, "github-cached-move-id");
  assert.equal(await restarted.historicalStatus({ ...pair, prRef: local }), "cached");
  const again = new MoveService({ moveCache });
  t.after(() => again.terminate());
  assert.equal(
    (await again.peek({ ...pair, prRef: githubChangeRef("github.com", testPrRef) }))?.moves[0]?.id,
    "github-cached-move-id",
  );
});

void test("corrupt cache file is treated as a miss and request still succeeds", async (t) => {
  const { root, base, c1 } = buildRepoFixture(t);
  const cacheRoot = tmpDir(t, "purr-cache-corrupt-");

  const moveCache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });

  // Place a corrupted / truncated cache file on disk
  const filePath = getMoveCacheFilePath("test/repo", base, c1, DETECTOR_VERSION, {
    ...defaultMoveCacheDeps,
    cacheDir: () => cacheRoot,
  });
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, '{"corrupted": true, "truncated": [');

  const service = new MoveService({
    moveCache,
  });
  t.after(() => service.terminate());

  // Request should treat corrupt file as miss, run Phase A fresh, and succeed
  const res = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    repo: "test/repo",
    prRef: githubChangeRef("github.com", testPrRef),
  });

  assert.equal(res.base, base);
  assert.equal(res.head, c1);
  assert.equal(res.complete, false);
  assert.equal(res.moves.length, 1);
});

void test("DETECTOR_VERSION change does not serve stale entries", async (t) => {
  const { root, base, c1 } = buildRepoFixture(t);
  const cacheRoot = tmpDir(t, "purr-cache-v-stale-");

  const moveCache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });

  // Write a stale entry under a different detector version ("vOld")
  const staleResponse: MovesResponse = {
    base,
    head: c1,
    moves: [],
    limited: true,
    complete: true,
    skippedFiles: 999,
    skippedPaths: ["stale.ts"],
  };

  moveCache.write("test/repo", base, c1, "vOld", staleResponse);

  const service = new MoveService({
    moveCache,
  });
  t.after(() => service.terminate());

  // getMoves should NOT read the vOld file; it runs fresh Phase A under the current DETECTOR_VERSION
  const res = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    repo: "test/repo",
    prRef: githubChangeRef("github.com", testPrRef),
  });

  assert.notEqual(res.skippedFiles, 999);
  assert.equal(res.moves.length, 1);
  assert.equal(res.complete, false);
});

void test("background work does not outlive session close", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  let eventFiredAfterClose = false;

  const service = new MoveService({
    publish: () => {
      eventFiredAfterClose = true;
    },
  });

  // Start request which spawns Phase A and schedules Phase B
  const resA = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(resA.complete, false);

  // Terminate immediately while Phase B is in background
  await service.terminate();

  assert.equal(service.hasActivePhaseB, false);
  assert.equal(service.hasPendingPhaseB, false);
  assert.equal(service.isWorkerSpawned, false);

  // Subsequent requests reject
  await assert.rejects(
    () =>
      service.getMoves({
        repoDir: root,
        baseRev: base,
        headRev: c1,
        prRef: githubChangeRef("github.com", prRef),
      }),
    /MoveService terminated/,
  );

  // Wait briefly to ensure background work did not fire event
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(eventFiredAfterClose, false);
});

void test("requests arriving while phase B is running return phase A result immediately", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const service = new MoveService();
  t.after(() => service.terminate());

  const res1 = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(res1.complete, false);

  // If Phase B is still active, subsequent request returns Phase A immediately
  const res2 = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });

  // Returned immediately and matches res1
  assert.equal(res2.base, base);
  assert.equal(res2.head, c1);
  assert.equal(res2.moves.length, res1.moves.length);
});

void test("at most one phase B per session: coalesces multiple scopes into latest scope", async (t) => {
  const { root, base, c1, c2, prRef } = buildRepoFixture(t);
  const publishedScopes: string[] = [];

  let resolvePublished: (head: string) => void;
  const publishedPromise = new Promise<string>((resolve) => {
    resolvePublished = resolve;
  });

  const service = new MoveService({
    publish: (body, change) => {
      const ev = withDisplay(body, change);
      publishedScopes.push(ev.head);
      resolvePublished(ev.head);
    },
  });
  t.after(() => service.terminate());

  // Scope 1: base..c1
  const res1 = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(res1.complete, false);

  // Scope 2: base..c2 (coalesces as pending)
  const res2 = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c2,
    prRef: githubChangeRef("github.com", { ...prRef, number: 2 }),
  });
  assert.equal(res2.complete, false);

  // At most one phase B is active
  assert.equal(service.hasActivePhaseB, true);

  // Wait for the background phase B to finish
  const head = await publishedPromise;
  assert.ok(head === c1 || head === c2);
});

void test("two workers: while a long phase B is in flight, a phase A request for a DIFFERENT scope is served promptly", async (t) => {
  const repo1 = buildRepoFixture(t);
  const repo2 = buildRepoFixture(t);

  const service = new MoveService();
  t.after(() => service.terminate());

  // Trigger phase A for repo1, followed by an uninterruptible 800ms CPU burn in phase B
  const res1 = await service.getMoves({
    repoDir: repo1.root,
    baseRev: repo1.base,
    headRev: repo1.c1,
    prRef: githubChangeRef("github.com", { ...testPrRef, number: 1 }),
    options: { phaseBCpuBurnMs: 800 },
  });
  assert.equal(res1.complete, false);
  assert.equal(service.hasActivePhaseB, true);
  assert.equal(service.isBackgroundWorkerSpawned, true);

  // While phase B is burning CPU on the background worker, request phase A for a DIFFERENT scope (repo2).
  // Because phase A runs on the dedicated interactive worker, it must resolve promptly (< 300 ms)
  // rather than waiting 800 ms behind phase B.
  const start = Date.now();
  const res2 = await service.getMoves({
    repoDir: repo2.root,
    baseRev: repo2.base,
    headRev: repo2.c1,
    prRef: githubChangeRef("github.com", { ...testPrRef, number: 2 }),
  });
  const duration = Date.now() - start;

  assert.equal(res2.complete, false);
  assert.equal(res2.moves.length, 1);
  assert.ok(
    duration < 300,
    `Phase A for different scope took ${duration}ms, expected < 300ms while phase B is active`,
  );
});

void test("scope change terminates the background worker rather than leaving it running", async (t) => {
  const repo1 = buildRepoFixture(t);
  const repo2 = buildRepoFixture(t);

  const publishedEvents: MoveIndexUpdatedEvent[] = [];
  let resolveRepo2Event: (ev: MoveIndexUpdatedEvent) => void;
  const repo2EventPromise = new Promise<MoveIndexUpdatedEvent>((resolve) => {
    resolveRepo2Event = resolve;
  });

  const service = new MoveService({
    publish: (body, change) => {
      const ev = withDisplay(body, change);
      publishedEvents.push(ev);
      if (ev.number === 2) {
        resolveRepo2Event(ev);
      }
    },
  });
  t.after(() => service.terminate());

  // Start scope 1 with a long 2000ms phase B burn
  await service.getMoves({
    repoDir: repo1.root,
    baseRev: repo1.base,
    headRev: repo1.c1,
    prRef: githubChangeRef("github.com", { ...testPrRef, number: 1 }),
    options: { phaseBCpuBurnMs: 2000 },
  });
  assert.equal(service.hasActivePhaseB, true);
  assert.equal(service.isBackgroundWorkerSpawned, true);

  // Switch to scope 2 immediately: this MUST terminate the background worker running scope 1
  const switchStart = Date.now();
  await service.getMoves({
    repoDir: repo2.root,
    baseRev: repo2.base,
    headRev: repo2.c1,
    prRef: githubChangeRef("github.com", { ...testPrRef, number: 2 }),
  });

  // Wait for scope 2 to complete: since scope 1's 2000ms burn is killed, scope 2 completes quickly
  const ev2 = await repo2EventPromise;
  const switchDuration = Date.now() - switchStart;
  assert.equal(ev2.number, 2);
  assert.ok(
    switchDuration < 1000,
    `Scope 2 completion took ${switchDuration}ms, expected < 1000ms because scope 1's 2000ms burn must be killed immediately`,
  );

  // Wait briefly to confirm scope 1's aborted phase B never emitted an event
  await new Promise((r) => setTimeout(r, 100));
  const repo1Events = publishedEvents.filter((e) => e.number === 1);
  assert.equal(repo1Events.length, 0, "Aborted scope 1 phase B must not emit any events");
});

void test("terminating the background worker does not disturb in-flight interactive tasks", async (t) => {
  const repo1 = buildRepoFixture(t);
  const repo2 = buildRepoFixture(t);

  const service = new MoveService();
  t.after(() => service.terminate());

  // Start long phase B on background worker
  await service.getMoves({
    repoDir: repo1.root,
    baseRev: repo1.base,
    headRev: repo1.c1,
    prRef: githubChangeRef("github.com", repo1.prRef),
    options: { phaseBCpuBurnMs: 2000 },
  });
  assert.equal(service.hasActivePhaseB, true);

  // Concurrently dispatch an interactive task on interactive worker while background worker is terminated
  const pInteractive = service.getMoves({
    repoDir: repo2.root,
    baseRev: repo2.base,
    headRev: repo2.c1,
    prRef: githubChangeRef("github.com", repo2.prRef),
  });

  const resInteractive = await pInteractive;
  assert.equal(resInteractive.complete, false);
  assert.equal(resInteractive.moves.length, 1);
});

void test("terminate() leaves no worker of either kind alive", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);

  const service = new MoveService();

  // Spawn interactive worker via Phase A and background worker via Phase B
  await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    options: { phaseBCpuBurnMs: 1500 },
  });

  assert.equal(service.isInteractiveWorkerSpawned, true);
  assert.equal(service.isBackgroundWorkerSpawned, true);
  assert.equal(service.isWorkerSpawned, true);

  await service.terminate();

  assert.equal(service.isInteractiveWorkerSpawned, false);
  assert.equal(service.isBackgroundWorkerSpawned, false);
  assert.equal(service.isWorkerSpawned, false);
  assert.equal(service.hasActivePhaseB, false);
});

void test("progress streaming: each progress message updates cache and persists complete: false entry to disk", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const cacheRoot = tmpDir(t, "purr-progress-cache-");
  const moveCache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });

  const service = new MoveService({
    moveCache,
    progressNotificationDelayMs: 0,
  });
  t.after(() => service.terminate());

  // Start request with phaseBCpuBurnMs to keep Phase B alive on background worker
  const resA = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    options: { phaseBCpuBurnMs: 2000 },
  });
  assert.equal(resA.complete, false);
  assert.equal(service.hasActivePhaseB, true);

  const move1: CodeMove = {
    id: "move-exact-1",
    source: { path: "old.ts", startLine: 1, endLine: 7 },
    target: { path: "new.ts", startLine: 3, endLine: 9 },
    kind: "exact",
  };

  const move2: CodeMove = {
    id: "move-indent-2",
    source: { path: "old.ts", startLine: 8, endLine: 12 },
    target: { path: "new.ts", startLine: 10, endLine: 14 },
    kind: "edited",
  };

  // Pass 1 checkpoint arrives: 1 move discovered
  service.handleProgress({ moves: [move1], pass: 1 });

  // Verify on disk: complete is false, move1 is persisted
  const diskPass1 = moveCache.read(`${prRef.owner}/${prRef.repo}`, base, c1, DETECTOR_VERSION);
  assert.ok(diskPass1 !== null);
  assert.equal(diskPass1.complete, false);
  assert.equal(diskPass1.moves.length, 1);
  assert.equal(diskPass1.moves[0]!.id, "move-exact-1");

  // Pass 2 checkpoint arrives: 2 cumulative moves discovered
  service.handleProgress({ moves: [move1, move2], pass: 2 });

  // Verify on disk: complete is false, both moves persisted
  const diskPass2 = moveCache.read(`${prRef.owner}/${prRef.repo}`, base, c1, DETECTOR_VERSION);
  assert.ok(diskPass2 !== null);
  assert.equal(diskPass2.complete, false);
  assert.equal(diskPass2.moves.length, 2);
  assert.equal(diskPass2.moves[1]!.id, "move-indent-2");
});

void test("sequence ordering: a final complete result with FEWER moves than the preceding partial is ACCEPTED and flips scope to complete", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const cacheRoot = tmpDir(t, "purr-fewer-complete-");
  const moveCache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });

  const service = new MoveService({
    moveCache,
    progressNotificationDelayMs: 0,
  });
  t.after(() => service.terminate());

  // Start with long phase B burn so it stays running
  await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    options: { phaseBCpuBurnMs: 4000 },
  });

  // Preceding partial discovered 6 fragmented moves
  const sixFragmentedMoves: CodeMove[] = Array.from({ length: 6 }, (_, i) => ({
    id: `m-frag-${i}`,
    source: { path: "old.ts", startLine: i * 2 + 1, endLine: i * 2 + 2 },
    target: { path: "new.ts", startLine: i * 2 + 1, endLine: i * 2 + 2 },
    kind: "exact",
  }));

  service.handleProgress({ moves: sixFragmentedMoves, pass: 2 });
  const partialCheck = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    options: { phaseBCpuBurnMs: 4000 },
  });
  assert.equal(partialCheck.moves.length, 6);
  assert.equal(partialCheck.complete, false);

  // Later full-budget phase B bridges adjacent candidates into 5 consolidated moves
  const fiveConsolidatedMoves: CodeMove[] = Array.from({ length: 5 }, (_, i) => ({
    id: `m-cons-${i}`,
    source: { path: "old.ts", startLine: i * 3 + 1, endLine: i * 3 + 3 },
    target: { path: "new.ts", startLine: i * 3 + 1, endLine: i * 3 + 3 },
    kind: "exact",
  }));

  // Complete Phase B delivers 5 consolidated moves.
  // Under the old count rule, this was rejected because 5 < 6.
  // Under sequence ordering, this MUST be accepted and flip to complete: true!
  service.completeBackgroundRun({
    moves: fiveConsolidatedMoves,
    curtailed: false,
    skippedFiles: 0,
    skippedPaths: [],
  });

  // Allow runPhaseB async continuation to commit complete: true
  await new Promise((r) => setTimeout(r, 20));

  const finalCheck = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    options: { phaseBCpuBurnMs: 4000 },
  });
  assert.equal(finalCheck.complete, true, "Scope must flip to complete: true");
  assert.equal(
    finalCheck.moves.length,
    5,
    "Must accept consolidated 5 moves even though fewer than 6",
  );

  // Verify on disk too
  const diskEntry = moveCache.read(`${prRef.owner}/${prRef.repo}`, base, c1, DETECTOR_VERSION);
  assert.ok(diskEntry !== null);
  assert.equal(diskEntry.complete, true);
  assert.equal(diskEntry.moves.length, 5);
});

void test("sequence ordering: an out-of-order or late write from a superseded run is rejected", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const cacheRoot = tmpDir(t, "purr-late-write-");
  const moveCache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });

  const service = new MoveService({
    moveCache,
    progressNotificationDelayMs: 0,
  });
  t.after(() => service.terminate());

  // Start run, triggering Phase A and background Phase B
  await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    options: { phaseBCpuBurnMs: 4000 },
  });

  const m1: CodeMove = {
    id: "m1",
    source: { path: "old.ts", startLine: 1, endLine: 3 },
    target: { path: "new.ts", startLine: 1, endLine: 3 },
    kind: "exact",
  };
  const m2: CodeMove = {
    id: "m2",
    source: { path: "old.ts", startLine: 4, endLine: 6 },
    target: { path: "new.ts", startLine: 4, endLine: 6 },
    kind: "exact",
  };

  // Checkpoint 1 advances sequence
  service.handleProgress({ moves: [m1], pass: 1 });
  // Checkpoint 2 advances sequence further
  service.handleProgress({ moves: [m1, m2], pass: 2 });

  const check = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    options: { phaseBCpuBurnMs: 4000 },
  });
  assert.equal(check.moves.length, 2);

  // A late/out-of-order write to moveCache with an older sequence (seq: 1) is rejected
  const lateWriteAccepted = moveCache.write(
    `${prRef.owner}/${prRef.repo}`,
    base,
    c1,
    DETECTOR_VERSION,
    {
      base,
      head: c1,
      moves: [m1],
      limited: false,
      complete: false,
      skippedFiles: 0,
      skippedPaths: [],
      seq: 1, // older than current seq
    },
  );
  assert.equal(lateWriteAccepted, false, "Older sequence write must be rejected");

  const diskAfter = moveCache.read(`${prRef.owner}/${prRef.repo}`, base, c1, DETECTOR_VERSION);
  assert.equal(diskAfter?.moves.length, 2);
});

void test("sequence ordering: an incomplete result never overwrites a complete one", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const cacheRoot = tmpDir(t, "purr-complete-guard-");
  const moveCache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });

  const service = new MoveService({
    moveCache,
    progressNotificationDelayMs: 0,
  });
  t.after(() => service.terminate());

  await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    options: { phaseBCpuBurnMs: 4000 },
  });

  const m1: CodeMove = {
    id: "m1",
    source: { path: "old.ts", startLine: 1, endLine: 3 },
    target: { path: "new.ts", startLine: 1, endLine: 3 },
    kind: "exact",
  };

  // Complete Phase B cleanly
  service.completeBackgroundRun({
    moves: [m1],
    curtailed: false,
    skippedFiles: 0,
    skippedPaths: [],
  });

  // Allow runPhaseB async continuation to commit complete: true
  await new Promise((r) => setTimeout(r, 20));

  const completeCheck = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    options: { phaseBCpuBurnMs: 4000 },
  });
  assert.equal(completeCheck.complete, true);

  // An incomplete write attempt (even with a large number of moves or high seq) is rejected
  const incompleteWrite = moveCache.write(
    `${prRef.owner}/${prRef.repo}`,
    base,
    c1,
    DETECTOR_VERSION,
    {
      base,
      head: c1,
      moves: [m1, m1, m1],
      limited: false,
      complete: false,
      skippedFiles: 0,
      skippedPaths: [],
      seq: 9999,
    },
  );
  assert.equal(incompleteWrite, false, "Incomplete entry must not overwrite complete entry");

  const diskAfter = moveCache.read(`${prRef.owner}/${prRef.repo}`, base, c1, DETECTOR_VERSION);
  assert.equal(diskAfter?.complete, true);
});

void test("sequence ordering: a fresh run's early checkpoint supersedes a stale partial from a terminated earlier run", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  const cacheRoot = tmpDir(t, "purr-fresh-supersedes-");
  const moveCache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });

  // Stale partial from a terminated run 1 on disk: 6 moves at seq: 2
  const sixMoves: CodeMove[] = Array.from({ length: 6 }, (_, i) => ({
    id: `stale-${i}`,
    source: { path: "old.ts", startLine: i + 1, endLine: i + 2 },
    target: { path: "new.ts", startLine: i + 1, endLine: i + 2 },
    kind: "exact",
  }));

  moveCache.write(`${prRef.owner}/${prRef.repo}`, base, c1, DETECTOR_VERSION, {
    base,
    head: c1,
    moves: sixMoves,
    limited: false,
    complete: false,
    skippedFiles: 0,
    skippedPaths: [],
    seq: 2,
  });

  // Fresh service starts
  const service = new MoveService({
    moveCache,
    progressNotificationDelayMs: 0,
  });
  t.after(() => service.terminate());

  // Serves stale 6-move partial immediately on initial read
  const resInitial = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    options: { phaseBCpuBurnMs: 4000 },
  });
  assert.equal(resInitial.moves.length, 6);
  assert.equal(resInitial.complete, false);

  // Fresh run starts and emits early checkpoint (Pass 1 finds 2 moves, seq will be >= 3)
  const twoMoves: CodeMove[] = sixMoves.slice(0, 2);
  service.handleProgress({ moves: twoMoves, pass: 1 });

  // Fresh run's early checkpoint MUST supersede the stale 6-move partial
  const resFreshCheckpoint = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    options: { phaseBCpuBurnMs: 4000 },
  });
  assert.equal(
    resFreshCheckpoint.moves.length,
    2,
    "Fresh run's checkpoint must supersede older partial",
  );

  const diskFresh = moveCache.read(`${prRef.owner}/${prRef.repo}`, base, c1, DETECTOR_VERSION);
  assert.equal(diskFresh?.moves.length, 2);
});

void test("preemption: terminating background worker mid-run leaves partial results on disk and subsequent request serves them immediately", async (t) => {
  const repo1 = buildRepoFixture(t);
  const repo2 = buildRepoFixture(t);
  const cacheRoot = tmpDir(t, "purr-preempt-cache-");
  const moveCache = new MoveCache({
    skipStartupSweep: true,
    deps: {
      ...defaultMoveCacheDeps,
      cacheDir: () => cacheRoot,
    },
  });

  const service = new MoveService({
    moveCache,
  });
  t.after(() => service.terminate());

  // Scope 1 starts with a 3000ms phase B
  await service.getMoves({
    repoDir: repo1.root,
    baseRev: repo1.base,
    headRev: repo1.c1,
    prRef: githubChangeRef("github.com", repo1.prRef),
    options: { phaseBCpuBurnMs: 3000 },
  });

  const partialMove: CodeMove = {
    id: "partial-move-1",
    source: { path: "old.ts", startLine: 1, endLine: 7 },
    target: { path: "new.ts", startLine: 3, endLine: 9 },
    kind: "exact",
  };

  // Pass 1 checkpoint streams in
  service.handleProgress({ moves: [partialMove], pass: 1 });

  // Verify partial result is on disk
  const diskBeforePreempt = moveCache.read(
    `${repo1.prRef.owner}/${repo1.prRef.repo}`,
    repo1.base,
    repo1.c1,
    DETECTOR_VERSION,
  );
  assert.ok(diskBeforePreempt !== null);
  assert.equal(diskBeforePreempt.moves.length, 1);
  assert.equal(diskBeforePreempt.complete, false);

  // Scope change to scope 2 preempts / terminates the background worker
  await service.getMoves({
    repoDir: repo2.root,
    baseRev: repo2.base,
    headRev: repo2.c1,
    prRef: githubChangeRef("github.com", repo2.prRef),
  });

  // Verify scope 1's partial result remains on disk
  const diskAfterPreempt = moveCache.read(
    `${repo1.prRef.owner}/${repo1.prRef.repo}`,
    repo1.base,
    repo1.c1,
    DETECTOR_VERSION,
  );
  assert.ok(diskAfterPreempt !== null);
  assert.equal(diskAfterPreempt.moves.length, 1);
  assert.equal(diskAfterPreempt.complete, false);

  // Reviewer switches back to scope 1: it immediately serves the partial result from disk!
  const resScope1 = await service.getMoves({
    repoDir: repo1.root,
    baseRev: repo1.base,
    headRev: repo1.c1,
    prRef: githubChangeRef("github.com", repo1.prRef),
  });
  assert.equal(resScope1.moves.length, 1);
  assert.equal(resScope1.moves[0]!.id, "partial-move-1");
  assert.equal(resScope1.complete, false);
});

void test("final completion lands complete: true and publishes", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);

  const publishedEvents: MoveIndexUpdatedEvent[] = [];

  const service = new MoveService({
    publish: (body, change) => {
      const ev = withDisplay(body, change);
      publishedEvents.push(ev);
    },
    progressNotificationDelayMs: 0,
  });
  t.after(() => service.terminate());

  const resA = await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
  });
  assert.equal(resA.complete, false);

  // Poll until background phase B completes
  let resFinal: MovesResponse = resA;
  for (let i = 0; i < 50; i++) {
    resFinal = await service.getMoves({
      repoDir: root,
      baseRev: base,
      headRev: c1,
      prRef: githubChangeRef("github.com", prRef),
    });
    if (resFinal.complete) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.equal(resFinal.complete, true);
  assert.equal(resFinal.limited, false);
  assert.ok(publishedEvents.length > 0);
  const lastEvent = publishedEvents[publishedEvents.length - 1]!;
  assert.equal(lastEvent.number, 1);
  assert.equal(lastEvent.base, base);
  assert.equal(lastEvent.head, c1);
});

void test("notify: false callers publish nothing, including for progress checkpoints and completion", async (t) => {
  const { root, base, c1, prRef } = buildRepoFixture(t);
  let publishedCount = 0;

  const service = new MoveService({
    publish: () => {
      publishedCount++;
    },
    progressNotificationDelayMs: 0,
  });
  t.after(() => service.terminate());

  await service.getMoves({
    repoDir: root,
    baseRev: base,
    headRev: c1,
    prRef: githubChangeRef("github.com", prRef),
    notify: false,
    options: { phaseBCpuBurnMs: 200 },
  });

  const move1: CodeMove = {
    id: "m-notify-false",
    source: { path: "old.ts", startLine: 1, endLine: 7 },
    target: { path: "new.ts", startLine: 3, endLine: 9 },
    kind: "exact",
  };

  // Emit progress checkpoint
  service.handleProgress({ moves: [move1], pass: 1 });

  // Wait for phase B to complete
  await new Promise((r) => setTimeout(r, 300));

  assert.equal(publishedCount, 0, "No events should be published when notify is false");
});

void test("whitespaceMode: hidden detects moves on the shown alignment and isolates caches from shown", async (t) => {
  isolateMoveCache(t);
  const root = tmpDir(t, "purr-ws-moves-repo-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const prevStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    if (prevStateDir === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prevStateDir;
  });

  const originDir = join(root, "github.com", "octo", "movesmoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const repoDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, repoDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  shell(repoDir, "git checkout -qB main && git config user.email t@t && git config user.name t");
  const commit = (message: string) => shell(repoDir, `git add -A && git commit -qm '${message}'`);
  const oid = () => shell(repoDir, "git rev-parse HEAD").trim();

  // Synthetic TS file: two larger conditional blocks separated by shorter declarations,
  // plus a Python file where indentation is syntax.
  writeFileSync(
    join(repoDir, "runner.ts"),
    `export async function runPipeline(mode: string, client: Client, opts: Opts) {
  if (mode === "migrate") {
    await migrateLegacyRecords({
      client,
      endpoint: opts.primaryEndpoint,
      fallbackEndpoint: opts.secondaryEndpoint,
      batchSize: opts.migrationBatchSize,
      signal: opts.signal,
    });
  }

  const shouldResetCursor = opts.previousState?.resetCursor;

  const windowStart = opts.schedule.window.start;
  const windowEnd = opts.schedule.window.end;

  if (mode === "bootstrap" || mode === "migrate") {
    await seedInitialSnapshots({
      client,
      endpoint: opts.primaryEndpoint,
      fallbackEndpoint: opts.secondaryEndpoint,
      windowStart,
      signal: opts.signal,
    });
  }

  const resumeToken = shouldResetCursor
    ? undefined
    : opts.previousState?.cursorToken;
  return { windowEnd, resumeToken };
}
`,
  );
  writeFileSync(
    join(repoDir, "script.py"),
    `def compute(ready, items):
    if ready == "alpha":
        step_a = items[0]
        step_b = items[1]
        step_c = items[2]
    middle_1 = len(items)
    middle_2 = middle_1 * 2
    middle_3 = middle_2 + 1
    middle_4 = middle_3 + 1
    if ready == "beta":
        step_d = items[3]
        step_e = items[4]
        step_f = items[5]
    tail_1 = middle_4 - 1
    tail_2 = tail_1 * 3
    tail_3 = tail_2 + 2
    return tail_3
`,
  );
  commit("base");
  const baseOid = oid();

  // Hoist the two declaration blocks above a new try/catch that indents the two larger if-blocks,
  // and dedent lines in script.py (indentation is syntax in Python, so -w must NOT hide it).
  writeFileSync(
    join(repoDir, "runner.ts"),
    `export async function runPipeline(mode: string, client: Client, opts: Opts) {
  const shouldResetCursor = opts.previousState?.resetCursor;

  const windowStart = opts.schedule.window.start;
  const windowEnd = opts.schedule.window.end;

  const resumeToken = shouldResetCursor
    ? undefined
    : opts.previousState?.cursorToken;

  try {
    if (mode === "migrate") {
      await migrateLegacyRecords({
        client,
        endpoint: opts.primaryEndpoint,
        fallbackEndpoint: opts.secondaryEndpoint,
        batchSize: opts.migrationBatchSize,
        signal: opts.signal,
      });
    }

    if (mode === "bootstrap" || mode === "migrate") {
      await seedInitialSnapshots({
        client,
        endpoint: opts.primaryEndpoint,
        fallbackEndpoint: opts.secondaryEndpoint,
        windowStart,
        signal: opts.signal,
      });
    }
  } catch (err) {
    await opts.onFailure(err, resumeToken ?? null);
    throw err;
  }

  return { windowEnd, resumeToken };
}
`,
  );
  writeFileSync(
    join(repoDir, "script.py"),
    `def compute(ready, items):
    middle_1 = len(items)
    middle_2 = middle_1 * 2
    middle_3 = middle_2 + 1
    middle_4 = middle_3 + 1
    tail_1 = middle_4 - 1
    tail_2 = tail_1 * 3
    tail_3 = tail_2 + 2
    if items:
        if ready == "alpha":
            step_a = items[0]
            step_b = items[1]
            step_c = items[2]
        if ready == "beta":
            step_d = items[3]
            step_e = items[4]
            step_f = items[5]
    return tail_3
`,
  );
  commit("wrap and hoist");
  const headOid = oid();
  shell(repoDir, `git push -q origin ${baseOid}:refs/heads/main`);
  shell(repoDir, `git push -q origin ${headOid}:refs/pull/1/head`);

  const publishedEvents: MoveIndexUpdatedEvent[] = [];
  const service = new MoveService({
    publish: (body, change) => {
      const ev = withDisplay(body, change);
      publishedEvents.push(ev);
    },
    progressNotificationDelayMs: 0,
  });
  t.after(() => service.terminate());

  // 1. Shown mode: git diff keeps unindented declarations as context and marks wrapped if-blocks as edited moves
  let shownRes = await service.getMoves({
    repoDir,
    baseRev: baseOid,
    headRev: headOid,
    whitespaceMode: "shown",
    prRef: githubChangeRef("github.com", testPrRef),
  });
  for (let i = 0; i < 50 && !shownRes.complete; i++) {
    await new Promise((r) => setTimeout(r, 20));
    shownRes = await service.getMoves({
      repoDir,
      baseRev: baseOid,
      headRev: headOid,
      whitespaceMode: "shown",
      prRef: githubChangeRef("github.com", testPrRef),
    });
  }
  assert.equal(shownRes.complete, true);
  const shownRunnerMoves = shownRes.moves.filter((m) => m.source.path === "runner.ts");
  assert.equal(shownRunnerMoves.length, 2);
  assert.ok(shownRunnerMoves.every((m) => m.kind === "edited"));
  assert.equal(shownRunnerMoves[0]!.source.startLine, 2);

  // 2. Hidden mode reads the hidden view derived from the shown diff (design
  // 2026-12-09 §4.2): the wrapped if-blocks moved past the hoisted
  // declarations, so the shown diff does not pair them and they stay the
  // same edited moves; `-w`'s realignment into exact declaration moves is gone.
  let hiddenRes = await service.getMoves({
    repoDir,
    baseRev: baseOid,
    headRev: headOid,
    whitespaceMode: "hidden",
    prRef: githubChangeRef("github.com", testPrRef),
  });
  for (let i = 0; i < 50 && !hiddenRes.complete; i++) {
    await new Promise((r) => setTimeout(r, 20));
    hiddenRes = await service.getMoves({
      repoDir,
      baseRev: baseOid,
      headRev: headOid,
      whitespaceMode: "hidden",
      prRef: githubChangeRef("github.com", testPrRef),
    });
  }
  assert.equal(hiddenRes.complete, true);
  const hiddenRunnerMoves = hiddenRes.moves.filter((m) => m.source.path === "runner.ts");
  assert.equal(hiddenRunnerMoves.length, 2);
  const placed = (moves: typeof hiddenRunnerMoves) =>
    moves.map((m) => ({
      kind: m.kind,
      source: [m.source.startLine, m.source.endLine],
      target: [m.target.startLine, m.target.endLine],
    }));
  assert.deepEqual(placed(hiddenRunnerMoves), placed(shownRunnerMoves));
  assert.deepEqual(placed(hiddenRunnerMoves), [
    { kind: "edited", source: [2, 11], target: [12, 21] },
    { kind: "edited", source: [17, 25], target: [22, 30] },
  ]);

  // Indentation is syntax in Python, so hiding whitespace keeps both re-indented `if` blocks as
  // edited moves: each is shown removed above the unchanged `tail_*` rows and added below them.
  const hiddenPyMoves = hiddenRes.moves.filter((m) => m.source.path === "script.py");
  assert.deepEqual(placed(hiddenPyMoves), [
    { kind: "edited", source: [2, 5], target: [10, 13] },
    { kind: "edited", source: [10, 13], target: [14, 17] },
  ]);

  // Events for hidden mode carry mode: "hidden"; shown mode omits mode
  assert.ok(publishedEvents.some((ev) => ev.mode === undefined));
  assert.ok(publishedEvents.some((ev) => ev.mode === "hidden"));

  // Disk cache paths are distinct and both populated
  const diskCache = new MoveCache({ skipStartupSweep: true });
  const diskShown = diskCache.read("octo/movesmoke", baseOid, headOid, DETECTOR_VERSION, "shown");
  const diskHidden = diskCache.read("octo/movesmoke", baseOid, headOid, DETECTOR_VERSION, "hidden");
  assert.ok(diskShown?.complete);
  assert.ok(diskHidden?.complete);
  // The modes agree here, so isolation is shown by writing one and reading the other.
  diskCache.write("octo/movesmoke", baseOid, headOid, DETECTOR_VERSION, {
    ...diskShown,
    moves: [],
  });
  assert.deepEqual(
    diskCache.read("octo/movesmoke", baseOid, headOid, DETECTOR_VERSION, "hidden")?.moves,
    diskHidden.moves,
  );
  assert.equal(diskHidden.moves.length, 4);
  diskCache.write("octo/movesmoke", baseOid, headOid, DETECTOR_VERSION, diskShown);

  // HTTP route wiring (?ws=hide on /moves and /moves/compare)
  writeStateFile(stateDir, "octo/movesmoke", 1, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: repoDir,
  });
  // The modes cannot be told apart by this fixture's moves, so the routes'
  // wiring is read off what the service is asked for.
  const askedModes: string[] = [];
  const getMoves = service.getMoves.bind(service);
  const getMoveComparison = service.getMoveComparison.bind(service);
  service.getMoves = (options) => {
    askedModes.push(`moves:${options.whitespaceMode ?? "shown"}`);
    return getMoves(options);
  };
  service.getMoveComparison = (options) => {
    askedModes.push(`compare:${options.whitespaceMode ?? "shown"}`);
    return getMoveComparison(options);
  };
  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    moveService: service,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const prUrl = `http://127.0.0.1:${address.port}/api/pr/${encodeURIComponent(builtLocator("github.com", testPrRef))}`;

  gh.respond(
    rawPrResponse({
      id: "PR_movesmoke_ws",
      number: 1,
      title: "Whitespace move test",
      body: "",
      url: "https://github.com/octo/movesmoke/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      baseRefOid: baseOid,
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 10,
      deletions: 10,
      changedFiles: 2,
      commits: [
        {
          oid: headOid,
          messageHeadline: "wrap and hoist",
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "smoke" }],
        },
      ],
    }),
  );
  const sessRes = await fetch(`${prUrl}/session`);
  assert.equal(sessRes.status, 200);

  askedModes.length = 0;
  const httpHiddenMoves = await json<MovesResponse>(await fetch(`${prUrl}/moves?ws=hide`));
  assert.deepEqual(askedModes, ["moves:hidden"]);
  const httpRunnerMoves = httpHiddenMoves.moves.filter((m) => m.source.path === "runner.ts");
  assert.equal(httpRunnerMoves.length, 2);
  const firstHiddenMove = httpRunnerMoves[0]!;
  assert.equal(firstHiddenMove.source.startLine, 2);
  assert.equal(firstHiddenMove.target.startLine, 12);

  const httpCompareRes = await fetch(
    `${prUrl}/moves/compare?ws=hide&id=${firstHiddenMove.id}&base=${baseOid}&head=${headOid}`,
  );
  assert.equal(httpCompareRes.status, 200);
  assert.ok(askedModes.includes("compare:hidden"), askedModes.join());
  assert.ok(
    askedModes.every((m) => m.endsWith(":hidden")),
    askedModes.join(),
  );
  const httpCompare = await json<MoveComparisonResponse>(httpCompareRes);
  assert.equal(httpCompare.move.id, firstHiddenMove.id);
  // The wrapped block moved one level deeper: the same lines, re-indented.
  assert.deepEqual(
    httpCompare.sourceLines.map((l) => l.trim()),
    httpCompare.targetLines.map((l) => l.trim()),
  );
});
