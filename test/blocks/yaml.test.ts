import { test } from "node:test";
import assert from "node:assert/strict";

import { cut, LESS_INDENTATION, parsesAsOther, testDamagedCode } from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("yaml", code), code);

void test("keys end with their last line of content", async () => {
  const code = `# First.
on:
  push:
    branches: [main]

  # About the next one.
  pull_request:

env: # why
  A: 1
# After.
name: x


jobs: {}`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 2-7 "on:"',
    '  entry 3-4 "push:"',
    'entry 9-10 "env:"',
  ]);
});

void test("the first line of an item says which one it is", async () => {
  const code = `steps:
  - name: Build
    run: make
  - uses: a/b
    with:
      c: 1
  - run: |
      make

      test
    env:
      A: 1
  - &last
    name: Last
  - one: line
  - spec:
      a: 1
    name: after
  - - a
    - b
  - >-
    some
    text
  - "a
    b"`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-25 "steps:"',
    '  entry 2-3 "-"',
    '  entry 4-6 "-"',
    '    entry 5-6 "with:"',
    '  entry 7-12 "-"',
    '    entry 7-10 "run:"',
    '    entry 11-12 "env:"',
    '  object 13-14 "-"',
    '  object 16-18 "-"',
    '    entry 16-17 "spec:"',
    '  array 19-20 "-"',
    '  scope 21-23 "-"',
    '  scope 24-25 "-"',
  ]);
});

void test("an item whose first line doesn't say which one it is", async () => {
  const code = `- &a
  b: 1
- !c
  b: 2
- &a !c
  b: 3
- # Why.
  b: 4
-
  b: 5
- "d": {
    e: 1
  }
  b: 6
- f: [
    1
  ]
- &a b: 7
  g: 1
- h: { i: 1 }
  b: 8`.split("\n");
  assert.deepEqual(await details(code), [
    'object 1-2 "-"',
    'object 3-4 "-"',
    'object 5-6 "-"',
    'object 7-8 "-"',
    'object 9-10 "-"',
    'object 11-14 "-"',
    '  entry 11-13 ""d": {" }',
    'object 15-17 "-"',
    '  entry 15-17 "f: [" ]',
    'entry 18-19 "-"',
    'entry 20-21 "-"',
  ]);
});

void test("text over several lines", async () => {
  const code = `a: |
  # not a comment
  text: more

b: >-
  x
c: "one
  two"
d: one
  two
e: 'one'
? key
: f: 1
  g: 2`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-3 "a:"',
    'entry 5-6 "b:"',
    'entry 7-8 "c:"',
    'entry 9-10 "d:"',
    'entry 12-14 "? key / :"',
  ]);
});

void test("lists and maps in brackets", async () => {
  const code = `a: [
  1,
  {
    b: 1
  },
  { c: [
    2
  ] }
]
b: {c: 1,
  d: 2}
e: [
  [
    3
  ]
]`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-9 "a: [" ]',
    '  object 3-5 "{" }',
    '  object 6-8 "{" }',
    '    entry 6-8 "c: [" ]',
    'entry 10-11 "b: {" }',
    'entry 12-16 "e: [" ]',
    '  array 13-15 "[" ]',
  ]);
});

void test("several documents", async () => {
  const code = `---
a:
  b: 1
---
# Nothing but this.
---
a:
  b: 2
...
`.split("\n");
  assert.deepEqual(await details(code), ['entry 2-3 "a:"', 'entry 7-8 "a:"']);
});

void test("a template is no YAML", async () => {
  const code = "a:\n  b: 1\n{{- if .Values.c }}\nd:\n  e: 2\n{{- end }}\n";
  assert.equal(await outline("yaml", code), null);
  const quoted = "a:\n  b: '{{ .Values.c }}'\n  d: ${{ e }}\n";
  assert.equal(await outline("yaml", quoted), "entry 1-3");
});

testDamagedCode([
  {
    file: "harbour.yaml",
    language: "yaml",
    damages: [
      ["brace", /[{}]/g, cut],
      ["square bracket", /[[\]]/g, cut],
      ["colon", /:/g, cut],
      ["quote", /["']/g, cut],
      ...parsesAsOther([
        ["dash", /- /g, cut],
        [LESS_INDENTATION, /^ {2}/gm, cut],
        ["more indentation", /^(?=[ \w-])/gm, () => "  "],
      ]),
      ["scalar", /[|>]-?$/gm, cut],
    ],
  },
]);
