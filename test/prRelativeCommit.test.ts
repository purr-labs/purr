import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";
const sh = (cwd: string, c: string): string =>
  execFileSync("/bin/sh", ["-c", c], { cwd, encoding: "utf8" }).trim();

import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { sessionFor } from "./helpers/sinceScenarios.ts";
import { warmMergeCommits, commitViews, diffFor } from "../src/review.ts";
import { defaultPrRelativeDeps, prRelativeResolutionsOf } from "../src/prRelative.ts";
import { resolvedScope, createScopeResolver, type ScopeDeps } from "../src/scopeResolver.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";

const testScopeDeps = (extra?: Partial<ScopeDeps>): ScopeDeps => {
  const account = extra?.account ?? fakeAccount();
  const scope = extra?.scope ?? createDisposerScope();
  const resolver = extra?.resolver ?? createScopeResolver({ account, scope });
  return {
    mergeTree: defaultPrRelativeDeps.mergeTree,
    fetchOid: () => Promise.resolve(false),
    isOnline: () => true,
    account,
    scope,
    resolver,
    ...extra,
  };
};
import { ALL_SCOPE_PARAMS, ensureScopesForRequest } from "../src/requestScopes.ts";
import { startServer, sessionsOf } from "../src/server.ts";
import { endpointsOf } from "../src/scopeResolver.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";

const json = async (response: Response): Promise<any> => {
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return response.json();
};

void test("a clean merge commit's view has no files and baseline replayed; its neighbours are untouched", async (t) => {
  const root = tmpDir(t, "purr-commit-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const s = buildShapes(root);
  const session = sessionFor(root, { base: s.p2.base, head: s.p2.change3 }, []);
  session.pr.commits = [
    { oid: s.p2.change1 },
    { oid: s.p2.change2 },
    { oid: s.p2.merge },
    { oid: s.p2.change3 },
  ];

  await warmMergeCommits(session);
  const views = await commitViews(session, "shown");
  const merge = views.find((v) => v.oid === s.p2.merge)!;
  assert.equal(merge.baseline, "replayed");
  assert.deepEqual(merge.files, []);

  const c3 = views.find((v) => v.oid === s.p2.change3)!;
  assert.equal(c3.baseline, "exact");
  assert.equal(c3.left, s.p2.merge);
});

void test("a conflict-resolving merge commit's view shows only the resolution (PR 8)", async (t) => {
  const root = tmpDir(t, "purr-commit-8-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const s = buildShapes(root);
  const session8 = sessionFor(root, { base: s.p8.base, head: s.p8.c2 }, []);
  session8.pr.commits = [{ oid: s.p8.c1 }, { oid: s.p8.merge }, { oid: s.p8.c2 }];

  await warmMergeCommits(session8);
  const merge = (await commitViews(session8, "shown")).find((v) => v.oid === s.p8.merge)!;
  assert.deepEqual(
    merge.files.map((f) => f.path),
    ["conf.txt"],
  );
  assert.equal(merge.churn.handwritten.additions + merge.churn.generated.additions, 1);
});

void test("non-merge commits never call the resolver (fast path)", async (t) => {
  const root = tmpDir(t, "purr-commit-fast-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const s = buildShapes(root);
  const session = sessionFor(root, { base: s.p2.base, head: s.p2.change3 }, []);
  session.pr.commits = [
    { oid: s.p2.change1 },
    { oid: s.p2.change2 },
    { oid: s.p2.merge },
    { oid: s.p2.change3 },
  ];

  let merged = 0;
  await warmMergeCommits(
    session,
    testScopeDeps({
      mergeTree: async (...a) => {
        merged += 1;
        return defaultPrRelativeDeps.mergeTree(...a);
      },
    }),
  );
  assert.equal(merged, 1, "only the one merge commit replays");
  assert.equal(prRelativeResolutionsOf(session).length, 1, "only the merge commit was resolved");
});

/**
 * A PR of `n` merges from main, each followed by a commit of its own: the
 * session over it, and its commits in order.
 */
const mergeChain = (root: string, n: number): ReturnType<typeof sessionFor> => {
  const G = "git -c user.email=t@t -c user.name=t";

  sh(root, "git init -q -b main");
  writeFileSync(join(root, "b.txt"), "start\n");
  sh(root, `git add -A && ${G} commit -qm 'init'`);
  sh(root, "git checkout -q -b pr main");

  const commits: { oid: string }[] = [];

  for (let i = 0; i < n; i++) {
    sh(root, "git checkout -q main");
    writeFileSync(join(root, "b.txt"), `main ${i}\n`);
    sh(root, `git add -A && ${G} commit -qm 'main ${i}'`);

    sh(root, "git checkout -q pr");
    sh(root, `${G} merge -q --no-edit main`);
    commits.push({ oid: sh(root, "git rev-parse HEAD") });

    writeFileSync(join(root, "c.txt"), `pr ${i}\n`);
    sh(root, `git add -A && ${G} commit -qm 'pr ${i}'`);
    commits.push({ oid: sh(root, "git rev-parse HEAD") });
  }

  const base = sh(root, "git merge-base HEAD main");
  const head = sh(root, "git rev-parse HEAD");

  const session = sessionFor(root, { base, head }, []);
  session.pr.commits = commits;
  return session;
};

void test("at most 4 merge-commit replays run at once", async (t) => {
  const root = tmpDir(t, "purr-commit-10-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const session10 = mergeChain(root, 10);

  let running = 0,
    peak = 0;
  await warmMergeCommits(
    session10,
    testScopeDeps({
      mergeTree: async (...a) => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 20));
        try {
          return await defaultPrRelativeDeps.mergeTree(...a);
        } finally {
          running -= 1;
        }
      },
    }),
  );
  assert.ok(peak <= 4, `peak ${peak}`);
  assert.ok(peak >= 2, "replays do run concurrently");
});

/** One merge replay's arguments, as a map key. */
const replayKey = (...args: Parameters<typeof defaultPrRelativeDeps.mergeTree>): string =>
  JSON.stringify(args);

void test("merge-commit replays leave the event loop turns while they run", async (t) => {
  const root = tmpDir(t, "purr-commit-yield-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const session = mergeChain(root, 8);
  // Each replay's result, computed ahead: handed back below without ever
  // leaving the microtask queue, so only the warm-up itself can let another
  // request (a macrotask) run between two replays.
  const replays = new Map<string, Awaited<ReturnType<typeof defaultPrRelativeDeps.mergeTree>>>();
  const ahead = sessionFor(root, { base: session.base, head: session.head }, []);
  ahead.pr.commits = session.pr.commits;
  await warmMergeCommits(
    ahead,
    testScopeDeps({
      mergeTree: async (...args) => {
        const result = await defaultPrRelativeDeps.mergeTree(...args);
        replays.set(replayKey(...args), result);
        return result;
      },
    }),
  );
  // The first merge from main fast-forwards; every later one replays.
  assert.equal(replays.size, 7);

  let turns = 0;
  let warming = true;
  const tick = (): void => {
    turns += 1;
    if (warming) setImmediate(tick);
  };
  setImmediate(tick);
  const seen: number[] = [];
  await warmMergeCommits(
    session,
    testScopeDeps({
      mergeTree: (...args) => {
        seen.push(turns);
        const result = replays.get(replayKey(...args));
        assert.ok(result, "a replay computed ahead");
        return Promise.resolve(result);
      },
    }),
  );
  warming = false;
  assert.equal(seen.length, replays.size);
  // Other requests ran while the replays did: at least a turn per replay. Up
  // to four warm-ups run at once, and their git reads are async, so two of
  // them may reach their replay in the same turn.
  assert.ok(
    seen.at(-1)! - seen[0]! >= seen.length - 1,
    `the warm-up held the event loop: ${seen.join(",")}`,
  );
});

void test("a ?commit=<merge> request on a restored session (empty cache) resolves before the handler", async (t) => {
  const root = tmpDir(t, "purr-commit-restore-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const s = buildShapes(root);
  const freshSession = sessionFor(root, { base: s.p2.base, head: s.p2.change3 }, []);
  freshSession.pr.commits = [
    { oid: s.p2.change1 },
    { oid: s.p2.change2 },
    { oid: s.p2.merge },
    { oid: s.p2.change3 },
  ];

  await ensureScopesForRequest(
    freshSession,
    new URL(`http://x/?commit=${s.p2.merge}`),
    null,
    ALL_SCOPE_PARAMS,
  );
  const oids = await resolvedScope(freshSession, s.p2.merge);
  assert.equal(
    oids.left,
    prRelativeResolutionsOf(freshSession).find((r) => r.x === s.p2.change2 && r.y === s.p2.merge)!
      .left,
  );
});

void test("diffFor on a replayed merge commit diffs from T", async (t) => {
  const root = tmpDir(t, "purr-commit-diff-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const s = buildShapes(root);
  const session = sessionFor(root, { base: s.p2.base, head: s.p2.change3 }, []);
  session.pr.commits = [
    { oid: s.p2.change1 },
    { oid: s.p2.change2 },
    { oid: s.p2.merge },
    { oid: s.p2.change3 },
  ];

  await warmMergeCommits(session);
  const parsed = await resolvedScope(session, s.p2.merge);
  assert.equal((await diffFor(session, { scope: parsed })).files.length, 0);
  assert.notEqual(
    parsed.left,
    (await endpointsOf(session, { kind: "commit", oid: s.p2.merge })).x,
    "rename lookup starts at T, not first parent",
  );
});

void test("GET diff?commit=<merge> returns 200 and zero files for clean merge", async (t) => {
  const root = tmpDir(t, "purr-http-p2-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const s = buildShapes(root);

  const originDir = join(root, "github.com", "octo", "prrel.git");
  mkdirSync(join(root, "github.com", "octo"), { recursive: true });
  execFileSync("git", ["init", "--bare", originDir]);
  execFileSync("git", ["push", originDir, "main", "p2"], { cwd: root });
  execFileSync("git", ["push", "-q", originDir, `${s.p2.change3}:refs/pull/1/head`], { cwd: root });

  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir]);

  writeStateFile(stateDir, "octo/prrel", 1, {
    approved: {},
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  const server = await startServer({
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
  const pr = `${baseUrl}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "prrel", number: 1 }) })}`;

  gh.respond(
    rawPrResponse({
      id: "PR_prrel1",
      number: 1,
      title: "PR Relative Smoke",
      body: "",
      url: "https://github.com/octo/prrel/pull/1",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "p2",
      headRefOid: s.p2.change3,
      commits: [
        { oid: s.p2.change1 },
        { oid: s.p2.change2 },
        { oid: s.p2.merge },
        { oid: s.p2.change3 },
      ],
    }),
  );

  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());

  const liveSession = sessionsOf(server)?.peek?.({ owner: "octo", repo: "prrel", number: 1 });
  assert.ok(liveSession, "the server's live session");

  const { dropPrRelative } = await import("../src/prRelative.ts");
  dropPrRelative(liveSession, s.p2.change2, s.p2.merge);
  assert.equal(
    prRelativeResolutionsOf(liveSession).find((r) => r.y === s.p2.merge),
    undefined,
    "PR-relative cache was invalidated",
  );

  const diffResponse = await fetch(`${pr}/diff?commit=${s.p2.merge}`);
  const diff = await json(diffResponse);
  assert.equal(diffResponse.status, 200);
  assert.deepEqual(diff.files, []);

  const diffResponse2 = await fetch(`${pr}/diff?commit=${s.p2.merge}`);
  const diff2 = await json(diffResponse2);
  assert.equal(diffResponse2.status, 200);
  assert.deepEqual(diff2.files, []);
});

void test("GET diff?commit=<merge> returns conflict resolution files", async (t) => {
  const root = tmpDir(t, "purr-http-p8-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const s = buildShapes(root);

  const originDir = join(root, "github.com", "octo", "prrel8.git");
  mkdirSync(join(root, "github.com", "octo"), { recursive: true });
  execFileSync("git", ["init", "--bare", originDir]);
  execFileSync("git", ["push", originDir, "main", "p8"], { cwd: root });
  execFileSync("git", ["push", "-q", originDir, `${s.p8.c2}:refs/pull/8/head`], { cwd: root });

  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir]);

  writeStateFile(stateDir, "octo/prrel8", 8, {
    approved: {},
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  const server = await startServer({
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
  const pr = `${baseUrl}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "prrel8", number: 8 }) })}`;

  gh.respond(
    rawPrResponse({
      id: "PR_prrel8",
      number: 8,
      title: "PR Relative Smoke 8",
      body: "",
      url: "https://github.com/octo/prrel8/pull/8",
      author: { login: "smoke" },
      baseRefName: "main",
      headRefName: "p8",
      headRefOid: s.p8.c2,
      commits: [{ oid: s.p8.c1 }, { oid: s.p8.merge }, { oid: s.p8.c2 }],
    }),
  );

  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());

  const diffResponse = await fetch(`${pr}/diff?commit=${s.p8.merge}`);
  const diff = await json(diffResponse);
  assert.equal(diffResponse.status, 200);
  assert.deepEqual(
    diff.files.map((f: { path: string }) => f.path),
    ["conf.txt"],
  );

  const marksResponse = await fetch(`${pr}/marks?commit=${s.p8.merge}`);
  const marks = await json(marksResponse);
  assert.equal(marksResponse.status, 200);
  assert.notEqual(marks.base, s.p8.c1); // base should be T
});

void test("a replayed merge commit's files name the commit holding their left blob, for blame", async (t) => {
  const root = tmpDir(t, "purr-commit-left-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const s = buildShapes(root);
  const session = sessionFor(root, { base: s.p8.base, head: s.p8.c2 }, []);
  session.pr.commits = [{ oid: s.p8.c1 }, { oid: s.p8.merge }, { oid: s.p8.c2 }];

  await warmMergeCommits(session);
  const merge = (await commitViews(session, "shown")).find((v) => v.oid === s.p8.merge)!;
  assert.equal(merge.baseline, "replayed");
  const conf = merge.files.find((f) => f.path === "conf.txt");
  // The replay resolves conf.txt to the author's side: c1's blob exactly.
  assert.equal(conf?.leftCommit, s.p8.c1);
  assert.equal(
    (await resolvedScope(session, s.p8.merge)).leftCommits.get("conf.txt"),
    s.p8.c1,
    "the payload carries the server's own answer",
  );
});
