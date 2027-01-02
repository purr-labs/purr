import { test } from "node:test";
import assert from "node:assert/strict";

import { cut, missing, parsesAsOther, testDamagedCode } from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("scss", code), code);

void test("mixins, functions and what goes into them", async () => {
  const code = `@mixin a($b, $c: 1) {
  @content;
}
@function d($e) {
  @return $e;
}
.f {
  @include a(1) {
    g: h;
  }
  @include a(1);
  @include a(
    1,
    2
  );
  &-i {
    @extend %j;
    k: l;
  }
  @media (m: n) {
    o: p;
  }
}
%q {
  r: s;
}
@layer t.u {
  v: w;
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-3 "@mixin a($b, $c: 1) {" }',
    'function 4-6 "@function d($e) {" }',
    'entry 7-23 ".f {" }',
    '  callback 8-10 "@include a(1) {" }',
    '  entry 16-19 "&-i {" }',
    '  entry 20-22 "@media (m: n) {" }',
    'entry 24-26 "%q {" }',
    'entry 27-29 "@layer t.u {" }',
  ]);
});

void test("conditions and loops", async () => {
  const code = `@if $a == 1 {
  b: c;
} @else if $a == 2 {
  d: e;
} @else {
  f: g;
}
@each $h, $i in $j {
  .k-#{$h} {
    l: $i;
  }
}
@for $m from 1 through 3 {
  n: o;
}
@while $p > 0 {
  q: r;
}`.split("\n");
  assert.deepEqual(await details(code), [
    'if 1-3 "@if $a == 1 {" }',
    'else 3-5 "@else if $a == 2 {" } after 1',
    'else 5-7 "@else {" } after 3',
    'loop 8-12 "@each $h, $i in $j {" }',
    '  entry 9-11 ".k-#{$h} {" }',
    'loop 13-15 "@for $m from 1 through 3 {" }',
    'loop 16-18 "@while $p > 0 {" }',
  ]);
});

void test("an at-rule that isn't known is an entry", async () => {
  assert.equal(await outline("scss", "@mixi a {\n  b: c;\n}\n"), "entry 1-3");
  // But without its `@if`, an `@else` doesn't say when.
  assert.equal(await outline("scss", ".a {\n  @else {\n    b: c;\n  }\n}\n"), "entry 1-5");
});

void test("braces after an include that ended are not its own", async () => {
  // The grammar takes all of it for the head of an include.
  const code = `.a {
  @include b(
    var(--c),
    var(--d)
  );

  &.e {
    f: g;
  }
}
.h {
  i: j;
}
`;
  const blocks = (await outline("scss", code)) ?? "";
  assert.doesNotMatch(blocks, /callback/);
  assert.match(blocks, /entry 11-13/);
});

void test("values, maps and combinators that the grammar can't read", async () => {
  const code = `.a {
  > .b {
    + .c { d: e }
    ~ .f {
      --#{$g}h: #{$i};
    }
    j: calc(50% - ((#{$k}) / 2));
  }
}
$l: (
  "m": 1,
  "n": (o: 2),
);

// p
.q {
  r: s;
}`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-9 ".a {" }',
    '  entry 2-8 ".b {" }',
    '    entry 4-6 ".f {" }',
    'entry 16-18 ".q {" }',
  ]);
});

void test("a combinator before a tag, where the grammar misses a selector", async () => {
  const code = `.a {
  > span {
    b: c;

    + i {
      d: e;
    }
    ~ ul > li {
      f: g;
    }
  }

  // h

  > j:k {
    l: m;
  }
}
> q {
  r: s;
}`.split("\n");
  assert.deepEqual(await details(code), [
    'entry 1-18 ".a {" }',
    '  entry 2-11 "> span {" }',
    '    entry 5-7 "+ i {" }',
    '    entry 8-10 "~ ul > li {" }',
    '  entry 15-17 "> j:k {" }',
    'entry 19-21 "> q {" }',
  ]);
  // Without its combinator nothing says what is missing.
  assert.equal(await outline("scss", ".a {\n  > {\n    b: c;\n  }\n}\n"), null);
});

void test("parentheses that the grammar loses count of don't cost the file its blocks", async () => {
  const after = ".g {\n  h: i;\n}\n";
  const sum = ".a {\n  b: calc(#{$c} + 1px);\n  + .d {\n    e: f;\n  }\n}\n";
  assert.equal(await outline("scss", sum + after), "entry 7-9");
  const condition = ".a {\n  @if not b.c($d, e) {\n    e: f;\n  }\n}\n.j {\n}\n";
  assert.equal(await outline("scss", condition + after), "entry 1-5\n  if 2-4\nentry 8-10");
});

void test("braces that lost their pair count, in maps and `#{}` too", async () => {
  for (const value of ["(#{$b)", "$b})", "(\n  c: {,\n)"]) {
    assert.equal(await outline("scss", `$a: ${value};\n.d {\n  e: f;\n}\n`), null, value);
  }
  assert.equal(await outline("scss", ".a {\n  b: calc(#{$c + 1px);\n}\n"), null);
  // The grammar takes `&:d` for more of the include's argument.
  const quote = '.a {\n  @include b("c);\n\n  &:d {\n    e: f;\n  }\n}\n.g {\n  h: i;\n}\n';
  assert.equal(await outline("scss", quote), "entry 8-10");
});

testDamagedCode([
  {
    file: "harbour.scss",
    language: "scss",
    damages: [
      ["brace", /[{}]/g, cut],
      ["parenthesis", /[()]/g, cut],
      ["colon", /:/g, cut],
      ...parsesAsOther([["semicolon", /;/g, cut]]),
      ["dollar", /\$/g, cut],
      ...parsesAsOther([
        ["at sign", /@/g, cut],
        ...missing("mixin|include|function|if|else|each|for|while|in|from|media"),
      ]),
    ],
  },
  {
    file: "harbour.errors.scss",
    language: "scss",
    hasErrors: true,
    damages: [
      ["brace", /[{}]/g, cut],
      ["parenthesis", /[()]/g, cut],
      ["colon", /:/g, cut],
      ["interpolation", /#\{/g, cut],
      ["number sign", /#/g, cut],
      ["combinator", /^ *[>+~]/gm, cut],
      ["quote", /"/g, cut],
      ["comma", /,/g, cut],
      ["dot", /\./g, cut],
      ["at sign", /@/g, cut],
    ],
  },
]);
