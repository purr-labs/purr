import { strict as assert } from "node:assert";
import { test } from "node:test";

// @ts-expect-error — a plain .mjs module without types
import { queriesKeptTooLong } from "../perf/queryLifetimes.mjs";

// The memory-tabs scenario injects this same function into the page, so these
// cases exercise the check the browser runs.

const CHIP = ["global", "saved-scope", ""];
const allowed = { gcMs: 1500, kept: [CHIP] };
const entry = (queryKey: readonly unknown[], pr: string | null = null) => ({ queryKey, pr });
const session = entry(["pr", "p#1", "session"], "p#1");

void test("the short lifetime passes, and so does a named key, there or not", () => {
  assert.deepEqual(queriesKeptTooLong([session, entry(CHIP)], [1500, Infinity], allowed), []);
  assert.deepEqual(queriesKeptTooLong([session], [1500], allowed), []);
});

void test("any other query kept for good is named: a PR's, one of the same kind, any more", () => {
  const entries = [
    session,
    entry(CHIP),
    entry(["global", "saved-scope", "github:github.com/octo"]),
    entry(["global", "launch"]),
  ];
  assert.deepEqual(
    queriesKeptTooLong(
      entries,
      entries.map(() => Infinity),
      allowed,
    ),
    [
      '["pr","p#1","session"]: Infinity',
      '["global","saved-scope","github:github.com/octo"]: Infinity',
      '["global","launch"]: Infinity',
    ],
  );
});

void test("a PR's query fails even where its key is named", () => {
  const named = { gcMs: 1500, kept: [session.queryKey] };
  assert.equal(queriesKeptTooLong([session], [Infinity], named).length, 1);
});

void test("a named key is there once at most, and for good", () => {
  const twice = [entry(CHIP), entry(CHIP)];
  assert.equal(queriesKeptTooLong(twice, [Infinity, Infinity], allowed).length, 1);
  assert.equal(queriesKeptTooLong([entry(CHIP)], [300_000], allowed).length, 1);
});

void test("a query without its lifetime fails", () => {
  assert.equal(queriesKeptTooLong([session], [], allowed).length, 1);
});
