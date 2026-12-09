// Carry-over reads the target's shown scope diff (design 2026-12-09 §7: the
// hidden set lies inside it). What must hold whatever that read does.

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
/** `c`: a row both views add. */
const ROW = 2;

void test("a mode toggle while a carry-over is being planned pushes no Viewed change", async (t) => {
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

  // Ticking every changed row (new 2–3, old 3–4) reviews a.ts in both modes.
  await s.lines(s.oids[1]!, "a.ts", "RIGHT", 2, 3, true, "hidden");
  await s.lines(s.oids[1]!, "a.ts", "LEFT", 3, 4, true, "hidden");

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

  // Holds the first scope diff the new session reads, which planning waits on.
  const barrier = installGitBarrier(t, `*" diff --unified=1 "*`);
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

void test("a failing scope diff during carry-over planning reports git failed (incomplete) and keeps stranded marks untouched", async (t) => {
  const s = await scenario(t, [{ "a.ts": BEFORE }, { "a.ts": AFTER }]);
  await s.lines("head", "a.ts", "RIGHT", ROW, ROW, true);
  const before = s.records().marks;
  assert.equal(before.length, 1);

  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ --unified=1\\ *" });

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

  // The stranded record is still there, unchanged.
  assert.deepEqual(s.records().marks, before);
});
