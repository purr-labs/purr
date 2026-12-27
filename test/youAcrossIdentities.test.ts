// "You" means all your identities (PR 5a, Task A3; spec §4). With two stored identities that
// can act:
//   - `GET /api/auth` answers `you`, every stored identity's login in stored order;
//   - "since your last review" anchors on the newest review by any of your logins, read from
//     the one reviews query (its nodes name their author), and `lastReview.by` names the login
//     when it is not the tab's own; every rebuild keeps `by`;
//   - every path that reads the last review reads the same set;
//   - a blocked self-review submit on a session bound to a pinned identity re-checks as that
//     identity, never as the default.

import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { LastReviewPayload } from "@purr/api-types";
import { join } from "node:path";
import { fingerprint } from "../src/account/fingerprints.ts";
import { addEntry } from "../src/outbox.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { fileIdentityReach, IDENTITY_REACH_FILE } from "../src/reach.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { createBaseChangeDeps } from "../src/baseChange.ts";
import { adoptLastReview, attachLastReview, rereadLastReview } from "../src/review.ts";
import type { GitHubSession } from "../src/review.ts";
import { reconcileScopes } from "../src/reconcileScopes.ts";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { commitTree } from "./helpers/reviewScenario.ts";
import { initRepo, sessionFor } from "./helpers/prServer.ts";
import { emptyReviewState } from "./helpers/ledger.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtIdentityKey } from "./helpers/builtKeys.ts";
import {
  answerBuildAs,
  asHubot,
  eventually,
  hubot,
  moveHubot,
  queryOf,
  readyPr2,
  ref2,
  startTwoIdentities,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { openEvents } from "./helpers/sseClient.ts";

const octocat = { login: "octocat", userId: "U_octocat" };

// ---- GitHub's answers -------------------------------------------------------------------

interface ReviewNodeSpec {
  /** The review's author; null: GitHub names none; undefined: the node has no `author`. */
  author: string | null | undefined;
  oid: string;
  at: string;
  /** `viewerDidAuthor`: the asker wrote it. */
  mine?: boolean;
  state?: string;
}

const nodeOf = ({ author, oid, at, mine = false, state = "COMMENTED" }: ReviewNodeSpec) => ({
  state,
  submittedAt: at,
  viewerDidAuthor: mine,
  commit: { oid },
  ...(author === undefined ? {} : { author: author === null ? null : { login: author } }),
});

/** The reviews query's answer: GitHub says `login` is asking. */
const reviewsAnswer = (login: string, nodes: ReviewNodeSpec[]): string =>
  JSON.stringify({
    data: {
      viewer: { login },
      repository: {
        pullRequest: {
          baseRef: null,
          reviews: {
            pageInfo: { hasPreviousPage: false, startCursor: null },
            nodes: nodes.map(nodeOf),
          },
          timelineItems: { nodes: [] },
        },
      },
    },
  });

/** Every reviews query sent as `asker` answers `nodes` from now on. */
const answerReviewsAs = (gh: FakeGitHub, asker: string, nodes: ReviewNodeSpec[]): void => {
  gh.respondAlways("viewer{login}", reviewsAnswer(asker, nodes), { as: asker });
};

const variablesOf = (request: FakeRecordedRequest): Record<string, unknown> => {
  const body: unknown = request.body;
  if (typeof body !== "object" || body === null || !("variables" in body)) return {};
  const variables: unknown = body.variables;
  return typeof variables === "object" && variables !== null ? { ...variables } : {};
};

const reviewReads = (gh: FakeGitHub, login: string): FakeRecordedRequest[] =>
  gh.requests().filter((r) => queryOf(r).includes("viewer{login}") && r.login === login);

const ownReviewReads = (gh: FakeGitHub): FakeRecordedRequest[] =>
  gh.requests().filter((r) => queryOf(r).includes("author:$login"));

// ---- the server ------------------------------------------------------------------------

const bodyOf = async (response: Response): Promise<Record<string, unknown>> => {
  const text = await response.text();
  assert.ok(response.ok, `expected 2xx, got ${response.status}: ${text}`);
  const parsed: unknown = JSON.parse(text);
  return typeof parsed === "object" && parsed !== null ? { ...parsed } : {};
};

type Started = Awaited<ReturnType<typeof startWith>>;

/** octocat (the default) and hubot stored; PR 1 open as octocat, PR 2 not opened yet. */
const startBoth = async (t: TestContext, prefix: string): Promise<Started> => {
  const s = await startWith(t, prefix, { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  return s;
};

/** Opens PR 2 bound to hubot, with whatever review answers the test registered; its session. */
const openPr2AsHubot = async (
  s: Started,
  author = "author",
): Promise<{ lastReview?: LastReviewPayload | null; viewerLogin?: string }> => {
  readyPr2(s.root, s.head.oid);
  await s.hook.rebind(ref2, asHubot);
  await s.identities.contextFor(asHubot).account.ready;
  answerBuildAs(s.gh, 2, s.head.oid, hubot.login, author);
  const session = await bodyOf(await fetch(`${s.pr2}/session`));
  await s.gh.idle();
  return session;
};

const servedPr2 = (s: Started): GitHubSession => {
  const session = s.sessions.peek(ref2);
  assert.ok(session, "PR 2 is served");
  return session;
};

// ---- the "you" set on the auth answer ----------------------------------------------------

void test("GET /api/auth keeps you [octocat, hubot] while two identities are stored even when hubot signs out, and drops you when hubot is removed", async (t) => {
  const s = await startTwoIdentities(t, "purr-you-auth-");
  const origin = new URL(s.pr1).origin;
  const both = await bodyOf(await fetch(`${origin}/api/auth`));
  assert.deepEqual(both.you, [octocat.login, hubot.login]);

  await moveHubot(s);
  const signedOutPeer = await bodyOf(await fetch(`${origin}/api/auth`));
  assert.deepEqual(
    signedOutPeer.you,
    [octocat.login, hubot.login],
    "a signed-out stored identity still counts as you",
  );

  await s.identities.default.account.removeIdentity(hubot.userId);
  const alone = await bodyOf(await fetch(`${origin}/api/auth`));
  assert.ok(!("you" in alone), "a single stored identity has no you set");
});

void test("GET /api/auth answers anyCanAct only with two stored identities: true while one can act, false once none can", async (t) => {
  const s = await startTwoIdentities(t, "purr-any-can-act-");
  const origin = new URL(s.pr1).origin;
  assert.equal((await bodyOf(await fetch(`${origin}/api/auth`))).anyCanAct, true);

  const lease = await s.gh.account.lease();
  await s.gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  const defaultOut = await bodyOf(await fetch(`${origin}/api/auth`));
  assert.equal(defaultOut.state, "signed-out");
  assert.equal(defaultOut.anyCanAct, true, "hubot can still act");

  await moveHubot(s);
  assert.equal((await bodyOf(await fetch(`${origin}/api/auth`))).anyCanAct, false);

  await s.identities.default.account.removeIdentity(hubot.userId);
  const alone = await bodyOf(await fetch(`${origin}/api/auth`));
  assert.ok(!("anyCanAct" in alone), "a single stored identity's answer is unchanged");
});

void test("GET /api/auth appends team:<org>/<slug> entries from persisted reach to you without feeding them into review author lookups", async (t) => {
  const s = await startTwoIdentities(t, "purr-you-teams-");
  const origin = new URL(s.pr1).origin;
  const storedHubot = s.identities.default.account
    .identities()
    .find((entry) => entry.userId === hubot.userId);
  const reach = fileIdentityReach(join(s.stateDirectory, IDENTITY_REACH_FILE));
  const now = Date.now();
  reach.setRefreshed(
    hubot.userId,
    {
      refreshedAt: new Date(now).toISOString(),
      credentialAt: storedHubot?.credentialAt ?? null,
      complete: { orgs: true, repos: true, teams: true },
      orgs: ["acme"],
      repos: ["acme/api"],
      privateRepos: [],
      teams: ["acme/backend"],
      needsAuthorising: [],
    },
    now,
  );

  const auth = await bodyOf(await fetch(`${origin}/api/auth`));
  assert.deepEqual(auth.you, [octocat.login, hubot.login, "team:acme/backend"]);
});

// ---- the baseline ------------------------------------------------------------------------

void test("a tab bound to hubot uses octocat's newer review as the baseline; lastReview.by is octocat; the request log has one query pullRequest.reviews", async (t) => {
  const s = await startBoth(t, "purr-you-baseline-other-");
  answerReviewsAs(s.gh, hubot.login, [
    { author: hubot.login, oid: s.base.oid, at: "2026-09-01T00:01:00Z", mine: true },
    { author: octocat.login, oid: s.head.oid, at: "2026-09-01T00:05:00Z", state: "APPROVED" },
  ]);
  const session = await openPr2AsHubot(s);
  assert.equal(session.viewerLogin, hubot.login);
  assert.equal(session.lastReview?.reviewedOid, s.head.oid);
  assert.equal(session.lastReview?.state, "APPROVED");
  assert.equal(session.lastReview?.by, octocat.login);
  assert.equal(reviewReads(s.gh, hubot.login).length, 1, "one query reads the reviews");
  assert.deepEqual(ownReviewReads(s.gh), [], "no per-login query");
});

void test("the tab's own newer review wins over an older one by the other identity; by is absent", async (t) => {
  const s = await startBoth(t, "purr-you-baseline-own-");
  answerReviewsAs(s.gh, hubot.login, [
    { author: octocat.login, oid: s.head.oid, at: "2026-09-01T00:01:00Z" },
    { author: hubot.login, oid: s.base.oid, at: "2026-09-01T00:05:00Z", mine: true },
  ]);
  const session = await openPr2AsHubot(s);
  assert.equal(session.lastReview?.reviewedOid, s.base.oid);
  assert.ok(session.lastReview && !("by" in session.lastReview), "the own review names no by");
});

void test("a review by a login outside the set, or a node without author, is ignored", async (t) => {
  const s = await startBoth(t, "purr-you-baseline-outside-");
  answerReviewsAs(s.gh, hubot.login, [
    { author: hubot.login, oid: s.base.oid, at: "2026-09-01T00:01:00Z", mine: true },
    { author: "ghost", oid: s.head.oid, at: "2026-09-01T00:03:00Z" },
    { author: undefined, oid: s.head.oid, at: "2026-09-01T00:04:00Z" },
    { author: null, oid: s.head.oid, at: "2026-09-01T00:05:00Z" },
  ]);
  const session = await openPr2AsHubot(s);
  assert.equal(session.lastReview?.reviewedOid, s.base.oid);
  assert.ok(session.lastReview && !("by" in session.lastReview));
});

void test("with a second identity stored even while needing sign-in, its newer review on the page still counts as your baseline", async (t) => {
  const s = await startTwoIdentities(t, "purr-you-baseline-cannot-act-");
  await moveHubot(s);
  answerReviewsAs(s.gh, octocat.login, [
    { author: octocat.login, oid: s.base.oid, at: "2026-09-01T00:01:00Z", mine: true },
    { author: hubot.login, oid: s.head.oid, at: "2026-09-01T00:05:00Z", state: "APPROVED" },
  ]);
  const session = s.sessions.peek(s.ref1);
  assert.ok(session, "PR 1 is served as octocat");
  assert.equal(await rereadLastReview(session), true);
  assert.equal(session.lastReview?.reviewedOid, s.head.oid);
  assert.equal(session.lastReview?.by, hubot.login);
});

void test("a full first page with none of yours runs the own-review fallback once per login", async (t) => {
  const s = await startBoth(t, "purr-you-baseline-fallback-");
  answerReviewsAs(
    s.gh,
    hubot.login,
    Array.from({ length: 100 }, () => ({
      author: "ghost",
      oid: s.head.oid,
      at: "2026-09-01T00:09:00Z",
    })),
  );
  const own: Record<string, ReviewNodeSpec[]> = {
    [hubot.login]: [
      { author: hubot.login, oid: s.base.oid, at: "2026-09-01T00:01:00Z", mine: true },
    ],
    [octocat.login]: [{ author: octocat.login, oid: s.head.oid, at: "2026-09-01T00:05:00Z" }],
  };
  s.gh.respondAlways("author:$login", (request) => {
    const login = String(variablesOf(request).login);
    return JSON.stringify({
      data: { repository: { pullRequest: { reviews: { nodes: (own[login] ?? []).map(nodeOf) } } } },
    });
  });
  const session = await openPr2AsHubot(s);
  assert.equal(session.lastReview?.reviewedOid, s.head.oid);
  assert.equal(session.lastReview?.by, octocat.login);
  const asked = ownReviewReads(s.gh);
  assert.deepEqual(asked.map((r) => String(variablesOf(r).login)).toSorted(), [
    hubot.login,
    octocat.login,
  ]);
  assert.ok(
    asked.every((r) => r.login === hubot.login),
    "each fallback goes as the tab's identity",
  );
});

// ---- `by` through every rebuild (I1) -------------------------------------------------------

void test("by survives a same-principal rebuild (lookup false), a failed lookup, adoptLastReview, and the base-moved scope refresh, publishing no change", async (t) => {
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-you-by-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = previous;
  });
  const root = initRepo(t, "purr-you-by-");
  const oids = [
    commitTree(root, { "a.ts": "1\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n" }, "c1"),
    commitTree(root, { "a.ts": "1\n2\n3\n" }, "c2"),
  ];
  const gh = fakeGitHub(t);
  const withDeps = (session: GitHubSession): GitHubSession => {
    session.account = gh.account;
    session.owner = { scope: gh.scope, account: gh.account };
    session.deps = {
      ...session.deps,
      capabilities: PROVIDER_COLUMNS.github,
      github: gh.github,
      connectivity: gh.connectivity,
      account: gh.account,
      baseChangeDeps: createBaseChangeDeps({
        github: gh.github,
        connectivity: gh.connectivity,
        account: gh.account,
        scope: gh.scope,
      }),
      // The server's set: the fake's own login (octocat) and hubot.
      youLogins: () => [octocat.login, hubot.login],
    };
    return session;
  };
  const session = withDeps(sessionFor(root, oids, emptyReviewState()));
  answerReviewsAs(gh, octocat.login, [
    { author: octocat.login, oid: oids[1]!, at: "2026-10-01T12:00:00Z", mine: true },
    { author: hubot.login, oid: oids[2]!, at: "2026-10-01T12:05:00Z" },
  ]);
  await attachLastReview(session);
  const read = session.lastReview;
  assert.equal(read?.reviewedOid, oids[2]);
  assert.equal(read?.by, hubot.login);

  // A same-principal rebuild carries it, with no lookup.
  let revision = session.ledger.revision;
  await attachLastReview(
    session,
    session.lastReview,
    session.viewerLogin,
    session.reviewCommits,
    session.reviewCommitsBefore,
    undefined,
    { lookup: false },
  );
  assert.equal(session.lastReview, read, "carried with no lookup");
  assert.equal(session.ledger.revision, revision, "a carried review publishes no change");

  // A lookup that fails carries it.
  gh.respondAlways("viewer{login}", { status: 500, body: "boom" }, { as: octocat.login });
  revision = session.ledger.revision;
  await attachLastReview(
    session,
    session.lastReview,
    session.viewerLogin,
    session.reviewCommits,
    session.reviewCommitsBefore,
  );
  assert.equal(session.lastReview, read, "carried over a failed lookup");
  assert.equal(session.ledger.revision, revision, "a failed lookup publishes no change");

  // A rebuild adopts the serving session's newer review.
  const rebuilt = withDeps(sessionFor(root, oids, emptyReviewState()));
  rebuilt.viewerLogin = session.viewerLogin;
  await adoptLastReview(rebuilt, session);
  assert.deepEqual(rebuilt.lastReview, read, "adopted with its by");

  // The scope refresh after the base moved rebuilds the payload from the stored one (its since
  // scope is not resolved on this session yet, so it rebuilds). Resolving the scope publishes
  // its own landing; the review itself is not replaced when the rebuild equals it.
  const refreshed = withDeps(sessionFor(root, oids, emptyReviewState()));
  refreshed.lastReview = read;
  await reconcileScopes(
    refreshed,
    () => false,
    () => {},
  );
  assert.equal(refreshed.lastReview, read, "an unchanged rebuild installs nothing");
});

// ---- every review-deps path reads the set (I2) ----------------------------------------------

/** octocat's review, newer than any of hubot's, from now on for every read sent as hubot. */
const octocatReviewed = (s: Started): void => {
  answerReviewsAs(s.gh, hubot.login, [
    { author: octocat.login, oid: s.head.oid, at: "2026-09-01T00:05:00Z", state: "APPROVED" },
  ]);
};

const pr2Baseline = (s: Started): string | undefined => {
  const last = s.sessions.peek(ref2)?.lastReview;
  return last ? `${last.reviewedOid}:${last.by ?? "-"}` : undefined;
};

void test("the set reaches every review-deps path: session build, re-read after an own post, after-swap (server.ts:5644), refresh", async (t) => {
  const expected = (s: Started) => `${s.head.oid}:${octocat.login}`;

  await t.test("session build", async (tt) => {
    const s = await startBoth(tt, "purr-you-paths-build-");
    octocatReviewed(s);
    await openPr2AsHubot(s);
    assert.equal(pr2Baseline(s), expected(s));
  });

  await t.test("re-read after an own post", async (tt) => {
    const s = await startBoth(tt, "purr-you-paths-reread-");
    await openPr2AsHubot(s);
    assert.equal(pr2Baseline(s), undefined);
    octocatReviewed(s);
    assert.equal(await rereadLastReview(servedPr2(s)), true);
    assert.equal(pr2Baseline(s), expected(s));
  });

  await t.test("after-swap", async (tt) => {
    const s = await startBoth(tt, "purr-you-paths-swap-");
    await openPr2AsHubot(s);
    octocatReviewed(s);
    // The refresh rebuilds PR 2 as hubot.
    answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
    const res = await fetch(`${s.pr2}/refresh`, {
      method: "POST",
      headers: { "X-Purr-Account": s.identities.contextFor(asHubot).account.revision() },
    });
    assert.equal(res.status, 200, await res.text());
    await eventually(() => pr2Baseline(s) === expected(s), "the after-swap read installs it");
  });

  await t.test("refresh", async (tt) => {
    const s = await startBoth(tt, "purr-you-paths-refresh-");
    await openPr2AsHubot(s);
    octocatReviewed(s);
    const entry = s.sessions.peekEntry(ref2);
    assert.ok(entry);
    entry.viewerStale = true;
    assert.equal((await fetch(`${s.pr2}/session`)).status, 200);
    await eventually(() => pr2Baseline(s) === expected(s), "the viewer refresh installs it");
  });
});

// ---- the outbox replay --------------------------------------------------------------------

void test("after octocat's outbox replay on a PR served as hubot, the re-read baseline is octocat's review", async (t) => {
  const s = await startBoth(t, "purr-you-replay-");
  await openPr2AsHubot(s);
  assert.equal(pr2Baseline(s), undefined);
  s.gh.respondAlways(
    "ReviewThreadPullRequest(",
    JSON.stringify({ data: { node: { pullRequest: { id: "PR_smoke2" } } } }),
  );
  s.gh.respondAlways(
    "addPullRequestReviewThreadReply(",
    JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: "C" } } } }),
  );
  addEntry(
    "octo/smoke",
    2,
    "PR_smoke2",
    { kind: "reply", threadId: "PRRT_1", body: "thanks" },
    { host: "github.com", userId: octocat.userId, login: octocat.login },
    storageRoot("state", "github.com"),
  );
  octocatReviewed(s);
  s.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  s.gh.connectivity.reportGitHubSuccess();
  await eventually(
    () =>
      s.gh
        .requests()
        .some(
          (r) => queryOf(r).includes("addPullRequestReviewThreadReply(") && r.login === "octocat",
        ),
    "octocat's reply sent",
  );
  await eventually(() => pr2Baseline(s) === `${s.head.oid}:${octocat.login}`, "the re-read");
});

// ---- the submit re-check (correction 10) ---------------------------------------------------

void test("a blocked self-review submit on a hubot-bound session re-checks as hubot and leaves session.viewerLogin hubot", async (t) => {
  const s = await startBoth(t, "purr-you-submit-");
  const opened = await openPr2AsHubot(s, hubot.login);
  assert.equal(opened.viewerLogin, hubot.login);
  const seen = s.gh.requests().length;
  const res = await fetch(`${s.pr2}/review/submit`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.identities.contextFor(asHubot).account.revision(),
    },
    body: JSON.stringify({ event: "APPROVE", body: "x" }),
  });
  assert.equal(res.status, 400, await res.clone().text());
  assert.deepEqual(await res.json(), {
    error: "GitHub does not allow approving your own pull request. Leave a comment review instead.",
  });
  await s.gh.idle();
  assert.deepEqual(
    s.gh
      .requests()
      .slice(seen)
      .map(
        (r) =>
          `${queryOf(r).includes("viewer { id login }") ? "viewer" : queryOf(r)} as ${r.login}`,
      ),
    ["viewer as hubot"],
  );
  const after = await bodyOf(await fetch(`${s.pr2}/session`));
  assert.equal(after.viewerLogin, hubot.login, "session.viewerLogin changed");
});

/** A session answer's `lastReview`, or null. */
const lastReviewOf = (body: Record<string, unknown>): Record<string, unknown> | null =>
  typeof body.lastReview === "object" && body.lastReview !== null ? { ...body.lastReview } : null;

/** A `review-published` event's ledger revision, or -1. */
const publishedRevisionOf = (data: unknown): number => {
  const stamp = typeof data === "object" && data !== null && "stamp" in data ? data.stamp : null;
  return typeof stamp === "object" && stamp !== null && "revision" in stamp
    ? Number(stamp.revision)
    : -1;
};

void test("removing the identity whose review was the baseline re-reads every open session's baseline with the remaining set and tells every window", async (t) => {
  const s = await startWith(t, "purr-you-baseline-removed-", { others: [hubot] });
  answerReviewsAs(s.gh, octocat.login, [
    { author: octocat.login, oid: s.base.oid, at: "2026-09-01T00:01:00Z", mine: true },
    { author: hubot.login, oid: s.head.oid, at: "2026-09-01T00:05:00Z", state: "APPROVED" },
  ]);
  const opened = await bodyOf(await fetch(`${s.pr}/session`));
  await s.gh.idle();
  const before = lastReviewOf(opened);
  assert.equal(before?.reviewedOid, s.head.oid);
  assert.equal(before?.by, hubot.login);

  const origin = new URL(s.pr).origin;
  const events = await openEvents(origin);
  t.after(() => events.close());
  const removed = await fetch(`${origin}/api/auth/identities/remove`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    body: JSON.stringify({ identityKey: builtIdentityKey("github.com", hubot.userId) }),
  });
  assert.equal(removed.status, 200, await removed.clone().text());
  // The removal marked the session stale: a re-read with the remaining set is owed. Waiting
  // for any `review-published` is not enough: that re-read's own scope landing publishes
  // through the ledger before the baseline installs.
  const entry = s.sessions.peekEntry(s.ref);
  assert.ok(entry?.viewerStale, "the removal leaves the session's baseline stale");
  await eventually(
    () => !entry.viewerStale && !entry.viewerRefresh,
    "a re-read with the remaining set",
  );
  // The viewer refresh installs the re-read baseline through the PR's ledger, which every
  // window hears as `review-published`.
  const installedAt = entry.session.ledger.revision;
  await eventually(
    () =>
      events.events.some(
        (e) => e.name === "review-published" && publishedRevisionOf(e.data) >= installedAt,
      ),
    "review-published for the re-read",
  );
  const after = await bodyOf(await fetch(`${s.pr}/session`));
  const lastReview = lastReviewOf(after);
  assert.equal(lastReview?.reviewedOid, s.base.oid, "the remaining identity's own baseline");
  assert.ok(lastReview && !("by" in lastReview));
});

void test("removing an identity while a baseline re-read with the old set is in flight re-reads once more with the remaining set", async (t) => {
  const mona = { login: "mona", userId: "U_mona" };
  const s = await startWith(t, "purr-you-baseline-race-", { others: [hubot, mona] });
  const nodes: ReviewNodeSpec[] = [
    { author: octocat.login, oid: s.base.oid, at: "2026-09-01T00:01:00Z", mine: true },
    { author: hubot.login, oid: s.head.oid, at: "2026-09-01T00:05:00Z", state: "APPROVED" },
  ];
  answerReviewsAs(s.gh, octocat.login, nodes);
  assert.equal(lastReviewOf(await bodyOf(await fetch(`${s.pr}/session`)))?.by, hubot.login);
  await s.gh.idle();

  const origin = new URL(s.pr).origin;
  const remove = async (userId: string): Promise<void> => {
    const res = await fetch(`${origin}/api/auth/identities/remove`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
      body: JSON.stringify({ identityKey: builtIdentityKey("github.com", userId) }),
    });
    assert.equal(res.status, 200, await res.clone().text());
  };
  // Removing mona starts a re-read with octocat + hubot; hold it while hubot is removed too.
  const gate = s.gh.respondWhenGated("viewer{login}", reviewsAnswer(octocat.login, nodes), {
    as: octocat.login,
  });
  await remove(mona.userId);
  await gate.reached();
  const entry = s.sessions.peekEntry(s.ref);
  assert.ok(entry?.viewerRefresh, "the old-set re-read is in flight");
  await remove(hubot.userId);
  gate.release();

  await eventually(
    () => !entry.viewerStale && !entry.viewerRefresh,
    "a re-read with the remaining set",
  );
  const after = lastReviewOf(await bodyOf(await fetch(`${s.pr}/session`)));
  assert.equal(after?.reviewedOid, s.base.oid, "hubot no longer supplies the baseline");
  assert.ok(after && !("by" in after));
});
