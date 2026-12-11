import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isRemoteSearchable,
  mergeSearchPrs,
  type FinderScope,
  type SearchResultPr,
} from "@purr/api-types";

import { createGitHubBudget } from "../src/githubBudget.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import {
  createPrSearcher,
  createRecentsProvider,
  formatScopeParam,
  parseScopeParam,
  type PrSearcherDeps,
  type RemoteSearchRequest,
} from "../src/search.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount, type FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope, type DisposerScope } from "../src/cache.ts";
import { AccountChangedError, SignedOutError, type Account } from "../src/account/account.ts";
import { RateLimitedError } from "../src/github.ts";
import { AccountNotWritableError } from "../src/githubTransport.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";
import type { PrRef } from "@purr/github-refs";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

/** A search result as the server reads it, before the wire names it by locator. */
type ResultRead = SearchResultPr<PrRef>;

const result = (overrides: Partial<ResultRead> = {}): ResultRead => ({
  owner: "octo",
  repo: "purr",
  number: 1,
  source: "search",
  ...overrides,
});

const GLOBAL: FinderScope = { kind: "global" };
const PURR: FinderScope = { kind: "repo", owner: "faux-org", repo: "demo" };

/** A budget with no reported numbers: everything is spendable. */
const openBudget = (now: () => number = () => 0) => createGitHubBudget({ now });

const createTestBudget = (gh: FakeGitHub, now: () => number) =>
  createGitHubBudget({
    now,
    lookupResetAt: async (bucket: string) => {
      try {
        const lease = await gh.account.lease();
        const res = await gh.http(lease, {
          method: "GET",
          endpoint: "rest",
          path: "/rate_limit",
          write: false,
        });
        if (res.status < 200 || res.status >= 300) return null;
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const parsed = JSON.parse(res.body) as { resources?: Record<string, { reset?: number }> };
        const reset = parsed?.resources?.[bucket]?.reset;
        return typeof reset === "number" ? new Date(reset * 1000).toISOString() : null;
      } catch {
        return null;
      }
    },
  });

/* ---------------------------------------------------------- mergeSearchPrs */

void test("mergeSearchPrs keeps earlier tiers first and dedupes case-insensitively", () => {
  const recents = [result({ owner: "octo", repo: "purr", number: 7, source: "open" })];
  const remote = [
    result({ owner: "OCTO", repo: "PURR", number: 7 }),
    result({ owner: "other", repo: "repo", number: 2 }),
  ];
  const merged = mergeSearchPrs(legacyKey, recents, remote);
  assert.equal(merged.length, 2);
  assert.equal(merged[0]?.source, "open");
  assert.equal(merged[1]?.owner, "other");
});

void test("mergeSearchPrs backfills fields a kept duplicate lacks, including the smaller searchRank", () => {
  // A saved session knows the branch but not the title; the search hit for
  // the same PR knows the title and searchRank. The merged entry carries all.
  const recents = [result({ number: 7, source: "session", branch: "fix-thing" })];
  const remote = [
    result({ number: 7, title: "Fix the thing", updatedAt: "2026-08-30", searchRank: 3 }),
    result({ number: 7, searchRank: 1 }),
  ];
  const [merged] = mergeSearchPrs(legacyKey, recents, remote);
  assert.equal(merged?.source, "session");
  assert.equal(merged?.branch, "fix-thing");
  assert.equal(merged?.title, "Fix the thing");
  assert.equal(merged?.updatedAt, "2026-08-30");
  assert.equal(merged?.searchRank, 1);
});

void test("isRemoteSearchable rejects empty, 1-char, and digits-only queries and accepts real text", () => {
  for (const q of ["", " ", "t", " a ", "42", "#42", "1358", " #99 "]) {
    assert.equal(isRemoteSearchable(q), false, JSON.stringify(q));
  }
  for (const q of ["th", "theme", "42a", "#42 fix", "purr/theme"]) {
    assert.equal(isRemoteSearchable(q), true, JSON.stringify(q));
  }
});

/* ------------------------------------------------------------ scope params */

void test("scope params round-trip, and an unusable one degrades to global", () => {
  assert.equal(formatScopeParam(PURR), "repo:faux-org/demo");
  assert.equal(formatScopeParam({ kind: "owner", owner: "faux-org" }), "user:faux-org");
  assert.equal(formatScopeParam(GLOBAL), "all");

  assert.deepEqual(parseScopeParam("repo:faux-org/demo"), PURR);
  assert.deepEqual(
    parseScopeParam("repo:Faux-org/Demo"),
    PURR,
    "GitHub names are case-insensitive",
  );
  assert.deepEqual(parseScopeParam("user:faux-org"), { kind: "owner", owner: "faux-org" });
  // gh spells the owner filter `--owner`; accept both spellings of the param.
  assert.deepEqual(parseScopeParam("owner:faux-org"), { kind: "owner", owner: "faux-org" });
  assert.deepEqual(parseScopeParam("all"), GLOBAL);
  assert.deepEqual(parseScopeParam(null), GLOBAL);

  // A scope purr would refuse anywhere else must not become a gh argument: a
  // bad chip degrades the search rather than failing the request.
  assert.deepEqual(parseScopeParam("repo:../x/y"), GLOBAL);
  assert.deepEqual(parseScopeParam("repo:-flag/repo"), GLOBAL);
  assert.deepEqual(parseScopeParam("repo:only-one-half"), GLOBAL);
  assert.deepEqual(parseScopeParam("user:.."), GLOBAL);
  assert.deepEqual(parseScopeParam("nonsense"), GLOBAL);
});

/* --------------------------------------------------------- createPrSearcher */

const makeSearch = (
  overrides: Omit<PrSearcherDeps, "account" | "scope"> & {
    account?: Account;
    scope?: DisposerScope;
    t?: import("node:test").TestContext;
  },
): ReturnType<typeof createPrSearcher> => {
  const account = overrides.account ?? fakeAccount();
  const scope = overrides.scope ?? createDisposerScope();
  if (overrides.t && !overrides.scope) {
    overrides.t.after(() => scope.dispose());
  }
  return createPrSearcher({
    account,
    scope,
    ...overrides,
  });
};

/** A searcher over a stub remote that records every request it is asked for. */
const stubSearcher = ({
  t,
  now = () => 0,
  rows = () => [result()],
  total = () => 1,
  budget = openBudget(now),
  recents = [] as ResultRead[],
  account = fakeAccount(),
  scope = createDisposerScope(),
}: {
  t?: import("node:test").TestContext;
  now?: () => number;
  rows?: (request: RemoteSearchRequest) => ResultRead[];
  total?: (request: RemoteSearchRequest) => number;
  budget?: ReturnType<typeof createGitHubBudget>;
  recents?: ResultRead[];
  account?: Account;
  scope?: DisposerScope;
} = {}) => {
  if (t) {
    t.after(() => scope.dispose());
  }
  const asked: RemoteSearchRequest[] = [];
  const search = createPrSearcher({
    account,
    scope,
    recents: () => recents,
    budget,
    now,
    remote: async (request) => {
      asked.push(request);
      return { prs: rows(request), total: total(request) };
    },
  });
  return { search, asked, account, scope };
};

void test("a global query fetches the yours tier once and one text search per query", async (t) => {
  let clock = 0;
  const { search, asked } = stubSearcher({ t, now: () => clock });

  await search({ query: "theme", scope: GLOBAL });
  assert.deepEqual(
    asked.map((request) => [request.involvement ?? "-", request.text ?? "-"]),
    [
      ["-", "theme"],
      ["involves", "-"],
    ],
    "the involves set is query-INDEPENDENT: one call, not one per keystroke",
  );

  await search({ query: "theme switch", scope: GLOBAL });
  assert.equal(asked.length, 3, "only the text search runs again");
  assert.equal(asked[2]?.text, "theme switch");

  // Within the yours TTL, even a fresh query reuses it.
  clock = 299_999;
  await search({ query: "other", scope: GLOBAL });
  assert.equal(asked.filter((request) => request.involvement === "involves").length, 1);
  clock = 300_001;
  await search({ query: "other", scope: GLOBAL });
  assert.equal(
    asked.filter((request) => request.involvement === "involves").length,
    2,
    "past the 5-minute TTL it refetches",
  );
});

void test("the yours and scope-prefetch tiers mark their rows with their own PrSource, and overlapping prefetch + text hits carry searchRank", async (t) => {
  const { search } = stubSearcher({
    t,
    total: () => 250,
    rows: (request) => {
      if (request.involvement === "involves") return [result({ number: 5 })];
      if (request.text !== undefined) {
        return [
          result({ number: 6, owner: "x", repo: "y" }),
          result({ number: 7 }), // also in prefetch!
        ];
      }
      return [result({ number: 7 }), result({ number: 8 })];
    },
  });
  const { prs } = await search({ query: "cache", scope: PURR });
  assert.deepEqual(
    prs.map((pr) => [pr.number, pr.source, pr.searchRank]),
    [
      [5, "yours", undefined],
      [7, "scope", 1],
      [8, "scope", undefined],
      [6, "search", 0],
    ],
  );
});

void test("with a stale prefetch, a query answers without awaiting the remote refresh and starts exactly one background refresh; first call with no prefetch awaits it; complete stale scope spends zero text/yours calls", async (t) => {
  let clock = 0;
  let prefetchCalls = 0;
  let yoursCalls = 0;
  let textCalls = 0;
  let firstPrefetchResolved = false;
  let releaseFirstPrefetch!: () => void;

  const search = makeSearch({
    t,
    recents: () => [],
    budget: openBudget(() => clock),
    now: () => clock,
    remote: async (request) => {
      if (request.involvement === "involves") {
        yoursCalls++;
        return { prs: [result({ number: 2 })], total: 1 };
      }
      if (request.text !== undefined) {
        textCalls++;
        return { prs: [result({ number: 3 })], total: 1 };
      }
      prefetchCalls++;
      if (prefetchCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstPrefetch = resolve;
        });
        firstPrefetchResolved = true;
        return { prs: [result({ number: 1, title: "Initial prefetch" })], total: 42 };
      }
      // Subsequent refresh never resolves: a caller that awaits it would hang forever.
      return new Promise(() => {});
    },
  });

  // 1. With NO prefetch at all, the first call awaits it before deciding completeness:
  let firstDone = false;
  const firstPromise = search({ query: "theme", scope: PURR }).then((res) => {
    firstDone = true;
    return res;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(firstDone, false, "first call with no prefetch awaits the initial load");
  assert.equal(prefetchCalls, 1);
  assert.equal(yoursCalls, 0);
  assert.equal(textCalls, 0);

  releaseFirstPrefetch();
  const firstRes = await firstPromise;
  assert.equal(firstPrefetchResolved, true);
  assert.equal(firstRes.remote.complete, true);
  assert.equal(firstRes.prs[0]?.source, "scope");
  assert.equal(yoursCalls, 0, "complete scope skips yours");
  assert.equal(textCalls, 0, "complete scope skips text");

  // 2. Advance past the 5-minute scope prefetch TTL so the entry is stale:
  clock = 300_001;
  // Remote refresh will never resolve, yet the query answers immediately from stale
  // and starts exactly one background refresh, spending zero yours/text calls:
  const staleRes1 = await Promise.race([
    search({ query: "theme", scope: PURR }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("blocked awaiting stale refresh")), 50),
    ),
  ]);
  assert.equal(staleRes1.remote.complete, true);
  assert.equal(staleRes1.remote.status, "local-complete");
  assert.equal(staleRes1.prs[0]?.title, "Initial prefetch");
  assert.equal(prefetchCalls, 2, "started exactly one background refresh");
  assert.equal(yoursCalls, 0, "still zero yours calls on stale complete scope");
  assert.equal(textCalls, 0, "still zero text calls on stale complete scope");

  // A second query while the background refresh is still in-flight also answers
  // immediately from the stale entry and joins single-flight (no duplicate refresh):
  const staleRes2 = await search({ query: "another", scope: PURR });
  assert.equal(staleRes2.remote.complete, true);
  assert.equal(prefetchCalls, 2, "single-flight prevents duplicate background refresh");
  assert.equal(yoursCalls, 0);
  assert.equal(textCalls, 0);
});

void test("in an incomplete scope with all three tiers stale, only the text call is in flight until it settles", async (t) => {
  let clock = 0;
  const inFlight: string[] = [];
  let releaseText!: () => void;
  let recentsCalls = 0;
  const account = fakeAccount();
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const recents = createRecentsProvider(
    async () => {
      recentsCalls++;
      return {
        kind: "ok",
        value: {
          cwdRepo: "faux-org/demo",
          openPrs: [{ number: 99, title: "Recent PR", updatedAt: "2026-08-30" }],
        },
      };
    },
    { account, scope, ttlMs: 300_000, now: () => clock },
  );

  const search = makeSearch({
    t,
    account,
    scope,
    recents,
    budget: openBudget(() => clock),
    now: () => clock,
    remote: async (request) => {
      const tag =
        request.text !== undefined
          ? `text:${request.text}`
          : request.involvement === "involves"
            ? "yours"
            : "prefetch";
      inFlight.push(tag);
      if (request.text === "theme") {
        await new Promise<void>((resolve) => {
          releaseText = resolve;
        });
      }
      return {
        prs: [result({ number: tag === "prefetch" ? 1 : tag === "yours" ? 2 : 3 })],
        total: 250,
      };
    },
  });

  // 1. Warm prefetch, yours, and recents at t = 0:
  await search({ query: "", scope: PURR });
  assert.deepEqual(inFlight, ["prefetch", "yours"]);
  assert.equal(recentsCalls, 1);

  // 2. Expire all three 5-minute TTLs:
  clock = 300_001;
  inFlight.length = 0;

  // 3. Fire a text query: while text is in flight, ONLY text may have started:
  const pendingSearch = search({ query: "theme", scope: PURR });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    inFlight,
    ["text:theme"],
    "only the text search is in flight before text settles — prefetch, yours, and recents refreshes wait",
  );
  assert.equal(recentsCalls, 1, "recents refresh has not started while text is in flight");

  // 4. Settle text: the response returns immediately with stale data (not awaiting
  // the background chain), and the background refreshes then run sequentially:
  releaseText();
  const res = await pendingSearch;
  assert.equal(res.remote.status, "ok");
  assert.deepEqual(
    res.prs.map((pr) => pr.number),
    [99, 2, 1, 3],
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(inFlight, ["text:theme", "prefetch", "yours"]);
  assert.equal(recentsCalls, 2);
});

void test("when all three tiers are stale and the prefetch refresh hits a 403 after text settles, yours and recents refreshes are refused by the gate", async (t) => {
  let clock = 0;
  const resetAt = "2026-09-02T00:10:00.000Z";
  const account = fakeAccount();
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const budget = openBudget(() => clock);

  let recentsCalls = 0;
  const recents = createRecentsProvider(
    async () => {
      recentsCalls++;
      return {
        kind: "ok",
        value: {
          cwdRepo: "faux-org/demo",
          openPrs: [{ number: 99, title: "Recent PR", updatedAt: "2026-08-30" }],
        },
      };
    },
    { account, scope, budget, ttlMs: 300_000, now: () => clock },
  );

  const backgroundCalls: string[] = [];
  let rateLimitPrefetchRefresh = false;

  const search = makeSearch({
    t,
    account,
    scope,
    recents,
    budget,
    now: () => clock,
    remote: async (request) => {
      if (request.text !== undefined) {
        return { prs: [result({ number: 3, title: "Text hit" })], total: 1 };
      }
      if (request.involvement === "involves") {
        if (rateLimitPrefetchRefresh) backgroundCalls.push("yours");
        return { prs: [result({ number: 2, title: "Yours PR" })], total: 5 };
      }
      if (rateLimitPrefetchRefresh) {
        backgroundCalls.push("prefetch");
        await new Promise((resolve) => setImmediate(resolve));
        budget.markExhausted("graphql", resetAt);
        throw new RateLimitedError("HTTP 403: API rate limit exceeded", {
          resetAt,
          secondary: false,
        });
      }
      return { prs: [result({ number: 1, title: "Prefetch PR" })], total: 250 };
    },
  });

  // 1. Warm prefetch, yours, and recents at t = 0:
  await search({ query: "", scope: PURR });
  assert.equal(recentsCalls, 1);

  // 2. Expire all three 5-minute TTLs and arm the 403 on the prefetch refresh:
  clock = 300_001;
  rateLimitPrefetchRefresh = true;
  const recentsBefore = recentsCalls;

  // 3. Run a text query: text settles ok, then the background refresh chain starts:
  const res = await search({ query: "theme", scope: PURR });
  assert.equal(res.remote.status, "ok");
  assert.deepEqual(
    res.prs.map((pr) => pr.number),
    [99, 2, 1, 3],
    "stale data from all three tiers + fresh text hit served immediately",
  );

  // Wait for the background chain to finish:
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    backgroundCalls,
    ["prefetch"],
    "only the prefetch refresh ran; yours refresh was refused by the closed gate",
  );
  assert.equal(
    recentsCalls - recentsBefore,
    0,
    "recents GitHub refresh was also refused by the closed gate",
  );
});

void test("a prefetch refresh that finds the scope complete skips the yours refresh", async (t) => {
  let clock = 0;
  const account = fakeAccount();
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  let scopeTotal = 250;
  const calls: string[] = [];
  const search = makeSearch({
    t,
    account,
    scope,
    budget: openBudget(() => clock),
    recents: () => [],
    now: () => clock,
    remote: async (request) => {
      if (request.text !== undefined) {
        calls.push("text");
        return { prs: [result({ number: 3, title: "Text hit" })], total: 1 };
      }
      if (request.involvement === "involves") {
        calls.push("yours");
        return { prs: [result({ number: 2, title: "Yours PR" })], total: 5 };
      }
      calls.push("prefetch");
      return { prs: [result({ number: 1, title: "Prefetch PR" })], total: scopeTotal };
    },
  });

  // An incomplete scope: prefetch, then yours.
  await search({ query: "", scope: PURR });
  assert.deepEqual(calls, ["prefetch", "yours"]);

  // Five minutes later the scope has shrunk to 80 open PRs.
  clock = 300_001;
  scopeTotal = 80;
  calls.length = 0;
  await search({ query: "theme", scope: PURR });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    calls,
    ["text", "prefetch"],
    "the refreshed prefetch holds the whole scope, so yours is not refreshed",
  );
});

void test("a failed background refresh of a complete prefetch keeps serving local-complete from the stale rows with zero calls", async (t) => {
  let clock = 0;
  let calls = 0;
  let shouldRateLimit = false;
  const resetAt = "2026-09-02T00:10:00.000Z";
  const budget = openBudget(() => clock);

  const search = makeSearch({
    t,
    recents: () => [],
    budget,
    now: () => clock,
    remote: async () => {
      calls++;
      if (shouldRateLimit) {
        budget.markExhausted("graphql", resetAt);
        throw new RateLimitedError("HTTP 403: API rate limit exceeded", {
          resetAt,
          secondary: false,
        });
      }
      return { prs: [result({ number: 42, title: "Cached PR" })], total: 15 };
    },
  });

  // 1. Initial open populates a complete prefetch (total: 15 <= 100):
  const first = await search({ query: "", scope: PURR });
  assert.equal(first.remote.complete, true);
  assert.equal(calls, 1);

  // 2. Expire the 5-minute prefetch TTL and make the background refresh fail with 403:
  clock = 300_001;
  shouldRateLimit = true;
  const duringRefresh = await search({ query: "cached", scope: PURR });
  assert.equal(duringRefresh.remote.complete, true);
  assert.equal(duringRefresh.remote.status, "local-complete");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2, "one background refresh attempted and rate-limited");

  // 3. Subsequent query while the refresh failure entry is still active:
  // still answers local-complete from the preserved stale prefetch, spending zero calls!
  clock = 300_500;
  const afterFailedRefresh = await search({ query: "cached pr", scope: PURR });
  assert.equal(afterFailedRefresh.remote.complete, true);
  assert.equal(afterFailedRefresh.remote.status, "local-complete");
  assert.equal(afterFailedRefresh.prs[0]?.number, 42);
  assert.equal(calls, 2, "zero additional calls spent");
});

void test("a complete repo-scope prefetch answers every keystroke with zero calls", async (t) => {
  const { search, asked } = stubSearcher({ t, total: () => 37 });

  const first = await search({ query: "", scope: PURR });
  assert.equal(asked.length, 1, "one prefetch");
  assert.deepEqual(asked[0], { scope: PURR, first: 100 });
  assert.deepEqual(first.remote, { status: "skipped", complete: true, scopeTotal: 37 });

  for (const query of ["t", "th", "the", "them", "theme", "theme sw"]) {
    const payload = await search({ query, scope: PURR });
    assert.equal(payload.remote.complete, true);
  }
  assert.equal(asked.length, 1, "still ONE call for the whole typing session");
  const last = await search({ query: "theme", scope: PURR });
  assert.equal(last.remote.status, "local-complete");
  assert.equal(
    asked.filter((request) => request.involvement === "involves").length,
    0,
    "a complete prefetch already contains the viewer's own PRs — no second call for them",
  );
});

void test("an incomplete scope falls through to text searches and keeps the yours tier", async (t) => {
  const { search, asked } = stubSearcher({ t, total: () => 312 });
  const payload = await search({ query: "theme", scope: PURR });
  assert.equal(payload.remote.status, "ok");
  assert.equal(payload.remote.complete, undefined);
  assert.deepEqual(
    asked.map((request) => [request.involvement ?? "-", request.text ?? "-", request.first]),
    [
      ["-", "-", 100],
      ["-", "theme", 25],
      ["involves", "-", 100],
    ],
    "a >100-PR scope needs all three tiers (prefetch, then text, then yours)",
  );
});

void test("a global scope has no prefetch — 'every open PR on GitHub' is not a set", async (t) => {
  const { search, asked } = stubSearcher({ t });
  await search({ query: "theme", scope: GLOBAL });
  assert.equal(
    asked.some((request) => request.involvement === undefined && request.text === undefined),
    false,
  );
});

void test("digits-only and one-character queries never reach gh", async (t) => {
  const { search, asked } = stubSearcher({ t });
  for (const query of ["42", "#42", "1358", "t", " ", ""]) {
    const payload = await search({ query, scope: GLOBAL });
    assert.equal(payload.remote.status, "skipped", query);
  }
  assert.deepEqual(
    asked.map((request) => request.text ?? "-"),
    ["-"],
    "only the query-independent yours tier ran",
  );
});

void test("identical concurrent queries share one call; different ones coalesce latest-wins", async (t) => {
  let calls = 0;
  const releases: (() => void)[] = [];
  const search = makeSearch({
    t,
    recents: () => [],
    budget: openBudget(),
    now: () => 0,
    remote: async (request) => {
      if (request.involvement) return { prs: [], total: 0 };
      calls++;
      await new Promise<void>((resolve) => releases.push(resolve));
      return { prs: [result({ title: request.text })], total: 1 };
    },
  });

  // Same query twice: single-flight, one call.
  const twin = [
    search({ query: "theme", scope: GLOBAL }),
    search({ query: "theme", scope: GLOBAL }),
  ];
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  releases.forEach((release) => release());
  releases.length = 0;
  const [a, b] = await Promise.all(twin);
  assert.equal(a?.prs.length, 1);
  assert.equal(b?.prs.length, 1);

  // Three DIFFERENT queries while one is in flight: the first runs, the second
  // is displaced by the third and never spawns.
  calls = 0;
  const first = search({ query: "alpha", scope: GLOBAL });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, "the first query is in flight");
  const second = search({ query: "bravo", scope: GLOBAL });
  const third = search({ query: "charlie", scope: GLOBAL });
  assert.equal(calls, 1, "neither parked query spawned anything yet");

  releases.forEach((release) => release());
  releases.length = 0;
  assert.equal((await second).remote.status, "superseded", "bravo was replaced before reaching gh");
  await new Promise((resolve) => setImmediate(resolve));
  releases.forEach((release) => release());
  await Promise.all([first, third]);
  assert.equal(calls, 2, "two spawns for three queries — the abandoned one cost nothing");
});

void test("a displaced parking slot never becomes another request's answer", async (t) => {
  // The bug this pins: a PARKED promise used to be published as the cache entry
  // for its query before it was known to run. A later request for the same query
  // shared that entry, and when a third query displaced the slot BOTH resolved
  // `superseded` — so a query still on screen silently lost its remote tier, and
  // the client cached that non-answer for 60s.
  let calls = 0;
  const releases: (() => void)[] = [];
  const search = makeSearch({
    t,
    recents: () => [],
    budget: openBudget(),
    now: () => 0,
    remote: async (request) => {
      if (request.involvement) return { prs: [], total: 0 };
      calls++;
      await new Promise<void>((resolve) => releases.push(resolve));
      return { prs: [result({ title: request.text })], total: 1 };
    },
  });

  const first = search({ query: "alpha", scope: GLOBAL });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, "alpha is in flight");

  const parked = search({ query: "bravo", scope: GLOBAL });
  const displacing = search({ query: "charlie", scope: GLOBAL });
  assert.equal((await parked).remote.status, "superseded", "bravo was displaced by charlie");

  // Let alpha finish so charlie starts, then finish charlie too.
  releases.shift()?.();
  await new Promise((resolve) => setImmediate(resolve));
  releases.shift()?.();
  await Promise.all([first, displacing]);

  // THE ASSERTION: bravo asked again is a real search, not the corpse of the
  // slot charlie displaced.
  const revived = search({ query: "bravo", scope: GLOBAL });
  await new Promise((resolve) => setImmediate(resolve));
  releases.shift()?.();
  const answer = await revived;
  assert.equal(answer.remote.status, "ok", "bravo now gets a real answer");
  assert.deepEqual(
    answer.prs.map((pr) => pr.title),
    ["bravo"],
  );
});

void test("two requests for the same parked query share one call instead of displacing it", async (t) => {
  let calls = 0;
  const texts: string[] = [];
  const releases: (() => void)[] = [];
  const search = makeSearch({
    t,
    recents: () => [],
    budget: openBudget(),
    now: () => 0,
    remote: async (request) => {
      if (request.involvement) return { prs: [], total: 0 };
      calls++;
      texts.push(request.text ?? "");
      await new Promise<void>((resolve) => releases.push(resolve));
      return { prs: [result({ title: request.text })], total: 1 };
    },
  });

  const first = search({ query: "alpha", scope: GLOBAL });
  await new Promise((resolve) => setImmediate(resolve));
  // Two requests for the SAME next query: the second must join the slot, not
  // evict the first and hand it a non-answer.
  const twinA = search({ query: "bravo", scope: GLOBAL });
  const twinB = search({ query: "bravo", scope: GLOBAL });
  releases.shift()?.();
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  releases.shift()?.();
  const [a, b] = await Promise.all([twinA, twinB]);
  assert.equal(a?.remote.status, "ok");
  assert.equal(b?.remote.status, "ok", "the earlier twin was not superseded");
  assert.equal(calls, 2, "one call for alpha, one shared call for bravo");
  assert.deepEqual(texts, ["alpha", "bravo"]);
});

void test("an aborted request releases its parked slot and is never searched", async (t) => {
  // Spec §2.4 rule 3: an unmounted selector must drop its pending slot. Without
  // this, a query the user has already typed past still reaches gh — the exact
  // waste latest-wins exists to prevent.
  let calls = 0;
  const texts: string[] = [];
  const releases: (() => void)[] = [];
  const search = makeSearch({
    t,
    recents: () => [],
    budget: openBudget(),
    now: () => 0,
    remote: async (request) => {
      if (request.involvement) return { prs: [], total: 0 };
      calls++;
      texts.push(request.text ?? "");
      await new Promise<void>((resolve) => releases.push(resolve));
      return { prs: [], total: 0 };
    },
  });

  const first = search({ query: "alpha", scope: GLOBAL });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);

  const abandoned = new AbortController();
  const parked = search({ query: "bravo", scope: GLOBAL, signal: abandoned.signal });
  abandoned.abort();
  assert.equal((await parked).remote.status, "superseded");

  releases.shift()?.();
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(texts, ["alpha"], "bravo was never searched — nobody was waiting for it");
  assert.equal(calls, 1);
});

void test("a rate limit is cached until resetAt: no retry until the window reopens", async (t) => {
  let clock = Date.parse("2026-09-02T00:00:00.000Z");
  const resetAt = "2026-09-02T00:01:00.000Z";
  let calls = 0;
  const budget = openBudget(() => clock);
  const search = makeSearch({
    t,
    recents: () => [result({ number: 9, source: "open" })],
    budget,
    now: () => clock,
    remote: async (request) => {
      if (request.involvement) return { prs: [], total: 0 };
      calls++;
      // What the searcher sees once github.ts has classified the 403.
      budget.markExhausted("graphql", resetAt);
      throw new RateLimitedError("HTTP 403: API rate limit exceeded", {
        resetAt,
        secondary: false,
      });
    },
  });

  const limited = await search({ query: "theme", scope: GLOBAL });
  assert.equal(limited.remote.status, "rate-limited");
  assert.equal(limited.remote.resetAt, resetAt);
  assert.equal(
    limited.prs.length,
    1,
    "the local tiers still answer — that is the whole degradation",
  );
  assert.equal(calls, 1);

  // The old code evicted a failure so "the next keystroke retries", which fed
  // the storm. Every keystroke inside the window must now be free.
  for (const query of ["theme ", "theme s", "theme sw", "theme swi", "theme switch"]) {
    const payload = await search({ query, scope: GLOBAL });
    assert.equal(payload.remote.status, "rate-limited", query);
    assert.equal(payload.prs.length, 1);
  }
  assert.equal(calls, 1, "ZERO further calls inside the closed window");

  // Past resetAt, exactly one retry.
  clock = Date.parse(resetAt);
  await search({ query: "theme switch", scope: GLOBAL });
  assert.equal(calls, 2);
});

void test("offline spends nothing: no tier spawns a doomed process", async (t) => {
  // purr already KNOWS whether gh can reach GitHub — every gh call reports in.
  // Without consulting that, one keystroke fired three processes and waited out
  // their DNS timeouts to rediscover it, three times.
  const { resetForTests, reportGitHubFailure } = await import("../src/connectivity.ts");
  resetForTests();
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  try {
    const { search, asked } = stubSearcher({ t, recents: [result({ source: "open" })] });
    const payload = await search({ query: "theme", scope: PURR });
    assert.equal(payload.remote.status, "offline");
    assert.equal(asked.length, 0, "not one tier tried");
    assert.equal(payload.prs.length, 1, "and the local tiers still answer");
  } finally {
    resetForTests();
  }
});

void test("the reserve gate refuses before GitHub has to, and says so", async (t) => {
  const budget = openBudget();
  budget.record("graphql", { remaining: 150, resetAt: "2026-09-02T01:00:00.000Z" });
  const { search, asked } = stubSearcher({ t, budget, recents: [result({ source: "open" })] });
  const payload = await search({ query: "theme", scope: GLOBAL });
  assert.deepEqual(payload.remote, {
    status: "budget",
    resetAt: "2026-09-02T01:00:00.000Z",
  });
  assert.equal(payload.prs.length, 1, "local tiers keep answering");
  assert.equal(asked.length, 0, "nothing was spawned");
});

void test("an offline gh failure is reported as offline, not as a broken search", async (t) => {
  const search = makeSearch({
    t,
    recents: () => [],
    budget: openBudget(),
    now: () => 0,
    remote: () =>
      Promise.reject(
        new GitHubNetworkError(
          'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com',
        ),
      ),
  });
  const payload = await search({ query: "theme", scope: GLOBAL });
  assert.equal(payload.remote.status, "offline");
  assert.equal(payload.remoteError, undefined, "offline is not an error banner");
});

void test("an ordinary gh failure surfaces its stderr and retries after a grace period", async (t) => {
  let clock = 0;
  let calls = 0;
  const search = makeSearch({
    t,
    recents: () => [],
    budget: openBudget(() => clock),
    now: () => clock,
    remote: async (request) => {
      if (request.involvement) return { prs: [], total: 0 };
      calls++;
      throw new Error("HTTP 422: Validation Failed");
    },
  });

  const failed = await search({ query: "theme", scope: GLOBAL });
  assert.equal(failed.remote.status, "error");
  assert.equal(failed.remote.message, "HTTP 422: Validation Failed");
  assert.equal(failed.remoteError, "HTTP 422: Validation Failed", "the client's alert still works");

  await search({ query: "theme", scope: GLOBAL });
  assert.equal(calls, 1, "not retried on the very next keystroke");
  clock = 10_001;
  await search({ query: "theme", scope: GLOBAL });
  assert.equal(calls, 2, "retried after the grace period");
});

void test("a scope's caches are its own — switching the chip does not reuse the other's", async (t) => {
  const { search, asked } = stubSearcher({ t, total: () => 312 });
  await search({ query: "theme", scope: PURR });
  await search({ query: "theme", scope: { kind: "repo", owner: "cli", repo: "cli" } });
  assert.deepEqual(
    asked
      .filter((request) => request.text === "theme")
      .map((request) => formatScopeParam(request.scope)),
    ["repo:faux-org/demo", "repo:cli/cli"],
  );
});

void test("the per-(scope, query) cache is capped, evicting the oldest entries", async (t) => {
  const texts: string[] = [];
  const search = makeSearch({
    t,
    recents: () => [],
    budget: openBudget(),
    ttlMs: Number.MAX_SAFE_INTEGER,
    now: () => 0,
    remote: async (request) => {
      if (request.text !== undefined) texts.push(request.text);
      return { prs: [], total: 0 };
    },
  });

  for (let i = 0; i < 60; i++) await search({ query: `q${i}x`, scope: GLOBAL });
  assert.equal(texts.length, 60);
  await search({ query: "q59x", scope: GLOBAL });
  assert.equal(texts.length, 60, "a recent query is still cached");
  await search({ query: "q0x", scope: GLOBAL });
  assert.equal(texts.length, 61, "the oldest query was evicted by the cap");
});

void test("createRecentsProvider caches the GitHub part within the TTL, refreshes stale in background, and never caches thrown failures", async () => {
  let loads = 0;
  let clock = 0;
  let fail = true;
  const account = fakeAccount();
  const scope = createDisposerScope();
  const recents = createRecentsProvider(
    async () => {
      loads++;
      if (fail) throw new Error("gh down");
      return {
        kind: "ok",
        value: {
          cwdRepo: "octo/purr",
          openPrs: [{ number: loads, title: "Open", updatedAt: "2026-08-30" }],
        },
      };
    },
    { account, scope, ttlMs: 30_000, now: () => clock },
  );

  // Cold failure is not cached
  await assert.rejects(recents());
  fail = false;
  const first = await recents();
  assert.equal(first[0]?.number, 2, "the failure was not cached");
  await recents();
  assert.equal(loads, 2, "a fresh entry is shared");

  // Past the TTL, serves the stale ok entry immediately and starts a background refresh
  clock = 30_001;
  const staleServed = await recents();
  assert.equal(staleServed[0]?.number, 2, "stale ok answer served without blocking");
  assert.equal(loads, 3, "background refresh started");
  const refreshed = await recents();
  assert.equal(refreshed[0]?.number, 3, "refreshed answer now in cache");
  scope.dispose();
});

void test("recents: sessions are read fresh on every call while the GitHub part stays cached", async (t) => {
  const account = fakeAccount();
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let ghLoads = 0;
  let savedSessions: { repo: string; pr: number; title?: string }[] = [
    { repo: "other/repo", pr: 10, title: "First session" },
  ];
  const recents = createRecentsProvider(
    async () => {
      ghLoads++;
      return {
        kind: "ok",
        value: {
          cwdRepo: "octo/purr",
          openPrs: [{ number: 1, title: "Cwd PR", updatedAt: "2026-08-30" }],
        },
      };
    },
    { account, scope, sessions: () => savedSessions },
  );

  const call1 = await recents();
  assert.equal(ghLoads, 1);
  assert.deepEqual(
    call1.map((pr) => [pr.repo, pr.number, pr.source]),
    [
      ["purr", 1, "open"],
      ["repo", 10, "session"],
    ],
  );

  // A new session is opened locally while the GitHub half is still cached:
  savedSessions = [
    { repo: "other/repo", pr: 11, title: "Just opened" },
    { repo: "other/repo", pr: 10, title: "First session" },
  ];
  const call2 = await recents();
  assert.equal(ghLoads, 1, "GitHub part was not refetched");
  assert.deepEqual(
    call2.map((pr) => [pr.repo, pr.number, pr.source]),
    [
      ["purr", 1, "open"],
      ["repo", 11, "session"],
      ["repo", 10, "session"],
    ],
    "new local session appears immediately without waiting on GitHub TTL",
  );
});

void test("recents: an ok answer under account A is not served under B", async (t) => {
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let loads = 0;
  const recents = createRecentsProvider(
    async () => {
      loads++;
      return {
        kind: "ok",
        value: {
          cwdRepo: "octo/purr",
          openPrs: [{ number: loads, title: "Open", updatedAt: "2026-08-30" }],
        },
      };
    },
    { account, scope, ttlMs: 30_000 },
  );

  const res1 = await recents();
  assert.equal(loads, 1);
  assert.equal(res1[0]?.number, 1);

  // Switch account to Bob
  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  account.advance(60_000);
  await account.lease();

  const res2 = await recents();
  assert.equal(loads, 2, "recents under account A must not be served under account B");
  assert.equal(res2[0]?.number, 2);
});

void test("recents: a signed-out answer is not served after sign-in", async (t) => {
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let loads = 0;
  const recents = createRecentsProvider(
    async () => {
      loads++;
      if (!account.state() || account.state().kind !== "signed-in") {
        throw new SignedOutError("signed out");
      }
      return {
        kind: "ok",
        value: {
          cwdRepo: "octo/purr",
          openPrs: [{ number: loads, title: "Open", updatedAt: "2026-08-30" }],
        },
      };
    },
    { account, scope, ttlMs: 30_000 },
  );

  await account.signOut();
  await assert.rejects(recents());

  await account.useGh(null);
  const res = await recents();
  assert.equal(res[0]?.number, 2, "signed out failure must not outlive sign-in");
});

/* =========================================================================
 * THE RATE-BUDGET TEST
 *
 * A realistic typing session against the REAL `github.searchPrs` and a fake
 * gh that logs every spawn. This is the test that would have caught the 403:
 * the old code fired 2-3 REST searches per settled keystroke against a
 * 30/minute bucket and crossed it at keystroke 14 of a single query.
 * ========================================================================= */

/** `faux-org/demo whitespa` — the 22-character query from the spec's arithmetic. */
const SESSION_QUERY = "faux-org/demo whitespa";

/**
 * A hunt-and-peck typist: every keystroke sits longer than the debounce, so
 * EVERY prefix settles and reaches the server. The worst realistic case.
 */
const settledPrefixes = (query: string): string[] =>
  Array.from({ length: query.length }, (_unused, index) => query.slice(0, index + 1)).filter(
    (prefix) => prefix.trim(),
  );

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const graphqlBody = (req: FakeRecordedRequest | undefined): { q: string } => {
  if (isRecord(req?.body)) {
    const raw = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    if (isRecord(raw) && isRecord(raw.variables) && typeof raw.variables.q === "string") {
      return { q: raw.variables.q };
    }
  }
  return { q: "" };
};

const getSearchRequests = (gh: FakeGitHub): FakeRecordedRequest[] =>
  gh.requests().filter((r) => {
    const q = typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {});
    return r.endpoint === "graphql" && q.includes("search(query:$q");
  });

const graphqlSearcher = (
  budget: ReturnType<typeof createGitHubBudget>,
  now: () => number,
  gh: FakeGitHub,
  t?: import("node:test").TestContext,
  scope: DisposerScope = createDisposerScope(),
): ReturnType<typeof createPrSearcher> => {
  if (t) {
    t.after(() => scope.dispose());
  }
  return createPrSearcher({
    account: gh.account,
    scope,
    recents: () => [],
    budget,
    now,
    github: gh.github,
    remote: async (request) => {
      const { rows, total } = await gh.github.searchPrs(request, PROVIDER_COLUMNS.github);
      return { prs: rows, total };
    },
  });
};

const RESPONSE = (issueCount: number): string =>
  JSON.stringify({
    data: {
      search: {
        issueCount,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            __typename: "PullRequest",
            number: 48,
            title: "Whitespace toggle",
            repository: { nameWithOwner: "faux-org/demo" },
            headRefName: "whitespace-toggle",
            updatedAt: "2026-08-30T00:00:00Z",
            commits: { nodes: [] },
          },
        ],
      },
      rateLimit: { cost: 1, remaining: 4900, resetAt: "2026-09-02T01:00:00Z" },
    },
  });

void test("rate budget: a 22-char typing session in global scope costs one call per settled query", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  const prefixes = settledPrefixes(SESSION_QUERY);
  // One canned answer per possible spawn, all rule-matched so concurrency is
  // irrelevant; the ASSERTION is on how many are actually consumed.
  for (let i = 0; i < prefixes.length + 5; i++) gh.respondWhen("search(query:$q", RESPONSE(1200));

  let clock = 0;
  const search = graphqlSearcher(
    openBudget(() => clock),
    () => clock,
    gh,
    t,
  );
  for (const prefix of prefixes) {
    clock += 300; // one settled query per keystroke: hunt-and-peck cadence
    await search({ query: prefix, scope: GLOBAL });
  }

  const bodies = getSearchRequests(gh).map((call) => graphqlBody(call));
  const involves = bodies.filter((body) => body.q.includes("involves:@me"));
  const texts = bodies.filter((body) => !body.q.includes("involves:@me"));

  assert.equal(involves.length, 1, "the involves set is fetched ONCE for the whole session");
  // The 1-character prefix is local-only, as is anything digits-only; and
  // `faux-org/demo ` normalizes to the same query as `faux-org/demo`, so it
  // shares that cache entry rather than spawning again.
  const remoteSettles = new Set(
    prefixes
      .map((prefix) => prefix.trim())
      .filter((query) => query.length >= 2 && !/^#?\d+$/.test(query)),
  ).size;
  assert.equal(
    texts.length,
    remoteSettles,
    `at most one spawn per settled query (${texts.length} spawns for ${remoteSettles} distinct settles)`,
  );
  assert.equal(getSearchRequests(gh).length, remoteSettles + 1);
  assert.equal(
    new Set(texts.map((body) => body.q)).size,
    texts.length,
    "no query was ever searched twice",
  );
  // The old code's number, for the record: 8x2 + 1 + 13x3 = 56 REST searches
  // against a 30/MINUTE bucket. These are 1-point GraphQL calls out of 5000/hr.
  assert.ok(getSearchRequests(gh).length <= 22, `${getSearchRequests(gh).length} calls, was 56`);
  assert.ok(
    bodies.every((body) => body.q.startsWith("is:pr is:open")),
    "every call is a PR search, never an issue search",
  );
  t.diagnostic(
    `global scope: ${prefixes.length} settles -> ${getSearchRequests(gh).length} spawns ` +
      `(${texts.length} text + ${involves.length} involves); was 56`,
  );
});

void test("rate budget: the same session in a complete repo scope costs exactly one call", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  // 37 open PRs: the prefetch holds the WHOLE scope, so nothing else may run.
  gh.respondWhen("search(query:$q", RESPONSE(37));
  for (let i = 0; i < 30; i++) gh.respondWhen("search(query:$q", RESPONSE(37));

  let clock = 0;
  const search = graphqlSearcher(
    openBudget(() => clock),
    () => clock,
    gh,
    t,
  );
  for (const prefix of settledPrefixes(SESSION_QUERY)) {
    clock += 300;
    const payload = await search({ query: prefix, scope: PURR });
    assert.equal(payload.remote.complete, true, prefix);
  }

  assert.equal(getSearchRequests(gh).length, 1, "ONE call for a 22-keystroke session");
  t.diagnostic(`complete repo scope: 22 settles -> ${getSearchRequests(gh).length} spawn`);
  assert.equal(
    graphqlBody(getSearchRequests(gh)[0]).q,
    "is:pr is:open repo:faux-org/demo sort:updated-desc",
    "the prefetch is the scope with NO text — that is what makes it reusable",
  );
});

void test("rate budget: a 403 mid-session spends nothing more until resetAt", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  const prefixes = settledPrefixes(SESSION_QUERY);
  const RATE_LIMITED = {
    status: 403,
    body: {
      message:
        "API rate limit exceeded for user ID 1234567. If you reach out to GitHub Support for help, please include the request ID.",
    },
  };
  // Two healthy answers (the yours tier and the first text search), then the
  // 403 at settle 5, then healthy answers again — which must NOT be reached
  // until the clock passes resetAt.
  gh.respondWhen("search(query:$q", RESPONSE(1200));
  gh.respondWhen("search(query:$q", RESPONSE(1200));
  gh.respondWhen("search(query:$q", RESPONSE(1200));
  gh.respondWhen("search(query:$q", RESPONSE(1200));
  gh.respondWhen("search(query:$q", RATE_LIMITED);
  gh.respondAlways("GET /rate_limit", JSON.stringify({ resources: { graphql: { reset: 600 } } }));
  for (let i = 0; i < 40; i++) gh.respondWhen("search(query:$q", RESPONSE(1200));

  let clock = 0;
  const budget = createTestBudget(gh, () => clock);
  const search = graphqlSearcher(budget, () => clock, gh, t);

  /** Spawns whose composed query is a text search (i.e. not the `yours` tier). */
  const textSpawns = (): number =>
    getSearchRequests(gh).filter((call) => !graphqlBody(call).q.includes("involves:@me")).length;

  const statuses: string[] = [];
  // The spawn counts AT THE MOMENT the window closed. Captured inside the loop:
  // reading them afterwards and comparing them to the final counts asserts
  // `x === x`, which passes however many calls the closed window let through.
  let spawnsAtLimit: number | null = null;
  let textAtLimit = 0;
  for (const prefix of prefixes) {
    clock += 300;
    const status = (await search({ query: prefix, scope: GLOBAL })).remote.status;
    statuses.push(status);
    if (status === "rate-limited" && spawnsAtLimit === null) {
      spawnsAtLimit = getSearchRequests(gh).length;
      textAtLimit = textSpawns();
    }
  }

  const limitedAt = statuses.indexOf("rate-limited");
  assert.notEqual(limitedAt, -1, `expected a rate-limited settle, got ${statuses.join(",")}`);
  assert.ok(spawnsAtLimit !== null);
  assert.deepEqual(
    statuses.slice(limitedAt),
    statuses.slice(limitedAt).map(() => "rate-limited"),
    "every settle after the 403 is rate-limited — nothing pretends to search",
  );
  const refusedSettles = prefixes.length - limitedAt - 1;
  assert.ok(refusedSettles >= 10, `only ${refusedSettles} settles inside the window to prove`);
  // resetAt is 600s (from the lookup); the whole rest of the session is inside
  // the closed window, so not one further spawn is allowed.
  assert.equal(
    getSearchRequests(gh).length,
    spawnsAtLimit,
    `ZERO spawns across ${refusedSettles} settles inside the closed window`,
  );
  assert.ok(clock < 600_000, "the session really did stay inside the closed window");

  // EXACTLY one retry of the query the user is waiting on, once the window
  // reopens. (`yours` also refetches here, but only because jumping the clock to
  // 600s blew past its ordinary 5-minute TTL — it succeeded before the 403 and
  // was never a rate-limited entry. The staggered-recovery case, where both
  // tiers ARE rate-limited, is the next test.)
  clock = 600_000;
  const retried = await search({ query: SESSION_QUERY, scope: GLOBAL });
  assert.equal(retried.remote.status, "ok");
  assert.equal(textSpawns() - textAtLimit, 1, "one retry of the current query, not a burst");
  t.diagnostic(
    `403 at settle ${limitedAt + 1}: ${spawnsAtLimit} spawns before, ` +
      `0 across ${refusedSettles} refused settles, ` +
      `then 1 text retry at resetAt`,
  );
});

void test("a reopening window is not greeted with a burst: the current query goes first, alone", async (t) => {
  // Both tiers rate-limited, so both entries expire off the SAME `resetAt`.
  // Without the stagger they retry in the same instant — two or three calls at
  // once, at the worst possible moment (a secondary limit may still be live).
  const gh = fakeGitHub(t, { defaultDeny: true });
  const RATE_LIMITED = {
    status: 403,
    body: { message: "API rate limit exceeded for user ID 1." },
  };
  // ONE 403 is all it takes: it closes the bucket, so the tier behind it
  // is refused by the gate without spending a call of its own. Both tiers end
  // up holding a rate-limited entry off the same `resetAt` — which is exactly
  // the burst risk the stagger exists for.
  gh.respondWhen("search(query:$q", RATE_LIMITED);
  gh.respondAlways("GET /rate_limit", JSON.stringify({ resources: { graphql: { reset: 60 } } }));
  for (let i = 0; i < 10; i++) gh.respondWhen("search(query:$q", RESPONSE(1200));

  let clock = 0;
  const budget = createTestBudget(gh, () => clock);
  const search = graphqlSearcher(budget, () => clock, gh, t);

  const limited = await search({ query: "theme", scope: GLOBAL });
  assert.equal(limited.remote.status, "rate-limited");
  const searches = (): number =>
    getSearchRequests(gh).filter((call) => graphqlBody(call).q.startsWith("is:pr")).length;
  assert.equal(searches(), 1, "the tier behind the 403 was refused by the gate, not sent");
  const atLimit = searches();

  // resetAt is 60s. At exactly 60s only the text tier may go.
  clock = 60_000;
  const recovered = await search({ query: "theme", scope: GLOBAL });
  assert.equal(recovered.remote.status, "ok", "the query the user waited on answered");
  assert.equal(searches() - atLimit, 1, "ONE call at the reopening instant");

  // The staggered tier follows on a later request, not in the same breath.
  clock = 60_000 + 5_001;
  await search({ query: "theme", scope: GLOBAL });
  assert.equal(searches() - atLimit, 2, "`yours` follows a beat later");
});

void test("a reopening window in a repo scope runs text first at resetAt and staggers prefetch + yours recovery", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  const RATE_LIMITED = {
    status: 403,
    body: { message: "API rate limit exceeded for user ID 1." },
  };
  gh.respondWhen("search(query:$q", RATE_LIMITED);
  gh.respondAlways("GET /rate_limit", JSON.stringify({ resources: { graphql: { reset: 60 } } }));
  for (let i = 0; i < 10; i++) gh.respondWhen("search(query:$q", RESPONSE(1200));

  let clock = 0;
  const budget = createTestBudget(gh, () => clock);
  const search = graphqlSearcher(budget, () => clock, gh, t);

  const limited = await search({ query: "theme", scope: PURR });
  assert.equal(limited.remote.status, "rate-limited");
  const searches = (): number =>
    getSearchRequests(gh).filter((call) => graphqlBody(call).q.startsWith("is:pr")).length;
  assert.equal(searches(), 1, "prefetch 403 closed the gate before text or yours could fire");
  const atLimit = searches();

  // At resetAt (60s), prefetch and yours are still staggered (+5s), so only text runs:
  clock = 60_000;
  const recovered = await search({ query: "theme", scope: PURR });
  assert.equal(recovered.remote.status, "ok");
  assert.equal(searches() - atLimit, 1, "only text runs at resetAt");

  // Past the 5s stagger (65_001), prefetch and yours both recover (1 + 2 = 3 total since atLimit):
  clock = 60_000 + 5_001;
  await search({ query: "theme", scope: PURR });
  assert.equal(searches() - atLimit, 3, "prefetch and yours both recover after the stagger");
});

/* ------------------------------------------------------------------------- */

void test("eviction-after-resetAt holds a repeated query on its own, with the gate wide open", async (t) => {
  // Mutation cover for `expiryFor`'s rate-limited branch. With the real budget
  // gate in place that branch is INVISIBLE: the gate refuses everything until
  // `resetAt`, so deleting the branch (letting the entry expire at the ordinary
  // 60s TTL) changes no observable behavior and the mutant survives.
  //
  // So the gate is disabled here — always grants — leaving cache expiry as the
  // only thing that can stop a repeat. `resetAt` is 600s out and the TTL is 60s,
  // and the probe happens at 100s: inside the window, past the TTL. Correct code
  // makes no call; the mutant refetches.
  const gh = fakeGitHub(t, { defaultDeny: true });
  // Every search sends the same GraphQL query TEXT (only the `q` variable
  // differs), so a rule cannot be aimed by content — only by position. The
  // text tier runs first and `yours` runs second, so rule 0 rate-limits the
  // text search and rule 1 answers `yours`.
  gh.respondWhen("search(query:$q", {
    status: 403,
    body: { message: "API rate limit exceeded for user ID 1." },
  });
  gh.respondWhen("search(query:$q", RESPONSE(1200));
  gh.respondAlways("GET /rate_limit", JSON.stringify({ resources: { graphql: { reset: 600 } } }));
  gh.respond(
    ...Array.from({ length: 20 }, () => JSON.stringify({ resources: { graphql: { reset: 600 } } })),
  );
  for (let i = 0; i < 6; i++) gh.respondWhen("search(query:$q", RESPONSE(1200));

  let clock = 0;
  const openGate = {
    reserveFor: (): { ok: true } => ({ ok: true }),
    markExhausted: (): void => {},
  };
  const testScope = createDisposerScope();
  t.after(() => testScope.dispose());
  const search = createPrSearcher({
    account: gh.account,
    scope: testScope,
    recents: () => [],
    budget: openGate,
    now: () => clock,
    github: gh.github,
    remote: async (request) => {
      const { rows, total } = await gh.github.searchPrs(request, PROVIDER_COLUMNS.github);
      return { prs: rows, total };
    },
  });

  const first = await search({ query: "theme", scope: GLOBAL });
  assert.equal(first.remote.status, "rate-limited");
  const spawns = getSearchRequests(gh).length;

  clock = 100_000; // past the 60s TTL, still 500s inside the closed window
  const repeat = await search({ query: "theme", scope: GLOBAL });
  assert.equal(repeat.remote.status, "rate-limited");
  assert.equal(
    getSearchRequests(gh).length,
    spawns,
    "the rate-limited entry lives until resetAt, not until the ordinary TTL",
  );

  clock = 600_001; // past resetAt
  const recovered = await search({ query: "theme", scope: GLOBAL });
  assert.equal(recovered.remote.status, "ok");
  assert.ok(getSearchRequests(gh).length > spawns, "and it does retry once the window reopens");
});

/* ------------------------------------------------------------------------- */
/* Search tiers and queues cache discipline                                  */
/* ------------------------------------------------------------------------- */

void test("search: a signed-out error is not served after sign-in", async (t) => {
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let remoteCalls = 0;
  const search = createPrSearcher({
    account,
    scope,
    budget: openBudget(),
    recents: () => [],
    remote: async (request) => {
      remoteCalls++;
      const st = account.state();
      if (st.kind !== "signed-in") {
        throw new SignedOutError("signed out");
      }
      return { prs: [result({ title: request.text ?? "scope-pr" })], total: 200 };
    },
  });

  await account.signOut();
  const first = await search({ query: "theme", scope: PURR });
  assert.equal(first.remote.status, "error");
  const callsAtFirst = remoteCalls;
  assert.ok(callsAtFirst >= 1, "made remote calls while signed out");

  await account.useGh(null);
  const second = await search({ query: "theme", scope: PURR });
  assert.equal(second.remote.status, "ok");
  assert.ok(
    remoteCalls > callsAtFirst,
    "re-queried after sign-in instead of serving cached signed-out error",
  );
});

void test("search: an ok answer under A is not served under B", async (t) => {
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let yoursCalls = 0;
  const search = createPrSearcher({
    account,
    scope,
    budget: openBudget(),
    recents: () => [],
    remote: async (request) => {
      if (request.involvement === "involves") {
        yoursCalls++;
        const st = account.state();
        const login = st.kind === "signed-in" ? st.principal.login : "unknown";
        return { prs: [result({ title: `PR by ${login}`, number: yoursCalls })], total: 1 };
      }
      return { prs: [], total: 0 };
    },
  });

  const resA = await search({ query: "", scope: GLOBAL });
  assert.equal(yoursCalls, 1);
  assert.equal(resA.prs[0]?.title, "PR by alice");

  // Switch to Bob
  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  account.advance(60_000);
  await account.lease();

  const resB = await search({ query: "", scope: GLOBAL });
  assert.equal(yoursCalls, 2, "yours tier must re-query under account B");
  assert.equal(resB.prs[0]?.title, "PR by bob");
});

void test("search: a rate-limited answer from one account is not served after a switch", async (t) => {
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let shouldRateLimit = true;
  let searchCalls = 0;
  const openGate = {
    reserveFor: (): { ok: true } => ({ ok: true }),
    markExhausted: (): void => {},
  };
  const search = createPrSearcher({
    account,
    scope,
    budget: openGate,
    recents: () => [],
    remote: async (_request) => {
      searchCalls++;
      if (shouldRateLimit) {
        throw new RateLimitedError("API rate limit exceeded", {
          resetAt: "2026-10-21T12:00:00Z",
          secondary: false,
        });
      }
      return { prs: [result({ title: "ok pr" })], total: 1 };
    },
  });

  const res1 = await search({ query: "theme", scope: GLOBAL });
  assert.equal(res1.remote.status, "rate-limited");
  const callsAtLimit = searchCalls;

  shouldRateLimit = false;
  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  account.advance(60_000);
  await account.lease();

  const res2 = await search({ query: "theme", scope: GLOBAL });
  assert.equal(res2.remote.status, "ok");
  assert.ok(searchCalls > callsAtLimit, "rate-limited answer under A not served under B");
});

void test(
  "search: a waiter parked when the account changes is rejected with AccountChangedError",
  { timeout: 2000 },
  async (t) => {
    const account = fakeAccount({ login: "alice", userId: "U_alice" });
    await account.ready;
    const scope = createDisposerScope();
    t.after(() => scope.dispose());

    let releaseAlpha!: () => void;
    const alphaRunning = new Promise<void>((resolve) => {
      releaseAlpha = resolve;
    });

    const search = createPrSearcher({
      account,
      scope,
      budget: openBudget(),
      recents: () => [],
      remote: async (request) => {
        if (request.text === "alpha") {
          await alphaRunning;
          return { prs: [result({ title: "alpha" })], total: 1 };
        }
        if (request.text === "bravo") {
          return { prs: [result({ title: "bravo" })], total: 1 };
        }
        return { prs: [], total: 0 };
      },
    });

    const alphaPromise = search({ query: "alpha", scope: GLOBAL });
    await new Promise((resolve) => setImmediate(resolve));

    const bravoPromise = search({ query: "bravo", scope: GLOBAL });

    await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
    account.advance(60_000);
    await account.lease();

    await assert.rejects(
      bravoPromise,
      (err: unknown) => {
        assert.ok(err instanceof AccountChangedError);
        return true;
      },
      "parked waiter must be rejected with AccountChangedError on account change",
    );

    releaseAlpha();
    await alphaPromise.catch(() => {});
  },
);

void test("search: a drain started before a reset cannot dequeue from the queue created after it", async (t) => {
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let releaseAlpha!: () => void;
  const alphaGate = new Promise<void>((resolve) => {
    releaseAlpha = resolve;
  });

  let releaseDelta!: () => void;
  const deltaGate = new Promise<void>((resolve) => {
    releaseDelta = resolve;
  });

  let echoStarted = false;

  const search = createPrSearcher({
    account,
    scope,
    budget: openBudget(),
    recents: () => [],
    remote: async (request) => {
      if (request.text === "alpha") {
        await alphaGate;
        return { prs: [result({ title: "alpha" })], total: 1 };
      }
      if (request.text === "delta") {
        await deltaGate;
        return { prs: [result({ title: "delta" })], total: 1 };
      }
      if (request.text === "echo") {
        echoStarted = true;
        return { prs: [result({ title: "echo" })], total: 1 };
      }
      return { prs: [], total: 0 };
    },
  });

  // Start "alpha" under account A
  const alphaPromise = search({ query: "alpha", scope: GLOBAL });
  await new Promise((resolve) => setImmediate(resolve));

  // Account switch: resets queues and advances epoch
  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  account.advance(60_000);
  await account.lease();

  // Under account B, start "delta" (queue not busy in new epoch, so delta runs)
  const deltaPromise = search({ query: "delta", scope: GLOBAL });
  await new Promise((resolve) => setImmediate(resolve));

  // Start "echo" (delta is running, so echo parks in new epoch's queue)
  const echoPromise = search({ query: "echo", scope: GLOBAL });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(echoStarted, false, "echo is parked behind delta in new queue");

  // Now release "alpha" from old epoch! Its drain must NOT dequeue "echo" from new queue!
  releaseAlpha();
  await alphaPromise.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    echoStarted,
    false,
    "drain from old epoch must not dequeue echo from the new epoch queue",
  );

  // Now release "delta" in new epoch. Its drain DOES dequeue "echo"
  releaseDelta();
  await deltaPromise;
  await echoPromise;
  assert.equal(echoStarted, true, "echo runs after delta completes in its epoch");
});

void test("old rate-limit rejection must not exhaust current generation budget", async (t) => {
  const account = fakeAccount();
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  let reject!: (e: Error) => void;
  let marks = 0;
  const search = createPrSearcher({
    account,
    scope,
    recents: () => [],
    budget: {
      reserveFor: () => ({ ok: true }),
      markExhausted: () => {
        marks++;
      },
    },
    remote: () =>
      new Promise((_, j) => {
        reject = j;
      }),
  });
  const p = search({ query: "", scope: GLOBAL });
  await new Promise((r) => setImmediate(r));
  await account.switchUser("tokenB", { id: "U_B", login: "bob" });
  account.advance(60_000);
  await account.lease();
  reject(
    new RateLimitedError("old limit", {
      resetAt: new Date(Date.now() + 60_000).toISOString(),
      secondary: false,
    }),
  );
  await p;
  assert.equal(marks, 0);
});

void test("disposing search scope settles parked waiters without waiting for remote", async () => {
  const account = fakeAccount();
  await account.ready;
  const scope = createDisposerScope();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const search = createPrSearcher({
    account,
    scope,
    recents: () => [],
    budget: { reserveFor: () => ({ ok: true }), markExhausted: () => {} },
    remote: async (r) => {
      if (r.text === "alpha") await gate;
      return { prs: [], total: 0 };
    },
  });
  const running = search({ query: "alpha", scope: GLOBAL });
  await new Promise((r) => setImmediate(r));
  let settled = false;
  let rejectedError: unknown = null;
  const parked = search({ query: "bravo", scope: GLOBAL }).then(
    () => {
      settled = true;
    },
    (err: unknown) => {
      settled = true;
      rejectedError = err;
    },
  );
  await new Promise((r) => setImmediate(r));
  scope.dispose();
  await new Promise((r) => setImmediate(r));
  const observed = settled;
  release();
  await Promise.allSettled([running, parked]);
  assert.equal(observed, true, "parked waiter still pending after dispose");
  assert.ok(rejectedError instanceof Error, "parked waiter was rejected with an error");
  assert.match(rejectedError.message, /disposed/);
});

void test("all three tiers retry unverified refusal in same generation", async (t) => {
  const account = fakeAccount();
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const counts = { scope: 0, yours: 0, text: 0 };
  const search = createPrSearcher({
    account,
    scope,
    recents: () => [],
    budget: { reserveFor: () => ({ ok: true }), markExhausted: () => {} },
    remote: async (r) => {
      counts[r.text ? "text" : r.involvement ? "yours" : "scope"]++;
      throw new AccountNotWritableError();
    },
  });
  const input = { query: "alpha", scope: { kind: "repo" as const, owner: "o", repo: "r" } };
  await search(input);
  await search(input);
  assert.deepEqual(counts, { scope: 2, yours: 2, text: 2 });
});

void test("all three tiers retry signed-out refusal in same generation", async (t) => {
  const account = fakeAccount();
  await account.ready;
  await account.signOut();
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const counts = { scope: 0, yours: 0, text: 0 };
  const search = createPrSearcher({
    account,
    scope,
    recents: () => [],
    budget: { reserveFor: () => ({ ok: true }), markExhausted: () => {} },
    remote: async (r) => {
      counts[r.text ? "text" : r.involvement ? "yours" : "scope"]++;
      throw new SignedOutError("signed out");
    },
  });
  const input = { query: "alpha", scope: { kind: "repo" as const, owner: "o", repo: "r" } };
  await search(input);
  await search(input);
  assert.deepEqual(counts, { scope: 2, yours: 2, text: 2 });
});
