import { describe, expect, it } from "vitest";
import { parseSrcset, serializeSrcset } from "./srcset.ts";

describe("parseSrcset", () => {
  it("reads each candidate's URL and descriptor", () => {
    expect(parseSrcset("./a.png 1x, ./b.png  2x")).toEqual([
      { url: "./a.png", descriptor: "1x" },
      { url: "./b.png", descriptor: "2x" },
    ]);
  });

  it("keeps a comma inside a URL, as a browser does", () => {
    expect(parseSrcset("https://images.example/resize/w_100,h_200/photo.png 1x")).toEqual([
      { url: "https://images.example/resize/w_100,h_200/photo.png", descriptor: "1x" },
    ]);
    expect(parseSrcset("data:image/png;base64,AAAA 2x")).toEqual([
      { url: "data:image/png;base64,AAAA", descriptor: "2x" },
    ]);
  });

  it("ends a descriptor-less candidate at its trailing commas", () => {
    expect(parseSrcset("a.png,, b.png 2x,, c.png")).toEqual([
      { url: "a.png", descriptor: "" },
      { url: "b.png", descriptor: "2x" },
      { url: "c.png", descriptor: "" },
    ]);
  });

  it("keeps a comma inside a descriptor's parentheses", () => {
    expect(parseSrcset("a.png 100w (x, y), b.png 2x")).toEqual([
      { url: "a.png", descriptor: "100w (x, y)" },
      { url: "b.png", descriptor: "2x" },
    ]);
  });

  it("reads nothing from blank or comma-only input", () => {
    expect(parseSrcset("")).toEqual([]);
    expect(parseSrcset(" , ,")).toEqual([]);
  });
});

describe("serializeSrcset", () => {
  it("writes candidates a parse reads back unchanged", () => {
    const candidates = [
      { url: "https://images.example/w_100,h_200/p.png", descriptor: "1x" },
      { url: "b.png", descriptor: "" },
      { url: "c.png", descriptor: "2x" },
    ];
    expect(parseSrcset(serializeSrcset(candidates))).toEqual(candidates);
  });
});
