// The per-write cost of the single review write path (src/reviewWrites.ts)
// on a large PR: ~40 commits, ~300 files, ~2000 marks. A write recomputes the
// coverage of every view the affected files appear in (`viewsOf`), each a
// projection of the view's files against the marks; this keeps that cost in
// check with a generous bound and reports the timings as test diagnostics.
// Timings are CPU time, not wall-clock: the suite runs test files in
// parallel, which stretches wall-clock time several-fold and CPU time barely.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initRepo, sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { resetForTests as resetUndo } from "../src/reviewUndo.ts";
import { applyCarryOver, applyReviewWrite } from "../src/reviewWrites.ts";
import { changedSinceReview } from "../src/changedSinceReview.ts";
import { planCarryOver } from "../src/carryOver.ts";

const FILES = 300;
const COMMITS = 40;
const LINES = 40;
/** Files each commit touches: every file whose index matches the commit mod this. */
const STRIDE = 10;
/** Files checked per commit view while seeding marks. */
const SEEDED_PER_COMMIT = 3;
/** Generous: the point is catching a blow-up, not a regression of a few ms. */
const BOUND_MS = 8000;
/**
 * A bulk check or uncheck whose line maps are all cached: no git, only the
 * write path itself (~60ms and ~90ms of CPU here, ~130ms under the suite's
 * parallel load; ~750ms with every file visiting every mark).
 */
const WARM_BOUND_MS = 350;
/**
 * The signal rerun over every mark once a write has replaced the marks array
 * (~15ms of CPU here; ~200ms when each rerun read its blobs from git again).
 */
const SIGNAL_BOUND_MS = 100;
/** The carry-over bound's PR: its commits, rebased onto a new base. */
const CARRY_COMMITS = 50;

const git = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

const pathOf = (i: number): string => `src/f${String(i).padStart(3, "0")}.ts`;

/** Writes every file's current lines and commits the whole tree in one go. */
const commitAll = (
  root: string,
  content: string[][],
  message: string,
  touched: number[],
): string => {
  for (const i of touched) writeFileSync(join(root, pathOf(i)), `${content[i]!.join("\n")}\n`);
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
};

const buildPr = (t: TestContext, commits = COMMITS): { root: string; oids: string[] } => {
  const root = initRepo(t, "purr-write-perf-");
  mkdirSync(join(root, "src"));
  const content = Array.from({ length: FILES }, (_, i) =>
    Array.from({ length: LINES }, (_line, l) => `export const v${l} = ${i * LINES + l};`),
  );
  const all = Array.from({ length: FILES }, (_, i) => i);
  const oids = [commitAll(root, content, "base", all)];
  for (let k = 0; k < commits; k++) {
    const touched = all.filter((i) => i % STRIDE === k % STRIDE);
    for (const i of touched) {
      // Every fourth line, offset per commit: ten separate changed lines a
      // file, so a check writes one mark per line per side.
      for (let l = k % 4; l < LINES; l += 4) content[i]![l] = `export const v${l} = ${k}; // c${k}`;
    }
    oids.push(commitAll(root, content, `c${k + 1}`, touched));
  }
  return { root, oids };
};

/** Clock ticks per second in /proc/self/stat (USER_HZ, 100 on Linux). */
const CLOCK_TICKS = 100;

/**
 * CPU milliseconds used by the git calls this process has waited for, read
 * from /proc/self/stat (cutime and cstime, fields 16 and 17); 0 where there
 * is no procfs, so only this process's own time counts there.
 */
const childrenCpuMs = (): number => {
  let stat: string;
  try {
    stat = readFileSync("/proc/self/stat", "utf8");
  } catch {
    return 0;
  }
  // Fields from the third on follow the parenthesised command name.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return ((Number(fields[13]) + Number(fields[14])) * 1000) / CLOCK_TICKS;
};

/** CPU milliseconds used so far by this process and its finished git calls. */
const cpuMs = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000 + childrenCpuMs();
};

const timed = async <T>(run: () => Promise<T>): Promise<{ ms: number; result: T }> => {
  const start = cpuMs();
  const result = await run();
  return { ms: cpuMs() - start, result };
};

void test("a file check and a 50-file bulk check stay fast on a large PR", async (t) => {
  resetUndo();
  const { root, oids } = buildPr(t);
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-perf-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const session = sessionFor(root, oids, {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  const head = oids.at(-1)!;

  // Seed marks: check a few files in every commit view.
  const seedStart = cpuMs();
  for (let k = 0; k < COMMITS; k++) {
    const oid = oids[k + 1]!;
    const touched = Array.from({ length: FILES }, (_, i) => i).filter(
      (i) => i % STRIDE === k % STRIDE,
    );
    await applyReviewWrite(session, {
      scope: oid,
      expectedHead: oid,
      changes: [],
      files: touched.slice(0, SEEDED_PER_COMMIT).map((i) => ({ path: pathOf(i), reviewed: true })),
      mode: "shown",
    });
  }
  const seedMs = cpuMs() - seedStart;
  const markCount = session.state.marks.length;
  assert.ok(markCount >= 2000, `seeded ${markCount} marks`);

  // Files no seed wrote, so both writes change records.
  const single = await timed(() =>
    applyReviewWrite(session, {
      scope: "head",
      expectedHead: head,
      changes: [],
      files: [{ path: pathOf(FILES - 1), reviewed: true }],
      mode: "shown",
    }),
  );
  const bulkPaths = Array.from({ length: 50 }, (_, i) => pathOf(FILES - 2 - i));
  const bulk = await timed(() =>
    applyReviewWrite(session, {
      scope: "head",
      expectedHead: head,
      changes: [],
      files: bulkPaths.map((path) => ({ path, reviewed: true })),
      mode: "shown",
    }),
  );
  // The same 50 files again, unchecked and re-checked: every line map is
  // cached by now, so this is the write path's own cost, without git.
  const bulkWrite = (reviewed: boolean) =>
    applyReviewWrite(session, {
      scope: "head",
      expectedHead: head,
      changes: [],
      files: bulkPaths.map((path) => ({ path, reviewed })),
      mode: "shown",
    });
  const uncheck = await timed(() => bulkWrite(false));
  const warm = await timed(() => bulkWrite(true));
  // The signal on its own, recomputed over every mark with the line maps warm.
  session.state.marks = [...session.state.marks];
  const signal = await timed(() => changedSinceReview(session));
  t.diagnostic(
    `marks=${markCount} seed(40 writes)=${seedMs.toFixed(0)}ms single=${single.ms.toFixed(1)}ms bulk50=${bulk.ms.toFixed(1)}ms bulk50-uncheck=${uncheck.ms.toFixed(1)}ms bulk50-warm=${warm.ms.toFixed(1)}ms signal=${signal.ms.toFixed(1)}ms entries=${signal.result.entries.length}`,
  );
  assert.equal(warm.result.response.files.filter((f) => f.reviewed).length, 50);
  assert.equal(single.result.response.files[0]?.reviewed, true);
  assert.equal(bulk.result.response.files.filter((f) => f.reviewed).length, 50);
  // Each checked file appears at head and in the four commits that touched it.
  assert.equal(single.result.response.views.length, 1 + COMMITS / STRIDE);
  assert.equal(bulk.result.response.views.length, 50 * (1 + COMMITS / STRIDE));
  assert.ok(single.ms < BOUND_MS, `single check took ${single.ms.toFixed(0)}ms`);
  assert.ok(bulk.ms < BOUND_MS, `bulk check took ${bulk.ms.toFixed(0)}ms`);
  assert.ok(uncheck.ms < WARM_BOUND_MS, `bulk uncheck took ${uncheck.ms.toFixed(0)}ms`);
  assert.ok(warm.ms < WARM_BOUND_MS, `warm bulk check took ${warm.ms.toFixed(0)}ms`);
  assert.ok(signal.ms < SIGNAL_BOUND_MS, `the signal took ${signal.ms.toFixed(0)}ms`);
});

void test("a carry-over of a rebased 50-commit PR with 2,000 records stays fast", async (t) => {
  resetUndo();
  const { root, oids } = buildPr(t, CARRY_COMMITS);
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-carry-perf-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const old = sessionFor(root, oids, { collapsed: [], notes: [], marks: [], acks: [] });
  for (let k = 0; k < CARRY_COMMITS; k++) {
    const oid = oids[k + 1]!;
    const touched = Array.from({ length: FILES }, (_, i) => i).filter(
      (i) => i % STRIDE === k % STRIDE,
    );
    await applyReviewWrite(old, {
      scope: oid,
      expectedHead: oid,
      changes: [],
      files: touched.slice(0, SEEDED_PER_COMMIT).map((i) => ({ path: pathOf(i), reviewed: true })),
      mode: "shown",
    });
  }
  const markCount = old.state.marks.length;
  assert.ok(markCount >= 2000, `seeded ${markCount} marks`);

  // Rebase the whole chain onto a base that adds one unrelated file.
  const base = oids[0]!;
  git(root, "reset", "-q", "--hard", base);
  writeFileSync(join(root, "README"), "new base\n");
  git(root, "add", "README");
  git(root, "commit", "-qm", "base2");
  const base2 = git(root, "rev-parse", "HEAD");
  git(root, "rebase", "-q", "--onto", base2, base, oids.at(-1)!);
  const rebased = git(root, "rev-list", "--reverse", `${base2}..HEAD`).split("\n");
  assert.equal(rebased.length, CARRY_COMMITS);
  // The same records, on the rewritten chain: every one is stranded.
  const next = sessionFor(root, [base2, ...rebased], old.state);

  const start = cpuMs();
  const plan = await planCarryOver(next, { online: true, shallow: false });
  assert.ok(plan);
  const result = await applyCarryOver(next, plan);
  const ms = cpuMs() - start;
  t.diagnostic(
    `marks=${markCount} carry-over=${ms.toFixed(0)}ms kept=${result.entry?.keptLines} lost=${result.entry?.lostLines}`,
  );
  assert.equal(plan.matched, CARRY_COMMITS);
  assert.equal(result.entry?.lostLines, 0);
  // One carried record per stranded one: none dropped, none doubled.
  assert.equal(next.state.marks.length, markCount);
  assert.ok(ms < BOUND_MS, `the carry-over took ${ms.toFixed(0)}ms`);
});
