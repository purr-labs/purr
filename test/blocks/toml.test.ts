import { test } from "node:test";
import assert from "node:assert/strict";

import { cut, testDamagedCode } from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("toml", code), code);

void test("tables end before the comments about the next", async () => {
  const code = `name = "a"

[package] # first
name = "b"
edition = "2024"

# About the next one.
[a.'b.c'.d]
x = 1

[empty]
[[bin]]
name = "c"
y = 2`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 3-5 "[package]"',
    "entry 8-9 \"[a.'b.c'.d]\"",
    'entry 12-14 "[[bin]]"',
  ]);
});

void test("lists and text over several lines", async () => {
  const code = `a = [
  1,
  [
    2,
  ],
]
b = { c = 1 }
d = """
[text]
"""
e = [1, 2]
[f]
g = '''
text'''
h = [
  { i = [
    1
  ] },
]`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-6 "a = [" ]',
    '  array 3-5 "[" ]',
    'entry 8-10 "d ="',
    'entry 12-19 "[f]"',
    '  entry 13-14 "g ="',
    '  entry 15-19 "h = [" ]',
    '    object 16-18 "{" }',
    '      entry 16-18 "i = [" ]',
  ]);
});

void test("a string with the end of a conflict in it", async () => {
  const code = (line: string): string => `a = """\n${line}\n"""\n[b]\nc = 1\n`;
  assert.equal(await outline("toml", code("=======")), "entry 1-3\nentry 4-5");
  assert.equal(await outline("toml", code(">>>>>>> d")), null);
});

testDamagedCode([
  {
    file: "Harbour.toml",
    language: "toml",
    depth: 3,
    damages: [
      ["brace", /[{}]/g, cut],
      ["square bracket", /[[\]]/g, cut],
      ["quote", /["']/g, cut],
      ["equals sign", /=/g, cut],
      ["comma", /,/g, cut],
    ],
  },
]);
