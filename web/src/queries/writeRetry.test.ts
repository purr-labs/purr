import { describe, expect, it } from "vitest";
import { ApiError } from "../api.ts";
import { fixtureRef } from "../test/fixtures.tsx";
import { reviewQuery } from "./review.ts";
import { sessionQuery } from "./session.ts";

/** A local change that moved and could not be read again yet: the read may be retried. */
const stale = new ApiError("read again", 503, "change_stale", undefined, undefined, {
  retryable: true,
});

describe("reads of a change that could not be read again yet", () => {
  it.each([
    ["session", sessionQuery(fixtureRef)],
    ["review", reviewQuery(fixtureRef)],
  ])("the %s read retries a retryable 503 a few times, then fails", (_name, query) => {
    const { retry } = query;
    expect(typeof retry).toBe("function");
    if (typeof retry !== "function") return;
    expect(retry(0, stale)).toBe(true);
    expect(retry(2, stale)).toBe(true);
    expect(retry(3, stale)).toBe(false);
  });
});
