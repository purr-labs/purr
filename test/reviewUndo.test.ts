// The review Undo stack (spec §7.2), through its route and in-process: `u`
// walks back newest first and says where each action happened, a stale toast
// or a touched record refuses, and the stack is bounded.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import type { FileAck, Mark, UndoLocation, UndoResult } from "@purr/api-types";
import { commitTree, scenario, type Commit, type Scenario } from "./helpers/reviewScenario.ts";
import { initRepo, sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { applyReviewWrite, undoReviewWrite } from "../src/reviewWrites.ts";
import {
  popTransaction,
  prepareUndo,
  pushTransaction,
  resetForTests as resetUndo,
  stackDepth,
  UNDO_LIMIT,
  type RecordSet,
} from "../src/reviewUndo.ts";
import type { Session } from "../src/review.ts";
import { githubKey } from "./helpers/changeKeys.ts";
import type { ChangeKey } from "../src/providers/dispatch.ts";

const byId = <T extends { id: string }>(a: T, b: T): number => a.id.localeCompare(b.id);

const sorted = (records: {
  marks: Mark[];
  acks: FileAck[];
}): { marks: Mark[]; acks: FileAck[] } => ({
  marks: records.marks.toSorted(byId),
  acks: records.acks.toSorted(byId),
});

const mark = (i: number): Mark => ({
  id: `m${i}`,
  oldBlob: "o",
  newBlob: "n",
  oldRange: null,
  newRange: [i + 1, i + 1],
  markedAt: "h",
  context: "all",
});

const undo = async (s: Scenario, body: object = {}): Promise<UndoResult> => {
  const res = await s.write("review/undo", body);
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  return (await res.json()) as UndoResult;
};

/** A write route's transaction id, after asserting the write landed. */
const txn = async (res: Response): Promise<string> => {
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  return ((await res.json()) as { transactionId: string }).transactionId;
};

/** An in-process session over `commits`, saving its state under a throwaway directory. */
const inProcess = (
  t: TestContext,
  prefix: string,
  commits: Commit[],
): { session: Session; root: string; oids: string[] } => {
  resetUndo();
  const root = initRepo(t, prefix);
  const oids = commits.map((files, i) => commitTree(root, files, i === 0 ? "base" : `c${i}`));
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, `${prefix}state-`);
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const session = sessionFor(root, oids, { collapsed: [], notes: [], marks: [], acks: [] });
  return { session, root, oids };
};

void test("u walks the stack back newest first and says where each action happened", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "1\n2\n3\n", "b.ts": "x\n" },
    { "a.ts": "A\nB\nC\n" },
    { "b.ts": "y\n" },
  ]);
  const c1 = s.oids[1]!;
  await txn(await s.check("a.ts", "head", true));
  const afterCheck = sorted(s.records());
  // Unmarking a line in c1's view cuts the All-changes records of that file.
  await txn(await s.lines(c1, "a.ts", "RIGHT", 2, 2, false));
  const afterUnmark = sorted(s.records());
  await txn(await s.check("b.ts", "head", true));

  const third = await undo(s);
  assert.equal(third.undone, true);
  assert.equal(third.label, "Marked b.ts reviewed");
  assert.deepEqual(third.location, { scope: "head", path: "b.ts" });
  assert.equal(third.remaining, 2);
  assert.deepEqual(sorted(s.records()), afterUnmark);

  const second = await undo(s);
  assert.equal(second.undone, true);
  assert.equal(second.label, "Marked 1 line unreviewed");
  assert.deepEqual(second.location, { scope: c1, path: "a.ts", side: "RIGHT", line: 2 });
  assert.equal(second.remaining, 1);
  assert.deepEqual(sorted(s.records()), afterCheck);

  const first = await undo(s);
  assert.equal(first.undone, true);
  assert.equal(first.label, "Marked a.ts reviewed");
  assert.deepEqual(first.location, { scope: "head", path: "a.ts" });
  assert.equal(first.remaining, 0);
  assert.deepEqual(sorted(s.records()), { marks: [], acks: [] });
  assert.equal(first.summary.reviewed, 0);

  const past = await undo(s);
  assert.deepEqual([past.undone, past.reason, past.remaining], [false, "empty", 0]);
});

void test("an Undo toast for an older action refuses once a newer one is on top", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "1\n", "b.ts": "1\n" },
    { "a.ts": "2\n", "b.ts": "2\n" },
  ]);
  const older = await txn(await s.check("a.ts", "head", true));
  const newer = await txn(await s.check("b.ts", "head", true));
  const before = sorted(s.records());

  const stale = await undo(s, { transactionId: older });
  assert.deepEqual([stale.undone, stale.reason, stale.remaining], [false, "notTop", 2]);
  assert.deepEqual(sorted(s.records()), before, "a refused undo changes nothing");

  assert.equal((await undo(s, { transactionId: newer })).undone, true);
  assert.equal((await undo(s, { transactionId: older })).undone, true, "now it is the newest");
});

void test("labels say what a write did; a write that changes nothing pushes nothing", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "1\n2\n3\n", "b.ts": "1\n2\n3\n", "c.ts": "1\n2\n3\n", "d.ts": "1\n2\n3\n" },
    { "a.ts": "x\ny\nz\n", "b.ts": "x\ny\nz\n", "c.ts": "x\ny\nz\n", "d.ts": "x\ny\nz\n" },
  ]);
  await txn(await s.lines("head", "a.ts", "RIGHT", 2, 2, true));
  await txn(await s.lines("head", "b.ts", "LEFT", 1, 3, true));
  assert.equal(
    await txn(await s.check("c.ts", "head", false)),
    "",
    "unchecking an unreviewed file changes no record",
  );
  await txn(await s.check("c.ts", "head", true));
  await txn(
    await s.write("reviewed/bulk", {
      paths: ["d.ts", "a.ts"],
      commit: "head",
      reviewed: true,
      expectedHead: s.oids[1],
    }),
  );
  await txn(await s.check("d.ts", "head", false));

  const expected: [string, UndoLocation][] = [
    ["Marked d.ts unreviewed", { scope: "head", path: "d.ts" }],
    ["Marked 2 files reviewed", { scope: "head", path: "d.ts" }],
    ["Marked c.ts reviewed", { scope: "head", path: "c.ts" }],
    ["Marked 3 lines reviewed", { scope: "head", path: "b.ts", side: "LEFT", line: 1 }],
    ["Marked 1 line reviewed", { scope: "head", path: "a.ts", side: "RIGHT", line: 2 }],
  ];
  for (const [label, location] of expected) {
    const result = await undo(s);
    assert.equal(result.undone, true, label);
    assert.equal(result.label, label);
    assert.deepEqual(result.location, location);
  }
  assert.equal((await undo(s)).reason, "empty");
});

void test("an undone line's location follows the line through a push, and drops it once the line is gone", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n2\n3\n" }, { "a.ts": "1\nX\n3\n" }]);
  await txn(await s.lines("head", "a.ts", "RIGHT", 2, 2, true));
  await s.pushInPlace({ "a.ts": "0\n1\nX\n3\n" });
  assert.deepEqual((await undo(s)).location, {
    scope: "head",
    path: "a.ts",
    side: "RIGHT",
    line: 3,
  });

  await txn(await s.lines("head", "a.ts", "RIGHT", 3, 3, true));
  await s.pushInPlace({ "a.ts": "0\n1\nY\n3\n" });
  assert.deepEqual((await undo(s)).location, { scope: "head", path: "a.ts" });
});

void test("an undone action whose commit a force-push dropped points at All changes", async (t) => {
  const { session, root, oids } = inProcess(t, "purr-undo-dropped-", [
    { "a.ts": "1\n" },
    { "a.ts": "2\n" },
    { "b.ts": "b\n" },
  ]);
  const [base, c1, c2] = oids;
  assert.ok(base && c1 && c2);
  await applyReviewWrite(session, {
    scope: c1,
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
    mode: "shown",
  });
  // The same PR once a force-push left c1 out of its commits.
  const after = sessionFor(root, [base, c2], session.state);
  const result = await undoReviewWrite(after, undefined, "shown");
  assert.equal(result.undone, true);
  assert.deepEqual(result.location, { scope: "head", path: "a.ts" });
});

void test("a background write that touched the newest action's records refuses Undo and clears the stack", async (t) => {
  const { session, oids } = inProcess(t, "purr-undo-unsafe-", [
    { "a.ts": "1\n", "b.ts": "1\n" },
    { "a.ts": "2\n", "b.ts": "2\n" },
  ]);
  const head = oids[1]!;
  const check = async (path: string, reviewed: boolean, undoable = true): Promise<void> => {
    await applyReviewWrite(session, {
      scope: "head",
      expectedHead: head,
      changes: [],
      files: [{ path, reviewed }],
      undoable,
      mode: "shown",
    });
  };
  await check("a.ts", true);
  await check("b.ts", true);
  await check("b.ts", false, false);
  const marks = session.state.marks;

  const refused = await undoReviewWrite(session, undefined, "shown");
  assert.deepEqual([refused.undone, refused.reason, refused.remaining], [false, "unsafe", 0]);
  assert.equal(session.state.marks, marks, "a refused undo changes nothing");
  assert.equal(
    (await undoReviewWrite(session, undefined, "shown")).reason,
    "empty",
    "the older check went with it",
  );
});

void test("a background write that leaves the newest action's records as they were keeps Undo safe", async (t) => {
  const { session, oids } = inProcess(t, "purr-undo-stable-", [
    { "a.ts": "1\n2\n3\n" },
    { "a.ts": "1\nX\n3\nY\n" },
  ]);
  const c1 = oids[1]!;
  // A re-check the Viewed import could make: the same intervals at the same head.
  const checkA = async (undoable: boolean): Promise<void> => {
    await applyReviewWrite(session, {
      scope: "head",
      expectedHead: c1,
      changes: [],
      files: [{ path: "a.ts", reviewed: true }],
      undoable,
      mode: "shown",
    });
  };
  await checkA(true);
  await checkA(false);
  assert.equal((await undoReviewWrite(session, undefined, "shown")).undone, true);
  assert.deepEqual(session.state.marks, []);

  // An unmark in another view of the same file that cuts none of the newest action's records.
  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: c1,
    changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 2, on: true }],
    mode: "shown",
  });
  await applyReviewWrite(session, {
    scope: c1,
    expectedHead: c1,
    changes: [{ path: "a.ts", side: "RIGHT", start: 4, end: 4, on: false }],
    undoable: false,
    mode: "shown",
  });
  assert.equal((await undoReviewWrite(session, undefined, "shown")).undone, true);
  assert.deepEqual(session.state.marks, []);
});

void test("a background re-check after a push that left the file alone keeps an older Undo safe", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-undo-pushed-");
  const commits: Commit[] = [
    { "a.ts": "1\n2\n3\n" },
    { "a.ts": "1\nX\n3\nY\n" },
    { "a.ts": "1\nX\n3\nY\n", "b.ts": "b\n" },
  ];
  const [base, c1, c2] = commits.map((files, i) =>
    commitTree(root, files, i === 0 ? "base" : `c${i}`),
  );
  assert.ok(base && c1 && c2);
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-undo-pushed-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const state = { collapsed: [], notes: [], marks: [], acks: [] };
  // The reviewer checks a.ts at c1; c2 then lands without touching it, and
  // the Viewed import re-applies the same check there.
  const atC1 = sessionFor(root, [base, c1], state);
  await applyReviewWrite(atC1, {
    scope: "head",
    expectedHead: c1,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
    mode: "shown",
  });
  const marks = state.marks;
  const session = sessionFor(root, [base, c1, c2], state);
  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: c2,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
    undoable: false,
    mode: "shown",
  });
  assert.deepEqual(
    sorted(session.state),
    sorted({ marks, acks: [] }),
    "the re-check kept every record",
  );
  assert.equal((await undoReviewWrite(session, undefined, "shown")).undone, true);
  assert.deepEqual(session.state.marks, []);
});

/** Reverts the newest transaction on a bare record set, as `undoReviewWrite` does minus the save. */
const undoTop = (key: ChangeKey, state: RecordSet): boolean => {
  const prepared = prepareUndo(key, undefined, state);
  if (prepared.kind !== "ok") return false;
  state.marks = prepared.restored.marks;
  state.acks = prepared.restored.acks;
  popTransaction(key, prepared.id);
  return true;
};

void test("the stack keeps the newest 200 actions", () => {
  resetUndo();
  const key = githubKey("octo/bound#1");
  const state: { marks: Mark[]; acks: FileAck[] } = { marks: [], acks: [] };
  for (let i = 0; i <= UNDO_LIMIT; i++) {
    const before = { marks: state.marks, acks: state.acks };
    state.marks = [...state.marks, mark(i)];
    pushTransaction(key, before, state, {
      label: `m${i}`,
      location: { scope: "head", path: "a.ts" },
    });
  }
  assert.equal(stackDepth(key), UNDO_LIMIT);
  for (let i = 0; i < UNDO_LIMIT; i++) assert.equal(undoTop(key, state), true);
  assert.equal(undoTop(key, state), false);
  assert.deepEqual(
    state.marks.map((m) => m.id),
    ["m0"],
    "the oldest action fell off the stack",
  );
});
