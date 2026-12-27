// Which lines of a rewritten hunk were dropped rather than replaced.

import { test } from "node:test";
import assert from "node:assert/strict";
import { droppedLines } from "../src/replacedLines.ts";

const dropped = (gone: string[], arrived: string[]): number[] =>
  [...droppedLines(gone, arrived)].toSorted((a, b) => a - b);

void test("a removal beside an edited line is dropped, the edited line is not", () => {
  assert.deepEqual(
    dropped(
      ['throw new Error("no session");', "}", "if (now - issuedAt > MAX_AGE) {", "log(id);", "}"],
      ['throw new Error("no session for this id");', "}"],
    ),
    [2, 3],
  );
});

void test("of two lines like the one that arrived, one is replaced", () => {
  assert.deepEqual(
    dropped(
      ['throw new Error("missing");', 'throw new Error("expired");'],
      ['throw new Error("missing id");'],
    ),
    [1],
  );
});

void test("lines joined into one, or one line wrapped over several, are replaced", () => {
  assert.deepEqual(dropped(["open(", "  first,", "  second,", ")"], ["open(first, second)"]), []);
  assert.deepEqual(dropped(["open(first, second)"], ["open(", "  first,", "  second,", ")"]), []);
});

void test("a rewrite into as many unlike lines replaces the old ones", () => {
  assert.deepEqual(dropped(["alpha", "beta"], ["one", "two"]), []);
  assert.deepEqual(dropped(["alpha", "beta", "gamma"], ["one", "two"]), [0, 1, 2]);
});

void test("lines without words are never dropped", () => {
  assert.deepEqual(dropped(["}", "", "});"], ["return 1;"]), []);
});
