// Restored tabs are read in the background as their remembered live identity (PR 4c-2b, Task B3).
// A window's presence names each tab's identity (`acting`) once it has a choice; the server keeps
// those hints per window, only from an accepted lease, and resolves them only through a context
// that is already live (never building one, never reading a credential). A hint gives way to a
// binding. Whenever a PR's background context moves (a hint, a first bind, a context created or
// retired), the PR is forgotten in the poller, re-read as its new identity, and its tabs told
// (`pr-acting`).
// Server cases: octocat is the default identity, hubot a second stored one (`startWith`); PR 3
// is a restored tab no request has opened.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  asHubot,
  eventually,
  hubot,
  queryOf,
  readyPr2,
  ref2,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import { siblingPrUrl } from "./helpers/prServer.ts";
import { openEvents, type SseClient } from "./helpers/sseClient.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { asPresenceBody } from "../src/installRoutes.ts";
import { pollerOf } from "../src/server.ts";
import { createSessionBindings, type IdentityContext } from "../src/identityContexts.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { withoutIdentity } from "../src/account/settings.ts";
import { SecretStoreError } from "../src/account/secrets.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import { BadRequest } from "../src/scope.ts";
import { NO_CAPABILITIES } from "../src/providers/capabilities.ts";
import type { LocalProviders } from "../src/providers/dispatch.ts";
import { TEST_PROVIDER } from "./helpers/localProvider.ts";
import type { PrIdentitiesPayload } from "@purr/api-types";
import type { PrRef } from "../src/sessions.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";
import { githubKey } from "./helpers/changeKeys.ts";

const ref3: PrRef = { owner: "octo", repo: "smoke", number: 3 };
/** PR 3's key inside the server (hints, leases), and the PRs and identities as requests name them. */
const KEY3 = "octo/smoke#3";
const locOf = (number: number): string =>
  builtLocator("github.com", { owner: "octo", repo: "smoke", number });
const LOC3 = locOf(3);
const HUBOT = builtIdentityKey("github.com", hubot.userId);
const OCTOCAT = builtIdentityKey("github.com", "U_octocat");

// oxlint-disable-next-line no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const jsonOf = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const isIdentityRead = (request: FakeRecordedRequest): boolean =>
  queryOf(request).includes("PrIdentityFields");

/** The PR numbers a batched identity read names. */
const prsOf = (request: FakeRecordedRequest): number[] =>
  [...queryOf(request).matchAll(/pullRequest\(number:(\d+)\)/g)].map((m) => Number(m[1]));

/** Who read PR `number`'s identity, in order, from request `from` on. */
const readersOf = (gh: FakeGitHub, number: number, from = 0): (string | null)[] =>
  gh
    .requests()
    .slice(from)
    .filter((r) => isIdentityRead(r) && prsOf(r).includes(number))
    .map((r) => r.login);

/** An identity read's answer: each PR in `numbers` open, titled with `login`. */
const identitiesBody = (numbers: number[], headOid: string, login: string | null): string =>
  JSON.stringify({
    data: {
      ...Object.fromEntries(
        numbers.map((number, index) => [
          `p${index}`,
          {
            pullRequest: {
              number,
              title: `PR ${number} as ${login}`,
              url: `https://github.com/octo/smoke/pull/${number}`,
              state: "OPEN",
              isDraft: false,
              headRefOid: headOid,
              headRefName: `feature-${number}`,
              baseRefName: "main",
              updatedAt: "2026-09-01T00:09:00Z",
              author: { login: "author" },
              repository: { nameWithOwner: "octo/smoke" },
            },
          },
        ]),
      ),
      rateLimit: { cost: 1, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
    },
  });

/** Every identity read answers each PR it names open, titled with who asked. */
const answerIdentities = (gh: FakeGitHub, headOid: string): void => {
  gh.respondAlways("PrIdentityFields", (request) =>
    identitiesBody(prsOf(request), headOid, request.login),
  );
};

type Started = Awaited<ReturnType<typeof startWith>>;

const originOf = (s: Started): string => new URL(s.pr).origin;

/** The tab strip's batch for PR `number`: its title as the server answers it. */
const stripTitle = async (s: Started, number: number): Promise<string | undefined> => {
  const key = locOf(number);
  const res = await fetch(`${originOf(s)}/api/prs/identity?prs=${encodeURIComponent(key)}`);
  assert.equal(res.status, 200, await res.clone().text());
  return (await jsonOf<PrIdentitiesPayload>(res)).identities[key]?.title;
};

const putPresence = async (s: Started, body: unknown): Promise<void> => {
  const res = await fetch(`${originOf(s)}/api/presence`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, await res.clone().text());
};

/** The poller's stored identity title for `ref`; null when none is stored. */
const recordTitle = (s: Started, ref: PrRef): string | null => {
  const poller = pollerOf(s.server);
  assert.ok(poller);
  const record = poller.identityRecord(ref);
  if (record === null || "inaccessible" in record.value) return null;
  return record.value.title;
};

const prActingFor = (events: SseClient, number: number): number =>
  events.events.filter(
    (event) =>
      event.name === "pr-acting" &&
      typeof event.data === "object" &&
      event.data !== null &&
      "locator" in event.data &&
      event.data.locator === locOf(number),
  ).length;

/** Makes hubot live: a tab binds PR 2 to it, which builds its context. */
const hubotLive = async (s: Started) => {
  await s.hook.rebind(ref2, asHubot);
  const ctx = s.identities.liveFor(asHubot);
  assert.ok(ctx, "hubot's context is live");
  await ctx.account.ready;
  await s.gh.idle();
  return ctx;
};

const startHinting = async (
  t: Parameters<typeof startWith>[0],
  prefix: string,
  options: Parameters<typeof startWith>[2] = { others: [hubot] },
  server: Parameters<typeof startWith>[3] = {},
) => {
  const s = await startWith(t, prefix, options, server);
  answerIdentities(s.gh, s.head.oid);
  const events = await openEvents(originOf(s));
  t.after(() => events.close());
  return { s, events };
};

void test("the tab strip's identity batch alone has its PRs watched in the background", async (t) => {
  const { s } = await startHinting(t, "purr-hints-batch-open-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  assert.equal(poller.isOpen(ref3), false);
  await stripTitle(s, 3);
  assert.equal(poller.isOpen(ref3), true);
});

void test("a restored tab hinted as live hubot has its identity batch read as hubot", async (t) => {
  const { s, events } = await startHinting(t, "purr-hints-live-");
  await hubotLive(s);
  // The tab strip reads the restored tab first, as the default: no presence named it yet.
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat");

  const before = s.gh.requests().length;
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(s.hook.contextOf(ref3), s.identities.liveFor(asHubot));
  // Forgotten and re-read as hubot, its tabs told.
  await eventually(() => recordTitle(s, ref3) === "PR 3 as hubot", "PR 3 re-read as hubot");
  await eventually(() => prActingFor(events, 3) > 0, "pr-acting for PR 3");
  assert.equal(await stripTitle(s, 3), "PR 3 as hubot");
  assert.deepEqual(readersOf(s.gh, 3, before), [hubot.login], "read once, as hubot");
});

void test("a restored tab hinted as live hubot is read as hubot while the default is signed out", async (t) => {
  const { s } = await startHinting(t, "purr-hints-only-healthy-");
  const hubotCtx = await hubotLive(s);
  const lease = await s.gh.account.lease();
  await s.gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  assert.equal(s.gh.account.state().kind, "signed-out");

  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(
    s.hook.contextOf(ref3),
    hubotCtx,
    "the hint of the one identity that can act counts",
  );
  assert.equal(await stripTitle(s, 3), "PR 3 as hubot");
});

void test("a hint naming an identity with no live context reads as the default, builds no context, and reads no keychain or gh credential", async (t) => {
  const appHubot = { ...hubot, source: "app" as const };
  const { s } = await startHinting(t, "purr-hints-not-live-", { others: [appHubot] });
  await s.gh.idle();
  assert.equal(s.identities.liveFor(asHubot), null, "hubot has no context yet");
  const secretReads = (): number =>
    Object.values(s.gh.account.secretReads()).reduce((sum, count) => sum + count, 0);
  const reads = { secrets: secretReads(), gh: s.gh.account.ghReads.length };
  const before = s.gh.requests().length;

  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(s.hook.contextOf(ref3), s.identities.default);
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat");
  await s.gh.idle();

  assert.equal(s.identities.liveFor(asHubot), null, "a context was built for the hinted user");
  assert.equal(secretReads(), reads.secrets, "a keychain entry was read");
  assert.equal(s.gh.account.ghReads.length, reads.gh, "a gh credential was read");
  assert.deepEqual(readersOf(s.gh, 3, before), ["octocat"]);
});

void test("an unbound PR read as the default, then bound to hubot, is forgotten and re-read as hubot, with pr-acting published", async (t) => {
  const { s, events } = await startHinting(t, "purr-hints-first-bind-");
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat");
  assert.equal(s.hook.identityOf(ref3), undefined, "PR 3 is unbound");
  const before = s.gh.requests().length;

  // The restored tab's first acting read names hubot: its first bind (no leave runs).
  const acting = await fetch(`${siblingPrUrl(s.pr, 3)}/acting`, {
    headers: { "x-purr-identity": HUBOT },
  });
  assert.equal(acting.status, 200, await acting.clone().text());
  assert.deepEqual(s.hook.identityOf(ref3), asHubot);

  await eventually(() => recordTitle(s, ref3) === "PR 3 as hubot", "PR 3 re-read as hubot");
  await eventually(() => prActingFor(events, 3) > 0, "pr-acting for PR 3");
  assert.equal(await stripTitle(s, 3), "PR 3 as hubot");
  assert.deepEqual(readersOf(s.gh, 3, before), [hubot.login]);
});

void test("a PR bound to hubot while the default's strip read of it is in flight is read again as hubot", async (t) => {
  const { s, events } = await startHinting(t, "purr-hints-bind-in-flight-");
  const gate = s.gh.respondWhenGated(
    "PrIdentityFields",
    identitiesBody([3], s.head.oid, "octocat"),
    {
      as: "octocat",
    },
  );
  t.after(() => gate.release());
  const before = s.gh.requests().length;
  const strip = fetch(`${originOf(s)}/api/prs/identity?prs=${encodeURIComponent(LOC3)}`);
  await gate.reached();

  // The active tab's first request binds PR 3 to hubot before GitHub answers the default.
  const acting = await fetch(`${siblingPrUrl(s.pr, 3)}/acting`, {
    headers: { "x-purr-identity": HUBOT },
  });
  assert.equal(acting.status, 200, await acting.clone().text());
  gate.release();
  const held = await strip;
  assert.equal(held.status, 200, await held.clone().text());

  await eventually(() => recordTitle(s, ref3) === "PR 3 as hubot", "PR 3 re-read as hubot");
  assert.equal(await stripTitle(s, 3), "PR 3 as hubot");
  assert.deepEqual(readersOf(s.gh, 3, before), ["octocat", hubot.login]);
  await eventually(() => prActingFor(events, 3) > 0, "pr-acting for PR 3");
});

void test("a hinted PR whose own tab binds the hinted identity, not live yet, is read once as it and told once", async (t) => {
  const { s, events } = await startHinting(t, "purr-hints-own-bind-");
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat", "hubot is not live yet");
  assert.equal(s.identities.liveFor(asHubot), null);
  const before = s.gh.requests().length;

  // The user clicks PR 3's tab: its acting read names hubot, which builds hubot's context.
  const acting = await fetch(`${siblingPrUrl(s.pr, 3)}/acting`, {
    headers: { "x-purr-identity": HUBOT },
  });
  assert.equal(acting.status, 200, await acting.clone().text());
  await eventually(() => recordTitle(s, ref3) === "PR 3 as hubot", "PR 3 re-read as hubot");
  await eventually(() => prActingFor(events, 3) > 0, "pr-acting for PR 3");
  await s.gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(recordTitle(s, ref3), "PR 3 as hubot", "the re-read was dropped");
  assert.deepEqual(readersOf(s.gh, 3, before), [hubot.login], "read once, as hubot");
  assert.equal(prActingFor(events, 3), 1, "one pr-acting for one move");
});

void test("when the hinted identity becomes live through a tab binding it, the hinted PR moves the same way", async (t) => {
  const { s, events } = await startHinting(t, "purr-hints-created-");
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat", "hubot is not live yet");
  assert.equal(s.identities.liveFor(asHubot), null);
  const before = s.gh.requests().length;

  await hubotLive(s);
  assert.equal(s.hook.contextOf(ref3), s.identities.liveFor(asHubot));
  await eventually(() => recordTitle(s, ref3) === "PR 3 as hubot", "PR 3 re-read as hubot");
  await eventually(() => prActingFor(events, 3) > 0, "pr-acting for PR 3");
  assert.deepEqual(readersOf(s.gh, 3, before), [hubot.login]);
});

void test("a hinted identity whose new context settles signed out moves nothing yet", async (t) => {
  const { s, events } = await startHinting(t, "purr-hints-created-signed-out-");
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat");
  // gh no longer holds hubot's token: the context built for it settles signed out.
  s.gh.account.ghLogout(hubot.login);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal(hubotCtx.account.state().kind, "signed-out");
  await s.gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(recordTitle(s, ref3), "PR 3 as octocat", "PR 3 was forgotten");
  assert.equal(prActingFor(events, 3), 0, "PR 3's tabs were told");
});

void test("a presence without acting clears that window's hints; a lapsed window's hints stop counting; an unaccepted (older seq) update changes nothing", async (t) => {
  let clock = 1_000_000;
  const owners = createPrOwners({ now: () => clock });
  const { s } = await startHinting(t, "purr-hints-lease-", { others: [hubot] }, { owners });
  const hubotCtx = await hubotLive(s);
  const hint = { [LOC3]: HUBOT };

  await putPresence(s, { window: "w1", seq: 5, prs: [LOC3], acting: hint });
  assert.equal(s.hook.contextOf(ref3), hubotCtx);
  // An older update is not accepted: neither its missing acting nor anything else applies.
  await putPresence(s, { window: "w1", seq: 4, prs: [LOC3] });
  assert.equal(s.hook.contextOf(ref3), hubotCtx, "an unaccepted update cleared the hints");
  // An accepted update without acting (the window's gate closed) clears its hints.
  await putPresence(s, { window: "w1", seq: 6, prs: [LOC3] });
  assert.equal(s.hook.contextOf(ref3), s.identities.default, "the hint outlived its window");

  await putPresence(s, { window: "w1", seq: 7, prs: [LOC3], acting: hint });
  assert.equal(s.hook.contextOf(ref3), hubotCtx);
  // A second window shows the PR too, naming no identity (its gate is closed).
  clock += 30_000;
  await putPresence(s, { window: "w2", seq: 1, prs: [LOC3] });
  assert.equal(s.hook.contextOf(ref3), hubotCtx);
  // No stream ever opened for w1: its lease lapses a minute after its last update, while w2
  // still shows the PR.
  clock += 31_000;
  assert.equal(owners.windowLive("w1"), false);
  assert.equal(owners.windowLive("w2"), true);
  assert.equal(s.hook.contextOf(ref3), s.identities.default, "a lapsed window's hint counted");
});

/** A registered local provider whose changes are never found: its locators classify as local. */
const providers: LocalProviders = new Map([
  [TEST_PROVIDER, { capabilities: NO_CAPABILITIES, lookup: async () => null }],
]);
const withLocal = { local: { providers } };
const LOCAL_TAB = `${TEST_PROVIDER}:local:sandbox#1`;

void test("a presence whose acting names only local changes leaves that window's hints standing", async (t) => {
  const { s } = await startHinting(t, "purr-hints-local-only-", { others: [hubot] }, withLocal);
  const hubotCtx = await hubotLive(s);
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(s.hook.contextOf(ref3), hubotCtx);
  // The update carries no GitHub change's identity: it says nothing of the window's hints.
  const local = LOCAL_TAB;
  await putPresence(s, {
    window: "w1",
    seq: 2,
    prs: [LOC3, local],
    acting: { [local]: HUBOT },
  });
  assert.equal(s.hook.contextOf(ref3), hubotCtx, "a local-only update cleared the hints");
});

void test("a presence with an empty acting still clears that window's hints", async (t) => {
  const { s } = await startHinting(t, "purr-hints-empty-acting-");
  const hubotCtx = await hubotLive(s);
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(s.hook.contextOf(ref3), hubotCtx);
  await putPresence(s, { window: "w1", seq: 2, prs: [LOC3], acting: {} });
  assert.equal(s.hook.contextOf(ref3), s.identities.default, "an empty acting kept the hints");
});

void test("two windows naming different identities: the most recent change wins", async (t) => {
  const { s } = await startHinting(t, "purr-hints-two-windows-");
  const hubotCtx = await hubotLive(s);
  await putPresence(s, { window: "w2", seq: 1, prs: [LOC3], acting: { [LOC3]: OCTOCAT } });
  assert.equal(s.hook.contextOf(ref3), s.identities.default);
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(s.hook.contextOf(ref3), hubotCtx, "w1's later update wins");
  // w2's 30-second resend of the same map keeps its place: w1 still wins, nothing moves.
  await putPresence(s, { window: "w2", seq: 2, prs: [LOC3], acting: { [LOC3]: OCTOCAT } });
  assert.equal(s.hook.contextOf(ref3), hubotCtx, "an unchanged resend took precedence");
  // A changed map re-takes precedence.
  const both = { [LOC3]: OCTOCAT, [locOf(4)]: OCTOCAT };
  await putPresence(s, { window: "w2", seq: 3, prs: [LOC3, locOf(4)], acting: both });
  assert.equal(s.hook.contextOf(ref3), s.identities.default, "w2's later change wins");
});

void test("an unbound hinted PR with a non-moving flight in flight when its hinted context settles is still reported", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const moved: string[][] = [];
  let bindings: ReturnType<typeof createSessionBindings> | undefined;
  // Registered before the bindings', so this runs first once hubot's context is ready: a
  // forget of PR 3's remembered choice (no binding, so it changes nothing) holds a flight.
  gh.identities.onCreated((ctx) => {
    if (ctx.kind === "default") return;
    void ctx.account.ready.then(() => {
      void bindings?.forget(ref3, { scope: "repo", userId: hubot.userId });
    });
  });
  bindings = createSessionBindings(gh.identities, {
    leave: () => {},
    shown: () => true,
    backgroundMoved: (refs) => moved.push(refs.map(legacyKey)),
  });
  bindings.noteRemembered("w1", new Map([[KEY3, hubot.userId]]));
  assert.equal(bindings.contextOf(ref3), gh.identities.default, "hubot is not live yet");
  const hubotCtx = gh.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(bindings.contextOf(ref3), hubotCtx);
  assert.deepEqual(moved, [[KEY3]], "nobody reported PR 3's move");
});

void test("a binding outranks a hint; an unknown identity is ignored; a PR no window shows is ignored", async (t) => {
  const { s } = await startHinting(t, "purr-hints-ignored-");
  const hubotCtx = await hubotLive(s);
  const contexts = s.identities.live().length;

  // A hint naming a user that is not stored counts for nothing and builds nothing.
  await putPresence(s, {
    window: "w1",
    seq: 1,
    prs: [LOC3],
    acting: { [LOC3]: builtIdentityKey("github.com", "U_nobody") },
  });
  assert.equal(s.hook.contextOf(ref3), s.identities.default);
  assert.equal(s.identities.live().length, contexts, "a context was built");

  // A PR the window does not show: its hint is ignored.
  const ref9: PrRef = { owner: "octo", repo: "smoke", number: 9 };
  s.hook.noteRemembered("w1", new Map([["octo/smoke#9", hubot.userId]]));
  assert.equal(s.hook.contextOf(ref9), s.identities.default, "a PR no window shows was hinted");

  // A binding outranks the hint.
  await putPresence(s, { window: "w1", seq: 2, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(s.hook.contextOf(ref3), hubotCtx);
  const acting = await fetch(`${siblingPrUrl(s.pr, 3)}/acting`, {
    headers: { "x-purr-identity": OCTOCAT },
  });
  assert.equal(acting.status, 200, await acting.clone().text());
  assert.deepEqual(s.hook.identityOf(ref3), { userId: "U_octocat" });
  assert.equal(s.hook.contextOf(ref3), s.identities.default, "the hint outranked the binding");

  // So does a binding with no record: PR 1, bound to octocat, after the default moved to hubot.
  const ref1: PrRef = { owner: "octo", repo: "smoke", number: 1 };
  const bound1 = await fetch(`${s.pr}/acting`, { headers: { "x-purr-identity": OCTOCAT } });
  assert.equal(bound1.status, 200, await bound1.clone().text());
  await putPresence(s, {
    window: "w1",
    seq: 3,
    prs: [LOC3, locOf(1)],
    acting: { [locOf(1)]: HUBOT },
  });
  await s.gh.account.activateIdentity(hubot.userId);
  assert.equal(s.hook.servedBy(ref1), null, "PR 1 left its record");
  assert.deepEqual(s.hook.contextOf(ref1).kind, { pinned: "U_octocat" });
});

void test("a move that leave already covers is not reported again; a first bind is", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const left: string[] = [];
  const moved: string[][] = [];
  const bindings = createSessionBindings(gh.identities, {
    leave: (ref) => left.push(legacyKey(ref)),
    backgroundMoved: (refs) => moved.push(refs.map(legacyKey)),
  });
  const ref1: PrRef = { owner: "octo", repo: "smoke", number: 1 };
  assert.equal(await bindings.resolve(ref1), gh.identities.default);
  assert.deepEqual(moved, [], "a first bind to the context it read as moved nothing");
  await bindings.rebind(ref1, asHubot);
  assert.deepEqual(left, [legacyKey(ref1)], "the switch left its record");
  assert.deepEqual(moved, [], "a move leave covered was reported again");

  await bindings.resolve(ref3, asHubot);
  assert.deepEqual(left, [legacyKey(ref1)]);
  assert.deepEqual(moved, [[legacyKey(ref3)]], "a first bind to hubot was not reported");
});

void test("with fewer than two identities that can act, a presence's acting is ignored", async (t) => {
  const { s } = await startHinting(t, "purr-hints-gate-");
  const hubotCtx = await hubotLive(s);
  // hubot's context stays live but signed out: one identity can act.
  const lease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.equal(hubotCtx.account.state().kind, "signed-out");

  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(s.hook.contextOf(ref3), s.identities.default, "a hint counted with one identity");
});

void test("hints stored while two identities could act stop counting once an accepted presence arrives with one", async (t) => {
  const { s } = await startHinting(t, "purr-hints-gate-clears-");
  const hubotCtx = await hubotLive(s);
  const hint = { [LOC3]: HUBOT };
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: hint });
  assert.equal(s.hook.contextOf(ref3), hubotCtx);
  const lease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.equal(hubotCtx.account.state().kind, "signed-out");

  await putPresence(s, { window: "w1", seq: 2, prs: [LOC3], acting: hint });
  assert.equal(s.hook.contextOf(ref3), s.identities.default, "the stored hint kept counting");
});

void test("a hint sent while one identity is stored is dropped, not kept for when a second one is", async (t) => {
  const { s } = await startHinting(t, "purr-hints-one-stored-");
  const { settings } = s.gh.account;
  const both = settings.get();
  settings.set(withoutIdentity(both, hubot.userId));
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });

  // hubot is stored and live now, and the window has sent nothing since.
  settings.set(both);
  const hubotCtx = await hubotLive(s);
  assert.equal(hubotCtx.account.state().kind, "signed-in");
  assert.equal(s.hook.contextOf(ref3), s.identities.default);
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat");
});

void test("heldBy follows a hint as contextOf does", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const bindings = createSessionBindings(gh.identities, {
    leave: () => {},
    shown: () => true,
    backgroundMoved: () => {},
  });
  const hubotCtx = gh.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal(bindings.heldBy(ref3), gh.identities.default);
  bindings.noteRemembered("w1", new Map([[KEY3, hubot.userId]]));
  assert.equal(bindings.heldBy(ref3), hubotCtx);
  assert.equal(bindings.contextOf(ref3), hubotCtx);
  bindings.noteRemembered("w1", new Map());
  assert.equal(bindings.heldBy(ref3), gh.identities.default);
});

void test("a retiring pinned context's served PRs are forgotten", async (t) => {
  const { s, events } = await startHinting(t, "purr-hints-retired-");
  const hubotCtx = await hubotLive(s);
  assert.equal(await stripTitle(s, 2), "PR 2 as hubot");
  assert.equal(s.hook.servedBy(ref2), hubotCtx);
  // PR 2's tab is shown too, so the presence keeps its binding (S4-05).
  await putPresence(s, {
    window: "w1",
    seq: 1,
    prs: [locOf(2), LOC3],
    acting: { [LOC3]: HUBOT },
  });
  assert.equal(await stripTitle(s, 3), "PR 3 as hubot");
  const published = prActingFor(events, 3);

  // hubot is removed; the next sweep retires its context, in this same turn.
  s.gh.account.settings.set(withoutIdentity(s.gh.account.settings.get(), hubot.userId));
  s.identities.live();
  assert.equal(s.identities.isLive(hubotCtx), false);
  // The PR it served is forgotten inside the retirement, before any later read starts.
  assert.equal(recordTitle(s, ref2), null, "what hubot read for PR 2 stayed");
  // The PR hinted to it moves from a later turn: forgotten, re-read, its tabs told.
  assert.equal(recordTitle(s, ref3), "PR 3 as hubot", "reported inside the retirement");
  await eventually(() => recordTitle(s, ref3) === "PR 3 as octocat", "PR 3 re-read as octocat");
  await eventually(() => prActingFor(events, 3) > published, "pr-acting for PR 3");
});

// A hint counts only while the named identity's live context can serve (its account not signed
// out): a signed-out pinned context is live after any tab named it (a keychain refusal, an
// expired or revoked token). With three identities two can still act, so the hints stay; the
// PR must keep reading as the default. When that context later starts or stops serving, its
// hinted PRs move and are re-read.

const carol = { login: "carol", userId: "U_carol" };

/** Signs hubot's live context out: GitHub refused its token. */
const signOut = async (ctx: IdentityContext): Promise<void> => {
  const lease = await ctx.account.lease();
  await ctx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.equal(ctx.account.state().kind, "signed-out");
};

void test("three identities, a hint naming hubot whose live context is signed out: PR 3 reads as the default, its record kept, and the poller does not skip it", async (t) => {
  const { s, events } = await startHinting(t, "purr-hints-signed-out-three-", {
    others: [hubot, carol],
  });
  const hubotCtx = await hubotLive(s);
  await signOut(hubotCtx);
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat");
  const before = s.gh.requests().length;

  // octocat and carol can act: the hint is accepted, but hubot cannot serve it.
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(s.hook.contextOf(ref3), s.identities.default, "a signed-out context took PR 3");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  assert.equal(poller.skips(ref3), false, "the poller skips PR 3");
  await s.gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(recordTitle(s, ref3), "PR 3 as octocat", "the default's record was forgotten");
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat");
  assert.equal(prActingFor(events, 3), 0, "nothing moved, yet PR 3's tabs were told");
  assert.deepEqual(readersOf(s.gh, 3, before), [], "PR 3 was read again");
});

void test("two identities, hubot's keychain refused after the hint: Try again with no presence between re-reads PR 3 as hubot", async (t) => {
  const hubotKey = `github.com:${hubot.userId}`;
  const secrets = createInMemorySecretStore();
  const keychain = { refusing: true };
  const read = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (keychain.refusing && name === hubotKey) throw new SecretStoreError("keychain is locked");
    return read(name);
  };
  const { s, events } = await startHinting(t, "purr-hints-refused-retry-", {
    secrets,
    others: [{ ...hubot, source: "app" }],
  });
  // Launch: the strip reads the restored tab as the default, then the window names it hubot.
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat");
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  // Another restored tab's acting read names hubot and builds its context: the keychain
  // refuses it, and that tab stays bound to hubot.
  readyPr2(s.root, s.head.oid);
  const acting = await fetch(`${s.pr2}/acting`, { headers: { "x-purr-identity": HUBOT } });
  assert.equal(acting.status, 200, await acting.clone().text());
  const hubotCtx = s.identities.liveFor(asHubot);
  assert.ok(hubotCtx);
  await hubotCtx.account.ready;
  assert.equal(hubotCtx.account.state().kind, "signed-out");
  await s.gh.idle();
  assert.equal(s.hook.contextOf(ref3), s.identities.default, "a refused context took PR 3");
  assert.equal(recordTitle(s, ref3), "PR 3 as octocat");
  const published = prActingFor(events, 3);
  const before = s.gh.requests().length;

  // Try again succeeds before the window's next presence.
  keychain.refusing = false;
  const res = await fetch(`${originOf(s)}/api/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": s.gh.account.revision() },
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(hubotCtx.account.state().kind, "signed-in");
  assert.equal(s.hook.contextOf(ref3), hubotCtx);
  await eventually(() => recordTitle(s, ref3) === "PR 3 as hubot", "PR 3 re-read as hubot");
  await eventually(() => prActingFor(events, 3) > published, "pr-acting for PR 3");
  assert.equal(await stripTitle(s, 3), "PR 3 as hubot");
  assert.deepEqual(readersOf(s.gh, 3, before), [hubot.login], "read once, as hubot");
});

void test("three identities, hubot signing out mid-session: its hinted PR falls back to the default and is re-read", async (t) => {
  const { s, events } = await startHinting(t, "purr-hints-signs-out-", { others: [hubot, carol] });
  const hubotCtx = await hubotLive(s);
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat");
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  await eventually(() => recordTitle(s, ref3) === "PR 3 as hubot", "PR 3 read as hubot");
  await eventually(() => prActingFor(events, 3) === 1, "pr-acting for the hint");
  await s.gh.idle();
  const published = prActingFor(events, 3);
  const before = s.gh.requests().length;

  await signOut(hubotCtx);
  assert.equal(s.hook.contextOf(ref3), s.identities.default);
  await eventually(() => recordTitle(s, ref3) === "PR 3 as octocat", "PR 3 re-read as octocat");
  await eventually(() => prActingFor(events, 3) > published, "pr-acting for PR 3");
  assert.equal(await stripTitle(s, 3), "PR 3 as octocat");
  await s.gh.idle();
  assert.deepEqual(readersOf(s.gh, 3, before), ["octocat"], "read once, as the default");
  assert.equal(prActingFor(events, 3), published + 1, "one pr-acting for one move");
});

void test("a retiring pinned context reports only the hinted PRs it held: none no window shows, none while it was signed out", async (t) => {
  const retireHubot = async (signedOut: boolean): Promise<string[][]> => {
    const gh = fakeGitHub(t, { others: [hubot] });
    await gh.account.ready;
    const moved: string[][] = [];
    const bindings = createSessionBindings(gh.identities, {
      leave: () => {},
      shown: (ref) => ref.number !== 9,
      backgroundMoved: (refs) => moved.push(refs.map(legacyKey)),
    });
    const hubotCtx = gh.identities.contextFor(asHubot);
    await hubotCtx.account.ready;
    if (signedOut) await signOut(hubotCtx);
    bindings.noteRemembered(
      "w1",
      new Map([
        [KEY3, hubot.userId],
        ["octo/smoke#9", hubot.userId],
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    moved.length = 0;
    gh.account.settings.set(withoutIdentity(gh.account.settings.get(), hubot.userId));
    gh.identities.live();
    assert.equal(gh.identities.isLive(hubotCtx), false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return moved;
  };
  assert.deepEqual(await retireHubot(false), [[KEY3]], "a PR no window shows was reported");
  assert.deepEqual(await retireHubot(true), [], "a signed-out context's retirement moved PRs");
});

void test("a pinned context retired as its first load settles signed in reports its hinted PR at most once", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const moved: string[][] = [];
  // Registered before the bindings', so this runs first once hubot's first load settles: hubot
  // is removed and its context retired before the bindings hear the load settle.
  gh.identities.onCreated((ctx) => {
    if (ctx.kind === "default") return;
    void ctx.account.ready.then(() => {
      gh.account.settings.set(withoutIdentity(gh.account.settings.get(), hubot.userId));
      gh.identities.live();
    });
  });
  const bindings = createSessionBindings(gh.identities, {
    leave: () => {},
    shown: () => true,
    backgroundMoved: (refs) => moved.push(refs.map(legacyKey)),
  });
  bindings.noteRemembered("w1", new Map([[KEY3, hubot.userId]]));
  const hubotCtx = gh.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(gh.identities.isLive(hubotCtx), false);
  assert.equal(bindings.contextOf(ref3), gh.identities.default);
  assert.ok(moved.flat().filter((key) => key === KEY3).length <= 1, JSON.stringify(moved));
});

void test("asPresenceBody rejects acting keys outside prs and non-header-safe ids, and answers exactly { window, seq, prs } without acting", () => {
  const plain = asPresenceBody({ window: "w1", seq: 1, prs: [LOC3] });
  assert.deepEqual(Object.keys(plain).toSorted(), ["prs", "seq", "window"]);
  assert.deepEqual(plain, { window: "w1", seq: 1, prs: [LOC3] });

  assert.deepEqual(
    asPresenceBody({ window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } }),
    { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } },
  );
  for (const acting of [
    { [locOf(4)]: HUBOT },
    { [LOC3]: "U hubot" },
    { [LOC3]: "" },
    { [LOC3]: 7 },
    [HUBOT],
    HUBOT,
    null,
  ]) {
    assert.throws(
      () => asPresenceBody({ window: "w1", seq: 1, prs: [LOC3], acting }),
      BadRequest,
      JSON.stringify(acting),
    );
  }
  const many = Array.from({ length: 201 }, (_, i) => locOf(i + 1));
  assert.throws(
    () =>
      asPresenceBody({
        window: "w1",
        seq: 1,
        prs: many.slice(0, 200),
        acting: Object.fromEntries(many.map((key) => [key, HUBOT])),
      }),
    BadRequest,
  );
});

void test("prOwners: lease answers whether it was accepted, and windowLive follows the lease's grace", () => {
  let clock = 0;
  const owners = createPrOwners({ now: () => clock, leaseGraceMs: 1_000 });
  assert.equal(owners.windowLive("w1"), false, "an unknown window");
  assert.equal(owners.lease("w1", 2, [githubKey(KEY3)]), true);
  assert.equal(owners.lease("w1", 2, [githubKey(KEY3)]), false, "the same seq");
  assert.equal(owners.lease("w1", 1, []), false, "an older seq");
  assert.equal(owners.leased(githubKey(KEY3)), true, "an unaccepted update changed the lease");
  assert.equal(owners.windowLive("w1"), true);
  clock += 999;
  assert.equal(owners.windowLive("w1"), true);
  clock += 1;
  assert.equal(owners.windowLive("w1"), false, "a lapsed window");
  const disconnect = owners.connect("w2");
  clock += 5_000;
  assert.equal(owners.windowLive("w2"), true, "a connected window stays live");
  disconnect();
  clock += 1_000;
  assert.equal(owners.windowLive("w2"), false);
});

void test("a presence naming no identity, beside a local tab, clears that window's hints", async (t) => {
  const { s } = await startHinting(t, "purr-hints-local-cleared-", { others: [hubot] }, withLocal);
  const hubotCtx = await hubotLive(s);
  let seq = 0;
  for (const acting of [undefined, {}]) {
    seq += 1;
    await putPresence(s, { window: "w1", seq, prs: [LOC3], acting: { [LOC3]: HUBOT } });
    assert.equal(s.hook.contextOf(ref3), hubotCtx);
    seq += 1;
    await putPresence(s, { window: "w1", seq, prs: [LOC3, LOCAL_TAB], acting });
    assert.equal(s.hook.contextOf(ref3), s.identities.default, "the hints outlived the update");
  }
});

void test("an acting key that names no registered change replaces that window's hints", async (t) => {
  const { s } = await startHinting(t, "purr-hints-unrecognized-", { others: [hubot] }, withLocal);
  const hubotCtx = await hubotLive(s);
  await putPresence(s, { window: "w1", seq: 1, prs: [LOC3], acting: { [LOC3]: HUBOT } });
  assert.equal(s.hook.contextOf(ref3), hubotCtx);
  const unknown = "nowhere:local:sandbox#1";
  await putPresence(s, {
    window: "w1",
    seq: 2,
    prs: [LOC3, unknown],
    acting: { [unknown]: HUBOT },
  });
  assert.equal(s.hook.contextOf(ref3), s.identities.default, "an unrecognized key kept the hints");
});
