// The poller's currency is each PR's own (PR 4c-2b, Task B2): a PR's epoch plus the generation
// of the account serving it gates every per-PR result, batch flights use an account-level
// currency, and a reset bumps only the epochs it owns. A default change no longer drops another
// identity's reads in flight; forgetting one PR leaves the rest of its batch running; the tab
// strip's batch reads PRs bound to a signed-in identity while the default is signed out.
// Server cases: PR 1 is served by the default identity (octocat), PR 2 by hubot
// (`startTwoIdentities`).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  asHubot,
  hubot,
  moveDefault,
  queryOf,
  ref2,
  startTwoIdentities as start,
  statusAnswer,
} from "./helpers/multiAccountServer.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { pollerOf } from "../src/server.ts";
import { createPoller, type PrStatus, type QueueObservation } from "../src/poller.ts";
import { AccountChangedError, type Account } from "../src/account/account.ts";
import type { DetailedIdentitiesResult } from "../src/github.ts";
import { createGitHubBudget } from "../src/githubBudget.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import type { PrIdentitiesPayload } from "@purr/api-types";
import type { PrRef } from "../src/sessions.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";

const ref1: PrRef = { owner: "octo", repo: "smoke", number: 1 };
const LATER = "2026-09-02T00:00:00Z";

// oxlint-disable-next-line no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const jsonOf = async <T>(response: Response): Promise<T> => (await response.json()) as T;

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

const smokeLocator = (number: number): string =>
  builtLocator("github.com", { owner: "octo", repo: "smoke", number });

const identityBatch = (s: { pr1: string }, numbers: number[]): Promise<Response> =>
  fetch(
    `${new URL(s.pr1).origin}/api/prs/identity?prs=${encodeURIComponent(
      numbers.map((n) => smokeLocator(n)).join(","),
    )}`,
  );

/** Signs the default identity out: GitHub rejects its token. */
const signOutDefault = async (gh: FakeGitHub): Promise<void> => {
  const lease = await gh.account.lease();
  await gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  assert.equal(gh.account.state().kind, "signed-out");
};

// Unit fixtures -------------------------------------------------------------------------------

const base: PrStatus = {
  headOid: "A",
  updatedAt: "t0",
  prState: "OPEN",
  baseRefName: "main",
  isDraft: false,
  checks: { overall: "none", checks: [] },
};

/** Every PR in `batch` open, titled by its number. */
const identitiesOf = (batch: readonly PrRef[]): DetailedIdentitiesResult => ({
  byKey: Object.fromEntries(
    batch.map((ref) => [
      legacyKey(ref),
      {
        kind: "ok" as const,
        identity: {
          title: `PR ${ref.number}`,
          headRefOid: "A",
          state: "OPEN" as const,
          isDraft: false,
          asOf: "2026-09-01T00:00:00Z",
        },
      },
    ]),
  ),
});

/** Every PR in `refs` with a merge-queue answer (not queued). */
const queueAnswersOf = (refs: readonly PrRef[]): Map<string, QueueObservation> =>
  new Map(
    refs.map((ref) => [
      legacyKey(ref),
      { baseRefName: "main", stackBaseRefName: null, queue: null, autoMerge: null },
    ]),
  );

/** The title of `ref`'s stored identity, if it has one. */
const titleOf = (record: ReturnType<ReturnType<typeof createPoller>["identityRecord"]>) =>
  record && !("inaccessible" in record.value) ? record.value.title : undefined;

/**
 * Whether `ref`'s merge-queue snapshot is held. A reset clears its status record, without which
 * `status` answers nothing: a fresh observation is stored first.
 */
const queueHeld = (poller: ReturnType<typeof createPoller>, ref: PrRef): boolean => {
  if (poller.statusRecord(ref) === null) {
    poller.observe(poller.beginObservation(ref), "status", { kind: "ok", value: base });
  }
  return poller.status(ref).queueRevision !== undefined;
};

/** A read held until released, with a signal for when it is reached. */
const heldRead = () => {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    release: () => released.resolve(),
    hold: async (): Promise<void> => {
      reached.resolve();
      await released.promise;
    },
  };
};

/** Two accounts: `ref1` served by the default, `ref2` by `other`. */
const twoAccounts = async (t: Parameters<typeof fakeGitHub>[0]) => {
  const defaultGh = fakeGitHub(t);
  const other = fakeGitHub(t, { login: "hubot" });
  await Promise.all([defaultGh.account.ready, other.account.ready]);
  const served = new Map<string, Account>([
    [legacyKey(ref1), defaultGh.account],
    [legacyKey(ref2), other.account],
  ]);
  return { defaultGh, other, served };
};

// A default change ----------------------------------------------------------------------------

void test("a default switch does not drop a status read in flight for a PR served by hubot", async (t) => {
  const s = await start(t, "purr-ppic-status-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  const gate = s.gh.respondWhenGated("PurrPullRequestStatus", statusAnswer(2, s.head.oid, LATER), {
    as: hubot.login,
  });
  t.after(() => gate.release());
  const polled = poller.pollNow(ref2);
  await gate.reached();
  await moveDefault(s.gh, "monalisa");
  gate.release();
  await polled;
  assert.equal(poller.statusRecord(ref2)?.value.updatedAt, LATER, "hubot's read was stored");
});

void test("a default switch does not drop hubot's identity batch or queue observation in flight", async (t) => {
  const { defaultGh, other, served } = await twoAccounts(t);
  const identityRead = heldRead();
  const queueRead = heldRead();
  const poller = createPoller({
    account: defaultGh.account,
    accountOf: (ref) => served.get(legacyKey(ref)) ?? null,
    ownedAtReset: () => (key) => served.get(key) === defaultGh.account,
    fetchStatus: async () => base,
    fetchIdentitiesDetailed: async (batch, account) => {
      if (account === other.account) await identityRead.hold();
      return identitiesOf(batch);
    },
    fetchQueueStatus: async (refs) => {
      await queueRead.hold();
      return queueAnswersOf(refs);
    },
  });
  t.after(() => poller.stop());
  poller.track(ref1, base);
  // A newly watched PR asks for the merge queue at once: both PRs are in that batch.
  poller.touch(ref2, base);
  const ensured = poller.identityTier.ensure([ref2], "scheduled");
  await Promise.all([identityRead.reached, queueRead.reached]);

  await defaultGh.account.switchUser("token_monalisa", { id: "U_monalisa", login: "monalisa" });
  identityRead.release();
  queueRead.release();
  await ensured;
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(titleOf(poller.identityRecord(ref2)), "PR 2", "hubot's identity was stored");
  assert.equal(queueHeld(poller, ref2), true, "hubot's queue observation was applied");
  assert.equal(queueHeld(poller, ref1), false, "the default's was dropped");
});

// A pinned account's change -------------------------------------------------------------------

void test("a pinned account's change clears the attempts of its own PRs, not another identity's", async (t) => {
  const { defaultGh, other, served } = await twoAccounts(t);
  const reads: string[] = [];
  let failPinned = false;
  const poller = createPoller({
    account: defaultGh.account,
    accountOf: (ref) => served.get(legacyKey(ref)) ?? null,
    ownedAtReset: () => (key) => served.get(key) === defaultGh.account,
    ownedAtPinnedReset: (account) => (key) => served.get(key) === account,
    fetchStatus: async () => base,
    fetchIdentitiesDetailed: async (batch) => {
      reads.push(...batch.map(legacyKey));
      if (failPinned) return { byKey: { [legacyKey(ref2)]: { kind: "error" } } };
      return identitiesOf(batch);
    },
  });
  t.after(() => poller.stop());
  await poller.identityTier.ensure([ref1, ref2], "scheduled");
  assert.deepEqual(reads.toSorted(), [legacyKey(ref1), legacyKey(ref2)].toSorted());
  reads.length = 0;
  await poller.identityTier.ensure([ref1, ref2], "scheduled");
  assert.deepEqual(reads, [], "both are cooling down");

  failPinned = true;
  await other.account.switchUser("token_monalisa", { id: "U_monalisa", login: "monalisa" });
  await poller.identityTier.ensure([ref1, ref2], "scheduled");
  assert.deepEqual(reads, [legacyKey(ref2)], "only the pinned account's PR reads again");
  assert.equal(poller.identityTier.lastAttempt(ref2)?.kind, "error");

  // The same user repairs the credential: a new generation, the same principal. The failed
  // attempt's backoff is dropped for that PR only, so the next refresh reads at once.
  reads.length = 0;
  await poller.identityTier.ensure([ref2], "refresh");
  assert.deepEqual(reads, [], "the failed attempt backs off");
  const defaultObservation = poller.identityRecord(ref1);
  const generation = other.account.generation();
  failPinned = false;
  await other.account.switchUser("token_monalisa_repaired", {
    id: "U_monalisa",
    login: "monalisa",
  });
  assert.ok(other.account.generation() > generation, "the repair is a new generation");
  await poller.identityTier.ensure([ref2], "refresh");
  assert.deepEqual(reads, [legacyKey(ref2)], "the repaired PR reads at once");
  assert.equal(poller.identityRecord(ref1), defaultObservation, "the default's is untouched");
});

// A per-PR forget -----------------------------------------------------------------------------

void test("forgetting PR 1 mid identity batch stores nothing for PR 1 and stores PR 2, and the ensure that joined the batch resolves", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const read = heldRead();
  let reads = 0;
  const poller = createPoller({
    account: gh.account,
    fetchStatus: async () => base,
    fetchIdentitiesDetailed: async (batch) => {
      reads++;
      await read.hold();
      return identitiesOf(batch);
    },
  });
  t.after(() => poller.stop());
  const batch = poller.identityTier.ensure([ref1, ref2], "route");
  await read.reached;
  const joined = poller.identityTier.ensure([ref2], "route");
  poller.forgetAccountState([ref1]);
  read.release();
  await batch;
  await joined;
  assert.equal(reads, 1, "the joined ensure read nothing of its own");
  assert.equal(poller.identityRecord(ref1), null, "the forgotten PR's read was dropped");
  assert.equal(titleOf(poller.identityRecord(ref2)), "PR 2", "the other PR's was stored");
  assert.equal(poller.identityTier.lastAttempt(ref1), null, "and no attempt for the forgotten PR");
});

void test("a PR forgotten while its scheduled batch waits is left out of it", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const refs: PrRef[] = Array.from({ length: 51 }, (_, i) => ({
    owner: "o",
    repo: "r",
    number: i + 1,
  }));
  const reads: number[][] = [];
  const poller = createPoller({
    account: gh.account,
    fetchStatus: async () => base,
    fetchIdentitiesDetailed: async (batch) => {
      reads.push(batch.map((ref) => ref.number));
      return identitiesOf(batch);
    },
    identityIntervalMs: 200,
  });
  t.after(() => poller.stop());
  // Two batches: the second (PR 51 alone) waits half the interval, and PR 51 is forgotten.
  const ensured = poller.identityTier.ensure(refs, "scheduled");
  poller.forgetAccountState([refs[50]!]);
  await ensured;
  assert.deepEqual(
    reads.map((prs) => prs.length),
    [50],
    "the forgotten PR's batch read nothing",
  );
  assert.equal(poller.identityTier.lastAttempt(refs[50]!), null, "and recorded no attempt");
});

void test("a forgotten one-PR batch waiting for its turn still settles when the poller stops", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const refs: PrRef[] = Array.from({ length: 51 }, (_, i) => ({
    owner: "o",
    repo: "r",
    number: i + 1,
  }));
  const poller = createPoller({
    account: gh.account,
    fetchStatus: async () => base,
    fetchIdentitiesDetailed: async (batch) => identitiesOf(batch),
    identityIntervalMs: 60_000,
  });
  // PR 51's batch waits half the interval; a later ensure joins it, then PR 51 is forgotten.
  void poller.identityTier.ensure(refs, "scheduled").catch(() => {});
  const joined = poller.identityTier.ensure([refs[50]!], "route");
  poller.forgetAccountState([refs[50]!]);
  poller.stop();
  const outcome = await Promise.race([
    joined.then(
      () => "resolved",
      (error: unknown) => error,
    ),
    new Promise((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  assert.notEqual(outcome, "pending", "the joined ensure never settled");
});

void test("GET /api/prs/identity in flight while the active tab's first bind forgets one of its PRs answers 200", async (t) => {
  const s = await start(t, "purr-ppic-strip-forget-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  assert.equal(poller.identityRecord(ref1), null, "PR 1 is not yet observed");
  s.gh.respondAlways("PrIdentityFields", identitiesAnswer([2], s.head.oid), { as: hubot.login });
  const gate = s.gh.respondWhenGated("PrIdentityFields", identitiesAnswer([1], s.head.oid), {
    as: "octocat",
  });
  t.after(() => gate.release());
  const strip = identityBatch(s, [1, 2]);
  await gate.reached();
  // The bind moves PR 1 to hubot and forgets its poller state (as a first bind does from B3).
  await s.hook.rebind(ref1, asHubot);
  gate.release();
  const res = await strip;
  assert.equal(res.status, 200, await res.clone().text());
  const body = await jsonOf<PrIdentitiesPayload>(res);
  assert.equal(body.identities[smokeLocator(2)]?.title, "PR 2");
  assert.equal(poller.identityRecord(ref1), null, "what octocat read for PR 1 was dropped");
});

void test("forgetting PR 1 leaves PR 2's merge-queue observation in the same batch applied", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const queueRead = heldRead();
  let asked: string[] = [];
  const poller = createPoller({
    account: gh.account,
    fetchStatus: async () => base,
    fetchQueueStatus: async (refs) => {
      asked = refs.map(legacyKey);
      await queueRead.hold();
      return queueAnswersOf(refs);
    },
  });
  t.after(() => poller.stop());
  poller.track(ref1, base);
  poller.touch(ref2, base);
  await queueRead.reached;
  assert.deepEqual(asked.toSorted(), [legacyKey(ref1), legacyKey(ref2)], "one batch for both PRs");
  poller.forgetAccountState([ref1]);
  queueRead.release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(queueHeld(poller, ref2), true, "PR 2's observation was applied");
  assert.equal(queueHeld(poller, ref1), false, "PR 1's was dropped");
});

// A pinned generation move --------------------------------------------------------------------

void test("a pinned generation move during onPoll drops that PR's commit through the poller's own currency", async (t) => {
  const { defaultGh, other, served } = await twoAccounts(t);
  const poller = createPoller({
    account: defaultGh.account,
    accountOf: (ref) => served.get(legacyKey(ref)) ?? null,
    fetchStatus: async () => ({ ...base, updatedAt: "t1" }),
    onPoll: async () => {
      // hubot's generation moves after the read returned and before it is stored.
      await other.account.switchUser("token_hubot2", { id: "U_hubot", login: "hubot" });
    },
  });
  t.after(() => poller.stop());
  poller.track(ref2, base);
  await poller.pollNow(ref2).catch(() => {});
  assert.equal(poller.statusRecord(ref2)?.value.updatedAt, "t0", "the read was not stored");
});

// The tab strip -------------------------------------------------------------------------------

void test("with the default signed out, GET /api/prs/identity reads PRs bound to a signed-in hubot", async (t) => {
  const s = await start(t, "purr-ppic-strip-signed-out-");
  s.gh.respondAlways("PrIdentityFields", identitiesAnswer([2], s.head.oid), { as: hubot.login });
  await signOutDefault(s.gh);
  const before = s.gh.requests().length;
  const res = await identityBatch(s, [1, 2]);
  assert.equal(res.status, 200, await res.clone().text());
  const body = await jsonOf<PrIdentitiesPayload>(res);
  assert.equal(body.identities[smokeLocator(2)]?.title, "PR 2", "hubot's PR was read");
  assert.equal(body.remote.status, "ok");
  assert.deepEqual(
    s.gh
      .requests()
      .slice(before)
      .filter(isIdentityRead)
      .map((r) => ({ login: r.login, prs: prsOf(r) })),
    [{ login: hubot.login, prs: [2] }],
    "only hubot's PR is read, as hubot",
  );
});

// Characterizations (pass on the base; mutation-checked) ---------------------------------------

void test("characterization: a rate-limited default identity batch does not delay hubot's batch", async (t) => {
  const { defaultGh, other, served } = await twoAccounts(t);
  const spent = createGitHubBudget();
  spent.markExhausted("graphql", "2099-01-01T00:00:00Z");
  const fresh = createGitHubBudget();
  const readAs: (Account | null | undefined)[] = [];
  const poller = createPoller({
    account: defaultGh.account,
    accountOf: (ref) => served.get(legacyKey(ref)) ?? null,
    budgetOf: (ref) => (served.get(legacyKey(ref)) === other.account ? fresh : spent),
    fetchStatus: async () => base,
    fetchIdentitiesDetailed: async (batch, account) => {
      readAs.push(account);
      return identitiesOf(batch);
    },
  });
  t.after(() => poller.stop());
  await poller.identityTier.ensure([ref1, ref2], "scheduled");
  assert.deepEqual(readAs, [other.account], "hubot's batch was read in the same pass");
  assert.equal(poller.identityTier.lastAttempt(ref1)?.kind, "rate-limited");
  assert.equal(poller.identityTier.lastAttempt(ref2)?.kind, "ok");
});

void test("characterization: a default change still drops the default's own in-flight read and clears only its PRs' records", async (t) => {
  const s = await start(t, "purr-ppic-default-own-");
  const poller = pollerOf(s.server);
  assert.ok(poller);
  const hubotRecord = poller.statusRecord(ref2);
  assert.ok(hubotRecord, "PR 2 has a status record");
  const gate = s.gh.respondWhenGated("PurrPullRequestStatus", statusAnswer(1, s.head.oid, LATER), {
    as: "octocat",
  });
  t.after(() => gate.release());
  const polled = poller.pollNow(ref1).catch(() => {});
  await gate.reached();
  await moveDefault(s.gh, "monalisa");
  gate.release();
  await polled;
  assert.notEqual(poller.statusRecord(ref1)?.value.updatedAt, LATER, "octocat's read was dropped");
  assert.equal(poller.statusRecord(ref2), hubotRecord, "PR 2's record stayed");
});

void test("characterization: with one identity, the default's change abandons its queue read in flight and reads again at once", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const first = heldRead();
  t.after(() => first.release());
  const signals: (AbortSignal | undefined)[] = [];
  const poller = createPoller({
    account: gh.account,
    ownedAtReset: () => () => true,
    fetchStatus: async () => base,
    fetchQueueStatus: async (refs, signal) => {
      signals.push(signal);
      if (signals.length === 1) await first.hold();
      return queueAnswersOf(refs);
    },
  });
  t.after(() => poller.stop());
  poller.touch(ref1, base);
  await first.reached;
  await gh.account.switchUser("token_monalisa", { id: "U_monalisa", login: "monalisa" });
  assert.equal(signals[0]?.aborted, true, "the old read was aborted");
  // A newly watched PR asks for the merge queue at once: the abandoned read holds nothing up.
  poller.touch(ref2, base);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(signals.length, 2, "a second read started before the first was released");
});

void test("characterization: with one identity, the default's change rejects its identity batch in flight at once", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const read = heldRead();
  t.after(() => read.release());
  const poller = createPoller({
    account: gh.account,
    ownedAtReset: () => () => true,
    fetchStatus: async () => base,
    fetchIdentitiesDetailed: async (batch) => {
      await read.hold();
      return identitiesOf(batch);
    },
  });
  t.after(() => poller.stop());
  const ensured = poller.identityTier.ensure([ref1, ref2], "route");
  await read.reached;
  await gh.account.switchUser("token_monalisa", { id: "U_monalisa", login: "monalisa" });
  const outcome = await Promise.race([
    ensured.then(
      () => "resolved",
      (error: unknown) => error,
    ),
    new Promise((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  assert.ok(outcome instanceof AccountChangedError, `rejected before the read: ${String(outcome)}`);
});
