// @purr/search-query's lines and excerpts, shared by the server's artifact
// search and the client's discussion search.

import { test } from "node:test";
import assert from "node:assert/strict";

import { excerptAround, splitLines } from "@purr/search-query";

void test("splitLines breaks on \\r\\n and \\n, keeping no line ending", () => {
  assert.deepEqual(splitLines("a\r\nretry\r\n"), ["a", "retry", ""]);
  assert.deepEqual(splitLines("a\n\nb"), ["a", "", "b"]);
  assert.deepEqual(splitLines(""), [""]);
});

void test("a line that fits is its own excerpt", () => {
  assert.deepEqual(excerptAround("retry later", { start: 0, end: 5 }), {
    text: "retry later",
    start: 0,
    end: 5,
    partial: false,
  });
});

void test("a long line is cut to the limit around the match, wherever the match is", () => {
  const line = `${"x".repeat(500_000)}retry${"y".repeat(500_000)}`;
  for (const at of [0, 3, 500_000, 999_990, 1_000_000]) {
    const span = { start: at, end: at + 5 };
    const excerpt = excerptAround(line, span);
    assert.equal(excerpt.text.length, 240);
    assert.equal(excerpt.text.slice(excerpt.start, excerpt.end), line.slice(span.start, span.end));
    assert.equal(excerpt.partial, false);
  }
  const middle = excerptAround(line, { start: 500_000, end: 500_005 });
  assert.ok(middle.start > 50 && middle.end < 190, "the match has text on both sides");
});

void test("a match longer than the window shows its beginning and says so", () => {
  const line = `${"x".repeat(50)}${"m".repeat(1000)}${"x".repeat(50)}`;
  assert.deepEqual(excerptAround(line, { start: 50, end: 1050 }), {
    text: "m".repeat(240),
    start: 0,
    end: 240,
    partial: true,
  });
  assert.deepEqual(excerptAround(line, { start: 50, end: 290 }), {
    text: "m".repeat(240),
    start: 0,
    end: 240,
    partial: false,
  });
});

void test("never cuts a code point in two, whatever the match and the limit", () => {
  const line = "a😀😀b😀c😀😀😀d".repeat(4);
  for (let max = 2; max <= line.length + 1; max++) {
    for (let start = 0; start < line.length; start++) {
      for (let end = start + 1; end <= line.length; end++) {
        const excerpt = excerptAround(line, { start, end }, max);
        const shown = excerpt.text.slice(excerpt.start, excerpt.end);
        assert.ok(excerpt.text.length <= max);
        assert.ok(excerpt.text.isWellFormed());
        assert.ok(line.includes(excerpt.text));
        assert.ok(line.slice(start, end).startsWith(shown));
        assert.equal(excerpt.partial, shown.length < end - start);
      }
    }
  }
});
