import { test } from "node:test";
import assert from "node:assert/strict";
import { stateFor } from "../src/state.ts";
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
