// One purr, two hosts, the same `octo/smoke#1` on both, as a mirror has it: whatever is done on
// one host leaves the other's files, requests, events and accounts as they were, whichever engine
// is first. Each test acts on each host in turn. Closing the server ends each test: it fails if
// any request ever went out with a token of the other host's.
//
// What needs no session, files or accounts is in engineChoice.test.ts, over light engines.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  BINDING_INCARNATION_HEADER,
  newOperationId,
  prApiPath,
  type AssetUrlsPayload,
  type MarkBatchResponse,
  type MergeOperationView,
  type PrActivityPayload,
  type PrIdentitiesPayload,
  type ReviewPayload,
  type SessionPayload,
  type UndoResult,
} from "@purr/api-types";

import { fingerprint } from "../src/account/fingerprints.ts";
import { currentLeaseAuthorizer } from "../src/engine.ts";
import { gitAuth } from "../src/gitAuth.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { HighlightService } from "../src/highlightService.ts";
import { MoveService } from "../src/moveService.ts";
import { loadOutbox, outboxCount } from "../src/outbox.ts";
import { tryLock } from "../src/prLock.ts";
import { pollerOf } from "../src/server.ts";
import { storageRoot } from "../src/hostStorage.ts";
import {
  asyncMergeJson,
  boxJson,
  MERGE_PUT,
  mergeBody,
  respondAsyncMerged,
} from "./helpers/mergeRouteFixture.ts";
import { claim } from "./helpers/mergeOpFixtures.ts";
import { eventually, pullRequest, queryOf } from "./helpers/multiAccountServer.ts";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import { sandboxProviders } from "./helpers/localProvider.ts";
import {
  HOSTS,
  namesHost,
  otherThan,
  SHARED,
  startTwoEngines,
  tokenOn,
  type Host,
  type TwoEngines,
  type TwoEnginesOptions,
} from "./helpers/twoEngines.ts";

const [DOTCOM, GHE] = HOSTS;
/** `octo/smoke#1` as each host's own registries key it: the same on both. */
const SMOKE = { owner: "octo", repo: "smoke", number: 1 };

/** `run` on a server of both hosts, in each order of its engines; closing it checks the tokens. */
const inBothOrders = (
  name: string,
  run: (two: TwoEngines, t: TestContext) => Promise<void>,
  options: Omit<TwoEnginesOptions, "order"> = {},
): void => {
  for (const order of ["as-listed", "reversed"] as const) {
    void test(`${name} (${order === "as-listed" ? DOTCOM : GHE} first)`, async (t) => {
      const two = await startTwoEngines(t, { ...options, order });
      await run(two, t);
      await two.close();
    });
  }
};

const answered = (data: unknown): string => JSON.stringify({ data });

/** Has `gh` accept every review write a test sends. */
const acceptWrites = (gh: FakeGitHub): void => {
  gh.respondAlways("$input: MarkFileAsViewedInput!", "{}");
  gh.respondAlways("$input: UnmarkFileAsViewedInput!", "{}");
  gh.respondAlways(
    "addComment(",
    answered({ addComment: { commentEdge: { node: { id: "IC_new" } } } }),
  );
  gh.respondAlways(
    "addPullRequestReview(",
    answered({ addPullRequestReview: { pullRequestReview: { id: "PRR_new", body: "" } } }),
  );
  gh.respondAlways(
    "submitPullRequestReview(",
    answered({ submitPullRequestReview: { pullRequestReview: { id: "PRR_new" } } }),
  );
};

/** Sends `body` to `path` of `octo/smoke#1` on `host`, or of `number`, as the web client does. */
const send = (
  two: TwoEngines,
  host: Host,
  path: string,
  body: unknown,
  { method = "POST", number = 1 }: { method?: string; number?: number } = {},
): Promise<Response> =>
  fetch(`${two.prUrl(host, number)}/${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-purr-account": two.gh[host].account.revision(),
    },
    body: JSON.stringify(body),
    // A connection kept open would hold up a server that closes while it answers.
    keepalive: false,
  });

// oxlint-disable-next-line no-unnecessary-type-parameters -- test-side trust boundary for the server's own JSON responses
const jsonOf = async <T>(sent: Response | Promise<Response>, status = 200): Promise<T> => {
  const res = await sent;
  const text = await res.text();
  assert.equal(res.status, status, text);
  // oxlint-disable-next-line no-unsafe-type-assertion -- as above
  return JSON.parse(text) as T;
};

const sessionOn = (two: TwoEngines, host: Host, number = 1): Promise<SessionPayload> =>
  jsonOf(fetch(`${two.prUrl(host, number)}/session`));

const reviewOn = (two: TwoEngines, host: Host, number = 1): Promise<ReviewPayload> =>
  jsonOf(fetch(`${two.prUrl(host, number)}/review`));

const mark = (
  two: TwoEngines,
  host: Host,
  path: string,
  { reviewed = true, mode = "shown", number = 1 } = {},
): Promise<MarkBatchResponse> =>
  jsonOf(
    send(
      two,
      host,
      "reviewed",
      { path, commit: "head", reviewed, expectedHead: two.head, mode },
      { number },
    ),
  );

const reviewedOn = async (two: TwoEngines, host: Host, number = 1): Promise<string[]> =>
  (await sessionOn(two, host, number)).headFiles
    .filter(({ reviewed }) => reviewed)
    .map(({ path }) => path);

/** The writes `gh` was sent, each by its GraphQL field or its REST method and path. */
const writesOf = (gh: FakeGitHub): string[] =>
  gh.requests().flatMap((request) => {
    if (request.endpoint !== "graphql") {
      return request.method === "GET" ? [] : [`${request.method} ${request.path}`];
    }
    const { query } = (request.body ?? {}) as { query?: string };
    const field = /^\s*mutation\b[^{]*\{\s*([A-Za-z_]\w*)/.exec(query ?? "")?.[1];
    return field === undefined ? [] : [field];
  });

const goOffline = (gh: FakeGitHub): void => {
  gh.engine.unplug(true);
  gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
};

/** Gives the network back, without telling purr. */
const plugIn = (gh: FakeGitHub): void => gh.engine.unplug(false);

const goOnline = (gh: FakeGitHub): void => {
  plugIn(gh);
  gh.connectivity.reportGitHubSuccess();
};

const conversationOf = ({ conversation }: ReviewPayload): string[] =>
  conversation.map(({ body }) => body);

// Review records -----------------------------------------------------------------------------

inBothOrders("marks and undo stay on their host", async (two) => {
  await two.open();
  for (const host of HOSTS) acceptWrites(two.gh[host]);
  for (const host of HOSTS) {
    const other = otherThan(host);
    const before = await two.record(other);
    const reviewed = await reviewedOn(two, other);
    const undoTop = (await sessionOn(two, other)).undoTop;

    const { transactionId } = await mark(two, host, "file.txt");
    assert.deepEqual(await reviewedOn(two, host), ["file.txt"]);
    assert.deepEqual(await reviewedOn(two, other), reviewed);
    assert.deepEqual((await sessionOn(two, other)).undoTop, undoTop);
    // The other host has nothing of this one's to undo, by name or as its newest.
    const foreign = await send(two, other, "review/undo", { transactionId, mode: "shown" });
    assert.equal((await jsonOf<UndoResult>(foreign)).undone, false);
    await eventually(
      () => writesOf(two.gh[host]).includes("markFileAsViewed"),
      `the mark's push to ${host}`,
    );
    await two.untouched(before);

    const undone = await jsonOf<UndoResult>(
      send(two, host, "review/undo", { transactionId, mode: "shown" }),
    );
    assert.equal(undone.undone, true);
    assert.deepEqual(await reviewedOn(two, host), []);
    await mark(two, host, "a.ts");
    await two.untouched(before);
  }
  assert.deepEqual(await reviewedOn(two, DOTCOM), ["a.ts"]);
  assert.deepEqual(await reviewedOn(two, GHE), ["a.ts"]);
});

inBothOrders("a queued comment is posted only to its host, also after a reconnect", async (two) => {
  await two.open();
  for (const host of HOSTS) acceptWrites(two.gh[host]);
  for (const host of HOSTS) goOffline(two.gh[host]);
  for (const host of HOSTS) {
    const before = await two.record(otherThan(host));
    await jsonOf(send(two, host, "review/conversation", { body: `for ${host}` }));
    assert.deepEqual(conversationOf(await reviewOn(two, host)), [`for ${host}`]);
    await two.untouched(before);
  }
  for (const host of HOSTS) {
    const other = otherThan(host);
    const before = await two.record(other);
    goOnline(two.gh[host]);
    await eventually(() => !existsSync(two.fileOf(host, ".outbox.json")), `${host}'s queue`);
    await two.gh[host].idle();
    const posted = two.gh[host].requests().filter((r) => queryOf(r).includes("addComment("));
    assert.equal(posted.length, 1);
    assert.ok(queryOf(posted[0]!).includes(`for ${host}`));
    await two.untouched(before);
  }
});

inBothOrders("a review and a merge reach only their host, with that host's token", async (two) => {
  await two.open();
  for (const host of HOSTS) {
    acceptWrites(two.gh[host]);
    const other = otherThan(host);
    const before = await two.record(other);
    await jsonOf(send(two, host, "review/submit", { event: "COMMENT", body: `on ${host}` }));
    two.gh[host].respondWhen("viewerMergeHeadlineText", boxJson(two.head));
    respondAsyncMerged(two.gh[host], two.head);
    const { operation } = await jsonOf<{ operation: MergeOperationView }>(
      send(two, host, "merge", mergeBody(two.head)),
    );
    assert.deepEqual([operation.locator, operation.state], [two.locator(host), "merged"]);
    assert.deepEqual(writesOf(two.gh[host]), [
      "addPullRequestReview",
      "submitPullRequestReview",
      "PUT /repos/octo/smoke/pulls/1/merge-async",
    ]);
    await two.untouched(before);
    two.checkTokens();
  }
});

for (const host of HOSTS) {
  inBothOrders(
    `with one login on both, a write on ${host} is that host's alone`,
    async (two) => {
      const other = otherThan(host);
      await two.open();
      acceptWrites(two.gh[host]);
      const before = await two.record(other);
      await mark(two, host, "file.txt");
      await jsonOf(send(two, host, "review/conversation", { body: "hello" }));
      await jsonOf(send(two, host, "review/submit", { event: "COMMENT", body: "done" }));
      await two.gh[host].idle();
      assert.deepEqual(writesOf(two.gh[host]).toSorted(), [
        "addComment",
        "addPullRequestReview",
        "markFileAsViewed",
        "submitPullRequestReview",
      ]);
      await two.untouched(before);
    },
    { sameLogin: true },
  );
}

// Merges --------------------------------------------------------------------------------------

/** The ids of the merge records that `host`'s own directory holds for `octo/smoke#1`. */
const mergeRecordsOf = (host: Host): string[] => {
  const dir = join(storageRoot("state", host), "merge-ops", "octo__smoke__1");
  return existsSync(dir) ? readdirSync(dir) : [];
};

const operationsOn = async (two: TwoEngines, host: Host): Promise<MergeOperationView[]> =>
  (await jsonOf<{ operations: MergeOperationView[] }>(fetch(`${two.pr[host]}/merge/operations`)))
    .operations;

inBothOrders("two merges at once settle each by its own record", async (two) => {
  await two.open();
  const submits = HOSTS.map((host) => {
    two.gh[host].respondWhen("viewerMergeHeadlineText", boxJson(two.head));
    return two.gh[host].respondWhenGated(
      MERGE_PUT,
      host === DOTCOM
        ? asyncMergeJson("merged", { sha: "f".repeat(40) })
        : asyncMergeJson("failed", { message: "the base moved" }),
    );
  });
  const merges = HOSTS.map((host) => send(two, host, "merge", mergeBody(two.head)));
  // Both are on their way before either is answered: neither waits for the other.
  await Promise.all(submits.map((submit) => submit.reached()));
  for (const submit of submits.toReversed()) submit.release();
  await Promise.all(merges.map(async (merge) => await (await merge).text()));
  const [dotcom, ghe] = await Promise.all(HOSTS.map((host) => operationsOn(two, host)));
  assert.deepEqual(
    [dotcom, ghe].map((ops) => ops?.map(({ locator, state }) => [locator, state])),
    [[[two.locator(DOTCOM), "merged"]], [[two.locator(GHE), "failed"]]],
  );
  for (const [ops, host] of [
    [dotcom, DOTCOM],
    [ghe, GHE],
  ] as const) {
    assert.deepEqual(
      mergeRecordsOf(host),
      ops?.map(({ opId }) => opId),
    );
  }
});

inBothOrders(
  "an unfinished merge record of no host holds both, until one dismisses it",
  async (two) => {
    await two.open();
    const opId = "a".repeat(32);
    const dir = join(two.stateDir, "merge-ops", "octo__smoke__1", opId);
    mkdirSync(dir, { recursive: true });
    const startedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    writeFileSync(
      join(dir, "claim.json"),
      JSON.stringify(
        claim({
          host: undefined,
          startedAt,
          submitDeadline: startedAt,
          mergeSet: [{ number: 1, nodeId: "PR_smoke1", headOid: two.head }],
        }),
      ),
    );
    for (const host of HOSTS) {
      two.gh[host].respondWhen("viewerMergeHeadlineText", boxJson(two.head));
      const refused = await send(two, host, "merge", mergeBody(two.head));
      assert.equal(refused.status, 409, await refused.text());
      assert.deepEqual(writesOf(two.gh[host]), []);
    }
    const [shown] = await operationsOn(two, GHE);
    assert.equal(shown?.opId, opId);
    const dismissed = await send(two, GHE, "merge/ack", { opId, revision: shown.revision });
    assert.equal(dismissed.status, 204, await dismissed.text());
    for (const host of HOSTS) {
      two.gh[host].respondWhen("viewerMergeHeadlineText", boxJson(two.head));
      respondAsyncMerged(two.gh[host], two.head);
      const merged = await jsonOf<{ operation: MergeOperationView }>(
        send(two, host, "merge", mergeBody(two.head)),
      );
      assert.equal(merged.operation.state, "merged");
    }
  },
);

// Failures and accounts --------------------------------------------------------------------------

inBothOrders(
  "a write whose answer is lost is unknown on its host, and nothing on the other",
  async (two) => {
    await two.open();
    for (const host of HOSTS) {
      const before = await two.record(otherThan(host));
      const { stamp } = await sessionOn(two, host);
      const op = newOperationId();
      const query = `?op=${op}&epoch=${stamp.epoch}`;
      two.gh[host].respondWhen("addComment(", { reject: "timeout" });
      const lost = await send(two, host, `review/conversation${query}`, { body: "lost?" });
      assert.equal((await jsonOf<{ code: string }>(lost, 502)).code, "outcome-unknown");
      const outcomeOn = async (asked: Host): Promise<string> =>
        (
          await jsonOf<{ status: string }>(
            fetch(`${two.pr[asked]}/review/ops/${op}?epoch=${stamp.epoch}`),
          )
        ).status;
      assert.equal(await outcomeOn(host), "unknown");
      assert.notEqual(await outcomeOn(otherThan(host)), "unknown");
      await two.untouched(before);
    }
  },
);

/** What ends an account's reads: each is done to one host's while the other's are under way. */
const ACCOUNT_CHANGES: Record<string, (two: TwoEngines, host: Host) => Promise<void>> = {
  "signing out of": async (two, host) => {
    await two.gh[host].account.signOut();
    assert.equal(two.gh[host].account.state().kind, "signed-out");
  },
  "switching the user of": async (two, host) => {
    const token = `second_token_of_${host}`;
    two.allowToken(host, token);
    await two.gh[host].account.switchUser(token, { id: "U_second", login: "second" });
    assert.equal(two.gh[host].account.storedUserId(), "U_second");
  },
  "a token refused by": async (two, host) => {
    const { account } = two.gh[host];
    two.gh[host].rejectToken(`token_of_${host}`);
    await account.reportUnauthorized(await account.lease(), fingerprint(`token_of_${host}`));
    assert.equal(account.state().kind, "signed-out");
  },
};

for (const [change, make] of Object.entries(ACCOUNT_CHANGES)) {
  for (const host of HOSTS) {
    const other = otherThan(host);
    inBothOrders(`${change} ${host} leaves the other's PR working`, async (two) => {
      for (const each of HOSTS) {
        acceptWrites(two.gh[each]);
        // The reviews go back further than the first page: an old one's scope is read on demand.
        two.gh[each].respondAlways(
          "viewer{login}",
          answered({
            viewer: { login: two.gh[each].account.identities()[0]?.login },
            repository: {
              pullRequest: {
                baseRef: null,
                reviews: {
                  pageInfo: { hasPreviousPage: true, startCursor: "older" },
                  nodes: [],
                },
                timelineItems: { nodes: [] },
              },
            },
          }),
        );
      }
      await two.open();
      await mark(two, other, "file.txt");
      goOffline(two.gh[other]);
      await jsonOf(send(two, other, "review/conversation", { body: "written before" }));
      const before = await sessionOn(two, other);

      // The queued comment's post, a page of old reviews and a read of the review are under way on
      // the other host.
      const posting = two.gh[other].respondWhenGated(
        "addComment(",
        answered({ addComment: { commentEdge: { node: { id: "IC_queued" } } } }),
      );
      goOnline(two.gh[other]);
      await posting.reached();
      const olderPage = two.gh[other].respondWhenGated(
        "reviews(last:100,before:",
        pullRequest({
          reviews: {
            pageInfo: { hasPreviousPage: false, startCursor: null },
            nodes: [{ submittedAt: "2026-08-01T00:00:00Z", commit: { oid: two.older } }],
          },
        }),
      );
      const since = (): Promise<Response> =>
        fetch(`${two.pr[other]}/diff?commit=since:${two.older}`);
      const first = since();
      await olderPage.reached();
      const threads = two.gh[other].respondWhenGated(
        "reviewThreads(first:50",
        pullRequest({ reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] } }),
      );
      const review = fetch(`${two.pr[other]}/review?refresh=1`);
      await threads.reached();

      await make(two, host);
      // Asked for again, the page under way is shared: what is known of it was not forgotten.
      const second = since();
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (const underWay of [posting, olderPage, threads]) underWay.release();
      for (const read of [first, second, review]) await jsonOf(read);
      const pages = two.gh[other].requests().filter((r) => queryOf(r).includes("before:$"));
      assert.equal(pages.length, 1);

      const after = await sessionOn(two, other);
      assert.equal(after.snapshotId, before.snapshotId, "its session is the same one");
      assert.deepEqual(await reviewedOn(two, other), ["file.txt"]);
      await mark(two, other, "a.ts");
      await eventually(
        () => !existsSync(two.fileOf(other, ".outbox.json")),
        "the queued comment to be done with",
      );
      assert.equal(writesOf(two.gh[other]).filter((write) => write === "addComment").length, 1);
      assert.equal(two.gh[other].account.state().kind, "signed-in");
      assert.ok(!writesOf(two.gh[host]).includes("addComment"));
    });
  }
}

for (const host of HOSTS) {
  const other = otherThan(host);
  inBothOrders(`with ${host} offline, the other's PR opens, saves and posts`, async (two) => {
    acceptWrites(two.gh[other]);
    goOffline(two.gh[host]);
    const before = await two.record(host);
    await two.open(other);
    await mark(two, other, "file.txt");
    await jsonOf(send(two, other, "review/conversation", { body: "hello" }));
    await two.gh[other].idle();
    assert.ok(writesOf(two.gh[other]).includes("addComment"));
    assert.deepEqual(await reviewedOn(two, other), ["file.txt"]);
    assert.ok(two.gh[other].connectivity.isOnline());
    assert.ok(!two.gh[host].connectivity.isOnline());
    await two.untouched(before);
    // Its own PR can't be opened, which takes the other's nowhere.
    assert.notEqual((await fetch(`${two.pr[host]}/session`)).status, 200);
    assert.ok(two.gh[other].connectivity.isOnline());
    await sessionOn(two, other);
  });
}

inBothOrders("a one-host route is refused while both hosts have a PR open", async (two) => {
  await two.open();
  const before = await Promise.all(HOSTS.map((host) => two.record(host)));
  for (const [method, path] of [
    ["GET", "/api/boot"],
    ["GET", "/api/auth"],
    ["POST", "/api/auth/sign-out"],
    ["GET", "/api/prs/recent"],
    ["GET", "/api/repos/octo/smoke/file"],
  ] as const) {
    const res = await fetch(`${two.base}${path}`, { method });
    assert.equal((await jsonOf<{ code: string }>(res, 501)).code, "several-hosts", path);
  }
  for (const host of HOSTS) assert.equal(two.gh[host].account.state().kind, "signed-in");
  for (const each of before) await two.untouched(each);
});

// Events and polling ---------------------------------------------------------------------------

inBothOrders("every event names its own host's locator", async (two) => {
  await two.open();
  for (const host of HOSTS) {
    const { gh } = two;
    acceptWrites(gh[host]);
    const from = two.events.events.length;
    await mark(two, host, "file.txt");
    await jsonOf(fetch(`${two.pr[host]}/moves`));
    await jsonOf(send(two, host, "review/submit", { event: "COMMENT", body: "done" }));
    gh[host].respondWhen("viewerMergeHeadlineText", boxJson(two.head));
    respondAsyncMerged(gh[host], two.head);
    await jsonOf(send(two, host, "merge", mergeBody(two.head)));
    await pollerOf(two.server, host)?.pollNow(SMOKE);
    // The session is made again, as at a new head: what the reader sees of the PR changed.
    await jsonOf(send(two, host, "refresh", {}));
    await gh[host].idle();
    const seen = (): string[] => two.events.events.slice(from).map(({ name }) => name);
    await eventually(() => seen().includes("merge-operation"), "the merge's event");
    const events = two.events.events.slice(from);
    assert.deepEqual(
      events.filter((event) => !namesHost(event, host)),
      [],
      `an event of ${host}'s names no PR of it`,
    );
    assert.ok(seen().includes("review-published"), String(seen()));
  }
});

/** What the tab strip is told of both PRs, asked for together. */
const identitiesOn = (two: TwoEngines): Promise<PrIdentitiesPayload> => {
  const prs = HOSTS.map((host) => two.locator(host)).join(",");
  return jsonOf(fetch(`${two.base}/api/prs/identity?prs=${encodeURIComponent(prs)}`));
};

/** How many status reads of a PR `gh` was sent. */
const pollsOf = (gh: FakeGitHub): number =>
  gh.requests().filter((request) => queryOf(request).includes("PurrPullRequestStatus")).length;

for (const host of HOSTS) {
  const other = otherThan(host);
  inBothOrders(
    `${host} with an engine but no open PR is not polled`,
    async (two) => {
      const before = await two.record(host);
      await two.open(other);
      const polled = pollsOf(two.gh[other]);
      await eventually(() => pollsOf(two.gh[other]) > polled + 3, `${other} to be polled`);
      await two.untouched(before);
    },
    { pollIntervalMs: 20 },
  );

  inBothOrders(
    `a rate limit on ${host} neither slows nor stops the other's polling`,
    async (two) => {
      await two.open();
      two.gh[host].respondAlways(
        "/rate_limit",
        JSON.stringify({
          resources: {
            graphql: { limit: 5000, remaining: 0, reset: Math.floor(Date.now() / 1000) + 3600 },
          },
        }),
      );
      two.gh[host].limitGraphqlAfter("PurrPullRequestStatus", 0);
      await eventually(
        () => two.gh[host].github.budget.snapshot("graphql").exhaustedUntil !== null,
        `${host} to be limited`,
      );
      const polled = pollsOf(two.gh[other]);
      await eventually(() => pollsOf(two.gh[other]) > polled + 5, `${other} to be polled on`);
      const tabs = await identitiesOn(two);
      assert.equal(tabs.remote.status, "rate-limited");
      // Read from the other host, not only the title saved with its review.
      assert.equal(tabs.identities[two.locator(other)]?.changedFiles, 2);
      assert.equal(two.gh[other].github.budget.snapshot("graphql").exhaustedUntil, null);
    },
    { pollIntervalMs: 20 },
  );
}

inBothOrders("changing the whitespace mode reaches open PRs on both", async (two) => {
  await two.open();
  for (const host of HOSTS) acceptWrites(two.gh[host]);
  // The one line really changed is reviewed: the file is done once whitespace changes are hidden.
  for (const host of HOSTS) {
    for (const side of ["LEFT", "RIGHT"]) {
      const lines = { path: "spaced.txt", side, start: 2, end: 2, on: true };
      await jsonOf(
        send(two, host, "marks", {
          ...lines,
          scope: "head",
          expectedBase: two.baseOid,
          expectedHead: two.head,
          mode: "shown",
        }),
      );
    }
    assert.deepEqual(await reviewedOn(two, host), []);
    await two.gh[host].idle();
    assert.deepEqual(writesOf(two.gh[host]), []);
  }
  await jsonOf(
    fetch(`${two.base}/api/whitespace-mode`, {
      method: "PUT",
      body: JSON.stringify({ mode: "hidden" }),
    }),
  );
  for (const host of HOSTS) {
    await eventually(() => writesOf(two.gh[host]).length > 0, `the change to reach ${host}`);
    assert.deepEqual(writesOf(two.gh[host]), ["markFileAsViewed"]);
    assert.deepEqual(await reviewedOn(two, host), ["spaced.txt"]);
  }
});

// What the process has once -----------------------------------------------------------------------

const cleanUp = (two: TwoEngines): Promise<unknown> =>
  jsonOf(
    fetch(`${two.base}/api/storage/gc`, {
      method: "POST",
      body: JSON.stringify({ dryRun: false, all: true }),
    }),
  );

inBothOrders("cleanup keeps the clones both hosts have open", async (two) => {
  await two.open();
  const clones = (): boolean[] => HOSTS.map((host) => existsSync(join(two.cloneOf(host), "HEAD")));
  assert.deepEqual(clones(), [true, true]);
  await cleanUp(two);
  assert.deepEqual(clones(), [true, true]);
  // Let go by one host, its clone can go, and only that one: the other's has the same name.
  for (const host of HOSTS) {
    await two.owners.forHost(host).release(SMOKE);
    const before = await two.record(otherThan(host));
    await cleanUp(two);
    assert.equal(existsSync(two.cloneOf(host)), false);
    if (host === HOSTS[0]) await two.untouched(before);
  }
});

inBothOrders(
  "two hosts share 32 locks; a PR released for the other host reopens with its marks and draft",
  async (two) => {
    for (const host of HOSTS) acceptWrites(two.gh[host]);
    for (const host of HOSTS) {
      const other = otherThan(host);
      const writesBefore = writesOf(two.gh[other]);
      await two.open(host);
      await mark(two, host, "file.txt");
      await two.gh[host].idle();
      goOffline(two.gh[host]);
      await jsonOf(send(two, host, "review/conversation", { body: `draft on ${host}` }));
      const [kept] = loadOutbox("octo/smoke", 1, storageRoot("state", host))?.entries ?? [];
      assert.ok(kept, "its draft is on disk");
      // The other host's two PRs take both locks, this one's among them.
      await sessionOn(two, other, 2);
      await sessionOn(two, other, 3);
      assert.deepEqual(two.owners.held(), ["octo/smoke#2", "octo/smoke#3"]);
      assert.equal(two.owners.forHost(host).holds(SMOKE), false);
      const lock = await tryLock(two.fileOf(host, ".lock"));
      assert.ok(lock, "its lock is free");
      lock.close();

      plugIn(two.gh[host]);
      assert.deepEqual(await reviewedOn(two, host), ["file.txt"]);
      assert.equal(two.owners.held().length, 2);
      goOnline(two.gh[host]);
      await eventually(() => writesOf(two.gh[host]).includes("addComment"), "the draft's post");
      assert.deepEqual(writesOf(two.gh[other]), writesBefore);
      for (const number of [2, 3]) await two.owners.forHost(other).release({ ...SMOKE, number });
      await two.owners.forHost(host).release(SMOKE);
      assert.deepEqual(two.owners.held(), []);
    }
  },
  { budget: 2 },
);

void test("worker pools are the same size with two engines as with one", async (t) => {
  /** The pools that did the work of two PRs, on `hosts`: how many, and how big each is. */
  const poolsOf = async (hosts: readonly Host[]): Promise<unknown> => {
    const used = { highlight: new Set<HighlightService>(), moves: new Set<MoveService>() };
    // oxlint-disable-next-line unbound-method -- called on the pool it was read for, just below
    const { highlight } = HighlightService.prototype;
    const highlighted = t.mock.method(
      HighlightService.prototype,
      "highlight",
      function (this: HighlightService, ...args: Parameters<typeof highlight>) {
        used.highlight.add(this);
        return highlight.apply(this, args);
      },
    );
    // oxlint-disable-next-line unbound-method -- called on the pool it was read for, just below
    const { getMoves } = MoveService.prototype;
    const moved = t.mock.method(
      MoveService.prototype,
      "getMoves",
      function (this: MoveService, ...args: Parameters<typeof getMoves>) {
        used.moves.add(this);
        return getMoves.apply(this, args);
      },
    );
    const two = await startTwoEngines(t, { hosts });
    const work = hosts.length === 1 ? [1, 2].map((n) => [hosts[0]!, n] as const) : [];
    for (const [host, number] of work.length > 0 ? work : HOSTS.map((each) => [each, 1] as const)) {
      const pr = two.prUrl(host, number);
      await sessionOn(two, host, number);
      await jsonOf(fetch(`${pr}/highlight?rev=${two.head}&path=a.ts`));
      await jsonOf(fetch(`${pr}/moves`));
    }
    await two.close();
    highlighted.mock.restore();
    moved.mock.restore();
    return {
      highlight: [...used.highlight].map((pool) => {
        const size: unknown = Reflect.get(pool, "poolSize");
        // A field that is gone would be the same with one engine as with two.
        assert.equal(typeof size, "number", "a pool says how big it is");
        return size;
      }),
      moves: used.moves.size,
    };
  };
  const alone = await poolsOf([DOTCOM]);
  assert.deepEqual(await poolsOf(HOSTS), alone);
  assert.deepEqual(await poolsOf(HOSTS.toReversed()), alone);
  assert.partialDeepStrictEqual(alone, { moves: 1 });
});

for (const host of HOSTS) {
  const other = otherThan(host);
  inBothOrders(`tabs of both hosts are answered while ${host}'s engine fails`, async (two, t) => {
    await two.open();
    const logged = t.mock.method(console, "error", () => {});
    const prs = HOSTS.map((each) => two.locator(each));
    const asked = encodeURIComponent(prs.join(","));
    const activity = (): Promise<Record<string, PrActivityPayload>> =>
      jsonOf(fetch(`${two.base}/api/activity?prs=${asked}&active=${asked.split("%2C")[0]}`));
    const show = (seq: number, shown: readonly string[]): Promise<unknown> =>
      jsonOf(
        fetch(`${two.base}/api/presence`, {
          method: "PUT",
          body: JSON.stringify({ window: "w1", seq, prs: shown }),
        }),
      );
    const leased = (): boolean[] => HOSTS.map((each) => two.owners.forHost(each).leased(SMOKE));

    await show(1, prs);
    assert.deepEqual(leased(), [true, true]);
    assert.deepEqual(Object.keys(await activity()), prs);
    assert.deepEqual(Object.keys((await identitiesOn(two)).identities).toSorted(), prs.toSorted());
    assert.deepEqual(logged.mock.calls.length, 0);

    const poller = pollerOf(two.server, host);
    assert.ok(poller);
    const fails = (): never => {
      throw new Error("the engine is broken");
    };
    const broken = [
      t.mock.method(poller, "noteOpen", fails),
      t.mock.method(poller, "activity", fails),
    ];
    const before = await two.record(host);
    const observed = await activity();
    assert.deepEqual(Object.keys(observed), [two.locator(other)]);
    assert.equal(observed[two.locator(other)]?.headOid, two.head);
    const tabs = await identitiesOn(two);
    assert.deepEqual(Object.keys(tabs.identities), [two.locator(other)]);
    assert.equal(tabs.remote.status, "error");
    assert.ok(tabs.nextAttemptAt, "the client asks again for the ones left out");
    // A window that shows the other's PR alone lets go of this one's, broken or not.
    await show(2, [two.locator(other)]);
    assert.deepEqual(
      leased(),
      HOSTS.map((each) => each === other),
    );
    await two.untouched(before);
    for (const { mock } of broken) mock.restore();
    // Every line logged says whose failure it is.
    assert.ok(logged.mock.calls.length > 0);
    for (const { arguments: line } of logged.mock.calls) assert.equal(line[1], host, String(line));
    assert.deepEqual(Object.keys(await activity()), prs);
  });
}

const LOCAL = "testlocal:local:sandbox#1";

inBothOrders(
  "a local change open beside both keeps to itself",
  async (two) => {
    await two.open();
    for (const host of HOSTS) acceptWrites(two.gh[host]);
    const local = `${two.base}${prApiPath({ locator: LOCAL })}`;
    const reviewed = async (): Promise<string[]> =>
      (await jsonOf<SessionPayload>(fetch(`${local}/session`))).headFiles
        .filter((file) => file.reviewed)
        .map(({ path }) => path);
    assert.deepEqual(await reviewed(), []);
    const { head } = await jsonOf<SessionPayload>(fetch(`${local}/session`));

    const before = await Promise.all(HOSTS.map((host) => two.record(host)));
    await jsonOf(
      fetch(`${local}/reviewed`, {
        method: "POST",
        body: JSON.stringify({
          path: "a.ts",
          commit: "head",
          reviewed: true,
          expectedHead: head,
          mode: "shown",
        }),
      }),
    );
    assert.deepEqual(await reviewed(), ["a.ts"]);
    for (const each of before) await two.untouched(each);
    for (const host of HOSTS) {
      await mark(two, host, "file.txt");
      assert.deepEqual(await reviewedOn(two, host), ["file.txt"]);
    }
    assert.deepEqual(await reviewed(), ["a.ts"]);
    const prs = [LOCAL, ...HOSTS.map((host) => two.locator(host))];
    const tabs = await jsonOf<Record<string, PrActivityPayload>>(
      fetch(`${two.base}/api/activity?prs=${encodeURIComponent(prs.join(","))}`),
    );
    assert.deepEqual(Object.keys(tabs), prs);
  },
  {
    top: () => ({
      providers: sandboxProviders({
        name: "sandbox",
        viewer: "local-user",
        display: { owner: "octo", repo: "smoke" },
      }),
    }),
  },
);

inBothOrders("an image's URL is redeemed only on the host that minted it", async (two) => {
  const target = "https://github.com/user-attachments/assets/0";
  for (const host of HOSTS) {
    const other = otherThan(host);
    const incarnationOn = async (each: Host): Promise<string> => {
      const session = await fetch(`${two.pr[each]}/session`);
      return session.headers.get(BINDING_INCARNATION_HEADER) ?? "";
    };
    const incarnation = await incarnationOn(host);
    assert.notEqual(incarnation, await incarnationOn(other));
    const { urls } = await jsonOf<AssetUrlsPayload>(
      send(two, host, "asset-urls", { incarnation, urls: [target] }),
    );
    const [minted] = urls;
    assert.ok(minted?.kind === "minted", JSON.stringify(minted));
    const before = await two.record(other);
    const token = minted.url.slice(minted.url.indexOf("/asset/"));
    assert.equal((await fetch(`${two.pr[other]}${token}`)).status, 404);
    await two.untouched(before);
  }
});

inBothOrders("no account gives its token to the other host's clones or images", async (two) => {
  for (const host of HOSTS) {
    const { account } = two.gh[host];
    const lease = await account.lease();
    const assetToken = currentLeaseAuthorizer(account, lease);
    const tokensFor = (of: Host): unknown[] => [
      gitAuth(lease, `https://${of}/octo/smoke.git`, "/dev/null", {}).env.PURR_GIT_TOKEN,
      assetToken(`https://${of}/user-attachments/assets/0`),
    ];
    assert.deepEqual(tokensFor(host), [tokenOn(host), tokenOn(host)]);
    assert.deepEqual(tokensFor(otherThan(host)), [undefined, null]);
  }
});

inBothOrders("every file is one host's, or known to be the install's", async (two) => {
  await two.open();
  for (const host of HOSTS) {
    acceptWrites(two.gh[host]);
    await mark(two, host, "file.txt");
    await jsonOf(fetch(`${two.pr[host]}/moves`));
    await jsonOf(fetch(`${two.pr[host]}/highlight?rev=${two.head}&path=a.ts`));
    two.gh[host].respondWhen("viewerMergeHeadlineText", boxJson(two.head));
    respondAsyncMerged(two.gh[host], two.head);
    await jsonOf(send(two, host, "merge", mergeBody(two.head)));
    goOffline(two.gh[host]);
    await jsonOf(send(two, host, "review/conversation", { body: "queued" }));
  }
  const mine = await Promise.all(HOSTS.map(async (host) => (await two.record(host)).files));
  // The same names, each host's in its own directories: neither writes where the other does.
  const named = (files: ReadonlyMap<string, string>, host: Host): string[] =>
    [...new Set([...files.keys()].map((path) => path.replace(`/${host}/`, "/")))]
      .filter((path) => !path.includes("/objects/"))
      .map((path) => path.replace(/merge-ops\/(\w+)\/.*/, "merge-ops/$1"))
      .toSorted();
  const [dotcom, ghe] = [named(mine[0]!, DOTCOM), named(mine[1]!, GHE)];
  assert.deepEqual([...new Set(dotcom)], [...new Set(ghe)]);
  assert.ok(
    ghe.some((path) => path.endsWith("octo__smoke__1.outbox.json")),
    String(ghe),
  );
  const known = (kind: "state" | "cache", own: string[]): string[] =>
    readdirSync(kind === "state" ? two.stateDir : two.cacheDir).filter(
      (name) =>
        ![...SHARED[kind], GHE, ...own].includes(name) && !name.startsWith("octo__smoke__1"),
    );
  assert.deepEqual(known("state", ["merge-ops"]), []);
  assert.deepEqual(known("cache", ["repos", "sessions"]), []);
});

// A PR that can't be let go, and what replays ----------------------------------------------------

/** Makes the release of `host`'s PR `number` fail: its owner file can't be removed any more. */
const jam = (two: TwoEngines, host: Host, number = 1): void => {
  const owner = two.fileOf(host, ".owner.json").replace("__1.", `__${number}.`);
  rmSync(owner, { force: true });
  mkdirSync(owner);
};

/** The rejections nothing handles from now on, each of which would end purr. */
const unhandledIn = (t: TestContext): unknown[] => {
  const seen: unknown[] = [];
  const note = (error: unknown): void => void seen.push(error);
  process.on("unhandledRejection", note);
  t.after(() => void process.off("unhandledRejection", note));
  return seen;
};

/** The comments `gh` was sent, each PR's by its text. */
const commentsSent = (gh: FakeGitHub): string[] =>
  gh
    .requests()
    .map(queryOf)
    .filter((query) => query.includes("addComment("))
    .map((query) => /queued on #\d/.exec(query)?.[0] ?? query);

/** Checks that `host`'s PR is read and written to as ever. */
const stillWorks = async (two: TwoEngines, host: Host): Promise<void> => {
  const before = writesOf(two.gh[host]).length;
  await sessionOn(two, host);
  await jsonOf(send(two, host, "review/conversation", { body: "still here" }));
  assert.deepEqual(writesOf(two.gh[host]).slice(before), ["addComment"]);
};

for (const host of HOSTS) {
  const other = otherThan(host);
  inBothOrders(
    `a PR of ${host} that can't be let go keeps its queued comment, and stops no other's`,
    async (two, t) => {
      const unhandled = unhandledIn(t);
      await two.open();
      for (const each of HOSTS) acceptWrites(two.gh[each]);
      await sessionOn(two, host, 2);
      goOffline(two.gh[host]);
      for (const number of [1, 2]) {
        const body = `queued on #${number}`;
        await jsonOf(send(two, host, "review/conversation", { body }, { number }));
      }
      const logged = t.mock.method(console, "error", () => {});
      jam(two, host);
      await assert.rejects(two.owners.forHost(host).release(SMOKE));
      const state = storageRoot("state", host);
      const waiting = loadOutbox("octo/smoke", 1, state);
      assert.equal(waiting?.entries.length, 1);

      for (const reconnects of [1, 2]) {
        goOnline(two.gh[host]);
        await eventually(() => logged.mock.calls.length === reconnects, "the PR passed over");
        await eventually(() => loadOutbox("octo/smoke", 2, state) === null, "the other PR's queue");
        await two.gh[host].idle();
        assert.deepEqual(commentsSent(two.gh[host]), ["queued on #2"]);
        assert.deepEqual(loadOutbox("octo/smoke", 1, state), waiting, "still queued, as it was");
        assert.equal(
          outboxCount(state, two.gh[host].identities.signedIn),
          1,
          "and counted as waiting",
        );
        goOffline(two.gh[host]);
      }
      assert.deepEqual(
        logged.mock.calls.map(({ arguments: [line] }): unknown => line),
        Array.from({ length: 2 }, () => `purr: replaying ${host}/octo/smoke#1's outbox failed`),
      );
      logged.mock.restore();
      await stillWorks(two, other);
      assert.deepEqual(unhandled, []);
      goOnline(two.gh[host]);
    },
  );

  inBothOrders(
    `a PR of ${host} that can't be let go after its replay was posted to once`,
    async (two, t) => {
      const unhandled = unhandledIn(t);
      await two.open();
      for (const each of HOSTS) acceptWrites(two.gh[each]);
      goOffline(two.gh[host]);
      await jsonOf(send(two, host, "review/conversation", { body: "queued on #1" }));
      await two.owners.forHost(host).release(SMOKE);
      const posting = two.gh[host].respondWhenGated(
        "addComment(",
        answered({ addComment: { commentEdge: { node: { id: "IC_late" } } } }),
      );
      goOnline(two.gh[host]);
      await posting.reached();
      const logged = t.mock.method(console, "error", () => {});
      jam(two, host);
      posting.release();
      await eventually(() => logged.mock.calls.length > 0, "the failed release");

      goOffline(two.gh[host]);
      goOnline(two.gh[host]);
      await two.gh[host].idle();
      await stillWorks(two, other);
      assert.deepEqual(commentsSent(two.gh[host]), ["queued on #1"]);
      assert.equal(loadOutbox("octo/smoke", 1, storageRoot("state", host)), null);
      assert.deepEqual(
        logged.mock.calls.map(({ arguments: [line] }): unknown => line),
        [`purr: releasing ${host}/octo/smoke#1 failed`],
      );
      assert.deepEqual(unhandled, []);
    },
  );

  inBothOrders(`a replay on ${host} that fails is told, and ends nothing`, async (two, t) => {
    const unhandled = unhandledIn(t);
    await two.open();
    for (const each of HOSTS) acceptWrites(two.gh[each]);
    goOffline(two.gh[host]);
    await jsonOf(send(two, host, "review/conversation", { body: "queued on #1" }));
    await two.owners.forHost(host).release(SMOKE);
    // Its lock can't even be asked for: not a PR that another process owns, nor one held here.
    rmSync(two.fileOf(host, ".lock"));
    mkdirSync(two.fileOf(host, ".lock"));
    const logged = t.mock.method(console, "error", () => {});
    goOnline(two.gh[host]);
    await eventually(() => logged.mock.calls.length > 0, "the failed replay");
    await stillWorks(two, other);
    assert.deepEqual(
      logged.mock.calls.map(({ arguments: [line, of] }): unknown => [line, of]),
      [["purr: %s could not replay its queued comments", host]],
    );
    assert.deepEqual(unhandled, []);
    assert.equal(outboxCount(storageRoot("state", host), two.gh[host].identities.signedIn), 1);
  });
}

// Closing ----------------------------------------------------------------------------------------

/** Whether each host's lock of the PR can be taken now, by a process that would open it next. */
const locksFree = async (two: TwoEngines): Promise<boolean[]> =>
  await Promise.all(
    HOSTS.map(async (host) => {
      const lock = await tryLock(two.fileOf(host, ".lock"));
      lock?.close();
      return lock !== null;
    }),
  );

inBothOrders(
  "closing with work under way on both ends both, and frees their locks",
  async (two) => {
    await two.open();
    assert.deepEqual(await locksFree(two), [false, false]);
    const held = HOSTS.map((host) => {
      acceptWrites(two.gh[host]);
      return two.gh[host].respondWhenGated(
        "addComment(",
        answered({ addComment: { commentEdge: { node: { id: "IC_late" } } } }),
      );
    });
    const writes = HOSTS.map((host) =>
      send(two, host, "review/conversation", { body: `late on ${host}` }).then(
        async (res) => (await res.text(), res.status),
        () => 0,
      ),
    );
    await Promise.all(held.map((each) => each.reached()));
    const closing = two.close();
    // What was sent is waited for, so that what came of it is known and kept.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(await locksFree(two), [false, false]);
    for (const each of held) each.release();
    assert.deepEqual(await Promise.all(writes), [200, 200]);
    await closing;
    assert.deepEqual(two.owners.held(), []);
    assert.deepEqual(await locksFree(two), [true, true]);
    const asked = HOSTS.map((host) => two.gh[host].requests().length);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(
      HOSTS.map((host) => two.gh[host].requests().length),
      asked,
      "nothing is asked after the close",
    );
  },
);

for (const host of HOSTS) {
  const other = otherThan(host);
  inBothOrders(`a PR of ${host} that can't be let go keeps none of the other's`, async (two, t) => {
    await two.open();
    const logged = t.mock.method(console, "error", () => {});
    jam(two, host);
    // The other's PR is let go last: work of its own is still to end as the server closes.
    const worked = two.owners.forHost(other).get("octo/smoke", 1)?.admit();
    assert.ok(worked);

    const closing = two.close();
    try {
      await eventually(() => logged.mock.calls.length > 0, "the failed release");
      // The server has not ended: cleaned up now, both clones stay.
      await two.storage.gc({ dryRun: false, all: true });
      for (const each of HOSTS) assert.ok(existsSync(join(two.cloneOf(each), "HEAD")), each);
    } finally {
      worked();
    }
    await closing;
    assert.deepEqual(
      logged.mock.calls.map(({ arguments: [line] }): unknown => line),
      ["purr: releasing octo/smoke#1 failed"],
    );
    assert.deepEqual(
      await locksFree(two),
      HOSTS.map((each) => each === other),
    );
    assert.ok(!existsSync(two.fileOf(other, ".owner.json")));
  });
}
