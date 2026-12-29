// @purr/api-types: the one PR API path format, written by the web client and
// parsed by both the client's request scoping and the server's routing.

import { test } from "node:test";
import assert from "node:assert/strict";

import { parsePrApiPath, prApiPath } from "@purr/api-types";
import { canonicalPrRef } from "@purr/github-refs";

void test("prApiPath and parsePrApiPath round-trip", () => {
  const ref = { locator: "github:github.com:octo/my-repo.js#42" };
  assert.equal(prApiPath(ref), "/api/pr/github%3Agithub.com%3Aocto%2Fmy-repo.js%2342");
  assert.deepEqual(parsePrApiPath(`${prApiPath(ref)}/session`), {
    locator: ref.locator,
    tail: "session",
  });
  assert.deepEqual(parsePrApiPath(`${prApiPath(ref)}/reviewed/bulk`), {
    locator: ref.locator,
    tail: "reviewed/bulk",
  });
  // The parser keeps the spelling it was given: validating the locator is the server's.
  assert.equal(
    parsePrApiPath("/api/pr/github%3Agithub.com%3AFaux-Org%2FDemo%231/acting")?.locator,
    "github:github.com:Faux-Org/Demo#1",
  );
});

void test("parsePrApiPath rejects a non-PR path", () => {
  const segment = encodeURIComponent("github:github.com:o/r#7");
  assert.equal(
    parsePrApiPath(`/api/pr/${segment}`),
    null,
    "a locator without a tail is not a route",
  );
  assert.equal(parsePrApiPath("/api/pr/open"), null);
  assert.equal(parsePrApiPath("/api/session"), null);
  assert.equal(parsePrApiPath(`/api/ui-state/pr/${segment}`), null);
  assert.equal(parsePrApiPath("/api/hosts/github.com/auth/token"), null);
});

void test("canonicalPrRef validates and lowercases, for the server's routing and the client's scoping", () => {
  assert.deepEqual(canonicalPrRef({ owner: "Faux-Org", repo: "Demo.js", number: 3 }), {
    owner: "faux-org",
    repo: "demo.js",
    number: 3,
  });
  assert.equal(canonicalPrRef({ owner: "..", repo: "r", number: 1 }), null);
  assert.equal(canonicalPrRef({ owner: "o", repo: "-x", number: 1 }), null);
});
