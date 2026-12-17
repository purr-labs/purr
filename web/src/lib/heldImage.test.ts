import { describe, expect, it } from "vitest";
import { IMAGE_KEY, imageKeyOf, isHeldImage } from "./heldImage.ts";

describe("imageKeyOf", () => {
  it("is 16 lowercase hex digits, the same on every call", () => {
    const key = imageKeyOf("https://a.example/x.png");
    expect(key).toMatch(IMAGE_KEY);
    expect(imageKeyOf("https://a.example/x.png")).toBe(key);
  });

  it("tells apart URLs one character apart", () => {
    expect(imageKeyOf("https://a.example/x.png")).not.toBe(imageKeyOf("https://a.example/y.png"));
  });
});

describe("isHeldImage", () => {
  it("is true only for a held answer", () => {
    expect(isHeldImage({ held: { url: "https://a.example/x.png" } })).toBe(true);
    expect(isHeldImage("https://a.example/x.png")).toBe(false);
    expect(isHeldImage(null)).toBe(false);
  });
});
