// Writes bound to the session's identity (multi-account core, spec §8.3): a write is admitted
// only against the bound identity's account and revision, runs through that identity's
// admitted client, and is never re-routed: a session of another identity never serves it.
// Production binds every PR to "default"; these tests bind through the test hook.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import {
  boxJson,
  mergeBody,
  respondAsyncMerged,
  STACK_ONE_BEHIND,
  stackBox,
  stackPin,
} from "./helpers/mergeRouteFixture.ts";
import { BINDING_INCARNATION_HEADER, REBOUND_TEXT } from "@purr/api-types";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { SignedOutError } from "../src/account/account.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { addEntry, loadOutbox } from "../src/outbox.ts";
import { identitiesOf, outboxStoreFor, sessionIdentitiesOf, sessionsOf } from "../src/server.ts";
import {
  answerBuildAs,
  answerReviews,
  eventually,
  pullRequest,
} from "./helpers/multiAccountServer.ts";

const hubot = { login: "hubot", userId: "U_hubot" };
const asHubot = { userId: hubot.userId };

// oxlint-disable-next-line no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const jsonOf = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const queryOf = (request: FakeRecordedRequest): string => JSON.stringify(request.body ?? "");

/** A GraphQL mutation or a REST write: anything that changes GitHub. */
const isMutation = (request: FakeRecordedRequest): boolean =>
  request.endpoint === "graphql"
    ? /\bmutation\b/.test(queryOf(request))
    : request.method !== "GET" && request.method !== "HEAD";

const emptyPage = { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] };

/** A FILE comment's mutations: the pending review it starts, then its thread. */
const answerCommentMutations = (gh: FakeGitHub): void => {
  gh.respondAlways(
    "addPullRequestReview(",
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_1", body: "" } } },
    }),
  );
  gh.respondAlways(
    "addPullRequestReviewThread",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_1" } } } }),
  );
};

/** The poller's status read of the PR at `headOid`, with no checks of its own. */
const statusAnswer = (headOid: string): string =>
  rawPrResponse({
    id: "PR_smoke1",
    number: 1,
    headRefOid: headOid,
    updatedAt: "2026-09-01T00:09:00Z",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    reviews: [],
    assignees: [],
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
  });

/** A server whose PR session is open and bound to hubot. */
const start = async (t: TestContext, prefix: string) => {
  const root = initRepo(t, prefix);
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const gh: FakeGitHub = fakeGitHub(t, { others: [hubot] });
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });
  answerReviews(gh);
  const hook = sessionIdentitiesOf(started.server);
  const identities = identitiesOf(started.server);
  assert.ok(hook && identities, "the server registers its identities and bindings");
  await hook.rebind(started.ref, asHubot);
  const hubotCtx = identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  const opened = await fetch(`${started.pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());
  await gh.idle();
  return { ...started, hook, identities, hubotCtx, head };
};

const send = (
  url: string,
  revision: string,
  body: unknown,
  method: "POST" | "PATCH" = "POST",
): Promise<Response> =>
  fetch(url, {
    method,
    headers: { "Content-Type": "application/json", "X-Purr-Account": revision },
    body: JSON.stringify(body),
  });

const FILE_COMMENT = { subjectType: "FILE", path: "file.txt", body: "draft", mode: "review" };

const codeOf = async (res: Response): Promise<string | undefined> =>
  (await jsonOf<{ code?: string }>(res)).code;

void test("a write to a bound session posts as its identity", async (t) => {
  const { pr, gh, hubotCtx } = await start(t, "purr-writes-comment-");
  answerCommentMutations(gh);
  const res = await send(`${pr}/review/comments`, hubotCtx.account.revision(), FILE_COMMENT);
  assert.equal(res.status, 200, await res.clone().text());
  const mutations = gh.requests().filter(isMutation);
  assert.ok(mutations.length > 0, "the comment was posted");
  assert.deepEqual(
    mutations.map((r) => r.login),
    mutations.map(() => hubot.login),
    "every mutation went as hubot",
  );
});

void test("a merge of a bound session posts as its identity", async (t) => {
  const { pr, gh, head, hubotCtx } = await start(t, "purr-writes-merge-");
  gh.respondAlways("viewerMergeHeadlineText", boxJson(head.oid));
  respondAsyncMerged(gh, head.oid);
  gh.respondAlways("PurrPullRequestStatus", statusAnswer(head.oid));
  const res = await send(`${pr}/merge`, hubotCtx.account.revision(), mergeBody(head.oid));
  assert.equal(res.status, 200, await res.clone().text());
  const merges = gh.requests().filter((r) => r.method === "PUT" && r.path.endsWith("/merge-async"));
  assert.deepEqual(
    merges.map((r) => r.login),
    [hubot.login],
    "the merge went as hubot",
  );
});

void test("a write carrying the default identity's revision is refused and sends nothing", async (t) => {
  const { pr, gh } = await start(t, "purr-writes-default-revision-");
  answerCommentMutations(gh);
  const res = await send(`${pr}/review/comments`, gh.account.revision(), FILE_COMMENT);
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "account-changed");
  assert.deepEqual(gh.requests().filter(isMutation), [], "nothing was posted as either login");
});

void test("a write naming a binding incarnation its PR no longer has is refused as rebound and sends nothing", async (t) => {
  const { pr, gh, ref, hook, hubotCtx, head } = await start(t, "purr-writes-rebound-");
  answerCommentMutations(gh);
  const ended = hook.incarnationOf(ref)?.incarnation;
  assert.ok(ended);
  // Rebound away and back: the same identity and revision, under a new incarnation.
  await hook.rebind(ref, { userId: "U_octocat" });
  await hook.rebind(ref, asHubot);
  const live = hook.incarnationOf(ref)?.incarnation;
  assert.ok(live && live !== ended);
  const before = gh.requests().length;
  const refused = await fetch(`${pr}/review/comments?op=op-rebound&epoch=1`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": hubotCtx.account.revision(),
      [BINDING_INCARNATION_HEADER]: ended,
    },
    body: JSON.stringify(FILE_COMMENT),
  });
  assert.equal(refused.status, 409, await refused.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const body = (await refused.json()) as { code?: string; error?: string };
  assert.equal(body.code, "rebound");
  assert.equal(body.error, REBOUND_TEXT);
  assert.equal(refused.headers.get(BINDING_INCARNATION_HEADER), live, "stamped with the live one");
  assert.deepEqual(gh.requests().slice(before).filter(isMutation), [], "nothing was posted");
  // Nothing was registered under its operation id either.
  const op = await fetch(`${pr}/review/ops/op-rebound?epoch=1`);
  assert.equal(op.status, 200, await op.clone().text());
  assert.notEqual((await jsonOf<{ status: string }>(op)).status, "committed");
  // Named under the live incarnation, the same write is admitted (its session built again).
  answerBuildAs(gh, 1, head.oid, hubot.login);
  const admitted = await fetch(`${pr}/review/comments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": hubotCtx.account.revision(),
      [BINDING_INCARNATION_HEADER]: live,
    },
    body: JSON.stringify(FILE_COMMENT),
  });
  assert.equal(admitted.status, 200, await admitted.clone().text());
  assert.ok(gh.requests().slice(before).some(isMutation), "the comment was posted");
});

void test("an Undo naming a binding incarnation its PR no longer has is refused as rebound and changes nothing", async (t) => {
  const { pr, gh, ref, hook, hubotCtx, head, server } = await start(t, "purr-writes-undo-rebound-");
  gh.respondAlways(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { clientMutationId: null } } }),
  );
  const ended = hook.incarnationOf(ref)?.incarnation;
  assert.ok(ended);
  const write = (path: string, incarnation: string, body: unknown): Promise<Response> =>
    fetch(`${pr}/${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Purr-Account": hubotCtx.account.revision(),
        [BINDING_INCARNATION_HEADER]: incarnation,
      },
      body: JSON.stringify(body),
    });
  const checked = await write("reviewed", ended, {
    path: "file.txt",
    commit: "head",
    reviewed: true,
    expectedHead: head.oid,
    mode: "shown",
  });
  assert.equal(checked.status, 200, await checked.clone().text());
  // Rebound away and back: the same identity and revision, under a new incarnation.
  await hook.rebind(ref, { userId: "U_octocat" });
  await hook.rebind(ref, asHubot);
  const live = hook.incarnationOf(ref)?.incarnation;
  assert.ok(live && live !== ended);
  answerBuildAs(gh, 1, head.oid, hubot.login);
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const records = (): unknown[] => {
    const state = sessionsOf(server)?.peek?.(ref)?.state;
    return [...(state?.marks ?? []), ...(state?.acks ?? [])];
  };
  const before = structuredClone(records());
  assert.ok(before.length > 0, "the check is recorded");
  const refused = await write("review/undo", ended, { mode: "shown" });
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal(await codeOf(refused), "rebound");
  assert.deepEqual(records(), before, "the check still stands");
  // Named under the live incarnation, the same Undo is admitted.
  const admitted = await write("review/undo", live, { mode: "shown" });
  assert.equal(admitted.status, 200, await admitted.clone().text());
  assert.equal((await jsonOf<{ undone: boolean }>(admitted)).undone, true);
});

void test("responses for a bound session carry its identity's revision", async (t) => {
  const { pr, gh, hubotCtx } = await start(t, "purr-writes-stamp-");
  assert.notEqual(hubotCtx.account.revision(), gh.account.revision());
  const res = await fetch(`${pr}/review`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get("x-purr-account"), hubotCtx.account.revision());
  // A global route stays on the default identity.
  const boot = await fetch(new URL("/api/storage", pr));
  assert.equal(boot.headers.get("x-purr-account"), gh.account.revision());
});

void test("a write is never served by another identity's session than it was admitted for", async (t) => {
  const { pr, gh, ref, hook, head } = await start(t, "purr-writes-race-");
  answerCommentMutations(gh);
  // The race's outcome: the binding moved to the default, the open session is still hubot's.
  // The write's open drops hubot's session and builds the default's.
  hook.bind(ref, { userId: "U_octocat" });
  answerBuildAs(gh, 1, head.oid, "octocat");
  const res = await send(`${pr}/review/comments`, gh.account.revision(), FILE_COMMENT);
  assert.equal(res.status, 200, await res.clone().text());
  const mutations = gh.requests().filter(isMutation);
  assert.ok(mutations.length > 0, "the comment was posted");
  assert.deepEqual(
    mutations.map((r) => r.login),
    mutations.map(() => "octocat"),
    "every mutation went as the identity it was admitted for",
  );
});

void test("a route bound to a removed user is re-routed to the default identity, and a write with its revision is refused", async (t) => {
  const { pr, gh, head, hubotCtx } = await start(t, "purr-writes-removed-");
  const revision = hubotCtx.account.revision();
  await gh.account.removeIdentity(hubot.userId);
  answerBuildAs(gh, 1, head.oid, "octocat");
  const read = await fetch(`${pr}/review`);
  assert.equal(read.status, 200, await read.clone().text());
  assert.equal(read.headers.get("x-purr-account"), gh.account.revision(), "stamped as the default");
  answerCommentMutations(gh);
  const write = await send(`${pr}/review/comments`, revision, FILE_COMMENT);
  assert.equal(write.status, 409, await write.clone().text());
  assert.equal(await codeOf(write), "account-changed");
  assert.deepEqual(gh.requests().filter(isMutation), [], "nothing was posted");
});

void test("a request in flight when its identity is removed answers account-changed", async (t) => {
  const { pr, gh, hubotCtx } = await start(t, "purr-writes-inflight-");
  const gate = gh.respondWhenGated(
    "reviewThreads(first:50",
    pullRequest({ reviewThreads: emptyPage }),
    { as: hubot.login },
  );
  const read = fetch(`${pr}/review?refresh=1`);
  await gate.reached();
  await gh.account.removeIdentity(hubot.userId);
  await assert.rejects(hubotCtx.account.lease(), SignedOutError);
  gate.release();
  const res = await read;
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "account-changed");
});

void test("an outbox discard whose identity is removed during the review read after it answers committed", async (t) => {
  const { pr, gh, ref, server, hubotCtx } = await start(t, "purr-writes-discard-removed-");
  const session = sessionsOf(server)?.peek?.(ref);
  assert.ok(session);
  const store = outboxStoreFor(session);
  const queued = addEntry(
    session.repo,
    session.pr.number,
    session.pr.id,
    { kind: "conversation", body: "queued comment" },
    { host: "github.com", userId: hubot.userId, login: hubot.login },
    store,
  );
  const gate = gh.respondWhenGated(
    "reviewThreads(first:50",
    pullRequest({ reviewThreads: emptyPage }),
    { as: hubot.login },
  );
  const write = send(`${pr}/outbox/discard?op=op-discard&epoch=1`, hubotCtx.account.revision(), {
    entryIds: [queued.id],
  });
  await gate.reached();
  await gh.account.removeIdentity(hubot.userId);
  gate.release();
  const res = await write;
  assert.equal(res.status, 200, await res.clone().text());
  const answer = await jsonOf<{ status?: string; receipt?: unknown; threads?: unknown }>(res);
  assert.equal(answer.status, "committed", "answered as its operation id recorded it");
  assert.equal(answer.threads, undefined, "nothing read as the removed identity");
  const lookup = await jsonOf<{ status: string; receipt?: unknown }>(
    await fetch(`${pr}/review/ops/op-discard?epoch=1`),
  );
  assert.equal(lookup.status, "committed");
  assert.deepEqual(answer.receipt, lookup.receipt, "the answer and the lookup agree");
  assert.equal(loadOutbox(session.repo, session.pr.number, store), null, "the entry is gone");
});

void test("a comment accepted offline for a bound session is owned by its identity", async (t) => {
  const { pr, gh, ref, server, hubotCtx } = await start(t, "purr-writes-offline-");
  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  const res = await send(`${pr}/review/comments`, hubotCtx.account.revision(), FILE_COMMENT);
  assert.equal(res.status, 200, await res.clone().text());
  const session = sessionsOf(server)?.peek?.(ref);
  assert.ok(session);
  const stored = loadOutbox(session.repo, session.pr.number, outboxStoreFor(session));
  assert.deepEqual(
    stored?.entries.map((e) => e.owner?.userId),
    [hubot.userId],
    "the entry is hubot's",
  );
});

void test("adopting legacy outbox entries in a bound session assigns its identity and replays them as it", async (t) => {
  const { pr, ref, gh, server, hubotCtx } = await start(t, "purr-writes-adopt-");
  const session = sessionsOf(server)?.peek?.(ref);
  assert.ok(session);
  const store = outboxStoreFor(session);
  const legacy = addEntry(
    session.repo,
    session.pr.number,
    session.pr.id,
    { kind: "conversation", body: "legacy comment" },
    undefined,
    store,
  );
  // The replay the adoption starts is held at its post, so the adopted entry is still queued.
  const post = gh.respondWhenGated(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C" } } } } }),
  );
  const res = await send(`${pr}/outbox/adopt`, hubotCtx.account.revision(), {
    entryIds: [legacy.id],
  });
  assert.equal(res.status, 200, await res.clone().text());
  await post.reached();
  const owner = loadOutbox(session.repo, session.pr.number, store)?.entries.find(
    (e) => e.id === legacy.id,
  )?.owner;
  assert.deepEqual(owner, { host: "github.com", userId: hubot.userId, login: hubot.login });
  post.release();
  await eventually(
    () => loadOutbox(session.repo, session.pr.number, store) === null,
    "the entry to be sent",
  );
  assert.deepEqual(
    gh
      .requests()
      .filter((r) => queryOf(r).includes("addComment("))
      .map((r) => r.login),
    [hubot.login],
    "as hubot",
  );
});

void test("a description edit of a bound session is stamped against its identity's generation", async (t) => {
  const { pr, gh, hubotCtx } = await start(t, "purr-writes-description-");
  // Two accounts at different generations: comparing across them fails.
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  assert.notEqual(gh.account.generation(), hubotCtx.account.generation());
  gh.respondAlways("PullRequestBody", JSON.stringify({ data: { node: { body: "old" } } }));
  gh.respondWhen(
    "updatePullRequest",
    JSON.stringify({ data: { updatePullRequest: { pullRequest: { id: "PR_smoke1" } } } }),
  );
  const res = await send(
    `${pr}/review/description`,
    hubotCtx.account.revision(),
    { body: "new", base: "old" },
    "PATCH",
  );
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await jsonOf<{ body: string }>(res)).body, "new");
});

void test("a reviewer write whose binding moves after admission is stamped as the identity it was admitted for", async (t) => {
  const { pr, gh, ref, hook, hubotCtx } = await start(t, "purr-writes-checks-stamp-");
  gh.respondWhen("user(login:", JSON.stringify({ data: { user: { id: "U_alice" } } }));
  const gate = gh.respondWhenGated(
    "requestReviews",
    JSON.stringify({ data: { requestReviews: { pullRequest: { id: "PR_smoke1" } } } }),
    { as: hubot.login },
  );
  const write = send(`${pr}/review/reviewers`, hubotCtx.account.revision(), { login: "alice" });
  await gate.reached();
  hook.bind(ref, { userId: "U_octocat" });
  gate.release();
  const res = await write;
  assert.equal(res.status, 200, await res.clone().text());
  assert.ok((await jsonOf<{ ackStamp?: unknown }>(res)).ackStamp, "the write is stamped");
});

void test("a reviewer write whose identity is removed after it posted answers account-changed", async (t) => {
  const { pr, gh, hubotCtx } = await start(t, "purr-writes-checks-removed-");
  gh.respondWhen("user(login:", JSON.stringify({ data: { user: { id: "U_alice" } } }));
  const gate = gh.respondWhenGated(
    "requestReviews",
    JSON.stringify({ data: { requestReviews: { pullRequest: { id: "PR_smoke1" } } } }),
    { as: hubot.login },
  );
  const write = send(`${pr}/review/reviewers`, hubotCtx.account.revision(), { login: "alice" });
  await gate.reached();
  await gh.account.removeIdentity(hubot.userId);
  await assert.rejects(hubotCtx.account.lease(), SignedOutError);
  gate.release();
  const res = await write;
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "account-changed");
});

/** Answers a three-layer rebase cascade and returns its request body. */
const answerStack = (gh: FakeGitHub, headOid: string): { pin: string } => {
  gh.respondAlways("viewerMergeHeadlineText", stackBox(headOid));
  gh.respondAlways("StackLinearity", STACK_ONE_BEHIND);
  gh.respondAlways("PurrPullRequestStatus", statusAnswer("a".repeat(40)));
  gh.respondAlways(
    "query HeadRefOid",
    JSON.stringify({ data: { node: { target: { oid: "9".repeat(40) } } } }),
  );
  return { pin: stackPin(headOid) };
};

const UPDATE_BRANCH_ANSWER = JSON.stringify({
  data: { updatePullRequestBranch: { clientMutationId: null } },
});

const isUpdateBranch = (r: FakeRecordedRequest): boolean =>
  queryOf(r).includes("updatePullRequestBranch");

void test("a stack rebase whose binding moves mid-cascade keeps watching its layers as the identity it was admitted for", async (t) => {
  const { pr, gh, ref, hook, head, hubotCtx } = await start(t, "purr-writes-cascade-rebind-");
  const body = answerStack(gh, head.oid);
  gh.respondWhen("updatePullRequestBranch", UPDATE_BRANCH_ANSWER);
  // Layer 2's update is held; the binding moves while it is in flight.
  const gate = gh.respondWhenGated("updatePullRequestBranch", UPDATE_BRANCH_ANSWER);
  gh.respondAlways("updatePullRequestBranch", UPDATE_BRANCH_ANSWER);
  const write = send(`${pr}/merge/rebase-stack`, hubotCtx.account.revision(), body);
  await gate.reached();
  hook.bind(ref, { userId: "U_octocat" });
  gate.release();
  const res = await write;
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await jsonOf(res), { rebased: [1, 2, 3] });
  assert.deepEqual(
    gh
      .requests()
      .filter((r) => queryOf(r).includes("query HeadRefOid"))
      .map((r) => r.login),
    [hubot.login, hubot.login],
    "layers 2 and 3 were watched as hubot",
  );
});

void test("a stack rebase whose identity is removed mid-cascade stops with account-changed", async (t) => {
  const { pr, gh, head, hubotCtx } = await start(t, "purr-writes-cascade-removed-");
  const body = answerStack(gh, head.oid);
  gh.respondWhen("updatePullRequestBranch", UPDATE_BRANCH_ANSWER);
  const gate = gh.respondWhenGated("updatePullRequestBranch", UPDATE_BRANCH_ANSWER);
  gh.respondAlways("updatePullRequestBranch", UPDATE_BRANCH_ANSWER);
  const write = send(`${pr}/merge/rebase-stack`, hubotCtx.account.revision(), body);
  await gate.reached();
  await gh.account.removeIdentity(hubot.userId);
  gate.release();
  const res = await write;
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "account-changed");
  assert.equal(gh.requests().filter(isUpdateBranch).length, 2, "layer 3 was never updated");
});

void test("a write for a bound identity whose token was refused is refused as signed out and sends nothing", async (t) => {
  const { pr, gh, hubotCtx } = await start(t, "purr-writes-hubot-signed-out-");
  const revision = hubotCtx.account.revision();
  const lease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  answerCommentMutations(gh);
  const res = await send(`${pr}/review/comments`, revision, FILE_COMMENT);
  // Admission takes hubot's lease, not the default's: the default is still signed in, so
  // this tab's identity needs signing in, not the app.
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "identity-signed-out");
  assert.deepEqual(gh.requests().filter(isMutation), [], "nothing was posted");
});

void test("an error on a bound session's route names its identity", async (t) => {
  const { pr, gh } = await start(t, "purr-writes-error-login-");
  gh.respondAlways(
    "PullRequestBody",
    {
      status: 404,
      body: {
        message: "Not Found",
        errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }],
      },
    },
    { as: hubot.login },
  );
  const res = await fetch(`${pr}/review/description`);
  assert.equal(res.status, 404, await res.clone().text());
  const body = await jsonOf<{ code?: string; login?: string; message?: string }>(res);
  assert.equal(body.code, "not-found-or-inaccessible");
  assert.equal(body.login, hubot.login);
  assert.equal(body.message, "doesn't exist, or @hubot can't see it");
});
