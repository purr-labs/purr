import { describe, expect, it } from "vitest";

import { rankPrs, scorePr, type FuzzyPr } from "./fuzzy.ts";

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
