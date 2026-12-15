// Background work follows each PR's own identity (tab identity, PR 3 follow-ups 2, 5, 6 and 8):
// the poller's gates and identity tier, silent drops of a pinned identity's change, the
// merge double-submit guard across a default change, merge observations as the identity that
// started the merge, and annotation paging resets by the drain's account. PR 1 is served by
// the default identity (octocat) and PR 2 by hubot (`startTwoIdentities`).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  answerBuildAs,
  asHubot,
  eventually,
  hubot,
  moveDefault,
  moveHubot,
  queryOf,
  ref2,
  startTwoIdentities as start,
  startWith,
  statusAnswer,
} from "./helpers/multiAccountServer.ts";
import { boxJson, mergeBody, MERGE_PUT, MERGE_UUID } from "./helpers/mergeRouteFixture.ts";
import { http } from "./helpers/asyncMergeHttp.ts";
import { openEvents } from "./helpers/sseClient.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { pollerOf } from "../src/server.ts";
import { createPoller, type PrStatus } from "../src/poller.ts";
import type { Account } from "../src/account/account.ts";
import { deriveReviewState } from "../src/reviewState.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  createMergeOpStore,
  deriveMergeOp,
  MergeOpStoreError,
  type MergeOpClaim,
} from "../src/mergeOps.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { createAnnotationsCache, type CommitAnnotations } from "../src/annotations.ts";
import { createDisposerScope } from "../src/cache.ts";
import { checkKeyOf } from "../src/checks.ts";
import type { CheckStatusPayload } from "@purr/api-types";
import type { PrRef } from "../src/sessions.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";

const asOctocat = { userId: "U_octocat" };

// oxlint-disable-next-line no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const jsonOf = async <T>(response: Response): Promise<T> => (await response.json()) as T;

/** The PR number an event names, if any. */
// PR events name their PR by locator on the wire.
const locatorOf = (data: unknown): unknown =>
  typeof data === "object" && data !== null && "locator" in data ? data.locator : undefined;
const ref1: PrRef = { owner: "octo", repo: "smoke", number: 1 };

const isStatusReadOf =
  (number: number) =>
  (request: FakeRecordedRequest): boolean =>
    queryOf(request).includes("query PurrPullRequestStatus(") &&
    queryOf(request).includes(`"number":${number}`);

const isQueueRead = (request: FakeRecordedRequest): boolean =>
  queryOf(request).includes("isInMergeQueue");

const isIdentityRead = (request: FakeRecordedRequest): boolean =>
  queryOf(request).includes("PrIdentityFields");

/** The PR numbers a batched identity read names. */
const prsOf = (request: FakeRecordedRequest): number[] =>
  [...queryOf(request).matchAll(/pullRequest\(number:(\d+)\)/g)].map((m) => Number(m[1]));

/** One batched identity read's answer: every PR open, at `headOid`. */
const identitiesAnswer = (numbers: number[], headOid: string): string =>
  JSON.stringify({
    data: {
      ...Object.fromEntries(
        numbers.map((number, index) => [
          `p${index}`,
          {
            pullRequest: {
              number,
              title: `PR ${number}`,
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

/** Signs the default identity out: GitHub rejects its token. */
const signOutDefault = async (gh: FakeGitHub): Promise<void> => {
  const lease = await gh.account.lease();
  await gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  assert.equal(gh.account.state().kind, "signed-out");
};

/** A bucket GitHub reports as nearly spent: purr's reserve refuses discretionary reads. */
const lowBudget = { remaining: 0, resetAt: "2099-01-01T00:00:00Z" };

// Gates (follow-up 5) ------------------------------------------------------------------------

void test("a signed-out default does not stop polling a PR bound to a signed-in identity", async (t) => {
  const s = await start(t, "purr-bgpi-signed-out-default-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  gh2Answers(s.gh, s.head.oid);
  await signOutDefault(s.gh);
  const before = s.gh.requests().length;
  await poller.pollNow(ref2);
  await poller.identityTier.ensure([ref2], "scheduled");
  const after = s.gh.requests().slice(before);
  assert.deepEqual(
    after.filter(isStatusReadOf(2)).map((r) => r.login),
    [hubot.login],
    "PR 2's status is still read, as hubot",
  );
  assert.deepEqual(
    after.filter(isIdentityRead).map((r) => r.login),
    [hubot.login],
    "and so is its identity",
  );
  // A newly watched PR asks for the merge queue at once: PR 2's is read as hubot.
  const baseline = poller.statusRecord(ref2)?.value;
  assert.ok(baseline);
  poller.touch({ owner: "octo", repo: "smoke", number: 3 }, baseline);
  await eventually(() => s.gh.requests().slice(before).some(isQueueRead), "a merge-queue read");
  assert.deepEqual(
    s.gh
      .requests()
      .slice(before)
      .filter(isQueueRead)
      .map((r) => ({ login: r.login, prs: prsOf(r) })),
    [{ login: hubot.login, prs: [2] }],
  );
});

void test("a PR is skipped while its own identity's budget is low", async (t) => {
  const s = await start(t, "purr-bgpi-own-budget-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  gh2Answers(s.gh, s.head.oid);
  s.hubotCtx.github.budget.record("graphql", lowBudget, s.hubotCtx.account.generation());
  const before = s.gh.requests().length;
  await poller.identityTier.ensure([ref2], "scheduled");
  assert.deepEqual(s.gh.requests().slice(before).filter(isIdentityRead), [], "nothing was read");
  assert.equal(poller.identityTier.lastAttempt(ref2)?.kind, "budget");
});

void test("another identity's low budget does not skip a PR", async (t) => {
  const s = await start(t, "purr-bgpi-other-budget-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  gh2Answers(s.gh, s.head.oid);
  s.gh.github.budget.record("graphql", lowBudget, s.gh.account.generation());
  const before = s.gh.requests().length;
  await poller.identityTier.ensure([ref2], "scheduled");
  assert.deepEqual(
    s.gh
      .requests()
      .slice(before)
      .filter(isIdentityRead)
      .map((r) => r.login),
    [hubot.login],
  );
  assert.equal(poller.identityTier.lastAttempt(ref2)?.kind, "ok");
});

void test("the identity tier reads each PR as its bound identity", async (t) => {
  const s = await start(t, "purr-bgpi-identity-tier-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  s.gh.respondAlways("PrIdentityFields", identitiesAnswer([1], s.head.oid), { as: "octocat" });
  s.gh.respondAlways("PrIdentityFields", identitiesAnswer([2], s.head.oid), { as: hubot.login });
  const before = s.gh.requests().length;
  await poller.identityTier.ensure([ref1, ref2], "scheduled");
  const batches = s.gh
    .requests()
    .slice(before)
    .filter(isIdentityRead)
    .map((r) => ({ login: r.login, prs: prsOf(r) }))
    .toSorted((a, b) => String(a.login).localeCompare(String(b.login)));
  assert.deepEqual(batches, [
    { login: hubot.login, prs: [2] },
    { login: "octocat", prs: [1] },
  ]);
  assert.equal(poller.identityTier.lastAttempt(ref1)?.kind, "ok");
  assert.equal(poller.identityTier.lastAttempt(ref2)?.kind, "ok");
});

void test("a PR whose identity was removed is read in the background as its re-route target", async (t) => {
  const s = await start(t, "purr-bgpi-removed-reroute-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  s.gh.respondAlways("PurrPullRequestStatus", statusAnswer(2, s.head.oid), { as: "octocat" });
  // No request reaches PR 2 after the removal: its binding still names hubot.
  await s.gh.account.removeIdentity(hubot.userId);
  assert.deepEqual(s.hook.identityOf(ref2), asHubot);
  const before = s.gh.requests().length;
  await poller.pollNow(ref2);
  assert.deepEqual(
    s.gh
      .requests()
      .slice(before)
      .filter(isStatusReadOf(2))
      .map((r) => r.login),
    ["octocat"],
    "read as the default identity its next request re-routes it to",
  );
  assert.deepEqual(s.hook.identityOf(ref2), asHubot, "the binding moves only on a request");
});

// Silent drops (follow-up 6) -----------------------------------------------------------------

void test("a pinned identity change mid-poll is dropped without a poll-failed log", async (t) => {
  const s = await start(t, "purr-bgpi-silent-poll-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  });
  const gate = s.gh.respondWhenGated(
    "PurrPullRequestStatus",
    statusAnswer(2, s.head.oid, "2026-09-02T00:00:00Z"),
    { as: hubot.login },
  );
  const polled = poller.pollNow(ref2).catch(() => {});
  await gate.reached();
  await moveHubot(s);
  gate.release();
  await polled;
  assert.deepEqual(
    logged.filter((line) => line.includes("poll failed")),
    [],
    "the dropped answer is not a failure",
  );
});

void test("a pinned identity change mid-observation writes no transport observation", async (t) => {
  const s = await start(t, "purr-bgpi-silent-observe-");
  const store = createMergeOpStore(join(s.stateDirectory, "merge-ops"));
  const opId = await pendingMerge(store, "u-hubot", s.head.oid, { host: "github.com", ...asHubot });
  const gate = s.gh.respondWhenGated(
    "merge-async/u-hubot",
    http("200 OK", { status: "pending", details: {} }),
    { as: hubot.login },
  );
  const observed = s.server.mergeOps.observe("octo/smoke#2", opId, 10_000);
  await gate.reached();
  await moveHubot(s);
  gate.release();
  await observed;
  const op = (await store.list("octo/smoke#2")).find((files) => files.opId === opId);
  assert.ok(op);
  assert.deepEqual(op.observations, [], "nothing was observed");
});

// mergesInFlight (Review Focus 6) ------------------------------------------------------------

/** PR 1 bound to hubot, with hubot's merge of it held at its submit. */
const heldHubotMerge = async (t: TestContext, prefix: string) => {
  const s = await startWith(t, prefix, { others: [hubot] });
  await s.hook.rebind(s.ref, asHubot);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  s.gh.respondAlways("viewerMergeHeadlineText", boxJson(s.head.oid));
  s.gh.respondAlways("PurrPullRequestStatus", statusAnswer(1, s.head.oid));
  s.gh.respondAlways(
    `merge-async/${MERGE_UUID}`,
    http("200 OK", { status: "merged", details: { sha: "f".repeat(40) } }),
  );
  const put = s.gh.respondWhenGated(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
    { as: hubot.login },
  );
  // A failed check must not leave the merge parked at its submit.
  t.after(() => put.release());
  const merge = (token: string) =>
    fetch(`${s.pr}/merge`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Purr-Account": hubotCtx.account.revision(),
      },
      body: JSON.stringify(mergeBody(s.head.oid, { clientToken: token })),
    });
  const first = merge("tok-first");
  await put.reached();
  return { s, hubotCtx, put, merge, first, key: legacyKey(s.ref) };
};

void test("a default change does not admit a second merge of a PR served by another identity", async (t) => {
  const { s, put, merge, first, key } = await heldHubotMerge(t, "purr-bgpi-merge-guard-");
  assert.equal(s.server.mergesInFlight.has(key), true);

  await moveDefault(s.gh, "monalisa");
  assert.equal(s.server.mergesInFlight.has(key), true, "the default's change left hubot's key");
  const second = await merge("tok-second");
  assert.equal(second.status, 409, await second.clone().text());
  const body = await jsonOf<{ code?: string; operation?: unknown }>(second);
  assert.equal(body.code, "in_flight");
  assert.equal(body.operation, undefined, "refused by the held key, not by the merge records");

  put.release();
  assert.equal((await first).status, 200);
  assert.equal(s.server.mergesInFlight.has(key), false, "the key goes once the merge settles");

  // The claim names the identity that started it.
  const store = createMergeOpStore(join(s.stateDirectory, "merge-ops"));
  const claims = (await store.list("octo/smoke#1")).map((files) => files.claim.startedBy);
  assert.deepEqual(claims, [{ host: "github.com", userId: hubot.userId }]);
});

void test("a settling merge frees only the merge keys it holds", async (t) => {
  const { s, hubotCtx, put, first, key } = await heldHubotMerge(t, "purr-bgpi-merge-token-");
  // A reset freed the key and a later run of the same identity holds it now.
  const later = { writer: hubotCtx.account };
  s.server.mergesInFlight.set(key, later);
  put.release();
  assert.equal((await first).status, 200);
  assert.equal(s.server.mergesInFlight.get(key), later, "the later run keeps its key");
});

void test("an account change frees the merge keys its writes hold, and only those", async (t) => {
  const s = await start(t, "purr-bgpi-merge-writer-");
  // A stack merge as hubot holds the key of a layer no request bound (it reads as the
  // default's), and the default is merging PR 8.
  s.server.mergesInFlight.set("octo/smoke#7", { writer: s.hubotCtx.account });
  s.server.mergesInFlight.set("octo/smoke#8", { writer: s.gh.account });
  await moveDefault(s.gh, "monalisa");
  assert.equal(s.server.mergesInFlight.has("octo/smoke#7"), true, "hubot's layer key stays");
  assert.equal(s.server.mergesInFlight.has("octo/smoke#8"), false, "the default's goes");
  await moveHubot(s);
  assert.equal(s.server.mergesInFlight.has("octo/smoke#7"), false, "hubot's own change frees it");
});

// Poller records (4c gate) -------------------------------------------------------------------

void test("a default change emits no poll event for a PR served by another identity", async (t) => {
  const s = await start(t, "purr-bgpi-no-spurious-event-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  const sse = await openEvents(new URL(s.pr1).origin);
  t.after(() => sse.close());
  const statusEventsOf2 = () =>
    sse.events.filter(
      (e) => e.name === "status-changed" && locatorOf(e.data) === "github:github.com:octo/smoke#2",
    ).length;
  s.gh.respondAlways("PurrPullRequestStatus", statusAnswer(2, s.head.oid, "2026-09-02T00:00:00Z"), {
    as: hubot.login,
  });
  await poller.pollNow(ref2);
  await eventually(() => statusEventsOf2() === 1, "PR 2's status-changed event");
  const activityBefore = poller.activity(ref2).events.length;

  await moveDefault(s.gh, "monalisa");
  await poller.pollNow(ref2);
  await s.gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(statusEventsOf2(), 1, "no second event for a change already told");
  assert.equal(poller.activity(ref2).events.length, activityBefore);
});

// Merge observations (follow-up 2) -----------------------------------------------------------

void test("a merge observation reads as the identity that started the merge", async (t) => {
  const s = await start(t, "purr-bgpi-observe-starter-");
  const store = createMergeOpStore(join(s.stateDirectory, "merge-ops"));
  const opId = await pendingMerge(store, "u-start", s.head.oid, { host: "github.com", ...asHubot });
  // The tab moved to octocat after hubot started the merge.
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  await s.hook.rebind(ref2, asOctocat);
  s.gh.respondAlways(
    "merge-async/u-start",
    http("200 OK", { status: "merged", details: { sha: "f".repeat(40) } }),
  );
  s.gh.respondAlways(
    "query MergeLayers(",
    JSON.stringify({ data: { nodes: [{ number: 2, state: "MERGED" }] } }),
  );
  await s.server.mergeOps.observe("octo/smoke#2", opId, 10_000);
  await s.server.mergeOps.enrich("octo/smoke#2", opId, 10_000);
  const logins = (match: string) => [
    ...new Set(
      s.gh
        .requests()
        .filter((r) => r.path.includes(match) || queryOf(r).includes(match))
        .map((r) => r.login),
    ),
  ];
  assert.deepEqual(logins("merge-async/u-start"), [hubot.login]);
  assert.deepEqual(logins("query MergeLayers("), [hubot.login]);
});

void test("a not-found observation by another identity than a stored starter does not mark the merge lost", async (t) => {
  const s = await start(t, "purr-bgpi-observe-not-found-stored-");
  const store = createMergeOpStore(join(s.stateDirectory, "merge-ops"));
  const opId = await pendingMerge(store, "u-gone", s.head.oid, { host: "github.com", ...asHubot });
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  await s.hook.rebind(ref2, asOctocat);
  // hubot is still stored but cannot read now; octocat cannot see hubot's merge.
  await moveHubot(s);
  s.gh.respondAlways("merge-async/u-gone", http("404 Not Found", { message: "Not Found" }), {
    as: "octocat",
  });
  await s.server.mergeOps.observe("octo/smoke#2", opId, 10_000);
  assert.deepEqual(readersOf(s.gh, "merge-async/u-gone"), ["octocat"], "read as the binding");
  const op = (await store.list("octo/smoke#2")).find((files) => files.opId === opId);
  assert.ok(op);
  assert.equal(
    op.observations.some((o) => o.kind === "error" && o.error === "not_found"),
    false,
    "not marked lost",
  );
  assert.equal(deriveMergeOp(op, Date.now()).state, "pending");
});

void test("one identity, unverified: the starter's own not-found still counts", async (t) => {
  // Boot verification failed (network); the default serves its stored user, unverified.
  const s = await startWith(t, "purr-bgpi-observe-own-unverified-", {
    fingerprintKnown: false,
    fetchViewer: async () => {
      throw new Error("network down: dial tcp 140.82.121.4:443: i/o timeout");
    },
  });
  assert.equal(s.gh.account.state().kind, "unverified");
  const store = createMergeOpStore(join(s.stateDirectory, "merge-ops"));
  const opId = await pendingMerge(store, "u-own", s.head.oid, {
    host: "github.com",
    userId: "U_octocat",
  });
  s.gh.respondAlways("merge-async/u-own", http("404 Not Found", { message: "Not Found" }));
  await s.server.mergeOps.observe("octo/smoke#2", opId, 10_000);
  const op = (await store.list("octo/smoke#2")).find((files) => files.opId === opId);
  assert.ok(op);
  assert.deepEqual(
    op.observations.map((o) => (o.kind === "error" ? o.error : o.kind)),
    ["not_found"],
    "read as the starter itself: lost at once, as today",
  );
});

void test("a merge whose starter has no live context is read as the binding, with no keychain read", async (t) => {
  // After a restart (or from another process): hubot is stored, but nothing built its context.
  const s = await startWith(t, "purr-bgpi-observe-no-context-", { others: [hubot] });
  const store = createMergeOpStore(join(s.stateDirectory, "merge-ops"));
  const opId = await pendingMerge(store, "u-cold", s.head.oid, { host: "github.com", ...asHubot });
  s.gh.respondAlways("merge-async/u-cold", http("404 Not Found", { message: "Not Found" }), {
    as: "octocat",
  });
  await s.server.mergeOps.observe("octo/smoke#2", opId, 10_000);
  assert.deepEqual(readersOf(s.gh, "merge-async/u-cold"), ["octocat"]);
  assert.equal(s.identities.live().length, 1, "no context was built for hubot");
  const op = (await store.list("octo/smoke#2")).find((files) => files.opId === opId);
  assert.ok(op);
  assert.deepEqual(op.observations, [], "the starter is stored: not-found says nothing");
  assert.equal(deriveMergeOp(op, Date.now()).state, "pending");
});

void test("a claim with a malformed starter is unreadable, as any malformed record is", async (t) => {
  const s = await start(t, "purr-bgpi-claim-shape-");
  const store = createMergeOpStore(join(s.stateDirectory, "merge-ops"));
  const opId = await pendingMerge(store, "u-shape", s.head.oid, {
    host: "github.com",
    userId: "",
  });
  await assert.rejects(store.list("octo/smoke#2"), MergeOpStoreError);
  assert.ok(opId);
});

void test("once the starter is removed a not-found observation counts as today", async (t) => {
  const s = await start(t, "purr-bgpi-observe-not-found-removed-");
  const store = createMergeOpStore(join(s.stateDirectory, "merge-ops"));
  const opId = await pendingMerge(store, "u-lost", s.head.oid, { host: "github.com", ...asHubot });
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  await s.hook.rebind(ref2, asOctocat);
  await s.gh.account.removeIdentity(hubot.userId);
  s.gh.respondAlways("merge-async/u-lost", http("404 Not Found", { message: "Not Found" }), {
    as: "octocat",
  });
  await s.server.mergeOps.observe("octo/smoke#2", opId, 10_000);
  const op = (await store.list("octo/smoke#2")).find((files) => files.opId === opId);
  assert.ok(op);
  assert.deepEqual(
    op.observations.map((o) => (o.kind === "error" ? o.error : o.kind)),
    ["not_found"],
  );
});

// Annotation paging (follow-up 8) ------------------------------------------------------------

void test("annotation paging resets follow the drain's account", async (t) => {
  const defaultAccount = fakeAccount({ login: "alice", userId: "U_alice" });
  const fetching = fakeAccount({ login: "carol", userId: "U_carol" });
  await Promise.all([defaultAccount.ready, fetching.ready]);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const cache = createAnnotationsCache({ account: defaultAccount, scope });
  const checks: CheckStatusPayload[] = [
    {
      name: "lint",
      checkKey: checkKeyOf(null, "lint"),
      workflowName: null,
      status: "COMPLETED",
      conclusion: "FAILURE",
      url: null,
      startedAt: null,
      completedAt: "t1",
    },
  ];
  // carol's drain fails: the commit's paging is left failed, for the poller to retry.
  await cache.getAnnotations({
    sessionKey: "o/r#1",
    commit: "A",
    checks,
    account: fetching,
    fetcher: async () => ({ ...page("A"), drain: () => Promise.reject(new Error("boom")) }),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  let retries = 0;
  const retry = () =>
    cache.retryFailed("o/r#1", {
      stillCurrent: () => true,
      checksForCommit: () => checks,
      fetcher: async (commit) => {
        retries++;
        return { ...page(commit), drain: () => Promise.reject(new Error("again")) };
      },
    });

  await switchAway(defaultAccount, "bob");
  await retry();
  assert.equal(retries, 1, "the default account's change leaves carol's paging");

  await switchAway(fetching, "dave");
  await retry();
  assert.equal(retries, 1, "carol's own change resets it");
});

void test("a retired account's annotation paging and its reset registration leave with it", async (t) => {
  const defaultAccount = fakeAccount({ login: "alice", userId: "U_alice" });
  const retired = fakeAccount({ login: "carol", userId: "U_carol" });
  await Promise.all([defaultAccount.ready, retired.ready]);
  const registered = new Set<string>();
  const register = retired.registerScoped.bind(retired);
  retired.registerScoped = (entry) => {
    registered.add(entry.name);
    const unregister = register(entry);
    return () => {
      registered.delete(entry.name);
      unregister();
    };
  };
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const cache = createAnnotationsCache({ account: defaultAccount, scope });
  const checks: CheckStatusPayload[] = [
    {
      name: "lint",
      checkKey: checkKeyOf(null, "lint"),
      workflowName: null,
      status: "COMPLETED",
      conclusion: "FAILURE",
      url: null,
      startedAt: null,
      completedAt: "t1",
    },
  ];
  const drained = Promise.withResolvers<void>();
  await cache.getAnnotations({
    sessionKey: "o/r#1",
    commit: "A",
    checks,
    account: retired,
    onSettled: () => drained.resolve(),
    fetcher: async () => ({ ...page("A"), drain: () => Promise.reject(new Error("boom")) }),
  });
  await drained.promise;
  assert.ok(registered.has("annotations-paging"));

  cache.forgetAccount(retired);
  assert.equal(registered.has("annotations-paging"), false, "its registration is released");
  let retries = 0;
  await cache.retryFailed("o/r#1", {
    stillCurrent: () => true,
    checksForCommit: () => checks,
    fetcher: async (commit) => {
      retries++;
      return page(commit);
    },
  });
  assert.equal(retries, 0, "its failed paging is forgotten");
});

void test("a removed identity's account is no longer watched by the poller", async (t) => {
  const s = await start(t, "purr-bgpi-unwatch-retired-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  const listening = new Set<unknown>();
  const { account: hubotAccount } = s.hubotCtx;
  const onChange = hubotAccount.onChange.bind(hubotAccount);
  hubotAccount.onChange = (listener) => {
    listening.add(listener);
    const off = onChange(listener);
    return () => {
      listening.delete(listener);
      off();
    };
  };
  await moveHubot(s);
  // A skipped PR has the poller listen for its signed-out account coming back.
  const before = new Set(listening);
  await poller.pollNow(ref2);
  const added = [...listening].filter((listener) => !before.has(listener));
  assert.equal(added.length, 1, "the poller listens to hubot's account");

  await s.gh.account.removeIdentity(hubot.userId);
  assert.equal(s.identities.isLive(s.hubotCtx), false);
  assert.equal(listening.has(added[0]), false, "and stops once hubot is removed");
});

// Helpers ------------------------------------------------------------------------------------

/** One commit's first page of annotations, with nothing on it. */
function page(commit: string): CommitAnnotations {
  return { commit, annotations: [], runs: [], truncated: [] };
}

/** The logins that read `match` (a path or query fragment), once each. */
function readersOf(gh: FakeGitHub, match: string): (string | null)[] {
  return [
    ...new Set(
      gh
        .requests()
        .filter((r) => r.path.includes(match) || queryOf(r).includes(match))
        .map((r) => r.login),
    ),
  ];
}

/** PR 2's status and identity, read as hubot. */
function gh2Answers(gh: FakeGitHub, headOid: string): void {
  gh.respondAlways("PurrPullRequestStatus", statusAnswer(2, headOid), { as: hubot.login });
  gh.respondAlways("PrIdentityFields", identitiesAnswer([2], headOid), { as: hubot.login });
}

async function switchAway(account: ReturnType<typeof fakeAccount>, login: string): Promise<void> {
  await account.switchUser(`token_${login}`, { id: `U_${login}`, login });
  account.advance(60_000);
  await account.lease();
}

/** A submitted, still pending merge of PR 2 with `uuid`, started by `startedBy`. */
async function pendingMerge(
  store: ReturnType<typeof createMergeOpStore>,
  uuid: string,
  headOid: string,
  startedBy: MergeOpClaim["startedBy"],
): Promise<string> {
  const opId = store.newOpId();
  const now = new Date().toISOString();
  await store.writeClaim("octo/smoke#2", opId, {
    pid: 1,
    startedAt: now,
    submitDeadline: new Date(Date.now() + 150_000).toISOString(),
    clientToken: "token",
    pin: "p",
    target: "main",
    stacked: true,
    mergeSet: [{ number: 2, nodeId: "PR_smoke2", headOid }],
    requested: {
      action: "merge",
      method: "SQUASH",
      sha: headOid,
      bypass: false,
      deleteBranch: false,
    },
    ...(startedBy !== undefined && { startedBy }),
  });
  await store.writeSubmitted("octo/smoke#2", opId, {
    outcome: "accepted",
    httpStatus: 202,
    uuid,
    origin: "ours",
    detectedAt: now,
  });
  return opId;
}

// Fix round 1 --------------------------------------------------------------------------------

const unusedStatus = async (): Promise<PrStatus> => {
  throw new Error("no status reads here");
};

void test("identity reads resume when a signed-out identity signs back in", async (t) => {
  const defaultGh = fakeGitHub(t);
  const other = fakeGitHub(t, { login: "hubot" });
  await Promise.all([defaultGh.account.ready, other.account.ready]);
  let reads = 0;
  const poller = createPoller({
    account: defaultGh.account,
    accountOf: () => other.account,
    fetchStatus: unusedStatus,
    fetchIdentitiesDetailed: async () => {
      reads++;
      return { byKey: {} };
    },
    identityIntervalMs: 40,
  });
  t.after(() => poller.stop());
  await other.account.signOut();
  // Only this identity's PR is open: every scheduled tick skips it, so the timer stops.
  poller.noteOpen([ref2]);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(reads, 0);
  await other.account.switchUser("token_hubot2", { id: "U_hubot", login: "hubot" });
  assert.equal(other.account.state().kind, "signed-in");
  await eventually(() => reads > 0, "an identity read once the identity is back");
});

void test("an identity batch reads only the PRs its group's account still serves", async (t) => {
  const a = fakeGitHub(t);
  const b = fakeGitHub(t, { login: "hubot" });
  await Promise.all([a.account.ready, b.account.ready]);
  const refs: PrRef[] = Array.from({ length: 51 }, (_, i) => ({
    owner: "o",
    repo: "r",
    number: i + 1,
  }));
  const served = new Map(refs.map((ref) => [legacyKey(ref), a.account]));
  const reads: { asA: boolean; prs: number[] }[] = [];
  const poller = createPoller({
    account: a.account,
    accountOf: (ref) => served.get(legacyKey(ref)) ?? null,
    fetchStatus: unusedStatus,
    fetchIdentitiesDetailed: async (batch, account) => {
      reads.push({ asA: account === a.account, prs: batch.map((ref) => ref.number) });
      return { byKey: {} };
    },
    identityIntervalMs: 200,
  });
  t.after(() => poller.stop());
  // Two batches: the second waits half the interval, and its PR moves to b meanwhile.
  const ensured = poller.identityTier.ensure(refs, "scheduled");
  served.set(legacyKey(refs[50]!), b.account);
  await ensured;
  assert.deepEqual(
    reads.map((r) => ({ asA: r.asA, count: r.prs.length, has51: r.prs.includes(51) })),
    [{ asA: true, count: 50, has51: false }],
    "the moved PR is not read as a",
  );
});

void test("a PR's review by its own serving identity is not news", async (t) => {
  const defaultGh = fakeGitHub(t);
  const other = fakeGitHub(t, { login: "hubot" });
  await Promise.all([defaultGh.account.ready, other.account.ready]);
  const base: PrStatus = {
    headOid: "A",
    updatedAt: "t0",
    prState: "OPEN",
    baseRefName: "main",
    isDraft: false,
    checks: { overall: "none", checks: [] },
  };
  const review = deriveReviewState({
    reviewRequests: [],
    latestReviews: [
      {
        author: { login: "hubot" },
        state: "APPROVED",
        submittedAt: "2026-01-01T00:00:00Z",
        commit: { oid: "A" },
      },
    ],
    headOid: "A",
    reviewDecision: "APPROVED",
  });
  const poller = createPoller({
    account: defaultGh.account,
    accountOf: () => other.account,
    fetchStatus: async () => ({ ...base, updatedAt: "t1", review }),
  });
  t.after(() => poller.stop());
  poller.track(ref2, base);
  await poller.pollNow(ref2);
  // Read as octocat's, the review would be news; as hubot's own, it is not.
  assert.deepEqual(
    poller.activity(ref2).events.filter((e) => e.type === "review"),
    [],
    "hubot's review on hubot's PR is its own",
  );
});

void test("an acknowledgement read whose identity changed is not stored", async (t) => {
  const s = await start(t, "purr-bgpi-ack-fence-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  s.gh.respondAlways(
    "ReviewThreadPullRequest(",
    JSON.stringify({ data: { node: { pullRequest: { id: "PR_smoke2" } } } }),
    { as: hubot.login },
  );
  s.gh.respondAlways(
    "addPullRequestReviewThreadReply",
    JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: "C1" } } } }),
    { as: hubot.login },
  );
  const gate = s.gh.respondWhenGated(
    "PurrPullRequestStatus",
    statusAnswer(2, s.head.oid, "2026-09-03T00:00:00Z"),
    { as: hubot.login },
  );
  t.after(() => gate.release());
  const reply = fetch(`${s.pr2}/review/replies`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": s.hubotCtx.account.revision(),
    },
    body: JSON.stringify({ threadId: "PRRT_1", body: "thanks" }),
  });
  await gate.reached();
  await moveHubot(s);
  gate.release();
  await (await reply).text();
  assert.notEqual(
    poller.statusRecord(ref2)?.value.updatedAt,
    "2026-09-03T00:00:00Z",
    "what hubot read before its change is dropped",
  );
});

void test("a head-move acknowledgement read whose identity changed is not stored", async (t) => {
  const s = await startWith(t, "purr-bgpi-head-ack-fence-", { others: [hubot] });
  await s.hook.rebind(s.ref, asHubot);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  const poller = pollerOf(s.server);
  assert.ok(poller);
  const newHead = "3".repeat(40);
  s.gh.respondAlways(
    "viewerMergeHeadlineText",
    boxJson(s.head.oid, { pr: { viewerCanUpdateBranch: true } }),
  );
  s.gh.respondAlways(
    "updatePullRequestBranch",
    JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: null } } }),
    { as: hubot.login },
  );
  // The update's head-move wait reads as hubot; hubot's generation moves during that read.
  const gate = s.gh.respondWhenGated(
    "PurrPullRequestStatus",
    statusAnswer(1, newHead, "2026-09-03T00:00:00Z"),
    { as: hubot.login },
  );
  t.after(() => gate.release());
  const update = fetch(`${s.pr}/merge/update-branch`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": hubotCtx.account.revision(),
    },
    body: JSON.stringify({ expectedHeadOid: s.head.oid, method: "MERGE" }),
  });
  await gate.reached();
  const lease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  gate.release();
  await (await update).text();
  assert.notEqual(
    poller.statusRecord(s.ref)?.value.headOid,
    newHead,
    "what hubot read before its change is dropped",
  );
});

void test("identity reads start once a slow first load of the serving identity settles", async (t) => {
  const defaultGh = fakeGitHub(t);
  await defaultGh.account.ready;
  // A pinned account reads signed out until its first load (a keychain read) settles; that
  // settling is no account change.
  const principal = { host: "github.com", userId: "U_hubot", login: "hubot" };
  let state: { kind: string; principal?: typeof principal } = { kind: "signed-out" };
  const loaded = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the members the poller reads
  const loading = {
    state: () => state,
    generation: () => 1,
    onChange: () => () => {},
    ready: loaded.promise,
  } as unknown as Account;
  let reads = 0;
  const poller = createPoller({
    account: defaultGh.account,
    accountOf: () => loading,
    fetchStatus: unusedStatus,
    fetchIdentitiesDetailed: async () => {
      reads++;
      return { byKey: {} };
    },
    identityIntervalMs: 40,
  });
  t.after(() => poller.stop());
  poller.noteOpen([ref2]);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(reads, 0);
  state = { kind: "signed-in", principal };
  loaded.resolve();
  await eventually(() => reads > 0, "an identity read once the load settled");
});
