import { test } from "node:test";
import assert from "node:assert/strict";
import { commandExitMessage, commandNameOf, responseError } from "../src/responseErrors.ts";

void test("commandExitMessage formats ENOENT, numeric exit codes, and non-ENOENT string codes", () => {
  assert.equal(commandExitMessage("gh", { code: "EACCES" }), "gh exited EACCES");
  assert.equal(commandExitMessage(undefined, { code: "EACCES" }), "command failed");
  assert.equal(commandExitMessage("gh", { code: "ENOENT" }), "gh not found");
  assert.equal(commandExitMessage(undefined, { code: "ENOENT" }), "command not found");
  assert.equal(commandExitMessage("gh", { status: 128 }), "gh exited 128");
  assert.equal(commandExitMessage("git", { code: 1 }), "git exited 1");
  assert.equal(commandExitMessage(undefined, { status: 1 }), "command failed");
  assert.equal(commandExitMessage("gh", {}), "command failed");
});

void test("commandNameOf extracts binary basename across invocation fields", () => {
  assert.equal(commandNameOf({ cmd: "git rev-parse HEAD" }), "git");
  assert.equal(commandNameOf({ command: "/usr/bin/gh pr view" }), "gh");
  assert.equal(commandNameOf({ spawnfile: "C:\\bin\\git.exe" }), "git.exe");
  assert.equal(commandNameOf({ file: "/bin/sh" }), "sh");
  assert.equal(commandNameOf({}), undefined);
  assert.equal(commandNameOf({ cmd: "   " }), undefined);
});

void test("responseError extracts command from syscall when invocation fields are absent", () => {
  const err = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT", syscall: "spawn gh" });
  assert.equal(responseError(err).message, "gh not found");
});
