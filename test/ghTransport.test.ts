import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, chmodSync } from "node:fs";
import { join, delimiter } from "node:path";

import { processGhTransport } from "../src/ghTransport.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { stdoutOf, describeGhFailure, firstJsonObject } from "../src/github.ts";
import { commandExitMessage, isSystemError } from "../src/responseErrors.ts";
import { tmpDir } from "./helpers/tmp.ts";

const PARTIAL_JSON = JSON.stringify({
  errors: [{ message: "failed with stdout" }],
  data: { message: "partial output" },
});

const SCRIPT_CONTENT = `#!${process.execPath}
const fs = require("node:fs");
const [cmd] = process.argv.slice(2);

switch (cmd) {
  case "fail-with-stdout":
    process.stdout.write(${JSON.stringify(PARTIAL_JSON)});
    process.stderr.write("gh: failed with stdout\\n");
    process.exit(1);
    break;
  case "exit-2":
    process.stdout.write("out text");
    process.stderr.write("exit 2 error\\n");
    process.exit(2);
    break;
  case "empty-input":
    const buf = fs.readFileSync(0, "utf8");
    if (buf !== "") {
      process.stderr.write("stdin not empty");
      process.exit(1);
    }
    process.stdout.write("empty-input-ok");
    process.exit(0);
    break;
  case "produce-2mb":
    fs.writeSync(1, Buffer.alloc(2 * 1024 * 1024, "X"));
    process.exit(0);
    break;
  case "exit-with-stdout":
    process.stdout.write(JSON.stringify({ message: "meaningful API refusal" }));
    process.stderr.write("gh: request failed\\n");
    process.exit(1);
    break;
  case "overflow-json-padding":
    fs.writeSync(
      1,
      Buffer.from(
        JSON.stringify({ message: "meaningful API refusal" }) + " ".repeat(100),
      ),
    );
    process.exit(0);
    break;
  case "exit-early-epipe":
    process.stdout.write("ok\\n");
    process.exit(0);
    break;
  default:
    process.stdout.write("default-ok");
    process.exit(0);
}
`;

const getProp = (obj: unknown, key: string): unknown =>
  typeof obj === "object" && obj !== null ? Reflect.get(obj, key) : undefined;

const withMockGhOnPath = (t: import("node:test").TestContext) => {
  const dir = tmpDir(t, "purr-gh-transport-");
  const scriptPath = join(dir, "gh");
  writeFileSync(scriptPath, SCRIPT_CONTENT, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);

  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${originalPath ?? ""}`;

  t.after(() => {
    process.env.PATH = originalPath;
  });

  return { dir };
};

void test("parity: failed-stdout recovery across process and in-process fake", async (t) => {
  withMockGhOnPath(t);

  // 1. Process transport
  let procErr: unknown;
  try {
    await processGhTransport(["fail-with-stdout"]);
  } catch (err) {
    procErr = err;
  }
  assert(procErr instanceof Error);
  assert.equal(getProp(procErr, "code"), 1);
  assert.equal(typeof getProp(procErr, "stdout"), "string");
  assert.equal(stdoutOf(procErr), PARTIAL_JSON);
  assert.match(String(getProp(procErr, "stderr")), /failed with stdout/);

  // 2. In-process fake
  const fake = fakeGitHub(t);
  fake.respond(`!partial:${PARTIAL_JSON}`);

  let fakeErr: unknown;
  try {
    await fake.transport(["api", "fail-with-stdout"]);
  } catch (err) {
    fakeErr = err;
  }
  assert(fakeErr instanceof Error);
  assert.equal(getProp(fakeErr, "code"), 1);
  assert.equal(typeof getProp(fakeErr, "stdout"), "string");
  assert.equal(stdoutOf(fakeErr), PARTIAL_JSON);
  assert.match(String(getProp(fakeErr, "stderr")), /failed with stdout/);
});

void test("parity: exit vs ENOENT error shapes across process and in-process fake", async (t) => {
  const { dir } = withMockGhOnPath(t);

  // 1. Non-zero exit parity
  let procExitErr: unknown;
  try {
    await processGhTransport(["exit-2"]);
  } catch (err) {
    procExitErr = err;
  }
  assert(procExitErr instanceof Error);
  assert.equal(getProp(procExitErr, "code"), 2);
  assert.equal(typeof getProp(procExitErr, "cmd"), "string");
  assert.match(procExitErr.message, /^Command failed: gh exit-2/);

  const fake = fakeGitHub(t);
  fake.respond("!error:exit 2 error");
  let fakeExitErr: unknown;
  try {
    await fake.transport(["exit-2"]);
  } catch (err) {
    fakeExitErr = err;
  }
  assert(fakeExitErr instanceof Error);
  assert.equal(getProp(fakeExitErr, "code"), 1);
  assert.equal(typeof getProp(fakeExitErr, "cmd"), "string");
  assert.match(fakeExitErr.message, /^Command failed: gh exit-2/);

  // 2. ENOENT parity
  const origPath = process.env.PATH;
  process.env.PATH = "/nonexistent-path-for-enoent";
  let procEnoentErr: unknown;
  try {
    await processGhTransport(["version"]);
  } catch (err) {
    procEnoentErr = err;
  } finally {
    process.env.PATH = `${dir}${delimiter}${origPath ?? ""}`;
  }
  assert(procEnoentErr instanceof Error);
  assert.equal(getProp(procEnoentErr, "code"), "ENOENT");
  assert.equal(isSystemError(procEnoentErr), true);
  if (isSystemError(procEnoentErr)) {
    assert.equal(commandExitMessage("gh", procEnoentErr), "gh not found");
  }

  const missingFake = fakeGitHub(t, { missingBinary: true });
  let fakeEnoentErr: unknown;
  try {
    await missingFake.transport(["version"]);
  } catch (err) {
    fakeEnoentErr = err;
  }
  assert(fakeEnoentErr instanceof Error);
  assert.equal(getProp(fakeEnoentErr, "code"), "ENOENT");
  assert.equal(isSystemError(fakeEnoentErr), true);
  if (isSystemError(fakeEnoentErr)) {
    assert.equal(commandExitMessage("gh", fakeEnoentErr), "gh not found");
  }
});

void test("parity: empty input across process and in-process fake", async (t) => {
  withMockGhOnPath(t);

  // Process
  const procRes = await processGhTransport(["empty-input"], { input: "" });
  assert.equal(procRes.stdout, "empty-input-ok");

  // In-process fake
  const fake = fakeGitHub(t);
  fake.respond("empty-input-ok");
  const fakeRes = await fake.transport(["empty-input"], { input: "" });
  assert.equal(fakeRes.stdout, "empty-input-ok");
});

void test("parity: omitted maxBuffer keeps 1 MiB default (2 MiB output rejects) while explicit 64 MiB accepts it", async (t) => {
  withMockGhOnPath(t);

  // 1. Process transport with omitted maxBuffer rejects 2 MiB output
  await assert.rejects(
    async () => {
      await processGhTransport(["produce-2mb"]);
    },
    (err: unknown) => {
      assert(err instanceof RangeError || err instanceof Error);
      assert.equal(getProp(err, "code"), "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
      assert.match(String(getProp(err, "message")), /maxBuffer length exceeded/);
      return true;
    },
  );

  // 2. Process transport with explicit 64 MiB accepts 2 MiB output
  const procRes = await processGhTransport(["produce-2mb"], { maxBuffer: 64 * 1024 * 1024 });
  assert.equal(procRes.stdout.length, 2 * 1024 * 1024);

  // 3. In-process fake with omitted maxBuffer rejects 2 MiB output
  const fake = fakeGitHub(t);
  fake.respond("X".repeat(2 * 1024 * 1024));
  await assert.rejects(
    async () => {
      await fake.transport(["produce-2mb"]);
    },
    (err: unknown) => {
      assert(err instanceof RangeError);
      assert.equal(getProp(err, "code"), "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
      assert.match(String(getProp(err, "message")), /maxBuffer length exceeded/);
      return true;
    },
  );

  // 4. In-process fake with explicit 64 MiB accepts 2 MiB output
  fake.respond("X".repeat(2 * 1024 * 1024));
  const fakeRes = await fake.transport(["produce-2mb"], { maxBuffer: 64 * 1024 * 1024 });
  assert.equal(fakeRes.stdout.length, 2 * 1024 * 1024);
});

void test("parity: error shapes and consumer recovery (describeGhFailure & GraphQL recovery) for overflow, exit, and ENOENT", async (t) => {
  const { dir } = withMockGhOnPath(t);
  const meaningfulJson = JSON.stringify({ message: "meaningful API refusal" });
  const paddedOutput = meaningfulJson + " ".repeat(100);

  // --- 1. maxBuffer overflow with JSON-then-padding ---
  let procOverflowErr: unknown;
  try {
    await processGhTransport(["overflow-json-padding"], { maxBuffer: 64 });
  } catch (err) {
    procOverflowErr = err;
  }
  assert(procOverflowErr instanceof Error);

  const fake1 = fakeGitHub(t);
  fake1.respond(paddedOutput);
  let fakeOverflowErr: unknown;
  try {
    await fake1.transport(["overflow-json-padding"], { maxBuffer: 64 });
  } catch (err) {
    fakeOverflowErr = err;
  }
  assert(fakeOverflowErr instanceof Error);

  for (const err of [procOverflowErr, fakeOverflowErr]) {
    assert.equal(getProp(err, "code"), "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    assert.match(String(getProp(err, "message")), /maxBuffer length exceeded/);
    const stdoutVal = getProp(err, "stdout");
    assert.equal(typeof stdoutVal, "string");
    assert.equal(typeof getProp(err, "stderr"), "string");
    assert.equal(getProp(err, "stderr"), "");
    if (typeof stdoutVal === "string") {
      assert.equal(stdoutVal.length, 64);
      assert.equal(stdoutOf(err), stdoutVal);
    }
    // Consumer 1: describeGhFailure extracts the refusal message from preserved stdout
    assert.equal(
      describeGhFailure(Object.assign(err, { isGhError: true })),
      "meaningful API refusal",
    );
    // Consumer 2: GraphQL/async-merge recovery path recovers JSON from preserved stdout
    const recovered = stdoutOf(err);
    assert(recovered !== null);
    assert.equal(firstJsonObject(recovered)?.message, "meaningful API refusal");
  }

  // --- 2. Non-zero exit with stdout ---
  let procExitErr: unknown;
  try {
    await processGhTransport(["exit-with-stdout"]);
  } catch (err) {
    procExitErr = err;
  }
  assert(procExitErr instanceof Error);

  const fake2 = fakeGitHub(t);
  fake2.respond(`!partial:${meaningfulJson}`);
  let fakeExitErr: unknown;
  try {
    await fake2.transport(["exit-with-stdout"]);
  } catch (err) {
    fakeExitErr = err;
  }
  assert(fakeExitErr instanceof Error);

  for (const err of [procExitErr, fakeExitErr]) {
    assert.equal(getProp(err, "code"), 1);
    assert.match(String(getProp(err, "message")), /^Command failed: gh /);
    assert.equal(typeof getProp(err, "stdout"), "string");
    assert.equal(typeof getProp(err, "stderr"), "string");
    assert.equal(
      describeGhFailure(Object.assign(err, { isGhError: true })),
      "gh: request failed — meaningful API refusal",
    );
    const recovered = stdoutOf(err);
    assert(recovered !== null);
    assert.equal(firstJsonObject(recovered)?.message, "meaningful API refusal");
  }

  // --- 3. ENOENT ---
  const origPath = process.env.PATH;
  process.env.PATH = "/nonexistent-path-for-enoent";
  let procEnoentErr: unknown;
  try {
    await processGhTransport(["version"]);
  } catch (err) {
    procEnoentErr = err;
  } finally {
    process.env.PATH = `${dir}${delimiter}${origPath ?? ""}`;
  }
  assert(procEnoentErr instanceof Error);

  const missingFake = fakeGitHub(t, { missingBinary: true });
  let fakeEnoentErr: unknown;
  try {
    await missingFake.transport(["version"]);
  } catch (err) {
    fakeEnoentErr = err;
  }
  assert(fakeEnoentErr instanceof Error);

  for (const err of [procEnoentErr, fakeEnoentErr]) {
    assert.equal(getProp(err, "code"), "ENOENT");
    assert.equal(getProp(err, "stdout"), "");
    assert.equal(getProp(err, "stderr"), "");
    assert.equal(isSystemError(err), true);
    if (isSystemError(err)) {
      assert.equal(commandExitMessage("gh", err), "gh not found");
    }
    assert.equal(stdoutOf(err), null);
    assert.match(describeGhFailure(err), /ENOENT|not found/);
  }
});

void test("parity: native EPIPE handling when child exits early with large stdin pending", async (t) => {
  withMockGhOnPath(t);

  const largeInput = "Z".repeat(5 * 1024 * 1024); // 5 MiB stdin

  // Process transport: child exits immediately without reading stdin
  const procRes = await processGhTransport(["exit-early-epipe"], { input: largeInput });
  assert.equal(procRes.stdout, "ok\n");

  // In-process fake
  const fake = fakeGitHub(t);
  fake.respond("ok\n");
  const fakeRes = await fake.transport(["exit-early-epipe"], { input: largeInput });
  assert.equal(fakeRes.stdout, "ok\n");
});

void test("parity: error fields table in spec §3.1", async (t) => {
  withMockGhOnPath(t);

  let procErr: unknown;
  try {
    await processGhTransport(["exit-2"]);
  } catch (err) {
    procErr = err;
  }

  const fake = fakeGitHub(t);
  fake.respond("!error:exit 2 error");
  let fakeErr: unknown;
  try {
    await fake.transport(["exit-2"]);
  } catch (err) {
    fakeErr = err;
  }

  for (const err of [procErr, fakeErr]) {
    assert(err instanceof Error);
    assert.equal(typeof getProp(err, "code"), "number");
    assert.equal(typeof getProp(err, "cmd"), "string");
    assert.equal(typeof getProp(err, "stdout"), "string");
    assert.equal(typeof getProp(err, "stderr"), "string");
    assert.equal(typeof getProp(err, "message"), "string");
  }
});
