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
