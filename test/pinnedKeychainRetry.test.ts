// A pinned identity the system keychain refused (PR 4c-2a, Task A2): a restored tab naming it
// stays bound to it instead of being re-routed, and its acting answer names the refusal
// (`keychainRefused`) beside Try again. Two stored identities: octocat (the default, gh) and
// hubot (purr's app, its keychain entry refused with SecretStoreError).

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuthPayload, PrActingPayload } from "@purr/api-types";
import { GITHUB_ACCESS_TOKEN_URL } from "@purr/constants";
import {
  keychainRefusalCopy,
  keychainRefusalWarning,
  serializeCredential,
  type Lease,
} from "../src/account/account.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { SecretStoreError } from "../src/account/secrets.ts";
import { actingCandidates } from "../src/identityContexts.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import {
  APP_TOKEN_TTL_MS,
  asHubot,
  eventually,
  hubot,
  readyPr2,
  ref2,
  startSingleIdentity,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { openEvents } from "./helpers/sseClient.ts";

const octocat = { login: "octocat", userId: "U_octocat" };
const hubotKey = `github.com:${hubot.userId}`;

/** An identity's key on github.com: what the wire names it by. */
const keyOf = (userId: string): string => builtIdentityKey("github.com", userId);

/** The tab copy naming `login`, worded by the account (Settings uses the same copy). */
const refusalOf = (login: string, again = false): string =>
  keychainRefusalWarning([login], { again });

const asRecord = (text: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? { ...value } : {};
  } catch {
    return {};
  }
};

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

const retryKeychain = (origin: string, revision: string): Promise<Response> =>
  fetch(`${origin}/api/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": revision },
  });

const locatorOf = (data: unknown): unknown =>
  typeof data === "object" && data !== null && "locator" in data ? data.locator : undefined;

/** The locator of `octo/smoke#number` on github.com: what an event names a PR by. */
const prLocator = (number: number): string =>
  builtLocator("github.com", { owner: "octo", repo: "smoke", number });

/** A server with octocat (default) and hubot (app) stored, hubot's keychain read refused. */
const startRefused = async (t: Parameters<typeof startWith>[0], prefix: string) => {
  const secrets = createInMemorySecretStore();
  const keychain = { refusing: true, hubotReads: 0 };
  const read = secrets.get.bind(secrets);
  // As the system store: once refused, reads fail without asking the keychain until Try again.
  let refused = false;
  secrets.allowAgain = () => {
    refused = false;
  };
  secrets.get = async (name) => {
    if (name === hubotKey) {
      if (refused) throw new SecretStoreError("keychain access refused");
      keychain.hubotReads++;
      if (keychain.refusing) {
        refused = true;
        throw new SecretStoreError("keychain is locked");
      }
    }
    return read(name);
  };
  const s = await startWith(t, prefix, { secrets, others: [{ ...hubot, source: "app" }] });
  readyPr2(s.root, s.head.oid);
  return { ...s, keychain, origin: new URL(s.pr).origin };
};

void test("a restored tab (unbound PR, GET acting naming hubot, hubot's keychain refused) stays bound to hubot: acting has userId hubot, keychainRefused naming @hubot, choices [octocat]; GET session answers 409 identity-signed-out naming @hubot", async (t) => {
  const s = await startRefused(t, "purr-pinned-keychain-restore-");
  assert.equal(s.hook.identityOf(ref2), undefined, "a fresh server holds no binding");

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.login, hubot.login);
  assert.equal(acting.keychainRefused, refusalOf("hubot"));
  assert.equal(acting.notice, null);
  assert.deepEqual(acting.choices, [
    { identityKey: keyOf(octocat.userId), login: octocat.login, color: "purple", label: null },
  ]);
  assert.deepEqual(s.hook.identityOf(ref2), asHubot);
  const hubotCtx = s.identities.liveFor(asHubot);
  assert.ok(hubotCtx);
  assert.equal(acting.revision, hubotCtx.account.revision());
  // Concrete: a usable preference (octocat) would move a provisional binding silently.
  const named = await bodyOf<PrActingPayload>(await getActing(s.pr2, octocat.userId));
  assert.equal(named.identityKey, keyOf(hubot.userId));
  assert.deepEqual(s.hook.identityOf(ref2), asHubot);

  const session = await fetch(`${s.pr2}/session`, {
    headers: { "x-purr-identity": keyOf(hubot.userId) },
  });
  const body = asRecord(await session.text());
  assert.equal(session.status, 409, JSON.stringify(body));
  assert.equal(body.code, "identity-signed-out");
  assert.equal(body.message, "@hubot is signed out of purr");
  assert.deepEqual(s.hook.identityOf(ref2), asHubot, "the tab stays on hubot");
  assert.equal(s.keychain.hubotReads, 1, "the acting and session reads share one keychain read");
});

void test("two stored, hubot refused and loaded (actingCandidates 1): keychainRefused is present", async (t) => {
  const s = await startRefused(t, "purr-pinned-keychain-loaded-");
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal(hubotCtx.account.state().kind, "signed-out");
  assert.deepEqual(
    actingCandidates(s.identities).map((i) => i.userId),
    [octocat.userId],
  );

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.keychainRefused, refusalOf("hubot"));
  assert.deepEqual(acting.choices, [
    { identityKey: keyOf(octocat.userId), login: octocat.login, color: "purple", label: null },
  ]);
  // The default's own tab names no refusal.
  const pr1 = await bodyOf<PrActingPayload>(await getActing(s.pr));
  assert.equal(pr1.identityKey, keyOf(octocat.userId));
  assert.equal("keychainRefused" in pr1, false);
});

void test("a fallback-bound PR meeting a refused hubot preference binds hubot concretely", async (t) => {
  const s = await startRefused(t, "purr-pinned-keychain-fallback-");
  // A header-less read binds PR 2 to the default, provisionally ("fallback").
  await fetch(`${s.pr2}/merge`);
  assert.deepEqual(s.hook.identityOf(ref2), { userId: octocat.userId });

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.keychainRefused, refusalOf("hubot"));
  assert.equal(acting.notice, null);
  assert.deepEqual(s.hook.identityOf(ref2), asHubot);
  // Concrete: neither a later header-less read nor a usable preference (octocat) moves it; a
  // provisional binding would follow the preference silently.
  await fetch(`${s.pr2}/merge`);
  assert.deepEqual(s.hook.identityOf(ref2), asHubot);
  const named = await bodyOf<PrActingPayload>(await getActing(s.pr2, octocat.userId));
  assert.equal(named.identityKey, keyOf(hubot.userId));
  assert.deepEqual(s.hook.identityOf(ref2), asHubot);
});

void test("a routed PR meeting a refused hubot preference stays on its routed identity", async (t) => {
  const s = await startRefused(t, "purr-pinned-keychain-routed-");
  // A new tab's acting read with no identity routes PR 2: octocat is the requested reviewer.
  const routed = await bodyOf<PrActingPayload>(await getActing(s.pr2));
  assert.equal(routed.identityKey, keyOf(octocat.userId));

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(acting.identityKey, keyOf(octocat.userId), "a routed binding stays where it is");
  assert.equal("keychainRefused" in acting, false);
  assert.deepEqual(s.hook.identityOf(ref2), { userId: octocat.userId });
});

void test("a rejected hubot preference still re-routes to the default", async (t) => {
  // Characterization: a dead credential (not the keychain) keeps 4a/4b's re-route.
  const s = await startWith(t, "purr-pinned-keychain-rejected-", { others: [hubot] });
  readyPr2(s.root, s.head.oid);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  const lease: Lease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  const state = hubotCtx.account.state();
  assert.equal(state.kind === "signed-out" ? state.reason : state.kind, "rejected");

  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.equal("keychainRefused" in acting, false);
  assert.deepEqual(s.hook.identityOf(ref2), { userId: octocat.userId });
});

void test("keychain Try again revives hubot, publishes pr-acting for its PR, and the next acting answer has no keychainRefused", async (t) => {
  const s = await startRefused(t, "purr-pinned-keychain-revive-");
  const before = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(before.keychainRefused, refusalOf("hubot"));
  const hubotCtx = s.identities.liveFor(asHubot);
  assert.ok(hubotCtx);
  const events = await openEvents(s.origin);
  t.after(() => events.close());

  s.keychain.refusing = false;
  const res = await retryKeychain(s.origin, s.gh.account.revision());
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(hubotCtx.account.state().kind, "signed-in");
  await eventually(
    () => events.events.some((e) => e.name === "pr-acting" && locatorOf(e.data) === prLocator(2)),
    "a pr-acting event for PR 2",
  );

  const after = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(after.identityKey, keyOf(hubot.userId));
  assert.equal(after.revision, hubotCtx.account.revision());
  assert.notEqual(after.revision, before.revision);
  assert.equal("keychainRefused" in after, false);
});

void test("a second refusal answers keychainRefusalWarning's again variant naming @hubot (state.refusedAgain set), never the sign-in screen's copy", async (t) => {
  const s = await startRefused(t, "purr-pinned-keychain-again-");
  const before = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(before.keychainRefused, refusalOf("hubot"));
  const hubotCtx = s.identities.liveFor(asHubot);
  assert.ok(hubotCtx);

  const res = await retryKeychain(s.origin, s.gh.account.revision());
  assert.equal(res.status, 200, await res.clone().text());
  const state = hubotCtx.account.state();
  assert.equal(state.kind, "signed-out");
  assert.equal(state.kind === "signed-out" ? state.refusedAgain : undefined, true);
  assert.equal(hubotCtx.account.revision(), before.revision, "a refused retry moves nothing");

  const after = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(after.identityKey, keyOf(hubot.userId));
  assert.equal(after.keychainRefused, refusalOf("hubot", true));
  assert.notEqual(after.keychainRefused, state.kind === "signed-out" ? state.error : undefined);
  assert.notEqual(after.keychainRefused, keychainRefusalCopy(process.platform, { again: true }));
});

void test("a pinned unsaved rotation is still retried by POST /api/auth/keychain-retry and still warned in GET /api/auth", async (t) => {
  // Characterization (I2): Settings and the retry loop keep `keychainRetry`, which also covers
  // a signed-in pinned account holding a rotated credential the keychain would not save.
  const secrets = createInMemorySecretStore();
  const saving = { refusing: false };
  const write = secrets.set.bind(secrets);
  let hubotSaves = 0;
  secrets.set = async (name, value) => {
    if (name === hubotKey) hubotSaves++;
    if (saving.refusing && name === hubotKey) throw new SecretStoreError("keychain is locked");
    return write(name, value);
  };
  const tokens: Record<string, { id: string; login: string }> = {
    token_octocat: { id: octocat.userId, login: octocat.login },
    token_hubot: { id: hubot.userId, login: hubot.login },
    token_hubot_2: { id: hubot.userId, login: hubot.login },
  };
  const s = await startWith(t, "purr-pinned-keychain-rotation-", {
    secrets,
    others: [{ ...hubot, source: "app" }],
    clientId: "client_purr",
    fetchViewer: async (lease) => {
      const rest = lease.profile.rest;
      const token = rest === null ? null : lease.authorize(rest);
      const viewer = token === null ? undefined : tokens[token];
      if (!viewer) throw Object.assign(new Error("Bad credentials"), { status: 401 });
      return viewer;
    },
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      assert.equal(url, GITHUB_ACCESS_TOKEN_URL);
      return new Response(
        JSON.stringify({
          access_token: "token_hubot_2",
          refresh_token: "refresh_hubot_2",
          expires_in: APP_TOKEN_TTL_MS / 1000,
          token_type: "bearer",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });
  readyPr2(s.root, s.head.oid);
  const origin = new URL(s.pr).origin;
  secrets.data.set(
    hubotKey,
    serializeCredential({
      accessToken: "token_hubot",
      refreshToken: "refresh_hubot",
      expiresAt: s.gh.account.now() + APP_TOKEN_TTL_MS,
      clientId: "client_purr",
    }),
  );
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal(hubotCtx.account.state().kind, "signed-in");

  // The token expires; the refresh works but the keychain will not save the rotated pair.
  saving.refusing = true;
  s.gh.account.advance(APP_TOKEN_TTL_MS);
  const lease = await hubotCtx.account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "token_hubot_2");
  const unsaved = hubotCtx.account.state();
  assert.equal(unsaved.kind, "signed-in");
  assert.equal("keychainRetry" in unsaved ? unsaved.keychainRetry : undefined, true);

  const auth = await bodyOf<AuthPayload>(await fetch(`${origin}/api/auth`));
  assert.equal(auth.keychainRetry, true);
  assert.match(auth.warning ?? "", /@hubot/);
  // Not a refusal of the tab's identity: its acting answer names none.
  const acting = await bodyOf<PrActingPayload>(await getActing(s.pr2, hubot.userId));
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal("keychainRefused" in acting, false);

  saving.refusing = false;
  const savesBefore = hubotSaves;
  const res = await retryKeychain(origin, s.gh.account.revision());
  assert.equal(res.status, 200, await res.clone().text());
  assert.ok(hubotSaves > savesBefore, "the retry saved hubot's rotated pair");
  const saved = hubotCtx.account.state();
  assert.equal("keychainRetry" in saved, false);
  const after = await bodyOf<AuthPayload>(res);
  assert.equal(after.keychainRetry, undefined);
});

void test("the default's own keychain refusal keeps today's global answers; no tab has keychainRefused", async (t) => {
  const s = await startSingleIdentity(t, "purr-pinned-keychain-default-");
  // hubot is stored through purr's app too, loaded and signed in before the keychain locks.
  const saved = s.gh.account.settings.get();
  s.gh.account.settings.set({
    ...saved,
    identities: [
      ...(saved.identities ?? []),
      {
        userId: hubot.userId,
        login: hubot.login,
        source: "app",
        confirmed: true,
        addedAt: new Date(0).toISOString(),
        color: "teal",
      },
    ],
  });
  s.secrets.data.set(
    hubotKey,
    serializeCredential({
      accessToken: "token_hubot",
      refreshToken: "refresh_hubot",
      expiresAt: s.gh.account.now() + 10 * APP_TOKEN_TTL_MS,
      clientId: "client_purr",
    }),
  );
  s.knowToken("token_hubot", { id: hubot.userId, login: hubot.login });
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.notEqual(hubotCtx.account.state().kind, "signed-out");

  // The default's token expires and the keychain refuses its refresh token.
  s.gh.account.advance(APP_TOKEN_TTL_MS + 1);
  s.keychain.refusing = true;
  const refused = await fetch(`${s.pr}/review?refresh=1`);
  assert.equal(refused.status, 401, await refused.clone().text());
  const state = s.gh.account.state();
  assert.equal(state.kind === "signed-out" ? state.reason : state.kind, "keychain");

  const auth = asRecord(await (await fetch(`${new URL(s.pr).origin}/api/auth`)).text());
  assert.equal(auth.state, "signed-out");
  assert.equal(auth.reason, "keychain");
  assert.equal(auth.error, keychainRefusalCopy(process.platform));
  assert.equal(auth.keychainRetry, true);

  for (const userId of [undefined, octocat.userId, hubot.userId]) {
    const res = await getActing(s.pr, userId);
    const text = await res.text();
    assert.equal(res.status, 200, `acting as ${userId ?? "nobody"}: ${text}`);
    assert.ok(!text.includes("keychainRefused"), `acting as ${userId ?? "nobody"}: ${text}`);
  }
});

void test("reviving a refused pinned identity while the default is signed out tells every window to read auth again, as a label change does", async (t) => {
  const secrets = createInMemorySecretStore();
  const read = secrets.get.bind(secrets);
  let refusing = true;
  let refused = false;
  secrets.allowAgain = () => {
    refused = false;
  };
  secrets.get = async (name) => {
    if (name === `github.com:${hubot.userId}`) {
      if (refused) throw new SecretStoreError("keychain access refused");
      if (refusing) {
        refused = true;
        throw new SecretStoreError("keychain is locked");
      }
    }
    return read(name);
  };
  const s = await startWith(
    t,
    "purr-acting-set-auth-event-",
    { secrets, others: [{ ...hubot, source: "app" }] },
    { reachRefresh: false },
  );
  readyPr2(s.root, s.head.oid);
  const origin = new URL(s.pr).origin;
  const acting = await fetch(`${s.pr2}/acting`, {
    headers: { "x-purr-identity": keyOf(hubot.userId) },
  });
  assert.equal(acting.status, 200);
  const lease = await s.gh.account.lease();
  await s.gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  const before = await bodyOf<AuthPayload>(await fetch(`${origin}/api/auth`));
  assert.equal(before.anyCanAct, false);

  const events = await openEvents(origin);
  t.after(() => events.close());
  // A label change moves the identity list (every bound tab re-reads its acting answer) and the
  // auth answer every window shows.
  const profile = await fetch(`${origin}/api/auth/identities/profile`, {
    method: "POST",
    headers: { "x-purr-account": s.gh.account.revision(), "content-type": "application/json" },
    body: JSON.stringify({ identityKey: keyOf(hubot.userId), label: "Work" }),
  });
  assert.equal(profile.status, 200);
  await eventually(() => events.events.some((e) => e.name === "pr-acting"), "a tab event");
  await eventually(
    () => events.events.some((e) => e.name === "auth-changed"),
    "auth-changed for the new label",
  );
  const authEvents = (): number => events.events.filter((e) => e.name === "auth-changed").length;
  const afterLabel = authEvents();

  refusing = false;
  const retry = await fetch(`${origin}/api/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": s.gh.account.revision() },
  });
  assert.equal(retry.status, 200);
  assert.equal((await bodyOf<AuthPayload>(retry)).anyCanAct, true);
  await eventually(() => authEvents() > afterLabel, "auth-changed once hubot can act");
});

void test("with the default rejected, a pinned identity the keychain refused is still named in GET /api/auth with keychainRetry, and Try again revives it", async (t) => {
  const s = await startRefused(t, "purr-pinned-keychain-default-rejected-");
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  const lease = await s.gh.account.lease();
  await s.gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));

  const auth = await bodyOf<AuthPayload>(await fetch(`${s.origin}/api/auth`));
  assert.equal(auth.state, "signed-out");
  assert.equal(auth.reason, "rejected");
  assert.equal(auth.anyCanAct, false);
  assert.equal(auth.keychainRetry, true);
  assert.equal(auth.warning, refusalOf("hubot"));
  assert.equal(
    auth.identities.find((identity) => identity.identityKey === keyOf(hubot.userId))?.status,
    "needs-sign-in",
  );

  s.keychain.refusing = false;
  const retried = await bodyOf<AuthPayload>(await retryKeychain(s.origin, auth.revision));
  assert.equal(retried.anyCanAct, true);
  assert.equal(hubotCtx.account.state().kind, "signed-in");
});
