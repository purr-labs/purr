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
  detailsOf(await blocksOf("cpp", code), code);

void test("constructors, destructors and operators", async () => {
  const code = `class A : public B {
public:
  A(int a)
      : b_(a), c_{a} {
    go();
  }
  explicit A() noexcept {
    go();
  }
  ~A() override {
    go();
  }
  A& operator=(const A& a) {
    go();
  }
  operator bool() const {
    return true;
  }
  const char* name(int a,
                   int b) const& {
    return a;
  }
  A() = default;
  int one() { return 1; }
  template <typename T>
  A(T a) {
    go();
  }
};
A::A(int a) : b_(a) {
  go();
}
A::~A() {
  go();
}
A::operator bool() const {
  return true;
}
bool operator==(const A& a, const A& b) {
  return true;
}`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-29 "class A : public B {" }',
    '  method 3-6 "A(int a) / : b_(a), c_{a} {" }',
    '  method 7-9 "explicit A() noexcept {" }',
    '  method 10-12 "~A() override {" }',
    '  method 13-15 "A& operator=(const A& a) {" }',
    '  method 16-18 "operator bool() const {" }',
    '  method 19-22 "const char* name(int a, / int b) const& {" }',
    '  method 26-28 "A(T a) {" }',
    'function 30-32 "A::A(int a) : b_(a) {" }',
    'function 33-35 "A::~A() {" }',
    'function 36-38 "A::operator bool() const {" }',
    'function 39-41 "bool operator==(const A& a, const A& b) {" }',
  ]);
});

void test("functions, whatever they return", async () => {
  const code = `template <typename T,
          typename U>
auto one(T a) -> decltype(a) {
  go();
}
[[nodiscard]]
static std::vector<int> two() {
  go();
}
int* three() {
  go();
}
int** four() {
  go();
}
const A& five() {
  go();
}
B* A::six() {
  go();
}
constexpr B& A::seven() const {
  go();
}
template <>
void eight<int>() {
  go();
}
requires_more auto nine() {
  go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 3-5 "auto one(T a) -> decltype(a) {" }',
    'function 7-9 "static std::vector<int> two() {" }',
    'function 10-12 "int* three() {" }',
    'function 13-15 "int** four() {" }',
    'function 16-18 "const A& five() {" }',
    'function 19-21 "B* A::six() {" }',
    'function 22-24 "constexpr B& A::seven() const {" }',
    'function 26-28 "void eight<int>() {" }',
    'function 29-31 "requires_more auto nine() {" }',
  ]);
});

void test("a try that is a whole function", async () => {
  const code = `void f() try {
  go();
} catch (const A& a) {
  go();
} catch (...) {
  go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-3 "void f() try {" }',
    'catch 3-5 "catch (const A& a) {" }',
    'catch 5-7 "catch (...) {" }',
  ]);
});

void test("lambdas", async () => {
  const code = `void f() {
  auto a = [&](int b) {
    go();
  };
  std::function<void()> c = [this] {
    go();
  };
  int d = 1, e = [] {
    return 1;
  }();
  a = [=]() mutable -> int {
    return 1;
  };
  go(a, [&] {
    go();
  });
  auto g = [] { go(); };
  return [] {
    go();
  };
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-21 "void f() {" }',
    '  function 2-4 "auto a = [&](int b) {" }',
    '  function 5-7 "std::function<void()> c = [this] {" }',
    '  callback 8-10 "[] {" }',
    '  function 11-13 "a = [=]() mutable -> int {" }',
    '  callback 14-16 "[&] {" }',
    '  callback 18-20 "[] {" }',
  ]);
});

void test("branches and loops", async () => {
  const code = `void f() {
  if (a) [[likely]] {
    go();
  } else if (auto b = c(); b) {
    go();
  } else [[unlikely]] {
    go();
  }
  if constexpr (a) {
    go();
  }
  for (const auto& a : b) {
    go();
  }
one:
  for (auto a : b) {
    go();
  }
  for (;;) [[likely]] {
    go();
  }
  while (a) [[likely]] {
    go();
  }
  do {
    go();
  } while (a);
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-28 "void f() {" }',
    '  if 2-4 "if (a) [[likely]] {" }',
    '  else 4-6 "else if (auto b = c(); b) {" } after 2',
    '  else 6-8 "else [[unlikely]] {" } after 4',
    '  if 9-11 "if constexpr (a) {" }',
    '  loop 12-14 "for (const auto& a : b) {" }',
    '  loop 15-18 "one: / for (auto a : b) {" }',
    '  loop 19-21 "for (;;) [[likely]] {" }',
    '  loop 22-24 "while (a) [[likely]] {" }',
    '  loop 25-27 "do {" }',
  ]);
});

void test("try and catch", async () => {
  const code = `void f() {
  try {
    go();
  } catch (const A& a) {
    go();
  } catch (...) {
    go();
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-9 "void f() {" }',
    '  try 2-4 "try {" }',
    '  catch 4-6 "catch (const A& a) {" }',
    '  catch 6-8 "catch (...) {" }',
  ]);
});

void test("namespaces, classes and enums", async () => {
  const code = `namespace a::b {
namespace {
enum class A : int {
  B,
};
}
inline namespace c {
struct D final : E {
  union {
    int a;
  };
};
}
}
template <typename T>
class F {
  int a;
};`.split("\n");
  assert.deepEqual(await details(code), [
    'namespace 1-14 "namespace a::b {" }',
    '  namespace 2-6 "namespace {" }',
    '    class 3-5 "enum class A : int {" }',
    '  namespace 7-13 "inline namespace c {" }',
    '    class 8-12 "struct D final : E {" }',
    '      class 9-11 "union {" }',
    'class 16-18 "class F {" }',
  ]);
});

void test("a block that starts in another branch of #if than its bracket", async () => {
  const after = async (head: string, rest: string): Promise<string[]> =>
    (await details(["#if 0", head, "#endif", rest, "  b();", "  c();", "}"])).slice(1);
  assert.deepEqual(await after("static inline", "void live() {"), [
    'function 4-7 "void live() {" }',
  ]);
  assert.deepEqual(await after("static void", "A::b() {"), ['function 4-7 "A::b() {" }']);
  assert.deepEqual(await details(["#if 0", "enum", "#endif", "class a {", "  b,", "};"]), [
    'if 1-3 "#if 0" #endif',
    'class 4-6 "class a {" }',
  ]);
  assert.deepEqual(await details(["#if 0", "inline", "#endif", "namespace a {", "int b;", "}"]), [
    'namespace 4-6 "namespace a {" }',
  ]);
  // What it is or its name is before the directive.
  for (const [head, rest] of [
    ["inline namespace", "a {"],
    ["extern", '"C" {'],
  ] as const)
    assert.deepEqual(await details(["#if 0", head, "#endif", rest, "int b;", "int c;", "}"]), [
      'if 1-3 "#if 0" #endif',
    ]);
});

void test("concepts and requirements", async () => {
  const code = `template <typename T>
concept A = requires(T a) {
  a.go();
};
template <typename T>
  requires B<T>
void f(T a) {
  static_assert(requires {
    a.go();
  });
}`.split("\n");
  assert.deepEqual(await details(code), [
    'block 2-4 "concept A = requires(T a) {" }',
    'function 7-11 "void f(T a) {" }',
    '  block 8-10 "requires {" }',
  ]);
});

void test("a class with a macro before its name", async () => {
  const code = `class EXPORT A {
  A() {
    go();
  }
  void f() {
    go();
  }
};
struct EXPORT C {
  C(int a) {
    go();
  }
};`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-8 "class EXPORT A {" }',
    '  method 2-4 "A() {" }',
    '  function 5-7 "void f() {" }',
    'class 9-13 "struct EXPORT C {" }',
    '  method 10-12 "C(int a) {" }',
  ]);
});

void test("a namespace after a macro", async () => {
  const code = `A_BEGIN
namespace a {
int b;
}
A_BEGIN
namespace a::b {
int b;
}`.split("\n");
  assert.deepEqual(await details(code), ['namespace 2-4 "namespace a {" }']);
});

void test("macros after a function", async () => {
  const code = `void one() LOCKS(a) {
  go();
}
int* two(int a) LOCKS(a, b) {
  go();
}
A& three() LOCKS(a) {
  go();
}
template <typename T>
int four(int a) LOCKS(a) {
  go();
}
template <typename T>
int* five(int a) LOCKS(a) {
  go();
}
template <typename T>
T& six(int a) LOCKS(a) {
  go();
}
static const A& seven(int a) LOCKS(a) {
  go();
}
int A::eight(int a) LOCKS(a) {
  go();
}
void A::nine() LOCKS(a) {
  go();
}
A::A(int a) LOCKS(a) {
  go();
}
A::b(a) LOCKS(a) {
  go();
}
void ten() LOCKS(!a.b) {
  go();
}
A::~A() LOCKS(&A::c) {
  go();
}
class A {
  void one() LOCKS(a) {
    go();
  }
  int* two(int a) const LOCKS(a, b) {
    go();
  }
  A& three() LOCKS(a) {
    go();
  }
  A(int a) LOCKS(a) : b(a) {
    go();
  }
public:
  A(char a) LOCKS(a) : b(a) {
    go();
  }
  ~A() LOCKS(a) {
    go();
  }
};`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-3 "void one() LOCKS(a) {" }',
    'function 4-6 "int* two(int a) LOCKS(a, b) {" }',
    'function 11-13 "int four(int a) LOCKS(a) {" }',
    'function 15-17 "int* five(int a) LOCKS(a) {" }',
    'function 19-21 "T& six(int a) LOCKS(a) {" }',
    'function 22-24 "static const A& seven(int a) LOCKS(a) {" }',
    'function 25-27 "int A::eight(int a) LOCKS(a) {" }',
    'function 28-30 "void A::nine() LOCKS(a) {" }',
    'function 34-36 "A::b(a) LOCKS(a) {" }',
    'function 37-39 "void ten() LOCKS(!a.b) {" }',
    'function 40-42 "A::~A() LOCKS(&A::c) {" }',
    'class 43-63 "class A {" }',
    '  method 44-46 "void one() LOCKS(a) {" }',
    '  method 47-49 "int* two(int a) const LOCKS(a, b) {" }',
    '  method 50-52 "A& three() LOCKS(a) {" }',
    '  method 53-55 "A(int a) LOCKS(a) : b(a) {" }',
    '  method 57-59 "A(char a) LOCKS(a) : b(a) {" }',
    '  method 60-62 "~A() LOCKS(a) {" }',
  ]);
});

void test("comments and attributes between a function and a macro", async () => {
  const code = `void one(int a)  // why
    LOCKS(a) {
  go();
}
template <typename T>
T* two(int a) /* why */ LOCKS(a) {
  go();
}
T three(a, 1, b)  // why
{
  go();
}
class B {
  int& four(int a) const  // why
      // and how
      LOCKS(a) {
    go();
  }
  void five(int a) __attribute__((x)) LOCKS(a) {
    go();
  }
  void six(int a) /* why */ __attribute__((x)) /* how */ __attribute__((y)) LOCKS(a) {
    go();
  }
  template <typename T>
  void seven(int a)  // why
      LOCKS(a) {
    go();
  }
};`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-4 "void one(int a)  // why / LOCKS(a) {" }',
    'function 6-8 "T* two(int a) /* why */ LOCKS(a) {" }',
    'function 9-12 "T three(a, 1, b)  // why / {" }',
    'class 13-30 "class B {" }',
    '  method 14-18 "int& four(int a) const  // why / // and how / LOCKS(a) {" }',
    '  method 19-21 "void five(int a) __attribute__((x)) LOCKS(a) {" }',
    '  method 22-24 "void six(int a) /* why */ __attribute__((x)) /* how */ __attribute__((y)) LOCKS(a) {" }',
    '  method 26-29 "void seven(int a)  // why / LOCKS(a) {" }',
  ]);
});

void test("tests and statements given to a macro", async () => {
  const code = `TEST(A, B) {
  go();
}
TEST_F(A, B)
{
  go();
}
BENCHMARK(A) {
  go();
}
void f() {
  FOREACH(a, b) {
    go();
  }
  Q_FOREACH(auto a, b) {
    go();
  }
  iff(a, b) {
    go();
  }
}
iff(a, b) {
  go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'block 1-3 "TEST(A, B) {" }',
    'block 4-7 "TEST_F(A, B) / {" }',
    'block 8-10 "BENCHMARK(A) {" }',
    'function 11-21 "void f() {" }',
    '  block 12-14 "FOREACH(a, b) {" }',
    '  block 15-17 "Q_FOREACH(auto a, b) {" }',
    '  scope 18-20 "iff(a, b) {" }',
    'scope 22-24 "iff(a, b) {" }',
  ]);
});

void test("macros in parameters and before functions", async () => {
  const code = `static INLINE int* one(char* restrict_ a, int b) {
  go();
}
INLINE int* two(int a) {
  go();
}
EXPORT struct a* three(int aa) {
  go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-3 "static INLINE int* one(char* restrict_ a, int b) {" }',
    'function 4-6 "INLINE int* two(int a) {" }',
    'function 7-9 "EXPORT struct a* three(int aa) {" }',
  ]);
});

void test("raw strings", async () => {
  const code = `void f() {
  go(R"(
} {
)", R"a(
)"
}
)a");
  if (a) {
    go();
  }
}`.split("\n");
  assert.deepEqual(await details(code), ['function 1-11 "void f() {" }', '  if 8-10 "if (a) {" }']);
});

void test("a declaration without its semicolon", async () => {
  const code = `struct a {
  int b;
}
int f() {
  go();
}`.split("\n");
  assert.deepEqual(await details(code), ['class 1-3 "struct a {" }']);
});

void test("a macro after a declaration without its semicolon", async () => {
  const code = `void f() {
  int a
  FOREACH(b) {
    go();
  }
}`.split("\n");
  assert.deepEqual(await details(code), ['function 1-6 "void f() {" }']);
});

void test("a misspelt word before an if", async () => {
  const code = `void f() {
  xelse if (a) {
    go();
  }
}`.split("\n");
  assert.deepEqual(await details(code), ['function 1-5 "void f() {" }']);
});

void test("an else beside a directive", async () => {
  const code = `void f() {
  if (a) {
    go();
  }
#ifdef A
  else if (b) {
    go();
  }
#endif
  else {
    go();
  }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'if 2-4 "if (a) {" }',
    'if 5-9 "#ifdef A" #endif',
    '  else 6-8 "else if (b) {" } after ?',
  ]);
});

void test("directives that cross braces", async () => {
  const code = `void f() {
#ifdef A
  if (a) {
#endif
    go();
#ifdef A
  }
#endif
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-9 "void f() {" }',
    '  if 2-4 "#ifdef A" #endif',
    '  if 6-8 "#ifdef A" #endif',
  ]);
});

void test("a constructor read as a call, with a macro", async () => {
  const code = `A(a) LOCKS(a) : b(a) {
  go();
}`.split("\n");
  assert.deepEqual(await details(code), []);
});

void test("a struct made by macros", async () => {
  const code = `BEGIN_STRUCT

CATALOG(a,1,b)
{
  int c;
}`.split("\n");
  assert.deepEqual(await details(code), ['function 3-6 "CATALOG(a,1,b) / {" }']);
});

void test("a lambda that is not the first declared", async () => {
  const code = `int d = 1, e = [] {
  return 1;
};`.split("\n");
  assert.deepEqual(await details(code), ['function 1-3 "e = [] {" }']);
});

void test("macros read as the scope of a name", async () => {
  const code = `static const char UNUSED *a[] = {
  "b",
};
class A {
  Q_OBJECT
public:
  explicit A(int a = 1);
  void f() {
    go();
  }
};`.split("\n");
  assert.deepEqual(await details(code), ['array 1-3 "{" }', 'method 8-10 "void f() {" }']);
});

void test("a macro on a line of its own is not of the function below it", async () => {
  const starts = async (code: string[]): Promise<number[]> =>
    (await blocksOf("cpp", code)).map(({ start }) => start.line);
  const body = ["{", "	go();", "}"];
  assert.deepEqual(await starts(["A_MACRO", "", "// why", "static int f(void)", ...body]), [4]);
  assert.deepEqual(await starts(["A_MACRO", "", "void f()", ...body]), [3]);
  assert.deepEqual(await starts(["A_MACRO(a)", "", "static int f(void)", ...body]), [3]);
  assert.deepEqual(await starts(["A_MACRO", "static int f(void)", ...body]), [2]);
  // A type on a line of its own is, and so is a macro beside one.
  assert.deepEqual(await starts(["a_type", "f(int a)", ...body]), [1]);
  assert.deepEqual(await starts(["static a_type *", "f(int a)", ...body]), [1]);
  assert.deepEqual(await starts(["A_MACRO int", "f(int a)", ...body]), [1]);
});

void test("a case does not end before what the grammar can't read among its statements", async () => {
  const code = `switch (a) {
case 1:
  if (b)
    DBG(x)
  else
    y();
  z();
  break;
case 2:
  y();
  z();
  // why
case 3:
  y();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'switch 1-15 "switch (a) {" }',
    '  case 9-11 "case 2:"',
    '  case 13-14 "case 3:"',
  ]);
});

void test("braces after the ifs of two directives are not those of one", async () => {
  const code = `#ifdef A
if (a)
#else
if (b)
#endif
{
  go();
} else {
  go();
}
if (c) {
  go();
} else if (d)
#endif
{
  go();
} else {
  go();
}`.split("\n");
  const blocks = await details(code);
  assert.deepEqual(
    blocks.filter((line) => !/^ *(if|else) \d+-\d+ "#/.test(line)),
    ['else 8-10 "else {" } after ?', 'if 11-13 "if (c) {" }', 'else 17-19 "else {" } after ?'],
  );
});

void test("ranges of cases", async () => {
  const code = `switch (a) {
case '0' ... '9':
  go();
case A ... B:
  go();
case 1 ... 5:
  go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'switch 1-8 "switch (a) {" }',
    `  case 2-3 "case '0' ... '9':"`,
    '  case 4-5 "case A ... B:"',
    '  case 6-7 "case 1 ... 5:"',
  ]);
});

void test("a call or a list whose parentheses the grammar splits", async () => {
  const whole = async (line: string): Promise<void> => {
    const code = [
      "void f(int a)",
      "{",
      "	go(a);",
      `	${line}`,
      "	if (a) {",
      "		go();",
      "	}",
      "}",
    ];
    const blocks = await details(code);
    assert.deepEqual(blocks, ['function 1-8 "void f(int a) / {" }', '  if 5-7 "if (a) {" }'], line);
  };
  await whole("a = offsetof(struct b, c[d]);");
  await whole("while (a) go(a, offsetof(struct b, c[d]));");
  const list = `struct a b = {
	.c = d,
#if defined(E)
	.f = g,
#endif
	.h = offsetof(struct i, j[2]),
};`.split("\n");
  assert.deepEqual(await details(list), ['object 1-7 "{" }']);
  // With one too many, or one missing, nothing else is sure.
  assert.equal(await outline("cpp", "void f() {\n  if (a)) {\n    go();\n  }\n}"), null);
  assert.equal(await outline("cpp", "void f() {\n  a = (b;\n  go();\n}"), null);
});

void test("a statement without its semicolon is no function", async () => {
  for (const statement of ["Lock l(mutex)", "Lock l(&mutex)", "a::b(c)\n  FOREACH(x, y)"]) {
    for (const holder of ["", "auto c = []() {"]) {
      const inner = `${holder}\n  ${statement}\n  {\n    z();\n    z();\n  }\n`;
      const code = `void f() {${inner}${holder && "};"}}`;
      const kinds = (await blocksOf("cpp", code)).filter(({ start }) => start.line > 1);
      assert.deepEqual(
        kinds.filter(({ kind }) => kind === "function"),
        [],
        code,
      );
    }
  }
  // A class with a macro before its name is read as a function too.
  const local = ["void f() {", "  struct EXPORT A {", "    int b;", "  };", "  go();", "}"];
  assert.deepEqual(await details(local), [
    'function 1-6 "void f() {" }',
    '  class 2-4 "struct EXPORT A {" }',
  ]);
  // The braces of a namespace after a macro are not among statements.
  const named = `A_MACRO
namespace a {
int f(int b) {
  go();
}
void g(B* b) LOCKS(a) {
  go();
}
}`.split("\n");
  assert.deepEqual(await details(named), [
    'namespace 2-9 "namespace a {" }',
    '  function 3-5 "int f(int b) {" }',
    '  function 6-8 "void g(B* b) LOCKS(a) {" }',
  ]);
  const only = ["void f(int a)", "{", "  go(a)", "}"];
  assert.deepEqual(await details(only), ['function 1-4 "void f(int a) / {" }']);
});

void test("an else if with an attribute", async () => {
  const code = `if (a) [[likely]] {
  go();
} else if (b) [[unlikely]] {
  go();
} else if (c) {
  go();
} else {
  go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'if 1-3 "if (a) [[likely]] {" }',
    'else 3-5 "else if (b) [[unlikely]] {" } after 1',
    'else 5-7 "else if (c) {" } after 3',
    'else 7-9 "else {" } after 5',
  ]);
});

void test("methods of every shape", async () => {
  const code = `class A {
  template <typename T>
  void f(T a) {
    go();
  }
  template <typename T>
  operator T() const {
    go();
  }
  A *g() {
    go();
  }
  friend void h() {
    go();
  }
};`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-16 "class A {" }',
    '  method 3-5 "void f(T a) {" }',
    '  method 7-9 "operator T() const {" }',
    '  method 10-12 "A *g() {" }',
    '  function 13-15 "void h() {" }',
  ]);
});

void test("a table of functions is a list, and an enum with a macro an enum", async () => {
  const rows = ["  a,", "  b,", "};"];
  for (const table of [
    "static int (*const table[])(int) = {",
    "int (*table)(int) = {",
    "void (*table[2])(int) {",
  ]) {
    assert.deepEqual(await details([table, ...rows]), ['array 1-4 "{" }'], table);
  }
  assert.deepEqual(await details(["enum side SIDE_TYPE(uint32_t) {", "  A = 1,", "  B,", "};"]), [
    'class 1-4 "enum side SIDE_TYPE(uint32_t) {" }',
  ]);
  // Without the `;` of its only statement, a function is read the same way.
  for (const opener of ["void f(int a) {", "void A::f(int a) {", "bool operator==(int a) {"]) {
    const code = [opener, "  go(a)", "}"];
    assert.deepEqual(await details(code), [`function 1-3 "${opener}" }`]);
  }
});

testDamagedCode([
  {
    file: "harbour.cpp",
    language: "cpp",
    damages: [
      ...PUNCTUATION,
      ["semicolon", /;/g, cut],
      ["comma", /,/g, cut],
      ["angle bracket", /[<>]/g, cut],
      ["directive", /^ *#(?!el).*$/gm, cut],
      // Without its `#else`, the branch before it rightly goes on to the next directive.
      ...parsesAsOther([["#elif or #else", /^ *#el.*$/gm, cut]]),
      ["misspelt directive", /#\w+/g, (word) => word.slice(0, -1)],
      // `RAIN: {` and `defaul:` are labels, so the case above goes on. Without an `else` there are two
      // statements.
      ...parsesAsOther([...keywords("case|default"), ...missing("else")]),
      ...misspelt("else"),
      // `enum clas Side { … }` and `templat <typename T> …` are values and types.
      ...parsesAsOther(misspelt("class|template")),
      ...missing("class|template"),
      ...keywords(
        "if|for|while|switch|enum|struct|namespace|typename|requires|concept|static|const|auto|return|int|bool|operator|do|try|catch|public|private",
      ),
    ],
  },
]);
