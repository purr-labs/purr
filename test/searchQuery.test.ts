// @purr/search-query: the one query language, shared by the server's search
// and the find bar.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  InvalidRegexError,
  MAX_QUERY_LENGTH,
  compileSearchRegex,
  foldCase,
  matchSpans,
  parseSearchQuery,
  plainQuery,
  queryProblem,
  querySpecKey,
  type SearchQuerySpec,
} from "@purr/search-query";

const spans = (query: string | SearchQuerySpec, text: string) =>
  matchSpans(parseSearchQuery(query), text);

const withOptions = (
  text: string,
  options: Partial<Omit<SearchQuerySpec, "text">> = {},
): SearchQuerySpec => ({ ...plainQuery(text), ...options });

const EVERY_OPTIONS = [false, true].flatMap((matchCase) =>
  [false, true].flatMap((wholeWord) =>
    [false, true].map((regex) => ({ matchCase, wholeWord, regex })),
  ),
);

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

void test("matchSpans starts where it is told, reading what is before", () => {
  for (const query of ["a", "/a/", "/(?<=a)a/"]) {
    assert.deepEqual(
      matchSpans(parseSearchQuery(query), "aaa", 5, 1),
      [
        { start: 1, end: 2 },
        { start: 2, end: 3 },
      ],
      query,
    );
  }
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

void test("queryProblem refuses a query over the limit before it is read as a regex", () => {
  const long = "(".repeat(MAX_QUERY_LENGTH + 1);
  for (const spec of [long, `/${long}/`, withOptions(long, REGEX), withOptions(long, WORD)]) {
    assert.deepEqual(queryProblem(spec), { kind: "too-long" });
  }
  assert.equal(queryProblem("x".repeat(MAX_QUERY_LENGTH)), null);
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

const CASE = { matchCase: true };
const WORD = { wholeWord: true };
const REGEX = { regex: true };

for (const [text, options, subject, expected] of [
  ["Foo", CASE, "foo Foo", [[4, 7]]],
  ["foo", WORD, "foobar foo", [[7, 10]]],
  ["foo", WORD, "foo_ foo1 xfoo (foo)", [[16, 19]]],
  // A rejected match moves on by one character, not past itself.
  ["aa", WORD, "aaa aa", [[4, 6]]],
  ["a a", WORD, "xa a a", [[3, 6]]],
  // Its edges may be no word characters themselves.
  ["-x-", WORD, "a-x- -x-", [[5, 8]]],
  ["foo|foobar", { ...REGEX, ...WORD }, "foobar", [[0, 6]]],
  // The slashes say regex and case themselves; whole word still applies.
  ["/foo/", {}, "Foo foo", [[4, 7]]],
  ["/foo/", CASE, "Foo foo", [[4, 7]]],
  [
    "/foo/i",
    CASE,
    "Foo foo",
    [
      [0, 3],
      [4, 7],
    ],
  ],
  ["/foo|foobar/", WORD, "foobar", [[0, 6]]],
  ["/foo/", REGEX, "a /foo/", [[2, 7]]],
  ["foo", REGEX, "Foo", [[0, 3]]],
  ["foo", { ...REGEX, ...CASE }, "Foo", []],
  // Groups, backreferences and anchors mean what they mean without whole word.
  [String.raw`(a|b)\1`, { ...REGEX, ...WORD }, "aab bb ab", [[4, 6]]],
  [String.raw`(?<n>ab)\k<n>`, { ...REGEX, ...WORD }, "ababa abab", [[6, 10]]],
  [
    "^foo|bar$",
    { ...REGEX, ...WORD },
    "foo xbar bar",
    [
      [0, 3],
      [9, 12],
    ],
  ],
  ["x*", { ...REGEX, ...WORD }, "axx xx", [[4, 6]]],
  // The Kelvin sign folds to "k" in plain text, but is no `\w` character.
  ["k", {}, "\u212A", [[0, 1]]],
  ["k", CASE, "\u212A", []],
  ["foo", WORD, "\u212Afoo\u212A", [[1, 4]]],
  ["foo", { ...REGEX, ...WORD }, "\u212Afoo\u212A", [[1, 4]]],
] as const satisfies readonly (readonly [
  string,
  Partial<Omit<SearchQuerySpec, "text">>,
  string,
  readonly (readonly [number, number])[],
])[]) {
  const on = Object.keys(options).join(", ") || "no options";
  void test(`${text} (${on}) in ${JSON.stringify(subject)}`, () => {
    assert.deepEqual(
      spans(withOptions(text, options), subject),
      expected.map(([start, end]) => ({ start, end })),
    );
  });
}

void test("a string is a query with every option off", () => {
  assert.deepEqual(plainQuery("a"), {
    text: "a",
    matchCase: false,
    wholeWord: false,
    regex: false,
  });
  for (const text of ["Foo", "/foo/", "/Foo/i", "//"]) {
    assert.deepEqual(parseSearchQuery(text), parseSearchQuery(plainQuery(text)));
  }
});

void test("whole word means the same for plain text and for a regex", () => {
  const letters = Array.from("aB_- \u212A");
  let seed = 11;
  const pick = (): string => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return letters[Math.floor((seed / 2 ** 31) * letters.length)]!;
  };
  const word = (length: number): string => Array.from({ length }, pick).join("");
  let found = 0;
  for (let i = 0; i < 3000; i++) {
    const text = word(1 + (i % 3));
    const subject = word(12);
    const plain = spans(withOptions(text, { ...CASE, ...WORD }), subject);
    assert.deepEqual(
      plain,
      spans(withOptions(text, { ...CASE, ...WORD, ...REGEX }), subject),
      JSON.stringify([text, subject]),
    );
    found += plain.length;
  }
  assert.ok(found > 200, `${found} matches`);
});

void test("an invalid pattern is reported as the user wrote it, whole word or not", () => {
  for (const text of ["a)(b", "(", "a\\", "[a"]) {
    const alone = queryProblem(withOptions(text, REGEX));
    assert.equal(alone?.kind, "invalid-regex", text);
    assert.deepEqual(queryProblem(withOptions(text, { ...REGEX, ...WORD })), alone, text);
  }
  assert.equal(queryProblem(withOptions("a)(b", WORD)), null, "plain text is never invalid");
});

void test("queryProblem reads line breaks as the options do", () => {
  const text = String.raw`a\nb`;
  assert.equal(queryProblem(withOptions(text)), null);
  assert.deepEqual(queryProblem(withOptions(text, REGEX)), { kind: "line-break" });
  assert.deepEqual(queryProblem(withOptions(text, { ...REGEX, ...WORD })), { kind: "line-break" });
});

void test("querySpecKey is equal only for equal specs", () => {
  const specs = ["a", "A", "/a/", "", "true", "1a", '"a"', "\ud83d", "\\ud83d"].flatMap((text) =>
    EVERY_OPTIONS.map((options) => withOptions(text, options)),
  );
  assert.equal(new Set(specs.map(querySpecKey)).size, specs.length);
  for (const { text, matchCase, wholeWord, regex } of specs) {
    assert.equal(
      querySpecKey({ regex, wholeWord, matchCase, text }),
      querySpecKey({ text, matchCase, wholeWord, regex }),
    );
  }
});
