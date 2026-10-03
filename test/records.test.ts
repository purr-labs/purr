// Unit tests for src/records.ts: pure helpers for review records other than
// line marks (change identity, change equality, and the line-less check).

import { test } from "node:test";
import assert from "node:assert/strict";

import { sameChange } from "../src/records.ts";

void test("two mode-only changes sharing a blob pair are different changes", () => {
  const a = {
    oldPath: "run.sh",
    newPath: "run.sh",
    oldBlob: "x",
    newBlob: "x",
    oldMode: "100644",
    newMode: "100755",
  };
  const b = { ...a, oldMode: "100755", newMode: "100644" };
  assert.equal(sameChange(a, a), true);
  assert.equal(sameChange(a, b), false);
});
