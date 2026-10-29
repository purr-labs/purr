// Async caches across a history change (design 2026-10-03, Part 1, "State
// that spans an await"): a read that began on a shallow clone and lands after
// the history completed must not publish its shallow answer over the fresh
// one, in either completion order.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { join } from "node:path";

import { installGitBarrier } from "./helpers/gitBarrier.ts";
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { sessionFor } from "./helpers/sinceScenarios.ts";
import { tmpDir } from "./helpers/tmp.ts";
import * as git from "../src/git.ts";
import { advanceHistoryGeneration } from "../src/historyGeneration.ts";
import { parentEntryOf, parentMapOf } from "../src/parentMap.ts";

const PARENTS_READ = '*"rev-list --no-walk=unsorted --parents --stdin"*';

/** A depth-1 clone whose PR head is a shallow root: its parents need full history. */
const fixture = async (t: TestContext) => {
  const origin = tmpDir(t, "purr-interleave-origin-");
  const { p2 } = buildShapes(origin);
  const clone = join(tmpDir(t, "purr-interleave-"), "c");
  execFileSync("git", ["clone", "-q", "--no-local", "--depth=1", "--branch", "p2", origin, clone]);
  assert.equal(await git.isShallowRepository(clone), true, "the fixture must be shallow");
  const cut = p2.change3;
  const session = sessionFor(clone, { base: p2.base, head: cut }, [cut]);
  session.pr = { ...session.pr, commits: [{ oid: cut }] };
  assert.deepEqual(
    await parentEntryOf({ dir: clone, pr: session.pr, owner: session.owner }, cut),
    { parents: [], shallow: true },
    "the PR head must sit at the shallow boundary",
  );
  const complete = (): void => {
    execFileSync("git", ["-C", clone, "fetch", "-q", "--unshallow", "origin"]);
  };
  return { session, cut, complete };
};

void test("a parent-map read that began shallow and lands after the history completed is not published", async (t) => {
  const { session, cut, complete } = await fixture(t);
  const barrier = installGitBarrier(t, PARENTS_READ);
  const stale = parentEntryOf(session, cut);
  await barrier.captured();
  complete();
  advanceHistoryGeneration(session);
  barrier.release();
  await stale;

  const fresh = await parentEntryOf(session, cut);
  assert.equal(fresh.shallow, false, "the shallow answer was published over the fresh one");
  assert.ok(fresh.parents.length > 0);
});

void test("a fresh parent-map read that lands first is not replaced by the stale one landing after it", async (t) => {
  const { session, cut, complete } = await fixture(t);
  const barrier = installGitBarrier(t, PARENTS_READ);
  const stale = parentMapOf(session);
  await barrier.captured();
  complete();
  advanceHistoryGeneration(session);
  const fresh = await parentEntryOf(session, cut);
  assert.equal(fresh.shallow, false);
  assert.ok(fresh.parents.length > 0);
  barrier.release();
  await stale;

  // The parents themselves, not just the flag: a stale publication would put
  // the shallow answer's empty list back.
  assert.deepEqual((await parentEntryOf(session, cut)).parents, fresh.parents);
  assert.deepEqual((await parentMapOf(session)).get(cut)?.parents, fresh.parents);
});
