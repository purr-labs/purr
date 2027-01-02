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
import { blocksOf, detailsOf, outline } from "../helpers/blocks.ts";

const details = async (code: string[]): Promise<string[]> =>
  detailsOf(await blocksOf("swift", code), code);

void test("functions, after their attributes", async () => {
  const code = `@A
@B(c)
private func f(
  _ a: Int
) async throws -> (Int) -> Void {
  go()
}
func g() -> Int { 1 }
func h<T>(a: T) -> some V where T: W {
  go()
}
class C {
  @objc override func i() {
    go()
  }
  static func == (a: C, b: C) -> Bool {
    true
  }
  @A
  public init?(a: Int) {
    go()
  }
  deinit {
    go()
  }
  subscript(a: Int) -> Int {
    get {
      1
    }
    set {
      go()
    }
  }
}
enum D {
  func j() {
    go()
  }
}
protocol P {
  func k(
    a: Int
  )
  var l: Int { get set }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 3-7 "private func f( / _ a: Int / ) async throws -> (Int) -> Void {" }',
    'function 9-11 "func h<T>(a: T) -> some V where T: W {" }',
    'class 12-34 "class C {" }',
    '  method 13-15 "override func i() {" }',
    '  method 16-18 "static func == (a: C, b: C) -> Bool {" }',
    '  method 20-22 "public init?(a: Int) {" }',
    '  method 23-25 "deinit {" }',
    '  method 26-33 "subscript(a: Int) -> Int {" }',
    '    method 27-29 "get {" }',
    '    method 30-32 "set {" }',
    'class 35-39 "enum D {" }',
    '  method 36-38 "func j() {" }',
    'class 40-45 "protocol P {" }',
  ]);
});

void test("a comment between an attribute and its declaration", async () => {
  const code = `@A
// why
@B(c)
/* not */
func f() {
  go()
}
@A
// why
class C {
  @D
  // why
  func g() {
    go()
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 5-7 "func f() {" }',
    'class 10-16 "class C {" }',
    '  method 13-15 "func g() {" }',
  ]);
});

void test("computed and observed properties", async () => {
  const code = `struct S {
  var a: Int {
    1
  }
  @A
  var b: Int {
    get async throws {
      1
    }
    set(v) {
      go()
    }
    _modify {
      yield &c
    }
  }
  private(set) var d = 1 {
    willSet {
      go()
    }
    didSet(old) {
      go()
    }
  }
  var body: some View { a }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-26 "struct S {" }',
    '  method 2-4 "var a: Int {" }',
    '  method 6-16 "var b: Int {" }',
    '    method 7-9 "get async throws {" }',
    '    method 10-12 "set(v) {" }',
    '    method 13-15 "_modify {" }',
    '  method 17-24 "private(set) var d = 1 {" }',
    '    method 18-20 "willSet {" }',
    '    method 21-23 "didSet(old) {" }',
  ]);
});

void test("a comment between `var` and the name", async () => {
  const code = `struct S {
  var /* a */ b: Int {
    1
  }
  var // a
    /* b */
    c = 1 {
    didSet {
      go()
    }
  }
  let /* a */ d: () -> Void = {
    go()
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-15 "struct S {" }',
    '  method 2-4 "var /* a */ b: Int {" }',
    '  method 5-11 "var // a / /* b */ / c = 1 {" }',
    '    method 8-10 "didSet {" }',
    '  function 12-14 "let /* a */ d: () -> Void = {" }',
  ]);
});

void test("if, else and guard, with comments beside their braces", async () => {
  const code = `func f() {
  if let a = b, let c = a.d {
    go()
  } else if case .e(let g) = a { // why
    go()
  } else if #available(iOS 15, *) {
    go()
  } // why
  else { /* why */
    go()
  }
  guard let a,
    a > 1
  else {
    return
  }
  guard a else { return }
  if a {
  } else {
    go()
  }
  if a { /* why */
    go()
  } else /* why */ {
    go()
  }
}
let a = if b {
  1
} else {
  2
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-27 "func f() {" }',
    '  if 2-4 "if let a = b, let c = a.d {" }',
    '  else 4-6 "else if case .e(let g) = a {" } after 2',
    '  else 6-8 "else if #available(iOS 15, *) {" } after 4',
    '  else 9-11 "else {" } after 6',
    '  if 12-16 "guard let a, / a > 1 / else {" }',
    '  else 19-21 "else {" } after ?',
    '  if 22-24 "if a {" }',
    '  else 24-26 "else /* why */ {" } after 22',
    'if 28-30 "if b {" }',
    'else 30-32 "else {" } after 28',
  ]);
});

void test("loops and do, from their labels", async () => {
  const code = `func f() {
  for a in b where a > 1 {
    go()
  }
  for try await a in b {
    go()
  }
  while let a = b() {
    go()
  }
  repeat {
    go()
  } while a
  c: for a in b {
    continue c
  }
  d: while a {
    break d
  }
  e:
  repeat {
    go()
  } while a
  do {
    try go()
  } catch let a as B {
    go()
  } catch {
    go()
  }
  g: do {
    break g
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-34 "func f() {" }',
    '  loop 2-4 "for a in b where a > 1 {" }',
    '  loop 5-7 "for try await a in b {" }',
    '  loop 8-10 "while let a = b() {" }',
    '  loop 11-13 "repeat {" }',
    '  loop 14-16 "c: for a in b {" }',
    '  loop 17-19 "d: while a {" }',
    '  loop 20-23 "e: / repeat {" }',
    '  block 24-26 "do {" }',
    '  catch 26-28 "catch let a as B {" }',
    '  catch 28-30 "catch {" }',
    '  block 31-33 "g: do {" }',
  ]);
});

void test("switch and its cases", async () => {
  const code = `func f() {
  switch a {
  case .b(let c) where c > 1:
    go()
  case .d,
    .e:
    go()
    go()
  case .g: go()
  @unknown default:
    go()
  }
  let h = switch a {
  case 1: "b"
  default: "c"
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-17 "func f() {" }',
    '  switch 2-12 "switch a {" }',
    '    case 3-4 "case .b(let c) where c > 1:"',
    '    case 5-8 "case .d, / .e:"',
    '    case 10-11 "default:"',
    '  switch 13-16 "switch a {" }',
  ]);
});

void test("closures", async () => {
  const code = `let a = b.map { $0.c }.filter { d in
  d > 1
}
f(1) {
  go()
}
VStack(
  alignment: .leading,
  spacing: 8
) {
  Text("a")
    .onTapGesture {
      go()
    }
  ForEach(b, id: \\.self) { c in
    Text(c)
  }
}
UIView.animate(withDuration: 1) {
  go()
} completion: { _ in
  go()
}
f(a: {
  go()
}, b: 1)
Lock<Int>(1) {
  go()
}
#Preview("a") {
  go()
}
let c = d ?? {
  go()
}
func g() -> () -> Void {
  return { [weak self] in
    self?.go()
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'callback 1-3 ".filter {" }',
    'callback 4-6 "f(1) {" }',
    'callback 7-18 "VStack( / alignment: .leading, / spacing: 8 / ) {" }',
    '  callback 12-14 ".onTapGesture {" }',
    '  callback 15-17 "ForEach(b, id: \\.self) {" }',
    'callback 19-21 ".animate(withDuration: 1) {" }',
    'callback 21-23 "completion: {" }',
    'callback 24-26 "{" }',
    'callback 27-29 "Lock<Int>(1) {" }',
    'callback 30-32 "#Preview("a") {" }',
    'callback 33-35 "{" }',
    'function 36-40 "func g() -> () -> Void {" }',
    '  callback 37-39 "{" }',
  ]);
});

void test("closures with a name", async () => {
  const code = `class C {
  lazy var a: () -> Void = { [weak self] in
    self?.go()
  }
  let b: B = {
    B()
  }()
  let c = D<E>({
    E()
  }())
  func f() {
    a = {
      go()
    }
    self.b = {
      B()
    }()
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-19 "class C {" }',
    '  function 2-4 "lazy var a: () -> Void = {" }',
    '  callback 5-7 "{" }',
    '  callback 8-10 "{" }',
    '  method 11-18 "func f() {" }',
    '    function 12-14 "a = {" }',
    '    callback 15-17 "{" }',
  ]);
});

void test("a closure that is a statement is left out", async () => {
  const code = `func f() -> (() -> Void) {
  {
    go()
  }
}`.split("\n");
  assert.deepEqual(await details(code), ['function 1-5 "func f() -> (() -> Void) {" }']);
});

void test("test suites", async () => {
  const code = `describe("a") {
  context("b") {
    it("c") {
      go()
    }
  }
}
context(a) {
  go()
}`.split("\n");
  assert.deepEqual(await details(code), [
    'namespace 1-7 "describe("a") {" }',
    '  namespace 2-6 "context("b") {" }',
    '    callback 3-5 "it("c") {" }',
    'callback 8-10 "context(a) {" }',
  ]);
});

void test("types", async () => {
  const code = `@A
public final class C<T>: D, E where T: F {
  struct G {
    let a = 1
  }
  indirect enum H: Int {
    case a
    case b(Int)
  }
}
extension C: I where T == Int {
  actor J {
    let a = 1
  }
}
protocol K: AnyObject {
  associatedtype L
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 2-10 "public final class C<T>: D, E where T: F {" }',
    '  class 3-5 "struct G {" }',
    '  class 6-9 "indirect enum H: Int {" }',
    'class 11-15 "extension C: I where T == Int {" }',
    '  class 12-14 "actor J {" }',
    'class 16-18 "protocol K: AnyObject {" }',
  ]);
});

void test("arrays and dictionaries", async () => {
  const code = `let a = [
  1,
  2,
]
let b: [String: Any] = [
  "c": [
    1
  ],
  "d": [:],
]
let c = [
  E
]()`.split("\n");
  assert.deepEqual(await details(code), [
    'array 1-4 "[" ]',
    'object 5-10 "[" ]',
    '  array 6-8 "[" ]',
    'array 11-13 "[" ]',
  ]);
});

void test("directives", async () => {
  const code = `#if DEBUG
func f() {
  go()
}
#elseif os(iOS)
  #if swift(>=6)
  let a = 1
  #endif
#else
let b = 1
#endif`.split("\n");
  assert.deepEqual(await details(code), [
    'if 1-5 "#if DEBUG" #elseif',
    '  function 2-4 "func f() {" }',
    'else 5-9 "#elseif os(iOS)" #else after 1',
    '  if 6-8 "#if swift(>=6)" #endif',
    'else 9-11 "#else" #endif after 5',
  ]);
});

void test("a declaration starts after the directives in it", async () => {
  const code = ["#if A", "public", "#else", "private", "#endif", "func f() {", "  a()", "}"];
  const blocks = await blocksOf("swift", code);
  assert.match(detailsOf(blocks, code).join(), /function 6-8 "func f\(\) \{" \}$/);
});

void test("what runs in one branch of a directive is not shown as being in another", async () => {
  const code = `func f() {
  if a {
    b()
  #if DEBUG
  } else {
  #endif
    c()
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-9 "func f() {" }',
    '  if 4-6 "#if DEBUG" #endif',
  ]);
});

void test("braces in strings and comments", async () => {
  const code = `let a = """
  if a {
    \\(b.map { "}" })
  """
let b = #"{"}\\("#
// {
/* { /* { */ */
func f() {
  go("{")
}`.split("\n");
  assert.deepEqual(await details(code), ['function 8-10 "func f() {" }']);
});

void test("a case ends before the directives after it", async () => {
  const code = `switch a {
case .a:
  go()
#if os(iOS)
case .b:
  go()
#endif
case .c:
  #if A
  go()
  #endif
}`.split("\n");
  assert.deepEqual(await details(code), [
    'switch 1-12 "switch a {" }',
    '  case 2-3 "case .a:"',
    '  if 4-7 "#if os(iOS)" #endif',
    '    case 5-6 "case .b:"',
    '  case 8-11 "case .c:"',
    '    if 9-11 "#if A" #endif',
  ]);
});

void test("a closure after one type argument, which is read as two comparisons", async () => {
  const code = `let a = Lock<Int> {
  go()
}
b.Lock<[Int]> {
  go()
}
if a < b, c > d {
  go()
}`.split("\n");
  assert.deepEqual(await details(code), [
    'callback 1-3 "Lock<Int> {" }',
    'callback 4-6 "b.Lock<[Int]> {" }',
    'if 7-9 "if a < b, c > d {" }',
  ]);
});

void test("the empty tuple is right, though the grammar reports an error in it", async () => {
  const inFunction = (line: string): string[] => ["func f() {", `  ${line}`, "}"];
  for (const line of [
    "f(())",
    "()",
    "f(( /* c */ ))",
    "return ()",
    "xs.map { _ in () }",
    "f(.success(()))",
  ]) {
    const code = inFunction(line);
    assert.deepEqual(await details(code), ['function 1-3 "func f() {" }'], line);
  }
  for (const line of [
    "f((())",
    "f(() a)",
    "let b = ( a: )",
    "let b = ()()(",
    "let b = (,)",
    "let b =",
  ]) {
    const code = inFunction(line);
    // Either that one block or those of the whole file.
    assert.ok(!(await outline("swift", code.join("\n"))), line);
  }
});

void test("the body of a condition is not a closure when what follows it is wrong", async () => {
  const code = (after: string): string[] => ["if a.b {", "  go()", `} ${after} {`, "  go()", "}"];
  assert.deepEqual(await details(code("else if c")), [
    'if 1-3 "if a.b {" }',
    'else 3-5 "else if c {" } after 1',
  ]);
  assert.deepEqual(await details(code("els if c")), []);
});

void test("a file with conflict markers has no blocks: they are operators here", async () => {
  const code = `func f() {
  if a {
<<<<<<< HEAD
  } else {
=======
  } else {
>>>>>>> other
    go()
  }
}`;
  assert.equal(await outline("swift", code), null);
});

testDamagedCode([
  {
    file: "Harbour.swift",
    language: "swift",
    damages: [
      ...PUNCTUATION,
      ["arrow", /->/g, cut],
      ["equals sign", / = /g, cut],
      ...keywords(
        "repeat|do|switch|case|default|catch|func|var|let|set|init|deinit|subscript|class|struct|enum|extension|guard|in|return|where|final|try",
      ),
      ...misspelt("if|else|for|while|protocol"),
      // Any name or value can be called with a closure: `didSe {`, `Floating {`, `!a.isReady {`, and
      // the braces after an `if`.
      ...parsesAsOther([...missing("if|else|while|protocol"), ...keywords("get|didSet")]),
      // Not where what is left, `a { member in b.c { … } }`, is two closures with an error further on.
      ["missing for", /\bfor\b(?! member )/g, cut],
    ],
  },
]);
