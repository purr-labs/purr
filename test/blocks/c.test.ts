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
  detailsOf(await blocksOf("c", code), code);

void test("functions, whatever they return", async () => {
  const code = `static int one(void)
{
	go();
}
__attribute__((noreturn))
static void two(int a) {
	go();
}
char *
three(const char *a,
      int b)
{
	go();
}
char **four(void) __attribute__((cold)) {
	go();
}
int five(a, b)
int a;
char *b;
{
	go();
}
main(argc) {
	go();
}
int six(void) { go(); }
int seven(
	int a);
int (*eight)(int a) = one;`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-4 "static int one(void) / {" }',
    'function 6-8 "static void two(int a) {" }',
    'function 9-14 "char * / three(const char *a, / int b) / {" }',
    'function 15-17 "char **four(void) __attribute__((cold)) {" }',
    'function 18-23 "int five(a, b) / int a; / char *b; / {" }',
    'function 24-26 "main(argc) {" }',
  ]);
});

void test("if and its branches", async () => {
  const code = `void f(void)
{
	if (a &&
	    b) {
		go();
	}
	else if (c) {
		go();
	} else if (d)
		go();
	else {
		go();
	}
	if (a)
		go();
	else
		stop();
	if (a) { go(); } else { stop(); }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-19 "void f(void) / {" }',
    '  if 3-6 "if (a && / b) {" }',
    '  else 7-9 "else if (c) {" } after 3',
    '  else 11-13 "else {" } after 7, 9',
  ]);
});

void test("loops, a labelled one from its label", async () => {
  const code = `void f(void)
{
	for (int i = 0;
	     i < 1;
	     i++) {
		go();
	}
	while (a)
	{
		go();
	}
	do {
		go();
	} while (a);
one:	for (;;) {
		go();
	}
two:
	while (a) {
		go();
	}
three:	do {
		go();
	} while (a);
	for (;;)
		go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-27 "void f(void) / {" }',
    '  loop 3-7 "for (int i = 0; / i < 1; / i++) {" }',
    '  loop 8-11 "while (a) / {" }',
    '  loop 12-14 "do {" }',
    '  loop 15-17 "one:	for (;;) {" }',
    '  loop 18-21 "two: / while (a) {" }',
    '  loop 22-24 "three:	do {" }',
  ]);
});

void test("switch and its cases", async () => {
  const code = `void f(void)
{
	switch (a) {
	case 1:
	case 2: /* why */
		go();
		break;
	case 3: {
		go();
	}
	case 4: {
		go();
	} break;
	case 5: go(); break;
	case 6 ... 9: // a range
		go();
		/* not in it */
	default:
		go();
	}
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-21 "void f(void) / {" }',
    '  switch 3-20 "switch (a) {" }',
    '    case 5-7 "case 2:"',
    '    case 8-10 "case 3: {" }',
    '    case 11-13 "case 4:"',
    '      scope 11-13 "{" }',
    '    case 15-16 "case 6 ... 9:"',
    '    case 18-19 "default:"',
  ]);
});

void test("a directive among cases", async () => {
  const code = `void f(void)
{
	switch (a) {
#ifdef A
	case 1:
		go();
#endif
	case 2:
		go();
#if B
	case 3:
		go();
#endif
	case 4:
		go();
#ifdef C
		stop();
#endif
		break;
	case 5:
		go();
	}
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-23 "void f(void) / {" }',
    '  switch 3-22 "switch (a) {" }',
    '    if 4-7 "#ifdef A" #endif',
    '      case 5-6 "case 1:"',
    '    case 8-9 "case 2:"',
    '    if 10-13 "#if B" #endif',
    '      case 11-12 "case 3:"',
    '    if 16-18 "#ifdef C" #endif',
    '    case 20-21 "case 5:"',
  ]);
});

void test("labels, braces alone and blocks with a value", async () => {
  const code = `void f(void)
{
	{
		go();
	}
out:
	{
		go();
	}
	a = ({
		go();
	});
	{}
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-14 "void f(void) / {" }',
    '  scope 3-5 "{" }',
    '  block 6-9 "out: / {" }',
    '  scope 10-12 "{" }',
  ]);
});

void test("structured exceptions", async () => {
  const code = `void f(void)
{
	__try {
		go();
	} __except (a) {
		go();
	}
	__try {
		go();
	} __finally {
		go();
	}
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-13 "void f(void) / {" }',
    '  try 3-5 "__try {" }',
    '  catch 5-7 "__except (a) {" }',
    '  try 8-10 "__try {" }',
    '  finally 10-12 "__finally {" }',
  ]);
});

void test("structs, unions and enums", async () => {
  const code = `typedef struct one {
	int a;
	union {
		int b;
		char c;
	} d;
} one_t;
enum two {
	A,
	B,
};
struct three;
struct three *four(void);
struct five { int a; };
extern struct six {
	int a;
} seven;`.split("\n");
  assert.deepEqual(await details(code), [
    'class 1-7 "struct one {" }',
    '  class 3-6 "union {" }',
    'class 8-11 "enum two {" }',
    'class 15-17 "struct six {" }',
  ]);
});

void test("lists and designated initialisers", async () => {
  const code = `static const int a[] = {
	1,
	2,
};
struct b c = {
	.d = 1,
	.e = {
		1,
		2,
	},
	.f = { 1 },
};
void f(void)
{
	go(&(struct b){
		.d = 1,
	});
}`.split("\n");
  assert.deepEqual(await details(code), [
    'array 1-4 "{" }',
    'object 5-12 "{" }',
    '  array 7-10 "{" }',
    'function 13-18 "void f(void) / {" }',
    '  object 15-17 "{" }',
  ]);
});

void test("macros over several lines", async () => {
  const code = `#define ONE(a, b) do { \\
	go(a);          \\
	go(b);          \\
} while (0)
#define TWO { \\
	1,     \\
	2,     \\
}
#define THREE(a) go(a)
#define FOUR`.split("\n");
  assert.deepEqual(await details(code), [
    'block 1-4 "#define ONE(a, b)"',
    'block 5-8 "#define TWO"',
  ]);
});

void test("directives", async () => {
  const code = `#if defined(A) && \\
    defined(B)
int a;
#  ifndef C
int b;
#  endif
#elif D
int c;
#else
int d;
#endif
#ifdef E
int e;
#elifdef F
int f;
#endif
#if (G)
int g;
#endif`.split("\n");
  assert.deepEqual(await details(code), [
    'if 1-7 "#if defined(A) && \\ / defined(B)" #elif',
    '  if 4-6 "#  ifndef C" #  endif',
    'else 7-9 "#elif D" #else after 1',
    'else 9-11 "#else" #endif after 7',
    'if 12-14 "#ifdef E" #elifdef',
    'else 14-16 "#elifdef F" #endif after 12',
    'if 17-19 "#if (G)" #endif',
  ]);
});

void test("an include guard says nothing", async () => {
  const code = `/* why */
#ifndef A_H
#define A_H

#include <b.h>

struct c {
	int d;
};

#endif`.split("\n");
  assert.deepEqual(await details(code), ['class 7-9 "struct c {" }']);
  for (const opener of ["#ifndef A_H\n/* why */", "#if !defined(A_H)", "#if !defined A_H // why"]) {
    const guarded = `${opener}\n#define A_H\nint a;\n#endif`.split("\n");
    assert.deepEqual(await details(guarded), [], opener);
  }
  const other = "#ifndef A_H\n#define B_H\nint a;\n#endif".split("\n");
  assert.deepEqual(await details(other), ['if 1-4 "#ifndef A_H" #endif']);
});

void test("directives with nothing between them are no block", async () => {
  const code = ["#ifdef A", "#endif", "#if B", "", "#else", "int a;", "#endif"];
  assert.deepEqual(await details(code), ['else 5-7 "#else" #endif after 3']);
});

void test("directives that cross braces", async () => {
  const code = `#ifndef A_H
#define A_H
#ifdef __cplusplus
extern "C" {
#endif

static inline int f(void)
{
	return 1;
}

#ifdef __cplusplus
}
#endif
#endif`.split("\n");
  assert.deepEqual(await details(code), [
    'if 3-5 "#ifdef __cplusplus" #endif',
    'namespace 4-13 "extern "C" {" }',
    '  function 7-10 "static inline int f(void) / {" }',
    'if 12-14 "#ifdef __cplusplus" #endif',
  ]);
});

void test("what runs in one branch of a directive is not shown as being in another", async () => {
  // `b()` runs if `x` is true.
  const other = `void f(int x)
{
	if (x) {
		a();
#if 0
	} else {
#endif
		b();
	}
}`.split("\n");
  assert.deepEqual(await details(other), [
    'function 1-10 "void f(int x) / {" }',
    '  if 5-7 "#if 0" #endif',
  ]);
  // The second branch isn't always there, so what the last one follows isn't known.
  const chain = `void f(int x)
{
	if (x) {
		a();
#ifdef B
	} else if (y) {
#endif
		b();
	} else {
		c();
	}
}`.split("\n");
  assert.deepEqual(await details(chain), [
    'function 1-12 "void f(int x) / {" }',
    '  if 5-7 "#ifdef B" #endif',
    '  else 9-11 "else {" } after ?',
  ]);
  const loops = `void f(int x)
{
#ifdef A
	while (x) {
#endif
		a();
#ifdef A
	}
#endif
	switch (x) {
#ifdef B
	case 1:
		a();
		break;
	case 2:
#endif
	case 3:
		a();
		break;
	}
	for (;;) {
#ifdef B
		a();
#else
		b();
#endif
	}
}`.split("\n");
  assert.deepEqual(await details(loops), [
    'function 1-28 "void f(int x) / {" }',
    '  if 3-5 "#ifdef A" #endif',
    '  if 7-9 "#ifdef A" #endif',
    '  switch 10-20 "switch (x) {" }',
    '    if 11-16 "#ifdef B" #endif',
    '      case 12-14 "case 1:"',
    '    case 17-19 "case 3:"',
    '  loop 21-27 "for (;;) {" }',
    '    if 22-24 "#ifdef B" #else',
    '    else 24-26 "#else" #endif after 22',
  ]);
});

void test("a function is not shown from a brace in one branch of a directive to one outside it", async () => {
  const split = `void f(void)
{
	a();
#ifdef A
}
void g(void)
{
#endif
	b();
}`.split("\n");
  assert.deepEqual(await details(split), ['if 4-8 "#ifdef A" #endif']);
  // With its braces after the branches, it is one that starts after them.
  const head = `#ifdef A
static T
#endif
g(void)
{
	b();
}`.split("\n");
  assert.deepEqual(await details(head), [
    'if 1-3 "#ifdef A" #endif',
    'function 4-7 "g(void) / {" }',
  ]);
});

void test("a block that starts in another branch than its bracket starts after that", async () => {
  const live = ["#if 0", "static inline", "#endif", "void live(void) {", "  work();", "}"];
  assert.deepEqual(await details(live), [
    'if 1-3 "#if 0" #endif',
    'function 4-6 "void live(void) {" }',
  ]);
  const aside = ["#if 0", "static", "#endif", "/* why */", "__attribute__((x))", ...live.slice(3)];
  assert.ok((await details(aside)).includes('function 6-8 "void live(void) {" }'));
  // On one line, it is none.
  assert.deepEqual(await details([...live.slice(0, 3), "void live(void) { work(); }"]), [
    'if 1-3 "#if 0" #endif',
  ]);
});

void test("a block whose name or word is in another branch than its bracket is not shown", async () => {
  const heads = [
    "#ifdef A",
    "int f(int a)",
    "#else",
    "int f(long a)",
    "#endif",
    "{",
    "  b();",
    "}",
  ];
  assert.ok(!(await details(heads)).some((line) => line.includes("function")));
  const struct = ["#if 0", "typedef struct", "#endif", "a {", "  int b;", "} c;"];
  assert.deepEqual(await details(struct), ['if 1-3 "#if 0" #endif']);
  // One with only a directive among its parameters starts and opens outside.
  const inside = ["void g(int b", "#ifdef A", "  , int a", "#endif", ") {", "  b();", "}"];
  assert.ok(
    (await details(inside)).includes(
      'function 1-7 "void g(int b / #ifdef A / , int a / #endif / ) {" }',
    ),
  );
});

void test("an else beside a directive does not know all it follows", async () => {
  const code = `void f(void)
{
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
    'function 1-14 "void f(void) / {" }',
    '  if 3-5 "if (a) {" }',
    '  if 6-10 "#ifdef A" #endif',
    '    else 7-9 "else if (b) {" } after ?',
    '  else 11-13 "else {" } after ?',
  ]);
});

void test("statements given to a macro", async () => {
  const code = `void f(void)
{
	list_for_each(a, b) {
		go();
	}
	LIST_FOREACH(a, b)
	{
		go();
	}
	foreach (a) {
		go();
	}
	lst_foreach(a, b)
		go();
	WITH_LOCK(a) {
		go();
	}
	else_if(a, b) {
		go();
	}
	PG_TRY();
	{
		go();
	}
	PG_END_TRY();
}
TEST("a") {
	go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-26 "void f(void) / {" }',
    '  block 3-5 "list_for_each(a, b) {" }',
    '  block 6-9 "LIST_FOREACH(a, b) / {" }',
    '  block 10-12 "foreach (a) {" }',
    '  block 15-17 "WITH_LOCK(a) {" }',
    '  scope 18-20 "{" }',
    '  scope 22-24 "{" }',
    'block 27-29 "TEST("a") {" }',
  ]);
});

void test("macros among the words of a declaration", async () => {
  const code = `static INLINE int one(struct a *aa UNUSED, void *bb)
{
	go();
}
EXPORT struct a *two(int aa UNUSED) {
	go();
}
EXPORT struct a two(int aa) {
	go();
}
static void
INTERNAL
three(int aa)
{
	go();
}
EXPORT struct /* why */ a *four(int aa) {
	go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-4 "static INLINE int one(struct a *aa UNUSED, void *bb) / {" }',
    'function 5-7 "EXPORT struct a *two(int aa UNUSED) {" }',
    'function 8-10 "EXPORT struct a two(int aa) {" }',
    'function 11-16 "static void / INTERNAL / three(int aa) / {" }',
    'function 17-19 "EXPORT struct /* why */ a *four(int aa) {" }',
  ]);
});

void test("braces in strings and comments", async () => {
  const code = `void f(void)
{
	go("} {", '}', "a\\
}"); /* } */
	// }
	if (a) {
		go();
	}
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-9 "void f(void) / {" }',
    '  if 6-8 "if (a) {" }',
  ]);
});

void test("errors that no macro explains", async () => {
  const code = `void before(void)
{
	go();
}
void f(int a b c)
{
	go();
}
void g(void)
{
	switch (a) {
	case 1 ... :
		go();
	}
}
void h(void)
{
	switch (a) {
	case 1 ... (a b):
		go();
	}
}
void i(void)
{
	go(1 ... 5);
}
void j(void)
{
	if (a
#if (A)
	    && b c d
#endif
	    && e) {
		go();
	}
}
void after(void)
{
	go();
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-4 "void before(void) / {" }',
    'function 37-40 "void after(void) / {" }',
  ]);
});

void test("a function after a struct without its semicolon", async () => {
  const code = `struct a {
	int b;
}
int f(void)
{
	go();
}`.split("\n");
  assert.deepEqual(await details(code), ['class 1-3 "struct a {" }']);
});

void test("a macro after a declaration without its semicolon", async () => {
  const code = `void f(void)
{
	int a
	FOREACH(b) {
		go();
	}
}`.split("\n");
  assert.deepEqual(await details(code), ['function 1-7 "void f(void) / {" }']);
});

void test("a function after one without its semicolon", async () => {
  const code = `void f(void)
int g() {
	go();
}`.split("\n");
  assert.deepEqual(await details(code), []);
});

void test("a misspelt word before an if", async () => {
  const code = `xelse if (a) {
	go();
}`.split("\n");
  assert.deepEqual(await details(code), []);
});

void test("directives in a condition", async () => {
  const code = `void f(void)
{
	if (a == b
#if (A)
		|| c
#else
		|| d
#endif
#if A
		|| c
#endif
#ifdef A
		|| c
#endif
		|| d)
	{
		go();
	}
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-19 "void f(void) / {" }',
    '  if 3-18 "if (a == b / #if (A) / || c / #else / || d / #endif / #if A / || c / #endif / #ifdef A / || c / #endif / || d) / {" }',
    '    else 6-8 "#else" #endif after ?',
    '    if 9-11 "#if A" #endif',
    '    if 12-14 "#ifdef A" #endif',
  ]);
});

void test("a directive whose name is read as a call", async () => {
  const code = `void f(void)
{
	if (a &&
#ifdef A
	    (b == c) &&
#endif
	    d) {
		go();
	}
}
#ifdef B
int b;
#endif`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-10 "void f(void) / {" }',
    '  if 3-9 "if (a && / #ifdef A / (b == c) && / #endif / d) {" }',
    'if 11-13 "#ifdef B" #endif',
  ]);
});

void test("an else belongs to the nearest if, also where the one around that has no braces", async () => {
  const code = `void f(int a) {
  if (a)
    if (b) {
      go();
    } else if (c) {
      go();
    } else {
      go();
    }
}`.split("\n");
  assert.deepEqual(await details(code), [
    'function 1-10 "void f(int a) {" }',
    '  if 3-5 "if (b) {" }',
    '  else 5-7 "else if (c) {" } after 3',
    '  else 7-9 "else {" } after 5',
  ]);
});

void test("a macro on a line of its own is not of the function below it", async () => {
  const starts = async (code: string[]): Promise<number[]> =>
    (await blocksOf("c", code)).map(({ start }) => start.line);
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
  await whole("MACRO(struct b, c, D);");
  await whole("MACRO(unsigned long, c, 0);");
  const loop = `void f(void)
{
	int a;
	for_each(a)
		go(&a->b, c(d));
	if (a) {
		go();
	}
}
module_init(a)
module_exit(b)
MODULE_LICENSE("c");`.split("\n");
  assert.deepEqual(await details(loop), [
    'function 1-9 "void f(void) / {" }',
    '  if 6-8 "if (a) {" }',
  ]);
  const list = `struct a b = {
	.c = d,
#if defined(E)
	.f = g,
#endif
	.h = offsetof(struct i, j[2]),
};`.split("\n");
  assert.deepEqual(await details(list), ['object 1-7 "{" }']);
  // With one too many, or one missing, nothing else is sure.
  assert.equal(await outline("c", "void f() {\n  if (a)) {\n    go();\n  }\n}"), null);
  assert.equal(await outline("c", "void f() {\n  a = (b;\n  go();\n}"), null);
});

testDamagedCode([
  {
    file: "harbour.c",
    language: "c",
    damages: [
      ...PUNCTUATION,
      ["semicolon", /;/g, cut],
      ["comma", /,/g, cut],
      ["line continuation", /\\$/gm, cut],
      ["directive", /^ *#(?!el).*$/gm, cut],
      // Without its `#else`, the branch before it rightly goes on to the next directive.
      ...parsesAsOther([["#elif or #else", /^ *#el.*$/gm, cut]]),
      ["misspelt directive", /#\w+/g, (word) => word.slice(0, -1)],
      // `RAIN: {` and `defaul:` are labels, so the case above goes on. Without an `else` there are two
      // statements.
      ...parsesAsOther([...keywords("case|default"), ...missing("else")]),
      ...misspelt("else"),
      ...keywords("if|for|while|switch|enum|struct|union|typedef|static|const|return|goto|int|do"),
    ],
  },
  {
    file: "harbour.errors.c",
    language: "c",
    depth: 4,
    hasErrors: true,
    damages: [
      ...PUNCTUATION,
      ["semicolon", /;/g, cut],
      ["comma", /,/g, cut],
      ["directive", /^ *#.*$/gm, cut],
      ...parsesAsOther([...keywords("case"), ...missing("else")]),
      ...misspelt("else"),
      ...keywords("if|for|while|switch|static|struct|return|int|break"),
    ],
  },
]);
