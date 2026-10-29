import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const PRELOAD = "./test/helpers/noRealGitHub.ts";

void test('fetch("https://api.github.com") fails the run', () => {
  const res = spawnSync(
    process.execPath,
    ["--preload", PRELOAD, "--input-type=module", "-e", `await fetch("https://api.github.com");`],
    {
      encoding: "utf8",
    },
  );

  assert.notEqual(res.status, 0, "fetch to api.github.com must fail the run");
  assert.ok(
    res.stderr.includes("blocked fetch to non-loopback host") || res.stderr.includes("purr tests:"),
    `stderr should report blocked fetch: ${res.stderr}`,
  );
});

void test('fetch("https://api.github.com") fails the run even when caught', () => {
  const res = spawnSync(
    process.execPath,
    [
      "--preload",
      PRELOAD,
      "--input-type=module",
      "-e",
      `try { await fetch("https://api.github.com"); } catch {}`,
    ],
    {
      encoding: "utf8",
    },
  );

  assert.notEqual(res.status, 0, "fetch to api.github.com must fail the run even when caught");
  assert.ok(
    res.stderr.includes("blocked fetch to non-loopback host"),
    `stderr should report blocked fetch: ${res.stderr}`,
  );
});

void test("a test child git clone https://github.com/x/y fails with \"transport 'https' not allowed\"", () => {
  const res = spawnSync(
    process.execPath,
    [
      "--preload",
      PRELOAD,
      "--input-type=module",
      "-e",
      `import { execFileSync } from "node:child_process";
       execFileSync("git", ["clone", "https://github.com/x/y", "out"]);`,
    ],
    {
      encoding: "utf8",
    },
  );

  assert.notEqual(res.status, 0, "git clone https must fail");
  assert.ok(
    res.stderr.includes("transport 'https' not allowed"),
    `stderr should report transport 'https' not allowed: ${res.stderr}`,
  );
});

void test("Bun.secrets.get throws", () => {
  const res = spawnSync(
    process.execPath,
    [
      "--preload",
      PRELOAD,
      "--input-type=module",
      "-e",
      `import assert from "node:assert/strict";
       assert.throws(
         () => Bun.secrets.get({ service: "test", name: "test" }),
         /real Bun\\.secrets access is blocked/,
       );`,
    ],
    {
      encoding: "utf8",
    },
  );

  assert.equal(res.status, 0, `Bun.secrets.get must throw: ${res.stderr}`);
});

void test("spawning gh fails the run", () => {
  const res = spawnSync(
    process.execPath,
    [
      "--preload",
      PRELOAD,
      "--input-type=module",
      "-e",
      `import { execFileSync } from "node:child_process";
       execFileSync("gh", ["--version"]);`,
    ],
    {
      encoding: "utf8",
    },
  );

  assert.notEqual(res.status, 0, "spawning gh must fail the run");
  assert.ok(
    res.stderr.includes("purr tests: blocked a real gh call") ||
      res.stderr.includes("real gh calls were blocked"),
    `stderr should report blocked gh call: ${res.stderr}`,
  );
});
