import { test } from "node:test";
import assert from "node:assert/strict";

import { RateLimitedError } from "../src/github.ts";
import {
  apiErrorFrom,
  classifyRateLimit,
  describeGitHubFailure,
  GitHubAbortError,
  GitHubApiError,
  GitHubNetworkError,
  GitHubTimeoutError,
  isNotFoundOrInaccessible,
  isUnauthorized,
  orgRestriction,
  ssoUrl,
  toRateLimitedError,
} from "../src/githubErrors.ts";
import { isGitNetworkErrorText } from "../src/git.ts";

void test("error classes instantiate with expected properties", () => {
  const netErr = new GitHubNetworkError("network down");
  assert.ok(netErr instanceof Error);
  assert.ok(netErr instanceof GitHubNetworkError);
  assert.equal(netErr.name, "GitHubNetworkError");
  assert.equal(netErr.message, "network down");

  const abortErr = new GitHubAbortError("aborted");
  assert.ok(abortErr instanceof Error);
  assert.ok(abortErr instanceof GitHubAbortError);
  assert.equal(abortErr.name, "GitHubAbortError");

  const timeoutErr = new GitHubTimeoutError("timed out");
  assert.ok(timeoutErr instanceof Error);
  assert.ok(timeoutErr instanceof GitHubTimeoutError);
  assert.equal(timeoutErr.name, "GitHubTimeoutError");

  const headers = new Headers({ "x-test": "1" });
  const apiErr = new GitHubApiError("something failed", {
    status: 500,
    headers,
    body: { message: "something failed" },
    errors: [{ message: "bad thing", type: "SOMETHING" }],
  });
  assert.ok(apiErr instanceof Error);
  assert.ok(apiErr instanceof GitHubApiError);
  assert.equal(apiErr.name, "GitHubApiError");
  assert.equal(apiErr.status, 500);
  assert.equal(apiErr.headers.get("x-test"), "1");
  assert.deepEqual(apiErr.body, { message: "something failed" });
  assert.deepEqual(apiErr.errors, [{ message: "bad thing", type: "SOMETHING" }]);
});

void test("classifyRateLimit classifies primary rate limit from 403 with x-ratelimit headers", () => {
  const headers = new Headers({
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": "1700000000",
    "x-ratelimit-resource": "core",
  });
  const err = apiErrorFrom({
    status: 403,
    headers,
    body: JSON.stringify({ message: "API rate limit exceeded" }),
  });
  const result = classifyRateLimit(err);
  assert.deepEqual(result, {
    kind: "primary",
    resetAt: 1700000000000,
    resource: "core",
  });
});

void test("classifyRateLimit classifies secondary rate limit from 429 with retry-after", () => {
  const headers = new Headers({
    "retry-after": "30",
  });
  const err = apiErrorFrom({
    status: 429,
    headers,
    body: JSON.stringify({ message: "You have exceeded a secondary rate limit" }),
  });
  const result = classifyRateLimit(err);
  assert.deepEqual(result, {
    kind: "secondary",
    retryAfterMs: 30000,
  });
});

void test("classifyRateLimit classifies primary rate limit from status 200 GraphQL RATE_LIMITED body", () => {
  const headers = new Headers();
  const err = apiErrorFrom({
    status: 200,
    headers,
    body: JSON.stringify({
      errors: [{ type: "RATE_LIMITED", message: "x" }],
    }),
  });
  const result = classifyRateLimit(err);
  assert.deepEqual(result, {
    kind: "primary",
    resetAt: null,
    resource: null,
  });
});

void test("classifyRateLimit classifies secondary rate limit from message without retry-after header", () => {
  const headers = new Headers();
  const err = apiErrorFrom({
    status: 403,
    headers,
    body: JSON.stringify({
      message: "You have exceeded a secondary rate limit. Please wait a bit.",
    }),
  });
  const result = classifyRateLimit(err);
  assert.deepEqual(result, {
    kind: "secondary",
    retryAfterMs: 60000,
  });

  const err429 = apiErrorFrom({
    status: 429,
    headers,
    body: JSON.stringify({ message: "Too many requests" }),
  });
  assert.deepEqual(classifyRateLimit(err429), {
    kind: "secondary",
    retryAfterMs: 60000,
  });
});

void test("classifyRateLimit returns null for plain 403", () => {
  const headers = new Headers();
  const err = apiErrorFrom({
    status: 403,
    headers,
    body: JSON.stringify({ message: "Resource not accessible by integration" }),
  });
  assert.equal(classifyRateLimit(err), null);
});

void test("classifyRateLimit returns null for 503 with retry-after header", () => {
  const headers = new Headers({ "retry-after": "30" });
  const err = apiErrorFrom({
    status: 503,
    headers,
    body: JSON.stringify({ message: "Service Unavailable" }),
  });
  assert.equal(classifyRateLimit(err), null);
});

void test("toRateLimitedError converts primary and secondary rate limits to RateLimitedError with cause", () => {
  const headers = new Headers({
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": "1700000000",
  });
  const apiErr = apiErrorFrom({
    status: 403,
    headers,
    body: JSON.stringify({ message: "API rate limit exceeded" }),
  });
  const primaryClass = classifyRateLimit(apiErr);
  assert.ok(primaryClass && primaryClass.kind === "primary");

  const rateErr = toRateLimitedError(apiErr, primaryClass);
  assert.ok(rateErr instanceof RateLimitedError);
  assert.equal(rateErr.secondary, false);
  assert.equal(rateErr.resetAt, new Date(1700000000000).toISOString());
  assert.equal(rateErr.cause, apiErr);

  const secondaryErr = toRateLimitedError(apiErr, {
    kind: "secondary",
    retryAfterMs: 30000,
  });
  assert.ok(secondaryErr instanceof RateLimitedError);
  assert.equal(secondaryErr.secondary, true);
  assert.ok(secondaryErr.resetAt !== undefined);
  assert.equal(secondaryErr.cause, apiErr);

  const nullResetErr = toRateLimitedError(apiErr, {
    kind: "primary",
    resetAt: null,
    resource: null,
  });
  assert.equal(nullResetErr.resetAt, undefined);
  assert.equal(nullResetErr.secondary, false);
});

void test("isNotFoundOrInaccessible recognizes 404 and GraphQL NOT_FOUND", () => {
  const notFound404 = apiErrorFrom({
    status: 404,
    headers: new Headers(),
    body: JSON.stringify({ message: "Not Found" }),
  });
  assert.equal(isNotFoundOrInaccessible(notFound404), true);

  const graphqlNotFound = apiErrorFrom({
    status: 200,
    headers: new Headers(),
    body: JSON.stringify({
      errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
    }),
  });
  assert.equal(isNotFoundOrInaccessible(graphqlNotFound), true);

  const otherError = apiErrorFrom({
    status: 500,
    headers: new Headers(),
    body: JSON.stringify({ message: "Internal Error" }),
  });
  assert.equal(isNotFoundOrInaccessible(otherError), false);

  assert.equal(isNotFoundOrInaccessible({ status: 404 }), false);
  assert.equal(isNotFoundOrInaccessible({ errors: [{ type: "NOT_FOUND" }] }), false);
  assert.equal(isNotFoundOrInaccessible({ status: 200 }), false);
  assert.equal(isNotFoundOrInaccessible(null), false);
  assert.equal(isNotFoundOrInaccessible(undefined), false);
});

void test("isUnauthorized recognizes 401", () => {
  const unauth = apiErrorFrom({
    status: 401,
    headers: new Headers(),
    body: JSON.stringify({ message: "Bad credentials" }),
  });
  assert.equal(isUnauthorized(unauth), true);

  const forbidden = apiErrorFrom({
    status: 403,
    headers: new Headers(),
    body: JSON.stringify({ message: "Forbidden" }),
  });
  assert.equal(isUnauthorized(forbidden), false);

  assert.equal(isUnauthorized({ status: 401 }), true);
  assert.equal(isUnauthorized({ status: "401" }), false);
  assert.equal(isUnauthorized({ status: 403 }), false);
  assert.equal(isUnauthorized(null), false);
  assert.equal(isUnauthorized(undefined), false);
});

const makeSsoError = (ssoHeader: string) =>
  apiErrorFrom({
    status: 403,
    headers: new Headers({ "x-github-sso": ssoHeader }),
    body: JSON.stringify({ message: "Resource protected by organization SAML enforcement." }),
  });

void test("ssoUrl extracts URL matching host and rejects mismatched or suspicious URLs", () => {
  const validSso = makeSsoError("required; url=https://github.com/orgs/acme/sso?x=1");
  assert.equal(ssoUrl(validSso, "github.com"), "https://github.com/orgs/acme/sso?x=1");
  assert.equal(ssoUrl(validSso, "ghe.example"), null);

  const quotedSso = makeSsoError('required; url="https://github.com/orgs/acme/sso?x=1"');
  assert.equal(ssoUrl(quotedSso, "github.com"), "https://github.com/orgs/acme/sso?x=1");

  const customPortSso = makeSsoError("required; url=https://github.com:8443/orgs/acme/sso?x=1");
  assert.equal(ssoUrl(customPortSso, "github.com"), null);

  const evilSso = makeSsoError("required; url=https://github.com.evil/x");
  assert.equal(ssoUrl(evilSso, "github.com"), null);

  const httpSso = makeSsoError("required; url=http://github.com/orgs/acme/sso");
  assert.equal(ssoUrl(httpSso, "github.com"), null);

  const non403 = apiErrorFrom({
    status: 200,
    headers: new Headers({ "x-github-sso": "required; url=https://github.com/orgs/acme/sso?x=1" }),
    body: "{}",
  });
  assert.equal(ssoUrl(non403, "github.com"), null);
});

void test("orgRestriction extracts org from OAuth App access restrictions message", () => {
  const restrictedErr = apiErrorFrom({
    status: 403,
    headers: new Headers(),
    body: JSON.stringify({
      message:
        "Although you are authorized to access the `acme` organization, OAuth App access restrictions have been enabled by the organization.",
    }),
  });
  assert.deepEqual(orgRestriction(restrictedErr), { org: "acme" });

  const singleQuoteErr = apiErrorFrom({
    status: 403,
    headers: new Headers(),
    body: JSON.stringify({
      message:
        "Although you are authorized to access the 'widgets-inc' organization, OAuth App access restrictions have been enabled by the organization.",
    }),
  });
  assert.deepEqual(orgRestriction(singleQuoteErr), { org: "widgets-inc" });

  const graphqlErr = new GitHubApiError("", {
    status: 403,
    headers: new Headers(),
    body: {},
    errors: [
      {
        message:
          "Although you are authorized to access the 'graph-corp' organization, OAuth App access restrictions have been enabled by the organization.",
      },
    ],
  });
  assert.deepEqual(orgRestriction(graphqlErr), { org: "graph-corp" });

  const plainErr = apiErrorFrom({
    status: 403,
    headers: new Headers(),
    body: JSON.stringify({ message: "Resource not accessible by integration" }),
  });
  assert.equal(orgRestriction(plainErr), null);
});

void test("describeGitHubFailure matches verbatim brief examples", () => {
  const validationErr = apiErrorFrom({
    status: 422,
    headers: new Headers(),
    body: JSON.stringify({
      message: "Validation Failed",
      errors: [{ field: "line", code: "invalid" }],
      documentation_url: "https://docs.github.com/x",
    }),
  });
  assert.equal(describeGitHubFailure(validationErr), "Validation Failed — line: invalid");

  const stringBodyErr = apiErrorFrom({
    status: 502,
    headers: new Headers(),
    body: "Bad Gateway",
  });
  assert.equal(describeGitHubFailure(stringBodyErr), "Bad Gateway");

  const emptyBodyErr = apiErrorFrom({
    status: 500,
    headers: new Headers(),
    body: "{}",
  });
  assert.equal(describeGitHubFailure(emptyBodyErr), "HTTP 500");
});

void test("describeGitHubFailure formats error bodies properly", () => {
  const cases = [
    {
      body: {
        message: "Validation Failed",
        errors: [{ field: "line", code: "invalid" }],
        documentation_url: "https://docs.github.com/x",
      },
      expectedTruncated: "Validation Failed — line: invalid",
      expectedUntruncated: "Validation Failed — line: invalid",
    },
    {
      body: {
        message: "Not Found",
        documentation_url: "https://docs.github.com/y",
      },
      expectedTruncated: "Not Found — see https://docs.github.com/y",
      expectedUntruncated: "Not Found — see https://docs.github.com/y",
    },
    {
      body: {
        message: "Validation Failed",
        errors: [
          { field: "a", code: "1" },
          { field: "b", code: "2" },
          { field: "c", code: "3" },
          { field: "d", code: "4" },
        ],
      },
      expectedTruncated: "Validation Failed — a: 1 — b: 2 — c: 3 — and 1 more",
      expectedUntruncated: "Validation Failed — a: 1 — b: 2 — c: 3 — and 1 more",
    },
    {
      body: {
        message: "A".repeat(400),
      },
      expectedTruncated: `${"A".repeat(299)}…`,
      expectedUntruncated: "A".repeat(400),
    },
  ];

  for (const { body, expectedTruncated, expectedUntruncated } of cases) {
    const rawBody = JSON.stringify(body);
    const apiError = apiErrorFrom({
      status: 422,
      headers: new Headers(),
      body: rawBody,
    });

    const actualTruncated = describeGitHubFailure(apiError, { truncate: true });
    assert.equal(actualTruncated, expectedTruncated);

    const actualUntruncated = describeGitHubFailure(apiError, { truncate: false });
    assert.equal(actualUntruncated, expectedUntruncated);
  }
});

void test("isGitNetworkErrorText classifies git network error strings", () => {
  assert.equal(
    isGitNetworkErrorText(
      "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com",
    ),
    true,
  );
  assert.equal(
    isGitNetworkErrorText(
      "fatal: unable to access 'https://github.com/o/r.git/': Failed to connect to 127.0.0.1 port 9",
    ),
    true,
  );
  assert.equal(isGitNetworkErrorText("fatal: connection timed out"), true);
  assert.equal(isGitNetworkErrorText("fatal: not our ref 1234567890"), false);
  assert.equal(isGitNetworkErrorText("fatal: remote error: upload-pack: not our ref"), false);
  assert.equal(
    isGitNetworkErrorText(
      "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
    ),
    false,
  );
});
