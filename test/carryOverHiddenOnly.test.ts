import { test } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./helpers/reviewScenario.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { installGitBarrier } from "./helpers/gitBarrier.ts";
import { connectSse } from "./helpers/sse.ts";
import { flakyGit } from "./helpers/flakyGit.ts";

for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[k];

const BEFORE = "x\nb\n  c\n  d\n";
const AFTER = "x\nc\nd\nb\n";
const BEFORE_WS = "x\n  b\n  c\n  d\n";
const ROW = 4;

void test("1. hidden-mode tick on Task 4 row carries across push, stays hiddenOnly, lostLines is 0, hidden coverage still has the row", async (t) => {
  const s = await scenario(t, [{ "a.ts": BEFORE }, { "a.ts": AFTER }]);
  await s.setMode("hidden");
  const res = await s.lines("head", "a.ts", "RIGHT", ROW, ROW, true, "hidden");
  assert.equal(res.status, 200);

  await s.rewrite([
    { "a.ts": BEFORE, "unrelated.txt": "u\n" },
    { "a.ts": AFTER, "unrelated.txt": "u\n" },
  ]);

  const events = await connectSse(new URL(s.pr).origin);
  t.after(events.close);

  await s.session();
  await events.waitFor((chunks) => chunks.some((c) => c.includes("review-records-updated")));

  const after = await s.session();
  const entry = after.summary.carryOver;
  assert.ok(entry, "carry-over ran");
  assert.equal(entry.lostLines, 0);

  const marks = s.records().marks;
  assert.equal(marks.length, 1);
  assert.equal(marks[0]?.hiddenOnly, true);
  assert.deepEqual((await s.coverage("head", "a.ts", "hidden")).newLines, [ROW]);
});

void test("2. hidden-only tick rewritten onto new base that changes ticked line's base in real diff reads unreviewed with whitespace shown and reviewed in hidden mode", async (t) => {
  const s = await scenario(t, [{ "a.ts": BEFORE }, { "a.ts": AFTER }]);
  await s.setMode("hidden");
  const res = await s.lines("head", "a.ts", "RIGHT", ROW, ROW, true, "hidden");
  assert.equal(res.status, 200);

  await s.rewrite([{ "a.ts": BEFORE_WS }, { "a.ts": AFTER }]);

  const events = await connectSse(new URL(s.pr).origin);
  t.after(events.close);

  await s.session();
  await events.waitFor((chunks) => chunks.some((c) => c.includes("review-records-updated")));

  await s.setMode("shown");
  assert.deepEqual((await s.coverage("head", "a.ts", "shown")).newLines, []);
  await s.setMode("hidden");
  assert.deepEqual((await s.coverage("head", "a.ts", "hidden")).newLines, [ROW]);
});

void test("3. ordinary tick made with whitespace shown on a line that after push is changed only in hidden diff is kept (union rule) and counts in hidden mode", async (t) => {
  const s = await scenario(t, [{ "a.ts": BEFORE_WS }, { "a.ts": AFTER }]);
  await s.setMode("shown");
  const res = await s.lines("head", "a.ts", "RIGHT", ROW, ROW, true, "shown");
  assert.equal(res.status, 200);
  assert.equal(s.records().marks[0]?.hiddenOnly, undefined);

  await s.rewrite([{ "a.ts": BEFORE }, { "a.ts": AFTER }]);

  const events = await connectSse(new URL(s.pr).origin);
  t.after(events.close);

  await s.session();
  await events.waitFor((chunks) => chunks.some((c) => c.includes("review-records-updated")));

  const marks = s.records().marks;
  assert.equal(marks.length, 1);
  assert.equal(marks[0]?.hiddenOnly, undefined);
  await s.setMode("hidden");
  assert.deepEqual((await s.coverage("head", "a.ts", "hidden")).newLines, [ROW]);
});

void test("4. a mode toggle while a carry-over is being planned: the carry-over runs wholly in the new mode and the toggle pushes nothing", async (t) => {
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "10";
  t.after(() => {
    process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });

  const s = await scenario(t, [{ "a.ts": BEFORE }, { "a.ts": AFTER }, { "u.txt": "u\n" }]);
  await s.setMode("hidden");

  s.gh.respondWhen(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { clientMutationId: null } } }),
  );
  s.gh.respondWhen(
    "unmarkFileAsViewed",
    JSON.stringify({ data: { unmarkFileAsViewed: { clientMutationId: null } } }),
  );

  // Ticking row 4 on RIGHT and row 2 on LEFT fully reviews a.ts in hidden mode
  await s.lines(s.oids[1]!, "a.ts", "RIGHT", 4, 4, true, "hidden");
  await s.lines(s.oids[1]!, "a.ts", "LEFT", 2, 2, true, "hidden");

  // Drain initial Viewed call
  for (let i = 0; i < 200; i++) {
    const calls = s.gh.requests().filter((r: FakeRecordedRequest) => {
      const str = JSON.stringify(r.body ?? "");
      return str.includes("markFileAsViewed") || str.includes("unmarkFileAsViewed");
    });
    if (calls.length > 0) {
      await new Promise((r) => setTimeout(r, 50));
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }

  await s.rewrite([{ "a.ts": BEFORE, "z.txt": "z\n" }, { "a.ts": AFTER }, { "u.txt": "u\n" }]);

  const statusPayload = JSON.stringify({
    id: "PR_smoke1",
    number: 1,
    headRefOid: s.oids[2],
    updatedAt: "2026-09-01T00:09:00Z",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    reviews: [],
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
  });

  for (let i = 0; i < 5; i++) {
    s.gh.respondWhen("mergeStateStatus", statusPayload);
  }
  s.gh.respondWhen(
    "unmarkFileAsViewed",
    JSON.stringify({ data: { unmarkFileAsViewed: { clientMutationId: null } } }),
  );

  const events = await connectSse(new URL(s.pr).origin);
  t.after(events.close);

  // Holds planning's hidden warm-up diff. Pinning inside the write turn is guaranteed
  // structurally (the mode is read once at the top of applyCarryOverNow and passed explicitly)
  // and mutation-proven on the write path in test/reviewWritesMode.test.ts.
  const barrier = installGitBarrier(t, `*"diff"*"-w"*`);
  const sessionPromise = s.session();
  await barrier.captured();

  await s.setMode("shown");

  barrier.release();
  await sessionPromise;

  await events.waitFor((chunks) => chunks.some((c) => c.includes("review-records-updated")));
  await new Promise((r) => setTimeout(r, 100));

  const viewedCalls = s.gh.requests().filter((r: FakeRecordedRequest) => {
    const str = JSON.stringify(r.body ?? "");
    return str.includes("markFileAsViewed") || str.includes("unmarkFileAsViewed");
  });
  assert.equal(viewedCalls.length, 0);
});

void test("5. failing hidden diff during carry-over planning reports git failed (incomplete) and keeps stranded marks untouched", async (t) => {
  const s = await scenario(t, [{ "a.ts": BEFORE }, { "a.ts": AFTER }]);
  await s.setMode("hidden");
  await s.lines("head", "a.ts", "RIGHT", ROW, ROW, true, "hidden");

  const gits = flakyGit(t, "diff", undefined, { glob: `*"diff"*"-w"*` });

  await s.rewrite([
    { "a.ts": BEFORE, "unrelated.txt": "u\n" },
    { "a.ts": AFTER, "unrelated.txt": "u\n" },
  ]);

  gits.fail();

  await s.session();

  // Poll for carry-over incomplete entry in s.records().carryOvers
  let entry = null;
  for (let i = 0; i < 50; i++) {
    const records = s.records();
    entry = records.carryOvers?.find((e) => e.incomplete);
    if (entry) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.ok(entry, "carry-over entry recorded incomplete: true");
  assert.equal(entry.incomplete, true);

  // Assert the hidden-only record is still there, unchanged, and still hiddenOnly
  const marks = s.records().marks;
  assert.equal(marks.length, 1);
  assert.equal(marks[0]?.hiddenOnly, true);
  assert.equal(marks[0]?.newRange?.[0], ROW);
});
