// Commit-range views (GitHub's "Files changed for a span of commits"):
// range resolution/normalization, the combined file list and diff for
// `from^..to`, blob (and so reviewed-state) resolution at the range's end
// commit, the range's combined churn, and the server routes' param
// validation.

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { execFileSync } from "node:child_process";

import { parseRangeScope, resolveRange } from "../src/range.ts";
import { diffFor, rangeView } from "../src/review.ts";
import { applyReviewWrite } from "../src/reviewWrites.ts";
import type { Session } from "../src/review.ts";
import { requireRange } from "../src/server.ts";
import { resolvedScope, ensureScope } from "../src/scopeResolver.ts";
import { blobAt } from "../src/git.ts";
import { withLedger } from "./helpers/ledger.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";

const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
};

/** Isolates every test's `persist()` call from the real state dir. */
const isolateState = (t: TestContext): void => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-range-state-") });
};

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

/**
 * A PR of three commits past base: c1 touches only a.ts, c2 touches b.ts and
 * adds c.ts, c3 rewrites b.ts again. So the c1..c2 range's file list differs
 * from any single commit's, b.ts's blob at c2 differs from head (c3 moved
 * it), and c2..c3's combined b.ts churn collapses the intermediate rewrite.
 */
const buildFixture = (t: TestContext) => {
  const root = tmpDir(t, "purr-range-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  const oid = () => shell(root, "git rev-parse HEAD").trim();

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "b.ts"), "export const b = 1;\n");
  commit("base");
  const base = oid();

  writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
  commit("c1");
  const c1 = oid();

  writeFileSync(join(root, "b.ts"), "export const b = 2;\n");
  writeFileSync(join(root, "c.ts"), "export const c = 1;\n");
  commit("c2");
  const c2 = oid();

  writeFileSync(join(root, "b.ts"), "export const b = 3;\n");
  commit("c3");
  const c3 = oid();

  return { root, base, c1, c2, c3 };
};

const fakeSession = (
  root: string,
  base: string,
  head: string,
  commits: { oid: string }[],
  scope = createDisposerScope(),
): Session => {
  const account = fakeAccount();
  return {
    repo: "o/r",
    // Only `.commits` (range resolution) and `.id` are read off the PR here.
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "PR_kwDO_fake", number: 1, commits } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    head,
    base,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }, { repo: "o/r", number: 1 }),
    dir: root,
    owner: { scope, account },
    account,
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };
};

void test("parseRangeScope accepts from..to of full oids and nothing else", () => {
  const from = "a".repeat(40);
  const to = "b".repeat(40);
  assert.deepEqual(parseRangeScope(`${from}..${to}`), { from, to });
  assert.equal(parseRangeScope(from), null);
  assert.equal(parseRangeScope("head"), null);
  assert.equal(parseRangeScope(`${from}..zz`), null);
  assert.equal(parseRangeScope(`${from}..${to}..${to}`), null);
});

void test("resolveRange normalizes a reversed pair and rejects unknown oids", () => {
  const [a, b, c] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
  const commits = [{ oid: a }, { oid: b }, { oid: c }];
  assert.deepEqual(resolveRange(commits, a, c), { from: a, to: c });
  assert.deepEqual(resolveRange(commits, c, a), { from: a, to: c });
  assert.deepEqual(resolveRange(commits, b, b), { from: b, to: b });
  assert.equal(resolveRange(commits, a, "d".repeat(40)), null);
  assert.equal(resolveRange(commits, "d".repeat(40), c), null);
});

void test("rangeView of the middle span lists exactly that span's files", async (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  // c1..c2 = everything those two commits introduced: a.ts, b.ts, c.ts.
  await ensureScope(session, { kind: "range", from: c1, to: c2 });
  const view = await rangeView(session, await resolvedScope(session, `${c1}..${c2}`), "shown");
  assert.deepEqual(
    view.files.map((file) => [file.path, file.status]),
    [
      ["a.ts", "modified"],
      ["b.ts", "modified"],
      ["c.ts", "added"],
    ],
  );
  // c2..c3 must NOT include a.ts — only c1 touched it.
  await ensureScope(session, { kind: "range", from: c2, to: c3 });
  const tail = await rangeView(session, await resolvedScope(session, `${c2}..${c3}`), "shown");
  assert.deepEqual(
    tail.files.map((file) => file.path),
    ["b.ts", "c.ts"],
  );
});

void test("rangeView resolves blobs at the range's END commit, like a single-commit scope", async (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  await ensureScope(session, { kind: "range", from: c1, to: c2 });
  const view = await rangeView(session, await resolvedScope(session, `${c1}..${c2}`), "shown");
  const b = view.files.find((file) => file.path === "b.ts");
  assert.equal(b?.blob, await blobAt(c2, "b.ts", root));
  // c3 rewrote b.ts, so the range's blob is NOT the head blob.
  assert.notEqual(b?.blob, await blobAt(c3, "b.ts", root));
});

void test("reviewed state in a range view is the projected coverage of its combined diff", async (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  // Checking b.ts at commit c2 covers exactly the lines the c1..c2 range shows.
  await applyReviewWrite(session, {
    scope: c2,
    expectedHead: c2,
    changes: [],
    files: [{ path: "b.ts", reviewed: true }],
    mode: "shown",
  });
  await ensureScope(session, { kind: "range", from: c1, to: c2 });
  const view = await rangeView(session, await resolvedScope(session, `${c1}..${c2}`), "shown");
  assert.equal(view.files.find((file) => file.path === "b.ts")?.reviewed, true);
  // The c2..c3 range ends at c3, which rewrote b.ts's line again — unreviewed.
  await ensureScope(session, { kind: "range", from: c2, to: c3 });
  const tail = await rangeView(session, await resolvedScope(session, `${c2}..${c3}`), "shown");
  assert.equal(tail.files.find((file) => file.path === "b.ts")?.reviewed, false);
});

void test("range churn is the span's combined diff, collapsing intermediate rewrites", async (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  await ensureScope(session, { kind: "range", from: c2, to: c3 });
  const view = await rangeView(session, await resolvedScope(session, `${c2}..${c3}`), "shown");
  const b = view.files.find((file) => file.path === "b.ts");
  // b.ts was rewritten twice within the span, but the combined c1..c3 diff
  // is a single one-line change — not the two commits' churn summed.
  assert.deepEqual([b?.additions, b?.deletions], [1, 1]);
  // Overall: b.ts (1/1) + c.ts added (1/0), all hand-written.
  assert.deepEqual(view.churn.handwritten, { additions: 2, deletions: 1 });
  assert.equal(view.churn.generated.totalFiles, 0);
  // Both files are .ts — the range payload carries a suffix breakdown too,
  // same as the head diff's and each commit's own.
  assert.deepEqual(view.churn.suffixes, [{ ext: ".ts", files: 2, additions: 2, deletions: 1 }]);
});

void test("diffFor with a range produces the combined from^..to diff", async (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  await ensureScope(session, { kind: "range", from: c1, to: c2 });
  const combined = await diffFor(session, { scope: await resolvedScope(session, `${c1}..${c2}`) });
  assert.deepEqual(
    combined.files.map((file) => file.displayPath),
    ["a.ts", "b.ts", "c.ts"],
  );
  // Path-scoped, the range diff shows b.ts going 1 → 2 in one hunk.
  await ensureScope(session, { kind: "range", from: c1, to: c2 });
  const one = await diffFor(session, {
    scope: await resolvedScope(session, `${c1}..${c2}`),
    path: "b.ts",
  });
  const lines = one.files[0]?.hunks[0]?.lines.map((line) => `${line.type}:${line.text}`);
  assert.deepEqual(lines, ["del:export const b = 1;", "add:export const b = 2;"]);
});

/* ------------------------------------------------- server param validation */

const [A, B, C] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
const COMMITS = [{ oid: A }, { oid: B }, { oid: C }];

void test("requireRange normalizes a from-after-to pair to PR order", () => {
  assert.deepEqual(requireRange(COMMITS, C, A), { from: A, to: C });
});

void test("requireRange rejects missing params and unknown commits with a 400", () => {
  assert.throws(() => requireRange(COMMITS, null, C), /from must be a string/);
  assert.throws(() => requireRange(COMMITS, A, null), /to must be a string/);
  assert.throws(() => requireRange(COMMITS, A, "d".repeat(40)), /must name commits/);
  assert.throws(() => requireRange(COMMITS, "not-an-oid", C), /must name commits/);
});
