import { describe, expect, it } from "vitest";

import { isPrAuthor, isValidLogin } from "./author.ts";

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

describe("isValidLogin", () => {
  it("accepts GitHub's own username charset", () => {
    expect(isValidLogin("octocat")).toBe(true);
    expect(isValidLogin("a")).toBe(true);
    expect(isValidLogin("a-b-c")).toBe(true);
    expect(isValidLogin("A1")).toBe(true);
    expect(isValidLogin("x".repeat(39))).toBe(true);
  });

  it("rejects leading/trailing/consecutive hyphens, bad characters, and length", () => {
    expect(isValidLogin("-abc")).toBe(false);
    expect(isValidLogin("abc-")).toBe(false);
    expect(isValidLogin("a--b")).toBe(false);
    expect(isValidLogin("a_b")).toBe(false);
    expect(isValidLogin("a b")).toBe(false);
    expect(isValidLogin("")).toBe(false);
    expect(isValidLogin("x".repeat(40))).toBe(false);
    expect(isValidLogin("../../etc/passwd")).toBe(false);
  });

  // GitHub's own REST/GraphQL suffix for a GitHub App/bot actor's login —
  // rejecting it made `Avatar.tsx` fall back to a bare initial for every one
  // of these real, live bot accounts (this MUST stay aligned with the
  // server's own copy, `src/userProfile.ts`'s `isValidLogin` — same cases
  // pinned in `test/userProfile.test.ts`).
  it("accepts a real bot login's trailing [bot] suffix", () => {
    for (const login of [
      "dependabot[bot]",
      "github-actions[bot]",
      "copilot[bot]",
      "renovate[bot]",
    ]) {
      expect(isValidLogin(login)).toBe(true);
    }
  });

  it("still rejects a bracket anywhere other than a literal trailing [bot]", () => {
    expect(isValidLogin("[bot]dependabot")).toBe(false);
    expect(isValidLogin("depend[bot]abot")).toBe(false);
    expect(isValidLogin("dependabot[bo]")).toBe(false);
    expect(isValidLogin("dependabot[bot][bot]")).toBe(false);
    expect(isValidLogin("dependabot[BOT]")).toBe(false);
  });
});
