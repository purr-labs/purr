// Regression tests for Group 2d-2f: Reach/SAML, Merged Browse/Routing, Poller/Reconcile/Deepen/CLI launch.

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fingerprint } from "../src/account/fingerprints.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createDeepener } from "../src/deepen.ts";
import { GitHubApiError, ssoOrgFromError } from "../src/githubErrors.ts";
import { historyGeneration } from "../src/historyGeneration.ts";
import { fileIdentityChoices } from "../src/identityChoices.ts";
import { createSessionBindings } from "../src/identityContexts.ts";
import { createPoller } from "../src/poller.ts";
import { fileIdentityReach } from "../src/reach.ts";
import { createRouter } from "../src/routing.ts";
import { createScopeDeps } from "../src/scopeResolver.ts";
import { reconcileScopes, resetReconciles } from "../src/reconcileScopes.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { emptyReviewState, testLedger } from "./helpers/ledger.ts";
import { answerRoutingAs, asHubot, hubot, startWith } from "./helpers/multiAccountServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtIdentityKey } from "./helpers/builtKeys.ts";
import type { GitHubSession } from "../src/review.ts";
import type { PullRequest } from "../src/github.ts";

/* -------------------------------------------------------------------- 2d */

void test("2d: noteRepoVisible clears needsAuthorising only for private/internal repos, never public or undefined", (t) => {
  const path = `${tmpDir(t, "reach-2d-")}/reach.json`;
  const reach = fileIdentityReach(path);
  const cred = "2026-10-01T00:00:00.000Z";
  reach.noteNeedsAuthorising("U_work", { login: "acme" }, cred);

  // Public repo under acme must NOT clear SAML needsAuthorising.
  const pub = reach.noteRepoVisible("U_work", "acme/public-docs", {
    visibility: "public",
    credentialAt: cred,
  });
  assert.equal(pub.clearedSso, false);
  assert.deepEqual(reach.get("U_work")?.needsAuthorising, [{ login: "acme" }]);

  // Unknown/omitted visibility must NOT clear SAML needsAuthorising either.
  const unk = reach.noteRepoVisible("U_work", "acme/unknown-repo", { credentialAt: cred });
  assert.equal(unk.clearedSso, false);
  assert.deepEqual(reach.get("U_work")?.needsAuthorising, [{ login: "acme" }]);

  // Private repo under acme DOES clear SAML needsAuthorising.
  const priv = reach.noteRepoVisible("U_work", "acme/secret", {
    visibility: "private",
    credentialAt: cred,
  });
  assert.equal(priv.clearedSso, true);
  assert.deepEqual(reach.get("U_work")?.needsAuthorising, []);
});

void test("2d: ssoOrgFromError parses validated X-GitHub-SSO org and routing attributes SAML to it", async (t) => {
  const errTrusted = new GitHubApiError("SAML required", {
    status: 403,
    headers: new Headers({
      "x-github-sso": "required; url=https://github.com/orgs/acme-corp/sso?authorization_request=1",
    }),
    body: { message: "Resource protected by organization SAML enforcement." },
  });
  assert.equal(ssoOrgFromError(errTrusted, "github.com"), "acme-corp");

  const errUntrusted = new GitHubApiError("SAML required", {
    status: 403,
    headers: new Headers({
      "x-github-sso": "required; url=https://evil.example/orgs/acme-corp/sso",
    }),
    body: { message: "Resource protected by organization SAML enforcement." },
  });
  assert.equal(ssoOrgFromError(errUntrusted, "github.com"), null);

  // End-to-end through routingRead -> router: SAML header org wins over ref.owner.
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  await gh.identities.contextFor(asHubot).account.ready;
  const dir = tmpDir(t, "reach-2d-sso-");
  const reach = fileIdentityReach(`${dir}/reach.json`);
  const choices = fileIdentityChoices(`${dir}/choices.json`);
  const surprises: Array<{ owner: string; saml?: boolean }> = [];
  const router = createRouter({
    contexts: gh.identities,
    choices: () => choices,
    reach: () => reach,
    onSurprise: (_ctx, s) => surprises.push({ owner: s.owner, saml: s.saml }),
  });

  gh.respondAlways(
    "PurrPullRequestRouting",
    {
      status: 403,
      headers: {
        "x-github-sso":
          "required; url=https://github.com/orgs/acme-corp/sso?authorization_request=secret",
      },
      body: { message: "Resource protected by organization SAML enforcement." },
    },
    { as: "octocat" },
  );
  answerRoutingAs(gh, "hubot", { visibility: "PRIVATE", author: "hubot" });

  await router.route({ owner: "alice-fork", repo: "app", number: 42 }, {});
  assert.deepEqual(reach.get("U_octocat")?.needsAuthorising, [{ login: "acme-corp" }]);
  assert.ok(
    surprises.some((s) => s.owner === "acme-corp" && s.saml === true),
    "surprise attributed to X-GitHub-SSO org rather than fork owner",
  );
});

/* -------------------------------------------------------------------- 2e */

void test("2e: GET /api/prs/browse with filter=all and a single selected identity reads as that live identity", async (t) => {
  const { gh, pr, identities } = await startWith(t, "browse-all-2e-", { others: [hubot] });
  await identities.contextFor(asHubot).account.ready;
  const origin = new URL(pr).origin;
  gh.respondAlways(
    "search(",
    JSON.stringify({
      data: {
        search: {
          issueCount: 0,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [],
        },
      },
    }),
  );

  const res = await fetch(
    `${origin}/api/prs/browse?filter=all&scope=repo:octo/smoke&identities=${encodeURIComponent(builtIdentityKey("github.com", hubot.userId))}`,
  );
  assert.equal(res.status, 200, await res.text());
  await gh.idle();

  const hubotSearches = gh
    .requestsAs("hubot")
    .filter((r) => JSON.stringify(r.body ?? "").includes("search("));
  const octoSearches = gh
    .requestsAs("octocat")
    .filter((r) => JSON.stringify(r.body ?? "").includes("search("));
  assert.equal(hubotSearches.length, 1, "selected live identity ran the 1 All search");
  assert.equal(octoSearches.length, 0, "default identity was not called");
});

void test("2e: Step 4 unreadable team fallback tries an untried peer with unknown org reach", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  await gh.identities.contextFor(asHubot).account.ready;
  const dir = tmpDir(t, "route-2e-team-");
  const reach = fileIdentityReach(`${dir}/reach.json`);
  const choices = fileIdentityChoices(`${dir}/choices.json`);
  // Seed hubot's team membership, WITHOUT seeding fresh orgs (orgs incomplete/unknown).
  const hubotCred =
    gh.account.identities().find((i) => i.userId === hubot.userId)?.credentialAt ?? null;
  const nowMs = Date.now();
  reach.setRefreshed(
    hubot.userId,
    {
      refreshedAt: new Date(nowMs).toISOString(),
      orgs: [],
      repos: [],
      privateRepos: [],
      teams: ["other/team"],
      complete: { orgs: false, repos: false, teams: true },
      needsAuthorising: [],
      credentialAt: hubotCred,
    },
    nowMs,
  );
  // octocat sees the PR with an unreadable team reviewer (returns empty requestedReviewer node);
  // hubot (untried, unknown org reach) sees the actual team request.
  gh.respondAlways(
    "PurrPullRequestRouting",
    JSON.stringify({
      data: {
        repository: {
          visibility: "PUBLIC",
          viewerPermission: "READ",
          pullRequest: {
            author: { login: "stranger" },
            body: "",
            reviewRequests: { nodes: [{ requestedReviewer: null }] },
            assignees: { nodes: [] },
            latestReviews: { nodes: [] },
            participants: { nodes: [] },
            comments: { nodes: [] },
          },
        },
        rateLimit: { cost: 1, remaining: 4999, resetAt: "2026-09-01T01:00:00Z" },
      },
    }),
    { as: "octocat" },
  );
  answerRoutingAs(gh, "hubot", {
    visibility: "PUBLIC",
    author: "stranger",
    teamReviewers: ["other/team"],
  });

  const router = createRouter({
    contexts: gh.identities,
    choices: () => choices,
    reach: () => reach,
  });
  const routed = await router.route({ owner: "acme", repo: "app", number: 5 }, {});
  assert.ok(routed);
  assert.equal(routed.outcome.userId, hubot.userId);
  assert.equal(routed.outcome.step, 4);
  assert.equal(routed.outcome.guess, null);
});

/* -------------------------------------------------------------------- 2f */

void test("2f: per-context resetReconciles does not abort another identity's in-flight reconcile", async (t) => {
  const dir = tmpDir(t, "rec-2f-");
  const acctA = fakeAccount({ login: "alice", userId: "U_alice" });
  const acctB = fakeAccount({ login: "bob", userId: "U_bob" });
  await Promise.all([acctA.ready, acctB.ready]);

  const makeSession = (acct: typeof acctA): GitHubSession => {
    const pr: PullRequest = {
      id: "PR_1",
      number: 1,
      title: "PR",
      body: "",
      url: "https://github.com/octo/smoke/pull/1",
      author: { login: "alice", is_bot: false, url: "https://github.com/alice" },
      baseRefName: "main",
      headRefName: "feat",
      headRefOid: "a".repeat(40),
      isDraft: false,
      state: "OPEN",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      commits: [{ oid: "a".repeat(40) }],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:00:00Z",
      mergedAt: null,
      mergedBy: null,
      mergeCommit: null,
      closedAt: null,
    };
    const state = emptyReviewState();
    const ledger = testLedger(state);
    const s: GitHubSession = {
      snapshotId: "s-1",
      repo: "octo/smoke",
      ...sessionChangeOf(pr),
      head: "a".repeat(40),
      base: "b".repeat(40),
      dir,
      clone: { managed: false, history: "full" },
      state,
      ledger,
      owner: { scope: createDisposerScope(), account: acct },
      account: acct,
    };
    ledger.attach(s);
    return s;
  };

  const sessionA = makeSession(acctA);
  const sessionB = makeSession(acctB);
  const gate = Promise.withResolvers<boolean>();

  const reconcileB = reconcileScopes(
    sessionB,
    () => gate.promise,
    () => {},
    createScopeDeps({ account: acctB, scope: sessionB.owner.scope }),
  );
  // Reset ONLY A's reconciles while B's reconcile is in flight.
  resetReconciles({ account: acctA, sessions: [sessionA] });

  const historyGenBefore = historyGeneration(sessionB);
  gate.resolve(true);
  await reconcileB;
  assert.ok(
    historyGeneration(sessionB) > historyGenBefore,
    "B's in-flight reconcile must complete undisturbed when A resets",
  );
});

void test("2f: startServer with initial PR in multi-identity mode does not crash when default cannot see it", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  // GitHub's answer for a repository the identity cannot see.
  gh.respondAlways(
    "query PurrPullRequest(",
    JSON.stringify({
      data: { repository: null },
      errors: [
        {
          type: "NOT_FOUND",
          path: ["repository"],
          message: "Could not resolve to a Repository with the name 'acme/private'.",
        },
      ],
    }),
    { as: "octocat" },
  );

  const server = await startServer({
    initial: { owner: "acme", repo: "private", number: 42 },
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    sessionCache: false,
  });
  t.after(() => server.close());
  assert.ok(
    server.address(),
    "server started listening despite default identity not finding initial PR",
  );
});

void test("2f: lapsed window hint pruning notifies backgroundMoved via microtask", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  await gh.identities.contextFor(asHubot).account.ready;

  let windowLive = true;
  const moved: string[] = [];
  const bindings = createSessionBindings(gh.identities, {
    leave: () => {},
    windowLive: () => windowLive,
    backgroundMoved: (refs) => moved.push(...refs.map((r) => `${r.owner}/${r.repo}#${r.number}`)),
  });

  const ref = { owner: "octo", repo: "smoke", number: 9 };
  bindings.noteRemembered("win-1", new Map([["octo/smoke#9", hubot.userId]]));
  assert.equal(bindings.contextOf(ref), gh.identities.contextFor(asHubot));
  moved.length = 0;

  // Window lapses; next contextOf prunes it and schedules backgroundMoved.
  windowLive = false;
  assert.equal(bindings.contextOf(ref), gh.identities.default);
  await Promise.resolve();
  assert.deepEqual(moved, ["octo/smoke#9"]);
});

void test("2f: identityTier cancels a multi-PR batch when one PR was forgotten and the remaining PR's identity resets", async (t) => {
  const gate = Promise.withResolvers<void>();
  let cancelled = false;
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const hubotCtx = gh.identities.contextFor(asHubot);
  await hubotCtx.account.ready;

  const refA = { owner: "octo", repo: "smoke", number: 1 };
  const refB = { owner: "octo", repo: "smoke", number: 2 };
  let refAOwnedByDefault = true;
  const poller = createPoller({
    account: gh.account,
    connectivity: gh.connectivity,
    accountOf: (r) => (r.number === 1 && !refAOwnedByDefault ? hubotCtx.account : gh.account),
    budgetOf: (r) =>
      r.number === 1 && !refAOwnedByDefault ? hubotCtx.github.budget : gh.github.budget,
    ownedAtReset: () => (k) => k === "octo/smoke#2",
    fetchStatus: async () => {
      throw new Error("unused");
    },
    fetchIdentitiesDetailed: async (refs) => {
      await gate.promise;
      return {
        byKey: Object.fromEntries(
          refs.map((r) => [
            `${r.owner}/${r.repo}#${r.number}`,
            {
              kind: "ok" as const,
              identity: {
                title: "t",
                state: "OPEN" as const,
                isDraft: false,
                updatedAt: "2026-09-01T00:00:00Z",
                asOf: "2026-09-01T00:00:00Z",
                headRefOid: "a".repeat(40),
                author: "octocat",
              },
            },
          ]),
        ),
      };
    },
  });
  t.after(() => poller.stop());

  const ensured = poller.identityTier.ensure([refA, refB], "route").catch(() => {
    cancelled = true;
  });
  await new Promise((r) => setTimeout(r, 15));

  // Forget refA (e.g. refA rebound to hubot while batch [A, B] is in flight under default).
  refAOwnedByDefault = false;
  poller.forgetAccountState([refA]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cancelled, false);

  // Now default account changes (resetting only refB): batch must cancel!
  const lease = await gh.account.lease();
  await gh.account.reportUnauthorized(lease, fingerprint("token_octocat"));
  await ensured;
  assert.equal(cancelled, true, "batch with only forgotten A and owned B must cancel on B's reset");
  gate.resolve();
});

void test("2f: deepen.ensure with consented:true replaces a running job stuck on a signed-out account", async (t) => {
  const dir = tmpDir(t, "deepen-2f-");
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const hubotCtx = gh.identities.contextFor(asHubot);
  await hubotCtx.account.ready;

  // Make hubot's pinned account signed-out so a job started under it blocks in `whenWritable`.
  const hubotLease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(hubotLease, fingerprint("token_hubot"));
  assert.equal(hubotCtx.account.state().kind, "signed-out");

  const deepener = createDeepener({
    github: gh.github,
    scope: gh.scope,
    isShallow: async () => true,
    commitsLocal: async () => 1,
  });
  t.after(() => deepener.stopAll());

  // Start automatic job under signed-out hubotCtx (blocks waiting for account).
  await deepener.ensure(dir, "octo/smoke", { github: hubotCtx.github });

  // Explicit Download now (consented: true) with signed-in gh.github replaces the stuck job!
  const res = await deepener.ensure(dir, "octo/smoke", {
    consented: true,
    github: gh.github,
  });
  assert.equal(res.state, "deepening");
});
