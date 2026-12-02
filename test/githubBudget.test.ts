import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyRateLimit, createGitHubBudget, type GitHubBucket } from "../src/githubBudget.ts";
import { GitHubApiError } from "../src/githubErrors.ts";

void test("core exhausted from headers leaves graphql usable", () => {
  const budget = createGitHubBudget({ now: () => 0 });

  const coreHeaders = new Headers({
    "x-ratelimit-resource": "core",
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": "1700000060",
  });
  budget.recordHeaders("core", coreHeaders, 1);

  assert.equal(budget.reserveFor("core").ok, false, "core is exhausted");
  assert.equal(budget.reserveFor("graphql").ok, true, "graphql is still spendable");
  assert.equal(budget.snapshot("core").remaining, 0);
  assert.equal(budget.snapshot("graphql").remaining, null);

  const gqlHeaders = new Headers({
    "x-ratelimit-resource": "graphql",
    "x-ratelimit-remaining": "4500",
    "x-ratelimit-reset": "1700003600",
  });
  budget.recordHeaders("graphql", gqlHeaders, 1);

  assert.equal(budget.reserveFor("graphql").ok, true);
  assert.equal(budget.snapshot("graphql").remaining, 4499);
  assert.equal(budget.reserveFor("core").ok, false);
});

void test("secondary retry-after: 60 blocks all buckets 60 s and a later recordHeaders(remaining 4000) does not clear it", () => {
  let clock = 10_000;
  const budget = createGitHubBudget({ now: () => clock });

  const secondaryHeaders = new Headers({
    "retry-after": "60",
  });
  budget.recordHeaders(null, secondaryHeaders, 1, 429);

  const expectedDeadline = new Date(10_000 + 60_000).toISOString();
  assert.deepEqual(budget.reserveFor("graphql"), {
    ok: false,
    reason: "rate-limited",
    resetAt: expectedDeadline,
  });
  assert.deepEqual(budget.reserveFor("core"), {
    ok: false,
    reason: "rate-limited",
    resetAt: expectedDeadline,
  });
  assert.deepEqual(budget.reserveFor("search"), {
    ok: false,
    reason: "rate-limited",
    resetAt: expectedDeadline,
  });
  assert.equal(budget.snapshot("graphql").exhaustedUntil, expectedDeadline);
  assert.equal(budget.snapshot("core").exhaustedUntil, expectedDeadline);

  // A healthy primary record does NOT clear secondary cooldown
  const healthyHeaders = new Headers({
    "x-ratelimit-resource": "graphql",
    "x-ratelimit-remaining": "4000",
    "x-ratelimit-reset": "1700003600",
  });
  budget.recordHeaders("graphql", healthyHeaders, 1);

  assert.equal(budget.snapshot("graphql").remaining, 4000);
  assert.deepEqual(budget.reserveFor("graphql"), {
    ok: false,
    reason: "rate-limited",
    resetAt: expectedDeadline,
  });
  assert.deepEqual(budget.reserveFor("core"), {
    ok: false,
    reason: "rate-limited",
    resetAt: expectedDeadline,
  });

  // Once 60s passes, the secondary limit expires and graphql is usable
  clock = 10_000 + 60_000;
  assert.deepEqual(budget.reserveFor("graphql"), { ok: true });
  assert.equal(budget.snapshot("graphql").exhaustedUntil, null);
  assert.equal(budget.snapshot("graphql").remaining, 3999);
});

void test("stale generation is ignored", async () => {
  const budget = createGitHubBudget({ now: () => 0 });
  budget.resetForGeneration(2);

  // Stale recordHeaders at generation 1 is ignored
  budget.recordHeaders(
    "core",
    new Headers({
      "x-ratelimit-resource": "core",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1700000060",
    }),
    1,
  );
  assert.equal(budget.snapshot("core").remaining, null);
  assert.equal(budget.reserveFor("core").ok, true);

  // Stale noteApiFailure at generation 1 is ignored
  const apiError = new GitHubApiError("Rate limit", {
    status: 403,
    headers: new Headers({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1700000060",
      "x-ratelimit-resource": "graphql",
    }),
    body: { message: "API rate limit exceeded" },
  });
  const verdict = await budget.noteApiFailure(apiError, 1);
  assert.equal(verdict, null);
  assert.equal(budget.snapshot("graphql").exhaustedUntil, null);
  assert.equal(budget.reserveFor("graphql").ok, true);

  // Stale legacy record at generation 1 is ignored
  budget.record("graphql", { remaining: 50, resetAt: "2026-09-02T01:00:00Z" }, 1);
  assert.equal(budget.snapshot("graphql").remaining, null);

  // Stale markExhausted at generation 1 is ignored
  budget.markExhausted("graphql", "2026-09-02T01:00:00Z", 1);
  assert.equal(budget.snapshot("graphql").exhaustedUntil, null);

  // Stale noteFailure at generation 1 is ignored
  const failVerdict = await budget.noteFailure(
    "graphql",
    "HTTP 403: API rate limit exceeded",
    undefined,
    1,
  );
  assert.equal(failVerdict, null);
  assert.equal(budget.snapshot("graphql").exhaustedUntil, null);

  // Legacy caller passing no generation is treated as current
  budget.record("graphql", { remaining: 4000, resetAt: "2026-09-02T01:00:00Z" });
  assert.equal(budget.snapshot("graphql").remaining, 4000);
});

void test("resetForGeneration clears all buckets to unknown and resets secondary cooldown", () => {
  let clock = 1_000;
  const budget = createGitHubBudget({ now: () => clock });
  budget.resetForGeneration(1);

  budget.recordHeaders(
    "core",
    new Headers({
      "x-ratelimit-resource": "core",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1700000060",
    }),
    1,
  );
  budget.recordHeaders(
    "graphql",
    new Headers({
      "x-ratelimit-resource": "graphql",
      "x-ratelimit-remaining": "3000",
      "x-ratelimit-reset": "1700003600",
    }),
    1,
  );
  budget.recordHeaders(null, new Headers({ "retry-after": "60" }), 1, 429);

  assert.equal(budget.reserveFor("graphql").ok, false);
  assert.equal(budget.reserveFor("core").ok, false);

  // Generation bump resets everything to unknown
  budget.resetForGeneration(2);

  assert.deepEqual(budget.snapshot("graphql"), {
    remaining: null,
    resetAt: null,
    exhaustedUntil: null,
  });
  assert.deepEqual(budget.snapshot("core"), {
    remaining: null,
    resetAt: null,
    exhaustedUntil: null,
  });
  assert.deepEqual(budget.reserveFor("graphql"), { ok: true });
  assert.deepEqual(budget.reserveFor("core"), { ok: true });

  // Calling resetForGeneration with the same generation is a no-op
  budget.record("graphql", { remaining: 5000, resetAt: "2026-09-02T01:00:00Z" }, 2);
  budget.resetForGeneration(2);
  assert.equal(budget.snapshot("graphql").remaining, 5000, "same generation reset is a no-op");

  // Calling resetForGeneration with a stale generation is ignored
  budget.resetForGeneration(1);
  assert.equal(budget.snapshot("graphql").remaining, 5000);
});

void test("recordHeaders ignores retry-after for non-403/429 responses", () => {
  const budget = createGitHubBudget({ now: () => 0 });
  const headers = new Headers({ "retry-after": "60" });
  budget.recordHeaders(null, headers, 1, 200);
  assert.equal(budget.reserveFor("graphql").ok, true);
  assert.equal(budget.snapshot("graphql").exhaustedUntil, null);
});

void test("noteApiFailure classifies primary and secondary errors and enforces exhaustion", async () => {
  let clock = 10_000;
  const lookups: GitHubBucket[] = [];
  const budget = createGitHubBudget({
    now: () => clock,
    lookupResetAt: async (b) => {
      lookups.push(b);
      return "1970-01-01T00:02:00.000Z";
    },
  });

  // Secondary rate limit error (status 429 with retry-after)
  const secondaryError = new GitHubApiError("Too Many Requests", {
    status: 429,
    headers: new Headers({ "retry-after": "45" }),
    body: { message: "You have exceeded a secondary rate limit." },
  });
  const secVerdict = await budget.noteApiFailure(secondaryError, 1);
  assert.deepEqual(secVerdict, { kind: "secondary", retryAfterMs: 45_000 });
  assert.equal(budget.reserveFor("graphql").ok, false);
  assert.equal(budget.reserveFor("core").ok, false);
  assert.equal(budget.snapshot("graphql").exhaustedUntil, new Date(10_000 + 45_000).toISOString());

  // Primary rate limit error for search (status 403, remaining 0)
  clock = 10_000 + 45_000; // pass secondary cooldown
  const primaryError = new GitHubApiError("Rate limit", {
    status: 403,
    headers: new Headers({
      "x-ratelimit-resource": "search",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1700000000",
    }),
    body: { message: "API rate limit exceeded" },
  });
  const primVerdict = await budget.noteApiFailure(primaryError, 1);
  assert.deepEqual(primVerdict, {
    kind: "primary",
    resetAt: 1700000000 * 1000,
    resource: "search",
  });
  assert.equal(budget.reserveFor("search").ok, false);
  assert.equal(budget.reserveFor("graphql").ok, true);
});

void test("createGitHubBudget accepts transport or lookupResetAt", async () => {
  let looked = false;
  const budget = createGitHubBudget({
    lookupResetAt: async () => {
      looked = true;
      return "2026-09-02T09:00:00.000Z";
    },
  });
  const apiError = new GitHubApiError("Rate limit", {
    status: 403,
    headers: new Headers({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-resource": "core",
    }),
    body: { message: "API rate limit exceeded" },
  });
  await budget.noteApiFailure(apiError, 1);
  assert.equal(looked, true);
});

void test("classifyRateLimit works on both strings and GitHubApiError", () => {
  const verdictStr = classifyRateLimit("HTTP 403: API rate limit exceeded");
  assert.deepEqual(verdictStr, { kind: "rate-limited", secondary: false });

  const apiError = new GitHubApiError("Rate limit", {
    status: 403,
    headers: new Headers({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-resource": "core",
    }),
    body: { message: "API rate limit exceeded" },
  });
  const verdictErr = classifyRateLimit(apiError);
  assert.deepEqual(verdictErr, {
    kind: "primary",
    resetAt: null,
    resource: "core",
  });
});

/* -------------------------------------------------------- legacy classifyRateLimit */

const REST_403 =
  "HTTP 403: API rate limit exceeded for user ID 1234567. If you reach out to " +
  "GitHub Support for help, please include the request ID ABCD:1234. " +
  "(https://api.github.com/search/issues?q=is%3Apr+purr)";
const SECONDARY_403 =
  "HTTP 403: You have exceeded a secondary rate limit. Please wait a few " +
  "minutes before you try again. (https://api.github.com/search/issues?q=x)";
const GRAPHQL_LIMIT = "gh: API rate limit exceeded for user ID 1234567.";
const GRAPHQL_TYPED = "GraphQL: API rate limit exceeded (type: RATE_LIMITED)";
const ABUSE = "You have triggered an abuse detection mechanism. Please wait a few minutes.";

void test("classifyRateLimit recognizes every rate-limit shape and nothing else", () => {
  assert.deepEqual(classifyRateLimit(REST_403), { kind: "rate-limited", secondary: false });
  assert.deepEqual(classifyRateLimit(SECONDARY_403), { kind: "rate-limited", secondary: true });
  assert.deepEqual(classifyRateLimit(GRAPHQL_LIMIT), { kind: "rate-limited", secondary: false });
  assert.deepEqual(classifyRateLimit(GRAPHQL_TYPED), { kind: "rate-limited", secondary: false });
  assert.deepEqual(classifyRateLimit(ABUSE), { kind: "rate-limited", secondary: true });

  // Failures that are NOT rate limits: they must stay retryable errors.
  assert.equal(classifyRateLimit("HTTP 422: Validation Failed"), null);
  assert.equal(
    classifyRateLimit("gh: Could not resolve to a Repository with the name 'x/y'."),
    null,
  );
  assert.equal(
    classifyRateLimit('Post "https://api.github.com/graphql": dial tcp: lookup api.github.com'),
    null,
  );
  assert.equal(
    classifyRateLimit("HTTP 403: Resource not accessible by personal access token"),
    null,
  );
  assert.equal(classifyRateLimit(""), null);
});

/* -------------------------------------------------------------- reserve gate */

void test("reserveFor spends against GitHub's reported remaining and holds a reserve", () => {
  const budget = createGitHubBudget({ now: () => 0 });
  // Unknown budget is spendable — purr must not refuse before GitHub has spoken.
  assert.deepEqual(budget.reserveFor("graphql", 1), { ok: true });
  assert.equal(budget.snapshot("graphql").remaining, null);

  budget.record("graphql", { remaining: 4898, resetAt: "2026-09-02T01:00:00.000Z" });
  assert.deepEqual(budget.reserveFor("graphql", 1), { ok: true });
  assert.equal(
    budget.snapshot("graphql").remaining,
    4897,
    "a grant decrements optimistically, so concurrent in-flight calls are counted",
  );

  // The reserve is 200 graphql points: 201 remaining still grants a 1-pointer…
  budget.record("graphql", { remaining: 201, resetAt: "2026-09-02T01:00:00.000Z" });
  assert.deepEqual(budget.reserveFor("graphql", 1), { ok: true });
  // …and now, at 200, it does not.
  assert.deepEqual(budget.reserveFor("graphql", 1), {
    ok: false,
    reason: "budget",
    resetAt: "2026-09-02T01:00:00.000Z",
  });

  // A big-ticket call is refused earlier than a cheap one.
  budget.record("graphql", { remaining: 210, resetAt: "2026-09-02T01:00:00.000Z" });
  assert.deepEqual(budget.reserveFor("graphql", 1), { ok: true });
  assert.equal(budget.reserveFor("graphql", 50).ok, false);
});

void test("a healthy report re-opens a bucket the reserve had closed", () => {
  const budget = createGitHubBudget({ now: () => 0 });
  budget.record("graphql", { remaining: 10, resetAt: "2026-09-02T01:00:00.000Z" });
  assert.equal(budget.reserveFor("graphql").ok, false);
  // The hour rolled over and the next successful call reported real headroom.
  budget.record("graphql", { remaining: 5000, resetAt: "2026-09-02T02:00:00.000Z" });
  assert.deepEqual(budget.reserveFor("graphql"), { ok: true });
});

/* ------------------------------------------------------ exhaustion until reset */

void test("an exhausted bucket refuses every call until the clock passes resetAt", async () => {
  let clock = Date.parse("2026-09-02T00:00:00.000Z");
  const lookups: GitHubBucket[] = [];
  const budget = createGitHubBudget({
    now: () => clock,
    lookupResetAt: async (bucket) => {
      lookups.push(bucket);
      return "2026-09-02T00:01:00.000Z";
    },
  });

  const verdict = await budget.noteFailure("graphql", REST_403);
  assert.deepEqual(verdict, { kind: "rate-limited", secondary: false });
  assert.deepEqual(lookups, ["graphql"], "one free rate_limit lookup");
  assert.deepEqual(budget.snapshot("graphql"), {
    remaining: 0,
    resetAt: "2026-09-02T00:01:00.000Z",
    exhaustedUntil: "2026-09-02T00:01:00.000Z",
  });

  // No retry until then — this is what kills the storm: every keystroke inside
  // the closed window is refused locally instead of sending another request.
  for (let i = 0; i < 10; i++) {
    assert.deepEqual(budget.reserveFor("graphql"), {
      ok: false,
      reason: "rate-limited",
      resetAt: "2026-09-02T00:01:00.000Z",
    });
  }
  clock = Date.parse("2026-09-02T00:00:59.999Z");
  assert.equal(budget.reserveFor("graphql").ok, false);

  clock = Date.parse("2026-09-02T00:01:00.000Z");
  assert.deepEqual(budget.reserveFor("graphql"), { ok: true }, "one automatic retry at resetAt");
  assert.equal(budget.snapshot("graphql").exhaustedUntil, null);
});

void test("an in-band resetAt is preferred over a rate_limit lookup", async () => {
  let looked = false;
  const budget = createGitHubBudget({
    now: () => 0,
    lookupResetAt: async () => {
      looked = true;
      return "2026-09-02T09:00:00.000Z";
    },
  });
  // GraphQL errors can still carry `rateLimit { resetAt }` in the same
  // response; spending a second call to learn what we were just told is waste.
  await budget.noteFailure("graphql", GRAPHQL_LIMIT, "2026-09-02T00:30:00.000Z");
  assert.equal(looked, false);
  assert.equal(budget.snapshot("graphql").resetAt, "2026-09-02T00:30:00.000Z");
});

void test("a secondary limit backs off a fixed minute without any lookup", async () => {
  let looked = false;
  const clock = Date.parse("2026-09-02T00:00:00.000Z");
  const budget = createGitHubBudget({
    now: () => clock,
    lookupResetAt: async () => {
      looked = true;
      return "2026-09-02T09:00:00.000Z";
    },
  });
  const verdict = await budget.noteFailure("graphql", SECONDARY_403);
  assert.deepEqual(verdict, { kind: "rate-limited", secondary: true });
  assert.equal(looked, false, "rate_limit reports the PRIMARY window — it would mislead here");
  assert.equal(budget.snapshot("graphql").exhaustedUntil, "2026-09-02T00:01:00.000Z");
});

void test("a lookup that fails still closes the bucket for a bounded window", async () => {
  const clock = Date.parse("2026-09-02T00:00:00.000Z");
  const budget = createGitHubBudget({ now: () => clock, lookupResetAt: async () => null });
  await budget.noteFailure("graphql", REST_403);
  // Unknown reset must never mean "retry immediately".
  assert.equal(budget.reserveFor("graphql").ok, false);
  assert.equal(budget.snapshot("graphql").exhaustedUntil, "2026-09-02T00:01:00.000Z");
});

void test("noteFailure leaves a non-rate-limit failure spendable", async () => {
  const budget = createGitHubBudget({ now: () => 0, lookupResetAt: async () => null });
  assert.equal(await budget.noteFailure("graphql", "HTTP 422: Validation Failed"), null);
  assert.deepEqual(budget.reserveFor("graphql"), { ok: true });
  assert.equal(budget.snapshot("graphql").exhaustedUntil, null);
});

void test("markExhausted closes a bucket directly, and a stale resetAt expires at once", () => {
  let clock = Date.parse("2026-09-02T00:00:00.000Z");
  const budget = createGitHubBudget({ now: () => clock });
  budget.markExhausted("graphql", "2026-09-02T00:00:30.000Z");
  assert.equal(budget.reserveFor("graphql").ok, false);
  clock += 30_000;
  assert.deepEqual(budget.reserveFor("graphql"), { ok: true });
  // A resetAt already in the past is not an exhaustion at all.
  budget.markExhausted("graphql", "2026-09-01T00:00:00.000Z");
  assert.deepEqual(budget.reserveFor("graphql"), { ok: true });
});

void test("a remaining count below the reserve stops refusing work once its reset time has passed", () => {
  let clock = Date.parse("2026-11-30T10:00:00.000Z");
  const budget = createGitHubBudget({ now: () => clock });
  budget.record("search", { remaining: 4, resetAt: "2026-11-30T10:01:00.000Z" });
  budget.record("core", { remaining: 99, resetAt: "2026-11-30T10:01:00.000Z" });
  assert.equal(budget.reserveFor("search").ok, false);
  assert.equal(budget.reserveFor("core").ok, false);

  clock = Date.parse("2026-11-30T10:01:00.000Z");
  assert.equal(budget.reserveFor("search").ok, true);
  assert.equal(budget.reserveFor("core").ok, true);
  assert.equal(budget.snapshot("search").remaining, null);
});

void test("a window that has reset does not lift a secondary-limit cooldown", () => {
  let clock = 0;
  const budget = createGitHubBudget({ now: () => clock });
  budget.record("core", { remaining: 50, resetAt: new Date(30_000).toISOString() });
  budget.recordHeaders(null, new Headers({ "retry-after": "120" }), 1, 429);
  clock = 60_000;
  assert.equal(budget.reserveFor("core").ok, false);
});

void test("a refusal names the deadline the budget enforces: the later of two secondary limits", () => {
  let clock = 1_000_000;
  const budget = createGitHubBudget({ now: () => clock });
  budget.recordHeaders("core", new Headers({ "retry-after": "120" }), 1, 429);
  budget.recordHeaders("core", new Headers({ "retry-after": "5" }), 1, 429);
  const refusal = budget.reserveFor("core", 1);
  assert.equal(refusal.ok, false);
  assert.equal(refusal.ok ? null : refusal.resetAt, new Date(1_000_000 + 120_000).toISOString());
  assert.equal(budget.snapshot("core").exhaustedUntil, new Date(1_000_000 + 120_000).toISOString());
  clock += 121_000;
  assert.equal(budget.reserveFor("core", 1).ok, true);
});

void test("a refusal names the fallback minute, not an older window's reset, when GitHub names none", () => {
  const clock = 1_000_000;
  const budget = createGitHubBudget({ now: () => clock });
  // A healthy answer first records a reset an hour away…
  const hourAway = Math.floor((clock + 3_600_000) / 1000);
  budget.recordHeaders(
    "core",
    new Headers({ "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(hourAway) }),
    1,
    200,
  );
  // …then an exhausted one names no reset: the budget refuses for a minute.
  budget.recordHeaders("core", new Headers({ "x-ratelimit-remaining": "0" }), 1, 403);
  const refusal = budget.reserveFor("core", 1);
  assert.equal(refusal.ok ? null : refusal.resetAt, new Date(clock + 60_000).toISOString());
});

void test("a low balance GitHub named no reset for refuses for a bounded time, not for good", () => {
  let clock = 1_000_000;
  const budget = createGitHubBudget({ now: () => clock });
  budget.recordHeaders("core", new Headers({ "x-ratelimit-remaining": "50" }), 1, 200);
  assert.equal(budget.reserveFor("core", 1).ok, false, "below the reserve");
  clock += 61_000;
  assert.equal(
    budget.reserveFor("core", 1).ok,
    true,
    "the reading lapsed after the fallback minute",
  );
  // A fresh low reading, again with no reset, holds for a fresh minute.
  budget.recordHeaders("core", new Headers({ "x-ratelimit-remaining": "50" }), 1, 200);
  assert.equal(budget.reserveFor("core", 1).ok, false, "the fresh reading counts");
});

void test("a secondary cooldown over a balance below the reserve names the reserve's later deadline", () => {
  const clock = 1_000_000;
  const budget = createGitHubBudget({ now: () => clock });
  const reset = Math.floor((clock + 120_000) / 1000);
  budget.recordHeaders(
    "core",
    new Headers({ "x-ratelimit-remaining": "1", "x-ratelimit-reset": String(reset) }),
    1,
    200,
  );
  budget.recordHeaders("core", new Headers({ "retry-after": "1" }), 1, 429);
  const refusal = budget.reserveFor("core", 1);
  assert.equal(refusal.ok ? null : refusal.resetAt, new Date(reset * 1000).toISOString());
});
