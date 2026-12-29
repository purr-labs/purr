// The browse-row input (PR 4b, Task 13; spec §8.1 step 3): with another stored identity that can
// act, involvement pages are merged (PR 5b, Task B1): no page-level `as`, each row's own `as`, and
// a complete row's `via`; the All page carries none either, one identity (or a second needing
// sign-in) omits `as`, and opening a tab from an involvement row asks `GET …/acting?via=…` so
// step 3 binds without a notice or a routing read (while a restored tab's `X-Purr-Identity` or a
// remembered choice at step 2 still wins over `via`).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PR_INVOLVEMENTS,
  type ListsBrowseBody,
  type ListsBrowsePayload,
  type PrActingPayload,
} from "@purr/api-types";
import { fingerprint } from "../src/account/fingerprints.ts";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  answerRoutingAs,
  asHubot,
  hubot,
  queryOf,
  startSingleIdentity,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { siblingPrUrl } from "./helpers/prServer.ts";
import { browseOf } from "./helpers/serverReads.ts";

/** `userId`'s identity key on github.com, spelled out as the wire names it. */
const keyOf = (userId: string): string => `github:github.com:${encodeURIComponent(userId)}`;

/** `value` as the wire names its identity: the identity key in place of the user id. */
const wireIdentity = <T extends { userId: string }>({
  userId,
  ...rest
}: T): Omit<T, "userId"> & { identityKey: string } => ({ ...rest, identityKey: keyOf(userId) });

const octocat = { login: "octocat", userId: "U_octocat" };

const searchAnswer = JSON.stringify({
  data: {
    search: {
      issueCount: 1,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          __typename: "PullRequest",
          number: 1,
          title: "PR 1",
          updatedAt: "2020-01-01T00:00:00Z",
          repository: { nameWithOwner: "octo/smoke" },
          commits: { nodes: [] },
        },
      ],
    },
    rateLimit: { cost: 1, remaining: 4900, resetAt: "2026-09-02T01:00:00Z" },
  },
});

const addCommentAnswer = JSON.stringify({
  data: { addComment: { commentEdge: { node: { id: "C1" } } } },
});

const routingReads = (gh: FakeGitHub) =>
  gh.requests().filter((r) => queryOf(r).includes("PurrPullRequestRouting"));

const permissionReads = (gh: FakeGitHub) =>
  gh.requests().filter((r) => queryOf(r).includes("PurrRepoPermission"));

const bodyOf = async <T>(response: Response): Promise<T> => {
  const text = await response.text();
  assert.ok(response.ok, `expected 2xx, got ${response.status}: ${text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  return JSON.parse(text) as T;
};

const getBrowse = (prUrl: string, asked: Partial<ListsBrowseBody>): Promise<ListsBrowsePayload> =>
  browseOf(new URL(prUrl).origin, asked);

void test("an involvement page is merged: no page-level as, and each row says whose list brought it", async (t) => {
  const s = await startWith(t, "purr-route-browse-as-", { others: [hubot] });
  s.gh.respondAlways("search(query:$q", searchAnswer);

  const involvementFilters = PR_INVOLVEMENTS.filter((f) => f !== "all");
  assert.equal(involvementFilters.length, 6);
  for (const filter of involvementFilters) {
    const page = await getBrowse(s.pr, { filter });
    assert.ok(!("as" in page), `filter=${filter} carries a page-level as`);
    assert.deepEqual(page.rows[0]?.as, [keyOf(octocat.userId)], `filter=${filter} row as`);
  }
});

void test("the All page and one identity carry no as", async (t) => {
  const two = await startWith(t, "purr-route-browse-all-", { others: [hubot] });
  two.gh.respondAlways("search(query:$q", searchAnswer);

  // With two identities that can act, `filter=all` carries no page-level `as` either (B2).
  const allScoped = await getBrowse(two.pr, { filter: "all", scope: "repo:github.com/octo/smoke" });
  assert.equal("as" in allScoped, false);
  const allUnscoped = await getBrowse(two.pr, { filter: "all" });
  assert.equal("as" in allUnscoped, false);

  // With one identity, `as` is absent (and `as ?? null` is null) so single-identity wire keys stay unchanged.
  const one = await startSingleIdentity(t, "purr-route-browse-single-");
  one.gh.respondAlways("search(query:$q", searchAnswer);
  const singleInvolves = await getBrowse(one.pr, { filter: "involves" });
  assert.equal("as" in singleInvolves, false);

  // Adding a second stored identity that needs sign-in (no keychain entry) still carries no `as`.
  const saved = one.gh.account.settings.get();
  one.gh.account.settings.set({
    ...saved,
    identities: [
      ...(saved.identities ?? []),
      {
        userId: hubot.userId,
        login: hubot.login,
        source: "app",
        confirmed: true,
        addedAt: new Date(0).toISOString(),
        color: "teal",
      },
    ],
  });
  const hubotCtx = one.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal(one.identities.canActNow(hubot.userId, "not-signed-out"), false);

  const needsSignInPage = await getBrowse(one.pr, { filter: "review-requested" });
  assert.equal("as" in needsSignInPage, false);

  // Signing out the default while other identities are stored also carries no `as`: the browse
  // search could not run as the default's user.
  const carol = { login: "carol", userId: "U_carol" };
  const three = await startWith(t, "purr-route-browse-signed-out-", { others: [hubot, carol] });
  const lease = await three.gh.account.lease();
  await three.gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  assert.equal(three.gh.account.state().kind, "signed-out");
  const signedOutPage = await getBrowse(three.pr, { filter: "involves" });
  assert.equal("as" in signedOutPage, false);
});

const emptySearchAnswer = JSON.stringify({
  data: {
    search: {
      issueCount: 0,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [],
    },
    rateLimit: { cost: 1, remaining: 4900, resetAt: "2026-09-02T01:00:00Z" },
  },
});

void test("a tab opened from a row asks with via and binds to it without a notice", async (t) => {
  const s = await startWith(t, "purr-route-browse-open-", { others: [hubot] });
  await s.identities.contextFor(asHubot).account.ready;
  s.gh.respondAlways("search(query:$q", searchAnswer, { as: octocat.login });
  s.gh.respondAlways("search(query:$q", emptySearchAnswer, { as: hubot.login });
  // By design, step 3 (the row's identity) precedes step 4 (involvement): even though hubot is
  // the requested reviewer, opening from octocat's involvement row binds octocat with no read.
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });
  s.gh.respondAlways("addComment(", addCommentAnswer);

  const page = await getBrowse(s.pr, { filter: "involves" });
  // hubot is live and answered empty, so octocat's row is complete and carries its via.
  const via = page.rows[0]?.via;
  assert.deepEqual(via, [keyOf(octocat.userId)]);

  const actingRes = await fetch(`${s.pr}/acting?via=${encodeURIComponent(via?.[0] ?? "")}`);
  const acting = await bodyOf<PrActingPayload>(actingRes);
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.equal(acting.notice, null);
  assert.equal(routingReads(s.gh).length, 0);
  assert.equal(permissionReads(s.gh).length, 0);

  // No unanswered guess notice: a content write posts immediately without asking.
  const commentRes = await fetch(`${s.pr}/review/conversation`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": acting.revision,
      "x-purr-identity": keyOf(octocat.userId),
    },
    body: JSON.stringify({ body: "looks good" }),
  });
  assert.equal(commentRes.status, 200);
});

/** `?via=` for each of `userIds`, named by identity key as a row names them. */
const viaQuery = (...userIds: string[]): string =>
  userIds.map((id) => `via=${encodeURIComponent(keyOf(id))}`).join("&");

void test("a row carrying octocat and hubot (complete) does not decide: routing reads involvement (step 4) and binds the involved identity", async (t) => {
  const s = await startWith(t, "purr-route-via-two-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });
  answerRoutingAs(s.gh, hubot.login, { requestedReviewers: [hubot.login] });

  const acting = await bodyOf<PrActingPayload>(
    await fetch(`${s.pr}/acting?${viaQuery(octocat.userId, hubot.userId)}`),
  );
  assert.ok(routingReads(s.gh).length > 0, "step 4 read involvement");
  assert.equal(acting.identityKey, keyOf(hubot.userId));
});

void test("a request with no via (an incomplete or Load-more row) reads involvement", async (t) => {
  const s = await startWith(t, "purr-route-via-none-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });
  answerRoutingAs(s.gh, hubot.login, { requestedReviewers: [hubot.login] });

  const acting = await bodyOf<PrActingPayload>(await fetch(`${s.pr}/acting`));
  assert.ok(routingReads(s.gh).length > 0);
  assert.equal(acting.identityKey, keyOf(hubot.userId));
});

void test("a complete single-chip row decides at step 3 with no request (list form)", async (t) => {
  const s = await startWith(t, "purr-route-via-one-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });

  const acting = await bodyOf<PrActingPayload>(
    await fetch(`${s.pr}/acting?${viaQuery(octocat.userId)}`),
  );
  assert.equal(acting.identityKey, keyOf(octocat.userId));
  assert.equal(acting.notice, null);
  assert.equal(routingReads(s.gh).length, 0);
});

void test("a row carrying hubot and a signed-out mona decides hubot: only candidates count", async (t) => {
  const s = await startWith(t, "purr-route-via-mona-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [octocat.login] });

  const acting = await bodyOf<PrActingPayload>(
    await fetch(`${s.pr}/acting?${viaQuery("U_mona", hubot.userId)}`),
  );
  assert.equal(acting.identityKey, keyOf(hubot.userId));
  assert.equal(acting.notice, null);
  assert.equal(routingReads(s.gh).length, 0);
});

void test("via params: a repeated id counts once, an unsafe id is ignored, and unknown ids cannot push a real one out", async (t) => {
  const s = await startWith(t, "purr-route-via-params-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [octocat.login] });
  answerRoutingAs(s.gh, hubot.login, { requestedReviewers: [octocat.login] });

  // The same id twice is one entry: it decides at step 3 with no read.
  const twice = await bodyOf<PrActingPayload>(
    await fetch(`${s.pr}/acting?${viaQuery(hubot.userId, hubot.userId)}`),
  );
  assert.equal(twice.identityKey, keyOf(hubot.userId));
  assert.equal(routingReads(s.gh).length, 0);

  // An unsafe value is ignored: the one safe candidate decides.
  const pr2 = siblingPrUrl(s.pr, 2);
  const unsafe = await bodyOf<PrActingPayload>(
    await fetch(`${pr2}/acting?${viaQuery(octocat.userId)}&via=${encodeURIComponent("a b\n")}`),
  );
  assert.equal(unsafe.identityKey, keyOf(octocat.userId));
  assert.equal(routingReads(s.gh).length, 0);

  // Many unknown ids between two candidates: both still count, so routing reads involvement.
  const pr3 = siblingPrUrl(s.pr, 3);
  const unknown = Array.from({ length: 12 }, (_, i) => `U_unknown${i}`);
  const flooded = await bodyOf<PrActingPayload>(
    await fetch(`${pr3}/acting?${viaQuery(octocat.userId, ...unknown, hubot.userId)}`),
  );
  assert.ok(routingReads(s.gh).length > 0);
  assert.equal(flooded.identityKey, keyOf(octocat.userId));
});

void test("a restored tab's remembered identity and a repo choice win over via", async (t) => {
  const s = await startWith(t, "purr-route-browse-precedence-", { others: [hubot] });

  // 1. A restored tab sends X-Purr-Identity (`hubot`); even if `?via=` names `octocat`, the
  //    preference wins without routing.
  const restoredRes = await fetch(
    `${s.pr}/acting?via=${encodeURIComponent(keyOf(octocat.userId))}`,
    {
      headers: { "x-purr-identity": keyOf(hubot.userId) },
    },
  );
  const restored = await bodyOf<PrActingPayload>(restoredRes);
  assert.equal(restored.identityKey, keyOf(hubot.userId));
  assert.equal(restored.notice, null);
  assert.equal(routingReads(s.gh).length, 0);

  // 2. Remember `hubot` for `octo/smoke` (step 2); opening PR 2 from an `octocat` row (`?via=`)
  //    still binds `hubot` because step 2 precedes step 3.
  const putRes = await fetch(`${s.pr}/acting`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "x-purr-identity": keyOf(hubot.userId),
    },
    body: JSON.stringify({ identityKey: keyOf(hubot.userId), remember: "repo" }),
  });
  assert.equal(putRes.status, 200);

  const pr2Url = siblingPrUrl(s.pr, 2);
  const pr2Acting = await bodyOf<PrActingPayload>(
    await fetch(`${pr2Url}/acting?via=${encodeURIComponent(keyOf(octocat.userId))}`),
  );
  assert.equal(pr2Acting.identityKey, keyOf(hubot.userId));
  assert.equal(pr2Acting.notice, null);
  assert.deepEqual(
    pr2Acting.remembered,
    wireIdentity({
      scope: "repo",
      userId: hubot.userId,
      login: hubot.login,
    }),
  );
  assert.equal(routingReads(s.gh).length, 0);
});
