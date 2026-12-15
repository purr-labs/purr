// `createPrBrowser` (src/browse.ts) — the dashboard's own fetcher, against a
// stub `remote` (the wiring to the REAL `github.searchPrs` + the HTTP route
// is covered by test/browseRoute.test.ts). What matters here: the request
// mapping (filter -> involvement, page size per scope, the recently-closed
// qualifier, the opt-in unresolved-threads flag), the first-page cache
// (single-flight, budget-gated, rate-limit-until-resetAt), and that "load
// more" always bypasses it.

import { test } from "node:test";
import assert from "node:assert/strict";

import type { BrowsePrRow, FinderScope, PrInvolvement, PrStackSummaryRead } from "@purr/api-types";
import { formatGitHubAuthor, githubAuthorQualifier, type PrRef } from "@purr/github-refs";

/** A browse row as the server reads it, before the wire names it by locator. */
type RowRead = BrowsePrRow<PrRef, PrStackSummaryRead>;

import { createGitHubBudget } from "../src/githubBudget.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { RateLimitedError } from "../src/github.ts";
import {
  createPrBrowser,
  parseAuthorsParam,
  parseFilterParam,
  parseSortParam,
  parseStateParam,
  type PrBrowseRequest,
  type PrBrowserDeps,
  type PrBrowseRemoteRequest,
} from "../src/browse.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope, type DisposerScope } from "../src/cache.ts";
import type { Account } from "../src/account/account.ts";

const makeBrowse = (
  overrides: Omit<PrBrowserDeps, "account" | "scope"> & {
    account?: Account;
    scope?: DisposerScope;
  },
) => {
  const account = overrides.account ?? fakeAccount();
  const scope = overrides.scope ?? createDisposerScope();
  return createPrBrowser({
    account,
    scope,
    ...overrides,
  });
};

const GLOBAL: FinderScope = { kind: "global" };
const PURR: FinderScope = { kind: "repo", owner: "faux-org", repo: "demo" };

const row = (overrides: Partial<RowRead> = {}): RowRead => ({
  owner: "octo",
  repo: "purr",
  number: 1,
  source: "search",
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-30T00:00:00Z",
  isDraft: false,
  headRefName: "x",
  reviewDecision: null,
  checks: null,
  mergeable: "UNKNOWN",
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  baseRefName: "main",
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
  ...overrides,
});

const openBudget = (now: () => number = () => 0) => createGitHubBudget({ now });

/** A fixed clock for the recently-closed cutoff test. */
const FIXED_CLOCK = (): number => Date.parse("2026-09-02T00:00:00Z");

const REQUEST_BASE = {
  filter: "involves" as PrInvolvement,
  state: "open" as const,
  sort: "updated-desc" as const,
};

/* ------------------------------------------------------------ param parsing */

void test("parseFilterParam accepts every involvement, degrading to the default", () => {
  for (const value of [
    "all",
    "author",
    "assignee",
    "review-requested",
    "mentions",
    "involves",
    "reviewed-by",
  ] as const) {
    assert.equal(parseFilterParam(value), value);
  }
  assert.equal(parseFilterParam("nonsense"), "involves");
  assert.equal(parseFilterParam(null), "involves");
});

void test("parseStateParam and parseSortParam degrade to their defaults", () => {
  assert.equal(parseStateParam("closed"), "closed");
  assert.equal(parseStateParam("open"), "open");
  assert.equal(parseStateParam("nonsense"), "open");
  assert.equal(parseStateParam(null), "open");
  assert.equal(parseSortParam("created-desc"), "created-desc");
  assert.equal(parseSortParam("updated-desc"), "updated-desc");
  assert.equal(parseSortParam("nonsense"), "updated-desc");
  assert.equal(parseSortParam(null), "updated-desc");
});

/* --------------------------------------------------------------- mapping */

void test("every scope asks for the same 50-row page (100 timed out on busy repos)", async () => {
  const asked: PrBrowseRemoteRequest[] = [];
  const browse = makeBrowse({
    budget: openBudget(),
    remote: async (request) => {
      asked.push(request);
      return { rows: [], total: 0 };
    },
  });
  await browse({ ...REQUEST_BASE, scope: GLOBAL });
  await browse({ ...REQUEST_BASE, scope: PURR });
  assert.equal(asked[0]?.first, 50);
  assert.equal(asked[1]?.first, 50);
});

void test("filter maps to involvement 1:1", async () => {
  const asked: PrBrowseRemoteRequest[] = [];
  const browse = makeBrowse({
    budget: openBudget(),
    remote: async (request) => {
      asked.push(request);
      return { rows: [], total: 0 };
    },
  });
  await browse({ ...REQUEST_BASE, scope: GLOBAL, filter: "review-requested" });
  assert.equal(asked[0]?.involvement, "review-requested");
});

void test("filter 'all' at global scope spends no remote call and returns skipped/needs-scope", async () => {
  let called = false;
  const browse = makeBrowse({
    budget: openBudget(),
    remote: async () => {
      called = true;
      return { rows: [row()], total: 1 };
    },
  });

  const outcome = await browse({
    ...REQUEST_BASE,
    scope: GLOBAL,
    filter: "all",
  });

  assert.equal(called, false);
  assert.deepEqual(outcome, {
    rows: [],
    total: 0,
    remote: { status: "skipped", code: "needs-scope" },
  });
});

void test("recentlyClosed adds an updated:>= qualifier only with state closed", async () => {
  const asked: PrBrowseRemoteRequest[] = [];
  const browse = makeBrowse({
    now: FIXED_CLOCK,
    budget: openBudget(FIXED_CLOCK),
    remote: async (request) => {
      asked.push(request);
      return { rows: [], total: 0 };
    },
  });
  await browse({ ...REQUEST_BASE, scope: GLOBAL, state: "closed", recentlyClosed: true });
  assert.deepEqual(asked[0]?.extra, ["updated:>=2026-08-19"]);

  await browse({
    ...REQUEST_BASE,
    scope: GLOBAL,
    state: "open",
    recentlyClosed: true,
    filter: "author",
  });
  assert.equal(
    asked[1]?.extra,
    undefined,
    "recentlyClosed is meaningless (and ignored) outside state: closed",
  );
});

void test("unresolvedThreads only rides the request when explicitly asked", async () => {
  const asked: PrBrowseRemoteRequest[] = [];
  const browse = makeBrowse({
    budget: openBudget(),
    remote: async (request) => {
      asked.push(request);
      return { rows: [], total: 0 };
    },
  });
  await browse({ ...REQUEST_BASE, scope: GLOBAL });
  await browse({ ...REQUEST_BASE, scope: GLOBAL, filter: "author", unresolvedThreads: true });
  assert.equal(asked[0]?.withUnresolvedThreads, undefined);
  assert.equal(asked[1]?.withUnresolvedThreads, true);
});

/* ---------------------------------------------------------------- caching */

void test("the first page is single-flight cached per (scope, filter, state, sort)", async () => {
  let calls = 0;
  const browse = makeBrowse({
    budget: openBudget(),
    remote: async () => {
      calls++;
      return { rows: [row()], total: 1 };
    },
  });
  await browse({ ...REQUEST_BASE, scope: GLOBAL });
  await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.equal(calls, 1, "a repeat of the exact same key is a cache hit — 0 spawns");

  await browse({ ...REQUEST_BASE, scope: GLOBAL, filter: "author" });
  assert.equal(calls, 2, "a different filter is a different key");
});

void test("load more (after set) always spends a call, never cached", async () => {
  let calls = 0;
  const browse = makeBrowse({
    budget: openBudget(),
    remote: async () => {
      calls++;
      return { rows: [], total: 0 };
    },
  });
  await browse({ ...REQUEST_BASE, scope: GLOBAL });
  await browse({ ...REQUEST_BASE, scope: GLOBAL, after: "CURSOR" });
  await browse({ ...REQUEST_BASE, scope: GLOBAL, after: "CURSOR" });
  assert.equal(calls, 3, "the first page cached once, each 'after' call spent its own");
});

void test("the reserve gate refuses before spawning, and says why", async () => {
  const budget = openBudget();
  budget.record("graphql", { remaining: 150, resetAt: "2026-09-02T01:00:00.000Z" });
  let calls = 0;
  const browse = makeBrowse({
    budget,
    remote: async () => {
      calls++;
      return { rows: [], total: 0 };
    },
  });
  const outcome = await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.ok(outcome.remote.nextAttemptAt);
  delete outcome.remote.nextAttemptAt;
  assert.deepEqual(outcome, {
    rows: [],
    total: 0,
    // `remaining` rides even a refused outcome — the client's refresh gate
    // (design §3.5's literal "pause under 500 points") reads it regardless
    // of which status carried it.
    remote: { status: "budget", resetAt: "2026-09-02T01:00:00.000Z", remaining: 150 },
  });
  assert.equal(calls, 0);
});

void test("a budget refusal backs off briefly and re-checks the meter, not the full GraphQL hour window (F4)", async () => {
  let clock = Date.parse("2026-09-02T00:00:00.000Z");
  const budget = createGitHubBudget({ now: () => clock });
  // 150 remaining is below the reserve floor — refused as "budget" (purr's
  // own headroom), not a real GitHub rate limit; the resetAt attached here
  // is only the CURRENT hour window's, not specific to this refusal — the
  // bug this test pins is caching against THAT, up to 60 minutes away.
  budget.record("graphql", { remaining: 150, resetAt: "2026-09-02T01:00:00.000Z" });
  let calls = 0;
  const browse = makeBrowse({
    now: () => clock,
    budget,
    remote: async () => {
      calls++;
      return { rows: [], total: 0 };
    },
  });

  const first = await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.equal(first.remote.status, "budget");
  assert.equal(calls, 0);

  clock += 10_000; // short of the backoff — still cached
  const second = await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.equal(second.remote.status, "budget");
  assert.equal(calls, 0, "still inside the short backoff — no re-check yet");

  clock += 25_000; // 35s total: past a ≤60s backoff, nowhere near the hour window
  budget.record("graphql", { remaining: 4900, resetAt: "2026-09-02T01:00:00.000Z" });
  const third = await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.equal(
    third.remote.status,
    "ok",
    "the meter recovered well before the cached hour window would have closed",
  );
  assert.equal(calls, 1);
});

void test("a rate limit is cached until resetAt — no retry inside the closed window", async () => {
  let clock = Date.parse("2026-09-02T00:00:00.000Z");
  const resetAt = "2026-09-02T00:01:00.000Z";
  let calls = 0;
  const budget = createGitHubBudget({ now: () => clock });
  const browse = makeBrowse({
    now: () => clock,
    budget,
    remote: async () => {
      calls++;
      budget.markExhausted("graphql", resetAt);
      throw new RateLimitedError("HTTP 403: API rate limit exceeded", {
        resetAt,
        secondary: false,
      });
    },
  });

  const first = await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.equal(first.remote.status, "rate-limited");
  assert.equal(calls, 1);

  clock += 30_000;
  const second = await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.equal(second.remote.status, "rate-limited");
  assert.equal(calls, 1, "still inside the closed window — zero further spawns");

  clock = Date.parse(resetAt);
  await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.equal(calls, 2, "past resetAt, exactly one retry");
});

void test("an ordinary gh failure surfaces its message and retries after a grace period", async () => {
  let clock = 0;
  let calls = 0;
  const browse = makeBrowse({
    now: () => clock,
    budget: openBudget(() => clock),
    remote: async () => {
      calls++;
      throw new Error("HTTP 422: Validation Failed");
    },
  });
  const failed = await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.deepEqual(failed.remote, {
    status: "error",
    message: "HTTP 422: Validation Failed",
    nextAttemptAt: "1970-01-01T00:00:10.000Z",
    remaining: null,
  });

  await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.equal(calls, 1, "not retried on the very next request");
  clock = 10_001;
  await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.equal(calls, 2, "retried after the grace period");
});

void test("an offline failure is reported as offline, not as a broken fetch", async () => {
  const browse = makeBrowse({
    budget: openBudget(),
    remote: () =>
      Promise.reject(
        new GitHubNetworkError(
          'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com',
        ),
      ),
  });
  const outcome = await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.equal(outcome.remote.status, "offline");
});

void test("a successful fetch returns the rows, total and cursor verbatim", async () => {
  const browse = makeBrowse({
    budget: openBudget(),
    remote: async () => ({ rows: [row({ number: 9 })], total: 42, cursor: "NEXT" }),
  });
  const outcome = await browse({ ...REQUEST_BASE, scope: GLOBAL });
  assert.equal(outcome.total, 42);
  assert.equal(outcome.cursor, "NEXT");
  assert.equal(outcome.rows[0]?.number, 9);
  assert.deepEqual(outcome.remote, { status: "ok", remaining: null });
});

void test("parseAuthorsParam and browse authors build author:<login> qualifiers, drop invalid logins, cap at 10, and participate in the cache key", async () => {
  const raw = [
    "alice",
    "bob-1",
    "dependabot[bot]",
    "-bad-start",
    "bad--double",
    "bad-end-",
    "bad/slash",
    "bad space",
    "a".repeat(40),
    "ALICE", // duplicate case-insensitively
    "u4",
    "u5",
    "u6",
    "u7",
    "u8",
    "u9",
    "u10",
    "u11", // 11th valid login — dropped by cap of 10
  ].join(",");

  const parsed = parseAuthorsParam(raw);
  assert.deepEqual(parsed, [
    "alice",
    "bob-1",
    "dependabot[bot]",
    "u4",
    "u5",
    "u6",
    "u7",
    "u8",
    "u9",
    "u10",
  ]);

  const asked: PrBrowseRemoteRequest[] = [];
  const browse = makeBrowse({
    now: FIXED_CLOCK,
    budget: openBudget(FIXED_CLOCK),
    remote: async (request) => {
      asked.push(request);
      return { rows: [row()], total: 1 };
    },
  });

  await browse({
    ...REQUEST_BASE,
    scope: PURR,
    state: "closed",
    recentlyClosed: true,
    authors: ["alice", "-invalid", "bob"],
  });
  assert.deepEqual(asked[0]?.extra, ["author:alice", "author:bob", "updated:>=2026-08-19"]);

  // Same authors (case-insensitive) hit cache; different authors miss cache:
  await browse({
    ...REQUEST_BASE,
    scope: PURR,
    state: "closed",
    recentlyClosed: true,
    authors: ["ALICE", "bob"],
  });
  assert.equal(asked.length, 1, "same normalized authors hit cache");

  await browse({
    ...REQUEST_BASE,
    scope: PURR,
    state: "closed",
    recentlyClosed: true,
    authors: ["alice"],
  });
  assert.equal(asked.length, 2, "different authors produce a distinct cache key");
});

void test("browse q text search requests first: 25, assigns searchRank, coalesces latest-wins, and is refused by an exhausted budget gate", async () => {
  const asked: PrBrowseRemoteRequest[] = [];
  const budget = openBudget();
  const browse = makeBrowse({
    now: FIXED_CLOCK,
    budget,
    remote: async (request) => {
      asked.push(request);
      return {
        rows: [row({ number: 10 }), row({ number: 20 })],
        total: 2,
      };
    },
  });

  // Short / digits-only query is skipped without calling remote:
  const skipped = await browse({ ...REQUEST_BASE, scope: PURR, q: "a" });
  assert.equal(skipped.remote.status, "skipped");
  assert.equal(asked.length, 0);

  // Real text query sends text, first: 25, and all qualifiers, and tags rows with searchRank:
  const res = await browse({
    ...REQUEST_BASE,
    scope: PURR,
    filter: "involves",
    state: "closed",
    recentlyClosed: true,
    authors: ["alice"],
    q: "session cache",
  });
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.text, "session cache");
  assert.equal(asked[0]?.first, 25);
  assert.deepEqual(asked[0]?.extra, ["author:alice", "updated:>=2026-08-19"]);
  assert.deepEqual(
    res.rows.map((r) => [r.number, r.searchRank]),
    [
      [10, 0],
      [20, 1],
    ],
  );

  // Repeat of same q + params is a cache hit:
  await browse({
    ...REQUEST_BASE,
    scope: PURR,
    filter: "involves",
    state: "closed",
    recentlyClosed: true,
    authors: ["alice"],
    q: "session cache",
  });
  assert.equal(asked.length, 1, "60s text cache hit");

  // Exhausted budget refuses a new q search without calling remote:
  budget.markExhausted("graphql", "2026-09-02T01:00:00.000Z");
  const refused = await browse({
    ...REQUEST_BASE,
    scope: PURR,
    q: "another query",
  });
  assert.equal(refused.remote.status, "rate-limited");
  assert.equal(asked.length, 1, "exhausted budget gate refused text search before calling remote");
});

void test("filter 'author' (Created) ignores authors in both extra qualifiers and the cache key", async () => {
  const asked: PrBrowseRemoteRequest[] = [];
  const browse = makeBrowse({
    budget: openBudget(),
    remote: async (request) => {
      asked.push(request);
      return { rows: [row()], total: 1 };
    },
  });

  await browse({
    ...REQUEST_BASE,
    scope: PURR,
    filter: "author",
    authors: ["alice", "bob"],
  });
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.extra, undefined, "authors must not be ORed with author:@me");

  // Calling again without authors hits the same cache entry:
  await browse({
    ...REQUEST_BASE,
    scope: PURR,
    filter: "author",
  });
  assert.equal(asked.length, 1, "authors are excluded from the cache key under filter 'author'");
});

void test("bot authors accept [bot] and app/ forms, deduplicate, and emit author:app/<slug> qualifiers", async () => {
  assert.deepEqual(
    parseAuthorsParam(
      [
        "dependabot[bot]",
        "app/dependabot", // duplicate of dependabot[bot]
        "APP/renovate",
        "github-actions[BOT]",
        "app/bad[bot]", // both prefix and suffix — invalid
        "app/", // empty slug — invalid
        "app/-bad", // invalid slug
        "other/slash", // non-app/ slash — invalid
      ].join(","),
    ),
    ["dependabot[bot]", "renovate[bot]", "github-actions[bot]"],
  );

  assert.equal(githubAuthorQualifier("alice"), "author:alice");
  assert.equal(githubAuthorQualifier("dependabot[bot]"), "author:app/dependabot");
  assert.equal(githubAuthorQualifier("app/renovate"), "author:app/renovate");
  assert.equal(githubAuthorQualifier("app/bad[bot]"), null);
  // An Enterprise Managed User's login keeps its `_shortcode` (one username
  // grammar with isValidLogin and the mention linkifier).
  assert.equal(githubAuthorQualifier("mona-cat_octo"), "author:mona-cat_octo");
  assert.equal(githubAuthorQualifier("mona_ab"), null);
  assert.equal(githubAuthorQualifier("bad input"), null);
  assert.equal(githubAuthorQualifier("app/"), null);

  assert.equal(formatGitHubAuthor("alice", false), "alice");
  assert.equal(formatGitHubAuthor("dependabot", true), "dependabot[bot]");
  assert.equal(formatGitHubAuthor("dependabot[bot]", true), "dependabot[bot]");

  const asked: PrBrowseRemoteRequest[] = [];
  const browse = makeBrowse({
    budget: openBudget(),
    remote: async (request) => {
      asked.push(request);
      return { rows: [row()], total: 1 };
    },
  });

  await browse({
    ...REQUEST_BASE,
    scope: PURR,
    authors: ["alice", "dependabot[bot]"],
  });
  assert.deepEqual(asked[0]?.extra, ["author:alice", "author:app/dependabot"]);

  // Passing the `app/` spelling hits the exact same cache key:
  await browse({
    ...REQUEST_BASE,
    scope: PURR,
    authors: ["alice", "app/dependabot"],
  });
  assert.equal(asked.length, 1, "app/dependabot and dependabot[bot] share one cache key");
});

void test("a first page and a q search for the same scope never overlap, and a 403 on the first page refuses the queued q search via the budget gate", async () => {
  let clock = Date.parse("2026-09-02T00:00:00.000Z");
  const resetAt = "2026-09-02T00:10:00.000Z";
  const budget = createGitHubBudget({ now: () => clock });
  const started: string[] = [];
  let releaseFirstPage!: () => void;
  let rateLimitFirstPage = false;

  const browse = makeBrowse({
    now: () => clock,
    budget,
    remote: async (request) => {
      const tag = request.text !== undefined ? `q:${request.text}` : `page:${request.involvement}`;
      started.push(tag);
      if (request.text === undefined) {
        await new Promise<void>((resolve) => {
          releaseFirstPage = resolve;
        });
        if (rateLimitFirstPage) {
          budget.markExhausted("graphql", resetAt);
          throw new RateLimitedError("HTTP 403: API rate limit exceeded", {
            resetAt,
            secondary: false,
          });
        }
      }
      return { rows: [row()], total: 200 };
    },
  });

  // 1. Start a first-page fetch and a q search for the same scope concurrently:
  const pPage = browse({ ...REQUEST_BASE, scope: PURR, filter: "involves" });
  const pQuery = browse({ ...REQUEST_BASE, scope: PURR, filter: "involves", q: "cache" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    started,
    ["page:involves"],
    "q search must wait in the scope queue while the first page is in flight",
  );

  releaseFirstPage();
  const [resPage, resQuery] = await Promise.all([pPage, pQuery]);
  assert.equal(resPage.remote.status, "ok");
  assert.equal(resQuery.remote.status, "ok");
  assert.deepEqual(started, ["page:involves", "q:cache"]);

  // 2. When a first-page fetch fails with 403, the queued q search is refused by
  // the closed budget gate with 0 extra remote calls:
  started.length = 0;
  rateLimitFirstPage = true;
  const pPage403 = browse({ ...REQUEST_BASE, scope: PURR, filter: "review-requested" });
  const pQueryRefused = browse({
    ...REQUEST_BASE,
    scope: PURR,
    filter: "review-requested",
    q: "unseen query",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ["page:review-requested"]);

  releaseFirstPage();
  const [resPage403, resQueryRefused] = await Promise.all([pPage403, pQueryRefused]);
  assert.equal(resPage403.remote.status, "rate-limited");
  assert.equal(resQueryRefused.remote.status, "rate-limited");
  assert.deepEqual(
    started,
    ["page:review-requested"],
    "queued q search was refused by the budget gate without calling remote",
  );
});

void test("bare q= behaves like a first-page fetch and q searches ignore after=", async () => {
  const asked: PrBrowseRemoteRequest[] = [];
  const browse = makeBrowse({
    budget: openBudget(),
    remote: async (request) => {
      asked.push(request);
      return { rows: [row()], total: 1 };
    },
  });

  // Bare q="" runs the first page (and caches it as the first page):
  const first = await browse({ ...REQUEST_BASE, scope: PURR, q: "   " });
  assert.equal(first.remote.status, "ok");
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.text, undefined);
  assert.equal(asked[0]?.first, 50);

  // Subsequent normal first-page call hits that cache entry:
  await browse({ ...REQUEST_BASE, scope: PURR });
  assert.equal(asked.length, 1);

  // A q search with after= strips after= so it never paginates or pollutes the text cache:
  await browse({ ...REQUEST_BASE, scope: PURR, q: "cache", after: "CURSOR" });
  assert.equal(asked.length, 2);
  assert.equal(asked[1]?.text, "cache");
  assert.equal(asked[1]?.after, undefined);
});

void test("under the 500-point floor, automatic refresh is held back without reserving a point, and a deliberate read still goes out", async () => {
  const clock = Date.parse("2026-09-02T00:00:00.000Z");
  const budget = createGitHubBudget({ now: () => clock });
  budget.record("graphql", { remaining: 450, resetAt: "2026-09-02T01:00:00.000Z" });
  let calls = 0;
  const browse = makeBrowse({
    now: () => clock,
    budget,
    remote: async () => {
      calls++;
      return { rows: [], total: 0 };
    },
  });

  const held = await browse({ ...REQUEST_BASE, scope: GLOBAL, background: true });
  assert.equal(held.remote.status, "budget");
  assert.equal(calls, 0);
  assert.equal(budget.snapshot("graphql").remaining, 450, "nothing was reserved");

  const deliberate = await browse({ ...REQUEST_BASE, scope: GLOBAL, after: "cursor" });
  assert.equal(deliberate.remote.status, "ok");
  assert.equal(calls, 1);
});

void test("a refusal made by the background floor is not served to a deliberate request for the same first page or text", async () => {
  const clock = Date.parse("2026-09-02T00:00:00.000Z");
  for (const q of [undefined, "needle"]) {
    const budget = createGitHubBudget({ now: () => clock });
    budget.record("graphql", { remaining: 450, resetAt: "2026-09-02T01:00:00.000Z" });
    let calls = 0;
    const browse = makeBrowse({
      now: () => clock,
      budget,
      remote: async () => {
        calls++;
        return { rows: [], total: 0 };
      },
    });
    const request: PrBrowseRequest = { ...REQUEST_BASE, scope: GLOBAL, ...(q ? { q } : {}) };
    assert.equal((await browse({ ...request, background: true })).remote.status, "budget");
    assert.equal(calls, 0);
    assert.equal((await browse(request)).remote.status, "ok");
    assert.equal(calls, 1);
    assert.equal((await browse({ ...request, background: true })).remote.status, "ok");
    assert.equal(calls, 1, "the successful answer stays shared");
  }
});

void test("after the window resets, automatic refresh under the old count goes out again", async () => {
  let clock = Date.parse("2026-09-02T00:00:00.000Z");
  const budget = createGitHubBudget({ now: () => clock });
  budget.record("graphql", { remaining: 450, resetAt: "2026-09-02T00:01:00.000Z" });
  let calls = 0;
  const browse = makeBrowse({
    now: () => clock,
    budget,
    remote: async () => {
      calls++;
      return { rows: [], total: 0 };
    },
  });
  assert.equal(
    (await browse({ ...REQUEST_BASE, scope: GLOBAL, background: true })).remote.status,
    "budget",
  );
  clock += 120_000;
  assert.equal(
    (await browse({ ...REQUEST_BASE, scope: GLOBAL, background: true })).remote.status,
    "ok",
  );
  assert.equal(calls, 1);
});
