// "Changes since my last review": the viewer's-last-review GraphQL query and
// its mapping, the three awkward resolution cases (no prior review, a
// force-pushed-away review commit, a review at head), and the scope's own
// range assembly — the file list must equal `git diff <reviewedOid>..<head>`,
// with blobs (and so reviewed state) resolved at head.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { installFakeGh } from "./helpers/fakeGh.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  isOnline,
  reportGhFailure,
  resetForTests as resetConnectivity,
} from "../src/connectivity.ts";
import { viewerLastReview } from "../src/github.ts";
import { parseSinceScope, resolveSince, sinceScope } from "../src/range.ts";
import {
  attachLastReview,
  diffFor,
  rangeView,
  resolveLastReview,
  setFileReviewed,
} from "../src/review.ts";
import type { Session } from "../src/review.ts";
import { parseCommitParam, requireCommit, requireSince } from "../src/server.ts";

const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
};

/** Isolates every test's `persist()` call from the real state dir. */
const isolateState = (t: TestContext): void => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-since-state-") });
};

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

/**
 * A PR of three commits past base (same shape as the range tests' fixture):
 * c1 touches a.ts, c2 touches b.ts and adds c.ts, c3 rewrites b.ts. Plus
 * `orphan` — a commit built on c1 and then abandoned, standing in for a
 * force-pushed-away review commit whose nearest surviving ancestor is c1.
 */
const buildFixture = (t: TestContext) => {
  const root = tmpDir(t, "purr-since-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  const oid = (rev = "HEAD") => shell(root, `git rev-parse ${rev}`).trim();

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "b.ts"), "export const b = 1;\n");
  commit("base");
  const base = oid();

  writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
  commit("c1");
  const c1 = oid();

  // The abandoned line of history: a commit on top of c1 that the "force
  // push" then replaced. Its object survives locally (purr had fetched it),
  // which is exactly when the nearest-ancestor fallback can work.
  writeFileSync(join(root, "a.ts"), "export const a = 99;\n");
  commit("orphan");
  const orphan = oid();
  shell(root, `git reset -q --hard ${c1}`);

  writeFileSync(join(root, "b.ts"), "export const b = 2;\n");
  writeFileSync(join(root, "c.ts"), "export const c = 1;\n");
  commit("c2");
  const c2 = oid();

  writeFileSync(join(root, "b.ts"), "export const b = 3;\n");
  commit("c3");
  const c3 = oid();

  return { root, base, c1, c2, c3, orphan };
};

const fakeSession = (
  root: string,
  base: string,
  head: string,
  commits: { oid: string }[],
): Session => ({
  repo: "o/r",
  // Only `.commits` and `.id` are read off the PR here.
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  pr: { id: "PR_kwDO_fake", number: 1, commits } as Session["pr"],
  head,
  base,
  state: { approved: {}, collapsed: [], notes: [], marks: [] },
  dir: root,
});

interface WireReviewNode {
  state: string;
  submittedAt: string | null;
  viewerDidAuthor: boolean;
  commit: { oid: string } | null;
}

const reviewNode = (overrides: Partial<WireReviewNode> = {}): WireReviewNode => ({
  state: "COMMENTED",
  submittedAt: "2026-08-31T10:00:00Z",
  viewerDidAuthor: true,
  commit: { oid: "f".repeat(40) },
  ...overrides,
});

/** The one GraphQL response behind the anchor: viewer login + non-PENDING reviews. */
const REVIEWS_RESPONSE = (nodes: WireReviewNode[], login = "octocat") =>
  JSON.stringify({
    data: {
      viewer: { login },
      repository: { pullRequest: { reviews: { nodes } } },
    },
  });

/**
 * A `latestReviews` entry exactly as `gh pr view --json latestReviews` reports
 * it: gh never selects the review's commit, so `commit` is always the zero
 * value `{ oid: "" }` (verified live, gh 2.101, on every PR checked).
 */
const latestReview = (login: string, state = "APPROVED", submittedAt = "2026-08-31T09:00:00Z") => ({
  id: `PRR_${login}`,
  author: { login },
  state,
  submittedAt,
  commit: { oid: "" },
});

/* ------------------------------------------------------ the GraphQL query */

void test("viewerLastReview takes ONE gh call and excludes only PENDING reviews", async (t) => {
  const gh = installFakeGh(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([reviewNode({ state: "CHANGES_REQUESTED" })]),
  );

  const lookup = await viewerLastReview("octo/purr", 7);
  assert.deepEqual(lookup, {
    login: "octocat",
    review: {
      oid: "f".repeat(40),
      submittedAt: "2026-08-31T10:00:00Z",
      state: "CHANGES_REQUESTED",
    },
  });

  const queries = gh
    .calls()
    .map((args) => args.find((arg) => arg.startsWith("query=")) ?? "")
    .filter(Boolean);
  assert.equal(queries.length, 1, "the viewer login rides the same request");
  const query = queries[0] ?? "";
  // The state list must be EXACTLY what `latestReviews` (the reviewer strip's
  // source) excludes — PENDING only — so the two can never disagree about
  // which reviews count. DISMISSED is deliberately included.
  assert.match(query, /states:\[APPROVED,CHANGES_REQUESTED,COMMENTED,DISMISSED\]/);
  assert.doesNotMatch(query, /PENDING/);
  assert.match(query, /viewer\{login\}/);
  assert.match(query, /viewerDidAuthor/);
  assert.match(query, /commit\{oid\}/);
});

void test("attachLastReview diffs from the reviewed commit when the strip lists the review", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  session.pr.latestReviews = [latestReview("octocat", "CHANGES_REQUESTED", "2026-08-31T10:00:00Z")];
  const gh = installFakeGh(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([reviewNode({ state: "CHANGES_REQUESTED", commit: { oid: c1 } })]),
  );

  // The strip holds the SAME review with gh's empty commit oid. Seeding from
  // it anchored the scope on "" — no PR commit — so every non-author reviewer
  // got the whole PR (the base fallback) instead of the since-diff.
  await attachLastReview(session);

  assert.equal(session.lastReview?.reviewedOid, c1);
  assert.equal(session.lastReview?.status, "changes");
  assert.equal(session.lastReview?.anchor, "exact");
  assert.equal(session.lastReview?.sinceOid, c1);
});

void test("attachLastReview anchors on the query's newest review, never the reviewer strip's", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  // The strip still lists the older review (it lags a fresh submission); the
  // anchor reads only the query, so it moves to c3 regardless.
  session.pr.latestReviews = [latestReview("octocat")];
  const gh = installFakeGh(t);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ commit: { oid: c3 } })]));

  await attachLastReview(session);

  assert.equal(session.lastReview?.reviewedOid, c3);
  assert.equal(session.lastReview?.status, "at-head");
  assert.equal(session.lastReview?.sinceOid, null);
});

void test("viewerLastReview falls back to its own list for a self-review", async (t) => {
  const gh = installFakeGh(t);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ state: "DISMISSED" })]));
  // Verified live: GitHub omits the PR author's own reviews from
  // `latestReviews` entirely, and purr's stacked workflow is self-review — so
  // an empty strip must not mean "no review". DISMISSED still anchors.
  const { review } = await viewerLastReview("octo/purr", 7);
  assert.equal(review?.oid, "f".repeat(40));
  assert.equal(review?.state, "DISMISSED");
});

void test("viewerLastReview ignores other people's reviews and walks back past a null commit", async (t) => {
  const gh = installFakeGh(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([
      reviewNode({ commit: { oid: "1".repeat(40) }, submittedAt: "2026-08-01T00:00:00Z" }),
      reviewNode({ viewerDidAuthor: false, commit: { oid: "2".repeat(40) } }),
      // The newest of the viewer's own reviews has no commit — useless as an
      // anchor, so the next-newest usable one answers instead of null.
      reviewNode({ commit: null, submittedAt: "2026-08-31T23:00:00Z" }),
    ]),
  );
  const { review } = await viewerLastReview("octo/purr", 7);
  assert.equal(review?.oid, "1".repeat(40));
});

void test("viewerLastReview asks by author when the viewer's review is older than the last 100", async (t) => {
  const gh = installFakeGh(t);
  const others = Array.from({ length: 100 }, () => reviewNode({ viewerDidAuthor: false }));
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE(others));
  gh.respondWhen(
    "author:$login",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviews: {
              nodes: [reviewNode({ commit: { oid: "3".repeat(40) }, state: "APPROVED" })],
            },
          },
        },
      },
    }),
  );
  const { login, review } = await viewerLastReview("octo/purr", 7);
  assert.equal(login, "octocat");
  assert.equal(review?.oid, "3".repeat(40));
  assert.equal(review?.state, "APPROVED");
  const queries = gh.calls().filter((args) => args.some((arg) => arg.startsWith("query=")));
  assert.equal(queries.length, 2);
  assert.ok(queries[1]?.includes("login=octocat"), "the second query names the viewer");
});

const ownReviews = (nodes: WireReviewNode[]) =>
  JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes } } } } });

void test("the by-author fallback walks back past a review with no commit", async (t) => {
  const gh = installFakeGh(t);
  const others = Array.from({ length: 100 }, () => reviewNode({ viewerDidAuthor: false }));
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE(others));
  gh.respondWhen(
    "author:$login",
    ownReviews([
      reviewNode({ commit: { oid: "4".repeat(40) }, submittedAt: "2026-08-01T00:00:00Z" }),
      reviewNode({ commit: null, submittedAt: "2026-08-31T23:00:00Z" }),
    ]),
  );
  const { review } = await viewerLastReview("octo/purr", 7);
  assert.equal(review?.oid, "4".repeat(40));
  // The fake answers whatever it's asked; GitHub answers only what `last:`
  // allows, so the query must ask for more than the newest one.
  const query = gh
    .calls()
    .flatMap((args) => args.filter((arg) => arg.includes("author:$login")))
    .join("");
  const asked = Number(/reviews\(last:(\d+),author/.exec(query)?.[1] ?? 0);
  assert.ok(asked > 1, `asks for ${asked}`);
});

void test("a failed by-author fallback still names the viewer", async (t) => {
  const gh = installFakeGh(t);
  const others = Array.from({ length: 100 }, () => reviewNode({ viewerDidAuthor: false }));
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE(others, "new-login"));
  gh.respondWhen("author:$login", "!error");
  const lookup = await viewerLastReview("octo/purr", 7);
  assert.equal(lookup.login, "new-login");
  assert.equal(lookup.review, null);
});

void test("a full page holding the viewer's usable review makes no second call", async (t) => {
  const gh = installFakeGh(t);
  const nodes = Array.from({ length: 99 }, () => reviewNode({ viewerDidAuthor: false }));
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([...nodes, reviewNode()]));
  assert.equal((await viewerLastReview("octo/purr", 7)).review?.oid, "f".repeat(40));
  assert.equal(gh.calls().filter((args) => args.some((arg) => arg.startsWith("query="))).length, 1);
});

void test("viewerLastReview makes no second call when the page is not full", async (t) => {
  const gh = installFakeGh(t);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ viewerDidAuthor: false })]));
  await viewerLastReview("octo/purr", 7);
  assert.equal(gh.calls().filter((args) => args.some((arg) => arg.startsWith("query="))).length, 1);
});

void test("viewerLastReview reports no prior review of the viewer's as null, still naming the viewer", async (t) => {
  const gh = installFakeGh(t);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ viewerDidAuthor: false })]));
  assert.deepEqual(await viewerLastReview("octo/purr", 7), {
    login: "octocat",
    review: null,
  });
});

/* ----------------------------------------------------- the scope's spelling */

void test("parseSinceScope accepts since:<hex oid>, abbreviations included", () => {
  const oid = "a".repeat(40);
  assert.equal(parseSinceScope(sinceScope(oid)), oid);
  // Abbreviations parse (the server resolves them by unique prefix) — the
  // client's own regex accepts the same lengths, so a shortened hand-edited
  // deep link works instead of erroring.
  assert.equal(parseSinceScope("since:abc1234"), "abc1234");
  assert.equal(parseSinceScope(oid), null);
  assert.equal(parseSinceScope("head"), null);
  assert.equal(parseSinceScope("since:abc"), null);
  assert.equal(parseSinceScope("since:zzzz"), null);
  assert.equal(parseSinceScope(`since:${oid}..${oid}`), null);
});

void test("resolveSince diffs the anchor exclusively against head", () => {
  const [a, b, c] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
  const commits = [{ oid: a }, { oid: b }, { oid: c }];
  assert.deepEqual(resolveSince(commits, c, a), { from: a, to: c, exclusiveFrom: true });
  assert.equal(resolveSince(commits, c, "d".repeat(40)), null);
  // A unique abbreviation resolves to the full oid; the PR base is a valid
  // anchor only when passed (the rebase fallback), and an ambiguous prefix is
  // rejected rather than silently resolved to one of its matches.
  assert.deepEqual(resolveSince(commits, c, "aaaa"), { from: a, to: c, exclusiveFrom: true });
  assert.equal(resolveSince(commits, c, "d".repeat(40), "d".repeat(40))?.from, "d".repeat(40));
  assert.equal(resolveSince([{ oid: "abcd1" }, { oid: "abcd2" }], c, "abcd"), null);
});

void test("the since scope's params validate like every other scope", () => {
  const [a, b, c] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
  const commits = [{ oid: a }, { oid: b }, { oid: c }];
  assert.deepEqual(parseCommitParam(commits, c, `since:${a}`), {
    range: { from: a, to: c, exclusiveFrom: true },
  });
  assert.throws(() => parseCommitParam(commits, c, "since:zz"), /since:<hex oid>/);
  assert.throws(
    () => parseCommitParam(commits, c, `since:${"d".repeat(40)}`),
    /must name \(or uniquely abbreviate\) a commit of this pull request/,
  );
  assert.throws(() => requireSince(commits, c, null), /since must be a string/);
});

void test("a single-commit scope is validated against the PR's commits too", () => {
  const [a, b, c] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
  const commits = [{ oid: a }, { oid: b }, { oid: c }];
  assert.deepEqual(parseCommitParam(commits, c, b), { commit: b });
  assert.equal(requireCommit(commits, a), a);
  // The timeline lists commits a later force-push removed from the PR. Those
  // used to reach `git diff <oid>^..<oid>`, which answers an unknown rev with
  // an EMPTY diff — a blank pane with no error. Now it's a 400.
  assert.throws(
    () => parseCommitParam(commits, c, "d".repeat(40)),
    /commit must name a commit of this pull request/,
  );
  assert.throws(() => requireCommit(commits, "nope"), /commit must name a commit/);
});

/* ------------------------------------------------------------- resolution */

void test("resolveLastReview anchors on the reviewed commit when it is still a PR commit", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const resolved = resolveLastReview(session, {
    oid: c1,
    submittedAt: "2026-08-31T10:00:00Z",
    state: "COMMENTED",
  });
  assert.equal(resolved?.reviewedOid, c1);
  assert.equal(resolved?.status, "changes");
  assert.equal(resolved?.sinceOid, c1);
  assert.equal(resolved?.anchor, "exact");
  assert.equal(resolved?.sinceShort, c1.slice(0, resolved.sinceShort?.length));
});

void test("resolveLastReview with no prior review is null (feature absent, not an error)", (t) => {
  isolateState(t);
  const { root, base, c1, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  assert.equal(resolveLastReview(session, null), null);
});

void test("a review submitted at head is at-head — nothing new since it", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const resolved = resolveLastReview(session, {
    oid: c3,
    submittedAt: "2026-08-31T10:00:00Z",
    state: "APPROVED",
  });
  assert.equal(resolved?.status, "at-head");
  // Nothing to diff from, and nothing that could read as a force-push.
  assert.equal(resolved?.sinceOid, null);
  assert.equal(resolved?.anchor, null);
});

void test("a force-pushed-away review commit falls back to its nearest surviving ancestor", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3, orphan } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const resolved = resolveLastReview(session, {
    oid: orphan,
    submittedAt: "2026-08-31T10:00:00Z",
    state: "COMMENTED",
  });
  // The review's own commit is gone from the PR; c1 (the merge base with the
  // rewritten head) is the closest commit both histories still share.
  assert.equal(resolved?.reviewedOid, orphan);
  assert.equal(resolved?.status, "changes");
  assert.equal(resolved?.sinceOid, c1);
  assert.equal(resolved?.anchor, "ancestor");
});

// THE BLOCKER: the author force-pushes BACK, dropping the commits the review
// covered. The merge base is then the head itself, which the old
// independent-booleans payload reported as `{rebased: true, atHead: true}` —
// and the rail, checking atHead first, told the reviewer nothing had changed.
void test("a force-push that DROPS the reviewed commits is 'dropped', never 'nothing changed'", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  // PR was c1,c2,c3 and the viewer reviewed c3; the author force-pushed back
  // to c2, so the PR is now c1,c2 and head is c2.
  const session = fakeSession(root, base, c2, [{ oid: c1 }, { oid: c2 }]);
  const resolved = resolveLastReview(session, {
    oid: c3,
    submittedAt: "2026-08-31T10:00:00Z",
    state: "APPROVED",
  });
  assert.equal(resolved?.status, "dropped");
  assert.notEqual(resolved?.status, "at-head");
  // No anchor is offered: there is nothing after the fork point to diff.
  assert.equal(resolved?.sinceOid, null);
  assert.equal(resolved?.anchor, null);
  assert.equal(resolved?.reviewedOid, c3);
});

void test("a rebase onto a moved base anchors on the PR base — coarse but honest", (t) => {
  isolateState(t);
  const { root, base, c2, c3, orphan } = buildFixture(t);
  // c1 is no longer a PR commit, so the merge base (c1) names nothing the PR
  // knows — the shape of a rebase onto an updated base, where the merge base
  // is an upstream commit. `base..head` is "all changes", which is the honest
  // answer for a reviewer whose review applies to none of this history.
  const session = fakeSession(root, base, c3, [{ oid: c2 }, { oid: c3 }]);
  const resolved = resolveLastReview(session, {
    oid: orphan,
    submittedAt: "2026-08-31T10:00:00Z",
    state: "COMMENTED",
  });
  assert.equal(resolved?.status, "changes");
  assert.equal(resolved?.sinceOid, base);
  assert.equal(resolved?.anchor, "base");
});

void test("a review commit whose object isn't even fetchable also anchors on the base", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const resolved = resolveLastReview(session, {
    oid: "d".repeat(40),
    submittedAt: "2026-08-31T10:00:00Z",
    state: "COMMENTED",
  });
  assert.equal(resolved?.status, "changes");
  assert.equal(resolved?.sinceOid, base);
  assert.equal(resolved?.anchor, "base");
});

/* -------------------------------------------------- attaching to a session */

void test("attachLastReview never calls gh while offline, and re-resolves what it has", async (t) => {
  isolateState(t);
  resetConnectivity();
  t.after(() => resetConnectivity());
  const gh = installFakeGh(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  // Take the tracker offline the way any failed gh call does.
  reportGhFailure(new Error("dial tcp: lookup api.github.com: no such host"));
  assert.equal(isOnline(), false);

  // The carried payload was resolved against the OLD history: it said
  // "at-head" when the PR ended at c1. Copying it verbatim would keep
  // claiming "no changes since your review" after c2 and c3 landed.
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  await attachLastReview(session, {
    reviewedOid: c1,
    submittedAt: "2026-08-31T10:00:00Z",
    state: "APPROVED",
    status: "at-head",
    sinceOid: null,
    sinceShort: null,
    anchor: null,
  });
  assert.deepEqual(gh.calls(), [], "offline: no gh call at all, so no network timeout");
  assert.equal(session.lastReview?.status, "changes");
  assert.equal(session.lastReview?.sinceOid, c1);
  assert.equal(session.lastReview?.anchor, "exact");
});

void test("attachLastReview re-resolves a carried anchor the new history no longer has", async (t) => {
  isolateState(t);
  resetConnectivity();
  t.after(() => resetConnectivity());
  installFakeGh(t).respond("!error:kaboom"); // an API failure, not a network one
  const { root, base, c1, c2, c3 } = buildFixture(t);
  // The PR was force-pushed back to c2 while gh was failing; the carried
  // payload's `sinceOid` (c3) is no longer a PR commit, and handing it to the
  // client would 400 every `/range?since=` it triggers.
  const session = fakeSession(root, base, c2, [{ oid: c1 }, { oid: c2 }]);
  await attachLastReview(session, {
    reviewedOid: c3,
    submittedAt: "2026-08-31T10:00:00Z",
    state: "APPROVED",
    status: "changes",
    sinceOid: c3,
    sinceShort: c3.slice(0, 7),
    anchor: "exact",
  });
  assert.equal(session.lastReview?.status, "dropped");
  assert.equal(session.lastReview?.sinceOid, null);
});

/* --------------------------------------------------------- range assembly */

void test("the since scope's file list is exactly git diff <reviewedOid>..<head>", async (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const range = resolveSince(session.pr.commits, session.head, c1);
  assert.ok(range);
  const view = rangeView(session, range);

  const expected = shell(root, `git diff --name-only ${c1}..${c3}`).trim().split("\n").toSorted();
  assert.deepEqual(view.files.map((file) => file.path).toSorted(), expected);
  // a.ts was c1's own change — it is REVIEWED, so it must not appear; the
  // inclusive range form (`from^..to`) would have wrongly included it.
  assert.deepEqual(
    view.files.map((file) => file.path),
    ["b.ts", "c.ts"],
  );
  assert.deepEqual(
    rangeView(session, { from: c2, to: c3 }).files.map((file) => file.path),
    ["b.ts", "c.ts"],
  );
  // The diff text agrees with the file list.
  const diff = await diffFor(session, { range, path: "b.ts" });
  assert.equal(diff.files[0]?.path, "b.ts");
  assert.match(diff.files[0]?.hunks[0]?.lines.map((line) => line.text).join("\n") ?? "", /b = 3/);
});

void test("since-scope blobs resolve at head, so files reviewed there stay reviewed", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const range = resolveSince(session.pr.commits, session.head, c1);
  assert.ok(range);
  // Marking b.ts reviewed in the HEAD scope (no commit) must show up in the
  // since scope, because both key on the head blob.
  setFileReviewed(session, { path: "b.ts", reviewed: true });
  const view = rangeView(session, range);
  assert.equal(view.files.find((file) => file.path === "b.ts")?.reviewed, true);
  assert.equal(view.files.find((file) => file.path === "c.ts")?.reviewed, false);
  assert.equal(view.to, c3);
  assert.equal(view.from, c1);
});
