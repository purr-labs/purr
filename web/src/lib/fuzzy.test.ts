import { describe, expect, it } from "vitest";

import { ALL_SCOPE } from "@purr/api-types";

import { ownerScope, repoScope, scoped } from "../test/scopes.ts";
import { rankPrs, scorePr, scorePrScoped, type FuzzyPr } from "./fuzzy.ts";

/** A candidate; its owner and name follow a given `owner/name` path unless given themselves. */
const pr = (overrides: Partial<FuzzyPr> = {}): FuzzyPr => {
  const repoPath = overrides.repoPath ?? "faux-org/demo";
  return scoped({
    repoPath,
    repoName: repoPath.slice(repoPath.indexOf("/") + 1),
    repoOwner: repoPath.slice(0, repoPath.indexOf("/")),
    number: 42,
    title: "Theme switcher with system mode",
    branch: "theme-switch",
    ...overrides,
  });
};

describe("scorePr", () => {
  it("matches the repo's name and owner as the server sent them, not the display path's parts", () => {
    // A display path whose parts are not the name and owner: only the sent fields can match.
    const spelled = pr({
      repoPath: "Faux Org/Demo App",
      repoName: "demo-app",
      repoOwner: "faux-org",
    });
    expect(scorePr("demo-app", spelled)).toBeGreaterThan(0);
    expect(scorePr("faux-org", spelled)).toBeGreaterThan(0);
  });

  it("matches everything equally on a blank query", () => {
    expect(scorePr("", pr())).toBe(1);
    expect(scorePr("   ", pr())).toBe(1);
  });

  it("scores an exact PR number above any text match", () => {
    const numberScore = scorePr("42", pr());
    expect(numberScore).toBeGreaterThan(scorePr("theme", pr()));
    expect(numberScore).toBeGreaterThan(scorePr("faux-org/demo", pr()));
    expect(scorePr("#42", pr())).toBe(numberScore);
  });

  it("matches a number prefix, weaker than an exact number", () => {
    const target = pr({ number: 1358 });
    expect(scorePr("13", target)).toBeGreaterThan(0);
    expect(scorePr("13", target)).toBeLessThan(scorePr("1358", target));
  });

  it("rejects a digit token matching no number, title, or branch", () => {
    expect(scorePr("99", pr())).toBe(0);
    expect(scorePr("99", pr({ branch: "fix-99" }))).toBeGreaterThan(0);
  });

  it("matches owner/repo as one token", () => {
    expect(scorePr("faux-org/demo", pr())).toBeGreaterThan(scorePr("demo", pr()));
    expect(scorePr("someone/else", pr())).toBe(0);
  });

  it("is case-insensitive on every field", () => {
    const target = pr({ repoPath: "Faux-Org/Demo", title: "THEME Switcher" });
    expect(scorePr("faux-org/demo", target)).toBeGreaterThan(0);
    expect(scorePr("Theme", target)).toBeGreaterThan(0);
  });

  it("requires every token to match somewhere (AND)", () => {
    expect(scorePr("demo theme", pr())).toBeGreaterThan(0);
    expect(scorePr("demo zebra", pr())).toBe(0);
  });

  it("weights repo+title above title-only above branch-only", () => {
    const repoAndTitle = scorePr("demo theme", pr());
    const titleOnly = scorePr("theme", pr({ repoPath: "faux-org/other", branch: undefined }));
    const branchOnly = scorePr(
      "theme",
      pr({ repoPath: "faux-org/other", title: "Unrelated words" }),
    );
    expect(repoAndTitle).toBeGreaterThan(titleOnly);
    expect(titleOnly).toBeGreaterThan(branchOnly);
  });

  it("prefers word-prefix over mid-word substring in the title", () => {
    const wordPrefix = pr({ title: "Add theme switching", branch: undefined });
    const midWord = pr({ title: "Untheming widgets", branch: undefined });
    expect(scorePr("theme", wordPrefix)).toBeGreaterThan(scorePr("theme", midWord));
  });

  it("matches branch names, including as a word inside kebab-case", () => {
    expect(scorePr("switch", pr())).toBeGreaterThan(0); // theme-switch
  });

  it("falls back to subsequence for tokens of three or more characters", () => {
    expect(scorePr("thmsw", pr({ title: undefined }))).toBeGreaterThan(0); // theme-switch
    expect(scorePr("xq", pr())).toBe(0); // too short for subsequence, no substring
  });

  it("handles the combination query owner/repo + number", () => {
    expect(scorePr("faux-org/demo 42", pr())).toBeGreaterThan(scorePr("42", pr()));
    expect(scorePr("someone/else 42", pr())).toBe(0);
  });

  it("scores prs without title or branch on the remaining fields", () => {
    const bare = pr({ title: undefined, branch: undefined });
    expect(scorePr("demo", bare)).toBeGreaterThan(0);
    expect(scorePr("theme", bare)).toBe(0);
  });

  it("scores author with weight 16 (below branch 18) under every scope kind", () => {
    const byAuthor = pr({
      repoPath: "org/app",
      title: "Unrelated",
      branch: "main",
      author: "alice-dev",
    });
    const byBranch = pr({
      repoPath: "org/app",
      title: "Unrelated",
      branch: "alice-dev",
    });

    expect(scorePr("alice-dev", byAuthor, "all")).toBe(16);
    expect(scorePr("alice-dev", byAuthor, "owner")).toBe(16);
    expect(scorePr("alice-dev", byAuthor, "repo")).toBe(16);
    expect(scorePr("alice-dev", byBranch, "all")).toBeGreaterThan(
      scorePr("alice-dev", byAuthor, "all"),
    );
  });
});

describe("rankPrs", () => {
  const prs = [
    pr({ number: 1, title: "Fix flaky tests", branch: "flaky", repoPath: "faux-org/other" }),
    pr({ number: 42, title: "Theme switcher" }),
    pr({ number: 420, title: "Unrelated", branch: "misc", repoPath: "faux-org/third" }),
  ];

  it("returns the input order for a blank query", () => {
    expect(rankPrs("", prs)).toEqual(prs);
  });

  it("filters non-matches and puts the best match first", () => {
    const ranked = rankPrs("theme", prs);
    expect(ranked.map((entry) => entry.number)).toEqual([42]);
  });

  it("ranks an exact number above a prefix match on the same query", () => {
    const ranked = rankPrs("42", prs);
    expect(ranked.map((entry) => entry.number)).toEqual([42, 420]);
  });

  it("keeps input order on ties, so recents stay first", () => {
    const twins = [pr({ number: 7, title: "Same title" }), pr({ number: 8, title: "Same title" })];
    expect(rankPrs("same", twins).map((entry) => entry.number)).toEqual([7, 8]);
  });

  it("does not mutate its input", () => {
    const copy = [...prs];
    rankPrs("theme", prs);
    expect(prs).toEqual(copy);
  });
});

/* -------------------------------------------------- scoped (slash) parsing */

describe("scorePrScoped", () => {
  const whitespace = pr({ number: 48, title: "Whitespace toggle", branch: "ws-toggle" });

  // The approved table: repo fragment before the slash, content after.
  const cases: [query: string, target: FuzzyPr, hits: boolean][] = [
    ["demo/whitespa tog", whitespace, true], // repo-name/title
    ["faux-org/whitespa", whitespace, true], // owner/title
    ["demo/48", whitespace, true], // repo/number
    ["demo/ws-tog", whitespace, true], // repo/branch
    ["demo/", whitespace, true], // repo scope alone matches everything in it
    ["demo/nope", whitespace, false], // scoped rest must match
    ["nosuch/whitespa", whitespace, false], // scoped repo must match
    ["demo whitespa", whitespace, false], // no slash → no scoped parse (plain covers it)
    ["/whitespa", whitespace, false], // empty repo fragment is not a scope
  ];

  for (const [query, target, hits] of cases) {
    it(`${hits ? "matches" : "rejects"} ${JSON.stringify(query)}`, () => {
      if (hits) expect(scorePrScoped(query, target)).toBeGreaterThan(0);
      else expect(scorePrScoped(query, target)).toBe(0);
    });
  }

  it("scopes the rest to content fields — a repo name after the slash does not match repo", () => {
    // `faux-org/demo` scoped would need "demo" in title/branch/number.
    expect(scorePrScoped("faux-org/demo", pr({ title: "Nothing", branch: "main" }))).toBe(0);
  });
});

describe("rankPrs with slash queries (try both, scoped wins)", () => {
  const scopedHit = pr({ number: 48, title: "Whitespace toggle", branch: "ws" });
  const branchHit = pr({
    repoPath: "other/tools",
    number: 9,
    title: "Add foo",
    branch: "feat/foo",
  });

  it("finds a scoped match: demo/whitespa tog", () => {
    expect(rankPrs("demo/whitespa tog", [branchHit, scopedHit])).toEqual([scopedHit]);
  });

  it("still finds a branch containing the slash via the plain parse: feat/foo", () => {
    expect(rankPrs("feat/foo", [scopedHit, branchHit])).toEqual([branchHit]);
  });

  it("space form works like today: demo whitespa", () => {
    expect(rankPrs("demo whitespa", [branchHit, scopedHit])).toEqual([scopedHit]);
  });

  it("owner/repo with no second fragment scopes to all of that repo's results", () => {
    const other = pr({ repoPath: "other/tools", number: 9, title: "Add foo" });
    const a = pr({ number: 1, title: "First" });
    const b = pr({ number: 2, title: "Second" });
    // Plain parse: the single token matches repoFull; both demo PRs match.
    expect(rankPrs("faux-org/demo", [other, a, b])).toEqual([a, b]);
  });

  it("ranks a scoped match above a plain-only match when both hit", () => {
    // "demo/theme": scoped hits `inRepo` (repo demo + title theme); plain hits
    // `plainOnly` via its branch literally containing "demo/theme".
    const inRepo = pr({ number: 1, title: "Theme switcher" });
    const plainOnly = pr({
      repoPath: "other/tools",
      number: 2,
      title: "Misc",
      branch: "demo/theme-port",
    });
    expect(rankPrs("demo/theme", [plainOnly, inRepo])).toEqual([inRepo, plainOnly]);
  });

  it("dedupes by identity: one PR matched both ways ranks once", () => {
    // Repo purr AND branch literally "purr/theme": both parses hit the same PR.
    const both = pr({ number: 3, title: "Theme", branch: "purr/theme" });
    expect(rankPrs("purr/theme", [both])).toEqual([both]);
  });
});

/* ---------------------------------------------------- quality bands & tiers */

interface Tiered extends FuzzyPr {
  tier: number;
}
const tiered = (tier: number, overrides: Partial<FuzzyPr> = {}): Tiered => ({
  ...pr(overrides),
  tier,
});
const tierOf = (entry: Tiered): number => entry.tier;

describe("rankPrs bands and tiers", () => {
  it("ranks a strong remote match above a weaker recent/tab match, and breaks score ties by tier", () => {
    const weakRecent = tiered(1, { number: 7, title: "Theme switcher" }); // prefix match (16)
    const strongRemote = tiered(4, { repoPath: "other/x", number: 42, title: "theme" }); // exact match (20)
    expect(rankPrs("theme", [weakRecent, strongRemote], tierOf)).toEqual([
      strongRemote,
      weakRecent,
    ]);

    // When scores tie in band 0, tier breaks the tie (tab < recent < yours < scope < search):
    const tabTie = tiered(0, { number: 1, title: "Theme switcher" });
    const recentTie = tiered(1, { number: 2, title: "Theme switcher" });
    const yoursTie = tiered(2, { number: 3, title: "Theme switcher" });
    const scopeTie = tiered(3, { number: 4, title: "Theme switcher" });
    const searchTie = tiered(4, { number: 5, title: "Theme switcher" });
    expect(rankPrs("theme", [searchTie, scopeTie, yoursTie, recentTie, tabTie], tierOf)).toEqual([
      tabTie,
      recentTie,
      yoursTie,
      scopeTie,
      searchTie,
    ]);
  });

  it("match quality sorts WITHIN a tier", () => {
    const weak = tiered(1, { number: 100, title: "them evaluation" });
    const strong = tiered(1, { number: 42, title: "Theme switcher" });
    expect(rankPrs("theme", [weak, strong], tierOf)).toEqual([strong, weak]);
  });

  it("orders tiers on a blank query too, keeping input order within a tier", () => {
    const a = tiered(1, { number: 1 });
    const b = tiered(0, { number: 2 });
    const c = tiered(1, { number: 3 });
    expect(rankPrs("", [a, b, c], tierOf)).toEqual([b, a, c]);
  });

  it("keeps candidates with searchRank in band 1 in searchRank order regardless of source, below band 0 strong matches and above band 2 subsequence matches", () => {
    // Subsequence-only match in band 2 ("filter" scattered across "refactor(rpc): tRPC pilot runner")
    const subseqTab = tiered(0, {
      number: 10,
      title: "refactor(rpc): tRPC pilot runner",
      branch: "main",
    });
    // Scope-prefetch row that GitHub text search ALSO matched in PR body (searchRank: 1) — band 1
    const overlappedScopeHit = tiered(3, {
      number: 21,
      title: "Worker queue cleanup",
      branch: "queue-2",
      searchRank: 1,
    });
    // Pure text-search hit that matched in PR body (searchRank: 0) — band 1, ahead of searchRank: 1
    const ghBodyHit0 = tiered(4, {
      number: 20,
      title: "Improve cache invalidation",
      branch: "cache-1",
      searchRank: 0,
    });
    // Non-search candidate with 0 local score and no searchRank — dropped
    const unmatchedScope = tiered(3, {
      number: 30,
      title: "Unrelated scope row",
      branch: "misc",
    });
    // Strong matches in band 0 with equal score and tier, using searchRank as final tie-break
    const strongScopeUnranked = tiered(3, {
      number: 40,
      title: "Add filter bar to dashboard",
      branch: "filter-bar",
    });
    const strongScopeRanked = tiered(3, {
      number: 41,
      title: "Add filter bar to settings",
      branch: "filter-bar",
      searchRank: 2,
    });

    const ranked = rankPrs(
      "filter",
      [
        subseqTab,
        overlappedScopeHit,
        ghBodyHit0,
        unmatchedScope,
        strongScopeUnranked,
        strongScopeRanked,
      ],
      tierOf,
    );
    expect(ranked).toEqual([
      strongScopeRanked,
      strongScopeUnranked,
      ghBodyHit0,
      overlappedScopeHit,
      subseqTab,
    ]);
  });
});

describe("rankPrs under a scope chip", () => {
  const REPO = repoScope("faux-org/demo");
  const OWNER = ownerScope("faux-org");

  it("scope is a HARD filter — out-of-scope candidates are gone, not demoted", () => {
    const mine = pr({ number: 1 });
    const sibling = pr({ repoPath: "faux-org/other", number: 2 });
    const stranger = pr({ repoPath: "someone/demo", number: 3 });
    const all = [mine, sibling, stranger];

    expect(rankPrs("", all, undefined, { scope: REPO })).toEqual([mine]);
    expect(rankPrs("", all, undefined, { scope: OWNER })).toEqual([mine, sibling]);
    expect(rankPrs("", all, undefined, { scope: ALL_SCOPE })).toEqual(all);
    // No scope option at all behaves exactly as before the chip existed.
    expect(rankPrs("", all)).toEqual(all);
  });

  it("a hard filter beats even a perfect match in a better tier", () => {
    // An open TAB in another repo, matching by exact number, still disappears:
    // the chip is a statement about what the user is looking for.
    const tab = tiered(0, { repoPath: "other/x", number: 42 });
    const inRepo = tiered(3, { number: 999, title: "Theme switcher" });
    expect(rankPrs("42", [tab, inRepo], tierOf, { scope: REPO })).toEqual([]);
  });

  it("inside a repo the repo fields score NOTHING, so a repo-name query matches nothing", () => {
    // "demo" IS the repo: under the chip it carries no information, so it must
    // not match every row equally — it must match only rows whose title or
    // branch contains it.
    const plain = pr({ number: 1, title: "Theme switcher", branch: "theme" });
    const titled = pr({ number: 2, title: "demo internals", branch: "x" });
    expect(rankPrs("demo", [plain, titled], undefined, { scope: REPO })).toEqual([titled]);
    // Globally, "demo" matches both — via the repo name.
    expect(rankPrs("demo", [plain, titled], undefined, { scope: ALL_SCOPE })).toHaveLength(2);
  });

  it("inside a repo a slash is a literal branch character, not a repo fragment", () => {
    const branch = pr({ number: 1, title: "Nothing", branch: "feat/foo" });
    const other = pr({ number: 2, title: "Nothing else", branch: "main" });
    expect(rankPrs("feat/foo", [branch, other], undefined, { scope: REPO })).toEqual([branch]);
    // A fragment naming ANOTHER repo stays literal too, so it matches nothing
    // here (the "Search in owner/name" row is what offers that jump).
    const themed = pr({ number: 3, title: "Theme switcher", branch: "b" });
    expect(rankPrs("cli/theme", [themed], undefined, { scope: REPO })).toEqual([]);
  });

  it("folds a redundant repo fragment into the query — muscle memory still works", () => {
    // `demo/whitespace` meant "repo demo, text whitespace" before the chip
    // existed, and the help screen taught it. Under the chip the repo half is
    // redundant, but it must not make the query match NOTHING — a returning
    // user typing what they always typed would get an empty list.
    const themed = pr({ number: 3, title: "Theme switcher", branch: "b" });
    const other = pr({ number: 4, title: "Unrelated", branch: "x" });
    expect(rankPrs("demo/theme", [themed, other], undefined, { scope: REPO })).toEqual([themed]);
    // The owner half, and the full pair, are folded the same way.
    expect(rankPrs("faux-org/demo theme", [themed, other], undefined, { scope: REPO })).toEqual([
      themed,
    ]);
    // The bare pair alone means "everything in this repo".
    expect(rankPrs("faux-org/demo", [themed, other], undefined, { scope: REPO })).toEqual([
      themed,
      other,
    ]);
    // Untouched where the repo half still carries information.
    expect(rankPrs("demo/theme", [themed], undefined, { scope: ALL_SCOPE })).toEqual([themed]);
  });

  it("inside an owner the repo NAME still discriminates but the owner does not", () => {
    const demo = pr({ number: 1, title: "Nothing", branch: "b" });
    const tools = pr({ repoPath: "faux-org/tools", number: 2, title: "Nothing", branch: "b" });
    // The repo name is the only thing left that separates these two.
    expect(rankPrs("demo", [demo, tools], undefined, { scope: OWNER })).toEqual([demo]);
    // The owner is constant across the scope, so querying it matches nothing.
    expect(rankPrs("faux-org", [demo, tools], undefined, { scope: OWNER })).toEqual([]);
  });

  it("keeps the number/title/branch signal it always had inside a repo", () => {
    const exact = pr({ number: 42, title: "Nothing" });
    const titled = pr({ number: 1, title: "Theme switcher" });
    const branched = pr({ number: 2, title: "Nothing", branch: "theme-switch" });
    expect(rankPrs("42", [titled, exact], undefined, { scope: REPO })).toEqual([exact]);
    expect(rankPrs("theme", [branched, titled], undefined, { scope: REPO })).toEqual([
      titled,
      branched,
    ]);
  });
});
