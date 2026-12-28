import { test } from "node:test";
import assert from "node:assert/strict";

import { tmpDir } from "./helpers/tmp.ts";
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import {
  ALL_SCOPE_PARAMS,
  ensureScopesForRequest,
  requestScopes,
  routeScopeParams,
  scopesOfRequest,
} from "../src/requestScopes.ts";
import { requireKnownRev, scopeFor } from "../src/routeReads.ts";
import { entryStateOf, resolvedScope, createScopeDeps } from "../src/scopeResolver.ts";
import * as review from "../src/review.ts";
import { withLedger } from "./helpers/ledger.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";

const url = (query: string) => new URL(`http://x/api/pr/o/r/1/diff?${query}`);

void test("scopesOfRequest reads every place a request names a scope", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  assert.deepEqual(scopesOfRequest(url(`commit=${a}`), undefined, ALL_SCOPE_PARAMS), [
    { kind: "commit", oid: a },
  ]);
  assert.deepEqual(scopesOfRequest(url(`scope=${a}..${b}`), undefined, ALL_SCOPE_PARAMS), [
    { kind: "range", from: a, to: b },
  ]);
  assert.deepEqual(scopesOfRequest(url(`from=${a}&to=${b}`), undefined, ALL_SCOPE_PARAMS), [
    { kind: "range", from: a, to: b },
  ]);
  assert.deepEqual(scopesOfRequest(url("since=abc1234"), undefined, ALL_SCOPE_PARAMS), [
    { kind: "since", oid: "abc1234" },
  ]);
  assert.deepEqual(scopesOfRequest(url(""), { scope: `since:${a}` }, ALL_SCOPE_PARAMS), [
    { kind: "since", oid: a },
  ]);
  assert.deepEqual(scopesOfRequest(url("commit=head"), undefined, ALL_SCOPE_PARAMS), []);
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
  const sess = session as any as import("../src/review.ts").GitHubSession;
  return { p2, repo, session: sess };
};

void test("a replayed range diffs against its replayed left, not from^", async (t) => {
  const { p2, session } = p2Session(t);
  await ensureScopesForRequest(
    session,
    url(`from=${p2.merge}&to=${p2.change3}`),
    undefined,
    ALL_SCOPE_PARAMS,
  );
  const resolved = await resolvedScope(session, `${p2.merge}..${p2.change3}`);
  assert.equal(resolved.baseline, "replayed");
  const diff = await review.diffFor(session, { scope: resolved });
  const paths = diff.files.map((f) => f.path!).toSorted((a, b) => a.localeCompare(b));
  assert.deepEqual(paths, p2.expectedRangeFromMergePaths);
});

void test("the since range view's from and left are both the resolved left", async (t) => {
  const { p2, session } = p2Session(t);
  await ensureScopesForRequest(session, url(`since=${p2.change1}`), undefined, ALL_SCOPE_PARAMS);
  const view = await review.rangeView(
    session,
    await resolvedScope(session, `since:${p2.change1}`),
    "shown",
  );
  assert.equal(view.from, view.left);
  assert.equal(view.to, p2.change3);
});

void test("requireKnownRev accepts a replayed left only after its scope resolved", async (t) => {
  const { p2, session } = p2Session(t);
  await ensureScopesForRequest(session, url(`commit=${p2.merge}`), undefined, ALL_SCOPE_PARAMS);
  const left = (await resolvedScope(session, p2.merge)).left;
  assert.equal(await requireKnownRev(session, left), left);
});

void test("the bulk diff and the shape of a replayed range leave out the base's changes", async (t) => {
  const { p2, session } = p2Session(t);
  const body = { commit: `${p2.merge}..${p2.change3}`, paths: ["b.txt", "upstream.txt"] };
  // The bulk diff names its scope in the body: resolved before the handler.
  assert.deepEqual(scopesOfRequest(url(""), body, ALL_SCOPE_PARAMS), [
    { kind: "range", from: p2.merge, to: p2.change3 },
  ]);
  await ensureScopesForRequest(session, url(""), body, ALL_SCOPE_PARAMS);
  const scope = await resolvedScope(session, body.commit);
  assert.equal(scope.baseline, "replayed");
  const [b, upstream] = await review.diffsFor(session, { scope, paths: body.paths });
  assert.equal(b?.files.length, 1);
  assert.deepEqual(upstream?.files, [], "upstream.txt came in with the merge from main");
  const shape = await review.shapeFor(session, { scope });
  assert.deepEqual(
    shape.files.map((file) => file.path),
    p2.expectedRangeFromMergePaths,
  );
});

void test("a line map's revisions are not a scope: no range is resolved, so nothing replays", async (t) => {
  const { p2, session } = p2Session(t);
  const lineMap = new URL(
    `http://x/api/pr/o/r/1/linemap?from=${p2.merge}&fromPath=b.txt&to=${p2.change3}&toPath=b.txt`,
  );
  assert.deepEqual(scopesOfRequest(lineMap, undefined, routeScopeParams("GET linemap")), []);
  await ensureScopesForRequest(session, lineMap, undefined, routeScopeParams("GET linemap"));
  assert.equal(entryStateOf(session, { kind: "range", from: p2.merge, to: p2.change3 }), undefined);
});

void test("a reviewed toggle's commit is the scope its check is written in", async (t) => {
  const { p2, session } = p2Session(t);
  const scopes = await requestScopes(
    session,
    url(""),
    { commit: p2.change1, path: "b.txt" },
    routeScopeParams("POST reviewed"),
  );
  assert.equal(scopes.resolved["body.commit"]?.right, p2.change1);
});

void test("a declared scope parameter is validated once, with today's message", async (t) => {
  const { session } = p2Session(t);
  await assert.rejects(
    () =>
      requestScopes(
        session,
        url(`commit=${"9".repeat(40)}`),
        undefined,
        routeScopeParams("GET diff"),
      ),
    (error: unknown) =>
      error instanceof Error && error.message === "commit must name a commit of this pull request",
  );
});

void test("a handler reading a scope its route didn't declare is a server bug", async (t) => {
  const { p2, session } = p2Session(t);
  const scopes = await requestScopes(
    session,
    url(`commit=${p2.change1}`),
    undefined,
    routeScopeParams("GET diff"),
  );
  assert.equal(scopeFor(session, scopes, "query.commit").right, p2.change1);
  assert.throws(() => scopeFor(session, scopes, "body.scope"), /not declared/);
});
