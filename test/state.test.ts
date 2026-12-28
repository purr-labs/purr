import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import * as store from "../src/state.ts";
import { save, load, listSessions, type ReviewState } from "../src/state.ts";
import { isKnownAttachmentRepo } from "../src/sessions.ts";
import { tmpDir } from "./helpers/tmp.ts";

const inStateDir = (t: TestContext): string => {
  const dir = tmpDir(t, "purr-state-");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  return dir;
};

void test("save replaces the state file whole, through a temp file", (t) => {
  const dir = inStateDir(t);
  store.save(
    "octo/smoke",
    1,
    { ...store.load("octo/smoke", 1, "github.com"), epoch: 3 },
    "github.com",
  );
  assert.deepEqual(readdirSync(dir), ["octo__smoke__1.json"]);
  assert.equal(store.load("octo/smoke", 1, "github.com").epoch, 3);
});

void test("a review file is its owner's alone to read, one that was not included", (t) => {
  const file = join(inStateDir(t), "octo__smoke__1.json");
  const modeOf = (): number => statSync(file).mode & 0o777;
  const umask = process.umask(0o022);
  t.after(() => process.umask(umask));
  store.save("octo/smoke", 1, store.load("octo/smoke", 1, "github.com"), "github.com");
  assert.equal(modeOf(), 0o600);
  chmodSync(file, 0o644);
  store.save("octo/smoke", 1, store.load("octo/smoke", 1, "github.com"), "github.com");
  assert.equal(modeOf(), 0o600);
});

void test("a save that fails leaves the previous state file intact", (t) => {
  const dir = inStateDir(t);
  store.save(
    "octo/smoke",
    1,
    { ...store.load("octo/smoke", 1, "github.com"), epoch: 1 },
    "github.com",
  );
  const cyclic: store.ReviewState & { self?: unknown } = {
    ...store.load("octo/smoke", 1, "github.com"),
    epoch: 2,
  };
  cyclic.self = cyclic;
  assert.throws(() => store.save("octo/smoke", 1, cyclic, "github.com"));
  assert.equal(store.load("octo/smoke", 1, "github.com").epoch, 1);
  assert.deepEqual(readdirSync(dir), ["octo__smoke__1.json"]);
});

void test("load drops an epoch that is not a positive integer", (t) => {
  const dir = inStateDir(t);
  for (const epoch of ["7", 0, -1, 1.5]) {
    writeFileSync(join(dir, "octo__smoke__1.json"), JSON.stringify({ epoch }));
    assert.equal(store.load("octo/smoke", 1, "github.com").epoch, undefined);
  }
  writeFileSync(join(dir, "octo__smoke__1.json"), JSON.stringify({ epoch: 4 }));
  assert.equal(store.load("octo/smoke", 1, "github.com").epoch, 4);
});

void test("a state file written before receipts were kept loads with none, its records untouched", (t) => {
  const dir = inStateDir(t);
  // As an earlier purr saved it: no recentOps key.
  const saved = {
    collapsed: ["a.ts"],
    notes: [],
    marks: [],
    acks: [],
    epoch: 2,
    repo: "octo/smoke",
    pr: 1,
  };
  writeFileSync(join(dir, "octo__smoke__1.json"), JSON.stringify(saved));
  const loaded = store.load("octo/smoke", 1, "github.com");
  assert.equal(loaded.recentOps, undefined);
  assert.deepEqual(loaded.collapsed, ["a.ts"]);
  assert.equal(loaded.epoch, 2);
  // A malformed receipt is dropped, a well-formed one kept.
  writeFileSync(
    join(dir, "octo__smoke__1.json"),
    JSON.stringify({ ...saved, recentOps: [{ id: "op-1", committed: 3 }, { id: 4 }] }),
  );
  assert.deepEqual(store.load("octo/smoke", 1, "github.com").recentOps, [
    { id: "op-1", committed: 3 },
  ]);
});

void test("withRecentOp keeps the last 256 receipts, a repeated id once", () => {
  let ops: store.RecentOp[] = [];
  for (let i = 0; i < 300; i += 1) ops = store.withRecentOp(ops, `op-${String(i)}`, i);
  assert.equal(ops.length, store.RECENT_OPS_LIMIT);
  assert.equal(ops[0]?.id, "op-44");
  ops = store.withRecentOp(ops, "op-100", 999);
  assert.equal(ops.filter((op) => op.id === "op-100").length, 1);
  assert.deepEqual(ops.at(-1), { id: "op-100", committed: 999 });
});

void test("lock and owner files sit next to the state file and never list as sessions", (t) => {
  const dir = inStateDir(t);
  assert.equal(store.lockFileFor("Octo/Smoke", 1, "github.com"), join(dir, "octo__smoke__1.lock"));
  assert.equal(
    store.ownerFileFor("octo/smoke", 1, "github.com"),
    join(dir, "octo__smoke__1.owner.json"),
  );
  writeFileSync(store.ownerFileFor("octo/smoke", 1, "github.com"), "{}");
  writeFileSync(store.lockFileFor("octo/smoke", 1, "github.com"), "");
  assert.deepEqual(store.listSessions("github.com"), []);
});

void test("state for a/b__c#1 round-trips to the right owner/repo and isKnownAttachmentRepo does not accept a/b", (t) => {
  const prev = process.env.PURR_STATE_DIR;
  const dir = tmpDir(t, "purr-state-i5-");
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });

  const state: ReviewState = { collapsed: ["src/x.ts"], notes: [], marks: [], acks: [] };
  save("a/b__c", 1, state, "github.com");

  const loaded = load("a/b__c", 1, "github.com");
  assert.deepEqual(loaded.collapsed, ["src/x.ts"]);
  assert.equal(loaded.repo, "a/b__c");
  assert.equal(loaded.pr, 1);

  const sessions = listSessions("github.com");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.repo, "a/b__c");
  assert.equal(sessions[0]?.pr, 1);

  // isKnownAttachmentRepo must NOT accept "a/b"
  assert.equal(
    isKnownAttachmentRepo("a/b", [], sessions),
    false,
    "must not accept a/b for a repo named a/b__c",
  );
  // isKnownAttachmentRepo must accept "a/b__c"
  assert.equal(
    isKnownAttachmentRepo("a/b__c", [], sessions),
    true,
    "must accept the actual repo a/b__c",
  );

  // An old or foreign file lacking repo/pr fields is skipped for identity
  writeFileSync(join(dir, "legacy__repo__99.json"), "{}");
  const sessionsAfterOld = listSessions("github.com");
  assert.equal(sessionsAfterOld.length, 1, "old file lacking identity fields must be skipped");
  assert.equal(sessionsAfterOld[0]?.repo, "a/b__c");
});
