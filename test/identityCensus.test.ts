// The identity census (src/identityContexts.ts): how many identities are stored and can act,
// and each one's known health, read without a credential. The auth answer's per-identity status,
// the Load route and the auth-changed event follow it.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuthPayload } from "@purr/api-types";
import { fingerprint } from "../src/account/fingerprints.ts";
import { identityCensus } from "../src/identityContexts.ts";
import { join } from "node:path";
import { storageRoot } from "../src/hostStorage.ts";
import { fileIdentityReach, IDENTITY_REACH_FILE } from "../src/reach.ts";
import { asHubot, eventually, hubot, startWith } from "./helpers/multiAccountServer.ts";
import { openEvents } from "./helpers/sseClient.ts";
import { builtIdentityKey } from "./helpers/builtKeys.ts";

const mona = { login: "mona", userId: "U_mona" };
const asMona = { userId: mona.userId };

/** An identity's key on the served host, as the wire names it. */
const keyOf = (userId: string): string => builtIdentityKey("github.com", userId);

const authOf = async (origin: string): Promise<AuthPayload> => {
  const response = await fetch(`${origin}/api/auth`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  return JSON.parse(text) as AuthPayload;
};

const statusOf = (auth: AuthPayload, userId: string): string | undefined =>
  auth.identities.find((identity) => identity.identityKey === keyOf(userId))?.status;

const post = (origin: string, path: string, revision: string, body: unknown): Promise<Response> =>
  fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": revision },
    body: JSON.stringify(body),
  });

void test("a live non-default identity that was rejected reads needs-sign-in; an unloaded one stays available without a credential read", async (t) => {
  const s = await startWith(t, "purr-census-status-", { others: [hubot, mona] });
  const origin = new URL(s.pr).origin;
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  const lease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.equal(hubotCtx.account.state().kind, "signed-out");

  const census = identityCensus(s.identities);
  assert.equal(census.healthOf(hubot.userId), "needs-sign-in");
  assert.equal(census.healthOf(mona.userId), "not-loaded");
  assert.equal(census.healthOf("octocat-unknown"), "needs-sign-in");
  assert.deepEqual(
    census.acting.map((i) => i.login),
    ["octocat", mona.login],
  );
  assert.equal(census.severalStored, true);
  assert.equal(census.severalActing, true);

  const auth = await authOf(origin);
  assert.equal(statusOf(auth, hubot.userId), "needs-sign-in");
  assert.equal(statusOf(auth, mona.userId), "available");
  assert.equal(s.identities.liveFor(asMona), null, "mona's credential was never read");
});

void test("the active identity's status follows the retained pinned context that serves it: rejected there, it needs sign-in, never active", async (t) => {
  const s = await startWith(t, "purr-census-active-pinned-", { others: [hubot] });
  const origin = new URL(s.pr).origin;
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  await s.gh.account.activateIdentity(hubot.userId);
  assert.equal(s.identities.contextFor(asHubot), hubotCtx, "the pinned context still serves hubot");
  assert.equal(identityCensus(s.identities).statusOf(hubot.userId), "active");

  const lease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.equal(s.gh.account.state().kind, "signed-in", "the default account object is unaware");

  const census = identityCensus(s.identities);
  assert.equal(census.healthOf(hubot.userId), "needs-sign-in");
  assert.ok(!census.acting.some((i) => i.userId === hubot.userId));
  assert.equal(census.statusOf(hubot.userId), "needs-sign-in");
  assert.equal(statusOf(await authOf(origin), hubot.userId), "needs-sign-in");
});

void test("after the other account is removed, the sole identity's status still follows the retained pinned context that serves it", async (t) => {
  const s = await startWith(t, "purr-census-sole-pinned-", { others: [hubot] });
  const origin = new URL(s.pr).origin;
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  const octocat = s.gh.account.identities().find((i) => i.login === "octocat");
  assert.ok(octocat);
  await s.gh.account.activateIdentity(hubot.userId);
  await s.gh.account.removeIdentity(octocat.userId);
  assert.equal(identityCensus(s.identities).severalStored, false);
  assert.equal(s.identities.contextFor(asHubot), hubotCtx, "the pinned context still serves hubot");
  assert.equal(statusOf(await authOf(origin), hubot.userId), "active");

  const lease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.equal(s.gh.account.state().kind, "signed-in", "the default account object is unaware");
  assert.equal(statusOf(await authOf(origin), hubot.userId), "needs-sign-in");
});

void test("Load builds the only identity that can act while the default is signed out", async (t) => {
  const s = await startWith(t, "purr-census-load-", { others: [hubot] });
  const origin = new URL(s.pr).origin;
  const lease = await s.gh.account.lease();
  await s.gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  assert.equal(s.identities.liveFor(asHubot), null, "hubot is not loaded yet");
  const census = identityCensus(s.identities);
  assert.equal(census.severalStored, true);
  assert.equal(census.severalActing, false);

  const loaded = await post(origin, "/api/auth/identities/load", s.gh.account.revision(), {
    identityKey: keyOf(hubot.userId),
  });
  assert.equal(loaded.status, 200, await loaded.clone().text());
  const hubotCtx = s.identities.liveFor(asHubot);
  assert.ok(hubotCtx, "hubot's context was built");
  assert.equal(hubotCtx.account.state().kind, "signed-in");
  assert.equal(identityCensus(s.identities).healthOf(hubot.userId), "acting");
});

void test("removing a stored identity that needs sign-in tells every window to read auth again", async (t) => {
  const s = await startWith(t, "purr-census-remove-event-", { others: [hubot, mona] });
  const origin = new URL(s.pr).origin;
  const monaCtx = s.identities.contextFor(asMona);
  await monaCtx.account.ready;
  const lease = await monaCtx.account.lease();
  await monaCtx.account.reportUnauthorized(lease, fingerprint("token_mona"));
  assert.deepEqual((await authOf(origin)).you, ["octocat", hubot.login, mona.login]);

  const events = await openEvents(origin);
  t.after(() => events.close());
  const removed = await post(origin, "/api/auth/identities/remove", s.gh.account.revision(), {
    identityKey: keyOf(mona.userId),
  });
  assert.equal(removed.status, 200, await removed.clone().text());
  await eventually(
    () => events.events.some((e) => e.name === "auth-changed"),
    "auth-changed after the removal",
  );
  assert.deepEqual((await authOf(origin)).you, ["octocat", hubot.login]);
});

void test("nothing is published when nothing in the auth answer changed", async (t) => {
  const s = await startWith(t, "purr-census-no-event-", { others: [hubot] });
  const origin = new URL(s.pr).origin;
  const events = await openEvents(origin);
  t.after(() => events.close());
  // The same label again: an auth route runs, the answer is unchanged.
  const same = await post(origin, "/api/auth/identities/profile", s.gh.account.revision(), {
    identityKey: keyOf(hubot.userId),
    color: s.gh.account.identities().find((i) => i.userId === hubot.userId)?.color,
  });
  assert.equal(same.status, 200, await same.clone().text());
  // A real change after it is the barrier: events arrive in order, so one event means the
  // unchanged answer published none.
  const label = await post(origin, "/api/auth/identities/profile", s.gh.account.revision(), {
    identityKey: keyOf(hubot.userId),
    label: "Work",
  });
  assert.equal(label.status, 200, await label.clone().text());
  await eventually(
    () => events.events.some((e) => e.name === "auth-changed"),
    "auth-changed for the label",
  );
  assert.equal(events.events.filter((e) => e.name === "auth-changed").length, 1);
});

/** octocat and hubot stored with octocat's reach noting the `octo` org's SSO; then hubot is rejected. */
const startOneActingWithSso = async (t: Parameters<typeof startWith>[0], prefix: string) => {
  const s = await startWith(t, prefix, { others: [hubot] }, { reachRefresh: true });
  const origin = new URL(s.pr).origin;
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  // The first read of each identity's reach would drop what is noted before it lands.
  await eventually(
    () => s.reachCalls.filter((call) => call === "setRefreshed").length === 2,
    "both identities' first reach reads",
  );
  await s.gh.idle();
  const reach = fileIdentityReach(join(storageRoot("state", "github.com"), IDENTITY_REACH_FILE));
  const octocat = s.gh.account.identities().find((i) => i.login === "octocat");
  assert.ok(octocat);
  // octocat has seen the PR's private repo, so a read of it says octo's SSO lets it through.
  reach.noteRepoVisible(octocat.userId, "octo/smoke", {
    visibility: "private",
    ...(octocat.credentialAt === undefined ? {} : { credentialAt: octocat.credentialAt }),
  });
  reach.noteNeedsAuthorising(octocat.userId, { login: "octo" }, octocat.credentialAt);
  const shown = (await authOf(origin)).identities.find(
    (i) => i.identityKey === keyOf(octocat.userId),
  );
  assert.equal(shown?.needsAuthorising?.[0]?.org, "octo");
  const lease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  await s.gh.idle();
  assert.equal(identityCensus(s.identities).severalActing, false);
  return { s, origin, octocat };
};

void test("with one identity left acting, a shown SSO warning clears once that identity reads the org's PR", async (t) => {
  const { s, origin, octocat } = await startOneActingWithSso(t, "purr-census-sso-read-");
  const review = await fetch(`${s.pr}/review?refresh=1`);
  assert.equal(review.status, 200, await review.text());
  const after = (await authOf(origin)).identities.find(
    (i) => i.identityKey === keyOf(octocat.userId),
  );
  assert.equal(after?.needsAuthorising, undefined);
});

void test("with one identity left acting, Check again checks it; one that needs sign-in is refused, never a quiet 200", async (t) => {
  const { s, origin, octocat } = await startOneActingWithSso(t, "purr-census-sso-check-");
  const before = s.gh.requests().length;
  const checked = await post(
    origin,
    "/api/auth/identities/reach-refresh",
    s.gh.account.revision(),
    {
      identityKey: keyOf(octocat.userId),
    },
  );
  assert.equal(checked.status, 200, await checked.clone().text());
  assert.ok(s.gh.requests().length > before, "the check read octocat's reach");
  const refused = await post(
    origin,
    "/api/auth/identities/reach-refresh",
    s.gh.account.revision(),
    {
      identityKey: keyOf(hubot.userId),
    },
  );
  assert.equal(refused.status, 400, await refused.clone().text());
});
