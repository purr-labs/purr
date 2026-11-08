// The whole-tree prefilter: which plain strings git grep -F is asked for.
// Correctness (never dropping a line JS would match) is proven end to end in
// diffSearch.test.ts; these pin down that the prefilter actually narrows.

import { test } from "node:test";
import assert from "node:assert/strict";

import { parseSearchQuery } from "@purr/search-query";
import { grepPatternArgs, prefilterFor } from "../src/searchPrefilter.ts";

const args = (raw: string): string[] => grepPatternArgs(prefilterFor(parseSearchQuery(raw)));

void test("a regex asks for the strings every match must contain", () => {
  assert.deepEqual(args(String.raw`/(?:get|set)Name\b/`), [
    "(",
    "-e",
    "getName",
    "--or",
    "-e",
    "setName",
    ")",
  ]);
  assert.deepEqual(args(String.raw`/foo\s*=/`), ["(", "-e", "foo", "--and", "-e", "=", ")"]);
  assert.deepEqual(args(String.raw`/\d{3}-\d{4}/`), ["-e", "-"]);
  assert.deepEqual(args(String.raw`/[\w-]+Error/`), ["-e", "Error"]);
  assert.deepEqual(args(String.raw`/(ab)\1/`), ["-e", "ab"]);
  assert.deepEqual(args(String.raw`/foo(?=bar)baz/`), ["-e", "foobaz"]);
  assert.deepEqual(args("/v[12]/"), ["(", "-e", "v1", "--or", "-e", "v2", ")"]);
  assert.deepEqual(args("/(ab){2}/"), ["-e", "abab"]);
});

void test("what nothing is required for searches every line", () => {
  assert.deepEqual(args("/x*/"), ["-e", ""]);
  assert.deepEqual(args(String.raw`/\w+/`), ["-e", ""]);
  assert.deepEqual(args("/[^a]/"), ["-e", ""]);
  assert.deepEqual(args("/(a|.)b?/"), ["-e", ""]);
});

void test("case-insensitive strings leave out letters git and JS may fold differently", () => {
  assert.deepEqual(args("/café/i"), ["-e", "caf"]);
  assert.deepEqual(args("/café/"), ["-e", "café"]);
  // A plain query folds the Kelvin sign onto "k"; git -i may not.
  assert.deepEqual(args("Kelvin"), ["-e", "elvin"]);
  assert.deepEqual(args("Foo bar"), ["-e", "Foo bar"]);
});

void test("repetition never grows a string or a set without bound", () => {
  assert.deepEqual(args("/a{150000}/"), ["-e", "a"]);
  assert.deepEqual(args("/(?:a{1000}){1000}/"), ["-e", "a"]);
  assert.deepEqual(args("/(?:abcdefgh){40}/"), ["-e", "abcdefgh"]);
  assert.deepEqual(args("/(?:){1000000000}x/"), ["-e", "x"]);
  assert.deepEqual(args("/(?:ab){3}/"), ["-e", "ababab"]);
});

void test("half an emoji is never searched for on its own", () => {
  assert.deepEqual(args("/😀/"), ["-e", "😀"]);
  assert.deepEqual(args("/😀+/"), ["-e", ""]);
});
