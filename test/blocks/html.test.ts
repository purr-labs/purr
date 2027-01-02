import { test } from "node:test";
import assert from "node:assert/strict";

import { cut, misspelt, testDamagedCode } from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("html", code), code);

void test("what is only text has no elements in it", async () => {
  const around = (name: string): string =>
    `<main>\n<${name}>\n<section>\ntext\n</section>\n</${name}>\n<section>\n</section>\n</main>`;
  for (const name of ["textarea", "TextArea", "title", "iframe", "noembed", "noframes", "xmp"])
    assert.equal(await outline("html", around(name)), "entry 1-9\n  entry 2-6\n  entry 7-8", name);
  // Without scripts, a page has what is in this.
  for (const name of ["noscript", "article"])
    assert.equal(
      await outline("html", around(name)),
      "entry 1-9\n  entry 2-6\n    entry 3-5\n  entry 7-8",
      name,
    );
  // All after this is text, its own end tag too.
  assert.equal(await outline("html", around("plaintext")), null);
});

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

void test("an element without its end tag is no block", async () => {
  // The grammar has the first item, and its paragraph, go on to the end of the list.
  const code = `<ul class="a">
  <li class="b"><p class="c">d
    e
  <li class="f"><p>g
    h
</ul>
<table class="i">
  <tr class="j">
    <td class="k"><p>l
      m
    <td class="n">o
      <p>p
    </td>
  <tbody class="q">
    <tr><th>r
      s
  </tbody>
</table>
<dl class="t">
  <dt>u
    v
  <dd class="w"><p>x
    y
  <dt class="z"><p>a
    b
  </dt>
</dl>
<p class="c">d
<ul>
  <li>e
    f
</ul>
<div class="g">
  <p class="h">
    i
</div>`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-6 "<ul class="a">" </ul>',
    'entry 7-18 "<table class="i">" </table>',
    '  entry 11-13 "<td class="n">" </td>',
    '  entry 14-17 "<tbody class="q">" </tbody>',
    'entry 19-27 "<dl class="t">" </dl>',
    '  entry 24-26 "<dt class="z">" </dt>',
    'scope 29-32 "<ul>" </ul>',
    'entry 33-36 "<div class="g">" </div>',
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

void test("end tags that can be left out leave the blocks around them", async () => {
  const code = `<html>
<head>
  <title>a</title>
<body class="b">
<table class="c">
  <caption>d
  <colgroup>
    <col>
  <thead class="e">
    <tr><th>f
  <tbody class="g">
    <tr><td><p>h
    <tr class="i">
      <td>j
    </tr>
  </tbody>
  <tbody>
    <tr><td>k
  <tfoot>
    <tr><td>l
</table>
<select class="m">
  <optgroup label="n">
    <option>o
    <option class="p">
      q
    </option>
  <optgroup label="r">
    <option>s
    <option>t
</select>
<ruby class="u">
  v<rp>(<rt>w<rp>)
</ruby>
</body>
</html>`.split("\n");
  assert.deepEqual(await details(code), [
    'scope 1-36 "<html>" </html>',
    '  scope 4-35 "<body class="b">" </body>',
    '    entry 5-21 "<table class="c">" </table>',
    '      entry 11-16 "<tbody class="g">" </tbody>',
    '        entry 13-15 "<tr class="i">" </tr>',
    '    entry 22-31 "<select class="m">" </select>',
    '      entry 25-27 "<option class="p">" </option>',
    '    entry 32-34 "<ruby class="u">" </ruby>',
  ]);
});

void test("an end tag for an element that another has ended leaves the file without blocks", async () => {
  // The grammar has the first of each go on, around the second, and gives it the end tag left over.
  for (const code of [
    '<ul>\n<li class="a"><p>b\n<li>c\n</li>\n</li>\n</ul>',
    '<ul>\n<li><p class="a">b\n<li>c\n</p>\n</ul>',
    "<dl>\n<dt>a\n<dd><p>b\n<dt>c\n</dt>\n</dd>\n</dl>",
    "<DL>\n<DD><P>b\n<DT>c\n</DT>\n</P>\n</DL>",
    "<table>\n<tr><td><p>a\n<td>b\n</td>\n</td>\n</table>",
    "<table>\n<tr><td><p>a\n<tr><th>b\n</tr>\n</tr>\n</table>",
    "<table>\n<tr><td>a\n<tbody><tr><td>b\n</tbody>\n</td>\n</table>",
    "<table>\n<tbody><tr><td>a\n</tr>\n<tbody><tr><td>b\n</tbody>\n</tbody>\n</table>",
    "<table>\n<thead><tr><td>a\n</td>\n<tbody><tr><td>b\n</tbody>\n</thead>\n</table>",
    "<table>\n<thead><tr><td>a\n<tbody><tr><td>b\n</tbody>\n</tr>\n</table>",
    "<table>\n<tbody><tr><td>a\n<tfoot><tr><td>b\n</tfoot>\n</tbody>\n</table>",
    "<table>\n<tbody><tr><td><p>a\n<tbody><tr><td>b\n</tbody>\n</tbody>\n</table>",
    // Each paragraph takes the next row into it, for as many rows as there are.
    "<table>\n<tbody><tr><td><p>a\n<tr><td><p>b\n<tr><td><p>c\n<tbody><tr><td>d\n</tbody>\n</tbody>\n</table>",
    "<table>\n<caption>a\n<colgroup><col>\n</colgroup>\n</caption>\n</table>",
    "<table>\n<caption><p>a\n<tbody>\n</tbody>\n</caption>\n</table>",
    "<table>\n<caption>a\n<th>b\n</th>\n</caption>\n</table>",
    "<select>\n<option><p>a\n<option>b\n</option>\n</p>\n</select>",
    "<dl>\n<dt><p>a\n<dd>b\n</dd>\n</dt>\n</dl>",
    "<table>\n<caption>a\n<tr><td>b\n</tr>\n</caption>\n</table>",
    "<select>\n<option>a\n<option>b\n</option>\n</option>\n</select>",
    "<select>\n<optgroup><option>a\n<optgroup>\n</optgroup>\n</optgroup>\n</select>",
    "<table>\n<caption>a\n<caption>b\n</caption>\n</caption>\n</table>",
    "<table>\n<caption><p>a\n<caption>b\n</caption>\n</p>\n</table>",
    "<table>\n<tr><td>a\n<caption>b\n</caption>\n</td>\n</table>",
    "<table>\n<tr><td>a\n<caption>b\n</caption>\n</tr>\n</table>",
    "<table>\n<tbody><tr><td>a\n<caption>b\n</caption>\n</tbody>\n</table>",
    "<table>\n<tr><td>a\n<colgroup><col>\n</colgroup>\n</td>\n</table>",
    "<table>\n<tr><td>a\n<colgroup><col>\n</colgroup>\n</tr>\n</table>",
    "<table>\n<tbody><tr><td>a\n<colgroup><col>\n</colgroup>\n</tbody>\n</table>",
    // A list or a table in a paragraph leaves it open, but not what is around it.
    "<ul>\n<li><p>a\n<ul>\n</ul>\n<li>b\n</li>\n</li>\n</ul>",
    "<ul>\n<li><p>a\n<ul>\n</ul>\n<li>b\n</li>\n</p>\n</ul>",
    "<dl>\n<dd><p>a\n<table>\n</table>\n<dt>b\n</dt>\n</dd>\n</dl>",
    "<table>\n<tr><td><p>a\n<table>\n</table>\n<td>b\n</td>\n</td>\n</table>",
    "<table>\n<tr><td><p>a\n<ul>\n</ul>\n<tr><td>b\n</tr>\n</tr>\n</table>",
    "<html>\n<head>\n<body>\n</body>\n</head>\n</html>",
  ]) {
    const lines = code.split("\n");
    assert.equal(await outline("html", code), null, code);
    // Without that tag, which is the last but one or two, there are blocks.
    const at = lines.findLastIndex(
      (line, index) => index < lines.length - 1 && /^<\/\w+>$/.test(line),
    );
    assert.notEqual(await outline("html", lines.toSpliced(at, 1).join("\n")), null, code);
  }
  // A table that isn't in a cell ends the one around it, whose own end tag always comes too late.
  const inTable = (tags: string): string => `<table>\n${tags}\n<table>\n</table>\n</table>`;
  for (const tags of [
    "",
    "<tr>",
    "<tbody>",
    "<tbody><tr>",
    "<tr><td><tr>",
    "<tr><td><p><tr>",
    "<tr><p>",
  ]) {
    assert.equal(await outline("html", inTable(tags)), null, tags);
  }
  for (const tags of ["<tr><td>", "<tbody><tr><th><p>", "<caption>"]) {
    assert.equal(await outline("html", inTable(tags)), "scope 1-5\n  scope 3-4", tags);
  }
});

void test("a paragraph keeps its end tag after a list or a table in it", async () => {
  // HTML ends the paragraph before the list, but this is how it is written and read.
  for (const name of ["ul", "table", "menu", "center", "dialog", "search"]) {
    const code = `<div>\n<p class="a">b\n<${name} class="c">\nd\n</${name}>\n</p>\n</div>`.split(
      "\n",
    );
    assert.deepEqual(
      await details(code),
      [
        'scope 1-7 "<div>" </div>',
        '  entry 2-6 "<p class="a">" </p>',
        `    entry 3-5 "<${name} class="c">" </${name}>`,
      ],
      name,
    );
  }
  const items = "<ul>\n<li><p>a\n<ul>\n<li>b\n</ul>\n</p>\n<li>c\n</li>\n</ul>";
  assert.equal(await outline("html", items), "scope 1-9\n  scope 2-6\n    scope 3-5\n  scope 7-8");
});

void test("only elements without attributes say nothing, and the two around them all", async () => {
  const kindOf = async (tag: string, name: string): Promise<string | null> =>
    outline("html", `<${tag}>\na\n</${name}>\n`);
  for (const tag of [
    "div",
    "DIV",
    "span",
    "p",
    "ul",
    "li",
    "table",
    "tr",
    "td",
    "html",
    "body",
    "b",
    "EM",
    "code",
  ]) {
    assert.equal(await kindOf(tag, tag), "scope 1-3", tag);
  }
  assert.equal(await kindOf('body class="b"', "body"), "scope 1-3");
  for (const [tag, name] of [
    ['div id="b"', "div"],
    ["div hidden", "div"],
    ["section", "section"],
    ["dialog", "dialog"],
    ["pre", "pre"],
    ['code class="b"', "code"],
    ["button", "button"],
  ] as const) {
    assert.equal(await kindOf(tag, name), "entry 1-3", tag);
  }
});

testDamagedCode([
  {
    file: "harbour.html",
    language: "html",
    lines: Array.from({ length: 31 }, (_, i) => 63 + i),
    // The element before each has no end tag, so the one left over is for that.
    otherCode: [
      '73: start tag "<tbody class=\\"late\\">"',
      '83: start tag "<li class=\\"last\\">"',
      '89: start tag "<option class=\\"away\\">"',
    ],
    damages: [
      ["angle bracket", /[<>]/g, cut],
      ["slash", /\//g, cut],
      ["quote", /"/g, cut],
      ["start tag", /<\w[^>\n]*>/g, cut],
      ["end tag", /<\/\w+>/g, cut],
      ["end tag twice", /<\/\w+>/g, (tag) => tag + tag],
      [
        "end tags that can be left out",
        /(?:<\/(?:li|p|t[dhr]|tbody|option)>\s*)*<\/(?:li|p|t[dhr]|tbody|option)>/g,
        (tags) => tags.replaceAll(/<[^>]*>/g, ""),
      ],
      ...misspelt(
        "html|head|body|main|section|ul|li|a|div|p|table|tbody|tr|td|select|option|footer|pre|style|script",
      ),
    ],
  },
]);
