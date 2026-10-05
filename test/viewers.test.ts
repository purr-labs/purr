import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { has, runShell } from "../src/viewers.ts";
import { tmpDir } from "./helpers/tmp.ts";

void test("runShell leaves the event loop free while the viewer runs", async () => {
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 10);
  try {
    const { status } = await runShell("sleep 0.3", null, "ignore");
    assert.equal(status, 0);
  } finally {
    clearInterval(timer);
  }
  // A blocking spawn holds every timer until the child exits.
  assert.ok(ticks >= 5, `only ${ticks} timer ticks while the viewer ran`);
});

void test("runShell writes the diff to the viewer's stdin and reports its exit status", async (t) => {
  const dir = tmpDir(t, "purr-viewers-");
  const file = join(dir, "seen");
  assert.deepEqual(await runShell(`cat > '${file}'`, "diff --git a/x b/x\n", "ignore"), {
    status: 0,
  });
  assert.equal(readFileSync(file, "utf8"), "diff --git a/x b/x\n");
  assert.deepEqual(await runShell("exit 3", null, "ignore"), { status: 3 });
});

void test("a viewer that quits before reading the whole diff is not an error", async () => {
  const big = "+".repeat(4 * 1024 * 1024);
  assert.deepEqual(await runShell("head -c 1 >/dev/null", big, "ignore"), { status: 0 });
});

void test("has finds a binary on the PATH and not one that is missing", async () => {
  assert.equal(await has("sh"), true);
  assert.equal(await has("purr-no-such-viewer"), false);
});
