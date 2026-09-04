import { test } from "node:test";
import assert from "node:assert/strict";

import { mergePath, parseServeAddress, pathFromShellOutput } from "../src/desktopEnv.ts";

void test("parseServeAddress: tcp:127.0.0.1:<port> yields the port", () => {
  assert.equal(parseServeAddress("tcp:127.0.0.1:54321"), 54321);
  assert.equal(parseServeAddress("tcp:127.0.0.1:1"), 1);
  assert.equal(parseServeAddress("tcp:127.0.0.1:65535"), 65535);
});

void test("parseServeAddress: anything else throws, naming the input", () => {
  const bad: (string | undefined)[] = [
    undefined,
    "",
    "tcp:127.0.0.1",
    "tcp:127.0.0.1:0",
    "tcp:127.0.0.1:70000",
    "tcp:127.0.0.1:abc",
    "http://127.0.0.1:1",
  ];
  for (const raw of bad) {
    assert.throws(
      () => parseServeAddress(raw),
      (error: unknown) =>
        error instanceof Error && error.message.includes(raw === undefined ? "(unset)" : raw),
      `parseServeAddress(${String(raw)})`,
    );
  }
});

void test("mergePath: front first, then back's entries not already present", () => {
  assert.equal(
    mergePath("/opt/homebrew/bin:/usr/bin", "/usr/bin:/bin:/usr/sbin"),
    "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin",
  );
});

void test("mergePath: drops empty segments and keeps relative order within each side", () => {
  assert.equal(mergePath("a::b:", ":c:a:d"), "a:b:c:d");
});

void test("mergePath: an empty front leaves back unchanged", () => {
  assert.equal(mergePath("", "/usr/bin:/bin"), "/usr/bin:/bin");
});

void test("pathFromShellOutput: a bare PATH line is the PATH, trimmed", () => {
  assert.equal(pathFromShellOutput("/opt/homebrew/bin:/usr/bin\n"), "/opt/homebrew/bin:/usr/bin");
  assert.equal(pathFromShellOutput("  /a:/b  \n"), "/a:/b");
});

void test("pathFromShellOutput: a profile's banner before the value is ignored", () => {
  assert.equal(
    pathFromShellOutput("Welcome back!\n\n/opt/homebrew/bin:/usr/bin\n"),
    "/opt/homebrew/bin:/usr/bin",
  );
});

void test("pathFromShellOutput: nothing printed yields the empty string", () => {
  assert.equal(pathFromShellOutput(""), "");
  assert.equal(pathFromShellOutput("\n\n"), "");
});
