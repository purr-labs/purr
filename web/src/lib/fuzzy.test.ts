import { describe, expect, it } from "vitest";

import { rankPrs, scorePr, scorePrScoped, type FuzzyPr } from "./fuzzy.ts";

const pr = (overrides: Partial<FuzzyPr> = {}): FuzzyPr => ({
  owner: "faux-org",
  repo: "purr",
  number: 42,
  title: "Theme switcher with system mode",
  branch: "theme-switch",
  ...overrides,
});

describe("scorePr", () => {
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
    expect(scorePr("faux-org/demo", pr())).toBeGreaterThan(scorePr("purr", pr()));
    expect(scorePr("someone/else", pr())).toBe(0);
  });

  it("is case-insensitive on every field", () => {
    const target = pr({ owner: "Faux-Org", repo: "Demo", title: "THEME Switcher" });
    expect(scorePr("faux-org/demo", target)).toBeGreaterThan(0);
    expect(scorePr("Theme", target)).toBeGreaterThan(0);
  });

  it("requires every token to match somewhere (AND)", () => {
    expect(scorePr("purr theme", pr())).toBeGreaterThan(0);
    expect(scorePr("purr zebra", pr())).toBe(0);
  });

  it("weights repo+title above title-only above branch-only", () => {
    const repoAndTitle = scorePr("purr theme", pr());
    const titleOnly = scorePr("theme", pr({ repo: "other", branch: undefined }));
    const branchOnly = scorePr("theme", pr({ repo: "other", title: "Unrelated words" }));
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
    expect(scorePr("purr", bare)).toBeGreaterThan(0);
    expect(scorePr("theme", bare)).toBe(0);
  });
});

describe("rankPrs", () => {
  const prs = [
    pr({ number: 1, title: "Fix flaky tests", branch: "flaky", repo: "other" }),
    pr({ number: 42, title: "Theme switcher" }),
    pr({ number: 420, title: "Unrelated", branch: "misc", repo: "third" }),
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
    ["purr/whitespa tog", whitespace, true], // repo-name/title
    ["faux-org/whitespa", whitespace, true], // owner/title
    ["purr/48", whitespace, true], // repo/number
    ["purr/ws-tog", whitespace, true], // repo/branch
    ["purr/", whitespace, true], // repo scope alone matches everything in it
    ["purr/nope", whitespace, false], // scoped rest must match
    ["nosuch/whitespa", whitespace, false], // scoped repo must match
    ["purr whitespa", whitespace, false], // no slash → no scoped parse (plain covers it)
    ["/whitespa", whitespace, false], // empty repo fragment is not a scope
  ];

  for (const [query, target, hits] of cases) {
    it(`${hits ? "matches" : "rejects"} ${JSON.stringify(query)}`, () => {
      if (hits) expect(scorePrScoped(query, target)).toBeGreaterThan(0);
      else expect(scorePrScoped(query, target)).toBe(0);
    });
  }

  it("scopes the rest to content fields — a repo name after the slash does not match repo", () => {
    // `faux-org/demo` scoped would need "purr" in title/branch/number.
    expect(scorePrScoped("faux-org/demo", pr({ title: "Nothing", branch: "main" }))).toBe(0);
  });
});

describe("rankPrs with slash queries (try both, scoped wins)", () => {
  const scopedHit = pr({ number: 48, title: "Whitespace toggle", branch: "ws" });
  const branchHit = pr({
    owner: "other",
    repo: "tools",
    number: 9,
    title: "Add foo",
    branch: "feat/foo",
  });

  it("finds a scoped match: purr/whitespa tog", () => {
    expect(rankPrs("purr/whitespa tog", [branchHit, scopedHit])).toEqual([scopedHit]);
  });

  it("still finds a branch containing the slash via the plain parse: feat/foo", () => {
    expect(rankPrs("feat/foo", [scopedHit, branchHit])).toEqual([branchHit]);
  });

  it("space form works like today: purr whitespa", () => {
    expect(rankPrs("purr whitespa", [branchHit, scopedHit])).toEqual([scopedHit]);
  });

  it("owner/repo with no second fragment scopes to all of that repo's results", () => {
    const other = pr({ owner: "other", repo: "tools", number: 9, title: "Add foo" });
    const a = pr({ number: 1, title: "First" });
    const b = pr({ number: 2, title: "Second" });
    // Plain parse: the single token matches repoFull; both purr PRs match.
    expect(rankPrs("faux-org/demo", [other, a, b])).toEqual([a, b]);
  });

  it("ranks a scoped match above a plain-only match when both hit", () => {
    // "purr/theme": scoped hits `scoped` (repo purr + title theme); plain hits
    // `plainOnly` via its branch literally containing "purr/theme".
    const scoped = pr({ number: 1, title: "Theme switcher" });
    const plainOnly = pr({
      owner: "other",
      repo: "tools",
      number: 2,
      title: "Misc",
      branch: "purr/theme-port",
    });
    expect(rankPrs("purr/theme", [plainOnly, scoped])).toEqual([scoped, plainOnly]);
  });

  it("dedupes by identity: one PR matched both ways ranks once", () => {
    // Repo purr AND branch literally "purr/theme": both parses hit the same PR.
    const both = pr({ number: 3, title: "Theme", branch: "purr/theme" });
    expect(rankPrs("purr/theme", [both])).toEqual([both]);
  });
});

/* ------------------------------------------------------- hard recency tiers */

interface Tiered extends FuzzyPr {
  tier: number;
}
const tiered = (tier: number, overrides: Partial<FuzzyPr> = {}): Tiered => ({
  ...pr(overrides),
  tier,
});
const tierOf = (entry: Tiered): number => entry.tier;

describe("rankPrs tiers", () => {
  it("a remote (worse-tier) result never outranks a better tier, whatever its score", () => {
    // The remote hit matches exactly by number — the strongest score there is —
    // while the tab hit only matches the title loosely.
    const tab = tiered(0, { number: 7, title: "Theme switcher" });
    const remote = tiered(2, { owner: "other", repo: "x", number: 42, title: "theme" });
    expect(rankPrs("theme", [remote, tab], tierOf)).toEqual([tab, remote]);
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

  it("appending worse-tier results below never reorders the better tiers (no reshuffle)", () => {
    const tabs = [tiered(0, { number: 1, title: "Theme one" })];
    const recents = [tiered(1, { number: 2, title: "Theme two" })];
    const before = rankPrs("theme", [...tabs, ...recents], tierOf);
    const remote = [
      tiered(2, { owner: "o", repo: "r", number: 42, title: "Theme exact" }),
      tiered(2, { owner: "o", repo: "r", number: 43, title: "theme" }),
    ];
    const after = rankPrs("theme", [...tabs, ...recents, ...remote], tierOf);
    expect(after.slice(0, before.length)).toEqual(before);
  });
});

describe("rankPrs under a scope chip", () => {
  const REPO = { kind: "repo", owner: "faux-org", repo: "demo" } as const;
  const OWNER = { kind: "owner", owner: "faux-org" } as const;

  it("scope is a HARD filter — out-of-scope candidates are gone, not demoted", () => {
    const mine = pr({ number: 1 });
    const sibling = pr({ repo: "other", number: 2 });
    const stranger = pr({ owner: "someone", repo: "purr", number: 3 });
    const all = [mine, sibling, stranger];

    expect(rankPrs("", all, undefined, { scope: REPO })).toEqual([mine]);
    expect(rankPrs("", all, undefined, { scope: OWNER })).toEqual([mine, sibling]);
    expect(rankPrs("", all, undefined, { scope: { kind: "global" } })).toEqual(all);
    // No scope option at all behaves exactly as before the chip existed.
    expect(rankPrs("", all)).toEqual(all);
  });

  it("a hard filter beats even a perfect match in a better tier", () => {
    // An open TAB in another repo, matching by exact number, still disappears:
    // the chip is a statement about what the user is looking for.
    const tab = tiered(0, { owner: "other", repo: "x", number: 42 });
    const inRepo = tiered(3, { number: 999, title: "Theme switcher" });
    expect(rankPrs("42", [tab, inRepo], tierOf, { scope: REPO })).toEqual([]);
  });

  it("inside a repo the repo fields score NOTHING, so a repo-name query matches nothing", () => {
    // "purr" IS the repo: under the chip it carries no information, so it must
    // not match every row equally — it must match only rows whose title or
    // branch contains it.
    const plain = pr({ number: 1, title: "Theme switcher", branch: "theme" });
    const titled = pr({ number: 2, title: "purr internals", branch: "x" });
    expect(rankPrs("purr", [plain, titled], undefined, { scope: REPO })).toEqual([titled]);
    // Globally, "purr" matches both — via the repo name.
    expect(rankPrs("purr", [plain, titled], undefined, { scope: { kind: "global" } })).toHaveLength(
      2,
    );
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
    // `purr/whitespace` meant "repo purr, text whitespace" before the chip
    // existed, and the help screen taught it. Under the chip the repo half is
    // redundant, but it must not make the query match NOTHING — a returning
    // user typing what they always typed would get an empty list.
    const themed = pr({ number: 3, title: "Theme switcher", branch: "b" });
    const other = pr({ number: 4, title: "Unrelated", branch: "x" });
    expect(rankPrs("purr/theme", [themed, other], undefined, { scope: REPO })).toEqual([themed]);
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
    expect(rankPrs("purr/theme", [themed], undefined, { scope: { kind: "global" } })).toEqual([
      themed,
    ]);
  });

  it("inside an owner the repo NAME still discriminates but the owner does not", () => {
    const purr = pr({ number: 1, title: "Nothing", branch: "b" });
    const tools = pr({ repo: "tools", number: 2, title: "Nothing", branch: "b" });
    // The repo name is the only thing left that separates these two.
    expect(rankPrs("purr", [purr, tools], undefined, { scope: OWNER })).toEqual([purr]);
    // The owner is constant across the scope, so querying it matches nothing.
    expect(rankPrs("faux-org", [purr, tools], undefined, { scope: OWNER })).toEqual([]);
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
