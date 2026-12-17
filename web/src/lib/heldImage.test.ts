import { describe, expect, it } from "vitest";
import { HELD_KEY, heldKeyOf, isHeldImage } from "./heldImage.ts";

describe("heldKeyOf", () => {
  it("is 16 lowercase hex digits, the same on every call", () => {
    const key = heldKeyOf("https://a.example/x.png");
    expect(key).toMatch(HELD_KEY);
    expect(heldKeyOf("https://a.example/x.png")).toBe(key);
  });

  it("tells apart URLs one character apart", () => {
    expect(heldKeyOf("https://a.example/x.png")).not.toBe(heldKeyOf("https://a.example/y.png"));
  });
});

describe("isHeldImage", () => {
  it("is true only for a held answer", () => {
    expect(isHeldImage({ held: { host: "a.example", url: "https://a.example/x.png" } })).toBe(true);
    expect(isHeldImage("https://a.example/x.png")).toBe(false);
    expect(isHeldImage(null)).toBe(false);
  });
});
