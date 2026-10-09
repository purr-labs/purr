import { test } from "node:test";
import assert from "node:assert/strict";
import type { DiffFile } from "@purr/api-types";
import { scenario } from "./helpers/reviewScenario.ts";

const BEFORE = `export const filterOptionsSchema = z.object({
  maxItems: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^\\d+$/)
    .transform(Number)
    .default("50"),
});
`;

const AFTER = `const maxItemsSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^\\d+$/)
  .transform(Number)
  .default("50");

export const filterOptionsSchema = z.object({
  maxItems: maxItemsSchema,
});
`;

interface DiffRow {
  side: "LEFT" | "RIGHT";
  line: number;
}

void test("motivating file: filterOptionsSchema ticks while hidden and leaves moved zod chain unreviewed when shown", async (t) => {
  const s = await scenario(t, [{ "pagination.ts": BEFORE }, { "pagination.ts": AFTER }]);
  await s.setMode("hidden");

  // 1. In hidden mode, fetch the diff
  const diffRes = await fetch(`${s.pr}/diff?path=pagination.ts&ws=hide`);
  assert.equal(diffRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const diff = (await diffRes.json()) as { files: DiffFile[] };
  assert.equal(diff.files.length, 1);
  const file = diff.files[0]!;

  const rows: DiffRow[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === "del" && typeof line.oldNumber === "number") {
        rows.push({ side: "LEFT", line: line.oldNumber });
      } else if (line.type === "add" && typeof line.newNumber === "number") {
        rows.push({ side: "RIGHT", line: line.newNumber });
      }
    }
  }

  // Confirm the full set of -w rows (both sides) the test relies on:
  assert.deepEqual(rows, [
    { side: "LEFT", line: 1 },
    { side: "LEFT", line: 2 },
    { side: "RIGHT", line: 1 },
    { side: "LEFT", line: 9 },
    { side: "RIGHT", line: 8 },
    { side: "RIGHT", line: 9 },
    { side: "RIGHT", line: 10 },
    { side: "RIGHT", line: 11 },
  ]);

  // 2. Both copies of filterOptionsSchema tick
  const resDel1 = await s.lines("head", "pagination.ts", "LEFT", 1, 1, true, "hidden");
  assert.equal(resDel1.status, 200);
  const resAdd10 = await s.lines("head", "pagination.ts", "RIGHT", 10, 10, true, "hidden");
  assert.equal(resAdd10.status, 200);

  const covAfterTwo = await s.coverage("head", "pagination.ts", "hidden");
  assert.ok(covAfterTwo.oldLines.includes(1));
  assert.ok(covAfterTwo.newLines.includes(10));

  // Both copies are kept as hidden-only marks because the shown diff keeps the line unchanged
  const hiddenMarks = s.records().marks.filter((m) => m.hiddenOnly);
  assert.equal(hiddenMarks.length, 2);

  // 3. Every hunk reaches ✓ (tick all remaining rows in hidden mode)
  for (const r of rows) {
    if ((r.side === "LEFT" && r.line === 1) || (r.side === "RIGHT" && r.line === 10)) continue;
    const res = await s.lines("head", "pagination.ts", r.side, r.line, r.line, true, "hidden");
    assert.equal(res.status, 200);
  }

  const covHidden = await s.coverage("head", "pagination.ts", "hidden");
  for (const r of rows) {
    if (r.side === "LEFT") {
      assert.ok(covHidden.oldLines.includes(r.line), `LEFT line ${r.line} covered`);
    } else {
      assert.ok(covHidden.newLines.includes(r.line), `RIGHT line ${r.line} covered`);
    }
  }

  // File reads reviewed in hidden mode
  const hiddenSession = await s.session();
  const hiddenFile = hiddenSession.headFiles.find((f) => f.path === "pagination.ts");
  assert.ok(hiddenFile);
  assert.equal(hiddenFile.reviewed, true);
  assert.equal(hiddenFile.coverage?.covered, hiddenFile.coverage?.total);
  assert.equal(hiddenFile.coverage?.total, rows.length);
  assert.equal(hiddenSession.summary.reviewed, 1);

  // 4. With whitespace shown: the moved zod chain reads unreviewed
  await s.setMode("shown");
  const shownSession = await s.session();
  const shownFile = shownSession.headFiles.find((f) => f.path === "pagination.ts");
  assert.ok(shownFile);
  assert.equal(shownFile.reviewed, false);

  const shownCov = await s.coverage("head", "pagination.ts", "shown");
  // The moved zod chain lines (indentation changed) were context in hidden mode,
  // so they were not ticked and remain unreviewed in shown mode:
  for (let l = 2; l <= 7; l++) {
    assert.equal(
      shownCov.newLines.includes(l),
      false,
      `line ${l} of moved zod chain should be unreviewed`,
    );
  }
  // The hidden-only marks do not count in shown coverage
  assert.equal(shownCov.oldLines.includes(1), false);
  assert.equal(shownCov.newLines.includes(10), false);
});
