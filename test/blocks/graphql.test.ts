import { test } from "node:test";
import assert from "node:assert/strict";

import { cut, keywords, PUNCTUATION, testDamagedCode } from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("graphql", code), code);

void test("types and what they have", async () => {
  const code = `"""
Long
"""
type A implements B @c(d: "e") {
  """
  Longer
  """
  f(
    g: Int = 1
  ): H
  i: J
}
input K {
  l: Int
}
enum M { N }
enum O {
  P
}
interface Q {
  r: S
}
union T =
  | U
  # why
  | V
union W = X | Y
extend type A {
  z: Int
}
schema {
  query: A
}
directive @c(
  d: String
) on OBJECT
scalar B
extend schema {
  mutation: C
}
extend union T =
  | D
  | E`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 4-12 "type A implements B @c(d: "e") {" }',
    '  entry 8-10 "(" )',
    'entry 13-15 "input K {" }',
    'entry 17-19 "enum O {" }',
    'entry 20-22 "interface Q {" }',
    'entry 23-26 "union T"',
    'entry 28-30 "extend type A {" }',
    'entry 31-33 "schema {" }',
    'entry 34-36 "(" )',
    'entry 38-40 "extend schema {" }',
    'entry 41-43 "extend union T"',
  ]);
});

void test("operations and their fields", async () => {
  const code = `query A($b: Int) {
  c(d: $b) {
    e
    f { g }
    ... on H {
      i
    }
    ...J
  }
  k: l(
    m: {
      n: [
        1
      ]
    }
    o: [
      { p: 1
        q: 2 }
    ]
  ) {
    r
  }
}
query S(
  $t: Int
) {
  u
}
fragment J on V {
  w
}
{
  x
}
query A @b(
  c: [
    [
      1
    ]
  ]
) {
  d
}`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-23 "query A($b: Int) {" }',
    '  entry 2-9 "c(d: $b) {" }',
    '    entry 5-7 "... on H {" }',
    '  entry 10-22 "k: l( / m: { / n: [ / 1 / ] / } / o: [ / { p: 1 / q: 2 } / ] / ) {" }',
    '    entry 10-20 "(" )',
    '      entry 11-15 "m: {" }',
    '        entry 12-14 "n: [" ]',
    '      entry 16-19 "o: [" ]',
    '        object 17-18 "{" }',
    'entry 24-28 "query S( / $t: Int / ) {" }',
    '  entry 24-26 "(" )',
    'entry 29-31 "fragment J on V {" }',
    'scope 32-34 "{" }',
    'entry 35-43 "query A @b( / c: [ / [ / 1 / ] / ] / ) {" }',
    '  entry 35-41 "(" )',
    '    entry 36-40 "c: [" ]',
    '      array 37-39 "[" ]',
  ]);
});

void test("a union starts at its name's line and has no bracket", async () => {
  const code = ["union A =", "  | B", "  | C", "", "# Next.", "scalar D"];
  const [block] = await blocksOf("graphql", code);
  assert.equal(block?.close, 3);
  assert.equal(block?.marks, undefined);
});

testDamagedCode([
  {
    file: "harbour.graphql",
    language: "graphql",
    lines: [32],
    damages: [
      ...PUNCTUATION,
      ["quote", /"/g, cut],
      ["at sign", /@/g, cut],
      ["equals sign", /=/g, cut],
      ...keywords("type|input|enum|interface|union|extend|schema|query|fragment|on|mutation"),
    ],
  },
]);
