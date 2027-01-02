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
  detailsOf(await blocksOf("java", code), code);

void test("methods and constructors, after their annotations", async () => {
  const code = `class A {
  @Deprecated
  @B("c")
  public A(int a) {
    this.a = a;
  }
  @Override public <T> T f(
      T a)
      throws E {
    return a;
  }
  void one() { go(); }
  abstract void none(
      int a);
  void empty() {
  }
}
record R(int a) {
  R {
    check(a);
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-17 "class A {" }',
    '  method 4-6 "public A(int a) {" }',
    '  method 7-11 "public <T> T f( / T a) / throws E {" }',
    'class 18-22 "record R(int a) {" }',
    '  method 19-21 "R {" }',
  ]);
});

void test("a comment between an annotation and its declaration", async () => {
  const code = `class A {
  @B
  // why
  @C("d")
  /* not */
  void f() {
    go();
  }
  @B /* in */ void g() {
    go();
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-12 "class A {" }',
    '  method 6-8 "void f() {" }',
    '  method 9-11 "void g() {" }',
  ]);
});

void test("lambdas, with a name or without", async () => {
  const code = `class A {
  final F f = (x, y) -> {
    go();
  }, g = x -> {
    go();
  };
  void m() {
    F h = x ->
        x.y()
            .z();
    this.k = () -> {
      go();
    };
    list.stream()
        .map(x -> {
          return x;
        })
        .map(x ->
            go(x,
                y))
        .forEach(x -> go(x));
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-23 "class A {" }',
    '  function 2-4 "final F f = (x, y) -> {" }',
    '  function 4-6 "g = x -> {" }',
    '  method 7-22 "void m() {" }',
    '    function 8-10 "F h = x ->"',
    '    function 11-13 "this.k = () -> {" }',
    '    callback 15-17 "x -> {" }',
    '    callback 18-20 "x ->"',
  ]);
});

void test("if and its branches", async () => {
  const code = `class A {
  void m() {
    if (a &&
        b) {
      go();
    } else if (c) {
      go();
    } else if (d) go(); else {
      go();
    }
    if (a)
      go();
    else
      stop();
    if (a) { go(); } else { stop(); }
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-17 "class A {" }',
    '  method 2-16 "void m() {" }',
    '    if 3-6 "if (a && / b) {" }',
    '    else 6-8 "else if (c) {" } after 3',
    '    else 8-10 "else {" } after 6, 8',
  ]);
});

void test("loops, a labelled one from its label", async () => {
  const code = `class A {
  void m() {
    for (int i = 0; i < 1; i++) {
      go();
    }
    outer:
    for (A a : b) {
      go();
    }
    inner: while (a) {
      go();
    }
    last: for (;;) {
      go();
    }
    again: do {
      go();
    } while (a);
    while (b) {
      go();
    }
    do {
      go();
    } while (a);
    for (A a : b) {
      go();
    }
    for (;;)
      go();
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-31 "class A {" }',
    '  method 2-30 "void m() {" }',
    '    loop 3-5 "for (int i = 0; i < 1; i++) {" }',
    '    loop 6-9 "outer: / for (A a : b) {" }',
    '    loop 10-12 "inner: while (a) {" }',
    '    loop 13-15 "last: for (;;) {" }',
    '    loop 16-18 "again: do {" }',
    '    loop 19-21 "while (b) {" }',
    '    loop 22-24 "do {" }',
    '    loop 25-27 "for (A a : b) {" }',
  ]);
});

void test("try, with and without resources", async () => {
  const code = `class A {
  void m() {
    try (A a = b();
        C c = d()) {
      go();
    } catch (E | F e) {
      go();
    } finally {
      go();
    }
    try {
      go();
    } finally {
      go();
    }
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-17 "class A {" }',
    '  method 2-16 "void m() {" }',
    '    try 3-6 "try (A a = b(); / C c = d()) {" }',
    '    catch 6-8 "catch (E | F e) {" }',
    '    finally 8-10 "finally {" }',
    '    try 11-13 "try {" }',
    '    finally 13-15 "finally {" }',
  ]);
});

void test("old cases and new ones", async () => {
  const code = `class A {
  void m() {
    switch (a) {
      case 1:
      case 2: // why
        go();
        break;
      case 3: /* a */ // b
      {
        go();
      }
      case 4:
        {
          go();
        }
        break;
      case 5: go();
      default:
    }
    int b = switch (a) {
      case 1, 2 -> {
        yield 3;
      }
      case Foo(var x) when x > 1 ->
        go(
            x);
      case 4 -> go();
      default ->
        throw new E(
            a);
    };
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-33 "class A {" }',
    '  method 2-32 "void m() {" }',
    '    switch 3-19 "switch (a) {" }',
    '      case 5-7 "case 2:"',
    '      case 8-11 "case 3: /* a */ // b / {" }',
    '      case 12-16 "case 4:"',
    '        scope 13-15 "{" }',
    '    switch 20-31 "switch (a) {" }',
    '      case 21-23 "case 1, 2 -> {" }',
    '      case 24-26 "case Foo(var x) when x > 1 ->"',
    '      case 28-30 "default ->"',
  ]);
});

void test("statements with a head, labelled blocks, initializers and braces alone", async () => {
  const code = `class A {
  static {
    go();
  }
  {
    go();
  }
  A() {
    super();
    {
      go();
    }
  }
  void m() {
    synchronized (this) {
      go();
    }
    lbl: {
      go();
    }
    {
      go();
    }
    {}
  }
}
enum B {
  C;
  {
    go();
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-26 "class A {" }',
    '  block 2-4 "static {" }',
    '  scope 5-7 "{" }',
    '  method 8-13 "A() {" }',
    '    scope 10-12 "{" }',
    '  method 14-25 "void m() {" }',
    '    block 15-17 "synchronized (this) {" }',
    '    block 18-20 "lbl: {" }',
    '    scope 21-23 "{" }',
    'class 27-32 "enum B {" }',
    '  scope 29-31 "{" }',
  ]);
});

void test("types, modules and arrays", async () => {
  const code = `@A({
  "a",
  "b"
})
public enum E implements F {
  ONE(1) {
    int f() {
      return 1;
    }
  },
  TWO;
}
@interface I {
  int a() default 1;
}
interface J {
  int A = 1;
}
class C {
  Object o = new D<>(1) {
    int b = 1;
  };
  int[] e = {
    1,
  };
  int[] f = new int[] { 1 };
}
module a.b {
  requires c;
}`.split("\n");
  assert.deepEqual(await details(code), [
    'array 1-4 "{" }',
    'class 5-12 "public enum E implements F {" }',
    '  class 6-10 "ONE(1) {" }',
    '    method 7-9 "int f() {" }',
    'class 13-15 "@interface I {" }',
    'class 16-18 "interface J {" }',
    'class 19-27 "class C {" }',
    '  class 20-22 "new D<>(1) {" }',
    '  array 23-25 "{" }',
    'namespace 28-30 "module a.b {" }',
  ]);
});

void test("braces in strings and comments", async () => {
  const code = `class A {
  String a = """
      if (a) {
        b
      }
      """;
  // {
  String b = "{";
  char c = '{';
  void m() {
    go();
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-13 "class A {" }',
    '  method 10-12 "void m() {" }',
  ]);
});

void test("only a record has a constructor without parentheses", async () => {
  const code = `class A {
  stati {
    go();
  }
  record B(int a) {
    B {
      go();
    }
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-10 "class A {" }',
    '  class 5-9 "record B(int a) {" }',
    '    method 6-8 "B {" }',
  ]);
});

void test("an else belongs to the nearest if, also where the one around that has no braces", async () => {
  const code = `class A {
  void f() {
    if (a)
      if (b) {
        go();
      } else {
        go();
      }
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-10 "class A {" }',
    '  method 2-9 "void f() {" }',
    '    if 4-6 "if (b) {" }',
    '    else 6-8 "else {" } after 4',
  ]);
});

testDamagedCode([
  {
    file: "Harbour.java",
    language: "java",
    lines: [38, 40],
    damages: [
      ...PUNCTUATION,
      ["arrow", /->/g, cut],
      ["semicolon", /;/g, cut],
      ...keywords(
        "if|for|while|switch|try|catch|synchronized|class|enum|record|interface|new|return|yield|void|public",
      ),
      ...misspelt("else|do|case|finally|static"),
      // Braces alone are right without the word before them: a statement, or an initializer.
      // `if (a) { … } if (b) { … }` is two statements, and `RAIN: {` or `defaul:` a label, so the
      // case above goes on.
      ...parsesAsOther([...missing("else|do|case|finally|static"), ...misspelt("default")]),
      // Not where it is an error right after the braces of a case, which are then rightly alone.
      ["missing default", /\bdefault\b(?!:)/g, cut],
    ],
  },
]);
