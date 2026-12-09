import { HIDE_WHITESPACE_FLAGS } from "../src/git.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DiffHunk, DiffLine, LineRun } from "@purr/api-types";
import { extractChangeBlocks, isFormattingOnlyHunk } from "@purr/symbols";
import { createEngine } from "../src/highlight/engine.ts";
import {
  classifyFormattingRuns,
  FORMATTING_GRAMMARS,
  isFormattingLanguage,
  type FormattingGrammarEntry,
  type FormattingGrammarId,
  type FormattingSyntaxNode,
} from "../src/highlight/formatting.ts";
import { MAX_HIGHLIGHT_LINE } from "../src/highlight/policy.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { tmpDir } from "./helpers/tmp.ts";

const engine = createEngine({ grammarsDir: testGrammarsDir() });

const makeSyntheticTreeWithParentType = (
  parentType: string,
  withComma: boolean,
): FormattingSyntaxNode => {
  const text = withComma ? "[1,]" : "[1]";
  const root: {
    type: string;
    text: string;
    startIndex: number;
    endIndex: number;
    startPosition: { row: number; column: number };
    endPosition: { row: number; column: number };
    isError: boolean;
    isNamed: boolean;
    isMissing: boolean;
    hasError: boolean;
    childCount: number;
    namedChildCount: number;
    children: FormattingSyntaxNode[];
    parent: FormattingSyntaxNode | null;
    previousSibling: FormattingSyntaxNode | null;
    nextSibling: FormattingSyntaxNode | null;
  } = {
    type: parentType,
    text,
    startIndex: 0,
    endIndex: text.length,
    startPosition: { row: 0, column: 0 },
    endPosition: { row: 0, column: text.length },
    isError: false,
    isNamed: true,
    isMissing: false,
    hasError: false,
    childCount: 0,
    namedChildCount: 1,
    children: [],
    parent: null,
    previousSibling: null,
    nextSibling: null,
  };
  const mkLeaf = (t: string, start: number, named: boolean): FormattingSyntaxNode => ({
    type: t,
    text: t,
    startIndex: start,
    endIndex: start + 1,
    startPosition: { row: 0, column: start },
    endPosition: { row: 0, column: start + 1 },
    isError: false,
    isNamed: named,
    isMissing: false,
    hasError: false,
    childCount: 0,
    namedChildCount: 0,
    children: [],
    parent: root,
    previousSibling: null,
    nextSibling: null,
  });
  const open = mkLeaf("[", 0, false);
  const num = mkLeaf("1", 1, true);
  const close = mkLeaf("]", withComma ? 3 : 2, false);
  const list: FormattingSyntaxNode[] = withComma
    ? [open, num, mkLeaf(",", 2, false), close]
    : [open, num, close];
  for (let i = 0; i < list.length; i++) {
    const cur = list[i]! as {
      previousSibling: FormattingSyntaxNode | null;
      nextSibling: FormattingSyntaxNode | null;
    };
    cur.previousSibling = list[i - 1] ?? null;
    cur.nextSibling = list[i + 1] ?? null;
  }
  root.children = list;
  root.childCount = list.length;
  return root;
};

const makePartiallyCoveredTree = (text: string): FormattingSyntaxNode => {
  const root: {
    type: string;
    text: string;
    startIndex: number;
    endIndex: number;
    startPosition: { row: number; column: number };
    endPosition: { row: number; column: number };
    isError: boolean;
    isNamed: boolean;
    isMissing: boolean;
    hasError: boolean;
    childCount: number;
    namedChildCount: number;
    children: FormattingSyntaxNode[];
    parent: FormattingSyntaxNode | null;
    previousSibling: FormattingSyntaxNode | null;
    nextSibling: FormattingSyntaxNode | null;
  } = {
    type: "block_scalar",
    text,
    startIndex: 0,
    endIndex: text.length,
    startPosition: { row: 0, column: 0 },
    endPosition: { row: 0, column: text.length },
    isError: false,
    isNamed: true,
    isMissing: false,
    hasError: false,
    childCount: 1,
    namedChildCount: 0,
    children: [],
    parent: null,
    previousSibling: null,
    nextSibling: null,
  };
  const pipeLeaf: FormattingSyntaxNode = {
    type: "|",
    text: "|",
    startIndex: 0,
    endIndex: 1,
    startPosition: { row: 0, column: 0 },
    endPosition: { row: 0, column: 1 },
    isError: false,
    isNamed: false,
    isMissing: false,
    hasError: false,
    childCount: 0,
    namedChildCount: 0,
    children: [],
    parent: root,
    previousSibling: null,
    nextSibling: null,
  };
  root.children = [pipeLeaf];
  return root;
};

/**
 * Runs real `git diff --no-index -U3` (with `-w` when `hidden` is true) on
 * `oldText` and `newText` and parses the resulting hunks.
 */
const gitHunks = (
  scratchDir: string,
  oldText: string,
  newText: string,
  hidden = false,
): DiffHunk[] => {
  const a = join(scratchDir, "a");
  const b = join(scratchDir, "b");
  writeFileSync(a, oldText);
  writeFileSync(b, newText);
  let out = "";
  try {
    out = execFileSync(
      "git",
      ["diff", "--no-index", "--no-color", "-U3", ...(hidden ? HIDE_WHITESPACE_FLAGS : []), a, b],
      { encoding: "utf8" },
    );
  } catch (err: unknown) {
    if (typeof err === "object" && err !== null && "stdout" in err) {
      out = String(err.stdout);
    }
  }
  const hunks: DiffHunk[] = [];
  let cur: DiffHunk | null = null;
  let o = 0;
  let n = 0;
  for (const line of out.split("\n")) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (m) {
      cur = {
        header: (m[3] ?? "").trim(),
        oldStart: Number(m[1]),
        newStart: Number(m[2]),
        lines: [],
      };
      o = cur.oldStart;
      n = cur.newStart;
      hunks.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("\\")) continue;
    const text = line.slice(1).replace(/\r$/, "");
    const lines: DiffLine[] = cur.lines;
    if (line.startsWith("-")) {
      lines.push({ type: "del", oldNumber: o++, newNumber: null, text });
    } else if (line.startsWith("+")) {
      lines.push({ type: "add", oldNumber: null, newNumber: n++, text });
    } else if (line.startsWith(" ")) {
      lines.push({ type: "context", oldNumber: o++, newNumber: n++, text });
    }
  }
  return hunks;
};

interface TableCase {
  name: string;
  language: string;
  oldText: string;
  newText: string;
  expectedFormattingOnly: boolean;
}

const TABLE_CASES: readonly TableCase[] = [
  {
    name: "reflowed object literal (4 removed -> 1 added, trailing comma removed)",
    language: "typescript",
    oldText: [
      "export class ReviewScheduler {",
      "  snapshot(): { queued: number[]; running: number } {",
      "    return {",
      "      queued: this.queue.map((job) => job.pr),",
      "      running: this.running,",
      "    };",
      "  }",
      "}",
      "",
    ].join("\n"),
    newText: [
      "export class ReviewScheduler {",
      "  snapshot(): { queued: number[]; running: number } {",
      "    return { queued: this.queue.map((job) => job.pr), running: this.running };",
      "  }",
      "}",
      "",
    ].join("\n"),
    expectedFormattingOnly: true,
  },
  {
    name: "wrapped call args (single line -> multi-line with trailing comma)",
    language: "typescript",
    oldText: [
      "export function dispatch(pool: Pool) {",
      "  return pool.enqueue(jobId, priority, onComplete);",
      "}",
      "",
    ].join("\n"),
    newText: [
      "export function dispatch(pool: Pool) {",
      "  return pool.enqueue(",
      "    jobId,",
      "    priority,",
      "    onComplete,",
      "  );",
      "}",
      "",
    ].join("\n"),
    expectedFormattingOnly: true,
  },
  {
    name: "trailing comma removed before closing bracket on following context line",
    language: "typescript",
    oldText: ["export const items = [", "  firstItem,", "  secondItem,", "];", ""].join("\n"),
    newText: ["export const items = [", "  firstItem,", "  secondItem", "];", ""].join("\n"),
    expectedFormattingOnly: true,
  },
  {
    name: "trailing comma removed before inline comment and closing brace",
    language: "javascript",
    oldText: ["const opts = {", "  retries: 3,", "  timeout: 1000, // ms", "};", ""].join("\n"),
    newText: ["const opts = {", "  retries: 3,", "  timeout: 1000 // ms", "};", ""].join("\n"),
    expectedFormattingOnly: true,
  },
  {
    name: "TSX component attributes reflowed across lines",
    language: "tsx",
    oldText: [
      "export const View = () => (",
      '  <Button label="Save" disabled={false} onClick={save} />',
      ");",
      "",
    ].join("\n"),
    newText: [
      "export const View = () => (",
      "  <Button",
      '    label="Save"',
      "    disabled={false}",
      "    onClick={save}",
      "  />",
      ");",
      "",
    ].join("\n"),
    expectedFormattingOnly: true,
  },
  {
    name: "JSON object reflowed from single line to multi-line",
    language: "json",
    oldText: '{\n  "name": "purr",\n  "scripts": { "test": "bun test", "lint": "oxlint" }\n}\n',
    newText: [
      "{",
      '  "name": "purr",',
      '  "scripts": {',
      '    "test": "bun test",',
      '    "lint": "oxlint"',
      "  }",
      "}",
      "",
    ].join("\n"),
    expectedFormattingOnly: true,
  },
  // TSX <T,> -> <T>
  {
    name: "TSX generic trailing comma <T,> -> <T> rejected",
    language: "tsx",
    oldText: "const f = <T,>(x: T) => x;\n",
    newText: "const f = <T>(x: T) => x;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "TSX multi-line generic trailing comma <\\n T,\\n> -> <T> rejected",
    language: "tsx",
    oldText: "const f = <\n  T,\n>(x: T) => x;\n",
    newText: "const f = <T>(x: T) => x;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "TypeScript (non-TSX) generic trailing comma <T,> -> <T> accepted",
    language: "typescript",
    oldText: "const f = <T,>(x: T) => x;\n",
    newText: "const f = <T>(x: T) => x;\n",
    expectedFormattingOnly: true,
  },
  // Trailing comma after rest element
  {
    name: "rest parameter trailing comma rejected",
    language: "javascript",
    oldText: "function f(a, ...b) {}\n",
    newText: "function f(a, ...b,) {}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "array rest pattern trailing comma rejected",
    language: "javascript",
    oldText: "const [a, ...b] = c;\n",
    newText: "const [a, ...b,] = c;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "object rest pattern trailing comma rejected",
    language: "javascript",
    oldText: "const { a, ...b } = c;\n",
    newText: "const { a, ...b, } = c;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "arrow rest parameter trailing comma rejected",
    language: "javascript",
    oldText: "const f = (a, ...b) => 1;\n",
    newText: "const f = (a, ...b,) => 1;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "spread element in call arguments trailing comma accepted",
    language: "javascript",
    oldText: "f(a, ...b);\n",
    newText: "f(a, ...b,);\n",
    expectedFormattingOnly: true,
  },
  {
    name: "TypeScript rest tuple type trailing comma rejected",
    language: "typescript",
    oldText: "type A = [B, ...C[]];\n",
    newText: "type A = [B, ...C[],];\n",
    expectedFormattingOnly: false,
  },
  // Line-scoped directive comments
  {
    name: "@ts-expect-error before wrapped call rejected",
    language: "typescript",
    oldText: "// @ts-expect-error\nfoo(badArg, other);\nkeep();\n",
    newText: "// @ts-expect-error\nfoo(\n  badArg,\n  other,\n);\nkeep();\n",
    expectedFormattingOnly: false,
  },
  {
    name: "eslint-disable-line inside wrapped block rejected",
    language: "typescript",
    oldText: "foo(a, b); // eslint-disable-line no-x\n",
    newText: "foo(\n  a,\n  b,\n); // eslint-disable-line no-x\n",
    expectedFormattingOnly: false,
  },
  {
    name: "biome-ignore before wrapped call rejected",
    language: "typescript",
    oldText: "// biome-ignore lint/suspicious/noExplicitAny: legacy\nfoo(badArg, other);\n",
    newText:
      "// biome-ignore lint/suspicious/noExplicitAny: legacy\nfoo(\n  badArg,\n  other,\n);\n",
    expectedFormattingOnly: false,
  },
  {
    name: "prettier-ignore before wrapped array rejected",
    language: "typescript",
    oldText: "// prettier-ignore\nconst m = [1,0,\n  0,1];\n",
    newText: "// prettier-ignore\nconst m = [1, 0, 0, 1];\n",
    expectedFormattingOnly: false,
  },
  // Keyword and => newline sensitivity
  {
    name: "ASI case rejected: return\\n  x; -> return x;",
    language: "typescript",
    oldText: ["export function compute(x: number) {", "  return", "    x;", "}", ""].join("\n"),
    newText: ["export function compute(x: number) {", "  return x;", "}", ""].join("\n"),
    expectedFormattingOnly: false,
  },
  {
    name: "ASI case with array expression and no semicolons rejected: return\\n  [a, b] -> return [a, b]",
    language: "javascript",
    oldText: ["function pair(a, b) {", "  return", "    [a, b]", "}", ""].join("\n"),
    newText: ["function pair(a, b) {", "  return [a, b]", "}", ""].join("\n"),
    expectedFormattingOnly: false,
  },
  {
    name: "accessor\\n x = 1 -> accessor x = 1 rejected",
    language: "typescript",
    oldText: "class A {\n  accessor\n  x = 1;\n}\n",
    newText: "class A {\n  accessor x = 1;\n}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "using\\n x = y -> using x = y rejected",
    language: "typescript",
    oldText: "function f() {\n  using\n  x = y;\n}\n",
    newText: "function f() {\n  using x = y;\n}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "await using\\n x = y -> await using x = y rejected",
    language: "typescript",
    oldText: "async function f() {\n  await using\n  x = y;\n}\n",
    newText: "async function f() {\n  await using x = y;\n}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "line break before => rejected",
    language: "javascript",
    oldText: "const f = (a) => a;\n",
    newText: "const f = (a)\n  => a;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "async\\n (x) => x rejected",
    language: "javascript",
    oldText: "const h = async\n  (x) => x;\n",
    newText: "const h = async (x) => x;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "object method async\\n a() {} rejected",
    language: "javascript",
    oldText: "const o = {\n  async\n  a() {}\n};\n",
    newText: "const o = {\n  async a() {}\n};\n",
    expectedFormattingOnly: false,
  },
  {
    name: "abstract\\n class A {} rejected",
    language: "typescript",
    oldText: "abstract\nclass A {}\n",
    newText: "abstract class A {}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "interface\\n A {} rejected",
    language: "typescript",
    oldText: "interface\nA {}\n",
    newText: "interface A {}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "abstract\\n foo(): void rejected",
    language: "typescript",
    oldText: "abstract class A {\n  abstract\n  foo(): void;\n}\n",
    newText: "abstract class A {\n  abstract foo(): void;\n}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "asserts\\n x rejected",
    language: "typescript",
    oldText: "function f(x: any): asserts\n  x {}\n",
    newText: "function f(x: any): asserts x {}\n",
    expectedFormattingOnly: false,
  },
  // Exotic whitespace
  {
    name: "U+2028 line separator after return rejected",
    language: "typescript",
    oldText: "function f() {\n  return x;\n}\n",
    newText: "function f() {\n  return\u2028 x;\n}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "NBSP in code rejected",
    language: "typescript",
    oldText: "const z = a + b;\n",
    newText: "const z = a +\u00a0b;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "ideographic space U+3000 rejected",
    language: "tsx",
    oldText: "const z = (\n  <p>\n    {a}\n    {b}\n  </p>\n);\n",
    newText: "const z = (\n  <p>\n    {a}\n\u3000{b}\n  </p>\n);\n",
    expectedFormattingOnly: false,
  },
  {
    name: "BOM U+FEFF added rejected",
    language: "typescript",
    oldText: "const a = 1;\n",
    newText: "\ufeffconst a = 1;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "form feed \\f rejected",
    language: "tsx",
    oldText: "const z = <p>{a} {b}</p>;\n",
    newText: "const z = <p>{a}\f{b}</p>;\n",
    expectedFormattingOnly: false,
  },
  // Mutant killers for parentType, localAncestors, closing-bracket, JSON comma, MISSING, long line
  {
    name: "single-hole sparse array [,] -> [] rejected",
    language: "javascript",
    oldText: "const arr = [,];\n",
    newText: "const arr = [];\n",
    expectedFormattingOnly: false,
  },
  {
    name: "parentType difference without keywords rejected (a\\n !b vs a!\\n b)",
    language: "typescript",
    oldText: "function f() {\n  a\n  !b;\n}\n",
    newText: "function f() {\n  a!\n  b;\n}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "localAncestors difference with identical leaf parentType rejected ([a]++\\n ~[b] vs [a]\\n ++~[b])",
    language: "typescript",
    oldText: "function f() {\n  [a]++\n  ~[b];\n}\n",
    newText: "function f() {\n  [a]\n  ++~[b];\n}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "straddling block comment across block start boundary rejected",
    language: "typescript",
    oldText: "a(); /*\n  hello\n*/ b(c, d);\n",
    newText: "a(); /*\n  hello\n*/ b(\n  c,\n  d,\n);\n",
    expectedFormattingOnly: false,
  },
  {
    name: "non-trailing comma before property signature (not closing bracket) rejected",
    language: "typescript",
    oldText: "interface A {\n  a: 1,\n  b: 2\n}\n",
    newText: "interface A {\n  a: 1\n  b: 2\n}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "JSON trailing comma rejected",
    language: "json",
    oldText: '{\n  "a": 1\n}\n',
    newText: '{\n  "a": 1,\n}\n',
    expectedFormattingOnly: false,
  },
  {
    name: "MISSING node without ERROR node in block range rejected",
    language: "typescript",
    oldText: "function f() {\n  const x = 1;\n",
    newText: "function f() {\n    const x = 1;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "line exceeding MAX_HIGHLIGHT_LINE rejected",
    language: "typescript",
    oldText: `const longStr = "${"a".repeat(MAX_HIGHLIGHT_LINE + 50)}";\n`,
    newText: `  const longStr = "${"a".repeat(MAX_HIGHLIGHT_LINE + 50)}";\n`,
    expectedFormattingOnly: false,
  },
  {
    name: "quote-style change rejected: single quotes -> double quotes",
    language: "typescript",
    oldText: "export const greeting = 'hello';\n",
    newText: 'export const greeting = "hello";\n',
    expectedFormattingOnly: false,
  },
  {
    name: "semicolon change rejected: semicolon added",
    language: "typescript",
    oldText: "export const value = 42\n",
    newText: "export const value = 42;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "token value change rejected",
    language: "typescript",
    oldText: "export const count = 1;\n",
    newText: "export const count = 2;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "sparse array elision change rejected: [1, ,] -> [1,]",
    language: "javascript",
    oldText: "const arr = [1, ,];\n",
    newText: "const arr = [1,];\n",
    expectedFormattingOnly: false,
  },
  {
    name: "comment text change rejected",
    language: "typescript",
    oldText: "// old comment\nexport const x = 1;\n",
    newText: "// new comment\nexport const x = 1;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "multiline template literal internal whitespace change rejected",
    language: "typescript",
    oldText: ["const msg = `hello", "  world`;", ""].join("\n"),
    newText: ["const msg = `hello", "    world`;", ""].join("\n"),
    expectedFormattingOnly: false,
  },
  {
    name: "multiline template literal blank line added (0-length old side straddled) rejected",
    language: "typescript",
    oldText: ["const msg = `hello", "  world`;", ""].join("\n"),
    newText: ["const msg = `hello", "", "  world`;", ""].join("\n"),
    expectedFormattingOnly: false,
  },
  {
    name: "ERROR node in block range rejected",
    language: "typescript",
    oldText: ["export function broken() {", "  const x = { a: 1 b: 2 };", "}", ""].join("\n"),
    newText: ["export function broken() {", "  const x = {", "    a: 1 b: 2", "  };", "}", ""].join(
      "\n",
    ),
    expectedFormattingOnly: false,
  },
  // Long-line blanked delimiters & decorated rest parameters
  {
    name: "long template literal delimiters (> MAX_HIGHLIGHT_LINE) rejected in TypeScript",
    language: "typescript",
    oldText: `const x = \`${"x".repeat(2100)}\nfoo(a, b)\n${"x".repeat(2100)}\`;\n`,
    newText: `const x = \`${"x".repeat(2100)}\nfoo(\n a,\n b,\n)\n${"x".repeat(2100)}\`;\n`,
    expectedFormattingOnly: false,
  },
  {
    name: "long multiline comment delimiters (> MAX_HIGHLIGHT_LINE) rejected in TypeScript",
    language: "typescript",
    oldText: `/* ${"x".repeat(2100)}\nfoo(a, b)\n${"x".repeat(2100)} */\n`,
    newText: `/* ${"x".repeat(2100)}\nfoo(\n a,\n b,\n)\n${"x".repeat(2100)} */\n`,
    expectedFormattingOnly: false,
  },
  {
    name: "oversized final template delimiter without trailing newline rejected",
    language: "typescript",
    oldText: `const s=\`a\nfoo(a,b)\n${"x".repeat(2100)}\`;`,
    newText: `const s=\`a\nfoo(\na,b,\n)\n${"x".repeat(2100)}\`;`,
    expectedFormattingOnly: false,
  },
  {
    name: "oversized final block comment delimiter without trailing newline rejected",
    language: "typescript",
    oldText: `/*a\nfoo(a,b)\n${"x".repeat(2100)}*/`,
    newText: `/*a\nfoo(\na,b,\n)\n${"x".repeat(2100)}*/`,
    expectedFormattingOnly: false,
  },
  {
    name: "decorated rest parameter trailing comma rejected in TypeScript (TS1013)",
    language: "typescript",
    oldText: "class C { f(@dec ...rest: any[]) {} }\n",
    newText: "class C { f(@dec ...rest: any[],) {} }\n",
    expectedFormattingOnly: false,
  },
  {
    name: "decorated rest parameter trailing comma rejected in TSX (TS1013)",
    language: "tsx",
    oldText: "class C { f(@dec ...rest: any[]) {} }\n",
    newText: "class C { f(@dec ...rest: any[],) {} }\n",
    expectedFormattingOnly: false,
  },
  {
    name: "decorated constructor rest parameter trailing comma rejected in TypeScript",
    language: "typescript",
    oldText: "class C { constructor(@dec ...rest: any[]) {} }\n",
    newText: "class C { constructor(@dec ...rest: any[],) {} }\n",
    expectedFormattingOnly: false,
  },
  {
    name: "rest nested destructuring trailing comma rejected",
    language: "typescript",
    oldText: "function f(...[a, b]) {}\n",
    newText: "function f(...[a, b],) {}\n",
    expectedFormattingOnly: false,
  },
  // TS1009 trailing commas in type_arguments rejected (both directions, TS & TSX)
  {
    name: "TS1009: generic call type_arguments trailing comma added rejected (TS)",
    language: "typescript",
    oldText: "declare function f<T>(): void;\nf<string>();\n",
    newText: "declare function f<T>(): void;\nf<string,>();\n",
    expectedFormattingOnly: false,
  },
  {
    name: "TS1009: generic call type_arguments trailing comma removed rejected (TS)",
    language: "typescript",
    oldText: "declare function f<T>(): void;\nf<string,>();\n",
    newText: "declare function f<T>(): void;\nf<string>();\n",
    expectedFormattingOnly: false,
  },
  {
    name: "TS1009: instantiation expression type_arguments trailing comma rejected (TS)",
    language: "typescript",
    oldText: "declare function f<T>(): void;\nconst g = f<string>;\n",
    newText: "declare function f<T>(): void;\nconst g = f<string,>;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "TS1009: type reference type_arguments trailing comma rejected (TS)",
    language: "typescript",
    oldText: "type T = Array<string>;\n",
    newText: "type T = Array<string,>;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "TS1009: heritage clause type_arguments trailing comma rejected (TSX)",
    language: "tsx",
    oldText: "interface T extends Array<string> {}\n",
    newText: "interface T extends Array<string,> {}\n",
    expectedFormattingOnly: false,
  },
  // Allowlisted trailing-comma parent node types (positive cases)
  {
    name: "allowlisted parent: object literal trailing comma accepted",
    language: "typescript",
    oldText: "const o = { a: 1, b: 2 };\n",
    newText: "const o = { a: 1, b: 2, };\n",
    expectedFormattingOnly: true,
  },
  {
    name: "allowlisted parent: array literal trailing comma accepted",
    language: "typescript",
    oldText: "const a = [1, 2];\n",
    newText: "const a = [1, 2,];\n",
    expectedFormattingOnly: true,
  },
  {
    name: "allowlisted parent: call/new arguments trailing comma accepted",
    language: "typescript",
    oldText: "const x = new Foo(a, b);\n",
    newText: "const x = new Foo(a, b,);\n",
    expectedFormattingOnly: true,
  },
  {
    name: "allowlisted parent: formal_parameters (non-rest) trailing comma accepted",
    language: "typescript",
    oldText: "function fn(a: number, b: string) {}\n",
    newText: "function fn(a: number, b: string,) {}\n",
    expectedFormattingOnly: true,
  },
  {
    name: "allowlisted parent: object_pattern (non-rest) trailing comma accepted",
    language: "typescript",
    oldText: "const { a, b } = obj;\n",
    newText: "const { a, b, } = obj;\n",
    expectedFormattingOnly: true,
  },
  {
    name: "allowlisted parent: array_pattern (non-rest) trailing comma accepted",
    language: "typescript",
    oldText: "const [a, b] = arr;\n",
    newText: "const [a, b,] = arr;\n",
    expectedFormattingOnly: true,
  },
  {
    name: "allowlisted parent: named_imports trailing comma accepted",
    language: "typescript",
    oldText: 'import { a, b } from "mod";\n',
    newText: 'import { a, b, } from "mod";\n',
    expectedFormattingOnly: true,
  },
  {
    name: "allowlisted parent: export_clause trailing comma accepted",
    language: "typescript",
    oldText: "export { a, b };\n",
    newText: "export { a, b, };\n",
    expectedFormattingOnly: true,
  },
  {
    name: "allowlisted parent: enum_body trailing comma accepted",
    language: "typescript",
    oldText: "enum Kind { A, B }\n",
    newText: "enum Kind { A, B, }\n",
    expectedFormattingOnly: true,
  },
  {
    name: "allowlisted parent: object_type trailing comma accepted",
    language: "typescript",
    oldText: "type Obj = {\n  a: number,\n  b: string\n};\n",
    newText: "type Obj = {\n  a: number,\n  b: string,\n};\n",
    expectedFormattingOnly: true,
  },
  {
    name: "allowlisted parent: interface_body trailing comma accepted",
    language: "typescript",
    oldText: "interface Box {\n  a: number,\n  b: string\n}\n",
    newText: "interface Box {\n  a: number,\n  b: string,\n}\n",
    expectedFormattingOnly: true,
  },
  {
    name: "allowlisted parent: tuple_type (without trailing rest) trailing comma accepted",
    language: "typescript",
    oldText: "type Pair = [number, string];\n",
    newText: "type Pair = [number, string,];\n",
    expectedFormattingOnly: true,
  },
  // Mapped types inside object_type reject trailing commas (TS1005), while ordinary object_type stays accepted
  {
    name: "TS1005: mapped type trailing comma rejected in TypeScript",
    language: "typescript",
    oldText: 'type T = { [P in "a"]: number };\n',
    newText: 'type T = { [P in "a"]: number, };\n',
    expectedFormattingOnly: false,
  },
  {
    name: "TS1005: readonly optional mapped type trailing comma rejected in TSX",
    language: "tsx",
    oldText: 'type T = { readonly [P in "a"]?: number };\n',
    newText: 'type T = { readonly [P in "a"]?: number, };\n',
    expectedFormattingOnly: false,
  },
  {
    name: "TS1005: key-remapped mapped type trailing comma rejected",
    language: "typescript",
    oldText: 'type T = { [P in "a" as `pre_${P}`]: number };\n',
    newText: 'type T = { [P in "a" as `pre_${P}`]: number, };\n',
    expectedFormattingOnly: false,
  },
  {
    name: "TS1005: nested mapped type trailing comma rejected",
    language: "typescript",
    oldText: 'type T = { box: { [P in "a"]: number } };\n',
    newText: 'type T = { box: { [P in "a"]: number, } };\n',
    expectedFormattingOnly: false,
  },
  {
    name: "ordinary object_type inside mapped type value trailing comma accepted",
    language: "typescript",
    oldText: 'type T = { [P in "a"]: { x: number } };\n',
    newText: 'type T = { [P in "a"]: { x: number, } };\n',
    expectedFormattingOnly: true,
  },
  {
    name: "ordinary outer object_type containing mapped type property trailing comma accepted",
    language: "typescript",
    oldText: 'type T = { box: { [P in "a"]: number } };\n',
    newText: 'type T = { box: { [P in "a"]: number }, };\n',
    expectedFormattingOnly: true,
  },
  // Java (§2)
  {
    name: "Java: array_initializer and enum_body reflowed with trailing commas added",
    language: "java",
    oldText: [
      "enum Role { ADMIN, USER }",
      "class Config {",
      "  int[] values = { 1, 2, 3 };",
      "}",
      "",
    ].join("\n"),
    newText: [
      "enum Role {",
      "  ADMIN,",
      "  USER,",
      "}",
      "class Config {",
      "  int[] values = {",
      "    1,",
      "    2,",
      "    3,",
      "  };",
      "}",
      "",
    ].join("\n"),
    expectedFormattingOnly: true,
  },
  {
    name: "Java near-miss: token changed in array_initializer rejected",
    language: "java",
    oldText: "class Config { int[] values = { 1, 2, 3 }; }\n",
    newText: "class Config { int[] values = { 1, 2, 4, }; }\n",
    expectedFormattingOnly: false,
  },
  {
    name: "Java near-miss: empty array_initializer comma { } -> { , } rejected",
    language: "java",
    oldText: "class Config { int[] values = {}; }\n",
    newText: "class Config { int[] values = {,}; }\n",
    expectedFormattingOnly: false,
  },
  {
    name: "Java near-miss: trailing comma in method invocation argument_list rejected",
    language: "java",
    oldText: "class Config { void run() { send(a, b); } }\n",
    newText: "class Config { void run() { send(a, b,); } }\n",
    expectedFormattingOnly: false,
  },
  // C# (§2)
  {
    name: "C#: initializer_expression and enum_member_declaration_list reflowed with trailing commas added",
    language: "csharp",
    oldText: [
      "enum Role { Admin, User }",
      "class Config {",
      "  int[] values = new int[] { 1, 2, 3 };",
      "}",
      "",
    ].join("\n"),
    newText: [
      "enum Role {",
      "  Admin,",
      "  User,",
      "}",
      "class Config {",
      "  int[] values = new int[] {",
      "    1,",
      "    2,",
      "    3,",
      "  };",
      "}",
      "",
    ].join("\n"),
    expectedFormattingOnly: true,
  },
  {
    name: "C# near-miss: comma inside array_rank_specifier (int[] vs int[,]) rejected",
    language: "csharp",
    oldText: "class Config { int[] grid; }\n",
    newText: "class Config { int[,] grid; }\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C# near-miss: token changed in initializer_expression rejected",
    language: "csharp",
    oldText: "class Config { int[] values = new int[] { 1, 2, 3 }; }\n",
    newText: "class Config { int[] values = new int[] { 1, 2, 4, }; }\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C# near-miss: trailing comma in method invocation argument_list rejected",
    language: "csharp",
    oldText: "class Config { void Run() { Send(a, b); } }\n",
    newText: "class Config { void Run() { Send(a, b,); } }\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C# near-miss: multi-line #if A &&\\n B preprocessor directive rejected",
    language: "csharp",
    oldText: "#if A &&\n  B\nclass Config {}\n#endif\n",
    newText: "#if A && B\nclass Config {}\n#endif\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C# near-miss: multi-line #define\\n DEBUG preprocessor directive rejected",
    language: "csharp",
    oldText: "#define\n  DEBUG\nclass Config {}\n",
    newText: "#define DEBUG\nclass Config {}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C# near-miss: multi-line #nullable\\n enable preprocessor directive rejected",
    language: "csharp",
    oldText: "#nullable\n  enable\nclass Config {}\n",
    newText: "#nullable enable\nclass Config {}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C# near-miss: #pragma line immediately preceding reflowed code rejected",
    language: "csharp",
    oldText:
      "class Config {\n  #pragma warning disable CS0168\n  int[] a = new int[] { 1, 2 };\n}\n",
    newText:
      "class Config {\n  #pragma warning disable CS0168\n  int[] a = new int[] {\n    1,\n    2,\n  };\n}\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C# near-miss: #pragma line immediately following reflowed code rejected",
    language: "csharp",
    oldText:
      "class Config {\n  int[] a = new int[] { 1, 2 };\n  #pragma warning restore CS0168\n}\n",
    newText:
      "class Config {\n  int[] a = new int[] {\n    1,\n    2,\n  };\n  #pragma warning restore CS0168\n}\n",
    expectedFormattingOnly: false,
  },
  // C (§2)
  {
    name: "C: initializer_list and enumerator_list reflowed with trailing commas added",
    language: "c",
    oldText: ["enum Role { ADMIN, USER };", "int values[] = { 1, 2, 3 };", ""].join("\n"),
    newText: [
      "enum Role {",
      "  ADMIN,",
      "  USER,",
      "};",
      "int values[] = {",
      "  1,",
      "  2,",
      "  3,",
      "};",
      "",
    ].join("\n"),
    expectedFormattingOnly: true,
  },
  {
    name: "C near-miss: token changed in initializer_list rejected",
    language: "c",
    oldText: "int values[] = { 1, 2, 3 };\n",
    newText: "int values[] = { 1, 2, 4, };\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C near-miss: trailing comma in call argument_list rejected",
    language: "c",
    oldText: "void run(void) { send(a, b); }\n",
    newText: "void run(void) { send(a, b,); }\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C near-miss: block touching preproc_def (#define) rejected",
    language: "c",
    oldText: "#define PAIR(a, b) { a, b }\n",
    newText: "#define PAIR(a, b) { a, b, }\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C near-miss: block inside preproc_ifdef (#ifdef) rejected",
    language: "c",
    oldText: "#ifdef ENABLED\nint values[] = { 1, 2 };\n#endif\n",
    newText: "#ifdef ENABLED\nint values[] = {\n  1,\n  2,\n};\n#endif\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C near-miss: block with line ending in backslash rejected",
    language: "c",
    oldText: "int x = 1 + \\\n  2;\n",
    newText: "int x = 1 + 2;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C near-miss: block immediately following line-continuation comment ending in backslash rejected",
    language: "c",
    oldText: "// spliced comment \\\nint values[] = { 1, 2 };\n",
    newText: "// spliced comment \\\nint values[] = {\n  1,\n  2,\n};\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C near-miss: line-continuation comment with trailing spaces after backslash rejected",
    language: "c",
    oldText: "// comment \\   \nint values[] = { 1, 2 };\n",
    newText: "// comment \\   \nint values[] = {\n  1,\n  2,\n};\n",
    expectedFormattingOnly: false,
  },
  // C++ (§2)
  {
    name: "C++: enumerator_list and initializer_list reflowed with trailing commas added",
    language: "cpp",
    oldText: ["enum class Role { Admin, User };", "int values[] = { 1, 2, 3 };", ""].join("\n"),
    newText: [
      "enum class Role {",
      "  Admin,",
      "  User,",
      "};",
      "int values[] = {",
      "  1,",
      "  2,",
      "  3,",
      "};",
      "",
    ].join("\n"),
    expectedFormattingOnly: true,
  },
  {
    name: 'C++ near-miss: user-defined literal operator"" _km vs operator""_km rejected',
    language: "cpp",
    oldText: 'long double operator"" _km(long double x);\n',
    newText: 'long double operator""_km(long double x);\n',
    expectedFormattingOnly: false,
  },
  {
    name: "C++ near-miss: line-continuation comment with trailing tab after backslash rejected",
    language: "cpp",
    oldText: "// comment \\\t\nint values[] = { 1, 2 };\n",
    newText: "// comment \\\t\nint values[] = {\n  1,\n  2,\n};\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C++ near-miss: token changed in enumerator_list rejected",
    language: "cpp",
    oldText: "enum class Role { Admin, User };\n",
    newText: "enum class Role { Admin, Guest, };\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C++ near-miss: trailing comma in template_argument_list rejected",
    language: "cpp",
    oldText: "using T = Pair<int, double>;\n",
    newText: "using T = Pair<int, double,>;\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C++ near-miss: block touching preproc_ifdef (#ifdef) rejected",
    language: "cpp",
    oldText: "#ifdef ENABLED\nenum class Role { Admin, User };\n#endif\n",
    newText: "#ifdef ENABLED\nenum class Role {\n  Admin,\n  User,\n};\n#endif\n",
    expectedFormattingOnly: false,
  },
  {
    name: "C++ near-miss: block with line ending in backslash rejected",
    language: "cpp",
    oldText: "int x = 1 + \\\n  2;\n",
    newText: "int x = 1 + 2;\n",
    expectedFormattingOnly: false,
  },
];

void test("formatting-only table tests from real git diff hunks (§6)", async (t) => {
  const scratchDir = tmpDir(t, "purr-fmt-classify-git-");

  for (const tc of TABLE_CASES) {
    const hunks = gitHunks(scratchDir, tc.oldText, tc.newText, false);
    const blocks = extractChangeBlocks(hunks);
    assert.ok(blocks.length >= 1, `expected >= 1 change block for case: ${tc.name}`);

    const formattingOnlyRuns = await engine.classifyFormatting(
      tc.oldText,
      tc.newText,
      tc.language,
      blocks,
    );
    assert.ok(formattingOnlyRuns !== null, `expected non-null result for ${tc.name}`);

    if (tc.expectedFormattingOnly) {
      assert.deepEqual(
        formattingOnlyRuns,
        blocks,
        `expected block to be classified formatting-only: ${tc.name}`,
      );
      assert.equal(
        hunks.every((h) => isFormattingOnlyHunk(h.lines, formattingOnlyRuns)),
        true,
        `expected isFormattingOnlyHunk=true for: ${tc.name}`,
      );
    } else {
      assert.deepEqual(
        formattingOnlyRuns,
        [],
        `expected block to be rejected as not formatting-only: ${tc.name}`,
      );
      assert.equal(
        hunks.some((h) => isFormattingOnlyHunk(h.lines, formattingOnlyRuns)),
        false,
        `expected isFormattingOnlyHunk=false for: ${tc.name}`,
      );
    }
  }
});

void test("lone CR in block text is rejected as exotic whitespace", async () => {
  const oldText = "function f() {\n  return x;\n}\n";
  const newText = "function f() {\n  return\r  x;\n}\n";
  const runs: LineRun[] = [{ oldStart: 2, oldEnd: 2, newStart: 2, newEnd: 2 }];
  const res = await engine.classifyFormatting(oldText, newText, "typescript", runs);
  assert.deepEqual(res, []);
});

void test("per-change-block classification inside a multi-block hunk: only the formatting-only block is returned", async (t) => {
  const scratchDir = tmpDir(t, "purr-fmt-multiblock-");
  const oldText = [
    "export class ReviewScheduler {", // 1
    "  snapshot() {", // 2
    "    const cfg = {", // 3
    "      a: 1,", // 4
    "      b: 2,", // 5
    "    };", // 6
    "    const unchanged = cfg.a;", // 7
    "    return unchanged + 1;", // 8
    "  }", // 9
    "}", // 10
    "",
  ].join("\n");

  const newText = [
    "export class ReviewScheduler {", // 1
    "  snapshot() {", // 2
    "    const cfg = { a: 1, b: 2 };", // 3
    "    const unchanged = cfg.a;", // 4
    "    return unchanged + 2;", // 5
    "  }", // 6
    "}", // 7
    "",
  ].join("\n");

  const hunks = gitHunks(scratchDir, oldText, newText, false);
  assert.equal(hunks.length, 1);
  const multiBlockHunk = hunks[0]!;

  const blocks = extractChangeBlocks([multiBlockHunk]);
  assert.deepEqual(blocks, [
    { oldStart: 3, oldEnd: 6, newStart: 3, newEnd: 3 },
    { oldStart: 8, oldEnd: 8, newStart: 5, newEnd: 5 },
  ]);

  const formattingOnlyRuns = await engine.classifyFormatting(
    oldText,
    newText,
    "typescript",
    blocks,
  );
  assert.deepEqual(formattingOnlyRuns, [{ oldStart: 3, oldEnd: 6, newStart: 3, newEnd: 3 }]);

  // The combined hunk has a non-formatting change block, so isFormattingOnlyHunk is false
  assert.equal(isFormattingOnlyHunk(multiBlockHunk.lines, formattingOnlyRuns ?? []), false);

  // A hunk containing only the first block IS formatting-only
  const firstBlockOnlyHunk: DiffHunk = {
    header: multiBlockHunk.header,
    oldStart: multiBlockHunk.oldStart,
    newStart: multiBlockHunk.newStart,
    lines: multiBlockHunk.lines.slice(0, 7),
  };
  assert.equal(isFormattingOnlyHunk(firstBlockOnlyHunk.lines, formattingOnlyRuns ?? []), true);
});

void test("Python and other non-allowlisted languages return null from engine.classifyFormatting", async () => {
  assert.equal(isFormattingLanguage("typescript"), true);
  assert.equal(isFormattingLanguage("tsx"), true);
  assert.equal(isFormattingLanguage("javascript"), true);
  assert.equal(isFormattingLanguage("json"), true);
  assert.equal(isFormattingLanguage("python"), false);
  assert.equal(isFormattingLanguage("rust"), false);
  assert.equal(isFormattingLanguage("go"), false);
  assert.equal(isFormattingLanguage("yaml"), false);
  assert.equal(isFormattingLanguage(null), false);

  const pyOld = "def run():\n    return 1\n";
  const pyNew = "def run():\n        return 1\n";
  const pyRuns: LineRun[] = [{ oldStart: 2, oldEnd: 2, newStart: 2, newEnd: 2 }];
  assert.equal(await engine.classifyFormatting(pyOld, pyNew, "python", pyRuns), null);

  // JSON grammar never ignores a trailing comma even if a tree node has no error flag
  assert.deepEqual(
    classifyFormattingRuns(
      "[1,]",
      makeSyntheticTreeWithParentType("array", true),
      "[1]",
      makeSyntheticTreeWithParentType("array", false),
      "json",
      [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }],
    ),
    [],
  );

  // Unknown parent node type is never tolerated by the trailing-comma allowlist
  assert.deepEqual(
    classifyFormattingRuns(
      "[1,]",
      makeSyntheticTreeWithParentType("unknown_custom_parent", true),
      "[1]",
      makeSyntheticTreeWithParentType("unknown_custom_parent", false),
      "typescript",
      [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }],
    ),
    [],
  );

  // Scattered runs scale linearly via indexed leaves / range-searched children
  for (const count of [200, 400, 800]) {
    const oldLines = Array.from({ length: count }, (_, i) => `f(${i});`).join("\n");
    const newLines = Array.from({ length: count }, (_, i) => `${i % 2 ? "" : "  "}f(${i});`).join(
      "\n",
    );
    const runs = Array.from({ length: count / 2 }, (_, i) => ({
      oldStart: i * 2 + 1,
      oldEnd: i * 2 + 1,
      newStart: i * 2 + 1,
      newEnd: i * 2 + 1,
    }));
    const t0 = performance.now();
    const fo = await engine.classifyFormatting(oldLines, newLines, "typescript", runs);
    const elapsedMs = performance.now() - t0;
    assert.equal(fo?.length, runs.length);
    assert.ok(
      elapsedMs < 200,
      `expected ${count}-line scattered classification < 200ms, got ${Math.round(elapsedMs)}ms`,
    );
  }
});

void test("table-driven brace languages, coverage check invariant, and separator mutation verification (§2)", async (t) => {
  const scratchDir = tmpDir(t, "purr-fmt-table-mutate-");

  // 1. Newly added brace languages are enabled; excluded grammars (including CSS and SCSS) stay disabled
  for (const lang of ["java", "csharp", "c", "cpp"]) {
    assert.equal(isFormattingLanguage(lang), true, `expected ${lang} to be enabled`);
  }
  for (const lang of ["css", "scss", "yaml", "python", "go", "rust", "ruby", "kotlin"]) {
    assert.equal(isFormattingLanguage(lang), false, `expected ${lang} to be excluded`);
  }
  const cssRuns: LineRun[] = [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 3 }];
  assert.equal(
    await engine.classifyFormatting(
      ".card { color: red; }\n",
      ".card {\n  color: red;\n}\n",
      "css",
      cssRuns,
    ),
    null,
  );
  assert.equal(
    await engine.classifyFormatting(
      ".card { color: $primary; }\n",
      ".card {\n  color: $primary;\n}\n",
      "scss",
      cssRuns,
    ),
    null,
  );

  // 2. Universal coverage check: any non-whitespace character in the block not covered by a visited
  //    leaf (or ignored optional separator) causes immediate rejection (e.g. hidden scanner text).
  // Uncovered non-whitespace after '|' ("| hidden_a" vs "| hidden_b") is rejected by the coverage check
  assert.deepEqual(
    classifyFormattingRuns(
      "| hidden_a",
      makePartiallyCoveredTree("| hidden_a"),
      "| hidden_b",
      makePartiallyCoveredTree("| hidden_b"),
      "typescript",
      [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }],
    ),
    [],
  );

  // When only ASCII whitespace follows '|', the coverage check passes
  assert.deepEqual(
    classifyFormattingRuns(
      "| ",
      makePartiallyCoveredTree("| "),
      "|   ",
      makePartiallyCoveredTree("|   "),
      "typescript",
      [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }],
    ),
    [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }],
  );

  // 3. Ancestor chain extends up to the first ancestor strictly containing the block (not truncated at blockStart)
  const ancOld = "function f() {\n  return x +\n    [b];\n}\n";
  const ancNew = "function f() {\n  throw x +\n    [b];\n}\n";
  const ancRun: LineRun[] = [{ oldStart: 3, oldEnd: 3, newStart: 3, newEnd: 3 }];
  assert.deepEqual(await engine.classifyFormatting(ancOld, ancNew, "typescript", ancRun), []);

  // 4. Mutation-verify the table: removing any entry's optionalSeparators rule
  //    MUST make its positive fixture fail
  const positiveFixturesByGrammar: Record<
    Exclude<FormattingGrammarId, "json">,
    { oldText: string; newText: string }
  > = {
    typescript: {
      oldText: "export const items = [\n  firstItem,\n  secondItem\n];\n",
      newText: "export const items = [\n  firstItem,\n  secondItem,\n];\n",
    },
    tsx: {
      oldText: "export const items = [\n  firstItem,\n  secondItem\n];\n",
      newText: "export const items = [\n  firstItem,\n  secondItem,\n];\n",
    },
    javascript: {
      oldText: "const opts = {\n  retries: 3,\n  timeout: 1000\n};\n",
      newText: "const opts = {\n  retries: 3,\n  timeout: 1000,\n};\n",
    },
    java: {
      oldText: "class Config { int[] values = { 1, 2, 3 }; }\n",
      newText: "class Config {\n  int[] values = {\n    1,\n    2,\n    3,\n  };\n}\n",
    },
    csharp: {
      oldText: "class Config { int[] values = new int[] { 1, 2, 3 }; }\n",
      newText: "class Config {\n  int[] values = new int[] {\n    1,\n    2,\n    3,\n  };\n}\n",
    },
    c: {
      oldText: "int values[] = { 1, 2, 3 };\n",
      newText: "int values[] = {\n  1,\n  2,\n  3,\n};\n",
    },
    cpp: {
      oldText: "enum class Role { Admin, User };\n",
      newText: "enum class Role {\n  Admin,\n  User,\n};\n",
    },
  };

  const separatorGrammars: readonly Exclude<FormattingGrammarId, "json">[] = [
    "typescript",
    "tsx",
    "javascript",
    "java",
    "csharp",
    "c",
    "cpp",
  ];
  for (const grammarId of separatorGrammars) {
    const fixture = positiveFixturesByGrammar[grammarId];
    const blocks = extractChangeBlocks(gitHunks(scratchDir, fixture.oldText, fixture.newText));
    assert.ok(blocks.length >= 1);

    const withRule = await engine.classifyFormatting(
      fixture.oldText,
      fixture.newText,
      grammarId,
      blocks,
    );
    assert.deepEqual(
      withRule,
      blocks,
      `expected positive fixture for ${grammarId} to pass with its optionalSeparators rule`,
    );

    const originalEntry: FormattingGrammarEntry = FORMATTING_GRAMMARS[grammarId];
    FORMATTING_GRAMMARS[grammarId] = { ...originalEntry, optionalSeparators: [] };
    try {
      const withoutRule = await engine.classifyFormatting(
        fixture.oldText,
        fixture.newText,
        grammarId,
        blocks,
      );
      assert.deepEqual(
        withoutRule,
        [],
        `removing optionalSeparators from ${grammarId} must make its positive fixture fail`,
      );
    } finally {
      FORMATTING_GRAMMARS[grammarId] = originalEntry;
    }
  }

  // 5. Mutation-verify strictAdjacencyParents and C# preproc_ rejection
  const origCpp = FORMATTING_GRAMMARS.cpp;
  const udlOld = 'long double operator"" _km(long double x);\n';
  const udlNew = 'long double operator""_km(long double x);\n';
  const udlRun: LineRun[] = [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }];
  assert.deepEqual(await engine.classifyFormatting(udlOld, udlNew, "cpp", udlRun), []);
  FORMATTING_GRAMMARS.cpp = { ...origCpp, strictAdjacencyParents: [] };
  try {
    assert.deepEqual(
      await engine.classifyFormatting(udlOld, udlNew, "cpp", udlRun),
      udlRun,
      'removing strictAdjacencyParents from cpp must fail by accepting operator"" _km vs operator""_km',
    );
  } finally {
    FORMATTING_GRAMMARS.cpp = origCpp;
  }

  const origCsharp = FORMATTING_GRAMMARS.csharp;
  const pragmaOld =
    "class Config {\n  #pragma warning disable CS0168\n  int[] a = new int[] { 1, 2 };\n}\n";
  const pragmaNew =
    "class Config {\n  #pragma warning disable CS0168\n  int[] a = new int[] {\n    1,\n    2,\n  };\n}\n";
  const pragmaBlocks = extractChangeBlocks(gitHunks(scratchDir, pragmaOld, pragmaNew));
  assert.deepEqual(
    await engine.classifyFormatting(pragmaOld, pragmaNew, "csharp", pragmaBlocks),
    [],
  );
  FORMATTING_GRAMMARS.csharp = { ...origCsharp, rejectIf: {} };
  try {
    assert.deepEqual(
      await engine.classifyFormatting(pragmaOld, pragmaNew, "csharp", pragmaBlocks),
      pragmaBlocks,
      "removing forbidNodePrefix from csharp must fail by accepting reflow next to #pragma",
    );
  } finally {
    FORMATTING_GRAMMARS.csharp = origCsharp;
  }
});
