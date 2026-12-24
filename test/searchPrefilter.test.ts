// The whole-tree prefilter: which plain strings git grep -F is asked for.
// Correctness (never dropping a line JS would match) is proven end to end in
// diffSearch.test.ts; these pin down that the prefilter actually narrows.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  matchSpans,
  parseSearchQuery,
  plainQuery,
  queryProblem,
  type SearchQuerySpec,
} from "@purr/search-query";
import {
  grepIgnoresCase,
  grepPatternArgs,
  prefilterFor,
  type Prefilter,
} from "../src/searchPrefilter.ts";

const args = (query: string | SearchQuerySpec): string[] =>
  grepPatternArgs(prefilterFor(parseSearchQuery(query)));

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

void test("the options decide which strings are asked for, and whether case counts", () => {
  const cased = { ...plainQuery("Kelvin café"), matchCase: true };
  assert.deepEqual(args(cased), ["-e", "Kelvin café"]);
  assert.equal(grepIgnoresCase(parseSearchQuery(cased)), false);
  assert.equal(grepIgnoresCase(parseSearchQuery("Kelvin")), true);
  assert.equal(grepIgnoresCase(parseSearchQuery("/Kelvin/")), false);
  assert.equal(grepIgnoresCase(parseSearchQuery("/Kelvin/i")), true);
  assert.equal(grepIgnoresCase(parseSearchQuery({ ...plainQuery("Kelvin"), regex: true })), true);

  // The user's own pattern is read, not the one whole word wraps it in.
  const regex = { ...plainQuery("/get|set/"), wholeWord: true, regex: true };
  assert.deepEqual(args(regex), ["(", "-e", "/get", "--or", "-e", "set/", ")"]);
});

/** Whether `git grep -F` in the C locale (`-i` folds A–Z alone) prints `line`. */
const passes = (filter: Prefilter, line: string, ignoreCase: boolean): boolean => {
  const fold = (text: string): string =>
    ignoreCase ? text.replaceAll(/[A-Z]/g, (letter) => letter.toLowerCase()) : text;
  if (filter.kind === "all") return true;
  if (filter.kind === "literal") return fold(line).includes(fold(filter.text));
  const part = (of: Prefilter): boolean => passes(of, line, ignoreCase);
  return filter.kind === "and" ? filter.of.every(part) : filter.of.some(part);
};

void test("no line a query matches is dropped, whatever the options", () => {
  let seed = 5;
  const random = (below: number): number => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return Math.floor((seed / 2 ** 31) * below);
  };
  const pick = <T>(items: readonly T[]): T => items[random(items.length)]!;
  // Letters that fold oddly: the Kelvin and Ångström signs, long s, dotted I, sigmas, sharp s.
  const letters = Array.from("aAkK\u212AsS\u017FiI\u0130\u0131åÅ\u212BσςΣßẞéÉ_- /😀");
  const line = (): string => Array.from({ length: 1 + random(10) }, () => pick(letters)).join("");
  const recase = (text: string): string =>
    pick([text, text.toLowerCase(), text.toUpperCase(), text.replaceAll("\u212A", "k")]);
  const asRegex = (text: string): string =>
    Array.from(text, (char) => pick([char, char, char, `${char}?`, `(${char}|a)`, `[${char}s]`]))
      .join("")
      .replaceAll("[-s]", "-");

  const matched = new Map<string, number>();
  for (let i = 0; i < 4000; i++) {
    const subject = line();
    const from = random(subject.length);
    const piece = recase(subject.slice(from, from + 1 + random(4)));
    for (const matchCase of [false, true]) {
      for (const wholeWord of [false, true]) {
        for (const regex of [false, true]) {
          for (const text of [piece, asRegex(piece), `/${asRegex(piece)}/${pick(["", "i"])}`]) {
            const spec: SearchQuerySpec = { text, matchCase, wholeWord, regex };
            if (queryProblem(spec)) continue;
            const query = parseSearchQuery(spec);
            if (matchSpans(query, subject, 1).length === 0) continue;
            const options = JSON.stringify({ matchCase, wholeWord, regex });
            matched.set(options, (matched.get(options) ?? 0) + 1);
            assert.ok(
              passes(prefilterFor(query), subject, grepIgnoresCase(query)),
              JSON.stringify({ spec, subject }),
            );
          }
        }
      }
    }
  }
  assert.equal(matched.size, 8);
  for (const [options, count] of matched) assert.ok(count > 300, `${options}: ${count} matches`);
});
