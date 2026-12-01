// Reach & routing query primitives (spec §7, §8.1, §11; AGENTS.md §6, ruling I3):
//   - `parseSsoHeader`: splits `;` directives, validates 1..20-digit org IDs on `partial-results`,
//     and flags invalid or empty `organizations=` tokens without dropping `partial-results`;
//   - `ssoAuthoriseUrl` & `isValidGitHubOrgLogin`: builds `${profile.web}/orgs/${login}/sso` only
//     on the fixed host for `/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/` logins (no token);
//   - `isSamlForbidden`: distinguishes SAML enforcement from OAuth App restrictions, permissions,
//     rate limits, and `NOT_FOUND`;
//   - `PR_ROUTING_QUERY`: selects `repository.visibility` and `... on Team { organization { login } slug }`;
//   - `RESERVE`: holds floors for `graphql` (200), `core` (100), and `search` (5).

import { test } from "node:test";
import assert from "node:assert/strict";

import { hostProfile, type HostProfile } from "../src/account/hostProfile.ts";
import { createGitHubBudget } from "../src/githubBudget.ts";
import {
  GitHubApiError,
  isSamlForbidden,
  isValidGitHubOrgLogin,
  parseSsoHeader,
  ssoAuthoriseUrl,
} from "../src/githubErrors.ts";
import { PR_ROUTING_QUERY } from "../src/prQueries.ts";

void test("parseSsoHeader accepts only 1..20-digit orgIds and flags invalid tokens without dropping partial-results", () => {
  assert.deepEqual(parseSsoHeader(null), { kind: "none" });
  assert.deepEqual(parseSsoHeader(""), { kind: "none" });
  assert.deepEqual(parseSsoHeader("   "), { kind: "none" });

  assert.deepEqual(
    parseSsoHeader("required; url=https://github.com/orgs/acme/sso?authorization_request=1"),
    { kind: "required" },
  );
  assert.deepEqual(parseSsoHeader("REQUIRED"), { kind: "required" });

  // 1-digit lower bound and 20-digit upper bound, case-insensitive directive, deduplicated in order.
  assert.deepEqual(parseSsoHeader("partial-results; organizations=1"), {
    kind: "partial-results",
    orgIds: ["1"],
    hasInvalidOrgId: false,
  });
  const twentyDigits = "12345678901234567890";
  assert.deepEqual(parseSsoHeader(`PARTIAL-RESULTS; Organizations=${twentyDigits},21667,21667;`), {
    kind: "partial-results",
    orgIds: [twentyDigits, "21667"],
    hasInvalidOrgId: false,
  });
  assert.deepEqual(parseSsoHeader('partial-results; organizations="21667,89012"'), {
    kind: "partial-results",
    orgIds: ["21667", "89012"],
    hasInvalidOrgId: false,
  });

  // Invalid tokens (21 digits, path traversal, non-digits, signs, spaces inside token, empty token)
  // are dropped from orgIds, flag hasInvalidOrgId: true, and keep kind: "partial-results".
  const twentyOneDigits = "123456789012345678901";
  assert.deepEqual(
    parseSsoHeader(
      `partial-results; organizations=21667,${twentyOneDigits},../evil,12/34,acme,-5,+5,0x10,12 34,,42`,
    ),
    {
      kind: "partial-results",
      orgIds: ["21667", "42"],
      hasInvalidOrgId: true,
    },
  );
  assert.deepEqual(parseSsoHeader("partial-results; organizations=bad-id"), {
    kind: "partial-results",
    orgIds: [],
    hasInvalidOrgId: true,
  });

  // Empty or missing `organizations=` keeps partial-results and flags hasInvalidOrgId: true.
  assert.deepEqual(parseSsoHeader("partial-results; organizations="), {
    kind: "partial-results",
    orgIds: [],
    hasInvalidOrgId: true,
  });
  assert.deepEqual(parseSsoHeader('partial-results; organizations=""'), {
    kind: "partial-results",
    orgIds: [],
    hasInvalidOrgId: true,
  });
  assert.deepEqual(parseSsoHeader("partial-results"), {
    kind: "partial-results",
    orgIds: [],
    hasInvalidOrgId: true,
  });

  // Unrecognised non-empty values return unknown.
  assert.deepEqual(parseSsoHeader("enforced; organizations=21667"), { kind: "unknown" });
  assert.deepEqual(parseSsoHeader("something-else"), { kind: "unknown" });
  assert.deepEqual(parseSsoHeader(";;;"), { kind: "unknown" });
});

void test("ssoAuthoriseUrl builds ${web}/orgs/<login>/sso for valid logins across hosts and returns null for null or malformed logins", () => {
  const dotcom = hostProfile("github.com");
  const tenant = hostProfile("corp.ghe.com");
  const ghes = hostProfile("git.internal.example:8443");

  assert.equal(ssoAuthoriseUrl(dotcom, "acme"), "https://github.com/orgs/acme/sso");
  assert.equal(ssoAuthoriseUrl(dotcom, "a"), "https://github.com/orgs/a/sso");
  assert.equal(ssoAuthoriseUrl(dotcom, "Org-99"), "https://github.com/orgs/Org-99/sso");
  assert.equal(ssoAuthoriseUrl(tenant, "acme"), "https://corp.ghe.com/orgs/acme/sso");
  assert.equal(ssoAuthoriseUrl(ghes, "acme"), "https://git.internal.example:8443/orgs/acme/sso");

  // Exact 39-char GitHub login maximum succeeds; 40 chars fails.
  const login39 = `A${"b1-".repeat(12)}z9`;
  assert.equal(login39.length, 39);
  assert.equal(isValidGitHubOrgLogin(login39), true);
  assert.equal(ssoAuthoriseUrl(dotcom, login39), `https://github.com/orgs/${login39}/sso`);

  const login40 = `${login39}x`;
  assert.equal(login40.length, 40);
  assert.equal(isValidGitHubOrgLogin(login40), false);
  assert.equal(ssoAuthoriseUrl(dotcom, login40), null);

  // Null, undefined, non-strings, and malformed / traversal / URL-injection logins fail.
  assert.equal(ssoAuthoriseUrl(dotcom, null), null);
  assert.equal(ssoAuthoriseUrl(dotcom, undefined), null);
  for (const bad of [
    "",
    "-acme",
    "-",
    "..",
    "a..b",
    "acme.corp",
    "acme_corp",
    "acme/evil",
    "acme\\evil",
    "acme%2fevil",
    "acme?redirect=https://evil.example",
    "acme#frag",
    "user@acme",
    "acme:80",
    " acme",
    "acme ",
    "ac me",
    "acme\n",
  ]) {
    assert.equal(
      isValidGitHubOrgLogin(bad),
      false,
      `expected invalid login: ${JSON.stringify(bad)}`,
    );
    assert.equal(
      ssoAuthoriseUrl(dotcom, bad),
      null,
      `expected null URL for: ${JSON.stringify(bad)}`,
    );
  }
  for (const nonString of [null, undefined, 42, {}, ["acme"]] as unknown[]) {
    assert.equal(isValidGitHubOrgLogin(nonString), false);
  }

  // Unsafe HostProfile.web (non-https or userinfo) is refused too (AGENTS.md §6).
  const httpProfile: HostProfile = { ...dotcom, web: "http://github.com" };
  const userinfoProfile: HostProfile = { ...dotcom, web: "https://token@github.com" };
  assert.equal(ssoAuthoriseUrl(httpProfile, "acme"), null);
  assert.equal(ssoAuthoriseUrl(userinfoProfile, "acme"), null);
});

void test("isSamlForbidden detects GraphQL and HTTP 403 SAML errors without misclassifying restrictions or NOT_FOUND", () => {
  const graphqlSaml = new GitHubApiError("SAML protected", {
    status: 200,
    headers: new Headers({ "x-github-sso": "partial-results; organizations=21667" }),
    body: { data: { repository: null } },
    errors: [
      {
        type: "FORBIDDEN",
        path: ["repository"],
        message:
          "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.",
      },
    ],
  });
  assert.equal(isSamlForbidden(graphqlSaml), true);

  const graphqlSamlNoHeader = new GitHubApiError("SAML protected", {
    status: 200,
    headers: new Headers(),
    body: { data: { repository: null } },
    errors: [
      {
        type: "FORBIDDEN",
        path: ["repository"],
        message:
          "Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization.",
      },
    ],
  });
  assert.equal(isSamlForbidden(graphqlSamlNoHeader), true);

  const restSaml = new GitHubApiError("Forbidden", {
    status: 403,
    headers: new Headers({
      "x-github-sso": "required; url=https://github.com/orgs/acme/sso?authorization_request=1",
    }),
    body: { message: "Resource protected by organization SAML enforcement." },
  });
  assert.equal(isSamlForbidden(restSaml), true);

  // OAuth App access restrictions are NOT SAML, even if viewer also has partial-results from another org.
  const oauthRestricted = new GitHubApiError("OAuth restricted", {
    status: 200,
    headers: new Headers({ "x-github-sso": "partial-results; organizations=21667" }),
    body: { data: { repository: null } },
    errors: [
      {
        type: "FORBIDDEN",
        path: ["repository"],
        message:
          "Although you appear to have the correct authorization credentials, the `acme` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is limited.",
      },
    ],
  });
  assert.equal(isSamlForbidden(oauthRestricted), false);

  // NOT_FOUND is NOT SAML, even with a partial-results header.
  const notFoundWithPartial = new GitHubApiError("Not found", {
    status: 200,
    headers: new Headers({ "x-github-sso": "partial-results; organizations=21667" }),
    body: { data: { repository: null } },
    errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve repository." }],
  });
  assert.equal(isSamlForbidden(notFoundWithPartial), false);

  // Integration permission error, IP allow-list FORBIDDEN (even with an unrelated partial-results
  // or required SSO header on a 200 GraphQL response), and primary rate limit are NOT SAML.
  const integrationForbidden = new GitHubApiError("Forbidden", {
    status: 200,
    headers: new Headers({ "x-github-sso": "partial-results; organizations=21667" }),
    body: null,
    errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
  });
  assert.equal(isSamlForbidden(integrationForbidden), false);

  const ipAllowListWithPartialSso = new GitHubApiError("IP allow list", {
    status: 200,
    headers: new Headers({ "x-github-sso": "partial-results; organizations=21667" }),
    body: { data: { repository: null } },
    errors: [
      {
        type: "FORBIDDEN",
        path: ["repository"],
        message:
          "Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and 203.0.113.5 is not permitted to access this resource.",
      },
    ],
  });
  assert.equal(isSamlForbidden(ipAllowListWithPartialSso), false);

  const rateLimited = new GitHubApiError("Rate limit", {
    status: 403,
    headers: new Headers({ "x-ratelimit-remaining": "0" }),
    body: { message: "API rate limit exceeded" },
  });
  assert.equal(isSamlForbidden(rateLimited), false);
});

void test("PR_ROUTING_QUERY selects repository visibility and Team organization login + slug", () => {
  assert.match(PR_ROUTING_QUERY, /\bvisibility\b/);
  assert.match(PR_ROUTING_QUERY, /\bviewerPermission\b/);
  assert.match(
    PR_ROUTING_QUERY,
    /\.\.\.\s*on\s+Team\s*\{\s*organization\s*\{\s*login\s*\}\s*slug\s*\}/,
  );
});

void test("budget reserveFor enforces floors for core (100) and search (5) alongside graphql (200)", () => {
  const budget = createGitHubBudget({ now: () => 0 });
  const resetAt = "2026-09-02T01:00:00.000Z";

  // Unknown buckets start spendable before GitHub reports.
  assert.deepEqual(budget.reserveFor("graphql", 1), { ok: true });
  assert.deepEqual(budget.reserveFor("core", 1), { ok: true });
  assert.deepEqual(budget.reserveFor("search", 1), { ok: true });

  // core floor = 100: 101 grants (decrementing to 100), 100 refuses.
  budget.record("core", { remaining: 101, resetAt });
  assert.deepEqual(budget.reserveFor("core", 1), { ok: true });
  assert.equal(budget.snapshot("core").remaining, 100);
  assert.deepEqual(budget.reserveFor("core", 1), { ok: false, reason: "budget", resetAt });

  // search floor = 5: 6 grants (decrementing to 5), 5 refuses.
  budget.record("search", { remaining: 6, resetAt });
  assert.deepEqual(budget.reserveFor("search", 1), { ok: true });
  assert.equal(budget.snapshot("search").remaining, 5);
  assert.deepEqual(budget.reserveFor("search", 1), { ok: false, reason: "budget", resetAt });

  // graphql floor = 200: 201 grants (decrementing to 200), 200 refuses, independent of core/search.
  budget.record("graphql", { remaining: 201, resetAt });
  assert.deepEqual(budget.reserveFor("graphql", 1), { ok: true });
  assert.equal(budget.snapshot("graphql").remaining, 200);
  assert.deepEqual(budget.reserveFor("graphql", 1), { ok: false, reason: "budget", resetAt });

  // Exhaustion clearing respects each bucket's reserve floor too (must strictly exceed floor).
  budget.markExhausted("core", resetAt);
  budget.recordHeaders(
    "core",
    new Headers({ "x-ratelimit-resource": "core", "x-ratelimit-remaining": "100" }),
    1,
  );
  assert.equal(budget.reserveFor("core", 1).ok, false, "100 does not clear core exhaustion");
  budget.recordHeaders(
    "core",
    new Headers({ "x-ratelimit-resource": "core", "x-ratelimit-remaining": "101" }),
    1,
  );
  assert.deepEqual(budget.reserveFor("core", 1), { ok: true });

  budget.markExhausted("search", resetAt);
  budget.recordHeaders(
    "search",
    new Headers({ "x-ratelimit-resource": "search", "x-ratelimit-remaining": "5" }),
    1,
  );
  assert.equal(budget.reserveFor("search", 1).ok, false, "5 does not clear search exhaustion");
  budget.recordHeaders(
    "search",
    new Headers({ "x-ratelimit-resource": "search", "x-ratelimit-remaining": "6" }),
    1,
  );
  assert.deepEqual(budget.reserveFor("search", 1), { ok: true });

  // Low-limit host (`limit <= 100`): effective floor is `min(floor, floor(limit / 2))` so
  // `reserveFor("core")` does not refuse forever when the host's entire core window is <= 100.
  const lowLimit = createGitHubBudget({ now: () => 0 });
  lowLimit.recordHeaders(
    "core",
    new Headers({
      "x-ratelimit-resource": "core",
      "x-ratelimit-limit": "100",
      "x-ratelimit-remaining": "51",
      "x-ratelimit-reset": "1788310800",
    }),
    1,
  );
  assert.deepEqual(lowLimit.reserveFor("core", 1), { ok: true });
  assert.equal(lowLimit.snapshot("core").remaining, 50);
  assert.equal(lowLimit.reserveFor("core", 1).ok, false, "50 remaining hits min(100, 100/2) = 50");

  // Exhaustion clearing on a low-limit host (limit = 60 -> floor = 30) clears above 30, not 100.
  lowLimit.markExhausted("core", resetAt);
  lowLimit.recordHeaders(
    "core",
    new Headers({
      "x-ratelimit-resource": "core",
      "x-ratelimit-limit": "60",
      "x-ratelimit-remaining": "30",
    }),
    1,
  );
  assert.equal(lowLimit.reserveFor("core", 1).ok, false, "30 does not clear limit=60 exhaustion");
  lowLimit.recordHeaders(
    "core",
    new Headers({
      "x-ratelimit-resource": "core",
      "x-ratelimit-limit": "60",
      "x-ratelimit-remaining": "31",
    }),
    1,
  );
  assert.deepEqual(lowLimit.reserveFor("core", 1), { ok: true });

  // Standard 5000-limit host keeps the full 100 floor (`min(100, 2500) = 100`).
  const standardLimit = createGitHubBudget({ now: () => 0 });
  standardLimit.recordHeaders(
    "core",
    new Headers({
      "x-ratelimit-resource": "core",
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "100",
      "x-ratelimit-reset": "1788310800",
    }),
    1,
  );
  assert.equal(standardLimit.reserveFor("core", 1).ok, false);
});
