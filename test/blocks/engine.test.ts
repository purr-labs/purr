import { test } from "node:test";
import assert from "node:assert/strict";

import { Node } from "web-tree-sitter";

import { missingToken } from "../../src/blocks/exemptions.ts";
import { blockGrammarFor } from "../../src/blocks/grammars.ts";
import { blockQueryForGrammar } from "../../src/blocks/queries.ts";
import { GRAMMAR_IDS, LANGUAGE_GRAMMARS } from "../../src/highlight/policy.ts";
import {
  blocksByQuery,
  blocksOf,
  markedText,
  openerText,
  outlineOf,
  parserFor,
} from "../helpers/blocks.ts";

// What a query can ask of the engine, whatever the language. The queries here are made up: they
// read `do` and `while` as the words another language would open and close its blocks with.

const DO_WHILE = `(do_statement "do" @open body: (_) @body "while" @close) @block.loop`;

void test("a tag's name is the first thing in it, whatever the grammar calls it", async () => {
  const query = `
    (element (start_tag) @open (end_tag) @close) @block.entry
    (element (self_closing_tag "/>" @close) @open) @block.entry`;
  const code = ['<p class="a"', '  id="b">', "  c", "  <br", "  />", "</p>"];
  const blocks = (await blocksByQuery("html", query, code))!;
  assert.equal(outlineOf(blocks), "entry 1-6\n  entry 4-5");
  assert.equal(openerText(blocks[0]!, code), '<p class="a"\n  id="b">');
  assert.equal(openerText(blocks[1]!, code), "<br");
  assert.deepEqual(
    blocks.map((block) => markedText(block, code)),
    [
      ["<p", "</p>"],
      ["<br", "/>"],
    ],
  );
});

void test("words can open and close a block, and are marked whole", async () => {
  const code = ["x; do", "  go();", "while (a);"];
  const blocks = await blocksByQuery("javascript", DO_WHILE, code);
  assert.equal(outlineOf(blocks!), "loop 1-3");
  assert.deepEqual(markedText(blocks![0]!, code), ["do", "while"]);
  assert.equal(openerText(blocks![0]!, code), "do");
});

void test("a closing word may be outside the body, and the code after it is not in the block", async () => {
  const query = `(if_statement "if" @open consequence: (_) @body
    alternative: (else_clause "else" @close)) @block.if`;
  const code = ["if (a &&", "    b) // why", "  go();", "else", "  stop();"];
  const [block] = (await blocksByQuery("javascript", query, code))!;
  assert.equal(block!.close, 4);
  assert.deepEqual(markedText(block!, code), ["if", "else"]);
  // What is between the word and the body is part of the opener too.
  assert.equal(openerText(block!, code), "if (a &&\n    b)");
});

void test("a token over several lines is marked on its first", async () => {
  const query = `(heredoc_redirect (heredoc_body) @open (heredoc_end) @close) @block.entry`;
  const code = ["cat <<END", "one", "two", "END"];
  const [block] = (await blocksByQuery("bash", query, code))!;
  assert.deepEqual(markedText(block!, code), ["one", "END"]);
});

void test("nothing between an opening and a closing word is no block", async () => {
  // The tokens can be deeper in the body than its own children.
  const query = `(switch_statement body: (switch_body "{" @open "}" @close)) @block.switch @body`;
  const empty = ["switch (x) {", "}"];
  assert.deepEqual(await blocksByQuery("javascript", query, empty), []);
  const full = ["switch (x) {", "  default:", "}"];
  assert.equal(outlineOf((await blocksByQuery("javascript", query, full))!), "switch 1-3");
});

void test("only text, which is no node, can be between a body and a closer outside it", async () => {
  const query = `
    (if_statement
      consequence: (statement_block "{" @open) @body
      alternative: (else_clause "else" @close)) @block.if`;
  const code = ["if (a) {}", "// b", "else c();"];
  assert.equal(outlineOf((await blocksByQuery("javascript", query, code))!), "if 1-3");
});

void test("without a closing token a block runs to the end of its body", async () => {
  const query = `(labeled_statement ":" @open body: (_) @body) @block.entry`;
  const code = ["a:", "  go(", "    1)", "  // not in it", "x"];
  const [block] = (await blocksByQuery("javascript", query, code))!;
  assert.equal(outlineOf([block!]), "entry 1-3");
  assert.equal(openerText(block!, code), "a:");
  assert.equal(block!.marks, undefined);
});

void test("line breaks and text that is in no token of its own are seen where a block ends", async () => {
  const sections = `(section (atx_heading) @open) @block.entry @body`;
  // The markup runs on over the blank lines, and a list ends in a node with nothing in it.
  const text = [
    "# A",
    "",
    "<p>",
    "</p>",
    "",
    "",
    "# B",
    "",
    "- a",
    "- b",
    "",
    "",
    "# C",
    "",
    "    d",
  ];
  const blocks = (await blocksByQuery("markdown", sections, [...text, "    e", "", "", ""]))!;
  assert.equal(outlineOf(blocks), "entry 1-4\nentry 7-10\nentry 13-16");
  // The heading's own line break is not part of the opener.
  assert.deepEqual(blocks[0]!.openerEnd, { line: 1, column: "# A".length });

  const scalars = `(block_mapping_pair ":" @open value: (block_node) @body) @block.entry`;
  const scalar = (await blocksByQuery("yaml", scalars, ["a: |", "  b", "  c", "", "d: 1"]))!;
  assert.equal(outlineOf(scalar), "entry 1-3");
});

void test("one branch can end at the word the next one starts with", async () => {
  // As where the statements of a branch have no node of their own.
  const query = `
    (if_statement "if" @open alternative: (else_clause "else" @close)) @block.if @body
    (if_statement alternative: (else_clause "else" @open) @block.else @body) @else.in`;
  const code = ["if (a)", "  go();", "else", "  stop();"];
  const blocks = (await blocksByQuery("javascript", query, code))!;
  assert.equal(outlineOf(blocks), "if 1-3\nelse 3-4");
  assert.equal(blocks[1]!.elseOf, 0);
  assert.equal(blocks[1]!.elseCut, undefined);
});

void test("comments are not what an opener ends with", async () => {
  const query = `
    (while_statement (_) @head . (statement_block "{" @open "}" @close)) @block.loop @body`;
  for (const comments of [[], ["// b"], ["/* b */ // c", "", "// d"]]) {
    const code = ["while (a)", ...comments, "{", "  go();", "}"];
    const [block] = (await blocksByQuery("javascript", query, code))!;
    assert.equal(openerText(block!, code), "while (a)");
  }
  // With no code before them there is no head.
  const bare = `(statement_block (_) @head . (expression_statement) @open "}" @close) @block.scope @body`;
  assert.deepEqual(await blocksByQuery("javascript", bare, ["{", "// a", "b()", "}"]), []);
});

const DIRECTIVES = `
  (directive "#if" @directive.if) @head
  (directive "#elseif" @directive.else) @head
  (directive "#else" @directive.else) @head
  (directive "#endif" @directive.if.end)
  (if_statement "{" @open "}" @close) @block.if @body`;

void test("a block across a directive without its pair is not shown", async () => {
  const code = (...lines: string[]): string[] => ["if a {", "  b()", ...lines, "  c()", "}"];
  const shown = async (...lines: string[]): Promise<string> =>
    outlineOf((await blocksByQuery("swift", DIRECTIVES, code(...lines)))!);
  assert.equal(await shown("#if A", "#endif"), "if 1-6");
  for (const lines of [["#endif"], ["#else"], ["#if A"], ["#endif", "#endif"]])
    assert.equal(await shown(...lines), "", lines.join());
});

void test("directives on lines of their own are paired like brackets", async () => {
  const code = [
    "#if os(iOS)",
    "#if A && B",
    "a()",
    "#endif",
    "if c {",
    "  b()",
    "}",
    "#elseif os(macOS)",
    "c()",
    "#else",
    "d()",
    "#endif",
  ];
  const blocks = (await blocksByQuery("swift", DIRECTIVES, code))!;
  assert.equal(outlineOf(blocks), "if 1-8\n  if 2-4\n  if 5-7\nelse 8-10\nelse 10-12");
  // The opener is the whole line, though only its word is marked.
  assert.equal(openerText(blocks[1]!, code), "#if A && B");
  assert.deepEqual(markedText(blocks[0]!, code), ["#if", "#elseif"]);
  assert.deepEqual(markedText(blocks[4]!, code), ["#else", "#endif"]);
  assert.deepEqual(
    blocks.map((block) => block.elseOf),
    [undefined, undefined, undefined, 0, 3],
  );
});

void test("with a directive that has no pair, none make blocks", async () => {
  const paired = ["#if A", "a()", "#endif", "if c {", "  b()", "}"];
  for (const extra of ["#if B", "#endif", "#else"]) {
    for (const code of [
      [extra, ...paired],
      [...paired, extra],
    ]) {
      const blocks = (await blocksByQuery("swift", DIRECTIVES, code))!;
      assert.deepEqual(
        blocks.map((block) => code[block.start.line - 1]),
        ["if c {"],
        code.join("\n"),
      );
    }
  }
});

void test("directives with nothing between them are no block", async () => {
  const code = [
    "#if A",
    "",
    "#else",
    "a()",
    "#endif",
    "#if B",
    "#endif",
    "#if C",
    "// c",
    "#endif",
  ];
  const blocks = (await blocksByQuery("swift", DIRECTIVES, code))!;
  assert.equal(outlineOf(blocks), "else 3-5\nif 8-10");
  // The `else` is still the alternative to it.
  assert.deepEqual(
    blocks[0]!.elsePast?.map((opener) => openerText(opener, code)),
    ["#if A"],
  );
});

void test("a block without a closer ends before the directives around it", async () => {
  const query = `${DIRECTIVES}
    (switch_entry ":" @open) @block.case @body`;
  const outlined = async (code: string[]): Promise<string> =>
    outlineOf((await blocksByQuery("swift", query, ["switch a {", ...code, "}"]))!);
  const first = ["case 1:", "  a()"];
  const second = ["case 2:", "  b()"];
  for (const [before, after] of [
    [["#if A"], ["#endif"]],
    [
      ["// c", "#if A", "// c"],
      ["// c", "#endif", "// c"],
    ],
  ] as const) {
    const at = 4 + before.length;
    const ends = at + 1 + after.indexOf("#endif") + 1;
    assert.equal(
      await outlined([...first, ...before, ...second, ...after]),
      `case 2-3\nif ${4 + before.indexOf("#if A")}-${ends}\n  case ${at}-${at + 1}`,
    );
  }
  assert.equal(
    await outlined([
      ...first,
      "#if A",
      ...second,
      "#elseif B",
      "case 3:",
      "  c()",
      "#else",
      "case 4:",
      "  d()",
      "#endif",
    ]),
    "case 2-3\nif 4-7\n  case 5-6\nelse 7-10\n  case 8-9\nelse 10-13\n  case 11-12",
  );
  // One that is all inside is part of it.
  assert.equal(
    await outlined([
      ...first,
      "#if A",
      "  c()",
      "#else",
      "  d()",
      "#endif",
      "#if B",
      ...second,
      "#endif",
    ]),
    "case 2-8\n  if 4-6\n  else 6-8\nif 9-12\n  case 10-11",
  );
  // Also when none of them make blocks.
  assert.equal(await outlined([...first, "#if A", ...second]), "case 2-3\ncase 5-6");
});

void test("directives of two sorts close their own only", async () => {
  const query = `
    (directive "#if" @directive.if)
    (directive "#elseif" @directive.namespace)
    (directive "#else" @directive.namespace.end)
    (directive "#endif" @directive.if.end)`;
  const outlined = async (words: string[]): Promise<string> =>
    outlineOf((await blocksByQuery("swift", query, words))!);
  assert.equal(
    await outlined(["#if A", "#elseif B", "#else", "#endif"]),
    "if 1-4\n  namespace 2-3",
  );
  assert.equal(await outlined(["#if A", "#elseif B", "#endif", "#else"]), "");
});

// C's braces and its directives cross: an `#endif` can be a statement, or be missing from the tree.
const CROSSED = `
  "#ifndef" @directive.if
  "#ifdef" @directive.if
  "#endif" @directive.if.end
  ((preproc_directive) @directive.if.end (#eq? @directive.if.end "#endif"))
  (preproc_ifdef ["#ifdef" "#ifndef"] @directive.if name: (_) @head)
  (linkage_specification body: (_) @body) @block.namespace`;
const HEADER = `#ifndef A
#define A
#ifdef CPP
extern "C" {
#endif
int a;
#ifdef CPP
}
#endif
#endif`.split("\n");

void test("a directive missing from the tree is none, and one captured twice is one", async () => {
  const blocks = (await blocksByQuery("c", CROSSED, HEADER, {
    exemptions: [missingToken("#endif")],
  }))!;
  assert.equal(outlineOf(blocks), "if 1-10\n  if 3-5\n  namespace 4-8\n  if 7-9");
  // The later pattern is the one that counts, and it has the name.
  assert.equal(openerText(blocks[1]!, HEADER), "#ifdef CPP");
});

void test("a silent directive has its closer, and makes no block", async () => {
  const query = `${CROSSED}
    (translation_unit . (preproc_ifdef "#ifndef" @directive.if.silent))`;
  const blocks = (await blocksByQuery("c", query, HEADER, {
    exemptions: [missingToken("#endif")],
  }))!;
  assert.equal(outlineOf(blocks), "if 3-5\nnamespace 4-8\nif 7-9");
});

void test("a silent pattern wins over another, and makes no block", async () => {
  const query = `
    (labeled_statement ":" @open body: (_) @body) @block.entry
    (labeled_statement label: (_) @_label ":" @open body: (_) @body) @block.entry.silent
    (statement_block) @block.scope @body`;
  const code = ["a: {", "  go();", "}", "{", "  go();", "}"];
  assert.equal(
    outlineOf((await blocksByQuery("javascript", query, code))!),
    "scope 1-3\nscope 4-6",
  );
});

void test("an else does not say that it follows a branch that is silent", async () => {
  const query = `
    (if_statement consequence: (_) @body) @block.if
    (if_statement condition: (parenthesized_expression (call_expression))
      consequence: (_) @body) @block.if.silent
    (if_statement alternative: (else_clause (statement_block) @body) @block.else) @else.in`;
  const elseOf = async (condition: string): Promise<(number | boolean | undefined)[]> => {
    const code = [`if (${condition}) {`, "  b();", "} else {", "  c();", "}"];
    const block = (await blocksByQuery("javascript", query, code))!.at(-1)!;
    return [block.elseOf, block.elseCut, block.elsePast?.length];
  };
  assert.deepEqual(await elseOf("a"), [0, undefined, undefined]);
  assert.deepEqual(await elseOf("a()"), [undefined, true, undefined]);
});

void test("a missing token the grammar data exempts costs nothing", async () => {
  const query = `(function_definition body: (_) @body) @block.function`;
  const outlined = async (code: string[], types: string[]): Promise<string | null> => {
    const exemptions = [missingToken(...types)];
    const blocks = await blocksByQuery("c", query, code, { exemptions });
    return blocks && outlineOf(blocks);
  };
  const macro = ["void f() {", '  MACRO("a")', "  go();", "}"];
  assert.equal(await outlined(macro, []), null);
  assert.equal(await outlined(macro, [";"]), "function 1-4");
  const unclosed = ["void f() {", "  go();", "}", "void g() {", "  go();"];
  assert.equal(await outlined(unclosed, [";"]), null);
});

void test("an error between two directives drops their block", async () => {
  const code = ["#if A", "a()", "let = = 3", "#else", "b()", "#endif"];
  const blocks = (await blocksByQuery("swift", DIRECTIVES, code))!;
  assert.equal(outlineOf(blocks), "else 4-6");
  assert.deepEqual([blocks[0]!.elseOf, blocks[0]!.elseCut], [undefined, true]);
});

void test("a pair of brackets is one block, the one that starts first", async () => {
  const query = `
    (statement_block) @block.scope @body
    (switch_default ":" . (statement_block "{" @open "}" @close)) @block.case @body`;
  const code = ["switch (x) {", "  default: {", "    go();", "  }", "}"];
  assert.equal(outlineOf((await blocksByQuery("javascript", query, code))!), "case 2-4");
});

void test("the node types of annotations are skipped where a block starts", async () => {
  const code = ["@a", "@b()", "export class A {", "  x = 1;", "}"];
  const query = `(class_declaration body: (_) @body) @block.class`;
  const startOf = async (annotations: string[]): Promise<unknown> =>
    (await blocksByQuery("typescript", query, code, { annotations }))![0]!.start;
  assert.deepEqual(await startOf(["decorator"]), (await blocksOf("typescript", code))[0]!.start);
  // Beside other words in a node, only the annotations are passed over.
  const java = ["class A {", "  @B", '  @C("d") public', "  void e() {", "    go();", "  }", "}"];
  const [method] = (await blocksByQuery(
    "java",
    `(method_declaration body: (_) @body) @block.method`,
    java,
    { annotations: ["annotation", "marker_annotation"] },
  ))!;
  assert.equal(openerText(method!, java), "public\n  void e() {");
  const bare = ["class A {", "  @B", "  void e() {", "    go();", "  }", "}"];
  const [only] = (await blocksByQuery(
    "java",
    `(method_declaration body: (_) @body) @block.method`,
    bare,
    { annotations: ["annotation", "marker_annotation"] },
  ))!;
  assert.equal(openerText(only!, bare), "void e() {");
  const commented = bare.toSpliced(2, 0, "  // why", "  /* not */");
  const [same] = (await blocksByQuery(
    "java",
    `(method_declaration body: (_) @body) @block.method`,
    commented,
    { annotations: ["annotation", "marker_annotation"] },
  ))!;
  assert.equal(openerText(same!, commented), "void e() {");
});

void test("what the grammar data says is apart from a block is not its start", async () => {
  const code = ["A_MACRO", "", "// why", "inline void go() {", "  a();", "}"];
  const query = `(function_definition body: (_) @body) @block.function`;
  const startIn = async (lines: string[]): Promise<number> => {
    const blocks = await blocksByQuery("cpp", query, lines, {
      exemptions: [(error) => error.isError],
      isApart: (part, next) =>
        part.type === "type_identifier" && next.startPosition.row > part.endPosition.row + 1,
    });
    return blocks![0]!.start.line;
  };
  assert.equal(await startIn(code), 4);
  assert.equal(await startIn(["a_type", "go() {", "  a();", "}"]), 1);
  // The grammar takes `void` for an error here, and that is where the function starts.
  assert.equal(await startIn(["A_MACRO", "", "void", "go() {", "  a();", "}"]), 3);
});

void test("a block doesn't start at a token that is missing", async () => {
  // The grammar has a `&` before each combinator, missing at the end of the code before it.
  const code = [
    ".a {",
    "  /* b */",
    "  > i {",
    "    c: d;",
    "  }",
    "",
    "  ~ ul > li {",
    "    e: f;",
    "  }",
  ];
  const blocks = await blocksByQuery(
    "scss",
    `(rule_set (block) @body) @block.entry`,
    [...code, "}"],
    {
      exemptions: [(error) => error.isMissing],
    },
  );
  assert.deepEqual(
    blocks!.map(({ start }) => `${start.line}:${start.column}`),
    ["1:0", "3:2", "7:2"],
  );
  assert.equal(openerText(blocks![2]!, code), "~ ul > li {");
});

// An error far from the first block, with `inside` in it.
const withError = (inside: string): string[] => ["do {", "  go();", "} while (a);", inside];

void test("an opening word without its closer in an error leaves the file without blocks", async () => {
  const grammar = { closers: { "(": ")", do: "while" } };
  const outlined = async (inside: string, given?: typeof grammar): Promise<string | null> => {
    const blocks = await blocksByQuery("javascript", DO_WHILE, withError(inside), given);
    return blocks && outlineOf(blocks);
  };
  assert.equal(await outlined("x y do"), "loop 1-3");
  assert.equal(await outlined("x y do", grammar), null);
  assert.equal(await outlined("x y while z", grammar), null);
  assert.equal(await outlined("x y z", grammar), "loop 1-3");
});

void test("the same word in code without an error, inside one, upsets nothing", async () => {
  // `while` closes a `do` here, and a loop of its own has none.
  const grammar = { closers: { "(": ")", do: "while" } };
  const code = withError("x y (() => { while (b) go(); }) # z");
  const blocks = await blocksByQuery("javascript", DO_WHILE, code, grammar);
  assert.equal(blocks && outlineOf(blocks), "loop 1-3");
});

void test("a missing word leaves the file without blocks, also where words are named nodes", async () => {
  const query = `(column_definitions "(" @open ")" @close) @block.entry @body`;
  const without = { closers: { "(": ")" } };
  const grammar = { closers: { "(": ")", keyword_case: "keyword_end" } };
  const code = (select: string): string[] => ["CREATE TABLE a (", "  b int", ");", select];
  const outlined = async (
    select: string,
    given: typeof without | typeof grammar,
  ): Promise<string | null> => {
    const blocks = await blocksByQuery("sql", query, code(select), given);
    return blocks && outlineOf(blocks);
  };
  for (const select of [
    "SELECT CASE WHEN a THEN 1 FROM x;",
    "BEGIN; SELECT (CASE WHEN a THEN 1);",
  ]) {
    assert.equal(await outlined(select, without), "entry 1-3", select);
    assert.equal(await outlined(select, grammar), null, select);
  }
  assert.equal(await outlined("SELECT CASE WHEN a THEN 1 END FROM x;", grammar), "entry 1-3");
});

void test("a long run of comments is walked once", async () => {
  // Each of these reads searches the parent's children from the start.
  const { prototype } = Node;
  const names = ["previousSibling", "nextSibling", "previousNamedSibling", "nextNamedSibling"];
  const own = names.map((name) => Object.getOwnPropertyDescriptor(prototype, name)!);
  let reads = 0;
  for (const [i, name] of names.entries()) {
    Object.defineProperty(prototype, name, {
      configurable: true,
      get(this: Node): unknown {
        reads++;
        return own[i]!.get!.call(this);
      },
    });
  }
  const readsOf = async (language: string, code: string): Promise<number> => {
    reads = 0;
    assert.ok((await blocksOf(language, code)).length > 0);
    return reads;
  };
  try {
    for (const [language, before, mark, after] of [
      ["typescript", "function f() {\n", "//\n", "{\n  a();\n}\n}\n"],
      ["typescript", "switch (a) {\ncase 1:\n  a();\n", "//\n", "case 2:\n}\n"],
      ["python", "if a:\n  b()\n", "  #\n", "c()\n"],
      ["csharp", "void F() {\n", "//\n", "{\n  a();\n}\n}\n"],
      ["csharp", "switch (a) {\ncase 1:\n  a();\n", "//\n", "case 2:\n  b();\n}\n"],
      ["swift", "switch a {\ncase 1:\n  a()\n", "//\n", "case 2:\n  b()\n}\n"],
    ] as const) {
      const few = await readsOf(language, before + mark.repeat(10) + after);
      const many = await readsOf(language, before + mark.repeat(1_000) + after);
      assert.equal(many, few, `${language}: ${before}`);
    }
  } finally {
    for (const [i, name] of names.entries()) Object.defineProperty(prototype, name, own[i]!);
  }
});

// What these grammars make of a stray word is no error: a command, or a name.
const BASH = `
  (if_statement "then" @open "fi" @close) @block.if @body
  (for_statement body: (do_group "do" @open "done" @close) @body) @block.loop
  (function_definition body: (_) @body) @block.function`;
const BASH_MISREAD = `
  ((command name: (command_name (word) @_word)) @misread.open (#any-of? @_word "then" "do"))
  ((command name: (command_name (word) @_word)) @misread.close (#any-of? @_word "fi" "done"))
  ((command_name (word) @misread) (#any-of? @misread "elif" "else" "esac" "}"))`;
const RUBY = `
  (method "def" @open body: (_) @body "end" @close) @block.method
  (do_block "do" @open body: (_) @body "end" @close) @block.callback
  (class "class" @open body: (_) @body "end" @close) @block.class`;
const RUBY_MISREAD = `
  ([(program (identifier) @misread)
    (body_statement (identifier) @misread)
    (binary (identifier) @misread)]
    (#any-of? @misread "do" "end"))`;

void test("a word the query calls misread leaves the file without blocks", async () => {
  const outlined = async (
    language: string,
    query: string,
    code: string[],
  ): Promise<string | null> => {
    const blocks = await blocksByQuery(language, query, code);
    return blocks && outlineOf(blocks);
  };
  const script = ["if a; then", "  if b; then", "    c", "  fi", "  d", "fi"];
  assert.equal(await outlined("bash", BASH + BASH_MISREAD, script), "if 1-6\n  if 2-4");
  const noIf = script.with(1, "  b; then");
  // The outer block would end at the inner one's word.
  assert.equal(await outlined("bash", BASH, noIf), "if 1-4");
  assert.equal(await outlined("bash", BASH + BASH_MISREAD, noIf), null);

  const ruby = ["class A", "  def b", "    c.each do |d|", "      e", "    end", "  end", "end"];
  const whole = "class 1-7\n  method 2-6\n    callback 3-5";
  assert.equal(await outlined("ruby", RUBY + RUBY_MISREAD, ruby), whole);
  const noDo = ruby.with(2, "    c.each |d|");
  assert.equal(await outlined("ruby", RUBY, noDo), "class 1-6\n  method 2-5");
  assert.equal(await outlined("ruby", RUBY + RUBY_MISREAD, noDo), null);
});

void test("misread words that are a pair side by side cost only their own block", async () => {
  const query = BASH + BASH_MISREAD;
  const outlined = async (code: string[]): Promise<string | null> => {
    const blocks = await blocksByQuery("bash", query, code);
    return blocks && outlineOf(blocks);
  };
  // On the line after two assignments the grammar takes `for` for a command.
  const loop = ["if b; then", "  a=1 x=2", "  for c in d; do", "    e", "  done", "fi"];
  assert.equal(await outlined(loop), "if 1-6");
  assert.equal(await outlined(loop.with(1, "  a=1")), "if 1-6\n  loop 3-5");
  // One of the two alone, or each in another block.
  assert.equal(await outlined(loop.toSpliced(4, 1)), null);
  assert.equal(await outlined(["if b; then", "  c", "fi", "done", "do"]), null);
  const inLoop = ["for a in b; do", "  c in d; do", "    e", "  done", "  f", "done"];
  assert.equal(await outlined(inLoop), null);
});

void test("a word the query calls misread can be used where it is right", async () => {
  const script = ["f() {", "  echo done fi", "  done=then", '  "$done"', "}"];
  const [f] = (await blocksByQuery("bash", BASH + BASH_MISREAD, script))!;
  assert.equal(f!.close, 5);
  const ruby = ["def end(a)", "  a.end", "  (1..2).end", "  b(end: :end)", "end", "alias end f"];
  const [method] = (await blocksByQuery("ruby", RUBY + RUBY_MISREAD, ruby))!;
  assert.equal(method!.close, 5);
});

void test("a head is where the opener ends, and the block has to have a closer", async () => {
  const query = (close: string): string =>
    `(do_statement "do" @open @head body: (_) @body ${close}) @block.loop`;
  const code = ["do", "  go();", "while (a);"];
  const [block] = (await blocksByQuery("javascript", query('"while" @close'), code))!;
  assert.equal(openerText(block!, code), "do");
  assert.deepEqual(await blocksByQuery("javascript", query('"while"'), code), []);
  const ahead = `(if_statement condition: (_) @head "then" @open "fi" @close) @block.if @body`;
  const shell = ["if a &&", "  b", "then", "  go", "fi"];
  const [branch] = (await blocksByQuery("bash", ahead, shell))!;
  assert.equal(openerText(branch!, shell), "if a &&\n  b");
  assert.deepEqual(markedText(branch!, shell), ["then", "fi"]);
});

void test("the last of the branches that are inside one another ends at the closer of them all", async () => {
  const query = `
    (if alternative: (elsif) @else.first "end" @else.end)
    (if "if" @open consequence: (_) @body alternative: (elsif "elsif" @close)) @block.if
    (if
      alternative: (elsif "elsif" @open consequence: (_) @body alternative: (_ . _ @close))
      @block.else) @else.in
    (elsif
      alternative: (elsif "elsif" @open condition: (_) @head consequence: (_) @body !alternative)
      @block.else) @else.in
    (elsif alternative: (else "else" @open @head . (_)) @block.else @body) @else.in`;
  const branches = async (...more: string[]): Promise<string> =>
    outlineOf((await blocksByQuery("ruby", query, ["if a", "  b", ...more, "end"]))!);
  assert.equal(await branches("elsif c", "  d", "elsif e", "  f"), "if 1-3\nelse 3-5\nelse 5-7");
  assert.equal(await branches("elsif c", "  d", "else", "  f"), "if 1-3\nelse 3-5\nelse 5-7");
  // A branch with nothing in it is no block, and is passed.
  assert.equal(await branches("elsif c", "  # d", "elsif e", "  f"), "if 1-3\nelse 5-7");
});

void test("a block without a closer can end with the text of a heredoc, not with a comment", async () => {
  const code = ["case a", "when 1", "  b <<~X", "    c", "  X", "  # d", "end"];
  const query = `(when "when" @open body: (_) @body) @block.case`;
  const ends = async (heredocs: string[]): Promise<string> =>
    outlineOf((await blocksByQuery("ruby", query, code, { heredocs }))!);
  assert.equal(await ends(["heredoc_body"]), "case 2-5");
  // And so it can in a file with directives, which could come after its last code.
  const directives = `((comment) @directive.if (#eq? @directive.if "#if"))
    ((comment) @directive.if.end (#eq? @directive.if.end "#endif"))`;
  const all = (await blocksByQuery("ruby", query + directives, [...code, "#if", "b", "#endif"], {
    heredocs: ["heredoc_body"],
  }))!;
  assert.match(outlineOf(all), /case 2-5/);
  assert.equal(await ends([]), "case 2-3");
});

void test("a block can end before its body does, at the last of the nodes the query names", async () => {
  const code = ["a: b", "\tgo", "", "ifdef C", "\tstop", "endif", "ifdef D", "E = 1", "endif", ""];
  const query = (until: string): string =>
    `(rule ":" @open (recipe [(recipe_line) (conditional (recipe_line))] ${until}) @body) @block.entry`;
  assert.equal(outlineOf((await blocksByQuery("make", query("@until"), code))!), "entry 1-6");
  assert.equal(outlineOf((await blocksByQuery("make", query(""), code))!), "entry 1-9");
});

// Headings of a file without sections of its own in the tree: `#`, `##` and the lines under them.
const HEADINGS = `
  (atx_heading (atx_h1_marker) (inline)? @head) @section.entry.1
  (atx_heading (atx_h2_marker) (inline)? @head) @section.entry.2
  (setext_heading (paragraph) @head) @section.entry.2`;

void test("a heading's block runs to the next one of its rank or above it", async () => {
  const code = ["# a", "", "b", "", "## c", "d", "", "## e", "f", "g", "", "# h", "i", ""];
  const blocks = (await blocksByQuery("markdown", HEADINGS, code))!;
  assert.equal(outlineOf(blocks), "entry 1-10\n  entry 5-6\n  entry 8-10\nentry 12-13");
  assert.equal(openerText(blocks[1]!, code), "## c");
  assert.equal(blocks[1]!.marks, undefined);
  // A heading with nothing under it is no block, and a rank can be left out.
  const gaps = ["## a", "# b", "## c", "## d", "e"];
  const found = (await blocksByQuery("markdown", HEADINGS, gaps))!;
  assert.equal(outlineOf(found), "entry 2-5\n  entry 4-5");
});

void test("a heading's opener ends at its head", async () => {
  const code = ["a", "b", "---", "c"];
  const [block] = (await blocksByQuery("markdown", HEADINGS, code))!;
  assert.equal(openerText(block!, code), "a\nb");
  assert.equal(block!.close, 4);
});

void test("headings in what is apart end with it, and end none outside it", async () => {
  const code = ["# a", "", "- # b", "  c", "- # d", "  e", "", "f"];
  const inside = `${HEADINGS}\n(list_item) @section.apart`;
  const blocks = (await blocksByQuery("markdown", inside, code))!;
  assert.equal(outlineOf(blocks), "entry 1-8\n  entry 3-4\n  entry 5-6");
});

void test("the comments before a heading are not in the block it ends", async () => {
  const code = ["[a]", "b = 1", "; c", "", "; d", "; e", "[f]", "g = 1", "; h", ""];
  const query = `(section_name) @section.entry.1`;
  const comments = `${query}\n(comment) @section.comment`;
  const outlined = async (source: string): Promise<string> =>
    outlineOf((await blocksByQuery("ini", source, code))!);
  assert.equal(await outlined(comments), "entry 1-2\nentry 7-8");
  assert.equal(await outlined(query), "entry 1-6\nentry 7-9");
});

void test("a heading's block is dropped with an error in it, and the one after it is kept", async () => {
  const code = ["[a]", "b = 1", "c", "d = 2", "[e]", "f = 1", ""];
  const blocks = await blocksByQuery("ini", `(section_name) @section.entry.1`, code, {
    exemptions: [],
  });
  assert.equal(outlineOf(blocks!), "entry 5-6");
});

void test("a block that has to be closed leaves the file without blocks if nothing closes it", async () => {
  const open = `(element . (start_tag) @open @misread.unclosed) @block.entry @body`;
  const closed = `(element . (start_tag) @open (end_tag) @close .) @block.entry`;
  const query = `${open}\n${closed}`;
  const whole = ["<ul>", "  <li>", "    a", "  </li>", "</ul>"];
  assert.equal(outlineOf((await blocksByQuery("html", query, whole))!), "entry 1-5\n  entry 2-4");
  assert.equal(await blocksByQuery("html", query, whole.toSpliced(3, 1)), null);
});

void test("an exemption is asked about brackets on their own and missing ones too", async () => {
  const query = `(object) @block.object @body`;
  for (const code of [
    ["{", '  "a": {', '    "b": 1 ]', "  }", "}"],
    ["{", '  "a": {', '    "b": [1', "  }", "}"],
  ]) {
    assert.equal(await blocksByQuery("json", query, code, { exemptions: [] }), null);
    const blocks = await blocksByQuery("json", query, code, { exemptions: [() => true] });
    assert.equal(outlineOf(blocks!), "object 1-5\n  object 2-4");
  }
});

void test("the code before a body is not looked for from the top of the file", async () => {
  const own = Object.getOwnPropertyDescriptor(Node.prototype, "parent")!;
  let reads = 0;
  Object.defineProperty(Node.prototype, "parent", {
    configurable: true,
    get(this: Node): unknown {
      reads++;
      return own.get!.call(this);
    },
  });
  try {
    await blocksOf("python", "if a:\n  b()\n".repeat(50));
  } finally {
    Object.defineProperty(Node.prototype, "parent", own);
  }
  assert.equal(reads, 0);
});

void test("what the grammar data names for joining lines is in the grammars", async () => {
  const literals = new Set<string>();
  const named = new Set<string>();
  for (const id of GRAMMAR_IDS) {
    if (!blockQueryForGrammar(id)) continue;
    const { language } = await parserFor(
      Object.entries(LANGUAGE_GRAMMARS).find(([, grammar]) => grammar === id)?.[0] ?? id,
    );
    const types = new Set(
      Array.from({ length: language!.nodeTypeCount }, (_, i) => language!.nodeTypeForId(i)),
    );
    const grammar = blockGrammarFor(id);
    for (const type of [...grammar.lists, ...grammar.ownLines, ...grammar.flowing])
      assert.ok(types.has(type), `${id}: ${type}`);
    for (const type of grammar.literals) {
      literals.add(type);
      if (types.has(type)) named.add(type);
    }
  }
  assert.deepEqual(named, literals);
});

void test("an opener with more code than a row shows is not read to its end", async () => {
  const joinTo = async (code: string[]): Promise<number | undefined> => {
    const [block] = (await blocksByQuery(
      "javascript",
      "(if_statement consequence: (_) @body) @block.if",
      code,
    ))!;
    return block!.joinTo;
  };
  const listOf = (count: number): string[] => [
    "if ([",
    ...Array.from({ length: count }, () => "  abcdefgh,"),
    "]) {",
    "  b();",
    "}",
  ];
  assert.equal(await joinTo(listOf(50)), undefined);
  const cut = await joinTo(listOf(5_000));
  assert.ok(cut !== undefined && cut > 100 && cut < 130, `${cut}`);
});

void test("the last token of blocks in one another is looked for once", async () => {
  const own = Object.getOwnPropertyDescriptor(Node.prototype, "lastChild")!;
  let reads = 0;
  Object.defineProperty(Node.prototype, "lastChild", {
    configurable: true,
    get(this: Node): unknown {
      reads++;
      return own.get!.call(this);
    },
  });
  const readsOf = async (depth: number): Promise<number> => {
    reads = 0;
    const code = `${"- ".repeat(depth)}a: 1\n${"  ".repeat(depth)}b: 2\n`;
    assert.equal((await blocksOf("yaml", code)).length, depth);
    return reads;
  };
  try {
    const few = await readsOf(50);
    const many = await readsOf(150);
    assert.ok(many < 4 * few, `${many} reads, ${few} for a third of the depth`);
  } finally {
    Object.defineProperty(Node.prototype, "lastChild", own);
  }
});

// Two sides of a conflict that each have an end and a start, in code where a marker is no error.
const CONFLICT = `macro_rules! a {
    (b) => {
        c
<<<<<<< ours
    };
    (d) => {
||||||| base
    };
    (e) => {
=======
    };
    (f) => {
>>>>>>> theirs
        g
    };
    (h) => {
        i
    };
}`;

void test("a block doesn't start in one side of a conflict and end in another", async () => {
  const rules = `(macro_definition "{" @open "}" @close) @block.block @body
    (macro_rule "=>" @open right: (_) @body) @block.case`;
  const braces = `(token_tree "{" @open "}" @close) @block.scope @body`;
  const outlined = async (text: string, query = rules): Promise<string> =>
    outlineOf((await blocksByQuery("rust", query, text.split("\n")))!);
  // What is around the conflict, and what is beside it, is the same in both.
  assert.equal(await outlined(CONFLICT), "block 1-19\n  case 16-18");
  assert.equal(await outlined(CONFLICT.replaceAll("\n", "\r\n")), "block 1-19\n  case 16-18");
  const inside = ["a! {", "<<<<<<< ours", "  {", "    b", "  }", "=======", ">>>>>>> theirs", "}"];
  assert.equal(await outlined(inside.join("\n"), braces), "scope 1-8\n  scope 3-5");
  // A line like the one between the sides, in one of them, doesn't hide that one.
  const block = ["  {", "    b"];
  const own = [
    "a! {",
    "<<<<<<< ours",
    "=======",
    ...block,
    "=======",
    "  }",
    ">>>>>>> theirs",
    "}",
  ];
  assert.equal(await outlined(own.join("\n"), braces), "scope 1-9");
  const base = ["a! {", "<<<<<<< ours", "=======", ...block, "||||||| base", "  }"];
  const withBase = [...base, "=======", ">>>>>>> theirs", "}"];
  assert.equal(await outlined(withBase.join("\n"), braces), "scope 1-10");
  // One marker on its own is no conflict.
  const lone = ["a! {", "  {", "=======", "    b", "  }", "}"];
  assert.equal(await outlined(lone.join("\n"), braces), "scope 1-6\n  scope 2-5");
});
