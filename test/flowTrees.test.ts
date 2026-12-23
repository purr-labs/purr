import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Language, Parser } from "web-tree-sitter";

import { GRAMMAR_IDS } from "../src/highlight/policy.ts";
import type { OutlineSyntaxNode } from "../src/symbols/extract.ts";
import { flowTreeFor } from "../src/symbols/flowTrees/index.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";

/** Every shape the view changes, with a comment wherever one can break it. */
const BLOOD = `namespace app
/// A pool.
pub struct app.Pool<T> { size: u64, items: List<T> }
fn Pool.new(n: u64) -> Pool { Pool { size: n, items: [] } }
fn Pool.grow(mut p: Pool, by: u64) -> u64 {
    // é: columns after it still count
    p // the pool
        .size = p.size + (by)
    p.each(|a, b| a + b)
    let (x, y) = (by, "é $by and \${p.size}")
    match find(x, y) { .Some(hit) => use(hit), .None => stop() }
    if x is .Some(v) { return v }
    std.Map.new<u64>(x, limit: y)
    Vec<f64>.new()
    p.size // the result
}
fn Pool.drop(p: Pool) {}
test "one" { let z = 1; use(z) }
`;

void test("a grammar without a view keeps its own tree", () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only its identity is read
  const root = {} as OutlineSyntaxNode;
  for (const id of GRAMMAR_IDS) {
    if (id !== "blood") assert.equal(flowTreeFor(id, root), root, id);
  }
});

void test("Blood's view is a well-formed tree over the same source", async () => {
  await Parser.init();
  const parser = new Parser();
  parser.setLanguage(await Language.load(readFileSync(`${testGrammarsDir()}/blood/blood.wasm`)));
  const tree = parser.parse(BLOOD);
  assert.ok(tree);
  assert.equal(tree.rootNode.hasError, false, "the sample is valid Blood");

  const lines = BLOOD.split("\n");
  const at = ({ row, column }: { row: number; column: number }): number =>
    lines.slice(0, row).reduce((sum, l) => sum + l.length + 1, 0) + column;
  const seen = new Set<number>();
  const types = new Set<string>();
  const visit = (node: OutlineSyntaxNode, parent: OutlineSyntaxNode | null): void => {
    const where = `${node.type} ${JSON.stringify(node.text)}`;
    assert.equal(seen.has(node.id), false, `id used twice: ${where}`);
    seen.add(node.id);
    types.add(node.type);
    assert.equal(node.parent, parent, `parent of ${where}`);
    assert.equal(BLOOD.slice(node.startIndex, node.endIndex), node.text, `text of ${where}`);
    assert.equal(at(node.startPosition), node.startIndex, `start of ${where}`);
    assert.equal(at(node.endPosition), node.endIndex, `end of ${where}`);
    let from = node.startIndex;
    for (const child of node.children ?? []) {
      assert.ok(child);
      assert.ok(child.startIndex >= from, `${where}: ${child.type} overlaps what precedes it`);
      from = child.endIndex;
      visit(child, node);
    }
    assert.ok(from <= node.endIndex, `${where}: a child ends outside it`);
    for (const field of ["arguments", "body", "key", "name", "object", "parameters", "receiver"]) {
      const child = node.childForFieldName(field);
      if (child) assert.ok(node.children?.includes(child), `${where}: ${field} is not a child`);
    }
  };
  const root = flowTreeFor("blood", tree.rootNode);
  visit(root, null);
  // What the tracer asks for by name is there.
  const fieldsOf = (type: string, fields: readonly string[]): void => {
    const find = (n: OutlineSyntaxNode): OutlineSyntaxNode | null => {
      if (n.type === type) return n;
      for (const c of n.namedChildren) {
        const hit = c && find(c);
        if (hit) return hit;
      }
      return null;
    };
    const node = find(root);
    for (const field of fields) assert.ok(node?.childForFieldName(field), `${type}.${field}`);
  };
  fieldsOf("struct_expression", ["body"]);
  fieldsOf("call_expression", ["function", "arguments"]);
  fieldsOf("keyword_argument", ["name", "value"]);
  fieldsOf("closure_expression", ["parameters", "body"]);
  // The sample reaches the shapes the view adds.
  for (const type of [
    "arguments",
    "closure_parameters",
    "field_initializer_list",
    "interpolation",
    "member_expression",
    "method_declaration",
    "parameter_declaration",
    "parenthesized_expression",
    "tuple",
    "tuple_struct_pattern",
  ]) {
    assert.ok(types.has(type), type);
  }
});
