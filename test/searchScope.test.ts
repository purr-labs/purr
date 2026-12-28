import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ALL_SCOPE_PARAMS,
  ensureScopesForRequest,
  requestScopes,
  routeScopeParams,
} from "../src/requestScopes.ts";
import { BadRequest } from "../src/server.ts";
import { resolvedScope, createScopeDeps } from "../src/scopeResolver.ts";
import { runSearch, searchSourcesFor } from "../src/diffSearch.ts";
import type { GitHubSession } from "../src/review.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { withLedger } from "./helpers/ledger.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";

const url = (query: string) => new URL(`http://x/api/pr/o/r/1/search?${query}`);
const opts = (q: string, mode: string, include: string | null = null) => ({
  q,
  mode,
  ctx: null,
  include,
});

const p2Session = (t: import("node:test").TestContext) => {
  const dir = tmpDir(t, "scopeRequest-");
  const { p2, root: repo } = buildShapes(dir);
  const account = fakeAccount();
  const scope = createDisposerScope();
  const scopeDeps = createScopeDeps({ account, scope });
  const session = {
    dir,
    repo: "owner/repo",
    ...withLedger(
      { collapsed: [], notes: [], marks: [], acks: [] },
      { repo: "owner/repo", number: 1 },
    ),
    base: p2.base,
    head: p2.change3,
    pr: { commits: p2.commits.map((oid) => ({ oid })) },
    owner: { scope, account },
    account,
    deps: {
      account,
      scope,
      scopeDeps,
    },
  };
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  const sess = session as any as GitHubSession;
  return { p2, repo, session: sess };
};

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

void test("a commit scope searches that commit's diff only", async (t) => {
  const { p2, session } = p2Session(t);
  await ensureScopesForRequest(session, url(`scope=${p2.change2}`), undefined, ALL_SCOPE_PARAMS);
  const resolved = await resolvedScope(session, p2.change2);
  const { results, revs } = await runSearch(
    searchSourcesFor(session, resolved, false),
    opts("p2 change", "diff"),
  );
  assert.deepEqual(
    results.map((r) => r.text),
    ["p2 change 2"],
  );
  assert.equal(revs.right, p2.change2);
});

void test("a replayed range never returns the base branch's lines", async (t) => {
  const { p2, session } = p2Session(t);
  const scope = `${p2.merge}..${p2.change3}`;
  await ensureScopesForRequest(session, url(`scope=${scope}`), undefined, ALL_SCOPE_PARAMS);
  const resolved = await resolvedScope(session, scope);
  assert.equal(resolved.baseline, "replayed");
  const sources = searchSourcesFor(session, resolved, false);
  const upstream = await runSearch(sources, opts("upstream v2", "diff"));
  assert.deepEqual(upstream.results, []);
  const change = await runSearch(sources, opts("p2 change 3", "diff"));
  assert.equal(change.results.length, 1);
});

void test("whole tree greps at the scope's right side", async (t) => {
  const { p2, session } = p2Session(t);
  await ensureScopesForRequest(session, url(`scope=${p2.change1}`), undefined, ALL_SCOPE_PARAMS);
  const resolved = await resolvedScope(session, p2.change1);
  const { results } = await runSearch(
    searchSourcesFor(session, resolved, false),
    opts("p2 change", "repo"),
  );
  assert.deepEqual(
    results.map((r) => r.text),
    ["p2 change 1"],
  );
  assert.equal(results[0]?.inDiff, true);
});

void test("a since scope searches since the review, against its resolved left", async (t) => {
  const { p2, session } = p2Session(t);
  await ensureScopesForRequest(
    session,
    url(`scope=since:${p2.change1}`),
    undefined,
    ALL_SCOPE_PARAMS,
  );
  const resolved = await resolvedScope(session, `since:${p2.change1}`);
  const { results, revs } = await runSearch(
    searchSourcesFor(session, resolved, false),
    opts("p2 change", "diff"),
  );
  assert.deepEqual(results.map((r) => r.text).toSorted(), ["p2 change 2", "p2 change 3"]);
  assert.equal(revs.left, resolved.left);
  assert.equal(revs.right, p2.change3);
});

void test("a repeat changed-lines search reads the cached scope diff", async (t) => {
  const { session } = p2Session(t);
  const resolved = await resolvedScope(session, "head");
  const sources = searchSourcesFor(session, resolved, false);
  await runSearch(sources, opts("p2", "diff"));
  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *", proveUnused: true });
  gits.fail();
  const again = await runSearch(sources, opts("p2", "diff"));
  assert.ok(again.results.length > 0);
});

void test("in mode=repo, a failed scope diff rejects", async (t) => {
  const { session } = p2Session(t);
  const resolved = await resolvedScope(session, "head");
  const sources = searchSourcesFor(session, resolved, false);
  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();
  await assert.rejects(() => runSearch(sources, opts("p2", "repo")), /git diff failed/i);
});

void test("with whitespace hidden, a whitespace-only file is still in the diff", async (t) => {
  const root = tmpDir(t, "purr-search-ws-");
  const commit = (m: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${m}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "ws.ts"), "a\n");
  writeFileSync(join(root, "real.ts"), "x\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();
  writeFileSync(join(root, "ws.ts"), "  a\n");
  writeFileSync(join(root, "real.ts"), "y\n");
  commit("head");
  const head = shell(root, "git rev-parse HEAD").trim();
  const scope = createDisposerScope();
  const account = fakeAccount();
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  const session = {
    dir: root,
    repo: "owner/repo",
    ...withLedger(
      { collapsed: [], notes: [], marks: [], acks: [] },
      { repo: "owner/repo", number: 1 },
    ),
    base,
    head,
    pr: { commits: [{ oid: head }] },
    owner: { scope, account },
    account,
  } as any as GitHubSession;
  const resolved = await resolvedScope(session, "head");
  const shown = await runSearch(
    searchSourcesFor(session, resolved, false),
    opts("a", "diff", "ws.ts"),
  );
  assert.ok(
    shown.results.some((r) => r.kind === "add"),
    "shown: the indented line is a changed line",
  );
  const hidden = searchSourcesFor(session, resolved, true);
  const changed = await runSearch(hidden, opts("a", "diff", "ws.ts"));
  assert.deepEqual(changed.results, [], "hidden: whitespace-only rows aren't changed lines");
  const tree = await runSearch(hidden, opts("a", "repo", "ws.ts"));
  assert.equal(tree.results[0]?.inDiff, true);
});

void test("GET search declares the scope query parameter", () => {
  assert.deepEqual(routeScopeParams("GET search"), ["query.scope"]);
});

void test("an unknown search scope is a 400", async (t) => {
  const { session } = p2Session(t);
  await assert.rejects(
    () => requestScopes(session, url(`scope=${"f".repeat(40)}`), undefined, ALL_SCOPE_PARAMS),
    BadRequest,
  );
});
