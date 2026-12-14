// A local provider's own column (its registration's, which its changes' operations answer) is
// read by one function of the server, `describeChange`: every ref, session payload, route gate
// and narrowing takes the capabilities a change is served from it, never from the provider's
// column, which can offer what no local route serves.
//
// A source scan, as `ownMutationEnumeration.test.ts` is: the property is that no other reader
// exists, which a runtime test can only check for the readers someone remembered.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "server.ts");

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

void test("only describeChange reads a local provider's own column", () => {
  const source = readFileSync(SERVER, "utf-8");
  const parsed = parseSync(SERVER, source, { lang: "ts", sourceType: "module" });
  assert.equal(parsed.errors.length, 0, "oxc parse errors in server.ts");
  let owner: AstNode | undefined;
  const reads: AstNode[] = [];
  walk(parsed.program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      isAstNode(node.id) &&
      node.id.name === "describeChange"
    ) {
      owner = node;
    }
    if (node.type !== "MemberExpression" && node.type !== "StaticMemberExpression") return;
    const property = node.property;
    const object = node.object;
    if (!isAstNode(property) || property.name !== "capabilities" || !isAstNode(object)) return;
    if (RAW_COLUMN.test(source.slice(object.start, object.end).replace(/\s+/g, ""))) {
      reads.push(node);
    }
  });
  assert.ok(owner, "describeChange must exist in server.ts");
  // Not vacuous: it reads the column itself.
  assert.ok(
    reads.some((read) => read.start >= owner!.start && read.end <= owner!.end),
    "describeChange must read the provider's column",
  );
  const outside = reads
    .filter((read) => read.start < owner!.start || read.end > owner!.end)
    .map((read) => {
      const line = source.slice(0, read.start).split("\n").length;
      return `server.ts:${line}: ${source.slice(read.start, read.end)}`;
    });
  assert.deepEqual(outside, [], "these read a provider's column outside describeChange");
});
