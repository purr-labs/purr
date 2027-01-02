import { test } from "node:test";
import assert from "node:assert/strict";

import type { CodeBlock } from "@purr/api-types";

import { isSame } from "../helpers/blockDamage.ts";
import { blocksOf } from "../helpers/blocks.ts";

/** The first block of a kind in some code, and the same one starting at a later line. */
const startingLater = async (
  kind: CodeBlock["kind"],
  code: string,
): Promise<[later: CodeBlock, block: CodeBlock]> => {
  const block = (await blocksOf("cpp", code)).find((other) => other.kind === kind)!;
  assert.ok(block.marks);
  return [{ ...block, start: { ...block.start, line: block.start.line + 1 } }, block];
};

void test("only a loop can lose its first line to damage and still be the same block", async () => {
  const loop = await startingLater("loop", "void f() {\n  a:\n  while (b) {\n    go();\n  }\n}\n");
  assert.equal(isSame(...loop), true);
  // Shown from `storage_(n) {`, it would seem to be a function of that name.
  const constructor = await startingLater(
    "function",
    "A::A(int n)\n    : storage_(n) {\n  go();\n}\n",
  );
  assert.equal(isSame(...constructor), false);
});
