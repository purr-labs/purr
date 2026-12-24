// Files to include and exclude: the entries' syntax (@purr/search-query) and what they match.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  literalPathPattern,
  MAX_PATH_FILTER_LENGTH,
  pathPatternProblem,
  pathPatternTokens,
  splitPathPatterns,
} from "@purr/search-query";
import { parsePathFilter } from "../src/pathFilter.ts";
import { SearchQueryError } from "../src/diffSearch.ts";

/** Whether Include `pattern` takes the file at `path`. */
const includes = (pattern: string, path: string): boolean => {
  const filter = parsePathFilter(pattern, null);
  assert.ok(filter, `${pattern} is a filter`);
  return filter.matches([path]);
};

const TABLE: [pattern: string, matching: string[], others: string[]][] = [
  ["*.ts", ["a.ts", "src/deep/a.ts", ".a.ts"], ["a.tsx"]],
  ["dist", ["dist", "dist/a", "pkg/dist/b/c"], ["distant/a", "adist/a"]],
  ["src/", ["src/a", "src/.env", "src/b/c"], ["lib/src.ts", "srcs/a"]],
  ["src/**", ["src/a", "src/.env", "src/b/c"], ["lib/src.ts"]],
  ["src/*.ts", ["src/a.ts"], ["src/b/a.ts", "lib/src/a.ts"]],
  ["*.{ts,tsx}, docs", ["a.tsx", "docs/x.md"], ["a.js"]],
  ["./package.json", ["package.json"], ["web/package.json"]],
  ["./", ["a", "src/b"], []],
  ["**/test/*.ts", ["test/a.ts", "x/y/test/a.ts"], ["test/b/a.ts"]],
  ["a?.ts", ["ab.ts"], ["a.ts", "abc.ts"]],
  ["[ab,].ts", ["a.ts", ",.ts"], ["c.ts"]],
  ["{a,{b,c}}.ts", ["a.ts", "b.ts", "c.ts"], ["d.ts"]],
  // Case-sensitive, as git's paths are.
  ["README", ["README"], ["readme"]],
  // A negated class never takes a `/`. One that lists or spans it still does, as in Bun.
  ["a[!x]b", ["a-b"], ["a/b", "axb"]],
  ["a[^]x]b", ["a-b"], ["a/b", "a]b", "axb"]],
  ["x[!-a]y", ["xBy", "x5y", "x.y"], ["x-y", "xay", "x/y"]],
  ["[^-_]*.ts", ["Foo.ts", "1.ts"], ["-a.ts", "_a.ts"]],
  ["x[!--0]y", ["x1y", "xay"], ["x-y", "x.y", "x0y", "x/y"]],
  ["x[!a-]y", ["xby"], ["x-y", "xay", "x/y"]],
  // Doubled slashes and `.` segments say nothing.
  ["src//", ["src/a", "lib/src/a"], ["lib/src.ts"]],
  ["a//b", ["a/b", "a/b/c"], ["x/a/b"]],
  ["a/./b", ["a/b"], ["x/a/b"]],
  [String.raw`a\/\/b`, ["a/b"], ["x/a/b"]],
  [".//a", ["a", "a/b"], ["x/a"]],
  ["././a", ["a", "a/b"], ["x/a"]],
  ["a/.", ["a/b"], ["ab"]],
  [".", ["a", "src/b"], []],
  // Each alternative of a brace means what it would alone.
  ["{src/,docs/}", ["src/a", "docs/b"], ["lib/a", "srcs/a"]],
  ["{./a,b}", ["a", "b", "x/b"], ["x/a"]],
  ["{src/,docs}/*.ts", ["src/a.ts", "docs/a.ts"], ["src/b/a.ts", "a.ts"]],
  ["src{/a,/b}", ["src/a", "src/b/c"], ["src/c"]],
  ["src/{/a,./b}", ["src/a", "src/b"], ["src/c"]],
  ["{,a}b", ["b", "ab"], ["a", "cb"]],
  ["{,a}", ["a"], ["b"]],
];

for (const [pattern, matching, others] of TABLE) {
  void test(`the pattern ${pattern}`, () => {
    for (const path of matching) assert.equal(includes(pattern, path), true, path);
    for (const path of others) assert.equal(includes(pattern, path), false, path);
  });
}

void test("a backslash makes the next character literal, whatever it is", () => {
  assert.equal(includes(String.raw`\*.ts`, "*.ts"), true);
  assert.equal(includes(String.raw`\*.ts`, "a.ts"), false);
  // Bun's own reading of `\n`, `\t`, `\r` and `\b` is a control character.
  for (const letter of ["n", "t", "r", "b", "a"]) {
    assert.equal(includes(`\\${letter}`, letter), true, letter);
    assert.equal(includes(`[\\${letter}]`, letter), true, `[${letter}]`);
  }
  assert.equal(includes(String.raw`\n`, "\n"), false);
});

void test("parentheses and `|` are plain characters", () => {
  assert.equal(includes("app/(shop)/*", "app/(shop)/page.tsx"), true);
  assert.equal(includes("*(shop)", "x(shop)"), true);
  assert.equal(includes("@(a|b)", "a"), false);
  assert.equal(includes("@(a|b)", "@(a|b)"), true);
});

void test("a leading `!` never inverts an entry", () => {
  for (const pattern of ["!a", "./!a", "!!a", "./!!a", "!src/a", "!(a)", "./!(a)"]) {
    assert.equal(includes(pattern, "b"), false, pattern);
    assert.equal(includes(pattern, pattern.replace(/^\.\//, "")), true, pattern);
  }
});

void test("splitPathPatterns separates at commas outside braces, brackets and escapes", () => {
  const cases: [string, string[]][] = [
    ["", []],
    [" , ,, ", []],
    ["a, b ,c", ["a", "b", "c"]],
    ["*.{ts,tsx}, docs", ["*.{ts,tsx}", "docs"]],
    ["{a,{b,c}},d", ["{a,{b,c}}", "d"]],
    ["[a,b],c", ["[a,b]", "c"]],
    ["[],],c", ["[],]", "c"]],
    ["{[}],b},c", ["{[}],b}", "c"]],
    [String.raw`a\,b,c`, [String.raw`a\,b`, "c"]],
    [String.raw`\{a,b}`, [String.raw`\{a`, "b}"]],
    [String.raw`a\\,b`, [String.raw`a\\`, "b"]],
    [String.raw` a\  , b`, [String.raw`a\ `, "b"]],
  ];
  for (const [raw, entries] of cases) assert.deepEqual(splitPathPatterns(raw), entries, raw);
});

void test("pathPatternProblem names the malformed entry and why", () => {
  const cases: [string, string, string][] = [
    ["{a,b", "{a,b", "unclosed-brace"],
    ["ok, {a,{b}", "{a,{b}", "unclosed-brace"],
    ["[", "[", "unclosed-bracket"],
    ["[]", "[]", "unclosed-bracket"],
    ["[!]", "[!]", "unclosed-bracket"],
    [String.raw`[a\]`, String.raw`[a\]`, "unclosed-bracket"],
    ["ok, [ab, ok", "[ab, ok", "unclosed-bracket"],
    ["a\\", "a\\", "trailing-backslash"],
    ["ok,../x", "../x", "outside-repository"],
    ["./../x", "./../x", "outside-repository"],
    ["a/..", "a/..", "outside-repository"],
    ["/etc", "/etc", "outside-repository"],
    ["{/a,b}", "{/a,b}", "outside-repository"],
    ["{../a,b}", "{../a,b}", "outside-repository"],
    ["a, {b,{c,.{.,d}}}/x", "{b,{c,.{.,d}}}/x", "outside-repository"],
  ];
  for (const [raw, entry, reason] of cases) {
    assert.deepEqual(pathPatternProblem(raw), { entry, reason }, raw);
    assert.throws(() => parsePathFilter(raw, null), SearchQueryError, raw);
    assert.throws(() => parsePathFilter(null, raw), SearchQueryError, raw);
  }
  for (const fine of ["", "a}", "a]", "..a", "a..b", "[]]", "[{]", "{[}],b}", String.raw`\[`]) {
    assert.equal(pathPatternProblem(fine), null, fine);
  }
});

/** `text`, counting each character read from it by index. */
const countingReads = (text: string): { text: string; reads: () => number } => {
  let reads = 0;
  const counting: string = new Proxy<any>(new String(text), {
    get: (target, key) => {
      if (typeof key === "string" && /^\d+$/.test(key)) reads += 1;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { text: counting, reads: () => reads };
};

void test("pathPatternTokens reads each character a few times, however long the pattern", () => {
  const units = ["[", "[a", "[!", "[![", "[]", "[\\]", "[a]", "{", "{a,", "\\", "a"];
  for (const unit of units) {
    const pattern = unit.repeat(2000);
    const counted = countingReads(pattern);
    const tokens = pathPatternTokens(counted.text);
    assert.equal(tokens.map((token) => token.text).join(""), pattern);
    assert.ok(counted.reads() >= 1, "it reads by index, or this counts nothing");
    assert.ok(counted.reads() <= 5 * pattern.length, `${unit}: ${counted.reads()} reads`);
  }
});

void test("pathPatternTokens tells escapes, classes and an unclosed bracket apart", () => {
  const character = (text: string) => ({ kind: "character", text });
  const escape = (text: string) => ({ kind: "escape", text });
  const unclosed = (text: string) => ({ kind: "unclosed", text });
  const cls = (text: string, negated: boolean, members: string) => ({
    kind: "class",
    text,
    negated,
    members,
  });
  const cases: [string, object[]][] = [
    ["", []],
    ["a*", [character("a"), character("*")]],
    [String.raw`\[a`, [escape(String.raw`\[`), character("a")]],
    ["a\\", [character("a"), character("\\")]],
    ["[a,b]c", [cls("[a,b]", false, "a,b"), character("c")]],
    ["[!a]", [cls("[!a]", true, "a")]],
    ["[^]a]", [cls("[^]a]", true, "]a")]],
    ["[]]", [cls("[]]", false, "]")]],
    ["[a!]", [cls("[a!]", false, "a!")]],
    [String.raw`[a\]b]`, [cls(String.raw`[a\]b]`, false, String.raw`a\]b`)]],
    ["[[!a]", [cls("[[!a]", false, "[!a")]],
    ["a[", [character("a"), unclosed("[")]],
    ["[]", [unclosed("[]")]],
    ["[!]", [unclosed("[!]")]],
    [String.raw`[a\]`, [unclosed(String.raw`[a\]`)]],
    ["[a\\", [unclosed("[a\\")]],
    ["[a,{b", [unclosed("[a,{b")]],
  ];
  for (const [pattern, tokens] of cases) {
    assert.deepEqual(pathPatternTokens(pattern), tokens, pattern);
  }
});

void test("a filter with more alternatives than can be matched quickly is refused", () => {
  assert.ok(parsePathFilter("{a,b}{c,d}{e,f}", null));
  for (const many of ["{a,b}".repeat(60), "{a,b}{c,d}{e,f}{g,h},".repeat(40)]) {
    assert.throws(() => parsePathFilter(many, null), /too many/);
  }
  const deep = `${"{".repeat(499)}a${"}".repeat(499)}`;
  assert.equal(parsePathFilter(deep, null)!.matches(["x/a"]), true);
});

void test("a filter longer than the limit is refused for that, before it is read", () => {
  const longest = "a".repeat(MAX_PATH_FILTER_LENGTH);
  assert.ok(parsePathFilter(longest, longest));
  for (const long of [`${longest}a`, "{".repeat(MAX_PATH_FILTER_LENGTH + 1)]) {
    assert.throws(() => parsePathFilter(long, null), /^Error: include must be at most 1000/);
    // Even when the other one is malformed.
    assert.throws(() => parsePathFilter("[", long), /^Error: exclude must be at most 1000/);
  }
});

void test("empty and blank filters mean every file", () => {
  for (const blank of [null, "", "  ", " , ", "{}", "{,}"]) {
    assert.equal(parsePathFilter(blank, blank), null);
  }
});

void test("a rename is included by either name and excluded by either", () => {
  const included = parsePathFilter("src/", null)!;
  assert.equal(included.matches(["lib/new.ts", "src/old.ts"]), true);
  assert.equal(included.matches(["src/new.ts", "lib/old.ts"]), true);
  assert.equal(included.matches(["lib/new.ts", "lib/old.ts"]), false);
  assert.equal(included.matches(["src/new.ts", null]), true);
  assert.equal(included.matches([null, undefined, ""]), false);
  const excluded = parsePathFilter(null, "src/")!;
  assert.equal(excluded.matches(["lib/new.ts", "src/old.ts"]), false);
  assert.equal(excluded.matches(["src/new.ts", "lib/old.ts"]), false);
  assert.equal(excluded.matches(["lib/new.ts", null]), true);
});

void test("Exclude beats Include", () => {
  const filter = parsePathFilter("src/", "*.test.ts")!;
  assert.equal(filter.matches(["src/a.ts"]), true);
  assert.equal(filter.matches(["src/a.test.ts"]), false);
  assert.equal(filter.matches(["lib/a.ts"]), false);
});

void test("literalPathPattern escapes what a pattern would read", () => {
  assert.equal(literalPathPattern("app/[slug]/p.tsx"), String.raw`./app/\[slug\]/p.tsx`);
  assert.equal(literalPathPattern("src/app/"), "./src/app/");
  assert.equal(includes(literalPathPattern("a,b/[x]{y}.ts"), "a,b/[x]{y}.ts"), true);
  for (const other of ["a", "b/x{y}.ts", "b/xy.ts", "a,b/xy.ts", "z/a,b/[x]{y}.ts"]) {
    assert.equal(includes(literalPathPattern("a,b/[x]{y}.ts"), other), false, other);
  }
});

void test("literalPathPattern round-trips any path, alone and beside other entries", () => {
  let seed = 11;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const characters = Array.from(",{}[]*?!\\ .()|+@^-#~\"'\t\n\u00A0é😀abnrt0");
  const name = (): string => {
    for (;;) {
      const text = Array.from({ length: 1 + Math.floor(random() * 5) }, () =>
        pick(characters),
      ).join("");
      if (text !== "." && text !== "..") return text;
    }
  };
  const path = (): string =>
    Array.from({ length: 1 + Math.floor(random() * 3) }, () => name()).join("/");

  const edges = [
    " a",
    "a ",
    " ",
    "a.",
    ".a",
    "a\\",
    "\\",
    "!a",
    "!",
    "a/ ",
    " /a",
    "...",
    "*",
    "**",
  ];
  const paths = [...edges, ...Array.from({ length: 5000 }, () => path())];
  for (const [index, own] of paths.entries()) {
    const pattern = literalPathPattern(own);
    const label = JSON.stringify({ own, pattern });
    assert.equal(pathPatternProblem(pattern), null, label);
    assert.deepEqual(splitPathPatterns(pattern), [pattern], label);
    assert.deepEqual(splitPathPatterns(`x, ${pattern} , y`), ["x", pattern, "y"], label);
    const file = parsePathFilter(pattern, null)!;
    assert.equal(file.matches([own]), true, label);
    assert.equal(file.matches([`z/${own}`]), false, label);
    const other = paths[(index * 7 + 1) % paths.length]!;
    assert.equal(file.matches([other]), other === own || other.startsWith(`${own}/`), label);
    const folder = parsePathFilter(literalPathPattern(`${own}/`), null)!;
    assert.equal(folder.matches([`${own}/${other}`]), true, label);
    assert.equal(folder.matches([`${own}x/${other}`]), false, label);
  }
});
