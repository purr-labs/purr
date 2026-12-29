// Choices stay current when identities change (PR 4b, Task 14): after every `/api/hosts/<host>/auth/*`
// route answers (including device-flow completion), on every account `onChange` (default and
// pinned), and when a pinned context's first load settles, the server compares the stored
// identities' `(userId, canAct)` list with the last one it saw and publishes `pr-acting` for
// every `boundRefs()` entry when it changed. With one identity steady or rotating, or on an
// active-identity switch where every stored identity can still act, nothing is published.

import { test } from "node:test";
import assert from "node:assert/strict";
import { GITHUB_ACCESS_TOKEN_URL, GITHUB_DEVICE_CODE_URL } from "@purr/constants";
import type { PrActingPayload } from "@purr/api-types";
import { createDeviceFlow } from "../src/account/deviceFlow.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { SecretStoreError } from "../src/account/secrets.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { commitFile, initRepo, startPrServer, siblingPrUrl } from "./helpers/prServer.ts";
import {
  APP_TOKEN_TTL_MS,
  answerReviews,
  answerRoutingByDefault,
  eventually,
  hooksOf,
  hubot,
  readyPr2,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { openEvents } from "./helpers/sseClient.ts";
import { authOf } from "./helpers/serverReads.ts";

/** `userId`'s identity key on github.com, spelled out as the wire names it. */
const keyOf = (userId: string): string => `github:github.com:${encodeURIComponent(userId)}`;

/** `value` as the wire names its identity: the identity key in place of the user id. */
const wireIdentity = <T extends { userId: string }>({
  userId,
  ...rest
}: T): Omit<T, "userId"> & { identityKey: string } => ({ ...rest, identityKey: keyOf(userId) });

const octocat = { login: "octocat", userId: "U_octocat" };
const carol = { login: "carol", userId: "U_carol" };

const oauthJson = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

const bodyOf = async <T>(response: Response): Promise<T> => {
  const text = await response.text();
  assert.ok(response.ok, `expected 2xx, got ${response.status}: ${text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  return JSON.parse(text) as T;
};

const getActing = (prUrl: string, userId?: string): Promise<Response> =>
  fetch(
    `${prUrl}/acting`,
    userId === undefined ? undefined : { headers: { "x-purr-identity": keyOf(userId) } },
  );

const putActing = (prUrl: string, userId: string, fromUserId?: string): Promise<Response> =>
  fetch(`${prUrl}/acting`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      ...(fromUserId !== undefined ? { "x-purr-identity": keyOf(fromUserId) } : {}),
    },
    body: JSON.stringify({ identityKey: keyOf(userId) }),
  });

/** The PR number an event's locator names (`…#<number>`). */
const numberOf = (data: unknown): unknown =>
  typeof data === "object" && data !== null && "locator" in data && typeof data.locator === "string"
    ? Number(data.locator.slice(data.locator.lastIndexOf("#") + 1))
    : undefined;

const prActingNumbers = (events: { name: string; data: unknown }[]): number[] =>
  events
    .filter((e) => e.name === "pr-acting")
    .map((e) => numberOf(e.data))
    .filter((n): n is number => typeof n === "number");

/**
 * Publishes a `whitespace-mode` SSE event on the server's broker and waits for it on `events`,
 * proving deterministically (no sleep) that every earlier SSE event has already arrived.
 * Keeping `mode: "shown"` avoids flipping open sessions' whitespace mode.
 */
const flushEvents = async (
  origin: string,
  events: { events: { name: string; data: unknown }[] },
): Promise<void> => {
  const seen = events.events.filter((e) => e.name === "whitespace-mode").length;
  const res = await fetch(`${origin}/api/whitespace-mode`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "shown" }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  await eventually(
    () => events.events.filter((e) => e.name === "whitespace-mode").length > seen,
    "the whitespace-mode barrier event",
  );
};

void test("adding a third identity tells open tabs to re-read their choices", async (t) => {
  const secrets = createInMemorySecretStore();
  const s = await startWith(t, "purr-fresh-choices-third-", { secrets, others: [hubot] });
  const origin = new URL(s.pr).origin;
  readyPr2(s.root, s.head.oid);

  // Open PR 1 as octocat (default) and PR 2 as hubot (pinned).
  const pr1Before = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(pr1Before.identityKey, keyOf(octocat.userId));
  assert.deepEqual(pr1Before.choices, [
    wireIdentity({ userId: hubot.userId, login: hubot.login, color: "teal", label: null }),
  ]);

  const pr2Before = await bodyOf<PrActingPayload>(await putActing(s.pr2, hubot.userId));
  assert.equal(pr2Before.identityKey, keyOf(hubot.userId));
  assert.deepEqual(pr2Before.choices, [
    wireIdentity({ userId: octocat.userId, login: octocat.login, color: "purple", label: null }),
  ]);

  const events = await openEvents(origin);
  t.after(() => events.close());

  // Add carol as a third identity through POST /api/hosts/<host>/auth/token.
  s.gh.account.switchTo("token_carol", { id: carol.userId, login: carol.login });
  const added = await fetch(`${origin}/api/hosts/github.com/auth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
    },
    body: JSON.stringify({ token: "token_carol" }),
  });
  assert.equal(added.status, 200, await added.clone().text());

  await flushEvents(origin, events);
  assert.deepEqual(prActingNumbers(events.events), [1, 2], "one pr-acting per open tab");
  assert.equal(
    s.identities.liveFor({ userId: octocat.userId }),
    null,
    "comparing statuses does not build octocat's pinned context",
  );

  // Both tabs re-read their acting answers and see carol among their choices.
  const pr1After = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.equal(pr1After.identityKey, keyOf(octocat.userId));
  assert.deepEqual(pr1After.choices, [
    wireIdentity({ userId: hubot.userId, login: hubot.login, color: "teal", label: null }),
    wireIdentity({ userId: carol.userId, login: carol.login, color: "pink", label: null }),
  ]);

  const pr2After = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(pr2After.identityKey, keyOf(hubot.userId));
  assert.deepEqual(pr2After.choices, [
    wireIdentity({ userId: octocat.userId, login: octocat.login, color: "purple", label: null }),
    wireIdentity({ userId: carol.userId, login: carol.login, color: "pink", label: null }),
  ]);

  // Steady reads, a token rotation, and switching the host's active identity leave every
  // stored identity's `(userId, canAct)` unchanged, so nothing further is published.
  events.events.length = 0;

  await authOf(origin);
  s.gh.account.switchTo("token_carol_2", { id: carol.userId, login: carol.login });
  const rotated = await fetch(`${origin}/api/hosts/github.com/auth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
    },
    body: JSON.stringify({ token: "token_carol_2" }),
  });
  assert.equal(rotated.status, 200, await rotated.clone().text());

  const activated = await fetch(`${origin}/api/hosts/github.com/auth/identities/activate`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
    },
    body: JSON.stringify({ identityKey: keyOf(hubot.userId) }),
  });
  assert.equal(activated.status, 200, await activated.clone().text());

  await flushEvents(origin, events);
  assert.deepEqual(prActingNumbers(events.events), []);
});

void test("device-flow completion tells open tabs to re-read their choices", async (t) => {
  const root = initRepo(t, "purr-fresh-choices-device-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const secrets = createInMemorySecretStore();
  const gh = fakeGitHub(t, { secrets, others: [hubot], clientId: "client_purr" });

  const pending: { approve?: () => void } = {};
  const oauthFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_DEVICE_CODE_URL) {
      return oauthJson({
        device_code: "dev_code",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      });
    }
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      return oauthJson({
        access_token: "token_carol_app",
        refresh_token: "refresh_carol_app",
        expires_in: APP_TOKEN_TTL_MS / 1000,
        token_type: "bearer",
      });
    }
    throw new Error(`unexpected OAuth request to ${url}`);
  };
  const deviceFlow = createDeviceFlow({
    account: gh.account,
    clientId: "client_purr",
    fetch: oauthFetch,
    now: gh.account.now,
    sleep: (_ms, signal) =>
      new Promise<void>((resolve, reject) => {
        pending.approve = resolve;
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  });
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    deviceFlow,
  });
  answerReviews(gh);
  answerRoutingByDefault(gh);
  hooksOf(started.server);
  const pr2 = siblingPrUrl(started.pr, 2);
  readyPr2(root, head.oid);
  const origin = new URL(started.pr).origin;

  await bodyOf<PrActingPayload>(await getActing(started.pr));
  await bodyOf<PrActingPayload>(await putActing(pr2, hubot.userId));

  gh.account.switchTo("token_carol_app", { id: carol.userId, login: carol.login });
  const startedFlow = await fetch(`${origin}/api/hosts/github.com/auth/device`, {
    method: "POST",
    headers: { "x-purr-account": gh.account.revision() },
  });
  assert.equal(startedFlow.status, 200, await startedFlow.clone().text());

  const events = await openEvents(origin);
  t.after(() => events.close());

  // Release the device-flow poll without calling any `/api/hosts/<host>/auth/*` route afterwards.
  await eventually(() => pending.approve !== undefined, "a device flow waiting to poll");
  pending.approve?.();

  await eventually(() => {
    const nums = new Set(prActingNumbers(events.events));
    return nums.has(1) && nums.has(2);
  }, "pr-acting from device-flow completion for both open tabs");

  const pr2After = await bodyOf<PrActingPayload>(await getActing(pr2, hubot.userId));
  assert.deepEqual(pr2After.choices, [
    wireIdentity({ userId: octocat.userId, login: octocat.login, color: "purple", label: null }),
    wireIdentity({ userId: carol.userId, login: carol.login, color: "pink", label: null }),
  ]);
});

void test("adding a second identity and removing it tells open tabs to re-read their choices", async (t) => {
  const secrets = createInMemorySecretStore();
  const s = await startWith(t, "purr-fresh-choices-second-", { secrets });
  const origin = new URL(s.pr).origin;
  readyPr2(s.root, s.head.oid);

  const before = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.deepEqual(before.choices, []);
  const before2 = await bodyOf<PrActingPayload>(await getActing(s.pr2));
  assert.deepEqual(before2.choices, []);

  const events = await openEvents(origin);
  t.after(() => events.close());

  // Adding a second identity through POST /api/hosts/<host>/auth/token (1 -> 2, firing both `account.onChange`
  // and the `/api/hosts/<host>/auth/*` completion check) publishes exactly one `pr-acting` per open tab.
  s.gh.account.switchTo("token_hubot", { id: hubot.userId, login: hubot.login });
  const added = await fetch(`${origin}/api/hosts/github.com/auth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
    },
    body: JSON.stringify({ token: "token_hubot" }),
  });
  assert.equal(added.status, 200, await added.clone().text());

  await flushEvents(origin, events);
  assert.deepEqual(
    prActingNumbers(events.events),
    [1, 2],
    "exactly one pr-acting per open tab on 1 -> 2",
  );

  const withSecond = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.deepEqual(withSecond.choices, [
    wireIdentity({ userId: hubot.userId, login: hubot.login, color: "teal", label: null }),
  ]);

  // Another process replacing the second identity with another able to act still publishes once per tab.
  events.events.length = 0;

  const withOctocatOnly = (s.gh.account.settings.get().identities ?? []).filter(
    (i) => i.userId === octocat.userId,
  );
  s.gh.account.settings.set({
    ...s.gh.account.settings.get(),
    activeUserId: octocat.userId,
    identities: [
      ...withOctocatOnly,
      {
        userId: carol.userId,
        login: carol.login,
        ghAccount: carol.login,
        source: "gh",
        confirmed: true,
        addedAt: new Date(0).toISOString(),
        color: "pink",
      },
    ],
  });
  s.gh.account.switchTo("token_carol", { id: carol.userId, login: carol.login });
  await authOf(origin);
  await flushEvents(origin, events);
  assert.deepEqual(prActingNumbers(events.events), [1, 2]);
  const withCarol = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.deepEqual(withCarol.choices, [
    wireIdentity({ userId: carol.userId, login: carol.login, color: "pink", label: null }),
  ]);

  // Removing the non-active second identity (2 -> 1) fires no account `onChange`; the route
  // completion check publishes `pr-acting` once per tab so open tabs drop the removed choice.
  events.events.length = 0;

  const removed = await fetch(`${origin}/api/hosts/github.com/auth/identities/remove`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
    },
    body: JSON.stringify({ identityKey: keyOf(carol.userId) }),
  });
  assert.equal(removed.status, 200, await removed.clone().text());

  await flushEvents(origin, events);
  assert.deepEqual(prActingNumbers(events.events), [1, 2]);

  const afterRemove = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.deepEqual(afterRemove.choices, []);
});

void test("a pinned identity whose first load settles signed out tells open tabs to re-read their choices", async (t) => {
  const secrets = createInMemorySecretStore();
  const read = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (name === `github.com:${hubot.userId}`) {
      throw new SecretStoreError("keychain is locked");
    }
    return read(name);
  };
  const s = await startWith(t, "purr-fresh-choices-pinned-settle-", {
    secrets,
    others: [{ ...hubot, source: "app" }, carol],
  });
  const origin = new URL(s.pr).origin;

  // Before hubot's context is built, stored status lists hubot among PR 1's choices.
  const before = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(before.identityKey, keyOf(octocat.userId));
  assert.deepEqual(before.choices, [
    wireIdentity({ userId: hubot.userId, login: hubot.login, color: "teal", label: null }),
    wireIdentity({ userId: carol.userId, login: carol.login, color: "pink", label: null }),
  ]);

  const events = await openEvents(origin);
  t.after(() => events.close());

  // Building hubot's context hits the locked keychain and its first load settles signed out
  // without firing `onChange` or hitting `/api/hosts/<host>/auth/*`: open tabs are told at once.
  const hubotCtx = s.identities.contextFor({ userId: hubot.userId });
  await hubotCtx.account.ready;
  assert.equal(hubotCtx.account.state().kind, "signed-out");

  await flushEvents(origin, events);
  assert.deepEqual(prActingNumbers(events.events), [1]);

  const after = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.deepEqual(after.choices, [
    wireIdentity({ userId: carol.userId, login: carol.login, color: "pink", label: null }),
  ]);
});

void test("a pinned identity signing out tells other open tabs to re-read their choices", async (t) => {
  const secrets = createInMemorySecretStore();
  const s = await startWith(t, "purr-fresh-choices-pinned-signout-", {
    secrets,
    others: [{ ...hubot, source: "app" }, carol],
  });
  const origin = new URL(s.pr).origin;
  readyPr2(s.root, s.head.oid);

  const before = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(before.identityKey, keyOf(octocat.userId));
  assert.deepEqual(before.choices, [
    wireIdentity({ userId: hubot.userId, login: hubot.login, color: "teal", label: null }),
    wireIdentity({ userId: carol.userId, login: carol.login, color: "pink", label: null }),
  ]);
  await bodyOf<PrActingPayload>(await putActing(s.pr2, carol.userId));

  const carolCtx = s.identities.contextFor({ userId: carol.userId });
  const lease = await carolCtx.account.lease();
  const events = await openEvents(origin);
  t.after(() => events.close());

  await carolCtx.account.reportUnauthorized(lease, fingerprint("token_carol"));
  assert.equal(carolCtx.account.state().kind, "signed-out");

  await flushEvents(origin, events);
  assert.deepEqual(prActingNumbers(events.events), [1, 2], "one pr-acting per bound tab");
  assert.equal(s.identities.liveFor({ userId: hubot.userId }), null, "hubot stays unbuilt");
  assert.equal(
    s.gh.account.secretReads()[`github.com:${hubot.userId}`],
    undefined,
    "comparing statuses reads no keychain secret",
  );

  const after = await bodyOf<PrActingPayload>(await getActing(s.pr, octocat.userId));
  assert.deepEqual(after.choices, [
    wireIdentity({ userId: hubot.userId, login: hubot.login, color: "teal", label: null }),
  ]);
});

void test("with one identity nothing is published on a rotation", async (t) => {
  const s = await startWith(t, "purr-fresh-choices-single-rotation-", {});
  const origin = new URL(s.pr).origin;

  const before = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(before.identityKey, keyOf(octocat.userId));
  assert.deepEqual(before.choices, []);

  const events = await openEvents(origin);
  t.after(() => events.close());

  // 1. Silent gh token rotation for the same user.
  s.gh.account.switchTo("token_octocat_2", { id: octocat.userId, login: octocat.login });
  s.gh.account.advance(APP_TOKEN_TTL_MS);
  const lease = await s.gh.account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "token_octocat_2");

  // 2. Re-authenticating the same user through POST /api/hosts/<host>/auth/gh (fires both `onChange` and the
  // `/api/hosts/<host>/auth/*` completion check) and reading GET /api/hosts/<host>.
  s.gh.account.switchTo("token_octocat_3", { id: octocat.userId, login: octocat.login });
  const reauth = await fetch(`${origin}/api/hosts/github.com/auth/gh`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
    },
    body: JSON.stringify({ ghAccount: octocat.login }),
  });
  assert.equal(reauth.status, 200, await reauth.clone().text());
  await authOf(origin);

  await flushEvents(origin, events);
  assert.deepEqual(prActingNumbers(events.events), []);
});

void test("with at most one identity nothing is published across sign-out and sign-in", async (t) => {
  const secrets = createInMemorySecretStore();
  const s = await startWith(t, "purr-fresh-choices-single-transitions-", { secrets });
  const origin = new URL(s.pr).origin;

  const before = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(before.identityKey, keyOf(octocat.userId));
  assert.deepEqual(before.choices, []);

  const lease = await s.gh.account.lease();
  const events = await openEvents(origin);
  t.after(() => events.close());

  // 1 -> 1 (`active` -> `needs-sign-in`), 1 -> 0 (`sign-out`), and 0 -> 1 (`token` sign-in):
  // choices stay empty throughout, so no `pr-acting` event is published.
  await s.gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  assert.equal(s.gh.account.state().kind, "signed-out");

  const signedOut = await fetch(`${origin}/api/hosts/github.com/auth/sign-out`, {
    method: "POST",
    headers: { "x-purr-account": s.gh.account.revision() },
  });
  assert.equal(signedOut.status, 200, await signedOut.clone().text());

  s.gh.account.switchTo("token_octocat_back", { id: octocat.userId, login: octocat.login });
  const signedIn = await fetch(`${origin}/api/hosts/github.com/auth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
    },
    body: JSON.stringify({ token: "token_octocat_back" }),
  });
  assert.equal(signedIn.status, 200, await signedIn.clone().text());

  await flushEvents(origin, events);
  assert.deepEqual(prActingNumbers(events.events), []);
});
