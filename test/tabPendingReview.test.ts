// Pending reviews belong to the identity that started them and stay with it when the tab
// switches (spec §8.2): never shown, submitted or discarded as another identity.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { PrActingPayload, ReviewPayload } from "@purr/api-types";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  answerBuildAs,
  hubot,
  pullRequest,
  queryOf,
  startWith,
} from "./helpers/multiAccountServer.ts";

const octocat = { login: "octocat", userId: "U_octocat" };

/** The identity key the wire names `userId` by on github.com. */
const keyOf = (userId: string): string => `github:github.com:${encodeURIComponent(userId)}`;

const pendingAnswer = (id: string): string =>
  pullRequest({ id: "PR_smoke1", reviews: { nodes: [{ id, body: `${id} body` }] } });

const named = (userId: string, init: RequestInit = {}): RequestInit => {
  const headers = new Headers(init.headers);
  headers.set("x-purr-identity", keyOf(userId));
  return { ...init, headers };
};

const json = async <T>(response: Response): Promise<T> => {
  const text = await response.text();
  assert.ok(response.ok, `expected 2xx, got ${response.status}: ${text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  return JSON.parse(text) as T;
};

/** Requests that act on a pending review: submits and discards, with the review they name. */
const reviewWritesOf = (gh: FakeGitHub) =>
  gh
    .requests()
    .filter((r) => /submitPullRequestReview|deletePullRequestReview/.test(queryOf(r)))
    .map((r) => ({ login: r.login, query: queryOf(r) }));

/** PR 1 open as octocat with octocat's pending review PRR_octocat; hubot stored too. */
const startPending = async (t: TestContext, prefix: string) => {
  const s = await startWith(t, prefix, { others: [hubot] });
  s.gh.respondAlways("reviews(states:[PENDING]", pendingAnswer("PRR_octocat"), {
    as: octocat.login,
  });
  const review = await json<ReviewPayload>(await fetch(`${s.pr}/review`, named(octocat.userId)));
  assert.equal(review.pending?.id, "PRR_octocat");
  await s.gh.idle();
  return s;
};

type Started = Awaited<ReturnType<typeof startPending>>;

/** Switches PR 1's tab from `from` to `to` (logins and ids) and opens it again. */
const switchTab = async (
  s: Started,
  from: { userId: string },
  to: { userId: string; login: string },
): Promise<void> => {
  const acting = await json<PrActingPayload>(
    await fetch(`${s.pr}/acting`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-purr-identity": keyOf(from.userId) },
      body: JSON.stringify({ identityKey: keyOf(to.userId) }),
    }),
  );
  assert.equal(acting.identityKey, keyOf(to.userId));
  await s.identities.contextFor({ userId: to.userId }).account.ready;
  answerBuildAs(s.gh, 1, s.head.oid, to.login);
};

void test("after a switch the old identity's pending review is not shown, not submitted and intact on switching back", async (t) => {
  const s = await startPending(t, "purr-tab-pending-kept-");
  await switchTab(s, octocat, hubot);
  const asHubot = await json<ReviewPayload>(await fetch(`${s.pr}/review`, named(hubot.userId)));
  assert.equal(asHubot.pending, null, "octocat's pending review is not shown to hubot");
  await s.gh.idle();

  await switchTab(s, hubot, octocat);
  const back = await json<ReviewPayload>(await fetch(`${s.pr}/review`, named(octocat.userId)));
  assert.equal(back.pending?.id, "PRR_octocat", "intact on switching back");
  await s.gh.idle();
  assert.deepEqual(reviewWritesOf(s.gh), [], "never submitted or discarded");
});

void test("a review submit after a switch submits only the new identity's pending review", async (t) => {
  const s = await startPending(t, "purr-tab-pending-submit-");
  s.gh.respondAlways("reviews(states:[PENDING]", pendingAnswer("PRR_hubot"), { as: hubot.login });
  s.gh.respondAlways(
    "submitPullRequestReview",
    JSON.stringify({
      data: {
        submitPullRequestReview: {
          pullRequestReview: { state: "COMMENTED", url: "https://github.com/r/1" },
        },
      },
    }),
  );
  await switchTab(s, octocat, hubot);
  const opened = await fetch(`${s.pr}/session`, named(hubot.userId));
  assert.equal(opened.status, 200, await opened.clone().text());
  await s.gh.idle();

  const hubotCtx = s.identities.contextFor({ userId: hubot.userId });
  const res = await fetch(
    `${s.pr}/review/submit`,
    named(hubot.userId, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-purr-account": hubotCtx.account.revision(),
      },
      body: JSON.stringify({ body: "looks good", event: "COMMENT" }),
    }),
  );
  assert.equal(res.status, 200, await res.clone().text());
  const writes = reviewWritesOf(s.gh);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.login, hubot.login);
  assert.ok(writes[0]?.query.includes("PRR_hubot"), "hubot's pending review was submitted");
  assert.ok(!writes[0]?.query.includes("PRR_octocat"), "octocat's was not");
});
