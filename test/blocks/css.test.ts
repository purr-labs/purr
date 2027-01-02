import { test } from "node:test";
import assert from "node:assert/strict";

import {
  cut,
  keywords,
  parsesAsOther,
  PUNCTUATION,
  testDamagedCode,
} from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("css", code), code);

void test("rules and at-rules", async () => {
  const code = `@charset "utf-8";
a,
b > c {
  color: red;
}
.one { line: 1 }
.empty {
}
@media (min-width: 1px) and
  (x: y) {
  .d {
    &:hover {
      a: b;
    }
  }
}
@supports (a: b) {
  .e { c: d }
}
@keyframes f {
  from, 50% {
    a: b;
  }
}
@font-face {
  a: b;
}
@layer g {
  @page {
    a: b;
  }
}
@property --x {
  syntax: "}";
}`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 2-5 "a, / b > c {" }',
    'entry 9-16 "@media (min-width: 1px) and / (x: y) {" }',
    '  entry 11-15 ".d {" }',
    '    entry 12-14 "&:hover {" }',
    'entry 17-19 "@supports (a: b) {" }',
    'entry 20-24 "@keyframes f {" }',
    '  entry 21-23 "from, 50% {" }',
    'entry 25-27 "@font-face {" }',
    'entry 28-32 "@layer g {" }',
    '  entry 29-31 "@page {" }',
    'entry 33-35 "@property --x {" }',
  ]);
});

void test("newer at-rules that the grammar can't read all of", async () => {
  const code = `@container card (width > 1px) {
  .a {
    b: c;
  }
}
@media (width >= 1px) {
  .a { b: c }
}
@layer base.reset {
  .a {
    b: c;
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-5 "@container card (width > 1px) {" }',
    '  entry 2-4 ".a {" }',
    'entry 6-8 "@media (width >= 1px) {" }',
    'entry 9-13 ".reset {" }',
    '  entry 10-12 ".a {" }',
  ]);
});

void test("values that the grammar can't read", async () => {
  const code = `.a {
  background: url(../a.png);
  filter: progid:X.Y(a='#80000000', b='#fff', c=0);
  *zoom: 1;
  src: url(../b.woff)
}`.split("\n");
  assert.deepEqual(await details(code), ['entry 1-6 ".a {" }']);
});

void test("a rule inside another that has the outer one last", async () => {
  const code = `.a {
  .b & {
    c: d;
  }
  .e & .f,
  & > g {
    h: i;
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-9 ".a {" }',
    '  entry 2-4 ".b & {" }',
    '  entry 5-8 ".e & .f, / & > g {" }',
  ]);
  // With more in the error, a `;` or a brace can have been lost.
  assert.equal(await outline("css", ".a {\n  .b & c: d {\n    e: f;\n  }\n}\n"), "");
});

void test("what the grammar can't read has braces or a statement in it", async () => {
  const after = (text: string): string => `${text}\n.z {\n  a: b;\n}\n`;
  // The layer and the class are two things to the grammar. The line is the same.
  const layer = after("@layer a.b {\n  .c {\n    d: e;\n  }\n}");
  assert.equal(await outline("css", layer), "entry 1-5\n  entry 2-4\nentry 6-8");
  for (const text of [".a {\n  b: url(../c;", ".a\n  b: c;\n}"]) {
    assert.equal(await outline("css", after(text)), null, text);
  }
});

void test("a string over several lines has lost a quote", async () => {
  const code = (content: string): string => `.a {\n  b: ${content};\n}\n.c {\n  d: "e";\n}\n`;
  const both = "entry 1-3\nentry 4-6";
  assert.equal(await outline("css", code('"f"')), both);
  assert.equal(await outline("css", code('"f')), null);
  assert.equal(await outline("css", code('"f\\\n g"')), "entry 1-4\nentry 5-7");
});

void test("the end of a conflict is no selector", async () => {
  const code = ".a {\n  b: c;\n}\n>>>>>>> theirs\n.d {\n  e: f;\n}\n";
  assert.equal(await outline("css", code), null);
});

testDamagedCode([
  {
    file: "harbour.css",
    language: "css",
    damages: [
      ...PUNCTUATION,
      ...parsesAsOther([["semicolon", /;/g, cut]]),
      ["quote", /"/g, cut],
      ["at sign", /@/g, cut],
      ["comment", /\/\*|\*\//g, cut],
      ...keywords("media|supports|keyframes|layer|from"),
    ],
  },
  {
    file: "harbour.errors.css",
    language: "css",
    hasErrors: true,
    damages: [
      ["brace", /[{}]/g, cut],
      ["parenthesis", /[()]/g, cut],
      ["colon", /:/g, cut],
      ["nesting selector", /&/g, cut],
      ["comma", /,/g, cut],
      ["dot", /\./g, cut],
      ["at sign", /@/g, cut],
    ],
  },
]);
