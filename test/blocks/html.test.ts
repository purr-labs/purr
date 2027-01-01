import { test } from "node:test";
import assert from "node:assert/strict";

import { cut, misspelt, parsesAsOther, testDamagedCode } from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("html", code), code);

void test("elements, and those that say nothing", async () => {
  const code = `<!DOCTYPE html>
<html lang="en">
<head>
  <title>a</title>
</head>
<body class="b">
  <div>
    <div id="c">
      <p>
        d
      </p>
      <ul>
        <li class="e">
          f
        </li>
      </ul>
    </div>
  </div>
  <nav>
    <br>
  </nav>
  <My-Part>
    g
  </My-Part>
</body>
</html>`.split("\n");
  assert.deepEqual(await details(code), [
    'scope 2-26 "<html lang="en">" </html>',
    '  entry 3-5 "<head>" </head>',
    '  scope 6-25 "<body class="b">" </body>',
    '    scope 7-18 "<div>" </div>',
    '      entry 8-17 "<div id="c">" </div>',
    '        scope 9-11 "<p>" </p>',
    '        scope 12-16 "<ul>" </ul>',
    '          entry 13-15 "<li class="e">" </li>',
    '    entry 19-21 "<nav>" </nav>',
    '    entry 22-24 "<My-Part>" </My-Part>',
  ]);
});

void test("tags over several lines", async () => {
  const code = `<a
  href="b"
  title="c > d">
  e
</a>
<img
  src="f"
>
<input
  disabled
/>
<i
  class="g"></i>`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-5 "<a / href="b" / title="c > d">" </a>',
    'entry 6-8 "<img" >',
    'entry 9-11 "<input" />',
    'entry 12-13 "<i / class="g">" </i>',
  ]);
});

void test("end tags that can be left out", async () => {
  const code = `<ul class="a">
  <li class="b">c
  <li class="d">
    e

    <!-- f -->
  <li>g
    h
</ul>
<table class="i">
  <tr class="j">
    <td>k
    <td>l
  <tr class="m">
    <td>n
</table>
<p class="o">
  p
<div class="q">
  <p class="r">
    s
</div>`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-9 "<ul class="a">" </ul>',
    '  entry 3-4 "<li class="d">"',
    '  scope 7-8 "<li>"',
    'entry 10-16 "<table class="i">" </table>',
    '  entry 11-13 "<tr class="j">"',
    '  entry 14-15 "<tr class="m">"',
    'entry 17-18 "<p class="o">"',
    'entry 19-22 "<div class="q">" </div>',
    '  entry 20-21 "<p class="r">"',
  ]);
});

void test("scripts, styles and preformatted text have nothing in them", async () => {
  const code = `<SCRIPT type="module">
  if (a < b) {
    c("</div>");
  }
</script>
<style>
  a {
    b: c;
  }
</style>
<pre>
  <b>d</b>
</pre>
<!--[if IE]>
  <div>
<![endif]-->`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-5 "<SCRIPT type="module">" </script>',
    'entry 6-10 "<style>" </style>',
    'entry 11-13 "<pre>" </pre>',
  ]);
});

void test("an end tag too few or too many leaves the file without blocks", async () => {
  const code = (inside: string): string => `<div id="a">\n${inside}\n</div>\n`;
  assert.equal(await outline("html", code("<b>c</b>")), "entry 1-3");
  for (const inside of ["<div>", "<b>", "<b>c", "<b><!-- c -->", "</b>", "<My-Part>"]) {
    assert.equal(await outline("html", code(inside)), null, inside);
  }
  // After the last element, the tag is in an error.
  const extra = `${code("<div>\nb</div>")}<p>\nc\n</p>\n`;
  assert.equal(await outline("html", extra), "entry 1-4\n  scope 2-3\nscope 5-7");
  assert.equal(await outline("html", `${extra}</div>\n`), null);
  // These never have an end tag, or can do without, and a second `</p>` is only an empty one.
  for (const inside of ["<br>", "<IMG>", "<br><!-- c -->", "<p>", "<li>c", "<p>c</p></p>"]) {
    assert.equal(await outline("html", code(inside)), "entry 1-3", inside);
  }
});

void test("only elements without attributes say nothing, and the two around them all", async () => {
  const kindOf = async (tag: string, name: string): Promise<string | null> =>
    outline("html", `<${tag}>\na\n</${name}>\n`);
  for (const tag of ["div", "DIV", "span", "p", "ul", "li", "table", "tr", "td", "html", "body"]) {
    assert.equal(await kindOf(tag, tag), "scope 1-3", tag);
  }
  assert.equal(await kindOf('body class="b"', "body"), "scope 1-3");
  for (const [tag, name] of [
    ['div id="b"', "div"],
    ["div hidden", "div"],
    ["section", "section"],
    ["dialog", "dialog"],
    ["pre", "pre"],
  ] as const) {
    assert.equal(await kindOf(tag, name), "entry 1-3", tag);
  }
});

testDamagedCode([
  {
    file: "harbour.html",
    language: "html",
    damages: [
      ["angle bracket", /[<>]/g, cut],
      ["slash", /\/(?!li|p|td|tr|body|html)/g, cut],
      ["quote", /"/g, cut],
      ["start tag", /<\w[^>\n]*>/g, cut],
      ["end tag", /<\/(?!li|p|td|tr|body|html)\w+>/g, cut],
      ...parsesAsOther([["end tag that can be left out", /<\/(?:li|p|td|tr|body|html)>/g, cut]]),
      ...misspelt("html|head|body|main|section|ul|li|a|div|p|table|tr|td|footer|pre|style|script"),
    ],
  },
]);
