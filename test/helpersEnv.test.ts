// withEnv (test/helpers/env.ts) undoes every override when the test ends,
// however many it made. One `t.after` per call restored a later call's stale
// snapshot last, so a test could leave PURR_CACHE_DIR deleted and every test
// after it writing to the user's real ~/.cache/purr.

import { test } from "node:test";
import assert from "node:assert/strict";
import { withEnv } from "./helpers/env.ts";

const KEYS = ["PURR_CACHE_DIR", "XDG_CACHE_HOME", "PURR_STATE_DIR"] as const;
const before = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

void test("an override made in several steps", (t) => {
  withEnv(t, { PURR_CACHE_DIR: undefined, XDG_CACHE_HOME: undefined });
  withEnv(t, { XDG_CACHE_HOME: "/tmp/xdg-cache" });
  withEnv(t, { PURR_CACHE_DIR: "/tmp/explicit", PURR_STATE_DIR: undefined });
  assert.equal(process.env.PURR_CACHE_DIR, "/tmp/explicit");
});

void test("is undone completely once its test ends", () => {
  for (const key of KEYS) assert.equal(process.env[key], before[key], key);
});
