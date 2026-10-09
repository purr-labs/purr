import { test } from "node:test";
import assert from "node:assert/strict";
import type { FileView } from "@purr/api-types";
import {
  renderCommitLine,
  renderFileLine,
  renderHeader,
  renderStatus,
  visibleWidth,
  type Scope,
} from "../src/tui.ts";

// oxlint-disable-next-line no-control-regex -- matches ANSI escape sequences (ESC)
const SGR_REGEX = /\x1b\[[0-9;]*m/g;

void test("commit subject with OSC 52 injection renders safely with purr SGR codes and correct width", () => {
  const maliciousSubject = "fix: test \x1b]52;c;SGVsbG8=\x07 evil";
  const entry: Scope = {
    oid: "abcdef1234567890abcdef1234567890abcdef12",
    short: "abcdef1",
    author: "attacker",
    date: "2026-10-07",
    subject: maliciousSubject,
    body: "",
    files: [],
    fileCount: 0,
    mode: "shown",
    reviewedCount: 0,
    churn: {
      handwritten: { additions: 1, deletions: 0 },
      generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
      suffixes: [],
    },
    checks: null,
    left: "0000000000000000000000000000000000000000",
    baseline: "exact",
    resolution: "r1",
  };

  const width = 35;
  const line = renderCommitLine(entry, {
    selected: true,
    pane: "commits",
    width,
    summary: { reviewed: 0, total: 1 },
  });

  // Purr's own SGR escape codes must remain
  assert.ok(line.includes("\x1b["), "purr's own SGR escape sequences must remain in line");

  // When purr's SGR sequences are stripped, no ESC or BEL from input must remain
  const stripped = line.replace(SGR_REGEX, "");
  assert.strictEqual(
    stripped.includes("\x1b"),
    false,
    "output must not contain unescaped ESC from input",
  );
  assert.strictEqual(stripped.includes("\x07"), false, "output must not contain BEL from input");
  assert.strictEqual(line.includes("\x07"), false, "raw output line must not contain BEL");

  // Visible width is computed correctly
  assert.strictEqual(visibleWidth(line), width, `visible width must match target width ${width}`);
});

void test("file path with CSI clear-screen injection renders safely with purr SGR codes and correct width", () => {
  const maliciousPath = "src/\x1b[2Jmalicious.ts";
  const file: FileView = {
    path: maliciousPath,
    oldPath: maliciousPath,
    status: "modified",
    blob: "blob123",
    reviewed: false,
    additions: 10,
    deletions: 2,
    generated: false,
  };

  const width = 35;
  const line = renderFileLine(file, {
    selected: true,
    pane: "files",
    width,
  });

  // Purr's own SGR escape codes must remain
  assert.ok(line.includes("\x1b["), "purr's own SGR escape sequences must remain in line");

  // When purr's SGR sequences are stripped, no ESC or BEL from input must remain
  const stripped = line.replace(SGR_REGEX, "");
  assert.strictEqual(
    stripped.includes("\x1b"),
    false,
    "output must not contain unescaped ESC from path",
  );
  assert.strictEqual(stripped.includes("\x07"), false, "output must not contain BEL from path");

  // Visible width is computed correctly
  assert.strictEqual(visibleWidth(line), width, `visible width must match target width ${width}`);
});

void test("header with injected PR title and branch name renders with no ESC or BEL from input", () => {
  const injectedTitle = "\x1b]0;pwn\x07";
  const injectedBranch = "\x1b[2J";
  const injectedBase = "main\u202e\x1b[2J";
  const fields = {
    repo: "owner/repo",
    pr: {
      number: 42,
      title: injectedTitle,
      headRefName: injectedBranch,
      baseRefName: injectedBase,
    },
    summary: { reviewed: 2, total: 5 },
  };

  const columns = 80;
  const header = renderHeader(fields, columns);

  // Purr's own SGR escape codes must remain
  assert.ok(header.includes("\x1b["), "purr's own SGR escape sequences must remain in header");

  // When purr's SGR sequences are stripped, no ESC or BEL from input must remain
  const stripped = header.replace(SGR_REGEX, "");
  assert.strictEqual(
    stripped.includes("\x1b"),
    false,
    "output must not contain unescaped ESC from input",
  );
  assert.strictEqual(stripped.includes("\x07"), false, "output must not contain BEL from input");
  assert.strictEqual(header.includes("\x07"), false, "raw header output must not contain BEL");
  assert.strictEqual(header.includes("\u202e"), false, "output must not contain U+202E from input");
});

void test("status message with injected OSC 52 renders with no ESC or BEL from input", () => {
  const injectedStatus = "status \x1b]52;c;SGVsbG8=\x07 message";
  const columns = 80;
  const status = renderStatus(injectedStatus, columns);

  // Purr's own SGR escape codes must remain
  assert.ok(status.includes("\x1b["), "purr's own SGR escape sequences must remain in status");

  // When purr's SGR sequences are stripped, no ESC or BEL from input must remain
  const stripped = status.replace(SGR_REGEX, "");
  assert.strictEqual(
    stripped.includes("\x1b"),
    false,
    "output must not contain unescaped ESC from input",
  );
  assert.strictEqual(stripped.includes("\x07"), false, "output must not contain BEL from input");
  assert.strictEqual(status.includes("\x07"), false, "raw status output must not contain BEL");
});
