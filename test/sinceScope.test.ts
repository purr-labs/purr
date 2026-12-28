// Every since: scope resolves through the replayed baseline (design
// 2026-09-24 §7): candidates include every review's commit, abbreviations
// resolve by unique prefix across all candidates, requireSince hands back T
// as `from`, and the dispatcher resolves before any handler reads the cache.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { buildSinceScenarios, patchLines, sessionFor } from "./helpers/sinceScenarios.ts";
import { resolveSince } from "../src/range.ts";
import {
  ensureScope,
  ensureScopes,
  resolvedScope,
  ScopeNotResolvedError,
} from "../src/scopeResolver.ts";
import { ALL_SCOPE_PARAMS, ensureScopesForRequest, scopesOfRequest } from "../src/requestScopes.ts";
import { blobLinesFor, lineMapFor, rangeView } from "../src/review.ts";

void test("resolveSince accepts review commits and resolves an abbreviation across every candidate", () => {
  const commits = [{ oid: "a".repeat(40) }];
  const review = `ab${"c".repeat(38)}`;
  assert.equal(
    resolveSince(commits, "h".repeat(40), review, "b".repeat(40), [review])?.from,
    review,
  );
  assert.equal(
    resolveSince(commits, "h".repeat(40), "abc", "b".repeat(40), [review])?.from,
    review,
  );
  assert.equal(
    resolveSince(commits, "h".repeat(40), "a", "b".repeat(40), [review]),
    null,
    "ambiguous prefix",
  );
  assert.equal(
    resolveSince(commits, "h".repeat(40), "d".repeat(40), "b".repeat(40), [review]),
    null,
  );
});

void test("resolvedScope returns T as left and R as reviewed", async (t) => {
  const root = tmpDir(t, "purr-since-scope-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session = sessionFor(root, s2, [s2.reviewed]);
  const resolved = await ensureScope(session, { kind: "since", oid: s2.reviewed });
  const view = await resolvedScope(session, `since:${s2.reviewed}`);
  assert.equal(view.left, resolved.left);
  assert.equal(view.reviewed, s2.reviewed);
  assert.deepEqual(patchLines(root, view.left, view.right), ["+s2 change 3"]);
});

void test("resolvedScope throws ScopeNotResolvedError when nobody resolved it first", async (t) => {
  const root = tmpDir(t, "purr-since-scope-unresolved-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session = sessionFor(root, s2, [s2.reviewed]);
  await assert.rejects(() => resolvedScope(session, `since:${s2.reviewed}`), ScopeNotResolvedError);
});

void test("the dispatcher collects since oids from commit=, scope=, since= and a JSON body's scope", () => {
  const url = new URL("http://x/api/pr/o/r/1/diff?commit=since:aaaa&scope=since:bbbb&since=cccc");
  assert.deepEqual(scopesOfRequest(url, { scope: "since:dddd" }, ALL_SCOPE_PARAMS), [
    { kind: "since", oid: "aaaa" },
    { kind: "since", oid: "bbbb" },
    { kind: "since", oid: "cccc" },
    { kind: "since", oid: "dddd" },
  ]);
  assert.deepEqual(scopesOfRequest(new URL("http://x/?commit=head"), null, ALL_SCOPE_PARAMS), []);
});

void test("ensureScopesForRequest resolves, then resolveScopeOids and rangeView read T", async (t) => {
  const root = tmpDir(t, "purr-since-scope-route-");
  const s4 = buildSinceScenarios(root)[3]!;
  const session = sessionFor(root, s4, [s4.reviewed]);
  const url = new URL(`http://x/api/pr/o/r/1/range?since=${s4.reviewed.slice(0, 10)}`);
  await ensureScopesForRequest(session, url, null, ALL_SCOPE_PARAMS);
  const oids = await resolvedScope(session, `since:${s4.reviewed}`);
  assert.deepEqual(patchLines(root, oids.left, oids.right), ["+s4 edited during rebase"]);
  const view = await rangeView(
    session,
    await resolvedScope(session, `since:${s4.reviewed}`),
    "shown",
  );
  assert.equal(view.baseline, "replayed");
  assert.equal(view.files.find((f) => f.path === "d.txt")?.leftCommit, s4.reviewed);
});

void test("since:<commit> before a merge from base no longer shows the base branch's changes (spec §7 expansion)", async (t) => {
  const root = tmpDir(t, "purr-since-scope-expansion-");
  const s2 = buildSinceScenarios(root)[1]!;
  const firstCommit = execFileSync(
    "git",
    ["-C", root, "rev-list", "--reverse", `${s2.base}..${s2.reviewed}`],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n")[0]!;
  const session = sessionFor(root, s2, []);
  session.pr = {
    ...session.pr,
    commits: [{ oid: firstCommit }, { oid: s2.head }],
  };
  await ensureScopesForRequest(
    session,
    new URL(`http://x/?scope=since:${firstCommit}`),
    null,
    ALL_SCOPE_PARAMS,
  );
  const oids = await resolvedScope(session, `since:${firstCommit}`);
  const lines = patchLines(root, oids.left, oids.right);
  assert.ok(!lines.includes("+upstream v2"), "the merged-in base change must not show");
  assert.deepEqual(lines, ["+s2 change 2", "+s2 change 3"]);
});

void test("since:<commit> with no merge from base is unchanged from before (exact)", async (t) => {
  const root = tmpDir(t, "purr-since-scope-unchanged-");
  const s1 = buildSinceScenarios(root)[0]!;
  const session = sessionFor(root, s1, []);
  session.pr = {
    ...session.pr,
    commits: [{ oid: s1.reviewed }, { oid: s1.head }],
  };
  await ensureScopesForRequest(
    session,
    new URL(`http://x/?scope=since:${s1.reviewed}`),
    null,
    ALL_SCOPE_PARAMS,
  );
  const oids = await resolvedScope(session, `since:${s1.reviewed}`);
  assert.equal(oids.left, s1.reviewed, "the baseline is the commit itself");
});

void test("an invalid since oid in a request is left for the handler's own 400", async (t) => {
  const root = tmpDir(t, "purr-since-scope-invalid-");
  const s1 = buildSinceScenarios(root)[0]!;
  const session = sessionFor(root, s1, []);
  await ensureScopesForRequest(
    session,
    new URL(`http://x/?since=${"9".repeat(40)}`),
    null,
    ALL_SCOPE_PARAMS,
  );
  await assert.rejects(() => resolvedScope(session, `since:${"9".repeat(40)}`), /since must name/);
});

void test("rangeView receives a resolved since scope from the dispatcher rather than reading a cache", async (t) => {
  const root = tmpDir(t, "purr-since-scope-rangeview-");
  const s4 = buildSinceScenarios(root)[3]!;
  const session = sessionFor(root, s4, [s4.reviewed]);
  await assert.rejects(() => resolvedScope(session, `since:${s4.reviewed}`), ScopeNotResolvedError);
  await ensureScope(session, { kind: "since", oid: s4.reviewed });
  const view = await rangeView(
    session,
    await resolvedScope(session, `since:${s4.reviewed}`),
    "shown",
  );
  assert.equal(view.baseline, "replayed");
  assert.deepEqual(
    view.sinceRevs?.toSorted(),
    [s4.reviewed, (await resolvedScope(session, `since:${s4.reviewed}`)).left].toSorted(),
  );
});

void test("a read of a pruned baseline is never cached as an absent file", async (t) => {
  const root = tmpDir(t, "purr-since-scope-pruned-read-");
  const s4 = buildSinceScenarios(root)[3]!;
  const session = sessionFor(root, s4, [s4.reviewed]);
  const resolved = await ensureScope(session, { kind: "since", oid: s4.reviewed });
  const tree = resolved.left;
  rmSync(join(root, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
  const read = async () =>
    (
      await blobLinesFor(session, {
        rev: (await resolvedScope(session, `since:${s4.reviewed}`)).left,
        path: "d.txt",
        from: 1,
        to: 3,
      })
    ).lines;
  const map = async () =>
    (
      await lineMapFor(session, {
        fromRev: (await resolvedScope(session, `since:${s4.reviewed}`)).left,
        fromPath: "d.txt",
        toRev: s4.head,
        toPath: "d.txt",
      })
    ).status;
  assert.deepEqual(await read(), [], "the object is gone");
  assert.equal(await map(), "absent");
  await ensureScopes(session, [{ kind: "since", oid: s4.reviewed }]); // regenerates T (design §9)
  const session2 = sessionFor(root, s4, [s4.reviewed]);
  const read2 = async () =>
    (
      await blobLinesFor(session2, {
        rev: (await resolvedScope(session, `since:${s4.reviewed}`)).left,
        path: "d.txt",
        from: 1,
        to: 3,
      })
    ).lines;
  assert.deepEqual(await read2(), ["line 1", "line 2", "line 3"]);
  assert.notEqual(await map(), "absent");
});
