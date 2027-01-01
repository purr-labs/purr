import { test } from "node:test";
import assert from "node:assert/strict";

import {
  cut,
  keywords,
  missing,
  misspelt,
  parsesAsOther,
  PUNCTUATION,
  testDamagedCode,
} from "../helpers/blockDamage.ts";
import { blocksOf, detailsOf } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("rust", code), code);

void test("functions and methods, after their attributes", async () => {
  const code = `#[test]
#[should_panic(
    expected = "a",
)]
pub(crate) async unsafe fn one<T>(
    a: T,
) -> Result<(), E>
where
    T: F,
{
    fn inner() {
        go();
    }
}
/// Why.
extern "C" fn two() {
    go();
}
fn three() { go(); }
impl A {
    #[inline]
    const fn four(&self) -> u8 {
        1
    }
}
trait B {
    fn five();
    fn six() {
        go();
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 5-14 "pub(crate) async unsafe fn one<T>( / a: T, / ) -> Result<(), E> / where / T: F, / {" }',
    '  function 11-13 "fn inner() {" }',
    'function 16-18 "extern "C" fn two() {" }',
    'class 20-25 "impl A {" }',
    '  method 22-24 "const fn four(&self) -> u8 {" }',
    'class 26-31 "trait B {" }',
    '  method 28-30 "fn six() {" }',
  ]);
});

void test("closures", async () => {
  const code = `fn f() {
    let a = |b: u8| -> u8 {
        b
    };
    let mut c: D = move || async move {
        go();
    };
    c = || {
        go();
    };
    a.map(|b| {
        go();
    }).filter(|c| unsafe {
        go()
    });
    a.map(|b| go(
        b,
    ));
    let a = |b| { b };
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-20 "fn f() {" }',
    '  function 2-4 "let a = |b: u8| -> u8 {" }',
    '  function 5-7 "let mut c: D = move || async move {" }',
    '  function 8-10 "c = || {" }',
    '  callback 11-13 "|b| {" }',
    '  callback 13-15 "|c| unsafe {" }',
  ]);
});

void test("branches", async () => {
  const code = `fn f() {
    if let Some(a) = b
        && c
    {
        go();
    } else if c {
        go();
    } else {
        go();
    }
    let a = if b { 1 } else { 2 };
    let Some(a) = b else {
        return;
    };
    let a = if b {
        1
    } else {
        2
    };
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-20 "fn f() {" }',
    '  if 2-6 "if let Some(a) = b / && c / {" }',
    '  else 6-8 "else if c {" } after 2',
    '  else 8-10 "else {" } after 6',
    '  if 12-14 "let Some(a) = b else {" }',
    '  if 15-17 "if b {" }',
    '  else 17-19 "else {" } after 15',
  ]);
});

void test("loops and labels", async () => {
  const code = `fn f() {
    'a: loop {
        break 'a;
    }
    for (a, b) in c {
        go();
    }
    'b:
    while let Some(a) = b {
        go();
    }
    let c = 'c: {
        break 'c 1;
    };
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-15 "fn f() {" }',
    '  loop 2-4 "\'a: loop {" }',
    '  loop 5-7 "for (a, b) in c {" }',
    '  loop 8-11 "\'b: / while let Some(a) = b {" }',
    '  block 12-14 "\'c: {" }',
  ]);
});

void test("match and its arms", async () => {
  const code = `fn f() {
    match a {
        #[cfg(a)]
        A::B => go(),
        A::C { d } if d => {
            go();
        }
        A::D
        | A::E => go(
            1,
        ),
        b @ 1..=2 => match b {
            _ => {}
        },
        _ => unsafe {
            go();
        },
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-19 "fn f() {" }',
    '  switch 2-18 "match a {" }',
    '    case 5-7 "A::C { d } if d => {" }',
    '    case 8-11 "A::D / | A::E =>"',
    '    case 12-14 "b @ 1..=2 =>"',
    '      switch 12-14 "match b {" }',
    '    case 15-17 "_ =>"',
    '      block 15-17 "unsafe {" }',
  ]);
});

void test("blocks that are a value", async () => {
  const code = `fn f() {
    {
        go();
    }
    unsafe {
        go();
    }
    let a = async move {
        go();
    };
    const {
        go();
    }
    let a = gen {
        yield 1;
    };
    let a = try {
        go()?;
    };
    let b = {
        1
    };
    let c = A {
        a: 1,
        ..b
    };
    let d = [
        1,
    ];
    go(&[
        1,
    ]);
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-33 "fn f() {" }',
    '  scope 2-4 "{" }',
    '  block 5-7 "unsafe {" }',
    '  block 8-10 "async move {" }',
    '  block 11-13 "const {" }',
    '  block 14-16 "gen {" }',
    '  block 17-19 "try {" }',
    '  scope 20-22 "{" }',
    '  object 23-26 "A {" }',
    '  array 27-29 "[" ]',
    '  array 30-32 "[" ]',
  ]);
});

void test("types, modules and what is foreign", async () => {
  const code = `#[derive(Debug)]
pub struct A<T>
where
    T: B,
{
    a: T,
}
struct C(u8);
enum D {
    E {
        a: u8,
    },
    F(u8),
}
union G {
    a: u8,
}
unsafe impl<T> H for A<T> {
    type I = u8;
}
pub trait J: K {
    type I;
}
#[cfg(test)]
mod l {
    use m::{
        n,
    };
    fn o() {
        go();
    }
}
mod o;
extern "C" {
    fn p();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 2-7 "pub struct A<T> / where / T: B, / {" }',
    'class 9-14 "enum D {" }',
    '  class 10-12 "E {" }',
    'class 15-17 "union G {" }',
    'class 18-20 "unsafe impl<T> H for A<T> {" }',
    'class 21-23 "pub trait J: K {" }',
    'namespace 25-32 "mod l {" }',
    '  function 29-31 "fn o() {" }',
    'namespace 34-36 "extern "C" {" }',
  ]);
});

void test("macros, and what is given to them", async () => {
  const code = `macro_rules! a {
    ($b:expr) => {
        go($b);
    };
    ($b:expr, $c:expr) => (
        go($b, $c)
    );
}
fn f() {
    tokio::select! {
        a = b => {
            go();
        }
    }
    test!(name, |a, b| {
        go();
    });
    test!(move || {
        go();
    });
    a!(b, {
        go();
    });
    println!(
        "{}",
        a
    );
    let a = vec![
        1,
    ];
}`.split("\n");
  assert.deepEqual(await details(code), [
    'block 1-8 "macro_rules! a {" }',
    '  case 2-4 "($b:expr) => {" }',
    '  case 5-7 "($b:expr, $c:expr) =>"',
    'function 9-31 "fn f() {" }',
    '  block 10-14 "tokio::select! {" }',
    '  callback 15-17 "test!(name, |a, b| {" }',
    '  callback 18-20 "test!(move || {" }',
  ]);
});

void test("braces in strings, characters and comments", async () => {
  const code = `fn f<'a>(b: &'a str) {
    go("} {", '}', b'{', r#"
"} {
"#, /* { /* } */ */ "\\
}");
    if a {
        go(r"\\");
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    "function 1-9 \"fn f<'a>(b: &'a str) {\" }",
    '  if 6-8 "if a {" }',
  ]);
});

void test("an arm after an error", async () => {
  const code = `fn f() {
    match a {
        A::B { .. }
        B::C => {
            go();
        }
        _ => {
            go();
        }
    }
}`.split("\n");
  assert.deepEqual(await details(code), ['case 7-9 "_ => {" }']);
});

testDamagedCode([
  {
    file: "harbour.rs",
    language: "rust",
    damages: [
      ...PUNCTUATION,
      ["semicolon", /;/g, cut],
      ["comma", /,/g, cut],
      ["bar", /\|/g, cut],
      ["angle bracket", /[<>]/g, cut],
      ["arrow", /[=-]>/g, cut],
      ["lifetime quote", /'(?=\w+\b(?!'))/g, cut],
      ["attribute", /^ *#\[.*$/gm, cut],
      ...misspelt("else"),
      // Two statements: `{ … } if b { … }`.
      ...parsesAsOther(missing("else")),
      ...keywords(
        "if|for|while|loop|match|fn|impl|mod|struct|enum|let|async|move|unsafe|pub|return|in|where|const|extern|use|macro_rules|select",
      ),
    ],
  },
]);
