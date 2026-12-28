// Rebase carry-over:
// pairing old commits with their rewrites, re-anchoring view contexts,
// following paths, projecting lines, the synchronous write, and when a
// carry-over runs at all.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { renameSync } from "node:fs";
import { join } from "node:path";
import type { Mark } from "@purr/api-types";
import {
  matchByIdentity,
  needsCarryOver,
  planCarryOver,
  rangeDiffEligible,
  strandedRevisions,
  type CarryOverEnv,
} from "../src/carryOver.ts";
import * as git from "../src/git.ts";
import { advanceHistoryGeneration } from "../src/historyGeneration.ts";
import * as marks from "../src/marks.ts";

import { commitShapes, summary, type Session } from "../src/review.ts";
import { ensureScope } from "../src/scopeResolver.ts";
import { parseScope } from "@purr/scope";
import { applyCarryOver, applyReviewWrite, undoReviewWrite } from "../src/reviewWrites.ts";
import { resetForTests as resetUndo } from "../src/reviewUndo.ts";
import { ABSENT_BLOB, type CarryOverLogEntry, type ReviewState } from "../src/state.ts";

import { flakyGit, flakyLineMap } from "./helpers/flakyGit.ts";
import { blobAt, initRepo, sessionFor } from "./helpers/prServer.ts";
import { commitTree, type Commit } from "./helpers/reviewScenario.ts";
import { tmpDir } from "./helpers/tmp.ts";

for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[k];

const run = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

const ONLINE: CarryOverEnv = { online: true, shallow: false };
const SIX = "1\n2\n3\n4\n5\n6\n";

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

/** Resolves `scope` as the write route does before its handler runs. */
const resolveScope = async (session: Session, scope: string): Promise<void> => {
  const parsed = parseScope(scope);
  if (parsed && parsed.kind !== "head") await ensureScope(session, parsed);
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

/** `commitTree` with a pinned committer date, for cases where date order misleads. */
const commitDated = (root: string, files: Commit, message: string, date: string): string => {
  const prev = process.env.GIT_COMMITTER_DATE;
  process.env.GIT_COMMITTER_DATE = date;
  try {
    return commitTree(root, files, message);
  } finally {
    if (prev === undefined) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = prev;
  }
};

const carry = async (session: Session, env: CarryOverEnv = ONLINE) => {
  const plan = await planCarryOver(session, env);
  assert.ok(plan, "a carry-over was planned");
  return { plan, result: await applyCarryOver(session, plan) };
};

/** The new-side lines the scope counts as reviewed for `path`, ascending. */
const covered = async (session: Session, scope: string, path: string): Promise<number[]> =>
  [...((await marks.projectMarks(session, scope, "shown")).get(path)?.newLines ?? [])].toSorted(
    (a, b) => a - b,
  );

const markOn = (session: Session, path: string): Mark => {
  const found = session.state.marks.filter((m) => m.path === path);
  assert.equal(found.length, 1, `one mark on ${path}`);
  return found[0]!;
};

const commitOf = (oid: string, message: string, parents: string[] = ["p"]): git.LoggedCommit => ({
  oid,
  parents,
  authorName: "tester",
  authorEmail: "tester@example.com",
  message,
});

void test("matchByIdentity pairs by patch id, then author and message, only on unique keys", () => {
  const olds = [
    commitOf("o1", "one"),
    commitOf("o2", "two"),
    commitOf("o3", "same"),
    commitOf("o4", "same"),
    commitOf("o5", "merge", ["p", "q"]),
    commitOf("o6", "fix"),
    commitOf("o7", "fix"),
  ];
  const news = [
    commitOf("n1", "one, reworded"),
    commitOf("n2", "two"),
    commitOf("n3", "same"),
    commitOf("n4", "same"),
    commitOf("n5", "merge, reworded", ["p", "q"]),
    commitOf("n6", "fix"),
    commitOf("n7", "fix"),
  ];
  const oldPids = new Map([
    ["o1", "P1"],
    ["o2", "P2"],
    ["o3", "D"],
    ["o4", "D"],
    ["o5", "M"],
    ["o6", "P6"],
    ["o7", "X7"],
  ]);
  const newPids = new Map([
    ["n1", "P1"],
    ["n2", "P2b"],
    ["n3", "D"],
    ["n4", "D"],
    ["n5", "M"],
    ["n6", "P6"],
    ["n7", "Y7"],
  ]);
  // o3/o4 share both keys, so neither pairs; a merge never pairs by patch id;
  // o7 pairs by message once o6 took its patch-id twin.
  assert.deepEqual(Object.fromEntries(matchByIdentity(olds, news, oldPids, newPids)), {
    o1: "n1",
    o2: "n2",
    o6: "n6",
    o7: "n7",
  });

  const squash = matchByIdentity(
    [commitOf("o1", "a"), commitOf("o2", "b")],
    [commitOf("n1", "squashed")],
    new Map([
      ["o1", "A"],
      ["o2", "B"],
    ]),
    new Map([["n1", "AB"]]),
  );
  assert.equal(squash.size, 0);
  assert.equal(rangeDiffEligible(201, 1), false);
  assert.equal(rangeDiffEligible(200, 200), true);
  assert.equal(rangeDiffEligible(0, 3), false);
});

void test("a clean rebase that reorders and rewords carries every mark to its rewritten commit", async (t) => {
  const root = setup(t, "purr-carry-clean-");
  const base = commitTree(root, { "a.ts": SIX, "b.ts": "x\n" }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n8\n` }, "c1");
  const c2 = commitTree(root, { "b.ts": "x\ny\n" }, "c2");
  const state = fresh();
  const old = sessionFor(root, [base, c1, c2], state);
  await mark(old, c1, "a.ts", "RIGHT", 7, 8);
  await check(old, "head", "b.ts");

  const [base2 = "", c2b = "", c1b = ""] = rebuild(
    root,
    base,
    [{ "z.txt": "z\n" }, { "b.ts": "x\ny\n" }, { "a.ts": `${SIX}7\n8\n` }],
    ["base2", "c2", "c1 reworded"],
  );
  const next = sessionFor(root, [base2, c2b, c1b], state);
  const { plan, result } = await carry(next);

  assert.equal(plan.mode, "commits");
  assert.deepEqual([plan.matched, plan.unmatched], [2, 0]);
  assert.deepEqual(plan.revisions, [c1, c2].toSorted());
  assert.deepEqual(plan.oldTips, [c2]);
  const a = markOn(next, "a.ts");
  assert.deepEqual([a.context, a.markedAt], [`pair:${c2b}..${c1b}`, c1b]);
  const b = markOn(next, "b.ts");
  assert.deepEqual([b.context, b.markedAt], ["all", c2b]);
  assert.deepEqual(await covered(next, "head", "a.ts"), [7, 8]);
  assert.deepEqual(await covered(next, "head", "b.ts"), [2]);
  assert.deepEqual(await covered(next, c1b, "a.ts"), [7, 8]);
  assert.deepEqual([result.entry?.keptLines, result.entry?.lostLines], [3, 0]);
  assert.equal(await needsCarryOver(next, ONLINE), null);
});

void test("a conflict resolved during the rebase keeps the lines still byte-identical and counts the rest", async (t) => {
  const root = setup(t, "purr-carry-conflict-");
  const base = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": "1\n2\n3\n4\nfive\nsix\n" }, "c1");
  const state = fresh();
  await mark(sessionFor(root, [base, c1], state), c1, "a.ts", "RIGHT", 5, 6);

  const [base2 = "", c1b = ""] = rebuild(
    root,
    base,
    [{ "a.ts": "1\n2\nTHREE\n4\n5\n6\n" }, { "a.ts": "1\n2\nTHREE\n4\nfive\nSIX!\n" }],
    ["base2", "c1"],
  );
  const next = sessionFor(root, [base2, c1b], state);
  const { result } = await carry(next);

  const a = markOn(next, "a.ts");
  assert.deepEqual([a.context, a.newRange], [`pair:${base2}..${c1b}`, [5, 5]]);
  assert.deepEqual([result.entry?.keptLines, result.entry?.lostLines], [1, 1]);
  assert.deepEqual(await covered(next, c1b, "a.ts"), [5]);
});

void test("range-diff pairs a commit whose message and patch both changed", async (t) => {
  const root = setup(t, "purr-carry-rangediff-");
  const base = commitTree(root, { "a.ts": SIX }, "base");
  const o1 = commitTree(root, { "a.ts": `${SIX}seven\neight\n` }, "add seven and eight");
  const o2 = commitTree(root, { "b.ts": "x\n" }, "add b");
  const state = fresh();
  await mark(sessionFor(root, [base, o1, o2], state), o1, "a.ts", "RIGHT", 7, 8);

  const [n1 = "", n2 = ""] = rebuild(
    root,
    base,
    [{ "a.ts": `${SIX}seven\nEIGHT\n` }, { "b.ts": "x\n" }],
    ["add seven and EIGHT (reworded)", "add b"],
  );
  const next = sessionFor(root, [base, n1, n2], state);
  const { plan, result } = await carry(next);

  assert.equal(plan.matched, 2);
  const a = markOn(next, "a.ts");
  assert.deepEqual([a.context, a.markedAt, a.newRange], [`pair:${base}..${n1}`, n1, [7, 7]]);
  assert.deepEqual([result.entry?.keptLines, result.entry?.lostLines], [1, 1]);
});

void test("records from two old tips each carry to their own rewritten commit", async (t) => {
  const root = setup(t, "purr-carry-tips-");
  const base = commitTree(root, { "a.ts": SIX, "b.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n` }, "a");
  run(root, "reset", "-q", "--hard", base);
  const d1 = commitTree(root, { "b.ts": `${SIX}7\n` }, "b");
  const state = fresh();
  await check(sessionFor(root, [base, c1], state), "head", "a.ts");
  await check(sessionFor(root, [base, d1], state), "head", "b.ts");

  // On a new base: rebuilt on `base` itself, "a" would come out as c1 again.
  const [base2 = "", n1 = "", n2 = ""] = rebuild(
    root,
    base,
    [{ "z.txt": "z\n" }, { "a.ts": `${SIX}7\n` }, { "b.ts": `${SIX}7\n` }],
    ["base2", "a", "b"],
  );
  const next = sessionFor(root, [base2, n1, n2], state);
  const { plan } = await carry(next);

  assert.deepEqual(new Set(plan.oldTips), new Set([c1, d1]));
  assert.equal(plan.matched, 2);
  const a = markOn(next, "a.ts");
  assert.deepEqual([a.context, a.markedAt], ["all", n1]);
  assert.equal(markOn(next, "b.ts").markedAt, n2);
  assert.deepEqual(await covered(next, "head", "a.ts"), [7]);
  assert.deepEqual(await covered(next, "head", "b.ts"), [7]);
});

void test("a commit-view record's old chain runs to the head it was made under, with no reflog", async (t) => {
  const root = setup(t, "purr-carry-noreflog-");
  const base = commitTree(root, { "base.txt": "b\n" }, "base");
  const c1 = commitTree(root, { "x.ts": SIX }, "add x");
  const c2 = commitTree(root, { "other.txt": "o\n" }, "other");
  const state = fresh();
  await mark(sessionFor(root, [base, c1, c2], state), c1, "x.ts", "RIGHT", 1, 6);
  assert.deepEqual(state.heads, [c2]);

  // The rewrite folds "add x" into "other"; purr's bare clone keeps no reflog.
  const [n1 = ""] = rebuild(root, base, [{ "other.txt": "o\n", "x.ts": SIX }], ["other"]);
  run(root, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
  const next = sessionFor(root, [base, n1], state);
  const { plan } = await carry(next);

  assert.deepEqual(plan.oldTips, [c2]);
  assert.deepEqual([plan.matched, plan.unmatched], [1, 1]);
  const x = markOn(next, "x.ts");
  assert.deepEqual([x.context, x.markedAt], [`pair:${base}..${c1}`, n1]);
  assert.deepEqual(await covered(next, "head", "x.ts"), [1, 2, 3, 4, 5, 6]);
});

void test("a head whose records all carried earlier is not an old tip", async (t) => {
  const root = setup(t, "purr-carry-spent-");
  const base = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n` }, "c1");
  const state = fresh();
  await check(sessionFor(root, [base, c1], state), "head", "a.ts");

  const [base2 = "", n1 = ""] = rebuild(
    root,
    base,
    [{ "z.txt": "z\n" }, { "a.ts": `${SIX}7\n` }],
    ["base2", "c1"],
  );
  await carry(sessionFor(root, [base2, n1], state));
  assert.deepEqual(state.heads, [c1, n1]);

  const [base3 = "", m1 = ""] = rebuild(
    root,
    base2,
    [{ "y.txt": "y\n" }, { "a.ts": `${SIX}7\n` }],
    ["base3", "c1"],
  );
  const next = sessionFor(root, [base3, m1], state);
  const { plan } = await carry(next);

  assert.deepEqual(plan.oldTips, [n1]);
  assert.deepEqual([plan.matched, plan.unmatched], [1, 0]);
  assert.equal(markOn(next, "a.ts").markedAt, m1);
  assert.deepEqual(await covered(next, "head", "a.ts"), [7]);
});

/**
 * A mark on c1 made under head c2, then c2 reworded to c2b (same parent) and a
 * check made under c2b, then everything rebased onto a new base: both old
 * heads' chains hold c1. `c2Date`, when given, pins c2's committer date.
 */
const rewordedThenRebased = async (
  t: TestContext,
  prefix: string,
  dates?: { c2: string; c2b: string },
) => {
  const root = setup(t, prefix);
  const base = commitTree(root, { "a.ts": SIX, "b.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n` }, "a");
  const c2 = dates
    ? commitDated(root, { "b.ts": `${SIX}7\n` }, "b", dates.c2)
    : commitTree(root, { "b.ts": `${SIX}7\n` }, "b");
  const state = fresh();
  await mark(sessionFor(root, [base, c1, c2], state), c1, "a.ts", "RIGHT", 7, 7);
  run(root, "reset", "-q", "--hard", c1);
  const c2b = dates
    ? commitDated(root, { "b.ts": `${SIX}7\n` }, "b reworded", dates.c2b)
    : commitTree(root, { "b.ts": `${SIX}7\n` }, "b reworded");
  await check(sessionFor(root, [base, c1, c2b], state), "head", "b.ts");
  assert.deepEqual(state.heads, [c2, c2b]);

  const [base2 = "", n1 = "", n2 = ""] = rebuild(
    root,
    base,
    [{ "z.txt": "z\n" }, { "a.ts": `${SIX}7\n` }, { "b.ts": `${SIX}7\n` }],
    ["base2", "a", "b reworded"],
  );
  return { next: sessionFor(root, [base2, n1, n2], state), c2b, n1, n2 };
};

void test("an old chain whose stranded revisions a newer chain carried is not walked, and counts nothing", async (t) => {
  const { next, c2b, n1, n2 } = await rewordedThenRebased(t, "purr-carry-overlap-");
  const { plan } = await carry(next);

  assert.deepEqual(plan.oldTips, [c2b]);
  assert.deepEqual([plan.matched, plan.unmatched], [2, 0]);
  assert.equal(markOn(next, "a.ts").markedAt, n1);
  assert.equal(markOn(next, "b.ts").markedAt, n2);
});

void test("old chains are walked newest head first, whatever their committer dates", async (t) => {
  // The reword carries the OLDER committer date, so date order would walk c2 first.
  const { next, c2b, n2 } = await rewordedThenRebased(t, "purr-carry-headorder-", {
    c2: "2026-09-01T12:00:10+00:00",
    c2b: "2026-09-01T12:00:00+00:00",
  });
  const { plan } = await carry(next);

  assert.deepEqual(plan.oldTips, [c2b]);
  assert.deepEqual([plan.matched, plan.unmatched], [2, 0]);
  assert.equal(markOn(next, "b.ts").markedAt, n2);
});

void test("a partial rewrite leaves the untouched commit's records alone", async (t) => {
  const root = setup(t, "purr-carry-partial-");
  const base = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n` }, "c1");
  const c2 = commitTree(root, { "b.ts": "b\n" }, "c2");
  const state = fresh();
  const old = sessionFor(root, [base, c1, c2], state);
  await mark(old, c1, "a.ts", "RIGHT", 7, 7);
  await mark(old, c2, "b.ts", "RIGHT", 1, 1);
  const untouched = markOn(old, "a.ts");

  const [c2b = "", c3 = ""] = rebuild(
    root,
    c1,
    [{ "b.ts": "b\n" }, { "c.ts": "c\n" }],
    ["c2 reworded", "c3"],
  );
  const next = sessionFor(root, [base, c1, c2b, c3], state);
  const { plan } = await carry(next);

  assert.equal(markOn(next, "a.ts").id, untouched.id);
  assert.deepEqual(plan.revisions, [c2]);
  assert.equal(plan.matched, 1);
  const b = markOn(next, "b.ts");
  assert.deepEqual([b.context, b.markedAt], [`pair:${c1}..${c2b}`, c2b]);
});

/** base → c1 (a.ts) → c2 (b.ts) → c3 (c.ts), each a one-line new file. */
const threeCommits = (root: string): { B: string; c1: string; c2: string; c3: string } => {
  const B = commitTree(root, { "z.txt": "z\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "a\n" }, "c1");
  const c2 = commitTree(root, { "b.ts": "b\n" }, "c2");
  const c3 = commitTree(root, { "c.ts": "c\n" }, "c3");
  return { B, c1, c2, c3 };
};

/** The same three patches and messages on a new base that changes z.txt. */
const onNewBase = (root: string, B: string): string[] =>
  rebuild(
    root,
    B,
    [{ "z.txt": "Z\n" }, { "a.ts": "a\n" }, { "b.ts": "b\n" }, { "c.ts": "c\n" }],
    ["base2", "c1", "c2", "c3"],
  );

void test("range and All-changes records re-anchor through the new base and the rewritten commits", async (t) => {
  const root = setup(t, "purr-carry-range-");
  const { B, c1, c2, c3 } = threeCommits(root);
  const state = fresh();
  const old = sessionFor(root, [B, c1, c2, c3], state);
  await resolveScope(old, `${c2}..${c3}`);
  await resolveScope(old, `${c1}..${c2}`);
  await mark(old, `${c2}..${c3}`, "c.ts", "RIGHT", 1, 1);
  await mark(old, `${c1}..${c2}`, "b.ts", "RIGHT", 1, 1);
  await check(old, "head", "a.ts");
  assert.equal(markOn(old, "c.ts").context, `pair:${c1}..${c3}`);
  assert.equal(markOn(old, "b.ts").context, `pair:${B}..${c2}`);

  const [B2 = "", c1b = "", c2b = "", c3b = ""] = onNewBase(root, B);
  const next = sessionFor(root, [B2, c1b, c2b, c3b], state);
  await carry(next);

  const c = markOn(next, "c.ts");
  assert.deepEqual([c.context, c.markedAt], [`pair:${c1b}..${c3b}`, c3b]);
  const b = markOn(next, "b.ts");
  assert.deepEqual([b.context, b.markedAt], [`pair:${B2}..${c2b}`, c2b]);
  const a = markOn(next, "a.ts");
  assert.deepEqual([a.context, a.markedAt], ["all", c3b]);
});

void test("a since-review record re-anchors its since revision", async (t) => {
  const root = setup(t, "purr-carry-since-");
  const { B, c1, c2, c3 } = threeCommits(root);
  const state = fresh();
  const old = sessionFor(root, [B, c1, c2, c3], state);
  await resolveScope(old, `since:${c1}`);
  await mark(old, `since:${c1}`, "c.ts", "RIGHT", 1, 1);
  assert.equal(markOn(old, "c.ts").context, `since:${c1}`);

  const [B2 = "", c1b = "", c2b = "", c3b = ""] = onNewBase(root, B);
  const next = sessionFor(root, [B2, c1b, c2b, c3b], state);
  await carry(next);

  const c = markOn(next, "c.ts");
  assert.deepEqual([c.context, c.markedAt], [`since:${c1b}`, c3b]);
  assert.deepEqual(await covered(next, "head", "c.ts"), [1]);
});

void test("a commit record follows its file through a rename in the rewrite", async (t) => {
  const root = setup(t, "purr-carry-rename-");
  const base = commitTree(root, { "z.txt": "z\n" }, "base");
  const c1 = commitTree(root, { "a.ts": SIX }, "c1");
  const state = fresh();
  await mark(sessionFor(root, [base, c1], state), c1, "a.ts", "RIGHT", 1, 6);

  const [c1b = ""] = rebuild(root, base, [{ "b.ts": SIX }], ["c1"]);
  const next = sessionFor(root, [base, c1b], state);
  await carry(next);

  const b = markOn(next, "b.ts");
  assert.deepEqual([b.context, b.newRange], [`pair:${base}..${c1b}`, [1, 6]]);
});

void test("a reordered range keeps its context verbatim", async (t) => {
  const root = setup(t, "purr-carry-reorder-");
  const { B, c1, c2, c3 } = threeCommits(root);
  const state = fresh();
  const old = sessionFor(root, [B, c1, c2, c3], state);
  await resolveScope(old, `${c2}..${c3}`);
  await mark(old, `${c2}..${c3}`, "c.ts", "RIGHT", 1, 1);

  // c3 now comes first: no view of the new chain spans what c1..c3 spanned.
  const [c3b = "", c1b = "", c2b = ""] = rebuild(
    root,
    B,
    [{ "c.ts": "c\n" }, { "a.ts": "a\n" }, { "b.ts": "b\n" }],
    ["c3", "c1", "c2"],
  );
  const next = sessionFor(root, [B, c3b, c1b, c2b], state);
  const { plan } = await carry(next);

  assert.equal(plan.matched, 3);
  const c = markOn(next, "c.ts");
  assert.deepEqual([c.context, c.markedAt], [`pair:${c1}..${c3}`, c2b]);
  assert.deepEqual(await covered(next, "head", "c.ts"), [1]);
});

void test("a record whose commit was dropped follows two renames to the head, context verbatim", async (t) => {
  const root = setup(t, "purr-carry-renames-");
  const base = commitTree(root, { "base.txt": "b\n" }, "base");
  const c1 = commitTree(root, { "x.ts": SIX }, "add x");
  const c2 = commitTree(root, { "x.ts": null, "y.ts": SIX }, "rename");
  const c3 = commitTree(root, { "other.txt": "o\n" }, "other");
  const state = fresh();
  await mark(sessionFor(root, [base, c1, c2, c3], state), c1, "x.ts", "RIGHT", 1, 6);

  // The rewrite squashed the file's history into one commit that names it z.ts.
  const [n1 = ""] = rebuild(root, base, [{ "other.txt": "o\n", "z.ts": SIX }], ["other"]);
  const next = sessionFor(root, [base, n1], state);
  const { plan } = await carry(next);

  assert.deepEqual([plan.matched, plan.unmatched], [1, 2]);
  const z = markOn(next, "z.ts");
  assert.deepEqual([z.context, z.markedAt], [`pair:${base}..${c1}`, n1]);
  assert.deepEqual(await covered(next, "head", "z.ts"), [1, 2, 3, 4, 5, 6]);
});

void test("a record whose file is gone from the head is lost and removed", async (t) => {
  const root = setup(t, "purr-carry-gone-");
  const base = commitTree(root, { "z.txt": "z\n" }, "base");
  const c1 = commitTree(root, { "x.ts": "x1\nx2\n" }, "c1");
  const c2 = commitTree(root, { "y.ts": "y\n" }, "c2");
  const state = fresh();
  await mark(sessionFor(root, [base, c1, c2], state), c1, "x.ts", "RIGHT", 1, 2);

  const [n1 = ""] = rebuild(root, base, [{ "y.ts": "y\n" }], ["c2"]);
  const next = sessionFor(root, [base, n1], state);
  const { plan, result } = await carry(next);

  assert.deepEqual(next.state.marks, []);
  assert.deepEqual([result.entry?.keptLines, result.entry?.lostLines], [0, 2]);
  assert.deepEqual([plan.matched, plan.unmatched], [1, 1]);
});

void test("an ack carries only when its paths, modes and head blob are unchanged", async (t) => {
  const root = setup(t, "purr-carry-acks-");
  const base = commitTree(root, { "z.txt": "z\n", "m.sh": "echo\n", "r.txt": SIX }, "base");
  const c1 = commitTree(root, { "m.sh": { chmod: "+x" } }, "c1");
  const c2 = commitTree(root, { "r.txt": null, "s.txt": SIX }, "c2");
  const state = fresh();
  const old = sessionFor(root, [base, c1, c2], state);
  await check(old, c1, "m.sh");
  await check(old, c2, "s.txt");
  assert.equal(state.acks.length, 2);

  // The mode change is the same; the rename now goes to another name.
  const [base2 = "", c1b = "", c2b = ""] = rebuild(
    root,
    base,
    [{ "z.txt": "Z\n" }, { "m.sh": { chmod: "+x" } }, { "r.txt": null, "t.txt": SIX }],
    ["base2", "c1", "c2"],
  );
  const next = sessionFor(root, [base2, c1b, c2b], state);
  const { result } = await carry(next);

  assert.deepEqual(
    next.state.acks.map((a) => [a.change.newPath, a.context, a.markedAt]),
    [["m.sh", `pair:${base2}..${c1b}`, c1b]],
  );
  assert.deepEqual([result.entry?.keptLines, result.entry?.lostLines], [0, 0]);
  assert.deepEqual([result.entry?.keptChecks, result.entry?.lostChecks], [1, 1]);
  assert.equal(
    (await summary(next, "shown")).carryOver?.keptChecks,
    1,
    "a checks-only carry-over is reported",
  );
});

/** A mark in c1's commit view, then c1 rebased onto a new base that leaves a.ts alone. */
const rebased = async (
  t: TestContext,
  prefix: string,
): Promise<{ root: string; next: Session; c1b: string }> => {
  const root = setup(t, prefix);
  const base = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n8\n` }, "c1");
  const state = fresh();
  await mark(sessionFor(root, [base, c1], state), c1, "a.ts", "RIGHT", 7, 8);
  const [base2 = "", c1b = ""] = rebuild(
    root,
    base,
    [{ "z.txt": "z\n" }, { "a.ts": `${SIX}7\n8\n` }],
    ["base2", "c1"],
  );
  return { root, next: sessionFor(root, [base2, c1b], state), c1b };
};

void test("records git could not place stay stranded, and the next build retries them", async (t) => {
  const { next, c1b } = await rebased(t, "purr-carry-incomplete-");
  const stranded = markOn(next, "a.ts").markedAt;
  // The session's own commit shapes read name-status too: built before git fails.
  await commitShapes(next);
  const gits = flakyGit(t, "diff", "--name-status");
  gits.fail();
  const { plan } = await carry(next);
  assert.equal(plan.incomplete, true);
  assert.equal(markOn(next, "a.ts").markedAt, stranded, "left stranded");
  assert.deepEqual(await needsCarryOver(next, ONLINE), [stranded], "retried at the same head");
  gits.heal();
  await carry(next);
  assert.equal(markOn(next, "a.ts").markedAt, c1b);
  assert.equal(await needsCarryOver(next, ONLINE), null);
});

void test("a source removed while planning stays removed", async (t) => {
  const { next } = await rebased(t, "purr-carry-removed-");
  const plan = await planCarryOver(next, ONLINE);
  assert.ok(plan);
  assert.equal(plan.sources.length, 1);
  assert.equal(plan.sources[0]?.kept.length, 2);

  // The reviewer unmarks the lines between planning and writing.
  await mark(next, "head", "a.ts", "RIGHT", 7, 8, false);
  const result = await applyCarryOver(next, plan);

  assert.equal(result.changed, false);
  assert.deepEqual(await covered(next, "head", "a.ts"), []);
  assert.deepEqual(next.state.marks, []);
});

void test("a plan for another head is discarded", async (t) => {
  const { root, next, c1b } = await rebased(t, "purr-carry-moved-");
  const plan = await planCarryOver(next, ONLINE);
  assert.ok(plan);

  const c2 = commitTree(root, { "b.ts": "b\n" }, "c2");
  const moved = sessionFor(root, [next.base, c1b, c2], next.state);
  const marksBefore = moved.state.marks;
  const logBefore = moved.state.carryOvers;
  const result = await applyCarryOver(moved, plan);

  assert.equal(result.applied, false);
  assert.equal(moved.state.marks, marksBefore);
  assert.equal(moved.state.carryOvers, logBefore);
});

void test("a carry-over clears the undo stack", async (t) => {
  const { next } = await rebased(t, "purr-carry-undo-");
  await carry(next);
  // Undoing the mark would now remove records the carry-over replaced.
  assert.equal((await undoReviewWrite(next, undefined, "shown")).reason, "empty");
  assert.equal(next.state.marks.length, 1);
});

/** A head check of a.ts, then c1 rebased onto a base that changed a.ts's first line. */
const rebasedOntoChange = async (
  t: TestContext,
  prefix: string,
): Promise<{ next: Session; c1b: string }> => {
  const root = setup(t, prefix);
  const base = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n8\n` }, "c1");
  const state = fresh();
  await check(sessionFor(root, [base, c1], state), "head", "a.ts");
  const [base2 = "", c1b = ""] = rebuild(
    root,
    base,
    [{ "a.ts": "ONE\n2\n3\n4\n5\n6\n" }, { "a.ts": "ONE\n2\n3\n4\n5\n6\n7\n8\n" }],
    ["base2", "c1"],
  );
  return { next: sessionFor(root, [base2, c1b], state), c1b };
};

void test("reviewed lines whose versions git could not compare stay stranded, and are carried later", async (t) => {
  const { next } = await rebasedOntoChange(t, "purr-carry-unread-map-");
  const stranded = markOn(next, "a.ts");
  const gits = flakyLineMap(t);
  gits.fail();
  const { plan } = await carry(next);
  assert.equal(plan.incomplete, true);
  assert.deepEqual(markOn(next, "a.ts"), stranded, "left stranded");
  gits.heal();
  await carry(next);
  assert.deepEqual(await covered(next, "head", "a.ts"), [7, 8]);
});

void test("reviewed lines whose version the clone lacks stay stranded, and are carried once it is back", async (t) => {
  const { next } = await rebasedOntoChange(t, "purr-carry-gone-blob-");
  const stranded = markOn(next, "a.ts");
  const blob = join(
    next.dir,
    ".git/objects",
    stranded.newBlob.slice(0, 2),
    stranded.newBlob.slice(2),
  );
  renameSync(blob, `${blob}.gone`);
  await carry(next);
  assert.deepEqual(markOn(next, "a.ts"), stranded, "left stranded");
  renameSync(`${blob}.gone`, blob);
  advanceHistoryGeneration(next);
  await carry(next);
  assert.deepEqual(await covered(next, "head", "a.ts"), [7, 8]);
});

void test("a carry-over reports each file whose All-changes verdict flipped", async (t) => {
  const root = setup(t, "purr-carry-viewed-");
  const base = commitTree(root, { "base.txt": "b\n" }, "base");
  const c1 = commitTree(root, { "a.ts": SIX }, "add a");
  const c2 = commitTree(root, { "a.ts": null, "b.ts": SIX }, "rename a->b");
  const state = fresh();
  await check(sessionFor(root, [base, c1, c2], state), c1, "a.ts");
  await check(sessionFor(root, [base, c1, c2], state), c2, "b.ts");
  assert.deepEqual(state.heads, [c2]);

  const [n1 = ""] = rebuild(root, base, [{ "b.ts": SIX }], ["add b"]);
  const next = sessionFor(root, [base, n1], state);
  const { result } = await carry(next);
  assert.deepEqual(result.headChanges, [{ path: "b.ts", reviewed: true }]);
});

void test("a carried piece merges into the same owner's record at the head", async (t) => {
  const { next, c1b } = await rebasedOntoChange(t, "purr-carry-merge-");
  // The reviewer re-marks the lines at the new head before the carry-over lands.
  await mark(next, "head", "a.ts", "RIGHT", 7, 8);
  const own = next.state.marks.find((m) => m.markedAt === c1b);
  assert.ok(own);

  await carry(next);
  assert.equal(markOn(next, "a.ts").id, own.id);
});

void test("offline with missing old commits carries by content and says why", async (t) => {
  const root = setup(t, "purr-carry-offline-");
  const B = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n8\n` }, "c1");
  const state = fresh();
  await mark(sessionFor(root, [B, c1], state), c1, "a.ts", "RIGHT", 7, 8);

  const [c1b = ""] = rebuild(root, B, [{ "a.ts": `${SIX}7\n8\n` }], ["c1 reworded"]);
  // Drop every trace of c1 from the clone (reset left it in ORIG_HEAD and the reflog).
  run(root, "update-ref", "-d", "ORIG_HEAD");
  run(root, "reflog", "expire", "--expire=now", "--all");
  run(root, "gc", "-q", "--prune=now");
  assert.ok((await git.missingObjects([c1], root)).has(c1), "the old commit is gone");

  const next = sessionFor(root, [B, c1b], state);
  const { plan } = await carry(next, { online: false, shallow: false });

  assert.deepEqual([plan.mode, plan.reason], ["content", "offline"]);
  const a = markOn(next, "a.ts");
  assert.deepEqual([a.context, a.markedAt], [`pair:${B}..${c1}`, c1b]);
  assert.deepEqual(await covered(next, "head", "a.ts"), [7, 8]);
});

void test("a fetch that cannot reach GitHub carries by content and says offline", async (t) => {
  const root = setup(t, "purr-carry-unreachable-");
  const B = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n8\n` }, "c1");
  const state = fresh();
  await mark(sessionFor(root, [B, c1], state), c1, "a.ts", "RIGHT", 7, 8);

  const [c1b = ""] = rebuild(root, B, [{ "a.ts": `${SIX}7\n8\n` }], ["c1 reworded"]);
  run(root, "update-ref", "-d", "ORIG_HEAD");
  run(root, "reflog", "expire", "--expire=now", "--all");
  run(root, "gc", "-q", "--prune=now");
  assert.ok((await git.missingObjects([c1], root)).has(c1), "the old commit is gone");
  // gh still answers (ONLINE below), but nothing listens on port 9 for git.
  run(root, "remote", "set-url", "origin", "https://127.0.0.1:9/x.git");
  const prevProto = process.env.GIT_ALLOW_PROTOCOL;
  process.env.GIT_ALLOW_PROTOCOL = "file:https";
  t.after(() => {
    if (prevProto === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = prevProto;
  });

  const next = sessionFor(root, [B, c1b], state);
  const { plan, result } = await carry(next);

  assert.deepEqual([plan.mode, plan.reason], ["content", "offline"]);
  assert.equal(result.entry?.reason, "offline");
  assert.deepEqual(await covered(next, "head", "a.ts"), [7, 8]);
});

void test("content-only matching names why: shallow, offline, or the fetch failed", async (t) => {
  const root = setup(t, "purr-carry-reasons-");
  const B = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n8\n` }, "c1");
  const state = fresh();
  state.marks = [
    {
      id: "fake",
      oldBlob: blobAt(root, B, "a.ts"),
      newBlob: blobAt(root, c1, "a.ts"),
      oldRange: null,
      newRange: [7, 8],
      markedAt: "e".repeat(40),
      path: "a.ts",
      context: "all",
    },
  ];
  const session = sessionFor(root, [B, c1], state);

  assert.equal((await planCarryOver(session, { online: true, shallow: true }))?.reason, "shallow");
  assert.equal(
    (await planCarryOver(session, { online: false, shallow: false }))?.reason,
    "offline",
  );
  const plan = await planCarryOver(session, ONLINE);
  assert.ok(plan);
  assert.deepEqual([plan.mode, plan.reason], ["content", "fetch"]);

  await applyCarryOver(session, plan);
  const m = markOn(session, "a.ts");
  assert.deepEqual([m.markedAt, m.context, m.newRange], [c1, "all", [7, 8]]);
});

void test("needsCarryOver runs once per head, and again once a content-only reason no longer holds", async (t) => {
  const root = setup(t, "purr-carry-needs-");
  const B = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n` }, "c1");
  const state = fresh();
  const session = sessionFor(root, [B, c1], state);
  assert.equal(await needsCarryOver(session, ONLINE), null, "nothing stranded");

  const gone = "d".repeat(40);
  state.marks = [
    {
      id: "m",
      oldBlob: "o",
      newBlob: "n",
      oldRange: null,
      newRange: [1, 1],
      markedAt: gone,
      context: "all",
    },
  ];
  assert.deepEqual(await needsCarryOver(session, ONLINE), [gone]);

  const logged = (over: Partial<CarryOverLogEntry>): CarryOverLogEntry => ({
    oldTips: [gone],
    head: c1,
    mode: "commits",
    matched: 1,
    unmatched: 0,
    keptLines: 1,
    lostLines: 0,
    at: "2026-09-28T00:00:00.000Z",
    revisions: [gone],
    ...over,
  });
  state.carryOvers = [logged({})];
  assert.equal(await needsCarryOver(session, ONLINE), null, "already carried at this head");
  state.carryOvers = [logged({ head: B })];
  assert.deepEqual(await needsCarryOver(session, ONLINE), [gone], "carried at another head");
  state.carryOvers = [logged({ revisions: [] })];
  assert.deepEqual(
    await needsCarryOver(session, ONLINE),
    [gone],
    "a revision the entry did not cover",
  );
  state.carryOvers = [logged({ mode: "content", reason: "offline" })];
  assert.equal(
    await needsCarryOver(session, { online: false, shallow: false }),
    null,
    "still offline",
  );
  assert.deepEqual(await needsCarryOver(session, ONLINE), [gone], "back online");
  state.carryOvers = [logged({ mode: "content", reason: "shallow" })];
  assert.equal(
    await needsCarryOver(session, { online: true, shallow: true }),
    null,
    "still shallow",
  );
  assert.deepEqual(await needsCarryOver(session, ONLINE), [gone], "deepened");
  state.carryOvers = [logged({ mode: "content", reason: "fetch" })];
  assert.equal(await needsCarryOver(session, ONLINE), null, "a failed fetch is not retried");
  assert.deepEqual(
    await needsCarryOver(session, { ...ONLINE, retryFetch: true }),
    [gone],
    "a failed fetch is retried when retryFetch is true",
  );
  state.carryOvers = [logged({ incomplete: true })];
  assert.deepEqual(await needsCarryOver(session, ONLINE), [gone], "git could not finish");
});

void test("an unreviewed session runs no git to look for stranded records", async (t) => {
  const root = setup(t, "purr-carry-unreviewed-");
  const base = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n` }, "c1");
  const c2 = commitTree(root, { "a.ts": `${SIX}7\n8\n` }, "c2");
  const session = sessionFor(root, [base, c1, c2], fresh());
  const gits = flakyGit(t, "never-a-subcommand");
  assert.deepEqual(await strandedRevisions(session), []);
  assert.equal(gits.calls(), 0);
});

void test("§6 test 20: carry-over of a deletion across main's rename", async (t) => {
  const root = setup(t, "purr-carry-t20-");
  const B = commitTree(root, { "a.ts": SIX }, "base B");
  const D = commitTree(root, { "a.ts": null }, "delete a");
  const state = fresh();
  await check(sessionFor(root, [B, D], state), "head", "a.ts");
  assert.equal(markOn(sessionFor(root, [B, D], state), "a.ts").newBlob, ABSENT_BLOB);

  // Main renames a->b
  run(root, "reset", "-q", "--hard", B);
  const B2 = commitTree(root, { "a.ts": null, "b.ts": SIX }, "rename a->b in main");
  // PR is rebased so D' deletes b
  const Dprime = commitTree(root, { "b.ts": null }, "delete b");

  const next = sessionFor(root, [B2, Dprime], state);
  await carry(next);

  const m = markOn(next, "b.ts");
  assert.equal(m.newBlob, ABSENT_BLOB);
  assert.equal(m.identityAt, B2);
  assert.equal((await summary(next, "shown")).reviewed, 1);
});

void test("§6 test 11: legacy mark without path stays stranded and untouched", async (t) => {
  const root = setup(t, "purr-carry-t11-");
  const base = commitTree(root, { "base.txt": "b\n" }, "base");
  const c1 = commitTree(root, { "a.ts": SIX }, "c1");
  const aBlob = blobAt(root, c1, "a.ts");
  const baseBlob = blobAt(root, base, "base.txt");

  const legacyMark: Mark = {
    id: "legacy-1",
    oldBlob: baseBlob,
    newBlob: aBlob,
    oldRange: null,
    newRange: [1, 6],
    markedAt: c1,
  };
  const state: ReviewState = {
    marks: [legacyMark],
    acks: [],
    notes: [],
    collapsed: [],
  };

  const [c1b = ""] = rebuild(root, base, [{ "a.ts": `${SIX}7\n` }], ["c1b"]);

  // 1. Commits mode (old commits available)
  const session1 = sessionFor(root, [base, c1b], structuredClone(state));
  const { plan: plan1 } = await carry(session1, ONLINE);
  assert.equal(plan1.mode, "commits");
  assert.deepEqual(session1.state.marks, [legacyMark]);

  // 2. Content mode (old commits unavailable)
  run(root, "update-ref", "-d", "ORIG_HEAD");
  run(root, "reflog", "expire", "--expire=now", "--all");
  run(root, "gc", "-q", "--prune=now");
  assert.ok((await git.missingObjects([c1], root)).has(c1), "c1 is gone");

  const session2 = sessionFor(root, [base, c1b], structuredClone(state));
  const { plan: plan2 } = await carry(session2, { online: false, shallow: false });
  assert.equal(plan2.mode, "content");
  assert.deepEqual(session2.state.marks, [legacyMark]);
});

void test("content mode never crosses paths even with matching blob", async (t) => {
  const root = setup(t, "purr-carry-content-nopath-");
  const base = commitTree(root, { "base.txt": "b\n" }, "base");
  const c1 = commitTree(root, { "a.ts": SIX }, "c1");
  const state = fresh();
  await mark(sessionFor(root, [base, c1], state), c1, "a.ts", "RIGHT", 1, 6);
  assert.equal(markOn(sessionFor(root, [base, c1], state), "a.ts").path, "a.ts");

  // Rebuild: new history has c.ts with exact same content SIX, and no a.ts.
  const [c1b = ""] = rebuild(root, base, [{ "c.ts": SIX }], ["c1b with c"]);
  // Drop old commits so content mode is used
  run(root, "update-ref", "-d", "ORIG_HEAD");
  run(root, "reflog", "expire", "--expire=now", "--all");
  run(root, "gc", "-q", "--prune=now");
  assert.ok((await git.missingObjects([c1], root)).has(c1));

  const next = sessionFor(root, [base, c1b], state);
  const { plan } = await carry(next, { online: false, shallow: false });
  assert.equal(plan.mode, "content");

  const markOnC = next.state.marks.find((m) => m.path === "c.ts");
  assert.equal(markOnC, undefined, "record on a is not placed on c");
  assert.deepEqual(await covered(next, "head", "c.ts"), [], "c.ts has no coverage");
});

void test("carry-over: started under G1, gate held, account switched to G2 without replacing the session, gate released: no records and no carry-over log entry are saved, and applyCarryOver reports applied: false", async (t) => {
  const root = setup(t, "purr-carry-gate-switch-");
  const base = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n` }, "c1");
  const state = fresh();
  await mark(sessionFor(root, [base, c1], state), c1, "a.ts", "RIGHT", 7, 7);
  const [c1b = ""] = rebuild(root, base, [{ "a.ts": `${SIX}7\n` }], ["c1b"]);
  const session = sessionFor(root, [base, c1b], state);
  const plan = await planCarryOver(session, ONLINE);
  assert.ok(plan);

  let generation = 1;
  const stillCurrent = () => generation === 1;

  // Hold the ledger read gate
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let starts = 0;
  const reader = session.ledger.read(async () => {
    if (++starts <= 3) await session.ledger.publish({ install: () => {} });
    else {
      entered.resolve();
      await release.promise;
    }
  });
  await entered.promise;

  // Start applyCarryOver with stillCurrent guard (started under G1)
  const carryPromise = applyCarryOver(session, plan, { stillCurrent });

  // Switch account to G2 while publication is parked at the gate
  generation = 2;
  release.resolve();
  await reader;

  const result = await carryPromise;
  assert.equal(result.applied, false);
  assert.equal(result.changed, false);
  assert.deepEqual(result.headChanges, []);
  assert.equal(session.state.carryOvers?.length ?? 0, 0, "no carry-over log entry saved");
  assert.equal(session.state.marks[0]?.markedAt, c1, "original mark remains untouched");
});

void test("carryOver: a persisted fetch failure (legacy entry, no new fields) is retried once per head per account generation; the once-per-session guard is re-armed by the account reset (Contract 4)", async (t) => {
  const root = setup(t, "purr-carry-retry-fetch-");
  const base = commitTree(root, { "a.ts": SIX }, "base");
  const c1 = commitTree(root, { "a.ts": `${SIX}7\n` }, "c1");
  const state = fresh();
  await mark(sessionFor(root, [base, c1], state), c1, "a.ts", "RIGHT", 7, 7);
  const [c1b = ""] = rebuild(root, base, [{ "a.ts": `${SIX}7\n` }], ["c1b"]);
  const session = sessionFor(root, [base, c1b], state);

  // Persisted fetch failure: legacy entry with mode: "content", reason: "fetch"
  state.carryOvers = [
    {
      oldTips: [c1],
      head: c1b,
      mode: "content",
      reason: "fetch",
      matched: 0,
      unmatched: 1,
      keptLines: 0,
      lostLines: 0,
      at: "2026-09-28T00:00:00.000Z",
      revisions: [c1],
    },
  ];

  // Of before heads were noted: the PR was not opened at that one since `c1`, for all it says.
  assert.deepEqual(state.heads, [c1]);
  assert.deepEqual(
    await needsCarryOver(session, { online: true, shallow: false, retryFetch: false }),
    [c1],
  );
  state.heads = [c1, c1b];

  // 1. Without retryFetch: settled, does not retry
  assert.equal(
    await needsCarryOver(session, { online: true, shallow: false, retryFetch: false }),
    null,
  );

  // 2. With retryFetch: true: retried!
  assert.deepEqual(
    await needsCarryOver(session, { online: true, shallow: false, retryFetch: true }),
    [c1],
  );
});
