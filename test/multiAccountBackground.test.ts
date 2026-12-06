// Background work runs as each identity (multi-account core, spec §5, §5.1): the poller's
// status and queue reads, merge-operation observations, Viewed pushes and outbox replay go
// out as the identity a PR is bound to. PR 1 is bound to the default identity (octocat) and
// PR 2 to hubot, through the test hook (production binds every PR to "default").

import { test } from "node:test";
import assert from "node:assert/strict";
import { computeChecksRollup } from "../src/checks.ts";
import { join } from "node:path";
import {
  eventually,
  hubot,
  moveHubot,
  queryOf,
  ref2,
  startTwoIdentities as start,
  statusAnswer,
  type TwoIdentities,
} from "./helpers/multiAccountServer.ts";
import { http } from "./helpers/asyncMergeHttp.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { pollerOf } from "../src/server.ts";
import { createMergeOpStore } from "../src/mergeOps.ts";
import { addEntry, loadOutbox } from "../src/outbox.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { AccountChangedError, type Account, type Principal } from "../src/account/account.ts";
import type { StatusCheckRollupItem } from "../src/github.ts";
import type { PrRef } from "../src/sessions.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const jsonOf = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const ref3: PrRef = { owner: "octo", repo: "smoke", number: 3 };

const isStatusRead = (request: FakeRecordedRequest): boolean =>
  queryOf(request).includes("query PurrPullRequestStatus(");

const isQueueRead = (request: FakeRecordedRequest): boolean =>
  queryOf(request).includes("isInMergeQueue");

/** The PR numbers a batched read names. */
const prsOf = (request: FakeRecordedRequest): number[] =>
  [...queryOf(request).matchAll(/pullRequest\(number:(\d+)\)/g)].map((m) => Number(m[1]));

/** One PR's merge-queue answer under alias `q0`: queued, `estimate` seconds from merging. */
const queueAnswer = (estimate: number): string =>
  JSON.stringify({
    data: {
      q0: {
        pullRequest: {
          baseRefName: "main",
          stack: null,
          isInMergeQueue: true,
          mergeQueueEntry: {
            id: `MQE_${estimate}`,
            position: 1,
            state: "QUEUED",
            enqueuedAt: "2026-09-01T00:00:00Z",
            estimatedTimeToMerge: estimate,
          },
          autoMergeRequest: null,
        },
      },
    },
  });

const principalOf = (account: Account): Principal => {
  const state = account.state();
  assert.equal(state.kind, "signed-in");
  return state.principal;
};

void test("an implicit Viewed push for a bound session is sent as its identity", async (t) => {
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "20";
  t.after(() => {
    if (prevDebounce === undefined) delete process.env.PURR_VIEWED_DEBOUNCE_MS;
    else process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });
  const { gh, pr2, head } = await start(t, "purr-bg-viewed-");
  gh.respondAlways("PurrPullRequestStatus", statusAnswer(2, head.oid), { as: hubot.login });
  gh.respondAlways(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { clientMutationId: null } } }),
  );
  const checked = await fetch(`${pr2}/reviewed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: "file.txt",
      commit: "head",
      reviewed: true,
      expectedHead: head.oid,
      mode: "shown",
    }),
  });
  assert.equal(checked.status, 200, await checked.text());
  const pushes = (): FakeRecordedRequest[] =>
    gh.requests().filter((r) => queryOf(r).includes("markFileAsViewed"));
  await eventually(() => pushes().length > 0, "the Viewed push");
  assert.deepEqual(
    pushes().map((r) => r.login),
    [hubot.login],
  );
});

void test("the poller reads a bound PR's status as its identity", async (t) => {
  const { gh, server, head } = await start(t, "purr-bg-status-");
  const poller = pollerOf(server);
  assert.ok(poller);
  gh.respondAlways("PurrPullRequestStatus", statusAnswer(2, head.oid), { as: hubot.login });
  const before = gh.requests().length;
  await poller.pollNow(ref2);
  const reads = gh.requests().slice(before).filter(isStatusRead);
  assert.ok(reads.length > 0, "the poll read the status");
  assert.deepEqual(
    reads.map((r) => r.login),
    reads.map(() => hubot.login),
  );
});

void test("batched queue reads send one batch per identity", async (t) => {
  const { gh, server } = await start(t, "purr-bg-queue-");
  const poller = pollerOf(server);
  assert.ok(poller);
  gh.respondAlways("isInMergeQueue", queueAnswer(60), { as: "octocat" });
  gh.respondAlways("isInMergeQueue", queueAnswer(120), { as: hubot.login });
  gh.respondAlways(
    "query MergeBoxQueue(",
    JSON.stringify({ data: { repository: { mergeQueue: { id: "MQ" } } } }),
  );
  const baseline = poller.statusRecord({ owner: "octo", repo: "smoke", number: 1 })?.value;
  assert.ok(baseline);
  const before = gh.requests().length;
  // A newly watched PR asks for the queue at once.
  poller.touch(ref3, baseline);
  await eventually(
    () => poller.status(ref2).queueEstimateSeconds === 120,
    "PR 2's queue observation",
  );
  const batches = gh
    .requests()
    .slice(before)
    .filter(isQueueRead)
    .map((r) => ({ login: r.login, prs: prsOf(r) }))
    .toSorted((a, b) => String(a.login).localeCompare(String(b.login)));
  assert.deepEqual(batches, [
    { login: hubot.login, prs: [2] },
    { login: "octocat", prs: [1, 3] },
  ]);
  assert.equal(poller.status({ owner: "octo", repo: "smoke", number: 1 }).queueEstimateSeconds, 60);
  // Whether each PR's target has a queue is asked as its identity too.
  await eventually(() => poller.queueTarget(ref2) !== null, "PR 2's queue target");
  assert.deepEqual(
    [
      ...new Set(
        gh
          .requests()
          .slice(before)
          .filter((r) => queryOf(r).includes("query MergeBoxQueue("))
          .map((r) => r.login),
      ),
    ].toSorted((a, b) => String(a).localeCompare(String(b))),
    [hubot.login, "octocat"],
  );
});

void test("a failing identity's queue batch does not stop the other's", async (t) => {
  const { gh, server } = await start(t, "purr-bg-queue-fail-");
  const poller = pollerOf(server);
  assert.ok(poller);
  const ref1 = { owner: "octo", repo: "smoke", number: 1 };
  gh.respondAlways("isInMergeQueue", queueAnswer(60), { as: "octocat" });
  gh.respondAlways(
    "isInMergeQueue",
    { status: 401, body: { message: "Bad credentials" } },
    { as: hubot.login },
  );
  const baseline = poller.statusRecord(ref1)?.value;
  assert.ok(baseline);
  poller.touch(ref3, baseline);
  await eventually(
    () => poller.status(ref1).queueEstimateSeconds === 60,
    "PR 1's queue observation",
  );
  assert.equal(poller.status(ref2).queueEstimateSeconds, undefined, "PR 2's stays unread");
});

void test("a poll answer that settles after its identity changed is not committed", async (t) => {
  const { gh, server, head, hubotCtx } = await start(t, "purr-bg-poll-fence-");
  const poller = pollerOf(server);
  assert.ok(poller);
  const before = poller.status(ref2);
  const gate = gh.respondWhenGated(
    "PurrPullRequestStatus",
    statusAnswer(2, head.oid, "2026-09-02T00:00:00Z"),
    { as: hubot.login },
  );
  const polled = poller.pollNow(ref2).catch(() => {});
  await gate.reached();
  await gh.account.removeIdentity(hubot.userId);
  await assert.rejects(hubotCtx.account.lease());
  gate.release();
  await polled;
  // The retirement forgets what hubot read for PR 2 (PR 4c-2b, Task B3), and the answer still
  // in flight is not committed after it.
  assert.equal(poller.statusRecord(ref2), null, "what hubot read for PR 2 stayed");
  assert.deepEqual(
    poller.status(ref2),
    { ...before, updatedAt: "" },
    "the answer read as hubot is dropped",
  );
});

void test("merge operation observations for a bound PR are read as its identity", async (t) => {
  const { gh, server, head, stateDirectory } = await start(t, "purr-bg-merge-ops-");
  const store = createMergeOpStore(join(stateDirectory, "merge-ops"));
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
    mergeSet: [{ number: 2, nodeId: "PR_smoke2", headOid: head.oid }],
    requested: {
      action: "merge",
      method: "SQUASH",
      sha: head.oid,
      bypass: false,
      deleteBranch: false,
    },
  });
  await store.writeSubmitted("octo/smoke#2", opId, {
    outcome: "accepted",
    httpStatus: 202,
    uuid: "u-hubot",
    origin: "ours",
    detectedAt: now,
  });
  gh.respondAlways(
    "merge-async/u-hubot",
    http("200 OK", { status: "merged", details: { sha: "f".repeat(40) } }),
  );
  gh.respondAlways(
    "query MergeLayers(",
    JSON.stringify({ data: { nodes: [{ number: 2, state: "MERGED" }] } }),
  );

  await server.mergeOps.observe("octo/smoke#2", opId, 10_000);
  await server.mergeOps.enrich("octo/smoke#2", opId, 10_000);

  const logins = (match: string): (string | null)[] =>
    gh
      .requests()
      .filter((r) => r.path.includes(match) || queryOf(r).includes(match))
      .map((r) => r.login);
  assert.ok(logins("merge-async/u-hubot").length > 0, "the result was read");
  assert.deepEqual(
    [...new Set(logins("merge-async/u-hubot"))],
    [hubot.login],
    "the result is read as hubot",
  );
  assert.ok(logins("query MergeLayers(").length > 0, "the layers were read");
  assert.deepEqual(
    [...new Set(logins("query MergeLayers("))],
    [hubot.login],
    "the layers are read as hubot",
  );
});

void test("outbox replay posts each entry as its owner", async (t) => {
  const { gh, hubotCtx } = await start(t, "purr-bg-outbox-");
  const store = storageRoot("state", "github.com");
  addEntry(
    "octo/smoke",
    2,
    "PR_smoke2",
    { kind: "conversation", body: "from octocat" },
    principalOf(gh.account),
    store,
  );
  addEntry(
    "octo/smoke",
    2,
    "PR_smoke2",
    { kind: "conversation", body: "from hubot" },
    principalOf(hubotCtx.account),
    store,
  );
  gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C" } } } } }),
  );

  // A reconnect replays every identity's outbox.
  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  gh.connectivity.reportGitHubSuccess();

  await eventually(() => loadOutbox("octo/smoke", 2, store) === null, "both entries sent");
  const posts = gh
    .requests()
    .filter((r) => queryOf(r).includes("addComment("))
    .map((r) => [r.login, queryOf(r).includes("from octocat") ? "octocat's" : "hubot's"])
    .toSorted((a, b) => String(a[0]).localeCompare(String(b[0])));
  assert.deepEqual(posts, [
    [hubot.login, "hubot's"],
    ["octocat", "octocat's"],
  ]);
});

void test("a pinned identity signing in again replays the entries it owns", async (t) => {
  const s = await start(t, "purr-bg-outbox-signin-");
  const { gh, hubotCtx } = s;
  const store = storageRoot("state", "github.com");
  const owner = principalOf(hubotCtx.account);
  // hubot's token is refused: it signs out, its entry waits.
  await moveHubot(s);
  addEntry(
    "octo/smoke",
    2,
    "PR_smoke2",
    { kind: "conversation", body: "from hubot" },
    owner,
    store,
  );
  gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C" } } } } }),
  );

  // gh hands hubot a new token (gh's active account stays octocat); hubot's next lease
  // after its TTL reads it and signs hubot in again.
  gh.account.switchTo("token_hubot_2", { id: hubot.userId, login: hubot.login });
  gh.account.switchTo("token_octocat", { id: "U_octocat", login: "octocat" });
  gh.account.advance(60_001);
  await hubotCtx.account.lease();

  await eventually(() => loadOutbox("octo/smoke", 2, store) === null, "hubot's entry sent");
  assert.deepEqual(
    gh
      .requests()
      .filter((r) => queryOf(r).includes("addComment("))
      .map((r) => r.login),
    [hubot.login],
  );
});

const failedRun: StatusCheckRollupItem = {
  __typename: "CheckRun",
  name: "ci",
  status: "COMPLETED",
  conclusion: "FAILURE",
  detailsUrl: null,
  startedAt: null,
  completedAt: "2026-09-01T00:05:00Z",
};

/** One page of the head's check suites, holding `runs` runs; `endCursor` means another page follows. */
const suitesPage = (endCursor: string | null, runs = 0): string =>
  JSON.stringify({
    data: {
      repository: {
        object: {
          checkSuites: {
            pageInfo: { hasNextPage: endCursor !== null, endCursor },
            nodes: [
              {
                checkRuns: {
                  nodes: Array.from({ length: runs }, (_, i) => ({
                    databaseId: i + 1,
                    name: `ci-${i}`,
                    detailsUrl: null,
                    conclusion: "FAILURE",
                    annotations: { totalCount: 0, nodes: [] },
                  })),
                },
              },
            ],
          },
        },
      },
    },
  });

/** Waits until the annotation drain's second page has failed and been recorded. */
const drainFailed = async (gh: TwoIdentities["gh"]): Promise<void> => {
  await eventually(
    () => gh.requests().filter((r) => queryOf(r).includes("checkSuites(first:20")).length === 2,
    "the second annotations page",
  );
  await gh.idle();
  await new Promise((resolve) => setTimeout(resolve, 20));
};

void test("a poll's annotation retry stores nothing once its identity's generation moved", async (t) => {
  const s = await start(t, "purr-bg-annotation-retry-");
  const { gh, server, sessions, pr2, head, hubotCtx } = s;
  const poller = pollerOf(server);
  const session2 = sessions.peek(ref2);
  assert.ok(poller && session2);
  // A completed run on the head, as hubot read it: the same after hubot's reset drops its
  // own rollup, because the PR read carries it too.
  session2.pr.checks = computeChecksRollup([failedRun]);
  session2.commitChecks = new Map([[head.oid, [failedRun]]]);
  session2.commitChecksGeneration = hubotCtx.account.generation();
  // The first page arrives; the rest fails, so the poller retries it.
  gh.respondWhen("checkSuites(first:20", suitesPage("cursor-1"), { as: hubot.login });
  gh.respondWhen("checkSuites(first:20", { status: 500, body: "boom" }, { as: hubot.login });
  const first = await jsonOf<{ loading: boolean }>(await fetch(`${pr2}/annotations`));
  assert.equal(first.loading, true);
  await drainFailed(gh);

  gh.respondAlways("PurrPullRequestStatus", statusAnswer(2, head.oid), { as: hubot.login });
  const retry = gh.respondWhenGated("checkSuites(first:20", suitesPage(null, 1), {
    as: hubot.login,
  });
  const polled = poller.pollNow(ref2);
  await retry.reached();
  await moveHubot(s);
  retry.release();
  // The poller's own currency is PR 2's (its serving identity's generation): the poll drops.
  await assert.rejects(polled, AccountChangedError);

  const after = await fetch(`${pr2}/annotations`);
  assert.equal(after.status, 200, await after.clone().text());
  const body = await jsonOf<{ runs: unknown[] }>(after);
  assert.deepEqual(body.runs, [], "the retried page read before hubot's change is not stored");
});

void test("the retried annotations are stored while the identity stays", async (t) => {
  // The control for the test above: the same retry, with no generation move, is stored.
  const s = await start(t, "purr-bg-annotation-retry-control-");
  const { gh, server, sessions, pr2, head, hubotCtx } = s;
  const poller = pollerOf(server);
  const session2 = sessions.peek(ref2);
  assert.ok(poller && session2);
  session2.pr.checks = computeChecksRollup([failedRun]);
  session2.commitChecks = new Map([[head.oid, [failedRun]]]);
  session2.commitChecksGeneration = hubotCtx.account.generation();
  gh.respondWhen("checkSuites(first:20", suitesPage("cursor-1"), { as: hubot.login });
  gh.respondWhen("checkSuites(first:20", { status: 500, body: "boom" }, { as: hubot.login });
  await fetch(`${pr2}/annotations`);
  await drainFailed(gh);

  gh.respondAlways("PurrPullRequestStatus", statusAnswer(2, head.oid), { as: hubot.login });
  gh.respondWhen("checkSuites(first:20", suitesPage(null, 1), { as: hubot.login });
  await poller.pollNow(ref2);

  const body = await jsonOf<{ runs: unknown[] }>(await fetch(`${pr2}/annotations`));
  assert.equal(body.runs.length, 1, "the retried page is stored");
});
