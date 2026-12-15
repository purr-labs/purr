// Hidden-only marks retire (design 2026-12-09 §7): a hidden-mode write
// clips to the hidden set, which lies inside the real set, so it writes
// ordinary marks only; a legacy hidden-only record on disk is dropped where
// records are loaded, so no consumer sees it. Legacy records are seeded
// explicitly, by editing the state file an earlier purr wrote.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Mark, MovedSinceReviewPayload } from "@purr/api-types";
import { scenario, type Commit } from "./helpers/reviewScenario.ts";
import { connectSse } from "./helpers/sse.ts";
import { tmpDir } from "./helpers/tmp.ts";

for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[k];

const filler = (name: string): string =>
  Array.from({ length: 25 }, (_, i) => `export const ${name}_${i + 1} = ${i + 1};`).join("\n") +
  "\n";
const func = (name: string): string =>
  `export function ${name}(): number {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}\n`;

/** legacy.ts and plain.ts each gain a function at the top, above their filler. */
const BASE: Commit = { "legacy.ts": filler("legacy"), "plain.ts": filler("plain") };
const ADDED: Commit = {
  "legacy.ts": func("legacyTotal") + "\n" + filler("legacy"),
  "plain.ts": func("plainTotal") + "\n" + filler("plain"),
};
/** Each function moved below its filler. */
const MOVED: Commit = {
  "legacy.ts": filler("legacy") + "\n" + func("legacyTotal"),
  "plain.ts": filler("plain") + "\n" + func("plainTotal"),
};
const FUNCTION = [1, 2, 3, 4, 5];

const legacyOnly = (marks: Mark[]): Mark[] =>
  marks.map((m) => (m.path === "legacy.ts" ? { ...m, hiddenOnly: true as const } : m));

/** Both functions ticked with whitespace shown, then legacy.ts's record made hidden-only on disk. */
const seeded = async (t: TestContext, paths = ["legacy.ts", "plain.ts"]) => {
  const s = await scenario(t, [BASE, ADDED]);
  for (const path of paths) {
    assert.equal((await s.lines("head", path, "RIGHT", 1, 5, true)).status, 200);
  }
  await s.editRecords(legacyOnly);
  return s;
};

const isolateMoveCache = (t: TestContext): void => {
  const previous = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = tmpDir(t, "purr-legacy-hidden-moves-");
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = previous;
  });
};

void test("a legacy hidden-only record counts in neither mode, and the next write drops it", async (t) => {
  const s = await seeded(t);
  for (const mode of ["shown", "hidden"] as const) {
    await s.setMode(mode);
    assert.deepEqual((await s.coverage("head", "legacy.ts", mode)).newLines, [], mode);
    assert.deepEqual((await s.coverage("head", "plain.ts", mode)).newLines, FUNCTION, mode);
  }

  await s.setMode("shown");
  assert.equal((await s.lines("head", "plain.ts", "RIGHT", 6, 6, true)).status, 200);
  const marks = s.records().marks;
  assert.deepEqual(
    marks.map((m) => m.path),
    ["plain.ts"],
  );
  assert.ok(marks.every((m) => m.hiddenOnly === undefined));
});

void test("a legacy hidden-only record gives no changed-since or moved-since signal", async (t) => {
  isolateMoveCache(t);
  const s = await seeded(t);
  await s.push(MOVED);

  const summary = (await s.session()).summary;
  assert.deepEqual(
    summary.changedSinceReview.map((e) => e.path),
    ["plain.ts"],
  );

  let moved: MovedSinceReviewPayload | null = null;
  for (let attempt = 0; attempt < 100; attempt++) {
    const res = await fetch(`${s.pr}/moves/since-review`);
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    moved = (await res.json()) as MovedSinceReviewPayload;
    if (!moved.pending) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(moved && !moved.pending, "detection settled");
  assert.deepEqual(
    moved.moves.map((m) => m.source.path),
    ["plain.ts"],
  );
});

void test("a legacy hidden-only record is not carried and not reported lost", async (t) => {
  const s = await seeded(t);
  await s.rewrite([
    { ...BASE, "unrelated.txt": "u\n" },
    { ...ADDED, "unrelated.txt": "u\n" },
  ]);
  const events = await connectSse(new URL(s.pr).origin);
  t.after(events.close);
  await s.session();
  await events.waitFor((chunks) => chunks.some((c) => c.includes("review-records-updated")));

  const entry = (await s.session()).summary.carryOver;
  assert.ok(entry, "plain.ts's record carried");
  assert.equal(entry.keptLines, FUNCTION.length);
  assert.equal(entry.lostLines, 0);
  const marks = s.records().marks;
  assert.deepEqual(
    marks.map((m) => [m.path, m.markedAt, m.hiddenOnly]),
    [["plain.ts", s.oids.at(-1), undefined]],
  );
});

void test("a legacy hidden-only record alone strands no revision", async (t) => {
  const s = await seeded(t, ["legacy.ts"]);
  await s.rewrite([
    { ...BASE, "unrelated.txt": "u\n" },
    { ...ADDED, "unrelated.txt": "u\n" },
  ]);
  const events = await connectSse(new URL(s.pr).origin);
  t.after(events.close);
  await s.session();
  await assert.rejects(
    events.waitFor((chunks) => chunks.some((c) => c.includes("review-records-updated")), 1_500),
  );
  assert.equal((await s.session()).summary.carryOver, null);
  assert.deepEqual(s.records().carryOvers, []);
});

/** Indentation-only reshuffle: `-w` aligned `b` across blocks, the shown diff does not. */
const REORDER_BEFORE = "x\nb\n  c\n  d\n";
const REORDER_AFTER = "x\nc\nd\nb\n";

void test("a hidden-mode write writes ordinary marks, and they count once whitespace is shown", async (t) => {
  const s = await scenario(t, [{ "a.ts": REORDER_BEFORE }, { "a.ts": REORDER_AFTER }]);
  await s.setMode("hidden");
  assert.equal((await s.check("a.ts", "head", true, "hidden")).status, 200);
  const hidden = await s.coverage("head", "a.ts", "hidden");
  assert.deepEqual(hidden, { newLines: [2, 3], oldLines: [3, 4] });
  assert.ok(s.records().marks.length > 0);
  assert.ok(s.records().marks.every((m) => m.hiddenOnly === undefined));

  await s.setMode("shown");
  assert.deepEqual(await s.coverage("head", "a.ts", "shown"), hidden);
  await s.setMode("hidden");
  assert.deepEqual(await s.coverage("head", "a.ts", "hidden"), hidden);
});
