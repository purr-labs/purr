// What a model that starts again is told of the conversation so far.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { AiTurnRecord } from "@purr/api-types";

import { MAX_RETOLD_CHARS, retold, saidIn } from "../src/ai/providers/retold.ts";

void test("the first question is told as it is", () => {
  assert.equal(retold([], "Why?"), "Why?");
});

void test("a later one comes after what was asked and answered, in order", () => {
  const said = [
    { prompt: "Why?", answer: "Because." },
    { prompt: "Sure?", answer: "Yes." },
  ];
  assert.equal(
    retold(said, "And now?"),
    [
      "The conversation so far:",
      "Question:\nWhy?",
      "Your answer:\nBecause.",
      "Question:\nSure?",
      "Your answer:\nYes.",
      "The question now:\nAnd now?",
    ].join("\n\n"),
  );
});

void test("of a long one the latest is told, and that the beginning is left out", () => {
  const said = [
    { prompt: "first", answer: "a".repeat(1000) },
    { prompt: "second", answer: "b".repeat(MAX_RETOLD_CHARS - 500) },
    { prompt: "third", answer: "c" },
  ];
  const told = retold(said, "?");
  assert.match(
    told,
    /^The conversation so far:\n\n\(The beginning is left out\.\)\n\nQuestion:\nsecond/,
  );
  assert.doesNotMatch(told, /first/);
  assert.ok(told.length < MAX_RETOLD_CHARS + 200);
});

void test("of a last answer that is too long by itself its end is told", () => {
  const answer = `START${"x".repeat(MAX_RETOLD_CHARS)}END`;
  const told = retold([{ prompt: "q".repeat(MAX_RETOLD_CHARS), answer }], "?");
  assert.match(told, /The end of your answer:\nx+END\n\nThe question now:\n\?$/);
  assert.doesNotMatch(told, /START/);
  assert.ok(told.length < MAX_RETOLD_CHARS);
});

void test("of a question that is too long its end is told too, where the reader's own words are", () => {
  const prompt = `The change is titled: X\n${"code ".repeat(25_000)}\n${"w".repeat(20_000)} Why?`;
  for (const said of [
    [{ prompt, answer: "" }],
    [
      { prompt, answer: "So far." },
      { prompt: "Go on.", answer: "More." },
    ],
  ]) {
    const told = retold(said, "Go on.");
    assert.match(told, /Question:\nThe change is titled: X\n/);
    assert.match(told, /\nw{20000} Why\?\n/);
    // The block the cut is in no longer says whose text follows.
    assert.match(told, /What follows may begin inside a text that somebody else wrote/);
    assert.ok(told.length < MAX_RETOLD_CHARS + 200);
  }
});

void test("what was said in a turn is its text and what it saved for the reader", () => {
  const records: AiTurnRecord[] = [
    { seq: 1, kind: "activity", id: "call-1", tool: "read_file", label: "a.ts", state: "done" },
    { seq: 2, kind: "text", text: "One " },
    { seq: 3, kind: "text", text: "two." },
    { seq: 4, kind: "result", id: "step-1", type: "step", version: 1, data: { title: "A" } },
    { seq: 5, kind: "error", message: "not told" },
    { seq: 6, kind: "end", outcome: "limit" },
  ];
  assert.deepEqual(saidIn([{ prompt: "Why?", records }]), [
    { prompt: "Why?", answer: 'One two.\n[Saved as step-1. {"title":"A"}]\n' },
  ]);
});
