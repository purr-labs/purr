import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { initRepo, commitFile, startPrServer } from "./helpers/prServer.ts";

void test("concurrent A/B FILE comments: B does its own pending-review lookup and never dispatches A's review id", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "pending-sharing-file-");
  const base = commitFile(root, "a", "a", "base");
  const head = commitFile(root, "a", "b", "head");
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });
  t.after(() => s.close());

  const opened = await fetch(s.pr + "/session");
  assert.equal(opened.status, 200, await opened.text());

  const gate = gh.respondWhenGated(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "REVIEW_OF_A", body: "" }] } },
        },
      },
    }),
  );

  const post = () =>
    fetch(s.pr + "/review/comments", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-purr-account": gh.account.revision(),
      },
      body: JSON.stringify({ subjectType: "FILE", path: "a", body: "draft", mode: "review" }),
    });

  const reqA = post();
  await gate.reached();

  await gh.account.replaceUser("fake-B", { id: "U_B", login: "B" });
  gh.account.advance(60001);
  await gh.account.lease();

  // B's pending review lookup should return REVIEW_OF_B
  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "REVIEW_OF_B", body: "" }] } },
        },
      },
    }),
  );
  gh.respondAlways(
    "addPullRequestReviewThread",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "T" } } } }),
  );

  const reqB = post();
  await new Promise((r) => setTimeout(r, 30));
  gate.release();

  const [resA, resB] = await Promise.all([reqA, reqB]);
  assert.equal(resA.status, 409);
  assert.equal(resB.status, 200);

  // Check the reviewId in addPullRequestReviewThread mutations
  const threadMutations = gh
    .requests()
    .filter((x) => JSON.stringify(x.body).includes("addPullRequestReviewThread"));
  assert.equal(threadMutations.length, 1);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const vars = (threadMutations[0]?.body as any)?.variables;
  assert.notEqual(vars?.reviewId, "REVIEW_OF_A", "B must never dispatch A's review id");
  assert.equal(vars?.reviewId, "REVIEW_OF_B", "B must dispatch its own review id");
});

void test("concurrent A/B review submission: B does its own pending-review lookup and never dispatches A's review id", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "pending-sharing-submit-");
  const base = commitFile(root, "a", "a", "base");
  const head = commitFile(root, "a", "b", "head");
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });
  t.after(() => s.close());

  const opened = await fetch(s.pr + "/session");
  assert.equal(opened.status, 200, await opened.text());

  const gate = gh.respondWhenGated(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "REVIEW_OF_A", body: "" }] } },
        },
      },
    }),
  );

  const submit = () =>
    fetch(s.pr + "/review/submit", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-purr-account": gh.account.revision(),
      },
      body: JSON.stringify({ body: "submit notes", event: "COMMENT" }),
    });

  const reqA = submit();
  await gate.reached();

  await gh.account.replaceUser("fake-B", { id: "U_B", login: "B" });
  gh.account.advance(60001);
  await gh.account.lease();

  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "REVIEW_OF_B", body: "" }] } },
        },
      },
    }),
  );
  gh.respondAlways(
    "submitPullRequestReview",
    JSON.stringify({
      data: { submitPullRequestReview: { pullRequestReview: { id: "SUBMITTED" } } },
    }),
  );

  const reqB = submit();
  await new Promise((r) => setTimeout(r, 30));
  gate.release();

  const [resA, resB] = await Promise.all([reqA, reqB]);
  assert.equal(resA.status, 409);
  assert.equal(resB.status, 200);
  const submitted = await resB.json();
  assert.equal(typeof submitted.receipt?.ack?.revision, "number");

  const submitMutations = gh
    .requests()
    .filter((x) => JSON.stringify(x.body).includes("submitPullRequestReview"));
  assert.equal(submitMutations.length, 1);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const vars = (submitMutations[0]?.body as any)?.variables;
  assert.notEqual(vars?.reviewId, "REVIEW_OF_A", "B must never submit A's review id");
  assert.equal(vars?.reviewId, "REVIEW_OF_B", "B must submit its own review id");
});

void test("parked pendingReviewLocks waiters are rejected with AccountChangedError on account reset", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "pending-sharing-reset-");
  const base = commitFile(root, "a", "a", "base");
  const head = commitFile(root, "a", "b", "head");
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });
  t.after(() => s.close());

  const opened = await fetch(s.pr + "/session");
  assert.equal(opened.status, 200, await opened.text());

  const gate = gh.respondWhenGated(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "REVIEW_OF_A", body: "" }] } },
        },
      },
    }),
  );

  const post = () =>
    fetch(s.pr + "/review/comments", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-purr-account": gh.account.revision(),
      },
      body: JSON.stringify({ subjectType: "FILE", path: "a", body: "draft", mode: "review" }),
    });

  // Start req1, which holds the lock while gated
  const req1 = post();
  await gate.reached();

  // Start req2 under same account, which parks on the lock
  const req2 = post();

  // Reset/switch account while req2 is parked
  await gh.account.switchUser("fake-B", { id: "U_B", login: "B" });
  gh.account.advance(60001);
  await gh.account.lease();

  gate.release();
  const [res1, res2] = await Promise.all([req1, req2]);
  assert.equal(res1.status, 409);
  assert.equal(
    res2.status,
    409,
    "parked waiter must reject with AccountChangedError (409) on reset",
  );
});
