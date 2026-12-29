// A ref or identity no key can name (a PR number a locator cannot hold, a stored user id that
// does not encode) goes out through the real routes as it did before the keys: the same answer,
// without the key field, never a refusal or a failure.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import { startServer } from "../src/server.ts";
import { isRecord } from "../src/moveService.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { authOf } from "./helpers/serverReads.ts";

/** A stored user id holding a lone surrogate: `encodeURIComponent` throws on it. */
const LONE_SURROGATE = "\ud800";
const others = [{ login: "odd", userId: LONE_SURROGATE }];

const jsonOf = async (res: Response): Promise<Record<string, unknown>> => {
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const value: unknown = JSON.parse(text);
  assert.ok(isRecord(value), text);
  return value;
};

const startOutside = async (t: TestContext) => {
  const cwd = tmpDir(t, "purr-unrepresentable-");
  const prevCwd = process.cwd();
  process.chdir(cwd);
  t.after(() => process.chdir(prevCwd));
  const gh = fakeGitHub(t, { others });
  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return { gh, base: `http://127.0.0.1:${addr.port}` };
};

void test("POST /api/pr/open refuses a ref no locator can name", async (t) => {
  const { gh, base } = await startOutside(t);
  for (const [text, number] of [
    ["octo/smoke#0", 0],
    ["octo/smoke#1234567890", 1234567890],
  ] as const) {
    const res = await fetch(`${base}/api/pr/open`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify({ ref: text }),
    });
    const body = await res.text();
    assert.equal(res.status, 400, body);
    assert.deepEqual(JSON.parse(body), { error: `no pull request has the number ${number}` }, text);
  }
});

void test("GET /api/hosts/<host> leaves out a stored identity no key can name", async (t) => {
  const { base } = await startOutside(t);
  const body = await authOf(base);
  const identities = body.identities;
  assert.ok(Array.isArray(identities));
  const listed = identities.filter(isRecord);
  assert.ok(!listed.some((i) => i.login === "odd"), JSON.stringify(identities));
  assert.ok(listed.length > 0);
  for (const identity of listed) {
    assert.equal(typeof identity.identityKey, "string");
    assert.ok(!("userId" in identity), JSON.stringify(identity));
  }
});

void test("GET …/acting leaves out a choice no key can name", async (t) => {
  // A second identity that does encode, so the PR offers choices at all.
  const gh = fakeGitHub(t, { others: [...others, { login: "hubot", userId: "U_hubot" }] });
  const root = initRepo(t, "purr-unrepresentable-acting-");
  const baseCommit = commitFile(root, "a", "a", "base");
  const head = commitFile(root, "a", "b", "head");
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: baseCommit.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    account: gh.account,
  });
  t.after(() => s.close());
  const body = await jsonOf(await fetch(`${s.pr}/acting`));
  assert.equal(typeof body.identityKey, "string", "the bound identity keeps its key");
  const choices = body.choices;
  assert.ok(Array.isArray(choices));
  const listed = choices.filter(isRecord);
  assert.ok(
    listed.some((choice) => choice.login === "hubot"),
    `the encodable choice is offered: ${JSON.stringify(choices)}`,
  );
  for (const choice of listed) {
    assert.notEqual(choice.login, "odd", JSON.stringify(choices));
    assert.equal(typeof choice.identityKey, "string", JSON.stringify(choice));
  }
});
