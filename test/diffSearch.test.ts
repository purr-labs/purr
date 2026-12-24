import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { execFileSync } from "node:child_process";

import {
  DEFAULT_CONTEXT,
  MAX_CONTEXT,
  MAX_RESULTS,
  SearchQueryError,
  parseCtx,
  parseMode,
  parseQuery,
  parseSearchPath,
  pathMatches,
  runSearch,
  scopePathsOf,
  openMatching,
  searchDiff,
  searchRepo,
  type SearchSources,
} from "../src/diffSearch.ts";
import { grepAtRev, parseDiff, rawDiffOrNull } from "../src/git.ts";
import { withEnv } from "./helpers/env.ts";
import { recordGitLaunches } from "./helpers/gitSpawnLog.ts";
import type { DiffFile } from "@purr/api-types";
import {
  literalPathPattern,
  matchSpans,
  MAX_QUERY_LENGTH,
  plainQuery,
  type SearchQuerySpec,
} from "@purr/search-query";

/** The first match of `query` in `text`, as the shared query language reads it. */
const firstMatch = (query: string | SearchQuerySpec, text: string) =>
  matchSpans(parseQuery(query).query, text, 1)[0] ?? null;

/** `searchDiff`'s results for `query`, matched the way a search matches them. */
const diffResults = async (
  files: DiffFile[],
  query: string | SearchQuerySpec,
  mode: "diff" | "context",
  ctx: number,
) => {
  const matching = openMatching(parseQuery(query));
  try {
    return (await searchDiff(files, matching, mode, ctx)).results;
  } finally {
    matching.close();
  }
};

/** `searchRepo` for `query`, matched the way a search matches it. */
const repoSearch = async (query: string | SearchQuerySpec, scope: { rev: string; dir: string }) => {
  const parsed = parseQuery(query);
  const matching = openMatching(parsed);
  try {
    return await searchRepo(parsed, matching, scope);
  } finally {
    matching.close();
  }
};

/* ------------------------------------------------------------- q/mode/ctx */

void test("parseQuery is case-insensitive substring by default", () => {
  assert.equal(parseQuery("Foo").query.kind, "substring");
  assert.deepEqual(firstMatch("Foo", "a FOO b"), { start: 2, end: 5 });
  assert.equal(firstMatch("Foo", "no match here"), null);
});

void test("parseQuery treats a /wrapped/ query as a validated regex", () => {
  const query = parseQuery("/f.o/");
  assert.equal(query.query.kind, "regex");
  assert.equal(query.query.kind === "regex" && query.query.pattern, "f.o");
  assert.deepEqual(firstMatch("/f.o/", "a foo b"), { start: 2, end: 5 });
});

void test("parseQuery case sensitivity: /Foo/ is case-sensitive, /Foo/i and plain Foo are case-insensitive", () => {
  assert.deepEqual(firstMatch("/Foo/", "Foo"), { start: 0, end: 3 });
  assert.equal(firstMatch("/Foo/", "foo"), null);

  assert.deepEqual(firstMatch("/Foo/i", "Foo"), { start: 0, end: 3 });
  assert.deepEqual(firstMatch("/Foo/i", "foo"), { start: 0, end: 3 });

  assert.deepEqual(firstMatch("Foo", "Foo"), { start: 0, end: 3 });
  assert.deepEqual(firstMatch("Foo", "foo"), { start: 0, end: 3 });
});

void test("parseQuery rejects an unconstructible regex", () => {
  assert.throws(() => parseQuery("/(unclosed/"), SearchQueryError);
  assert.throws(() => parseQuery(String.raw`/foo\nbar/`), /one line at a time/);
});

void test("parseQuery rejects an empty or oversized q", () => {
  assert.throws(() => parseQuery(null), SearchQueryError);
  assert.throws(() => parseQuery(""), SearchQueryError);
  assert.throws(() => parseQuery("x".repeat(MAX_QUERY_LENGTH + 1)), SearchQueryError);
});

void test("parseMode accepts only the three known modes", () => {
  assert.equal(parseMode("diff"), "diff");
  assert.equal(parseMode("context"), "context");
  assert.equal(parseMode("repo"), "repo");
  assert.throws(() => parseMode("everything"), SearchQueryError);
  assert.throws(() => parseMode(null), SearchQueryError);
});

void test("parseCtx defaults and validates its bounds", () => {
  assert.equal(parseCtx(null), DEFAULT_CONTEXT);
  assert.equal(parseCtx("0"), 0);
  assert.equal(parseCtx(String(MAX_CONTEXT)), MAX_CONTEXT);
  assert.throws(() => parseCtx("-1"), SearchQueryError);
  assert.throws(() => parseCtx(String(MAX_CONTEXT + 1)), SearchQueryError);
  assert.throws(() => parseCtx("3.5"), SearchQueryError);
  assert.throws(() => parseCtx("abc"), SearchQueryError);
});

void test("parseSearchPath reads one trailing slash as a folder", () => {
  assert.deepEqual(parseSearchPath("src/app/"), { path: "src/app", folder: true });
  assert.deepEqual(parseSearchPath("src/app/x.ts"), { path: "src/app/x.ts", folder: false });
  assert.deepEqual(parseSearchPath("/src/app/"), { path: "src/app", folder: true });
  assert.equal(parseSearchPath(null), null);
  assert.equal(parseSearchPath(""), null);
});

void test("parseSearchPath rejects empty, dot and dot-dot segments", () => {
  for (const bad of ["/", "src//app/", "src/app//", "./src", "src/./app", "src/../x", "a\0b"]) {
    assert.throws(() => parseSearchPath(bad), SearchQueryError, bad);
  }
});

void test("pathMatches: a folder matches at a segment boundary only", () => {
  const folder = { path: "src/app", folder: true };
  assert.equal(pathMatches("src/app/x.ts", folder), true);
  assert.equal(pathMatches("src/app/deep/y.ts", folder), true);
  assert.equal(pathMatches("src/apple.ts", folder), false);
  assert.equal(pathMatches("src/app", folder), true);
  assert.equal(pathMatches(null, folder), false);
  const file = { path: "src/app/x.ts", folder: false };
  assert.equal(pathMatches("src/app/x.ts", file), true);
  assert.equal(pathMatches("src/app/x.tsx", file), false);
});

/* ---------------------------------------------------------- searchDiff */

/**
 * One hunk: context, del, add, context, context, context — so distance-1
 * boundary tests land exactly on a context row two positions from the change.
 * Line numbers: old 10..15, new 10..14 (the del has no new-side counterpart).
 */
const buildHunkFile = (): DiffFile[] => [
  {
    oldPath: "a.ts",
    oldBlob: null,
    newBlob: null,
    path: "a.ts",
    displayPath: "a.ts",
    status: "modified",
    binary: false,
    additions: 1,
    deletions: 1,
    hunks: [
      {
        header: "",
        oldStart: 10,
        newStart: 10,
        lines: [
          { type: "context", oldNumber: 10, newNumber: 10, text: "alpha near" },
          { type: "del", oldNumber: 11, newNumber: null, text: "needle old" },
          { type: "add", oldNumber: null, newNumber: 11, text: "needle new" },
          { type: "context", oldNumber: 12, newNumber: 12, text: "beta near" },
          { type: "context", oldNumber: 13, newNumber: 13, text: "needle far" },
          { type: "context", oldNumber: 14, newNumber: 14, text: "gamma far far" },
        ],
      },
    ],
  },
];

void test("mode=diff only matches changed (add/del) lines, never context", async () => {
  const results = await diffResults(buildHunkFile(), "needle", "diff", 3);
  assert.deepEqual(
    results.map((r) => [r.kind, r.line, r.side]),
    [
      ["del", 11, "LEFT"],
      ["add", 11, "RIGHT"],
    ],
  );
});

void test("mode=context includes context lines within ctx positions of a change", async () => {
  // ctx=1: "beta near" (index 3, distance 1 from the add/del at index 1/2) is
  // in range; "needle far" (index 4, distance 2) is not.
  const results = await diffResults(buildHunkFile(), "near", "context", 1);
  assert.deepEqual(
    results.map((r) => r.text),
    ["alpha near", "beta near"],
  );
});

void test("mode=context boundary: ctx=2 reaches the far line, ctx=1 does not", async () => {
  assert.deepEqual(await diffResults(buildHunkFile(), "needle far", "context", 1), []);
  const wide = await diffResults(buildHunkFile(), "needle far", "context", 2);
  assert.equal(wide.length, 1);
  assert.equal(wide[0]?.kind, "context");
  assert.equal(wide[0]?.line, 13);
});

void test("searchDiff reports matchStart/matchEnd for the first occurrence", async () => {
  const [result] = await diffResults(buildHunkFile(), "near", "diff", 3);
  // The del/add lines don't contain "near" — re-run against context to check spans.
  const [contextResult] = await diffResults(buildHunkFile(), "near", "context", 3);
  assert.equal(result, undefined);
  assert.deepEqual(
    { text: contextResult?.text, start: contextResult?.matchStart, end: contextResult?.matchEnd },
    { text: "alpha near", start: 6, end: 10 },
  );
});

void test("searchDiff records oldPath on del results of renamed files while keeping path as displayPath", async () => {
  const renamedFile: DiffFile[] = [
    {
      oldPath: "src/old.ts",
      path: "src/new.ts",
      displayPath: "src/new.ts",
      oldBlob: "old-blob",
      newBlob: "new-blob",
      status: "renamed",
      binary: false,
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", oldNumber: 2, newNumber: null, text: "const target = 1;" },
            { type: "add", oldNumber: null, newNumber: 5, text: "const target = 2;" },
            { type: "context", oldNumber: 3, newNumber: 6, text: "return target;" },
          ],
        },
      ],
    },
  ];
  const results = await diffResults(renamedFile, "target", "context", 3);
  assert.deepEqual(
    results.map((r) => ({
      kind: r.kind,
      path: r.path,
      oldPath: r.oldPath,
      blob: r.blob,
      line: r.line,
    })),
    [
      { kind: "del", path: "src/new.ts", oldPath: "src/old.ts", blob: "old-blob", line: 2 },
      { kind: "add", path: "src/new.ts", oldPath: undefined, blob: "new-blob", line: 5 },
      { kind: "context", path: "src/new.ts", oldPath: undefined, blob: "new-blob", line: 6 },
    ],
  );
});

/* --------------------------------------------------------- real-repo runSearch */

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

/**
 * `touched.ts` is rewritten between base and head (so it has real diff
 * hunks); `untouched.ts` never changes (so it's only reachable via repo-mode
 * grep, not diff/context mode) — together they distinguish the three modes.
 */
const buildFixture = (t: TestContext) => {
  const root = tmpDir(t, "purr-diffsearch-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "touched.ts"), "const before = 1;\nconst keepme = 2;\n");
  writeFileSync(join(root, "untouched.ts"), "const REPO_ONLY_TOKEN = 42;\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "touched.ts"), "const after = 1;\nconst keepme = 2;\n");
  commit("head");
  const head = shell(root, "git rev-parse HEAD").trim();

  return { root, base, head };
};

/** Sources read straight from git: what the server wires from its caches. */
const gitSources = (base: string, head: string, dir: string): SearchSources => {
  const diff = async (context: number): Promise<DiffFile[]> => {
    const raw = await rawDiffOrNull({ base, head, dir, context });
    if (raw === null) throw new Error("git diff failed");
    return parseDiff(raw);
  };
  return {
    left: base,
    right: head,
    dir,
    changedFiles: () => diff(1),
    contextFiles: (ctx) => diff(ctx),
    scopePaths: async () => scopePathsOf(await diff(0)),
  };
};

/** The paths `grepAtRev` streams for one fixed string. */
const grepPaths = async (
  rev: string,
  text: string,
  options: Parameters<typeof grepAtRev>[3],
): Promise<string[]> => {
  const paths: string[] = [];
  await grepAtRev(rev, ["-e", text], (path) => paths.push(path), options);
  return paths;
};

const commitAll = (root: string): string => {
  shell(root, "git add -A && git -c user.email=t@t -c user.name=t commit -qm one");
  return shell(root, "git rev-parse HEAD").trim();
};

void test("grepAtRev limits to literal pathspecs placed after --", async (t) => {
  const root = tmpDir(t, "purr-grep-paths-");
  shell(root, "git init -q -b main");
  shell(root, "mkdir -p src/app && mkdir -p src/apple");
  writeFileSync(join(root, "src/app/x.ts"), "needle\n");
  writeFileSync(join(root, "src/apple/y.ts"), "needle\n");
  writeFileSync(join(root, "src/a*.ts"), "needle\n");
  const rev = commitAll(root);
  assert.deepEqual(await grepPaths(rev, "needle", { dir: root, paths: ["src/app"] }), [
    "src/app/x.ts",
  ]);
  // ':(literal)' keeps glob characters literal.
  assert.deepEqual(await grepPaths(rev, "needle", { dir: root, paths: ["src/a*.ts"] }), [
    "src/a*.ts",
  ]);
});

void test("grepAtRev honors ignoreCase option", async (t) => {
  const root = tmpDir(t, "purr-grep-case-");
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "file.txt"), "only lowercase foo\n");
  const rev = commitAll(root);
  assert.deepEqual(await grepPaths(rev, "Foo", { dir: root, ignoreCase: false }), []);
  assert.deepEqual(await grepPaths(rev, "Foo", { dir: root, ignoreCase: true }), ["file.txt"]);
});

void test("searchRepo keeps only the lines the JS regex matches", async (t) => {
  const root = tmpDir(t, "purr-grep-boundary-");
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "file.txt"), "foo bar\nfoobar\nxfoo\n");
  const rev = commitAll(root);
  const { results, total } = await repoSearch("/\\bfoo\\b/", { rev, dir: root });
  assert.deepEqual(
    results.map((r) => [r.line, r.matchStart, r.matchEnd]),
    [[1, 0, 3]],
  );
  assert.equal(total, 1);
});

void test("searchRepo keeps the first MAX_RESULTS matches and counts them all", async (t) => {
  const root = tmpDir(t, "purr-grep-cap-");
  shell(root, "git init -q -b main");
  const lines = Array.from({ length: MAX_RESULTS + 70 }, (_, i) => `hit ${i}`);
  writeFileSync(join(root, "many.txt"), `${lines.join("\n")}\n`);
  const rev = commitAll(root);
  // `.` has no required string, so git grep streams every line of the tree.
  const { results, total } = await repoSearch("/h.t/", { rev, dir: root });
  assert.equal(results.length, MAX_RESULTS);
  assert.equal(total, MAX_RESULTS + 70);
  assert.deepEqual(results[0], {
    path: "many.txt",
    line: 1,
    text: "hit 0",
    matchStart: 0,
    matchEnd: 3,
    kind: "repo",
  });
});

/**
 * Lines that trip regex dialects and case folding: word boundaries, tabs,
 * non-ASCII letters, the Kelvin sign (which JS's substring fold reads as
 * "k"), an emoji (two UTF-16 units), CRLF endings.
 */
const TRICKY_LINES = [
  "getName setName getname",
  "foo = bar",
  "foo=bar",
  "foobar baz",
  "a\tb\tc",
  "x-y_z 123-4567",
  "Ünïcödé café CAFÉ",
  "\u212Aelvin only the sign",
  "kelvin KELVIN",
  "emoji 😀😀 here",
  "crlf line\r",
  "(paren) [bracket] {brace}",
  "abcabc ababab",
  "",
  "   ",
  "end.",
];

/** Queries built from JS-only syntax, or that fold case in odd ways. */
const TRICKY_QUERIES = [
  "/(?:get|set)Name\\b/",
  "/foo\\s*=/",
  "/foo(?=bar)/",
  "/(?<!x)y/",
  "/[\\w-]+_z/",
  "/[^\\s]+/",
  "/[^a ]+/",
  "/a\\tb/",
  "/\\x41/i",
  "/(a|)b/",
  "/(ab)\\1/",
  "/(?<n>abc)\\k<n>/",
  "/\\d{3}-\\d{4}/",
  "/caf[éÉ]/i",
  "/CAFÉ/i",
  "/kelvin/i",
  "/😀+/",
  "/line\\r$/",
  "/\\{brace\\}/",
  "/a{,2}/",
  "/^$/",
  "/^\\s+$/",
  "kelvin",
  "CAFÉ",
  "😀",
  "foo = ",
];

/** Every line of `root`'s files a query matches, by a plain JS scan: the answer searchRepo must give. */
const jsScan = (files: Record<string, string>, query: string | SearchQuerySpec): string[] => {
  return Object.entries(files).flatMap(([path, content]) =>
    content
      .split("\n")
      .slice(0, -1)
      .flatMap((text, i) => (firstMatch(query, text) ? [`${path}:${i + 1}`] : [])),
  );
};

/** A small random regex over the corpus's alphabet, built from the constructs JS supports. */
const randomRegex = (random: () => number): string => {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const atom = (depth: number): string => {
    const roll = random();
    if (depth < 2 && roll < 0.15)
      return `(${pick(["", "?:", "?=", "?!", "?<="])}${seq(depth + 1)}|${seq(depth + 1)})`;
    if (roll < 0.3) return pick(["\\w", "\\d", "\\s", "\\S", ".", "\\b", "^", "$", "\\t", "\\x61"]);
    if (roll < 0.4) return pick(["[ab]", "[^a ]", "[a-c]", "[\\w-]", "[é]"]);
    return pick(Array.from("abcfoKkeéÉ_- =😀"));
  };
  const seq = (depth: number): string =>
    Array.from({ length: 1 + Math.floor(random() * 4) }, () => {
      const a = atom(depth);
      return random() < 0.25 ? a + pick(["?", "*", "+", "{2}", "{1,2}", "*?"]) : a;
    }).join("");
  return `/${seq(0)}/${random() < 0.5 ? "i" : ""}`;
};

void test("searchRepo finds exactly what a JS scan finds, for every query", async (t) => {
  const root = tmpDir(t, "purr-grep-equivalence-");
  shell(root, "git init -q -b main");
  let seed = 7;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const alphabet = Array.from("abcfoKkeéÉ_- =😀\t");
  const randomLines = Array.from({ length: 80 }, () =>
    Array.from(
      { length: Math.floor(random() * 12) },
      () => alphabet[Math.floor(random() * alphabet.length)],
    ).join(""),
  );
  const files = {
    "tricky.txt": `${TRICKY_LINES.join("\n")}\n`,
    "random.txt": `${randomLines.join("\n")}\n`,
  };
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  const rev = commitAll(root);

  const queries = [...TRICKY_QUERIES];
  while (queries.length < TRICKY_QUERIES.length + 120) {
    const candidate = randomRegex(random);
    try {
      parseQuery(candidate);
      queries.push(candidate);
    } catch {
      // not a JS regex; draw again
    }
  }
  // git's -i folds by locale: a UTF-8 locale folds more than C does (the
  // Kelvin sign onto "k"), and a desktop app may start with no locale at all.
  for (const locale of ["C", "C.UTF-8"]) {
    withEnv(t, { LC_ALL: locale });
    for (const raw of queries) {
      const { results } = await repoSearch(raw, { rev, dir: root });
      assert.deepEqual(
        results.map((r) => `${r.path}:${r.line}`).toSorted(),
        jsScan(files, raw).toSorted(),
        `query ${raw} (LC_ALL=${locale})`,
      );
    }
  }
});

void test("searchRepo finds exactly what a JS scan finds, with every combination of options", async (t) => {
  const root = tmpDir(t, "purr-grep-options-");
  shell(root, "git init -q -b main");
  const files = { "tricky.txt": `${TRICKY_LINES.join("\n")}\n` };
  writeFileSync(join(root, "tricky.txt"), files["tricky.txt"]);
  const rev = commitAll(root);
  const texts = [
    "kelvin",
    "Kelvin",
    "foo",
    "CAFÉ",
    "café",
    "getname|foo",
    "/foo/",
    "/CAFÉ/i",
    "ab",
  ];
  for (const text of [...texts, "😀", "[ab]+c", String.raw`(ab)\1`, "(paren)"]) {
    for (let bits = 0; bits < 8; bits++) {
      const spec: SearchQuerySpec = {
        text,
        matchCase: (bits & 1) !== 0,
        wholeWord: (bits & 2) !== 0,
        regex: (bits & 4) !== 0,
      };
      const { results } = await repoSearch(spec, { rev, dir: root });
      assert.deepEqual(
        results.map((r) => `${r.path}:${r.line}`),
        jsScan(files, spec),
        JSON.stringify(spec),
      );
    }
  }
});

void test("a query's options reach the matching of a diff, in the worker and out of it", async () => {
  const [file] = parseDiff(
    "diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,3 @@\n+foobar\n+Foo\n+foo\n",
  );
  const lines = async (options: Partial<SearchQuerySpec>) =>
    (await diffResults([file!], { ...plainQuery("foo"), ...options }, "diff", 0)).map(
      (r) => r.line,
    );
  for (const regex of [false, true]) {
    assert.deepEqual(await lines({ regex }), [1, 2, 3]);
    assert.deepEqual(await lines({ regex, matchCase: true }), [1, 3]);
    assert.deepEqual(await lines({ regex, wholeWord: true }), [2, 3]);
    assert.deepEqual(await lines({ regex, matchCase: true, wholeWord: true }), [3]);
  }
});

void test("runSearch answers the revisions it searched", async (t) => {
  const { root, base, head } = buildFixture(t);
  const response = await runSearch(gitSources(base, head, root), {
    q: "before",
    mode: "diff",
    ctx: null,
    path: null,
  });
  assert.deepEqual(response.revs, { left: base, right: head });
});

void test("runSearch mode=repo flags whether each hit's file is in the scope's diff", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { results } = await runSearch(gitSources(base, head, root), {
    q: "const",
    mode: "repo",
    ctx: null,
    path: null,
  });
  const touched = results.find((r) => r.path === "touched.ts");
  const untouched = results.find((r) => r.path === "untouched.ts");
  assert.equal(touched?.inDiff, true);
  assert.equal(untouched?.inDiff, false);
  const expectedTouchedBlob = shell(root, `git rev-parse ${head}:touched.ts`).trim();
  const expectedUntouchedBlob = shell(root, `git rev-parse ${head}:untouched.ts`).trim();
  assert.equal(touched?.blob, expectedTouchedBlob);
  assert.equal(untouched?.blob, expectedUntouchedBlob);
});

void test("runSearch mode=repo still returns grep matches without blobs when blob enrichment fails", async (t) => {
  const { root, base, head } = buildFixture(t);
  const sources: SearchSources = {
    ...gitSources(base, head, root),
    blobsAtRight: async () => {
      throw new Error("git cat-file --batch-check failed");
    },
  };
  const { results } = await runSearch(sources, {
    q: "const",
    mode: "repo",
    ctx: null,
    path: null,
  });
  assert.equal(results.length, 3);
  const touched = results.find((r) => r.path === "touched.ts");
  const untouched = results.find((r) => r.path === "untouched.ts");
  assert.equal(touched?.inDiff, true);
  assert.equal(touched?.blob, undefined);
  assert.equal(untouched?.inDiff, false);
  assert.equal(untouched?.blob, undefined);
});

void test("runSearch mode=repo marks matches on lines the scope's diff adds", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { results } = await runSearch(gitSources(base, head, root), {
    q: "const",
    mode: "repo",
    ctx: null,
    path: null,
  });
  const at = (path: string, line: number) =>
    results.find((r) => r.path === path && r.line === line);
  assert.equal(at("touched.ts", 1)?.added, true, "the line the diff adds");
  assert.equal(at("touched.ts", 2)?.added, undefined, "an unchanged line of a changed file");
  assert.equal(at("untouched.ts", 1)?.added, undefined, "a file outside the diff");
  assert.ok(results.every((r) => r.kind === "repo"));
});

void test("runSearch mode=repo still returns matches, unmarked, when the diff can't be read", async (t) => {
  const { root, base, head } = buildFixture(t);
  const sources: SearchSources = {
    ...gitSources(base, head, root),
    changedFiles: async () => {
      throw new Error("git diff failed");
    },
  };
  const { results } = await runSearch(sources, { q: "const", mode: "repo", ctx: null, path: null });
  assert.equal(results.length, 3);
  assert.ok(results.every((r) => r.added === undefined));
});

void test("runSearch filters every mode by path, renames by either name", async (t) => {
  const root = tmpDir(t, "purr-diffsearch-path-");
  const commit = (m: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${m}'`);
  shell(root, "git init -q -b main && mkdir -p src/app src");
  // Enough unchanged lines that git still detects the rename (≥ 50% similar).
  const keep = Array.from({ length: 10 }, (_, i) => `const keep${i} = 1;`).join("\n");
  writeFileSync(join(root, "src/app/old.ts"), `${keep}\nconst word = 1;\n`);
  writeFileSync(join(root, "src/apple.ts"), "const word = 0;\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();
  shell(root, "mkdir -p lib && git mv src/app/old.ts lib/new.ts");
  writeFileSync(join(root, "lib/new.ts"), `${keep}\nconst word = 2;\n`);
  writeFileSync(join(root, "src/apple.ts"), "const word = 3;\n");
  commit("head");
  const head = shell(root, "git rev-parse HEAD").trim();
  const sources = gitSources(base, head, root);
  const diff = await runSearch(sources, { q: "word", mode: "diff", ctx: null, path: "src/app/" });
  assert.deepEqual([...new Set(diff.results.map((r) => r.path))], ["lib/new.ts"]);
  const apple = await runSearch(sources, {
    q: "word",
    mode: "diff",
    ctx: null,
    path: "src/apple.ts",
  });
  assert.deepEqual([...new Set(apple.results.map((r) => r.path))], ["src/apple.ts"]);
  const repo = await runSearch(sources, { q: "word", mode: "repo", ctx: null, path: "src/" });
  assert.deepEqual(
    repo.results.map((r) => r.path),
    ["lib/new.ts", "src/apple.ts"],
  );
  const file = await runSearch(sources, {
    q: "word",
    mode: "repo",
    ctx: null,
    path: "src/apple.ts",
  });
  assert.deepEqual(
    file.results.map((r) => r.path),
    ["src/apple.ts"],
  );
});

void test("runSearch mode=repo includes and excludes a renamed file by either name", async (t) => {
  const root = tmpDir(t, "purr-diffsearch-rename-");
  shell(root, "git init -q -b main && mkdir -p src/app lib");
  const keep = Array.from({ length: 10 }, (_, i) => `const keep${i} = 1;`).join("\n");
  writeFileSync(join(root, "src/app/old.ts"), `${keep}\nconst word = 1;\n`);
  writeFileSync(join(root, "lib/other.ts"), "const word = 0;\n");
  const before = commitAll(root);
  shell(root, "git mv src/app/old.ts lib/new.ts");
  const after = commitAll(root);

  const paths = async (
    [base, head]: [string, string],
    filter: { include?: string; exclude?: string },
  ): Promise<string[]> => {
    const { results, total } = await runSearch(gitSources(base, head, root), {
      q: "word",
      mode: "repo",
      ctx: null,
      path: null,
      ...filter,
    });
    assert.equal(total, results.length);
    return results.map((r) => r.path);
  };
  const out: [string, string] = [before, after];
  assert.deepEqual(await paths(out, { include: "src/app/" }), ["lib/new.ts"]);
  assert.deepEqual(await paths(out, { exclude: "src/app/" }), ["lib/other.ts"]);
  const back: [string, string] = [after, before];
  assert.deepEqual(await paths(back, { include: "lib/new.ts" }), ["src/app/old.ts"]);
  assert.deepEqual(await paths(back, { exclude: "lib/new.ts" }), ["lib/other.ts"]);
  assert.deepEqual(await paths(back, { include: "src/app/" }), ["src/app/old.ts"]);
});

/** Runs a whole-tree search; also answers the paths it had git read (null: every file). */
const narrowedSearch = async (
  launches: ReturnType<typeof recordGitLaunches>,
  sources: SearchSources,
  filter: { include?: string; exclude?: string; path?: string },
) => {
  const from = launches.length;
  const { results, total } = await runSearch(sources, {
    q: "word",
    mode: "repo",
    ctx: null,
    path: null,
    ...filter,
  });
  const greps = launches.slice(from).filter(({ args }) => args.includes("grep"));
  assert.equal(greps.length, 1);
  const { args } = greps[0]!;
  const end = args.indexOf("--");
  return {
    found: results.map((r) => `${r.path}:${r.line}`),
    total,
    paths: end === -1 ? null : args.slice(end + 1).toSorted(),
  };
};

void test("runSearch mode=repo has git read only the files a literal Include names", async (t) => {
  const root = tmpDir(t, "purr-diffsearch-narrow-");
  shell(root, "git init -q -b main && mkdir -p src/app lib 'a[b]' ab");
  const keep = (name: string) =>
    Array.from({ length: 10 }, (_, i) => `const ${name}${i} = 1;`).join("\n");
  writeFileSync(join(root, "src/app/out.ts"), `${keep("out")}\nword\n`);
  writeFileSync(join(root, "lib/in.ts"), `${keep("in")}\nword\n`);
  writeFileSync(join(root, "src/app/stay.ts"), "word\n");
  writeFileSync(join(root, "a[b]/*.ts"), "word\n");
  writeFileSync(join(root, "ab/x.ts"), "word\n");
  const base = commitAll(root);
  shell(root, "git mv src/app/out.ts lib/out.ts && git mv lib/in.ts src/app/in.ts");
  const head = commitAll(root);
  const sources = gitSources(base, head, root);
  const launches = recordGitLaunches(t);
  const search = (filter: Parameters<typeof narrowedSearch>[2]) =>
    narrowedSearch(launches, sources, filter);
  const literal = (...paths: string[]) => paths.map((path) => `:(literal)${path}`);

  const file = { found: ["src/app/stay.ts:1"], total: 1, paths: literal("src/app/stay.ts") };
  assert.deepEqual(await search({ include: "./src/app/stay.ts" }), file);
  assert.deepEqual(await search({ path: "src/app/stay.ts" }), file);
  // A folder: also what was renamed out of it, by its name now.
  const folder = {
    found: ["lib/out.ts:11", "src/app/in.ts:11", "src/app/stay.ts:1"],
    total: 3,
    paths: literal("lib/out.ts", "src/app"),
  };
  assert.deepEqual(await search({ include: "./src/app/" }), folder);
  assert.deepEqual(await search({ path: "src/app/" }), folder);
  assert.deepEqual(await search({ include: "src/app" }), folder);
  assert.deepEqual(await search({ include: "./src/app/", exclude: "*n.ts" }), {
    found: ["lib/out.ts:11", "src/app/stay.ts:1"],
    total: 2,
    paths: literal("lib/out.ts", "src/app"),
  });
  // Names git would otherwise read as patterns.
  for (const path of ["a[b]/", "a[b]/*.ts"]) {
    assert.deepEqual(await search({ include: literalPathPattern(path) }), {
      found: ["a[b]/*.ts:1"],
      total: 1,
      paths: literal(path.replace(/\/$/, "")),
    });
  }
  assert.deepEqual(
    (await search({ include: "./{ab,lib}/" })).paths,
    literal("ab", "lib", "src/app/in.ts"),
  );
  // Anything that isn't one anchored path reads the whole tree.
  for (const include of ["", "./", "ab", "ab/", "./ab, *.md", "./ab/*", "./ab, ./a[b]"]) {
    assert.equal((await search({ include })).paths, null, include);
  }
  assert.equal((await search({ exclude: "./ab" })).paths, null);
  // Too much for a command line, or a name git may not read as we wrote it.
  const many = Array.from({ length: 400 }, (_, i) => `./some/long/folder/name/${i}`).join(",");
  for (const include of [
    `${many},./ab/x.ts`,
    "./ab/x.ts,./\0",
    "./ab/x.ts,./\uFFFD",
    "./ab/x.ts,./e\u0301",
  ]) {
    const { found, paths } = await search({ include });
    assert.deepEqual({ found, paths }, { found: ["ab/x.ts:1"], paths: null });
  }
});

void test("narrowing what git reads never changes what a search finds", async (t) => {
  let seed = 23;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const names = ["a", "b", "a b ", "[a]", "*", "{a,b}", "!a", "\\a", ":a", "é"];
  const randomPath = (): string =>
    Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(names)).join("/");
  const launches = recordGitLaunches(t);
  let narrowed = 0;
  let renamed = 0;
  for (let tree = 0; tree < 6; tree++) {
    const root = tmpDir(t, "purr-diffsearch-narrow-random-");
    shell(root, "git init -q -b main");
    const write = (path: string, text: string): boolean => {
      try {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text, { flag: "wx" });
        return true;
      } catch {
        return false; // a file stands where this path needs a folder, or the reverse
      }
    };
    const files = Array.from({ length: 25 }, () => randomPath()).filter((path, i) =>
      write(path, `${Array.from({ length: 8 }, (_, n) => `line ${i} ${n}`).join("\n")}\nword\n`),
    );
    const base = commitAll(root);
    for (const file of files.filter(() => random() < 0.4)) {
      const text = readFileSync(join(root, file), "utf8");
      const to = randomPath();
      if (write(to, text)) {
        rmSync(join(root, file));
        renamed += 1;
      }
    }
    const head = commitAll(root);
    const sources = gitSources(base, head, root);
    for (let i = 0; i < 25; i++) {
      const entries = Array.from({ length: 1 + Math.floor(random() * 3) }, () =>
        literalPathPattern(pick([pick(files), randomPath(), `${randomPath()}/`])),
      );
      const include = entries.join(", ");
      const exclude = random() < 0.3 ? literalPathPattern(randomPath()) : "";
      const narrow = await narrowedSearch(launches, sources, { include, exclude });
      // A pattern that matches no file here, but isn't a literal path.
      const whole = await narrowedSearch(launches, sources, {
        include: `${include}, none*`,
        exclude,
      });
      const label = JSON.stringify({ include, exclude, files });
      assert.notEqual(narrow.paths, null, label);
      assert.equal(whole.paths, null, label);
      assert.deepEqual(narrow.found, whole.found, label);
      assert.equal(narrow.total, whole.total, label);
      if (narrow.total > 0) narrowed += 1;
    }
  }
  assert.ok(narrowed > 40 && renamed > 10, `${narrowed} searches found lines, ${renamed} renames`);
});

void test("runSearch filters files before it counts and caps, in every mode", async (t) => {
  const root = tmpDir(t, "purr-diffsearch-filter-cap-");
  shell(root, "git init -q -b main && mkdir -p gen src");
  writeFileSync(join(root, "gen/a.ts"), "");
  writeFileSync(join(root, "src/b.ts"), "");
  const base = commitAll(root);
  const many = Array.from({ length: MAX_RESULTS + 100 }, (_, i) => `const word${i} = 1;`);
  writeFileSync(join(root, "gen/a.ts"), `${many.join("\n")}\n`);
  writeFileSync(join(root, "src/b.ts"), "const word = 1;\n");
  const head = commitAll(root);
  for (const mode of ["diff", "context", "repo"]) {
    for (const filter of [{ include: "src" }, { exclude: "gen" }]) {
      const { results, total } = await runSearch(gitSources(base, head, root), {
        q: "word",
        mode,
        ctx: null,
        path: null,
        ...filter,
      });
      const label = `${mode} ${JSON.stringify(filter)}`;
      assert.deepEqual(
        results.map((r) => r.path),
        ["src/b.ts"],
        label,
      );
      assert.equal(total, 1, label);
    }
  }
});

void test("runSearch rejects a malformed pattern before touching git", async () => {
  const untouched = async (): Promise<never> => assert.fail("read a diff");
  const sources: SearchSources = {
    left: "none",
    right: "none",
    changedFiles: untouched,
    contextFiles: untouched,
    scopePaths: untouched,
  };
  for (const mode of ["diff", "context", "repo"]) {
    for (const filter of [{ include: "{a,b" }, { exclude: "[" }]) {
      await assert.rejects(
        () => runSearch(sources, { q: "x", mode, ctx: null, path: null, ...filter }),
        SearchQueryError,
      );
    }
  }
});

void test("runSearch's path takes a name full of pattern characters literally", async (t) => {
  const root = tmpDir(t, "purr-diffsearch-literal-");
  shell(root, "git init -q -b main && mkdir -p 'app/[slug]' app/s");
  writeFileSync(join(root, "app/[slug]/a,{b}.ts"), "const word = 1;\n");
  writeFileSync(join(root, "app/s/a,{b}.ts"), "const word = 1;\n");
  const rev = commitAll(root);
  for (const path of ["app/[slug]/", "app/[slug]/a,{b}.ts"]) {
    const { results } = await runSearch(gitSources(rev, rev, root), {
      q: "word",
      mode: "repo",
      ctx: null,
      path,
    });
    assert.deepEqual(
      results.map((r) => r.path),
      ["app/[slug]/a,{b}.ts"],
    );
  }
});

void test("runSearch rejects a bad path before touching git", async (t) => {
  const { root, base, head } = buildFixture(t);
  await assert.rejects(
    () =>
      runSearch(gitSources(base, head, root), { q: "x", mode: "diff", ctx: null, path: "a//b" }),
    SearchQueryError,
  );
});

void test("runSearch mode=diff finds only the changed line, scoped to base..head", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { results, total } = await runSearch(gitSources(base, head, root), {
    q: "before",
    mode: "diff",
    ctx: null,
    path: null,
  });
  assert.equal(total, results.length);
  assert.deepEqual(
    results.map((r) => [r.path, r.kind, r.side]),
    [["touched.ts", "del", "LEFT"]],
  );
});

void test("runSearch mode=context also reaches an adjacent unchanged line", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { results } = await runSearch(gitSources(base, head, root), {
    q: "keepme",
    mode: "context",
    ctx: "3",
    path: null,
  });
  assert.deepEqual(
    results.map((r) => [r.path, r.kind]),
    [["touched.ts", "context"]],
  );
});

void test("runSearch mode=repo finds a match git grep sees, even in an untouched file", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { results } = await runSearch(gitSources(base, head, root), {
    q: "REPO_ONLY_TOKEN",
    mode: "repo",
    ctx: null,
    path: null,
  });
  assert.deepEqual(
    results.map((r) => [r.path, r.line, r.kind, r.side]),
    [["untouched.ts", 1, "repo", undefined]],
  );
});

void test("runSearch mode=repo supports a /regex/ query", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { results } = await runSearch(gitSources(base, head, root), {
    q: "/REPO_.*_TOKEN/",
    mode: "repo",
    ctx: null,
    path: null,
  });
  assert.equal(results.length, 1);
  assert.equal(results[0]?.path, "untouched.ts");
});

/**
 * `\d+` has no string every match must contain, so git grep returns every
 * line and JS picks the matches — including "42" in a file outside the diff.
 */
void test("runSearch mode=repo finds /\\d+/ in files outside the diff, highlighted by JS", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { results } = await runSearch(gitSources(base, head, root), {
    q: "/\\d+/",
    mode: "repo",
    ctx: null,
    path: null,
  });
  const match = results.find((r) => r.path === "untouched.ts");
  assert.ok(match, "REPO_ONLY_TOKEN = 42 should match /\\d+/");
  assert.equal(match.text, "const REPO_ONLY_TOKEN = 42;");
  assert.deepEqual(
    { start: match.matchStart, end: match.matchEnd },
    { start: 24, end: 26 },
    "matchStart/End are the JS match",
  );
});

void test("runSearch mode=repo rejects an invalid JS regex with a SearchQueryError, before git runs", async (t) => {
  const { root, base, head } = buildFixture(t);
  await assert.rejects(
    () =>
      runSearch(gitSources(base, head, root), {
        q: "/(unclosed/",
        mode: "repo",
        ctx: null,
        path: null,
      }),
    SearchQueryError,
  );
});

void test("runSearch rejects bad params before touching git", async (t) => {
  const { root, base, head } = buildFixture(t);
  const sources = gitSources(base, head, root);
  await assert.rejects(
    () => runSearch(sources, { q: null, mode: "diff", ctx: null, path: null }),
    SearchQueryError,
  );
  await assert.rejects(
    () => runSearch(sources, { q: "x", mode: "bogus", ctx: null, path: null }),
    SearchQueryError,
  );
  await assert.rejects(
    () => runSearch(sources, { q: "x", mode: "diff", ctx: "-1", path: null }),
    SearchQueryError,
  );
});

void test("runSearch caps results at MAX_RESULTS and flags truncation", async (t) => {
  const root = tmpDir(t, "purr-diffsearch-cap-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "empty.ts"), "");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  const lines = Array.from({ length: MAX_RESULTS + 50 }, (_, i) => `const capword_${i} = 1;`);
  writeFileSync(join(root, "empty.ts"), `${lines.join("\n")}\n`);
  commit("head");
  const head = shell(root, "git rev-parse HEAD").trim();

  const { results, total } = await runSearch(gitSources(base, head, root), {
    q: "capword",
    mode: "diff",
    ctx: null,
    path: null,
  });
  assert.equal(results.length, MAX_RESULTS);
  assert.equal(total, MAX_RESULTS + 50);
});

void test("runSearch mode=diff throws when git diff fails", async (t: TestContext) => {
  const { root, base, head } = buildFixture(t);
  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  await assert.rejects(
    () =>
      runSearch(gitSources(base, head, root), {
        q: "before",
        mode: "diff",
        ctx: null,
        path: null,
      }),
    /git diff failed/i,
  );
});

void test("runSearch mode=repo regex honors case sensitivity: /Foo/ vs /Foo/i", async (t) => {
  const root = tmpDir(t, "purr-diffsearch-case-");
  const commit = (m: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${m}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "file.txt"), "only lowercase foo here\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();
  const sources = gitSources(base, base, root);

  const sensitive = await runSearch(sources, {
    q: "/Foo/",
    mode: "repo",
    ctx: null,
    path: null,
  });
  assert.equal(sensitive.results.length, 0);

  const insensitive = await runSearch(sources, {
    q: "/Foo/i",
    mode: "repo",
    ctx: null,
    path: null,
  });
  assert.equal(insensitive.results.length, 1);
  assert.equal(insensitive.results[0]?.text, "only lowercase foo here");
});
