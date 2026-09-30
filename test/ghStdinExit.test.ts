// A `gh` that exits before reading its whole stdin body (bad auth, an unknown
// flag, a gh that rejects the call up front) fails the pending write with
// EPIPE. Its exit status already reports the failure; the write error must
// not escape as an unhandled stream error, which took the whole server down.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { delimiter, join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { endInput } from "../src/childInput.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { createPendingReviewAtCommit, searchPrs, updatePullRequestBody } from "../src/github.ts";

/** Well past a pipe's buffer (64 KiB on Linux), so the write is still pending when gh exits. */
const BIG = "x".repeat(2 * 1024 * 1024);

/** Puts a `gh` on PATH that exits 1 at once, never reading stdin. */
const ghThatExitsEarly = (t: import("node:test").TestContext): void => {
  const bin = tmpDir(t, "purr-gh-exits-");
  const gh = join(bin, "gh");
  writeFileSync(gh, "#!/bin/sh\necho 'gh: refused' >&2\nexit 1\n");
  chmodSync(gh, 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${previous ?? ""}`;
  t.after(() => {
    process.env.PATH = previous;
    resetConnectivity();
  });
};

void test("a GraphQL mutation whose gh exits early rejects", async (t) => {
  ghThatExitsEarly(t);
  await assert.rejects(updatePullRequestBody("PR_x", BIG), /refused|exit/);
});

void test("a REST call with a JSON body whose gh exits early rejects", async (t) => {
  ghThatExitsEarly(t);
  await assert.rejects(
    createPendingReviewAtCommit("octo/purr", 7, "a".repeat(40), {
      path: "a.ts",
      subjectType: "LINE",
      line: 1,
      side: "RIGHT",
      body: BIG,
    }),
    /refused|exit/,
  );
});

void test("a PR search whose gh exits early rejects", async (t) => {
  ghThatExitsEarly(t);
  await assert.rejects(searchPrs({ scope: { kind: "global" }, text: BIG }), /refused|exit/);
});

void test("endInput leaves a child's early exit to its status, not to a stream error", async () => {
  const child = spawn("/bin/sh", ["-c", "exit 3"]);
  const status = new Promise<number | null>((resolve) => child.on("close", resolve));
  endInput(child.stdin, BIG);
  assert.equal(await status, 3);
});
