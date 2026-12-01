import { test } from "node:test";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { Viewer } from "../src/account/account.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createConnectivity } from "../src/connectivity.ts";
import { createGitHub } from "../src/github.ts";
import { withWriteLease } from "../src/writeLease.ts";
import { ghIdentity, identityHarness } from "./helpers/accountFakes.ts";
import { createFakeGitHubEngine } from "./helpers/fakeGitHubEngine.ts";

const viewerOf = (login: string): Viewer => ({ id: `U_${login}`, login });
const tick = () => new Promise((r) => setTimeout(r, 5));

/**
 * jane (gh, unconfirmed, active) and bob (a saved token, confirmed). jane's token is not on
 * record, so the account boots unverified and stays so until `verify()` lets GitHub answer.
 */
const unverifiedJane = async (t: TestContext) => {
  let verify!: () => void;
  const answered = new Promise<void>((resolve) => {
    verify = resolve;
  });
  const h = identityHarness({
    settings: {
      mode: { source: "gh" },
      activeUserId: "U_jane",
      identities: [
        ghIdentity("jane", { confirmed: false }),
        {
          userId: "U_bob",
          login: "bob",
          source: "token",
          confirmed: true,
          addedAt: new Date(0).toISOString(),
          color: "teal",
        },
      ],
    },
    seed: (f) => {
      f.gh.set("jane", "tok_jane");
      f.ghActive.name = "jane";
      f.viewers.set("tok_jane", viewerOf("jane"));
      f.viewers.set("tok_bob", viewerOf("bob"));
      f.secrets.data.set("github.com:U_bob", "tok_bob");
      f.viewerHook.fn = async (token) => {
        if (token === "tok_jane") await answered;
      };
    },
  });
  for (let i = 0; i < 100 && h.account.state().kind !== "unverified"; i++) await tick();
  assert.equal(h.account.state().kind, "unverified");
  const engine = createFakeGitHubEngine();
  t.after(() => engine.dispose());
  const github = createGitHub({
    http: engine.httpTransport({ account: h.account }),
    account: h.account,
    connectivity: createConnectivity(),
    scope: createDisposerScope(),
  });
  const ran: string[] = [];
  // An outbox replay's shape: no intent owner of its own.
  const write = withWriteLease(h.account, github, null, async (_gh, lease) => {
    ran.push(lease.principal?.login ?? "?");
    return "sent";
  });
  verify();
  for (let i = 0; i < 100 && h.account.state().kind !== "signed-in"; i++) await tick();
  const state = h.account.state();
  assert.equal(state.kind === "signed-in" ? state.principal.login : null, "jane");
  assert.equal(h.account.confirmed(), false);
  await tick();
  assert.deepEqual(ran, [], "nothing runs while jane is unconfirmed");
  return { h, write, ran };
};

void test("a write that waited while unverified runs as that identity once it is confirmed", async (t) => {
  const { h, write, ran } = await unverifiedJane(t);
  await h.account.confirm("U_jane");
  assert.equal(await write, "sent");
  assert.deepEqual(ran, ["jane"]);
});

void test("a write that waited while unverified never runs as another identity confirmed later", async (t) => {
  const { h, write, ran } = await unverifiedJane(t);
  // "Choose another": bob is confirmed, so the account's waiters see a confirmed identity.
  await h.account.activateIdentity("U_bob");
  assert.equal(h.account.confirmed(), true);
  assert.equal(await write, undefined);
  assert.deepEqual(ran, [], "never runs as bob");
});

void test("a write for another identity does not wait on this one's confirmation", async (t) => {
  const h = identityHarness({
    settings: {
      mode: { source: "gh" },
      activeUserId: "U_jane",
      identities: [ghIdentity("jane", { confirmed: false })],
    },
    seed: (f) => {
      f.gh.set("jane", "tok_jane");
      f.ghActive.name = "jane";
      f.know("tok_jane", "jane");
    },
  });
  await h.account.ready;
  assert.equal(h.account.state().kind, "signed-in");
  const engine = createFakeGitHubEngine();
  t.after(() => engine.dispose());
  const github = createGitHub({
    http: engine.httpTransport({ account: h.account }),
    account: h.account,
    connectivity: createConnectivity(),
    scope: createDisposerScope(),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve("waited"), 1000);
  });
  t.after(() => clearTimeout(timer));
  const bob = { host: "github.com", userId: "U_bob", login: "bob" };
  const write = withWriteLease(h.account, github, bob, async () => "sent");
  assert.equal(await Promise.race([write, hung]), undefined);
});
