// The git spawn budget per scope kind (design 2026-09-28 §1): exact scopes
// cost nothing to repeat, replayed ones one batched object check per request.
// `src/git.ts` captures `promisify(execFile)` on load, so the counting shim is
// installed first and every `src/` import below is dynamic. Node only
// (`*.node.test.ts`): Bun's built-ins do not reflect the patched exports,
// so every count would pass for the wrong reason.

import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { sessionFor } from "./helpers/sinceScenarios.ts";
import { tmpDir } from "./helpers/tmp.ts";

const spawned: string[] = [];
const count = (cmd: unknown, args: unknown): void => {
  if (cmd === "git") spawned.push(Array.isArray(args) ? args.join(" ") : "");
};
type Callable = ((...args: unknown[]) => unknown) & { [promisify.custom]?: Callable };
for (const name of ["spawnSync", "execFileSync", "execFile", "spawn"] as const) {
  // oxlint-disable-next-line no-unsafe-type-assertion -- counting shim over the builtin
  const original = cp[name] as Callable;
  const shim: Callable = function (this: unknown, cmd: unknown, ...rest: unknown[]) {
    count(cmd, rest[0]);
    return original.call(this, cmd, ...rest);
  };
  // `promisify(execFile)` resolves `{ stdout, stderr }` only through the
  // builtin's custom form; a bare wrapper would resolve stdout alone.
  const custom = original[promisify.custom];
  if (custom) {
    shim[promisify.custom] = function (this: unknown, cmd: unknown, ...rest: unknown[]) {
      count(cmd, rest[0]);
      return custom.call(this, cmd, ...rest);
    };
  }
  // oxlint-disable-next-line no-unsafe-type-assertion -- counting shim over the builtin
  (cp as unknown as Record<string, unknown>)[name] = shim;
}
syncBuiltinESMExports();

const { parentEntryOf } = await import("../src/parentMap.ts");
const { commitShapes, warmMergeCommits } = await import("../src/review.ts");
const { resolvedScope } = await import("../src/scopeResolver.ts");
const { ALL_SCOPE_PARAMS, ensureScopesForRequest } = await import("../src/server.ts");

/** The git commands `fn` spawns. */
const spawnsOf = async (fn: () => unknown): Promise<string[]> => {
  const start = spawned.length;
  await fn();
  return spawned.slice(start);
};

const url = (query: string): URL => new URL(`http://purr.test/api/diff?${query}`);

const p2Session = (t: TestContext) => {
  const dir = tmpDir(t, "purr-spawn-budget-");
  const p2 = buildShapes(dir).p2;
  const commits = [p2.change1, p2.change2, p2.merge, p2.change3];
  const session = sessionFor(dir, { base: p2.base, head: p2.change3 }, [p2.change1]);
  session.pr = { ...session.pr, commits: commits.map((oid) => ({ oid })) };
  return { dir, p2, commits, session };
};

void test("the parent map is one spawn per session, plus the shallow path once per directory", async (t) => {
  const { dir, p2, session } = p2Session(t);
  const first = await spawnsOf(() => parentEntryOf(session, p2.merge));
  assert.ok(first.length <= 2, `first read: ${first.join(" | ")}`);
  assert.equal(
    (await spawnsOf(() => parentEntryOf(session, p2.change3))).length,
    0,
    "the map is held",
  );
  const again = sessionFor(dir, { base: p2.base, head: p2.change3 }, [p2.change1]);
  again.pr = session.pr;
  const later = await spawnsOf(() => parentEntryOf(again, p2.merge));
  assert.equal(later.length, 1, `a later session: ${later.join(" | ")}`);
});

void test("a second merge warm-up on a resolved session spawns nothing", async (t) => {
  const { session } = p2Session(t);
  await warmMergeCommits(session);
  assert.deepEqual(await spawnsOf(() => warmMergeCommits(session)), []);
});

void test("a one-parent commit and the head scope never spawn for their left side", async (t) => {
  const { p2, session } = p2Session(t);
  await parentEntryOf(session, p2.change3); // the per-session map read, counted above
  assert.deepEqual(
    await spawnsOf(() =>
      ensureScopesForRequest(session, url(`commit=${p2.change3}`), undefined, ALL_SCOPE_PARAMS),
    ),
    [],
  );
  assert.deepEqual(await spawnsOf(() => resolvedScope(session, p2.change3)), []);
  assert.deepEqual(await spawnsOf(() => resolvedScope(session, null)), []);
});

void test("a repeat request spawns nothing for exact scopes and one batched check otherwise", async (t) => {
  const { p2, session } = p2Session(t);
  const cases: [label: string, query: string, budget: number][] = [
    ["head", "", 0],
    ["one-parent commit", `commit=${p2.change3}`, 0],
    ["exact range", `scope=${p2.change1}..${p2.change2}`, 0],
    ["merge commit", `commit=${p2.merge}`, 1],
    ["replayed range", `scope=${p2.change1}..${p2.change3}`, 1],
    ["since", `since=${p2.change1}`, 1],
    ["range and since together", `scope=${p2.change1}..${p2.change3}&since=${p2.change1}`, 1],
  ];
  for (const [, query] of cases)
    await ensureScopesForRequest(session, url(query), undefined, ALL_SCOPE_PARAMS);
  for (const [label, query, budget] of cases) {
    const repeat = await spawnsOf(() =>
      ensureScopesForRequest(session, url(query), undefined, ALL_SCOPE_PARAMS),
    );
    assert.equal(repeat.length, budget, `${label}: ${repeat.join(" | ")}`);
    if (budget === 1) assert.match(repeat[0] ?? "", /cat-file --batch-check/);
  }
  assert.equal((await resolvedScope(session, `${p2.change1}..${p2.change2}`)).baseline, "exact");
  assert.equal((await resolvedScope(session, `${p2.change1}..${p2.change3}`)).baseline, "replayed");
});

void test("the commit list reads each commit's parents once, with its metadata", async (t) => {
  const { commits, session } = p2Session(t);
  await warmMergeCommits(session);
  const spawns = await spawnsOf(() => commitShapes(session));
  const parentReads = spawns.filter((args) => args.includes("--format=%P"));
  assert.deepEqual(parentReads, [], "commitMeta already carries the parents");
  const parentCounts: number[] = [];
  for (const oid of commits) parentCounts.push((await parentEntryOf(session, oid)).parents.length);
  assert.deepEqual(
    (await commitShapes(session)).map((shape) => shape.parents?.length),
    parentCounts,
  );
});
