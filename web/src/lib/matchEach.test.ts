import { parseSearchQuery } from "@purr/search-query";
import { afterEach, expect, it, vi } from "vitest";

import { matchEach } from "./matchEach.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

it("stops looking one match after the limit", () => {
  const exec = vi.spyOn(RegExp.prototype, "exec");
  const query = parseSearchQuery("/a/");
  exec.mockClear();
  const found = vi.fn();
  expect(matchEach(query, ["a".repeat(1_000), "a"], { limit: 3 }, found)).toBe(true);
  expect(found.mock.calls).toEqual([[0, [0, 1, 2].map((start) => ({ start, end: start + 1 }))]]);
  expect(exec).toHaveBeenCalledTimes(4);
});

/** Each text's matches as told last, by where they start. */
const starts = (query: string, texts: string[], text: number, start: number, limit?: number) => {
  const spans: number[][] = texts.map(() => []);
  const limits = { from: { text, start }, ...(limit === undefined ? {} : { limit }) };
  const capped = matchEach(parseSearchQuery(query), texts, limits, (index, found) => {
    spans[index] = found.map((span) => span.start);
  });
  return { spans, capped };
};
const TEXTS = ["a a", "a a a a", "a a"];

it.each(["a", "/a/"])("keeps %s from where it starts on, then from the beginning", (query) => {
  const from = (limit: number) => starts(query, TEXTS, 1, 4, limit);
  expect(from(1)).toEqual({ spans: [[], [4], []], capped: true });
  expect(from(3)).toEqual({ spans: [[], [4, 6], [0]], capped: true });
  expect(from(5)).toEqual({ spans: [[0], [4, 6], [0, 2]], capped: true });
  expect(from(7)).toEqual({
    spans: [
      [0, 2],
      [0, 4, 6],
      [0, 2],
    ],
    capped: true,
  });
});

it("finds the same without a limit reached, wherever it starts", () => {
  const all = {
    spans: [
      [0, 2],
      [0, 2, 4, 6],
      [0, 2],
    ],
    capped: false,
  };
  for (const [text, start] of [
    [0, 0],
    [1, 3],
    [2, 9],
    [3, 0],
  ] as const) {
    expect(starts("a", TEXTS, text, start, 8)).toEqual(all);
  }
  // The second of these starts inside a match, and is read as from the beginning.
  expect(starts("aa", ["aaaa"], 0, 0).spans).toEqual([[0, 2]]);
  expect(starts("aa", ["aaaa"], 0, 1).spans).toEqual([[0, 2]]);
});
