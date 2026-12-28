// The single review write path (src/reviewWrites.ts) driven through its
// routes: file checks write marks (or acks), every write pins the head,
// failures roll back exactly, and Undo restores the exact record delta.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { commitTree, scenario } from "./helpers/reviewScenario.ts";

import { commitFile, initRepo, postJson, sessionFor, startPrServer } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { reconcileScopes } from "../src/reconcileScopes.ts";
import { sessionsOf } from "../src/server.ts";
import {
  applyCarryOver,
  applyReviewWrite as applyReviewWriteRaw,
  CommittedError,
  reviewKey,
  undoReviewWrite,
  type ReviewWrite,
} from "../src/reviewWrites.ts";
import type { WhitespaceMode } from "@purr/api-types";
import { resetForTests as resetUndo, undoTop } from "../src/reviewUndo.ts";
import { ensureScope } from "../src/scopeResolver.ts";
import { warmMergeCommits, type GitHubSession } from "../src/review.ts";
import { buildShapes } from "./helpers/prRelativeScenarios.ts";
import { BadRequest } from "../src/scope.ts";
import type { CarryOverPlan } from "../src/carryOver.ts";
import * as store from "../src/state.ts";

const applyReviewWrite = (
  session: GitHubSession,
  write: Omit<ReviewWrite, "mode"> & { mode?: WhitespaceMode },
) => applyReviewWriteRaw(session, { mode: write.mode ?? "shown", ...write });

// Uncheck forgets the review (uncheck-forgets spec §2).

type S = Awaited<ReturnType<typeof scenario>>;
const headEntry = async (s: S, path: string) =>
  (await s.session()).summary.changedSinceReview.find((e) => e.headPath === path);
const headFile = async (s: S, path: string) =>
  (await s.session()).headFiles.find((f) => f.path === path)!;

void test("a line one of whose reviews cleared is not listed under the other", async (t) => {
  // c1's review pairs B with X and W; the newer one at c2 with X alone.
  const s = await scenario(t, [
    { "a.ts": "0\n" },
    { "a.ts": "0\nA\nB\nC\n" },
    { "a.ts": "0\nA\nB\nW\nC\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  assert.equal((await s.lines("head", "a.ts", "RIGHT", 3, 3, true)).status, 200);
  await s.push({ "a.ts": "0\nA\nB!\nW\nC\n" });
  assert.ok(await headEntry(s, "a.ts"));
  assert.equal((await s.lines("head", "a.ts", "RIGHT", 3, 3, true)).status, 200);
  assert.equal(await headEntry(s, "a.ts"), undefined);
  assert.equal((await headFile(s, "a.ts")).reviewed, false);
});

void test("a line reviewed in two views and rewritten is listed once and clears with its replacement", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "0\n" },
    { "a.ts": "0\nA\nB\nC\n" },
    { "a.ts": "0\nA\nB\nC\nD\n" },
  ]);
  assert.equal((await s.check("a.ts", s.oids[1]!, true)).status, 200);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  await s.push({ "a.ts": "0\nA\nB!\nC\nD\n" });
  const entry = await headEntry(s, "a.ts");
  assert.ok(entry);
  assert.equal(entry.lines, 1);
  assert.equal((await s.lines("head", "a.ts", "RIGHT", 3, 3, true)).status, 200);
  assert.equal(await headEntry(s, "a.ts"), undefined);
});

void test("a write publishes once: revision rises by one, committed === at, undoTop names transaction", async (t) => {
  const root = initRepo(t, "purr-write-publish-");
  const oids = [
    commitTree(root, { "a.ts": "1\n2\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n3\n" }, "c1"),
  ];
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-publish-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, oids, state);
  const revBefore = session.ledger.revision;
  const result = await applyReviewWrite(session, {
    scope: "head",
    expectedHead: oids[1],
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(session.ledger.revision, revBefore + 1);
  assert.equal(result.committed, session.ledger.revision);
  assert.equal(result.response.committed, session.ledger.revision);
  assert.equal(result.response.at, session.ledger.revision);
  assert.ok(result.response.undoTop);
  assert.equal(result.response.undoTop?.id, result.response.transactionId);
});

void test("another publish lands between the write's publish and answer read: at === committed + 1", async (t) => {
  const root = initRepo(t, "purr-write-interleave-");
  const oids = [
    commitTree(root, { "a.ts": "1\n2\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n3\n" }, "c1"),
  ];
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-interleave-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, oids, state);
  const originalRead = session.ledger.read.bind(session.ledger);
  let monkeypatched = false;
  session.ledger.read = async <T>(fn: (s: any) => Promise<T>) => {
    if (!monkeypatched) {
      monkeypatched = true;
      await session.ledger.publish({ install: () => {} });
    }
    return originalRead(fn);
  };
  const result = await applyReviewWrite(session, {
    scope: "head",
    expectedHead: oids[1],
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(result.response.at, result.committed + 1);
});

void test("a write whose persist fails leaves revision, marks, and undoTop unchanged", async (t) => {
  const root = initRepo(t, "purr-write-persist-fail-");
  const oids = [
    commitTree(root, { "a.ts": "1\n2\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n3\n" }, "c1"),
  ];
  const stateDir = tmpDir(t, "purr-write-persist-fail-state-");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    try {
      chmodSync(stateDir, 0o700);
    } catch {}
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, oids, state);
  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: oids[1],
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  const revBefore = session.ledger.revision;
  const marksBefore = [...session.state.marks];
  const topBefore = undoTop(reviewKey(session));

  try {
    chmodSync(stateDir, 0o500);
    await assert.rejects(
      applyReviewWrite(session, {
        scope: "head",
        expectedHead: oids[1],
        changes: [],
        files: [{ path: "a.ts", reviewed: false }],
      }),
    );
  } finally {
    chmodSync(stateDir, 0o700);
  }
  assert.equal(session.ledger.revision, revBefore);
  assert.deepEqual(session.state.marks, marksBefore);
  assert.deepEqual(undoTop(reviewKey(session)), topBefore);
});

void test("a write that changes nothing publishes nothing and carries no before", async (t) => {
  const root = initRepo(t, "purr-write-noop-");
  const oids = [
    commitTree(root, { "a.ts": "1\n2\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n3\n" }, "c1"),
  ];
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-noop-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, oids, state);
  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: oids[1],
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  const revBefore = session.ledger.revision;
  const result = await applyReviewWrite(session, {
    scope: "head",
    expectedHead: oids[1],
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(session.ledger.revision, revBefore);
  assert.equal(result.response.before, undefined);
});

void test("#252: two sessions on one state validates against current session head", async (t) => {
  const root = initRepo(t, "purr-write-stale-head-");
  const base = commitTree(root, { "a.ts": "1\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\n2\n" }, "c1");
  const c2 = commitTree(root, { "a.ts": "1\n2\n3\n" }, "c2");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-stale-head-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const old = sessionFor(root, [base, c1], state);
  const current = sessionFor(root, [base, c1, c2], state);
  await assert.rejects(
    applyReviewWrite(old, {
      scope: "head",
      expectedHead: old.head,
      changes: [],
      files: [{ path: "a.ts", reviewed: true }],
    }),
    (err: unknown) => err instanceof BadRequest,
  );
  const result = await applyReviewWrite(old, {
    scope: "head",
    expectedHead: current.head,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(result.response.files[0]?.reviewed, true);
});

void test("before reports earlier coverage of file checked with partial line marks", async (t) => {
  const root = initRepo(t, "purr-write-before-");
  const base = commitTree(root, { "a.ts": "0\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "0\n1\n2\n3\n4\n" }, "c1");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-before-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, [base, c1], state);
  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: c1,
    changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 3, on: true }],
  });
  const result = await applyReviewWrite(session, {
    scope: "head",
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.ok(result.response.before);
  const beforeHead = result.response.before.find((v) => v.path === "a.ts" && v.scope === "head");
  assert.ok(beforeHead);
  assert.equal(beforeHead.coverage?.covered, 2);
  assert.equal(beforeHead.reviewed, false);
});

void test("Undo publishes once, answers views containing restored file, and the next undoTop", async (t) => {
  const root = initRepo(t, "purr-undo-views-");
  const base = commitTree(root, { "a.ts": "1\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\n2\n" }, "c1");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-undo-views-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, [base, c1], state);
  const w1 = await applyReviewWrite(session, {
    scope: "head",
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: false }],
  });
  const revBefore = session.ledger.revision;
  const undoResult = await undoReviewWrite(session, undefined, "shown");
  assert.equal(undoResult.undone, true);
  assert.equal(session.ledger.revision, revBefore + 1);
  assert.equal(undoResult.committed, session.ledger.revision);
  assert.equal(undoResult.at, session.ledger.revision);
  assert.ok(undoResult.views.some((v) => v.path === "a.ts" && v.scope === "head" && v.reviewed));
  assert.ok(undoResult.undoTop);
  assert.equal(undoResult.undoTop.id, w1.response.transactionId);
});

void test("Carry-over: a plan that changes nothing still publishes (the log rotates): revision rises", async (t) => {
  const root = initRepo(t, "purr-carry-log-");
  const oids = [
    commitTree(root, { "a.ts": "1\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n" }, "c1"),
  ];
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-carry-log-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state: store.ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  const session = sessionFor(root, oids, state);
  const revBefore = session.ledger.revision;
  const plan: CarryOverPlan = {
    revision: revBefore,
    base: session.base,
    head: session.head,
    oldTips: [oids[0]!],
    mode: "content",
    matched: 0,
    unmatched: 0,
    revisions: [],
    sources: [],
    names: [],
  };
  const result = await applyCarryOver(session, plan);
  assert.equal(result.applied, true);
  assert.equal(result.changed, false);
  assert.equal(session.ledger.revision, revBefore + 1);
  assert.equal(session.state.carryOvers?.length, 1);
});

void test("refresh during initial write preparation must refuse the old head", async (t) => {
  resetUndo();
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-adversarial-state-");
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previous;
  });
  const root = initRepo(t, "purr-adversarial-write-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const c2 = commitFile(root, "a.ts", "1\n2\n3\n", "c2");
  const state = { collapsed: [], notes: [], marks: [], acks: [] };
  const old = sessionFor(root, [base.oid, c1.oid], state);
  const next = {
    ...old,
    head: c2.oid,
    pr: { ...old.pr, commits: [...old.pr.commits, { oid: c2.oid, messageHeadline: "c2" }] },
  };
  const writing = applyReviewWrite(old, {
    scope: "head",
    expectedHead: c1.oid,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  }).catch((e) => e);
  await Promise.resolve();
  await old.ledger.publish({ install: () => old.ledger.replace(next) });
  const outcome = await writing;
  assert.equal(state.marks.length, 0, "must not persist a draft validated against a retired head");
  assert.ok(outcome instanceof Error, "write must reject as stale");
});

void test("Undo summary must be read at its advertised at revision", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-undo-summary-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
  });
  const beforeRes = await fetch(`${srv.pr}/session`);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const before = (await beforeRes.json()) as { head: string };
  const writeRes = await postJson(`${srv.pr}/reviewed`, {
    path: "a.ts",
    reviewed: true,
    expectedHead: before.head,
  });
  // oxlint-disable-next-line no-unsafe-type-assertion
  const write = (await writeRes.json()) as { transactionId: string };
  const session = sessionsOf(srv.server)!.peek(srv.ref)!;
  const ledger = session.ledger;
  const read = ledger.read.bind(ledger);
  const fields = {
    marks: session.state.marks,
    acks: session.state.acks,
    names: session.state.names,
  };
  ledger.read = async (fn) => {
    ledger.read = read;
    const answer = await read(fn);
    await ledger.publish({ fields });
    return answer;
  };
  const response = await postJson(`${srv.pr}/review/undo`, {
    transactionId: write.transactionId,
  });
  // oxlint-disable-next-line no-unsafe-type-assertion
  const body = (await response.json()) as { summary: { reviewed: number } };
  assert.equal(
    body.summary.reviewed,
    0,
    "summary at Undo's revision must show the file unreviewed",
  );
});

void test("writes must carry a projection identity for their rows and marks", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const sess = await s.session();
  const resMarks = await postJson(`${s.pr}/marks/batch`, {
    scope: "head",
    expectedBase: sess.base,
    expectedHead: sess.head,
    changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.equal(resMarks.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const marksBody = (await resMarks.json()) as { identities?: Record<string, string> };
  assert.ok(marksBody.identities);
  assert.equal(typeof marksBody.identities.head, "string");
  assert.equal(marksBody.identities.head, sess.identities.head);

  const resReviewed = await postJson(`${s.pr}/reviewed`, {
    path: "a.ts",
    reviewed: true,
    expectedHead: sess.head,
  });
  assert.equal(resReviewed.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const reviewedBody = (await resReviewed.json()) as { identities?: Record<string, string> };
  assert.ok(reviewedBody.identities);
  assert.equal(typeof reviewedBody.identities.head, "string");
  assert.equal(reviewedBody.identities.head, sess.identities.head);
});

void test("write answer geometry must match identities when history settles after commit", async (t) => {
  resetUndo();
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-write-geometry-state-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = tmpDir(t, "purr-write-geometry-");
  const { p2 } = buildShapes(root);
  const shallowFile = join(root, ".git", "shallow");
  writeFileSync(shallowFile, `${p2.change1}\n`);
  const session = sessionFor(root, [p2.base, ...p2.commits], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  await warmMergeCommits(session);
  const scope = { kind: "since" as const, oid: p2.change1 };
  const initial = await ensureScope(session, scope);
  assert.equal(initial.baseline, "approximate");
  const ledger = session.ledger;
  const read = ledger.read.bind(ledger);
  ledger.read = async (fn) => {
    ledger.read = read;
    rmSync(shallowFile);
    await reconcileScopes(
      session,
      async () => true,
      () => {},
    );
    return read(fn);
  };
  const revBefore = session.ledger.revision;
  const writing = applyReviewWrite(session, {
    scope: `since:${p2.change1}`,
    expectedBase: initial.left,
    expectedHead: p2.change3,
    changes: [],
    files: [{ path: "b.txt", reviewed: true }],
  });
  await assert.rejects(
    writing,
    (err: unknown) => err instanceof CommittedError && err.committed === revBefore + 1,
  );
  assert.equal(session.state.marks.length, 1, "mark was persisted");
});

void test("a head write never labels a moved commit view's earlier rows with its new identity", async (t) => {
  resetUndo();
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-head-write-state-");
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previous;
  });
  const root = tmpDir(t, "purr-head-write-");
  const { p2 } = buildShapes(root);
  const shallow = join(root, ".git", "shallow");
  writeFileSync(shallow, `${p2.change1}\n`);
  const session = sessionFor(root, [p2.base, ...p2.commits], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  await warmMergeCommits(session);
  const ledger = session.ledger;
  const read = ledger.read.bind(ledger);
  ledger.read = async (fn) => {
    ledger.read = read;
    rmSync(shallow);
    await reconcileScopes(
      session,
      async () => true,
      () => {},
    );
    return read(fn);
  };
  const revBefore = ledger.revision;
  const writing = applyReviewWrite(session, {
    scope: "head",
    expectedHead: p2.change3,
    changes: [],
    files: [{ path: "b.txt", reviewed: true }],
  });
  await assert.rejects(
    writing,
    (err: unknown) => err instanceof CommittedError && err.committed === revBefore + 1,
  );
  assert.equal(session.state.marks.length, 1, "mark was persisted");
});
