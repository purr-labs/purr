import { test } from "node:test";
import assert from "node:assert/strict";

import { blocksByQuery, blocksOf, markedText, openerText, outlineOf } from "../helpers/blocks.ts";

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
  const grammar = { closers: { "(": ")", keyword_case: "keyword_end" } };
  const code = (select: string): string[] => ["CREATE TABLE a (", "  b int", ");", select];
  const outlined = async (select: string, given?: typeof grammar): Promise<string | null> => {
    const blocks = await blocksByQuery("sql", query, code(select), given);
    return blocks && outlineOf(blocks);
  };
  for (const select of [
    "SELECT CASE WHEN a THEN 1 FROM x;",
    "BEGIN; SELECT (CASE WHEN a THEN 1);",
  ]) {
    assert.equal(await outlined(select), "entry 1-3", select);
    assert.equal(await outlined(select, grammar), null, select);
  }
  assert.equal(await outlined("SELECT CASE WHEN a THEN 1 END FROM x;", grammar), "entry 1-3");
});
