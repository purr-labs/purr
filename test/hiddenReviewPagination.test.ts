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

const rowsOf = async (url: string): Promise<DiffRow[]> => {
  const res = await fetch(url);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const diff = (await res.json()) as { files: DiffFile[] };
  assert.equal(diff.files.length, 1);
  return diff.files[0]!.hunks.flatMap((hunk) =>
    hunk.lines.flatMap((line): DiffRow[] => {
      if (line.type === "del" && line.oldNumber !== null)
        return [{ side: "LEFT", line: line.oldNumber }];
      if (line.type === "add" && line.newNumber !== null)
        return [{ side: "RIGHT", line: line.newNumber }];
      return [];
    }),
  );
};

// The chain moved out of the object is a real change the shown diff does
// not pair: hiding whitespace keeps the shown alignment (design 2026-12-09
// §1, §7), where `-w` realigned it and ticks there wrote hidden-only marks.
void test("motivating file: an extracted chain reads and finishes the same with whitespace hidden", async (t) => {
  const s = await scenario(t, [{ "pagination.ts": BEFORE }, { "pagination.ts": AFTER }]);
  await s.setMode("hidden");

  const rows = await rowsOf(`${s.pr}/diff?path=pagination.ts&ws=hide`);
  assert.deepEqual(rows, await rowsOf(`${s.pr}/diff?path=pagination.ts`));
  assert.equal(rows.length, 18);

  for (const r of rows) {
    const res = await s.lines("head", "pagination.ts", r.side, r.line, r.line, true, "hidden");
    assert.equal(res.status, 200);
  }
  assert.ok(s.records().marks.every((m) => m.hiddenOnly === undefined));

  for (const mode of ["hidden", "shown"] as const) {
    await s.setMode(mode);
    const session = await s.session();
    const file = session.headFiles.find((f) => f.path === "pagination.ts");
    assert.ok(file, mode);
    assert.equal(file.reviewed, true, mode);
    assert.equal(file.coverage?.covered, rows.length, mode);
    assert.equal(file.coverage?.total, rows.length, mode);
    assert.equal(session.summary.reviewed, 1, mode);
  }
});
