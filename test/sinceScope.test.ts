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
import { requireSince, resolveScopeOids } from "../src/scope.ts";
import {
  ensureSinceResolution,
  sinceLookupFor,
  SinceNotResolvedError,
} from "../src/sinceBaseline.ts";
import { ensureSinceForRequest, sinceOidsOfRequest } from "../src/server.ts";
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

void test("requireSince with a lookup returns T as from and R as reviewed", async (t) => {
  const root = tmpDir(t, "purr-since-scope-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session = sessionFor(root, s2, [s2.reviewed]);
  const resolved = await ensureSinceResolution(session, s2.reviewed);
  const range = requireSince(
    session.pr.commits,
    session.head,
    s2.reviewed,
    session.base,
    sinceLookupFor(session),
  );
  assert.equal(range.from, resolved.from);
  assert.equal(range.reviewed, s2.reviewed);
  assert.deepEqual(patchLines(root, range.from, range.to), ["+s2 change 3"]);
});

void test("requireSince with a lookup throws SinceNotResolvedError when nobody resolved it first", (t) => {
  const root = tmpDir(t, "purr-since-scope-unresolved-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session = sessionFor(root, s2, [s2.reviewed]);
  assert.throws(
    () =>
      requireSince(
        session.pr.commits,
        session.head,
        s2.reviewed,
        session.base,
        sinceLookupFor(session),
      ),
    SinceNotResolvedError,
  );
});

void test("the dispatcher collects since oids from commit=, scope=, since= and a JSON body's scope", () => {
  const url = new URL("http://x/api/pr/o/r/1/diff?commit=since:aaaa&scope=since:bbbb&since=cccc");
  assert.deepEqual(sinceOidsOfRequest(url, { scope: "since:dddd" }), [
    "aaaa",
    "bbbb",
    "cccc",
    "dddd",
  ]);
  assert.deepEqual(sinceOidsOfRequest(new URL("http://x/?commit=head"), null), []);
});

void test("ensureSinceForRequest resolves, then resolveScopeOids and rangeView read T", async (t) => {
  const root = tmpDir(t, "purr-since-scope-route-");
  const s4 = buildSinceScenarios(root)[3]!;
  const session = sessionFor(root, s4, [s4.reviewed]);
  const url = new URL(`http://x/api/pr/o/r/1/range?since=${s4.reviewed.slice(0, 10)}`);
  await ensureSinceForRequest(session, url, null);
  const oids = resolveScopeOids(session, `since:${s4.reviewed}`);
  assert.deepEqual(patchLines(root, oids.base, oids.head), ["+s4 edited during rebase"]);
  const view = rangeView(
    session,
    requireSince(
      session.pr.commits,
      session.head,
      s4.reviewed,
      session.base,
      sinceLookupFor(session),
    ),
    await ensureSinceResolution(session, s4.reviewed),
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
  await ensureSinceForRequest(session, new URL(`http://x/?commit=since:${firstCommit}`), null);
  const oids = resolveScopeOids(session, `since:${firstCommit}`);
  const lines = patchLines(root, oids.base, oids.head);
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
  await ensureSinceForRequest(session, new URL(`http://x/?commit=since:${s1.reviewed}`), null);
  const oids = resolveScopeOids(session, `since:${s1.reviewed}`);
  assert.equal(oids.base, s1.reviewed, "the baseline is the commit itself");
});

void test("an invalid since oid in a request is left for the handler's own 400", async (t) => {
  const root = tmpDir(t, "purr-since-scope-invalid-");
  const s1 = buildSinceScenarios(root)[0]!;
  const session = sessionFor(root, s1, []);
  await ensureSinceForRequest(session, new URL(`http://x/?since=${"9".repeat(40)}`), null);
  assert.throws(
    () =>
      requireSince(
        session.pr.commits,
        session.head,
        "9".repeat(40),
        session.base,
        sinceLookupFor(session),
      ),
    /since must name/,
  );
});

void test("rangeView refuses a since range without its resolution rather than reading a cache", async (t) => {
  const root = tmpDir(t, "purr-since-scope-rangeview-");
  const s4 = buildSinceScenarios(root)[3]!;
  const session = sessionFor(root, s4, [s4.reviewed]);
  const resolved = await ensureSinceResolution(session, s4.reviewed);
  const range = { from: resolved.from, to: s4.head, exclusiveFrom: true, reviewed: s4.reviewed };
  assert.throws(() => rangeView(session, range), SinceNotResolvedError);
  const view = rangeView(session, range, resolved);
  assert.equal(view.baseline, "replayed");
  assert.deepEqual(view.sinceRevs?.toSorted(), [s4.reviewed, resolved.from].toSorted());
});

void test("a read of a pruned baseline is never cached as an absent file", async (t) => {
  const root = tmpDir(t, "purr-since-scope-pruned-read-");
  const s4 = buildSinceScenarios(root)[3]!;
  const session = sessionFor(root, s4, [s4.reviewed]);
  const resolved = await ensureSinceResolution(session, s4.reviewed);
  const tree = resolved.from;
  rmSync(join(root, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
  const read = () => blobLinesFor(session, { rev: tree, path: "d.txt", from: 1, to: 3 }).lines;
  const map = () =>
    lineMapFor(session, { fromRev: tree, fromPath: "d.txt", toRev: s4.head, toPath: "d.txt" })
      .status;
  assert.deepEqual(read(), [], "the object is gone");
  assert.equal(map(), "absent");
  await ensureSinceResolution(session, s4.reviewed); // regenerates T (design §9)
  assert.deepEqual(read(), ["line 1", "line 2", "line 3"]);
  assert.notEqual(map(), "absent");
});
