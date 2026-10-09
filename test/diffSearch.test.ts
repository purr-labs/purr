import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { execFileSync } from "node:child_process";

import {
  DEFAULT_CONTEXT,
  MAX_CONTEXT,
  MAX_QUERY_LENGTH,
  MAX_RESULTS,
  SearchQueryError,
  parseCtx,
  parseMode,
  parseQuery,
  runSearch,
  searchDiff,
  toEreCompatible,
} from "../src/diffSearch.ts";
import type { DiffFile } from "@purr/api-types";

/* ------------------------------------------------------------- q/mode/ctx */

void test("parseQuery is case-insensitive substring by default", () => {
  const query = parseQuery("Foo");
  assert.equal(query.isRegex, false);
  assert.deepEqual(query.match("a FOO b"), { start: 2, end: 5 });
  assert.equal(query.match("no match here"), null);
});

void test("parseQuery treats a /wrapped/ query as a validated regex", () => {
  const query = parseQuery("/f.o/");
  assert.equal(query.isRegex, true);
  assert.equal(query.pattern, "f.o");
  assert.deepEqual(query.match("a foo b"), { start: 2, end: 5 });
});

void test("parseQuery rejects an unconstructible regex", () => {
  assert.throws(() => parseQuery("/(unclosed/"), SearchQueryError);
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

/* --------------------------------------------------- toEreCompatible */

void test("toEreCompatible rewrites \\d, \\w, \\s and their negations", () => {
  assert.equal(toEreCompatible("\\d+"), "[0-9]+");
  assert.equal(toEreCompatible("\\D+"), "[^0-9]+");
  assert.equal(toEreCompatible("\\w+"), "[A-Za-z0-9_]+");
  assert.equal(toEreCompatible("\\W+"), "[^A-Za-z0-9_]+");
  assert.equal(toEreCompatible("\\s+"), "[[:space:]]+");
  assert.equal(toEreCompatible("\\S+"), "[^[:space:]]+");
});

void test("toEreCompatible leaves other escapes untouched", () => {
  assert.equal(toEreCompatible("a\\.b"), "a\\.b");
  assert.equal(toEreCompatible("a\\(b\\)"), "a\\(b\\)");
  assert.equal(toEreCompatible("foo|bar"), "foo|bar");
});

void test("toEreCompatible treats a literal double backslash correctly", () => {
  // `\\d` (a literal backslash, then "d") consumes the first pair as `\\`
  // (untranslated — backslash isn't in the table), leaving a bare "d".
  assert.equal(toEreCompatible("\\\\d"), "\\\\d");
});

void test("toEreCompatible mixes translated and untranslated escapes in one pattern", () => {
  assert.equal(toEreCompatible("v\\d+\\.\\d+"), "v[0-9]+\\.[0-9]+");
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

void test("mode=diff only matches changed (add/del) lines, never context", () => {
  const results = searchDiff(buildHunkFile(), parseQuery("needle"), "diff", 3);
  assert.deepEqual(
    results.map((r) => [r.kind, r.line, r.side]),
    [
      ["del", 11, "LEFT"],
      ["add", 11, "RIGHT"],
    ],
  );
});

void test("mode=context includes context lines within ctx positions of a change", () => {
  // ctx=1: "beta near" (index 3, distance 1 from the add/del at index 1/2) is
  // in range; "needle far" (index 4, distance 2) is not.
  const results = searchDiff(buildHunkFile(), parseQuery("near"), "context", 1);
  assert.deepEqual(
    results.map((r) => r.text),
    ["alpha near", "beta near"],
  );
});

void test("mode=context boundary: ctx=2 reaches the far line, ctx=1 does not", () => {
  const query = parseQuery("needle far");
  assert.deepEqual(searchDiff(buildHunkFile(), query, "context", 1), []);
  const wide = searchDiff(buildHunkFile(), query, "context", 2);
  assert.equal(wide.length, 1);
  assert.equal(wide[0]?.kind, "context");
  assert.equal(wide[0]?.line, 13);
});

void test("searchDiff reports matchStart/matchEnd for the first occurrence", () => {
  const [result] = searchDiff(buildHunkFile(), parseQuery("near"), "diff", 3);
  // The del/add lines don't contain "near" — re-run against context to check spans.
  const [contextResult] = searchDiff(buildHunkFile(), parseQuery("near"), "context", 3);
  assert.equal(result, undefined);
  assert.deepEqual(
    { text: contextResult?.text, start: contextResult?.matchStart, end: contextResult?.matchEnd },
    { text: "alpha near", start: 6, end: 10 },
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

void test("runSearch mode=diff finds only the changed line, scoped to base..head", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { results, truncated } = await runSearch(
    { base, head, dir: root },
    { q: "before", mode: "diff", ctx: null },
  );
  assert.equal(truncated, false);
  assert.deepEqual(
    results.map((r) => [r.path, r.kind, r.side]),
    [["touched.ts", "del", "LEFT"]],
  );
});

void test("runSearch mode=context also reaches an adjacent unchanged line", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { results } = await runSearch(
    { base, head, dir: root },
    { q: "keepme", mode: "context", ctx: "3" },
  );
  assert.deepEqual(
    results.map((r) => [r.path, r.kind]),
    [["touched.ts", "context"]],
  );
});

void test("runSearch mode=repo finds a match git grep sees, even in an untouched file", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { results } = await runSearch(
    { base, head, dir: root },
    { q: "REPO_ONLY_TOKEN", mode: "repo", ctx: null },
  );
  assert.deepEqual(
    results.map((r) => [r.path, r.line, r.kind, r.side]),
    [["untouched.ts", 1, "repo", undefined]],
  );
});

void test("runSearch mode=repo supports a /regex/ query", async (t) => {
  const { root, base, head } = buildFixture(t);
  const { results } = await runSearch(
    { base, head, dir: root },
    { q: "/REPO_.*_TOKEN/", mode: "repo", ctx: null },
  );
  assert.equal(results.length, 1);
  assert.equal(results[0]?.path, "untouched.ts");
});

/**
 * The exact divergence this fixture exists to catch: `\d+` is valid JS regex
 * (and finds "42" in `diff`/`context` mode, which run through JS `RegExp`
 * directly), but untranslated POSIX ERE treats `\d` as a literal "d" — and
 * "REPO_ONLY_TOKEN" has no "d" in it — so before the ERE translation this
 * silently returned ZERO results rather than erroring or matching "42".
 */
void test("runSearch mode=repo translates \\d so /\\d+/ matches, instead of silently finding nothing", async (t) => {
  const { root, base, head } = buildFixture(t);
  // `touched.ts` also has incidental digits ("const after = 1;", "= 2;"),
  // which is fine — the point is that `untouched.ts`'s "42" is reachable too,
  // which it wouldn't be if `\d` were passed straight through to `git grep`.
  const { results } = await runSearch(
    { base, head, dir: root },
    { q: "/\\d+/", mode: "repo", ctx: null },
  );
  const match = results.find((r) => r.path === "untouched.ts");
  assert.ok(match, "REPO_ONLY_TOKEN = 42 should match /\\d+/ once translated to POSIX ERE");
  assert.equal(match.text, "const REPO_ONLY_TOKEN = 42;");
  assert.deepEqual(
    { start: match.matchStart, end: match.matchEnd },
    { start: 24, end: 26 },
    "matchStart/End still highlight using JS regex semantics, not the ERE translation",
  );
});

void test("runSearch mode=repo on an invalid POSIX ERE throws a SearchQueryError, not a crash", async (t) => {
  const { root, base, head } = buildFixture(t);
  await assert.rejects(
    () => runSearch({ base, head, dir: root }, { q: "/(unclosed/", mode: "repo", ctx: null }),
    SearchQueryError,
  );
});

void test("runSearch rejects bad params before touching git", async (t) => {
  const { root, base, head } = buildFixture(t);
  const scope = { base, head, dir: root };
  await assert.rejects(
    () => runSearch(scope, { q: null, mode: "diff", ctx: null }),
    SearchQueryError,
  );
  await assert.rejects(
    () => runSearch(scope, { q: "x", mode: "bogus", ctx: null }),
    SearchQueryError,
  );
  await assert.rejects(
    () => runSearch(scope, { q: "x", mode: "diff", ctx: "-1" }),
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

  const { results, truncated } = await runSearch(
    { base, head, dir: root },
    { q: "capword", mode: "diff", ctx: null },
  );
  assert.equal(results.length, MAX_RESULTS);
  assert.equal(truncated, true);
});

void test("runSearch mode=diff throws when git diff fails", async (t: TestContext) => {
  const { root, base, head } = buildFixture(t);
  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  await assert.rejects(
    () => runSearch({ base, head, dir: root }, { q: "before", mode: "diff", ctx: null }),
    /git diff failed/i,
  );
});
