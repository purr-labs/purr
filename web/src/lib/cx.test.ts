import { describe, expect, it } from "vitest";
import { cx } from "./cx.ts";

describe("cx class names helper", () => {
  it("joins valid class names and ignores falsy values", () => {
    expect(cx("foo", false, null, undefined, "bar")).toBe("foo bar");
    expect(cx()).toBe("");
    expect(cx(undefined, null)).toBe("");
  });
});
