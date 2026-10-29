// What opening the PR finder actually costs, counted at the HTTP level.
//
// The finder opens by firing BOTH of its endpoints at once — `GET /api/prs/recent`
// for the local tiers and `GET /api/prs/search` for the scoped ones. They share
// `recentPrs`, but the route used to call it uncached while the searcher wrapped
// it in a 30s single-flight cache, so every open paid for `gh repo view` and
// `gh pr list` twice. This file pins the corrected count.
//
// Same lightweight pattern as browseRoute.test.ts: `startServer({ initial: null })`,
// no PR session, no git scratch repo, just a recording fake `gh`.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import type { RecentPrsPayload, SearchPrsPayload } from "@purr/api-types";

import { startServer } from "../src/server.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { tmpDir } from "./helpers/tmp.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const isGraphqlQueryMatching = (r: FakeRecordedRequest, match: string): boolean => {
  const body = r.body;
  if (!body || typeof body !== "object") return false;
  if (!("query" in body) || typeof body.query !== "string") return false;
  return body.query.includes(match);
};

/**
 * An empty state dir, so `listSessions()` contributes nothing: recents are then
 * exactly the cwd repo's open PRs, which is what makes the count assertable.
 * Without this, whatever sessions the developer's real state dir holds show up.
 */
const withEmptyStateDir = (t: TestContext): void => {
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-finder-open-");
  const root = tmpDir(t, "purr-finder-repo-");
  execFileSync("git", ["-C", root, "init", "-q"]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://github.com/faux-org/demo.git",
  ]);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => {
    process.chdir(cwd);
    process.env.PURR_STATE_DIR = previous;
  });
};

const startTestServer = async (fake: FakeGitHub) => {
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: fake.github,
    connectivity: fake.connectivity,
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return { server, base: `http://127.0.0.1:${address.port}` };
};

const REPO_VIEW = JSON.stringify({
  data: {
    repository: {
      nameWithOwner: "faux-org/demo",
    },
  },
});
const PR_LIST = JSON.stringify({
  data: {
    repository: {
      pullRequests: {
        nodes: [
          {
            number: 42,
            title: "Theme switcher",
            author: { login: "octocat" },
            updatedAt: "2026-09-02T00:00:00Z",
            isDraft: false,
            headRefName: "theme-switch",
            additions: 1,
            deletions: 1,
            changedFiles: 1,
          },
        ],
      },
    },
  },
});

/** The scope prefetch's answer: a small repo, so the whole set is held. */
const SEARCH_RESPONSE = JSON.stringify({
  data: {
    search: {
      issueCount: 3,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          __typename: "PullRequest",
          number: 42,
          title: "Theme switcher",
          repository: { nameWithOwner: "faux-org/demo" },
          headRefName: "theme-switch",
          updatedAt: "2026-09-02T00:00:00Z",
          commits: { nodes: [] },
        },
      ],
    },
    rateLimit: { cost: 1, remaining: 4900, resetAt: "2026-09-02T01:00:00Z" },
  },
});

void test("opening the finder costs one repo view, one pr list, and one graphql search", async (t) => {
  const gh = fakeGitHub(t);
  gh.github.budget.record("graphql", { remaining: 4998, resetAt: "2026-09-02T01:00:00Z" });
  t.after(() => {
    gh.github.budget.record("graphql", { remaining: 4998, resetAt: "2026-09-02T01:00:00Z" });
  });

  withEmptyStateDir(t);
  gh.respondWhen("search(query:$q", SEARCH_RESPONSE);
  gh.respondWhen("PurrCanonicalRepository", REPO_VIEW);
  gh.respondWhen("PurrPullRequestList", PR_LIST);

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  // The client fires both endpoints together, but they are awaited in sequence
  // here on purpose: without a shared cache the search route re-runs `recentPrs`
  // and dispatches its own canonical repo + pr list queries either way.
  const recent = await fetch(`${base}/api/prs/recent`).then(json<RecentPrsPayload>);
  const search = await fetch(`${base}/api/prs/search?q=&scope=repo%3Afaux-org%2Fdemo`).then(
    json<SearchPrsPayload>,
  );

  assert.equal(recent.prs.length, 1, "the recents tier answered");
  assert.ok(search.prs.length >= 1, "the scoped tier answered");

  const graphql = gh.requests().filter((r) => r.endpoint === "graphql");
  const repoQueries = graphql.filter((r) => isGraphqlQueryMatching(r, "PurrCanonicalRepository"));
  const prListQueries = graphql.filter((r) => isGraphqlQueryMatching(r, "PurrPullRequestList"));
  const searchQueries = graphql.filter((r) => isGraphqlQueryMatching(r, "search(query:$q"));

  assert.equal(
    repoQueries.length,
    1,
    `canonical repo query dispatched ${repoQueries.length}x, want 1`,
  );
  assert.equal(
    prListQueries.length,
    1,
    `pr list query dispatched ${prListQueries.length}x, want 1`,
  );
  assert.equal(searchQueries.length, 1, "one GraphQL call: the scope prefetch");
  assert.equal(gh.requests().length, 3, "finder open cost 3 requests");
});

void test("a second open inside the cache window costs only the scoped search", async (t) => {
  const gh = fakeGitHub(t);
  gh.github.budget.record("graphql", { remaining: 4998, resetAt: "2026-09-02T01:00:00Z" });
  t.after(() => {
    gh.github.budget.record("graphql", { remaining: 4998, resetAt: "2026-09-02T01:00:00Z" });
  });

  withEmptyStateDir(t);
  gh.respondWhen("search(query:$q", SEARCH_RESPONSE);
  gh.respondWhen("PurrCanonicalRepository", REPO_VIEW);
  gh.respondWhen("PurrPullRequestList", PR_LIST);

  const { server, base } = await startTestServer(gh);
  t.after(() => server.close());

  const totalCalls = () => gh.requests().length;
  await fetch(`${base}/api/prs/recent`).then(json<RecentPrsPayload>);
  const before = totalCalls();
  // Reopening within the 30s window: the recents half is free, and the scope
  // prefetch is already cached too, so this is zero further spawns.
  await fetch(`${base}/api/prs/recent`).then(json<RecentPrsPayload>);
  await fetch(`${base}/api/prs/search?q=&scope=repo%3Afaux-org%2Fdemo`).then(
    json<SearchPrsPayload>,
  );
  assert.equal(
    gh
      .requests()
      .filter(
        (r) =>
          r.endpoint === "graphql" &&
          (isGraphqlQueryMatching(r, "PurrCanonicalRepository") ||
            isGraphqlQueryMatching(r, "PurrPullRequestList")),
      ).length,
    2,
    "still just the one repo view + pr list from the first open",
  );
  assert.ok(totalCalls() - before <= 1, "at most the one new GraphQL search");
});
