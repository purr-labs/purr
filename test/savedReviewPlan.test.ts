// A rewrite of the PR's commits, from the marks before it to what is asked for after it.

import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import type { RemovalItem } from "@purr/api-types";
import { planCarryOver, strandedRevisions } from "../src/carryOver.ts";
import { readCoverage } from "../src/coverage.ts";
import { isLost, sessionIncarnations } from "../src/incarnations.ts";
import { namesakesFor } from "../src/changedSinceReview.ts";
import { advanceHistoryGeneration } from "../src/historyGeneration.ts";
import { unplacedReviewCount } from "../src/marks.ts";
import type { Session } from "../src/review.ts";
import { undoTop } from "../src/reviewUndo.ts";
import {
  applyCarryOver,
  applyReviewWrite,
  noteHead,
  noteOpened,
  reviewKey,
  undoReviewWrite,
} from "../src/reviewWrites.ts";
import { git, resolve, setup, signalOf, type Pr } from "./helpers/sinceReview.ts";
import { sessionFor } from "./helpers/prServer.ts";
import type { ReturnedFile, SavedReview } from "../src/state.ts";
import type { Commit } from "./helpers/reviewScenario.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { tmpDir } from "./helpers/tmp.ts";

const text = (...lines: string[]): string => (lines.length > 0 ? `${lines.join("\n")}\n` : "");

const blobAt = (pr: Pr, rev: string, path: string): string =>
  git(pr.root, "rev-parse", `${rev}:${path}`);

/** Commits `commits` on `from`, one after another: what the PR's branch is after a rewrite. */
const rewrite = (pr: Pr, from: string, ...commits: Commit[]): string[] => {
  git(pr.root, "checkout", "-q", "--detach", from);
  return commits.map((files, i) => pr.commit(files, `r${String(i)}`));
};

const carry = async (s: Session, isAll = true): Promise<Session> => {
  const plan = await planCarryOver(s, { online: false, shallow: false });
  assert.ok(plan, "a carry-over is planned");
  assert.equal((await applyCarryOver(s, plan)).applied, true);
  assert.equal((await strandedRevisions(s)).length === 0, isAll);
  assert.equal(await noteOpened(s), true);
  return s;
};

/** What is asked for (a file All changes does not list is "gone"): per file, the kind, first line and number left of each item. */
const asked = async (s: Session): Promise<string[]> =>
  (await signalOf(s)).entries.flatMap(({ path, headPath, items }) =>
    items.map(
      ({ kind, firstLine, left }) =>
        `${path}${headPath === null ? " (gone)" : ""}: ${kind} ${String(left)} ${firstLine}`,
    ),
  );

const tick = async (
  s: Session,
  lines?: [number, number][],
  which: (item: RemovalItem) => boolean = () => true,
): Promise<void> => {
  const { entries } = await signalOf(s);
  const entry = entries.find(({ items }) => items.some(which))!;
  const { id, version, done, kind, placements } = entry.items.find(which)!;
  await applyReviewWrite(s, {
    scope: "head",
    expectedBase: s.base,
    expectedHead: s.head,
    changes: [],
    items: [
      {
        fileId: entry.fileId,
        id,
        version,
        done,
        ...(lines ? { lines } : {}),
        ...(kind === "back" || kind === "check" ? { at: placements[0]!.key } : {}),
      },
    ],
    mode: "shown",
  });
};

/** The PR of `oids` in a clone that has nothing else but the commits `also`. */
const inFreshClone = (t: TestContext, pr: Pr, oids: string[], ...also: string[]): Session => {
  const dir = `${tmpDir(t, "purr-fresh-")}/clone`;
  git(pr.root, "branch", "-f", "fresh", oids.at(-1)!);
  git(pr.root, "tag", "-f", "fresh-base", oids[0]!);
  git(pr.root, "clone", "-q", "--no-local", "--single-branch", "-b", "fresh", pr.root, dir);
  git(dir, "fetch", "-q", pr.root, oids[0]!, ...also);
  return sessionFor(dir, oids, pr.state);
};

void test("a force-push that drops reviewed lines asks for them, and ends the PR there", async (t) => {
  const pr = setup(t, "purr-plan-drop-");
  const base = pr.commit({ f: text("top", "end"), g: "x\n" }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "const two = 2;", "end"), g: "y\n" });
  await pr.check(pr.at([base, c1]), "f");
  // From a purr that did not note the base: a review in All changes was compared with it.
  delete pr.state.bases;
  const [head] = rewrite(pr, base, { f: text("top", "const two = 2;", "end"), g: "y\n" });
  const s = await carry(pr.at([base, head!]));
  assert.deepEqual(await asked(s), ["f: removed 1 const one = 1;"]);
  assert.deepEqual(
    pr.state.saved?.map((saved) => [saved.after.lines, saved.base]),
    [[[[2, 2]], blobAt(pr, base, "f")]],
  );
  assert.equal(pr.state.versions?.length, 2);
  await tick(s);
  assert.deepEqual(await asked(s), []);
  assert.equal(await unplacedReviewCount(s), 0);
  // Nothing of the file is left in the PR.
  const [other] = rewrite(pr, base, { g: "y\n" });
  const next = await carry(pr.at([base, other!]));
  assert.deepEqual(await asked(next), ["f (gone): removed 1 const two = 2;"]);
});

void test("what was reviewed before the force-push is counted apart from what a push takes since", async (t) => {
  const pr = setup(t, "purr-plan-counted-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "const two = 2;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const [head] = rewrite(pr, base, { f: text("top", "const two = 2;", "end") });
  await carry(pr.at([base, head!]));
  const next = pr.commit({ f: text("top", "end") });
  const { entries } = await signalOf(pr.at([base, head!, next]));
  assert.deepEqual(
    entries.map(({ lines, linesBeforeForcePush }) => [lines, linesBeforeForcePush]),
    [[2, 1]],
  );
});

void test("a file that went with the force-push is gone, and a new one of its name is another", async (t) => {
  const pr = setup(t, "purr-plan-gone-");
  const base = pr.commit({ g: "x\n" }, "base");
  const c1 = pr.commit({ f: text("const one = 1;", "const two = 2;"), g: "y\n" });
  await pr.check(pr.at([base, c1]), "f");
  const [without] = rewrite(pr, base, { g: "y\n" });
  const s = await carry(pr.at([base, without!]));
  assert.deepEqual(await asked(s), ["f (gone): removed 2 const one = 1;"]);
  await tick(s, [[1, 1]]);
  // The tick goes on with its line, and leaves no trace of its own.
  const [again] = rewrite(pr, base, { g: "z\n", f: text("const new = 1;") });
  const next = await carry(pr.at([base, again!]));
  assert.deepEqual(await asked(next), ["f (gone): removed 1 const two = 2;"]);
  assert.deepEqual(pr.state.marks, []);
  assert.equal((await readCoverage(next, undefined, "shown")).coverage.get("f")?.covered ?? 0, 0);
  await tick(next);
  const [last] = rewrite(pr, base, { g: "w\n" });
  const end = await carry(pr.at([base, last!]));
  assert.deepEqual(await asked(end), []);
  assert.deepEqual([pr.state.saved, pr.state.versions], [[], []]);
});

void test("a reviewed deletion is still one when its file goes and is restored as in the base", async (t) => {
  const pr = setup(t, "purr-plan-restored-");
  const base = pr.commit({ f: text("guard();", "run();") }, "base");
  const c1 = pr.commit({ f: text("run();") });
  await pr.check(pr.at([base, c1]), "f");
  const [without] = rewrite(pr, base, { f: null });
  const s = await carry(pr.at([base, without!]));
  assert.deepEqual(await asked(s), []);
  const back = pr.commit({ f: text("guard();", "run();") });
  assert.deepEqual(await asked(pr.at([base, without!, back])), ["f (gone): back 1 guard();"]);
});

void test("what was reviewed as removed commit by commit is not asked for after a squash", async (t) => {
  const pr = setup(t, "purr-plan-squash-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "const two = 2;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const c2 = pr.commit({ f: text("top", "const uno = 1;", "const two = 2;", "end") });
  await pr.check(pr.at([base, c1, c2]), "f", c2);
  const c3 = pr.commit({ f: text("top", "const uno = 1;", "end") });
  assert.deepEqual(await asked(pr.at([base, c1, c2, c3])), ["f: removed 1 const two = 2;"]);
  const [squashed] = rewrite(pr, base, { f: text("top", "const uno = 1;", "end") });
  const s = await carry(pr.at([base, squashed!]));
  assert.deepEqual(await asked(s), ["f: removed 1 const two = 2;"]);
});

void test("a line reviewed in a commit that was split is asked for when it goes", async (t) => {
  const pr = setup(t, "purr-plan-split-");
  const base = pr.commit({ f: text("run();"), g: "x\n" }, "base");
  const c1 = pr.commit({ f: text("guard();", "run();"), g: "y\n" }, "feature");
  await pr.check(pr.at([base, c1]), "f", c1);
  git(pr.root, "checkout", "-q", "--detach", base);
  const first = pr.commit({ g: "y\n" }, "feature");
  const second = pr.commit({ f: text("guard();", "run();") }, "rest");
  const s = await carry(pr.at([base, first, second]));
  assert.deepEqual(await asked(s), []);
  const last = pr.commit({ f: text("run();") });
  assert.deepEqual(await asked(pr.at([base, first, second, last])), [
    "f (gone): removed 1 guard();",
  ]);
});

void test("the base the review was made over decides what the new one brought", async (t) => {
  const pr = setup(t, "purr-plan-stacked-");
  const root = pr.commit({ f: text("run();") }, "root");
  const base = pr.commit({ f: text("guard(user);", "run();") }, "lower");
  const c1 = pr.commit({ f: text("run();"), g: "x\n" });
  await pr.check(pr.at([base, c1]), "f", c1);
  const [lower, head] = rewrite(pr, root, { f: text("guard(admin);", "run();") }, { g: "x\n" });
  const s = await carry(pr.at([lower!, head!]));
  assert.deepEqual(await asked(s), ["f (gone): check 1 guard(user);"]);
  assert.equal(pr.state.saved?.[0]?.base, blobAt(pr, base, "f"));
});

void test("a force-push taken back leaves reviews of one commit from both sides of it, each compared as its own", async (t) => {
  const pr = setup(t, "purr-plan-takenback-");
  const before = text("guard();", "run();");
  const base = pr.commit({ a: before, b: before }, "base");
  const c1 = pr.commit({ a: text("run();"), b: text("run();") });
  await pr.check(pr.at([base, c1]), "a");
  const [other] = rewrite(pr, base, { a: text("guard();", "run();", "x();"), b: text("run();") });
  assert.deepEqual(await asked(await carry(pr.at([base, other!]))), ["a: back 1 guard();"]);
  git(pr.root, "checkout", "-q", "--detach", c1);
  await carry(pr.at([base, c1]));
  await pr.check(pr.at([base, c1]), "b");
  const again = text("guard();", "run();", "y();");
  const c2 = pr.commit({ a: again, b: again });
  assert.deepEqual(await asked(pr.at([base, c1, c2])), [
    "a: back 1 guard();",
    "b: back 1 guard();",
  ]);
});

void test("a tick undone while the rewrite is planned leaves its line asked for", async (t) => {
  const pr = setup(t, "purr-plan-undo-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const c2 = pr.commit({ f: text("top", "end", "more();") });
  await tick(pr.at([base, c1, c2]));
  const [head] = rewrite(pr, base, { f: text("top", "end", "more();", "last();") });
  const s = pr.at([base, head!]);
  const plan = await planCarryOver(s, { online: false, shallow: false });
  await undoReviewWrite(s, undefined, "shown");
  const result = await applyCarryOver(s, plan!);
  assert.deepEqual([result.applied, result.moved], [false, true]);
  assert.equal(pr.state.saved, undefined);
  await carry(s);
  assert.deepEqual(await asked(s), ["f: removed 1 const one = 1;"]);
});

void test("two rewrites, the second read by a clone that has nothing of before", async (t) => {
  const pr = setup(t, "purr-plan-twice-");
  const base = pr.commit({ f: text("guard();", "run();", "end") }, "base");
  const c1 = pr.commit({ f: text("run();", "const one = 1;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const [once] = rewrite(pr, base, { f: text("run();", "end") });
  assert.deepEqual(await asked(await carry(pr.at([base, once!]))), ["f: removed 1 const one = 1;"]);
  const [newBase, twice] = rewrite(
    pr,
    base,
    { f: text("guard();", "run();", "end", "// of the base") },
    { f: text("guard();", "run();", "end", "// of the base", "more();") },
  );
  const s = await carry(inFreshClone(t, pr, [newBase!, twice!], once!));
  assert.deepEqual((await asked(s)).toSorted(), [
    "f: back 1 guard();",
    "f: removed 1 const one = 1;",
  ]);
});

void test("without the commits of before, a removal reviewed in that version settles its line", async (t) => {
  const pr = setup(t, "purr-plan-content-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "const two = 2;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const [once] = rewrite(pr, base, { f: text("top", "end", "more();") });
  const first = await carry(pr.at([base, once!]));
  await tick(first, [[1, 1]]);
  const [twice] = rewrite(pr, base, { f: text("top", "end", "more();", "last();") });
  const s = await carry(inFreshClone(t, pr, [base, twice!]), false);
  assert.deepEqual(await asked(s), ["f: removed 1 const two = 2;"]);
});

void test("a line that is back with one rewrite is asked for when the next takes it again", async (t) => {
  const pr = setup(t, "purr-plan-again-");
  const base = pr.commit({ f: text("run();"), g: "x\n" }, "base");
  const c1 = pr.commit({ f: text("guard();", "run();") });
  await pr.check(pr.at([base, c1]), "f");
  const [gone] = rewrite(pr, base, { g: "y\n" });
  await carry(pr.at([base, gone!]));
  const [back] = rewrite(pr, base, { f: text("guard();", "run();"), g: "z\n" });
  assert.deepEqual(await asked(await carry(pr.at([base, back!]))), []);
  const [again] = rewrite(pr, base, { g: "w\n" });
  assert.deepEqual(await asked(await carry(pr.at([base, again!]))), [
    "f (gone): removed 1 guard();",
  ]);
});

void test("a reset forgets what rewrites left of the file, and its Undo brings it back", async (t) => {
  const pr = setup(t, "purr-plan-reset-");
  const base = pr.commit({ f: text("top", "end"), g: text("top", "end") }, "base");
  const lines = text("top", "const one = 1;", "end");
  const c1 = pr.commit({ f: lines, g: lines });
  for (const path of ["f", "g"]) await pr.check(pr.at([base, c1]), path);
  const without = text("top", "end", "more();");
  const [head] = rewrite(pr, base, { f: without, g: without });
  const s = await carry(pr.at([base, head!]));
  const both = ["f: removed 1 const one = 1;", "g: removed 1 const one = 1;"];
  assert.deepEqual(await asked(s), both);
  const reset = async (path: string): Promise<void> => {
    await applyReviewWrite(s, {
      scope: "head",
      changes: [],
      files: [{ path, reviewed: false }],
      mode: "shown",
    });
  };
  const { versions } = pr.state;
  await reset("f");
  assert.deepEqual(await asked(s), both.slice(1));
  assert.deepEqual(pr.state.versions, versions);
  await reset("g");
  assert.deepEqual([pr.state.saved, pr.state.versions], [[], []]);
  await undoReviewWrite(s, undefined, "shown");
  assert.deepEqual(await asked(s), both.slice(1));
  await undoReviewWrite(s, undefined, "shown");
  assert.deepEqual(await asked(s), both);
});

void test("one version reviewed against two others is kept with each", async (t) => {
  const pr = setup(t, "purr-plan-pairs-");
  const base = pr.commit({ f: text("a();", "run();", "end") }, "base");
  const c1 = pr.commit({ f: text("a();", "b();", "run();", "end") });
  const c2 = pr.commit({ f: text("run();", "end", "more();") });
  await pr.check(pr.at([base, c1, c2]), "f", c2);
  await pr.check(pr.at([base, c1, c2]), "f");
  const [head] = rewrite(pr, base, { f: text("a();", "b();", "run();", "end") });
  const s = await carry(pr.at([base, head!]));
  assert.equal(pr.state.saved?.length, 2);
  assert.deepEqual((await asked(s)).toSorted(), ["f: back 2 a();", "f: removed 1 more();"]);
});

void test("a review git can no longer read is said to be one, reviewed as one thing, and tried again", async (t) => {
  const pr = setup(t, "purr-plan-unread-");
  const base = pr.commit({ f: text("top", "end"), g: "x\n" }, "base");
  const reviewed = text("top", "const one = 1;", "end");
  const c1 = pr.commit({ f: reviewed, g: reviewed, h: reviewed });
  for (const path of ["f", "h"]) await pr.check(pr.at([base, c1]), path);
  const [head] = rewrite(pr, base, { f: text("top", "end", "more();"), g: "y\n" });
  const fresh = inFreshClone(t, pr, [base, head!]);
  assert.deepEqual(await asked(fresh), [], "not before it was tried");
  await carry(fresh, false);
  const both = ["f: unread 1 ", "h (gone): unread 1 "];
  assert.deepEqual(await asked(fresh), both);
  assert.deepEqual((await signalOf(fresh)).outstanding.get("f"), 1);
  // The gone one by its item, the listed one with its file.
  await tick(fresh, undefined, ({ placements }) => placements[0]!.owner === null);
  assert.deepEqual(await asked(fresh), both.slice(1));
  await undoReviewWrite(fresh, undefined, "shown");
  assert.deepEqual(await asked(fresh), both);
  await pr.check(fresh, "f");
  assert.equal((await readCoverage(fresh, undefined, "shown")).coverage.get("f")?.reviewed, true);
  assert.deepEqual(await asked(fresh), both.slice(1));
  await tick(fresh);
  assert.equal(
    undoTop(reviewKey(fresh))?.label,
    "Marked lines that could not be compared reviewed",
  );
  assert.deepEqual(await asked(fresh), []);
  // The old commits can be read again: what is found then is asked for all the same.
  pr.state.carryOvers = [];
  const found = await carry(pr.at([base, head!]));
  assert.deepEqual(await asked(found), ["f: removed 1 const one = 1;", "h (gone): removed 3 top"]);
});

void test("a saved review whose version is nowhere is said to be unread", async (t) => {
  const pr = setup(t, "purr-plan-noversion-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const [head] = rewrite(pr, base, { f: text("top", "end", "more();") });
  await carry(pr.at([base, head!]));
  const { versions } = pr.state;
  pr.state.versions = [];
  const fresh = inFreshClone(t, pr, [base, head!]);
  assert.deepEqual(await asked(fresh), ["f: unread 1 "]);
  await tick(fresh);
  assert.deepEqual(await asked(fresh), []);
  await undoReviewWrite(fresh, undefined, "shown");
  assert.deepEqual(await asked(fresh), ["f: unread 1 "]);
  await tick(fresh);
  const [next] = rewrite(pr, base, { f: text("top", "end", "last();") });
  assert.deepEqual(await asked(await carry(inFreshClone(t, pr, [base, next!]))), []);
  pr.state.versions = versions;
  const again = inFreshClone(t, pr, [base, next!]);
  assert.deepEqual(await asked(again), ["f: removed 1 const one = 1;"]);
});

void test("a gone file whose version git lost stays as it was reviewed, and is said to be unread", async (t) => {
  const pr = setup(t, "purr-plan-lostblob-");
  const base = pr.commit({ g: "x\n" }, "base");
  const c1 = pr.commit({ f: text("const one = 1;"), g: "y\n" });
  await pr.check(pr.at([base, c1]), "f");
  const { marks } = pr.state;
  const blob = blobAt(pr, c1, "f");
  const [head] = rewrite(pr, base, { g: "y\n" });
  rmSync(`${pr.root}/.git/objects/${blob.slice(0, 2)}/${blob.slice(2)}`, { force: true });
  const s = await carry(pr.at([base, head!]), false);
  assert.deepEqual(pr.state.marks, marks);
  assert.deepEqual(await asked(s), ["f (gone): unread 1 "]);
});

void test("a removal reviewed in a file that is gone answers for no line of a new one of its name", async (t) => {
  const pr = setup(t, "purr-plan-namesake-");
  const base = pr.commit({ g: "x\n" }, "base");
  const lines = text("const one = 1;", "const two = 2;");
  const c1 = pr.commit({ f: lines, g: "y\n" });
  await pr.check(pr.at([base, c1]), "f");
  const [without] = rewrite(pr, base, { g: "y\n" });
  await tick(await carry(pr.at([base, without!])));
  const again = pr.commit({ f: lines });
  await pr.check(pr.at([base, without!, again]), "f");
  const last = pr.commit({ f: text("const two = 2;") });
  const s = pr.at([base, without!, again, last]);
  assert.deepEqual(await asked(s), ["f: removed 1 const one = 1;"]);
  // Nor in the commit that removed it.
  await resolve(s, last);
  const { coverage } = await readCoverage(s, last, "shown");
  assert.equal(coverage.get("f")?.covered, 0);
});

void test("the bases kept are those of the heads that are", async (t) => {
  const pr = setup(t, "purr-plan-bases-");
  const base = pr.commit({ g: "x\n" }, "base");
  const c1 = pr.commit({ f: text("const one = 1;") });
  pr.state.bases = { ["d".repeat(40)]: base };
  await pr.check(pr.at([base, c1]), "f");
  assert.deepEqual(pr.state.bases, { [c1]: base });
});

void test("a removal reviewed in a later version than the line was settles it, with a rewrite or none", async (t) => {
  const pr = setup(t, "purr-plan-later-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const c2 = pr.commit({ f: text("top", "const one = 1;", "end", "more();") });
  await pr.check(pr.at([base, c1, c2]), "f", c2);
  const c3 = pr.commit({ f: text("top", "end", "more();") });
  await pr.check(pr.at([base, c1, c2, c3]), "f", c3);
  assert.deepEqual(await asked(pr.at([base, c1, c2, c3])), []);
  const [head] = rewrite(pr, base, { f: text("top", "end", "more();", "last();") });
  assert.deepEqual(await asked(await carry(pr.at([base, head!]))), []);
});

void test("a removal reviewed once settles every review of its line", async (t) => {
  const pr = setup(t, "purr-plan-copies-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const c2 = pr.commit({ f: text("top", "const one = 1;", "end", "more();") });
  await pr.check(pr.at([base, c1, c2]), "f");
  const c3 = pr.commit({ f: text("top", "end", "more();") });
  const s = pr.at([base, c1, c2, c3]);
  assert.deepEqual(await asked(s), ["f: removed 1 const one = 1;"]);
  await tick(s);
  const [head] = rewrite(pr, base, { f: text("top", "end", "more();", "last();") });
  assert.deepEqual(await asked(await carry(pr.at([base, head!]))), []);
});

void test("a removal reviewed in one file settles nothing of another that had the same code", async (t) => {
  const pr = setup(t, "purr-plan-twins-");
  const base = pr.commit({ f: text("top", "end"), g: text("top", "end") }, "base");
  const lines = text("top", "const one = 1;", "end");
  const c1 = pr.commit({ f: lines, g: lines });
  for (const path of ["f", "g"]) await pr.check(pr.at([base, c1]), path);
  const without = text("top", "end", "more();");
  const c2 = pr.commit({ g: without });
  await tick(pr.at([base, c1, c2]));
  const [head] = rewrite(pr, base, { f: without, g: without });
  assert.deepEqual(await asked(await carry(pr.at([base, head!]))), ["f: removed 1 const one = 1;"]);
});

void test("a file renamed before the rewrite is found by its last name", async (t) => {
  const pr = setup(t, "purr-plan-renamed-");
  const base = pr.commit({ g: "x\n" }, "base");
  const old = Array.from({ length: 12 }, (_, i) => `old${String(i)}();`);
  const c1 = pr.commit({ f: text(...old) });
  await pr.check(pr.at([base, c1]), "f");
  pr.commit({ f: null, h: text(...old) });
  const c3 = pr.commit({ h: text(...old, "tail();") });
  pr.state.heads = [c3, ...(pr.state.heads ?? [])];
  const [head] = rewrite(pr, base, { h: text("new1();", "new2();", "new3();", old[0]!) });
  const { entries } = await signalOf(await carry(pr.at([base, head!])));
  assert.deepEqual(
    entries.map(({ headPath, lines }) => [headPath, lines]),
    [["h", 11]],
  );
});

void test("two files that had one name are two when both are gone", async (t) => {
  const pr = setup(t, "purr-plan-samename-");
  const base = pr.commit({ g: "x\n" }, "base");
  const c1 = pr.commit({ f: text("const one = 1;") });
  await pr.check(pr.at([base, c1]), "f");
  const c2 = pr.commit({ f: null, g: "y\n" });
  const c3 = pr.commit({ f: text("function other() {}") });
  await pr.check(pr.at([base, c1, c2, c3]), "f");
  const [head] = rewrite(pr, base, { g: "z\n" });
  const { entries } = await signalOf(await carry(pr.at([base, head!])));
  assert.deepEqual(
    entries.map(({ path, lines }) => [path, lines]),
    [
      ["f", 1],
      ["f", 1],
    ],
  );
  assert.equal(new Set(entries.map(({ fileId }) => fileId)).size, 2);
});

void test("a rewrite of the last commit alone keeps what an earlier one left", async (t) => {
  const pr = setup(t, "purr-plan-last-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const [first] = rewrite(pr, base, { f: text("top", "end", "more();") });
  await carry(pr.at([base, first!]));
  const second = pr.commit({ g: text("const two = 2;") });
  await pr.check(pr.at([base, first!, second]), "g");
  const [other] = rewrite(pr, first!, { g: text("const three = 3;") });
  const s = await carry(pr.at([base, first!, other!]));
  assert.deepEqual(await asked(s), ["f: removed 1 const one = 1;", "g: removed 1 const two = 2;"]);
});

void test("a tick on a file that is gone settles nothing of a later one with its name and contents", async (t) => {
  const pr = setup(t, "purr-plan-samecontents-");
  const base = pr.commit({ g: "x\n" }, "base");
  const lines = text("const one = 1;");
  const c1 = pr.commit({ f: lines, g: "y\n" });
  await pr.check(pr.at([base, c1]), "f");
  const [without] = rewrite(pr, base, { g: "y\n" });
  await tick(await carry(pr.at([base, without!])));
  const again = pr.commit({ f: lines });
  await pr.check(pr.at([base, without!, again]), "f");
  const [last] = rewrite(pr, base, { g: "z\n" });
  const s = pr.at([base, last!]);
  assert.deepEqual(await asked(await carry(s)), ["f (gone): removed 1 const one = 1;"]);
});

void test("without the commits of before, a removal reviewed in another file of the name settles nothing", async (t) => {
  const pr = setup(t, "purr-plan-earlier-");
  const base = pr.commit({ g: "x\n" }, "base");
  const lines = text("const one = 1;", "const two = 2;");
  const c1 = pr.commit({ f: lines });
  await pr.check(pr.at([base, c1]), "f");
  const once = rewrite(
    pr,
    base,
    { f: lines, g: "y\n" },
    { f: null },
    { f: text("const two = 2;") },
  );
  const first = await carry(pr.at([base, ...once]));
  const removed = ["f: removed 1 const one = 1;"];
  assert.deepEqual(await asked(first), removed);
  await pr.check(first, "f", once[1]);
  assert.deepEqual(await asked(first), removed);
  const [twice] = rewrite(pr, base, { f: text("const two = 2;"), g: "z\n" });
  const s = inFreshClone(t, pr, [base, twice!]);
  await carry(s, false);
  assert.ok((await asked(s)).includes(removed[0]!));
});

/** The PR rewritten on another base, its reviews from a purr that did not note the first one. */
const onBaseUnknown = async (
  t: TestContext,
  versions: Record<"base" | "first" | "reviewed" | "newBase" | "head", string>,
): Promise<string[]> => {
  const pr = setup(t, "purr-plan-unknownbase-");
  const root = pr.commit({ g: "x\n" }, "root");
  const base = pr.commit({ f: versions.base }, "lower");
  const c1 = pr.commit({ f: versions.first });
  const c2 = pr.commit({ f: versions.reviewed });
  await pr.check(pr.at([base, c1, c2]), "f", c2);
  delete pr.state.bases;
  const [lower, head] = rewrite(pr, root, { f: versions.newBase }, { f: versions.head });
  return asked(await carry(pr.at([lower!, head!])));
};

void test("with the base unknown, a rewrite of the new one is asked for when head has a part of it", async (t) => {
  const items = await onBaseUnknown(t, {
    base: text("guard(user);", "middle();", "run();"),
    first: text("guard(user);", "run();"),
    reviewed: text("run();"),
    newBase: text("guard(admin);", "middle();", "run();"),
    head: text("guard(admin);", "run();"),
  });
  assert.deepEqual(items, ["f: check 1 guard(user);"]);
});

void test("with the base unknown, a rewrite of the new one is asked for wherever it put it", async (t) => {
  const items = await onBaseUnknown(t, {
    base: text("guard(user);", "run();"),
    first: text("guard(user);", "log();", "run();"),
    reviewed: text("log();", "run();"),
    newBase: text("log();", "guard(admin);", "run();"),
    head: text("log();", "guard(admin);", "run();", "more();"),
  });
  assert.deepEqual(items, ["f: check 1 guard(user);"]);
});

void test("a removal whose review is undone while the rewrite is planned is planned again", async (t) => {
  const pr = setup(t, "purr-plan-undoremoval-");
  const base = pr.commit({ g: "x\n" }, "base");
  const c1 = pr.commit({ f: text("guard();"), g: "y\n" }, "feature");
  await pr.check(pr.at([base, c1]), "f", c1);
  const c2 = pr.commit({ f: null }, "drop");
  await pr.check(pr.at([base, c1, c2]), "f", c2);
  git(pr.root, "checkout", "-q", "--detach", base);
  const first = pr.commit({ g: "y\n" }, "feature");
  const second = pr.commit({ f: text("guard();") }, "rest");
  const third = pr.commit({ f: null }, "drop");
  const s = pr.at([base, first, second, third]);
  const plan = await planCarryOver(s, { online: false, shallow: false });
  assert.equal(plan?.saved, undefined);
  await undoReviewWrite(s, undefined, "shown");
  assert.equal((await applyCarryOver(s, plan!)).moved, true);
  assert.deepEqual(await asked(await carry(s)), ["f (gone): removed 1 guard();"]);
});

/** A stacked PR whose reviewed deletion went with its file, which neither it nor its base had for a push. */
const withLostDeletion = async (
  t: TestContext,
): Promise<{ pr: Pr; root: string; base: string; without: string }> => {
  const pr = setup(t, "purr-plan-returned-");
  const root = pr.commit({ g: "x\n" }, "root");
  const lines = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const base = pr.commit({ f: text("guard();", ...lines) }, "lower");
  const c1 = pr.commit({ f: text(...lines), h: "x\n" });
  await pr.check(pr.at([base, c1]), "f");
  const [without] = rewrite(pr, root, { h: "x\n" });
  assert.deepEqual(await asked(await carry(pr.at([root, without!]))), []);
  return { pr, root, base, without: without! };
};

void test("a reviewed deletion is back when a rewrite brings its file back with the base", async (t) => {
  const { pr, root, base } = await withLostDeletion(t);
  const [head] = rewrite(pr, base, { h: "x\n" });
  const s = await carry(pr.at([base, head!]));
  assert.deepEqual(await asked(s), ["f (gone): back 1 guard();"]);
  assert.equal((await readCoverage(s, undefined, "shown")).coverage.get("f")?.covered ?? 0, 0);
  // Gone again there is nothing to look at.
  const [again] = rewrite(pr, root, { h: "y\n" });
  assert.deepEqual(await asked(await carry(pr.at([root, again!]))), []);
  const [last] = rewrite(pr, base, { h: "z\n" });
  const end = await carry(pr.at([base, last!]));
  assert.deepEqual(await asked(end), ["f (gone): back 1 guard();"]);
  await tick(end);
  assert.deepEqual(await asked(end), []);
});

void test("a reviewed deletion is back when a push brings its file back, and stays with the file when it is renamed", async (t) => {
  const { pr, root, base, without } = await withLostDeletion(t);
  const f = git(pr.root, "show", `${base}:f`);
  git(pr.root, "checkout", "-q", "--detach", without);
  const back = pr.commit({ f: `${f}\n` });
  assert.deepEqual(await asked(pr.at([root, without, back])), ["f: back 1 guard();"]);
  const renamed = pr.commit({ f: null, renamed: `${f}\n` });
  const where = async (at: Session): Promise<unknown[]> =>
    (await signalOf(at)).entries.map(({ headPath, items }) => [headPath, items[0]!.kind]);
  assert.deepEqual(await where(pr.at([root, without, back, renamed])), [["renamed", "back"]]);
  pr.state.heads = [renamed, ...(pr.state.heads ?? [])];
  const [squashed] = rewrite(pr, root, { h: "z\n", renamed: `${f}\n` });
  assert.deepEqual(await where(await carry(pr.at([root, squashed!]))), [["renamed", "back"]]);
});

void test("a file that a carry-over of saved lines alone finds changed is told of", async (t) => {
  const pr = setup(t, "purr-plan-savedonly-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const [once] = rewrite(pr, base, { f: text("top", "end", "more();") });
  await carry(pr.at([base, once!]));
  const [twice] = rewrite(pr, base, { f: text("top", "end", "more();", "last();") });
  const s = inFreshClone(t, pr, [base, twice!]);
  await pr.check(s, "f");
  const isReviewed = async (): Promise<boolean | undefined> =>
    (await readCoverage(s, undefined, "shown")).coverage.get("f")?.reviewed;
  assert.equal(await isReviewed(), true);
  const plan = await planCarryOver(s, { online: false, shallow: false });
  const result = await applyCarryOver(s, plan!);
  assert.equal(await isReviewed(), false);
  assert.equal(result.changed, true);
  assert.deepEqual(
    result.headChanges.map(({ path }) => path),
    ["f"],
  );
});

void test("a removal ticked, then taken back by a push, is asked for when a rewrite makes it again", async (t) => {
  const pr = setup(t, "purr-plan-tickedagain-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const [once] = rewrite(pr, base, { f: text("top", "end", "more();") });
  await tick(await carry(pr.at([base, once!])));
  const back = pr.commit({ f: text("top", "const one = 1;", "end") });
  pr.state.heads = [back, ...(pr.state.heads ?? [])];
  const [twice] = rewrite(pr, base, { f: text("top", "end", "more();", "last();") });
  assert.deepEqual(await asked(await carry(pr.at([base, twice!]))), [
    "f: removed 1 const one = 1;",
  ]);
});

/** A file that went and is back under another name, as `next` reads the PR of now. */
const returnedRenamed = async (
  t: TestContext,
  next: (pr: Pr, oids: string[]) => Session,
  isAll: boolean,
): Promise<void> => {
  const pr = setup(t, "purr-plan-bothsides-");
  const root = pr.commit({ g: "x\n" }, "root");
  const lines = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const base = pr.commit({ f: text("guard();", ...lines) }, "lower");
  const c1 = pr.commit({ f: text(...lines, "const one = 1;") });
  await pr.check(pr.at([base, c1]), "f");
  const [without] = rewrite(pr, root, { h: "x\n" });
  await carry(pr.at([root, without!]));
  // The PR of the next push has the file under another name only.
  const old = text("guard();", ...lines);
  const [renamed] = rewrite(pr, base, { f: null, renamed: old });
  const places = async (s: Session): Promise<unknown[]> =>
    (await signalOf(s)).entries.flatMap(({ headPath, items }) =>
      items.map(({ kind, firstLine }) => [headPath, kind, firstLine]),
    );
  const both = [
    [null, "removed", "const one = 1;"],
    ["renamed", "back", "guard();"],
  ];
  const sorted = (xs: unknown[]): string[] => xs.map((x) => JSON.stringify(x)).toSorted();
  assert.deepEqual(
    sorted(await places(await carry(next(pr, [base, renamed!]), isAll))),
    sorted(both),
  );
  const [again] = rewrite(pr, base, { f: null, renamed: old, h: "y\n" });
  assert.deepEqual(
    sorted(await places(await carry(next(pr, [base, again!]), isAll))),
    sorted(both),
  );
  const ids = (pr.state.saved ?? []).map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length);
};

void test("of a file that went and is back, what was added stays with the one that went", async (t) => {
  await returnedRenamed(t, (pr, oids) => pr.at(oids), true);
});

void test("a file that went is found back without the commits of before", async (t) => {
  await returnedRenamed(t, (pr, oids) => inFreshClone(t, pr, oids), true);
});

void test("a review of a file that is still gone stays whole", async (t) => {
  const pr = setup(t, "purr-plan-stillgone-");
  const root = pr.commit({ g: "x\n" }, "root");
  const base = pr.commit({ f: text("guard();", "run();") }, "lower");
  const c1 = pr.commit({ f: text("run();", "const one = 1;") });
  await pr.check(pr.at([base, c1]), "f");
  const [once] = rewrite(pr, root, { h: "x\n" });
  await carry(pr.at([root, once!]));
  const [first] = pr.state.saved!;
  const [twice] = rewrite(pr, root, { h: "y\n" });
  await carry(pr.at([root, twice!]));
  assert.deepEqual(pr.state.saved, [{ ...first!, markedAt: twice! }]);
});

void test("with the base unknown, a line it shares with a first commit is asked for when head has it", async (t) => {
  const pr = setup(t, "purr-plan-unknownshared-");
  const root = pr.commit({ g: "x\n" }, "root");
  const base = pr.commit({ f: text("guard(user);", "run();") }, "lower");
  const c1 = pr.commit({ f: text("guard(user);", "guard(admin);", "run();") });
  const c2 = pr.commit({ f: text("run();") });
  await applyReviewWrite(pr.at([base, c1, c2]), {
    scope: c2,
    expectedHead: c2,
    changes: [{ path: "f", side: "LEFT", start: 1, end: 1, on: true }],
    mode: "shown",
  });
  delete pr.state.bases;
  const [lower, head] = rewrite(pr, root, { f: text("guard(admin);", "run();") }, { g: "y\n" });
  assert.deepEqual(await asked(await carry(pr.at([lower!, head!]))), [
    "f (gone): check 1 guard(user);",
  ]);
});

/** Where each entry's file is now, and what is asked of it. */
/** `body` with more in it: only its name says that it is the same file. */
const edited = (body: string): string => `${body}more();\n`;

/** The other files that `saved` notes, without the names to look for. */
const filesNoted = ({ returned = [] }: SavedReview): ReturnedFile[] =>
  returned.filter((file) => !isLost(file));

const places = async (s: Session): Promise<unknown[]> =>
  (await signalOf(s)).entries.map(({ headPath, atHead, items }) => [
    headPath ?? atHead?.path,
    items[0]!.kind,
  ]);

void test("a new file with the old name of one that is back takes nothing from it", async (t) => {
  const { pr, root, base, without } = await withLostDeletion(t);
  const f = `${git(pr.root, "show", `${base}:f`)}\n`;
  const unrelated = text("unrelated();");
  git(pr.root, "checkout", "-q", "--detach", without);
  const pushed = [
    pr.commit({ f }),
    pr.commit({ f: null, renamed: f }),
    pr.commit({ f: unrelated }),
  ];
  const inRenamed = [["renamed", "back"]];
  assert.deepEqual(await places(pr.at([root, without, ...pushed])), inRenamed);
  pr.state.heads = [pushed[2]!, ...(pr.state.heads ?? [])];
  const [lower, head] = rewrite(pr, root, { renamed: f }, { f: unrelated, h: "y\n" });
  assert.deepEqual(await places(await carry(pr.at([lower!, head!]))), inRenamed);
});

void test("the file that a rewrite brought back is the first of its name that is still there", async (t) => {
  const { pr, root, base } = await withLostDeletion(t);
  const f = `${git(pr.root, "show", `${base}:f`)}\n`;
  const unrelated = text("unrelated();");
  const { saved } = pr.state;
  const after = async (from: string, ...commits: Commit[]): Promise<unknown[]> => {
    pr.state.saved = saved;
    // Without the commits of before, so that only those of now say which file it is.
    return places(await carry(inFreshClone(t, pr, [from, ...rewrite(pr, from, ...commits)])));
  };
  const inRenamed = [["renamed", "back"]];
  assert.deepEqual(await after(base, { f: null, renamed: f }, { f: unrelated }), inRenamed);
  assert.deepEqual(await after(root, { f }, { f: null, renamed: f }, { f: unrelated }), inRenamed);
  assert.deepEqual(await after(root, { f: unrelated }, { f: null, h: "x\n" }, { f }), [
    ["f", "back"],
  ]);
});

void test("a file that is back is followed through a merge that takes the base's copy of it", async (t) => {
  const { pr, root, base, without } = await withLostDeletion(t);
  const f = `${git(pr.root, "show", `${base}:f`)}\n`;
  git(pr.root, "checkout", "-q", "--detach", without);
  const back = pr.commit({ f });
  const renamed = pr.commit({ f: null, renamed: f });
  const [landed] = rewrite(pr, root, { renamed: `${f}more();\n` });
  git(pr.root, "checkout", "-q", "--detach", renamed);
  const tree = pr.commit({ renamed: `${f}more();\n` });
  const parents = ["-p", renamed, "-p", landed!];
  const merge = git(pr.root, "commit-tree", `${tree}^{tree}`, ...parents, "-m", "merge");
  const s = await pr.atResolved([landed!, without, back, renamed, merge]);
  assert.deepEqual(await places(s), [["renamed", "back"]]);
  pr.state.heads = [merge, ...(pr.state.heads ?? [])];
  const [head] = rewrite(pr, landed!, { h: "y\n" });
  assert.deepEqual(await places(await carry(pr.at([landed!, head!]))), [["renamed", "back"]]);
});

void test("a reset of a file that is back forgets what was deleted in it, and Undo brings that back", async (t) => {
  const pr = setup(t, "purr-plan-resetback-");
  const root = pr.commit({ g: "x\n" }, "root");
  const base = pr.commit({ f: text("guard();", "run();") }, "lower");
  const c1 = pr.commit({ f: text("run();", "const one = 1;") });
  await pr.check(pr.at([base, c1]), "f");
  const [without] = rewrite(pr, root, { h: "x\n" });
  await carry(pr.at([root, without!]));
  const back = pr.commit({ f: text("guard();", "run();") });
  const s = pr.at([root, without!, back]);
  const both = ["f (gone): removed 1 const one = 1;", "f: back 1 guard();"];
  assert.deepEqual((await asked(s)).toSorted(), both);
  const set = (reviewed: boolean): Promise<unknown> =>
    applyReviewWrite(s, {
      scope: "head",
      changes: [],
      files: [{ path: "f", reviewed }],
      mode: "shown",
    });
  await set(true);
  assert.deepEqual(await asked(s), both.slice(0, 1));
  await set(false);
  assert.deepEqual(await asked(s), both.slice(0, 1));
  await undoReviewWrite(s, undefined, "shown");
  await undoReviewWrite(s, undefined, "shown");
  assert.deepEqual((await asked(s)).toSorted(), both);
});

/** Runs `fn` with a git that fails when asked which blob `name` (`rev:path`) is. */
const withoutGit = async (t: TestContext, name: string, fn: () => Promise<void>): Promise<void> => {
  const bin = tmpDir(t, "purr-plan-git-");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const script = `#!/bin/sh
case "$*" in
  *--batch-check=*objecttype*)
    asked=$(cat)
    case "$asked" in *${name}*) exit 1 ;; esac
    printf '%s\\n' "$asked" | exec ${real} "$@" ;;
  *) exec ${real} "$@" ;;
esac
`;
  writeFileSync(`${bin}/git`, script, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before ?? ""}`;
  try {
    await fn();
  } finally {
    process.env.PATH = before;
  }
};

/** The versions of `withLostDeletion`'s file, and a commit on what the PR is then. */
const lostDeletion = async (
  t: TestContext,
): Promise<{ pr: Pr; root: string; base: string; without: string; f: string }> => {
  const at = await withLostDeletion(t);
  git(at.pr.root, "checkout", "-q", "--detach", at.without);
  return { ...at, f: `${git(at.pr.root, "show", `${at.base}:f`)}\n` };
};

void test("a file that is back is followed through a push nobody reviewed under", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const back = pr.commit({ f });
  const renamed = pr.commit({ f: null, renamed: f });
  noteHead(pr.at([root, without, back, renamed]));
  const [lower, head] = rewrite(pr, root, { renamed: f }, { h: "y\n" });
  assert.deepEqual(await places(await carry(pr.at([lower!, head!]))), [["renamed", "back"]]);
});

void test("only a PR with reviews has its heads noted, each once", async (t) => {
  const pr = setup(t, "purr-plan-noted-");
  const base = pr.commit({ f: text("top") }, "base");
  const c1 = pr.commit({ f: text("top", "one();") });
  noteHead(pr.at([base, c1]));
  assert.equal(pr.state.heads, undefined);
  await pr.check(pr.at([base, c1]), "f");
  const c2 = pr.commit({ g: "x\n" });
  const s = pr.at([base, c1, c2]);
  const { revision } = s.ledger;
  const { lastInteractionAt } = pr.state;
  noteHead(s);
  assert.deepEqual([pr.state.heads, pr.state.bases], [[c1, c2], { [c1]: base, [c2]: base }]);
  // Nobody did or sees anything by it.
  assert.deepEqual([s.ledger.revision, pr.state.lastInteractionAt], [revision, lastInteractionAt]);
  const { heads } = pr.state;
  noteHead(s);
  assert.equal(pr.state.heads, heads);
  // Nor does a session that a newer one replaced say what the PR is now.
  const late = pr.at([base, c1]);
  late.ledger.replace(s);
  noteHead(late);
  assert.equal(pr.state.heads, heads);
});

void test("a review made before the PR merged its base is compared with the base it had", async (t) => {
  const pr = setup(t, "purr-plan-mergedbase-");
  const base = pr.commit({ f: text("guard(user);", "run();"), g: "x\n" }, "base");
  const c1 = pr.commit({ f: text("run();"), h: "x\n" });
  await pr.check(pr.at([base, c1]), "f", c1);
  const [newBase] = rewrite(pr, base, { f: text("guard(admin);", "run();") });
  const tree = pr.commit({ h: "x\n" });
  const parents = ["-p", c1, "-p", newBase!];
  const merge = git(pr.root, "commit-tree", `${tree}^{tree}`, ...parents, "-m", "merge");
  await pr.check(await pr.atResolved([newBase!, c1, merge]), "h");
  const [head] = rewrite(pr, newBase!, { h: "x\n", k: "x\n" });
  const s = await carry(pr.at([newBase!, head!]));
  assert.deepEqual(await asked(s), ["f (gone): check 1 guard(user);"]);
});

void test("a line of one that went is asked of each file that had its name, and reviewed in each", async (t) => {
  const { pr, root, base, without } = await lostDeletion(t);
  const other = text("guard();", "other();");
  const pushed = [pr.commit({ f: other }), pr.commit({ f: null, elsewhere: other })];
  noteHead(pr.at([root, without, ...pushed]));
  const [alone] = rewrite(pr, root, { elsewhere: other });
  const s = await carry(pr.at([root, alone!]));
  assert.deepEqual(await places(s), [["elsewhere", "back"]]);
  await pr.check(s, "elsewhere");
  assert.deepEqual(await places(s), []);
  // It was another file: the one that went is as it was, with its line back.
  const [both] = rewrite(pr, base, { elsewhere: other });
  const now = await carry(pr.at([base, both!]));
  assert.deepEqual(await places(now), [["f", "back"]]);
  await tick(now);
  for (const h of ["1\n", "2\n"]) {
    const [next] = rewrite(pr, base, { elsewhere: other, h });
    assert.deepEqual(await places(await carry(pr.at([base, next!]))), []);
  }
});

void test("a line restored in another form is asked for though another file has it as it was", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const other = text("guard();", "other();");
  const pushed = [pr.commit({ f: other }), pr.commit({ f: null, elsewhere: other })];
  noteHead(pr.at([root, without, ...pushed]));
  const [alone] = rewrite(pr, root, { elsewhere: other });
  await pr.check(await carry(pr.at([root, alone!])), "elsewhere");
  const admin = f.replace("guard();", "guard(admin);");
  const [lower, head] = rewrite(pr, root, { f: admin }, { elsewhere: other });
  assert.deepEqual(await places(await carry(pr.at([lower!, head!]))), [["f", "check"]]);
});

void test("what was reviewed in two files that may be it is asked for in a third", async (t) => {
  const { pr, root, base, without, f } = await lostDeletion(t);
  const both = text("guard();", "other();");
  const pushed = [
    pr.commit({ f: both }),
    pr.commit({ f: null, one: both }),
    pr.commit({ f: `${f}more();\n` }),
    pr.commit({ f: null, two: `${f}more();\n` }),
  ];
  const s = pr.at([root, without, ...pushed]);
  assert.deepEqual(await places(s), [
    ["one", "back"],
    ["two", "back"],
  ]);
  await tick(s);
  await tick(s);
  assert.deepEqual(await places(s), []);
  // The line as it was reviewed in each goes with them.
  const gone = [
    [undefined, "removed"],
    [undefined, "removed"],
  ];
  const [none] = rewrite(pr, root, { h: "y\n" });
  assert.deepEqual(await places(await carry(pr.at([root, none!]))), gone);
  const [head] = rewrite(pr, base, { h: "x\n" });
  const all = await places(await carry(pr.at([base, head!])));
  assert.deepEqual(all.length, 3);
  assert.deepEqual(
    all.filter((place) => !isDeepStrictEqual(place, gone[0])),
    [["f", "back"]],
  );
});

void test("a file that may be it is followed from a commit that had it, though a later one had not", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const pushed = [pr.commit({ f }), pr.commit({ f: null })];
  noteHead(pr.at([root, without, ...pushed]));
  const [lower, head] = rewrite(pr, root, { renamed: f }, { h: "y\n" });
  assert.deepEqual(await places(await carry(pr.at([lower!, head!]))), [["renamed", "back"]]);
  // By its name when the commits are not there.
  const next = [root, ...rewrite(pr, root, { renamed: f }, { h: "z\n" })];
  assert.deepEqual(await places(await carry(inFreshClone(t, pr, next))), [["renamed", "back"]]);
});

void test("of two files that are one by now, one alone was looked at", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const pushed = [
    pr.commit({ f }),
    pr.commit({ f: null, one: f }),
    pr.commit({ f: `${f}more();\n` }),
    pr.commit({ f: null, two: `${f}more();\n` }),
  ];
  const s = pr.at([root, without, ...pushed]);
  await tick(s);
  assert.equal((await places(s)).length, 1);
  const [lower, head] = rewrite(pr, root, { both: `${f}more();\n` }, { h: "y\n" });
  const all = await places(await carry(pr.at([lower!, head!])));
  assert.deepEqual(all.filter((place) => isDeepStrictEqual(place, ["both", "back"])).length, 1);
});

void test("a reset of one file that may be it leaves what is asked of the others", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const pushed = [pr.commit({ f }), pr.commit({ f: null, one: f }), pr.commit({ f })];
  const oids = [root, without, ...pushed];
  await pr.check(pr.at(oids), "one");
  const reset = async (s: Session, path: string): Promise<void> => {
    const files = [{ path, reviewed: false }];
    await applyReviewWrite(s, { scope: "head", changes: [], files, mode: "shown" });
  };
  const s = pr.at(oids);
  await reset(s, "one");
  assert.deepEqual(await places(s), [["f", "back"]]);
  // Nor is a name forgotten that one went by.
  const [none] = rewrite(pr, root, { h: "y\n" });
  await carry(pr.at([root, none!]));
  const back = pr.commit({ f });
  const later = pr.at([root, none!, back]);
  await pr.check(later, "f");
  await reset(later, "f");
  const [lower, head] = rewrite(pr, root, { f, one: `${f}more();\n` }, { h: "z\n" });
  assert.deepEqual(await places(await carry(pr.at([lower!, head!]))), [["one", "back"]]);
});

void test("a file that may be it is still compared from its own review", async (t) => {
  const pr = setup(t, "purr-plan-ownfirst-");
  const root = pr.commit({ g: "x\n" }, "root");
  const own = text("guard();", "run();");
  const base = pr.commit({ own, f: text("guard();", "run();", "extra();") }, "lower");
  const s = pr.at([base, pr.commit({ own: text("run();"), f: text("guard();", "run();") })]);
  await pr.check(s, "f");
  await pr.check(s, "own");
  const [lower, head] = rewrite(pr, root, { own }, { h: "x\n" });
  await carry(pr.at([lower!, head!]));
  const last = pr.at([lower!, head!, pr.commit({ own: null, f: own })]);
  assert.deepEqual(await asked(last), ["own: back 1 guard();"]);
});

void test("what was checked before the first force-push is not asked for after it", async (t) => {
  const pr = setup(t, "purr-plan-checkedfirst-");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const base = pr.commit({ f: text("guard();", ...runs, "audit();") }, "base");
  const c1 = pr.commit({ f: text(...runs) });
  await pr.check(pr.at([base, c1]), "f");
  const now = text("guard(admin);", ...runs, "audit(all);");
  const [newBase] = rewrite(pr, base, { f: now });
  const tree = pr.commit({ h: "x\n" });
  const parents = ["-p", c1, "-p", newBase!];
  const merge = git(pr.root, "commit-tree", `${tree}^{tree}`, ...parents, "-m", "merge");
  const s = await pr.atResolved([newBase!, c1, merge]);
  assert.deepEqual(await asked(s), ["f (gone): check 1 guard();", "f (gone): check 1 audit();"]);
  await tick(s);
  await tick(s);
  const [head] = rewrite(pr, newBase!, { h: "y\n" });
  assert.deepEqual(await asked(await carry(pr.at([newBase!, head!]))), []);
});

void test("another file at the path of one that was looked at was not looked at", async (t) => {
  const { pr, root, base, without } = await lostDeletion(t);
  const other = text("guard();", "other();");
  const s = pr.at([root, without, pr.commit({ f: other })]);
  await tick(s);
  assert.deepEqual(await places(s), []);
  const [head] = rewrite(pr, base, { elsewhere: other });
  const all = await places(await carry(pr.at([base, head!])));
  assert.ok(all.some((place) => isDeepStrictEqual(place, ["f", "back"])));
});

for (const hasGone of [false, true]) {
  void test(`what a line became is not that line back, in a file that ${hasGone ? "went" : "stayed"}`, async (t) => {
    const pr = setup(t, "purr-plan-became-");
    const root = pr.commit({ g: "x\n" }, "root");
    const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
    const base = pr.commit({ f: text("guard();", ...runs) }, "lower");
    await pr.check(pr.at([base, pr.commit({ f: text(...runs) })]), "f");
    if (hasGone) await carry(pr.at([root, ...rewrite(pr, root, { h: "0\n" })]));
    const step = async (n: number, ...lines: string[]): Promise<Session> => {
      const lower = { f: text(...lines, ...runs), k: `${String(n)}\n` };
      const [base2, head] = rewrite(pr, root, lower, { h: `${String(n)}\n` });
      return carry(pr.at([base2!, head!]));
    };
    const check = ["f (gone): check 1 guard();"];
    const s = await step(1, "guard(admin);");
    assert.deepEqual(await asked(s), check);
    await tick(s);
    assert.deepEqual(await asked(s), []);
    // Once looked at it is not asked for again while the file is the same.
    assert.deepEqual(await asked(await step(2, "guard(admin);")), []);
    assert.deepEqual(await asked(await step(3, "guard(admin);")), []);
    const now = await step(4, "guard();", "guard(admin);");
    assert.deepEqual(await asked(now), ["f (gone): back 1 guard();"]);
    await tick(now);
    assert.deepEqual(await asked(await step(5, "guard();", "guard(admin);")), []);
  });

  void test(`what was checked before a push is asked for after it, in a file that ${hasGone ? "went" : "stayed"}`, async (t) => {
    const pr = setup(t, "purr-plan-pushed-");
    const root = pr.commit({ g: "x\n" }, "root");
    const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
    const base = pr.commit({ f: text("guard();", ...runs) }, "lower");
    await pr.check(pr.at([base, pr.commit({ f: text(...runs) })]), "f");
    if (hasGone) await carry(pr.at([root, ...rewrite(pr, root, { h: "0\n" })]));
    const lower = { f: text("guard(admin);", ...runs) };
    const [base2, head] = rewrite(pr, root, lower, { h: "1\n" });
    await tick(await carry(pr.at([base2!, head!])));
    const [base3, next] = rewrite(pr, root, { ...lower, k: "2\n" }, { h: "2\n" });
    const oids = [base3!, next!];
    assert.deepEqual(await asked(await carry(pr.at(oids))), []);
    const f = text("guard(admin);", ...runs, "more();");
    oids.push(pr.commit({ f }));
    assert.deepEqual(await asked(pr.at(oids)), ["f: check 1 guard();"]);
    noteHead(pr.at(oids));
    const [base4, last] = rewrite(pr, root, { ...lower, k: "3\n" }, { f });
    assert.deepEqual(await asked(await carry(pr.at([base4!, last!]))), ["f: check 1 guard();"]);
  });
}

void test("another file that the PR put at the path of one of its base was not looked at", async (t) => {
  const pr = setup(t, "purr-plan-putback-");
  const f = text("guard();", "publish();", "commit();", "end();");
  const base = pr.commit({ f }, "base");
  const c1 = pr.commit({ f: text("publish();", "commit();", "end();") });
  await pr.check(pr.at([base, c1]), "f");
  const other = text("guard();", "preview();");
  const s = pr.at([base, c1, pr.commit({ f: null }), pr.commit({ f: other })]);
  await tick(s);
  assert.deepEqual(await places(s), []);
  const [head] = rewrite(pr, base, { elsewhere: other });
  const all = await places(await carry(pr.at([base, head!])));
  assert.ok(all.some((place) => isDeepStrictEqual(place, ["f", "back"])));
});

void test("another file that a rewrite has at the path of a reviewed one was not looked at", async (t) => {
  const pr = setup(t, "purr-plan-samepath-");
  const root = pr.commit({ g: "x\n" }, "root");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const base = pr.commit({ f: text("guard();", ...runs) }, "lower");
  await pr.check(pr.at([base, pr.commit({ f: text(...runs) })]), "f");
  const other = text("guard();", "other();");
  const s = await carry(pr.at([root, ...rewrite(pr, root, { f: other })]));
  assert.deepEqual(await places(s), [["f", "back"]]);
  await tick(s, undefined, ({ kind }) => kind === "back");
  const [head] = rewrite(pr, base, { elsewhere: other });
  const all = await places(await carry(pr.at([base, head!])));
  assert.ok(all.some((place) => isDeepStrictEqual(place, ["f", "back"])));
});

void test("another file that a rewrite had at the path of a reviewed one, renamed since, is not it", async (t) => {
  const pr = setup(t, "purr-plan-samepath-");
  const root = pr.commit({ g: "x\n" }, "root");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const base = pr.commit({ f: text("guard();", ...runs) }, "lower");
  await pr.check(pr.at([base, pr.commit({ f: text(...runs) })]), "f");
  const other = text("guard();", "other();");
  const s = await carry(pr.at([root, ...rewrite(pr, root, { f: other })]));
  assert.deepEqual(await places(s), [["f", "back"]]);
  await tick(s, undefined, ({ kind }) => kind === "back");
  noteHead(pr.at([root, s.head, pr.commit({ f: null, elsewhere: other })]));
  const lower = { f: edited(text("guard();", ...runs)) };
  const [newBase, head] = rewrite(pr, root, lower, { elsewhere: other });
  const now = await carry(pr.at([newBase!, head!]));
  const inF = (all: unknown[]): boolean =>
    all.some((place) => isDeepStrictEqual(place, ["f", "back"]));
  assert.ok(inF(await places(now)));
  // Looked at there it stays so.
  const { entries } = await signalOf(now);
  const { id } = entries.find(({ atHead }) => atHead?.path === "f")!.items[0]!;
  await tick(now, undefined, (item) => item.id === id);
  const [next] = rewrite(pr, newBase!, { elsewhere: other, h: "y\n" });
  assert.ok(!inF(await places(await carry(pr.at([newBase!, next!])))));
});

for (const hasGone of [false, true]) {
  void test(`lines ticked one after another stay reviewed, in a file that ${hasGone ? "went" : "stayed"}`, async (t) => {
    const pr = setup(t, "purr-plan-middle-");
    const root = pr.commit({ g: "x\n" }, "root");
    const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
    const base = pr.commit({ f: text("alpha();", "guard();", "charlie();", ...runs) }, "lower");
    await pr.check(pr.at([base, pr.commit({ f: text(...runs) })]), "f");
    if (hasGone) await carry(pr.at([root, ...rewrite(pr, root, { h: "0\n" })]));
    const step = async (n: number): Promise<Session> => {
      const lower = { f: text("alpha();", "guard(admin);", "charlie();", ...runs) };
      const [base2, head] = rewrite(pr, root, { ...lower, k: `${String(n)}\n` }, { h: "y\n" });
      return carry(pr.at([base2!, head!]));
    };
    const s = await step(1);
    const all = await asked(s);
    await tick(s, undefined, ({ kind }) => kind === "check");
    const left = await asked(s);
    assert.equal(left.length, all.length - 1);
    const next = await step(2);
    assert.deepEqual(await asked(next), left);
    await tick(next, undefined, ({ firstLine }) => firstLine === "charlie();");
    const last = await asked(next);
    assert.equal(last.length, left.length - 1);
    assert.deepEqual(await asked(await step(3)), last);
  });
}

void test("a removal reviewed in a PR that was moved onto the reviewed commit settles its line", async (t) => {
  const pr = setup(t, "purr-plan-moved-");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const base = pr.commit({ g: "x\n" }, "base");
  const a = pr.commit({ f: text("guard();", ...runs) });
  await pr.check(pr.at([base, a]), "f");
  const c = pr.commit({ f: null, renamed: text(...runs), h: "x\n" });
  await tick(pr.at([base, a, c]));
  noteHead(pr.at([a, c]));
  const [head] = rewrite(pr, base, { renamed: text(...runs), h: "y\n" });
  assert.deepEqual(await asked(await carry(pr.at([base, head!]))), []);
});

void test("a removal reviewed in commits that the base has taken in since settles its line", async (t) => {
  const pr = setup(t, "purr-plan-absorbed-");
  const base = pr.commit({ f: text("run();", "end();") }, "base");
  const a = pr.commit({ f: text("guard();", "run();", "end();") });
  await pr.check(pr.at([base, a]), "f", a);
  const c = pr.commit({ f: text("run();", "end();") });
  await pr.check(pr.at([base, a, c]), "f", c);
  const d = pr.commit({ h: "x\n" });
  assert.deepEqual(await asked(pr.at([base, a, c, d])), []);
  noteHead(pr.at([base, a, c, d]));
  const [newBase, head] = rewrite(pr, c, { g: "x\n" }, { h: "x\n" });
  assert.deepEqual(await asked(await carry(pr.at([newBase!, head!]))), []);
});

void test("a reviewed file that is back under another name is found behind a new one of its name", async (t) => {
  const pr = setup(t, "purr-plan-behind-");
  const root = pr.commit({ g: "x\n" }, "root");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const f = text("guard();", ...runs);
  const base = pr.commit({ f }, "lower");
  await pr.check(pr.at([base, pr.commit({ f: text(...runs) })]), "f");
  const other = { f: text("other();") };
  const s = await carry(
    pr.at([root, ...rewrite(pr, root, { f }, { f: null, renamed: f }, { f: other.f })]),
  );
  const isBack = (all: unknown[]): boolean =>
    all.some((place) => isDeepStrictEqual(place, ["renamed", "back"]));
  assert.ok(isBack(await places(s)));
  const [newBase, head] = rewrite(pr, root, { renamed: f }, other);
  assert.ok(isBack(await places(await carry(pr.at([newBase!, head!])))));
});

void test("a file that was renamed before it went is looked for by the name it was reviewed by", async (t) => {
  const pr = setup(t, "purr-plan-renamedlost-");
  const root = pr.commit({ g: "x\n" }, "root");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const f = text("guard();", ...runs);
  const base = pr.commit({ f }, "lower");
  await pr.check(pr.at([base, pr.commit({ f: text(...runs) })]), "f");
  const renamed = { f: null, renamed: text(...runs) };
  assert.deepEqual(await asked(await carry(pr.at([base, ...rewrite(pr, base, renamed)]))), []);
  assert.deepEqual(await asked(await carry(pr.at([root, ...rewrite(pr, root, { h: "0\n" })]))), []);
  const s = await carry(pr.at([root, ...rewrite(pr, root, { f: edited(f) })]));
  assert.ok((await places(s)).some((place) => isDeepStrictEqual(place, ["f", "back"])));
});

void test("a file that went is looked for by each name it had", async (t) => {
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const f = text("guard();", ...runs);
  // As it was reviewed, the names it had after each force-push, and the one it is back under.
  const cases: { reviewed: Commit; names: string[]; back: string }[] = [
    { reviewed: { f: text(...runs) }, names: ["f", "later"], back: "later" },
    { reviewed: { f: null, renamed: text(...runs) }, names: ["f", "later"], back: "f" },
  ];
  for (const [n, { reviewed, names, back }] of cases.entries()) {
    const pr = setup(t, `purr-plan-eachname${String(n)}-`);
    const root = pr.commit({ g: "x\n" }, "root");
    const base = pr.commit({ f }, "lower");
    await pr.check(pr.at([base, pr.commit(reviewed)]), Object.keys(reviewed).at(-1)!);
    for (const name of names) {
      const s = await carry(pr.at([root, ...rewrite(pr, root, { [name]: f })]));
      assert.deepEqual(await places(s), [[name, "back"]]);
    }
    await carry(pr.at([root, ...rewrite(pr, root, { h: "0\n" })]));
    const s = await carry(pr.at([root, ...rewrite(pr, root, { [back]: edited(f) })]));
    assert.deepEqual(await places(s), [[back, "back"]]);
  }
});

void test("a reviewed file that the base has under a later name is found behind a new one of its first", async (t) => {
  const pr = setup(t, "purr-plan-wrapper-");
  const root = pr.commit({ g: "x\n" }, "root");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const base = pr.commit({ f: text("guard();", ...runs) }, "lower");
  const a = pr.commit({ f: text(...runs) });
  await pr.check(pr.at([base, a]), "f", a);
  const wrapper = { f: text("wrapper();") };
  const b = pr.commit({ f: null, renamed: text(...runs) });
  noteHead(pr.at([base, a, b, pr.commit(wrapper)]));
  const [newBase, head] = rewrite(
    pr,
    root,
    { renamed: edited(text("guard();", ...runs)) },
    wrapper,
  );
  const s = await carry(pr.at([newBase!, head!]));
  assert.deepEqual(await places(s), [["renamed", "back"]]);
});

void test("a file that went is looked for by the names it had between its first and its last", async (t) => {
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const f = text("guard();", ...runs);
  const without = text(...runs);
  // Reviewed after both renames, before both, and with the renames in a push after the review was
  // saved, also when the file had gone and come back by then.
  for (const when of ["last", "first", "saved", "back"]) {
    const pr = setup(t, `purr-plan-between-${when}-`);
    const root = pr.commit({ g: "x\n" }, "root");
    const base = pr.commit({ f }, "lower");
    if (when === "saved" || when === "back") {
      await pr.check(pr.at([base, pr.commit({ f: without })]), "f");
      if (when === "back") await carry(pr.at([root, ...rewrite(pr, root, { h: "1\n" })]));
      const steps: Commit[] = [{ f }, { f: null, mid: f }, { mid: null, final: f }];
      await carry(pr.at([root, ...rewrite(pr, root, ...steps)]));
    } else {
      const commits = [
        pr.commit({ f: without }),
        pr.commit({ f: null, mid: without }),
        pr.commit({ mid: null, final: without }),
      ];
      if (when === "first") await pr.check(pr.at([base, commits[0]!]), "f");
      const s = pr.at([base, ...commits]);
      if (when === "last") await pr.check(s, "final");
      noteHead(s);
    }
    await carry(pr.at([root, ...rewrite(pr, root, { h: "0\n" })]));
    const s = await carry(pr.at([root, ...rewrite(pr, root, { mid: edited(f) })]));
    assert.deepEqual(await places(s), [["mid", "back"]], when);
  }
});

void test("a name from before the PR was moved onto a commit of its own is looked for too", async (t) => {
  const pr = setup(t, "purr-plan-movednames-");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const f = text("guard();", ...runs);
  const base = pr.commit({ f }, "base");
  const a = pr.commit({ f: null, renamed: f });
  const c = pr.commit({ renamed: text(...runs) });
  await pr.check(pr.at([base, a, c]), "renamed", c);
  noteHead(pr.at([a, c]));
  const [head] = rewrite(pr, base, { f: edited(f), renamed: text("wrapper();") });
  const s = await carry(pr.at([base, head!]));
  assert.deepEqual(await places(s), [["f", "back"]]);
});

void test("a rename that a squash hid is known from the head before it", async (t) => {
  const pr = setup(t, "purr-plan-squashed-");
  const root = pr.commit({ g: "x\n" }, "root");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const f = text("guard();", ...runs);
  const base = pr.commit({ f }, "lower");
  const a = pr.commit({ f: text(...runs) });
  await pr.check(pr.at([base, a]), "f", a);
  const wrapper = { f: text("wrapper();") };
  const b = pr.commit({ f: null, renamed: text(...runs) });
  noteHead(pr.at([base, a, b, pr.commit(wrapper)]));
  const squashed = rewrite(pr, a, { ...wrapper, renamed: text(...runs) });
  noteHead(pr.at([base, a, ...squashed]));
  const [newBase, head] = rewrite(pr, root, { renamed: edited(f) }, wrapper);
  const s = await carry(pr.at([newBase!, head!]));
  assert.deepEqual(await places(s), [["renamed", "back"]]);
});

for (const [when, name] of [
  ["before", "early"],
  ["after", "renamed"],
] as const) {
  void test(`a name that a file had ${when} a merge took the base's copy of it is known`, async (t) => {
    const pr = setup(t, `purr-plan-${when}merge-`);
    // Too little is left for git to say that a file is the same.
    const f = text("authorize(user, payment);", "pay();");
    const root = pr.commit({ g: "x\n" }, "root");
    const mine = [
      pr.commit({ early: f }),
      pr.commit({ early: null, f }),
      pr.commit({ f: text("pay();") }),
    ];
    await pr.check(pr.at([root, ...mine]), "f", mine[2]);
    const [theirs] = rewrite(pr, root, { f });
    const parents = ["-p", mine[2]!, "-p", theirs!];
    const merge = git(pr.root, "commit-tree", `${theirs!}^{tree}`, ...parents, "-m", "merge");
    git(pr.root, "checkout", "-q", "--detach", merge);
    const names = [pr.commit({ f: null, renamed: f }), pr.commit({ renamed: null, again: f })];
    const s = await pr.atResolved([theirs!, ...mine, merge, ...names]);
    assert.deepEqual(await places(s), [["again", "back"]]);
    noteHead(s);
    const [newBase, head] = rewrite(pr, root, { [name]: edited(f) }, { again: "wrapper();\n" });
    assert.deepEqual(await places(await carry(pr.at([newBase!, head!]))), [[name, "back"]]);
  });
}

void test("a name held by a returned candidate after a merge is known", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const back = pr.commit({ f });
  const before = pr.commit({ f: null, tmp: f });
  const main = f + "main();\n";
  const [landed] = rewrite(pr, root, { tmp: main });
  const tree = pr.commit({ h: "x\n" });
  const parents = ["-p", before, "-p", landed!];
  const merge = git(pr.root, "commit-tree", `${tree}^{tree}`, ...parents, "-m", "merge");
  const names = rewrite(pr, merge, { tmp: null, mid: main }, { mid: null, final: main });
  const s = await pr.atResolved([landed!, without, back, before, merge, ...names]);
  noteHead(s);
  assert.deepEqual(await places(s), [["final", "back"]]);
  const [lower, head] = rewrite(pr, landed!, { tmp: null, mid: main }, { final: "wrapper();\n" });
  assert.deepEqual(await places(await carry(pr.at([lower!, head!]))), [["mid", "back"]]);
});

void test("a name held by a returned candidate on an earlier tip survives a squash", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const back = pr.commit({ f });
  const rename = pr.commit({ f: null, renamed: f });
  const old = pr.at([root, without, back, rename]);
  noteHead(old);
  assert.deepEqual(await places(old), [["renamed", "back"]]);
  const [squash] = rewrite(pr, without, { renamed: f });
  assert.equal(
    git(pr.root, "rev-parse", rename + "^{tree}"),
    git(pr.root, "rev-parse", squash! + "^{tree}"),
  );
  const same = pr.at([root, without, squash!]);
  assert.deepEqual(await strandedRevisions(same), []);
  noteHead(same);
  const [lower, h] = rewrite(pr, root, { renamed: f }, { h: "new\n" });
  const now = await carry(pr.at([lower!, h!]));
  assert.deepEqual(await places(now), [["renamed", "back"]]);
});

void test("a noted head that is an ancestor of another can have a different base", async (t) => {
  const pr = setup(t, "purr-plan-ancestor-");
  const full = text("authorize(user, payment);", "pay();");
  const base = pr.commit({ f: full }, "base");
  const a = pr.commit({ f: null, renamed: full }, "rename");
  const c = pr.commit({ renamed: text("pay();") }, "remove guard");
  await pr.check(pr.at([base, a, c]), "renamed", c);
  const d = pr.commit({ g: "new\n" }, "follow-up");
  noteHead(pr.at([a, c, d]));
  const [lower, head] = rewrite(pr, a, { f: full, renamed: null }, { g: "final\n" });
  assert.deepEqual(await places(await carry(pr.at([lower!, head!]))), [["f", "back"]]);
});

void test("a name held between two merges that change a file's identity survives", async (t) => {
  const pr = setup(t, "purr-plan-twomerges-");
  const root = pr.commit({ g: "x\n" }, "root");
  const f = text("authorize(user, payment);", "pay();");
  const a = pr.commit({ f }, "mine");
  const r = pr.commit({ f: text("pay();") }, "drop guard");
  await pr.check(pr.at([root, a, r]), "f", r);
  const [b] = rewrite(pr, root, { f });
  const m = git(pr.root, "commit-tree", b! + "^{tree}", "-p", r, "-p", b!, "-m", "merge1");
  const [first, last] = rewrite(pr, m, { f: null, transit: f }, { transit: null, mid: f });
  const f2 = f + "more();\n";
  const [c] = rewrite(pr, root, { mid: f2 });
  const m2 = git(pr.root, "commit-tree", c! + "^{tree}", "-p", last!, "-p", c!, "-m", "merge2");
  const [final] = rewrite(pr, m2, { mid: null, final: f2 });
  const s = await pr.atResolved([root, a, r, b!, m, first!, last!, c!, m2, final!]);
  assert.deepEqual(await places(s), [["final", "back"]]);
  noteHead(s);
  const [lower, h] = rewrite(pr, root, { transit: f }, { final: "wrapper();\n" });
  const now = await carry(pr.at([lower!, h!]));
  assert.deepEqual(await places(now), [["transit", "back"]]);
});

void test("a copy of a reviewed file is not that file back, unless it was put there since", async (t) => {
  const { pr, root, f } = await lostDeletion(t);
  const s = await carry(pr.at([root, ...rewrite(pr, root, { copy: f })]));
  assert.deepEqual(await places(s), [["copy", "back"]]);

  const other = setup(t, "purr-plan-copies-");
  const base = other.commit({ f, copy: f }, "base");
  const c1 = other.commit({ f: f.replace("guard();\n", "") });
  await other.check(other.at([base, c1]), "f");
  const [head] = rewrite(other, base, { f: null });
  assert.deepEqual(await places(await carry(other.at([base, head!]))), []);
});

void test("the version in the base is looked for too when a commit was reviewed on its own", async (t) => {
  const pr = setup(t, "purr-plan-basecopy-");
  const f = text("guard();", "run();", "end();");
  const root = pr.commit({ g: "x\n" }, "root");
  const base = pr.commit({ f }, "lower");
  const a = pr.commit({ f: edited(f) });
  const b = pr.commit({ f: text("run();", "end();", "more();") });
  await pr.check(pr.at([base, a, b]), "f", b);
  const [newBase, head] = rewrite(pr, root, { elsewhere: f }, { f: "wrapper();\n" });
  const s = await carry(pr.at([newBase!, head!]));
  assert.deepEqual(await places(s), [["elsewhere", "back"]]);
});

void test("a deletion returns under another name in a later merge of the base", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const [lower] = rewrite(pr, root, { renamed: f });
  const tree = pr.commit({ h: "x\n" }, "merged");
  const merge = git(
    pr.root,
    "commit-tree",
    tree + "^{tree}",
    "-p",
    without,
    "-p",
    lower!,
    "-m",
    "merge base",
  );
  const s = await pr.atResolved([lower!, without, merge]);
  noteHead(s);
  assert.deepEqual(await strandedRevisions(s), []);
  assert.deepEqual(await places(s), [["renamed", "back"]]);
});

void test("an ancestor of a noted head can name a file the new base has edited", async (t) => {
  const pr = setup(t, "purr-plan-retarget-edited-");
  const full = text("authorize(user, payment);", "pay();");
  const base = pr.commit({ f: full }, "base");
  const a = pr.commit({ f: null, renamed: full }, "rename");
  const c = pr.commit({ renamed: text("pay();") }, "remove guard");
  await pr.check(pr.at([base, a, c]), "renamed", c);
  const d = pr.commit({ g: "new\n" }, "follow-up");
  noteHead(pr.at([a, c, d]));
  const [lower, head] = rewrite(pr, a, { f: edited(full), renamed: null }, { g: "final\n" });
  const now = await carry(pr.at([lower!, head!]));
  assert.deepEqual(await places(now), [["f", "back"]]);
});

void test("a preexisting copy whose mode alone changed is not back", async (t) => {
  const pr = setup(t, "purr-plan-mode-copy-");
  const full = text("#!/bin/sh", "guard", "run");
  const base = pr.commit({ f: full, copy: full }, "base");
  const reviewed = pr.commit({ f: text("#!/bin/sh", "run") }, "remove guard");
  await pr.check(pr.at([base, reviewed]), "f");
  git(pr.root, "checkout", "-q", "--detach", base);
  git(pr.root, "update-index", "--chmod=+x", "copy");
  const head = git(pr.root, "commit-tree", git(pr.root, "write-tree"), "-p", base, "-m", "chmod");
  const s = await carry(pr.at([base, head]));
  assert.deepEqual(await places(s), [["f", "back"]]);
});

void test("a new file with the last name of a reviewed one may be it", async (t) => {
  const pr = setup(t, "purr-plan-lastname-");
  const root = pr.commit({ g: "x\n" }, "root");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const f = text("guard();", ...runs);
  const base = pr.commit({ f }, "lower");
  await pr.check(pr.at([base, pr.commit({ f: text(...runs) })]), "f");
  await carry(pr.at([root, ...rewrite(pr, root, { f })]));
  const [head] = rewrite(pr, root, { later: f });
  const s = await carry(pr.at([root, head!]));
  assert.deepEqual(await places(s), [["later", "back"]]);
  const pushed = [pr.commit({ later: null }), pr.commit({ later: text("guard();", "other();") })];
  assert.deepEqual(await places(pr.at([root, head!, ...pushed])), [["later", "back"]]);
});

void test("a file that another one became is not looked at twice", async (t) => {
  const pr = setup(t, "purr-plan-became-");
  const root = pr.commit({ g: "x\n" }, "root");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const base = pr.commit({ f: text("guard();", ...runs) }, "lower");
  await pr.check(pr.at([base, pr.commit({ f: text(...runs) })]), "f");
  const other = text("guard();", "other();");
  const s = await carry(pr.at([root, ...rewrite(pr, root, { f: other })]));
  await tick(s, undefined, ({ kind }) => kind === "back");
  noteHead(pr.at([root, s.head, pr.commit({ f: null, elsewhere: other })]));
  const [moved] = rewrite(pr, base, { elsewhere: other });
  await carry(pr.at([base, moved!]));
  assert.deepEqual(await places(pr.at([base, moved!])), [["f", "back"]]);
  const [again] = rewrite(pr, base, { elsewhere: other, h: "y\n" });
  await carry(pr.at([base, again!]));
  assert.equal(filesNoted(pr.state.saved![0]!).length, 1);
  // The one that was looked at takes the name of the other, which went.
  const pushed = [pr.commit({ f: null }), pr.commit({ elsewhere: null, f: other })];
  assert.deepEqual(await asked(pr.at([base, again!, ...pushed])), []);
});

void test("a renamed file is not another one that may be it", async (t) => {
  const pr = setup(t, "purr-plan-itself-");
  const root = pr.commit({ g: "x\n" }, "root");
  const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
  const f = text("guard();", ...runs);
  const base = pr.commit({ f }, "lower");
  await pr.check(pr.at([base, pr.commit({ f: text(...runs) })]), "f");
  for (const h of ["1\n", "2\n", "3\n"]) {
    const s = await carry(pr.at([root, ...rewrite(pr, root, { f }, { f: null, renamed: f, h })]));
    assert.deepEqual(await asked(s), h === "1\n" ? ["f: back 1 guard();"] : []);
    if (h === "1\n") await tick(s, undefined, ({ kind }) => kind === "back");
    assert.ok(pr.state.saved!.every((saved) => filesNoted(saved).length === 0));
  }
});

void test("of a file that was there twice, one alone was looked at", async (t) => {
  const { pr, root, base, without, f } = await lostDeletion(t);
  const s = pr.at([root, without, pr.commit({ f }), pr.commit({ f: null }), pr.commit({ f })]);
  await tick(s);
  assert.deepEqual(await places(s), []);
  const [head] = rewrite(pr, base, { h: "y\n" });
  assert.deepEqual(await places(await carry(pr.at([base, head!]))), [["f", "back"]]);
});

void test("what was reviewed in a file that may be it is asked for again without the commits of before", async (t) => {
  const { pr, base } = await withLostDeletion(t);
  const [head] = rewrite(pr, base, { h: "y\n" });
  const s = await carry(pr.at([base, head!]));
  await tick(s);
  const [once] = rewrite(pr, base, { h: "z\n" });
  assert.deepEqual(await places(await carry(pr.at([base, once!]))), []);
  const [last] = rewrite(pr, base, { h: "last\n" });
  const next = inFreshClone(t, pr, [base, last!]);
  assert.deepEqual(await places(await carry(next)), [["f", "back"]]);
});

void test("a file that may be it is looked for by its own name too once it went", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const pushed = [pr.commit({ f }), pr.commit({ f: null, renamed: f })];
  noteHead(pr.at([root, without, ...pushed]));
  const [none] = rewrite(pr, root, { h: "z\n" });
  assert.deepEqual(await places(await carry(pr.at([root, none!]))), []);
  const [lower, head] = rewrite(pr, root, { renamed: f }, { h: "y\n" });
  assert.deepEqual(await places(await carry(pr.at([lower!, head!]))), [["renamed", "back"]]);
});

void test("a new file with the name of one that went adds no record with each force-push", async (t) => {
  const { pr, root } = await lostDeletion(t);
  const counts: number[] = [];
  for (const h of ["1\n", "2\n", "3\n"]) {
    const [head] = rewrite(pr, root, { f: text("other();"), h });
    assert.deepEqual(await asked(await carry(pr.at([root, head!]))), []);
    counts.push(pr.state.saved!.length);
  }
  assert.deepEqual(counts, [counts[0], counts[0], counts[0]]);
});

void test("what git could not place at a force-push is said, and placed when it can", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const pushed = [pr.commit({ f }), pr.commit({ f: null, renamed: f })];
  noteHead(pr.at([root, without, ...pushed]));
  const oids = [root, ...rewrite(pr, root, { renamed: f }, { h: "y\n" })];
  await withoutGit(t, `${root}:f`, async () => {
    await carry(pr.at(oids), false);
  });
  const unread = ["f (gone): unread 1 "];
  const s = pr.at(oids);
  assert.deepEqual(await asked(s), unread);
  await tick(s);
  assert.deepEqual(await asked(s), []);
  // Having seen that says nothing of what is found.
  assert.deepEqual(await places(await carry(pr.at(oids))), [["renamed", "back"]]);
  assert.ok(pr.state.saved!.every((saved) => !saved.uncomparedSeen));
});

void test("a file that may be it and that git could not place keeps the review where it was", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  noteHead(pr.at([root, without, pr.commit({ f }), pr.commit({ f: null, renamed: f })]));
  const oids = [root, ...rewrite(pr, root, { renamed: f }, { h: "y\n" })];
  await withoutGit(t, `${oids.at(-1)!}:renamed`, async () => {
    await carry(pr.at(oids), false);
  });
  assert.deepEqual(await asked(pr.at(oids)), ["f (gone): unread 1 "]);
  assert.deepEqual(await places(await carry(pr.at(oids))), [["renamed", "back"]]);
});

void test("a review whose contents git could not look for stays where it was too", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  // Not opened for long enough to note where the file is.
  noteHead(pr.at([root, without, pr.commit({ renamed: f })]));
  const s = pr.at([root, ...rewrite(pr, root, { renamed: edited(f) }, { h: "y\n" })]);
  const failure = flakyGit(t, "diff-tree", undefined, { glob: 'diff-tree*"--diff-filter=AMT"*' });
  failure.fail();
  const plan = await planCarryOver(s, { online: false, shallow: false });
  assert.equal((await applyCarryOver(s, plan!)).applied, true);
  failure.heal();
  assert.deepEqual(await strandedRevisions(s), [without]);
  assert.deepEqual(await places(await carry(s)), [["renamed", "back"]]);
});

void test("a reset is refused when git cannot say what it is of", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const back = pr.commit({ f });
  await pr.check(pr.at([root, without, back]), "f");
  const { marks, saved } = pr.state;
  const isRefused = (): Promise<void> =>
    assert.rejects(
      applyReviewWrite(pr.at([root, without, back]), {
        scope: "head",
        changes: [],
        files: [{ path: "f", reviewed: false }],
        mode: "shown",
      }),
      /nothing written/,
    );
  // Whether the base has the file cannot be said.
  await withoutGit(t, `${root}:f`, isRefused);
  // Nor where its contents are now.
  const failure = flakyGit(t, "diff-tree", undefined, { glob: 'diff-tree*"--diff-filter=AMT"*' });
  failure.fail();
  await isRefused();
  failure.heal();
  assert.deepEqual([pr.state.marks, pr.state.saved], [marks, saved]);
});

/** A review of a deletion, and commits that bring the file back under another name. */
const foundBack = async (t: TestContext): Promise<{ pr: Pr; oids: string[]; f: string }> => {
  const { pr, root, f } = await lostDeletion(t);
  return { pr, f, oids: [root, ...rewrite(pr, root, { renamed: f }, { h: "x2\n" })] };
};

void test("a file found by its contents is still known once it is edited", async (t) => {
  const { pr, oids, f } = await foundBack(t);
  await carry(pr.at(oids));
  const next = pr.at([...oids, pr.commit({ renamed: edited(f) })]);
  assert.deepEqual(await places(next), [["renamed", "back"]]);
});

void test("a file that a push brings back is noted when that is opened", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const there = [root, without, pr.commit({ renamed: f })];
  const s = pr.at(there);
  const { revision } = s.ledger;
  await noteOpened(s);
  const { saved } = pr.state;
  // Nobody sees anything by it, and it is noted once.
  assert.equal(s.ledger.revision, revision);
  await noteOpened(pr.at(there));
  assert.equal(pr.state.saved, saved);
  const next = pr.at([...there, pr.commit({ renamed: edited(f) })]);
  assert.deepEqual(await places(next), [["renamed", "back"]]);
});

void test("undoing a reset does not forget where a file was found", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const back = pr.commit({ f });
  const there = [root, without, back];
  await applyReviewWrite(pr.at(there), {
    scope: "head",
    changes: [],
    files: [{ path: "f", reviewed: false }],
    mode: "shown",
  });
  there.push(pr.commit({ renamed: f }));
  const s = pr.at(there);
  await noteOpened(s);
  assert.equal((await undoReviewWrite(s, undefined, "shown")).undone, true);
  const next = pr.at([...there, pr.commit({ renamed: edited(f) })]);
  assert.ok((await places(next)).some((each) => isDeepStrictEqual(each, ["renamed", "back"])));
});

void test("a file is found once the reviewed commit can be read, without a push", async (t) => {
  const { pr, oids } = await foundBack(t);
  await carry(pr.at(oids));
  // As from a purr that did not note where it was found.
  const saved = pr.state.saved!.map((each): SavedReview => ({ ...each, returned: [] }));
  pr.state.saved = saved;
  const s = inFreshClone(t, pr, oids);
  assert.deepEqual(await places(s), []);
  git(s.dir, "fetch", "-q", pr.root, saved[0]!.reviewedAt);
  advanceHistoryGeneration(s);
  assert.deepEqual(await places(s), [["renamed", "back"]]);
});

void test("a search for more files than are kept still answers for each", async (t) => {
  const { pr, oids } = await foundBack(t);
  await carry(pr.at(oids));
  const { returned: _, ...saved } = pr.state.saved![0]!;
  const others = Array.from({ length: 1000 }, (_each, i) => ({
    ...saved,
    id: `other${String(i)}`,
    base: null,
    before: { ...saved.before, blob: (i + 1).toString(16).padStart(40, "0") },
  }));
  const s = pr.at(oids);
  const found = await namesakesFor(s, await sessionIncarnations(s), [saved, ...others]);
  assert.deepEqual(
    found!.filesOf(saved).map(({ path }) => path),
    ["renamed"],
  );
});

/** A merge of `base` into the PR at `tip`, with `files` on what `base` has. */
const mergeOf = (pr: Pr, tip: string, base: string, files: Commit): string => {
  git(pr.root, "checkout", "-q", "--detach", base);
  const tree = `${pr.commit(files)}^{tree}`;
  const merge = git(pr.root, "commit-tree", tree, "-p", tip, "-p", base, "-m", "merge base");
  git(pr.root, "checkout", "-q", "--detach", merge);
  return merge;
};

void test("a name that git could not look for is noted when it can", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const [newBase] = rewrite(pr, root, { renamed: f });
  const merge = mergeOf(pr, without, newBase!, { h: "x\n" });
  const s = await pr.atResolved([newBase!, without, merge]);
  const failure = flakyGit(t, "diff-tree", undefined, { glob: 'diff-tree*"--diff-filter=AMT"*' });
  failure.fail();
  assert.equal(await noteOpened(s), false);
  failure.heal();
  assert.equal(failure.failures(), 1);
  assert.equal(await noteOpened(s), true);
  const end = await pr.atResolved([newBase!, without, merge, pr.commit({ renamed: edited(f) })]);
  assert.deepEqual(await places(end), [["renamed", "back"]]);
});

void test("undoing a reset two pushes later does not hide what a merge of the base brought back", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const back = pr.commit({ f });
  const s = pr.at([root, without, back]);
  await pr.check(s, "f");
  await applyReviewWrite(s, {
    scope: "head",
    changes: [],
    files: [{ path: "f", reviewed: false }],
    mode: "shown",
  });
  const [newBase] = rewrite(pr, root, { renamed: f });
  const merge = mergeOf(pr, back, newBase!, { f, h: "x\n" });
  const after = await pr.atResolved([newBase!, without, back, merge]);
  await noteOpened(after);
  assert.deepEqual(await places(after), [["renamed", "back"]]);
  const oids = [newBase!, without, back, merge, pr.commit({ renamed: edited(f) })];
  const end = await pr.atResolved(oids);
  await noteOpened(end);
  assert.deepEqual(await places(end), [["renamed", "back"]]);
  assert.equal((await undoReviewWrite(end, undefined, "shown")).undone, true);
  assert.deepEqual(await places(end), [["renamed", "back"]]);
});

for (const saved of [false, true]) {
  void test(`a rename seen while ${saved ? "a saved" : "the only"} review was undone is known when it is back`, async (t) => {
    const pr = setup(t, "purr-plan-undonename-");
    const runs = Array.from({ length: 8 }, (_, i) => `run${String(i)}();`);
    const f = text("guard();", ...runs);
    const root = pr.commit({ g: "x\n" }, "root");
    const base = pr.commit({ f }, "lower");
    const c1 = pr.commit({ f: text(...runs) });
    await pr.check(pr.at([base, c1]), "f");
    const at = saved
      ? await carry(
          pr.at(rewrite(pr, root, { f: text(...runs) }, { f: text(...runs, "extra();") })),
        )
      : pr.at([base, c1]);
    assert.equal(pr.state.saved?.length ?? 0, saved ? 1 : 0);
    await applyReviewWrite(at, {
      scope: "head",
      changes: [],
      files: [{ path: "f", reviewed: false }],
      mode: "shown",
    });
    const renamed = pr.commit({ f: null, renamed: text(...runs, "extra();") });
    const s = pr.at([at.base, at.head, renamed]);
    await noteOpened(s);
    assert.equal((pr.state.saved?.length ?? 0) + pr.state.marks.length + pr.state.acks.length, 0);
    assert.equal((await undoReviewWrite(s, undefined, "shown")).undone, true);
    const [newBase, head] = rewrite(pr, root, { renamed: edited(f) }, { f: text("wrapper();") });
    const next = await carry(pr.at([newBase!, head!]));
    assert.ok((await places(next)).some((each) => isDeepStrictEqual(each, ["renamed", "back"])));
  });
}

void test("a review only an undo brings back and git cannot place keeps no other name from being noted", async (t) => {
  const pr = setup(t, "purr-plan-undounread-");
  const f = text("guard();", "doWork();");
  const root = pr.commit({ h: "initial\n" }, "root");
  const base = pr.commit({ f, g: text("otherGuard();", "other();") }, "lower");
  const first = pr.commit({ f: text("doWork();") });
  await pr.check(pr.at([base, first]), "f");
  const second = pr.commit({ g: text("other();") });
  await pr.check(pr.at([base, first, second]), "g");
  const [low, head] = rewrite(
    pr,
    root,
    { g: text("other();") },
    { g: text("other();", "extra();") },
  );
  const s = await carry(pr.at([low!, head!]));
  await applyReviewWrite(s, {
    scope: "head",
    changes: [],
    files: [{ path: "g", reviewed: false }],
    mode: "shown",
  });
  assert.deepEqual(
    pr.state.saved?.map((m) => m.path),
    ["f"],
  );
  const [newBase] = rewrite(pr, low!, { renamed: f });
  const merge = mergeOf(pr, head!, newBase!, { g: text("other();", "extra();") });
  const after = await pr.atResolved([newBase!, head!, merge]);
  const failure = flakyGit(t, "diff-tree", undefined, {
    glob: 'diff-tree*"--diff-filter=AMT"*' + second + "*",
  });
  failure.fail();
  for (let i = 0; i < 2; i++) {
    await noteOpened(after);
    assert.deepEqual(await places(after), [["renamed", "back"]]);
  }
  assert.ok(failure.failures() > 0);
  failure.heal();
  const end = await pr.atResolved([newBase!, head!, merge, pr.commit({ renamed: edited(f) })]);
  assert.equal(await noteOpened(end), true);
  assert.deepEqual(await places(end), [["renamed", "back"]]);
});

void test("a file with more names than are kept is still found", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const [lower] = rewrite(pr, root, { renamed: f });
  const merge = mergeOf(pr, without, lower!, { h: "x\n" });
  const s = await pr.atResolved([lower!, without, merge]);
  await noteOpened(s);
  const entry = pr.state.saved![0]!;
  const copy = entry.returned!.find((e) => e.path === "renamed")!;
  const paths = Array.from({ length: 5000 }, (_, i) => ({ ...copy, path: "old/" + String(i) }));
  pr.state.saved = [{ ...entry, returned: [copy, ...paths] }];
  const end = await pr.atResolved([lower!, without, merge, pr.commit({ h: "another\n" })]);
  assert.deepEqual(await places(end), [["renamed", "back"]]);
});

void test("a file back under its name is told of though git cannot look for its contents", async (t) => {
  const { pr, root, without, f } = await lostDeletion(t);
  const next = pr.commit({ h: "next\n" });
  const s = pr.at([root, without, next]);
  const failure = flakyGit(t, "diff-tree", undefined, { glob: 'diff-tree*"--diff-filter=AMT"*' });
  failure.fail();
  await noteOpened(s);
  assert.deepEqual(await asked(s), ["f (gone): unread 1 "]);
  await tick(s);
  assert.deepEqual(await asked(s), []);
  const [lower] = rewrite(pr, root, { f });
  const merge = mergeOf(pr, next, lower!, { h: "next\n" });
  const now = await pr.atResolved([lower!, without, next, merge]);
  await noteOpened(now);
  const during = await asked(now);
  failure.heal();
  const expected = ["f (gone): back 1 guard();"];
  assert.deepEqual(await asked(now), expected);
  assert.deepEqual(during, expected);
});

void test("what is known of a file is still told when git cannot look for its contents", async (t) => {
  const pr = setup(t, "purr-plan-known-");
  const base = pr.commit({ f: text("top", "guard();", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "log();", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const [h] = rewrite(pr, base, { g: "x\n" });
  const s = await carry(pr.at([base, h!]));
  const expected = ["f (gone): removed 1 log();", "f (gone): back 1 guard();"];
  assert.deepEqual(await asked(s), expected);
  const next = pr.at([base, h!, pr.commit({ g: "more\n" })]);
  const failure = flakyGit(t, "diff-tree", undefined, { glob: 'diff-tree*"--diff-filter=AMT"*' });
  failure.fail();
  await noteOpened(next);
  const during = await asked(next);
  await tick(next, undefined, (item) => item.kind === "unread");
  const left = await asked(next);
  failure.heal();
  assert.deepEqual(await asked(next), expected);
  assert.deepEqual(left, expected);
  assert.deepEqual(during.toSorted(), [...expected, "f (gone): unread 1 "].toSorted());
});

void test("having seen that a search failed does not hide that a review could not be placed", async (t) => {
  const pr = setup(t, "purr-plan-seensearch-");
  const base = pr.commit({ f: text("top", "guard();", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "log();", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const failure = flakyGit(t, "diff-tree", undefined, { glob: 'diff-tree*"--diff-filter=AMT"*' });
  failure.fail();
  const planOn = async (s: Session): Promise<void> => {
    const plan = await planCarryOver(s, { online: false, shallow: false });
    assert.equal((await applyCarryOver(s, plan!)).applied, true);
    await noteOpened(s);
  };
  const first = pr.at([base, ...rewrite(pr, base, { g: "x\n" })]);
  await planOn(first);
  await tick(first, undefined, (item) => item.kind === "unread");
  const known = ["f (gone): removed 1 log();", "f (gone): back 1 guard();"];
  assert.deepEqual(await asked(first), known);

  const second = pr.at([base, ...rewrite(pr, base, { g: "y\n" })]);
  await planOn(second);
  assert.deepEqual(await asked(second), ["f (gone): unread 1 "]);
  // Seen now is that none of it can be compared: trying again in vain asks nothing more.
  await tick(second);
  await planOn(second);
  assert.deepEqual(await asked(second), []);
  failure.heal();
  assert.deepEqual(await asked(await carry(second)), known);
});

/** What is done when `s` is opened, whether or not there is something to carry over. */
const openAgain = async (s: Session): Promise<Session> => {
  const plan = await planCarryOver(s, { online: false, shallow: false });
  if (plan) assert.equal((await applyCarryOver(s, plan)).applied, true);
  await noteOpened(s);
  return s;
};

for (const isSeen of [false, true]) {
  const when = isSeen ? ", also if a failed search was seen in between" : "";
  void test(`a head that the PR comes back to is compared with again${when}`, async (t) => {
    const pr = setup(t, "purr-plan-again-");
    const base = pr.commit({ f: text("top", "guard();", "end") }, "base");
    const a = pr.commit({ f: text("top", "log();", "end") });
    await pr.check(pr.at([base, a]), "f");
    const [b] = rewrite(pr, base, { g: "b\n" });
    const known = ["f (gone): removed 1 log();", "f (gone): back 1 guard();"];
    assert.deepEqual(await asked(await openAgain(pr.at([base, b!]))), known);
    const back = await openAgain(pr.at([base, a]));
    assert.deepEqual(await asked(back), []);
    if (isSeen) {
      const failure = flakyGit(t, "diff-tree", undefined, {
        glob: 'diff-tree*"--diff-filter=AMT"*',
      });
      failure.fail();
      const reopened = await openAgain(pr.at([base, a]));
      assert.deepEqual(await asked(reopened), ["f: unread 1 "]);
      await tick(reopened);
      failure.heal();
      assert.deepEqual(await asked(reopened), []);
    }
    assert.deepEqual(await asked(await openAgain(pr.at([base, b!]))), known);
  });
}

void test("a review that was placed in between is said not to be placed again", async (t) => {
  const pr = setup(t, "purr-plan-between-placed-");
  const base = pr.commit({ f: text("top", "guard();", "end") }, "base");
  const reviewed = pr.commit({ f: text("top", "log();", "end") });
  await pr.check(pr.at([base, reviewed]), "f");
  const [a] = rewrite(pr, base, { g: "a\n" });
  const [b] = rewrite(pr, base, { g: "b\n" });
  const [c] = rewrite(pr, base, { g: "c\n" });
  const known = ["f (gone): removed 1 log();", "f (gone): back 1 guard();"];
  assert.deepEqual(await asked(await openAgain(pr.at([base, a!]))), known);
  const failure = flakyGit(t, "diff-tree", undefined, { glob: 'diff-tree*"--diff-filter=AMT"*' });
  failure.fail();
  assert.deepEqual(await asked(await openAgain(pr.at([base, b!]))), ["f (gone): unread 1 "]);
  const back = await openAgain(pr.at([base, a!]));
  assert.deepEqual(await strandedRevisions(back), []);
  await tick(back, undefined, (item) => item.kind === "unread");
  assert.deepEqual(await asked(back), known);
  const last = await openAgain(pr.at([base, c!]));
  const during = await asked(last);
  failure.heal();
  assert.deepEqual(await asked(await openAgain(pr.at([base, c!]))), known);
  assert.deepEqual(during, ["f (gone): unread 1 "]);
});

void test("what is reviewed at a head that the PR came back to is carried over from it", async (t) => {
  const pr = setup(t, "purr-plan-toandfro-");
  const of = (top: string, ...last: string[]): string => text(top, "2", "3", "4", "5", ...last);
  const base = pr.commit({ f: of("1"), g: of("1") }, "base");
  const a = pr.commit({ f: of("1", "one();"), g: of("1", "two();") });
  await pr.check(pr.at([base, a]), "f");
  // The base changes both, so that a review is not known by its contents alone.
  const [newBase, b] = rewrite(
    pr,
    base,
    { f: of("0"), g: of("0") },
    { f: of("0", "one();"), g: of("0", "two();") },
  );
  await openAgain(pr.at([newBase!, b!]));
  const back = await openAgain(pr.at([base, a]));
  await pr.check(back, "g");
  const s = await openAgain(pr.at([newBase!, b!]));
  assert.deepEqual(await strandedRevisions(s), []);
  assert.deepEqual(await asked(s), []);
  const { coverage } = await readCoverage(s, undefined, "shown");
  assert.deepEqual(
    ["f", "g"].map((path) => coverage.get(path)?.covered),
    [1, 1],
  );
});

/** A review at `a` whose file `b` has as it was in the base, `known` there; and the PR back at `a`. */
const backAndForth = async (
  t: TestContext,
): Promise<{ pr: Pr; back: Session; again: () => Session; known: string[] }> => {
  const pr = setup(t, "purr-plan-backandforth-");
  const base = pr.commit({ f: text("top", "guard();", "end") }, "base");
  const a = pr.commit({ f: text("top", "log();", "end") });
  await pr.check(pr.at([base, a]), "f");
  const [b] = rewrite(pr, base, { g: "b\n" });
  const again = (): Session => pr.at([base, b!]);
  const known = ["f (gone): removed 1 log();", "f (gone): back 1 guard();"];
  assert.deepEqual(await asked(await openAgain(again())), known);
  const back = await openAgain(pr.at([base, a]));
  assert.deepEqual(await asked(back), []);
  return { pr, back, again, known };
};

for (const when of ["before", "while"]) {
  void test(`a file checked ${when} a second carry-over to a head is planned does not stop it`, async (t) => {
    const { pr, again, known } = await backAndForth(t);
    const s = again();
    const plan =
      when === "while" ? await planCarryOver(s, { online: false, shallow: false }) : null;
    // Nothing is said to be uncompared before that was tried.
    assert.deepEqual(await asked(s), []);
    await pr.check(s, "g");
    if (plan) assert.equal((await applyCarryOver(s, plan)).moved, true);
    assert.deepEqual(await asked(await openAgain(s)), known);
    assert.deepEqual(await strandedRevisions(s), []);
  });
}

void test("a review that an undo brings back at a head visited before is carried over", async (t) => {
  const { pr, back, again, known } = await backAndForth(t);
  await applyReviewWrite(back, {
    scope: "head",
    changes: [],
    files: [{ path: "f", reviewed: false }],
    mode: "shown",
  });
  assert.deepEqual(pr.state.saved, []);
  const s = await openAgain(again());
  assert.equal((await undoReviewWrite(s, undefined, "shown")).undone, true);
  assert.deepEqual(await asked(await openAgain(s)), known);
});

void test("a second carry-over to a head that git could not finish is tried again", async (t) => {
  const { pr, again, known } = await backAndForth(t);
  const failure = flakyGit(t, "diff-tree", undefined, { glob: 'diff-tree*"--diff-filter=AMT"*' });
  failure.fail();
  await openAgain(again());
  assert.equal(pr.state.carryOvers?.at(-1)?.incomplete, true);
  failure.heal();
  assert.deepEqual(await asked(await openAgain(again())), known);
});

void test("a head is carried over to again also when none was carried to in between", async (t) => {
  const pr = setup(t, "purr-plan-nonebetween-");
  const base = pr.commit({ f: text("top", "guard();", "end") }, "base");
  const b = pr.commit({ g: "b\n" });
  const a = pr.commit({ f: text("top", "log();", "end") });
  await pr.check(pr.at([base, b, a]), "f");
  await openAgain(pr.at([base, b]));
  await pr.check(await openAgain(pr.at([base, b, a])), "f");
  const again = pr.at([base, b]);
  await pr.check(again, "g");
  await openAgain(again);
  assert.deepEqual(await strandedRevisions(again), []);
});

void test("a carry-over that is done is not planned again when the head is opened again", async (t) => {
  const { again } = await backAndForth(t);
  await openAgain(again());
  // One left behind, as what no carry-over can place is.
  const s = again();
  s.state.marks.push({
    id: "left",
    oldBlob: "0".repeat(40),
    newBlob: "1".repeat(40),
    oldRange: null,
    newRange: [1, 1],
    markedAt: s.state.carryOvers!.at(-1)!.revisions[0]!,
  });
  assert.equal(await planCarryOver(s, { online: false, shallow: false }), null);
});
