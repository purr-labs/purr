// Poller identity tier, atomic per-PR records, sequence numbers, and read projections.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createPoller, type PrStatus } from "../src/poller.ts";
import { RateLimitedError, type DetailedIdentitiesResult } from "../src/github.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { createGitHubBudget } from "../src/githubBudget.ts";
import type { PrRef } from "../src/sessions.ts";
import type { PrIdentity } from "@purr/api-types";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { signedInAccount } from "./helpers/signedInAccount.ts";

const refA: PrRef = { owner: "octo", repo: "purr", number: 1 };
const refB: PrRef = { owner: "octo", repo: "purr", number: 2 };
const refC: PrRef = { owner: "octo", repo: "purr", number: 3 };

const baselineStatusA: PrStatus = {
  headOid: "1111111111111111111111111111111111111111",
  updatedAt: "2026-01-01T00:00:00Z",
  prState: "OPEN",
  isDraft: false,
  title: "PR A",
  checks: {
    overall: "success",
    checks: [],
  },
};

const baseIdentityNode = {
  headRefOid: "1111111111111111111111111111111111111111",
  author: { login: "alice", __typename: "User" },
  updatedAt: "2026-01-01T00:00:00Z",
  headRefName: "feat/a",
  baseRefName: "main",
  stackEntry: null,
  stack: null,
};

/* ------------------------------------------------------------- 1. Transport */

void test("transport: all-NOT_FOUND batch is a valid answer", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "PrIdentityFields",
    JSON.stringify({
      data: {
        p0: null,
        p1: null,
        rateLimit: { cost: 1, remaining: 4999, resetAt: "2026-01-01T01:00:00Z" },
      },
      errors: [
        { path: ["p0"], type: "NOT_FOUND", message: "Could not resolve to a PullRequest" },
        { path: ["p1"], type: "NOT_FOUND", message: "Could not resolve to a PullRequest" },
      ],
    }),
  );

  const result = await gh.github.pullRequestIdentitiesDetailed(
    [refA, refB],
    PROVIDER_COLUMNS.github,
  );
  assert.deepEqual(result.byKey, {
    "octo/purr#1": { kind: "not-found" },
    "octo/purr#2": { kind: "not-found" },
  });
});

void test("transport: the batch answers each ref under its key as spelled", async (t) => {
  // The identity batch never folded case: a mixed-case ref is answered under its own spelling.
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "PrIdentityFields",
    JSON.stringify({
      data: { p0: null, rateLimit: { cost: 1, remaining: 4999, resetAt: "2026-01-01T01:00:00Z" } },
      errors: [{ path: ["p0"], type: "NOT_FOUND", message: "Could not resolve to a PullRequest" }],
    }),
  );
  const result = await gh.github.pullRequestIdentitiesDetailed(
    [{ owner: "Octo", repo: "Purr", number: 1 }],
    PROVIDER_COLUMNS.github,
  );
  assert.deepEqual(result.byKey, { "Octo/Purr#1": { kind: "not-found" } });
});

void test("transport: mixed ok / NOT_FOUND / other error / null-without-error map per alias", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  const refD: PrRef = { owner: "octo", repo: "purr", number: 4 };

  gh.respondWhen(
    "PrIdentityFields",
    JSON.stringify({
      data: {
        p0: {
          pullRequest: {
            ...baseIdentityNode,
            title: "PR 1",
            headRefOid: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
            state: "OPEN",
            isDraft: false,
          },
        },
        p1: null,
        p2: null,
        p3: null,
        rateLimit: { cost: 1, remaining: 4998, resetAt: "2026-01-01T01:00:00Z" },
      },
      errors: [
        { path: ["p1"], type: "NOT_FOUND", message: "Not found" },
        { path: ["p2"], type: "FORBIDDEN", message: "Resource not accessible by integration" },
      ],
    }),
  );

  const result = await gh.github.pullRequestIdentitiesDetailed(
    [refA, refB, refC, refD],
    PROVIDER_COLUMNS.github,
  );
  assert.equal(result.byKey["octo/purr#1"]?.kind, "ok");
  if (result.byKey["octo/purr#1"]?.kind === "ok") {
    assert.equal(result.byKey["octo/purr#1"].identity.title, "PR 1");
    assert.equal(
      result.byKey["octo/purr#1"].identity.headRefOid,
      "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    );
  }
  assert.deepEqual(result.byKey["octo/purr#2"], { kind: "not-found" });
  assert.deepEqual(result.byKey["octo/purr#3"], { kind: "error" });
  assert.deepEqual(result.byKey["octo/purr#4"], { kind: "error" });
});

void test("transport: RATE_LIMITED throws RateLimitedError", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "PrIdentityFields",
    JSON.stringify({
      data: {
        rateLimit: { cost: 1, remaining: 0, resetAt: "2026-01-01T02:00:00Z" },
      },
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
    }),
  );

  await assert.rejects(
    () => gh.github.pullRequestIdentitiesDetailed([refA], PROVIDER_COLUMNS.github),
    (err: unknown) => err instanceof RateLimitedError,
  );
});

/* ------------------------------------------------------------- 2. Ingestion */

void test("ingestion: currentHeadOid goes through observe; acknowledgeOwnUpdate keeps its patch-and-purge behaviour (Task 5 changes it)", async (t) => {
  let currentTime = 1_000_000;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => ({
      headOid: "2222222222222222222222222222222222222222",
      updatedAt: "2026-01-01T00:00:00Z",
    }),
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.track(refA, baselineStatusA);
  currentTime += 60_001;
  const head = await poller.currentHeadOid(refA);
  assert.equal(head, "2222222222222222222222222222222222222222");

  const rec = poller.statusRecord(refA);
  assert.ok(rec);
  assert.equal(rec.value.headOid, "2222222222222222222222222222222222222222");

  // acknowledgeOwnUpdate patches latest and baseline and purges events in mutation window
  poller.beginOwnMutation(refA);
  await poller.acknowledgeOwnUpdate(poller.beginObservation(refA), {
    ...baselineStatusA,
    updatedAt: "2026-01-02T00:00:00Z",
    title: "Updated Title",
  });
  poller.endOwnMutation(refA);

  assert.equal(poller.status(refA).updatedAt, "2026-01-02T00:00:00Z");
  assert.equal(poller.statusRecord(refA)?.value.title, "Updated Title");
});

void test("ingestion: a slow older response does not replace a newer record", (t) => {
  let currentTime = 1_000_000;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.track(refA, baselineStatusA);

  // Take sequence numbers
  const seq1 = poller.beginObservation(refA);
  const seq2 = poller.beginObservation(refA);
  assert.ok(seq2.seq > seq1.seq);

  // Newer response lands first
  const newerStatus: PrStatus = {
    headOid: "2222222222222222222222222222222222222222",
    updatedAt: "2026-01-02T00:00:00Z",
  };
  poller.observe(seq2, "status", { kind: "ok", value: newerStatus });
  assert.equal(poller.statusRecord(refA)?.seq, seq2.seq);
  assert.equal(
    poller.statusRecord(refA)?.value.headOid,
    "2222222222222222222222222222222222222222",
  );

  // Older response lands late
  const olderStatus: PrStatus = {
    headOid: "1111111111111111111111111111111111111111",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  poller.observe(seq1, "status", { kind: "ok", value: olderStatus });

  // Newer record is NOT replaced by older response
  assert.equal(poller.statusRecord(refA)?.seq, seq2.seq);
  assert.equal(
    poller.statusRecord(refA)?.value.headOid,
    "2222222222222222222222222222222222222222",
  );
});

/* ------------------------------------------------------------- 3. Projection */

void test("projection: identity newer (head B, CLOSED) than status (head A, OPEN): activity() reports B/CLOSED with checksOverall none and no status-only field from A; checks() still reports the whole status record for A", (t) => {
  let currentTime = 1_000_000;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.track(refA, baselineStatusA);

  // Identity observed at newer seq
  const identityHandle = poller.beginObservation(refA);
  const identityB: PrIdentity & { headRefOid: string } = {
    title: "Feature B",
    headRefOid: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    state: "CLOSED",
    isDraft: false,
    updatedAt: "2026-01-05T00:00:00Z",
    asOf: new Date(currentTime).toISOString(),
  };
  poller.observe(identityHandle, "identity", { kind: "ok", value: identityB });

  // activity() answers whole from newer identity record
  const act = poller.activity(refA);
  assert.equal(act.headOid, "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222");
  assert.equal(act.prState, "CLOSED");
  assert.equal(act.isDraft, false);
  assert.equal(act.title, "Feature B");
  assert.equal(act.updatedAt, "2026-01-05T00:00:00Z");
  assert.equal(act.checksOverall, "none", "identity projection does not borrow checks from status");

  // checks() still answers whole from status record alone (head A, OPEN, checks pass)
  const chk = poller.checks(refA);
  assert.equal(chk.headOid, "1111111111111111111111111111111111111111");
  assert.equal(chk.prState, "OPEN");
  assert.equal(chk.checks.overall, "success");
});

void test("projection: a newer inaccessible identity record: activity() is the empty shape with inaccessible: true", (t) => {
  let currentTime = 1_000_000;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.track(refA, baselineStatusA);

  // Inaccessible identity at newer seq
  const inaccHandle = poller.beginObservation(refA);
  poller.observe(inaccHandle, "identity", { kind: "inaccessible" });

  const act = poller.activity(refA);
  assert.equal(act.inaccessible, true);
  assert.equal(act.headOid, "");
  assert.equal(act.updatedAt, "");
  assert.equal(act.checksOverall, "none");
});

/* ------------------------------------------------------------- 4. Tier */

void test("tier: a never-opened open ref gets an identity record from one ensure call", async (t) => {
  let currentTime = 1_000_000;
  let identityFetchCalls = 0;

  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: async (_refs) => {
      identityFetchCalls++;
      return {
        byKey: {
          "octo/purr#1": {
            kind: "ok",
            identity: {
              title: "Open Ref Identity",
              headRefOid: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
              state: "OPEN",
              isDraft: false,
              asOf: new Date(currentTime).toISOString(),
            },
          },
        },
      };
    },
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  // Ref A is open, never opened in a tab / session
  poller.noteOpen([refA]);
  assert.equal(poller.statusRecord(refA), null);
  assert.equal(poller.identityRecord(refA), null);

  await poller.identityTier.ensure([refA], "route");

  assert.equal(identityFetchCalls, 1);
  const idRec = poller.identityRecord(refA);
  assert.ok(idRec && !("inaccessible" in idRec.value));
  assert.equal(idRec.value.title, "Open Ref Identity");
  assert.equal(poller.activity(refA).headOid, "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111");
});

void test("tier: batches of at most 50, one budget point each, spread across the interval", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let currentTime = 1_000_000;
  const budget = createGitHubBudget({ now: () => currentTime });
  const batchDispatches: { size: number; at: number; remainingPoints: number | null }[] = [];

  const refs: PrRef[] = Array.from({ length: 65 }, (_, i) => ({
    owner: "octo",
    repo: "purr",
    number: i + 1,
  }));

  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: async (batch) => {
      batchDispatches.push({
        size: batch.length,
        at: currentTime,
        remainingPoints: budget.snapshot("graphql").remaining,
      });
      const byKey: Record<string, { kind: "ok"; identity: PrIdentity & { headRefOid: string } }> =
        {};
      for (const r of batch) {
        byKey[`${r.owner}/${r.repo}#${r.number}`] = {
          kind: "ok",
          identity: {
            title: `PR ${r.number}`,
            headRefOid: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
            asOf: new Date(currentTime).toISOString(),
          },
        };
      }
      return { byKey };
    },
    intervalMs: 60_000,
    identityIntervalMs: 60_000,
    budget,
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.noteOpen(refs);
  const ensurePromise = poller.identityTier.ensure(refs, "scheduled");

  // Batch 0 dispatches immediately (delay = 0). Batch 1 is scheduled for start + 1 * (60_000 / 2) = 30_000ms.
  assert.equal(batchDispatches.length, 1, "only batch 0 dispatches immediately");
  const firstBatch = batchDispatches[0];
  assert.ok(firstBatch);
  assert.equal(firstBatch.size, 50);
  assert.equal(firstBatch.at, 1_000_000);

  // Advance time by 30_000ms
  currentTime += 30_000;
  t.mock.timers.tick(30_000);
  await ensurePromise;

  assert.equal(batchDispatches.length, 2, "batch 1 dispatches after spreading delay");
  const secondBatch = batchDispatches[1];
  assert.ok(secondBatch);
  assert.equal(secondBatch.size, 15);
  assert.equal(secondBatch.at, 1_030_000);
});

void test("tier: budget refusal: no call, nextAttemptAt recorded", async (t) => {
  let currentTime = 1_000_000;
  let identityCalls = 0;
  const budget = createGitHubBudget({ now: () => currentTime });

  // Exhaust budget with resetAt
  budget.markExhausted("graphql", new Date(currentTime + 45_000).toISOString());

  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: async () => {
      identityCalls++;
      return { byKey: {} };
    },
    budget,
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.noteOpen([refA]);
  await poller.identityTier.ensure([refA], "scheduled");

  assert.equal(identityCalls, 0, "no call on budget refusal");
  assert.equal(poller.identityTier.nextAttemptAt(refA), currentTime + 45_000);
});

void test("tier: signed-out: no call, nextAttemptAt remains null", async (t) => {
  let currentTime = 1_000_000;
  let identityCalls = 0;
  const gh = fakeGitHub(t);
  await gh.account.signOut();

  const poller = createPoller({
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: async () => {
      identityCalls++;
      return { byKey: {} };
    },
    account: gh.account,
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.noteOpen([refA]);
  await poller.identityTier.ensure([refA], "route");

  assert.equal(identityCalls, 0, "no call when signed out");
  assert.equal(poller.identityTier.nextAttemptAt(refA), null, "signed-out leaves deadline null");
});

void test("tier: offline route calls respect the existing attempt deadline", async (t) => {
  let currentTime = 1_000;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: async () => ({ byKey: {} }),
    connectivity: { isOnline: () => false },
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  await poller.identityTier.ensure([refA], "route");
  const deadline = poller.identityTier.nextAttemptAt(refA);
  assert.equal(deadline, 31_000, "initial offline error records 30s backoff");

  // Second ensure at same time must not extend the backoff
  await poller.identityTier.ensure([refA], "route");
  assert.equal(
    poller.identityTier.nextAttemptAt(refA),
    deadline,
    "no new due attempt, so no new failure",
  );
});

void test("tier: NOT_FOUND alias → inaccessible; other alias error keeps the previous record", async (t) => {
  let currentTime = 1_000_000;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: async () => ({
      byKey: {
        "octo/purr#1": { kind: "not-found" },
        "octo/purr#2": { kind: "error" },
      },
    }),
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  // Seed refB with an initial identity record
  poller.noteOpen([refA, refB]);
  const handleB = poller.beginObservation(refB);
  poller.observe(handleB, "identity", {
    kind: "ok",
    value: {
      title: "Previous Title",
      headRefOid: "bbbb",
      asOf: new Date(currentTime).toISOString(),
    },
  });

  await poller.identityTier.ensure([refA, refB], "scheduled");

  // NOT_FOUND alias recorded inaccessible
  assert.deepEqual(poller.identityRecord(refA)?.value, { inaccessible: true });

  // Other error keeps the previous record
  const idRecB = poller.identityRecord(refB);
  assert.ok(idRecB && !("inaccessible" in idRecB.value));
  assert.equal(idRecB.value.title, "Previous Title");
  // Error backoff applied: 30s for first error
  assert.equal(poller.identityTier.nextAttemptAt(refB), currentTime + 30_000);
});

void test("tier: a slow older response does not replace a newer record (seq)", async (t) => {
  let currentTime = 1_000_000;
  const pendingHolder: {
    current: { resolve: (res: DetailedIdentitiesResult) => void } | null;
  } = { current: null };

  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: async () =>
      new Promise((resolve) => {
        pendingHolder.current = { resolve };
      }),
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.noteOpen([refA]);

  // Start tier ensure (takes seq 1)
  const ensurePromise = poller.identityTier.ensure([refA], "route");

  // While in flight, a newer observation lands at seq 2
  const newerSeq = poller.beginObservation(refA);
  assert.ok(newerSeq.seq > 1);
  poller.observe(newerSeq, "identity", {
    kind: "ok",
    value: {
      title: "Newer Title",
      headRefOid: "2222",
      asOf: new Date(currentTime).toISOString(),
    },
  });

  // Old batch resolves late
  pendingHolder.current?.resolve({
    byKey: {
      "octo/purr#1": {
        kind: "ok",
        identity: {
          title: "Older Title",
          headRefOid: "1111",
          asOf: new Date(currentTime).toISOString(),
        },
      },
    },
  });
  await ensurePromise;

  // Newer record is preserved
  const idRecAfter = poller.identityRecord(refA);
  assert.ok(idRecAfter && !("inaccessible" in idRecAfter.value));
  assert.equal(idRecAfter.value.title, "Newer Title");
  assert.equal(idRecAfter.value.headRefOid, "2222");
});

void test("tier: a cold head B never pairs with a hot record's checks for head A", (t) => {
  let currentTime = 1_000_000;
  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.track(refA, baselineStatusA);

  // Identity observed with head B
  const handleHeadB = poller.beginObservation(refA);
  poller.observe(handleHeadB, "identity", {
    kind: "ok",
    value: {
      title: "Title B",
      headRefOid: "bbbb",
      state: "OPEN",
      asOf: new Date(currentTime).toISOString(),
    },
  });

  // checks() returns head A with checks
  const chk = poller.checks(refA);
  assert.equal(chk.headOid, baselineStatusA.headOid);
  assert.equal(chk.checks.overall, "success");

  // activity() returns head B with checksOverall "none"
  const act = poller.activity(refA);
  assert.equal(act.headOid, "bbbb");
  assert.equal(act.checksOverall, "none");
});

void test("tier: account reset clears records and an old batch cannot publish", async (t) => {
  let currentTime = 1_000_000;
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const pendingHolder: {
    current: { resolve: (res: DetailedIdentitiesResult) => void } | null;
  } = { current: null };

  const poller = createPoller({
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: async () =>
      new Promise((resolve) => {
        pendingHolder.current = { resolve };
      }),
    account: gh.account,
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.noteOpen([refA]);
  poller.track(refA, baselineStatusA);
  assert.ok(poller.statusRecord(refA));

  // Start identity batch
  const ensurePromise = poller.identityTier.ensure([refA], "route").catch(() => {});

  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.ok(pendingHolder.current, "gate was reached");

  // Trigger account reset
  await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60_000);
  await gh.account.lease();

  // Records are cleared
  assert.equal(poller.statusRecord(refA), null);
  assert.equal(poller.identityRecord(refA), null);

  // In-flight batch resolves late
  pendingHolder.current?.resolve({
    byKey: {
      "octo/purr#1": {
        kind: "ok",
        identity: {
          title: "Stale Batch Title",
          headRefOid: "1111",
          asOf: new Date(currentTime).toISOString(),
        },
      },
    },
  });
  await ensurePromise;

  // Old batch could not publish after reset
  assert.equal(poller.identityRecord(refA), null);
});

void test("tier: old identity rejection cannot repopulate backoff after account reset", async (t) => {
  const gh = fakeGitHub(t);
  const gate = Promise.withResolvers<DetailedIdentitiesResult>();
  await gh.account.lease();
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: () => gate.promise,
    now: () => 1000,
  });
  t.after(() => p.stop());
  const old = p.identityTier.ensure([refA], "route").catch(() => {});
  await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60_000);
  await gh.account.lease();
  assert.equal(p.identityTier.nextAttemptAt(refA), null);
  gate.reject(new Error("old failure"));
  await old;
  assert.equal(
    p.identityTier.nextAttemptAt(refA),
    null,
    "old account cannot set new account backoff",
  );
});

void test("tier: status paused in onPoll cannot repopulate records after account reset", async (t) => {
  const gh = fakeGitHub(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await gh.account.lease();
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => ({ headOid: "old-account", updatedAt: "t1" }),
    onPoll: async () => {
      entered.resolve();
      await release.promise;
    },
    intervalMs: 1_000_000,
  });
  t.after(() => {
    p.stop();
    release.resolve();
  });
  p.track(refA, baselineStatusA);
  const old = p.pollNow(refA).catch(() => {});
  await entered.promise;
  await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60_000);
  await gh.account.lease();
  assert.equal(p.statusRecord(refA), null);
  release.resolve();
  await old;
  assert.equal(p.statusRecord(refA), null, "old observation cannot repopulate reset record");
});

void test("tier: stop prevents pending identity success from resurrecting records", async (t) => {
  const gate = Promise.withResolvers<DetailedIdentitiesResult>();
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: () => gate.promise,
  });
  t.after(() => p.stop());
  const old = p.identityTier.ensure([refA], "route").catch(() => {});
  p.stop();
  gate.resolve({
    byKey: {
      "octo/purr#1": {
        kind: "ok",
        identity: {
          title: "old",
          headRefOid: "A",
          asOf: "2026-01-01T00:00:00Z",
        },
      },
    },
  });
  await old;
  assert.equal(p.identityRecord(refA), null);
});

void test("ingestion: late currentHeadOid result cannot poison a later acknowledgement", async (t) => {
  let clock = 0;
  let calls = 0;
  const gate = Promise.withResolvers<PrStatus>();
  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    intervalMs: 100_000,
    fetchStatus: async () => (++calls === 1 ? gate.promise : { headOid: "new", updatedAt: "t2" }),
  });
  t.after(() => p.stop());
  p.track(refA, baselineStatusA);
  clock = 100_001;
  const old = p.currentHeadOid(refA);
  await p.pollNow(refA);
  assert.equal(p.checks(refA).headOid, "new");
  gate.resolve({ headOid: "old", updatedAt: "t1" });
  await old;
  assert.equal(p.checks(refA).headOid, "new");
  await p.acknowledgeOwnUpdate(p.beginObservation(refA), {
    headOid: "new",
    updatedAt: "t3",
    title: "own title change",
  });
  assert.equal(
    p.checks(refA).headOid,
    "new",
    "old rejected observation must not survive in hidden latest state",
  );
});

void test("transport: mixed NOT_FOUND and FORBIDDEN with no successful alias remains a per-alias result", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "PrIdentityFields",
    JSON.stringify({
      data: { p0: null, p1: null },
      errors: [
        { path: ["p0"], type: "NOT_FOUND", message: "gone" },
        { path: ["p1"], type: "FORBIDDEN", message: "denied" },
      ],
    }),
  );
  const out = await gh.github.pullRequestIdentitiesDetailed([refA, refB], PROVIDER_COLUMNS.github);
  assert.deepEqual(out.byKey, {
    "octo/purr#1": { kind: "not-found" },
    "octo/purr#2": { kind: "error" },
  });
});

void test("transport: per-alias error must override partially populated identity data", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  gh.respondWhen(
    "PrIdentityFields",
    JSON.stringify({
      data: {
        p0: {
          pullRequest: {
            title: "Partial",
            headRefOid: "A",
            state: "OPEN",
            stack: null,
          },
        },
      },
      errors: [{ path: ["p0", "pullRequest", "stack"], type: "FORBIDDEN", message: "denied" }],
    }),
  );
  const out = await gh.github.pullRequestIdentitiesDetailed([refA], PROVIDER_COLUMNS.github);
  assert.deepEqual(out.byKey["octo/purr#1"], { kind: "error" });
});

async function switchAccount(gh: ReturnType<typeof fakeGitHub>) {
  await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60_000);
  await gh.account.lease();
}

void test("tier: reset settles the original status poll caller, not only its joiners", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const gate = Promise.withResolvers<PrStatus>();
  const p = createPoller({
    account: gh.account,
    fetchStatus: () => gate.promise,
    intervalMs: 1_000_000,
  });
  t.after(() => p.stop());
  p.track(refA, baselineStatusA);
  let settled = false;
  const old = p.pollNow(refA).then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await switchAccount(gh);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  const atReset = settled;
  gate.resolve(baselineStatusA);
  await old;
  assert.equal(atReset, true);
});

void test("tier: reset settles a parked currentHeadOid caller", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const gate = Promise.withResolvers<PrStatus>();
  const p = createPoller({ account: gh.account, fetchStatus: () => gate.promise });
  t.after(() => p.stop());
  let settled = false;
  const old = p.currentHeadOid(refA).then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await switchAccount(gh);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  const atReset = settled;
  gate.resolve(baselineStatusA);
  await old;
  assert.equal(atReset, true);
});

void test("tier: old head-fetch cleanup must not delete the new account flight", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const oldGate = Promise.withResolvers<PrStatus>();
  const newGate = Promise.withResolvers<PrStatus>();
  let calls = 0;
  const p = createPoller({
    account: gh.account,
    fetchStatus: () => (++calls === 1 ? oldGate.promise : newGate.promise),
  });
  t.after(() => p.stop());
  const old = p.currentHeadOid(refA).catch((e: unknown) => e);
  await switchAccount(gh);
  const newer = p.currentHeadOid(refA);
  oldGate.resolve({ headOid: "old", updatedAt: "old" });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  const oldValue = await old;
  const joined = p.currentHeadOid(refA);
  const total = calls;
  newGate.resolve({ headOid: "new", updatedAt: "new" });
  await Promise.all([newer, joined]);
  assert.equal(total, 2, "old finally cannot delete a replacement flight");
  assert.notEqual(oldValue, "old");
});

void test("tier: observe must not mint a new-account token for an old observation sequence", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const p = createPoller({ account: gh.account, fetchStatus: async () => baselineStatusA });
  t.after(() => p.stop());
  const seq = p.beginObservation(refA);
  await switchAccount(gh);
  p.observe(seq, "status", { kind: "ok", value: { headOid: "old", updatedAt: "old" } });
  assert.equal(p.statusRecord(refA), null);
});

void test("tier: numeric observe overload cannot mint fresh currency for an old sequence", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const p = createPoller({ account: gh.account, fetchStatus: async () => baselineStatusA });
  t.after(() => p.stop());
  const old = p.beginObservation(refA).seq;
  await switchAccount(gh);
  // @ts-expect-error -- numeric observe overload was removed; only handles are accepted
  p.observe(old, "status", { kind: "ok", value: { headOid: "old", updatedAt: "old" } });
  assert.equal(p.statusRecord(refA), null);
});

void test("tier: scheduled batch rechecks connectivity at dispatch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let online = true;
  let calls = 0;
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: async () => {
      calls++;
      return { byKey: {} };
    },
    connectivity: { isOnline: () => online },
    intervalMs: 100,
    identityIntervalMs: 100,
  });
  t.after(() => p.stop());
  const pending = p.identityTier.ensure(
    Array.from({ length: 65 }, (_, i) => ({ ...refA, number: i + 1 })),
    "scheduled",
  );
  assert.equal(calls, 1);
  online = false;
  t.mock.timers.tick(50);
  await pending;
  assert.equal(calls, 1, "no network dispatch after going offline");
});

void test("tier: reset preserves open and active leases", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => baselineStatusA,
    now: () => 1000,
  });
  t.after(() => p.stop());
  p.track(refA, baselineStatusA);
  p.noteOpen([refA]);
  p.noteActivity(refA);
  await p.pollNow(refA);
  assert.equal(p.isOpen(refA), true);
  assert.equal(p.isHot(refA), true);
  await switchAccount(gh);
  assert.equal(p.isOpen(refA), true);
  assert.equal(p.isHot(refA), true);
  assert.deepEqual(p.open(), [refA]);
  assert.equal(p.statusRecord(refA), null);
});

void test("tier: rejected old-account head result must not be returned to the caller", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const gate = Promise.withResolvers<PrStatus>();
  const p = createPoller({ account: gh.account, fetchStatus: () => gate.promise });
  t.after(() => p.stop());
  const old = p.currentHeadOid(refA).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await switchAccount(gh);
  gate.resolve({ headOid: "old-account-head", updatedAt: "old" });
  const result = await old;
  assert.ok(
    "error" in result,
    "a stale observation must not be served as a successful current-head result",
  );
});

void test("tier: stopped tier cannot write offline backoff", async () => {
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: async () => ({ byKey: {} }),
    connectivity: { isOnline: () => false },
    now: () => 1000,
  });
  p.stop();
  await p.identityTier.ensure([refA], "route");
  assert.equal(p.identityTier.nextAttemptAt(refA), null);
});

void test("tier: a rejected older status poll must not append its stale event", async (t) => {
  let clock = 0;
  let calls = 0;
  const oldGate = Promise.withResolvers<PrStatus>();
  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    intervalMs: 100_000,
    fetchStatus: async () =>
      ++calls === 1 ? oldGate.promise : { ...baselineStatusA, headOid: "new", updatedAt: "new" },
  });
  t.after(() => p.stop());
  p.track(refA, baselineStatusA);
  const old = p.pollNow(refA);
  clock = 100_001;
  await p.currentHeadOid(refA);
  oldGate.resolve({ ...baselineStatusA, headOid: "stale", updatedAt: "stale" });
  await old;
  assert.equal(p.checks(refA).headOid, "new");
  assert.equal(
    p.activity(refA).events.length,
    1,
    "head-fetch emits exactly one commits event, rejected status response produces no event",
  );
  assert.equal(p.activity(refA).events[0]?.type, "commits");
});

void test("tier: a same-account superseded poll cannot publish through onPoll", async (t) => {
  let clock = 0;
  let calls = 0;
  const gate = Promise.withResolvers<PrStatus>();
  const publications: string[] = [];
  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    intervalMs: 100_000,
    fetchStatus: async () => (++calls === 1 ? gate.promise : { headOid: "new", updatedAt: "new" }),
    onPoll: async (_r, _prev, next, live) => {
      if (live()) publications.push(next.headOid);
    },
  });
  t.after(() => p.stop());
  p.track(refA, baselineStatusA);
  const old = p.pollNow(refA);
  clock = 100_001;
  await p.currentHeadOid(refA);
  gate.resolve({ headOid: "stale", updatedAt: "stale" });
  await old;
  assert.equal(p.checks(refA).headOid, "new");
  assert.deepEqual(publications, [], "rejected response must not reach publishing hook");
});

void test("tier: paused hook loses publication currency when a newer head observation wins", async (t) => {
  let clock = 0;
  let calls = 0;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const publications: string[] = [];
  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    intervalMs: 100_000,
    fetchStatus: async () => ({ headOid: ++calls === 1 ? "old" : "new", updatedAt: String(calls) }),
    onPoll: async (_r, _prev, next, live) => {
      entered.resolve();
      await release.promise;
      if (live()) publications.push(next.headOid);
    },
  });
  t.after(() => {
    p.stop();
    release.resolve();
  });
  p.track(refA, baselineStatusA);
  const old = p.pollNow(refA);
  await entered.promise;
  clock = 100_001;
  await p.currentHeadOid(refA);
  release.resolve();
  await old;
  assert.equal(p.checks(refA).headOid, "new");
  assert.deepEqual(publications, []);
});

const makeProbeIdentity = (head: string): PrIdentity & { headRefOid: string } => ({
  headRefOid: head,
  title: head,
  asOf: "2026-01-01T00:00:00Z",
});

for (const outcome of ["ok", "not-found", "error", "rejection"] as const) {
  void test(`tier: superseded identity ${outcome} must not publish a retry deadline`, async (t) => {
    let clock = 1000;
    const gate = Promise.withResolvers<DetailedIdentitiesResult>();
    const p = createPoller({
      account: signedInAccount,
      now: () => clock,
      fetchStatus: async () => ({ headOid: "A", updatedAt: "a" }),
      fetchIdentitiesDetailed: () => gate.promise,
    });
    t.after(() => p.stop());
    const pending = p.identityTier.ensure([refA], "route");
    const newer = p.beginObservation(refA);
    p.observe(newer, "identity", { kind: "ok", value: makeProbeIdentity("new") });
    const before = p.identityTier.nextAttemptAt(refA);
    clock = 2000;
    if (outcome === "rejection") {
      gate.reject(new Error("stale failure"));
    } else {
      gate.resolve({
        byKey: {
          "octo/purr#1":
            outcome === "ok"
              ? { kind: "ok", identity: makeProbeIdentity("old") }
              : { kind: outcome },
        },
      });
    }
    await pending;
    assert.equal(p.activity(refA).headOid, "new");
    assert.equal(
      p.identityTier.nextAttemptAt(refA),
      before,
      "rejected older observation cannot publish an attempt result",
    );
  });
}

void test("tier: identity spacing follows the 5-minute interval", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let currentTime = 1_000_000;
  const batchDispatches: { size: number; at: number }[] = [];

  const refs: PrRef[] = Array.from({ length: 65 }, (_, i) => ({
    owner: "octo",
    repo: "purr",
    number: i + 1,
  }));

  const poller = createPoller({
    account: signedInAccount,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: async (batch) => {
      batchDispatches.push({ size: batch.length, at: currentTime });
      return { byKey: {} };
    },
    now: () => currentTime,
  });
  t.after(() => poller.stop());

  poller.noteOpen(refs);
  const ensurePromise = poller.identityTier.ensure(refs, "scheduled");

  // Batch 0 dispatches immediately (0ms). Batch 1 is scheduled for 5m / 2 = 150_000ms.
  assert.equal(batchDispatches.length, 1, "only batch 0 dispatches immediately");
  const firstBatch = batchDispatches[0];
  assert.ok(firstBatch);
  assert.equal(firstBatch.size, 50);
  assert.equal(firstBatch.at, 1_000_000);

  // Advance time by 150_000ms
  currentTime += 150_000;
  t.mock.timers.tick(150_000);
  await ensurePromise;

  assert.equal(batchDispatches.length, 2, "batch 1 dispatches after 2.5m (half of 5m)");
  const secondBatch = batchDispatches[1];
  assert.ok(secondBatch);
  assert.equal(secondBatch.size, 15);
  assert.equal(secondBatch.at, 1_150_000);
});

void test("tier: account reset releases waiters on an old hung identity batch", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const gate = Promise.withResolvers<DetailedIdentitiesResult>();
  const p = createPoller({
    account: gh.account,
    fetchStatus: async () => baselineStatusA,
    fetchIdentitiesDetailed: () => gate.promise,
  });
  t.after(() => {
    p.stop();
    gate.resolve({ byKey: {} });
  });
  let settled = false;
  const old = p.identityTier.ensure([refA], "route").then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60_000);
  await gh.account.lease();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  const settledAtReset = settled;
  gate.resolve({ byKey: {} });
  await old.catch(() => {});
  assert.equal(
    settledAtReset,
    true,
    "reset must release old waiters instead of leaving them parked",
  );
});

void test("identity observation must retain operation-aware own merge suppression", async (t) => {
  const merged: PrStatus = {
    ...baselineStatusA,
    prState: "MERGED",
    updatedAt: "2026-01-01T00:01:00Z",
    lifecycle: {
      merged: { at: "2026-01-01T00:01:00Z", by: null, commitOid: "M", into: "main" },
      closedAt: null,
    },
  };
  const p = createPoller({
    account: signedInAccount,
    fetchStatus: async () => merged,
    ownMergeState: async () => ({ opId: "op", settled: true, mergeCommitOid: "M" }),
    fetchIdentitiesDetailed: async () => ({
      byKey: {
        "octo/purr#1": {
          kind: "ok",
          identity: {
            title: "PR",
            headRefOid: baselineStatusA.headOid,
            state: "MERGED",
            updatedAt: "2026-01-01T00:01:00Z",
            asOf: "2026-01-01T00:01:00Z",
          },
        },
      },
    }),
  });
  t.after(() => p.stop());
  p.track(refA, baselineStatusA);
  p.beginOwnMutation(refA);
  await p.identityTier.ensure([refA], "route");
  await p.acknowledgeOwnUpdate(p.beginObservation(refA), merged);
  p.endOwnMutation(refA);
  assert.deepEqual(p.activity(refA).events, []);
});

for (const ownCommit of [null, "OUR_DIFFERENT_COMMIT"]) {
  void test(`another actor merge survives settled own operation ${ownCommit}`, async (t) => {
    const otherMerged: PrStatus = {
      ...baselineStatusA,
      prState: "MERGED",
      updatedAt: "2026-01-01T00:01:00Z",
      lifecycle: {
        merged: { at: "2026-01-01T00:01:00Z", by: null, commitOid: "THEIR_COMMIT", into: "main" },
        closedAt: null,
      },
    };
    const p = createPoller({
      account: signedInAccount,
      fetchStatus: async () => otherMerged,
      ownMergeState: async () => ({
        opId: "failed-or-different",
        settled: true,
        mergeCommitOid: ownCommit,
      }),
      fetchIdentitiesDetailed: async () => ({
        byKey: {
          "octo/purr#1": {
            kind: "ok",
            identity: {
              title: "PR",
              headRefOid: baselineStatusA.headOid,
              state: "MERGED",
              updatedAt: "2026-01-01T00:01:00Z",
              asOf: "2026-01-01T00:01:00Z",
            },
          },
        },
      }),
    });
    t.after(() => p.stop());
    p.track(refA, baselineStatusA);
    await p.identityTier.ensure([refA], "route");
    assert.deepEqual(p.activity(refA).events, [], "identity without lifecycle should hold");
    await p.pollNow(refA);
    p.releaseMerged(refA, "failed-or-different", ownCommit);
    const events = p.activity(refA).events;
    assert.equal(
      events.filter((e) => e.type === "state" && e.to === "MERGED").length,
      1,
      "status resolves incomparable identity to an external merge; must not lose it",
    );
  });
}

void test("checks stamp retains the process epoch and sequence across accounts", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const poller = createPoller({ account: gh.account, fetchStatus: async () => baselineStatusA });
  t.after(() => poller.stop());
  const first = poller.beginObservation(refA);
  poller.observe(first, "status", { kind: "ok", value: baselineStatusA });
  const before = poller.checks(refA).stamp;
  assert.ok(before);
  assert.equal(before.revision, first.seq);
  const ack = poller.beginObservation(refA);
  assert.deepEqual(poller.checks(refA).stamp, before);
  const later = poller.beginObservation(refA);
  poller.observe(later, "status", { kind: "ok", value: baselineStatusA });
  const after = poller.checks(refA).stamp;
  assert.ok(after);
  assert.equal(after.epoch, before.epoch);
  assert.ok(after.revision > ack.seq);
  await switchAccount(gh);
  const next = poller.beginObservation(refA);
  poller.observe(next, "status", { kind: "ok", value: baselineStatusA });
  const changed = poller.checks(refA).stamp;
  assert.ok(changed);
  assert.equal(changed.epoch, before.epoch);
  assert.ok(changed.revision > after.revision);
  poller.stop();
  const reopened = createPoller({ account: gh.account, fetchStatus: async () => baselineStatusA });
  t.after(() => reopened.stop());
  const observation = reopened.beginObservation(refA);
  reopened.observe(observation, "status", { kind: "ok", value: baselineStatusA });
  const restored = reopened.checks(refA).stamp;
  assert.ok(restored);
  assert.equal(restored.epoch, before.epoch);
  assert.ok(restored.revision > changed.revision);
});
