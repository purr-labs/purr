import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import type { SearchResultPr } from "@purr/api-types";

import { searchPullRequests } from "../src/github.ts";
import {
  createPrSearcher,
  createRecentsProvider,
  mergeSearchPrs,
  remoteQueryPlans,
  searchedToResult,
} from "../src/search.ts";

const result = (overrides: Partial<SearchResultPr> = {}): SearchResultPr => ({
  owner: "octo",
  repo: "purr",
  number: 1,
  source: "search",
  ...overrides,
});

/* ------------------------------------------------------- searchedToResult */

void test("searchedToResult canonicalizes the repo and keeps search fields", () => {
  assert.deepEqual(
    searchedToResult({
      number: 42,
      title: "Add search",
      repository: { nameWithOwner: "Octo/Purr" },
      author: { login: "someone" },
      updatedAt: "2026-08-30T00:00:00Z",
      isDraft: false,
    }),
    {
      owner: "octo",
      repo: "purr",
      number: 42,
      title: "Add search",
      updatedAt: "2026-08-30T00:00:00Z",
      author: "someone",
      isDraft: false,
      source: "search",
    },
  );
});

const hit = (nameWithOwner: string) => ({
  number: 1,
  title: "t",
  repository: { nameWithOwner },
  updatedAt: "2026-08-30T00:00:00Z",
});

void test("searchedToResult rejects repo names that could not be opened", () => {
  assert.equal(searchedToResult(hit("just-a-name")), null);
  assert.equal(searchedToResult(hit("a/b/c")), null);
  assert.equal(searchedToResult(hit("../x")), null);
  assert.equal(searchedToResult(hit("-flag/repo")), null);
});

/* ---------------------------------------------------------- mergeSearchPrs */

void test("mergeSearchPrs keeps recents first and dedupes case-insensitively", () => {
  const recents = [result({ owner: "octo", repo: "purr", number: 7, source: "open" })];
  const remote = [
    result({ owner: "OCTO", repo: "PURR", number: 7 }),
    result({ owner: "other", repo: "repo", number: 2 }),
  ];
  const merged = mergeSearchPrs(recents, remote);
  assert.equal(merged.length, 2);
  assert.equal(merged[0]?.source, "open");
  assert.equal(merged[1]?.owner, "other");
});

void test("mergeSearchPrs backfills fields a kept duplicate lacks", () => {
  // A saved session knows the branch but not the title; the search hit for
  // the same PR knows the title. The merged entry carries both.
  const recents = [result({ number: 7, source: "session", branch: "fix-thing" })];
  const remote = [result({ number: 7, title: "Fix the thing", updatedAt: "2026-08-30" })];
  const [merged] = mergeSearchPrs(recents, remote);
  assert.equal(merged?.source, "session");
  assert.equal(merged?.branch, "fix-thing");
  assert.equal(merged?.title, "Fix the thing");
  assert.equal(merged?.updatedAt, "2026-08-30");
});

/* --------------------------------------------------------- createPrSearcher */

void test("searcher caches remote results per query within the TTL", async () => {
  let calls = 0;
  let clock = 0;
  const search = createPrSearcher({
    recents: () => [],
    remote: async (query) => {
      calls++;
      return { prs: [result({ title: query })] };
    },
    ttlMs: 30_000,
    now: () => clock,
  });

  await search("purr");
  await search("purr");
  await search("PURR  "); // cache key is trimmed + lowercased
  assert.equal(calls, 1);

  await search("other");
  assert.equal(calls, 2, "a different query is its own cache entry");

  clock = 30_001;
  await search("purr");
  assert.equal(calls, 3, "an expired entry re-fetches");
});

void test("searcher shares one in-flight remote call across concurrent queries", async () => {
  let calls = 0;
  let release!: (outcome: { prs: SearchResultPr[] }) => void;
  const search = createPrSearcher({
    recents: () => [],
    remote: () => {
      calls++;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  const first = search("q");
  const second = search("q");
  await Promise.resolve(); // let the searcher reach the (deferred) remote call
  release({ prs: [result()] });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.prs.length, 1);
  assert.equal(b.prs.length, 1);
});

void test("a partial remote outcome is returned with remoteError and not cached", async () => {
  let calls = 0;
  const search = createPrSearcher({
    recents: () => [result({ number: 9, source: "open" })],
    remote: () => {
      calls++;
      return Promise.resolve(
        calls === 1
          ? { prs: [result({ number: 2 })], error: "free-text call failed" }
          : { prs: [result({ number: 2 })] },
      );
    },
  });

  const partial = await search("q");
  assert.equal(partial.remoteError, "free-text call failed");
  assert.equal(partial.prs.length, 2, "the successful half still answers");

  const retried = await search("q");
  assert.equal(calls, 2, "a partial outcome is evicted, not cached for the TTL");
  assert.equal(retried.remoteError, undefined);
});

void test("the query cache is capped, evicting the oldest entries", async () => {
  const calls: string[] = [];
  const search = createPrSearcher({
    recents: () => [],
    remote: async (query) => {
      calls.push(query);
      return { prs: [] };
    },
    ttlMs: Number.MAX_SAFE_INTEGER,
    now: () => 0,
  });

  for (let i = 0; i < 60; i++) await search(`q${i}`);
  assert.equal(calls.length, 60);

  await search("q59");
  assert.equal(calls.length, 60, "a recent query is still cached");
  await search("q0");
  assert.equal(calls.length, 61, "the oldest query was evicted by the cap");
});

void test("createRecentsProvider caches within the TTL and never caches failures", async () => {
  let loads = 0;
  let clock = 0;
  let fail = false;
  const recents = createRecentsProvider(
    async () => {
      loads++;
      if (fail) throw new Error("gh down");
      return [result()];
    },
    { ttlMs: 30_000, now: () => clock },
  );

  await recents();
  await recents();
  assert.equal(loads, 1, "a fresh entry is shared");
  clock = 30_001;
  await recents();
  assert.equal(loads, 2, "an expired entry reloads");

  clock = 90_000;
  fail = true;
  await assert.rejects(recents());
  fail = false;
  assert.deepEqual(await recents(), [result()], "the failure was not cached");
  assert.equal(loads, 4);
});

void test("a remote failure degrades to recents with remoteError, uncached", async () => {
  let calls = 0;
  const recents = [result({ number: 9, source: "open" })];
  const search = createPrSearcher({
    recents: () => recents,
    remote: () => {
      calls++;
      return calls === 1
        ? Promise.reject(new Error("gh exploded"))
        : Promise.resolve({ prs: [result({ number: 2 })] });
    },
  });

  const failed = await search("q");
  assert.deepEqual(failed.prs, recents, "recents still answer");
  assert.equal(failed.remoteError, "gh exploded");

  const retried = await search("q");
  assert.equal(calls, 2, "the failure was evicted, not cached for the TTL");
  assert.equal(retried.remoteError, undefined);
  assert.equal(retried.prs.length, 2);
});

/* ------------------------------------------------------- remoteQueryPlans */

void test("remoteQueryPlans translates the scoped slash grammar into gh terms", () => {
  // A repo-fragment scope: the remainder is the honest search text (a
  // fragment can't be qualifier-matched), and owner/name is ALSO tried as a
  // speculative repo: qualifier — its 422 for a nonexistent repo is dropped.
  assert.deepEqual(remoteQueryPlans("purr/whitespa tog"), [
    { terms: ["whitespa", "tog"] },
    { terms: ["repo:purr/whitespa", "tog"], speculative: true },
  ]);
  // A full owner/name scope: same two interpretations; the repo: qualifier
  // is what actually lands the faux-org/demo results.
  assert.deepEqual(remoteQueryPlans("faux-org/demo theme"), [
    { terms: ["purr", "theme"] },
    { terms: ["repo:faux-org/demo", "theme"], speculative: true },
  ]);
  // A lone owner/repo scopes to that repo's PRs.
  assert.deepEqual(remoteQueryPlans("faux-org/demo"), [
    { terms: ["purr"] },
    { terms: ["repo:faux-org/demo"], speculative: true },
  ]);
  // A plain query passes through as AND tokens, exactly as before.
  assert.deepEqual(remoteQueryPlans("  error   handling fix "), [
    { terms: ["error", "handling", "fix"] },
  ]);
  // A slash in a LATER token is literal — plain on both sides of the boundary.
  assert.deepEqual(remoteQueryPlans("fix feat/foo"), [{ terms: ["fix", "feat/foo"] }]);
  // Not a two-segment repo (trailing slash / triple segment): content plan only.
  assert.deepEqual(remoteQueryPlans("purr/"), []);
  assert.deepEqual(remoteQueryPlans("a/b/c x"), [{ terms: ["b/c", "x"] }]);
  assert.deepEqual(remoteQueryPlans("   "), []);
});

/* ------------------------------------------- searchPullRequests via gh fake */

/** A fake `gh` first on PATH, same pattern as test/github.test.ts. */
const installFakeGh = (t: TestContext, script: string): void => {
  const bin = mkdtempSync(join(tmpdir(), "purr-fake-gh-"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${previous ?? ""}`;
  t.after(() => {
    process.env.PATH = previous;
  });
};

const INVOLVES_HIT = `[{"number":1,"title":"mine","repository":{"nameWithOwner":"octo/purr"},"updatedAt":"2026-08-30T00:00:00Z"}]`;
const TEXT_HIT = `[{"number":2,"title":"searched","repository":{"nameWithOwner":"other/repo"},"updatedAt":"2026-08-29T00:00:00Z"}]`;

void test("searchPullRequests unions the involves-@me and free-text gh searches", async (t) => {
  installFakeGh(
    t,
    `case "$*" in *"--involves @me"*) echo '${INVOLVES_HIT}';; *) echo '${TEXT_HIT}';; esac`,
  );
  const { hits, error } = await searchPullRequests("purr");
  assert.equal(error, undefined);
  assert.deepEqual(
    hits.map((found) => found.number).toSorted((a, b) => a - b),
    [1, 2],
  );
});

void test("searchPullRequests passes the query as separate AND tokens after --", async (t) => {
  // gh ANDs separate query terms; one argv element would be a quoted phrase.
  const argsLog = join(mkdtempSync(join(tmpdir(), "purr-gh-args-")), "args.log");
  installFakeGh(
    t,
    `case "$*" in *"--involves @me"*) ;; *) printf '%s\\n' "$@" > '${argsLog}';; esac\necho '[]'`,
  );
  await searchPullRequests("  error   handling fix ");
  const args = readFileSync(argsLog, "utf8").trimEnd().split("\n");
  const dashDash = args.indexOf("--");
  assert.notEqual(dashDash, -1, "tokens sit behind a -- argv terminator");
  assert.deepEqual(args.slice(dashDash + 1), ["error", "handling", "fix"]);
});

void test("scoped queries reach gh as translated argv, composed exactly as the server does", async (t) => {
  // `searchPullRequests(remoteQueryPlans(q))` is the server's own wiring
  // (src/server.ts). Every non-involves call logs its argv line; a raw
  // `purr/whitespa` argv here would be a literal term GitHub never matches.
  const argsLog = join(mkdtempSync(join(tmpdir(), "purr-gh-args-")), "args.log");
  installFakeGh(
    t,
    `case "$*" in *"--involves @me"*) ;; *) echo "$*" >> '${argsLog}';; esac\necho '[]'`,
  );
  const argvLines = async (query: string): Promise<string[]> => {
    writeFileSync(argsLog, "");
    await searchPullRequests(remoteQueryPlans(query));
    return readFileSync(argsLog, "utf8").trimEnd().split("\n").toSorted();
  };

  const PREFIX = "search prs --state open --limit 20 --json";

  const fragment = await argvLines("purr/whitespa tog");
  assert.equal(fragment.length, 2);
  assert.ok(
    fragment.some((line) => line.endsWith("-- whitespa tog")),
    fragment.join(" | "),
  );
  assert.ok(
    fragment.some((line) => line.endsWith("-- repo:purr/whitespa tog")),
    fragment.join(" | "),
  );
  assert.ok(fragment.every((line) => line.startsWith(PREFIX)));

  const scoped = await argvLines("faux-org/demo theme");
  assert.equal(scoped.length, 2);
  assert.ok(scoped.some((line) => line.endsWith("-- repo:faux-org/demo theme")));
  assert.ok(scoped.some((line) => line.endsWith("-- purr theme")));

  const plain = await argvLines("error handling fix");
  assert.equal(plain.length, 1);
  assert.ok(plain[0]?.startsWith(PREFIX));
  assert.ok(plain[0]?.endsWith("-- error handling fix"));
});

void test("a speculative repo-qualifier failure never surfaces as a search error", async (t) => {
  // repo:nonexistent 422s server-side; that answer is "no such repo", not a
  // broken search — the content interpretation's hits still come back clean.
  installFakeGh(
    t,
    `case "$*" in *"--involves @me"*) echo '[]';; *"repo:"*) echo 'gh: repo not found' >&2; exit 1;; *) echo '${TEXT_HIT}';; esac`,
  );
  const { hits, error } = await searchPullRequests(remoteQueryPlans("purr/whitespa tog"));
  assert.equal(error, undefined, "the speculative failure was swallowed");
  assert.deepEqual(
    hits.map((found) => found.number),
    [2],
  );
});

void test("searchPullRequests skips the free-text call for an empty query", async (t) => {
  installFakeGh(t, `case "$*" in *"--involves @me"*) echo '${INVOLVES_HIT}';; *) exit 1;; esac`);
  const { hits, error } = await searchPullRequests("   ");
  assert.equal(error, undefined);
  assert.deepEqual(
    hits.map((found) => found.number),
    [1],
  );
});

void test("searchPullRequests surfaces any failing call while returning the other half", async (t) => {
  // involves-@me fails: the free-text half answers, and the failure is reported.
  installFakeGh(
    t,
    `case "$*" in *"--involves @me"*) echo 'gh: rate limited' >&2; exit 1;; *) echo '${TEXT_HIT}';; esac`,
  );
  const involvesFailed = await searchPullRequests("purr");
  assert.deepEqual(
    involvesFailed.hits.map((found) => found.number),
    [2],
  );
  assert.equal(involvesFailed.error, "gh: rate limited");

  // free-text fails (e.g. gh rewrote the query into something the API 422s):
  // the involves-@me half must not masquerade as a successful search.
  installFakeGh(
    t,
    `case "$*" in *"--involves @me"*) echo '${INVOLVES_HIT}';; *) echo 'gh: invalid query' >&2; exit 1;; esac`,
  );
  const textFailed = await searchPullRequests("repo:cli/cli is:merged");
  assert.deepEqual(
    textFailed.hits.map((found) => found.number),
    [1],
  );
  assert.equal(textFailed.error, "gh: invalid query");

  installFakeGh(t, "exit 1");
  const bothFailed = await searchPullRequests("purr");
  assert.deepEqual(bothFailed.hits, []);
  assert.notEqual(bothFailed.error, undefined, "both halves failing is still reported, not thrown");
});
