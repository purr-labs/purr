// test/version.test.ts
// src/version.ts: the running purr version, read from package.json. Used by
// the usage heartbeat (src/usage.ts) to report version adoption.
import { test } from "node:test";
import assert from "node:assert/strict";

import { VERSION } from "../src/version.ts";

void test("VERSION is semver-shaped", () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+/);
});

void test("VERSION matches package.json", async () => {
  const pkg = await import("../package.json", { with: { type: "json" } });
  assert.equal(VERSION, pkg.default.version);
});
