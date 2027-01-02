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
  detailsOf(await blocksOf("blood", code), code);

void test("functions, methods and tests", async () => {
  const code = `@budget(max_heap_allocs: 0)
pub fn Boat.board<T>(b: Boat) -> u32
  fails { Full }
{
  1
}
fn a(x: u32) -> u32 =
  x + 1
trait B {
  fn c(x: Self) -> u32
  fn d(x: Self) -> u32 {
    1
  }
}
impl B for C {
  fn c(x: Self) -> u32 =
    1
}
test "a { b" {
  go()
}
prop "c" (n: u32) where n > 1 {
  go()
}
fn e() {}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 2-6 "pub fn Boat.board<T>(b: Boat) -> u32 / fails { Full } / {" }',
    'function 7-8 "fn a(x: u32) -> u32 ="',
    'class 9-14 "trait B {" }',
    '  method 11-13 "fn d(x: Self) -> u32 {" }',
    'class 15-18 "impl B for C {" }',
    '  method 16-17 "fn c(x: Self) -> u32 ="',
    'function 19-21 "test "a { b" {" }',
    'function 22-24 "prop "c" (n: u32) where n > 1 {" }',
  ]);
});

void test("types, services and values", async () => {
  const code = `struct A {
  a: u32
}
enum B {
  One,
  Two {
    a: u32,
  },
}
service Db {
  fn q() -> u32;
}
layer DbLive: Db {
  fn q() -> u32 {
    1
  }
}
bundle C = {
  Db,
}
layer D = {
  DbLive,
}
const E: Vec<u32> = [
  1,
]
const F: A = A {
  a: 1,
}
const G: (u32, u32) = (
  1,
  2,
)`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-3 "struct A {" }',
    'class 4-9 "enum B {" }',
    '  object 6-8 "Two {" }',
    'class 10-12 "service Db {" }',
    'class 13-17 "layer DbLive: Db {" }',
    '  method 14-16 "fn q() -> u32 {" }',
    'object 18-20 "bundle C = {" }',
    'object 21-23 "layer D = {" }',
    'array 24-26 "[" ]',
    'object 27-29 "A {" }',
    'array 30-33 "(" )',
  ]);
});

void test("branches and loops", async () => {
  const code = `fn f() {
  if a {
    1
  } else if b {
    2
  } else {
    3
  }
  let c = if a {
    1
  } else { 2 }
  let .Some(x) = g() else {
    return 1
  }
  for i in 0..3 {
    go(i)
  } else {
    stop()
  }
  while a {
    go()
  }
  loop (i = 0) {
    break
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-26 "fn f() {" }',
    '  if 2-4 "if a {" }',
    '  else 4-6 "else if b {" } after 2',
    '  else 6-8 "else {" } after 4',
    '  if 9-11 "if a {" }',
    '  if 12-14 "else {" }',
    '  loop 15-17 "for i in 0..3 {" }',
    '  block 17-19 "else {" }',
    '  loop 20-22 "while a {" }',
    '  loop 23-25 "loop (i = 0) {" }',
  ]);
});

void test("match, try and catch, and their arms", async () => {
  const code = `fn f() {
  match a {
    1 | 2 => 3,
    4 =>
      5,
    .Foo(x) if x > 1 => {
      6
    }
  }
  try {
    go()
  } catch {
    _ => 1
  }
  let b = open() catch {
    Full => 1,
    Other { .. } => {
      2
    }
  }
  let c = try {
    go()?
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-24 "fn f() {" }',
    '  switch 2-9 "match a {" }',
    '    case 4-5 "4 =>"',
    '    case 6-8 ".Foo(x) if x > 1 => {" }',
    '  try 10-12 "try {" }',
    '  catch 12-14 "catch {" }',
    '  catch 15-20 "catch {" }',
    '    case 17-19 "Other { .. } => {" }',
    '  try 21-23 "try {" }',
  ]);
});

void test("closures", async () => {
  const code = `fn f() {
  let a = |x| {
    x
  }
  let b = { y =>
    y
  }
  each(n) { z =>
    z
  }
  b.seats.map(
    1,
  ) {
    go()
  }
  run({
    go()
  })
  run(1, |x| {
    x
  })
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-22 "fn f() {" }',
    '  function 2-4 "let a = |x| {" }',
    '  function 5-7 "let b = {" }',
    '  callback 8-10 "each(n) {" }',
    '  callback 11-15 "map( / 1, / ) {" }',
    '  callback 16-18 "{" }',
    '  callback 19-21 "|x| {" }',
  ]);
});

void test("braces after a word, and of their own", async () => {
  const code = `fn f() {
  {
    go()
  }
  let a = {
    1
  }
  defer {
    stop()
  }
  scope(max_concurrency = 3) {
    fork {
      go()
    }
  }
  let b = race {
    go(),
  }
  all {
    go(),
  }
  provide { Db } {
    go()
  }
  with_timeout(3) {
    go()
  }
  let c = quote {
    go()
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-31 "fn f() {" }',
    '  scope 2-4 "{" }',
    '  scope 5-7 "{" }',
    '  block 8-10 "defer {" }',
    '  block 11-15 "scope(max_concurrency = 3) {" }',
    '    block 12-14 "fork {" }',
    '  block 16-18 "race {" }',
    '  block 19-21 "all {" }',
    '  block 22-24 "provide { Db } {" }',
    '  block 25-27 "with_timeout(3) {" }',
    '  block 28-30 "quote {" }',
  ]);
});

void test("braces in strings and comments open nothing", async () => {
  const code = `fn f() {
  // {
  let a = "{ \${b} {"
  let c = """
  {
  """
  a
}`;
  assert.equal(await outline("blood", code), "function 1-8");
});

testDamagedCode([
  {
    file: "Harbour.blood",
    language: "blood",
    lines: [92],
    damages: [
      ...PUNCTUATION,
      ["arrow", /=>|->/g, cut],
      // Without its word a pair of braces is still one.
      ...parsesAsOther(
        keywords("if|else|for|while|loop|match|try|catch|fn|struct|enum|trait|impl|let|defer"),
      ),
    ],
  },
]);
