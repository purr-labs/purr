import { describe, expect, it } from "vitest";

import { parsePrParam } from "@purr/github-refs";

import { buildHash, parseHash, samePrRef } from "./hash.ts";

const PR = { locator: "L7", repoPath: "faux-org/demo", repoName: "demo", number: 7 };
/** A legacy `owner/repo/number` link value: kept as written for the server to read. */
const LEGACY = "faux-org/demo/7";
const GH_PR = { owner: "faux-org", repo: "demo", number: 7 };

describe("buildHash", () => {
  it("omits defaults entirely", () => {
    expect(buildHash(null, null, "head", "unified")).toBe("");
  });

  it("encodes pr, file, commit, and view", () => {
    expect(buildHash(PR, "src/a b.ts", "abc123", "split")).toBe(
      "pr=L7&file=src%2Fa+b.ts&commit=abc123&view=split",
    );
  });

  it("omits the commit param for the head scope", () => {
    expect(buildHash(PR, "x.ts", "head", "unified")).toBe("pr=L7&file=x.ts");
  });

  it("omits the pr param on the landing", () => {
    expect(buildHash(null, null, "head", "split")).toBe("view=split");
  });
});

describe("parseHash", () => {
  it("round-trips what buildHash produces", () => {
    const hash = buildHash(PR, "src/a b.ts", "abc123", "split");
    expect(parseHash(`#${hash}`)).toEqual({
      pr: PR.locator,
      file: "src/a b.ts",
      commit: "abc123",
      view: "split",
      dir: null,
      conversation: false,
    });
  });

  it("URL round-trip through hash.ts is unchanged for every scope kind", () => {
    // 1. Head scope: commit param omitted
    const headHash = buildHash(PR, "src/a.ts", "head", "unified");
    expect(parseHash(`#${headHash}`).commit).toBeNull();

    // 2. Commit scope: commit param contains oid
    const commitOid = "c".repeat(40);
    const commitHash = buildHash(PR, "src/a.ts", commitOid, "unified");
    expect(parseHash(`#${commitHash}`).commit).toBe(commitOid);

    // 3. Range scope: commit param contains range string
    const rangeScope = `${"a".repeat(40)}..${"b".repeat(40)}`;
    const rangeHash = buildHash(PR, "src/a.ts", rangeScope, "unified");
    expect(parseHash(`#${rangeHash}`).commit).toBe(rangeScope);

    // 4. Since scope: commit param contains since string
    const sinceScopeStr = `since:${"s".repeat(40)}`;
    const sinceHash = buildHash(PR, "src/a.ts", sinceScopeStr, "unified");
    expect(parseHash(`#${sinceHash}`).commit).toBe(sinceScopeStr);
  });

  it("returns nulls for an empty hash", () => {
    expect(parseHash("")).toEqual({
      pr: null,
      file: null,
      commit: null,
      view: null,
      dir: null,
      conversation: false,
    });
  });

  it("rejects an invalid view value", () => {
    expect(parseHash("#view=bogus").view).toBeNull();
  });

  it("treats a URL without pr as the landing route", () => {
    expect(parseHash("#file=x.ts").pr).toBeNull();
  });
});

describe("folder-view dir param", () => {
  it("round-trips a folder view rooted at a directory", () => {
    const hash = buildHash(PR, "src/lib/a.ts", "head", "unified", "src/lib");
    expect(hash).toContain("dir=src%2Flib");
    expect(parseHash(`#${hash}`)).toEqual({
      pr: PR.locator,
      file: "src/lib/a.ts",
      commit: null,
      view: null,
      conversation: false,
      dir: "src/lib",
    });
  });

  it('encodes the root (all files) as dir=/ and parses it back to ""', () => {
    const hash = buildHash(PR, "a.ts", "head", "unified", "");
    expect(hash).toContain("dir=%2F");
    expect(parseHash(`#${hash}`).dir).toBe("");
  });

  it("omits dir entirely in single-file view, keeping old links stable", () => {
    expect(buildHash(PR, "x.ts", "head", "unified", null)).toBe("pr=L7&file=x.ts");
    expect(parseHash("#pr=L7&file=x.ts").dir).toBeNull();
  });

  it("tolerates a hand-typed trailing slash on the dir value", () => {
    expect(parseHash("#dir=src/lib/").dir).toBe("src/lib");
  });

  it("treats an empty dir value as absent rather than as the root", () => {
    expect(parseHash("#dir=").dir).toBeNull();
  });
});

describe("parsePrParam", () => {
  it("reads owner/repo/number", () => {
    expect(parsePrParam("faux-org/demo/7")).toEqual(GH_PR);
  });

  it("canonicalizes case, like GitHub", () => {
    expect(parsePrParam("Faux-Org/Demo/7")).toEqual(GH_PR);
  });

  it("rejects malformed values", () => {
    expect(parsePrParam(null)).toBeNull();
    expect(parsePrParam("")).toBeNull();
    expect(parsePrParam("purr/7")).toBeNull();
    expect(parsePrParam("o/r/x")).toBeNull();
    expect(parsePrParam("o/r/7/extra")).toBeNull();
  });
});

describe("samePrRef", () => {
  it("compares locators, treating both-null as the same landing route", () => {
    expect(samePrRef(null, null)).toBe(true);
    expect(samePrRef(PR, { ...PR })).toBe(true);
    expect(samePrRef(PR, { locator: PR.locator })).toBe(true);
    expect(samePrRef(PR, null)).toBe(false);
    expect(samePrRef(null, PR)).toBe(false);
    expect(samePrRef(PR, { ...PR, locator: "L8" })).toBe(false);
  });
});

describe("commit-range scope in the hash", () => {
  const FROM = "a".repeat(40);
  const TO = "b".repeat(40);

  it("round-trips a range scope through commit=from..to", () => {
    const hash = buildHash(PR, "src/a.ts", `${FROM}..${TO}`, "unified");
    expect(hash).toContain(`commit=${FROM}..${TO}`);
    expect(parseHash(`#${hash}`).commit).toBe(`${FROM}..${TO}`);
  });

  it("round-trips the since-my-review scope through commit=since:<oid>", () => {
    const hash = buildHash(PR, "src/a.ts", `since:${FROM}`, "unified");
    expect(hash).toContain(`commit=since%3A${FROM}`);
    expect(parseHash(`#${hash}`).commit).toBe(`since:${FROM}`);
    expect(parseHash(`#${hash}`).file).toBe("src/a.ts");
  });

  it("keeps old single-commit links working unchanged", () => {
    expect(parseHash(`#pr=faux-org%2Fdemo%2F7&commit=${FROM}`)).toEqual({
      pr: LEGACY,
      file: null,
      commit: FROM,
      view: null,
      dir: null,
      conversation: false,
    });
  });
});

// The Conversation was once a SCOPE, and its links said so. Nothing produces
// that value any more, but shared links outlive the model that made them: such
// a link must open something sensible (the head scope, with the pane up)
// rather than a scope with no files and no rail row.
describe("legacy conversation-scope links", () => {
  it("reads the old scope value as the head scope plus an open pane", () => {
    const parsed = parseHash("#pr=faux-org%2Fdemo%2F7&commit=overview");
    expect(parsed.pr).toBe(LEGACY);
    expect(parsed.commit).toBeNull();
    expect(parsed.conversation).toBe(true);
  });

  it("keeps the rest of such a link's location intact", () => {
    const parsed = parseHash("#pr=faux-org%2Fdemo%2F7&commit=overview&file=src%2Fa.ts&view=split");
    expect(parsed.file).toBe("src/a.ts");
    expect(parsed.view).toBe("split");
    expect(parsed.conversation).toBe(true);
  });

  it("never round-trips back into a hash: the pane is a pref, not a location", () => {
    // Whatever the pane's state, `buildHash` writes only the diff location —
    // so re-syncing the hash after a legacy link boots rewrites it to `head`.
    expect(buildHash(PR, "src/a.ts", "head", "unified")).not.toContain("commit=");
    expect(parseHash(`#${buildHash(PR, "src/a.ts", "head", "unified")}`).conversation).toBe(false);
  });

  it("treats any other scope value as an ordinary scope", () => {
    expect(parseHash("#pr=faux-org%2Fdemo%2F7&commit=conversation").conversation).toBe(false);
    expect(parseHash("#pr=faux-org%2Fdemo%2F7&commit=conversation").commit).toBe("conversation");
  });
});
