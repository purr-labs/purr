import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { languageFor } from "@purr/highlight";

import { blockQueryForGrammar } from "../../src/blocks/queries.ts";
import { GRAMMAR_IDS, grammarForLanguage } from "../../src/highlight/policy.ts";
import { fixture } from "../helpers/blockDamage.ts";
import { testExpressions, testGrowth, testRepeated } from "../helpers/blockGrowth.ts";

/** The longest file of each grammar. Those about parse errors have that in their name. */
const files = new Map<string | null, string>();
for (const entry of readdirSync(join(process.cwd(), "test", "fixtures", "blocks"))) {
  const file = entry.replace(/\.txt$/, "");
  const grammar = grammarForLanguage(languageFor(file));
  const other = files.get(grammar);
  if (file.includes(".errors.") || (other && fixture(other).length > fixture(file).length))
    continue;
  files.set(grammar, file);
}

// A language with a query is in this without being named here, and fails without a file.
const grammars = GRAMMAR_IDS.filter((grammar) => blockQueryForGrammar(grammar) !== null);
testExpressions(grammars);
for (const grammar of grammars) {
  const file = files.get(grammar);
  if (file) testGrowth(grammar, file, fixture(file));
  else void test(`${grammar}: no file to measure in test/fixtures/blocks/`, () => assert.fail());
}

// Branches that are not pieces of their own: each is in the one before it, or they have no node.
const chainOf =
  (start: string, branch: string, end: string) =>
  (count: number): string =>
    start + branch.repeat(count) + end;
const ELSE_IF = " else if (a) {\n}";
const BARE_ELSE_IF = " else if a {\n}";
for (const [grammar, start, branch, end] of [
  ["blood", "fn f() {\nif a {\n}", BARE_ELSE_IF, "\n}\n"],
  ["c", "void f(void) {\nif (a) {\n}", ELSE_IF, "\n}\n"],
  ["cpp", "void f() {\nif (a) {\n}", ELSE_IF, "\n}\n"],
  ["csharp", "class A {\nvoid F() {\nif (a) {\n}", ELSE_IF, "\n}\n}\n"],
  ["go", "package p\nfunc f() {\nif a {\n}", BARE_ELSE_IF, "\n}\n"],
  ["java", "class A {\nvoid f() {\nif (a) {\n}", ELSE_IF, "\n}\n}\n"],
  ["javascript", "if (a) {\n}", ELSE_IF, "\n"],
  ["kotlin", "fun f() {\nif (a) {\n}", ELSE_IF, "\n}\n"],
  ["ruby", "if a\n  b\n", "elsif a\n  b\n", "end\n"],
  ["rust", "fn f() {\nif a {\n}", BARE_ELSE_IF, "\n}\n"],
  ["sql", "SELECT CASE\n", "WHEN a > 1 THEN 2\n", "END\nFROM b;\n"],
  ["swift", "func f() {\nif a {\n}", BARE_ELSE_IF, "\n}\n"],
  ["typescript", "if (a) {\n}", ELSE_IF, "\n"],
] as const)
  testRepeated(grammar, "branches", chainOf(start, branch, end));
testRepeated(
  "cpp",
  "functions of one template",
  (count) => `template <typename T>\nT ${"Last(T a), ".repeat(count)}First(T a);\n`,
);
testRepeated(
  "cpp",
  "methods of one template",
  (count) =>
    `class A {\n  template <typename T>\n  T ${"Last(T a), ".repeat(count)}First(T a);\n};\n`,
);
testRepeated(
  "c",
  "directives in an error",
  (count) => `void f(void) {\n  if (a\n${"#ifdef ".repeat(count * 4)}b) {\n  }\n}\n`,
);
testRepeated(
  "cpp",
  "comments and attributes before a macro",
  (count) =>
    `class A {\n  void f() ${"/* x */ __attribute__((y)) ".repeat(count)}LOCKS(a) {\n  }\n};\n`,
);
testRepeated(
  "cpp",
  "functions with a comment, before a macro",
  (count) => `int ${"f() /* x */, ".repeat(count)}g() /* x */ LOCKS(a) {\n}\n`,
);
testRepeated(
  "c",
  "comments in a declaration after a macro",
  (count) => `EXPORT struct ${"/* x */ ".repeat(count)}a *f(int b) {\n}\n`,
);
