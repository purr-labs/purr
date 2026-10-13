// The per-write cost of the single review write path (src/reviewWrites.ts)
// on a large PR: ~40 commits, ~300 files, ~2000 marks. A write recomputes the
// coverage of every view the affected files appear in (`viewsOf`), each a
// projection of the view's files against the marks; this keeps that cost in
// check with a generous bound and reports the timings as test diagnostics.
// Timings are CPU time, not wall-clock: the suite runs test files in
// parallel, which stretches wall-clock time several-fold and CPU time barely.

import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { resetForTests as resetUndo } from "../src/reviewUndo.ts";
import { applyReviewWrite } from "../src/reviewWrites.ts";
import { changedSinceReview } from "../src/changedSinceReview.ts";
import {
  BOUND_MS,
  COMMITS,
  FILES,
  SEEDED_PER_COMMIT,
  SIGNAL_BOUND_MS,
  STRIDE,
  WARM_BOUND_MS,
  buildPr,
  cpuMs,
  pathOf,
  timed,
} from "./helpers/reviewWritePerfFixture.ts";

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
