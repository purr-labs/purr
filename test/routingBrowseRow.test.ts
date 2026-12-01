// The browse-row input (PR 4b, Task 13; spec §8.1 step 3): involvement pages carry the default
// identity's userId as `as` when another stored identity can act, the All page carries `as: null`,
// one identity (or a second needing sign-in) omits `as`, and opening a tab from an involvement row
// asks `GET …/acting?via=…` so step 3 binds without a notice or a routing read (while a restored
// tab's `X-Purr-Identity` or a remembered choice at step 2 still wins over `via`).

import { test } from "node:test";
import assert from "node:assert/strict";
import { PR_INVOLVEMENTS, type BrowsePayload, type PrActingPayload } from "@purr/api-types";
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

const getBrowse = async (prUrl: string, query: string): Promise<BrowsePayload> => {
  const origin = new URL(prUrl).origin;
  const res = await fetch(`${origin}/api/prs/browse?${query}`);
  return bodyOf<BrowsePayload>(res);
};

void test("an involvement page carries the default's id as as", async (t) => {
  const s = await startWith(t, "purr-route-browse-as-", { others: [hubot] });
  s.gh.respondAlways("search(query:$q", searchAnswer);

  const involvementFilters = PR_INVOLVEMENTS.filter((f) => f !== "all");
  assert.equal(involvementFilters.length, 6);
  for (const filter of involvementFilters) {
    const page = await getBrowse(s.pr, `filter=${filter}`);
    assert.equal(page.as, octocat.userId, `filter=${filter} should carry default userId as as`);
  }
});

void test("the All page and one identity carry no as", async (t) => {
  const two = await startWith(t, "purr-route-browse-all-", { others: [hubot] });
  two.gh.respondAlways("search(query:$q", searchAnswer);

  // With two identities that can act, `filter=all` answers `as: null` (both scoped and unscoped).
  const allScoped = await getBrowse(two.pr, "filter=all&scope=repo:octo/smoke");
  assert.equal("as" in allScoped, true);
  assert.equal(allScoped.as, null);
  const allUnscoped = await getBrowse(two.pr, "filter=all");
  assert.equal("as" in allUnscoped, true);
  assert.equal(allUnscoped.as, null);

  // With one identity, `as` is absent (and `as ?? null` is null) so single-identity wire keys stay unchanged.
  const one = await startSingleIdentity(t, "purr-route-browse-single-");
  one.gh.respondAlways("search(query:$q", searchAnswer);
  const singleInvolves = await getBrowse(one.pr, "filter=involves");
  assert.equal("as" in singleInvolves, false);
  assert.equal(singleInvolves.as ?? null, null);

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
      },
    ],
  });
  const hubotCtx = one.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal(one.identities.canActNow(hubot.userId, "not-signed-out"), false);

  const needsSignInPage = await getBrowse(one.pr, "filter=review-requested");
  assert.equal("as" in needsSignInPage, false);
  assert.equal(needsSignInPage.as ?? null, null);

  // Signing out the default while other identities are stored also carries no `as`: the browse
  // search could not run as the default's user.
  const carol = { login: "carol", userId: "U_carol" };
  const three = await startWith(t, "purr-route-browse-signed-out-", { others: [hubot, carol] });
  const lease = await three.gh.account.lease();
  await three.gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  assert.equal(three.gh.account.state().kind, "signed-out");
  const signedOutPage = await getBrowse(three.pr, "filter=involves");
  assert.equal("as" in signedOutPage, false);
  assert.equal(signedOutPage.as ?? null, null);
});

void test("a tab opened from a row asks with via and binds to it without a notice", async (t) => {
  const s = await startWith(t, "purr-route-browse-open-", { others: [hubot] });
  s.gh.respondAlways("search(query:$q", searchAnswer);
  // By design, step 3 (the row's identity) precedes step 4 (involvement): even though hubot is
  // the requested reviewer, opening from octocat's involvement row binds octocat with no read.
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [hubot.login] });
  s.gh.respondAlways("addComment(", addCommentAnswer);

  const page = await getBrowse(s.pr, "filter=involves");
  assert.equal(page.as, octocat.userId);

  const actingRes = await fetch(`${s.pr}/acting?via=${encodeURIComponent(page.as ?? "")}`);
  const acting = await bodyOf<PrActingPayload>(actingRes);
  assert.equal(acting.userId, octocat.userId);
  assert.equal(acting.notice, null);
  assert.equal(routingReads(s.gh).length, 0);
  assert.equal(permissionReads(s.gh).length, 0);

  // No unanswered guess notice: a content write posts immediately without asking.
  const commentRes = await fetch(`${s.pr}/review/conversation`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": acting.revision,
      "x-purr-identity": octocat.userId,
    },
    body: JSON.stringify({ body: "looks good" }),
  });
  assert.equal(commentRes.status, 200);
});

void test("a restored tab's remembered identity and a repo choice win over via", async (t) => {
  const s = await startWith(t, "purr-route-browse-precedence-", { others: [hubot] });

  // 1. A restored tab sends X-Purr-Identity (`hubot`); even if `?via=` names `octocat`, the
  //    preference wins without routing.
  const restoredRes = await fetch(`${s.pr}/acting?via=${octocat.userId}`, {
    headers: { "x-purr-identity": hubot.userId },
  });
  const restored = await bodyOf<PrActingPayload>(restoredRes);
  assert.equal(restored.userId, hubot.userId);
  assert.equal(restored.notice, null);
  assert.equal(routingReads(s.gh).length, 0);

  // 2. Remember `hubot` for `octo/smoke` (step 2); opening PR 2 from an `octocat` row (`?via=`)
  //    still binds `hubot` because step 2 precedes step 3.
  const putRes = await fetch(`${s.pr}/acting`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "x-purr-identity": hubot.userId,
    },
    body: JSON.stringify({ userId: hubot.userId, remember: "repo" }),
  });
  assert.equal(putRes.status, 200);

  const pr2Url = s.pr.replace(/\/1$/, "/2");
  const pr2Acting = await bodyOf<PrActingPayload>(
    await fetch(`${pr2Url}/acting?via=${octocat.userId}`),
  );
  assert.equal(pr2Acting.userId, hubot.userId);
  assert.equal(pr2Acting.notice, null);
  assert.deepEqual(pr2Acting.remembered, {
    scope: "repo",
    userId: hubot.userId,
    login: hubot.login,
  });
  assert.equal(routingReads(s.gh).length, 0);
});
