import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountChangedError } from "../src/account/account.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createConnectivity } from "../src/connectivity.ts";
import { createGitHub } from "../src/github.ts";
import type { GitHubRequest } from "../src/githubTransport.ts";
import { createFakeGitHubEngine } from "./helpers/fakeGitHubEngine.ts";

const rest = "https://api.github.com";

const twoAccounts = async () => {
  const engine = createFakeGitHubEngine();
  const a = engine.fakeAccount({ login: "octocat", userId: "U_octocat" });
  const b = engine.fakeAccount({ login: "hubot", userId: "U_hubot" });
  await Promise.all([a.ready, b.ready]);
  assert.equal(a.generation(), 1);
  assert.equal(b.generation(), 1);
  return { engine, a, b };
};

void test("a lease from another account is not current even at the same generation", async () => {
  const { a, b } = await twoAccounts();
  assert.equal(a.isCurrent(await b.lease()), false);
  assert.equal(a.isCurrent(await a.lease()), true);
});

void test("a transport refuses another account's lease before dispatch", async () => {
  const { engine, a, b } = await twoAccounts();
  const bLease = await b.lease();
  const req: GitHubRequest = { method: "GET", endpoint: "rest", path: "user", write: false };
  await assert.rejects(engine.httpTransport({ account: a })(bLease, req), AccountChangedError);
  assert.deepEqual(engine.requests(), []);
});

void test("withLease refuses another account's lease", async () => {
  const { engine, a, b } = await twoAccounts();
  const clientA = createGitHub({
    http: engine.httpTransport({ account: a }),
    account: a,
    connectivity: createConnectivity(),
    scope: createDisposerScope(),
  });
  const bLease = await b.lease();
  assert.throws(() => clientA.withLease(bLease), AccountChangedError);
});

void test("reportUnauthorized ignores another account's lease", async () => {
  const { a, b } = await twoAccounts();
  const aToken = (await a.lease()).authorize(rest);
  assert.equal(aToken, "token_octocat");
  const bLease = await b.lease();
  const stateBefore = a.state();
  // a's current token: an unguarded account would treat it as refused.
  assert.equal(await a.reportUnauthorized(bLease, fingerprint(aToken)), false);
  assert.deepEqual(a.state(), stateBefore);
  assert.equal(a.generation(), 1);
  assert.equal((await a.lease()).authorize(rest), aToken);
});

void test("revision keeps its format", async () => {
  const { a } = await twoAccounts();
  assert.match(a.revision(), /^[0-9a-f-]{36}\.\d+$/);
  assert.ok(a.revision().startsWith(`${a.key()}.`));
});
