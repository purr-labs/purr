// @purr/search-query: the one query language, shared by the server's search
// and the find bar.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  InvalidRegexError,
  compileSearchRegex,
  foldCase,
  matchSpans,
  parseSearchQuery,
  queryProblem,
} from "@purr/search-query";

const spans = (raw: string, text: string) => matchSpans(parseSearchQuery(raw), text);

void test("foldCase keeps the length of the text", () => {
  for (const text of ["İstanbul", "ß", "ǅ", "ﬃ", "plain"]) {
    assert.equal(foldCase(text).length, text.length);
  }
});

void test("foldCase matches toLowerCase for ASCII strings", () => {
  const t = "The Quick Brown Fox Jumps Over 123 Lazy Dogs!_";
  assert.equal(foldCase(t), t.toLowerCase());
});

void test("foldCase folds non-ASCII per code unit without Final_Sigma rewrite", () => {
  assert.equal(foldCase("ΟΔΟΣ"), "οδοσ");
});

void test("plain text is a case-insensitive substring, at offsets of the original text", () => {
  assert.deepEqual(spans("foo", "Foo foo"), [
    { start: 0, end: 3 },
    { start: 4, end: 7 },
  ]);
  assert.deepEqual(spans("needle", "İx needle"), [{ start: 3, end: 9 }]);
  assert.deepEqual(spans("/half", "a /half/ b"), [{ start: 2, end: 7 }]);
});

void test("/re/ is a case-sensitive regex, /re/i a case-insensitive one", () => {
  assert.deepEqual(spans(String.raw`/\bfoo\b/`, "foo foobar Foo foo"), [
    { start: 0, end: 3 },
    { start: 15, end: 18 },
  ]);
  assert.deepEqual(spans("/foo/i", "Foo"), [{ start: 0, end: 3 }]);
});

void test("a regex's empty matches mark nothing", () => {
  assert.deepEqual(spans("/x*/", "axxb"), [{ start: 1, end: 3 }]);
  assert.deepEqual(spans("/^/", "abc"), []);
});

void test("matchSpans stops at the limit", () => {
  assert.deepEqual(matchSpans(parseSearchQuery("/a/"), "aaa", 1), [{ start: 0, end: 1 }]);
});

void test("an invalid /regex/ throws InvalidRegexError", () => {
  assert.throws(() => parseSearchQuery("/(/"), InvalidRegexError);
  assert.throws(() => compileSearchRegex("(", "i"), InvalidRegexError);
});

void test("queryProblem names an invalid regex with its reason", () => {
  const problem = queryProblem("/(/");
  assert.equal(problem?.kind, "invalid-regex");
  assert.ok(problem?.kind === "invalid-regex" && problem.reason.length > 0);
});

void test("queryProblem flags a query every match of which holds a line break", () => {
  for (const raw of [
    String.raw`/foo\nbar/`,
    String.raw`/a[\n]b/`,
    String.raw`/(?:x\n|y\n)/`,
    String.raw`/(\n)+/`,
    String.raw`/a(?=\n)/`,
    "two\nlines",
  ]) {
    assert.deepEqual(queryProblem(raw), { kind: "line-break" }, raw);
  }
});

void test("queryProblem lets through a query some match of which fits on one line", () => {
  for (const raw of [
    "foo",
    String.raw`/foo\s+bar/`,
    String.raw`/a\n?b/`,
    String.raw`/x|\n/`,
    String.raw`/[^\n]+/`,
    String.raw`/[\n\t]/`,
    String.raw`/a(?!\n)/`,
    String.raw`/line\r$/`,
    String.raw`/\\n/`,
    "/n/",
  ]) {
    assert.equal(queryProblem(raw), null, raw);
  }
});
