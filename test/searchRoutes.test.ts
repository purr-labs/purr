// The search parameters both routes take: `GET …/search` of a PR and of a repository's commit.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import type { SearchResponse } from "@purr/api-types";
import { MAX_PATH_FILTER_LENGTH } from "@purr/search-query";
import { json } from "./helpers/mergeRouteFixture.ts";
import { scenario } from "./helpers/reviewScenario.ts";

type Search = (params: Record<string, string>) => Promise<Response>;

const routes = async (t: TestContext): Promise<[name: string, search: Search][]> => {
  const s = await scenario(t, [
    { "README.md": "readme\n" },
    { "src/a.ts": "foo\nFoo\nfoobar\nf.o\n", "lib/b.ts": "foo\n" },
  ]);
  const repo = `${new URL(s.pr).origin}/api/hosts/github.com/repos/octo/smoke`;
  const rev = s.oids.at(-1)!;
  return [
    ["PR", (params) => fetch(`${s.pr}/search?${new URLSearchParams(params)}`)],
    ["commit", (params) => fetch(`${repo}/search?${new URLSearchParams({ rev, ...params })}`)],
  ];
};

void test("both search routes apply the query's options and the file filters", async (t) => {
  const everything = ["lib/b.ts:1", "src/a.ts:1", "src/a.ts:2", "src/a.ts:3"];
  const cases: [params: Record<string, string>, lines: string[]][] = [
    [{ q: "foo" }, everything],
    [{ q: "foo", case: "0", word: "0", regex: "0" }, everything],
    [{ q: "foo", case: "1" }, ["lib/b.ts:1", "src/a.ts:1", "src/a.ts:3"]],
    [{ q: "foo", word: "1" }, ["lib/b.ts:1", "src/a.ts:1", "src/a.ts:2"]],
    [{ q: "foo", case: "1", word: "1" }, ["lib/b.ts:1", "src/a.ts:1"]],
    [{ q: "f.o" }, ["src/a.ts:4"]],
    [{ q: "f.o", regex: "1" }, [...everything, "src/a.ts:4"]],
    [{ q: "foo", include: "lib" }, ["lib/b.ts:1"]],
    [{ q: "foo", exclude: "lib" }, everything.slice(1)],
    [{ q: "foo", include: "*.ts", exclude: "./src/" }, ["lib/b.ts:1"]],
  ];
  for (const [name, search] of await routes(t)) {
    for (const mode of ["diff", "context", "repo"]) {
      for (const [params, lines] of cases) {
        const label = `${name} ${mode} ${JSON.stringify(params)}`;
        const res = await search({ mode, ...params });
        assert.equal(res.status, 200, `${label}: ${await res.clone().text()}`);
        const { results } = await json<SearchResponse>(res);
        assert.deepEqual(results.map((r) => `${r.path}:${r.line}`).toSorted(), lines, label);
      }
    }
  }
});

void test("both search routes refuse file filters they can't read, saying why", async (t) => {
  const long = "a".repeat(MAX_PATH_FILTER_LENGTH);
  const cases: [filter: string, reason: RegExp][] = [
    ["{a,b", /^invalid pattern \{a,b: /],
    ["[", /^invalid pattern \[: /],
    ["../x", /^invalid pattern \.\.\/x: /],
    ["{a,b}".repeat(10), /^too many file patterns/],
    [`${long}a`, /at most 1000 characters$/],
    // Refused for its length, before anything reads it.
    ["{".repeat(MAX_PATH_FILTER_LENGTH + 1), /at most 1000 characters$/],
  ];
  for (const [name, search] of await routes(t)) {
    for (const field of ["include", "exclude"]) {
      for (const [filter, reason] of cases) {
        const res = await search({ mode: "diff", q: "foo", [field]: filter });
        const label = `${name} ${field} ${filter.slice(0, 20)}`;
        assert.equal(res.status, 400, label);
        assert.match((await json<{ error: string }>(res)).error, reason, label);
      }
      assert.equal((await search({ mode: "diff", q: "foo", [field]: long })).status, 200);
    }
  }
});
