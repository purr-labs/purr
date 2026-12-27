// `since:` links resolve against EVERY submitted review, not only the 100
// most recent (design 2026-09-24 §7): when an oid misses the reviews already
// known, `ensureScopesForRequest` pages one page further back, on demand, and
// only when a page actually remains.

import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

import { tmpDir } from "./helpers/tmp.ts";
import { buildSinceScenarios, sessionFor } from "./helpers/sinceScenarios.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  defaultConnectivity,
  isOnline,
  reportGitHubFailure,
  resetForTests as resetConnectivity,
} from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { BadRequest, requireSince } from "../src/scope.ts";
import { ALL_SCOPE_PARAMS, ensureScopesForRequest } from "../src/requestScopes.ts";
import { resolvedScope } from "../src/scopeResolver.ts";

/** One page of `reviews(last:100,before:...)`, GitHub's own shape. */
const OLDER_REVIEWS_RESPONSE = (
  nodes: { submittedAt: string; commit: { oid: string } }[],
  pageInfo: { hasPreviousPage: boolean; startCursor: string | null },
) =>
  JSON.stringify({
    data: { repository: { pullRequest: { reviews: { pageInfo, nodes } } } },
  });

const olderReviewsSession = (t: import("node:test").TestContext) => {
  const root = tmpDir(t, "purr-since-older-reviews-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session = sessionFor(root, s2, []);
  session.reviewCommitsBefore = "cursor-1";

  const gh = fakeGitHub(t, { defaultDeny: true, connectivity: defaultConnectivity });
  session.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };
  gh.respondWhen(
    "reviews(last:100,before:",
    OLDER_REVIEWS_RESPONSE(
      [{ submittedAt: "2026-08-01T00:00:00Z", commit: { oid: s2.reviewed } }],
      {
        hasPreviousPage: true,
        startCursor: "cursor-2",
      },
    ),
  );

  return { session, gh, olderReviewOid: s2.reviewed };
};

void test("an oid only on an older page resolves once ensureScopesForRequest pages for it, making exactly one extra GraphQL call and updating session.reviewCommits and session.reviewCommitsBefore", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { session, gh, olderReviewOid } = olderReviewsSession(t);

  await ensureScopesForRequest(
    session,
    new URL(`http://x/?since=${olderReviewOid}`),
    null,
    ALL_SCOPE_PARAMS,
  );

  assert.equal(gh.requests().length, 1, "exactly one extra GraphQL call");
  assert.deepEqual(session.reviewCommits, [olderReviewOid]);
  assert.equal(session.reviewCommitsBefore, "cursor-2");
  assert.ok(
    await resolvedScope(session, `since:${olderReviewOid}`),
    "ensureScopesForRequest resolved the now-known oid",
  );
  const range = requireSince(
    session.pr.commits,
    session.head,
    olderReviewOid,
    session.base,
    session.reviewCommits ?? [],
  );
  assert.equal(range.from, olderReviewOid);
});

void test("abbreviated since pages older reviews", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const { session, olderReviewOid } = olderReviewsSession(t);
  await ensureScopesForRequest(
    session,
    new URL(`http://x/?since=${olderReviewOid.slice(0, 7)}`),
    undefined,
    ALL_SCOPE_PARAMS,
  );
  assert.equal(
    (await resolvedScope(session, `since:${olderReviewOid.slice(0, 7)}`)).reviewed,
    olderReviewOid,
  );
});

void test("a second request for another missing oid, once paging has already completed (reviewCommitsBefore is null), makes NO GraphQL call and the oid stays unresolved", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const root = tmpDir(t, "purr-since-older-reviews-done-");
  const s1 = buildSinceScenarios(root)[0]!;
  const session = sessionFor(root, s1, []);
  // Paging already reached the start on a previous request.
  session.reviewCommitsBefore = null;

  const gh = fakeGitHub(t, { defaultDeny: true, connectivity: defaultConnectivity });
  session.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };

  await ensureScopesForRequest(
    session,
    new URL(`http://x/?since=${s1.reviewed}`),
    null,
    ALL_SCOPE_PARAMS,
  );

  assert.equal(gh.requests().length, 0, "no network at all once paging is known to be done");
  // Never a known candidate (not a PR commit, the base, or a known review
  // commit) once paging is done: `requireSince` 400s, same as any bogus oid.
  assert.throws(
    () =>
      requireSince(
        session.pr.commits,
        session.head,
        s1.reviewed,
        session.base,
        session.reviewCommits ?? [],
      ),
    BadRequest,
  );
});

void test("ensureScopesForRequest never pages older reviews while offline", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  assert.equal(isOnline(), false);

  const root = tmpDir(t, "purr-since-older-reviews-offline-");
  const s1 = buildSinceScenarios(root)[0]!;
  const session = sessionFor(root, s1, []);
  session.reviewCommitsBefore = "cursor-1";

  const gh = fakeGitHub(t, { defaultDeny: true, connectivity: defaultConnectivity });
  session.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };

  await ensureScopesForRequest(
    session,
    new URL(`http://x/?since=${s1.reviewed}`),
    null,
    ALL_SCOPE_PARAMS,
  );

  assert.equal(gh.requests().length, 0, "offline: no gh call at all");
  assert.equal(session.reviewCommitsBefore, "cursor-1", "left untouched");
});

void test("two concurrent requests missing the same oid share one paging run: one GraphQL call, not two", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const root = tmpDir(t, "purr-since-older-reviews-concurrent-");
  const s2 = buildSinceScenarios(root)[1]!;
  const session = sessionFor(root, s2, []);
  session.reviewCommitsBefore = "cursor-1";

  const gh = fakeGitHub(t, { defaultDeny: true, connectivity: defaultConnectivity });
  session.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };
  gh.respondWhen(
    "reviews(last:100,before:",
    OLDER_REVIEWS_RESPONSE(
      [{ submittedAt: "2026-08-01T00:00:00Z", commit: { oid: s2.reviewed } }],
      {
        hasPreviousPage: false,
        startCursor: null,
      },
    ),
  );

  const url = new URL(`http://x/?since=${s2.reviewed}`);
  await Promise.all([
    ensureScopesForRequest(session, url, null, ALL_SCOPE_PARAMS),
    ensureScopesForRequest(session, url, null, ALL_SCOPE_PARAMS),
  ]);

  assert.equal(gh.requests().length, 1, "one shared paging run, not one per request");
  assert.deepEqual(session.reviewCommits, [s2.reviewed]);
});

void test("two concurrent requests missing DIFFERENT oids on different older pages both resolve, with exactly two GraphQL paging calls in total", async (t) => {
  resetConnectivity();
  t.after(resetConnectivity);
  const root = tmpDir(t, "purr-since-older-reviews-two-oids-");
  const scenarios = buildSinceScenarios(root);
  const s2 = scenarios[1]!;
  // oidA sits on the first older page; oidB only turns up on the SECOND one.
  // A single-flight run that stops as soon as ITS caller's oid resolves must
  // not strand a DIFFERENT concurrent caller whose oid needed one more page.
  const oidA = scenarios[0]!.reviewed;
  const oidB = scenarios[2]!.reviewed;
  const session = sessionFor(root, s2, []);
  session.reviewCommitsBefore = "cursor-1";

  const gh = fakeGitHub(t, { defaultDeny: true, connectivity: defaultConnectivity });
  session.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };
  gh.respondWhen(
    "reviews(last:100,before:",
    OLDER_REVIEWS_RESPONSE([{ submittedAt: "2026-08-01T00:00:00Z", commit: { oid: oidA } }], {
      hasPreviousPage: true,
      startCursor: "cursor-2",
    }),
  );
  gh.respondWhen(
    "reviews(last:100,before:",
    OLDER_REVIEWS_RESPONSE([{ submittedAt: "2026-08-02T00:00:00Z", commit: { oid: oidB } }], {
      hasPreviousPage: false,
      startCursor: null,
    }),
  );

  await Promise.all([
    ensureScopesForRequest(session, new URL(`http://x/?since=${oidA}`), null, ALL_SCOPE_PARAMS),
    ensureScopesForRequest(session, new URL(`http://x/?since=${oidB}`), null, ALL_SCOPE_PARAMS),
  ]);

  assert.equal(
    gh.requests().length,
    2,
    "exactly two paging calls total: one per page actually needed",
  );
  assert.ok(await resolvedScope(session, `since:${oidA}`), "oidA resolved off the first page");
  assert.ok(await resolvedScope(session, `since:${oidB}`), "oidB resolved off the second page");
  assert.deepEqual(new Set(session.reviewCommits), new Set([oidA, oidB]));
  assert.equal(session.reviewCommitsBefore, null);
});
