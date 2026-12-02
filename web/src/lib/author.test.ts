import { describe, expect, it } from "vitest";

import { isPrAuthor } from "./author.ts";

describe("isPrAuthor", () => {
  it("matches the exact same login", () => {
    expect(isPrAuthor("octocat", "octocat")).toBe(true);
  });

  it("matches case-insensitively — GitHub logins are", () => {
    expect(isPrAuthor("OctoCat", "octocat")).toBe(true);
    expect(isPrAuthor("octocat", "OCTOCAT")).toBe(true);
  });

  it("does not match a different login", () => {
    expect(isPrAuthor("alice", "octocat")).toBe(false);
  });

  it("never matches when the comment's login is undefined (an anonymized comment)", () => {
    expect(isPrAuthor(undefined, "octocat")).toBe(false);
  });

  it("never matches when the PR's author is undefined (unresolved session)", () => {
    expect(isPrAuthor("octocat", undefined)).toBe(false);
  });

  it("never matches when both are undefined", () => {
    expect(isPrAuthor(undefined, undefined)).toBe(false);
  });
});
