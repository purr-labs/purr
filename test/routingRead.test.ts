// The routing read (spec §8.1, §11): one small GraphQL read of who is involved in a PR,
// classified so the router can tell a missing PR from a repo this identity cannot see, and
// one read of the viewer's permission on a repo. Neither ever throws.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { permissionAnswer, routingAnswer } from "./helpers/multiAccountServer.ts";
import { GitHubTimeoutError } from "../src/githubErrors.ts";
import { ROUTING_READ_TIMEOUT_MS } from "../src/routing.ts";

const json = (body: unknown): string => JSON.stringify(body);

const bodyOf = (request: FakeRecordedRequest): { query: string; variables?: unknown } => {
  const body = request.body;
  assert.ok(typeof body === "object" && body !== null && "query" in body);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the recorded GraphQL body
  return body as { query: string; variables?: unknown };
};

/** The one request sent so far, asserted to be `operation` with `variables`, under the routing timeout. */
const onlyRequest = (gh: FakeGitHub, operation: string, variables: unknown): void => {
  const requests = gh.requests();
  assert.equal(requests.length, 1, "exactly one request");
  const [request] = requests;
  assert.ok(request);
  const body = bodyOf(request);
  assert.match(body.query, new RegExp(`^\\s*query ${operation}\\(`));
  assert.deepEqual(body.variables, variables);
  assert.equal(request.timeoutMs, ROUTING_READ_TIMEOUT_MS);
};

void test("routingRead maps reviewers, author, assignees, participants and texts", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PurrPullRequestRouting",
    routingAnswer({
      author: "author",
      requestedReviewers: ["hubot", "Mona"],
      assignees: ["octocat"],
      participants: ["author", "Heidi"],
      latestReviewers: ["reviewer1", "heidi"],
      body: "cc @hubot",
      comments: ["@octocat look", "lgtm"],
      permission: "WRITE",
    }),
  );

  const read = await gh.github.routingRead("octo/smoke", 2);

  assert.deepEqual(read, {
    kind: "found",
    facts: {
      author: "author",
      requestedReviewers: ["hubot", "Mona"],
      assignees: ["octocat"],
      // participants ∪ latest reviewers, each login once (case-insensitively).
      participants: ["author", "Heidi", "reviewer1"],
      texts: ["cc @hubot", "@octocat look", "lgtm"],
    },
    permission: "write",
  });
  onlyRequest(gh, "PurrPullRequestRouting", { owner: "octo", repo: "smoke", number: 2 });
});

void test("routingRead answers a ghost author and an empty body", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("PurrPullRequestRouting", routingAnswer({ author: null, permission: "READ" }));

  assert.deepEqual(await gh.github.routingRead("octo/smoke", 2), {
    kind: "found",
    facts: { author: null, requestedReviewers: [], assignees: [], participants: [], texts: [] },
    permission: "read",
  });
});

void test("routingRead ignores team review requests", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PurrPullRequestRouting",
    routingAnswer({ requestedReviewers: ["hubot"], teamReviewers: ["octo/core"] }),
  );

  const read = await gh.github.routingRead("octo/smoke", 2);

  assert.equal(read.kind, "found");
  assert.deepEqual(read.kind === "found" && read.facts.requestedReviewers, ["hubot"]);
});

void test("a missing repository is not-visible", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("PurrPullRequestRouting", routingAnswer("not-visible"));

  assert.deepEqual(await gh.github.routingRead("octo/smoke", 2), { kind: "not-visible" });
});

void test("an org-restricted answer is not-visible", async (t) => {
  // OAuth App access restrictions, as GraphQL answers them: data null, a FORBIDDEN error.
  const restricted = fakeGitHub(t);
  restricted.respondWhen(
    "PurrPullRequestRouting",
    json({
      data: { repository: null },
      errors: [
        {
          type: "FORBIDDEN",
          path: ["repository"],
          message:
            "Although you appear to have the correct authorization credentials, the `acme` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is limited.",
        },
      ],
    }),
  );
  assert.deepEqual(await restricted.github.routingRead("acme/app", 2), { kind: "not-visible" });

  // SAML enforcement over GraphQL: 200, a null repository, a FORBIDDEN error on it, and
  // X-GitHub-SSO naming partial results (no URL, so not the REST shape below).
  const samlGraphql = fakeGitHub(t);
  samlGraphql.respondWhen("PurrPullRequestRouting", {
    status: 200,
    headers: { "x-github-sso": "partial-results; organizations=21667" },
    body: {
      data: { repository: null },
      errors: [
        {
          type: "FORBIDDEN",
          path: ["repository"],
          message:
            "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.",
        },
      ],
    },
  });
  assert.deepEqual(await samlGraphql.github.routingRead("acme/app", 2), { kind: "not-visible" });

  // SAML single sign-on the credential is not authorized for: a 403 naming the org's SSO URL.
  const sso = fakeGitHub(t);
  sso.respondWhen("PurrPullRequestRouting", {
    status: 403,
    headers: {
      "x-github-sso": "required; url=https://github.com/orgs/acme/sso?authorization_request=1",
    },
    body: { message: "Resource protected by organization SAML enforcement." },
  });
  assert.deepEqual(await sso.github.routingRead("acme/app", 2), { kind: "not-visible" });
});

void test("a missing PR in a visible repo is no-such-pr with the repo permission", async (t) => {
  // A null pullRequest in a repository GitHub answered, with no error at all.
  const nullPr = fakeGitHub(t);
  nullPr.respondWhen(
    "PurrPullRequestRouting",
    json({ data: { repository: { viewerPermission: "WRITE", pullRequest: null } } }),
  );
  assert.deepEqual(await nullPr.github.routingRead("octo/smoke", 999), {
    kind: "no-such-pr",
    permission: "write",
  });

  // GitHub's own shape: the null pullRequest carries a NOT_FOUND naming its path.
  const notFound = fakeGitHub(t);
  notFound.respondWhen(
    "PurrPullRequestRouting",
    json({
      data: { repository: { viewerPermission: "TRIAGE", pullRequest: null } },
      errors: [
        {
          type: "NOT_FOUND",
          path: ["repository", "pullRequest"],
          message: "Could not resolve to a PullRequest with the number of 999.",
        },
      ],
    }),
  );
  assert.deepEqual(await notFound.github.routingRead("octo/smoke", 999), {
    kind: "no-such-pr",
    permission: "read",
  });

  // The NOT_FOUND alone names the PR, not the repository: still no-such-pr.
  const pathOnly = fakeGitHub(t);
  pathOnly.respondWhen(
    "PurrPullRequestRouting",
    json({
      data: null,
      errors: [
        {
          type: "NOT_FOUND",
          path: ["repository", "pullRequest"],
          message: "Could not resolve to a PullRequest with the number of 999.",
        },
      ],
    }),
  );
  assert.deepEqual(await pathOnly.github.routingRead("octo/smoke", 999), {
    kind: "no-such-pr",
    permission: "unknown",
  });
});

void test("a null PR with an error other than NOT_FOUND is failed, not no-such-pr", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "PurrPullRequestRouting",
    json({
      data: { repository: { viewerPermission: "WRITE", pullRequest: null } },
      errors: [{ path: ["repository", "pullRequest"], message: "Something went wrong" }],
    }),
  );

  const read = await gh.github.routingRead("octo/smoke", 2);

  assert.equal(read.kind, "failed");
});

void test("GitHub's own rate limit skips, so another identity may still read", async (t) => {
  // A primary limit over HTTP (403, remaining 0) and GraphQL's in-band RATE_LIMITED.
  const answers = [
    {
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4102444800" },
      body: { message: "API rate limit exceeded" },
    },
    json({
      data: null,
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user." }],
    }),
  ];
  for (const answer of answers) {
    const gh = fakeGitHub(t);
    gh.respondWhen("PurrPullRequestRouting", answer);
    assert.deepEqual(
      await gh.github.routingRead("octo/smoke", 2),
      { kind: "skipped" },
      JSON.stringify(answer),
    );
    // One routing read; the budget may then ask the free /rate_limit when the reset is.
    assert.equal(gh.requests().filter((request) => request.endpoint === "graphql").length, 1);
  }
});

void test("a refused budget skips without a request", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondAlways("PurrPullRequestRouting", routingAnswer({ requestedReviewers: ["octocat"] }));
  gh.github.budget.markExhausted("graphql", "2100-01-01T00:00:00Z");

  assert.deepEqual(await gh.github.routingRead("octo/smoke", 2), { kind: "skipped" });
  assert.deepEqual(gh.requests(), []);
});

void test("a signed-out account skips without a request", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondAlways("PurrPullRequestRouting", routingAnswer({ requestedReviewers: ["octocat"] }));
  await gh.account.ready;
  await gh.account.signOut();
  const before = gh.requests().length;

  assert.deepEqual(await gh.github.routingRead("octo/smoke", 2), { kind: "skipped" });
  assert.equal(gh.requests().length, before);
});

void test("a timeout is failed, not thrown", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("PurrPullRequestRouting", { reject: "timeout" });

  const read = await gh.github.routingRead("octo/smoke", 2);

  assert.equal(read.kind, "failed");
  assert.ok(read.kind === "failed" && read.error instanceof GitHubTimeoutError);
  onlyRequest(gh, "PurrPullRequestRouting", { owner: "octo", repo: "smoke", number: 2 });
});

void test("network errors, server errors and unusable answers are failed, not thrown", async (t) => {
  const answers = [
    { reject: "network" } as const,
    { status: 502, body: { message: "Bad gateway" } },
    "{}",
    json({ data: { repository: null } }),
  ];
  for (const answer of answers) {
    const gh = fakeGitHub(t);
    gh.respondWhen("PurrPullRequestRouting", answer);
    const read = await gh.github.routingRead("octo/smoke", 2);
    assert.equal(read.kind, "failed", JSON.stringify(answer));
  }
});

void test("repoPermission maps WRITE, MAINTAIN and ADMIN to write", async (t) => {
  const cases = [
    ["ADMIN", "write"],
    ["MAINTAIN", "write"],
    ["WRITE", "write"],
    ["TRIAGE", "read"],
    ["READ", "read"],
    [null, "unknown"],
  ] as const;
  for (const [answer, expected] of cases) {
    const gh = fakeGitHub(t);
    gh.respondWhen("PurrRepoPermission", permissionAnswer(answer));
    assert.equal(await gh.github.repoPermission("octo/smoke"), expected, String(answer));
    onlyRequest(gh, "PurrRepoPermission", { owner: "octo", repo: "smoke" });
  }
});

void test("repoPermission is unknown on a refused budget, without a request, and on a failure", async (t) => {
  const refused = fakeGitHub(t);
  refused.respondAlways("PurrRepoPermission", permissionAnswer("WRITE"));
  refused.github.budget.markExhausted("graphql", "2100-01-01T00:00:00Z");
  assert.equal(await refused.github.repoPermission("octo/smoke"), "unknown");
  assert.deepEqual(refused.requests(), []);

  const failing = fakeGitHub(t);
  failing.respondWhen("PurrRepoPermission", { reject: "timeout" });
  assert.equal(await failing.github.repoPermission("octo/smoke"), "unknown");

  const hidden = fakeGitHub(t);
  hidden.respondWhen("PurrRepoPermission", routingAnswer("not-visible"));
  assert.equal(await hidden.github.repoPermission("octo/smoke"), "unknown");
});
