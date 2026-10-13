// The carry-over cost of the single review write path (src/reviewWrites.ts)
// on a rebased large PR: 50 commits, ~300 files, ~2000 marks.
// Timings are CPU time, not wall-clock: the suite runs test files in
// parallel, which stretches wall-clock time several-fold and CPU time barely.

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { resetForTests as resetUndo } from "../src/reviewUndo.ts";
import { applyCarryOver, applyReviewWrite } from "../src/reviewWrites.ts";
import { planCarryOver } from "../src/carryOver.ts";
import {
  BOUND_MS,
  CARRY_COMMITS,
  FILES,
  SEEDED_PER_COMMIT,
  STRIDE,
  buildPr,
  cpuMs,
  git,
  pathOf,
} from "./helpers/reviewWritePerfFixture.ts";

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
