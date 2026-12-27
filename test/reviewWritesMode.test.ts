import { test } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./helpers/reviewScenario.ts";
import { sessionFor } from "./helpers/prServer.ts";
import { applyReviewWrite, pushViewedForModeFlip } from "../src/reviewWrites.ts";

// `-w` aligned `b` across the moved, re-indented lines; the shown diff adds
// c and d (new 2–3) and removes the indented pair (old 3–4), and the hidden
// view keeps that alignment (design 2026-12-09 §7).
const BEFORE = "x\nb\n  c\n  d\n";
const AFTER = "x\nc\nd\nb\n";
/** `b`: a row `-w` showed as added, context in the shown diff. */
const ROW = 4;
/** `c`: a row both views add. */
const ADDED = 2;

const viewedRequestsOf = (gh: { requests: () => { endpoint: string; body?: unknown }[] }) =>
  gh.requests().filter((r) => {
    if (r.endpoint !== "graphql") return false;
    const q =
      typeof r.body === "object" &&
      r.body !== null &&
      "query" in r.body &&
      typeof (r.body as Record<string, unknown>).query === "string"
        ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          ((r.body as Record<string, unknown>).query as string)
        : "";
    return q.includes("markFileAsViewed") || q.includes("unmarkFileAsViewed");
  });

void test("a hidden-mode tick on a row the shown diff leaves as context writes nothing", async (t) => {
  const s = await scenario(t, [{ "a.ts": BEFORE }, { "a.ts": AFTER }]);
  await s.setMode("hidden");
  const res = await s.lines("head", "a.ts", "RIGHT", ROW, ROW, true, "hidden");
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const body = (await res.json()) as { mode: string };
  assert.equal(body.mode, "hidden");
  assert.deepEqual((await s.coverage("head", "a.ts", "hidden")).newLines, []);
  assert.deepEqual(s.records().marks, []);
});

void test("a hidden-mode tick on a line both diffs change is ordinary", async (t) => {
  const BEFORE_BOTH = "x\nb\n  c\n  d\n\nz\n";
  const AFTER_BOTH = "x\nc\nd\nb\n\nZ\n";
  const BOTH_ROW = 6;
  const s = await scenario(t, [{ "a.ts": BEFORE_BOTH }, { "a.ts": AFTER_BOTH }]);
  await s.setMode("hidden");
  const res = await s.lines("head", "a.ts", "RIGHT", BOTH_ROW, BOTH_ROW, true, "hidden");
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const body = (await res.json()) as { mode: string };
  assert.equal(body.mode, "hidden");
  assert.deepEqual((await s.coverage("head", "a.ts", "hidden")).newLines, [BOTH_ROW]);
  await s.setMode("shown");
  assert.deepEqual((await s.coverage("head", "a.ts", "shown")).newLines, [BOTH_ROW]);
  assert.equal(s.records().marks.filter((m) => m.hiddenOnly).length, 0);
});

void test("a write made in the old mode is refused and changes nothing", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  await s.setMode("hidden");
  const before = s.records().marks.length;
  const res = await s.lines("head", "a.ts", "RIGHT", 1, 1, true, "shown");
  assert.equal(res.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const payload = (await res.json()) as { error: string; code?: string };
  assert.equal(payload.code, "stale_mode");
  assert.equal(s.records().marks.length, before);
});

void test("a write body without mode answers 400", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  const res = await fetch(`${s.pr}/reviewed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: "a.ts",
      reviewed: true,
      expectedHead: s.oids[1],
    }),
  });
  assert.equal(res.status, 400);
});

void test("a file entry for a file with nothing to review in hidden mode is a no-op", async (t) => {
  const s = await scenario(t, [{ "ws.ts": "a\n  b\n" }, { "ws.ts": "a\n    b\n" }]);
  await s.setMode("hidden");
  const beforeAcks = s.records().acks.length;
  const beforeMarks = s.records().marks.length;
  const res = await s.check("ws.ts", "head", true, "hidden");
  assert.equal(res.status, 200);
  assert.equal(s.records().acks.length, beforeAcks);
  assert.equal(s.records().marks.length, beforeMarks);
});

/**
 * Against the base `guard.ts` changed by indentation alone; a guard reviewed at the first push is
 * gone. `plain.ts` changed by indentation and nothing else.
 */
const guardGone = async (t: Parameters<typeof scenario>[0]) => {
  const s = await scenario(t, [
    { "lib/guard.ts": "run() {\n  go();\n}\n", "lib/plain.ts": "a\n  b\n" },
    { "lib/guard.ts": "run() {\n  check();\n    go();\n}\n", "lib/plain.ts": "a\n    b\n" },
    { "lib/guard.ts": "run() {\n    go();\n}\n" },
  ]);
  assert.equal((await s.check("lib/guard.ts", s.oids[1]!, true)).status, 200);
  await s.setMode("hidden");
  const state = async () => {
    const { summary, headFiles } = await s.session();
    const fileOf = (path: string) => headFiles.find((f) => f.path === path);
    return { summary, guard: fileOf("lib/guard.ts"), plain: fileOf("lib/plain.ts") };
  };
  return { s, state };
};

void test("hiding whitespace does not hide a removal in a file it leaves nothing else of", async (t) => {
  const { s, state } = await guardGone(t);
  const before = await state();
  assert.deepEqual(
    [before.guard?.nothingToReview, before.guard?.reviewed, before.guard?.coverage],
    [undefined, false, { covered: 0, total: 0, outstanding: 1 }],
  );
  assert.equal(before.plain?.nothingToReview, true);
  assert.deepEqual([before.summary.reviewed, before.summary.total], [0, 1]);

  const res = await s.check("lib/guard.ts", "head", true, "hidden");
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as { removedLines: number; blocked: string[] };
  assert.deepEqual([body.removedLines, body.blocked], [1, []]);
  const after = await state();
  assert.equal(after.guard?.nothingToReview, true);
  assert.deepEqual(after.summary.changedSinceReview, []);
  // What whitespace hides was not shown, so the check writes the removal and nothing else.
  assert.deepEqual(
    s
      .records()
      .marks.filter((m) => m.markedAt === s.oids.at(-1))
      .map((m) => [m.oldRange, m.newRange]),
    [[[2, 2], null]],
  );
});

void test("a folder check with whitespace hidden covers the removal, and says so", async (t) => {
  const { s, state } = await guardGone(t);
  const acks = s.records().acks.length;
  const res = await s.write(
    "reviewed/bulk",
    {
      commit: "head",
      reviewed: true,
      paths: ["lib/guard.ts", "lib/plain.ts"],
      expectedHead: s.oids.at(-1)!,
    },
    "hidden",
  );
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  assert.equal(((await res.json()) as { removedLines: number }).removedLines, 1);
  assert.equal((await state()).guard?.nothingToReview, true);
  assert.equal(s.records().acks.length, acks);
});

void test("Undo round-trip on a mark written with whitespace hidden clears and restores the record", async (t) => {
  const s = await scenario(t, [{ "a.ts": BEFORE }, { "a.ts": AFTER }]);
  await s.setMode("hidden");
  const res = await s.lines("head", "a.ts", "RIGHT", ADDED, ADDED, true, "hidden");
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const data = (await res.json()) as { transactionId: string };
  assert.equal(s.records().marks.length, 1);

  const undoRes = await s.write("review/undo", { transactionId: data.transactionId }, "hidden");
  assert.equal(undoRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const undoData = (await undoRes.json()) as { undone: boolean; mode: string };
  assert.equal(undoData.undone, true);
  assert.equal(undoData.mode, "hidden");
  assert.equal(s.records().marks.length, 0);

  const againRes = await s.lines("head", "a.ts", "RIGHT", ADDED, ADDED, true, "hidden");
  assert.equal(againRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const againData = (await againRes.json()) as { transactionId: string };
  assert.equal(s.records().marks.length, 1);

  const undoRes2 = await s.write(
    "review/undo",
    { transactionId: againData.transactionId },
    "hidden",
  );
  assert.equal(undoRes2.status, 200);
  assert.equal(s.records().marks.length, 0);
});

void test("whitespace toggle to hidden pushes Viewed true exactly for files it completes, and dedupes on flip back/forth", async (t) => {
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "10";
  t.after(() => {
    process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });

  const s = await scenario(t, [
    { "a.ts": "x\n b\n", "b.ts": "1\n", "c.ts": "ws\n  y\n" },
    { "a.ts": "x\n  b\nz\n", "b.ts": "2\n", "c.ts": "ws\n    y\n" },
  ]);

  s.gh.respondWhen(
    "mergeStateStatus",
    JSON.stringify({
      id: "PR_smoke1",
      number: 1,
      headRefOid: s.oids[1],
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
    }),
  );
  s.gh.respondWhen(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { clientMutationId: null } } }),
  );
  s.gh.respondWhen(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { clientMutationId: null } } }),
  );
  s.gh.respondWhen(
    "unmarkFileAsViewed",
    JSON.stringify({ data: { unmarkFileAsViewed: { clientMutationId: null } } }),
  );

  await s.setMode("shown");
  const wsRes = await s.check("c.ts", "head", true, "shown");
  assert.equal(wsRes.status, 200);

  const res2 = await s.lines("head", "a.ts", "RIGHT", 3, 3, true, "shown");
  assert.equal(res2.status, 200);

  for (let i = 0; i < 200; i++) {
    const cList = viewedRequestsOf(s.gh).filter((r) =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      (r.body as { query: string }).query.includes("markFileAsViewed"),
    );
    if (cList.length >= 2) break;
    await new Promise((r) => setTimeout(r, 10));
  }

  const callsBeforeHidden = viewedRequestsOf(s.gh).filter((r) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    (r.body as { query: string }).query.includes("markFileAsViewed"),
  ).length;

  await s.setMode("hidden");
  await new Promise((r) => setTimeout(r, 100));

  const viewedCallsAfterHidden = viewedRequestsOf(s.gh);

  assert.equal(viewedCallsAfterHidden.length, callsBeforeHidden + 1);
  const lastReq = viewedCallsAfterHidden[viewedCallsAfterHidden.length - 1]!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const lastBody = (lastReq.body ?? {}) as {
    query?: string;
    variables?: { input?: { path?: string } };
  };
  assert.ok(lastBody.query?.includes("markFileAsViewed"));
  assert.equal(lastBody.variables?.input?.path, "a.ts");

  const callsBeforeShown = viewedCallsAfterHidden.length;

  await s.setMode("shown");
  await new Promise((r) => setTimeout(r, 100));

  const viewedCallsAfterShown = viewedRequestsOf(s.gh);

  assert.equal(viewedCallsAfterShown.length, callsBeforeShown);

  const callsBeforeHidden2 = viewedCallsAfterShown.length;

  await s.setMode("hidden");
  await new Promise((r) => setTimeout(r, 100));

  const viewedCallsAfterHidden2 = viewedRequestsOf(s.gh);

  assert.equal(viewedCallsAfterHidden2.length, callsBeforeHidden2);
});

void test("a whitespace flip pushes nothing for an already Viewed file", async (t) => {
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "10";
  t.after(() => {
    process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });

  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }]);
  s.gh.respondWhen(
    "mergeStateStatus",
    JSON.stringify({
      id: "PR_smoke1",
      number: 1,
      headRefOid: s.oids[1],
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
    }),
  );
  s.gh.respondWhen(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { clientMutationId: null } } }),
  );

  await s.setMode("shown");
  const res = await s.check("a.ts", "head", true, "shown");
  assert.equal(res.status, 200);

  let viewedCalls: ReturnType<typeof viewedRequestsOf> = [];
  for (let i = 0; i < 200; i++) {
    viewedCalls = viewedRequestsOf(s.gh).filter((r) =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      (r.body as { query: string }).query.includes("markFileAsViewed"),
    );
    if (viewedCalls.length > 0) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(viewedCalls.length, 1);

  await s.setMode("hidden");
  await new Promise((r) => setTimeout(r, 100));

  viewedCalls = viewedRequestsOf(s.gh).filter((r) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    (r.body as { query: string }).query.includes("markFileAsViewed"),
  );
  assert.equal(viewedCalls.length, 1);
});

void test("a stale Undo after a mode toggle is rejected without withdrawing Viewed", async (t) => {
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "10";
  t.after(() => {
    process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });

  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "2\n" }, { "b.ts": "x\n" }]);
  s.gh.respondWhen(
    "mergeStateStatus",
    JSON.stringify({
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
    }),
  );
  s.gh.respondWhen(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { clientMutationId: null } } }),
  );

  await s.setMode("hidden");

  // Re-sequenced per Task 7 Fix 2: hidden-mode writes now warm their hidden
  // diffs in prefetchWriteDiffs, so answerReviewWrite makes no git calls.
  // The write completes in hidden mode, the mode toggles to shown, and the
  // subsequent Undo in the old mode is rejected as stale without withdrawing Viewed.
  const writeRes = await s.check("a.ts", "head", true, "hidden");
  assert.equal(writeRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const writeBody = (await writeRes.json()) as { mode: string };
  assert.equal(writeBody.mode, "hidden");

  await s.setMode("shown");

  const undoRes = await s.write("review/undo", {}, "hidden");
  assert.equal(undoRes.status, 400);

  let viewedCalls: ReturnType<typeof viewedRequestsOf> = [];
  for (let i = 0; i < 200; i++) {
    viewedCalls = viewedRequestsOf(s.gh);
    if (viewedCalls.length > 0) {
      await new Promise((r) => setTimeout(r, 50));
      viewedCalls = viewedRequestsOf(s.gh);
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(viewedCalls.length, 1);
  assert.ok(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    (viewedCalls[0]!.body as { query: string }).query.includes("markFileAsViewed"),
  );
});

void test("pushViewedForModeFlip excludes nothingToReview files and includes completed real files", async (t) => {
  // real.ts: one real change and one re-indent in the same block; only the
  // real change is ticked, so the file completes once whitespace is hidden.
  const s = await scenario(t, [
    { "ws.ts": "a\n  b\n", "real.ts": "one\n  two\nthree\n" },
    { "ws.ts": "a\n    b\n", "real.ts": "ONE\n    two\nthree\n" },
  ]);
  const session = sessionFor(s.root, s.oids, {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });

  await applyReviewWrite(session, {
    scope: "head",
    changes: [
      { path: "real.ts", side: "LEFT", start: 1, end: 1, on: true },
      { path: "real.ts", side: "RIGHT", start: 1, end: 1, on: true },
    ],
    files: [{ path: "ws.ts", reviewed: true }],
    mode: "shown",
  });

  const flips = await pushViewedForModeFlip(session, "shown", "hidden");
  assert.deepEqual(flips, [{ path: "real.ts", reviewed: true }]);
});
