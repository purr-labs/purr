import { test } from "node:test";
import assert from "node:assert/strict";

import {
  cut,
  keywords,
  parsesAsOther,
  PUNCTUATION,
  testDamagedCode,
} from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("php", code), code);

void test("functions, methods and property hooks", async () => {
  const code = `<?php
#[A]
function f(
    int $a,
): void
{
    go();
}
function &g() { go(); }
abstract class B {
    /** Why. */
    #[C]
    #[D(
        1,
    )]
    public static function h(): int {
        return 1;
    }
    abstract function i(
        int $a,
    );
    public string $j {
        get {
            return 1;
        }
        set(string $k) => go(
            $k,
        );
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 3-8 "function f( / int $a, / ): void / {" }',
    'class 10-30 "abstract class B {" }',
    '  method 16-18 "public static function h(): int {" }',
    '  method 22-29 "public string $j {" }',
    '    method 23-25 "get {" }',
    '    method 26-28 "set(string $k) =>"',
  ]);
});

void test("closures", async () => {
  const code = `<?php
$a = function (int $b) use ($c): int {
    go();
};
$this->a = static fn (int $b) => go(
    $b,
);
go(function () {
    go();
}, fn ($a) => [
    1,
]);
$a = fn ($b) => $b;`.split("\n");
  assert.deepEqual(await details(code), [
    'function 2-4 "$a = function (int $b) use ($c): int {" }',
    'function 5-7 "$this->a = static fn (int $b) =>"',
    'callback 8-10 "function () {" }',
    'callback 10-12 "fn ($a) =>"',
    '  array 10-12 "[" ]',
  ]);
});

void test("branches", async () => {
  const code = `<?php
if ($a
    && $b) {
    go();
} elseif ($b) {
    go();
} else if ($c) {
    go();
} else {
    go();
}
if ($a)
    go();
else {
    go();
}
if ($a) { go(); } else { go(); }`.split("\n");
  assert.deepEqual(await details(code), [
    'if 2-5 "if ($a / && $b) {" }',
    'else 5-7 "elseif ($b) {" } after 2',
    'else 7-9 "else if ($c) {" } after 5',
    'else 9-11 "else {" } after 7',
    'else 14-16 "else {" } after 12',
  ]);
});

void test("loops", async () => {
  const code = `<?php
foreach ($a as $b => $c) {
    go();
}
for ($a = 0; $a < 1; $a++) {
    go();
}
while ($a)
{
    go();
}
do {
    go();
} while ($a);
foreach ($a as $b)
    go();`.split("\n");
  assert.deepEqual(await details(code), [
    'loop 2-4 "foreach ($a as $b => $c) {" }',
    'loop 5-7 "for ($a = 0; $a < 1; $a++) {" }',
    'loop 8-11 "while ($a) / {" }',
    'loop 12-14 "do {" }',
  ]);
});

void test("switch and match", async () => {
  const code = `<?php
switch ($a) {
    case 1:
    case 2: // why
        go();
        break;
    case 3: {
        go();
    }
    case 4: {
        go();
    }
    break;
    case 5;
        go();
        // not in it
    default: {
        go();
    }
}
switch ($a) {
    default:
        go();
}
$b = match (true) {
    $a, $b => go(
        1,
    ),
    $c => 1,
    default => [
        1,
    ],
};`.split("\n");
  assert.deepEqual(await details(code), [
    'switch 2-20 "switch ($a) {" }',
    '  case 4-6 "case 2:"',
    '  case 7-9 "case 3: {" }',
    '  case 10-13 "case 4:"',
    '    scope 10-12 "{" }',
    '  case 14-15 "case 5;"',
    '  case 17-19 "default: {" }',
    'switch 21-24 "switch ($a) {" }',
    '  case 22-23 "default:"',
    'switch 25-33 "match (true) {" }',
    '  case 26-28 "$a, $b =>"',
    '  case 30-32 "default =>"',
    '    array 30-32 "[" ]',
  ]);
});

void test("try, catch and finally", async () => {
  const code = `<?php
try {
    go();
} catch (A | B $a) {
    go();
} catch (C) {
    go();
} finally {
    go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'try 2-4 "try {" }',
    'catch 4-6 "catch (A | B $a) {" }',
    'catch 6-8 "catch (C) {" }',
    'finally 8-10 "finally {" }',
  ]);
});

void test("types and namespaces", async () => {
  const code = `<?php
namespace A {
    final class B extends C implements D {
        use E, F {
            E::g as h;
        }
        const I = 1;
    }
    interface J {
        public function k();
    }
    trait L {
        private $m;
    }
    enum N: string {
        case O = 'o';
    }
    $p = new class($q) extends B {
        public $r;
    };
    $s = new #[T] class {
        public $r;
    };
}`.split("\n");
  assert.deepEqual(await details(code), [
    'namespace 2-24 "namespace A {" }',
    '  class 3-8 "final class B extends C implements D {" }',
    '  class 9-11 "interface J {" }',
    '  class 12-14 "trait L {" }',
    '  class 15-17 "enum N: string {" }',
    '  class 18-20 "class($q) extends B {" }',
    '  class 21-23 "class {" }',
  ]);
});

void test("arrays and braces alone", async () => {
  const code = `<?php
$a = [
    'b' => [
        1,
    ],
];
$a = array(
    1,
);
go([
    1,
]);
{
    go();
}
declare(ticks=1) {
    go();
}
[
    'a' => $b,
] = $c;`.split("\n");
  assert.deepEqual(await details(code), [
    'array 2-6 "[" ]',
    '  array 3-5 "[" ]',
    'array 7-9 "array(" )',
    'array 10-12 "[" ]',
    'scope 13-15 "{" }',
    'block 16-18 "declare(ticks=1) {" }',
  ]);
});

void test("words in place of braces", async () => {
  const code = `<?php
if ($a):
    go();
    go();
elseif ($b): // why
    // what
    go();
elseif ($c):
else:
    go();
    // that
endif;
if ($a):
    if ($b) {
        go();
    } else {
        go();
    }
endif;
if ($a):
    go();
else:
    go();
endif;
if ($a):
    go();
elseif ($b):
    go();
endif;
foreach ($a as $b):
    go();
endforeach;
for (;;):
    go();
endfor;
while ($a):
    // why
endwhile;
switch ($a):
    case 1:
        go();
        break;
    default:
        go();
endswitch;
declare(ticks=1):
    go();
enddeclare;`.split("\n");
  assert.deepEqual(await details(code), [
    'if 2-5 "if ($a):" elseif',
    'else 5-8 "elseif ($b):" elseif after 2',
    'else 9-12 "else:" endif after 5, 8',
    'if 13-19 "if ($a):" endif',
    '  if 14-16 "if ($b) {" }',
    '  else 16-18 "else {" } after 14',
    'if 20-22 "if ($a):" else',
    'else 22-24 "else:" endif after 20',
    'if 25-27 "if ($a):" elseif',
    'else 27-29 "elseif ($b):" endif after 25',
    'loop 30-32 "foreach ($a as $b):" endforeach',
    'loop 33-35 "for (;;):" endfor',
    'loop 36-38 "while ($a):" endwhile',
    'switch 39-45 "switch ($a):" endswitch',
    '  case 40-42 "case 1:"',
    '  case 43-44 "default:"',
    'block 46-48 "declare(ticks=1):" enddeclare',
  ]);
});

void test("braces in a loop or a declare with colons are blocks of their own", async () => {
  const code = `<?php
declare(ticks=1):
  x();
  {
    y();
  }
  if ($a) {
    x();
  }
  {
    z();
  }
enddeclare;
for (;;):
  {
    y();
  }
  {
    z();
  }
endfor;
for (;;) /* c */ {
  y();
}
declare(ticks=1) /* c */ {
  y();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'block 2-13 "declare(ticks=1):" enddeclare',
    '  scope 4-6 "{" }',
    '  if 7-9 "if ($a) {" }',
    '  scope 10-12 "{" }',
    'loop 14-21 "for (;;):" endfor',
    '  scope 15-17 "{" }',
    '  scope 18-20 "{" }',
    'loop 22-24 "for (;;) /* c */ {" }',
    'block 25-27 "declare(ticks=1) /* c */ {" }',
  ]);
});

void test("words in place of braces, around HTML", async () => {
  const code = `<!doctype html>
<p>} {</p>
<?php if ($a): ?>
  <p>{</p>
<?php elseif ($b) : // why ?>
  <p></p>
<?php else: ?>
  <?= $a ?>
<?php endif ?>
<?php foreach ($a as $b): ?>
  <p><?= $b ?></p>
<?php endforeach; if ($a) { ?>
  <p></p>
<?php } else { ?>
  <p></p>
<?php } ?>
<?php for (;;): ?>
  <p></p>
<?php endfor; while ($a): ?>
  <p></p>
<?php endwhile; ?>
<?php switch ($a):
  case 1: ?>
    <p></p>
    <?php break;
endswitch; ?>
<script>if (a) {
}</script>`.split("\n");
  assert.deepEqual(await details(code), [
    'if 3-5 "if ($a):" elseif',
    'else 5-7 "elseif ($b) :" else after 3',
    'else 7-9 "else:" endif after 5',
    'loop 10-12 "foreach ($a as $b):" endforeach',
    'if 12-14 "if ($a) {" }',
    'else 14-16 "else {" } after 12',
    'loop 17-19 "for (;;):" endfor',
    'loop 19-21 "while ($a):" endwhile',
    'switch 22-26 "switch ($a):" endswitch',
    '  case 23-25 "case 1:"',
  ]);
});

void test("a function around HTML", async () => {
  const code = `<?php
function f() { ?>
  <p></p>
<?php }`.split("\n");
  assert.deepEqual(await details(code), ['function 2-4 "function f() {" }']);
});

void test("braces in strings and comments", async () => {
  const code = `<?php
if ($a) {
    go("} {$b['c']} \${d} {", '}', <<<EOT
      } {$b} {
      EOT, <<<'EOT'
    endif; } {
    EOT); # }
    /* } */
}`.split("\n");
  assert.deepEqual(await details(code), ['if 2-9 "if ($a) {" }']);
});

void test("an else the grammar gives to the wrong if does not say what it follows", async () => {
  const chain = (opener: string): string[] =>
    `<?php
${opener}
    if ($b) {
        go();
    } else {
        go();
    }`.split("\n");
  for (const opener of [
    "if ($a)",
    "if ($a) foreach ($c as $d)",
    "if ($a) while ($c) for (;;)",
    "if ($a) foreach ($c as $d) while ($e)",
  ]) {
    const inner = ['if 3-5 "if ($b) {" }', 'else 5-7 "else {" } after ?'];
    assert.deepEqual(await details(chain(opener)), inner, opener);
  }
  const longer = `<?php
if ($z) {
    go();
} elseif ($a)
    for (;;)
        if ($b) {
            go();
        } elseif ($c) {
            go();
        } else {
            go();
        }`.split("\n");
  assert.deepEqual(await details(longer), [
    'if 2-4 "if ($z) {" }',
    'if 6-8 "if ($b) {" }',
    'else 8-10 "elseif ($c) {" } after 6',
    'else 10-12 "else {" } after ?',
  ]);
  // `else if` in two words is an `if` in an `else`.
  for (const opener of ["", "foreach ($d as $e)", "while ($d) for (;;)"]) {
    const nested = `<?php
if ($a) {
    go();
} else if ($b) ${opener}
    if ($c) {
        go();
    } else {
        go();
    }`.split("\n");
    assert.deepEqual(
      await details(nested),
      ['if 2-4 "if ($a) {" }', 'if 5-7 "if ($c) {" }', 'else 7-9 "else {" } after ?'],
      opener,
    );
  }
  const clear = chain("if ($a) go(); if ($a)").toSpliced(2, 1, "{");
  assert.deepEqual(await details(clear), ['if 2-5 "if ($a) / {" }', 'else 5-7 "else {" } after 2']);
});

testDamagedCode([
  {
    file: "harbour.php",
    language: "php",
    damages: [
      ...PUNCTUATION,
      ["semicolon", /;/g, cut],
      ["comma", /,/g, cut],
      ["colon", /(?<!:):(?!:)/g, cut],
      ["arrow", /[=-]>/g, cut],
      ["dollar", /\$/g, cut],
      ["angle bracket", /[<>]/g, cut],
      // `els:` and `defaul:` are labels, so what is above goes on. Without an `else` there are two
      // statements.
      ...parsesAsOther([...keywords("else|default")]),
      ...keywords(
        "if|elseif|for|foreach|while|do|switch|match|case|endif|endforeach|endwhile|function|fn|class|interface|enum|namespace|use|new|try|catch|finally|public|private|final|static|const|return|continue|print|array",
      ),
    ],
  },
  {
    file: "timetable.php",
    language: "php",
    damages: [
      ...PUNCTUATION,
      // What follows is HTML then.
      ...parsesAsOther([["opening tag", /<\?(php|=)/g, cut]]),
      ["closing tag", /\?>/g, cut],
      ["semicolon", /;/g, cut],
      ["colon", /:/g, cut],
      ["dollar", /\$/g, cut],
      ...parsesAsOther([...keywords("else|default")]),
      ...keywords(
        "if|elseif|for|foreach|while|switch|case|break|endif|endfor|endforeach|endwhile|endswitch|function",
      ),
    ],
  },
]);
