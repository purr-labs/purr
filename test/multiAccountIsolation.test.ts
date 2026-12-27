// An account change touches only its identity's sessions (multi-account core, spec §5, §5.1):
// a principal change, a generation change or a removal of one identity resets that identity's
// viewer slices and per-PR controllers, and leaves the other identity's alone. PR 1 is bound
// to the default identity (octocat) and PR 2 to hubot, through the test hook.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CommitChecksPayload } from "@purr/api-types";
import { sessionFor } from "./helpers/prServer.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import {
  answerBuildAs,
  asHubot,
  eventually,
  hubot,
  moveDefault,
  moveHubot,
  pullRequest,
  queryOf,
  ref2,
  startTwoIdentities as start,
} from "./helpers/multiAccountServer.ts";
import { emptyReviewState } from "./helpers/ledger.ts";
import { getOrCreateAppDispatch } from "../src/appDispatch.ts";
import { historyGeneration } from "../src/historyGeneration.ts";
import type { GitHub } from "../src/github.ts";
import type { CommitCheck } from "../src/providers/operations.ts";
import { reconcileScopes } from "../src/reconcileScopes.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";
import { ALL_SCOPE_PARAMS, ensureScopesForRequest } from "../src/requestScopes.ts";
import type { Session } from "../src/review.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const jsonOf = async <T>(response: Response): Promise<T> => (await response.json()) as T;

/** Not the poller's status or batched queue read: PR 1's poller reads go as the default. */
const isNotPollerRead = (request: FakeRecordedRequest): boolean =>
  !/query PurrPullRequestStatus\(|q0: repository\(/.test(queryOf(request));

const isViewedMutation = (request: FakeRecordedRequest): boolean =>
  /markFileAsViewed|unmarkFileAsViewed/.test(queryOf(request));

const viewerReviewsOf = (gh: FakeGitHub, github: GitHub) =>
  getOrCreateAppDispatch(github, gh.connectivity, { owns: () => true }).viewerReviews;

const checkRun = (status: string, conclusion?: string): CommitCheck => ({
  kind: "run",
  name: "ci",
  status,
  ...(conclusion === undefined ? {} : { conclusion }),
  detailsUrl: null,
  startedAt: null,
  completedAt: null,
});

void test("a principal change on the default identity migrates its PR and leaves a hubot-bound session's viewer slice", async (t) => {
  const s = await start(t, "purr-iso-principal-");
  const { gh, sessions, hubotCtx, ref1 } = s;
  const entry1 = sessions.peekEntry(ref1);
  const entry2 = sessions.peekEntry(ref2);
  assert.ok(entry1?.reviewPayload && entry2?.reviewPayload, "both PRs read their review");
  assert.ok(viewerReviewsOf(gh, gh.github).peek(legacyKey(ref1)), "the default holds PR 1's slice");

  await gh.account.activateIdentity(hubot.userId);

  assert.equal(entry2.reviewPayload !== undefined, true, "PR 2 keeps its review");
  assert.ok(!entry2.viewerStale, "PR 2's viewer slice is not stale");
  assert.ok(
    viewerReviewsOf(gh, hubotCtx.github).peek(legacyKey(ref2)),
    "hubot's viewer reviews still hold PR 2",
  );
  // PR 1 stays octocat's: it leaves the default, which now serves hubot.
  assert.equal(sessions.peekEntry(ref1), undefined, "PR 1's session left memory");
  assert.equal(s.hook.servedBy(ref1), null, "PR 1's record was cleared");
  assert.deepEqual(s.hook.identityOf(ref1), { userId: "U_octocat" }, "PR 1 keeps its identity");
  assert.equal(viewerReviewsOf(gh, gh.github).peek(legacyKey(ref1)), undefined);
});

void test("removing the pinned identity resets only its sessions", async (t) => {
  const s = await start(t, "purr-iso-removed-");
  const { gh, sessions, hubotCtx, ref1, pr2, head } = s;
  const entry1 = sessions.peekEntry(ref1);
  assert.ok(entry1?.reviewPayload);
  const hubotDispatch = getOrCreateAppDispatch(hubotCtx.github, gh.connectivity, {
    owns: () => true,
  });

  await gh.account.removeIdentity(hubot.userId);
  await assert.rejects(hubotCtx.account.lease());

  assert.equal(sessions.peekEntry(ref2), undefined, "PR 2 is dropped from memory");
  assert.notEqual(
    getOrCreateAppDispatch(hubotCtx.github, gh.connectivity, { owns: () => true }),
    hubotDispatch,
    "hubot's dispatch was stopped with its context",
  );
  // PR 2 is re-routed to the default identity, the one identity left: no notice.
  answerBuildAs(gh, 2, head.oid, "octocat");
  const res = await fetch(`${pr2}/review`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(s.hook.identityOf(ref2), { userId: "U_octocat" });
  assert.equal(s.hook.notice(ref2), null);
  assert.equal(sessions.peekEntry(ref1), entry1, "PR 1's session stays");
  assert.ok(entry1.reviewPayload, "PR 1 keeps its review");
  assert.ok(!entry1.viewerStale, "PR 1's viewer slice is not stale");
});

void test("a signed-out pinned context swept on removal clears its PRs' per-PR state", async (t) => {
  const s = await start(t, "purr-iso-retire-signed-out-");
  const { gh, identities, controllers, hubotCtx, ref1 } = s;
  // hubot is signed out first: its removal later makes no transition of its own.
  await moveHubot(s);
  assert.equal(hubotCtx.account.state().kind, "signed-out");
  for (const key of [legacyKey(ref1), legacyKey(ref2)]) {
    controllers.boundedAckTokens.set(key, "token");
    controllers.reviewRefreshFailing.add(key);
  }
  const hubotGeneration = hubotCtx.account.generation();

  await gh.account.removeIdentity(hubot.userId);
  assert.ok(!identities.live().includes(hubotCtx), "the sweep retired hubot's context");

  // Retirement moves the generation without a transition: no account reset cleared them.
  assert.equal(hubotCtx.account.generation(), hubotGeneration + 1);
  assert.deepEqual([...controllers.boundedAckTokens.keys()], [legacyKey(ref1)]);
  assert.deepEqual([...controllers.reviewRefreshFailing], [legacyKey(ref1)]);
});

const FILE_COMMENT = { subjectType: "FILE", path: "file.txt", body: "draft", mode: "review" };

const postComment = (pr: string, revision: string): Promise<Response> =>
  fetch(`${pr}/review/comments`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Purr-Account": revision },
    body: JSON.stringify(FILE_COMMENT),
  });

void test("a pinned account's generation change keeps the default's pending review locks and commit checks", async (t) => {
  const s = await start(t, "purr-iso-locks-");
  const { gh, sessions, controllers, ref1, pr1, head } = s;
  const session1 = sessions.peek(ref1);
  assert.ok(session1);
  session1.commitChecks = new Map([[head.oid, [checkRun("COMPLETED", "SUCCESS")]]]);
  session1.commitChecksGeneration = gh.account.generation();
  const review = JSON.stringify({
    data: { addPullRequestReview: { pullRequestReview: { id: "PRR_1", body: "" } } },
  });
  // The first comment holds PR 1's pending-review lock while it creates the review.
  const gate = gh.respondWhenGated("addPullRequestReview(", review);
  gh.respondAlways("addPullRequestReview(", review);
  gh.respondAlways(
    "addPullRequestReviewThread",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_1" } } } }),
  );
  const first = postComment(pr1, gh.account.revision());
  await gate.reached();
  // The second waits behind it.
  const second = postComment(pr1, gh.account.revision());
  await eventually(
    () => (controllers.pendingReviewWaiters.get("octo/smoke#1")?.size ?? 0) > 0,
    "the second comment to park on the lock",
  );

  await moveHubot(s);
  gate.release();

  const [firstRes, secondRes] = await Promise.all([first, second]);
  assert.equal(firstRes.status, 200, await firstRes.clone().text());
  assert.equal(secondRes.status, 200, await secondRes.clone().text());
  assert.ok(session1.commitChecks, "PR 1's commit checks are kept");
});

void test("a pinned account's change resets only its own sessions and per-PR state", async (t) => {
  const s = await start(t, "purr-iso-pinned-reset-");
  const { gh, sessions, controllers, ref1, head } = s;
  const entry1 = sessions.peekEntry(ref1);
  const entry2 = sessions.peekEntry(ref2);
  assert.ok(entry1?.reviewPayload && entry2?.reviewPayload);
  for (const entry of [entry1, entry2]) {
    entry.session.commitChecks = new Map([[head.oid, [checkRun("COMPLETED", "SUCCESS")]]]);
  }
  entry1.session.commitChecksGeneration = gh.account.generation();
  entry2.session.commitChecksGeneration = s.hubotCtx.account.generation();
  for (const key of [legacyKey(ref1), legacyKey(ref2)]) {
    controllers.boundedAckTokens.set(key, "token");
    controllers.lastCompletedFingerprints.set(`${key}@${head.oid}`, "fingerprint");
    controllers.reviewRefreshFailing.add(key);
    controllers.rollupRefreshFailing.add(key);
  }

  // hubot's token is refused: its generation moves and it signs out.
  await moveHubot(s);

  assert.equal(entry2.session.commitChecks, undefined, "PR 2's commit checks are reset");
  assert.equal(entry2.reviewPayload, undefined, "PR 2's review is dropped");
  assert.equal(entry2.viewerStale, true, "PR 2's viewer slice is stale");
  assert.ok(entry1.session.commitChecks, "PR 1's commit checks are kept");
  assert.ok(entry1.reviewPayload, "PR 1 keeps its review");
  assert.ok(!entry1.viewerStale, "PR 1's viewer slice is not stale");
  const keys = (): string[][] => [
    [...controllers.boundedAckTokens.keys()],
    [...controllers.lastCompletedFingerprints.keys()],
    [...controllers.reviewRefreshFailing],
    [...controllers.rollupRefreshFailing],
  ];
  assert.deepEqual(
    keys(),
    [[legacyKey(ref1)], [`${legacyKey(ref1)}@${head.oid}`], [legacyKey(ref1)], [legacyKey(ref1)]],
    "only PR 1's per-PR state remains",
  );
});

const OLDER_REVIEWS = "reviews(last:100,before:$before";

const olderReviewReads = (gh: FakeGitHub): FakeRecordedRequest[] =>
  gh.requests().filter((r) => queryOf(r).includes(OLDER_REVIEWS));

void test("a pinned session's spent older-review page budget survives the default identity's change", async (t) => {
  const s = await start(t, "purr-iso-older-pages-");
  const { gh, sessions, pr2 } = s;
  const session2 = sessions.peek(ref2);
  assert.ok(session2);
  // A since baseline no known review names, and older pages that never name it.
  session2.reviewCommitsBefore = "cursor-1";
  gh.respondAlways(
    OLDER_REVIEWS,
    pullRequest({
      reviews: { pageInfo: { hasPreviousPage: true, startCursor: "cursor-1" }, nodes: [] },
    }),
    { as: hubot.login },
  );
  const sinceUnknown = `${pr2}/diff?path=file.txt&commit=since:${"e".repeat(40)}`;
  await fetch(sinceUnknown);
  await gh.idle();
  const spent = olderReviewReads(gh).length;
  assert.ok(spent > 1, "hubot paged older reviews until its budget was spent");

  await moveDefault(gh, "bob");
  await fetch(sinceUnknown);
  await gh.idle();
  assert.equal(olderReviewReads(gh).length, spent, "hubot's spent budget was not reset");
});

void test("an account's change resets the paging of its own sessions, not another server's or a local change's", async (t) => {
  const { gh, root, base, head } = await start(t, "purr-iso-older-pages-others-");
  const other = fakeGitHub(t, { host: "ghe.example.com" });
  // Each pages without end, and never finds the baseline asked for.
  let pages = 0;
  const olderReviewCommits = async () => {
    pages += 1;
    return { commits: [], before: "cursor-1" };
  };
  gh.github.olderReviewCommits = olderReviewCommits;
  other.github.olderReviewCommits = olderReviewCommits;
  const common = {
    ...sessionFor(root, [base.oid, head.oid], emptyReviewState()),
    reviewCommitsBefore: "cursor-1",
  };
  const servedBy = ({ account, github, connectivity }: FakeGitHub): Session => ({
    ...common,
    account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github,
      connectivity,
    },
  });
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double: only its provider's paging is asked
  const ofLocalChange = {
    ...common,
    source: { provider: "local", operations: { olderReviewCommits } },
    account: undefined,
    deps: undefined,
  } as unknown as Session;
  const url = new URL(`http://x/?since=${"e".repeat(40)}`);
  const pagesOf = async (session: Session): Promise<number> => {
    pages = 0;
    await ensureScopesForRequest(session, url, null, ALL_SCOPE_PARAMS);
    return pages;
  };
  const [own, onOtherHost] = [servedBy(gh), servedBy(other)];
  const budget = await pagesOf(own);
  assert.ok(budget > 1, "it pages until its budget is spent");
  assert.equal(await pagesOf(onOtherHost), budget);
  assert.equal(await pagesOf(ofLocalChange), budget);

  await moveDefault(gh, "bob");
  assert.equal(await pagesOf(own), budget, "the account's own session may page again");
  assert.equal(await pagesOf(onOtherHost), 0, "another host's spent budget was not reset");
  assert.equal(await pagesOf(ofLocalChange), 0, "nor a local change's");
});

void test("a reset at a lower generation never revives an older reconcile", async (t) => {
  const s = await start(t, "purr-iso-reconcile-");
  const { gh, hubotCtx, root, base, head } = s;
  await moveDefault(gh, "bob");
  assert.equal(gh.account.generation(), 2);
  // A session bound to the default account: moving default resets its reconcile epoch, and a
  // later reset on hubot at a lower generation must never revive the older reconcile.
  const session = {
    ...sessionFor(root, [base.oid, head.oid], emptyReviewState()),
    account: gh.account,
    deps: undefined,
  };
  const asked = Promise.withResolvers<void>();
  const historyRead = Promise.withResolvers<boolean>();
  const reconcile = reconcileScopes(
    session,
    () => {
      asked.resolve();
      return historyRead.promise;
    },
    () => {},
  );
  await asked.promise;

  await moveDefault(gh, "carol");
  assert.equal(gh.account.generation(), 3);
  await moveHubot(s);
  assert.equal(
    hubotCtx.account.generation(),
    2,
    "hubot's generation is the one the reconcile began at",
  );
  historyRead.resolve(true);
  await reconcile;

  assert.equal(historyGeneration(session), 0, "the old reconcile's result is not installed");
});

void test("commit checks of a bound session are judged by its own account's generation", async (t) => {
  const s = await start(t, "purr-iso-checks-");
  const { gh, sessions, hubotCtx, pr2, head } = s;
  const session2 = sessions.peek(ref2);
  assert.ok(session2);
  session2.commitChecks = new Map([[head.oid, [checkRun("COMPLETED", "SUCCESS")]]]);
  session2.commitChecksGeneration = hubotCtx.account.generation();
  const hubotGeneration = hubotCtx.account.generation();

  await moveDefault(gh, "bob");

  assert.equal(hubotCtx.account.generation(), hubotGeneration, "hubot's generation stays");
  assert.ok(session2.commitChecks, "PR 2's commit checks are kept");
  const before = gh.requests().length;
  const payload = await jsonOf<CommitChecksPayload>(await fetch(`${pr2}/commit-checks`));
  assert.equal(payload.checks[head.oid]?.overall, "success", "judged by hubot's generation");
  assert.deepEqual(
    gh
      .requests()
      .slice(before)
      .filter(isNotPollerRead)
      .filter((r) => r.accountKey === gh.account.key()),
    [],
    "no request went as the default identity",
  );
});

void test("rebinding drops the viewer slice and reads it again as the new identity", async (t) => {
  const s = await start(t, "purr-iso-rebind-");
  const { gh, hook, controllers, ref1, pr1, head } = s;
  assert.ok(viewerReviewsOf(gh, gh.github).peek(legacyKey(ref1)), "the default holds PR 1's slice");
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "300";
  t.after(() => {
    if (prevDebounce === undefined) delete process.env.PURR_VIEWED_DEBOUNCE_MS;
    else process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });
  // A check as the default identity queues its Viewed push, still in its debounce window.
  const checked = await fetch(`${pr1}/reviewed`, {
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
  // Per-PR controller state the default identity holds for PR 1, beside hubot's for PR 2.
  for (const key of [legacyKey(ref1), legacyKey(ref2)]) {
    controllers.boundedAckTokens.set(key, "token");
    controllers.lastCompletedFingerprints.set(`${key}@${head.oid}`, "fingerprint");
    controllers.reviewRefreshFailing.add(key);
    controllers.rollupRefreshFailing.add(key);
    controllers.inFlightReviewRefreshes.set(key, Promise.resolve());
  }

  await hook.rebind(ref1, asHubot);

  assert.deepEqual(
    [
      [...controllers.boundedAckTokens.keys()],
      [...controllers.lastCompletedFingerprints.keys()].filter((key) => key.endsWith(head.oid)),
      [...controllers.reviewRefreshFailing],
      [...controllers.rollupRefreshFailing],
      [...controllers.inFlightReviewRefreshes.keys()],
    ],
    [
      [legacyKey(ref2)],
      [`${legacyKey(ref2)}@${head.oid}`],
      [legacyKey(ref2)],
      [legacyKey(ref2)],
      [legacyKey(ref2)],
    ],
    "PR 1's per-PR state is not carried to its new identity; PR 2's stays",
  );

  assert.equal(
    viewerReviewsOf(gh, gh.github).peek(legacyKey(ref1)),
    undefined,
    "the default's viewer reviews no longer hold PR 1",
  );
  answerBuildAs(gh, 1, head.oid, hubot.login);
  const before = gh.requests().length;
  const res = await fetch(`${pr1}/review`);
  assert.equal(res.status, 200, await res.clone().text());
  await gh.idle();
  const after = gh.requests().slice(before).filter(isNotPollerRead);
  assert.ok(after.length > 0, "the review was read again");
  assert.deepEqual(
    after.filter((r) => r.login !== hubot.login),
    [],
    "every request went as hubot",
  );
  // Past the debounce window: the default's queued push was dropped with the slice.
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(gh.requests().filter(isViewedMutation), [], "no Viewed flag was pushed");
});
