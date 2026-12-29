import { describe, expect, it } from "vitest";

import { classifyFinderInput, isUrlInput, searchable } from "./finderInput.ts";

const GITHUB = "https://github.com";
const ENTERPRISE = "https://ghe.example:8443";
const on = (origin: string | undefined, repo: string | null = "o/r") => ({
  origins: [origin],
  repo,
});

describe("classifyFinderInput", () => {
  it("reads PR references: an origin URL (any scheme case), owner/repo#N, and #N or N against the repo", () => {
    expect(classifyFinderInput(`HTTPS://GHE.example:8443/a/b/pull/3`, on(ENTERPRISE))).toEqual({
      kind: "pr",
      text: "a/b#3",
      fromUrl: true,
    });
    expect(classifyFinderInput(`${ENTERPRISE}/a/b/pull/3`, on(ENTERPRISE))).toEqual({
      kind: "pr",
      text: "a/b#3",
      fromUrl: true,
    });
    expect(classifyFinderInput("a/b#3", on(ENTERPRISE))).toMatchObject({ kind: "pr" });
    expect(classifyFinderInput("#7", on(GITHUB))).toEqual({
      kind: "pr",
      text: "o/r#7",
      fromUrl: false,
      bare: true,
    });
    expect(classifyFinderInput(" 7 ", on(GITHUB))).toMatchObject({ kind: "pr", bare: true });
    // Named in full, even as the repository a bare number would be on: it doesn't depend on that.
    expect(classifyFinderInput("o/r#7", on(GITHUB))).toEqual({
      kind: "pr",
      text: "o/r#7",
      fromUrl: false,
    });
  });

  it("reads qualified refs even before the origin is known", () => {
    expect(classifyFinderInput("a/b#3", on(undefined))).toMatchObject({ kind: "pr" });
    expect(classifyFinderInput("7", on(undefined))).toMatchObject({ kind: "pr" });
  });

  it("offers a well-formed http(s) link that is not a PR on the origin in the browser", () => {
    for (const [url, href] of [
      ["https://github.com/o/r/pull/1", "https://github.com/o/r/pull/1"],
      ["http://github.com/o/r/pull/1", "http://github.com/o/r/pull/1"],
      ["https://ghe.example/o/r/pull/1", "https://ghe.example/o/r/pull/1"],
      [`${ENTERPRISE}/o/r/issues/4`, `${ENTERPRISE}/o/r/issues/4`],
      [`${ENTERPRISE}/o/r/blob/abc/f.ts`, `${ENTERPRISE}/o/r/blob/abc/f.ts`],
      ["HTTPS://Example.com/docs", "https://example.com/docs"],
      [
        "https://github.com/o/r/blob/main/app/(auth)/login/page.tsx",
        "https://github.com/o/r/blob/main/app/(auth)/login/page.tsx",
      ],
    ] as const) {
      expect(classifyFinderInput(url, on(ENTERPRISE)), url).toEqual({
        kind: "external",
        url: href,
      });
    }
  });

  it("holds a URL it cannot act on: credentials, a non-web scheme, malformed", () => {
    for (const text of [
      `https://u:p@ghe.example:8443/o/r/pull/1`,
      "ftp://ghe.example:8443/o/r/pull/1",
      "javascript://alert(1)",
      "javascript:alert(1)",
      "mailto:team@example.test?subject=private",
      "mailto:team@example.test",
      "magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a",
      "data:text/html,<b>x</b>",
      "tel:+1-555-0100",
      "tel:5550100",
      "sip:alice@example.test",
      "//cdn.example.test/report?signature=x",
      "+https://files.example/report?signature=x",
      "**https://files.example/report?signature=x**",
      "“https://files.example/report?signature=x”",
      "〔https://files.example/report〕",
      "<https://files.example/report?signature=x>",
      "[Report](https://files.example/report?signature=x)",
      "(https://x.example/y)",
      '"https://x.example/y".',
      "repo://host/path",
      "https:private.example/o/r/pull/4",
      "https://\\github.com/o/r/pull/4",
      "https://u:secret@host.test/private report",
      "https:///ghe.example:8443/o/r/pull/4",
      "https://",
      "https:/private.example/o/r/pull/7",
      "https:/ghe.example:8443/o/r/pull/4",
      "https://ghe.example:99999/o/r/pull/1",
    ]) {
      expect(classifyFinderInput(text, on(ENTERPRISE)), text).toEqual({ kind: "held" });
    }
  });

  it("holds any URL while the origin is unknown, the origin's own included", () => {
    expect(classifyFinderInput("https://github.com/o/r/pull/1", on(undefined))).toEqual({
      kind: "held",
    });
    expect(classifyFinderInput("https://example.com", on(undefined))).toEqual({ kind: "held" });
  });

  describe("with several servers", () => {
    const several = (...origins: (string | undefined)[]) => ({ origins, repo: "o/r" });
    const pasted = `${ENTERPRISE}/a/b/pull/3`;

    it("sends a PR link of any of them as it is, for the server to say whose it is", () => {
      expect(classifyFinderInput(` ${pasted} `, several(GITHUB, ENTERPRISE))).toEqual({
        kind: "pr",
        text: pasted,
        label: "a/b#3",
        fromUrl: true,
      });
      expect(classifyFinderInput(pasted, several(undefined, ENTERPRISE))).toMatchObject({
        kind: "pr",
        text: pasted,
      });
    });

    it("holds a link that may be on one whose origin isn't known", () => {
      expect(classifyFinderInput(pasted, several(GITHUB, undefined))).toEqual({ kind: "held" });
      expect(classifyFinderInput(pasted, several(GITHUB, "https://other.example"))).toEqual({
        kind: "external",
        url: pasted,
      });
    });
  });

  it("leaves ordinary text, search qualifiers and owner:branch as search text", () => {
    for (const text of [
      "fix the cache",
      "is:open author:octo label:bug",
      "is:open",
      "author:x",
      "repo:a/b",
      "review-requested:@me",
      "fork-owner:feature-branch",
      "fork-owner:feature",
      "std::vector",
      "http::StatusCode",
      "git: fix checkout",
      "TypeError:",
      "Note: see the docs.",
      "// TODO fix",
      "a // b",
      "foo:bar?x",
      "#42",
      "github.com/o/r/pull/1",
    ]) {
      expect(classifyFinderInput(text, on(GITHUB, null)), text).toEqual({ kind: "search" });
    }
  });

  it("keeps typed text searchable, typed PR references included; never a URL", () => {
    const of = (text: string) => classifyFinderInput(text, on(GITHUB));
    for (const text of ["fix the cache", "42", "#42", "o/r#42", "fork:branch"]) {
      expect(searchable(of(text)), text).toBe(true);
      expect(isUrlInput(of(text)), text).toBe(false);
    }
    for (const text of [
      "https://github.com/o/r/pull/1",
      "https://example.com/x",
      "https://u:p@github.com/o/r/pull/1",
    ]) {
      expect(searchable(of(text)), text).toBe(false);
      expect(isUrlInput(of(text)), text).toBe(true);
    }
  });
});
