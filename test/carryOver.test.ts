// Rebase carry-over (docs/superpowers/specs/2026-09-28-rebase-carry-over-design.md):
// pairing old commits with their rewrites, re-anchoring view contexts,
// following paths, projecting lines, the synchronous write, and when a
// carry-over runs at all.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { Mark } from "@purr/api-types";
import {
  matchByIdentity,
  needsCarryOver,
  placeFile,
  planCarryOver,
  rangeDiffEligible,
  strandedRevisions,
  type CarryOverEnv,
} from "../src/carryOver.ts";
import * as git from "../src/git.ts";
import * as marks from "../src/marks.ts";
import type { DiffFileInput } from "../src/marks.ts";
import { commitShapes, summary, type Session } from "../src/review.ts";
import { ensureScope } from "../src/scopeResolver.ts";
import { parseScope } from "@purr/scope";
import { applyCarryOver, applyReviewWrite, undoReviewWrite } from "../src/reviewWrites.ts";
import { resetForTests as resetUndo } from "../src/reviewUndo.ts";
import { ABSENT_BLOB, type CarryOverLogEntry, type ReviewState } from "../src/state.ts";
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
