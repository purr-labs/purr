// The sequence matcher the client's block diff and the server's hidden-whitespace
// derivation share (`@purr/diff`, design 2026-12-09 §5).

import { test } from "node:test";
import assert from "node:assert/strict";

import { matchSequences } from "@purr/diff";

const LIMITS = { maxEdits: 1000, maxWork: 4_000_000 };

void test("identical sequences match fully", () => {
  assert.deepEqual(matchSequences(["a", "b"], ["a", "b"], LIMITS), [
    [0, 0],
    [1, 1],
  ]);
});

void test("a replaced element leaves its neighbours matched", () => {
  assert.deepEqual(matchSequences(["a", "b", "c"], ["a", "x", "c"], LIMITS), [
    [0, 0],
    [2, 2],
  ]);
});

void test("matches inside the middle come in order on both sides", () => {
  assert.deepEqual(matchSequences(["x", "a", "y", "b"], ["a", "z", "b", "w"], LIMITS), [
    [1, 0],
    [3, 2],
  ]);
});

void test("past the edit limit the matcher gives up", () => {
  assert.equal(
    matchSequences(["a", "b", "c"], ["d", "e", "f"], { maxEdits: 1, maxWork: 4_000_000 }),
    null,
  );
});

void test("past the work limit the matcher gives up", () => {
  assert.equal(
    matchSequences(["a", "b", "c"], ["d", "e", "f"], { maxEdits: 1000, maxWork: 5 }),
    null,
  );
});

void test("a long shared prefix and suffix match without Myers, whatever the limits", () => {
  const shared = Array.from({ length: 200_000 }, (_, i) => `line ${i}`);
  const matches = matchSequences([...shared, "old", ...shared], [...shared, "new", ...shared], {
    maxEdits: 2,
    maxWork: 1_000_000,
  });
  assert.ok(matches);
  assert.equal(matches.length, 400_000);
  assert.deepEqual(matches[200_000], [200_001, 200_001]);
});
