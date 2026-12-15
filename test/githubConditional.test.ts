import { test } from "node:test";
import assert from "node:assert/strict";

import { RepositoryMovedError } from "../src/githubErrors.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";

const PATH = "/repos/o/r/pulls/1/artifacts";
const request = { method: "GET", endpoint: "rest", write: false, path: PATH } as const;

void test("a 304 answers not-modified and keeps the request's validator", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  gh.respondWhen("repos/o/r/pulls/1/artifacts", { status: 304, headers: { etag: '"v1"' } });

  const result = await gh.github.restConditional(lease, request, '"v1"');

  assert.equal(result.kind, "not-modified");
  assert.equal(gh.requests().length, 1);
  assert.equal(gh.requests()[0]!.headers?.["If-None-Match"], '"v1"');
});

void test("a 304 still records the rate-limit headers", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  gh.respondWhen("repos/o/r/pulls/1/artifacts", {
    status: 304,
    headers: {
      etag: '"v1"',
      "x-ratelimit-resource": "core",
      "x-ratelimit-remaining": "4321",
      "x-ratelimit-reset": "4102444800",
    },
  });

  await gh.github.restConditional(lease, request, '"v1"');

  assert.equal(gh.github.budget.snapshot("core").remaining, 4321);
});

void test("a 200 answers modified with the new etag as validator", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  gh.respondWhen("repos/o/r/pulls/1/artifacts", {
    status: 200,
    headers: { etag: '"v2"' },
    body: { artifacts: [] },
  });

  const result = await gh.github.restConditional<{ artifacts: unknown[] }>(lease, request, '"v1"');

  assert.equal(result.kind, "modified");
  if (result.kind !== "modified") return;
  assert.equal(result.validator, '"v2"');
  assert.deepEqual(result.json, { artifacts: [] });
});

void test("a first read sends no If-None-Match", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  gh.respondWhen("repos/o/r/pulls/1/artifacts", { status: 200, body: {} });

  const result = await gh.github.restConditional(lease, request, null);

  assert.equal(result.kind, "modified");
  if (result.kind !== "modified") return;
  assert.equal(result.validator, null);
  assert.equal(gh.requests()[0]!.headers?.["If-None-Match"], undefined);
});

void test("a 301 under restConditional is still RepositoryMovedError", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  gh.respondWhen("repos/o/r/pulls/1/artifacts", {
    status: 301,
    headers: { location: "https://api.github.com/repos/o/new/pulls/1/artifacts" },
    body: { message: "Moved Permanently" },
  });

  await assert.rejects(
    () => gh.github.restConditional(lease, request, '"v1"'),
    (err: unknown) => err instanceof RepositoryMovedError,
  );
});

void test("plain rest() still treats 304 as RepositoryMovedError", async (t) => {
  const gh = fakeGitHub(t);
  const lease = await gh.account.lease();
  gh.respondWhen("repos/o/r/pulls/1/artifacts", { status: 304, headers: { etag: '"v1"' } });

  await assert.rejects(
    () => gh.github.rest(lease, { ...request, headers: { "If-None-Match": '"v1"' } }),
    (err: unknown) => err instanceof RepositoryMovedError,
  );
});
