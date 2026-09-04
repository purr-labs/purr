import { describe, expect, it } from "vitest";

import { buildHash, parseHash } from "./hash.ts";

describe("buildHash", () => {
  it("omits defaults entirely", () => {
    expect(buildHash(null, "head", "unified")).toBe("");
  });

  it("encodes file, commit, and view", () => {
    expect(buildHash("src/a b.ts", "abc123", "split")).toBe(
      "file=src%2Fa+b.ts&commit=abc123&view=split",
    );
  });

  it("omits the commit param for the head scope", () => {
    expect(buildHash("x.ts", "head", "unified")).toBe("file=x.ts");
  });
});

describe("parseHash", () => {
  it("round-trips what buildHash produces", () => {
    const hash = buildHash("src/a b.ts", "abc123", "split");
    expect(parseHash(`#${hash}`)).toEqual({
      file: "src/a b.ts",
      commit: "abc123",
      view: "split",
    });
  });

  it("returns nulls for an empty hash", () => {
    expect(parseHash("")).toEqual({ file: null, commit: null, view: null });
  });

  it("rejects an invalid view value", () => {
    expect(parseHash("#view=bogus").view).toBeNull();
  });
});
