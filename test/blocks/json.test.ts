import { test } from "node:test";
import assert from "node:assert/strict";

import { cut, PUNCTUATION, testDamagedCode } from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("json", code), code);

void test("objects and lists, with or without a key", async () => {
  const code = `{
  "scripts": {
    "test": "node --test"
  },
  "one": { "line": [1, 2] },
  "empty": {
  },
  "rows": [
    {
      "id": 1
    },
    [
      1
    ],
    { "id": 2 }
  ], "last":
  {
    "a": "{"
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'object 1-20 "{" }',
    '  entry 2-4 ""scripts": {" }',
    '  entry 8-16 ""rows": [" ]',
    '    object 9-11 "{" }',
    '    array 12-14 "[" ]',
    '  entry 16-19 ""last": / {" }',
  ]);
});

void test("comments and a comma after the last entry", async () => {
  const code = `// Settings.
{
  "compilerOptions": {
    "strict": true, // always
    "lib": [
      "dom", /* and */
      "es2023", // last
    ],
  },
  "include": [
    "src",
  ],
}`.split("\n");
  assert.deepEqual(await details(code), [
    'object 2-13 "{" }',
    '  entry 3-9 ""compilerOptions": {" }',
    '    entry 5-8 ""lib": [" ]',
    '  entry 10-12 ""include": [" ]',
  ]);
});

void test("only a comma after the last entry is right", async () => {
  const inside = (text: string): string =>
    `{\n  "a": [\n    ${text}\n  ],\n  "b": {\n    "c": 1\n  }\n}`;
  const all = "object 1-8\n  entry 2-4\n  entry 5-7";
  for (const text of ["1, // one", "1,", "{},", '"x", 2,']) {
    assert.equal(await outline("json", inside(text)), all, text);
  }
  for (const text of ["1,,", ",", "1 2", "x"]) {
    assert.equal(await outline("json", inside(text)), "entry 5-7", text);
  }
});

testDamagedCode([
  {
    file: "harbour.json",
    language: "json",
    damages: [
      ...PUNCTUATION.filter(([n]) => n !== "parenthesis"),
      ["quote", /"/g, cut],
      ["comma", /,/g, cut],
    ],
  },
]);
