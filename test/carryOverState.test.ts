// The carry-over log and the heads list: what load() keeps, and the
// summary's carryOver (the newest entry for the current head that carried or
// lost a line).

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import * as store from "../src/state.ts";
import * as review from "../src/review.ts";
import { REVIEW_HEADS_LIMIT, withHead } from "../src/reviewWrites.ts";
import { initRepo, commitFile, sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";

for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[k];

const entry = (over: Partial<store.CarryOverLogEntry> = {}): store.CarryOverLogEntry => ({
  oldTips: ["a".repeat(40)],
  head: "b".repeat(40),
  mode: "commits",
  matched: 2,
  unmatched: 0,
  keptLines: 5,
  lostLines: 1,
  at: "2026-09-28T10:00:00.000Z",
  revisions: ["c".repeat(40)],
  ...over,
});

void test("load keeps well-formed carry-over entries and drops malformed ones", (t) => {
  const dir = join(tmpDir(t, "purr-carry-state-"), "state");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const good = entry();
  const content = entry({ mode: "content", reason: "offline" });
  const past = entry({ incomplete: true, past: true });
  writeStateFile(dir, "octo/smoke", 1, {
    marks: [],
    acks: [],
    notes: [],
    collapsed: [],
    carryOvers: [
      good,
      content,
      past,
      { ...good, past: false },
      { ...good, mode: "sideways" },
      { ...good, reason: "because" },
      { ...good, keptLines: "5" },
      { ...good, revisions: [1] },
      { ...good, oldTips: "x" },
      { ...good, head: undefined },
      null,
    ],
  });
  assert.deepEqual(store.load("octo/smoke", 1, "github.com").carryOvers, [good, content, past]);

  writeStateFile(dir, "octo/smoke", 1, {
    marks: [],
    acks: [],
    notes: [],
    collapsed: [],
    carryOvers: "nope",
  });
  assert.equal("carryOvers" in store.load("octo/smoke", 1, "github.com"), false);
});

void test("the summary names the newest carry-over for the current head that counted a line", async (t) => {
  const root = initRepo(t, "purr-carry-summary-");
  const base = commitFile(root, "a.txt", "1\n", "base").oid;
  const head = commitFile(root, "a.txt", "1\n2\n", "c1").oid;
  const state: store.ReviewState = { marks: [], acks: [], notes: [], collapsed: [] };
  const session = sessionFor(root, [base, head], state);
  assert.equal((await review.summary(session, "shown")).carryOver, null);

  const older = entry({ head, at: "2026-09-28T09:00:00.000Z" });
  const newer = entry({ head, mode: "content", reason: "shallow", at: "2026-09-28T11:00:00.000Z" });
  const empty = entry({ head, keptLines: 0, lostLines: 0, at: "2026-09-28T12:00:00.000Z" });
  state.carryOvers = [older, newer, empty];
  const { revisions: _revisions, ...shown } = newer;
  assert.deepEqual((await review.summary(session, "shown")).carryOver, shown);

  state.carryOvers = [entry({ head: "d".repeat(40) })];
  assert.equal((await review.summary(session, "shown")).carryOver, null);
});

void test("load keeps a heads list of strings and drops anything else", (t) => {
  const dir = join(tmpDir(t, "purr-heads-state-"), "state");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const heads = ["a".repeat(40), "b".repeat(40)];
  writeStateFile(dir, "octo/smoke", 1, { marks: [], acks: [], notes: [], collapsed: [], heads });
  assert.deepEqual(store.load("octo/smoke", 1, "github.com").heads, heads);

  for (const bad of ["nope", [1], null]) {
    writeStateFile(dir, "octo/smoke", 1, {
      marks: [],
      acks: [],
      notes: [],
      collapsed: [],
      heads: bad,
    });
    assert.equal("heads" in store.load("octo/smoke", 1, "github.com"), false);
  }
});

const oid = (i: number): string => i.toString(16).padStart(40, "0");

void test("withHead moves a head to the end and keeps the last ten", () => {
  assert.deepEqual(withHead(undefined, oid(1)), [oid(1)]);
  assert.deepEqual(withHead([oid(1), oid(2)], oid(1)), [oid(2), oid(1)]);
  const eleven = Array.from({ length: 11 }, (_, i) => oid(i));
  const kept = eleven.slice(1).reduce<string[]>((heads, h) => withHead(heads, h), [oid(0)]);
  assert.equal(kept.length, REVIEW_HEADS_LIMIT);
  assert.deepEqual(kept, eleven.slice(1));
});
