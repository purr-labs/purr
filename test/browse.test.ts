// `createPrBrowser` (src/browse.ts) — the dashboard's own fetcher, against a
// stub `remote` (the wiring to the REAL `github.searchPrs` + the HTTP route
// is covered by test/browseRoute.test.ts). What matters here: the request
// mapping (filter -> involvement, page size per scope, the recently-closed
// qualifier, the opt-in unresolved-threads flag), the first-page cache
// (single-flight, budget-gated, rate-limit-until-resetAt), and that "load
// more" always bypasses it.

import { test } from "node:test";
import assert from "node:assert/strict";

import type { BrowsePrRow, FinderScope, PrInvolvement } from "@purr/api-types";

import { createGitHubBudget } from "../src/githubBudget.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { RateLimitedError } from "../src/github.ts";
import {
  createPrBrowser,
  parseFilterParam,
  parseSortParam,
  parseStateParam,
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

const row = (overrides: Partial<BrowsePrRow> = {}): BrowsePrRow => ({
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

void test("a repo scope asks for a bigger page than global/owner", async () => {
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
  assert.equal(asked[1]?.first, 100);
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
