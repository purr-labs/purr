import { test } from "node:test";
import assert from "node:assert/strict";

import { cut, misspelt, testDamagedCode } from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("xml", code), code);

void test("elements below the root", async () => {
  const code = `<?xml version="1.0"?>
<!DOCTYPE a [
  <!ELEMENT a ANY>
]>
<a xmlns="b"
   xmlns:c="d">
  <!-- <e> -->
  <e>
    <f>g</f>
    <c:h
      i="j"
    />
    <k
      l="m">
    </k>
  </e>
  <n><![CDATA[
    </n>
  ]]></n>
  <?o
    p?>
</a>`.split("\n");
  assert.deepEqual(await details(code), [
    'scope 5-22 "<a xmlns="b" / xmlns:c="d">" </a>',
    '  entry 8-16 "<e>" </e>',
    '    entry 10-12 "<c:h" />',
    '    entry 13-15 "<k / l="m">" </k>',
    '  entry 17-19 "<n>" </n>',
  ]);
});

void test("tags that don't match leave the file without blocks", async () => {
  const code = (inside: string): string => `<a>\n  <b>\n    ${inside}\n  </b>\n</a>\n`;
  assert.equal(await outline("xml", code("<c>d</c>")), "scope 1-5\n  entry 2-4");
  for (const inside of ["<c>d</e>", "<c>", "</c>", "<c>d</C>"]) {
    assert.equal(await outline("xml", code(inside)), null, inside);
  }
});

testDamagedCode([
  {
    file: "harbour.xml",
    language: "xml",
    damages: [
      ["angle bracket", /[<>]/g, cut],
      ["slash", /\//g, cut],
      ["quote", /"/g, cut],
      ["start tag", /<\w[^>\n]*>/g, cut],
      ["end tag", /<\/[\w:]+>/g, cut],
      ...misspelt("berths|berth|boat|crew|sailor|bell|sound|script|tides|tide"),
    ],
  },
]);
