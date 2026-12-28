// GitHub review writes: op-id registration across all write routes and methods,
// registration after identity confirmation, transport attempt phase tracking,
// unknown outcomes, outbox gating, late-request refusal, and handler-scoped admission.

import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  CLIENT_PROTOCOL,
  CLIENT_PROTOCOL_HEADER,
  newOperationId,
  type WriteReceipt,
} from "@purr/api-types";
import { createDisposerScope } from "../src/cache.ts";
import { createConnectivity } from "../src/connectivity.ts";
import { createGitHub } from "../src/github.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { fetchGitHubTransport } from "../src/githubTransport.ts";
import { loadOutbox, saveOutbox } from "../src/outbox.ts";
import { outboxFile } from "../src/prFiles.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { startServer } from "../src/server.ts";
import { createIdentityContexts } from "../src/identityContexts.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";
import { writeStateFile } from "./helpers/stateFile.ts";
import { githubKey } from "./helpers/changeKeys.ts";

const emptyConn = (field: string): string =>
  JSON.stringify({
    data: {
      repository: { pullRequest: { [field]: { nodes: [], pageInfo: { hasNextPage: false } } } },
    },
  });

const emptyPending = JSON.stringify({
  data: { repository: { pullRequest: { reviews: { nodes: [] } } } },
});

const parseJson = async (res: Response): Promise<Record<string, unknown>> => {
  const parsed: unknown = JSON.parse(await res.text());
  assert.ok(typeof parsed === "object" && parsed !== null);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated object JSON response
  return parsed as Record<string, unknown>;
};

/** The receipt a write's answer, or a committed lookup, carries. */
const receiptIn = (body: Record<string, unknown>): WriteReceipt => {
  const receipt = body.receipt;
  assert.ok(typeof receipt === "object" && receipt !== null && "committed" in receipt);
  const { committed, ...rest } = receipt;
  assert.ok(typeof committed === "number");
  return { committed, ...rest };
};

const epochFrom = (body: Record<string, unknown>): number => {
  const stamp = body.stamp;
  assert.ok(typeof stamp === "object" && stamp !== null && "epoch" in stamp);
  const epoch = stamp.epoch;
  assert.ok(typeof epoch === "number");
  return epoch;
};

const setupPr = async (
  t: TestContext,
  opts?: {
    account?: ReturnType<typeof fakeAccount>;
    owners?: ReturnType<typeof createPrOwners>;
    others?: { login: string; userId: string }[];
  },
) => {
  const cloneDir = initRepo(t, "purr-write-ops-");
  const { oid: baseOid } = commitFile(cloneDir, "a.ts", "export const a = 1;\n", "base");
  const { oid: headOid } = commitFile(cloneDir, "a.ts", "export const a = 2;\n", "head");
  const account =
    opts?.account ?? fakeAccount({ login: "octo", userId: "U_octo", others: opts?.others });
  const owners = opts?.owners ?? createPrOwners();
  const server = await startPrServer(t, {
    repoDir: cloneDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head" }],
    account,
    owners,
  });
  server.gh.respondAlways("reviews(states:[PENDING]", emptyPending);
  server.gh.respondAlways("reviewThreads(", emptyConn("reviewThreads"));
  server.gh.respondAlways("comments(first:", emptyConn("comments"));
  server.gh.respondAlways("timelineItems(", emptyConn("timelineItems"));
  const sessRes = await fetch(`${server.pr}/session`);
  assert.equal(sessRes.status, 200);
  const sess = await parseJson(sessRes);
  const epoch = epochFrom(sess);

  const sendWrite = (
    method: string,
    tail: string,
    opId: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> =>
    fetch(`${server.pr}/${tail}?op=${encodeURIComponent(opId)}&epoch=${epoch}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-purr-account": account.revision(),
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const lookup = async (opId: string, atEpoch = epoch): Promise<Record<string, unknown>> => {
    const res = await fetch(`${server.pr}/review/ops/${encodeURIComponent(opId)}?epoch=${atEpoch}`);
    assert.equal(res.status, 200);
    return parseJson(res);
  };

  return { server, account, owners, epoch, baseOid, headOid, sendWrite, lookup };
};

void test("every review-write route and method registers its op id and deduplicates retries", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);

  server.gh.respondAlways(
    "addPullRequestReview(",
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "REV_1", body: "" } } },
    }),
  );
  server.gh.respondAlways(
    "addPullRequestReviewThread(",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "T1" } } } }),
  );
  server.gh.respondAlways(
    "updatePullRequestReviewComment(",
    JSON.stringify({
      data: { updatePullRequestReviewComment: { pullRequestReviewComment: { id: "C1" } } },
    }),
  );
  server.gh.respondAlways(
    "deletePullRequestReviewComment(",
    JSON.stringify({
      data: { deletePullRequestReviewComment: { pullRequestReviewComment: { id: "C1" } } },
    }),
  );
  server.gh.respondAlways(
    "on PullRequestReviewThread",
    JSON.stringify({ data: { node: { pullRequest: { id: "PR_smoke1" } } } }),
  );
  server.gh.respondAlways(
    "addPullRequestReviewThreadReply(",
    JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: "R1" } } } }),
  );
  server.gh.respondAlways(
    "resolveReviewThread(",
    JSON.stringify({ data: { resolveReviewThread: { thread: { id: "T1", isResolved: true } } } }),
  );
  server.gh.respondAlways(
    "unresolveReviewThread(",
    JSON.stringify({
      data: { unresolveReviewThread: { thread: { id: "T1", isResolved: false } } },
    }),
  );
  server.gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "CC1" } } } } }),
  );
  server.gh.respondAlways(
    "updateIssueComment(",
    JSON.stringify({ data: { updateIssueComment: { issueComment: { id: "CC1" } } } }),
  );
  server.gh.respondAlways(
    "deleteIssueComment(",
    JSON.stringify({ data: { deleteIssueComment: { clientMutationId: "ok" } } }),
  );
  server.gh.respondAlways(
    "submitPullRequestReview(",
    JSON.stringify({
      data: {
        submitPullRequestReview: {
          pullRequestReview: { state: "COMMENTED", url: "https://github.com/octo/smoke/pull/1#r1" },
        },
      },
    }),
  );
  server.gh.respondAlways(
    "deletePullRequestReview(",
    JSON.stringify({ data: { deletePullRequestReview: { pullRequestReview: { id: "REV_1" } } } }),
  );

  const cases: { name: string; method: string; tail: string; body?: unknown }[] = [
    {
      name: "op-post-comment",
      method: "POST",
      tail: "review/comments",
      body: { path: "a.ts", subjectType: "FILE", body: "hi" },
    },
    {
      name: "op-patch-comment",
      method: "PATCH",
      tail: "review/comments",
      body: { id: "C1", body: "edited" },
    },
    { name: "op-delete-comment", method: "DELETE", tail: "review/comments", body: { id: "C1" } },
    {
      name: "op-reply",
      method: "POST",
      tail: "review/replies",
      body: { threadId: "T1", body: "reply" },
    },
    { name: "op-resolve", method: "POST", tail: "review/resolve", body: { threadId: "T1" } },
    { name: "op-unresolve", method: "POST", tail: "review/unresolve", body: { threadId: "T1" } },
    { name: "op-conv-post", method: "POST", tail: "review/conversation", body: { body: "hello" } },
    {
      name: "op-conv-patch",
      method: "PATCH",
      tail: "review/conversation",
      body: { id: "CC1", body: "upd" },
    },
    { name: "op-conv-delete", method: "DELETE", tail: "review/conversation", body: { id: "CC1" } },
    {
      name: "op-submit",
      method: "POST",
      tail: "review/submit",
      body: { event: "COMMENT", body: "lgtm" },
    },
    { name: "op-delete-review", method: "DELETE", tail: "review" },
  ];

  for (const c of cases) {
    const first = await sendWrite(c.method, c.tail, c.name, c.body);
    assert.equal(first.status, 200, `${c.method} ${c.tail} should succeed`);
    const status = await lookup(c.name);
    assert.equal(status.status, "committed", `${c.method} ${c.tail} should settle committed`);

    const dup = await sendWrite(c.method, c.tail, c.name, c.body);
    assert.equal(dup.status, 200, `${c.method} ${c.tail} duplicate should answer 200`);
    const dupBody = await parseJson(dup);
    assert.equal(dupBody.duplicate, true, `${c.method} ${c.tail} should deduplicate`);
  }
});

void test("account-unconfirmed refusal records nothing under op id and confirmation retry with same id succeeds", async (t) => {
  const account = fakeAccount({
    login: "octocat",
    userId: "U_octocat",
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat", { confirmed: false })],
    }),
  });
  const { server, sendWrite, lookup } = await setupPr(t, { account });
  server.gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "CC1" } } } } }),
  );

  const first = await sendWrite("POST", "review/conversation", "op-unconfirmed", { body: "hi" });
  assert.equal(first.status, 409);
  assert.equal((await parseJson(first)).code, "account-unconfirmed");

  // Confirm the account and retry with the EXACT SAME op id.
  const confirmed = await fetch(`${new URL(server.pr).origin}/api/auth/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": account.revision() },
    body: JSON.stringify({ identityKey: builtIdentityKey("github.com", "U_octocat") }),
  });
  assert.equal(confirmed.status, 200);
  const retry = await sendWrite("POST", "review/conversation", "op-unconfirmed", { body: "hi" });
  assert.equal(retry.status, 200);
  assert.equal((await lookup("op-unconfirmed")).status, "committed");
});

void test("identity-unanswered (Post as) refusal records nothing under op id and retry with same id succeeds", async (t) => {
  const account = fakeAccount({
    login: "octo",
    userId: "U_octo",
    others: [{ login: "alt", userId: "U_alt" }],
  });
  const { server, sendWrite, lookup } = await setupPr(t, { account });
  server.gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "CC1" } } } } }),
  );

  // Ask GET .../acting with an unknown identity to trigger an unanswered re-route notice.
  const actingRes = await fetch(`${server.pr}/acting`, {
    headers: { "x-purr-identity": builtIdentityKey("github.com", "U_gone") },
  });
  assert.equal(actingRes.status, 200);
  const acting = await parseJson(actingRes);
  assert.ok(acting.notice !== null, "expected an unanswered notice");
  const identityKey = String(acting.identityKey);
  const rev = String(acting.revision);

  const refused = await sendWrite(
    "POST",
    "review/conversation",
    "op-unanswered",
    { body: "hi" },
    { "x-purr-identity": identityKey, "x-purr-account": rev },
  );
  assert.equal(refused.status, 409);
  assert.equal((await parseJson(refused)).code, "identity-unanswered");

  // Answer "Post as" via PUT acting, then retry with the EXACT SAME op id.
  const put = await fetch(`${server.pr}/acting`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-purr-account": rev },
    body: JSON.stringify({ identityKey }),
  });
  assert.equal(put.status, 200);

  const retry = await sendWrite(
    "POST",
    "review/conversation",
    "op-unanswered",
    { body: "hi" },
    { "x-purr-identity": identityKey, "x-purr-account": rev },
  );
  assert.equal(retry.status, 200);
  assert.equal((await lookup("op-unanswered")).status, "committed");
});

void test("comment accepted by GitHub whose follow-up review read fails settles committed and is never queued", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  server.gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "CC1" } } } } }),
  );
  // Follow-up review read fails with a network/DNS error after the mutation succeeded.
  server.gh.respondWhen("reviewThreads(", () => {
    throw new GitHubNetworkError("getaddrinfo ENOTFOUND api.github.com");
  });

  const res = await sendWrite("POST", "review/conversation", "op-followup-fail", {
    body: "posted",
  });
  assert.equal(res.status, 200);
  const body = await parseJson(res);
  assert.equal(body.writeUnconfirmed, true);
  assert.notEqual(receiptIn(body).queued, true);
  assert.equal((await lookup("op-followup-fail")).status, "committed");
  assert.equal(loadOutbox("octo/smoke", 1, server.stateDirectory), null);
});

void test("maybe-sent failure settles unknown, answers 502 outcome-unknown, never queues, and duplicate answers 409 outcome-unknown", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  let calls = 0;
  server.gh.respondWhen("addComment(", () => {
    calls += 1;
    return { status: 502, body: "" };
  });

  const first = await sendWrite("POST", "review/conversation", "op-502", { body: "ambiguous" });
  assert.equal(first.status, 502);
  assert.equal((await parseJson(first)).code, "outcome-unknown");
  assert.equal((await lookup("op-502")).status, "unknown");
  assert.equal(loadOutbox("octo/smoke", 1, server.stateDirectory), null);
  assert.equal(calls, 1);

  // Duplicate under the same id answers 409 outcome-unknown and runs nothing.
  const dup = await sendWrite("POST", "review/conversation", "op-502", { body: "ambiguous" });
  assert.equal(dup.status, 409);
  assert.equal((await parseJson(dup)).code, "outcome-unknown");
  assert.equal(calls, 1);
});

void test("proven offline refusal before dispatch queues eligible comment and settles committed", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  server.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));

  const res = await sendWrite("POST", "review/conversation", "op-offline", {
    body: "queued offline",
  });
  assert.equal(res.status, 200);
  const body = await parseJson(res);
  assert.equal(receiptIn(body).queued, true);
  // Its lookup says it was queued, not posted, and acknowledges the review read its answer
  // carried: the review's process stamp, never the ownership's epoch.
  const found = await lookup("op-offline");
  assert.equal(found.status, "committed");
  assert.deepEqual(receiptIn(found), receiptIn(body));
  assert.ok(receiptIn(found).ack !== undefined);
  // A review read that merges the outbox says it includes that write.
  const review = await parseJson(await fetch(`${server.pr}/review`));
  assert.deepEqual(review.outboxStamp, receiptIn(found).ack);
  const box = loadOutbox("octo/smoke", 1, server.stateDirectory);
  assert.equal(box?.entries.length, 1);
});

void test("a posted comment's lookup names the ledger revision it committed at, and its review stamp only as its ack", async (t) => {
  const owners = createPrOwners();
  const { server, sendWrite, lookup } = await setupPr(t, { owners });
  server.gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "CC1" } } } } }),
  );
  // Review reads move the review's own counter, never the ledger's.
  for (let i = 0; i < 3; i++) await fetch(`${server.pr}/review?refresh=1`);
  const ledger = owners.forHost("github.com").get("octo/smoke", 1);
  assert.ok(ledger);

  const res = await sendWrite("POST", "review/conversation", "op-domains", { body: "posted" });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await parseJson(res);
  const found = await lookup("op-domains");
  assert.equal(found.status, "committed");
  const receipt = receiptIn(found);
  assert.equal(receipt.committed, ledger.revision);
  assert.deepEqual(receipt, receiptIn(body));
  assert.ok(receipt.ack);
  assert.notEqual(receipt.committed, receipt.ack.revision);
});

void test("GraphQL 200 carrying errors is never settled committed and never queued", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  // 1) Ambiguous GraphQL 200 with payload + errors -> unknown, never committed, never queued.
  server.gh.respondWhen(
    "addComment(",
    JSON.stringify({
      data: { addComment: { commentEdge: { node: { id: "CC1" } } } },
      errors: [{ message: "something went wrong" }],
    }),
  );
  // 2) Refusal GraphQL 200 with null payload + UNPROCESSABLE error -> refused, never committed, never queued.
  server.gh.respondWhen(
    "addComment(",
    JSON.stringify({
      data: { addComment: null },
      errors: [{ type: "UNPROCESSABLE", message: "comment body invalid" }],
    }),
  );

  const ambig = await sendWrite("POST", "review/conversation", "op-gql-ambig", { body: "x" });
  assert.equal(ambig.status, 502);
  assert.equal((await parseJson(ambig)).code, "outcome-unknown");
  assert.equal((await lookup("op-gql-ambig")).status, "unknown");
  assert.equal(loadOutbox("octo/smoke", 1, server.stateDirectory), null);

  const refused = await sendWrite("POST", "review/conversation", "op-gql-refused", { body: "y" });
  assert.notEqual(refused.status, 200);
  assert.equal((await lookup("op-gql-refused")).status, "refused");
  assert.equal(loadOutbox("octo/smoke", 1, server.stateDirectory), null);
});

void test("GraphQL 200 whose error reads a field of the mutation's result settles unknown, not refused", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  // The mutation ran; resolving a field of its result failed, and null bubbled to its payload.
  server.gh.respondWhen(
    "addComment(",
    JSON.stringify({
      data: { addComment: null },
      errors: [
        {
          type: "NOT_FOUND",
          message: "Could not resolve to a node",
          path: ["addComment", "commentEdge", "node", "id"],
        },
      ],
    }),
  );
  // An error on the mutation's own field: GitHub refused the mutation itself.
  server.gh.respondWhen(
    "addComment(",
    JSON.stringify({
      data: { addComment: null },
      errors: [{ type: "UNPROCESSABLE", message: "comment body invalid", path: ["addComment"] }],
    }),
  );

  const result = await sendWrite("POST", "review/conversation", "op-gql-result-field", {
    body: "r",
  });
  assert.equal(result.status, 502);
  assert.equal((await parseJson(result)).code, "outcome-unknown");
  assert.equal((await lookup("op-gql-result-field")).status, "unknown");
  assert.equal(loadOutbox("octo/smoke", 1, server.stateDirectory), null);

  const refused = await sendWrite("POST", "review/conversation", "op-gql-own-field", { body: "s" });
  assert.notEqual(refused.status, 200);
  assert.equal((await lookup("op-gql-own-field")).status, "refused");
});

void test("GraphQL 200 without the mutation's payload is not acceptance: it settles unknown and is never queued", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  server.gh.respondWhen("addComment(", JSON.stringify({ data: { addComment: null } }));

  const res = await sendWrite("POST", "review/conversation", "op-gql-empty", { body: "z" });
  assert.equal(res.status, 502);
  assert.equal((await parseJson(res)).code, "outcome-unknown");
  assert.equal((await lookup("op-gql-empty")).status, "unknown");
  assert.equal(loadOutbox("octo/smoke", 1, server.stateDirectory), null);
});

void test("injected fetch rejecting with DNS or ECONNREFUSED after hand-over settles unknown and never queues", async (t) => {
  const stateDir = tmpDir(t, "purr-injected-fetch-state-");
  const cacheDir = tmpDir(t, "purr-injected-fetch-cache-");
  withEnv(t, { PURR_STATE_DIR: stateDir, PURR_CACHE_DIR: cacheDir, PURR_GC: "0" });

  const cloneDir = initRepo(t, "purr-injected-fetch-repo-");
  const { oid: baseOid } = commitFile(cloneDir, "a.ts", "1\n", "base");
  const { oid: headOid } = commitFile(cloneDir, "a.ts", "2\n", "head");
  execFileSync("git", ["-C", cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`]);
  execFileSync("git", ["-C", cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`]);
  writeStateFile(stateDir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
    repoPath: cloneDir,
  });

  const account = fakeAccount({ login: "octo", userId: "U_octo" });
  const connectivity = createConnectivity();
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let mode: "ok" | "dns" | "econnrefused" | "accept-then-dns-ack" = "ok";
  let handovers = 0;

  const injectedFetch: typeof fetch = async (
    _input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const bodyText = typeof init?.body === "string" ? init.body : "";
    if (bodyText.includes("addComment(")) {
      handovers += 1;
      if (mode === "dns") {
        const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), {
          code: "ENOTFOUND",
        });
        throw new TypeError("fetch failed", { cause });
      }
      if (mode === "econnrefused") {
        const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
          code: "ECONNREFUSED",
        });
        throw new TypeError("fetch failed", { cause });
      }
      if (mode === "accept-then-dns-ack") {
        return new Response(
          JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "CC1" } } } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    if (
      mode === "accept-then-dns-ack" &&
      (bodyText.includes("reviewThreads(") || bodyText.includes("PurrPullRequestStatus"))
    ) {
      const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), {
        code: "ENOTFOUND",
      });
      throw new TypeError("fetch failed", { cause });
    }
    if (bodyText.includes("PurrPullRequest(")) {
      return new Response(
        rawPrResponse({
          id: "PR_smoke1",
          number: 1,
          title: "PR 1",
          body: "",
          url: "https://github.com/octo/smoke/pull/1",
          author: { login: "author" },
          baseRefName: "main",
          headRefName: "feature",
          headRefOid: headOid,
          isDraft: false,
          state: "OPEN",
          commits: [{ oid: headOid, headline: "head" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (bodyText.includes("viewer { id login }")) {
      return new Response(
        JSON.stringify({
          data: {
            viewer: { id: "U_octo", login: "octo" },
            repository: { pullRequest: { reviews: { nodes: [] } } },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (bodyText.includes("reviews(states:[PENDING]")) {
      return new Response(emptyPending, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (bodyText.includes("reviewThreads(")) {
      return new Response(emptyConn("reviewThreads"), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (bodyText.includes("comments(first:")) {
      return new Response(emptyConn("comments"), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (bodyText.includes("timelineItems(")) {
      return new Response(emptyConn("timelineItems"), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ data: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const httpTransport = fetchGitHubTransport({
    isCurrent: (l) => account.isCurrent(l),
    fetch: injectedFetch,
    version: "test",
  });
  const github = createGitHub({ http: httpTransport, account, connectivity, scope });
  const identities = createIdentityContexts({ default: { account, github, scope } });

  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github,
    account,
    connectivity,
    identities,
    owners: createPrOwners(),
  });
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;
  const pr = `${base}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }) })}`;

  const sessRes = await fetch(`${pr}/session`);
  assert.equal(sessRes.status, 200);
  const epoch = epochFrom(await parseJson(sessRes));

  const postConv = (opId: string) =>
    fetch(`${pr}/review/conversation?op=${opId}&epoch=${epoch}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": account.revision() },
      body: JSON.stringify({ body: `msg-${opId}` }),
    });

  // 1) DNS failure after hand-over -> unknown, never queued.
  mode = "dns";
  const dnsRes = await postConv("op-dns");
  assert.equal(handovers, 1);
  assert.equal(dnsRes.status, 502);
  assert.equal((await parseJson(dnsRes)).code, "outcome-unknown");
  assert.equal(
    (await parseJson(await fetch(`${pr}/review/ops/op-dns?epoch=${epoch}`))).status,
    "unknown",
  );
  assert.equal(loadOutbox("octo/smoke", 1, stateDir), null);

  // Restore online so next request reaches fetchImpl.
  connectivity.reportGitHubSuccess();

  // 2) ECONNREFUSED after hand-over -> unknown, never queued.
  mode = "econnrefused";
  const refusedRes = await postConv("op-econnrefused");
  assert.equal(handovers, 2);
  assert.equal(refusedRes.status, 502);
  assert.equal((await parseJson(refusedRes)).code, "outcome-unknown");
  assert.equal(
    (await parseJson(await fetch(`${pr}/review/ops/op-econnrefused?epoch=${epoch}`))).status,
    "unknown",
  );
  assert.equal(loadOutbox("octo/smoke", 1, stateDir), null);

  connectivity.reportGitHubSuccess();

  // 3) Accepted mutation followed by DNS failure on acknowledgement/review read -> committed, never queued.
  mode = "accept-then-dns-ack";
  const ackFailRes = await postConv("op-accept-dns-ack");
  assert.equal(handovers, 3);
  assert.equal(ackFailRes.status, 200);
  const ackFailBody = await parseJson(ackFailRes);
  assert.equal(ackFailBody.writeUnconfirmed, true);
  assert.notEqual(receiptIn(ackFailBody).queued, true);
  assert.equal(
    (await parseJson(await fetch(`${pr}/review/ops/op-accept-dns-ack?epoch=${epoch}`))).status,
    "committed",
  );
  assert.equal(loadOutbox("octo/smoke", 1, stateDir), null);
});

void test("a committed id the registry evicted is answered from its receipt at the same epoch, and never run again", async (t) => {
  const owners = createPrOwners();
  const { headOid, sendWrite, lookup } = await setupPr(t, { owners });
  const mark = { path: "a.ts", reviewed: true, expectedHead: headOid, mode: "shown" };
  const first = await sendWrite("POST", "reviewed", "op-evicted", mark);
  assert.equal(first.status, 200, await first.clone().text());
  const { committed } = await parseJson(first);
  const ledger = owners.forHost("github.com").get("octo/smoke", 1);
  assert.ok(ledger);

  // Past the registry's age, a full registry evicts the settled id on the next registration. The
  // registry reads the system clock, which only Bun's own clock control moves.
  const runner = "bun:test";
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Bun's test module, untyped here
  const { setSystemTime } = (await import(runner)) as { setSystemTime: (at?: Date) => void };
  setSystemTime(new Date(Date.now() + 11 * 60 * 1000));
  t.after(() => setSystemTime());
  for (let i = 0; ledger.ops.peek("op-evicted")?.status === "committed"; i++) {
    ledger.ops.register(`filler-${i}`);
    ledger.ops.commit(`filler-${i}`, { committed: 0 });
  }

  assert.deepEqual(await lookup("op-evicted"), { status: "committed", receipt: { committed } });
  const again = await sendWrite("POST", "reviewed", "op-evicted", mark);
  assert.equal(again.status, 409);
  assert.equal((await parseJson(again)).code, "outcome-unknown");
});

void test("an id the registry let go is never run again, however many ids pass through", async (t) => {
  // The smallest registry: every settled id is evicted as soon as two more arrive.
  const owners = createPrOwners({ operations: { limit: 2, maxAgeMs: 0 } });
  const { server, sendWrite, lookup } = await setupPr(t, { owners });
  let posts = 0;
  server.gh.respondAlways("addComment(", () => {
    posts += 1;
    return JSON.stringify({
      data: { addComment: { commentEdge: { node: { id: `CC${posts}` } } } },
    });
  });
  const start = Date.now();
  const posted = newOperationId(start);
  const late = newOperationId(start + 1);
  const first = await sendWrite("POST", "review/conversation", posted, { body: "once" });
  assert.equal(first.status, 200, await first.clone().text());
  // A lookup that finds nothing refuses its id, so the request it stands for never runs.
  assert.equal((await lookup(late)).status, "refused");
  for (let i = 0; i < 6; i++) {
    const res = await sendWrite("POST", "review/conversation", newOperationId(start + 10 + i), {
      body: `filler ${i}`,
    });
    assert.equal(res.status, 200);
  }
  assert.equal(posts, 7);

  const again = await sendWrite("POST", "review/conversation", posted, { body: "once" });
  assert.equal(again.status, 409);
  assert.equal((await parseJson(again)).code, "outcome-unknown");
  const delayed = await sendWrite("POST", "review/conversation", late, { body: "late" });
  assert.equal(delayed.status, 409);
  assert.equal((await parseJson(delayed)).code, "outcome-unknown");
  assert.equal(posts, 7, "neither id was posted again");
  // Neither is said not to have run: unknown.
  assert.equal((await lookup(late)).status, "unknown");
  assert.equal((await lookup(posted)).status, "unknown");
});

void test("an id issued ahead of the server's clock is refused unsent, and moves no fence", async (t) => {
  const owners = createPrOwners({ operations: { limit: 2, maxAgeMs: 0 } });
  const { server, sendWrite } = await setupPr(t, { owners });
  let posts = 0;
  server.gh.respondAlways("addComment(", () => {
    posts += 1;
    return JSON.stringify({
      data: { addComment: { commentEdge: { node: { id: `CC${posts}` } } } },
    });
  });
  const ahead = await sendWrite(
    "POST",
    "review/conversation",
    newOperationId(Date.now() + 60 * 60 * 1000),
    { body: "from the future" },
  );
  assert.equal(ahead.status, 409);
  assert.equal((await parseJson(ahead)).code, "op_issued_ahead");
  assert.equal(posts, 0, "nothing was sent");
  for (let i = 0; i < 4; i++) {
    const res = await sendWrite("POST", "review/conversation", newOperationId(), {
      body: `write ${i}`,
    });
    assert.equal(res.status, 200, await res.clone().text());
  }
  assert.equal(posts, 4);
});

void test("a submit counts as committed only once GitHub accepts the submit itself", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  let submits = 0;
  server.gh.respondAlways("submitPullRequestReview(", () => {
    submits += 1;
    return JSON.stringify({
      data: null,
      errors: [
        {
          message:
            "Could not comment for pull request review. You need to leave a comment indicating the requested changes.",
        },
      ],
    });
  });
  // GitHub starts no pending review: nothing to submit, and nothing is submitted.
  server.gh.respondWhen(
    "addPullRequestReview(",
    JSON.stringify({ data: { addPullRequestReview: { pullRequestReview: null } } }),
  );
  const none = await sendWrite("POST", "review/submit", "op-submit-none", {
    event: "COMMENT",
    body: "",
  });
  assert.notEqual(none.status, 200);
  assert.notEqual((await parseJson(none)).code, "outcome-unknown");
  assert.equal(submits, 0);
  assert.equal((await lookup("op-submit-none")).status, "refused");

  // A pending review is started, and GitHub refuses the empty submit outright: refused, since
  // starting a pending review is not submitting it.
  server.gh.respondWhen(
    "addPullRequestReview(",
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "REV_2", body: "" } } },
    }),
  );
  const empty = await sendWrite("POST", "review/submit", "op-submit-empty", {
    event: "COMMENT",
    body: "",
  });
  assert.equal(empty.status, 400, await empty.clone().text());
  assert.equal(submits, 1);
  assert.equal((await lookup("op-submit-empty")).status, "refused");
});

void test("a file comment counts as committed only once GitHub accepts the comment itself", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  let threads = 0;
  server.gh.respondAlways("addPullRequestReviewThread(", () => {
    threads += 1;
    return JSON.stringify({
      data: { addPullRequestReviewThread: { thread: { id: `PRRT_${threads}` } } },
    });
  });
  // GitHub starts no usable pending review: the comment is never sent, so it is not committed.
  server.gh.respondWhen(
    "addPullRequestReview(",
    JSON.stringify({ data: { addPullRequestReview: { pullRequestReview: null } } }),
  );
  const res = await sendWrite("POST", "review/comments", "op-file-none", {
    path: "src/a.ts",
    subjectType: "FILE",
    body: "about this file",
    mode: "review",
  });
  assert.notEqual(res.status, 200, await res.clone().text());
  assert.notEqual((await parseJson(res)).code, "outcome-unknown");
  assert.equal(threads, 0, "no thread was added");
  assert.equal((await lookup("op-file-none")).status, "refused");
});

void test("a queued file comment whose replay starts no usable pending review stays queued", async (t) => {
  const { server, sendWrite } = await setupPr(t);
  server.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const queued = await sendWrite("POST", "review/comments", "op-file-queued", {
    path: "a.ts",
    subjectType: "FILE",
    body: "about this file",
    mode: "review",
  });
  assert.equal(queued.status, 200, await queued.clone().text());
  assert.equal(receiptIn(await parseJson(queued)).queued, true);
  let threads = 0;
  server.gh.respondAlways("addPullRequestReviewThread(", () => {
    threads += 1;
    return JSON.stringify({
      data: { addPullRequestReviewThread: { thread: { id: `PRRT_${threads}` } } },
    });
  });
  let starts = 0;
  server.gh.respondAlways("addPullRequestReview(", () => {
    starts += 1;
    return JSON.stringify({ data: { addPullRequestReview: { pullRequestReview: null } } });
  });
  server.gh.connectivity.reportGitHubSuccess();
  // The replay has run once the entry is no longer queued as it was before it.
  const settled = (): boolean => {
    const entry = loadOutbox("octo/smoke", 1, server.stateDirectory)?.entries[0];
    return starts > 0 && entry?.dispatch !== "maybe-sent";
  };
  for (let i = 0; i < 200 && !settled(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(starts > 0, "the replay ran");
  assert.equal(threads, 0);
  const box = loadOutbox("octo/smoke", 1, server.stateDirectory);
  assert.equal(box?.entries.length, 1, "the entry is kept, never deleted as posted");
});

void test("an outbox discard settles at the removal, whatever the review read after it answers", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  server.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const queue = async (op: string): Promise<string> => {
    const res = await sendWrite("POST", "review/conversation", op, { body: `queued ${op}` });
    assert.equal(res.status, 200, await res.clone().text());
    const entries = loadOutbox("octo/smoke", 1, server.stateDirectory)?.entries ?? [];
    return entries.at(-1)!.id;
  };
  const first = await queue("op-q1");
  const second = await queue("op-q2");
  server.gh.connectivity.reportGitHubSuccess();

  // The read after the removal is refused: the removal stands, and the discard is done.
  server.gh.respondAlways(
    "reviewThreads(",
    "!error:gh: Resource not accessible by integration (HTTP 403)",
  );
  const refusedRead = await sendWrite("POST", "outbox/discard", "op-discard-1", {
    entryIds: [first],
  });
  assert.equal(refusedRead.status, 200, await refusedRead.clone().text());
  const refusedReceipt = receiptIn(await parseJson(refusedRead));
  assert.equal(refusedReceipt.queued, undefined);
  const afterRefused = await lookup("op-discard-1");
  assert.equal(afterRefused.status, "committed");
  assert.deepEqual(receiptIn(afterRefused), refusedReceipt, "the lookup carries its receipt");

  // The read succeeds: a completed deletion is never reported queued, and its answer, a repeat
  // send and its lookup carry the one receipt it recorded.
  server.gh.respondAlways("reviewThreads(", emptyConn("reviewThreads"));
  const res = await sendWrite("POST", "outbox/discard", "op-discard-2", { entryIds: [second] });
  assert.equal(res.status, 200, await res.clone().text());
  const answerBody = await parseJson(res);
  const answered = receiptIn(answerBody);
  assert.equal(answered.queued, undefined);
  assert.equal(answered.outbox, true, "a change of the outbox alone");
  assert.ok(answered.ack, "the removal is acknowledged");
  // The outbox snapshot advances to it: a later review merging the outbox includes it.
  assert.deepEqual(answerBody.outboxStamp, answered.ack);
  const found = await lookup("op-discard-2");
  assert.equal(found.status, "committed");
  assert.deepEqual(receiptIn(found), answered);
  const again = await parseJson(
    await sendWrite("POST", "outbox/discard", "op-discard-2", { entryIds: [second] }),
  );
  assert.equal(again.status, "committed");
  assert.deepEqual(receiptIn(again), answered);
  assert.equal(loadOutbox("octo/smoke", 1, server.stateDirectory)?.entries.length ?? 0, 0);
});

void test("a batch outbox discard that meets an entry being sent removes nothing, and its answer and lookup agree", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  server.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const queue = async (op: string): Promise<string> => {
    const res = await sendWrite("POST", "review/conversation", op, { body: `queued ${op}` });
    assert.equal(res.status, 200, await res.clone().text());
    return (loadOutbox("octo/smoke", 1, server.stateDirectory)?.entries ?? []).at(-1)!.id;
  };
  const queued = await queue("op-q1");
  const sending = await queue("op-q2");
  // Still offline, so no replay posts the queued entry; one is posting the second.
  const box = loadOutbox("octo/smoke", 1, server.stateDirectory)!;
  box.entries.find((entry) => entry.id === sending)!.dispatch = "maybe-sent";
  saveOutbox(box, server.stateDirectory);

  const res = await sendWrite("POST", "outbox/discard", "op-batch", {
    entryIds: [queued, sending],
  });
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal((await parseJson(res)).code, "outbox-sending");
  const ids = (loadOutbox("octo/smoke", 1, server.stateDirectory)?.entries ?? []).map(
    (entry) => entry.id,
  );
  assert.deepEqual(ids, [queued, sending], "nothing is removed");
  assert.equal((await lookup("op-batch")).status, "refused");
  const again = await sendWrite("POST", "outbox/discard", "op-batch", {
    entryIds: [queued, sending],
  });
  assert.notEqual((await parseJson(again)).code, "outcome-unknown");
});

void test("an outbox discard of an unreadable outbox is refused and removes nothing", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  server.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const res = await sendWrite("POST", "review/conversation", "op-q1", { body: "queued" });
  assert.equal(res.status, 200, await res.clone().text());
  const id = loadOutbox("octo/smoke", 1, server.stateDirectory)!.entries[0]!.id;
  const file = outboxFile(server.stateDirectory, "octo/smoke", 1);
  writeFileSync(file, "{ not json");

  const discard = await sendWrite("POST", "outbox/discard", "op-unreadable", { entryIds: [id] });
  assert.notEqual(discard.status, 200);
  assert.equal((await lookup("op-unreadable")).status, "refused");
  assert.equal(readFileSync(file, "utf8"), "{ not json", "the file is left as it was");
});

void test("an outbox discard of a file that is JSON but no outbox is refused and touches nothing", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  server.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const res = await sendWrite("POST", "review/conversation", "op-q1", { body: "queued" });
  assert.equal(res.status, 200, await res.clone().text());
  const id = loadOutbox("octo/smoke", 1, server.stateDirectory)!.entries[0]!.id;
  const file = outboxFile(server.stateDirectory, "octo/smoke", 1);
  const invalid = JSON.stringify({ repo: "octo/smoke", number: 1, entries: "not a list" });
  writeFileSync(file, invalid);

  const discard = await sendWrite("POST", "outbox/discard", "op-invalid", { entryIds: [id] });
  assert.notEqual(discard.status, 200);
  assert.equal((await lookup("op-invalid")).status, "refused");
  assert.equal(readFileSync(file, "utf8"), invalid);
});

void test("an outbox discard of an entry whose change id is no string is refused and touches nothing", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  server.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const res = await sendWrite("POST", "review/conversation", "op-q1", { body: "queued" });
  assert.equal(res.status, 200, await res.clone().text());
  const file = outboxFile(server.stateDirectory, "octo/smoke", 1);
  const id = loadOutbox("octo/smoke", 1, server.stateDirectory)!.entries[0]!.id;
  const invalid = readFileSync(file, "utf8").replace(
    /"changeId": ("[^"]*")/,
    '"changeId": { "id": $1 }',
  );
  assert.notEqual(invalid, readFileSync(file, "utf8"));
  writeFileSync(file, invalid);

  const discard = await sendWrite("POST", "outbox/discard", "op-object", { entryIds: [id] });
  assert.notEqual(discard.status, 200);
  assert.equal((await lookup("op-object")).status, "refused");
  assert.equal(readFileSync(file, "utf8"), invalid);
});

void test("a comment queued onto an outbox holding an entry purr never writes is refused and keeps every entry", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  server.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  for (const op of ["op-q1", "op-q2"]) {
    const res = await sendWrite("POST", "review/conversation", op, { body: `queued ${op}` });
    assert.equal(res.status, 200, await res.clone().text());
  }
  const file = outboxFile(server.stateDirectory, "octo/smoke", 1);
  const invalid = readFileSync(file, "utf8").replace(
    /"changeId": ("[^"]*")/,
    '"changeId": { "id": $1 }',
  );
  assert.notEqual(invalid, readFileSync(file, "utf8"));
  writeFileSync(file, invalid);

  const third = await sendWrite("POST", "review/conversation", "op-q3", { body: "queued op-q3" });
  assert.equal(third.status, 409);
  assert.equal((await parseJson(third)).code, "outbox-unreadable");
  assert.equal((await lookup("op-q3")).status, "refused");
  assert.equal(readFileSync(file, "utf8"), invalid);
});

void test("an outbox discard whose removal cannot be saved answers outcome-unknown, as its lookup does", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  server.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  for (const op of ["op-q1", "op-q2"]) {
    const res = await sendWrite("POST", "review/conversation", op, { body: `queued ${op}` });
    assert.equal(res.status, 200, await res.clone().text());
  }
  const id = loadOutbox("octo/smoke", 1, server.stateDirectory)!.entries[0]!.id;
  const dir = dirname(outboxFile(server.stateDirectory, "octo/smoke", 1));
  chmodSync(dir, 0o500);
  try {
    const discard = await sendWrite("POST", "outbox/discard", "op-unsaved", { entryIds: [id] });
    assert.equal((await parseJson(discard)).code, "outcome-unknown");
    assert.equal((await lookup("op-unsaved")).status, "unknown");
  } finally {
    chmodSync(dir, 0o700);
  }
});

void test("a queued comment edit or delete whose save fails answers outcome-unknown, as its lookup does", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  server.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const res = await sendWrite("POST", "review/conversation", "op-q1", { body: "queued" });
  assert.equal(res.status, 200, await res.clone().text());
  const id = `local:${loadOutbox("octo/smoke", 1, server.stateDirectory)!.entries[0]!.id}`;
  const dir = dirname(outboxFile(server.stateDirectory, "octo/smoke", 1));
  chmodSync(dir, 0o500);
  try {
    const edit = await sendWrite("PATCH", "review/conversation", "op-edit", { id, body: "new" });
    assert.equal((await parseJson(edit)).code, "outcome-unknown");
    assert.equal((await lookup("op-edit")).status, "unknown");
    const remove = await sendWrite("DELETE", "review/conversation", "op-delete", { id });
    assert.equal((await parseJson(remove)).code, "outcome-unknown");
    assert.equal((await lookup("op-delete")).status, "unknown");
  } finally {
    chmodSync(dir, 0o700);
  }
});

void test("late POST arriving after lookup is refused with zero GitHub calls", async (t) => {
  const { server, sendWrite, lookup } = await setupPr(t);
  let mutationCalls = 0;
  server.gh.respondWhen("addComment(", () => {
    mutationCalls += 1;
    return JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "CC1" } } } } });
  });

  // Lookup runs first while the POST is delayed.
  assert.equal((await lookup("op-late")).status, "refused");

  // Delayed POST arrives afterward -> 409 refused, zero GitHub calls.
  const late = await sendWrite("POST", "review/conversation", "op-late", { body: "delayed" });
  assert.equal(late.status, 409);
  assert.equal((await parseJson(late)).code, "refused");
  assert.equal(mutationCalls, 0);
});

void test("write admission stays held after client disconnect until the handler finishes", async (t) => {
  const owners = createPrOwners();
  const { server, account, epoch, lookup } = await setupPr(t, { owners });

  const gated = server.gh.respondWhenGated(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "CC1" } } } } }),
  );

  const url = new URL(`${server.pr}/review/conversation?op=op-disconnect&epoch=${epoch}`);
  const req = http.request({
    method: "POST",
    hostname: url.hostname,
    port: url.port,
    path: `${url.pathname}${url.search}`,
    headers: {
      "content-type": "application/json",
      "x-purr-account": account.revision(),
      [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL,
    },
  });
  req.on("error", () => {});
  req.end(JSON.stringify({ body: "mid-flight disconnect" }));

  await gated.reached();

  // Client disconnects mid-write while the GitHub call is still running.
  req.destroy();
  await new Promise((r) => setTimeout(r, 40));

  // Starting a release MUST wait while the handler is still running.
  let released = false;
  const releasePromise = owners.release(githubKey("octo/smoke#1")).then(() => {
    released = true;
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    released,
    false,
    "release must wait until write handler finishes even after client disconnect",
  );
  assert.equal((await lookup("op-disconnect")).status, "unknown-owner"); // closing ledger is not returned by owners.get

  // Release the gated GitHub call: handler finishes, admission ends, owners.release resolves!
  gated.release();
  await releasePromise;
  assert.equal(released, true);
});
