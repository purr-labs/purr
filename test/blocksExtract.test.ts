import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { MAX_BLOCK_DEPTH, MAX_BLOCKS, MAX_SYNTAX_DEPTH } from "../src/blocks/extract.ts";
import { blockQueryForGrammar, hasBlocksForLanguage } from "../src/blocks/queries.ts";
import { createEngine } from "../src/highlight/engine.ts";
import { GRAMMAR_IDS, LANGUAGE_GRAMMARS, MAX_HIGHLIGHT_LINE } from "../src/highlight/policy.ts";
import { blocksOf, engine, markedText, openerText, outlineOf } from "./helpers/blocks.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";

/** For each `else`: the block it follows, and the text of each opener skipped on the way to it. */
const followedIn = async (
  language: string,
  code: string[],
): Promise<[line: number, elseOf: number | undefined, past: string[] | undefined][]> => {
  const blocks = await blocksOf(language, code);
  assert.ok(
    blocks.every((block) => block.elseCut === undefined),
    "every chain here is complete",
  );
  return blocks
    .filter((block) => block.kind === "else")
    .map((block) => [
      block.start.line,
      block.elseOf,
      block.elsePast?.map((past) => openerText(past, code)),
    ]);
};

const nestedIfs = (depth: number): string =>
  "if (a) {\n".repeat(depth) + "go();\n" + "}\n".repeat(depth);

void test("typescript: if / else if / else are siblings that know what they follow", async () => {
  const blocks = await blocksOf("typescript", [
    "function f(a: number) {",
    "  if (a > 1) {",
    "    one();",
    "  } else if (a > 0) {",
    "    two();",
    "  } else {",
    "    three();",
    "  }",
    "}",
  ]);
  assert.equal(outlineOf(blocks), "function 1-9\n  if 2-4\n  else 4-6\n  else 6-8");
  assert.equal(blocks[2]!.elseOf, 1);
  assert.equal(blocks[3]!.elseOf, 2);
  assert.equal(blocks[0]!.named, true);
  assert.deepEqual(blocks[2]!.start, { line: 4, column: 4 });
  assert.deepEqual(blocks[2]!.openerEnd, { line: 4, column: 21 });
});

void test("an else belongs to the nearest if, also where the one around that has no braces", async () => {
  const code = ["if (a)", "  if (b) {", "    go();", "  } else {", "    stop();", "  }"];
  assert.deepEqual(await followedIn("typescript", code), [[4, 0, undefined]]);
  const within = ["if (z) {", "  go();", "} else if (a)", ...code.slice(1)];
  assert.deepEqual(await followedIn("typescript", within), [[6, 1, undefined]]);
});

void test("a multi-line opener ends at its bracket", async () => {
  const [block] = await blocksOf("typescript", "if (\n  a &&\n  b\n) {\n  go();\n}\n");
  assert.deepEqual(
    [block!.start, block!.openerEnd, block!.close],
    [{ line: 1, column: 0 }, { line: 4, column: 3 }, 6],
  );
});

void test("brackets are found after emoji, tabs and CRLF", async () => {
  const [block] = await blocksOf("typescript", 'if (x === "👩‍💻") {\r\n\tgo();\r\n}\r\n');
  assert.deepEqual(block!.marks, [
    { line: 1, column: 'if (x === "👩‍💻") '.length, length: 1 },
    { line: 3, column: 0, length: 1 },
  ]);
});

void test("callbacks: a braced body and a multi-line expression body", async () => {
  const blocks = await blocksOf("typescript", [
    "items.forEach((x) => {",
    "  use(x);",
    "});",
    "items.map((x) =>",
    "  x + 1,",
    ");",
    "items.map((x) => (",
    "  x[0]",
    "));",
    "items.map((x) => x[",
    "  0",
    "]);",
  ]);
  assert.equal(outlineOf(blocks), "callback 1-3\ncallback 4-5\ncallback 7-9\ncallback 10-12");
  assert.deepEqual(blocks[1]!.openerEnd, { line: 4, column: 16 });
  assert.equal(blocks[1]!.marks, undefined);
  assert.deepEqual(blocks[2]!.openerEnd, { line: 7, column: 16 });
  assert.equal(blocks[2]!.marks, undefined);
  assert.equal(blocks[3]!.marks, undefined);
  assert.equal(blocks[0]!.named, undefined);
});

void test("a callback that returns a literal is not bracketed by it", async () => {
  const blocks = await blocksOf("typescript", ["items.map((x) => [", "  x,", "]);"]);
  assert.equal(outlineOf(blocks), "callback 1-3\n  array 1-3");
  assert.equal(blocks[0]!.marks, undefined);
  assert.deepEqual(blocks[0]!.openerEnd, { line: 1, column: 16 });
});

void test("nested callbacks", async () => {
  const blocks = await blocksOf("typescript", [
    'describe("a", () => {',
    '  test("b", async function () {',
    "    go();",
    "  });",
    "});",
  ]);
  assert.equal(outlineOf(blocks), "namespace 1-5\n  callback 2-4");
});

void test("the callback of a suite is a namespace, however the suite is written", async () => {
  const kindOf = async (callee: string): Promise<string> => {
    const code = `${callee}("a", () => {\n  go();\n});\n`;
    return outlineOf(await blocksOf("typescript", code));
  };
  for (const callee of [
    "describe",
    "suite",
    "describe.only",
    "describe.skip",
    "suite.only",
    "describe.concurrent.only",
    "describe.each([1, 2])",
    "describe.each`a | b`",
    "describe.only.each([1, 2])",
    "describe.concurrent.only.each([1, 2])",
    "describe.skipIf(slow)",
    "test.describe",
    "test.describe.serial",
    "test.describe.serial.only",
  ]) {
    assert.equal(await kindOf(callee), "namespace 1-3", callee);
  }
  for (const callee of [
    "it",
    "test",
    "test.only",
    "test.each([1, 2])",
    "suite.add",
    "describe.each",
    "page.describe",
    "run.suite.only",
    "make(describe)",
  ]) {
    assert.equal(await kindOf(callee), "callback 1-3", callee);
  }
});

void test("the callback of a suite can be any function, in parentheses or not", async () => {
  const kindsOf = async (callee: string, callback: string, language: string): Promise<string[]> => {
    const body = `${callback} {\n  check(() => {\n    go();\n  });\n}`;
    const outlines = [body, `(${body})`].map(async (given) =>
      outlineOf(await blocksOf(language, `${callee}("a", ${given});`)),
    );
    return Promise.all(outlines);
  };
  const suite = "namespace 1-5\n  callback 2-4";
  for (const callee of [
    "describe",
    "describe.only",
    "describe.concurrent.only",
    "describe.each(cases)",
    "describe.only.each(cases)",
    "test.describe",
    "test.describe.only",
    "test.describe.serial.only",
  ]) {
    for (const callback of [
      "() =>",
      "x =>",
      "function ()",
      "function named()",
      "function* ()",
      "function* named()",
    ]) {
      for (const language of ["typescript", "tsx", "javascript"]) {
        assert.deepEqual(
          await kindsOf(callee, callback, language),
          [suite, suite],
          `${language}: ${callee} ${callback}`,
        );
      }
    }
  }
  const plain = "callback 1-5\n  callback 2-4";
  assert.deepEqual(await kindsOf("test.only", "() =>", "typescript"), [plain, plain]);
});

void test("only the callback a suite is given is a namespace", async () => {
  for (const language of ["typescript", "tsx", "javascript", "jsx"]) {
    const blocks = await blocksOf(language, [
      "describe.each(rows.map((row) => {",
      "  return row;",
      '}))("a", { timeout: 1 }, function suite() {',
      "  beforeEach(() => {",
      "    go();",
      "  });",
      "  rows.forEach((row) => {",
      "    it(row, () => {",
      "      go();",
      "    });",
      "  });",
      "});",
    ]);
    assert.equal(
      outlineOf(blocks),
      "callback 1-3\nnamespace 3-12\n  callback 4-6\n  callback 7-11\n    callback 8-10",
      language,
    );
    assert.equal(blocks[1]!.named, undefined);
  }
});

void test("a method can be named like a keyword", async () => {
  const names = ["if", "while", "switch", "with"];
  const methods = names.flatMap((name) => [`  ${name}() {`, "    run();", "  }"]);
  for (const language of ["typescript", "tsx", "javascript"]) {
    const blocks = await blocksOf(language, ["class Filter {", ...methods, "}"]);
    assert.equal(
      outlineOf(blocks),
      "class 1-14\n  method 2-4\n  method 5-7\n  method 8-10\n  method 11-13",
      language,
    );
    assert.ok(blocks.slice(1).every((block) => block.named));
  }
});

void test("a function bound to a name is named", async () => {
  const blocks = await blocksOf("typescript", [
    "export const f = async () => {",
    "  go();",
    "};",
    "const o = {",
    "  g: () => {",
    "    go();",
    "  },",
    "  h() {",
    "    go();",
    "  },",
    "};",
    "class A {",
    "  i = () => {",
    "    go();",
    "  };",
    "}",
    "exports.j = function () {",
    "  go();",
    "};",
    "run(function k() {",
    "  go();",
    "});",
  ]);
  assert.equal(
    outlineOf(blocks),
    "function 1-3\nobject 4-11\n  method 5-7\n  method 8-10\nclass 12-16\n  method 13-15\nfunction 17-19\nfunction 20-22",
  );
  assert.deepEqual(
    blocks.filter((b) => b.named).map((b) => b.start.line),
    [1, 5, 8, 13, 17, 20],
  );
  assert.deepEqual(blocks[0]!.start, { line: 1, column: 7 });
});

void test("one-line blocks are left out", async () => {
  const blocks = await blocksOf("typescript", [
    "if (a) { go(); } else { stop(); }",
    "items.map((x) => { return x; });",
    "const o = { a: 1 };",
    "if (a)",
    "  go();",
  ]);
  assert.deepEqual(blocks, []);
});

void test("an else keeps the conditions of one-line branches before it", async () => {
  assert.deepEqual(
    await followedIn("typescript", [
      "if (flag) {",
      "  doA();",
      "} else if (cond) { doB(); }",
      "else if (more) {",
      "  doC();",
      "} else {",
      "  fallback();",
      "}",
    ]),
    [
      [4, 0, ["else if (cond) {"]],
      [6, 1, undefined],
    ],
  );
  const [block] = await blocksOf("typescript", ["if (a) { go(); } else {", "  stop();", "}"]);
  assert.equal(block!.elseOf, undefined);
  assert.deepEqual(block!.elsePast, [
    { start: { line: 1, column: 0 }, openerEnd: { line: 1, column: 8 } },
  ]);
});

void test("an else keeps the conditions of branches without braces or without a body", async () => {
  for (const language of ["typescript", "tsx", "javascript"]) {
    assert.deepEqual(
      await followedIn(language, [
        "if (a) go();",
        "else if (b) /* why */ [x][0]();",
        "else if (",
        "  c",
        ") // why",
        "  go();",
        "else if (d) {",
        "}",
        "else if (e) for (;;) {",
        "  go();",
        "}",
        "else {",
        "  stop();",
        "}",
      ]),
      [
        [
          12,
          undefined,
          ["if (a)", "else if (b)", "else if (\n  c\n)", "else if (d) {", "else if (e)"],
        ],
      ],
      language,
    );
  }
});

void test("the conditions of an if inside a branch are not those of the if around it", async () => {
  assert.deepEqual(
    await followedIn("typescript", [
      "if (a) { if (b) go(); else if (c) go(); }",
      "else {",
      "  if (d) go(); else {",
      "    stop();",
      "  }",
      "}",
    ]),
    [
      [2, undefined, ["if (a) {"]],
      [3, undefined, ["if (d)"]],
    ],
  );
});

void test("a comment after a closing brace is not part of the block", async () => {
  const blocks = await blocksOf("typescript", [
    "if (a) {",
    "  go();",
    "} // why",
    "else {",
    "  stop();",
    "}",
    "function f() {} // nothing",
    "// here",
  ]);
  assert.equal(outlineOf(blocks), "if 1-3\nelse 4-6");
  assert.equal(blocks[1]!.elseOf, 0);
});

void test("try / catch / finally", async () => {
  const blocks = await blocksOf("typescript", [
    "try {",
    "  go();",
    "} catch (e) {",
    "  report(e);",
    "} finally {",
    "  done();",
    "}",
  ]);
  assert.equal(outlineOf(blocks), "try 1-3\ncatch 3-5\nfinally 5-7");
  assert.equal(blocks[1]!.elseOf, undefined);
});

void test("switch with case and default", async () => {
  const blocks = await blocksOf("typescript", [
    "switch (x) {",
    '  case "a":',
    '  case "b": // why',
    "    one();",
    "    break;",
    '  case "c": {',
    "    two();",
    "  }",
    '  case "d": {',
    "    two();",
    "  } break;",
    "  default:",
    "    three();",
    "}",
  ]);
  assert.equal(
    outlineOf(blocks),
    "switch 1-14\n  case 3-5\n  case 6-8\n  case 9-11\n    scope 9-11\n  case 12-13",
  );
  assert.deepEqual(blocks[1]!.openerEnd, { line: 3, column: 11 });
  assert.equal(blocks[1]!.marks, undefined);
  assert.deepEqual(blocks[2]!.openerEnd, { line: 6, column: 13 });
  assert.ok(blocks[2]!.marks);
  assert.equal(blocks[3]!.marks, undefined);
});

void test("comments beside the braces that are a whole case change nothing", async () => {
  const code = ["switch (x) {", "  case 1: // why", "  {", "    go();", "  } // done", "}"];
  const [, block, ...rest] = await blocksOf("typescript", code);
  assert.equal(block!.kind, "case");
  assert.equal(openerText(block!, code), "case 1: // why\n  {");
  assert.deepEqual(markedText(block!, code), ["{", "}"]);
  assert.deepEqual(rest, []);
});

void test("for, while, do", async () => {
  const blocks = await blocksOf("typescript", [
    "for (let i = 0; i < n; i++) {",
    "  go();",
    "}",
    "for (const x of xs) {",
    "  go();",
    "}",
    "while (a) {",
    "  go();",
    "}",
    "do {",
    "  go();",
    "} while (a);",
  ]);
  assert.equal(outlineOf(blocks), "loop 1-3\nloop 4-6\nloop 7-9\nloop 10-12");
});

void test("braces that are a statement, and labelled ones", async () => {
  const code = [
    "function f() {",
    "  {",
    "    one();",
    "  }",
    "  load: {",
    "    if (a) break load;",
    "    {",
    "      two();",
    "    }",
    "  }",
    "  {",
    "  }",
    "}",
    "{",
    "  three();",
    "}",
  ];
  for (const language of ["typescript", "tsx", "javascript", "jsx"]) {
    const blocks = await blocksOf(language, code);
    assert.equal(
      outlineOf(blocks),
      "function 1-13\n  scope 2-4\n  block 5-10\n    scope 7-9\nscope 14-16",
      language,
    );
    assert.equal(openerText(blocks[1]!, code), "{");
    assert.equal(openerText(blocks[2]!, code), "load: {");
    assert.deepEqual(markedText(blocks[2]!, code), ["{", "}"]);
  }
});

void test("the braces of another block are no block of their own, nor are an object's", async () => {
  const code = [
    "if (a) {",
    "  go();",
    "} else {",
    "  go();",
    "}",
    "for (const x of xs) {",
    "  go();",
    "}",
    "try {",
    "  go();",
    "} catch {",
    "  go();",
    "} finally {",
    "  go();",
    "}",
    "run(() => {",
    "  go();",
    "});",
    "const o = {",
    "  a: 1,",
    "};",
    "function g() {",
    "  go();",
    "}",
  ];
  const kinds = (await blocksOf("typescript", code)).map((block) => block.kind);
  const expected = "if else loop try catch finally callback object function";
  assert.equal(kinds.join(" "), expected);
});

void test("a labelled loop is one block, starting at its label", async () => {
  for (const head of ["for (;;)", "for (const x of xs)", "for (const x in xs)", "while (a)"]) {
    const code = ["rows:", `  ${head} {`, "    continue rows;", "  }"];
    const [loop, ...rest] = await blocksOf("typescript", code);
    assert.equal(outlineOf([loop!]), "loop 1-4", head);
    assert.equal(openerText(loop!, code), `rows:\n  ${head} {`);
    assert.deepEqual(rest, []);
  }
  const blocks = await blocksOf("typescript", ["rows: do {", "  go();", "} while (a);"]);
  assert.equal(outlineOf(blocks), "loop 1-3");
  assert.deepEqual(blocks[0]!.start, { line: 1, column: 0 });
});

void test("a class's static block, and with", async () => {
  const code = ["class A {", "  static {", "    go();", "  }", "}", "with (a) {", "  go();", "}"];
  for (const language of ["typescript", "javascript"]) {
    assert.equal(outlineOf(await blocksOf(language, code)), "class 1-5\n  block 2-4\nblock 6-8");
  }
});

void test("interfaces, enums and object types", async () => {
  const code = [
    "export interface A extends B {",
    "  x: {",
    "    y: 1;",
    "  };",
    "}",
    "declare const enum C {",
    "  D,",
    "}",
    "type E = {",
    "  f: 1;",
    "};",
    "interface F {}",
    "function g({ a }: {",
    "  a: 1;",
    "}) {",
    "  go();",
    "}",
  ];
  for (const language of ["typescript", "tsx"]) {
    const blocks = await blocksOf(language, code);
    assert.equal(
      outlineOf(blocks),
      "class 1-5\n  class 2-4\nclass 6-8\nclass 9-11\nfunction 13-17\n  class 13-15",
    );
    assert.ok(blocks.every((block) => block.marks));
  }
});

void test("class, namespace, multi-line object and array", async () => {
  const blocks = await blocksOf("typescript", [
    "namespace N {",
    "  @dec()",
    "  export abstract class A {",
    "    x = [",
    "      {",
    "        a: 1,",
    "      },",
    "    ];",
    "  }",
    "}",
    "@dec()",
    "class B {",
    "  y = 1;",
    "}",
  ]);
  assert.equal(
    outlineOf(blocks),
    "namespace 1-10\n  class 3-9\n    array 4-8\n      object 5-7\nclass 12-14",
  );
  assert.equal(blocks[0]!.named, undefined);
});

void test("jsx: elements with matching tags, marked at their tags", async () => {
  const blocks = await blocksOf("tsx", [
    "const v = (",
    '  <div className="a">',
    "    <ui.Box>",
    "      hi",
    "    </ui.Box>",
    "    <img",
    '      src="x"',
    "    />",
    "  </div>",
    ");",
  ]);
  assert.equal(outlineOf(blocks), "element 2-9\n  element 3-5\n  element 6-8");
  assert.deepEqual(blocks[2]!.openerEnd, { line: 6, column: 8 });
  assert.deepEqual(blocks[2]!.marks, [
    { line: 6, column: 4, length: "<img".length },
    { line: 8, column: 4, length: "/>".length },
  ]);
  assert.deepEqual(blocks[0]!.openerEnd, { line: 2, column: 21 });
  assert.deepEqual(blocks[0]!.marks, [
    { line: 2, column: 2, length: "<div".length },
    { line: 9, column: 2, length: "</div>".length },
  ]);
  assert.deepEqual(blocks[1]!.marks, [
    { line: 3, column: 4, length: "<ui.Box>".length },
    { line: 5, column: 4, length: "</ui.Box>".length },
  ]);
});

void test("jsx: a mismatched pair is left out", async () => {
  const blocks = await blocksOf("tsx", [
    "const v = (",
    "  <div>",
    "    <a>",
    "      hi",
    "    </b>",
    "  </div>",
    ");",
  ]);
  assert.equal(outlineOf(blocks), "element 2-6");
});

void test("jsx: fragments", async () => {
  const [block] = await blocksOf("tsx", ["const v = (", "  <>", "    hi", "  </>", ");"]);
  assert.equal(block!.kind, "element");
  assert.deepEqual(block!.marks, [
    { line: 2, column: 2, length: 2 },
    { line: 4, column: 2, length: 3 },
  ]);
});

void test("jsx: a tag whose name is on several lines is marked at its bracket", async () => {
  const markedIn = async (code: string): Promise<(string | undefined)[] | undefined> => {
    const [block] = await blocksOf("tsx", code);
    const lines = code.split("\n");
    return block!.marks?.map(({ line, column, length }) => {
      assert.ok(column + length <= lines[line - 1]!.length, code);
      return lines[line - 1]!.slice(column, column + length);
    });
  };
  assert.deepEqual(await markedIn("const x = <Foo.\nBar\n   onClick={start}\n/>"), ["<", "/>"]);
  assert.deepEqual(await markedIn("const x = <Foo.\nBar>\n  a\n</Foo.\nBar>;"), ["<", "</"]);
  assert.deepEqual(await markedIn("const x = <Foo.Bar>\n  a\n</\nFoo.Bar>;"), ["<Foo.Bar>", "</"]);
  assert.deepEqual(await markedIn("const x = <\nFoo a>\n  a\n</Foo\n>;"), ["<", "</Foo"]);
  assert.deepEqual(await markedIn("const x = <\n>\n  a\n</\n>;"), ["<", "</"]);
});

void test("jsx: a self-closing element on one line is left out", async () => {
  const blocks = await blocksOf("tsx", ["const v = (", "  <p>", "    <br />", "  </p>", ");"]);
  assert.equal(outlineOf(blocks), "element 2-4");
});

void test("an empty body is left out", async () => {
  const blocks = await blocksOf("typescript", [
    "function f() {",
    "}",
    "const o = {",
    "};",
    "try {",
    "  go();",
    "} catch {",
    "  // nothing to do",
    "}",
  ]);
  assert.equal(outlineOf(blocks), "try 5-7\ncatch 7-9");
});

void test("python: a declaration without a body is left out, over several lines too", async () => {
  const open = async (lines: string[]): Promise<string> =>
    outlineOf(await blocksOf("python", lines));
  assert.equal(await open(["if (", "    ok", "):", "else:", "    work()"]), "else 4-5");
  assert.equal(await open(["def f(", "    x,", "):", "def g():", "    return 3"]), "function 4-5");
  for (const opener of ["def f(", "class A(", "while (", "with (", "match ("]) {
    assert.equal(await open([opener, "    x", "):", "    # nothing", "y = 1"]), "", opener);
  }
  assert.equal(await open(["for x in (", "    y", "):", "z = 1"]), "");
  assert.equal(
    await open(["match x:", "    case (", "        1", "    ):", "    case 2:", "        go()"]),
    "switch 1-6\n  case 5-6",
  );
  assert.equal(await open(["run(lambda x:", "    x", ")"]), "callback 1-2");
});

void test("python: def and elif", async () => {
  const blocks = await blocksOf("python", [
    "class A:",
    "    def f(self, a):  # why",
    "        # first",
    "        if a > 1:",
    "            one()",
    "        elif a > 0:",
    "            two()",
    "        else:",
    "            three()",
  ]);
  assert.equal(
    outlineOf(blocks),
    "class 1-9\n  method 2-9\n    if 4-5\n    else 6-7\n    else 8-9",
  );
  assert.equal(blocks[1]!.named, true);
  assert.deepEqual(blocks[1]!.openerEnd, { line: 2, column: 19 });
  assert.equal(blocks[1]!.marks, undefined);
  assert.equal(blocks[3]!.elseOf, 2);
  assert.equal(blocks[4]!.elseOf, 3);
});

void test("python: an else keeps the conditions of one-line branches before it", async () => {
  assert.deepEqual(
    await followedIn("python", [
      "if a:",
      "    one()",
      "elif b: two()",
      "elif c: # why",
      "    three()",
      "elif d: four()",
      "elif e: five()",
      "else:",
      "    six()",
    ]),
    [
      [4, 0, ["elif b:"]],
      [8, 1, ["elif d:", "elif e:"]],
    ],
  );
  for (const opener of ["for x in xs:", "while x:", "try:"]) {
    const clause = opener === "try:" ? ["except A: pass"] : [];
    assert.deepEqual(
      await followedIn("python", [`${opener} go()`, ...clause, "else:", "    stop()"]),
      [[2 + clause.length, undefined, [opener]]],
    );
  }
});

void test("go: an else keeps the conditions of one-line branches before it", async () => {
  assert.deepEqual(
    await followedIn("go", [
      "package p",
      "func f() {",
      "\tif a { one() } else if x := g(); x { two() } else if c {",
      "\t\tthree()",
      "\t} else if d {} else {",
      "\t\tfour()",
      "\t}",
      "}",
    ]),
    [
      [3, undefined, ["if a {", "else if x := g(); x {"]],
      [5, 1, ["else if d {"]],
    ],
  );
});

void test("python: for … else and while", async () => {
  const blocks = await blocksOf("python", [
    "for x in xs:",
    "    go()",
    "else:",
    "    stop()",
    "while x:",
    "    go()",
  ]);
  assert.equal(outlineOf(blocks), "loop 1-2\nelse 3-4\nloop 5-6");
  assert.equal(blocks[1]!.elseOf, 0);
});

void test("python: an else in another column than the if doesn't follow it", async () => {
  // The `for` has no body of its own here, and the `else` is its.
  const blocks = await blocksOf("python", [
    "def f():",
    "<<<<<<< ours",
    "    for x in xs:",
    "=======",
    "    for x in xs:",
    "    for x in xs:",
    ">>>>>>> theirs",
    "        if x:",
    "            go()",
    "    else:",
    "        stop()",
  ]);
  const last = blocks.find(({ kind }) => kind === "else");
  assert.equal(last?.start.line, 10);
  assert.equal(last.elseOf, undefined);
  assert.equal(last.elseCut, true);
});

void test("python: try / except / else / finally", async () => {
  const blocks = await blocksOf("python", [
    "try:",
    "    go()",
    "except ValueError as e:",
    "    report(e)",
    "else:",
    "    ok()",
    "finally:",
    "    done()",
  ]);
  assert.equal(outlineOf(blocks), "try 1-2\ncatch 3-4\nelse 5-6\nfinally 7-8");
  assert.equal(blocks[2]!.elseOf, 0);
});

void test("python: with", async () => {
  const code = ["async def f():", "    async with (", "        a as b,", "    ):", "        go()"];
  const blocks = await blocksOf("python", code);
  assert.equal(outlineOf(blocks), "function 1-5\n  block 2-5");
  assert.equal(openerText(blocks[1]!, code), "async with (\n        a as b,\n    ):");
});

void test("python: match", async () => {
  const blocks = await blocksOf("python", [
    "match v:",
    "    case 1:",
    "        one()",
    "    case _:",
    "        two()",
  ]);
  assert.equal(outlineOf(blocks), "switch 1-5\n  case 2-3\n  case 4-5");
});

void test("python: a decorated function starts at def", async () => {
  const blocks = await blocksOf("python", [
    "@cache",
    "async def f():",
    "    return {",
    "        1: 2,",
    "    }",
  ]);
  assert.equal(outlineOf(blocks), "function 2-5\n  object 3-5");
});

void test("go: func, method and func literal", async () => {
  const blocks = await blocksOf("go", [
    "package p",
    "func f() {",
    "\tg := func() {",
    "\t\tgo1()",
    "\t}",
    "\trun(func() {",
    "\t\tgo1()",
    "\t})",
    "}",
    "func (s *S) m() {",
    "\tx := []T{",
    "\t\t{",
    "\t\t\ta: 1,",
    "\t\t},",
    "\t}",
    "\ty := T{",
    "\t\ta: 1,",
    "\t}",
    "}",
  ]);
  assert.equal(
    outlineOf(blocks),
    "function 2-9\n  function 3-5\n  callback 6-8\nmethod 10-19\n  array 11-15\n    object 12-14\n  object 16-18",
  );
});

void test("python: a long chain of elif is worked out in time", async () => {
  const branches = 2000;
  const blocks = await blocksOf("python", [
    "if a:",
    "    one()",
    ..."elif b:\n    two()\n".repeat(branches).trimEnd().split("\n"),
    "else:",
    "    three()",
  ]);
  assert.equal(blocks.length, branches + 2);
  assert.deepEqual(
    blocks.map((block) => block.elseOf),
    blocks.map((_, index) => (index === 0 ? undefined : index - 1)),
  );
});

void test("python: a long chain of one-line elifs is listed once", async () => {
  const branches = 5000;
  const blocks = await blocksOf("python", [
    "if a: one()",
    ...Array.from({ length: branches }, () => "elif b: two()"),
    "elif c:",
    "    three()",
    "else:",
    "    four()",
  ]);
  assert.deepEqual(
    blocks.map((block) => [block.elseOf, block.elsePast?.length]),
    [
      [undefined, branches + 1],
      [0, undefined],
    ],
  );
  const lines = blocks[0]!.elsePast!.map((past) => past.start.line);
  assert.deepEqual(
    lines,
    lines.map((_, i) => i + 1),
  );
});

void test("python: an else after one-line excepts still follows the try", async () => {
  const blocks = await blocksOf("python", [
    "try:",
    "    go()",
    "except A: pass",
    "except B:",
    "    stop()",
    "except C: pass",
    "else:",
    "    ok()",
  ]);
  assert.equal(outlineOf(blocks), "try 1-2\ncatch 4-5\nelse 7-8");
  assert.equal(blocks[2]!.elseOf, 0);
  assert.equal(blocks[2]!.elseCut, undefined);
});

void test("go: braces that are a whole case are its brackets", async () => {
  const blocks = await blocksOf("go", [
    "package p",
    "func f() {",
    "\tswitch x {",
    "\tcase 1: {",
    "\t\tone()",
    "\t}",
    "\tcase 2: {",
    "\t\ttwo()",
    "\t}",
    "\t\tthree()",
    "\t}",
    "}",
  ]);
  assert.equal(
    outlineOf(blocks),
    "function 2-12\n  switch 3-11\n    case 4-6\n    case 7-10\n      scope 7-9",
  );
  assert.deepEqual(blocks[2]!.openerEnd, { line: 4, column: 10 });
  assert.deepEqual(blocks[2]!.marks, [
    { line: 4, column: 9, length: 1 },
    { line: 6, column: 1, length: 1 },
  ]);
  assert.deepEqual(blocks[3]!.openerEnd, { line: 7, column: 8 });
  assert.equal(blocks[3]!.marks, undefined);
});

void test("go: a func literal assigned to a name is named", async () => {
  const blocks = await blocksOf("go", [
    "package p",
    "func f() {",
    "\th = func() {",
    "\t\tone()",
    "\t}",
    "\ts.h = func() {",
    "\t\tone()",
    "\t}",
    "}",
  ]);
  assert.equal(outlineOf(blocks), "function 2-9\n  function 3-5\n  function 6-8");
  assert.deepEqual(
    blocks.map((block) => block.named),
    [true, true, true],
  );
});

void test("go: the time for many names in one var grows as their number does", async () => {
  const code = (names: number): string =>
    `package p\n\nvar ${"a,\n".repeat(names)}b = func() {\n\trun()\n}\n`;
  assert.equal(outlineOf(await blocksOf("go", code(800))), "function 3-805");
  /** The lesser of the clock, which counts waiting too, and the processor's time. */
  const timeOf = async (names: number): Promise<number> => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const before = process.cpuUsage();
      const start = performance.now();
      await engine.extractBlocks(code(names), "go");
      const clock = performance.now() - start;
      const { user, system } = process.cpuUsage(before);
      best = Math.min(best, clock, (user + system) / 1_000);
    }
    return best;
  };
  // With the cube of the names it would be 64 times. Something can slow one try down, but not each.
  const ratios: number[] = [];
  for (let i = 0; i < 3 && !ratios.some((ratio) => ratio < 12); i++)
    ratios.push((await timeOf(800)) / (await timeOf(200)));
  assert.ok(
    ratios.some((ratio) => ratio < 12),
    `four times as many took ${ratios.join(", ")} times as long`,
  );
});

void test("go: if / else if / else, for", async () => {
  const blocks = await blocksOf("go", [
    "package p",
    "func f() {",
    "\tif a {",
    "\t\tone()",
    "\t} else if b {",
    "\t\ttwo()",
    "\t} else {",
    "\t\tthree()",
    "\t}",
    "\tfor i := 0; i < n; i++ {",
    "\t\tone()",
    "\t}",
    "}",
  ]);
  assert.equal(outlineOf(blocks), "function 2-13\n  if 3-5\n  else 5-7\n  else 7-9\n  loop 10-12");
  assert.equal(blocks[2]!.elseOf, 1);
  assert.equal(blocks[3]!.elseOf, 2);
});

void test("go: structs and interfaces", async () => {
  const code = [
    "package p",
    "type A struct {",
    "\tb struct {",
    "\t\tc int",
    "\t}",
    "}",
    "type (",
    "\tD[T any] struct {",
    "\t\te T",
    "\t}",
    "\tF interface {",
    "\t\tg()",
    "\t}",
    ")",
    "type H interface {",
    "\ti(x interface {",
    "\t\tj()",
    "\t})",
    "}",
    "type K struct{}",
  ];
  const blocks = await blocksOf("go", code);
  assert.equal(
    outlineOf(blocks),
    "class 2-6\n  class 3-5\nclass 8-10\nclass 11-13\nclass 15-19\n  class 16-18",
  );
  assert.deepEqual(
    blocks.map((block) => openerText(block, code)),
    [
      "A struct {",
      "struct {",
      "D[T any] struct {",
      "F interface {",
      "H interface {",
      "interface {",
    ],
  );
  assert.ok(blocks.every((block) => block.marks));
});

void test("go: a file can end without a line break after its last statement", async () => {
  const code = "package p\nvar a = T{\n\tb: 1,\n}\ntype C int";
  for (const text of [code, `${code}\n`]) {
    assert.equal(outlineOf(await blocksOf("go", text)), "object 2-4");
  }
});

void test("go: bare blocks and labels", async () => {
  const code = [
    "package p",
    "func f() {",
    "\t{",
    "\t\tone()",
    "\t}",
    "rows:",
    "\tfor {",
    "\t\tbreak rows",
    "\t}",
    "once: {",
    "\t\tbreak once",
    "\t}",
    "}",
  ];
  const blocks = await blocksOf("go", code);
  assert.equal(outlineOf(blocks), "function 2-13\n  scope 3-5\n  loop 6-9\n  block 10-12");
  assert.equal(openerText(blocks[2]!, code), "rows:\n\tfor {");
});

void test("go: switch and select", async () => {
  const blocks = await blocksOf("go", [
    "package p",
    "func f() {",
    "\tswitch x {",
    "\tcase 1:",
    "\t\tone()",
    "\tdefault:",
    "\t\ttwo()",
    "\t}",
    "\tswitch y := x.(type) {",
    "\tcase int:",
    "\t\tone(y)",
    "\t}",
    "\tselect {",
    "\tcase <-c:",
    "\t\tone()",
    "",
    "\t}",
    "}",
  ]);
  assert.equal(
    outlineOf(blocks),
    "function 2-18\n  switch 3-8\n    case 4-5\n    case 6-7\n  switch 9-12\n    case 10-11\n  switch 13-17\n    case 14-15",
  );
  assert.deepEqual(blocks[1]!.marks, [
    { line: 3, column: 10, length: 1 },
    { line: 8, column: 1, length: 1 },
  ]);
});

void test("javascript", async () => {
  const blocks = await blocksOf("javascript", [
    "class A {",
    "  f = () => {",
    "    return <p>",
    "      hi",
    "    </p>;",
    "  };",
    "}",
  ]);
  assert.equal(outlineOf(blocks), "class 1-7\n  method 2-6\n    element 3-5");
});

void test("jsx", async () => {
  const blocks = await blocksOf("jsx", [
    "function App() {",
    "  return (",
    "    <ul>",
    "      {xs.map((x) => (",
    "        <li key={x}>",
    "          {x}",
    "        </li>",
    "      ))}",
    "    </ul>",
    "  );",
    "}",
  ]);
  assert.equal(
    outlineOf(blocks),
    "function 1-11\n  element 3-9\n    callback 4-8\n      element 5-7",
  );
});

void test("20 levels are all kept", async () => {
  const blocks = await blocksOf("typescript", nestedIfs(20));
  assert.equal(blocks.length, 20);
  assert.equal(blocks[19]!.parent, 18);
});

void test("too many blocks give none", async () => {
  const code = (count: number): string => "if (a) {\nb()}\n".repeat(count);
  assert.equal((await blocksOf("typescript", code(MAX_BLOCKS))).length, MAX_BLOCKS);
  assert.equal(await engine.extractBlocks(code(MAX_BLOCKS + 1), "typescript"), null);
});

void test("too many skipped branches give none: each counts as a block does", async () => {
  // One block, and an opener for the `if` and each `elif`.
  const chain = (openers: number): string =>
    `if a: go()\n${"elif b: go()\n".repeat(openers - 1)}else:\n    stop()\n`;
  const [block] = await blocksOf("python", chain(MAX_BLOCKS - 1));
  assert.equal(block!.elsePast?.length, MAX_BLOCKS - 1);
  assert.equal(await engine.extractBlocks(chain(MAX_BLOCKS), "python"), null);
  // One block and one opener each.
  const pairs = (count: number): string => "if (a) go(); else {\n  stop();\n}\n".repeat(count);
  assert.equal((await blocksOf("typescript", pairs(MAX_BLOCKS / 2))).length, MAX_BLOCKS / 2);
  assert.equal(await engine.extractBlocks(pairs(MAX_BLOCKS / 2 + 1), "typescript"), null);
});

void test("too much nesting gives none", async () => {
  assert.equal((await blocksOf("typescript", nestedIfs(MAX_BLOCK_DEPTH))).length, MAX_BLOCK_DEPTH);
  assert.equal(await engine.extractBlocks(nestedIfs(MAX_BLOCK_DEPTH + 1), "typescript"), null);
});

void test("a tree too deep to search in time gives none", async () => {
  const chain = (terms: number): string => `if (a) {\n  b();\n}\nx = 1${" +\n1".repeat(terms)};\n`;
  assert.equal((await blocksOf("typescript", chain(MAX_SYNTAX_DEPTH / 2))).length, 1);
  assert.equal(await engine.extractBlocks(chain(MAX_SYNTAX_DEPTH), "typescript"), null);
});

void test("too much deep code in all gives none, however shallow each part", async () => {
  // Parentheses make no blocks, and no node here is past the depth limit.
  const wide = (items: number): string =>
    `if (a) {\n  b();\n}\nx = ${"(".repeat(900)}f(\n${"y,\n".repeat(items)})${")".repeat(900)};\n`;
  assert.equal((await blocksOf("typescript", wide(1_000))).length, 1);
  assert.equal(await engine.extractBlocks(wide(20_000), "typescript"), null);
});

void test("matching that takes too long is a failure, and the next file is read as before", async () => {
  let step = 0;
  let time = 0;
  const timed = createEngine({ grammarsDir: testGrammarsDir(), now: () => (time += step) });
  const code = "if (a) {\n  b();\n}\n".repeat(200);
  const answer = await timed.extractBlocks(code, "typescript");
  assert.equal(answer?.length, 200);
  step = 1_000;
  await assert.rejects(timed.extractBlocks(code, "typescript"), /took too long/);
  assert.equal(time, 7_000, "it stops at the first look past the limit of 5 seconds");
  // Highlighting has no limit.
  assert.equal((await timed.highlightLines(code, "typescript"))?.length, 600);
  step = 0;
  assert.deepEqual(await timed.extractBlocks(code, "typescript"), answer);
});

void test("a line too long to parse gives none", async () => {
  const code = `if (a) {\n  go("${"x".repeat(MAX_HIGHLIGHT_LINE - 8)}");\n}\n`;
  assert.equal(code.split("\n")[1]!.length, MAX_HIGHLIGHT_LINE + 1);
  assert.equal(await engine.extractBlocks(code, "typescript"), null);
});

void test("a language without a block query has none", async () => {
  assert.equal(await engine.extractBlocks("**a\nb**\n", "markdown_inline"), null);
  assert.equal(await engine.extractBlocks("x", null), null);
});

void test("every grammar that reads a file has a blocks query, as the guide says", () => {
  const without = GRAMMAR_IDS.filter((grammar) => blockQueryForGrammar(grammar) === null);
  // The text inside Markdown's paragraphs, and PHP that no file is read as.
  assert.deepEqual(without, ["markdown_inline", "php_only"]);
  for (const language of [...Object.keys(LANGUAGE_GRAMMARS), "jsx", "ini"]) {
    assert.equal(hasBlocksForLanguage(language), true, language);
  }
  assert.equal(hasBlocksForLanguage("markdown_inline"), false);
});

// The web app's tests draw on these answers, as they have no grammars (web/src/lib/scopeLine.test.ts).
const pinnedAnswer = (name: string): unknown =>
  JSON.parse(readFileSync(join(process.cwd(), "test", "fixtures", name), "utf8"));

void test("a CRLF file has the blocks of its LF twin, and lines that keep their \\r", async () => {
  const text = ["export function a() {", "  if (ok) {", "    work();", "  }", "}", ""];
  const crlf = text.join("\r\n");
  const lines = await engine.highlightLines(crlf, "typescript");
  const blocks = await blocksOf("typescript", crlf);
  assert.deepEqual({ lines, blocks }, pinnedAnswer("crlfBlocks.json"));
  assert.deepEqual(blocks, await blocksOf("typescript", text));
});

void test("a block whose opener ends on its closing line has both brackets there", async () => {
  const text = ["if (aaa &&", "    b) { go(); }", "function f(", "  a,", ") { return 1; }", ""];
  const lines = await engine.highlightLines(text.join("\n"), "typescript");
  const blocks = await blocksOf("typescript", text);
  assert.deepEqual({ lines, blocks }, pinnedAnswer("oneLineBlocks.json"));
});

// For the rows of opening lines that stay pinned (web/src/lib/pinRow.test.ts).
const COMMENTED = `  /* start */ if (
    a && // why " #fff, it's
    /* all of it */
    (b /* or
      this */ || c)
  ) { // go
    one();
  } else if (
    // first
    d
  ) {
    two();
  } else { // last
    three();
  }
`;

/** Openers whose lines can't be joined, as a line break or an indentation is part of a literal. */
const TEMPLATES = [
  "if (a === `foo",
  "   bar`) {",
  "  one();",
  "} else if (",
  "  b === `",
  "",
  "${x}",
  "// no comment`",
  ") {",
  "  two();",
  "} else if (`${x}` &&",
  '  c === "y") {',
  "  three();",
  "} else if (d === css`color: red;",
  "  margin: 0;",
  "`) {",
  "  four();",
  '} else if (e === "one \\',
  '   two") {',
  "  five();",
  "} else {",
  "  six();",
  "}",
  "",
].join("\n");
/** Two backticks on a line with the last template open, in the colours of its own language. */
const NESTED_TEMPLATES = [
  "if (a === html`<b>${html`<i>",
  "   x</i>`}</b>`) {",
  "  one();",
  "} else if (b === css`a {${css`color:",
  "   red`}}`) {",
  "  two();",
  '} else if (c === "`" + css`color:',
  "   red`) {",
  "  three();",
  "} else if (/`/.test(d) && d === css`color:",
  "   red`) {",
  "  four();",
  "} else if (e && // not `this`",
  "   f) {",
  "  five();",
  "} else {",
  "  six();",
  "}",
  "",
].join("\n");
const TEMPLATE_TYPE = "function f(a: `one\n   two`) {\n  go();\n}\n";
const ATTRIBUTES = `if (a === <Item title="one
   two" />) {
  one();
} else {
  two();
}
const item = (
  <Item
    title="one
   two">
    {a}
  </Item>
);
`;

const OPENERS: Record<string, { language: string; text: string }> = {
  typescript: {
    language: "typescript",
    text: `function f(a: string, b: string) {
  if (
    a &&
    b
  ) {
    one();
  } else if (a === "<i>&") two();
  else if (b) {
    three();
  } else {
    four();
  }
\tconst 名 = "𝒳", go = (
\t\tx: Map<string, "a&b">, // why

\t\ty = "<i>",\t
\t) => {
\t\trun(x);
\t};
	if (名 === "𝒳") { // both
    five();
  }
}
`,
  },
  crlf: {
    language: "typescript",
    text: "if (\r\n  a\r\n) {\r\n  one();\r\n} else {\r\n  two();\r\n}\r\n",
  },
  tsx: {
    language: "tsx",
    text: "const menu = (\n  <Menu.Item\n    wide\n  >\n    {name}\n  </Menu.Item>\n);\n",
  },
  python: {
    language: "python",
    text: `if a: one()
elif b == {}:
    two()
elif c: three()
elif d: four()
else:
    five()
`,
  },
  // Conditions too long to list: five of about 80 characters, then one of over 300.
  long: {
    language: "python",
    text: `${["alpha", "bravo", "charlie", "delta", "echo"]
      .map((name, i) => `${i ? "elif" : "if"} ${name} == "${name.repeat(12)}": go()\n`)
      .join("")}else:
    stop()
if ${Array.from({ length: 40 }, (_, i) => `part_${i}`).join(" and ")}: go()
else:
    stop()
`,
  },
  commentsTypescript: { language: "typescript", text: COMMENTED },
  commentsTsx: { language: "tsx", text: COMMENTED },
  commentsJavascript: { language: "javascript", text: COMMENTED },
  commentsJsx: { language: "jsx", text: COMMENTED },
  commentsPython: {
    language: "python",
    text: `if (
    a and  # why
    # all of it
    b == "# c"
):  # go
    one()
elif (d  # no
      ):
    two()
else:  # last
    three()
`,
  },
  commentsGo: {
    language: "go",
    text: `package p

func f(
\ta int /* one */, // why
\t/* all */ b int,
) {
\tif a > 0 && // why
\t\tb > 0 {
\t\tone()
\t} else { // last
\t\ttwo()
\t}
}
`,
  },
  literalsTypescript: { language: "typescript", text: TEMPLATES },
  literalsWrapped: {
    language: "typescript",
    text: "if (\n  a && // why\n  b === `foo\n   bar` &&\n  c\n) {\n  one();\n} else {\n  two();\n}\n",
  },
  literalsTsx: { language: "tsx", text: TEMPLATES + ATTRIBUTES },
  literalsJavascript: { language: "javascript", text: TEMPLATES },
  literalsJsx: { language: "jsx", text: TEMPLATES + ATTRIBUTES },
  nestedTypescript: { language: "typescript", text: NESTED_TEMPLATES + TEMPLATE_TYPE },
  nestedTsx: { language: "tsx", text: NESTED_TEMPLATES + TEMPLATE_TYPE },
  nestedJavascript: { language: "javascript", text: NESTED_TEMPLATES },
  nestedJsx: { language: "jsx", text: NESTED_TEMPLATES },
  literalsPython: {
    language: "python",
    text: `if a == """foo
   bar""":
    one()
elif b == f"""{x}
{y}""":
    two()
elif c == """

#fff""":
    three()
elif d == ("one"
           "two"):
    four()
elif e == f"""{x +
    y}""":
    five()
elif g == f"""{x:{w}
  >8}""":
    six()
elif h == f"""{x
  =}""":
    seven()
elif i == f'''start
{not y}''':
    eight()
elif j == f'''{not x
=}''':
    nine()
else:
    ten()
`,
  },
  literalsGo: {
    language: "go",
    text: `package p

func f() {
\tif a == \`foo
   bar\` {
\t\tone()
\t} else if b == \`

// no comment\` {
\t\ttwo()
\t} else if c == "x" +
\t\t"y" {
\t\tthree()
\t} else {
\t\tfour()
\t}
}
`,
  },
  literalsJava: {
    language: "java",
    text: `if (a.equals("""
    foo
      bar""")) {
  one();
} else if (b.equals("x" + // no """
    "y")) {
  two();
} else {
  three();
}
`,
  },
  literalsKotlin: {
    language: "kotlin",
    text: `fun f() {
  if (a == """foo
    bar""") {
    one()
  } else if (b == """\${x}
    bar""") {
    two()
  } else if (c == """foo
$x""") {
    three()
  } else if (d == """foo $x
    bar""") {
    four()
  } else if (e == """$x
$Y""") {
    five()
  } else if (g == "$x" ||
    h == "y") {
    six()
  } else if (i == $$"""foo $$x
    bar""") {
    seven()
  } else if (j == $$"""foo
$$x""") {
    eight()
  } else if (k == $$"""$\${x}
    bar""") {
    nine()
  } else if (l == "\${x}")
  {
    ten()
  } else {
    seven()
  }
}
`,
  },
  literalsCsharp: {
    language: "csharp",
    text: `if (a == @"foo
   bar") {
  One();
} else if (b == $@"{x}
{y}") {
  Two();
} else if (c == $"""
    {x}
    """) {
  Three();
} else if (d == "x" +
    "y") {
  Four();
} else if (e == $"{x}")
{
  Five();
} else if (f == $"{x}") // why {
  /* this */
{
  Six();
} else if (g == $"{x}" &&
  h)
{
  Seven();
} else {
  Five();
}
`,
  },
  literalsSwift: {
    language: "swift",
    text: `if a == """
  \\(x)
  bar
  """ {
  one()
} else if b == #"""
  foo
  """# {
  two()
} else if let c = d["x"],
  c == "\\(y)" ||
    c == "z" {
  three()
} else {
  four()
}
`,
  },
  literalsRuby: {
    language: "ruby",
    text: `if a(<<~X,
  foo
X
  b)
  one()
elsif c(<<~X, 1,

  #{d} foo
X
  b)
  two()
elsif "#{e}
  #{f}" == g
  three()
elsif h == :"i
  j"
  four()
elsif k == "l" &&
  m == '"'
  five()
else
  six()
end
`,
  },
  literalsBash: {
    language: "bash",
    text: `if [ "$a
$b" = "$c" ]; then
  one
elif [[ $d == $'e
f' ]]
then
  two
elif [[ \${g:-h
i} == j ]]; then
  three
elif cat <<X |
$k
X
  grep l; then
  four
elif [ "$m" = 'n' ] && \\
  [ "$o" = "p" ]; then
  five
elif q; then six
elif r
then
  seven
else
  eight
fi
`,
  },
  // Quotes that are text, and strings that start a line.
  quotesTypescript: {
    language: "typescript",
    text: `if (
  a === 'say "' &&
  /["]/.test(b) &&
  c === "d"
) {
  one();
} else if (
"e" === f &&
'"' + 'it"s' === g
) {
  two();
} else if (h === '$' && i &&
  j === '\${' && k === "\${" &&
  l) {
  three();
} else if (m === "\\"\${" &&
  n) {
  four();
} else {
  five();
}
`,
  },
  quotesGo: {
    language: "go",
    text: `package p

func f() {
\tif a == '$' &&
\t\tb {
\t\tone()
\t}
}
`,
  },
  quotesCsharp: {
    language: "csharp",
    text: `if (a == @"b:\\" &&
    c == '"') {
  One();
} else {
  Two();
}
`,
  },
  statementsBash: {
    language: "bash",
    text: `while read -r a # why
  # more
  [ "$a" ]
do
  one
done
if
  b
then
  two
elif c &&
  d ||
  ! e |
    f
then
  three
elif [[ g
  && h ]]; then
  four
elif i;
  j
then
  five
elif {
  k
  l
}; then
  six
elif m "$(
  n
)"; then
  seven
else
  eight
fi
if grep -q o:; then
  one
elif test "$p" = {; then
  two
elif q:; then three
elif [ "$r" = 'say "' ] &&
  s; then
  four
elif [ "${'\\"'.repeat(28)}$t" = u ] &&
  v; then
  five
else
  six
fi
`,
  },
  directivesC: {
    language: "c",
    text: `static int f(
    int a // why
#ifdef WIDE /* too */
    , int b
#endif
) {
  if (a > MAX
#ifdef WIDE
      || b > MAX
#endif
  ) {
    one();
  } else if (a &&
      b) {
    two();
  } else {
    three();
  }
  four();
}
#if defined(ONE) && \\
    defined(TWO) // both
int one;
int two;
#elif defined(THREE) || \\
    defined(FOUR)
int three;
int four;
#else
int five;
int six;
#endif
`,
  },
  commentsScss: {
    language: "scss",
    text: `@if $a == 1 and // why
  $b == "c" {
  color: red;
  top: 0;
} @else if $c == url(http://d.e/#f) or
  $g {
  color: #fff;
  top: 1;
} @else if $h // why
{
  color: #000;
  top: 1;
} @else {
  color: blue;
  top: 2;
}
.a,
// why
.b[href^="http://c"],
/* too */
.d > &:hover {
  color: red;
  top: 0;
}
`,
  },
  joinedMake: {
    language: "makefile",
    text: `ifeq ($(OS),\\
  Windows)
A = 1
B = 2
else ifdef MAC
A = 3
B = 4
else
A = 5
endif
all: a.o \\
  b.o # why
	one
	two
`,
  },
  joinedPhp: {
    language: "php-template",
    text: `<?php
function f(
    string $a = "// x", // why
    # too
    int $b = 1,
): ?int {
    if ($a === "x
 y") {
        one();
    } elseif ($a === <<<EOT
  x
  EOT) {
        two();
    } else if ($a === "# x" && // why
        $b) {
        three();
    } else {
        four();
    }
}
`,
  },
  joinedRust: {
    language: "rust",
    text: `impl<T> A<T> {
    fn f(
        &self, // why
        a: &str,
    ) -> bool
    where
        T: B,
    {
        if a == "x
 // y"
        {
            one();
        } else if a == "// x"
            && b /* why */
        {
            two();
        } else {
            three();
        }
    }
}
`,
  },
  joinedSql: {
    language: "sql",
    text: `INSERT INTO a (
  b, -- why
  c
) VALUES (
  '-- x',
  2
);
`,
  },
  joinedDockerfile: {
    language: "dockerfile",
    text: `FROM --platform=linux/amd64 \\
  # why
  node:20 AS build
RUN one
RUN two
`,
  },
  joinedHtml: {
    language: "html",
    text: `<a
  href="http://x.y/#z"
  title=w
>
  one
  two
</a>
<p
  class="a
    b"
>
  one
  two
</p>
`,
  },
  joinedXml: {
    language: "xml",
    text: `<a>
  <b xmlns="http://x"
     c='"'>
    <d>1</d>
  </b>
  <b c="x
    y">
    <d>1</d>
  </b>
</a>
`,
  },
  joinedGraphql: {
    language: "graphql",
    text: `query Q {
  a(
    x: "y # z" # why
    z: 1
  ) {
    b
    c
  }
}
`,
  },
  joinedJson: {
    language: "json",
    text: `{
  "a // b":
  {
    "c": 1,
    "d": 2
  }
}
`,
  },
  joinedMarkdown: {
    language: "markdown",
    text: `Two lines
of \`code\`
===

one

### Three ###

two
`,
  },
  joinedCss: {
    language: "css",
    text: `.a,
/* why */
.b[href="http://x"],
#c {
  color: #fff;
  top: 0;
}
`,
  },
  // A line break that a space instead would make something else of.
  breaksBash: {
    language: "bash",
    text: `if echo Hi!
  false; then
  one
elif test -f foo\\
bar; then
  two
elif test "$a"\\
"$b" &&\\
c; then
  three
elif :
then
  four
else
  five
fi
`,
  },
  breaksCss: {
    language: "css",
    text: `.parent/**/:hover,
.other /* why */ b {
  color: red;
  top: 0;
}
.a/*
*/.b {
  color: red;
  top: 0;
}
`,
  },
  breaksScss: {
    language: "scss",
    text: `@if $a// why
and $b {
  color: red;
  top: 0;
}
.a/**/.b,
.c {
  color: red;
  top: 0;
}
`,
  },
  breaksC: {
    language: "c",
    text: `void f() {
  if (a
/* here */ #if B
      && b
/* end */ #endif
  ) {
    one();
  }
}
`,
  },
  breaksCsharp: {
    language: "csharp",
    text: `if (a ||
#if B
    b
#else
    c
#endif
)
{
  One();
}
`,
  },
  breaksRuby: {
    language: "ruby",
    text: `if (foo
bar)
  one
elsif a(\`b
  c\`)
  two
elsif (foo;
  bar)
  three
end
`,
  },
  breaksJavascript: {
    language: "javascript",
    text: `if ((() => {
  return
  true
})()) {
  one();
} else if (a(() => {
  b();
  return c;
})) {
  two();
} else {
  three();
}
`,
  },
  breaksTypescript: {
    language: "typescript",
    text: `if (a.some((b) => {
  c(b)
  return d
})) {
  one()
}
`,
  },
  breaksGo: {
    language: "go",
    text: `package p

func f() {
\tif err := poll(func() error {
\t\tn++
\t\treturn g(n)
\t}); err != nil {
\t\tone()
\t}
}
`,
  },
  breaksKotlin: {
    language: "kotlin",
    text: `class A {
  val b: Int
    get() {
      return 1
    }
  fun c() {
    if (d.any { e ->
      f(e)
      g(e)
    }) {
      one()
    }
    h@
    for (i in j) {
      two()
    }
  }
}
`,
  },
  breaksSwift: {
    language: "swift",
    text: `if a.contains(where: { b in
  c(b)
  return d
}) {
  one()
}
`,
  },
  breaksBlood: {
    language: "blood",
    text: `fn f() -> () {
    if a.any({
        c()
        d()
    }) {
        one()
    }
}
`,
  },
  breaksPython: {
    language: "python",
    text: `if (a // b and
    c // d):
    one()
`,
  },
  breaksYaml: {
    language: "yaml",
    text: `? a: 1
  b: 2
: c: 1
  d: 2
`,
  },
  breaksMarkdown: {
    language: "markdown",
    text: `> Two
> lines
> ===
>
> one
`,
  },
  // What ends a statement is a `;` of its own, and words and brackets that come after one need it.
  endsBash: {
    language: "bash",
    text: `if echo \\;
  false; then
  one
elif { false
}; then
  two
elif { a;
}; then
  three
elif echo ";"
  b; then
  four
elif [ $(for c in d e
do f
done) ]; then
  five
elif [ $(if g
then h
fi) ]; then
  six
elif [ $(case i in
j) k
esac) ]; then
  seven
elif [ $(case i in
j) k ;;
esac) ]; then
  eight
elif (l
); then
  nine
elif { m &
}; then
  ten
elif test n = \\\\ ||
  o; then
  eleven
else
  twelve
fi
`,
  },
  endsGo: {
    language: "go",
    text: `package p

func f() {
\tif a(func() {
\t\tswitch b {
\t\tcase 1:
\t\t\tc()
\t\tdefault:
\t\t}
\t}) {
\t\td()
\t}
}
`,
  },
  endsJavascript: {
    language: "javascript",
    text: `if (a(() => {
  b = ";"
  c()
})) {
  one();
} else if (d(() => {
  switch (e) {
    case 1:
      f()
    default:
  }
})) {
  two();
} else if (g(() => {
  if (h) i()
  else j()
})) {
  three();
} else {
  four();
}
`,
  },
  endsRuby: {
    language: "ruby",
    text: `if a(if b
  c
end)
  one
elsif d(begin; e
  rescue
  f
end)
  two
elsif g(case h when i
  j
end)
  three
elsif k(while l do
  m
end)
  four
elsif n rescue o
  five
else
  six
end
`,
  },
  endsYaml: {
    language: "yaml",
    text: `? a: x;
  b: 2
: c: 1
  d: 2
`,
  },
  // The first lines of what these open are in a branch of their own.
  branchesC: {
    language: "c",
    text: `#if 0
static inline
#endif
void live(void) {
  work();
}
#ifdef A
int f(int a)
#else
int f(long a)
#endif
{
  work();
}
void g(int b
#ifdef A
  , int a
#endif
) {
  work();
}
`,
  },
  oneLineData: {
    language: "yaml",
    text: `"a # b": # why
  url: http://x/#y
  list:
    - name: one
      run: |
        # two
        three
`,
  },
  // Over 1,000 characters, of surrogate pairs, some of them where it is cut.
  longOpener: {
    language: "typescript",
    text: `function f(\n${Array.from({ length: 9 }, (_, i) => `  p${i} = "<&${"𝒳".repeat(70)}",\n`).join("")}) {\n  go();\n}\n`,
  },
  // The branch on line 3 can't be read.
  cut: {
    language: "python",
    text: `if a:
    one()
elif b:
    two(x y)
elif c:
    three()
else:
    four()
`,
  },
};

void test("openers over several lines and else chains, as the pinned rows get them", async () => {
  const answer: Record<string, unknown> = {};
  for (const [name, { language, text }] of Object.entries(OPENERS)) {
    answer[name] = {
      lines: await engine.highlightLines(text, language),
      blocks: await blocksOf(language, text),
    };
  }
  assert.deepEqual(answer, pinnedAnswer("openerBlocks.json"));
});

// The two sides of a diff whose hunks start inside blocks (web/src/test/nestedDiff.ts). The old
// side has one pinned line less around the inner ones, as a bare `{ }` isn't pinned.
const nested = (line7: string, line14: string, line21: string): string => `export function sync(
  items, opts) {
  const seen = new Set();
  for (const item of items) {
    if (!item.ready) continue;
    count(item);
    ${line7}
      item.parts.forEach((part) => {
        try {
          send(part);
          log(part);
          seen.add(part.id);
          count(part);
          ${line14}
          done(part);
        } catch (error) {
          if (opts.retry) {
            while (tries(part) > 0) {
              retry(part);
              wait(part);
              ${line21}
              tell(part);
              stop(part);
            }
          }
        }
      });
    }
  }
  return seen;
}
`;

void test("the two sides of a diff that starts inside blocks", async () => {
  const answer: Record<string, unknown> = {};
  for (const [side, text] of Object.entries({
    LEFT: nested("{", "flush();", "back();"),
    RIGHT: nested("if (item.parts.length > 0) {", "flush(part);", "back(part);"),
  })) {
    answer[side] = {
      lines: await engine.highlightLines(text, "typescript"),
      blocks: await blocksOf("typescript", text),
    };
  }
  assert.deepEqual(answer, pinnedAnswer("nestedBlocks.json"));
});

// Two components as they are in the diff pane, for web/src/lib/pins.browser.test.ts.
void test("real components, as the pinned rows get them", async () => {
  const answer: Record<string, unknown> = {};
  for (const name of ["reactionMenu", "nestedProviders"]) {
    const file = join(process.cwd(), "test", "fixtures", "blocks", `${name}.tsx.txt`);
    const text = readFileSync(file, "utf8");
    answer[name] = {
      lines: await engine.highlightLines(text, "tsx"),
      blocks: await blocksOf("tsx", text),
    };
  }
  assert.deepEqual(answer, pinnedAnswer("realBlocks.json"));
});
