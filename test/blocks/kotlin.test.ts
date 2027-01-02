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
  detailsOf(await blocksOf("kotlin", code), code);

void test("functions with a body or an expression, after their annotations", async () => {
  const code = `@A
@B("c")
private suspend fun f(
  a: Int,
): Int {
  return a
}
fun g() = 1
fun h(a: Int) =
  a
    .b()
fun i(a: Int): Int = when (a) {
  1 -> 2
  else -> 3
}
class C {
  @A override fun j() {
    go()
  }
  fun k() = l {
    go()
  }
  constructor(a: Int) : this(a, 1) {
    go()
  }
  abstract fun m(
    a: Int)
}
enum class D {
  E;
  fun n() {
    go()
  }
  fun o() =
    p(
      1)
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 3-7 "private suspend fun f( / a: Int, / ): Int {" }',
    'function 9-11 "fun h(a: Int) ="',
    'function 12-15 "fun i(a: Int): Int ="',
    '  switch 12-15 "when (a) {" }',
    'class 16-28 "class C {" }',
    '  method 17-19 "override fun j() {" }',
    '  method 20-22 "fun k() ="',
    '    callback 20-22 "l {" }',
    '  method 23-25 "constructor(a: Int) : this(a, 1) {" }',
    'class 29-37 "enum class D {" }',
    '  method 31-33 "fun n() {" }',
    '  method 34-36 "fun o() ="',
  ]);
});

void test("a comment between an annotation and its declaration", async () => {
  const code = `@B
// why
@C("d")
/* not */
fun f() {
  go()
}
class A {
  @B
  // why
  fun g() {
    go()
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 5-7 "fun f() {" }',
    'class 8-14 "class A {" }',
    '  method 11-13 "fun g() {" }',
  ]);
});

void test("getters and setters start at their property", async () => {
  const code = `class C {
  val a: Int
    get() {
      return 1
    }
  var b = 1
    private set(value) {
      field = value
    }
  var c: Int
    get() = d(
      1)
    set(value) {
      field = value
    }
  val e get() {
    return 1
  }
  val f: Int get() = 1
  var g: Int
    get() = field
    @A set(value) =
      h(
        value)
}
val i: Int
  // why
  get() {
    return 1
  }
var j: Int
  set(value) {
    field = value
  }
  /* why */
  get() =
    k(
      1)
var l: Int get() {
  return 1
} set(value) {
  field = value
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-25 "class C {" }',
    '  method 2-5 "val a: Int / get() {" }',
    '  method 6-9 "var b = 1 / private set(value) {" }',
    '  method 10-12 "var c: Int / get() ="',
    '  method 13-15 "set(value) {" }',
    '  method 16-18 "val e get() {" }',
    '  method 20-21 "var g: Int / get() ="',
    '  method 22-24 "set(value) ="',
    'method 26-30 "val i: Int / // why / get() {" }',
    'method 31-34 "var j: Int / set(value) {" }',
    'method 36-38 "get() ="',
    'method 39-41 "var l: Int get() {" }',
    'method 41-43 "set(value) {" }',
  ]);
});

void test("lambdas", async () => {
  const code = `fun f() {
  val a = { x: Int ->
    x
  }
  b = fun(x: Int): Int {
    return x
  }
  this.c = {
    go()
  }
  val d = fun() {
    go()
  }
  e(fun(x) =
    x(
      1))
  Column(
    a = 1,
  ) {
    go()
  }
  a?.let {
    go()
  } ?: run {
    stop()
  }
  a
    .map { it }
    .fold(
      1,
    ) lit@{ x, y ->
      x
    }
  val z by lazy(X) {
    1
  }
  g({
    go()
  })
  h(1)(2) {
    go()
  }
  x shouldBe {
    go()
  }
  y ?: {
    go()
  }
  {
    stop()
  }
  return lit@{
    { a, b ->
      a
    }
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-57 "fun f() {" }',
    '  function 2-4 "val a = {" }',
    '  function 5-7 "b = fun(x: Int): Int {" }',
    '  function 8-10 "this.c = {" }',
    '  function 11-13 "val d = fun() {" }',
    '  callback 14-16 "fun(x) ="',
    '  callback 17-21 "Column( / a = 1, / ) {" }',
    '  callback 22-24 "?.let {" }',
    '  callback 24-26 "run {" }',
    '  callback 29-33 ".fold( / 1, / ) lit@{" }',
    '  callback 34-36 "lazy(X) {" }',
    '  callback 37-39 "{" }',
    '  callback 40-42 "{" }',
    '  callback 43-45 "{" }',
    '  callback 49-51 "{" }',
    '  callback 52-56 "{" }',
    '    callback 53-55 "{" }',
  ]);
});

void test("lambdas as defaults", async () => {
  const code = `class A(
  val a: () -> Unit = {
    go()
  },
) {
  fun f(b: () -> Unit = {
    go()
  }) {
    b()
  }
}
fun g() {
  return {
    go()
  }
}
fun h() = {
  go()
}
fun i() =
  // why
  j()`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-11 "class A( / val a: () -> Unit = { / go() / }, / ) {" }',
    '  callback 2-4 "{" }',
    '  method 6-10 "fun f(b: () -> Unit = { / go() / }) {" }',
    '    callback 6-8 "{" }',
    'function 12-16 "fun g() {" }',
    '  callback 13-15 "{" }',
    'function 17-19 "fun h() = {" }',
    'function 20-22 "fun i() ="',
  ]);
});

void test("test suites are no callbacks", async () => {
  const code = `class T : Spec({
  describe("a") {
    context("b") {
      it("c") {
        go()
      }
    }
    context(Dispatchers.IO) {
      go()
    }
  }
})`.split("\n");
  assert.deepEqual(await details(code), [
    'callback 1-12 "{" }',
    '  namespace 2-11 "describe("a") {" }',
    '    namespace 3-7 "context("b") {" }',
    '      callback 4-6 "it("c") {" }',
    '    callback 8-10 "context(Dispatchers.IO) {" }',
  ]);
});

void test("if and its branches", async () => {
  const code = `fun f() {
  if (a &&
    b) {
    go()
  } else if (c) {
    go()
  } else if (d) go() else {
    go()
  }
  val x = if (a) {
    1
  } else {
    2
  }
  if (a)
    go()
  else
    stop()
  if (a) { go() } else { stop() }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-20 "fun f() {" }',
    '  if 2-5 "if (a && / b) {" }',
    '  else 5-7 "else if (c) {" } after 2',
    '  else 7-9 "else {" } after 5, 7',
    '  if 10-12 "if (a) {" }',
    '  else 12-14 "else {" } after 10',
  ]);
});

void test("loops, a labelled one from its label", async () => {
  const code = `fun f() {
  for (x in y) {
    go()
  }
  outer@ for (x in y) {
    go()
  }
  inner@
  while (a) {
    go()
  }
  last@ do {
    go()
  } while (a)
  while (a) {
    go()
  }
  do {
    go()
  } while (a)
  for (x in y)
    go()
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-23 "fun f() {" }',
    '  loop 2-4 "for (x in y) {" }',
    '  loop 5-7 "outer@ for (x in y) {" }',
    '  loop 8-11 "inner@ / while (a) {" }',
    '  loop 12-14 "last@ do {" }',
    '  loop 15-17 "while (a) {" }',
    '  loop 18-20 "do {" }',
  ]);
});

void test("try, when and init", async () => {
  const code = `class C {
  init {
    try {
      go()
    } catch (e: A) {
      go()
    } finally {
      go()
    }
    val a = try {
      go()
    } catch (e: A) { null }
    when {
      a -> {
        go()
      }
      b, c ->
        go(
          1)
      is D -> go()
      else -> {
        go()
      }
    }
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-26 "class C {" }',
    '  block 2-25 "init {" }',
    '    try 3-5 "try {" }',
    '    catch 5-7 "catch (e: A) {" }',
    '    finally 7-9 "finally {" }',
    '    try 10-12 "try {" }',
    '    switch 13-24 "when {" }',
    '      case 14-16 "a -> {" }',
    '      case 17-19 "b, c ->"',
    '      case 21-23 "else -> {" }',
  ]);
});

void test("types and arrays", async () => {
  const code = `@A
internal data class C(
  val a: Int,
) : D() {
  companion object {
    val b = 1
  }
  private companion object E : F {
    val b = 1
  }
}
sealed interface I {
  fun a()
}
data object O : I {
  val b = 1
}
enum class G(val a: Int) {
  H(1) {
    override fun a() = 1
  },
  J(2),
}
val k = object : I {
  val b = 1
}
@L([
  "a",
  "b"
])
class M
class N(
  val a: Int,
)`.split("\n");
  assert.deepEqual(await details(code), [
    'class 2-11 "internal data class C( / val a: Int, / ) : D() {" }',
    '  class 5-7 "companion object {" }',
    '  class 8-10 "private companion object E : F {" }',
    'class 12-14 "sealed interface I {" }',
    'class 15-17 "data object O : I {" }',
    'class 18-23 "enum class G(val a: Int) {" }',
    '  class 19-21 "H(1) {" }',
    'class 24-26 "object : I {" }',
    'array 27-30 "[" ]',
  ]);
});

void test("braces in strings and comments", async () => {
  const code = `val a = """
  if (a) {
    \${b.map { "}" }}
  }
"""
// {
/* { /* { */ */
val b = "{\${c}"
fun f() {
  go('{')
}`.split("\n");
  assert.deepEqual(await details(code), ['function 9-11 "fun f() {" }']);
});

void test("the braces of an object or a try that is broken are no lambda", async () => {
  const code = `val a = object : B {
  override fun c() {
    go()
  }
}
fun d() {
  try {
    go()
  } catch (e: E) {
    go()
  } finally {
    go()
  }
}`.split("\n");
  const shown = (line: number, text: string): Promise<string | null> =>
    outline("kotlin", code.with(line - 1, text).join("\n"));
  assert.equal(
    await shown(1, code[0]!),
    "class 1-5\n  method 2-4\nfunction 6-14\n  try 7-9\n  catch 9-11\n  finally 11-13",
  );
  assert.equal(await shown(1, "val a = object B {"), null);
  assert.equal(await shown(2, "  override fu c() {"), null);
  assert.equal(await shown(7, "  tr {"), null);
  assert.equal(await shown(7, "  {"), null);
});

void test("functions called catch and finally take lambdas", async () => {
  const code = `a.catch {
  go()
}.finally {
  go()
}`.split("\n");
  assert.deepEqual(await details(code), [
    'callback 1-3 ".catch {" }',
    'callback 3-5 ".finally {" }',
  ]);
});

void test("an accessor after one without a body starts at the property", async () => {
  const code = `class A {
  var b: Int = 1
    private set
    get() {
      return field
    }
  var c = 1
    @D get
    // why
    set(value) {
      field = value
    }
  var e = 1
    private set
    get() =
      field
  var f = 1
    get
    set(value) =
      go(value)
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-21 "class A {" }',
    '  method 2-6 "var b: Int = 1 / private set / get() {" }',
    '  method 7-12 "var c = 1 / @D get / // why / set(value) {" }',
    '  method 13-16 "var e = 1 / private set / get() ="',
    '  method 17-20 "var f = 1 / get / set(value) ="',
  ]);
});

void test("an else if before conflict markers is no if of its own", async () => {
  const side = ["  try {", "    b()", "  } catch (e: E) {", "    c()", "  }"];
  const code = [
    "fun f(a: Int) {",
    "  if (a > 2) {",
    "    b()",
    "  } else if (a < 0) {",
    "    c()",
    "  } else {",
    "    d()",
    "  }",
    "<<<<<<< ours",
    ...side,
    "=======",
    ...side,
    ">>>>>>> theirs",
    "}",
  ];
  const blocks = await blocksOf("kotlin", code);
  // The first `if` has the error in it, as it runs to the markers.
  assert.ok(!blocks.some(({ kind }) => kind === "if"));
  const last = blocks.find(({ kind, start }) => kind === "else" && start.line === 6);
  assert.ok(last);
  assert.equal(last.elseOf, undefined);
  assert.equal(last.elseCut, true);
});

testDamagedCode([
  {
    file: "Harbour.kt",
    language: "kotlin",
    lines: [115, 116],
    damages: [
      ...PUNCTUATION,
      // `a -> {` without its arrow is right too, as a call with a lambda.
      ["arrow", /->(?! \{)/g, cut],
      ["equals sign", / = /g, cut],
      ...keywords(
        "when|try|catch|fun|val|var|get|set|init|constructor|object|companion|class|enum|in|is|return|override|private",
      ),
      // Any name can be called with a lambda, as in `i (a) {` and `finall {`, and so can `(a)`. Any
      // can also be between two values: `{ … } els if (a) { … }`.
      ...parsesAsOther(keywords("if|else|for|while|do|finally|interface")),
    ],
  },
]);
