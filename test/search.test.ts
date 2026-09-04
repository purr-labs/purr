import { test } from "node:test";
import assert from "node:assert/strict";

import type { FinderScope, SearchResultPr } from "@purr/api-types";

import { createGhBudget } from "../src/ghBudget.ts";
import { searchPrs as ghSearchPrs } from "../src/github.ts";
import {
  createPrSearcher,
  createRecentsProvider,
  formatScopeParam,
  mergeSearchPrs,
  parseScopeParam,
  type RemoteSearchRequest,
} from "../src/search.ts";
import { installFakeGh } from "./helpers/fakeGh.ts";

const result = (overrides: Partial<SearchResultPr> = {}): SearchResultPr => ({
  owner: "octo",
  repo: "purr",
  number: 1,
  source: "search",
  ...overrides,
});

const GLOBAL: FinderScope = { kind: "global" };
const PURR: FinderScope = { kind: "repo", owner: "faux-org", repo: "demo" };

/** A budget with no reported numbers: everything is spendable. */
const openBudget = (now: () => number = () => 0) => createGhBudget({ now });

/* ---------------------------------------------------------- mergeSearchPrs */

void test("mergeSearchPrs keeps earlier tiers first and dedupes case-insensitively", () => {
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

/** A searcher over a stub remote that records every request it is asked for. */
const stubSearcher = ({
  now = () => 0,
  rows = () => [result()],
  total = () => 1,
  budget = openBudget(now),
  recents = [] as SearchResultPr[],
}: {
  now?: () => number;
  rows?: (request: RemoteSearchRequest) => SearchResultPr[];
  total?: (request: RemoteSearchRequest) => number;
  budget?: ReturnType<typeof createGhBudget>;
  recents?: SearchResultPr[];
} = {}) => {
  const asked: RemoteSearchRequest[] = [];
  const search = createPrSearcher({
    recents: () => recents,
    budget,
    now,
    remote: async (request) => {
      asked.push(request);
      return { prs: rows(request), total: total(request) };
    },
  });
  return { search, asked };
};

void test("a global query fetches the yours tier once and one text search per query", async () => {
  let clock = 0;
  const { search, asked } = stubSearcher({ now: () => clock });

  await search({ query: "theme", scope: GLOBAL });
  assert.deepEqual(
    asked.map((request) => [request.involvement ?? "-", request.text ?? "-"]),
    [
      ["involves", "-"],
      ["-", "theme"],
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

void test("the yours tier's rows are marked as their own source", async () => {
  const { search } = stubSearcher({
    rows: (request) =>
      request.involvement === "involves"
        ? [result({ number: 5 })]
        : [result({ number: 6, owner: "x", repo: "y" })],
  });
  const { prs } = await search({ query: "theme", scope: GLOBAL });
  assert.deepEqual(
    prs.map((pr) => [pr.number, pr.source]),
    [
      [5, "yours"],
      [6, "search"],
    ],
  );
});

void test("a complete repo-scope prefetch answers every keystroke with zero calls", async () => {
  const { search, asked } = stubSearcher({ total: () => 37 });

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

void test("an incomplete scope falls through to text searches and keeps the yours tier", async () => {
  const { search, asked } = stubSearcher({ total: () => 312 });
  const payload = await search({ query: "theme", scope: PURR });
  assert.equal(payload.remote.status, "ok");
  assert.equal(payload.remote.complete, undefined);
  assert.deepEqual(
    asked.map((request) => [request.involvement ?? "-", request.text ?? "-", request.first]),
    [
      ["-", "-", 100],
      ["involves", "-", 100],
      ["-", "theme", 25],
    ],
    "a >100-PR scope needs all three tiers",
  );
});

void test("a global scope has no prefetch — 'every open PR on GitHub' is not a set", async () => {
  const { search, asked } = stubSearcher();
  await search({ query: "theme", scope: GLOBAL });
  assert.equal(
    asked.some((request) => request.involvement === undefined && request.text === undefined),
    false,
  );
});

void test("digits-only and one-character queries never reach gh", async () => {
  const { search, asked } = stubSearcher();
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

void test("identical concurrent queries share one call; different ones coalesce latest-wins", async () => {
  let calls = 0;
  const releases: (() => void)[] = [];
  const search = createPrSearcher({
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

void test("a rate limit is cached until resetAt: no retry until the window reopens", async () => {
  let clock = Date.parse("2026-09-02T00:00:00.000Z");
  const resetAt = "2026-09-02T00:01:00.000Z";
  let calls = 0;
  const budget = openBudget(() => clock);
  const search = createPrSearcher({
    recents: () => [result({ number: 9, source: "open" })],
    budget,
    now: () => clock,
    remote: async (request) => {
      if (request.involvement) return { prs: [], total: 0 };
      calls++;
      // What the searcher sees once github.ts has classified the 403.
      budget.markExhausted("graphql", resetAt);
      const { RateLimitedError } = await import("../src/github.ts");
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

void test("the reserve gate refuses before GitHub has to, and says so", async () => {
  const budget = openBudget();
  budget.record("graphql", { remaining: 150, resetAt: "2026-09-02T01:00:00.000Z" });
  const { search, asked } = stubSearcher({ budget, recents: [result({ source: "open" })] });
  const payload = await search({ query: "theme", scope: GLOBAL });
  assert.deepEqual(payload.remote, {
    status: "budget",
    resetAt: "2026-09-02T01:00:00.000Z",
  });
  assert.equal(payload.prs.length, 1, "local tiers keep answering");
  assert.equal(asked.length, 0, "nothing was spawned");
});

void test("an offline gh failure is reported as offline, not as a broken search", async () => {
  const search = createPrSearcher({
    recents: () => [],
    budget: openBudget(),
    now: () => 0,
    remote: () =>
      Promise.reject(
        Object.assign(new Error("exit 1"), {
          stderr: 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com',
        }),
      ),
  });
  const payload = await search({ query: "theme", scope: GLOBAL });
  assert.equal(payload.remote.status, "offline");
  assert.equal(payload.remoteError, undefined, "offline is not an error banner");
});

void test("an ordinary gh failure surfaces its stderr and retries after a grace period", async () => {
  let clock = 0;
  let calls = 0;
  const search = createPrSearcher({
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

void test("a scope's caches are its own — switching the chip does not reuse the other's", async () => {
  const { search, asked } = stubSearcher({ total: () => 312 });
  await search({ query: "theme", scope: PURR });
  await search({ query: "theme", scope: { kind: "repo", owner: "cli", repo: "cli" } });
  assert.deepEqual(
    asked
      .filter((request) => request.text === "theme")
      .map((request) => formatScopeParam(request.scope)),
    ["repo:faux-org/demo", "repo:cli/cli"],
  );
});

void test("the per-(scope, query) cache is capped, evicting the oldest entries", async () => {
  const texts: string[] = [];
  const search = createPrSearcher({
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

const graphqlBody = (stdin: string | undefined): { q: string } => {
  // oxlint-disable-next-line no-unsafe-type-assertion -- the fake recorded searchPrs's own body
  const parsed = JSON.parse(stdin ?? "{}") as { variables?: { q?: string } };
  return { q: parsed.variables?.q ?? "" };
};

const graphqlSearcher = (
  budget: ReturnType<typeof createGhBudget>,
  now: () => number,
): ReturnType<typeof createPrSearcher> =>
  createPrSearcher({
    recents: () => [],
    budget,
    now,
    remote: async (request) => {
      const { rows, total } = await ghSearchPrs(request);
      return { prs: rows, total };
    },
  });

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
  const gh = installFakeGh(t, { defaultDeny: true });
  const prefixes = settledPrefixes(SESSION_QUERY);
  // One canned answer per possible spawn, all rule-matched so concurrency is
  // irrelevant; the ASSERTION is on how many are actually consumed.
  for (let i = 0; i < prefixes.length + 5; i++) gh.respondWhen("search(query:$q", RESPONSE(1200));

  let clock = 0;
  const search = graphqlSearcher(
    openBudget(() => clock),
    () => clock,
  );
  for (const prefix of prefixes) {
    clock += 300; // one settled query per keystroke: hunt-and-peck cadence
    await search({ query: prefix, scope: GLOBAL });
  }

  const bodies = gh.recorded().map((call) => graphqlBody(call.stdin));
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
  assert.equal(gh.recorded().length, remoteSettles + 1);
  assert.equal(
    new Set(texts.map((body) => body.q)).size,
    texts.length,
    "no query was ever searched twice",
  );
  // The old code's number, for the record: 8x2 + 1 + 13x3 = 56 REST searches
  // against a 30/MINUTE bucket. These are 1-point GraphQL calls out of 5000/hr.
  assert.ok(gh.recorded().length <= 22, `${gh.recorded().length} calls, was 56`);
  assert.ok(
    bodies.every((body) => body.q.startsWith("is:pr is:open")),
    "every call is a PR search, never an issue search",
  );
  t.diagnostic(
    `global scope: ${prefixes.length} settles -> ${gh.recorded().length} spawns ` +
      `(${texts.length} text + ${involves.length} involves); was 56`,
  );
});

void test("rate budget: the same session in a complete repo scope costs exactly one call", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  // 37 open PRs: the prefetch holds the WHOLE scope, so nothing else may run.
  gh.respondWhen("search(query:$q", RESPONSE(37));
  for (let i = 0; i < 30; i++) gh.respondWhen("search(query:$q", RESPONSE(37));

  let clock = 0;
  const search = graphqlSearcher(
    openBudget(() => clock),
    () => clock,
  );
  for (const prefix of settledPrefixes(SESSION_QUERY)) {
    clock += 300;
    const payload = await search({ query: prefix, scope: PURR });
    assert.equal(payload.remote.complete, true, prefix);
  }

  assert.equal(gh.recorded().length, 1, "ONE call for a 22-keystroke session");
  t.diagnostic(`complete repo scope: 22 settles -> ${gh.recorded().length} spawn`);
  assert.equal(
    graphqlBody(gh.recorded()[0]?.stdin).q,
    "is:pr is:open repo:faux-org/demo sort:updated-desc",
    "the prefetch is the scope with NO text — that is what makes it reusable",
  );
});

void test("rate budget: a 403 mid-session spends nothing more until resetAt", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  const prefixes = settledPrefixes(SESSION_QUERY);
  const RATE_LIMITED =
    "!error:HTTP 403: API rate limit exceeded for user ID 1234567. (https://api.github.com/graphql)";
  // Two healthy answers (the yours tier and the first text search), then the
  // 403 at settle 5, then healthy answers again — which must NOT be reached
  // until the clock passes resetAt.
  gh.respondWhen("search(query:$q", RESPONSE(1200));
  gh.respondWhen("search(query:$q", RESPONSE(1200));
  gh.respondWhen("search(query:$q", RESPONSE(1200));
  gh.respondWhen("search(query:$q", RESPONSE(1200));
  gh.respondWhen("search(query:$q", RATE_LIMITED);
  // The budget's free reset lookup, then plenty of healthy answers.
  gh.respond(
    ...Array.from({ length: 40 }, () => JSON.stringify({ resources: { graphql: { reset: 600 } } })),
  );
  for (let i = 0; i < 40; i++) gh.respondWhen("search(query:$q", RESPONSE(1200));

  let clock = 0;
  const budget = createGhBudget({ now: () => clock });
  const search = graphqlSearcher(budget, () => clock);

  const statuses: string[] = [];
  for (const prefix of prefixes) {
    clock += 300;
    statuses.push((await search({ query: prefix, scope: GLOBAL })).remote.status);
  }

  const limitedAt = statuses.indexOf("rate-limited");
  assert.notEqual(limitedAt, -1, `expected a rate-limited settle, got ${statuses.join(",")}`);
  const spawnsAtLimit = gh.recorded().length;
  assert.deepEqual(
    statuses.slice(limitedAt),
    statuses.slice(limitedAt).map(() => "rate-limited"),
    "every settle after the 403 is rate-limited — nothing pretends to search",
  );
  // resetAt is 600s (from the lookup); the whole rest of the session is inside
  // the closed window, so not one further spawn is allowed.
  assert.equal(
    gh.recorded().length,
    spawnsAtLimit,
    "ZERO spawns for the rest of the session — the retry storm is gone",
  );
  assert.ok(clock < 600_000, "the session really did stay inside the closed window");

  // One automatic retry once the window reopens.
  clock = 600_000;
  const retried = await search({ query: SESSION_QUERY, scope: GLOBAL });
  assert.equal(retried.remote.status, "ok");
  assert.equal(gh.recorded().length > spawnsAtLimit, true);
  t.diagnostic(
    `403 at settle ${limitedAt + 1}: ${spawnsAtLimit} spawns before, ` +
      `0 during the closed window (${prefixes.length - limitedAt - 1} refused settles), ` +
      `then ${gh.recorded().length - spawnsAtLimit} after resetAt`,
  );
});
