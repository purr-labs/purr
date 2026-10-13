// The fake gh's Node fallback client passes the whole contract table
// (test/fakeGhContract.test.ts). Node only (`*.node.test.ts`): it runs the
// table under `node --test` through process.execPath.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

void test("new transport: forced probe failure selects the Node fallback, which passes the contract table", async () => {
  if (process.env.PURR_FAKE_GH_FORCE_FALLBACK === "1") {
    const { fakeGhTransport } = await import("./helpers/fakeGh.ts");
    assert.equal(fakeGhTransport, "node");
    return;
  }

  // A nested `node --test` that inherits NODE_TEST_CONTEXT believes it is
  // recursive, runs nothing and exits 0: clear it, and check the count.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const child = spawn(
    process.execPath,
    [
      "--test",
      "--test-reporter=tap",
      "--import",
      "./test/helpers/noRealGh.ts",
      "test/fakeGhContract.test.ts",
      // This file too: under the forced fallback, the test above asserts
      // the Node client was the one chosen.
      "test/fakeGhContract.node.test.ts",
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...env, PURR_FAKE_GH_FORCE_FALLBACK: "1" },
    },
  );

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on("data", (c: Buffer) => stdoutChunks.push(c));
  child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));

  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  const stdoutStr = Buffer.concat(stdoutChunks).toString("utf8");
  const stderrStr = Buffer.concat(stderrChunks).toString("utf8");
  assert.equal(code, 0, `Node fallback contract suite failed:\n${stdoutStr}\n${stderrStr}`);
  // Every test ran: none skipped, all passed, and at least one per
  // top-level `void test(` in this file.
  const tally = (name: string): number =>
    Number(new RegExp(`^# ${name} (\\d+)$`, "m").exec(stdoutStr)?.[1] ?? -1);
  const defined = readFileSync("test/fakeGhContract.test.ts", "utf8").match(
    /^void test\(/gm,
  )!.length;
  assert.equal(tally("skipped"), 0, "the fallback run skipped tests");
  assert.equal(tally("pass"), tally("tests"), "the fallback run did not pass every test");
  assert.ok(
    tally("tests") >= defined,
    `the fallback run ran ${tally("tests")} of ${defined}+ tests`,
  );
});
