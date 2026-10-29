import test from "node:test";
import assert from "node:assert/strict";
import type { CommitChecksPayload } from "@purr/api-types";
import { validCommitChecks, attachCommitChecks, type Session } from "../src/review.ts";
import { pollerOf, sessionsOf } from "../src/server.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";

void test("GET commit-checks answers each commit's rollup; assigning session.commitChecks updates route without advancing ledger.revision", async (t) => {
  const root = initRepo(t, "purr-commit-checks-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;
  const c2 = commitFile(root, "a.ts", "2\n", "c2").oid;

  const server = await startPrServer(t, {
    repoDir: root,
    baseOid: base,
    headOid: c2,
    commits: [
      { oid: c1, headline: "c1" },
      { oid: c2, headline: "c2" },
    ],
  });

  const sessionRes = await fetch(`${server.pr}/session`);
  assert.equal(sessionRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const sessionBody = (await sessionRes.json()) as { commits: { checks?: unknown }[] };
  assert.ok(sessionBody.commits.length > 0);
  for (const c of sessionBody.commits) {
    assert.equal(c.checks, undefined, "session payload carries no checks on commits");
  }

  const session = sessionsOf(server.server)?.peek?.(server.ref);
  assert.ok(session, "session exists");

  const revBefore = session.ledger.revision;

  // Initial GET commit-checks has no rollups
  const initialRes = await fetch(`${server.pr}/commit-checks`);
  assert.equal(initialRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const initialBody = (await initialRes.json()) as CommitChecksPayload;
  assert.deepEqual(initialBody.checks, {});
  assert.equal(session.ledger.revision, revBefore);

  // Assign session.commitChecks with a passing check on c1
  session.commitChecks = new Map([
    [c1, [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);

  const afterRes1 = await fetch(`${server.pr}/commit-checks`);
  assert.equal(afterRes1.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const afterBody1 = (await afterRes1.json()) as CommitChecksPayload;
  assert.ok(afterBody1.checks[c1]);
  assert.equal(afterBody1.checks[c1].overall, "success");
  assert.equal(afterBody1.checks[c2], undefined);
  assert.equal(session.ledger.revision, revBefore, "revision did not change");

  // Re-assign session.commitChecks with failure on c1 and success on c2
  session.commitChecks = new Map([
    [c1, [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }]],
    [c2, [{ name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);

  const afterRes2 = await fetch(`${server.pr}/commit-checks`);
  assert.equal(afterRes2.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const afterBody2 = (await afterRes2.json()) as CommitChecksPayload;
  assert.ok(afterBody2.checks[c1]);
  assert.equal(afterBody2.checks[c1].overall, "failure");
  assert.ok(afterBody2.checks[c2]);
  assert.equal(afterBody2.checks[c2].overall, "success");
  assert.equal(session.ledger.revision, revBefore, "revision did not change");
});

void test("commitChecks from G1 are not served after a switch to G2", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-commit-checks-switch-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;

  const server = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: c1,
    commits: [{ oid: c1, headline: "c1" }],
  });

  await fetch(`${server.pr}/session`);

  const session = sessionsOf(server.server)?.peek?.(server.ref);
  assert.ok(session, "session exists");

  // Under G1, assign commitChecks with passing check
  session.commitChecks = new Map([
    [c1, [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);
  session.commitChecksGeneration = gh.account.generation();

  const res1 = await fetch(`${server.pr}/commit-checks`);
  assert.equal(res1.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body1 = (await res1.json()) as CommitChecksPayload;
  assert.ok(body1.checks[c1]);
  assert.equal(body1.checks[c1].overall, "success");

  // Switch account to Bob (generation advances to G2)
  gh.account.switchTo("token_B", { id: "U_B", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  // Under G2, commitChecks from G1 must NOT be served!
  const res2 = await fetch(`${server.pr}/commit-checks`);
  assert.equal(res2.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body2 = (await res2.json()) as CommitChecksPayload;
  assert.equal(body2.checks[c1], undefined, "checks from G1 must not be served under G2");
  assert.equal(
    session.commitChecks,
    undefined,
    "session.commitChecks must be cleared on account transition",
  );
});

void test("validCommitChecks: validates generation tag and presence", () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const session = {
    commitChecks: new Map([["c1", []]]),
    commitChecksGeneration: 1,
  } as unknown as Session;

  // Matching generation: valid
  assert.equal(validCommitChecks(session, 1), session.commitChecks);

  // Mismatched generation: undefined
  assert.equal(validCommitChecks(session, 2), undefined);

  // Untagged: undefined
  session.commitChecksGeneration = undefined;
  assert.equal(validCommitChecks(session, 1), undefined);

  // Absent: undefined
  session.commitChecks = undefined;
  session.commitChecksGeneration = 1;
  assert.equal(validCommitChecks(session, 1), undefined);
});

void test("attachCommitChecks: preserves previous generation on failed or offline read", async (t) => {
  const gh = fakeGitHub(t);
  const prevMap = new Map([["c1", []]]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const session = {
    repo: "owner/repo",
    pr: { number: 1 },
    commitChecks: undefined,
    commitChecksGeneration: undefined,
  } as unknown as Session;

  // 1. Successful read stamps current generation
  gh.github.commitChecksRollups = async () => new Map([["c1", []]]);
  await attachCommitChecks(
    session,
    prevMap,
    { github: gh.github, connectivity: gh.connectivity },
    5,
  );
  assert.equal(session.commitChecksGeneration, gh.account.generation());

  // 2. Failed read preserves previousGeneration (does not advance to startGen)
  gh.github.commitChecksRollups = async () => {
    throw new Error("API error");
  };
  await attachCommitChecks(
    session,
    prevMap,
    { github: gh.github, connectivity: gh.connectivity },
    5,
  );
  assert.equal(session.commitChecks, prevMap);
  assert.equal(session.commitChecksGeneration, 5);

  // 3. Offline read preserves previousGeneration
  await attachCommitChecks(
    session,
    prevMap,
    { github: gh.github, connectivity: { ...gh.connectivity, isOnline: () => false } },
    5,
  );
  assert.equal(session.commitChecks, prevMap);
  assert.equal(session.commitChecksGeneration, 5);

  // 4. In-flight generation change preserves previousGeneration
  gh.github.commitChecksRollups = async () => {
    gh.account.switchTo("token_B", { id: "U_B", login: "bob" });
    gh.account.advance(60_000);
    await gh.account.lease();
    return new Map([["c1", []]]);
  };
  await attachCommitChecks(
    session,
    prevMap,
    { github: gh.github, connectivity: gh.connectivity },
    5,
  );
  assert.equal(session.commitChecks, prevMap);
  assert.equal(session.commitChecksGeneration, 5);
});

void test("poller refills commitChecks across generation change or when untagged", async (t) => {
  const previousInterval = process.env.PURR_POLL_INTERVAL_MS;
  process.env.PURR_POLL_INTERVAL_MS = "30";
  t.after(() => {
    if (previousInterval !== undefined) process.env.PURR_POLL_INTERVAL_MS = previousInterval;
    else delete process.env.PURR_POLL_INTERVAL_MS;
  });

  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-commit-checks-refill-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const c1 = commitFile(root, "a.ts", "1\n", "c1").oid;

  let rollupsCalls = 0;
  gh.github.commitChecksRollups = async () => {
    rollupsCalls++;
    return new Map([[c1, [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]]]);
  };

  const statusPayload = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          id: "PR_smoke1",
          number: 1,
          headRefOid: c1,
          updatedAt: "2026-09-01T00:09:00Z",
          statusCheckRollup: { contexts: { nodes: [] } },
          reviewRequests: { nodes: [] },
          latestReviews: { nodes: [] },
          reviews: { nodes: [] },
          assignees: { nodes: [] },
          reviewDecision: null,
          baseRefName: "main",
          mergedAt: null,
          mergedBy: null,
          mergeCommit: null,
          closedAt: null,
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          state: "OPEN",
          isDraft: false,
        },
      },
    },
  });
  gh.respondAlways("PurrPullRequestStatus", statusPayload);

  const server = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: c1,
    commits: [{ oid: c1, headline: "c1" }],
  });

  await fetch(`${server.pr}/session`);
  const session = sessionsOf(server.server)?.peek?.(server.ref);
  assert.ok(session, "session exists");

  // Initial populate with settled checks
  session.commitChecks = new Map([
    [c1, [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);
  session.commitChecksGeneration = gh.account.generation();

  // Poller with settled checks and valid generation does not fetch
  rollupsCalls = 0;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(rollupsCalls, 0, "poller must not fetch settled checks for current generation");

  // Switch account: generation changes from G1 to G2
  gh.account.switchTo("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  // Trigger poller to detect absent/stale checks and refill
  await pollerOf(server.server)!.pollNow(server.ref);
  assert.ok(rollupsCalls >= 1, "poller must refill checks after account generation switch");
  assert.equal(
    session.commitChecksGeneration,
    gh.account.generation(),
    "refilled checks must have G2 generation tag",
  );

  // Untagged checks (e.g. restored from disk without generation) must also trigger refill
  session.commitChecks = new Map([
    [c1, [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);
  session.commitChecksGeneration = undefined;
  rollupsCalls = 0;
  await pollerOf(server.server)!.pollNow(server.ref);
  assert.ok(rollupsCalls >= 1, "poller must refill untagged checks");
  assert.equal(
    session.commitChecksGeneration,
    gh.account.generation(),
    "refilled checks must have generation tag",
  );

  // Now verify that GET commit-checks answers the refilled checks
  const res = await fetch(`${server.pr}/commit-checks`);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as CommitChecksPayload;
  assert.ok(body.checks[c1]);
  assert.equal(body.checks[c1].overall, "success");
});

void test("untagged restored checks are not considered current by GET commit-checks", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-untagged-checks-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const head = commitFile(root, "a.ts", "1\n", "head").oid;
  const s = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: head,
    commits: [{ oid: head, headline: "head" }],
  });
  await fetch(`${s.pr}/session`);
  const session = sessionsOf(s.server)!.peek(s.ref)!;
  session.commitChecks = new Map([
    [head, [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);
  session.commitChecksGeneration = undefined;
  const res = await fetch(`${s.pr}/commit-checks`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as CommitChecksPayload;
  assert.equal(body.checks[head], undefined, "untagged checks must not be served");
});

void test("checks are fetched again after generation invalidation via pollNow", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-refill-pollnow-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const head = commitFile(root, "a.ts", "1\n", "head").oid;
  const statusPayload = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          id: "PR_smoke1",
          number: 1,
          headRefOid: head,
          updatedAt: "2026-09-01T00:09:00Z",
          statusCheckRollup: { contexts: { nodes: [] } },
          reviewRequests: { nodes: [] },
          latestReviews: { nodes: [] },
          reviews: { nodes: [] },
          assignees: { nodes: [] },
          reviewDecision: null,
          baseRefName: "main",
          mergedAt: null,
          mergedBy: null,
          mergeCommit: null,
          closedAt: null,
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          state: "OPEN",
          isDraft: false,
        },
      },
    },
  });
  gh.respondAlways("PurrPullRequestStatus", statusPayload);

  const s = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: head,
    commits: [{ oid: head, headline: "head" }],
  });
  await fetch(`${s.pr}/session`);
  const session = sessionsOf(s.server)!.peek(s.ref)!;
  session.commitChecks = new Map([
    [head, [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]],
  ]);
  session.commitChecksGeneration = gh.account.generation();

  gh.account.switchTo("tokenB", { id: "U_B", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  let calls = 0;
  gh.github.commitChecksRollups = async () => {
    calls++;
    return new Map([[head, [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]]]);
  };

  await pollerOf(s.server)!.pollNow(s.ref);
  const res = await fetch(`${s.pr}/commit-checks`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as CommitChecksPayload;
  assert.ok(calls > 0, "no refill after generation reset");
  assert.ok(body.checks[head], "checks must be served after refill");
});

void test("failed fetch does not relabel unknown-generation previous checks", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "purr-failed-fetch-relabel-");
  const base = commitFile(root, "a.ts", "0\n", "base").oid;
  const head = commitFile(root, "a.ts", "1\n", "head").oid;
  const s = await startPrServer(t, {
    gh,
    repoDir: root,
    baseOid: base,
    headOid: head,
    commits: [{ oid: head, headline: "head" }],
  });
  await fetch(`${s.pr}/session`);
  const session = sessionsOf(s.server)!.peek(s.ref)!;
  const old = new Map([[head, [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]]]);

  gh.account.switchTo("tokenB", { id: "U_B", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  gh.github.commitChecksRollups = async () => {
    throw new Error("offline");
  };
  await attachCommitChecks(session, old, { github: gh.github, connectivity: gh.connectivity });
  assert.notEqual(
    session.commitChecksGeneration,
    gh.account.generation(),
    "previous checks labeled current without reading them",
  );
});
