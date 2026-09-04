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
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RecentPrsPayload, SearchPrsPayload } from "@purr/api-types";

import { ghBudget } from "../src/ghBudget.ts";
import { startServer } from "../src/server.ts";
import { installFakeGh } from "./helpers/fakeGh.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

/**
 * An empty state dir, so `listSessions()` contributes nothing: recents are then
 * exactly the cwd repo's open PRs, which is what makes the count assertable.
 * Without this, whatever sessions the developer's real state dir holds show up.
 */
const withEmptyStateDir = (t: TestContext): void => {
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = mkdtempSync(join(tmpdir(), "purr-finder-open-"));
  t.after(() => {
    process.env.PURR_STATE_DIR = previous;
  });
};

const startTestServer = async () => {
  const server = await startServer({ initial: null, port: 0, open: false });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return { server, base: `http://127.0.0.1:${address.port}` };
};

const REPO_VIEW = JSON.stringify({ nameWithOwner: "faux-org/demo" });
const PR_LIST = JSON.stringify([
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
]);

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
  ghBudget.record("graphql", { remaining: 4998, resetAt: "2026-09-02T01:00:00Z" });
  t.after(() => ghBudget.record("graphql", { remaining: 4998, resetAt: "2026-09-02T01:00:00Z" }));

  withEmptyStateDir(t);
  const gh = installFakeGh(t);
  gh.respondWhen("search(query:$q", SEARCH_RESPONSE);
  // The two recents calls, answered by content-independent FIFO. Deliberately
  // MORE slots than the assertion allows, so an extra spawn would be answered
  // happily and caught by the count rather than by a mystery parse failure.
  gh.respond(REPO_VIEW, PR_LIST, REPO_VIEW, PR_LIST, REPO_VIEW, PR_LIST);

  const { server, base } = await startTestServer();
  t.after(() => server.close());

  // The client fires both endpoints together, but they are awaited in sequence
  // here on purpose: the fake answers non-GraphQL calls FIFO by spawn order, and
  // concurrent `repo view`/`pr list`/`graphql` spawns race for those slots (see
  // helpers/fakeGh.ts's header). Sequencing changes nothing about what is being
  // counted — without a shared cache the search route re-runs `recentPrs` and
  // spawns its own `repo view` + `pr list` either way.
  const recent = await fetch(`${base}/api/prs/recent`).then(json<RecentPrsPayload>);
  const search = await fetch(`${base}/api/prs/search?q=&scope=repo%3Afaux-org%2Fdemo`).then(
    json<SearchPrsPayload>,
  );

  assert.equal(recent.prs.length, 1, "the recents tier answered");
  assert.ok(search.prs.length >= 1, "the scoped tier answered");

  const args = gh.calls().map((call) => call.join(" "));
  const repoViews = args.filter((line) => line.startsWith("repo view"));
  const prLists = args.filter((line) => line.startsWith("pr list"));
  const graphql = args.filter((line) => line.startsWith("api graphql"));

  assert.equal(repoViews.length, 1, `repo view spawned ${repoViews.length}x, want 1`);
  assert.equal(prLists.length, 1, `pr list spawned ${prLists.length}x, want 1`);
  assert.equal(graphql.length, 1, "one GraphQL call: the scope prefetch");
  assert.equal(gh.calls().length, 3, `finder open cost ${gh.calls().length} spawns, want 3`);
});

void test("a second open inside the cache window costs only the scoped search", async (t) => {
  ghBudget.record("graphql", { remaining: 4998, resetAt: "2026-09-02T01:00:00Z" });
  t.after(() => ghBudget.record("graphql", { remaining: 4998, resetAt: "2026-09-02T01:00:00Z" }));

  withEmptyStateDir(t);
  const gh = installFakeGh(t);
  gh.respondWhen("search(query:$q", SEARCH_RESPONSE);
  gh.respond(REPO_VIEW, PR_LIST, REPO_VIEW, PR_LIST);

  const { server, base } = await startTestServer();
  t.after(() => server.close());

  await fetch(`${base}/api/prs/recent`).then(json<RecentPrsPayload>);
  const before = gh.calls().length;
  // Reopening within the 30s window: the recents half is free, and the scope
  // prefetch is already cached too, so this is zero further spawns.
  await fetch(`${base}/api/prs/recent`).then(json<RecentPrsPayload>);
  await fetch(`${base}/api/prs/search?q=&scope=repo%3Afaux-org%2Fdemo`).then(
    json<SearchPrsPayload>,
  );
  assert.equal(
    gh.calls().filter((call) => call[0] === "repo" || call[0] === "pr").length,
    2,
    "still just the one repo view + pr list from the first open",
  );
  assert.ok(gh.calls().length - before <= 1, "at most the one new GraphQL search");
});
