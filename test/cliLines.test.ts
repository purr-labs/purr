import { test } from "node:test";
import assert from "node:assert/strict";
import { formatStatusLine, formatListLine } from "../src/cliLines.ts";

// oxlint-disable-next-line no-control-regex -- matches ANSI escape sequences (ESC)
const SGR_REGEX = /\x1b\[[0-9;]*m/g;

void test("formatStatusLine sanitizes file path with CSI clear-screen injection", () => {
  const line = formatStatusLine({ path: "src/\x1b[2Jevil.ts", reviewed: true });
  // Purr's own SGR escape codes remain
  assert.ok(line.includes("\x1b["), "purr's own SGR escape sequences must remain");
  // Stripped line contains no ESC from input
  const stripped = line.replace(SGR_REGEX, "");
  assert.strictEqual(
    stripped.includes("\x1b"),
    false,
    "output must not contain unescaped ESC from path",
  );
  assert.strictEqual(line.includes("\x1b[2J"), false, "output must not contain CSI clear-screen");
});

void test("formatStatusLine formats reviewed and unreviewed marks with ANSI colors", () => {
  const reviewed = formatStatusLine({ path: "src/file.ts", reviewed: true });
  assert.strictEqual(reviewed, "\x1b[32m✓\x1b[0m src/file.ts");
  const unreviewed = formatStatusLine({ path: "src/file.ts", reviewed: false });
  assert.strictEqual(unreviewed, "\x1b[31m·\x1b[0m src/file.ts");
});

void test("formatListLine sanitizes PR title and author with ESC injection", () => {
  const line = formatListLine({
    number: 42,
    changedFiles: 3,
    author: { login: "attacker\x1b]0;pwn\x07" },
    title: "malicious \x1b]0;pwn\x07 PR",
  });
  assert.strictEqual(line.includes("\x1b"), false, "output must not contain unescaped ESC");
  assert.strictEqual(line.includes("\x07"), false, "output must not contain BEL");
});
