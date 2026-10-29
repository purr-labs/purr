import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import * as git from "../src/git.ts";
import { endInput } from "../src/childInput.ts";

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();

void test("commitTree produces a deterministic commit with the specified parents", async (t) => {
  const dir = tmpDir(t, "purr-commit-tree-");
  sh(dir, "git init -q -b main && git config user.email t@t && git config user.name t");
  writeFileSync(join(dir, "a.txt"), "hello\n");
  sh(dir, "git add a.txt && git commit -qm first");
  const p1 = sh(dir, "git rev-parse HEAD");
  writeFileSync(join(dir, "b.txt"), "world\n");
  sh(dir, "git add b.txt && git commit -qm second");
  const p2 = sh(dir, "git rev-parse HEAD");
  const tree = sh(dir, "git write-tree");

  const oid1 = await git.commitTree(tree, [p1, p2], dir);
  const oid2 = await git.commitTree(tree, [p1, p2], dir);

  assert.ok(oid1 !== null);
  assert.equal(oid1, oid2);
  assert.deepEqual(await git.commitParents(oid1, dir), [p1, p2]);
});

void test("childInput.endInput tolerates a git child that exits before reading >64 KiB stdin without crashing (EPIPE)", async () => {
  // git exits immediately when passed an invalid option, without reading stdin
  const child = spawn("git", ["--invalid-option-to-exit-early"], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  const largeInput = Buffer.alloc(128 * 1024, "a");
  assert.doesNotThrow(() => {
    endInput(child.stdin, largeInput);
  });
  const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.notEqual(exitCode, 0);
});
