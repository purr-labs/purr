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
  detailsOf(await blocksOf("bash", code), code);

void test("functions in every form", async () => {
  const code = `a() {
  go
}
function b {
  go
}
function c()
{
  go
} >&2
d () (
  go
)
e() { go; }`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-3 "a() {" }',
    'function 4-6 "function b {" }',
    'function 7-10 "function c() / {" }',
    'function 11-13 "d () (" )',
  ]);
});

void test("if and its branches, whose openers end with the condition", async () => {
  const code = `if a; b && c; then
  go
elif [[ -n $d &&
  -n $e ]]
then
  go
elif ! f; then go
# why
elif g; then
  go
else
  go
fi
if a
then
  go
fi 2>&1 | b
if a; then
  go
elif b; then
  go
fi
if a; then go; else stop; fi`.split("\n");
  assert.deepEqual(await details(code), [
    'if 1-3 "if a; b && c" elif',
    'else 3-7 "elif [[ -n $d && / -n $e ]]" elif after 1',
    'else 7-9 "elif ! f" elif after 3',
    'else 9-11 "elif g" else after 7',
    'else 11-13 "else" fi after 9',
    'if 14-17 "if a" fi',
    'if 18-20 "if a" elif',
    'else 20-22 "elif b" fi after 18',
  ]);
});

void test("a comment after a condition is no part of it", async () => {
  const code = `if a; b # why
# more
then
  go
elif [[ c ]] # why
then
  go
elif (d) # why

# more
then
  go
fi
while read -r a # why
do
  go
done
until { a; } # why
do
  go
done
for a in b c # why
do
  go
done
for a # why
do
  go
done
for a in $b "$c" # why
do
  go
done
for ((;;)) # why
do
  go
done`.split("\n");
  assert.deepEqual(await details(code), [
    'if 1-5 "if a; b" elif',
    'else 5-8 "elif [[ c ]]" elif after 1',
    'else 8-13 "elif (d)" fi after 5',
    'loop 14-17 "while read -r a" done',
    'loop 18-21 "until { a; }" done',
    'loop 22-25 "for a in b c" done',
    'loop 26-29 "for a" done',
    'loop 30-33 "for a in $b "$c"" done',
    'loop 34-37 "for ((;;))" done',
  ]);
});

void test("a comment after a condition's semicolon is no part of it, nor is the semicolon", async () => {
  const code = `if a; # why
then
  go
elif b -c; # why
# more
then
  go
fi
while read -r a; # why
do
  go
done
for a in b c; # why
do
  go
done`.split("\n");
  assert.deepEqual(await details(code), [
    'if 1-4 "if a" elif',
    'else 4-8 "elif b -c" fi after 1',
    'loop 9-12 "while read -r a" done',
    'loop 13-16 "for a in b c" done',
  ]);
});

void test("loops", async () => {
  const code = `for a in b \\
  c; do
  go
done
for a
do
  go
done < b
for ((i = 0; i < 1; i++)); do
  go
done
for ((;;)) {
  go
}
while read -r a; do
  go
done <<< "$b"
until a; do
  go
done < <(b)
a | while
  b
do
  go
done
select a in b c; do
  go
done
while a; do go; done`.split("\n");
  assert.deepEqual(await details(code), [
    'loop 1-4 "for a in b \\ / c" done',
    'loop 5-8 "for a" done',
    'loop 9-11 "for ((i = 0; i < 1; i++))" done',
    'loop 12-14 "for ((;;)) {" }',
    'loop 15-17 "while read -r a" done',
    'loop 18-20 "until a" done',
    'loop 21-25 "while / b" done',
    'loop 26-28 "select a in b c" done',
  ]);
});

void test("case, however an item ends", async () => {
  const code = `case $a in
  b | c)
    go
    ;;
  (d) go ;;
  e)
    go
    ;&
  f)
    go ;;&
  g)
    ;;
  *)
    go
esac
case $a in b) go;; esac`.split("\n");
  assert.deepEqual(await details(code), [
    'switch 1-15 "case $a in" esac',
    '  case 2-4 "b | c)"',
    '  case 6-8 "e)"',
    '  case 9-10 "f)"',
    '  case 13-14 "*)"',
  ]);
});

void test("code is no case item after one that lost its `)`", async () => {
  const code = (item: string): string =>
    `case $a in
  b)
    go
    ;;
  ${item}
    REPLY=( $(go -W "c" -- $d) )
    return 0
    ;;
  e)
    go
    ;;
esac`;
  const whole = "switch 1-12\n  case 2-4\n  case 5-8\n  case 9-11";
  assert.equal(await outline("bash", code("'-c')")), whole);
  assert.equal(await outline("bash", code("'-c'")), "case 9-11");
});

void test("groups, substitutions and arrays", async () => {
  const code = `{
  go
} > a
(
  go
)
[[ a ]] && {
  go
} || {
  stop
}
a=$(
  go
)
b=(
  c
)
declare -A d=(
  [e]=f
)
go | {
  stop
}
g=$(go)
{
  go
} || {
  stop
} && {
  go
}
{
  go
} && a`.split("\n");
  assert.deepEqual(await details(code), [
    'scope 1-3 "{" }',
    'scope 4-6 "(" )',
    'block 7-9 "{" }',
    'block 9-11 "{" }',
    'scope 12-14 "$(" )',
    'array 15-17 "(" )',
    'array 18-20 "(" )',
    'scope 21-23 "{" }',
    'scope 25-27 "{" }',
    'block 27-29 "{" }',
    'block 29-31 "{" }',
    'scope 32-34 "{" }',
  ]);
});

void test("heredocs in and around blocks", async () => {
  const code = `while a; do
  cat <<X
done
X
done <<Y
if
Y
if cat <<X
then
X
then
  go
fi
case $a in
  b)
    cat <<X
  esac
X
esac`.split("\n");
  assert.deepEqual(await details(code), [
    'loop 1-5 "while a" done',
    'if 8-13 "if cat <<X / then / X" fi',
    'switch 14-19 "case $a in" esac',
    '  case 15-18 "b)"',
  ]);
});

void test("words of a block that were read as commands", async () => {
  const around = (lines: string): string => `f() {\n  if a; then\n${lines}\n  fi\n}`;
  const whole = "function 1-7\n  if 2-6";
  // Both words of one block are there: only that one is lost.
  for (const pair of ["fo a in b; do\n  go; done", "time {\n  go; }", "coproc {\n  go; }"])
    assert.equal(await outline("bash", around(`go\n${pair}`)), whole, pair);
  // One is gone, so others can be those of another block.
  for (const stray of ["fi", "done", "then", "do", "else", "elif b", "esac", "time {", "======="])
    assert.equal(await outline("bash", `f() {\n  a\n  ${stray}\n}`), null, stray);
  assert.equal(await outline("bash", around("go\necho fi done\necho then }")), whole);
});

testDamagedCode([
  {
    file: "harbour.sh",
    language: "bash",
    damages: [
      ...PUNCTUATION,
      ["semicolon", /;/g, cut],
      ...keywords("if|then|elif|fi|for|while|until|do|done|case|in|esac|select|function"),
      // The branch before goes on.
      ...parsesAsOther(keywords("else")),
      ["doubled word", /\b(?:if|then|elif|else|fi|while|do|done|case|esac)\b/g, (w) => `${w} ${w}`],
    ],
  },
]);
