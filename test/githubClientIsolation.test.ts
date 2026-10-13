import { test } from "node:test";
import assert from "node:assert/strict";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";

void test("isolation: cached gh auth token is scoped to each client", async (t) => {
  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  fakeA.respond("token-alpha\n");
  fakeB.respond("token-beta\n");

  const tokenA1 = await fakeA.client.ghTokenAsync();
  const tokenB1 = await fakeB.client.ghTokenAsync();

  assert.equal(tokenA1, "token-alpha");
  assert.equal(tokenB1, "token-beta");

  // Subsequent reads read from each client's own cache without consuming new payloads
  const tokenA2 = await fakeA.client.ghTokenAsync();
  const tokenB2 = await fakeB.client.ghTokenAsync();

  assert.equal(tokenA2, "token-alpha");
  assert.equal(tokenB2, "token-beta");

  // Client A only consumed 1 payload; client B only consumed 1 payload
  assert.equal(fakeA.calls().length, 1);
  assert.equal(fakeB.calls().length, 1);
});

void test("isolation: repository-id cache and eviction are scoped to each client", async (t) => {
  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  // Both clients lookup "org/repo"
  fakeA.respondWhen("repos/org/repo", JSON.stringify({ id: 101 }));
  fakeA.respondWhen(
    "assets",
    JSON.stringify({ url: "https://github.com/user-attachments/assets/uuid-a" }),
  );

  fakeB.respondWhen("repos/org/repo", JSON.stringify({ id: 202 }));
  fakeB.respondWhen(
    "assets",
    JSON.stringify({ url: "https://github.com/user-attachments/assets/uuid-b" }),
  );

  const urlA = await fakeA.client.uploadUserAttachmentAsync({
    repo: "org/repo",
    name: "photo.png",
    contentType: "image/png",
    bytes: Buffer.from("image-a"),
  });
  const urlB = await fakeB.client.uploadUserAttachmentAsync({
    repo: "org/repo",
    name: "photo.png",
    contentType: "image/png",
    bytes: Buffer.from("image-b"),
  });

  assert.equal(urlA, "https://github.com/user-attachments/assets/uuid-a");
  assert.equal(urlB, "https://github.com/user-attachments/assets/uuid-b");

  // Client A upload recorded repository_id=101
  const [aRepoCall, aAssetCall] = fakeA.recorded();
  assert(aRepoCall?.args.includes("repos/org/repo"));
  assert(aAssetCall?.args.some((arg) => arg.includes("repository_id=101")));

  // Client B upload recorded repository_id=202
  const [bRepoCall, bAssetCall] = fakeB.recorded();
  assert(bRepoCall?.args.includes("repos/org/repo"));
  assert(bAssetCall?.args.some((arg) => arg.includes("repository_id=202")));
});

void test("isolation: in-flight search deduplication does not bleed across clients", async (t) => {
  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  const searchResponseA = JSON.stringify({
    data: {
      search: {
        issueCount: 1,
        nodes: [
          {
            __typename: "PullRequest",
            number: 1,
            title: "PR in A",
            repository: { nameWithOwner: "org/repo" },
          },
        ],
      },
    },
  });
  const searchResponseB = JSON.stringify({
    data: {
      search: {
        issueCount: 1,
        nodes: [
          {
            __typename: "PullRequest",
            number: 2,
            title: "PR in B",
            repository: { nameWithOwner: "org/repo" },
          },
        ],
      },
    },
  });

  const gateA = fakeA.respondWhenGated("search", searchResponseA);
  const gateB = fakeB.respondWhenGated("search", searchResponseB);

  const req = { scope: { kind: "repo", owner: "org", repo: "repo" } as const };

  const promiseA = fakeA.client.searchPrs(req);
  const promiseB = fakeB.client.searchPrs(req);

  await gateA.reached();
  await gateB.reached();

  gateA.release();
  gateB.release();

  const [resA, resB] = await Promise.all([promiseA, promiseB]);

  assert.equal(resA.rows[0]?.number, 1);
  assert.equal(resB.rows[0]?.number, 2);
});

void test("isolation: one budget shared by all surfaces within a context, separate across contexts", async (t) => {
  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  // Both clients have their own budget on client.budget
  assert.notEqual(fakeA.client.budget, fakeB.client.budget);

  // Surface within Context A: exhausting Context A's budget
  const futureResetAt = new Date(Date.now() + 60_000).toISOString();
  fakeA.client.budget.markExhausted("graphql", futureResetAt);

  // Discretionary surface within Context A is refused immediately
  const reservationA = fakeA.client.budget.reserveFor("graphql", 1);
  assert.equal(reservationA.ok, false);
  assert.equal(reservationA.reason, "rate-limited");
  assert.equal(await fakeA.client.getViewerLogin(), null);

  // Context B is completely unaffected
  fakeB.respond(
    JSON.stringify({
      data: {
        viewer: { login: "user-b" },
        rateLimit: { remaining: 4900, resetAt: futureResetAt },
      },
    }),
  );

  const reservationB = fakeB.client.budget.reserveFor("graphql", 1);
  assert.equal(reservationB.ok, true);
  const loginB = await fakeB.client.getViewerLogin();
  assert.equal(loginB, "user-b");
});

void test("isolation: connectivity tracker is isolated per context and tracked() restores online on success", async (t) => {
  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  assert.equal(fakeA.connectivity.isOnline(), true);
  assert.equal(fakeB.connectivity.isOnline(), true);

  // Track transitions
  const transitionsA: boolean[] = [];
  const transitionsB: boolean[] = [];
  fakeA.connectivity.onTransition((online) => transitionsA.push(online));
  fakeB.connectivity.onTransition((online) => transitionsB.push(online));

  // Context A experiences a network failure
  fakeA.respond("!error:dial tcp: lookup api.github.com: no such host");
  await assert.rejects(async () => {
    await fakeA.client.currentRepo();
  });

  assert.equal(fakeA.connectivity.isOnline(), false);
  assert.deepEqual(transitionsA, [false]);

  // Context B remains fully online and received no transition
  assert.equal(fakeB.connectivity.isOnline(), true);
  assert.deepEqual(transitionsB, []);

  // Now Context A performs a successful tracked() call
  fakeA.respond(JSON.stringify({ nameWithOwner: "org/repo" }));
  const repoA = await fakeA.client.currentRepo();
  assert.equal(repoA, "org/repo");

  // tracked() must report success, restoring connectivity to online
  assert.equal(fakeA.connectivity.isOnline(), true);
  assert.deepEqual(transitionsA, [false, true]);
  assert.deepEqual(transitionsB, []);
});

void test("isolation: tearing down one context leaves the other context functioning", async (t) => {
  const fakeA = fakeGitHub(t);
  const fakeB = fakeGitHub(t);

  // Setup gated call in Context A
  const gateA = fakeA.respondWhenGated("gated-target", "payload-a");
  const callA = fakeA.transport(["api", "gated-target"]);
  await gateA.reached();

  // Teardown Context A
  fakeA.engine.dispose();
  const resA = await callA;
  assert.equal(resA.stdout, "payload-a");

  // Context B remains operational and answers calls
  fakeB.respond(JSON.stringify({ nameWithOwner: "org/working" }));
  const repoB = await fakeB.client.currentRepo();
  assert.equal(repoB, "org/working");
});
