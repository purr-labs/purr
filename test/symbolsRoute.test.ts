import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import type { FileSymbolsPayload } from "@purr/api-types";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { startServer } from "../src/server.ts";
import { DETECTOR_VERSION, MoveCache } from "../src/moveCache.ts";
import { OUTLINE_VERSION } from "../src/symbols/extract.ts";
import { HighlightService, OutlineUnavailableError } from "../src/highlightService.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";
import { withEnv } from "./helpers/env.ts";

/** A PR's route prefix on github.com, named by its locator as the client names it. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeScratchRepos = (
  root: string,
): { cloneDir: string; baseOid: string; commit1Oid: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "symsmoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  mkdirSync(join(cloneDir, "src"));
  writeFileSync(
    join(cloneDir, "src/scheduler.ts"),
    [
      "export class ReviewScheduler {",
      "  private pump(): void {}",
      "  private nextRunnable(): number {",
      "    return 0;",
      "  }",
      "  private wsOnly(): number {",
      "    return 7;",
      "  }",
      "}",
      "export function movedFn(): number {",
      "  const a = 1;",
      "  const b = 2;",
      "  const c = 3;",
      "  return a + b + c;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(join(cloneDir, "src/removed.ts"), "export function oldHelper(): void {}\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");

  writeFileSync(
    join(cloneDir, "src/scheduler.ts"),
    [
      "export class ReviewScheduler {",
      "  private nextRunnable(): number {",
      "    return 1;",
      "  }",
      "  async run(): Promise<void> {}",
      "  private wsOnly(): number {",
      "    return  7;",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(cloneDir, "src/added.ts"),
    [
      "export function brandNew(): number {",
      "  return 42;",
      "}",
      "export function movedFn(): number {",
      "  const a = 1;",
      "  const b = 2;",
      "  const c = 3;",
      "  return a + b + c;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(cloneDir, "package-lock.json"),
    '{\n  "name": "symsmoke",\n  "lockfileVersion": 3\n}\n',
  );
  git(cloneDir, "rm", "-q", "src/removed.ts");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "update scheduler, add added.ts, remove removed.ts");
  const commit1Oid = git(cloneDir, "rev-parse", "HEAD");
  const headOid = commit1Oid;

  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, baseOid, commit1Oid, headOid };
};

const prJson = (headOid: string): string =>
  rawPrResponse({
    id: "PR_symsmoke1",
    number: 1,
    title: "Symbol outline smoke PR",
    body: "",
    url: "https://github.com/octo/symsmoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 10,
    deletions: 5,
    changedFiles: 4,
    commits: [
      {
        oid: headOid,
        messageHeadline: "update scheduler, add added.ts, remove removed.ts",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [
      { path: "src/scheduler.ts", additions: 3, deletions: 4 },
      { path: "src/added.ts", additions: 3, deletions: 0 },
      { path: "src/removed.ts", additions: 0, deletions: 1 },
      { path: "package-lock.json", additions: 4, deletions: 0 },
    ],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:01:00Z",
  });

const isFileSymbolsPayload = (raw: unknown): raw is FileSymbolsPayload =>
  typeof raw === "object" &&
  raw !== null &&
  "oldOutline" in raw &&
  "newOutline" in raw &&
  "changed" in raw &&
  "formattingOnlyRuns" in raw;

const readJson = async (response: Response): Promise<FileSymbolsPayload> => {
  const raw: unknown = await response.json();
  if (!isFileSymbolsPayload(raw)) {
    throw new Error(`unexpected payload: ${JSON.stringify(raw)}`);
  }
  return raw;
};

void test("GET .../symbols returns oldOutline, newOutline, changed, and formattingOnlyRuns across head and commit scopes (§1.4)", async (t) => {
  const root = tmpDir(t, "purr-symbols-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, commit1Oid, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/symsmoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  const highlightService = new HighlightService({ cacheDir: join(root, "hl-cache"), poolSize: 1 });
  t.after(() => highlightService.stop());
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    highlightService,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prRoute("octo", "symsmoke", 1)}`;

  gh.respond(prJson(headOid));
  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());

  // 1. Modified file in head scope (before move index is populated)
  const modRes = await fetch(`${pr}/symbols?path=src%2Fscheduler.ts`);
  assert.equal(modRes.status, 200, await modRes.clone().text());
  const modPayload = await readJson(modRes);
  assert.equal(modPayload.oldOutline?.language, "typescript");
  assert.equal(modPayload.newOutline?.language, "typescript");
  assert.deepEqual(
    modPayload.oldOutline?.symbols[0]?.children.map((c) => c.name),
    ["pump", "nextRunnable", "wsOnly"],
  );
  assert.deepEqual(
    modPayload.newOutline?.symbols[0]?.children.map((c) => c.name),
    ["nextRunnable", "run", "wsOnly"],
  );
  assert.deepEqual(
    modPayload.changed.map((c) => ({
      name: c.path.at(-1)?.name,
      status: c.status,
      additions: c.additions,
      deletions: c.deletions,
    })),
    [
      { name: "ReviewScheduler", status: "modified", additions: 3, deletions: 3 },
      { name: "pump", status: "removed", additions: 0, deletions: 1 },
      { name: "nextRunnable", status: "modified", additions: 1, deletions: 1 },
      { name: "run", status: "added", additions: 1, deletions: 0 },
      { name: "wsOnly", status: "modified", additions: 1, deletions: 1 },
      { name: "movedFn", status: "removed", additions: 0, deletions: 6 },
    ],
  );
  assert.ok(modPayload.newOutline);
  assert.ok(modPayload.newOutline.symbols[0]);
  assert.deepEqual(
    Object.keys(modPayload.newOutline).toSorted(),
    ["blob", "language", "symbols"],
    "GET symbols must project wire BlobOutline without server-only imports/exports",
  );
  assert.deepEqual(
    Object.keys(modPayload.newOutline.symbols[0]).toSorted(),
    ["children", "endLine", "headerEndLine", "id", "kind", "name", "startLine"],
    "GET symbols must project wire OutlineSymbol without server-only metadata fields",
  );
  assert.deepEqual(modPayload.formattingOnlyRuns, []);

  // 1b. Hidden whitespace (?ws=hide) omits whitespace-only changes (wsOnly)
  const wsRes = await fetch(`${pr}/symbols?path=src%2Fscheduler.ts&ws=hide`);
  assert.equal(wsRes.status, 200);
  const wsPayload = await readJson(wsRes);
  assert.equal(
    wsPayload.changed.some((c) => c.path.at(-1)?.name === "wsOnly"),
    false,
    "wsOnly is omitted when whitespace is hidden",
  );

  // 2. Added file has oldOutline: null, newOutline: populated
  const addRes = await fetch(`${pr}/symbols?path=src%2Fadded.ts`);
  assert.equal(addRes.status, 200);
  const addPayload = await readJson(addRes);
  assert.equal(addPayload.oldOutline, null);
  assert.equal(addPayload.newOutline?.symbols[0]?.name, "brandNew");
  assert.deepEqual(
    addPayload.changed.map((c) => ({ name: c.path.at(-1)?.name, status: c.status })),
    [
      { name: "brandNew", status: "added" },
      { name: "movedFn", status: "added" },
    ],
  );

  // 2b. Once the move index is populated for the scope, GET symbols promotes movedFn to movedAway / movedHere
  const movesRes = await fetch(`${pr}/moves`);
  assert.equal(movesRes.status, 200);
  const modAfterMoves = await readJson(await fetch(`${pr}/symbols?path=src%2Fscheduler.ts`));
  const movedAwaySym = modAfterMoves.changed.find((c) => c.path.at(-1)?.name === "movedFn");
  assert.equal(movedAwaySym?.status, "movedAway");
  assert.deepEqual(movedAwaySym?.movedTo, { path: "src/added.ts", line: 4 });

  const addAfterMoves = await readJson(await fetch(`${pr}/symbols?path=src%2Fadded.ts`));
  const movedHereSym = addAfterMoves.changed.find((c) => c.path.at(-1)?.name === "movedFn");
  assert.equal(movedHereSym?.status, "movedHere");
  assert.deepEqual(movedHereSym?.movedFrom, { path: "src/scheduler.ts", line: 10 });

  // 3. Removed file has oldOutline: populated, newOutline: null
  const remRes = await fetch(`${pr}/symbols?path=src%2Fremoved.ts`);
  assert.equal(remRes.status, 200);
  const remPayload = await readJson(remRes);
  assert.equal(remPayload.oldOutline?.symbols[0]?.name, "oldHelper");
  assert.equal(remPayload.newOutline, null);
  assert.deepEqual(remPayload.changed, [
    {
      path: [{ kind: "function", name: "oldHelper", side: "LEFT", startLine: 1 }],
      status: "removed",
      additions: 0,
      deletions: 1,
      changedOld: [[1, 1]],
      changedNew: [],
    },
  ]);

  // 4. Commit scope (?commit=<oid>)
  const commitRes = await fetch(`${pr}/symbols?path=src%2Fscheduler.ts&commit=${commit1Oid}`);
  assert.equal(commitRes.status, 200);
  const commitPayload = await readJson(commitRes);
  assert.deepEqual(commitPayload, modAfterMoves);

  // 5. Generated / unsupported file returns null outlines
  const genRes = await fetch(`${pr}/symbols?path=package-lock.json`);
  assert.equal(genRes.status, 200);
  const genPayload = await readJson(genRes);
  assert.equal(genPayload.oldOutline, null);
  assert.equal(genPayload.newOutline, null);

  // 6. Validation errors: invalid path or unknown commit scope answers 400
  assert.equal((await fetch(`${pr}/symbols?path=..%2Fsecret.ts`)).status, 400);
  assert.equal((await fetch(`${pr}/symbols`)).status, 400);
  assert.equal(
    (await fetch(`${pr}/symbols?path=src%2Fscheduler.ts&commit=not-a-scope`)).status,
    400,
  );

  // 7. Transient OutlineUnavailableError on one side degrades that side to null while preserving the other side
  const origOutline = highlightService.outline.bind(highlightService);
  let callIndex = 0;
  highlightService.outline = (blob, language, load, priority) => {
    callIndex++;
    if (callIndex === 1) {
      return Promise.reject(new OutlineUnavailableError("simulated transient crash"));
    }
    return origOutline(blob, language, load, priority);
  };
  const degradedRes = await fetch(`${pr}/symbols?path=src%2Fscheduler.ts`);
  assert.equal(degradedRes.status, 200);
  const degradedPayload = await readJson(degradedRes);
  assert.equal(degradedPayload.oldOutline, null);
  assert.equal(degradedPayload.newOutline?.symbols[0]?.name, "ReviewScheduler");

  // 8. GET symbols warmed foreground highlighting for both sides of src/scheduler.ts in memory
  assert.ok(modPayload.oldBlob && modPayload.newBlob);
  const warmedOldLines = await highlightService.highlight(
    modPayload.oldBlob,
    "typescript",
    async () => {
      throw new Error("oldBlob highlight should already be warmed in memory by GET symbols");
    },
  );
  const warmedNewLines = await highlightService.highlight(
    modPayload.newBlob,
    "typescript",
    async () => {
      throw new Error("newBlob highlight should already be warmed in memory by GET symbols");
    },
  );
  assert.ok(Array.isArray(warmedOldLines) && warmedOldLines.length > 0);
  assert.ok(Array.isArray(warmedNewLines) && warmedNewLines.length > 0);
});

/** A server with PR 1 open, and the moves an earlier run found for it on disk only. */
const serverWithDiskMoves = async (t: TestContext): Promise<{ base: string; headOid: string }> => {
  const root = tmpDir(t, "purr-symbols-disk-moves-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  withEnv(t, { PURR_STATE_DIR: stateDir, PURR_CACHE_DIR: join(root, "cache") });
  resetConnectivity();
  t.after(() => resetConnectivity());

  const { cloneDir, baseOid, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/symsmoke", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });
  new MoveCache({ skipStartupSweep: true, outlineVersion: OUTLINE_VERSION }).write(
    "octo/symsmoke",
    baseOid,
    headOid,
    DETECTOR_VERSION,
    {
      base: baseOid,
      head: headOid,
      moves: [
        {
          id: "moved-fn",
          source: { path: "src/scheduler.ts", startLine: 10, endLine: 15 },
          target: { path: "src/added.ts", startLine: 4, endLine: 9 },
          kind: "exact",
        },
      ],
      limited: false,
      complete: true,
      skippedFiles: 0,
      skippedPaths: [],
    },
  );

  const gh = fakeGitHub(t);
  const highlightService = new HighlightService({ cacheDir: join(root, "hl-cache"), poolSize: 1 });
  t.after(() => highlightService.stop());
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    highlightService,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  gh.respond(prJson(headOid));
  assert.equal((await fetch(`${base}${prRoute("octo", "symsmoke", 1)}/session`)).status, 200);
  return { base, headOid };
};

// A server each: the moves one request reads from disk stay in memory for the next, whichever
// change it names.
for (const [route, symbolsAt] of [
  ["a PR's", () => `${prRoute("octo", "symsmoke", 1)}/symbols`],
  ["a commit's", (oid: string) => `/api/repos/octo/symsmoke/commits/${oid}/symbols`],
] as const) {
  void test(`${route} symbols read the moves an earlier run left on disk`, async (t) => {
    const { base, headOid } = await serverWithDiskMoves(t);
    const res = await fetch(`${base}${symbolsAt(headOid)}?path=src%2Fscheduler.ts`);
    const moved = (await readJson(res)).changed.find((c) => c.path.at(-1)?.name === "movedFn");
    assert.equal(moved?.status, "movedAway");
    assert.deepEqual(moved?.movedTo, { path: "src/added.ts", line: 4 });
  });
}

void test("GET .../symbols computes formattingOnlyRuns per change block for the requested whitespace mode (§6)", async (t) => {
  const root = tmpDir(t, "purr-symbols-fmt-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const originDir = join(root, "github.com", "octo", "fmtsmoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  mkdirSync(join(cloneDir, "src"));

  // Base files:
  // 1. src/reflow.ts: has a pure-indentation block (line 3), a multi-line reflow block (lines 12..15), and a real code change (line 23)
  writeFileSync(
    join(cloneDir, "src/reflow.ts"),
    [
      "export class ReviewScheduler {", // 1
      "  prune(): number {", // 2
      "    return 0;", // 3
      "  }", // 4
      "  keepContextA(): void {}", // 5
      "  keepContextB(): void {}", // 6
      "  keepContextC(): void {}", // 7
      "  keepContextD(): void {}", // 8
      "  keepContextE(): void {}", // 9
      "  keepContextF(): void {}", // 10
      "  snapshot(): { queued: number[]; running: number } {", // 11
      "    return {", // 12
      "      queued: this.queue.map((job) => job.pr),", // 13
      "      running: this.running,", // 14
      "    };", // 15
      "  }", // 16
      "  keepContextG(): void {}", // 17
      "  keepContextH(): void {}", // 18
      "  keepContextI(): void {}", // 19
      "  keepContextJ(): void {}", // 20
      "  keepContextK(): void {}", // 21
      "  drain(): number {", // 22
      "    return 1;", // 23
      "  }", // 24
      "}", // 25
      "",
    ].join("\n"),
  );
  // 2. config.json: formatting-only JSON reflow
  writeFileSync(join(cloneDir, "config.json"), '{"a":1,"b":2}\n');
  // 3. script.py: whitespaceSignificant -> never classified as formatting-only
  writeFileSync(join(cloneDir, "script.py"), "def run():\n    return 1\n");

  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");

  writeFileSync(
    join(cloneDir, "src/reflow.ts"),
    [
      "export class ReviewScheduler {", // 1
      "  prune(): number {", // 2
      "      return 0;", // 3 (indentation-only change)
      "  }", // 4
      "  keepContextA(): void {}", // 5
      "  keepContextB(): void {}", // 6
      "  keepContextC(): void {}", // 7
      "  keepContextD(): void {}", // 8
      "  keepContextE(): void {}", // 9
      "  keepContextF(): void {}", // 10
      "  snapshot(): { queued: number[]; running: number } {", // 11
      "    return { queued: this.queue.map((job) => job.pr), running: this.running };", // 12 (reflowed 12..15 -> 12)
      "  }", // 13
      "  keepContextG(): void {}", // 14
      "  keepContextH(): void {}", // 15
      "  keepContextI(): void {}", // 16
      "  keepContextJ(): void {}", // 17
      "  keepContextK(): void {}", // 18
      "  drain(): number {", // 19
      "    return 2;", // 20 (real token change: 1 -> 2)
      "  }", // 21
      "}", // 22
      "",
    ].join("\n"),
  );
  writeFileSync(join(cloneDir, "config.json"), '{\n  "a": 1,\n  "b": 2\n}\n');
  writeFileSync(join(cloneDir, "script.py"), "def run():\n    return (1)\n");

  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "reflow and edit");
  const headOid = git(cloneDir, "rev-parse", "HEAD");

  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);

  writeStateFile(stateDir, "octo/fmtsmoke", 1, {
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
  const pr = `${base}${prRoute("octo", "fmtsmoke", 1)}`;

  gh.respond(
    rawPrResponse({
      id: "PR_fmtsmoke1",
      number: 1,
      title: "Formatting-only smoke PR",
      body: "",
      url: "https://github.com/octo/fmtsmoke/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 8,
      deletions: 8,
      changedFiles: 3,
      commits: [
        {
          oid: headOid,
          messageHeadline: "reflow and edit",
          messageBody: "",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "smoke" }],
        },
      ],
      files: [
        { path: "src/reflow.ts", additions: 3, deletions: 6 },
        { path: "config.json", additions: 4, deletions: 1 },
        { path: "script.py", additions: 1, deletions: 1 },
      ],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:01:00Z",
    }),
  );

  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());

  const fetchSettledSymbols = async (url: string): Promise<FileSymbolsPayload> => {
    const first = await readJson(await fetch(url));
    if (first.formattingOnlyRuns.length > 0) return first;
    for (let attempt = 0; attempt < 40; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      const next = await readJson(await fetch(url));
      if (next.formattingOnlyRuns.length > 0) return next;
    }
    return readJson(await fetch(url));
  };

  // 1. Cold request returns outlines immediately without waiting for background formatting,
  //    then once the background formatting job settles, refetch returns the cached formattingOnlyRuns.
  const firstShownRes = await fetch(`${pr}/symbols?path=src%2Freflow.ts`);
  assert.equal(firstShownRes.status, 200);
  const firstShownPayload = await readJson(firstShownRes);
  assert.equal(firstShownPayload.oldOutline?.language, "typescript");
  assert.equal(firstShownPayload.newOutline?.language, "typescript");

  const shownPayload =
    firstShownPayload.formattingOnlyRuns.length > 0
      ? firstShownPayload
      : await fetchSettledSymbols(`${pr}/symbols?path=src%2Freflow.ts`);
  assert.deepEqual(shownPayload.formattingOnlyRuns, [
    { oldStart: 3, oldEnd: 3, newStart: 3, newEnd: 3 },
    { oldStart: 12, oldEnd: 15, newStart: 12, newEnd: 12 },
  ]);
  assert.deepEqual(
    shownPayload.changed.map((c) => ({ name: c.path[c.path.length - 1]!.name, status: c.status })),
    [
      { name: "ReviewScheduler", status: "modified" },
      { name: "prune", status: "formattingOnly" },
      { name: "snapshot", status: "formattingOnly" },
      { name: "drain", status: "modified" },
    ],
  );

  // 2. In hidden whitespace mode (?ws=hide), git diff -w already omits line 3, so formattingOnlyRuns contains the multi-line reflow block (12..15 -> 12..12).
  const hiddenPayload = await fetchSettledSymbols(`${pr}/symbols?path=src%2Freflow.ts&ws=hide`);
  assert.deepEqual(hiddenPayload.formattingOnlyRuns, [
    { oldStart: 12, oldEnd: 15, newStart: 12, newEnd: 12 },
  ]);
  assert.deepEqual(
    hiddenPayload.changed.map((c) => ({ name: c.path[c.path.length - 1]!.name, status: c.status })),
    [
      { name: "ReviewScheduler", status: "modified" },
      { name: "snapshot", status: "formattingOnly" },
      { name: "drain", status: "modified" },
    ],
  );

  // 3. JSON file reflow is classified as formatting-only and carries oldBlob/newBlob
  const jsonPayload = await fetchSettledSymbols(`${pr}/symbols?path=config.json`);
  assert.ok(typeof jsonPayload.oldBlob === "string" && jsonPayload.oldBlob.length > 0);
  assert.ok(typeof jsonPayload.newBlob === "string" && jsonPayload.newBlob.length > 0);
  assert.deepEqual(jsonPayload.formattingOnlyRuns, [
    { oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 4 },
  ]);
  assert.ok(jsonPayload.changed.every((c) => c.status === "formattingOnly"));

  // 4. Python file (whitespaceSignificant) is never classified as formatting-only
  const pyRes = await fetch(`${pr}/symbols?path=script.py`);
  assert.equal(pyRes.status, 200);
  const pyPayload = await readJson(pyRes);
  assert.deepEqual(pyPayload.formattingOnlyRuns, []);
});
