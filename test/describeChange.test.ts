// A local provider's own column (its registration's, which its changes' operations answer) is
// read by one function, `describe` in `localChanges.ts`, which the server's `describeChange`
// asks: every ref, session payload, route gate and narrowing takes the capabilities a change is
// served from it, never from the provider's column, which can offer what no local route serves.
//
// A source scan, as `ownMutationEnumeration.test.ts` is: the property is that no other reader
// exists, which a runtime test can only check for the readers someone remembered.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSync } from "oxc-parser";
import { serverSources } from "./helpers/serverSources.ts";

interface AstNode {
  type: string;
  start: number;
  end: number;
  [k: string]: unknown;
}

const isAstNode = (n: unknown): n is AstNode =>
  typeof n === "object" &&
  n !== null &&
  "type" in n &&
  typeof (n as { type?: unknown }).type === "string";

const walk = (node: unknown, cb: (n: AstNode) => void): void => {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, cb);
    return;
  }
  if (!isAstNode(node)) return;
  cb(node);
  for (const key in node) {
    if (key === "loc" || key === "range" || key === "start" || key === "end") continue;
    walk(node[key], cb);
  }
};

/** A member read of `.capabilities` on a provider's registration or on a change's operations. */
const RAW_COLUMN = /(?:\bregistration|\bregistrationOf\([^)]*\)|\boperations|\bops)$/;

const OWNER_FILE = "localChanges.ts";

void test("only LocalChanges.describe reads a local provider's own column", () => {
  let owner: AstNode | undefined;
  const reads: { file: string; source: string; start: number; end: number }[] = [];
  for (const { file, source } of serverSources()) {
    const parsed = parseSync(file, source, { lang: "ts", sourceType: "module" });
    assert.equal(parsed.errors.length, 0, `oxc parse errors in ${file}`);
    walk(parsed.program, (node) => {
      if (
        file === OWNER_FILE &&
        node.type === "VariableDeclarator" &&
        isAstNode(node.id) &&
        node.id.name === "describe"
      ) {
        owner = node;
      }
      if (node.type !== "MemberExpression" && node.type !== "StaticMemberExpression") return;
      const property = node.property;
      const object = node.object;
      if (!isAstNode(property) || property.name !== "capabilities" || !isAstNode(object)) return;
      if (RAW_COLUMN.test(source.slice(object.start, object.end).replace(/\s+/g, ""))) {
        reads.push({ file, source, start: node.start, end: node.end });
      }
    });
  }
  assert.ok(owner, `describe must exist in ${OWNER_FILE}`);
  const { start, end } = owner;
  const inOwner = (read: (typeof reads)[number]): boolean =>
    read.file === OWNER_FILE && read.start >= start && read.end <= end;
  // Not vacuous: it reads the column itself.
  assert.ok(reads.some(inOwner), "describe must read the provider's column");
  const outside = reads
    .filter((read) => !inOwner(read))
    .map((read) => {
      const line = read.source.slice(0, read.start).split("\n").length;
      return `${read.file}:${line}: ${read.source.slice(read.start, read.end)}`;
    });
  assert.deepEqual(outside, [], "these read a provider's column outside describe");
});
