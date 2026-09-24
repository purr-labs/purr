// @purr/diff: the one hunk-header reader and hunk-line numberer, shared by
// the server's `git diff` parsing and the client's GitHub `diffHunk` snippets.

import { test } from "node:test";
import assert from "node:assert/strict";

import { hunkCursor, hunkLine, parseDiffHunk, parseHunkHeader } from "@purr/diff";

void test("parseHunkHeader: counts default to 1; the section text is trimmed", () => {
  assert.deepEqual(parseHunkHeader("@@ -5,2 +4,0 @@ context"), {
    oldStart: 5,
    oldCount: 2,
    newStart: 4,
    newCount: 0,
    section: "context",
  });
  assert.deepEqual(parseHunkHeader("@@ -20 +22,2 @@"), {
    oldStart: 20,
    oldCount: 1,
    newStart: 22,
    newCount: 2,
    section: "",
  });
  assert.equal(parseHunkHeader("not a header"), null);
});

void test("hunkLine numbers each side, leaves markers unnumbered, and rejects non-hunk lines", () => {
  const cursor = hunkCursor({ oldStart: 3, oldCount: 2, newStart: 3, newCount: 2, section: "" });
  assert.deepEqual(hunkLine(" a", cursor), {
    type: "context",
    oldNumber: 3,
    newNumber: 3,
    text: "a",
  });
  assert.deepEqual(hunkLine("-b", cursor), {
    type: "del",
    oldNumber: 4,
    newNumber: null,
    text: "b",
  });
  assert.deepEqual(hunkLine("\\ No newline at end of file", cursor), {
    type: "meta",
    oldNumber: null,
    newNumber: null,
    text: "No newline at end of file",
  });
  assert.deepEqual(hunkLine("+c", cursor), {
    type: "add",
    oldNumber: null,
    newNumber: 4,
    text: "c",
  });
  assert.equal(hunkLine("", cursor), null);
  // GitHub's snippets may trim a context line's leading space.
  assert.deepEqual(hunkLine("", cursor, { trimmedContext: true }), {
    type: "context",
    oldNumber: 5,
    newNumber: 5,
    text: "",
  });
});

void test("parseDiffHunk numbers GitHub's diffHunk snippet like the server's parseDiff would", () => {
  // Verbatim from cli/cli#14104 thread PRRT_kwDODKw3uc6ZPgys (LEFT-side).
  const hunk = [
    "@@ -26,11 +30,6 @@ import (",
    ' \t"github.com/cli/cli/v2/pkg/iostreams"',
    " )",
    " ",
    "-type httpClient interface {",
    "-\tDo(*http.Request) (*http.Response, error)",
    "-}",
  ].join("\n");
  const lines = parseDiffHunk(hunk);
  assert.deepEqual(
    lines.map((line) => [line.type, line.oldNumber, line.newNumber]),
    [
      ["context", 26, 30],
      ["context", 27, 31],
      ["context", 28, 32],
      ["del", 29, null],
      ["del", 30, null],
      ["del", 31, null],
    ],
  );
  assert.equal(lines.at(-1)?.text, "}");
});

void test("parseDiffHunk is empty for text with no hunk header", () => {
  assert.deepEqual(parseDiffHunk(""), []);
  assert.deepEqual(parseDiffHunk("just some text"), []);
});
