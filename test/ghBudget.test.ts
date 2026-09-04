import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyRateLimit, createGhBudget, type GhBucket } from "../src/ghBudget.ts";

/* -------------------------------------------------------- classifyRateLimit */

// Real `gh` stderr text, collected from the shapes documented in
// docs/superpowers/specs/2026-09-02-pr-browse-design.md §1.3.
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

void test("classifyRateLimit recognizes every gh rate-limit shape and nothing else", () => {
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
  const budget = createGhBudget({ now: () => 0 });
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

  // Buckets are independent: the REST search bucket is untouched by graphql.
  assert.deepEqual(budget.reserveFor("search", 1), { ok: true });
});

void test("a healthy report re-opens a bucket the reserve had closed", () => {
  const budget = createGhBudget({ now: () => 0 });
  budget.record("graphql", { remaining: 10, resetAt: "2026-09-02T01:00:00.000Z" });
  assert.equal(budget.reserveFor("graphql").ok, false);
  // The hour rolled over and the next successful call reported real headroom.
  budget.record("graphql", { remaining: 5000, resetAt: "2026-09-02T02:00:00.000Z" });
  assert.deepEqual(budget.reserveFor("graphql"), { ok: true });
});

/* ------------------------------------------------------ exhaustion until reset */

void test("an exhausted bucket refuses every call until the clock passes resetAt", async () => {
  let clock = Date.parse("2026-09-02T00:00:00.000Z");
  const lookups: GhBucket[] = [];
  const budget = createGhBudget({
    now: () => clock,
    lookupResetAt: async (bucket) => {
      lookups.push(bucket);
      return "2026-09-02T00:01:00.000Z";
    },
  });

  const verdict = await budget.noteFailure("search", REST_403);
  assert.deepEqual(verdict, { kind: "rate-limited", secondary: false });
  assert.deepEqual(lookups, ["search"], "one free `gh api rate_limit` lookup, for the REST bucket");
  assert.deepEqual(budget.snapshot("search"), {
    remaining: 0,
    resetAt: "2026-09-02T00:01:00.000Z",
    exhaustedUntil: "2026-09-02T00:01:00.000Z",
  });

  // No retry until then — this is what kills the storm: every keystroke inside
  // the closed window is refused locally instead of spawning another gh.
  for (let i = 0; i < 10; i++) {
    assert.deepEqual(budget.reserveFor("search"), {
      ok: false,
      reason: "rate-limited",
      resetAt: "2026-09-02T00:01:00.000Z",
    });
  }
  clock = Date.parse("2026-09-02T00:00:59.999Z");
  assert.equal(budget.reserveFor("search").ok, false);

  clock = Date.parse("2026-09-02T00:01:00.000Z");
  assert.deepEqual(budget.reserveFor("search"), { ok: true }, "one automatic retry at resetAt");
  assert.equal(budget.snapshot("search").exhaustedUntil, null);
});

void test("an in-band resetAt is preferred over a rate_limit lookup", async () => {
  let looked = false;
  const budget = createGhBudget({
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
  const budget = createGhBudget({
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
  const budget = createGhBudget({ now: () => clock, lookupResetAt: async () => null });
  await budget.noteFailure("search", REST_403);
  // Unknown reset must never mean "retry immediately".
  assert.equal(budget.reserveFor("search").ok, false);
  assert.equal(budget.snapshot("search").exhaustedUntil, "2026-09-02T00:01:00.000Z");
});

void test("noteFailure leaves a non-rate-limit failure spendable", async () => {
  const budget = createGhBudget({ now: () => 0, lookupResetAt: async () => null });
  assert.equal(await budget.noteFailure("graphql", "HTTP 422: Validation Failed"), null);
  assert.deepEqual(budget.reserveFor("graphql"), { ok: true });
  assert.equal(budget.snapshot("graphql").exhaustedUntil, null);
});

void test("markExhausted closes a bucket directly, and a stale resetAt expires at once", () => {
  let clock = Date.parse("2026-09-02T00:00:00.000Z");
  const budget = createGhBudget({ now: () => clock });
  budget.markExhausted("graphql", "2026-09-02T00:00:30.000Z");
  assert.equal(budget.reserveFor("graphql").ok, false);
  clock += 30_000;
  assert.deepEqual(budget.reserveFor("graphql"), { ok: true });
  // A resetAt already in the past is not an exhaustion at all.
  budget.markExhausted("graphql", "2026-09-01T00:00:00.000Z");
  assert.deepEqual(budget.reserveFor("graphql"), { ok: true });
});
