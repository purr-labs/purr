// Account actions reach every identity (PR 4a, PR 3 follow-ups 9 and 10): confirming a
// non-active identity's source lets its tabs write, without moving the default's revision, and
// "Try again" after a keychain refusal revives a pinned identity's account too.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuthPayload } from "@purr/api-types";
import { serializeCredential } from "../src/account/account.ts";
import { createInMemorySettingsStore, type SettingsStore } from "../src/account/settings.ts";
import { SecretStoreError } from "../src/account/secrets.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { addEntry, loadOutbox } from "../src/outbox.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import {
  APP_TOKEN_TTL_MS,
  asHubot,
  eventually,
  hubot,
  queryOf,
  ref2,
  startTwoIdentities,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { openEvents } from "./helpers/sseClient.ts";
import { authOf } from "./helpers/serverReads.ts";

const addCommentAnswer = JSON.stringify({
  data: { addComment: { commentEdge: { node: { id: "C1" } } } },
});

const codeOf = async (response: Response): Promise<unknown> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const body = (await response.json()) as { code?: unknown };
  return body.code;
};

/** Marks `userId`'s stored identity as not confirmed (a source purr was not told to post as). */
const unconfirm = (settings: SettingsStore, userId: string): void => {
  const saved = settings.get();
  settings.set({
    ...saved,
    identities: (saved.identities ?? []).map((identity) =>
      identity.userId === userId ? { ...identity, confirmed: false } : identity,
    ),
  });
};

const confirmedOf = (settings: SettingsStore, userId: string): boolean | undefined =>
  settings.get().identities?.find((identity) => identity.userId === userId)?.confirmed;

/** `userId`'s identity key, as the wire names an identity. */
const keyOf = (userId: string): string => `github:github.com:${encodeURIComponent(userId)}`;

const confirm = (origin: string, userId: string, revision: string): Promise<Response> =>
  fetch(`${origin}/api/hosts/github.com/auth/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": revision },
    body: JSON.stringify({ identityKey: keyOf(userId) }),
  });

const postComment = (pr: string, userId: string, revision: string): Promise<Response> =>
  fetch(`${pr}/review/conversation`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": revision,
      "x-purr-identity": keyOf(userId),
    },
    body: JSON.stringify({ body: "hello" }),
  });

void test("confirming a non-active identity lets its tab write", async (t) => {
  const s = await startTwoIdentities(t, "purr-follow-ups-confirm-");
  const origin = new URL(s.pr2).origin;
  s.gh.respondAlways("addComment(", addCommentAnswer);
  unconfirm(s.gh.account.settings, hubot.userId);
  const defaultRevision = s.gh.account.revision();
  const hubotRevision = s.hubotCtx.account.revision();

  const refused = await postComment(s.pr2, hubot.userId, hubotRevision);
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal(await codeOf(refused), "account-unconfirmed");

  const confirmed = await confirm(origin, hubot.userId, defaultRevision);
  assert.equal(confirmed.status, 200, await confirmed.clone().text());
  assert.equal(confirmedOf(s.gh.account.settings, hubot.userId), true);
  assert.equal(s.gh.account.revision(), defaultRevision, "the default's revision does not move");
  assert.equal(s.hubotCtx.account.revision(), hubotRevision, "nor does hubot's");

  const posted = await postComment(s.pr2, hubot.userId, hubotRevision);
  assert.equal(posted.status, 200, await posted.clone().text());
  await s.gh.idle();
  assert.deepEqual(
    s.gh
      .requests()
      .filter((r) => queryOf(r).includes("addComment("))
      .map((r) => r.login),
    [hubot.login],
  );
});

void test("confirming an identity that is not stored is refused", async (t) => {
  const s = await startTwoIdentities(t, "purr-follow-ups-confirm-unknown-");
  const res = await confirm(new URL(s.pr1).origin, "U_ghost", s.gh.account.revision());
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "account-changed");
});

void test("an unconfirmed non-active identity's entries post once it is confirmed", async (t) => {
  const s = await startWith(t, "purr-follow-ups-confirm-outbox-", { others: [hubot] });
  s.gh.respondAlways("addComment(", addCommentAnswer);
  unconfirm(s.gh.account.settings, hubot.userId);
  const stateDir = storageRoot("state", "github.com");
  addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "from hubot" },
    { host: "github.com", userId: hubot.userId, login: hubot.login },
    stateDir,
  );

  // GitHub comes back: the replay builds hubot's context, which waits to be confirmed.
  s.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  s.gh.connectivity.reportGitHubSuccess();
  await eventually(() => s.identities.live().length === 2, "the replay builds hubot's context");
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  await s.gh.idle();
  assert.equal(loadOutbox("octo/smoke", 1, stateDir)?.entries.length, 1, "not posted yet");

  const res = await confirm(new URL(s.pr).origin, hubot.userId, s.gh.account.revision());
  assert.equal(res.status, 200, await res.clone().text());

  await eventually(() => loadOutbox("octo/smoke", 1, stateDir) === null, "hubot's entry sent");
  assert.deepEqual(
    s.gh
      .requests()
      .filter((r) => queryOf(r).includes("addComment("))
      .map((r) => r.login),
    [hubot.login],
  );
});

void test("keychain retry revives a pinned identity's account", async (t) => {
  // hubot signed in through purr's app; its keychain read is refused at first.
  const secrets = createInMemorySecretStore();
  const keychain = { refusing: true };
  const read = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (keychain.refusing && name === `github.com:${hubot.userId}`) {
      throw new SecretStoreError("keychain is locked");
    }
    return read(name);
  };
  const s = await startWith(t, "purr-follow-ups-keychain-", {
    secrets,
    others: [{ ...hubot, source: "app" }],
  });
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  const refused = hubotCtx.account.state();
  assert.equal(refused.kind === "signed-out" ? refused.reason : refused.kind, "keychain");
  const defaultRevision = s.gh.account.revision();

  keychain.refusing = false;
  const res = await fetch(`${new URL(s.pr).origin}/api/hosts/github.com/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": defaultRevision },
  });
  assert.equal(res.status, 200, await res.clone().text());

  assert.equal(hubotCtx.account.state().kind, "signed-in");
  assert.equal(s.gh.account.revision(), defaultRevision, "the default is untouched");
});

void test("a keychain refusal for a pinned identity alone offers Try again in the auth answer", async (t) => {
  const secrets = createInMemorySecretStore();
  const keychain = { refusing: true };
  const read = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (keychain.refusing && name === `github.com:${hubot.userId}`) {
      throw new SecretStoreError("keychain is locked");
    }
    return read(name);
  };
  const s = await startWith(t, "purr-follow-ups-keychain-answer-", {
    secrets,
    others: [{ ...hubot, source: "app" }],
  });
  const origin = new URL(s.pr).origin;
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  const before = await authOf(origin);
  assert.equal(before.state, "signed-in");
  assert.equal(before.keychainRetry, true);
  assert.match(before.warning ?? "", /@hubot/);

  keychain.refusing = false;
  const res = await fetch(`${origin}/api/hosts/github.com/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": s.gh.account.revision() },
  });
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  const after = (await res.json()) as AuthPayload;
  assert.equal(after.keychainRetry, undefined);
  assert.equal(after.warning, undefined);
});

const carol = { login: "carol", userId: "U_carol" };

/** The number of the octo/smoke PR an event's data names by locator, if any. */
const numberOf = (data: unknown): unknown => {
  if (typeof data !== "object" || data === null || !("locator" in data)) return undefined;
  const match = /^github:github\.com:octo\/smoke#(\d+)$/.exec(String(data.locator));
  return match ? Number(match[1]) : undefined;
};

/** The PR numbers of the pr-acting events in `events`, PR 1 and 2 only (barriers excluded). */
const prActingNumbers = (events: { name: string; data: unknown }[]): unknown[] =>
  events
    .filter((e) => e.name === "pr-acting")
    .map((e) => numberOf(e.data))
    .filter((n) => n === 1 || n === 2);

let barrierNumber = 100;
/**
 * Every event the server sent before this call, waited for deterministically: a binding of a
 * PR no tab shows moves from octocat to carol, publishing a pr-acting event of its own, and
 * one event stream keeps the server's order.
 */
const eventsBefore = async (
  s: { hook: { bind: (ref: typeof ref2, identity: { userId: string }) => void } },
  events: { events: { name: string; data: unknown }[] },
): Promise<{ name: string; data: unknown }[]> => {
  const number = barrierNumber++;
  const barrier = { owner: "octo", repo: "smoke", number };
  s.hook.bind(barrier, { userId: "U_octocat" });
  s.hook.bind(barrier, { userId: carol.userId });
  const isBarrier = (e: { name: string; data: unknown }): boolean =>
    e.name === "pr-acting" && numberOf(e.data) === number;
  await eventually(() => events.events.some(isBarrier), "the barrier event");
  return events.events.slice(0, events.events.findIndex(isBarrier));
};

void test("keychain retry publishes pr-acting for PRs bound to a revived pinned identity", async (t) => {
  const secrets = createInMemorySecretStore();
  const keychain = { refusing: true };
  const read = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (keychain.refusing && name === `github.com:${hubot.userId}`) {
      throw new SecretStoreError("keychain is locked");
    }
    return read(name);
  };
  const s = await startWith(t, "purr-follow-ups-keychain-event-", {
    secrets,
    others: [{ ...hubot, source: "app" }, carol],
  });
  const origin = new URL(s.pr).origin;
  assert.equal((await fetch(`${s.pr}/acting`)).status, 200);
  s.hook.bind(ref2, asHubot);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal(hubotCtx.account.state().kind, "signed-out");
  const defaultRevision = s.gh.account.revision();
  const hubotRevisionBefore = hubotCtx.account.revision();

  const events = await openEvents(origin);
  t.after(() => events.close());

  keychain.refusing = false;
  const res = await fetch(`${origin}/api/hosts/github.com/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": defaultRevision },
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(hubotCtx.account.state().kind, "signed-in");
  assert.notEqual(hubotCtx.account.revision(), hubotRevisionBefore);
  assert.equal(s.gh.account.revision(), defaultRevision);

  assert.deepEqual(
    prActingNumbers(await eventsBefore(s, events)),
    [1, 2],
    "one pr-acting each for PR 1 (choices regained hubot) and PR 2 (revived)",
  );
});

void test("a pinned identity's rotation publishes no pr-acting event", async (t) => {
  const s = await startWith(t, "purr-follow-ups-rotation-event-", { others: [hubot, carol] });
  const origin = new URL(s.pr).origin;
  assert.equal((await fetch(`${s.pr}/acting`)).status, 200);
  s.hook.bind(ref2, asHubot);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  const revision = hubotCtx.account.revision();
  const events = await openEvents(origin);
  t.after(() => events.close());

  // gh hands hubot a new token for the same user: a rotation.
  s.gh.account.switchTo("token_hubot_2", { id: hubot.userId, login: hubot.login });
  s.gh.account.advance(APP_TOKEN_TTL_MS);
  const lease = await hubotCtx.account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "token_hubot_2");
  assert.equal(hubotCtx.account.revision(), revision, "a rotation keeps the revision");

  assert.deepEqual(prActingNumbers(await eventsBefore(s, events)), []);
});

void test("a retired identity's account no longer publishes pr-acting events", async (t) => {
  const s = await startWith(t, "purr-follow-ups-retired-event-", { others: [hubot, carol] });
  const origin = new URL(s.pr).origin;
  assert.equal((await fetch(`${s.pr}/acting`)).status, 200);
  s.hook.bind(ref2, asHubot);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  const events = await openEvents(origin);
  t.after(() => events.close());
  const before = hubotCtx.account.revision();
  await s.gh.account.removeIdentity(hubot.userId);
  assert.equal(s.identities.isLive(hubotCtx), false);

  // Retirement signs the account out and moves its revision at once; work still holding it
  // (a lease) is refused. PR 2 is still recorded on it until a request re-routes it.
  assert.notEqual(hubotCtx.account.revision(), before);
  await assert.rejects(hubotCtx.account.lease());
  assert.deepEqual(prActingNumbers(await eventsBefore(s, events)), []);
});

void test("keychain retry with one identity publishes no pr-acting event", async (t) => {
  const secrets = createInMemorySecretStore();
  secrets.data.set(
    "github.com:U_octocat",
    serializeCredential({
      accessToken: "token_octocat",
      refreshToken: "refresh_token_octocat",
      expiresAt: 1_000_000 + APP_TOKEN_TTL_MS,
      clientId: "client_purr",
    }),
  );
  const keychain = { refusing: true };
  secrets.get = async (name) => {
    if (keychain.refusing) throw new SecretStoreError("keychain is locked");
    return secrets.data.get(name) ?? null;
  };
  const settings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "U_octocat",
    identities: [
      {
        userId: "U_octocat",
        login: "octocat",
        source: "app",
        confirmed: true,
        addedAt: new Date(0).toISOString(),
      },
    ],
  });
  const s = await startWith(t, "purr-follow-ups-keychain-single-", {
    secrets,
    settings,
    clientId: "client_purr",
  });
  const origin = new URL(s.pr).origin;
  const refused = s.gh.account.state();
  assert.equal(refused.kind === "signed-out" ? refused.reason : refused.kind, "keychain");
  assert.equal((await fetch(`${s.pr}/acting`)).status, 200);

  const events = await openEvents(origin);
  t.after(() => events.close());

  keychain.refusing = false;
  const res = await fetch(`${origin}/api/hosts/github.com/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": s.gh.account.revision() },
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(s.gh.account.state().kind, "signed-in");

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(
    events.events.filter((e) => e.name === "pr-acting"),
    [],
  );
});

const expectPinnedWarning = async (res: Response, label: string): Promise<void> => {
  assert.equal(res.status, 200, `${label}: ${await res.clone().text()}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  const payload = (await res.json()) as AuthPayload;
  assert.equal(payload.state, "signed-in", label);
  assert.equal(payload.keychainRetry, true, label);
  assert.match(payload.warning ?? "", /@hubot/, label);
};

void test("auth mutations preserve a pinned identity's keychain warning in their response", async (t) => {
  const dave = { login: "dave", userId: "U_dave" };
  const secrets = createInMemorySecretStore();
  const read = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (name === `github.com:${hubot.userId}`) {
      throw new SecretStoreError("keychain is locked");
    }
    return read(name);
  };
  const s = await startWith(t, "purr-follow-ups-auth-answer-routes-", {
    secrets,
    others: [{ ...hubot, source: "app" }, dave, carol],
  });
  const origin = new URL(s.pr).origin;
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;

  await expectPinnedWarning(
    await confirm(origin, "U_octocat", s.gh.account.revision()),
    "POST /api/hosts/github.com/auth/confirm",
  );
  await expectPinnedWarning(
    await fetch(`${origin}/api/hosts/github.com/auth/identities/activate`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
      body: JSON.stringify({ identityKey: keyOf(dave.userId) }),
    }),
    "POST /api/hosts/github.com/auth/identities/activate",
  );
  await expectPinnedWarning(
    await fetch(`${origin}/api/hosts/github.com/auth/token`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
      body: JSON.stringify({ token: "token_carol" }),
    }),
    "POST /api/hosts/github.com/auth/token",
  );
  await expectPinnedWarning(
    await fetch(`${origin}/api/hosts/github.com/auth/gh`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
      body: JSON.stringify({ ghAccount: dave.login }),
    }),
    "POST /api/hosts/github.com/auth/gh",
  );
  await expectPinnedWarning(
    await fetch(`${origin}/api/hosts/github.com/auth/identities/remove`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
      body: JSON.stringify({ identityKey: keyOf("U_octocat") }),
    }),
    "POST /api/hosts/github.com/auth/identities/remove",
  );
  await expectPinnedWarning(
    await fetch(`${origin}/api/hosts/github.com/auth/sign-out`, {
      method: "POST",
      headers: { "x-purr-account": s.gh.account.revision() },
    }),
    "POST /api/hosts/github.com/auth/sign-out",
  );
});
