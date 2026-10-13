// Rebase carry-over (docs/superpowers/specs/2026-09-28-rebase-carry-over-design.md):
// pairing old commits with their rewrites, re-anchoring view contexts,
// following paths, projecting lines, the synchronous write, and when a
// carry-over runs at all.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { Mark } from "@purr/api-types";
import { needsCarryOver, placeFile, planCarryOver, type CarryOverEnv } from "../src/carryOver.ts";

import type { DiffFileInput } from "../src/marks.ts";
import { commitShapes, type Session } from "../src/review.ts";

import { applyCarryOver, applyReviewWrite } from "../src/reviewWrites.ts";
import { resetForTests as resetUndo } from "../src/reviewUndo.ts";
import { type ReviewState } from "../src/state.ts";
import { changedSinceReview } from "../src/changedSinceReview.ts";
import { scopeCoverage } from "../src/coverage.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { blobAt, initRepo, sessionFor } from "./helpers/prServer.ts";
import { commitTree, type Commit } from "./helpers/reviewScenario.ts";
import { tmpDir } from "./helpers/tmp.ts";

for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[k];

const run = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

const ONLINE: CarryOverEnv = { online: true, shallow: false };
const SIX = "1\n2\n3\n4\n5\n6\n";
const tenLines = (overrides: Record<number, string> = {}): string =>
  Array.from({ length: 10 }, (_, i) => overrides[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

/** A scratch repo, with state saved under a throwaway directory and a fresh Undo stack. */
const setup = (t: TestContext, prefix: string): string => {
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, `${prefix}state-`);
  resetUndo();
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
    resetUndo();
  });
  return initRepo(t, prefix);
};

const fresh = (): ReviewState => ({ collapsed: [], notes: [], marks: [], acks: [] });

const mark = async (
  session: Session,
  scope: string,
  path: string,
  side: "LEFT" | "RIGHT",
  start: number,
  end: number,
  on = true,
): Promise<void> => {
  await applyReviewWrite(session, {
    scope,
    changes: [{ path, side, start, end, on }],
    mode: "shown",
  });
};

const check = async (session: Session, scope: string, path: string): Promise<void> => {
  await applyReviewWrite(session, {
    scope,
    changes: [],
    files: [{ path, reviewed: true }],
    mode: "shown",
  });
};

/** Resets the working tree to `onto` and commits `commits` on it; returns their oids. */
const rebuild = (
  root: string,
  onto: string,
  commits: Commit[],
  messages: string[] = [],
): string[] => {
  run(root, "reset", "-q", "--hard", onto);
  return commits.map((files, i) => commitTree(root, files, messages[i] ?? `c${i + 1}`));
};

const carry = async (session: Session, env: CarryOverEnv = ONLINE) => {
  const plan = await planCarryOver(session, env);
  assert.ok(plan, "a carry-over was planned");
  return { plan, result: await applyCarryOver(session, plan) };
};

const markOn = (session: Session, path: string): Mark => {
  const found = session.state.marks.filter((m) => m.path === path);
  assert.equal(found.length, 1, `one mark on ${path}`);
  return found[0]!;
};

const mockFile = (partial: Partial<DiffFileInput> & { path: string }): DiffFileInput => ({
  oldPath: null,
  oldBlob: null,
  newBlob: null,
  binary: false,
  hunks: [],
  displayPath: partial.path,
  additions: 0,
  deletions: 0,
  status: "modified",
  ...partial,
});

void test("§6 test 12: binary ack is not carried when old blob changed", async (t) => {
  const root = setup(t, "purr-carry-t12-");
  const base = commitTree(root, { "bin.dat": "U\0", "other.txt": "o\n" }, "base");
  const c1 = commitTree(root, { "bin.dat": "V\0" }, "c1");
  const state = fresh();
  const old = sessionFor(root, [base, c1], state);
  await check(old, c1, "bin.dat");
  assert.equal(state.acks.length, 1);

  const [base2 = "", c1b = ""] = rebuild(
    root,
    base,
    [{ "bin.dat": "W\0" }, { "bin.dat": "V\0" }],
    ["base2", "c1"],
  );
  const next = sessionFor(root, [base2, c1b], state);
  const { result } = await carry(next);

  assert.equal(result.entry?.lostChecks, 1);
  assert.equal(result.entry?.keptChecks, undefined);
  assert.equal(next.state.acks.length, 0);
});

void test("rename fan-out with both file orders lands on the new file", () => {
  const fileB = mockFile({
    path: "b.ts",
    oldPath: "a.ts",
    status: "renamed",
    additions: 1,
    deletions: 1,
  });
  const fileA = mockFile({
    path: "a.ts",
    status: "added",
    additions: 2,
    deletions: 0,
  });

  // Both file orders: [B, A] and [A, B]
  assert.equal(placeFile([fileB, fileA], "a.ts"), fileA, "order [renamed, added]");
  assert.equal(placeFile([fileA, fileB], "a.ts"), fileA, "order [added, renamed]");
  // When no file is at path, it lands on the renamed alias
  assert.equal(placeFile([fileB], "a.ts"), fileB, "lands on rename alias when no exact path");
});

void test("§6 test 22: carried piece takes destination anchors, untouched record keeps its own", async (t) => {
  const root = setup(t, "purr-carry-t22-");
  const base = commitTree(root, { "a.ts": SIX, "keep.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n` }, "c1");
  const state = fresh();
  // Stranded record on a.ts
  await mark(sessionFor(root, [base, c1], state), c1, "a.ts", "RIGHT", 7, 7);

  // Untouched record on keep.ts, marked at base
  const untouchedMark: Mark = {
    id: "untouched-1",
    path: "keep.ts",
    oldBlob: blobAt(root, base, "keep.ts"),
    newBlob: blobAt(root, base, "keep.ts"),
    oldRange: [1, 2],
    newRange: [1, 2],
    markedAt: base,
    identityAt: base,
    context: "all",
  };
  state.marks.push(untouchedMark);

  // Rebase c1 to c1b
  const [c1b = ""] = rebuild(root, base, [{ "a.ts": `${SIX}7\n` }], ["c1b"]);
  const next = sessionFor(root, [base, c1b], state);
  await carry(next);

  // 1. Carried piece took destination's anchors
  const carried = markOn(next, "a.ts");
  assert.equal(carried.markedAt, c1b);
  assert.equal(carried.identityAt, c1b);

  // 2. Untouched record kept its own
  const untouched = next.state.marks.find((m) => m.id === "untouched-1");
  assert.ok(untouched);
  assert.equal(untouched.markedAt, base);
  assert.equal(untouched.identityAt, base);
});

void test("observations alone never trigger carry-over", async (t) => {
  const root = setup(t, "purr-carry-obs-only-");
  const base = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n` }, "c1");
  const state: ReviewState = {
    ...fresh(),
    names: [
      {
        id: "obs-1",
        seen: "a.ts",
        path: "a.ts",
        markedAt: "e".repeat(40),
        identityAt: "e".repeat(40),
      },
    ],
  };
  const session = sessionFor(root, [base, c1], state);
  assert.equal(await needsCarryOver(session, ONLINE), null);
  assert.equal(await planCarryOver(session, ONLINE), null);
});

void test("renamed-since §6 test 6: squash through carry-over", async (t) => {
  const root = setup(t, "purr-rename-c6-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "line 1\nline 2\n" }, "add a");
  const state = fresh();
  const s1 = sessionFor(root, [base, c1], state);
  await check(s1, "head", "a.ts");
  assert.equal(state.names?.length, 1);
  assert.equal(state.names?.[0]?.seen, "a.ts");

  // Rename a to b in c2
  commitTree(root, { "a.ts": null, "b.ts": "line 1\nline 2\n" }, "rename to b");
  // Squash add+rename: c_squash adds b.ts directly
  const [c_squash = ""] = rebuild(
    root,
    base,
    [{ "b.ts": "line 1\nline 2\n" }],
    ["add b (squashed)"],
  );
  const next = sessionFor(root, [base, c_squash], state);

  // Before carry-over: marks name a.ts
  assert.equal(state.marks[0]?.path, "a.ts");

  await carry(next);

  // After carry-over: marks name b.ts
  assert.equal(state.marks.length, 1);
  assert.equal(state.marks[0]?.path, "b.ts");

  // Observation keeps seen = a.ts, path = b.ts, markedAt = c_squash
  assert.equal(state.names?.length, 1);
  assert.equal(state.names?.[0]?.seen, "a.ts");
  assert.equal(state.names?.[0]?.path, "b.ts");
  assert.equal(state.names?.[0]?.markedAt, c_squash);

  // The rename item stands
  const signal = await changedSinceReview(next);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]?.headPath, "b.ts");
  assert.equal(signal.entries[0]?.renamedFrom, "a.ts");
  assert.equal(signal.outstanding.get("b.ts"), 1);
  assert.equal((await scopeCoverage(next, "head", "shown")).get("b.ts")?.reviewed, false);
});

void test("renamed-since §6 test 7: rebase after Mark reviewed", async (t) => {
  const root = setup(t, "purr-rename-c7-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "line 1\nline 2\n" }, "add a");
  const state = fresh();
  const s1 = sessionFor(root, [base, c1], state);
  await check(s1, "head", "a.ts");

  // Rename a to b in c2
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "line 1\nline 2\n" }, "rename to b");
  const s2 = sessionFor(root, [base, c1, c2], state);

  // Mark reviewed on b.ts
  await applyReviewWrite(s2, {
    scope: "head",
    expectedBase: base,
    expectedHead: c2,
    changes: [],
    names: [{ path: "b.ts" }],
    mode: "shown",
  });
  // Item cleared
  assert.equal((await changedSinceReview(s2)).entries.length, 0);

  // Rebase onto base2
  const [base2 = "", c1b = "", c2b = ""] = rebuild(
    root,
    base,
    [
      { "other.txt": "other\n" },
      { "a.ts": "line 1\nline 2\n" },
      { "a.ts": null, "b.ts": "line 1\nline 2\n" },
    ],
    ["base2", "c1", "c2"],
  );
  const next = sessionFor(root, [base2, c1b, c2b], state);
  await carry(next);

  // Observation with seen: b.ts is carried to c2b
  const bObs = state.names?.find((n) => n.seen === "b.ts");
  assert.ok(bObs);
  assert.equal(bObs.path, "b.ts");
  assert.equal(bObs.markedAt, c2b);

  // The item stays cleared
  assert.equal((await changedSinceReview(next)).entries.length, 0);
  assert.equal((await scopeCoverage(next, "head", "shown")).get("b.ts")?.reviewed, true);
});

void test("renamed-since §6 test 16: carry-over failure leaves observations unchanged, retry places them", async (t) => {
  const root = setup(t, "purr-rename-c16-");
  const ten = tenLines();
  const base = commitTree(root, { "a.ts": ten }, "base");
  const c1 = commitTree(root, { "a.ts": tenLines({ 1: "edit 1" }) }, "edit a");
  const state = fresh();
  await check(sessionFor(root, [base, c1], state), c1, "a.ts");

  // Rebase onto base: c1b and c2b (where c2b renames a to b)
  const [c1b = "", c2b = ""] = rebuild(
    root,
    base,
    [{ "a.ts": tenLines({ 1: "edit 1" }) }, { "a.ts": null, "b.ts": tenLines({ 1: "edit 1" }) }],
    ["c1b", "c2b"],
  );
  const next = sessionFor(root, [base, c1b, c2b], state);
  await commitShapes(next);

  const obsBefore = structuredClone(state.names);

  // Flaky git fails diff --name-status
  const gits = flakyGit(t, "diff", "--name-status");
  gits.fail();

  const plan = await planCarryOver(next, ONLINE);
  assert.ok(plan);
  assert.equal(plan.incomplete, true);
  await applyCarryOver(next, plan);

  // Observations left unchanged
  assert.deepEqual(state.names, obsBefore);
  // Retained coverage keeps its rename item (in path mode through rename alias)
  const signal = await changedSinceReview(next);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]?.headPath, "b.ts");
  assert.equal(signal.entries[0]?.renamedFrom, "a.ts");

  // Heal git and retry carry-over
  gits.heal();
  await carry(next);

  // Placed! Coupled to the mark in c1b's commit view
  assert.equal(state.names?.[0]?.seen, "a.ts");
  assert.equal(state.names?.[0]?.path, "a.ts");
  assert.equal(state.names?.[0]?.markedAt, c1b);

  const signalAfter = await changedSinceReview(next);
  assert.equal(signalAfter.entries.length, 1);
  assert.equal(signalAfter.entries[0]?.headPath, "b.ts");
  assert.equal(signalAfter.entries[0]?.renamedFrom, "a.ts");
});

void test("renamed-since §6 test 17: unchanged file absent from destination diff keeps observation through carry-over", async (t) => {
  const root = setup(t, "purr-rename-c17-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(
    root,
    { "unchanged.ts": "constant\n", "work.ts": SIX },
    "c1: add unchanged and work",
  );
  const state = fresh();
  const s1 = sessionFor(root, [base, c1], state);
  await check(s1, "head", "unchanged.ts");
  await mark(s1, c1, "work.ts", "RIGHT", 7, 7);

  const obsUnchanged = state.names?.find((n) => n.path === "unchanged.ts");
  assert.ok(obsUnchanged);
  assert.equal(obsUnchanged.markedAt, c1);

  // Rebase onto base2 which already contains unchanged.ts
  run(root, "reset", "-q", "--hard", base);
  const base2 = commitTree(
    root,
    { "unchanged.ts": "constant\n" },
    "base2: unchanged merged into base",
  );
  // PR now only touches work.ts
  const c1b = commitTree(root, { "work.ts": `${SIX}7\n` }, "c1b");
  const next = sessionFor(root, [base2, c1b], state);
  await carry(next);

  const obsAfter = state.names?.find((n) => n.id === obsUnchanged.id);
  assert.ok(obsAfter);
  assert.equal(obsAfter.path, "unchanged.ts");
  assert.equal(obsAfter.seen, "unchanged.ts");
  assert.equal(obsAfter.markedAt, c1b);
  assert.equal(obsAfter.identityAt, c1b);
});

void test("renamed-since §6 test 22: head absence keeps evidence, second force-push raises rename item", async (t) => {
  const root = setup(t, "purr-rename-c22-");
  const base = commitTree(root, { "a.ts": tenLines() }, "base");
  const P = commitTree(root, { "a.ts": tenLines({ 1: "edit 1" }) }, "P: edit a");
  const D = commitTree(root, { "a.ts": null }, "D: delete a");
  const state = fresh();
  const s1 = sessionFor(root, [base, P, D], state);
  await mark(s1, P, "a.ts", "RIGHT", 1, 1);
  const obsP = state.names?.[0];
  assert.ok(obsP);
  assert.equal(obsP.seen, "a.ts");
  assert.equal(obsP.markedAt, P);

  // Reword rebases both: P' and D'
  const [Pprime = "", Dprime = ""] = rebuild(
    root,
    base,
    [{ "a.ts": tenLines({ 1: "edit 1" }) }, { "a.ts": null }],
    ["P reworded", "D"],
  );
  const s2 = sessionFor(root, [base, Pprime, Dprime], state);
  await carry(s2);

  // The observation follows its mark into Pprime's commit view
  assert.equal(state.names?.length, 1);
  assert.equal(state.names?.[0]?.id, obsP.id);
  assert.equal(state.names?.[0]?.markedAt, Pprime);
  assert.equal(state.names?.[0]?.path, "a.ts");

  // Second force-push replaces history with reviewed edit P'' plus a->b (commit R)
  const [Ppp = "", R = ""] = rebuild(
    root,
    base,
    [{ "a.ts": tenLines({ 1: "edit 1" }) }, { "a.ts": null, "b.ts": tenLines({ 1: "edit 1" }) }],
    ["Ppp", "rename a->b"],
  );
  const s3 = sessionFor(root, [base, Ppp, R], state);
  await carry(s3);

  // After second carry-over, observation follows its mark into Ppp, seen stays a.ts
  assert.equal(state.names?.length, 1);
  assert.equal(state.names?.[0]?.path, "a.ts");
  assert.equal(state.names?.[0]?.markedAt, Ppp);
  assert.equal(state.names?.[0]?.seen, "a.ts");

  // The rename item stands!
  const signal = await changedSinceReview(s3);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]?.headPath, "b.ts");
  assert.equal(signal.entries[0]?.renamedFrom, "a.ts");
});

void test("renamed-since §6 test 23: coupled carry-over when own lookup fails", async (t) => {
  const root = setup(t, "purr-rename-c23-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "line 1\nline 2\n", "c.ts": "c\n" }, "add a");
  const state = fresh();
  const s1 = sessionFor(root, [base, c1], state);
  await check(s1, "head", "a.ts");
  const obs = state.names?.[0];
  assert.ok(obs);
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    names: [{ path: "c.ts" }],
    mode: "shown",
  });

  // Rename a to b in c2
  commitTree(root, { "a.ts": null, "b.ts": "line 1\nline 2\n" }, "rename to b");
  // Squash add+rename
  const [c_squash = ""] = rebuild(
    root,
    base,
    [{ "b.ts": "line 1\nline 2\n", "c.ts": "c\n" }],
    ["add b (squashed)"],
  );
  const next = sessionFor(root, [base, c_squash], state);

  // Make own path lookup fail via flakyGit failing cat-file --batch-check=%(objectname) %(objecttype)
  // which, in this carry-over, only own placement reaches
  const gits = flakyGit(t, "cat-file", "--batch-check=%(objectname) %(objecttype)");
  gits.fail();

  const { plan } = await carry(next);
  assert.ok(gits.failures() > 0, "the cat-file lookup must actually have been failed");
  assert.equal(plan.incomplete, true);
  const cBefore = state.names?.find((n) => n.path === "c.ts");
  assert.ok(cBefore);
  assert.equal(cBefore.markedAt, c1);

  // The marks are placed at b
  assert.equal(state.marks[0]?.path, "b.ts");

  // The observation moves with them (path = b, seen = a) despite own lookup failing!
  assert.equal(state.names?.[0]?.path, "b.ts");
  assert.equal(state.names?.[0]?.seen, "a.ts");
  assert.equal(state.names?.[0]?.markedAt, c_squash);

  // And b shows the rename item
  const signal = await changedSinceReview(next);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]?.headPath, "b.ts");
  assert.equal(signal.entries[0]?.renamedFrom, "a.ts");

  gits.heal();
  const nextAfterHeal = sessionFor(root, [base, c_squash], state);
  // docs/superpowers/specs/2026-10-01-renamed-since-review-design.md §2: a stranded observation alone does not trigger carry-over.
  assert.equal(await needsCarryOver(nextAfterHeal, ONLINE), null);
});

void test("an observation follows its mark into a commit view", async (t) => {
  const root = setup(t, "purr-carry-obs-commit-view-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "line 1\nline 2\n" }, "c1: add a");
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "line 1\nline 2\n" }, "c2: rename a to b");
  const state = fresh();
  const s1 = sessionFor(root, [base, c1, c2], state);
  await check(s1, c1, "a.ts");
  const obs = state.names?.[0];
  assert.ok(obs);
  const m = state.marks[0];
  assert.ok(m);
  assert.equal(m.nameId, obs.id);

  // Rebase / rewrite so the commits are stranded
  const [c1b = "", c2b = ""] = rebuild(
    root,
    base,
    [{ "a.ts": "line 1\nline 2\n" }, { "a.ts": null, "b.ts": "line 1\nline 2\n" }],
    ["c1b: add a", "c2b: rename a to b"],
  );
  const next = sessionFor(root, [base, c1b, c2b], state);

  const { plan } = await carry(next);
  const namePlan = plan.names.find((n) => n.id === obs.id);
  assert.ok(namePlan);
  assert.equal(namePlan.sourceId, m.id);
  assert.notEqual(namePlan.destination, "keep");
  if (namePlan.destination !== "keep") {
    assert.equal(namePlan.destination.markedAt, c1b);
    assert.equal(namePlan.destination.path, "a.ts");
    assert.equal(namePlan.destination.identityAt, c1b);
  }

  const obsAfter = state.names?.find((n) => n.id === obs.id);
  assert.ok(obsAfter);
  assert.equal(obsAfter.path, "a.ts");
  assert.equal(obsAfter.markedAt, c1b);
  assert.equal(obsAfter.identityAt, c1b);
  assert.equal(obsAfter.seen, "a.ts");
});

void test("a commit-view review keeps its rename item when the observation's own lookup would fail", async (t) => {
  const root = setup(t, "purr-carry-obs-commit-flaky-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "line 1\nline 2\n" }, "c1: add a");
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "line 1\nline 2\n" }, "c2: rename a to b");
  const state = fresh();
  const s1 = sessionFor(root, [base, c1, c2], state);
  await check(s1, c1, "a.ts");
  const obs = state.names?.[0];
  assert.ok(obs);
  const m = state.marks[0];
  assert.ok(m);
  assert.equal(m.nameId, obs.id);

  // Rebase / rewrite so the commits are stranded
  const [c1b = "", c2b = ""] = rebuild(
    root,
    base,
    [{ "a.ts": "line 1\nline 2\n" }, { "a.ts": null, "b.ts": "line 1\nline 2\n" }],
    ["c1b: add a", "c2b: rename a to b"],
  );
  const next = sessionFor(root, [base, c1b, c2b], state);

  const gits = flakyGit(t, "cat-file", "--batch-check=%(objectname) %(objecttype)");
  gits.fail();

  const plan = await planCarryOver(next, ONLINE);
  assert.ok(plan);
  // With coupling the own lookup shouldn't even be needed for this observation
  assert.equal(gits.failures(), 0, "own lookup was not reached due to coupling");
  const namePlan = plan.names.find((n) => n.id === obs.id);
  assert.ok(namePlan);
  assert.equal(namePlan.sourceId, m.id, "observation was coupled instead");
  assert.notEqual(namePlan.destination, "keep");
  if (namePlan.destination !== "keep") {
    assert.equal(namePlan.destination.markedAt, c1b);
    assert.equal(namePlan.destination.path, "a.ts");
  }

  await applyCarryOver(next, plan);
  assert.ok(gits.failures() > 0, "cat-file was failed during carry");

  // After the carry assert, in All changes, the renamed file b.ts has a rename item
  const signal = await changedSinceReview(next);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]?.headPath, "b.ts");
  assert.equal(signal.entries[0]?.renamedFrom, "a.ts");
});

void test("an observation follows its ack into a commit view, so a rename after the carry-over raises the item", async (t) => {
  const root = setup(t, "purr-carry-obs-ack-commit-view-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "line 1\nline 2\n" }, "c1: add a");
  const c2 = commitTree(root, { "a.ts": null, "b.ts": "line 1\nline 2\n" }, "c2: rename a to b");
  const D = commitTree(root, { "b.ts": null }, "D: delete b");
  const state = fresh();
  const s1 = sessionFor(root, [base, c1, c2, D], state);
  // The pure rename a -> b is acked in c2's commit view: the reviewer saw the file as b.ts
  await check(s1, c2, "b.ts");
  assert.equal(state.marks.length, 0);
  const ack = state.acks[0];
  assert.ok(ack);
  const obs = state.names?.[0];
  assert.ok(obs);
  assert.equal(obs.seen, "b.ts");
  assert.equal(ack.nameId, obs.id);

  // A reword rebases all three; the file is still gone at head, so the
  // observation's own lookup finds nothing and only coupling can place it
  const [c1p = "", c2p = "", Dp = ""] = rebuild(
    root,
    base,
    [
      { "a.ts": "line 1\nline 2\n" },
      { "a.ts": null, "b.ts": "line 1\nline 2\n" },
      { "b.ts": null },
    ],
    ["c1 reworded", "c2 reworded", "D reworded"],
  );
  const s2 = sessionFor(root, [base, c1p, c2p, Dp], state);
  const { plan } = await carry(s2);
  const namePlan = plan.names.find((n) => n.id === obs.id);
  assert.ok(namePlan);
  assert.equal(namePlan.sourceId, ack.id);
  assert.equal(state.acks[0]?.markedAt, c2p);
  assert.equal(state.names?.[0]?.markedAt, c2p);
  assert.equal(state.names?.[0]?.identityAt, c2p);
  assert.equal(state.names?.[0]?.path, "b.ts");

  // The deletion alone is replaced by a rename b -> c; the ack's commit stays,
  // so nothing is stranded and no carry-over runs
  run(root, "reset", "-q", "--hard", c2p);
  const R = commitTree(root, { "b.ts": null, "c.ts": "line 1\nline 2\n" }, "R: rename b to c");
  const s3 = sessionFor(root, [base, c1p, c2p, R], state);
  assert.equal(await planCarryOver(s3, ONLINE), null);

  // In All changes c.ts is renamed since the ack saw it as b.ts
  const signal = await changedSinceReview(s3);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]?.headPath, "c.ts");
  assert.equal(signal.entries[0]?.renamedFrom, "b.ts");
});

const runTest24 = async (t: TestContext, reverseOrder: boolean) => {
  const root = setup(t, `purr-rename-c24-${reverseOrder ? "rev-" : "fwd-"}`);
  const base = commitTree(root, { "a.ts": "original content\n" }, "base");
  const c1 = commitTree(root, { "a.ts": null, "b.ts": "original content\n" }, "c1: rename a to b");
  const c2 = commitTree(root, { "a.ts": "replacement content\n" }, "c2: replacement a");
  const H = commitTree(root, { "a.ts": null, "b.ts": null }, "H: delete both");

  const state = fresh();
  // Deletion of original a reviewed in All changes
  const sHead = sessionFor(root, [base, c1, c2, H], state);
  await check(sHead, "head", "a.ts");
  const obsOrig = state.names?.[0];
  assert.ok(obsOrig);

  // Deletion of replacement a reviewed in H's commit view
  const sH = sessionFor(root, [base, c1, c2, H], state);
  await check(sH, H, "a.ts");
  assert.equal(state.names?.length, 2);
  const obsRepl = state.names?.[1];
  assert.ok(obsRepl);

  assert.equal(state.marks.length, 2);
  const markOrig = state.marks.find((m) => m.nameId === obsOrig.id)!;
  const markRepl = state.marks.find((m) => m.nameId === obsRepl.id)!;
  assert.ok(markOrig);
  assert.ok(markRepl);

  if (reverseOrder) {
    state.marks = [markRepl, markOrig];
  } else {
    state.marks = [markOrig, markRepl];
  }

  // Rebase onto main where original a became c
  run(root, "reset", "-q", "--hard", base);
  const B2 = commitTree(
    root,
    { "a.ts": null, "c.ts": "original content\n" },
    "B2: rename a to c in main",
  );
  const c1prime = commitTree(root, { "c.ts": null, "b.ts": "original content\n" }, "c1'");
  const c2prime = commitTree(root, { "a.ts": "replacement content\n" }, "c2'");
  const Hprime = commitTree(root, { "a.ts": null, "b.ts": null }, "H'");

  const next = sessionFor(root, [B2, c1prime, c2prime, Hprime], state);
  await carry(next);

  const obsOrigAfter = state.names?.find((n) => n.id === obsOrig.id);
  const obsReplAfter = state.names?.find((n) => n.id === obsRepl.id);
  assert.ok(obsOrigAfter);
  assert.ok(obsReplAfter);

  assert.equal(obsOrigAfter.path, "c.ts");
  assert.equal(obsReplAfter.path, "a.ts");
};

void test("renamed-since §6 test 24: two files under one name at one revision (record order fwd)", async (t) => {
  await runTest24(t, false);
});

void test("renamed-since §6 test 24: two files under one name at one revision (record order rev)", async (t) => {
  await runTest24(t, true);
});

void test("carry-over grouping key preserves distinct records for different nameIds", async (t) => {
  const root = setup(t, "purr-carry-nameid-group-");
  const base = commitTree(root, { "a.ts": tenLines() }, "base");
  const c1 = commitTree(root, { "a.ts": tenLines({ 1: "edit 1", 5: "edit 5" }) }, "c1");
  const state = fresh();
  const s1 = sessionFor(root, [base, c1], state);

  await mark(s1, c1, "a.ts", "RIGHT", 1, 1);
  const mark1 = state.marks[0]!;
  assert.ok(mark1.nameId);

  await mark(s1, c1, "a.ts", "RIGHT", 5, 5);
  const mark2 = state.marks.find((m) => m.id !== mark1.id)!;
  assert.ok(mark2);
  mark2.nameId = "obs-distinct-2";

  assert.equal(state.marks.length, 2);
  assert.notEqual(mark1.nameId, mark2.nameId);

  const [base2 = "", c1b = ""] = rebuild(
    root,
    base,
    [{ "other.txt": "o\n" }, { "a.ts": tenLines({ 1: "edit 1", 5: "edit 5" }) }],
    ["base2", "c1"],
  );
  const next = sessionFor(root, [base2, c1b], state);
  await carry(next);

  assert.equal(next.state.marks.length, 2);
  const carriedNameIds = new Set(next.state.marks.map((m) => m.nameId));
  assert.ok(carriedNameIds.has(mark1.nameId));
  assert.ok(carriedNameIds.has("obs-distinct-2"));
});

void test("mode-since §5 test 7: a rebase re-anchors an observation and keeps seenMode, mode change folded into squash raises item", async (t) => {
  const root = setup(t, "purr-mode-c7-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "run.sh": "echo 1\necho 2\n" }, "add run.sh");
  const state = fresh();
  const s1 = sessionFor(root, [base, c1], state);
  await check(s1, "head", "run.sh");
  assert.equal(state.names?.length, 1);
  assert.equal(state.names?.[0]?.seenMode, "100644");

  // Rebase onto base2 without mode change
  const [base2 = "", c1b = ""] = rebuild(
    root,
    base,
    [{ "other.txt": "other\n" }, { "run.sh": "echo 1\necho 2\n" }],
    ["base2", "rebased run.sh"],
  );
  const s2 = sessionFor(root, [base2, c1b], state);
  await carry(s2);

  // Observation re-anchored at c1b, keeps seenMode = 100644
  assert.equal(state.names?.length, 1);
  assert.equal(state.names?.[0]?.markedAt, c1b);
  assert.equal(state.names?.[0]?.identityAt, c1b);
  assert.equal(state.names?.[0]?.seenMode, "100644");
  assert.equal((await changedSinceReview(s2)).entries.length, 0);
  assert.equal((await scopeCoverage(s2, "head", "shown")).get("run.sh")?.reviewed, true);

  // Fold mode change into a squash
  run(root, "reset", "-q", "--hard", base2);
  commitTree(root, { "run.sh": "echo 1\necho 2\n" }, "squashed run.sh");
  run(root, "update-index", "--chmod=+x", "run.sh");
  run(root, "commit", "--amend", "-C", "HEAD");
  const c_squash = run(root, "rev-parse", "HEAD");

  const s3 = sessionFor(root, [base2, c_squash], state);
  await carry(s3);

  // Observation re-anchored at c_squash, keeps seenMode = 100644
  assert.equal(state.names?.length, 1);
  assert.equal(state.names?.[0]?.markedAt, c_squash);
  assert.equal(state.names?.[0]?.identityAt, c_squash);
  assert.equal(state.names?.[0]?.seenMode, "100644");

  // Mode change folded into squash raises the seen item
  const signal = await changedSinceReview(s3);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]?.headPath, "run.sh");
  assert.equal(signal.entries[0]?.modeFrom, "100644");
  assert.equal(signal.entries[0]?.headMode, "100755");
  assert.equal(signal.entries[0]?.renamedFrom, null);
  assert.equal(signal.outstanding.get("run.sh"), 1);
  assert.equal((await scopeCoverage(s3, "head", "shown")).get("run.sh")?.reviewed, false);
});

void test("mode-since §5 test 14: fold chmod into rewrite before carry-over, observations have head anchors but older seenMode", async (t) => {
  const root = setup(t, "purr-mode-c14-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  const c1 = commitTree(root, { "run.sh": "echo 1\necho 2\n" }, "add run.sh");
  const state = fresh();
  const s1 = sessionFor(root, [base, c1], state);
  await check(s1, "head", "run.sh");
  assert.equal(state.names?.length, 1);
  assert.equal(state.names?.[0]?.seenMode, "100644");

  // Fold chmod into rewrite before carry-over
  run(root, "reset", "-q", "--hard", base);
  commitTree(root, { "run.sh": "echo 1\necho 2\n" }, "rewrite run.sh");
  run(root, "update-index", "--chmod=+x", "run.sh");
  run(root, "commit", "--amend", "-C", "HEAD");
  const headPrime = run(root, "rev-parse", "HEAD");

  const next = sessionFor(root, [base, headPrime], state);
  await carry(next);

  // Every observation has head anchors but an older seenMode
  assert.equal(state.names?.length, 1);
  const obs = state.names?.[0];
  assert.ok(obs);
  assert.equal(obs.path, "run.sh");
  assert.equal(obs.seen, "run.sh");
  assert.equal(obs.identityAt, headPrime);
  assert.equal(obs.markedAt, headPrime);
  assert.equal(obs.seenMode, "100644");

  // The item stands (no shortcut)
  const signal = await changedSinceReview(next);
  assert.equal(signal.entries.length, 1);
  assert.equal(signal.entries[0]?.headPath, "run.sh");
  assert.equal(signal.entries[0]?.modeFrom, "100644");
  assert.equal(signal.entries[0]?.headMode, "100755");
  assert.equal(signal.entries[0]?.renamedFrom, null);
  assert.equal(signal.outstanding.get("run.sh"), 1);
  assert.equal((await scopeCoverage(next, "head", "shown")).get("run.sh")?.reviewed, false);
});

void test("mode-since §5 test 16: seenMode survives coupled placement and own placement", async (t) => {
  const root = setup(t, "purr-mode-c16-");
  const base = commitTree(root, { "init.txt": "init\n" }, "base");
  // Create coupled file with 100755 and own file with 100644
  commitTree(root, { "coupled.sh": "echo coupled\n", "own.sh": "echo own\n" }, "c1: add scripts");
  run(root, "update-index", "--chmod=+x", "coupled.sh");
  run(root, "commit", "--amend", "-C", "HEAD");
  const c1 = run(root, "rev-parse", "HEAD");

  const state = fresh();
  const s1 = sessionFor(root, [base, c1], state);

  // Review coupled.sh via check (creates mark with nameId -> coupled placement)
  await check(s1, "head", "coupled.sh");
  const obsCoupled = state.names?.find((n) => n.path === "coupled.sh");
  assert.ok(obsCoupled);
  assert.equal(obsCoupled.seenMode, "100755");

  // Review own.sh via Mark reviewed (names only, no marks -> own placement)
  await applyReviewWrite(s1, {
    scope: "head",
    expectedBase: base,
    expectedHead: c1,
    changes: [],
    names: [{ path: "own.sh" }],
    mode: "shown",
  });
  const obsOwn = state.names?.find((n) => n.path === "own.sh");
  assert.ok(obsOwn);
  assert.equal(obsOwn.seenMode, "100644");

  // Rebase / squash onto base2
  const [base2 = ""] = rebuild(
    root,
    base,
    [{ "other.txt": "other\n" }, { "coupled.sh": "echo coupled\n", "own.sh": "echo own\n" }],
    ["base2", "rebased scripts"],
  );
  run(root, "update-index", "--chmod=+x", "coupled.sh");
  run(root, "commit", "--amend", "-C", "HEAD");
  const c1bHead = run(root, "rev-parse", "HEAD");

  const next = sessionFor(root, [base2, c1bHead], state);

  // Make own path lookup fail via flakyGit failing cat-file --batch-check=%(objectname)
  // (the same failure-injection approach as test 23)
  const gits = flakyGit(t, "cat-file", "--batch-check=%(objectname) %(objecttype)");
  gits.fail();

  // Planning with own lookup failing: coupled destination resolved, own destination kept
  const plan1 = await planCarryOver(next, ONLINE);
  assert.ok(plan1);
  assert.ok(gits.failures() > 0, "the cat-file lookup must actually have been failed");
  const coupledPlan1 = plan1.names.find((n) => n.id === obsCoupled.id);
  assert.ok(coupledPlan1 && coupledPlan1.destination !== "keep");
  const ownPlan1 = plan1.names.find((n) => n.id === obsOwn.id);
  assert.ok(ownPlan1 && ownPlan1.destination === "keep");

  // Heal git and carry over
  gits.heal();
  await carry(next);

  // Both coupled placement and own placement succeeded and kept seenMode:
  const coupledAfter = state.names?.find((n) => n.id === obsCoupled.id);
  assert.ok(coupledAfter);
  assert.equal(coupledAfter.markedAt, c1bHead);
  assert.equal(coupledAfter.identityAt, c1bHead);
  assert.equal(coupledAfter.seenMode, "100755");

  const ownAfter = state.names?.find((n) => n.id === obsOwn.id);
  assert.ok(ownAfter);
  assert.equal(ownAfter.markedAt, c1bHead);
  assert.equal(ownAfter.identityAt, c1bHead);
  assert.equal(ownAfter.seenMode, "100644");
});
