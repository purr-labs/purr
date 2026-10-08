import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateFor, save, load, listSessions, type ReviewState } from "../src/state.ts";
import { isKnownAttachmentRepo } from "../src/sessions.ts";
import { tmpDir } from "./helpers/tmp.ts";

void test("stateFor is one object per PR and state directory", (t) => {
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-state-for-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const a = stateFor("o/r", 1);
  assert.equal(stateFor("o/r", 1), a);
  assert.equal(stateFor("O/R", 1), a, "repo names are case-insensitive");
  assert.notEqual(stateFor("o/r", 2), a);
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-state-for-other-");
  assert.notEqual(stateFor("o/r", 1), a, "another state directory is another file");
});

void test("state for a/b__c#1 round-trips to the right owner/repo and isKnownAttachmentRepo does not accept a/b", (t) => {
  const prev = process.env.PURR_STATE_DIR;
  const dir = tmpDir(t, "purr-state-i5-");
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });

  const state: ReviewState = { collapsed: ["src/x.ts"], notes: [], marks: [], acks: [] };
  save("a/b__c", 1, state);

  const loaded = load("a/b__c", 1);
  assert.deepEqual(loaded.collapsed, ["src/x.ts"]);
  assert.equal(loaded.repo, "a/b__c");
  assert.equal(loaded.pr, 1);

  const sessions = listSessions();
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
  const sessionsAfterOld = listSessions();
  assert.equal(sessionsAfterOld.length, 1, "old file lacking identity fields must be skipped");
  assert.equal(sessionsAfterOld[0]?.repo, "a/b__c");
});
