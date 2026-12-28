// "Changes since my last review": the viewer's-last-review GraphQL query and
// its mapping, the three awkward resolution cases (no prior review, a
// force-pushed-away review commit, a review at head), and the scope's own
// range assembly — the file list must equal `git diff <reviewedOid>..<head>`,
// with blobs (and so reviewed state) resolved at head.

import { editSessionPr, sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createBaseChangeDeps } from "../src/baseChange.ts";
import { createSessionManager as createManager } from "../src/sessions.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  defaultConnectivity,
  isOnline,
  reportGitHubFailure,
  resetForTests as resetConnectivity,
} from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { parseSinceScope, resolveSince, sinceScope } from "../src/range.ts";
import {
  attachLastReview,
  prepareRemoteLastReview,
  rereadLastReview,
  diffFor,
  diffsFor,
  lastReviewAnchor,
  lastReviewPayloadFor,
  rangeView,
} from "../src/review.ts";
import { applyReviewWrite } from "../src/reviewWrites.ts";
import type { GitHubSession } from "../src/review.ts";
import { requireCommit, requireSince } from "../src/scope.ts";
import {
  createScopeDeps,
  ensureScope,
  validateScope,
  resolvedScope,
  type ScopeDeps,
} from "../src/scopeResolver.ts";
import type { HostOwners } from "../src/prOwners.ts";
import { withLedger, testOwners } from "./helpers/ledger.ts";

/** The manager under test, on its own owner registry (a temp state directory, no file locks). */
const createSessionManager = (
  openFn: Parameters<typeof createManager>[0],
  cache?: Parameters<typeof createManager>[1],
  owners: HostOwners = testOwners().forHost("github.com"),
  reviewDeps?: Parameters<typeof createManager>[3],
): ReturnType<typeof createManager> => {
  const scope = createDisposerScope();
  return createManager(
    async (ref, ledger, previous) => {
      // These doubles build their sessions up front: move each onto the
      // ledger the manager acquired, as a real build would have used it.
      const session = await openFn(ref, ledger, previous);
      if (session.ledger !== ledger) {
        Object.assign(ledger.state, session.state);
        session.state = ledger.state;
        session.ledger = ledger;
      }
      return session;
    },
    cache,
    owners,
    typeof reviewDeps === "function"
      ? (ref) => ({ scope, ...reviewDeps(ref) })
      : { scope, youLogins: () => undefined, capabilities: PROVIDER_COLUMNS.github, ...reviewDeps },
  );
};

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
): GitHubSession => {
  const scope = createDisposerScope();
  const account = fakeAccount();
  return {
    repo: "o/r",
    // Only `.commits` and `.id` are read off the PR here.
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "PR_kwDO_fake", number: 1, commits } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    head,
    base,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }, { repo: "o/r", number: 1 }),
    dir: root,
    owner: { scope, account },
    account,
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };
};

const sessionDeps = (gh: FakeGitHub) => ({
  capabilities: PROVIDER_COLUMNS.github,
  github: gh.github,
  connectivity: gh.connectivity,
  baseChangeDeps: createBaseChangeDeps({
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    scope: gh.scope,
  }),
  youLogins: () => undefined,
});

interface WireReviewNode {
  state: string;
  submittedAt: string | null;
  viewerDidAuthor: boolean;
  /** Absent on older fixtures; null for a deleted user. */
  author?: { login: string } | null;
  commit: { oid: string } | null;
}

const reviewNode = (overrides: Partial<WireReviewNode> = {}): WireReviewNode => ({
  state: "COMMENTED",
  submittedAt: "2026-08-31T10:00:00Z",
  viewerDidAuthor: true,
  commit: { oid: "f".repeat(40) },
  ...overrides,
});

/** The one GraphQL response behind the anchor: viewer login + non-PENDING reviews + base-change events. */
const REVIEWS_RESPONSE = (
  nodes: WireReviewNode[],
  login = "octocat",
  timeline: Record<string, unknown>[] = [],
  pageInfo?: { hasPreviousPage: boolean; startCursor: string | null },
  baseTip: string | null = null,
) =>
  JSON.stringify({
    data: {
      viewer: { login },
      repository: {
        pullRequest: {
          baseRef: baseTip === null ? null : { target: { oid: baseTip } },
          reviews: { ...(pageInfo ? { pageInfo } : {}), nodes },
          timelineItems: { nodes: timeline },
        },
      },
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
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([reviewNode({ state: "CHANGES_REQUESTED" })]),
  );

  const lookup = await gh.github.viewerLastReview("octo/purr", 7);
  assert.deepEqual(lookup, {
    login: "octocat",
    review: {
      oid: "f".repeat(40),
      submittedAt: "2026-08-31T10:00:00Z",
      state: "CHANGES_REQUESTED",
    },
    reviewCommits: ["f".repeat(40)],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: null,
  });

  const queries = gh
    .requests()
    .filter((r) => r.endpoint === "graphql")
    .map((r) => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const b = r.body as { query?: string };
      return b.query ?? "";
    })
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
  assert.match(query, /pageInfo\{hasPreviousPage startCursor\}/);
});

void test("viewerLastReview reports a cursor to page older reviews with, only when GitHub says there IS an older page", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([reviewNode()], "octocat", [], {
      hasPreviousPage: true,
      startCursor: "cursor-abc",
    }),
  );
  const lookup = await gh.github.viewerLastReview("octo/purr", 7);
  assert.equal(lookup.reviewCommitsBefore, "cursor-abc");
});

void test("viewerLastReview reports no cursor when GitHub says this page reached the start", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([reviewNode()], "octocat", [], {
      hasPreviousPage: false,
      startCursor: "cursor-abc",
    }),
  );
  const lookup = await gh.github.viewerLastReview("octo/purr", 7);
  assert.equal(lookup.reviewCommitsBefore, null);
});

void test("viewerLastReview reports no cursor when the response carries no pageInfo at all (older fixtures)", async (t) => {
  const gh = fakeGitHub(t);
  // No fourth argument: REVIEWS_RESPONSE omits `pageInfo` from the wire body
  // entirely, exactly like a response gh returned before this field existed.
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode()]));
  const lookup = await gh.github.viewerLastReview("octo/purr", 7);
  assert.equal(lookup.reviewCommitsBefore, null);
});

void test("attachLastReview diffs from the reviewed commit when the strip lists the review", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  editSessionPr(session, {
    reviewRequests: [],
    latestReviews: [latestReview("octocat", "CHANGES_REQUESTED", "2026-08-31T10:00:00Z")],
    headRefOid: c3,
    reviewDecision: null,
  });
  const gh = fakeGitHub(t);
  session.deps = sessionDeps(gh);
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
  assert.equal(session.lastReview?.baseline, "exact");
});

void test("attachLastReview anchors on the query's newest review, never the reviewer strip's", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  // The strip still lists the older review (it lags a fresh submission); the
  // anchor reads only the query, so it moves to c3 regardless.
  editSessionPr(session, {
    reviewRequests: [],
    latestReviews: [latestReview("octocat")],
    headRefOid: c3,
    reviewDecision: null,
  });
  const gh = fakeGitHub(t);
  session.deps = sessionDeps(gh);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ commit: { oid: c3 } })]));

  await attachLastReview(session);

  assert.equal(session.lastReview?.reviewedOid, c3);
  assert.equal(session.lastReview?.status, "at-head");
});

void test("rereadLastReview answers whether the viewer's last review moved", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  const gh = fakeGitHub(t);
  session.deps = sessionDeps(gh);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ commit: { oid: c1 } })]));
  await attachLastReview(session);
  assert.equal(session.lastReview?.reviewedOid, c1);
  // Same newest review: nothing moved.
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ commit: { oid: c1 } })]));
  assert.equal(await rereadLastReview(session), false);
  // A reply posted at head is a newer submitted review: the anchor moves.
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([
      reviewNode({ commit: { oid: c1 } }),
      reviewNode({ commit: { oid: c3 }, submittedAt: "2026-09-02T00:00:00Z" }),
    ]),
  );
  assert.equal(await rereadLastReview(session), true);
  assert.equal(session.lastReview?.reviewedOid, c3);
});

void test("a rebuild that started before purr's own post keeps the last review the post re-read", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const commits = [{ oid: c1 }, { oid: c3 }];
  const served = fakeSession(root, base, c3, commits);
  const gh = fakeGitHub(t);
  served.deps = sessionDeps(gh);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ commit: { oid: c1 } })]));
  await attachLastReview(served);
  const before = structuredClone(served.lastReview);
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let opens = 0;
  const manager = createSessionManager(async () => {
    opens += 1;
    if (opens === 1) return served;
    await gate;
    // The rebuild read the reviews before the post landed.
    const rebuilt = fakeSession(root, base, c3, commits);
    rebuilt.deps = sessionDeps(gh);
    rebuilt.viewerLogin = served.viewerLogin;
    rebuilt.lastReview = before;
    return rebuilt;
  });
  const ref = { owner: "octo", repo: "purr", number: 7 };
  await manager.open(ref);
  const rebuilding = manager.rebuild(ref);
  // purr's own reply is a newer submitted review; the route re-reads it on the serving session.
  const newer = REVIEWS_RESPONSE([
    reviewNode({ commit: { oid: c1 } }),
    reviewNode({ commit: { oid: c3 }, submittedAt: "2026-09-02T00:00:00Z" }),
  ]);
  gh.respondWhen("reviews(last:100", newer);
  assert.equal(await rereadLastReview(served), true);
  // The rebuild needs no lookup of its own to keep it, so none can fail.
  gh.respondWhen("reviews(last:100", "!error");
  // Review lookups only: the rebuild still imports GitHub's Viewed states.
  const reviewLookups = (): number =>
    gh
      .requests()
      .filter(
        (r) =>
          r.endpoint === "graphql" && JSON.stringify(r.body ?? "").includes("reviews(last:100"),
      ).length;
  const lookups = reviewLookups();
  release?.();
  await rebuilding;
  assert.equal(manager.peek?.(ref)?.lastReview?.reviewedOid, c3);
  assert.equal(reviewLookups(), lookups);
});

void test("a rebuild under another signed-in account keeps that account's own last review", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const commits = [{ oid: c1 }, { oid: c3 }];
  const served = fakeSession(root, base, c3, commits);
  const gh = fakeGitHub(t);
  served.deps = sessionDeps(gh);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ commit: { oid: c1 } })]));
  await attachLastReview(served);
  assert.ok(served.lastReview);
  let opens = 0;
  const manager = createSessionManager(async () => {
    opens += 1;
    if (opens === 1) return served;
    // `gh auth switch` between the open and the refresh: someone who never reviewed.
    const rebuilt = fakeSession(root, base, c3, commits);
    rebuilt.deps = sessionDeps(gh);
    rebuilt.viewerLogin = `${served.viewerLogin ?? ""}-other`;
    rebuilt.lastReview = null;
    return rebuilt;
  });
  const ref = { owner: "octo", repo: "purr", number: 7 };
  await manager.open(ref);
  await manager.rebuild(ref);
  assert.equal(manager.peek?.(ref)?.lastReview, null);
});

void test("two re-reads of one session run one at a time, so an older lookup never lands last", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  const gh = fakeGitHub(t);
  session.deps = sessionDeps(gh);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ commit: { oid: c1 } })]));
  await attachLastReview(session);

  const olderPayload = REVIEWS_RESPONSE([
    reviewNode({ commit: { oid: c1 }, submittedAt: "2026-09-01T00:00:00Z" }),
  ]);
  const newerPayload = REVIEWS_RESPONSE([
    reviewNode({ commit: { oid: c1 }, submittedAt: "2026-09-01T00:00:00Z" }),
    reviewNode({ commit: { oid: c3 }, submittedAt: "2026-09-02T00:00:00Z" }),
  ]);

  const gate = gh.respondWhenGated("reviews(last:100", olderPayload);
  gh.respondWhen("reviews(last:100", newerPayload);

  const first = rereadLastReview(session);
  await gate.reached();
  const second = rereadLastReview(session);
  await new Promise((resolve) => setTimeout(resolve, 50));
  gate.release();
  await Promise.all([first, second]);
  assert.equal(session.lastReview?.reviewedOid, c3);
});

void test("a since scope that throws while resolving never fails the session build", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c3 }]);
  const gone = "9".repeat(40);
  const gh = fakeGitHub(t);
  session.deps = sessionDeps(gh);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ commit: { oid: gone } })]));
  const errors = t.mock.method(console, "error", () => {});
  const throwing: ScopeDeps = {
    ...createScopeDeps({ account: gh.account, scope: gh.scope, connectivity: gh.connectivity }),
    fetchOid: () => Promise.reject(new Error("git exploded")),
  };

  await attachLastReview(session, undefined, undefined, undefined, undefined, throwing);

  assert.equal(session.lastReview, null, "no since entry, but the PR still opens");
  assert.equal(session.viewerLogin, "octocat");
  assert.equal(errors.mock.callCount(), 1);
});

void test("re-attaching a session keeps the older review pages it already paged in", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  // A since link paged one older page in: c1 came from it.
  session.reviewCommits = [c1, c2];
  session.reviewCommitsBefore = "cursor-older";
  const gh = fakeGitHub(t);
  session.deps = sessionDeps(gh);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE(
      [reviewNode({ commit: { oid: c2 } }), reviewNode({ commit: { oid: c3 } })],
      "octocat",
      [],
      { hasPreviousPage: true, startCursor: "cursor-first" },
    ),
  );

  await attachLastReview(session);

  assert.deepEqual(new Set(session.reviewCommits), new Set([c1, c2, c3]));
  assert.equal(session.reviewCommitsBefore, "cursor-older", "paging resumes past what it had");
});

void test("re-attaching after more than a page of new reviews pages from the fresh first page", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  session.reviewCommits = [c1];
  session.reviewCommitsBefore = "cursor-older";
  const gh = fakeGitHub(t);
  session.deps = sessionDeps(gh);
  // The fresh first page shares nothing with what the session knew: the
  // reviews between them are past the old cursor's reach.
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([reviewNode({ commit: { oid: c3 } })], "octocat", [], {
      hasPreviousPage: true,
      startCursor: "cursor-first",
    }),
  );

  await attachLastReview(session);

  assert.deepEqual(new Set(session.reviewCommits), new Set([c1, c3]));
  assert.equal(session.reviewCommitsBefore, "cursor-first");
});

void test("viewerLastReview falls back to its own list for a self-review", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ state: "DISMISSED" })]));
  // Verified live: GitHub omits the PR author's own reviews from
  // `latestReviews` entirely, and purr's stacked workflow is self-review — so
  // an empty strip must not mean "no review". DISMISSED still anchors.
  const { review } = await gh.github.viewerLastReview("octo/purr", 7);
  assert.equal(review?.oid, "f".repeat(40));
  assert.equal(review?.state, "DISMISSED");
});

void test("viewerLastReview ignores other people's reviews and walks back past a null commit", async (t) => {
  const gh = fakeGitHub(t);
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
  const { review } = await gh.github.viewerLastReview("octo/purr", 7);
  assert.equal(review?.oid, "1".repeat(40));
});

void test("viewerLastReview asks by author when the viewer's review is older than the last 100", async (t) => {
  const gh = fakeGitHub(t);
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
  const { login, review } = await gh.github.viewerLastReview("octo/purr", 7);
  assert.equal(login, "octocat");
  assert.equal(review?.oid, "3".repeat(40));
  assert.equal(review?.state, "APPROVED");
  const queries = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.equal(queries.length, 2);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const secondVars = (queries[1]?.body as { variables?: Record<string, unknown> })?.variables;
  assert.equal(secondVars?.login, "octocat", "the second query names the viewer");
});

const ownReviews = (nodes: WireReviewNode[]) =>
  JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes } } } } });

void test("the by-author fallback walks back past a review with no commit", async (t) => {
  const gh = fakeGitHub(t);
  const others = Array.from({ length: 100 }, () => reviewNode({ viewerDidAuthor: false }));
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE(others));
  gh.respondWhen(
    "author:$login",
    ownReviews([
      reviewNode({ commit: { oid: "4".repeat(40) }, submittedAt: "2026-08-01T00:00:00Z" }),
      reviewNode({ commit: null, submittedAt: "2026-08-31T23:00:00Z" }),
    ]),
  );
  const { review } = await gh.github.viewerLastReview("octo/purr", 7);
  assert.equal(review?.oid, "4".repeat(40));
  // The fake answers whatever it's asked; GitHub answers only what `last:`
  // allows, so the query must ask for more than the newest one.
  const query =
    gh
      .requests()
      .filter((r) => r.endpoint === "graphql")
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      .map((r) => (r.body as { query?: string }).query ?? "")
      .find((q) => q.includes("author:$login")) ?? "";
  const asked = Number(/reviews\(last:(\d+),author/.exec(query)?.[1] ?? 0);
  assert.ok(asked > 1, `asks for ${asked}`);
});

void test("a failed by-author fallback still names the viewer", async (t) => {
  const gh = fakeGitHub(t);
  const others = Array.from({ length: 100 }, () => reviewNode({ viewerDidAuthor: false }));
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE(others, "new-login"));
  gh.respondWhen("author:$login", "!error");
  const lookup = await gh.github.viewerLastReview("octo/purr", 7);
  assert.equal(lookup.login, "new-login");
  assert.equal(lookup.review, null);
});

void test("a full page holding the viewer's usable review makes no second call", async (t) => {
  const gh = fakeGitHub(t);
  const nodes = Array.from({ length: 99 }, () => reviewNode({ viewerDidAuthor: false }));
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([...nodes, reviewNode()]));
  assert.equal((await gh.github.viewerLastReview("octo/purr", 7)).review?.oid, "f".repeat(40));
  assert.equal(gh.requests().filter((r) => r.endpoint === "graphql").length, 1);
});

/* ------------------------------- "you" means all your identities (spec §4) */

const queriesOf = (gh: FakeGitHub): string[] =>
  gh
    .requests()
    .filter((r) => r.endpoint === "graphql")
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    .map((r) => (r.body as { query?: string }).query ?? "");

const loginVariableOf = (r: { body?: unknown }): unknown =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  (r.body as { variables?: Record<string, unknown> })?.variables?.login;

void test("both review queries name each review's author", async (t) => {
  const gh = fakeGitHub(t);
  const others = Array.from({ length: 100 }, () => reviewNode({ viewerDidAuthor: false }));
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE(others));
  gh.respondWhen("author:$login", ownReviews([]));
  await gh.github.viewerLastReview("octo/purr", 7);
  const queries = queriesOf(gh);
  assert.equal(queries.length, 2);
  for (const query of queries) assert.match(query, /viewerDidAuthor author\{login\} commit\{oid\}/);
});

void test("another of your logins' newer review is the baseline, naming it as by", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([
      reviewNode({ commit: { oid: "1".repeat(40) }, submittedAt: "2026-08-01T00:00:00Z" }),
      reviewNode({
        viewerDidAuthor: false,
        author: { login: "Hubot" },
        commit: { oid: "2".repeat(40) },
        state: "APPROVED",
      }),
    ]),
  );
  const lookup = await gh.github.viewerLastReview("octo/purr", 7, ["hubot"]);
  assert.deepEqual(lookup.review, {
    oid: "2".repeat(40),
    submittedAt: "2026-08-31T10:00:00Z",
    state: "APPROVED",
    by: "Hubot",
  });
  assert.equal(queriesOf(gh).length, 1, "the same page answers for every login");
});

void test("the viewer's own newer review wins and names no by, even when the set lists the viewer", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([
      reviewNode({
        viewerDidAuthor: false,
        author: { login: "hubot" },
        commit: { oid: "2".repeat(40) },
        submittedAt: "2026-08-01T00:00:00Z",
      }),
      reviewNode({ author: { login: "octocat" }, commit: { oid: "1".repeat(40) } }),
    ]),
  );
  const { review } = await gh.github.viewerLastReview("octo/purr", 7, ["OCTOCAT", "hubot"]);
  assert.deepEqual(review, {
    oid: "1".repeat(40),
    submittedAt: "2026-08-31T10:00:00Z",
    state: "COMMENTED",
  });
});

void test("a review by a login outside the set, or with no author, is not yours", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([
      reviewNode({ commit: { oid: "1".repeat(40) }, submittedAt: "2026-08-01T00:00:00Z" }),
      reviewNode({ viewerDidAuthor: false, author: { login: "ghost" } }),
      reviewNode({ viewerDidAuthor: false, author: null }),
      reviewNode({ viewerDidAuthor: false }),
    ]),
  );
  const { review } = await gh.github.viewerLastReview("octo/purr", 7, ["hubot"]);
  assert.equal(review?.oid, "1".repeat(40));
  assert.equal(review?.by, undefined);
});

void test("a full page with none of yours asks by author once per login, the viewer first", async (t) => {
  const gh = fakeGitHub(t);
  const others = Array.from({ length: 100 }, () =>
    reviewNode({ viewerDidAuthor: false, author: { login: "ghost" } }),
  );
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE(others));
  gh.respondAlways("author:$login", (request) =>
    loginVariableOf(request) === "hubot"
      ? ownReviews([
          reviewNode({
            viewerDidAuthor: false,
            author: { login: "hubot" },
            commit: { oid: "5".repeat(40) },
          }),
        ])
      : ownReviews([
          reviewNode({ commit: { oid: "4".repeat(40) }, submittedAt: "2026-08-01T00:00:00Z" }),
        ]),
  );
  const { review } = await gh.github.viewerLastReview("octo/purr", 7, ["hubot"]);
  assert.equal(review?.oid, "5".repeat(40));
  assert.equal(review?.by, "hubot");
  const asked = gh.requests().filter((r) => r.endpoint === "graphql");
  assert.deepEqual(asked.slice(1).map(loginVariableOf), ["octocat", "hubot"]);
});

void test("a failed by-author read of another login keeps the pages that did arrive", async (t) => {
  const gh = fakeGitHub(t);
  const others = Array.from({ length: 100 }, () => reviewNode({ viewerDidAuthor: false }));
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE(others));
  gh.respondAlways("author:$login", (request) =>
    loginVariableOf(request) === "hubot"
      ? "!error"
      : ownReviews([reviewNode({ commit: { oid: "4".repeat(40) } })]),
  );
  const lookup = await gh.github.viewerLastReview("octo/purr", 7, ["hubot"]);
  assert.equal(lookup.login, "octocat");
  assert.equal(lookup.review?.oid, "4".repeat(40));
});

void test("a failed by-author read of the viewer's own keeps no review, whatever another login has", async (t) => {
  const gh = fakeGitHub(t);
  const others = Array.from({ length: 100 }, () => reviewNode({ viewerDidAuthor: false }));
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE(others));
  gh.respondAlways("author:$login", (request) =>
    loginVariableOf(request) === "hubot"
      ? ownReviews([reviewNode({ commit: { oid: "4".repeat(40) } })])
      : "!error",
  );
  const lookup = await gh.github.viewerLastReview("octo/purr", 7, ["hubot"]);
  assert.equal(lookup.login, "octocat");
  assert.equal(lookup.review, null);
});

void test("viewerLastReview makes no second call when the page is not full", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ viewerDidAuthor: false })]));
  await gh.github.viewerLastReview("octo/purr", 7);
  assert.equal(gh.requests().filter((r) => r.endpoint === "graphql").length, 1);
});

void test("viewerLastReview reports no prior review of the viewer's as null, still naming the viewer", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([reviewNode({ viewerDidAuthor: false })]));
  assert.deepEqual(await gh.github.viewerLastReview("octo/purr", 7), {
    login: "octocat",
    review: null,
    reviewCommits: ["f".repeat(40)],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: null,
  });
});

void test("viewerLastReview returns every author's review commit, deduplicated", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([
      reviewNode({ commit: { oid: "1".repeat(40) } }),
      reviewNode({ viewerDidAuthor: false, commit: { oid: "2".repeat(40) } }),
      reviewNode({ viewerDidAuthor: false, commit: { oid: "1".repeat(40) } }),
      reviewNode({ commit: null }),
    ]),
  );
  const lookup = await gh.github.viewerLastReview("octo/purr", 7);
  assert.deepEqual(lookup.reviewCommits, ["1".repeat(40), "2".repeat(40)]);
});

void test("viewerLastReview returns base-change events and the base tip from the same request", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE(
      [reviewNode()],
      "octocat",
      [
        {
          __typename: "BaseRefChangedEvent",
          createdAt: "2026-09-01T00:00:00Z",
          previousRefName: "layer1",
          currentRefName: "main",
        },
        {
          __typename: "BaseRefForcePushedEvent",
          createdAt: "2026-09-02T00:00:00Z",
          beforeCommit: { oid: "a".repeat(40) },
        },
        {
          __typename: "BaseRefForcePushedEvent",
          createdAt: "2026-09-03T00:00:00Z",
          beforeCommit: null,
        },
      ],
      undefined,
      "b".repeat(40),
    ),
  );
  const lookup = await gh.github.viewerLastReview("octo/purr", 7);
  assert.deepEqual(lookup.baseChanges, [
    { kind: "retarget", at: "2026-09-01T00:00:00Z", previousRefName: "layer1" },
    { kind: "force-push", at: "2026-09-02T00:00:00Z", before: "a".repeat(40) },
    { kind: "force-push", at: "2026-09-03T00:00:00Z", before: null },
  ]);
  assert.equal(lookup.baseTip, "b".repeat(40));
  const query =
    gh
      .requests()
      .filter((r) => r.endpoint === "graphql")
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      .map((r) => (r.body as { query?: string }).query ?? "")
      .find((q) => q.includes("pullRequest(number:")) ?? "";
  assert.match(query, /beforeCommit\{oid\}/);
  assert.match(query, /previousRefName/);
  assert.match(query, /baseRef\{target\{oid\}\}/);
  assert.equal(gh.requests().length, 1, "no extra request");
});

void test("an event with no old ref still counts", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([reviewNode()], "octocat", [
      { __typename: "BaseRefChangedEvent", createdAt: "2026-09-01T00:00:00Z" },
    ]),
  );
  const lookup = await gh.github.viewerLastReview("octo/purr", 7);
  assert.deepEqual(lookup.baseChanges, [
    { kind: "force-push", at: "2026-09-01T00:00:00Z", before: null },
  ]);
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

void test("resolveSince diffs the anchor against head", () => {
  const [a, b, c] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
  const commits = [{ oid: a }, { oid: b }, { oid: c }];
  assert.deepEqual(resolveSince(commits, c, a), { from: a, to: c });
  assert.equal(resolveSince(commits, c, "d".repeat(40)), null);
  // A unique abbreviation resolves to the full oid; the PR base is a valid
  // anchor only when passed (the rebase fallback), and an ambiguous prefix is
  // rejected rather than silently resolved to one of its matches.
  assert.deepEqual(resolveSince(commits, c, "aaaa"), { from: a, to: c });
  assert.equal(resolveSince(commits, c, "d".repeat(40), "d".repeat(40))?.from, "d".repeat(40));
  assert.equal(resolveSince([{ oid: "abcd1" }, { oid: "abcd2" }], c, "abcd"), null);
});

void test("the since scope's params validate like every other scope", () => {
  const [a, b, c] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
  const commits = [{ oid: a }, { oid: b }, { oid: c }];
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  const session = { head: c, pr: { commits }, reviewCommits: [], base: "0".repeat(40) } as any;
  assert.deepEqual(validateScope(session, { kind: "since", oid: a }), { kind: "since", oid: a });
  assert.throws(
    () => validateScope(session, { kind: "since", oid: "zz" }),
    /must name \(or uniquely abbreviate\) a commit or review commit of this pull request/,
  );
  assert.throws(
    () => validateScope(session, { kind: "since", oid: "d".repeat(40) }),
    /must name \(or uniquely abbreviate\) a commit or review commit of this pull request/,
  );
  assert.throws(() => requireSince(commits, c, null), /since must be a string/);
});

void test("a single-commit scope is validated against the PR's commits too", () => {
  const [a, b, c] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
  const commits = [{ oid: a }, { oid: b }, { oid: c }];
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  const session = { head: c, pr: { commits }, reviewCommits: [], base: "0".repeat(40) } as any;
  assert.deepEqual(validateScope(session, { kind: "commit", oid: b }), { kind: "commit", oid: b });
  assert.equal(requireCommit(commits, a), a);
  // The timeline lists commits a later force-push removed from the PR. Those
  // used to reach `git diff <oid>^..<oid>`, which answers an unknown rev with
  // an EMPTY diff — a blank pane with no error. Now it's a 400.
  assert.throws(
    () => validateScope(session, { kind: "commit", oid: "d".repeat(40) }),
    /commit must name a commit of this pull request/,
  );
  assert.throws(() => requireCommit(commits, "nope"), /commit must name a commit/);
});

/* ------------------------------------------------------------- resolution */

void test("lastReviewPayloadFor carries the resolver's verdict and the base-change flag", async (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const payload = await lastReviewPayloadFor(
    session,
    { oid: c1, submittedAt: "2026-08-31T10:00:00Z", state: "APPROVED" },
    true,
  );
  assert.deepEqual(payload, {
    anchor: lastReviewAnchor(c1, "2026-08-31T10:00:00Z"),
    reviewedOid: c1,
    reviewedShort: shell(root, `git rev-parse --short ${c1}`).trim(),
    submittedAt: "2026-08-31T10:00:00Z",
    state: "APPROVED",
    status: "changes",
    baseline: "exact" as const,
    baseChanged: true,
  });
});

void test("attachLastReview sets baseChanged only for base changes after the review", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  session.deps = sessionDeps(gh);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE(
      [reviewNode({ commit: { oid: c1 }, submittedAt: "2026-08-31T10:00:00Z" })],
      "octocat",
      [
        {
          __typename: "BaseRefChangedEvent",
          createdAt: "2026-08-30T00:00:00Z",
          previousRefName: "x",
          currentRefName: "main",
        },
      ],
    ),
  );
  await attachLastReview(session);
  assert.equal(
    session.lastReview?.baseChanged,
    false,
    "a retarget BEFORE the review doesn't count",
  );
  assert.equal(gh.requests().length, 1);
  assert.deepEqual(session.reviewCommits, [c1]);
});

void test("attachLastReview sets baseChanged for a base change after the review whose old tip is unknown", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  session.deps = sessionDeps(gh);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE(
      [reviewNode({ commit: { oid: c1 }, submittedAt: "2026-08-31T10:00:00Z" })],
      "octocat",
      [
        {
          __typename: "BaseRefChangedEvent",
          createdAt: "2026-08-30T00:00:00Z",
          previousRefName: "x",
          currentRefName: "main",
        },
        {
          __typename: "BaseRefForcePushedEvent",
          createdAt: "2026-09-01T00:00:00Z",
          beforeCommit: null,
        },
      ],
    ),
  );
  await attachLastReview(session);
  assert.equal(session.lastReview?.baseChanged, true, "a force-push of the base AFTER the review");
});

void test("attachLastReview clears baseChanged when the base only moved forward", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1 } = buildFixture(t);
  const session = fakeSession(root, base, c1, [{ oid: c1 }]);
  // build forward
  shell(root, `git checkout -q -b fwd ${base}`);
  writeFileSync(join(root, "z.ts"), "z\n");
  shell(root, `git add z.ts && git -c user.email=t@t -c user.name=t commit -qm 'forward'`);
  const forward = shell(root, `git rev-parse HEAD`).trim();
  shell(root, `git checkout -q main`);
  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  session.deps = sessionDeps(gh);
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE(
      [reviewNode({ commit: { oid: c1 }, submittedAt: "2026-08-31T10:00:00Z" })],
      "octocat",
      [
        {
          __typename: "BaseRefForcePushedEvent",
          createdAt: "2026-09-01T00:00:00Z",
          beforeCommit: { oid: base },
        },
      ],
      undefined,
      forward,
    ),
  );
  await attachLastReview(session);
  assert.equal(session.lastReview?.baseChanged, false);
});

/* -------------------------------------------------- attaching to a session */

void test("attachLastReview never calls gh while offline, and re-resolves what it has", async (t) => {
  isolateState(t);
  resetConnectivity();
  t.after(() => resetConnectivity());
  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  const { root, base, c1, c2, c3 } = buildFixture(t);
  // Take the tracker offline the way any failed gh call does.
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  assert.equal(isOnline(), false);

  // The carried payload was resolved against the OLD history: it said
  // "at-head" when the PR ended at c1. Copying it verbatim would keep
  // claiming "no changes since your review" after c2 and c3 landed.
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  session.deps = sessionDeps(gh);
  await attachLastReview(session, {
    anchor: "anchor-c1",
    reviewedOid: c1,
    reviewedShort: c1.slice(0, 7),
    submittedAt: "2026-08-31T10:00:00Z",
    state: "APPROVED",
    status: "at-head",
    baseline: "exact" as const,
    baseChanged: false,
  });
  assert.deepEqual(gh.requests(), [], "offline: no gh call at all, so no network timeout");
  assert.equal(session.lastReview?.status, "changes");
  assert.equal(session.lastReview?.reviewedOid, c1);
  assert.equal(session.lastReview?.baseline, "exact");
});

void test("attachLastReview re-resolves a carried anchor the new history no longer has", async (t) => {
  isolateState(t);
  resetConnectivity();
  t.after(() => resetConnectivity());
  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  gh.respond("!error:kaboom"); // an API failure, not a network one
  const { root, base, c1, c2, c3 } = buildFixture(t);
  // The PR was force-pushed back to c2 while gh was failing; the carried
  // payload's reviewed commit (c3) is no longer a PR commit, but it is still
  // local, and c2 (the new head) is still its ancestor — so the resolver
  // still finds an exact answer, just against the new history.
  const session = fakeSession(root, base, c2, [{ oid: c1 }, { oid: c2 }]);
  session.deps = sessionDeps(gh);
  await attachLastReview(
    session,
    {
      anchor: "anchor-c3",
      reviewedOid: c3,
      reviewedShort: c3.slice(0, 7),
      submittedAt: "2026-08-31T10:00:00Z",
      state: "APPROVED",
      status: "changes",
      baseline: "exact" as const,
      baseChanged: false,
    },
    undefined,
    [c3],
  );
  assert.equal(session.lastReview?.baseline, "exact");
});

/* --------------------------------------------------------- range assembly */

void test("the since scope's file list is exactly git diff <reviewedOid>..<head>", async (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  await ensureScope(session, { kind: "since", oid: c1 });
  const view = await rangeView(session, await resolvedScope(session, `since:${c1}`), "shown");

  const expected = shell(root, `git diff --name-only ${c1}..${c3}`).trim().split("\n").toSorted();
  assert.deepEqual(view.files.map((file) => file.path).toSorted(), expected);
  // a.ts was c1's own change — it is REVIEWED, so it must not appear; the
  // inclusive range form (`from^..to`) would have wrongly included it.
  assert.deepEqual(
    view.files.map((file) => file.path),
    ["b.ts", "c.ts"],
  );
  await ensureScope(session, { kind: "range", from: c2, to: c3 });
  assert.deepEqual(
    (await rangeView(session, await resolvedScope(session, `${c2}..${c3}`), "shown")).files.map(
      (file) => file.path,
    ),
    ["b.ts", "c.ts"],
  );
  // The diff text agrees with the file list.
  const diff = await diffFor(session, {
    scope: await resolvedScope(session, `since:${c1}`),
    path: "b.ts",
  });
  assert.equal(diff.files[0]?.path, "b.ts");
  assert.match(diff.files[0]?.hunks[0]?.lines.map((line) => line.text).join("\n") ?? "", /b = 3/);
  // The diff names the revs it was computed at, and each side's blob is the
  // one at that side's rev: a reader of a side by rev takes both from here.
  const scope = await resolvedScope(session, `since:${c1}`);
  assert.deepEqual(diff.revs, { left: scope.left, right: scope.right });
  assert.equal(shell(root, `git rev-parse ${diff.revs.left}:b.ts`).trim(), diff.files[0]?.oldBlob);
  assert.equal(shell(root, `git rev-parse ${diff.revs.right}:b.ts`).trim(), diff.files[0]?.newBlob);
  const [bulk] = await diffsFor(session, { scope, paths: ["b.ts"] });
  assert.deepEqual(bulk?.revs, diff.revs);
});

void test("since-scope blobs resolve at head, so files reviewed there stay reviewed", async (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  await ensureScope(session, { kind: "since", oid: c1 });
  // Checking b.ts in All changes must show up in the since scope: the lines
  // it changed since c1 are among the lines it changed since base.
  await applyReviewWrite(session, {
    scope: "head",
    expectedHead: c3,
    changes: [],
    files: [{ path: "b.ts", reviewed: true }],
    mode: "shown",
  });
  const view = await rangeView(session, await resolvedScope(session, `since:${c1}`), "shown");
  assert.equal(view.files.find((file) => file.path === "b.ts")?.reviewed, true);
  assert.equal(view.files.find((file) => file.path === "c.ts")?.reviewed, false);
  assert.equal(view.to, c3);
  assert.equal(view.from, c1);
});

void test("prepareRemoteLastReview: returns found with currency and payload builder, none without review, failed offline", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { root, base, c1, c3 } = buildFixture(t);
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  const gh = fakeGitHub(t);
  session.deps = sessionDeps(gh);

  // 1. Found case:
  gh.respondWhen(
    "reviews(last:100",
    REVIEWS_RESPONSE([reviewNode({ state: "CHANGES_REQUESTED", commit: { oid: c1 } })]),
  );
  const found = await prepareRemoteLastReview(session);
  assert.equal(found.kind, "found");
  if (found.kind === "found") {
    assert.equal(found.viewerLogin, "octocat");
    assert.equal(found.review.oid, c1);
    assert.equal(found.baseChanged, false);
    assert.equal(found.isCurrent(), true);
    const payload = await found.buildPayload();
    assert.equal(payload.reviewedOid, c1);
    assert.equal(payload.status, "changes");
  }

  // 2. None case:
  gh.respondWhen("reviews(last:100", REVIEWS_RESPONSE([]));
  const none = await prepareRemoteLastReview(session);
  assert.equal(none.kind, "none");
  if (none.kind === "none") {
    assert.equal(none.viewerLogin, "octocat");
    assert.equal(none.isCurrent(), true);
  }

  // 3. Failed case (offline):
  reportGitHubFailure(new GitHubNetworkError("offline for test"));
  const failed = await prepareRemoteLastReview(session);
  assert.equal(failed.kind, "failed");
});
