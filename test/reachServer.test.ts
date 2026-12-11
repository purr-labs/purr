// Server wiring of reach (PR 4c-1, Task 8; spec §7, §8.1, §12; AGENTS.md §6): the persisted
// reach store is opened lazily once and only with two identities that can act; stored SAML
// "needs authorising" orgs reach `GET /api/auth` and `GET …/acting` with a validated
// `${HostProfile.web}/orgs/<login>/sso` link (never a URL from a header), with no freshness
// gate; any successful PR or routing read clears the owner and tells the tabs; "Check again"
// (`POST /api/auth/identities/reach-refresh`) may build a non-live identity; a GraphQL-200 SAML
// refusal answers `sso-required` only with two identities; persisted reach from an earlier
// server routes a non-live owner with no credential read before the bind.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { AuthPayload, IdentityPayload, PrActingPayload } from "@purr/api-types";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { storageRoot } from "../src/hostStorage.ts";
import {
  fileIdentityReach,
  IDENTITY_REACH_FILE,
  type IdentityReachStore,
  type ReachSnapshot,
} from "../src/reach.ts";
import { pollerOf } from "../src/server.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  answerReviews,
  answerRoutingAs,
  answerRoutingByDefault,
  asHubot,
  eventually,
  hooksOf,
  hubot,
  prReadAnswer,
  pullRequest,
  readyPr2,
  ref2,
  statusAnswer,
} from "./helpers/multiAccountServer.ts";
import { commitFile, initRepo, siblingPrUrl, startPrServer } from "./helpers/prServer.ts";
import { openEvents, waitForEvent, type SseClient } from "./helpers/sseClient.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";

const octocat = { login: "octocat", userId: "U_octocat" };

/** An identity's key on github.com: what the wire names it by. */
const keyOf = (userId: string): string => builtIdentityKey("github.com", userId);

/** `value` (naming an identity by `userId`) as the wire sends it: by its identity key. */
const keyed = <T extends { userId: string }>({ userId, ...rest }: T) => ({
  ...rest,
  identityKey: keyOf(userId),
});

/** The locator of `octo/smoke#number` on github.com. */
const prLocator = (number: number): string =>
  builtLocator("github.com", { owner: "octo", repo: "smoke", number });
const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const CRED: Readonly<Record<string, string>> = {
  U_octocat: "2026-11-01T00:00:00.000Z-o",
  U_hubot: "2026-11-01T00:00:00.000Z-h",
};

type User = { login: string; userId: string };

const reachFile = (): string => join(storageRoot("state", "github.com"), IDENTITY_REACH_FILE);

/** The persisted reach as another process (an earlier or later server) sees it on disk. */
const onDisk = (): IdentityReachStore => fileIdentityReach(reachFile());

const snapshotOf = (
  userId: string,
  ago: number,
  over: Partial<Omit<ReachSnapshot, "refreshedAt">> = {},
): Omit<ReachSnapshot, "refreshedAt"> & { refreshedAt: string } => ({
  refreshedAt: new Date(Date.now() - ago).toISOString(),
  credentialAt: CRED[userId] ?? null,
  complete: { orgs: true, repos: true, teams: true },
  orgs: [],
  repos: [],
  privateRepos: [],
  teams: [],
  needsAuthorising: [],
  ...over,
});

const bodyOf = async <T>(response: Response): Promise<T> => {
  const text = await response.text();
  assert.ok(response.ok, `expected 2xx, got ${response.status}: ${text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  return JSON.parse(text) as T;
};

/** An error answer's JSON body (any status). */
const errorBodyOf = async (response: Response): Promise<Record<string, unknown>> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  return (await response.json()) as Record<string, unknown>;
};

const named = (userId: string): RequestInit => ({
  headers: { "x-purr-identity": keyOf(userId) },
});

const identityOf = (auth: AuthPayload, userId: string): IdentityPayload => {
  const found = auth.identities.find((i) => i.identityKey === keyOf(userId));
  assert.ok(found, `${userId} is listed`);
  return found;
};

const reachRequestsAs = (gh: FakeGitHub, login: string): string[] =>
  gh
    .requestsAs(login)
    .filter((r) => /^\/(user\/(orgs|teams|repos)|organizations\/)/.test(r.path))
    .map((r) => r.path);

const routingReadsOf = (gh: FakeGitHub): (string | null)[] =>
  gh
    .requests()
    .filter((r) => JSON.stringify(r.body ?? "").includes("PurrPullRequestRouting"))
    .map((r) => r.login);

const actingEventsFor = (events: SseClient, number: number) =>
  events.events.filter(
    (e) =>
      e.name === "pr-acting" &&
      JSON.stringify(e.data) === JSON.stringify({ locator: prLocator(number) }),
  );

/** GraphQL's 200 answer when an org's SAML enforcement refuses this credential. */
const SAML_FORBIDDEN = JSON.stringify({
  data: { repository: null },
  errors: [
    {
      type: "FORBIDDEN",
      path: ["repository"],
      message:
        "Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization.",
    },
  ],
});

/**
 * A server whose stored identities are octocat (active, live) and `others` (gh sources, each
 * with its `CRED` credentialAt), with reach refresh on. Every reach list answers empty unless
 * `answer` says otherwise (answered before the server starts: its controller refreshes the
 * default's reach at once); `seed` writes the reach file an earlier server left.
 */
const start = async (
  t: TestContext,
  prefix: string,
  options: {
    others?: User[];
    answer?: (gh: FakeGitHub) => void;
    seed?: (reach: IdentityReachStore) => void;
    wrapReach?: (reach: IdentityReachStore) => IdentityReachStore;
  } = {},
) => {
  const others = options.others ?? [hubot];
  const root = initRepo(t, prefix);
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const settings = createInMemorySettingsStore({
    mode: { source: "gh" },
    activeUserId: octocat.userId,
    identities: [octocat, ...others].map((i) => ({
      userId: i.userId,
      login: i.login,
      ghAccount: i.login,
      source: "gh" as const,
      confirmed: true,
      addedAt: new Date(0).toISOString(),
      ...(CRED[i.userId] === undefined ? {} : { credentialAt: CRED[i.userId] }),
    })),
  });
  const gh = fakeGitHub(t, { others, settings });
  answerRoutingByDefault(gh);
  options.answer?.(gh);
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    reachRefresh: true,
    ...(options.seed ? { beforeStart: () => options.seed?.(onDisk()) } : {}),
    ...(options.wrapReach ? { wrapReach: options.wrapReach } : {}),
  });
  answerReviews(gh);
  const origin = new URL(started.pr).origin;
  const pr2 = siblingPrUrl(started.pr, 2);
  return { ...started, ...hooksOf(started.server), root, base, head, origin, pr2 };
};

void test("live reach refresh surfaces /orgs/<login>/sso for named SAML orgs and url null for unnamed org ids in GET /api/auth, even after 48 hours", async (t) => {
  const s = await start(t, "purr-reach-server-auth-", {
    answer: (gh) => {
      // GitHub withholds two SAML orgs from octocat's org list; one id names an org.
      gh.respondAlways(
        "/user/orgs",
        {
          status: 200,
          headers: { "x-github-sso": "partial-results; organizations=101,102" },
          body: [],
        },
        { as: octocat.login },
      );
      gh.respondAlways("GET /organizations/101", JSON.stringify({ id: 101, login: "Acme" }));
      gh.respondAlways("GET /organizations/102", { status: 404, body: { message: "Not Found" } });
    },
  });
  // The default context is live: its first load refreshes octocat's reach.
  await eventually(() => onDisk().get(octocat.userId)?.refreshedAt != null, "octocat's refresh");

  const expected = [
    { id: "101", org: "acme", url: "https://github.com/orgs/acme/sso" },
    { id: "102", org: null, url: null },
  ];
  const auth = await bodyOf<AuthPayload>(await fetch(`${s.origin}/api/auth`));
  assert.deepEqual(identityOf(auth, octocat.userId).needsAuthorising, expected);
  assert.ok(!("needsAuthorising" in identityOf(auth, hubot.userId)), "hubot has nothing to show");
  assert.deepEqual(reachRequestsAs(s.gh, hubot.login), [], "hubot is not live: never refreshed");

  // Three days on (no refresh since), the warning still shows: no freshness gate.
  const stored = onDisk().get(octocat.userId);
  assert.ok(stored);
  onDisk().setRefreshed(
    octocat.userId,
    { ...stored, refreshedAt: new Date(Date.now() - 3 * DAY).toISOString() },
    Date.now(),
  );
  const later = await bodyOf<AuthPayload>(await fetch(`${s.origin}/api/auth`));
  assert.deepEqual(identityOf(later, octocat.userId).needsAuthorising, expected);

  // A replaced credential's entries are not shown.
  onDisk().setRefreshed(
    octocat.userId,
    {
      ...stored,
      refreshedAt: new Date().toISOString(),
      credentialAt: "2026-10-01T00:00:00.000Z-old",
    },
    Date.now(),
  );
  const replaced = await bodyOf<AuthPayload>(await fetch(`${s.origin}/api/auth`));
  assert.ok(!("needsAuthorising" in identityOf(replaced, octocat.userId)));
  assert.equal(s.reachCalls.filter((c) => c === "open").length, 1, "the store opened once");
});

void test("needsAuthorising never uses an untrusted host or raw URL from x-github-sso headers", async (t) => {
  const s = await start(t, "purr-reach-server-header-url-");
  // octocat's routing read is refused by SAML with a challenge URL on an untrusted host
  // and a query string: neither the host/org nor `authorization_request` may appear.
  s.gh.respondAlways(
    "PurrPullRequestRouting",
    {
      status: 403,
      headers: {
        "x-github-sso": "required; url=https://evil.example/orgs/evil/sso?authorization_request=x",
      },
      body: { message: "Resource protected by organization SAML enforcement." },
    },
    { as: octocat.login },
  );

  const res = await fetch(`${s.pr}/acting`);
  const acting = await bodyOf<PrActingPayload>(res.clone());
  const sso = { org: "octo", url: "https://github.com/orgs/octo/sso" };
  assert.deepEqual(acting.needsAuthorising, [
    keyed({ userId: octocat.userId, login: octocat.login, ...sso }),
  ]);
  const auth = await bodyOf<AuthPayload>(await fetch(`${s.origin}/api/auth`));
  assert.deepEqual(identityOf(auth, octocat.userId).needsAuthorising, [sso]);
  const text = JSON.stringify({ acting, auth });
  assert.ok(!text.includes("evil") && !text.includes("authorization_request"), text);
});

void test("any fresh PR read (session build, review read, poller status, routing read) clears that owner's needsAuthorising entry and publishes pr-acting", async (t) => {
  const s = await start(t, "purr-reach-server-clear-", {
    seed: (reach) => {
      reach.setRefreshed(octocat.userId, snapshotOf(octocat.userId, HOUR), Date.now());
      reach.noteNeedsAuthorising(octocat.userId, { login: "octo" }, CRED.U_octocat);
      reach.noteNeedsAuthorising(octocat.userId, { login: "globex" }, CRED.U_octocat);
      reach.setRefreshed(hubot.userId, snapshotOf(hubot.userId, HOUR), Date.now());
      reach.noteNeedsAuthorising(hubot.userId, { login: "octo" }, CRED.U_hubot);
    },
  });
  // PR 1 is open already (its build's answers are spent) and hubot is live from the start;
  // their own pr-acting news and reach writes are over before we listen. From then on the
  // poller's status reads fail until the poller part below, so only the read under test clears.
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.identities.contextFor(asHubot).account.ready;
  await s.gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  s.gh.respondAlways(
    "PurrPullRequestStatus",
    JSON.stringify({ errors: [{ type: "INTERNAL", message: "boom" }] }),
  );
  onDisk().noteNeedsAuthorising(octocat.userId, { login: "octo" }, CRED.U_octocat);
  // PR 2's build is answered once as octocat: its PR read, its viewer read, and (from PR 1's
  // unspent build answers) its status read; the poller's status reads then fail.
  readyPr2(s.root, s.head.oid);
  s.gh.respondWhen(
    "query PurrPullRequest(",
    prReadAnswer(2, s.head.oid, "author", { isPrivate: true }),
    { as: octocat.login },
  );
  s.gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({
      data: {
        viewer: { id: octocat.userId, login: octocat.login },
        repository: { pullRequest: { reviews: { nodes: [] } } },
      },
    }),
    { as: octocat.login },
  );
  // A PR under another owner, bound as octocat: never told about octo.
  s.hook.bind({ owner: "globex", repo: "app", number: 9 }, { userId: octocat.userId });
  const events = await openEvents(s.origin);
  t.after(() => events.close());
  const owners = (userId: string) =>
    onDisk()
      .get(userId)
      ?.needsAuthorising.map((o) => o.login);

  // A session read as octocat (a header-less first request binds the default).
  assert.equal((await fetch(`${s.pr2}/session`)).status, 200);
  assert.deepEqual(owners(octocat.userId), ["globex"], "octo cleared, globex kept");
  assert.deepEqual(owners(hubot.userId), ["octo"], "another identity's entry stays");
  await eventually(() => actingEventsFor(events, 2).length === 1, "pr-acting for PR 2");
  // The tab shows only identities whose stored reach names the PR's owner (globex is not it).
  const shown = await bodyOf<PrActingPayload>(await fetch(`${s.pr2}/acting`, named("U_octocat")));
  assert.deepEqual(shown.needsAuthorising, [
    keyed({
      userId: hubot.userId,
      login: hubot.login,
      org: "octo",
      url: "https://github.com/orgs/octo/sso",
    }),
  ]);

  // A review read clears it again.
  onDisk().noteNeedsAuthorising(octocat.userId, { login: "octo" }, CRED.U_octocat);
  assert.equal((await fetch(`${s.pr2}/review?refresh=1`)).status, 200);
  assert.deepEqual(owners(octocat.userId), ["globex"]);
  await eventually(() => actingEventsFor(events, 2).length === 2, "a second pr-acting");

  // So does the poller's status read.
  onDisk().noteNeedsAuthorising(octocat.userId, { login: "octo" }, CRED.U_octocat);
  s.gh.respondAlways("PurrPullRequestStatus", statusAnswer(2, s.head.oid));
  const poller = pollerOf(s.server);
  assert.ok(poller);
  await poller.pollNow(ref2);
  assert.deepEqual(owners(octocat.userId), ["globex"]);
  await eventually(() => actingEventsFor(events, 2).length === 3, "a third pr-acting");

  // And a routing read: hubot (live) finds PR 3 while routing it; PR 2 (under octo) is told.
  answerRoutingAs(s.gh, hubot.login, { visibility: "PRIVATE" });
  execFileSync("git", ["-C", s.root, "push", "-qf", "origin", `${s.head.oid}:refs/pull/3/head`]);
  writeStateFile(storageRoot("state", "github.com"), "octo/smoke", 3, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: s.root,
  });
  assert.equal((await fetch(`${siblingPrUrl(s.pr, 3)}/acting`)).status, 200);
  assert.deepEqual(owners(hubot.userId), [], "hubot's octo cleared by its routing read");
  await eventually(() => actingEventsFor(events, 2).length === 4, "a fourth pr-acting");

  // Nothing left to clear: an unchanged repeat publishes nothing more.
  await s.gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const actingNews = () => events.events.filter((e) => e.name === "pr-acting").length;
  const settled = actingNews();
  assert.equal((await fetch(`${s.pr2}/review?refresh=1`)).status, 200);
  await s.gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(actingNews(), settled);
  assert.ok(
    events.events.every(
      (e) => JSON.stringify(e.data) !== JSON.stringify({ owner: "globex", repo: "app", number: 9 }),
    ),
    "globex/app#9 was never told",
  );
});

void test("a cached session, a cached review or an offline review answer never clears needsAuthorising", async (t) => {
  const s = await start(t, "purr-reach-server-cached-", {
    seed: (reach) => {
      reach.setRefreshed(octocat.userId, snapshotOf(octocat.userId, HOUR), Date.now());
    },
  });
  // PR 1 is opened and its review read for real first (those may clear).
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  assert.equal((await fetch(`${s.pr}/review`)).status, 200);
  await s.gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  // From here the poller's status reads fail: only the answers under test could clear.
  s.gh.respondAlways(
    "PurrPullRequestStatus",
    JSON.stringify({ errors: [{ type: "INTERNAL", message: "boom" }] }),
  );
  // GitHub still refuses octocat for octo (a refusal noted since).
  onDisk().noteNeedsAuthorising(octocat.userId, { login: "octo" }, CRED.U_octocat);
  const events = await openEvents(s.origin);
  t.after(() => events.close());
  const octoNoted = (): boolean =>
    onDisk()
      .get(octocat.userId)
      ?.needsAuthorising.some((o) => o.login === "octo") ?? false;

  // The session from memory and the review payload it holds: no GitHub read.
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  assert.equal((await fetch(`${s.pr}/review`)).status, 200);
  assert.ok(octoNoted(), "a cached answer is no proof GitHub accepts octocat");

  // A forced review read that falls back to the offline answer.
  s.gh.respondAlways("reviews(states:[PENDING]", { reject: "network" });
  const offline = await fetch(`${s.pr}/review?refresh=1`);
  assert.equal(offline.status, 200);
  assert.ok(octoNoted(), "an offline fallback is no read either");

  await s.gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(actingEventsFor(events, 1), [], "nothing was told");
});

void test("a read that finishes after its identity's generation moved records nothing", async (t) => {
  const visibleTo: string[] = [];
  const s = await start(t, "purr-reach-server-stale-", {
    seed: (reach) => {
      reach.setRefreshed(octocat.userId, snapshotOf(octocat.userId, HOUR), Date.now());
      reach.setRefreshed(hubot.userId, snapshotOf(hubot.userId, HOUR), Date.now());
    },
    wrapReach: (reach) => ({
      ...reach,
      noteRepoVisible: (userId, repo, options) => {
        visibleTo.push(userId);
        return reach.noteRepoVisible(userId, repo, options);
      },
    }),
  });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  assert.ok(visibleTo.includes(octocat.userId), "the session read recorded octocat");
  const gate = s.gh.respondWhenGated(
    "reviews(states:[PENDING]",
    pullRequest({ reviews: { nodes: [] } }),
    { as: octocat.login },
  );
  const pending = fetch(`${s.pr}/review?refresh=1`);
  await gate.reached();
  // The default now serves hubot: the review read began as octocat.
  await s.gh.account.switchUser("token_hubot", { id: hubot.userId, login: hubot.login });
  gate.release();
  await (await pending).text();
  await s.gh.idle();
  assert.ok(!visibleTo.includes(hubot.userId), "octocat's late answer is never hubot's");
});

void test("POST /api/auth/identities/reach-refresh builds a non-live identity on click, updates reach, and publishes pr-acting", async (t) => {
  const s = await start(t, "purr-reach-server-check-again-", {
    seed: (reach) => {
      reach.setRefreshed(octocat.userId, snapshotOf(octocat.userId, HOUR), Date.now());
      // A SAML refusal noted for hubot by an earlier server; GitHub has since accepted it.
      reach.setRefreshed(hubot.userId, snapshotOf(hubot.userId, HOUR), Date.now());
      reach.noteNeedsAuthorising(hubot.userId, { login: "octo" }, CRED.U_hubot);
    },
  });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  const before = await bodyOf<PrActingPayload>(await fetch(`${s.pr}/acting`, named("U_octocat")));
  assert.deepEqual(before.needsAuthorising, [
    keyed({
      userId: hubot.userId,
      login: hubot.login,
      org: "octo",
      url: "https://github.com/orgs/octo/sso",
    }),
  ]);
  assert.equal(s.identities.liveFor(asHubot), null, "hubot is not live");
  const events = await openEvents(s.origin);
  t.after(() => events.close());

  const post = (body: unknown, revision = s.gh.account.revision()) =>
    fetch(`${s.origin}/api/auth/identities/reach-refresh`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": revision },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ identityKey: keyOf(hubot.userId) }, "stale")).status, 409);
  assert.equal((await post({ identityKey: keyOf("U_nobody") })).status, 409);
  assert.equal((await post({})).status, 400);
  assert.equal(s.identities.liveFor(asHubot), null, "refused clicks build nothing");

  const auth = await bodyOf<AuthPayload>(await post({ identityKey: keyOf(hubot.userId) }));
  assert.ok(s.identities.liveFor(asHubot), "the click built hubot's context");
  assert.deepEqual(reachRequestsAs(s.gh, hubot.login), [
    "/user/orgs",
    "/user/teams",
    "/user/repos",
  ]);
  assert.ok(!("needsAuthorising" in identityOf(auth, hubot.userId)), "Check again cleared it");
  assert.notEqual(
    onDisk().get(hubot.userId)?.refreshedAt,
    snapshotOf(hubot.userId, HOUR).refreshedAt,
  );
  await waitForEvent(events.events, "pr-acting", 3_000);
  const after = await bodyOf<PrActingPayload>(await fetch(`${s.pr}/acting`, named("U_octocat")));
  assert.ok(!("needsAuthorising" in after));
});

void test("removing a stored identity drops its reach record while two or more identities could act, and touches no reach file otherwise", async (t) => {
  const mona = { login: "mona", userId: "U_mona" };
  const s = await start(t, "purr-reach-server-remove-", {
    others: [hubot, mona],
    seed: (reach) => {
      for (const userId of [octocat.userId, hubot.userId, mona.userId]) {
        reach.setRefreshed(userId, snapshotOf(userId, HOUR), Date.now());
      }
    },
  });
  const remove = (userId: string) =>
    fetch(`${s.origin}/api/auth/identities/remove`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
      body: JSON.stringify({ identityKey: keyOf(userId) }),
    });

  assert.equal((await remove(mona.userId)).status, 200);
  assert.equal(onDisk().get(mona.userId), null, "mona's reach is gone");
  assert.ok(onDisk().get(hubot.userId), "hubot's reach stays");
  // Two could act before this removal, one after: the removed identity's record still goes.
  assert.equal((await remove(hubot.userId)).status, 200);
  assert.equal(onDisk().get(hubot.userId), null, "hubot's reach is gone");
  assert.ok(onDisk().get(octocat.userId), "octocat's reach stays");
  assert.equal(s.reachCalls.filter((c) => c === "removeIdentity").length, 2);

  // A second stored identity that cannot act (stored through purr's app with no keychain
  // entry: it needs sign-in): removing it reads and writes no reach file, as one identity never
  // does.
  const lone = await start(t, "purr-reach-server-remove-lone-", { others: [] });
  const saved = lone.gh.account.settings.get();
  lone.gh.account.settings.set({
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
  await lone.identities.contextFor(asHubot).account.ready;
  assert.equal(lone.identities.canActNow(hubot.userId, "not-signed-out"), false);
  const removed = await fetch(`${lone.origin}/api/auth/identities/remove`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": lone.gh.account.revision() },
    body: JSON.stringify({ identityKey: keyOf(hubot.userId) }),
  });
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.deepEqual(lone.reachFsCalls, []);
  assert.deepEqual(lone.reachCalls, []);
});

void test("GraphQL 200 SAML FORBIDDEN answers 403 sso-required with /orgs/<owner>/sso when >=2 identities can act, and stays unchanged with one identity", async (t) => {
  const s = await start(t, "purr-reach-server-graphql-saml-", {
    seed: (reach) => {
      reach.setRefreshed(octocat.userId, snapshotOf(octocat.userId, HOUR), Date.now());
    },
  });
  // PR 1's build consumes its answers; PR 2's PR read is refused by SAML.
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  readyPr2(s.root, s.head.oid);
  s.gh.respondAlways("query PurrPullRequest(", SAML_FORBIDDEN);
  const events = await openEvents(s.origin);
  t.after(() => events.close());

  const res = await fetch(`${s.pr2}/session`);
  assert.equal(res.status, 403);
  const body = await errorBodyOf(res);
  assert.equal(body.code, "sso-required");
  assert.equal(body.url, "https://github.com/orgs/octo/sso");
  assert.equal(body.org, "octo");
  // Told once: when the org is noted, not again when the surprise refresh that follows keeps it.
  await eventually(() => s.reachCalls.includes("setRefreshed"), "the surprise refresh");
  await s.gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(actingEventsFor(events, 2).length, 1);
  assert.equal(actingEventsFor(events, 1).length, 1, "PR 1 is under octo too");
  const auth = await bodyOf<AuthPayload>(await fetch(`${s.origin}/api/auth`));
  assert.deepEqual(identityOf(auth, octocat.userId).needsAuthorising, [
    { org: "octo", url: "https://github.com/orgs/octo/sso" },
  ]);

  // One identity: the same refusal answers as before, and reach is never opened.
  const root = initRepo(t, "purr-reach-server-graphql-saml-single-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const gh = fakeGitHub(t);
  const single = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    reachRefresh: true,
  });
  assert.equal((await fetch(`${single.pr}/session`)).status, 200);
  readyPr2(root, head.oid);
  gh.respondAlways("query PurrPullRequest(", SAML_FORBIDDEN);
  const alone = await fetch(`${siblingPrUrl(single.pr, 2)}/session`);
  const aloneBody = await errorBodyOf(alone);
  assert.equal(alone.status, 500);
  assert.equal(aloneBody.code, undefined);
  assert.equal(aloneBody.url, undefined);
  assert.deepEqual(single.reachCalls, []);
  assert.deepEqual(single.reachFsCalls, []);
});

void test("a SAML challenge with a URL on a PR route keeps its own answer and is noted in reach like a GraphQL refusal", async (t) => {
  const s = await start(t, "purr-reach-server-rest-saml-", {
    seed: (reach) => {
      reach.setRefreshed(octocat.userId, snapshotOf(octocat.userId, HOUR), Date.now());
    },
  });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  readyPr2(s.root, s.head.oid);
  const challenge = "https://github.com/orgs/octo/sso?authorization_request=abc";
  s.gh.respondAlways("query PurrPullRequest(", {
    status: 403,
    headers: { "x-github-sso": `required; url=${challenge}` },
    body: { message: "Resource protected by organization SAML enforcement." },
  });

  const res = await fetch(`${s.pr2}/session`);
  assert.equal(res.status, 403);
  const body = await errorBodyOf(res);
  assert.equal(body.code, "sso-required");
  assert.equal(body.url, challenge, "the host-checked challenge URL is kept");
  await eventually(() => s.reachCalls.includes("setRefreshed"), "the surprise refresh");
  await s.gh.idle();
  const auth = await bodyOf<AuthPayload>(await fetch(`${s.origin}/api/auth`));
  assert.deepEqual(identityOf(auth, octocat.userId).needsAuthorising, [
    { org: "octo", url: "https://github.com/orgs/octo/sso" },
  ]);
});

void test("a GraphQL SAML refusal whose PR moved to another identity mid-open notes nothing", async (t) => {
  const s = await start(t, "purr-reach-server-saml-moved-", {
    seed: (reach) => {
      reach.setRefreshed(octocat.userId, snapshotOf(octocat.userId, HOUR), Date.now());
      reach.setRefreshed(hubot.userId, snapshotOf(hubot.userId, HOUR), Date.now());
    },
  });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  readyPr2(s.root, s.head.oid);
  const gate = s.gh.respondWhenGated("query PurrPullRequest(", SAML_FORBIDDEN, {
    as: octocat.login,
  });
  // A header-less open binds the default (octocat); its PR read waits.
  const pending = fetch(`${s.pr2}/session`);
  await gate.reached();
  // Meanwhile the tab switches PR 2 to hubot.
  await s.hook.rebind(ref2, asHubot);
  gate.release();
  await (await pending).text();
  await s.gh.idle();
  assert.deepEqual(onDisk().get(octocat.userId)?.needsAuthorising, []);
  assert.deepEqual(onDisk().get(hubot.userId)?.needsAuthorising, []);
});

void test("persisted reach from an earlier server: a non-live owner binds silently once the live peer confirms not-visible, and a live finder binds as a reach guess when the peer it excludes is non-live, with no credential or GitHub read for the non-live identity before a bind", async (t) => {
  // An earlier server recorded that octo/smoke is private and hubot sees it, and that
  // octocat's complete repo list lacks it.
  const silent = await start(t, "purr-reach-server-persisted-silent-", {
    seed: (reach) => {
      reach.setRefreshed(
        hubot.userId,
        snapshotOf(hubot.userId, HOUR, {
          orgs: ["octo"],
          repos: ["octo/smoke"],
          privateRepos: ["octo/smoke"],
        }),
        Date.now(),
      );
      reach.setRefreshed(octocat.userId, snapshotOf(octocat.userId, HOUR), Date.now());
    },
  });
  // octocat, the only live peer, is inferred out; its own read confirms it: hubot binds silently.
  answerRoutingAs(silent.gh, octocat.login, "not-visible");
  assert.equal(silent.identities.liveFor(asHubot), null);
  const acting = await bodyOf<PrActingPayload>(await fetch(`${silent.pr}/acting`));
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.notice, null, "a confirmed exclusion is not a guess");
  assert.ok(silent.reachCalls.includes("repoReach"), "routing consulted the persisted reach");
  assert.ok(silent.identities.liveFor(asHubot), "bound: hubot's context is built now");
  assert.deepEqual(silent.gh.requestsAs(hubot.login), [], "no GitHub request as hubot");
  assert.deepEqual(routingReadsOf(silent.gh), [octocat.login]);

  // Now octocat (live) finds the private PR and hubot's complete repo list lacks it: hubot,
  // not live, is excluded by inference alone, so octocat binds as a reach guess.
  const guess = await start(t, "purr-reach-server-persisted-guess-", {
    seed: (reach) => {
      reach.setRefreshed(hubot.userId, snapshotOf(hubot.userId, HOUR), Date.now());
      reach.setRefreshed(
        octocat.userId,
        snapshotOf(octocat.userId, HOUR, { repos: ["octo/smoke"], privateRepos: ["octo/smoke"] }),
        Date.now(),
      );
    },
  });
  answerRoutingAs(guess.gh, octocat.login, { author: "author", visibility: "PRIVATE" });
  const guessed = await bodyOf<PrActingPayload>(await fetch(`${guess.pr}/acting`));
  assert.equal(guessed.identityKey, keyOf(octocat.userId));
  assert.equal(guessed.notice?.reason, "reach");
  assert.equal(guess.identities.liveFor(asHubot), null, "hubot was never built");
  assert.deepEqual(guess.gh.requestsAs(hubot.login), []);
  assert.deepEqual(routingReadsOf(guess.gh), [octocat.login]);
});

void test("one identity: auth and acting answers carry no needsAuthorising and the store stays closed", async (t) => {
  const root = initRepo(t, "purr-reach-server-single-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const gh = fakeGitHub(t);
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    reachRefresh: true,
    beforeStart: () => {
      onDisk().setRefreshed(
        "U_octocat",
        snapshotOf("U_octocat", HOUR, {
          credentialAt: null,
          needsAuthorising: [{ id: "1", login: "octo" }],
        }),
        Date.now(),
      );
    },
  });
  const origin = new URL(s.pr).origin;
  const auth = await bodyOf<AuthPayload>(await fetch(`${origin}/api/auth`));
  assert.ok(auth.identities.every((i) => !("needsAuthorising" in i)));
  const acting = await bodyOf<PrActingPayload>(await fetch(`${s.pr}/acting`));
  assert.ok(!("needsAuthorising" in acting));
  const refreshed = await fetch(`${origin}/api/auth/identities/reach-refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityKey: keyOf("U_octocat") }),
  });
  assert.equal(refreshed.status, 200);
  assert.deepEqual(s.reachCalls, []);
  assert.deepEqual(s.reachFsCalls, []);
  assert.deepEqual(
    gh.requests().filter((r) => r.path.startsWith("/user/")),
    [],
    "no reach request",
  );
});
