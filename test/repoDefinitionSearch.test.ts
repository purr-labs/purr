// GET /api/repos/:owner/:repo/definition and GET /api/repos/:owner/:repo/search:
// the repo-scoped twins of the PR routes, driven through the real server
// against a clone with no PR session open (the commit view and repo blob
// pane outside a PR). Definition lookups use real outlines; search reads the
// commit's own diff (`commitDiffFor`) and tree.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { startServer } from "../src/server.ts";
import { HighlightService, OutlineUnavailableError } from "../src/highlightService.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { EMPTY_TREE_SHA } from "../src/git.ts";
import type { DefinitionCandidate, DefinitionPayload, SearchResponse } from "@purr/api-types";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

interface Fixture {
  dir: string;
  /** Root: src/lib.ts (helper), src/keep.ts (stable), src/util.py (greet), src/shift.ts, far.txt, README.md. */
  c0: string;
  /**
   * Adds src/app.ts + src/main.py, edits helper's body, reflows README's
   * whitespace, puts a new function above shift.ts's `shifted`, and edits
   * far.txt's last line, 7 lines below its "far needle".
   */
  c1: string;
  /** Renames src/lib.ts to src/core.ts and points app.ts's import at it. */
  c2: string;
  /** A side branch off c0 adding side.txt. */
  side: string;
  /** Merges `side` into c2 (first parent c2, second parent side). */
  merge: string;
}

const write = (dir: string, path: string, lines: string[]): void => {
  writeFileSync(join(dir, path), `${lines.join("\n")}\n`);
};

const makeRepo = (dir: string): Fixture => {
  mkdirSync(join(dir, "src"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "s@s");
  git(dir, "config", "user.name", "smoke");
  const commit = (message: string): string => {
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", message);
    return git(dir, "rev-parse", "HEAD");
  };
  write(dir, "src/lib.ts", ["export function helper(): number {", "  return 1;", "}"]);
  write(dir, "src/keep.ts", ["export function stable(): number {", "  return 0;", "}"]);
  write(dir, "src/util.py", ["def greet(name):", "    return name"]);
  write(dir, "src/shift.ts", ["export function shifted(): void {", '  console.log("s");', "}"]);
  const far = ["far needle", "a", "b", "c", "d", "e", "f", "tail"];
  write(dir, "far.txt", far);
  write(dir, "README.md", ["hello world"]);
  const c0 = commit("root");

  write(dir, "src/lib.ts", ["export function helper(): number {", "  return 2;", "}"]);
  write(dir, "src/app.ts", [
    'import { helper } from "./lib";',
    'import { stable } from "./keep";',
    "export const total = helper() + stable();",
  ]);
  write(dir, "src/main.py", ["from util import greet", "", 'print(greet("x"))']);
  write(dir, "README.md", ["hello   world"]);
  write(dir, "far.txt", [...far.slice(0, -1), "tail changed"]);
  write(dir, "src/shift.ts", [
    "export function first(): void {",
    '  console.log("f");',
    "}",
    "export function shifted(): void {",
    '  console.log("s");',
    "}",
  ]);
  const c1 = commit("app");

  git(dir, "mv", "src/lib.ts", "src/core.ts");
  write(dir, "src/app.ts", [
    'import { helper } from "./core";',
    'import { stable } from "./keep";',
    "export const total = helper() + stable();",
  ]);
  const c2 = commit("rename lib to core");

  git(dir, "checkout", "-qb", "side", c0);
  write(dir, "side.txt", ["needle on the side"]);
  const side = commit("side");
  git(dir, "checkout", "-q", "main");
  git(dir, "merge", "-q", "--no-ff", "-m", "merge side", "side");
  const merge = git(dir, "rev-parse", "HEAD");
  return { dir, c0, c1, c2, side, merge };
};

/** A server whose clone cache holds `octo/reposmoke`, with no PR session open. */
const setUp = async (
  t: TestContext,
  options: { outlineFor?: Parameters<typeof startServer>[0]["outlineFor"] } = {},
): Promise<{
  fixture: Fixture;
  repoUrl: string;
  base: string;
  highlightService: HighlightService;
}> => {
  const root = tmpDir(t, "purr-repo-def-search-");
  const previous = { state: process.env.PURR_STATE_DIR, cache: process.env.PURR_CACHE_DIR };
  process.env.PURR_STATE_DIR = join(root, "state");
  process.env.PURR_CACHE_DIR = join(root, "cache");
  mkdirSync(process.env.PURR_STATE_DIR);
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previous.state;
    process.env.PURR_CACHE_DIR = previous.cache;
    resetConnectivity();
  });
  const fixture = makeRepo(join(root, "cache", "repos", "octo", "reposmoke"));
  const highlightService = new HighlightService({ cacheDir: join(root, "hl-cache"), poolSize: 1 });
  t.after(() => highlightService.stop());
  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    highlightService,
    ...(options.outlineFor ? { outlineFor: options.outlineFor } : {}),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return { fixture, repoUrl: `${base}/api/repos/octo/reposmoke`, base, highlightService };
};

const query = (params: Record<string, string | number>): string =>
  new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();

const columnOf = (dir: string, rev: string, path: string, line: number, word: string): number => {
  const text = git(dir, "show", `${rev}:${path}`).split("\n")[line - 1] ?? "";
  const column = text.indexOf(word);
  assert.ok(column >= 0, `${word} not on ${path}:${line}`);
  return column;
};

const candidateAt = (
  payload: DefinitionPayload,
  path: string,
  line: number,
): DefinitionCandidate | undefined =>
  payload.candidates.find((c) => c.path === path && c.line === line);

void test("GET /api/repos/.../definition looks up definitions at any commit, outside a PR", async (t) => {
  const { fixture, repoUrl, base, highlightService } = await setUp(t);
  const { dir, c1, c2 } = fixture;
  const definition = async (params: Record<string, string | number>): Promise<Response> =>
    fetch(`${repoUrl}/definition?${query(params)}`);
  const lookup = async (params: Record<string, string | number>): Promise<DefinitionPayload> => {
    const res = await definition(params);
    assert.equal(res.status, 200, await res.clone().text());
    return json<DefinitionPayload>(res);
  };
  const helperAt = (rev: string) => ({
    path: "src/app.ts",
    line: 3,
    column: columnOf(dir, rev, "src/app.ts", 3, "helper"),
  });
  const stableAt = (rev: string) => ({
    path: "src/app.ts",
    line: 3,
    column: columnOf(dir, rev, "src/app.ts", 3, "stable"),
  });

  // 1. A cross-file import at c1 (RIGHT): helper is defined in src/lib.ts.
  //    Without a diff every candidate is "none".
  const plain = await lookup({ rev: c1, side: "RIGHT", ...helperAt(c1) });
  assert.equal(plain.name, "helper");
  assert.equal(candidateAt(plain, "src/lib.ts", 1)?.prStatus, "none", JSON.stringify(plain));

  // 2. With `diffOid`, candidates are ranked against that commit's diff: c1
  //    edited helper's body ("modified"); stable's file is untouched ("none").
  const inDiff = await lookup({ rev: c1, side: "RIGHT", diffOid: c1, ...helperAt(c1) });
  assert.equal(candidateAt(inDiff, "src/lib.ts", 1)?.prStatus, "modified", JSON.stringify(inDiff));
  const untouched = await lookup({ rev: c1, side: "RIGHT", diffOid: c1, ...stableAt(c1) });
  assert.equal(untouched.name, "stable");
  assert.equal(
    candidateAt(untouched, "src/keep.ts", 1)?.prStatus,
    "none",
    JSON.stringify(untouched),
  );
  // A symbol in a file the commit adds reads "added": main.py's own greet call
  // resolves into util.py (untouched), but app.ts's `total` is new.
  const added = await lookup({
    rev: c1,
    side: "RIGHT",
    diffOid: c1,
    path: "src/app.ts",
    line: 3,
    column: columnOf(dir, c1, "src/app.ts", 3, "total"),
  });
  assert.equal(candidateAt(added, "src/app.ts", 3)?.prStatus, "added", JSON.stringify(added));

  // 3. LEFT: `<c1>^` with no side reads the parent. helper's definition there
  //    is the old body the diff's deletion touches, so it reads "modified".
  const left = await lookup({
    rev: `${c1}^`,
    diffOid: c1,
    path: "src/lib.ts",
    line: 1,
    column: columnOf(dir, `${c1}^`, "src/lib.ts", 1, "helper"),
  });
  assert.equal(candidateAt(left, "src/lib.ts", 1)?.prStatus, "modified", JSON.stringify(left));
  // The side decides how the diff reads: c1 only put new lines above
  // `shifted`, so the old one is untouched, while the same lines read on the
  // RIGHT are c1's additions.
  const shifted = { path: "src/shift.ts", line: 1, column: 16, diffOid: c1 };
  assert.equal(
    columnOf(dir, `${c1}^`, "src/shift.ts", 1, "shifted"),
    shifted.column,
    "fixture column",
  );
  const shiftedLeft = await lookup({ rev: `${c1}^`, ...shifted });
  assert.equal(candidateAt(shiftedLeft, "src/shift.ts", 1)?.prStatus, "none");
  const shiftedSideLeft = await lookup({ rev: fixture.c0, side: "LEFT", ...shifted });
  assert.equal(candidateAt(shiftedSideLeft, "src/shift.ts", 1)?.prStatus, "none");
  const shiftedRight = await lookup({ rev: `${c1}^`, side: "RIGHT", ...shifted });
  assert.equal(candidateAt(shiftedRight, "src/shift.ts", 1)?.prStatus, "added");

  // 4. After the rename, the import resolves to the new path.
  const renamed = await lookup({ rev: c2, side: "RIGHT", diffOid: c2, ...helperAt(c2) });
  assert.ok(candidateAt(renamed, "src/core.ts", 1), JSON.stringify(renamed));
  assert.equal(candidateAt(renamed, "src/lib.ts", 1), undefined, JSON.stringify(renamed));

  // 5. Python: greet resolves into src/util.py.
  const python = await lookup({
    rev: c1,
    path: "src/main.py",
    line: 3,
    column: columnOf(dir, c1, "src/main.py", 3, "greet"),
  });
  assert.equal(python.name, "greet");
  assert.ok(candidateAt(python, "src/util.py", 1), JSON.stringify(python));

  // 6. Validation: the same messages as the PR route, plus the repo's own revs.
  const good = { rev: c1, ...helperAt(c1) };
  const status = async (params: Record<string, string | number>): Promise<number> =>
    (await definition(params)).status;
  const { rev: _rev, ...noRev } = good;
  assert.equal(await status(noRev), 400, "missing rev");
  assert.equal(await status({ ...good, rev: "f".repeat(40) }), 400, "unknown rev");
  assert.equal(await status({ ...good, path: "../secret.ts" }), 400, "path traversal");
  assert.equal(await status({ ...good, line: 0 }), 400, "line 0");
  assert.equal(await status({ ...good, line: "x" }), 400, "line not a number");
  assert.equal(await status({ ...good, column: -1 }), 400, "negative column");
  assert.equal(await status({ ...good, side: "MIDDLE" }), 400, "bad side");
  assert.equal(await status({ ...good, diffOid: "f".repeat(40) }), 400, "unknown diffOid");
  assert.equal(
    await status({ ...good, diffOid: c1, parent: fixture.side }),
    400,
    "parent that isn't c1's",
  );
  const unknownRepo = await fetch(`${base}/api/repos/octo/no-such-repo/definition?${query(good)}`);
  assert.equal(unknownRepo.status, 404);

  // 7. A stopped outline service is transient: 503 outline_unavailable, as on the PR route.
  await highlightService.stop();
  const unavailable = await definition(good);
  assert.equal(unavailable.status, 503, await unavailable.clone().text());
  assert.equal((await json<{ code: string }>(unavailable)).code, "outline_unavailable");
});

void test("GET /api/repos/.../definition maps an outline outage to 503, as the PR route does", async (t) => {
  const { fixture, repoUrl } = await setUp(t, {
    outlineFor: () => Promise.reject(new OutlineUnavailableError("simulated outage")),
  });
  const res = await fetch(
    `${repoUrl}/definition?${query({
      rev: fixture.c1,
      path: "src/app.ts",
      line: 3,
      column: columnOf(fixture.dir, fixture.c1, "src/app.ts", 3, "stable"),
    })}`,
  );
  assert.equal(res.status, 503, await res.clone().text());
  assert.deepEqual(await res.json(), { error: "simulated outage", code: "outline_unavailable" });
});

/** Each result as `path:line:kind`, sorted. */
const where = (response: SearchResponse): string[] =>
  response.results.map((r) => `${r.path}:${r.line}:${r.kind}`).toSorted();

void test("GET /api/repos/.../search searches a commit's diff, context and tree", async (t) => {
  const { fixture, repoUrl } = await setUp(t);
  const { dir, c0, c1, merge, side } = fixture;
  const search = (params: Record<string, string | number>): Promise<Response> =>
    fetch(`${repoUrl}/search?${query(params)}`);
  const run = async (params: Record<string, string | number>): Promise<SearchResponse> => {
    const res = await search(params);
    assert.equal(res.status, 200, await res.clone().text());
    return json<SearchResponse>(res);
  };
  const blobOf = (rev: string, path: string): string => git(dir, "rev-parse", `${rev}:${path}`);

  // 1. diff: only c1's changed lines, against its parent.
  const diff = await run({ rev: c1, mode: "diff", q: "helper" });
  assert.deepEqual(diff.revs, { left: c0, right: c1 });
  assert.deepEqual(where(diff), ["src/app.ts:1:add", "src/app.ts:3:add"]);
  assert.equal(diff.results[0]?.blob, blobOf(c1, "src/app.ts"));

  // 2. context: lines near a change count too; ctx 0 keeps only changes.
  assert.deepEqual(where(await run({ rev: c1, mode: "context", ctx: 3, q: "helper" })), [
    "src/app.ts:1:add",
    "src/app.ts:3:add",
    "src/lib.ts:1:context",
  ]);
  assert.deepEqual(where(await run({ rev: c1, mode: "context", ctx: 0, q: "helper" })), [
    "src/app.ts:1:add",
    "src/app.ts:3:add",
  ]);
  // A wider ctx reads a wider diff: "far needle" is 7 lines from far.txt's change.
  assert.equal((await run({ rev: c1, mode: "context", q: "far needle" })).total, 0);
  assert.deepEqual(where(await run({ rev: c1, mode: "context", ctx: 7, q: "far needle" })), [
    "far.txt:1:context",
  ]);

  // 3. repo: the whole tree at c1, marked by the commit's diff. Find Uses' regex.
  const repo = await run({ rev: c1, mode: "repo", q: "/\\bhelper\\b/" });
  assert.deepEqual(where(repo), ["src/app.ts:1:repo", "src/app.ts:3:repo", "src/lib.ts:1:repo"]);
  const byLine = new Map(repo.results.map((r) => [`${r.path}:${r.line}`, r]));
  assert.equal(byLine.get("src/app.ts:3")?.inDiff, true);
  assert.equal(byLine.get("src/app.ts:3")?.added, true);
  assert.equal(byLine.get("src/app.ts:3")?.blob, blobOf(c1, "src/app.ts"));
  assert.equal(byLine.get("src/lib.ts:1")?.inDiff, true, "lib.ts is in c1's diff");
  assert.equal(byLine.get("src/lib.ts:1")?.added, undefined, "but its line 1 is context");
  const stable = await run({ rev: c1, mode: "repo", q: "function stable" });
  assert.deepEqual(where(stable), ["src/keep.ts:1:repo"]);
  assert.equal(stable.results[0]?.inDiff, false);
  assert.equal(stable.results[0]?.blob, blobOf(c1, "src/keep.ts"));

  // 4. path: a file, a folder, and a path outside the matches.
  assert.deepEqual(where(await run({ rev: c1, mode: "repo", q: "helper", path: "src/lib.ts" })), [
    "src/lib.ts:1:repo",
  ]);
  assert.equal((await run({ rev: c1, mode: "repo", q: "helper", path: "src/" })).total, 3);
  assert.equal((await run({ rev: c1, mode: "diff", q: "helper", path: "README.md" })).total, 0);

  // 5. ws=hide: c1's README change is whitespace only, so it has no changed lines.
  assert.deepEqual(where(await run({ rev: c1, mode: "diff", q: "hello" })), [
    "README.md:1:add",
    "README.md:1:del",
  ]);
  assert.equal((await run({ rev: c1, mode: "diff", q: "hello", ws: "hide" })).total, 0);
  // …but the file is still in the commit's diff for `inDiff`.
  const hiddenRepo = await run({ rev: c1, mode: "repo", q: "hello", ws: "hide" });
  assert.equal(hiddenRepo.results[0]?.inDiff, true);

  // 6. A root commit compares against the empty tree in every mode.
  const rootDiff = await run({ rev: c0, mode: "diff", q: "helper" });
  assert.deepEqual(rootDiff.revs, { left: EMPTY_TREE_SHA, right: c0 });
  assert.deepEqual(where(rootDiff), ["src/lib.ts:1:add"]);
  assert.deepEqual(where(await run({ rev: c0, mode: "context", q: "return" })), [
    "src/keep.ts:2:add",
    "src/lib.ts:2:add",
    "src/util.py:2:add",
  ]);
  const rootRepo = await run({ rev: c0, mode: "repo", q: "helper" });
  assert.deepEqual(where(rootRepo), ["src/lib.ts:1:repo"]);
  assert.equal(rootRepo.results[0]?.inDiff, true);
  assert.equal(rootRepo.results[0]?.added, true);

  // 7. A merge compares against its first parent, or the parent named.
  const first = await run({ rev: merge, mode: "diff", q: "needle" });
  assert.deepEqual(where(first), ["side.txt:1:add"]);
  assert.equal((await run({ rev: merge, mode: "diff", q: "helper" })).total, 0);
  const second = await run({ rev: merge, mode: "diff", q: "helper", parent: side.slice(0, 10) });
  assert.deepEqual(second.revs, { left: side, right: merge });
  assert.ok(second.total > 0, JSON.stringify(second));
  assert.equal((await run({ rev: merge, mode: "diff", q: "needle", parent: side })).total, 0);

  // 8. Validation: bad queries, modes, revs and parents are the request's 400.
  const status = async (params: Record<string, string | number>): Promise<number> =>
    (await search(params)).status;
  assert.equal(await status({ rev: c1, mode: "diff" }), 400, "missing q");
  assert.equal(await status({ rev: c1, mode: "diff", q: "/(/" }), 400, "invalid regex");
  assert.equal(await status({ rev: c1, mode: "everything", q: "x" }), 400, "bad mode");
  assert.equal(await status({ rev: c1, mode: "context", ctx: 99, q: "x" }), 400, "bad ctx");
  assert.equal(await status({ rev: c1, mode: "repo", q: "x", path: "../x" }), 400, "bad path");
  assert.equal(await status({ mode: "diff", q: "x" }), 400, "missing rev");
  assert.equal(await status({ rev: "f".repeat(40), mode: "diff", q: "x" }), 400, "unknown rev");
  assert.equal(await status({ rev: c1, mode: "diff", q: "x", parent: side }), 400, "bad parent");
  const invalid = await search({ rev: c1, mode: "diff", q: "/(/" });
  assert.match((await json<{ error: string }>(invalid)).error, /^invalid regex/);
});
