import { test } from "node:test";
import assert from "node:assert/strict";

import { cut, testDamagedCode } from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("ini", code), code);

void test("sections end before the comments about the next", async () => {
  const code = `a = 1
[b]
c = 1

d = 2
; About the next one.
# And more.

[e "f"]
[g]
h =`.split("\n");
  assert.deepEqual(await details(code), ['entry 2-5 "[b]"', 'entry 10-11 "[g]"']);
});

void test("lines without a value are part of their section", async () => {
  const code = `[hosts]
one
two

[commands]
run =
  make
  test --all=yes

last = 1
[end]
a = 1`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-3 "[hosts]"',
    'entry 5-10 "[commands]"',
    'entry 11-12 "[end]"',
  ]);
});

void test("a heading that lost a bracket", async () => {
  const code = (heading: string): string => `[a]\nb = 1\n${heading}\nd = 1\n[e]\nf = 1\n`;
  assert.equal(await outline("ini", code("[c]")), "entry 1-2\nentry 3-4\nentry 5-6");
  assert.equal(await outline("ini", code("c]")), null);
  assert.equal(await outline("ini", code("[c")), null);
  // Not read, but it starts nothing.
  assert.equal(await outline("ini", code("c[] = 1")), "entry 5-6");
});

void test("brackets in a value are no heading", async () => {
  // The grammar starts a section at the second `[`.
  assert.equal(await outline("ini", "[a]\nb = 1\n  c [d]\ne = 1\n[f]\ng = 1\n"), "entry 5-6");
});

void test("a heading further in than the setting above it can be part of its value", async () => {
  const code = (...lines: string[]): string => ["[a]", ...lines, "[z]", "b = 1", ""].join("\n");
  for (const lines of [
    ["c =", "  d", "  [e]", "  f", "g = 1"],
    ["c = 1", "  [e]", "  f = 1"],
    ["c =", "  d = 1", "", "# Why.", "  [e]", "  f"],
  ]) {
    assert.equal(await outline("ini", code(...lines)), null, lines.join("/"));
    const crlf = code(...lines).replaceAll("\n", "\r\n");
    assert.equal(await outline("ini", crlf), null, `CRLF ${lines.join("/")}`);
  }
  const whole = code("  c = 1", "  [e]", "  f = 1", "  ; [g]", "  [h]", "  i = 1");
  assert.equal(await outline("ini", whole), "entry 1-2\nentry 3-4\nentry 6-7\nentry 8-9");
  const comment = code("c =", "  d", "  ; [e]", "f = 1");
  assert.equal(await outline("ini", comment), "entry 1-5\nentry 6-7");
});

void test("the sides of a conflict", async () => {
  const code = "[a]\n<<<<<<< ours\nb = 1\n=======\n[c]\n>>>>>>> theirs\nd = 1\n";
  assert.equal(await outline("ini", code), null);
});

testDamagedCode([
  {
    file: "harbour.ini",
    language: "ini",
    depth: 1,
    damages: [
      ["square bracket", /[[\]]/g, cut],
      ["equals sign", /=/g, cut],
      ["quote", /"/g, cut],
    ],
  },
]);
