// Decides what, if anything, a GitHub link in a comment body should do inside
// purr.
//
// Kept pure and separate from the click handler on purpose: the interesting
// part is the GATES (same repository, revision within this PR, file present in
// the diff), and every one of them decides whether untrusted comment text gets
// to drive navigation. Returning null is always the safe answer — the caller
// then does nothing, and the browser follows the real github.com link.

import { describe, expect, it } from "vitest";
import { webUrl } from "@purr/github-refs";

import { markdown } from "../markdown.ts";
import { resolveCommentLink, type CommentLinkContext } from "./commentLinkTarget.ts";

const ctx = (overrides: Partial<CommentLinkContext> = {}): CommentLinkContext => ({
  origin: "https://github.com",
  repo: "faux-org/demo",
  number: 194,
  revs: ["aaa1110000000000000000000000000000000000", "bbb2220000000000000000000000000000000000"],
  paths: ["src/a.ts", "web/src/b.tsx"],
  base: "ccc3330000000000000000000000000000000000",
  confirmedPulls: new Set<string>(),
  ...overrides,
});

const url = {
  blob: (rev: string, path: string, anchor = "") =>
    `https://github.com/faux-org/demo/blob/${rev}/${path}${anchor}`,
  pull: (n: number, owner = "faux-org", repo = "demo") =>
    `https://github.com/${owner}/${repo}/pull/${String(n)}`,
};

/** An `/issues/N` URL — the shape purr's own `#N` linkification emits. */
const issue = (n: number, owner = "faux-org", repo = "demo"): string =>
  `https://github.com/${owner}/${repo}/issues/${String(n)}`;

/** The href purr's real renderer produces for `body`, on github.com's web origin. */
const hrefFor = (body: string): string => {
  const { html } = markdown(body, undefined, undefined, "faux-org/demo", (path) =>
    webUrl("https://github.com", path),
  );
  return /href="([^"]*)"/.exec(html)?.[1] ?? "";
};

describe("resolveCommentLink", () => {
  describe("blob permalinks in this PR", () => {
    it("targets the file and line when the rev and path are both in the PR", () => {
      expect(resolveCommentLink(url.blob("aaa1110", "src/a.ts", "#L42"), ctx())).toEqual({
        kind: "file",
        path: "src/a.ts",
        line: 42,
      });
    });

    it("uses the START of a range, which is where the reader is sent", () => {
      expect(resolveCommentLink(url.blob("aaa1110", "src/a.ts", "#L10-L20"), ctx())).toMatchObject({
        line: 10,
      });
    });

    it("targets the file with no line when there is no anchor", () => {
      expect(resolveCommentLink(url.blob("aaa1110", "src/a.ts"), ctx())).toEqual({
        kind: "file",
        path: "src/a.ts",
        line: null,
      });
    });

    it("accepts an abbreviated rev that prefixes a known commit", () => {
      // GitHub permalinks are routinely abbreviated to git's default 7.
      expect(resolveCommentLink(url.blob("aaa1110", "src/a.ts", "#L1"), ctx())).toMatchObject({
        kind: "file",
      });
    });

    it("refuses a rev that is not in this PR", () => {
      // An out-of-range commit is exactly the case where purr's diff cannot
      // honestly show what the permalink points at.
      expect(resolveCommentLink(url.blob("deadbeef0", "src/a.ts", "#L1"), ctx())).toBeNull();
    });

    it("opens a file the PR didn't change in the file view, at the full oid and start line", () => {
      // No diff section to land on, so purr's read-only file view at that commit (spec §5.9).
      expect(resolveCommentLink(url.blob("aaa1110", "src/never.ts", "#L662-L670"), ctx())).toEqual({
        kind: "blob",
        path: "src/never.ts",
        rev: "aaa1110000000000000000000000000000000000",
        line: 662,
      });
    });

    it("opens an unchanged file at the full rev with no line when there is no anchor", () => {
      const full = "bbb2220000000000000000000000000000000000";
      expect(resolveCommentLink(url.blob(full, "README.md"), ctx())).toEqual({
        kind: "blob",
        path: "README.md",
        rev: full,
        line: null,
      });
    });

    it("opens a file at the PR's base in the file view, changed by the PR or not", () => {
      // The base is no diff scope: even a file the PR changes has no section showing it at the
      // base, and the file view shows exactly the text the link cites.
      const base = "cccc333000000000000000000000000000000000";
      const context = ctx({ base });
      for (const path of ["src/never.ts", "src/a.ts"]) {
        expect(resolveCommentLink(url.blob("cccc333", path, "#L5"), context)).toEqual({
          kind: "blob",
          path,
          rev: base,
          line: 5,
        });
      }
    });

    it("keeps the base out of the match when the session has none yet", () => {
      expect(
        resolveCommentLink(url.blob("cccc333", "src/never.ts", "#L5"), ctx({ base: undefined })),
      ).toBeNull();
    });

    it("refuses an unchanged file at a prefix shared by a commit and the base", () => {
      const context = ctx({
        revs: ["abc1111aaaaaaaaaaaa"],
        base: "abc1111bbbbbbbbbbbb",
      });
      expect(resolveCommentLink(url.blob("abc1111", "src/never.ts", "#L1"), context)).toBeNull();
    });

    it("refuses an unchanged file at a rev outside this PR", () => {
      expect(resolveCommentLink(url.blob("deadbeef0", "src/never.ts", "#L1"), ctx())).toBeNull();
    });

    it("refuses an unchanged file at an ambiguous short rev", () => {
      const context = ctx({ revs: ["abc1111aaaaaaaaaaaa", "abc1111bbbbbbbbbbbb"] });
      expect(resolveCommentLink(url.blob("abc1111", "src/never.ts", "#L1"), context)).toBeNull();
    });

    it("refuses an unchanged file in another repository", () => {
      const other = "https://github.com/other/repo/blob/aaa1110/src/never.ts#L1";
      expect(resolveCommentLink(other, ctx())).toBeNull();
    });

    it("leaves a /tree/ link to the browser", () => {
      expect(
        resolveCommentLink("https://github.com/faux-org/demo/tree/aaa1110/src", ctx()),
      ).toBeNull();
    });

    it("refuses an ambiguous short rev", () => {
      // Two commits sharing the prefix means purr cannot tell which was meant.
      const context = ctx({ revs: ["abc1111aaaaaaaaaaaa", "abc1111bbbbbbbbbbbb"] });
      expect(resolveCommentLink(url.blob("abc1111", "src/a.ts", "#L1"), context)).toBeNull();
    });

    it("refuses a rev prefix too short to identify a commit", () => {
      // A unique prefix is not the same as an intentional one. GitHub never
      // abbreviates below 7 characters, so a 1-3 character "rev" that happens
      // to be unique in this PR is far more likely to be a branch or a typo.
      expect(
        resolveCommentLink(url.blob("a", "src/a.ts", "#L1"), ctx({ revs: ["abc1110000"] })),
      ).toBeNull();
      expect(
        resolveCommentLink(url.blob("abc111", "src/a.ts", "#L1"), ctx({ revs: ["abc1110000"] })),
      ).toBeNull();
    });

    it("matches a rev case-insensitively", () => {
      // Commit oids are lowercase hex, but a hand-edited or copied permalink
      // can carry uppercase; refusing it would silently drop a valid link.
      const context = ctx({ revs: ["abcdef1234567890"], paths: ["src/a.ts"] });
      expect(
        resolveCommentLink(url.blob("ABCDEF1234567890", "src/a.ts", "#L1"), context),
      ).toMatchObject({
        kind: "file",
      });
    });

    it("refuses a blob in a different repository", () => {
      // Unlike a PR, a blob has nowhere to land: purr's diff is scoped to the
      // PR being reviewed, so another repository's file has no section at all.
      const other = "https://github.com/other/repo/blob/aaa1110/src/a.ts#L1";
      expect(resolveCommentLink(other, ctx())).toBeNull();
    });
  });

  describe("pull request links", () => {
    it("targets the conversation when the link is this very PR", () => {
      expect(resolveCommentLink(url.pull(194), ctx())).toEqual({ kind: "conversation" });
    });

    it("targets another PR in the same repository", () => {
      expect(resolveCommentLink(url.pull(42), ctx())).toEqual({ kind: "pr", text: url.pull(42) });
    });

    it("opens a PR in a DIFFERENT repository", () => {
      // purr opens PRs across repositories routinely — a pasted ref
      // (`PrSelector`) and any finder row do exactly this, clone included.
      // Clicking a PR link in a comment is no less deliberate than either, so
      // restricting it to the current repo would be an arbitrary exception.
      expect(resolveCommentLink(url.pull(42, "other", "repo"), ctx())).toEqual({
        kind: "pr",
        text: url.pull(42, "other", "repo"),
      });
    });

    it("matches the repository case-insensitively", () => {
      expect(resolveCommentLink("https://github.com/Faux-Org/Demo/pull/42", ctx())).toMatchObject({
        kind: "pr",
      });
    });
  });

  describe("bare #N references, which arrive as /issues/N", () => {
    // purr's own `#N` linkification emits `/issues/N`, because GitHub shares a
    // numbering space between issues and pull requests. The URL alone cannot
    // say which it is, so a confirmed lookup decides — and until one arrives,
    // the link behaves like any other and goes to GitHub.
    it("opens a reference confirmed to be a pull request", () => {
      const context = ctx({ confirmedPulls: new Set(["faux-org/demo#1005"]) });
      expect(resolveCommentLink(issue(1005), context)).toEqual({ kind: "pr", text: issue(1005) });
    });

    it("leaves an unconfirmed reference alone — it may be an issue", () => {
      expect(resolveCommentLink(issue(1005), ctx())).toBeNull();
    });

    it("targets the conversation when a confirmed reference is this very PR", () => {
      const context = ctx({ confirmedPulls: new Set(["faux-org/demo#194"]) });
      expect(resolveCommentLink(issue(194), context)).toEqual({ kind: "conversation" });
    });

    it("opens a confirmed cross-repository reference", () => {
      // `owner/repo#N` is linkified too, and the identity route is already keyed
      // by `owner/repo#number`, so confirmation works across repositories with
      // no extra call.
      const context = ctx({ confirmedPulls: new Set(["other/repo#1005"]) });
      expect(resolveCommentLink(issue(1005, "other", "repo"), context)).toEqual({
        kind: "pr",
        text: issue(1005, "other", "repo"),
      });
    });

    it("still refuses an unconfirmed cross-repository reference", () => {
      expect(resolveCommentLink(issue(1005, "other", "repo"), ctx())).toBeNull();
    });
  });

  describe("round trip with what purr itself renders", () => {
    // The reported bug: a PR description reading "Stack on #1005" rendered a
    // link that opened GitHub. purr's own pipeline emitted `/issues/1005` and
    // purr's own parser refused that shape, so the two halves disagreed and the
    // most common cross-PR reference could never open in-app. This asserts the
    // halves agree, using the real renderer rather than a hand-written URL.
    it("opens a #N reference that purr rendered, once confirmed to be a PR", () => {
      const href = hrefFor("- Stack on #1005 and remove the old thing.");
      expect(href).toBe("https://github.com/faux-org/demo/issues/1005");
      expect(
        resolveCommentLink(href, ctx({ confirmedPulls: new Set(["faux-org/demo#1005"]) })),
      ).toEqual({ kind: "pr", text: href });
    });

    it("leaves that same reference alone while it is unconfirmed", () => {
      expect(resolveCommentLink(hrefFor("Stack on #1005."), ctx())).toBeNull();
    });
  });

  describe("on the configured web origin only", () => {
    const ENTERPRISE = "https://ghe.example:8443";
    const onEnterprise = (overrides: Partial<CommentLinkContext> = {}) =>
      ctx({ origin: ENTERPRISE, ...overrides });

    it("opens an origin PR link in purr", () => {
      expect(resolveCommentLink(`${ENTERPRISE}/faux-org/demo/pull/12`, onEnterprise())).toEqual({
        kind: "pr",
        text: `${ENTERPRISE}/faux-org/demo/pull/12`,
      });
      expect(
        resolveCommentLink(`${ENTERPRISE}/faux-org/demo/blob/aaa1110/src/a.ts#L3`, onEnterprise()),
      ).toEqual({ kind: "file", path: "src/a.ts", line: 3 });
    });

    it("leaves an origin issue to the browser and opens an origin blob outside the diff", () => {
      expect(
        resolveCommentLink(`${ENTERPRISE}/faux-org/demo/issues/12`, onEnterprise()),
      ).toBeNull();
      expect(
        resolveCommentLink(`${ENTERPRISE}/faux-org/demo/blob/aaa1110/src/never.ts`, onEnterprise()),
      ).toMatchObject({ kind: "blob", path: "src/never.ts" });
    });

    it("never opens a link to another host as a local PR with the same coordinates", () => {
      // A github.com link on an Enterprise origin, and an Enterprise link on github.com.
      expect(resolveCommentLink(url.pull(12), onEnterprise())).toBeNull();
      expect(resolveCommentLink(`${ENTERPRISE}/faux-org/demo/pull/12`, ctx())).toBeNull();
    });

    it("leaves every link to the browser while the origin is unknown", () => {
      expect(resolveCommentLink(url.pull(12), ctx({ origin: undefined }))).toBeNull();
    });
  });

  describe("returns null so the browser handles it", () => {
    it.each([
      ["an issue", "https://github.com/faux-org/demo/issues/1"],
      ["a commit", "https://github.com/faux-org/demo/commit/aaa111"],
      ["a non-github link", "https://example.com/a"],
      ["a look-alike host", "https://github.com.evil.test/faux-org/demo/pull/1"],
      ["nonsense", "not a url"],
    ])("refuses %s", (_label, href) => {
      expect(resolveCommentLink(href, ctx())).toBeNull();
    });

    it("refuses everything when there is no routed PR", () => {
      // The composer preview and queued offline comments render with no PR
      // context at all; nothing may be intercepted there.
      const none = ctx({ repo: undefined, number: undefined, revs: [], paths: [] });
      expect(resolveCommentLink(url.blob("aaa1110", "src/a.ts", "#L1"), none)).toBeNull();
      expect(resolveCommentLink(url.pull(42), none)).toBeNull();
    });
  });
});
