import { describe, expect, it } from "vitest";
import { expectMutationCount, isReviewUrl, parsePrFromReviewUrl } from "./fixtures.tsx";

const spyWith = (...calls: [string, RequestInit?][]) => ({ mock: { calls } });

describe("expectMutationCount", () => {
  it("allows reads alongside the expected writes", () => {
    const spy = spyWith(
      ["/api/pr/o/r/1/review"],
      ["/api/pr/o/r/1/review/comments", { method: "PATCH" }],
    );
    expect(() => expectMutationCount(spy, "PATCH", 1)).not.toThrow();
  });

  it("rejects an extra write of another method", () => {
    const spy = spyWith(
      ["/api/pr/o/r/1/review/comments", { method: "PATCH" }],
      ["/api/pr/o/r/1/review/comments", { method: "DELETE" }],
    );
    expect(() => expectMutationCount(spy, "PATCH", 1)).toThrow();
  });

  it("rejects a duplicated write of the same method", () => {
    const spy = spyWith(
      ["/api/pr/o/r/1/review/comments", { method: "PATCH" }],
      ["/api/pr/o/r/1/review/comments", { method: "PATCH" }],
    );
    expect(() => expectMutationCount(spy, "PATCH", 1)).toThrow();
  });
});

describe("the review route matcher", () => {
  it("matches the canonical review route, with or without a query", () => {
    expect(isReviewUrl("/api/pr/L1/review")).toBe(true);
    expect(isReviewUrl("/api/pr/L1/review?refresh=1")).toBe(true);
    expect(parsePrFromReviewUrl(`/api/pr/${encodeURIComponent("a:b/c#1")}/review`)).toEqual({
      locator: "a:b/c#1",
    });
  });

  it("does not match a path that merely contains the review route", () => {
    expect(isReviewUrl("/api/not-a-route/api/pr/L1/review")).toBe(false);
    expect(isReviewUrl("/api/pr/L1/review/comments")).toBe(false);
  });
});
