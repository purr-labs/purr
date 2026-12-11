// A stored identity's GitHub login rename (PR 4c-2a, Task A3): GitHub's `viewer { login }` on a
// review read (or `viewer { id login }` on the boot read) names a new login for the same user
// under a current lease. With two identities that can act, the account adopts it with no
// generation move (principal, fingerprint entry, stored entry's `login`), and every bound tab
// hears `pr-acting`. Nothing else moves; an observation that no longer applies writes nothing.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { PrActingPayload, ReviewPayload } from "@purr/api-types";
import { GITHUB_ACCESS_TOKEN_URL } from "@purr/constants";
import { serializeCredential, type Lease, type LoginObservation } from "../src/account/account.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { SecretStoreError } from "../src/account/secrets.ts";
import { addEntry, loadOutbox } from "../src/outbox.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import {
  APP_TOKEN_TTL_MS,
  asHubot,
  eventually,
  hubot,
  answerBuildAs,
  pullRequest,
  readyPr2,
  ref2,
  reviewReadAnswer,
  routingAnswer,
  startTwoIdentities,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { openEvents } from "./helpers/sseClient.ts";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";

const octocat = { login: "octocat", userId: "U_octocat" };
const RENAMED_HUBOT = "hubot-renamed";
const RENAMED_OCTOCAT = "octocat-renamed";

const bodyOf = async <T>(response: Response): Promise<T> => {
  const text = await response.text();
  assert.ok(response.ok, `expected 2xx, got ${response.status}: ${text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  return JSON.parse(text) as T;
};

const locatorOf = (data: unknown): unknown =>
  typeof data === "object" && data !== null && "locator" in data ? data.locator : undefined;

/** The locator of `octo/smoke#number` on github.com: what an event names a PR by. */
const prLocator = (number: number): string =>
  builtLocator("github.com", { owner: "octo", repo: "smoke", number });

/** An identity's key on github.com: what the wire names it by. */
const keyOf = (userId: string): string => builtIdentityKey("github.com", userId);

const storedLogin = (gh: FakeGitHub, userId: string): string | undefined =>
  gh.account.settings.get().identities?.find((i) => i.userId === userId)?.login;

const asIdentity = (userId: string): RequestInit => ({
  headers: { "x-purr-identity": keyOf(userId) },
});

const hubotKey = `github.com:${hubot.userId}`;
/** The token hubot's expired credential refreshes to: its fingerprint is not on record. */
const REFRESHED_HUBOT_TOKEN = "token_hubot_2";

/**
 * octocat (the default, gh) and hubot (purr's app), hubot renamed on GitHub while purr was
 * closed: its stored credential has expired, so loading it refreshes to a token whose
 * fingerprint is unknown, and the verification GitHub answers names `hubot-renamed`. With
 * `refusing`, the keychain refuses hubot's entry until `keychain.refusing` is cleared.
 */
const startRenamedWhileClosed = async (
  t: Parameters<typeof startWith>[0],
  prefix: string,
  opts: { refusing?: boolean } = {},
) => {
  const secrets = createInMemorySecretStore();
  const keychain = { refusing: opts.refusing === true };
  const read = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (keychain.refusing && name === hubotKey) throw new SecretStoreError("keychain is locked");
    return read(name);
  };
  const viewers: Record<string, { id: string; login: string }> = {
    token_octocat: { id: octocat.userId, login: octocat.login },
    [REFRESHED_HUBOT_TOKEN]: { id: hubot.userId, login: RENAMED_HUBOT },
  };
  const s = await startWith(t, prefix, {
    secrets,
    others: [{ ...hubot, source: "app" }],
    clientId: "client_purr",
    fetchViewer: async (lease) => {
      const rest = lease.profile.rest;
      const token = rest === null ? null : lease.authorize(rest);
      const viewer = token === null ? undefined : viewers[token];
      if (!viewer) throw Object.assign(new Error("Bad credentials"), { status: 401 });
      return viewer;
    },
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      assert.equal(url, GITHUB_ACCESS_TOKEN_URL);
      return new Response(
        JSON.stringify({
          access_token: REFRESHED_HUBOT_TOKEN,
          refresh_token: "refresh_hubot_2",
          expires_in: APP_TOKEN_TTL_MS / 1000,
          token_type: "bearer",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });
  readyPr2(s.root, s.head.oid);
  secrets.data.set(
    hubotKey,
    serializeCredential({
      accessToken: "token_hubot",
      refreshToken: "refresh_hubot",
      expiresAt: s.gh.account.now() - 1,
      clientId: "client_purr",
    }),
  );
  return { ...s, keychain, origin: new URL(s.pr).origin };
};

const loginOf = (state: ReturnType<FakeGitHub["account"]["state"]>): string =>
  state.kind === "signed-in" ? state.principal.login : state.kind;

/** Review reads sent as `asker` answer `login` from now on. */
const answerViewerAs = (gh: FakeGitHub, asker: string, login: string): void => {
  gh.respondAlways("viewer{login}", reviewReadAnswer(login), { as: asker });
};

/**
 * hubot re-reads its last review on PR 2 (as a re-read after its own post does) and GitHub
 * answers its new login; resolves once the login is stored.
 */
const renameHubot = async (s: Awaited<ReturnType<typeof startTwoIdentities>>): Promise<void> => {
  answerViewerAs(s.gh, hubot.login, RENAMED_HUBOT);
  // Once renamed, its reads are sent as the new login.
  answerViewerAs(s.gh, RENAMED_HUBOT, RENAMED_HUBOT);
  const lookup = await s.hubotCtx.github.viewerLastReview("octo/smoke", 2);
  assert.equal(lookup.login, RENAMED_HUBOT);
  await eventually(
    () => storedLogin(s.gh, hubot.userId) === RENAMED_HUBOT,
    "hubot's stored login follows the rename",
  );
};

void test("a renamed pinned identity: its first session read answering viewer hubot-renamed stores the login, publishes pr-acting for its tabs, and GET acting answers hubot-renamed", async (t) => {
  const s = await startWith(t, "purr-login-rename-pinned-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  readyPr2(s.root, s.head.oid);
  await s.hook.rebind(ref2, asHubot);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());

  // PR 2's session reads hubot's last review, and GitHub answers the new login.
  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  answerViewerAs(s.gh, hubot.login, RENAMED_HUBOT);
  answerViewerAs(s.gh, RENAMED_HUBOT, RENAMED_HUBOT);
  const opened = await fetch(`${s.pr2}/session`, asIdentity(hubot.userId));
  assert.equal(opened.status, 200, await opened.clone().text());
  await eventually(
    () => storedLogin(s.gh, hubot.userId) === RENAMED_HUBOT,
    "hubot's stored login follows the rename",
  );
  const state = hubotCtx.account.state();
  assert.equal(state.kind === "signed-in" ? state.principal.login : state.kind, RENAMED_HUBOT);
  await eventually(
    () => events.events.some((e) => e.name === "pr-acting" && locatorOf(e.data) === prLocator(2)),
    "a pr-acting event for PR 2",
  );

  const acting = await bodyOf<PrActingPayload>(
    await fetch(`${s.pr2}/acting`, asIdentity(hubot.userId)),
  );
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.login, RENAMED_HUBOT);
  // The default identity's tab offers the renamed login as its choice.
  const pr1 = await bodyOf<PrActingPayload>(await fetch(`${s.pr}/acting`));
  assert.deepEqual(pr1.choices, [
    { identityKey: keyOf(hubot.userId), login: RENAMED_HUBOT, color: "teal", label: null },
  ]);
});

void test("a renamed default identity: GET /api/auth answers the new login and the stored entry follows", async (t) => {
  const s = await startTwoIdentities(t, "purr-login-rename-default-");
  answerViewerAs(s.gh, octocat.login, RENAMED_OCTOCAT);
  answerViewerAs(s.gh, RENAMED_OCTOCAT, RENAMED_OCTOCAT);
  const revision = s.gh.account.revision();

  const lookup = await s.gh.github.viewerLastReview("octo/smoke", 1);
  assert.equal(lookup.login, RENAMED_OCTOCAT);
  await eventually(
    () => storedLogin(s.gh, octocat.userId) === RENAMED_OCTOCAT,
    "octocat's stored login follows the rename",
  );
  const auth = await bodyOf<{ login: string | null; identities: { login: string }[] }>(
    await fetch(`${new URL(s.pr1).origin}/api/auth`),
  );
  assert.equal(auth.login, RENAMED_OCTOCAT);
  assert.deepEqual(
    auth.identities.map((i) => i.login),
    [RENAMED_OCTOCAT, hubot.login],
  );
  assert.equal(s.gh.account.revision(), revision, "a rename moves no generation");
});

void test("a rename keeps the account revision, the session, the outbox holding and the pending review", async (t) => {
  const s = await startTwoIdentities(t, "purr-login-rename-keeps-");
  const stateDir = storageRoot("state", "github.com");
  // Held: owned by a user purr does not store, so it never replays.
  addEntry(
    "octo/smoke",
    2,
    "PR_smoke2",
    { kind: "conversation", body: "from monalisa" },
    { host: "github.com", userId: "U_monalisa", login: "monalisa" },
    stateDir,
  );
  const pending = pullRequest({
    id: "PR_smoke2",
    reviews: { nodes: [{ id: "PRR_hubot", body: "" }] },
  });
  for (const as of [hubot.login, RENAMED_HUBOT]) {
    s.gh.respondAlways("reviews(states:[PENDING]", pending, { as });
  }
  const before = await bodyOf<ReviewPayload>(
    await fetch(`${s.pr2}/review?refresh=1`, asIdentity(hubot.userId)),
  );
  // The default's tab and session too.
  const entry1 = s.sessions.peekEntry(s.ref1);
  assert.equal(before.pending?.id, "PRR_hubot");
  assert.equal(before.heldOutbox?.length, 1);
  const outboxBefore = loadOutbox("octo/smoke", 2, stateDir);
  const hubotRevision = s.hubotCtx.account.revision();
  const defaultRevision = s.gh.account.revision();
  const entry = s.sessions.peekEntry(ref2);
  assert.ok(entry);
  const session = entry.session;

  await renameHubot(s);

  assert.equal(s.hubotCtx.account.revision(), hubotRevision);
  assert.equal(s.gh.account.revision(), defaultRevision);
  const after = s.sessions.peekEntry(ref2);
  assert.equal(after, entry, "the session entry stays");
  assert.equal(s.sessions.peekEntry(s.ref1), entry1);
  assert.equal(after?.session, session);
  assert.notEqual(after?.viewerStale, true, "its viewer slice stays");
  assert.deepEqual(loadOutbox("octo/smoke", 2, stateDir), outboxBefore);
  const review = await bodyOf<ReviewPayload>(
    await fetch(`${s.pr2}/review`, {
      headers: { "x-purr-identity": keyOf(hubot.userId), "x-purr-account": hubotRevision },
    }),
  );
  assert.equal(review.pending?.id, "PRR_hubot");
  assert.deepEqual(review.heldOutbox, before.heldOutbox);
});

void test("a relaunch after a rename reads the new login (fingerprint entry rewritten)", async (t) => {
  const s = await startTwoIdentities(t, "purr-login-rename-relaunch-");
  await renameHubot(s);
  assert.equal(s.gh.account.fingerprints.get(fingerprint("token_hubot"))?.login, RENAMED_HUBOT);

  // A relaunch: a new account over the same settings, fingerprints and gh, reading no viewer.
  const relaunched = s.gh.account.pinned(hubot.userId);
  await relaunched.ready;
  const state = relaunched.state();
  assert.equal(state.kind === "signed-in" ? state.principal.login : state.kind, RENAMED_HUBOT);
  assert.equal(
    relaunched.identities().find((i) => i.userId === hubot.userId)?.login,
    RENAMED_HUBOT,
  );
});

void test("an observation queued behind a switch to another user is dropped: hubot's principal, fingerprint and entry keep hubot", async (t) => {
  // The default's switch to hubot holds the credential lock until released; the rename of
  // octocat it overtakes is queued behind it in the default account's step queue.
  const secrets = createInMemorySecretStore();
  const exclusive = secrets.exclusive.bind(secrets);
  const lock = {
    held: false,
    reached: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
  secrets.exclusive = (fn) => {
    if (!lock.held) return exclusive(fn);
    lock.held = false;
    lock.reached.resolve();
    return exclusive(async () => {
      await lock.release.promise;
      return fn();
    });
  };
  const s = await startWith(t, "purr-login-rename-queued-", { secrets, others: [hubot] });
  await s.gh.account.ready;
  const heard: LoginObservation[] = [];
  t.after(s.gh.account.onLoginObserved((observed) => heard.push(observed)));
  const lease: Lease = await s.gh.account.lease();

  lock.held = true;
  const switching = s.gh.account.activateIdentity(hubot.userId);
  await lock.reached.promise;
  s.gh.account.observeLogin(lease, { login: RENAMED_OCTOCAT });
  assert.deepEqual(heard, [
    { login: RENAMED_OCTOCAT, userId: octocat.userId, generation: lease.generation },
  ]);
  lock.release.resolve();
  await switching;
  // Queued after the server's own adoption: both have run once this settles.
  assert.equal(await s.gh.account.adoptLogin(heard[0]!), false);

  const state = s.gh.account.state();
  assert.equal(state.kind === "signed-in" ? state.principal.login : state.kind, hubot.login);
  assert.equal(state.kind === "signed-in" ? state.principal.userId : state.kind, hubot.userId);
  assert.equal(s.gh.account.fingerprints.get(fingerprint("token_hubot"))?.login, hubot.login);
  assert.equal(storedLogin(s.gh, hubot.userId), hubot.login);
  assert.equal(storedLogin(s.gh, octocat.userId), octocat.login);
});

void test("a viewer login read under an older generation is ignored", async (t) => {
  const s = await startWith(t, "purr-login-rename-old-generation-", { others: [hubot] });
  await s.gh.account.ready;
  const heard: LoginObservation[] = [];
  t.after(s.gh.account.onLoginObserved((observed) => heard.push(observed)));
  const lease: Lease = await s.gh.account.lease();
  // Away and back: the same user, signed in again in a later generation.
  await s.gh.account.activateIdentity(hubot.userId);
  await s.gh.account.activateIdentity(octocat.userId);
  assert.ok(s.gh.account.generation() > lease.generation);

  s.gh.account.observeLogin(lease, { login: RENAMED_OCTOCAT });
  assert.deepEqual(heard, []);
  await s.gh.idle();
  const state = s.gh.account.state();
  assert.equal(state.kind === "signed-in" ? state.principal.login : state.kind, octocat.login);
  assert.equal(storedLogin(s.gh, octocat.userId), octocat.login);
  assert.equal(s.gh.account.fingerprints.get(fingerprint("token_octocat"))?.login, octocat.login);
});

void test("getViewerLogin with a different viewer id is not a rename", async (t) => {
  const s = await startWith(t, "purr-login-rename-viewer-id-", { others: [hubot] });
  s.gh.respondAlways(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_someone", login: "someone" } } }),
    { as: octocat.login },
  );
  const boot = await bodyOf<{ viewer: string | null }>(
    await fetch(`${new URL(s.pr).origin}/api/boot`),
  );
  assert.equal(boot.viewer, "someone");
  await s.gh.idle();
  const state = s.gh.account.state();
  assert.equal(state.kind === "signed-in" ? state.principal.login : state.kind, octocat.login);
  assert.equal(storedLogin(s.gh, octocat.userId), octocat.login);
});

void test("getViewerLogin answering the principal's id with a new login is a rename", async (t) => {
  const s = await startWith(t, "purr-login-rename-viewer-same-id-", { others: [hubot] });
  s.gh.respondAlways(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: octocat.userId, login: RENAMED_OCTOCAT } } }),
    { as: octocat.login },
  );
  const boot = await bodyOf<{ viewer: string | null }>(
    await fetch(`${new URL(s.pr).origin}/api/boot`),
  );
  assert.equal(boot.viewer, RENAMED_OCTOCAT);
  await eventually(
    () => storedLogin(s.gh, octocat.userId) === RENAMED_OCTOCAT,
    "octocat's stored login follows the rename",
  );
});

void test("after a rename, routing counts the renamed reviewer as involved (step 4)", async (t) => {
  const s = await startWith(t, "purr-login-rename-routing-", { others: [hubot] });
  readyPr2(s.root, s.head.oid);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  hubotCtx.account.observeLogin(await hubotCtx.account.lease(), { login: RENAMED_HUBOT });
  await eventually(
    () => storedLogin(s.gh, hubot.userId) === RENAMED_HUBOT,
    "hubot's stored login follows the rename",
  );

  // GitHub names the reviewer by the new login.
  s.gh.respondAlways(
    "PurrPullRequestRouting",
    routingAnswer({ author: "author", requestedReviewers: [RENAMED_HUBOT] }),
  );
  const acting = await bodyOf<PrActingPayload>(await fetch(`${s.pr2}/acting`));
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.login, RENAMED_HUBOT);
  assert.deepEqual(s.hook.identityOf(ref2), asHubot);
});

void test("ghAccount is left as stored", async (t) => {
  const s = await startTwoIdentities(t, "purr-login-rename-gh-account-");
  await renameHubot(s);
  const entry = s.gh.account.settings.get().identities?.find((i) => i.userId === hubot.userId);
  assert.equal(entry?.login, RENAMED_HUBOT);
  assert.equal(entry?.ghAccount, hubot.login);
  // gh is still read as the account it was stored under.
  const relaunched = s.gh.account.pinned(hubot.userId);
  await relaunched.ready;
  assert.deepEqual(relaunched.ghReads, [hubot.login]);
});

void test("adoptLogin checks again under the credential lock: a sign-out that lands while it waits writes nothing", async () => {
  // gh's account for octocat now holds a token GitHub says is mona's. Its candidate check runs
  // outside the step queue and the lock, so it can sign the account out while an adoption that
  // passed its first check waits for the lock.
  const secrets = createInMemorySecretStore();
  const exclusive = secrets.exclusive.bind(secrets);
  const lock = {
    held: false,
    reached: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
  secrets.exclusive = (fn) => {
    if (!lock.held) return exclusive(fn);
    lock.held = false;
    lock.reached.resolve();
    return exclusive(async () => {
      await lock.release.promise;
      return fn();
    });
  };
  const viewer = {
    reached: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
  const account = fakeAccount({
    secrets,
    others: [hubot],
    fetchViewer: async () => {
      viewer.reached.resolve();
      await viewer.release.promise;
      return { id: "U_mona", login: "mona" };
    },
  });
  await account.ready;
  const lease: Lease = await account.lease();
  account.switchTo("token_rotated", { id: "U_mona", login: octocat.login });
  account.advance(60_001);
  const leasing = account.lease().catch(() => undefined);
  await viewer.reached.promise;

  lock.held = true;
  const adopting = account.adoptLogin({
    login: RENAMED_OCTOCAT,
    userId: octocat.userId,
    generation: lease.generation,
  });
  await lock.reached.promise;
  viewer.release.resolve();
  await eventually(() => account.state().kind === "signed-out", "the mismatch signs out");
  lock.release.resolve();

  assert.equal(await adopting, false);
  await leasing;
  const entry = account.settings.get().identities?.find((i) => i.userId === octocat.userId);
  assert.equal(entry?.login, octocat.login);
  assert.equal(account.fingerprints.get(fingerprint("token_octocat"))?.login, octocat.login);
  assert.notEqual(account.lastKnownPrincipal()?.login, RENAMED_OCTOCAT);
});

void test("a login listener that throws fails neither the review read nor the other listeners", async (t) => {
  const s = await startTwoIdentities(t, "purr-login-rename-listener-throws-");
  t.mock.method(console, "error", () => {});
  t.after(
    s.hubotCtx.account.onLoginObserved(() => {
      throw new Error("listener failed");
    }),
  );
  const heard: LoginObservation[] = [];
  t.after(s.hubotCtx.account.onLoginObserved((observed) => heard.push(observed)));
  answerViewerAs(s.gh, hubot.login, RENAMED_HUBOT);
  const lookup = await s.hubotCtx.github.viewerLastReview("octo/smoke", 2);
  assert.equal(lookup.login, RENAMED_HUBOT);
  assert.equal(heard.length, 1);
  await eventually(
    () => storedLogin(s.gh, hubot.userId) === RENAMED_HUBOT,
    "the server's own listener still adopts the rename",
  );
});

void test("an adoption whose settings write keeps failing logs once until one succeeds", async (t) => {
  const s = await startTwoIdentities(t, "purr-login-rename-log-once-");
  const errors = t.mock.method(console, "error", () => {});
  const failures = (): number =>
    errors.mock.calls.filter((call) =>
      String(call.arguments[0]).includes("adopting a renamed GitHub login failed"),
    ).length;
  const settings = s.gh.account.settings;
  const set = settings.set.bind(settings);
  settings.set = () => {
    throw new Error("settings failed");
  };
  const lease = await s.hubotCtx.account.lease();
  const observed: LoginObservation = {
    login: RENAMED_HUBOT,
    userId: hubot.userId,
    generation: lease.generation,
  };
  /** One observation; settles once the server's adoption behind it has. */
  const observe = async (): Promise<void> => {
    s.hubotCtx.account.observeLogin(lease, { login: RENAMED_HUBOT });
    await s.hubotCtx.account.adoptLogin(observed).catch(() => false);
  };

  await observe();
  await observe();
  assert.equal(failures(), 1);
  assert.equal(storedLogin(s.gh, hubot.userId), hubot.login);

  settings.set = set;
  await observe();
  await eventually(
    () => storedLogin(s.gh, hubot.userId) === RENAMED_HUBOT,
    "the rename is stored once the write succeeds",
  );
  assert.equal(failures(), 1);

  // A later rename whose write fails is logged again.
  settings.set = () => {
    throw new Error("settings failed");
  };
  const again = "hubot-renamed-again";
  s.hubotCtx.account.observeLogin(await s.hubotCtx.account.lease(), { login: again });
  await s.hubotCtx.account.adoptLogin({ ...observed, login: again }).catch(() => false);
  assert.equal(failures(), 2);
});

void test("a renamed app identity whose expired token refreshes and verifies at launch: the stored login follows, with one pr-acting per bound PR", async (t) => {
  const s = await startRenamedWhileClosed(t, "purr-login-rename-verified-");
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  const events = await openEvents(s.origin);
  t.after(() => events.close());
  // Binding PR 2 to hubot builds its context, which loads and verifies its credential.
  await s.hook.rebind(ref2, asHubot);
  const defaultRevision = s.gh.account.revision();

  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  await eventually(
    () => loginOf(hubotCtx.account.state()) === RENAMED_HUBOT,
    "hubot verifies as its new login",
  );
  assert.equal(
    s.gh.account.fingerprints.get(fingerprint(REFRESHED_HUBOT_TOKEN))?.login,
    RENAMED_HUBOT,
  );
  await eventually(
    () => storedLogin(s.gh, hubot.userId) === RENAMED_HUBOT,
    "hubot's stored login follows the verified login",
  );
  await eventually(
    () => events.events.some((e) => e.name === "pr-acting" && locatorOf(e.data) === prLocator(1)),
    "a pr-acting event for PR 1",
  );
  await s.gh.idle();
  assert.equal(
    events.events.filter((e) => e.name === "pr-acting" && locatorOf(e.data) === prLocator(1))
      .length,
    1,
    "one pr-acting for the default's PR",
  );
  assert.ok(
    events.events.some((e) => e.name === "pr-acting" && locatorOf(e.data) === prLocator(2)),
  );
  assert.equal(s.gh.account.revision(), defaultRevision);
  assert.equal(storedLogin(s.gh, octocat.userId), octocat.login);
  const entry = s.gh.account.settings.get().identities?.find((i) => i.userId === hubot.userId);
  assert.equal(entry?.ghAccount, undefined, "ghAccount is left as stored");

  const acting = await bodyOf<PrActingPayload>(
    await fetch(`${s.pr2}/acting`, asIdentity(hubot.userId)),
  );
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.login, RENAMED_HUBOT);
  const pr1 = await bodyOf<PrActingPayload>(await fetch(`${s.pr}/acting`));
  assert.deepEqual(pr1.choices, [
    { identityKey: keyOf(hubot.userId), login: RENAMED_HUBOT, color: "teal", label: null },
  ]);
});

void test("after a rename adopted at verification, routing counts the renamed reviewer as involved", async (t) => {
  const s = await startRenamedWhileClosed(t, "purr-login-rename-verified-routing-");
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  await eventually(
    () => storedLogin(s.gh, hubot.userId) === RENAMED_HUBOT,
    "hubot's stored login follows the verified login",
  );

  s.gh.respondAlways(
    "PurrPullRequestRouting",
    routingAnswer({ author: "author", requestedReviewers: [RENAMED_HUBOT] }),
  );
  const acting = await bodyOf<PrActingPayload>(await fetch(`${s.pr2}/acting`));
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.login, RENAMED_HUBOT);
  assert.deepEqual(s.hook.identityOf(ref2), asHubot);
});

void test("a refused renamed identity revived by keychain Try again: the refresh verifies as the new login and the stored login follows", async (t) => {
  const s = await startRenamedWhileClosed(t, "purr-login-rename-retry-", { refusing: true });
  const before = await bodyOf<PrActingPayload>(
    await fetch(`${s.pr2}/acting`, asIdentity(hubot.userId)),
  );
  assert.equal(before.identityKey, keyOf(hubot.userId));
  assert.equal(before.login, hubot.login);
  assert.ok(before.keychainRefused);
  const hubotCtx = s.identities.liveFor(asHubot);
  assert.ok(hubotCtx);
  assert.equal(hubotCtx.account.state().kind, "signed-out");

  s.keychain.refusing = false;
  const res = await fetch(`${s.origin}/api/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": s.gh.account.revision() },
  });
  assert.equal(res.status, 200, await res.clone().text());
  await eventually(
    () => loginOf(hubotCtx.account.state()) === RENAMED_HUBOT,
    "hubot verifies as its new login",
  );
  await eventually(
    () => storedLogin(s.gh, hubot.userId) === RENAMED_HUBOT,
    "hubot's stored login follows the verified login",
  );

  const after = await bodyOf<PrActingPayload>(
    await fetch(`${s.pr2}/acting`, asIdentity(hubot.userId)),
  );
  assert.equal(after.identityKey, keyOf(hubot.userId));
  assert.equal(after.login, RENAMED_HUBOT);
  assert.equal("keychainRefused" in after, false);
  const pr1 = await bodyOf<PrActingPayload>(await fetch(`${s.pr}/acting`));
  assert.deepEqual(pr1.choices, [
    { identityKey: keyOf(hubot.userId), login: RENAMED_HUBOT, color: "teal", label: null },
  ]);
});

void test("a verified login that differs only from the stored entry's is a rename: a later viewer read raises it and adoptLogin writes the stored login", async () => {
  // The fingerprint is unknown, so boot verifies and the principal already carries the new login.
  const account = fakeAccount({
    fingerprintKnown: false,
    others: [hubot],
    fetchViewer: async () => ({ id: octocat.userId, login: RENAMED_OCTOCAT }),
  });
  await account.ready;
  await eventually(
    () => loginOf(account.state()) === RENAMED_OCTOCAT,
    "the boot verification signs in as the new login",
  );
  const heard: LoginObservation[] = [];
  const off = account.onLoginObserved((observed) => heard.push(observed));
  const lease: Lease = await account.lease();

  account.observeLogin(lease, { login: RENAMED_OCTOCAT });
  const observed = { login: RENAMED_OCTOCAT, userId: octocat.userId, generation: lease.generation };
  assert.deepEqual(heard, [observed]);
  assert.equal(await account.adoptLogin(observed), true);
  off();
  const entry = account.settings.get().identities?.find((i) => i.userId === octocat.userId);
  assert.equal(entry?.login, RENAMED_OCTOCAT);
  assert.equal(entry?.ghAccount, octocat.login, "ghAccount is left as stored");
  assert.equal(account.lastKnownPrincipal()?.login, RENAMED_OCTOCAT);
  // Adopted: the same answer is no longer a rename.
  assert.equal(await account.adoptLogin(observed), false);
});

void test("one identity, verified fresh under a renamed login: nothing is written to settings, at launch or on a later viewer read", async (t) => {
  const s = await startWith(t, "purr-login-rename-verified-single-", {
    fingerprintKnown: false,
    fetchViewer: async () => ({ id: octocat.userId, login: RENAMED_OCTOCAT }),
  });
  await eventually(
    () => loginOf(s.gh.account.state()) === RENAMED_OCTOCAT,
    "the boot verification signs in as the new login",
  );
  const settings = s.gh.account.settings;
  const set = settings.set.bind(settings);
  let writes = 0;
  settings.set = (data) => {
    writes++;
    set(data);
  };
  const events = await openEvents(new URL(s.pr).origin);
  t.after(() => events.close());
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  answerViewerAs(s.gh, RENAMED_OCTOCAT, RENAMED_OCTOCAT);
  const lookup = await s.gh.github.viewerLastReview("octo/smoke", 1);
  assert.equal(lookup.login, RENAMED_OCTOCAT);
  s.gh.account.observeLogin(await s.gh.account.lease(), { login: RENAMED_OCTOCAT });
  await s.gh.idle();

  assert.equal(writes, 0, "settings.json was written");
  assert.equal(storedLogin(s.gh, octocat.userId), octocat.login);
  assert.deepEqual(
    events.events.filter((e) => e.name === "pr-acting"),
    [],
    "a pr-acting event was published",
  );
});

void test("an adopted rename is also the last principal: the next transition's previous and a later sign-out's last known principal name the new login", async () => {
  const account = fakeAccount({ others: [hubot] });
  await account.ready;
  const lease: Lease = await account.lease();
  const observed = { login: RENAMED_OCTOCAT, userId: octocat.userId, generation: lease.generation };
  assert.equal(await account.adoptLogin(observed), true);
  const previous: (string | undefined)[] = [];
  const off = account.onChange((change) => previous.push(change.previous?.login));

  // gh's account for octocat now holds a token GitHub says is mona's: a mismatch signs out.
  account.switchTo("token_rotated", { id: "U_mona", login: octocat.login });
  account.advance(60_001);
  await account.lease().catch(() => undefined);
  await eventually(() => account.state().kind === "signed-out", "the mismatch signs out");
  off();
  assert.deepEqual(previous, [RENAMED_OCTOCAT]);
  assert.equal(account.lastKnownPrincipal()?.login, RENAMED_OCTOCAT);
});
