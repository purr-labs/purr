import { test } from "node:test";
import assert from "node:assert/strict";

import type { BlockKind } from "@purr/api-types";

import { blockQueryForGrammar } from "../src/blocks/queries.ts";
import { GRAMMAR_IDS } from "../src/highlight/policy.ts";

const KINDS: Record<BlockKind, true> = {
  function: true,
  method: true,
  callback: true,
  if: true,
  else: true,
  loop: true,
  try: true,
  catch: true,
  finally: true,
  switch: true,
  case: true,
  class: true,
  namespace: true,
  object: true,
  array: true,
  element: true,
  block: true,
  scope: true,
  entry: true,
};

const KIND = `(${Object.keys(KINDS).join("|")})`;
/** What a capture can be called. One that only a predicate reads starts with `_`. */
const CAPTURE = new RegExp(
  `^(_\\w+|body|open|close|name|head|until|text|else\\.(in|first|end)|misread(\\.(open|close|unclosed))?` +
    `|block\\.${KIND}(\\.silent)?|directive\\.(head|${KIND}(\\.(end|silent))?)` +
    `|section\\.(apart|comment|${KIND}\\.\\d+))$`,
);

/** The names of the captures in a query, which can also be in its comments and its strings. */
const capturesIn = (source: string): string[] =>
  [...source.matchAll(/"(?:[^"\\]|\\.)*"|;.*|@([\w.-]+)/g)].flatMap(([, name]) => name ?? []);

// The engine passes over a name it doesn't know, and a block without its `@close` runs on.
for (const grammar of GRAMMAR_IDS) {
  const source = blockQueryForGrammar(grammar);
  if (source === null) continue;
  void test(`${grammar}: the block query's captures have names the engine knows`, () => {
    const captures = new Set(capturesIn(source));
    assert.ok(captures.size > 0);
    assert.deepEqual(
      [...captures].filter((name) => !CAPTURE.test(name)),
      [],
    );
  });
}
