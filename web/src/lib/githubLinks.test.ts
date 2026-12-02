// Parser for the GitHub URLs purr can service in-app.
//
// These URLs come out of comment bodies, which are attacker-controlled, so the
// parser's contract is deny-by-default: anything not matching a known shape
// EXACTLY returns null, and a null result means the link stays an ordinary
// external link. A false positive here does not just mis-navigate — it decides
// that untrusted text may drive the application, so the negative cases below
// carry as much weight as the positive ones.

import { describe, expect, it } from "vitest";

import { parseGithubLink as parseOn } from "@purr/github-refs";

const GITHUB = "https://github.com";
const ENTERPRISE = "https://ghe.example:8443";

/** The cases below were written for github.com's web origin. */
const parseGithubLink = (href: string) => parseOn(href, GITHUB);

describe("parseGithubLink", () => {
  describe("pull request URLs", () => {
    it("parses a pull request URL", () => {
      expect(parseGithubLink("https://github.com/faux-org/demo/pull/194")).toEqual({
        kind: "pull",
        owner: "faux-org",
        repo: "demo",
        number: 194,
      });
    });

    it("tolerates a trailing path, query or fragment", () => {
      for (const suffix of ["/files", "?w=1", "#issuecomment-1", "/files#diff-abc"]) {
        expect(parseGithubLink(`https://github.com/o/r/pull/7${suffix}`)).toMatchObject({
          kind: "pull",
          number: 7,
        });
      }
    });

    it("lowercases owner and repo, as the server's parsePrRef does", () => {
      // Mirrors `parsePrRef` in `src/sessions.ts`; the two must agree, since a
      // ref that compares unequal would defeat the same-repository gate.
      expect(parseGithubLink("https://github.com/Faux-Org/Demo/pull/1")).toMatchObject({
        owner: "faux-org",
        repo: "demo",
      });
    });
  });

  describe("blob permalinks", () => {
    it("parses a blob permalink with a single line anchor", () => {
      expect(parseGithubLink("https://github.com/o/r/blob/abc123/src/a/file.ts#L42")).toEqual({
        kind: "blob",
        owner: "o",
        repo: "r",
        rev: "abc123",
        path: "src/a/file.ts",
        startLine: 42,
        endLine: 42,
      });
    });

    it("parses a line range", () => {
      expect(parseGithubLink("https://github.com/o/r/blob/abc/f.ts#L10-L20")).toMatchObject({
        startLine: 10,
        endLine: 20,
      });
    });

    it("normalizes a reversed range", () => {
      expect(parseGithubLink("https://github.com/o/r/blob/abc/f.ts#L20-L10")).toMatchObject({
        startLine: 10,
        endLine: 20,
      });
    });

    it("parses a permalink with no line anchor", () => {
      expect(parseGithubLink("https://github.com/o/r/blob/abc/f.ts")).toMatchObject({
        kind: "blob",
        path: "f.ts",
        startLine: null,
        endLine: null,
      });
    });

    it("keeps a nested path intact and decodes percent-encoding", () => {
      expect(parseGithubLink("https://github.com/o/r/blob/abc/a/b/c%20d.ts#L1")).toMatchObject({
        path: "a/b/c d.ts",
      });
    });

    it("accepts a branch name as the rev, not only a sha", () => {
      expect(parseGithubLink("https://github.com/o/r/blob/main/f.ts#L1")).toMatchObject({
        rev: "main",
      });
    });
  });

  describe("refuses everything purr has no view for", () => {
    it.each([
      ["a discussion", "https://github.com/o/r/discussions/1"],
      ["an actions run", "https://github.com/o/r/actions/runs/1"],
      ["a commit", "https://github.com/o/r/commit/abc123"],
      ["a compare view", "https://github.com/o/r/compare/a...b"],
      ["a user profile", "https://github.com/octocat"],
      ["a repository root", "https://github.com/o/r"],
      ["a releases page", "https://github.com/o/r/releases/tag/v1"],
      ["a tree listing", "https://github.com/o/r/tree/main/src"],
    ])("returns null for %s", (_label, url) => {
      expect(parseGithubLink(url)).toBeNull();
    });
  });

  describe("issue-or-pull references", () => {
    it("parses an /issues/N URL as an ambiguous number reference", () => {
      // GitHub shares one numbering space between issues and pull requests and
      // serves both under /issues/N, redirecting to /pull/N when N is a PR.
      // purr's own `#N` linkification emits this form, so refusing it here made
      // every bare `#123` in a comment unopenable in-app. The parser reports
      // the ambiguity; only a confirmed lookup resolves it (see
      // `commentLinkTarget.ts`).
      expect(parseGithubLink("https://github.com/o/r/issues/1005")).toEqual({
        kind: "issue",
        owner: "o",
        repo: "r",
        number: 1005,
      });
    });

    it("still refuses a non-numeric or missing issue number", () => {
      expect(parseGithubLink("https://github.com/o/r/issues/abc")).toBeNull();
      expect(parseGithubLink("https://github.com/o/r/issues/")).toBeNull();
    });
  });

  describe("refuses anything that is not a URL on the origin", () => {
    it.each([
      ["a look-alike host", "https://github.com.evil.test/o/r/pull/1"],
      ["a subdomain", "https://gist.github.com/o/r/pull/1"],
      ["a prefix look-alike", "https://notgithub.com/o/r/pull/1"],
      ["userinfo spoofing the host", "https://github.com@evil.test/o/r/pull/1"],
      ["plain http", "http://github.com/o/r/pull/1"],
      ["a javascript URL", "javascript:alert(1)"],
      ["a relative path", "/o/r/pull/1"],
      ["empty", ""],
      ["nonsense", "not a url at all"],
    ])("returns null for %s", (_label, url) => {
      expect(parseGithubLink(url)).toBeNull();
    });

    it("refuses the www. host: only the configured origin opens in purr", () => {
      // GitHub serves github.com on www. too, but a link is this purr's host only when it is
      // on the configured web origin (`isOnOrigin`, the one comparison rule); www. is another
      // host spelling, so it opens in the browser, where GitHub redirects it.
      expect(parseGithubLink("https://www.github.com/o/r/pull/1")).toBeNull();
    });
  });

  describe("on an Enterprise origin", () => {
    it("parses its own pull, issue and blob links", () => {
      expect(parseOn(`${ENTERPRISE}/o/r/pull/3`, ENTERPRISE)).toMatchObject({
        kind: "pull",
        number: 3,
      });
      expect(parseOn(`${ENTERPRISE}/o/r/issues/4`, ENTERPRISE)).toMatchObject({ kind: "issue" });
      expect(parseOn(`${ENTERPRISE}/o/r/blob/abc/f.ts#L2`, ENTERPRISE)).toMatchObject({
        kind: "blob",
        startLine: 2,
      });
    });

    it("treats a github.com link as external, and an Enterprise link on github.com too", () => {
      expect(parseOn("https://github.com/o/r/pull/3", ENTERPRISE)).toBeNull();
      expect(parseOn(`${ENTERPRISE}/o/r/pull/3`, GITHUB)).toBeNull();
      // Same host, another port: another origin.
      expect(parseOn("https://ghe.example/o/r/pull/3", ENTERPRISE)).toBeNull();
    });

    it("refuses credentials and plain http on the origin's own host", () => {
      expect(parseOn("https://u:p@ghe.example:8443/o/r/pull/3", ENTERPRISE)).toBeNull();
      expect(parseOn("http://ghe.example:8443/o/r/pull/3", ENTERPRISE)).toBeNull();
    });
  });

  describe("refuses malformed shapes of a handled kind", () => {
    it.each([
      ["a non-numeric pull number", "https://github.com/o/r/pull/abc"],
      ["a missing pull number", "https://github.com/o/r/pull/"],
      ["a blob with no path", "https://github.com/o/r/blob/abc"],
      ["a blob with an empty rev", "https://github.com/o/r/blob//f.ts"],
      ["an owner segment that is not a valid name", "https://github.com/o..o/r/pull/1"],
      ["a path escaping the repo", "https://github.com/o/r/blob/abc/../../etc/passwd"],
    ])("returns null for %s", (_label, url) => {
      expect(parseGithubLink(url)).toBeNull();
    });

    it("ignores a zero line anchor, since lines are 1-indexed", () => {
      // `#L0` addresses nothing. Letting it through puts a nonsense line number
      // into the reader's focus state rather than simply selecting the file.
      expect(parseGithubLink("https://github.com/o/r/blob/abc/f.ts#L0")).toMatchObject({
        startLine: null,
        endLine: null,
      });
      expect(parseGithubLink("https://github.com/o/r/blob/abc/f.ts#L0-L5")).toMatchObject({
        startLine: null,
      });
    });

    it("ignores a line anchor that is not a line reference", () => {
      expect(parseGithubLink("https://github.com/o/r/blob/abc/f.ts#diff-xyz")).toMatchObject({
        startLine: null,
      });
    });
  });
});
