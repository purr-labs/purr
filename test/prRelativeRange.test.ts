import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";

import { join } from "node:path";

import { buildShapes, patchLines } from "./helpers/prRelativeScenarios.ts";
import { sessionFor } from "./helpers/sinceScenarios.ts";
import { ensureScopesForRequest, ALL_SCOPE_PARAMS } from "../src/server.ts";
import { scopesOfRequest } from "../src/server.ts";
import { rangeView, warmMergeCommits } from "../src/review.ts";
import { ScopeNotResolvedError, resolvedScope } from "../src/scopeResolver.ts";
import { requireKnownRev } from "../src/routeReads.ts";

import * as git from "../src/git.ts";
import * as marks from "../src/marks.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";

void test("prRelative range", async (t) => {
  const root = tmpDir(t, "purr-range-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const s = buildShapes(root);
  const session = sessionFor(root, { base: s.p2.base, head: s.p2.change3 }, []);
  session.pr.commits = [
    { oid: s.p2.change1 },
    { oid: s.p2.change2 },
    { oid: s.p2.merge },
    { oid: s.p2.change3 },
  ];

  const freshSession = sessionFor(root, { base: s.p2.base, head: s.p2.change3 }, []);
  freshSession.pr.commits = session.pr.commits;

  await t.test(
    "GET range across a clean merge returns only the author's files, with left = T and baseline replayed",
    async () => {
      await ensureScopesForRequest(
        session,
        new URL(`http://x/?from=${s.p2.change2}&to=${s.p2.change3}`),
        null,
        ALL_SCOPE_PARAMS,
      );
      const view = await rangeView(
        session,
        await resolvedScope(session, `${s.p2.change2}..${s.p2.change3}`),
        "shown",
      );
      assert.equal(view.baseline, "replayed");
      assert.notEqual(view.left, s.p2.change1);
      assert.deepEqual(
        view.files.map((f) => f.path),
        ["b.txt"],
      );
    },
  );

  await t.test(
    "GET range with no merge inside keeps its plain left (from^1) and baseline exact",
    async () => {
      await ensureScopesForRequest(
        session,
        new URL(`http://x/?from=${s.p2.change1}&to=${s.p2.change2}`),
        null,
        ALL_SCOPE_PARAMS,
      );
      const view = await rangeView(
        session,
        await resolvedScope(session, `${s.p2.change1}..${s.p2.change2}`),
        "shown",
      );
      assert.equal(view.baseline, "exact");
      assert.equal(view.left, (await git.commitParents(s.p2.change1, s.root))[0]);
    },
  );

  await t.test(
    "resolveScopeOids for a replayed range scope returns T as left (moves/marks use it)",
    async () => {
      const scope = `${s.p2.change2}..${s.p2.change3}`;
      await ensureScopesForRequest(
        session,
        new URL(`http://x/?scope=${scope}`),
        null,
        ALL_SCOPE_PARAMS,
      );
      const oids = await resolvedScope(session, scope);
      assert.deepEqual(patchLines(s.root, oids.left, oids.right), ["+p2 change 2", "+p2 change 3"]);
    },
  );

  await t.test(
    "resolvedScope for a replayed range yields a left that is T (the diff route)",
    async () => {
      const scope = `${s.p2.change2}..${s.p2.change3}`;
      await ensureScopesForRequest(
        session,
        new URL(`http://x/?scope=${scope}`),
        null,
        ALL_SCOPE_PARAMS,
      );
      const parsed = await resolvedScope(session, scope);
      assert.deepEqual(patchLines(s.root, parsed.left, parsed.right), [
        "+p2 change 2",
        "+p2 change 3",
      ]);
    },
  );

  await t.test(
    "a range scope used before its resolution throws ScopeNotResolvedError (a 500, never a silent plain diff)",
    async () => {
      await assert.rejects(
        () => resolvedScope(freshSession, `${s.p2.change2}..${s.p2.change3}`),
        ScopeNotResolvedError,
      );
    },
  );

  await t.test(
    "the dispatcher collects range keys from commit=, scope=, from&to and a JSON body",
    () => {
      const url = new URL(
        `http://x/?commit=${"a".repeat(40)}..${"b".repeat(40)}&from=${"c".repeat(40)}&to=${"d".repeat(40)}`,
      );
      assert.deepEqual(
        scopesOfRequest(url, { scope: `${"e".repeat(40)}..${"f".repeat(40)}` }, ALL_SCOPE_PARAMS),
        [
          { kind: "range", from: "a".repeat(40), to: "b".repeat(40) },
          { kind: "range", from: "c".repeat(40), to: "d".repeat(40) },
          { kind: "range", from: "e".repeat(40), to: "f".repeat(40) },
        ],
      );
    },
  );

  await t.test(
    "requireKnownRev and isKnownPath accept a replayed range's T and its paths",
    async () => {
      await ensureScopesForRequest(
        session,
        new URL(`http://x/?from=${s.p2.change2}&to=${s.p2.change3}`),
        null,
        ALL_SCOPE_PARAMS,
      );
      const t1 = (await resolvedScope(session, `${s.p2.change2}..${s.p2.change3}`)).left;
      assert.equal(await requireKnownRev(session, t1), t1);
    },
  );

  await t.test(
    "requireKnownRev accepts the left of the PR's first commit once the PR merged its base",
    async () => {
      // The merge moved the merge base past the fork point, so the first
      // commit's parent is neither a PR commit nor the base. It is the left
      // side of that commit's scope, and of a range starting there. A fresh
      // session, so no earlier resolution has made it known.
      const fresh = sessionFor(root, { base: s.p2.base, head: s.p2.change3 }, []);
      fresh.pr.commits = session.pr.commits;
      const fork = (await git.commitParents(s.p2.change1, root))[0];
      assert.ok(fork && fork !== fresh.base);
      assert.equal((await resolvedScope(fresh, s.p2.change1)).left, fork);
      assert.equal(await requireKnownRev(fresh, fork), fork);
    },
  );

  await t.test("marks resolution uses T as its base for replayed range", async () => {
    const scope = `${s.p2.change2}..${s.p2.change3}`;
    // A session build resolves every merge commit's scope; a write reports each commit view.
    await warmMergeCommits(session);
    await ensureScopesForRequest(
      session,
      new URL(`http://x/?commit=${scope}`),
      null,
      ALL_SCOPE_PARAMS,
    );

    // Review records take a file's left side from the revision the scope
    // diffs from. In p2, change1 has the old upstream v1; T includes upstream
    // v2 from the merge. A left side of T gives v2; from^ would give v1.
    const left = (await marks.scopeRevs(session, scope)).base;
    const oldBlob = (await git.blobsAt(left, ["upstream.txt"], root))["upstream.txt"];
    const expectedOldBlob = (await git.blobsAt(s.p2.change3, ["upstream.txt"], root))[
      "upstream.txt"
    ];
    const plainFromOldBlob = (await git.blobsAt(s.p2.change1, ["upstream.txt"], root))[
      "upstream.txt"
    ];

    assert.equal(
      oldBlob,
      expectedOldBlob,
      "oldBlob should be from T (upstream v2), not plain from^ (upstream v1)",
    );
    assert.notEqual(oldBlob, plainFromOldBlob);
  });
});

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { startServer } from "../src/server.ts";
import { Server } from "node:http";
import { mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";

// We need a json helper and MovesResponse
const json = async (response: Response): Promise<any> => {
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return response.json();
};

void test("HTTP route for replayed range", async (t) => {
  const root = tmpDir(t, "purr-moves-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
    rmSync(root, { recursive: true, force: true });
  });

  const shapes = buildShapes(root);
  const s = shapes;

  // The origin is a bare repo at root/github.com/octo/prrel.git
  // holding buildShapes' history (push main and p2 from the shapes repo); the clone is repoPath.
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

  const range = `${s.p2.change2}..${s.p2.change3}`;
  const movesResponse = await fetch(`${pr}/moves?commit=${range}`);
  const moves = await json(movesResponse);
  const c2Parent = execFileSync("git", ["rev-parse", `${s.p2.change2}^1`], { cwd: root })
    .toString()
    .trim();
  assert.notEqual(moves.base, c2Parent, "not the plain from^");
  assert.deepEqual(patchLines(cloneDir, moves.base, moves.head), ["+p2 change 2", "+p2 change 3"]);

  const diffResponse = await fetch(`${pr}/diff?commit=${range}`);
  const diff = await json(diffResponse);
  assert.deepEqual(
    diff.files.map((f: { path: string }) => f.path),
    ["b.txt"],
  );

  const rangeUrl = `${pr}/range?from=${s.p2.change2}&to=${s.p2.change3}`;
  const responseRangeView = await json(await fetch(rangeUrl));
  assert.equal(responseRangeView.baseline, "replayed");
  assert.notEqual(responseRangeView.left, c2Parent);
  assert.deepEqual(
    responseRangeView.files.map((f: any) => f.path),
    ["b.txt"],
  );

  const exactUrl = `${pr}/range?from=${s.p2.change1}&to=${s.p2.change2}`;
  const exactView = await json(await fetch(exactUrl));
  assert.equal(exactView.baseline, "exact");
  const c1Parent = execFileSync("git", ["rev-parse", `${s.p2.change1}^1`], { cwd: root })
    .toString()
    .trim();
  assert.equal(exactView.left, c1Parent);

  const sessionData = await json(await fetch(`${pr}/session`));
  const t1 = execFileSync(
    "git",
    ["merge-tree", "--write-tree", "-X", "ours", c2Parent, s.p2.base],
    { cwd: root },
  )
    .toString()
    .trim();
  assert.ok(
    sessionData.sinceRevs.includes(t1),
    "sinceRevs includes T: " + t1 + " in " + JSON.stringify(sessionData.sinceRevs),
  );
});
