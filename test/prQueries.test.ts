import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  mapGhPullRequest,
  mapGhPullRequestStatus,
  PR_QUERY,
  PR_STATUS_QUERY,
  reviewsFollowUpQuery,
  statusCheckRollupFollowUpQuery,
  type RawPullRequest,
} from "../src/prQueries.ts";
import { normalizePullRequest, normalizePullRequestStatus } from "../src/github.ts";

/**
 * Handcrafted minimal raw GraphQL pullRequest node.
 */
const minimalRawPr = (): RawPullRequest => ({
  id: "PR_kwDOABC123",
  number: 42,
  title: "Add feature X",
  body: "This adds feature X for users.",
  url: "https://github.com/octocat/hello-world/pull/42",
  author: {
    id: "MDQ6VXNlcjE=",
    login: "octocat",
    name: "The Octocat",
  },
  baseRefName: "main",
  headRefName: "feature-x",
  headRefOid: "1234567890abcdef1234567890abcdef12345678",
  isDraft: false,
  state: "OPEN",
  additions: 10,
  deletions: 2,
  changedFiles: 1,
  commits: {
    totalCount: 1,
    nodes: [
      {
        commit: {
          oid: "1234567890abcdef1234567890abcdef12345678",
        },
      },
    ],
  },
  reviewDecision: "APPROVED",
  statusCheckRollup: {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            contexts: {
              nodes: [
                {
                  __typename: "CheckRun",
                  name: "ci/test",
                  checkSuite: {
                    workflowRun: {
                      workflow: {
                        name: "CI Workflow",
                      },
                    },
                  },
                  status: "COMPLETED",
                  conclusion: "SUCCESS",
                  startedAt: "2026-10-01T12:05:00Z",
                  completedAt: "2026-10-01T12:10:00Z",
                  detailsUrl: "https://github.com/octocat/hello-world/actions/runs/1",
                },
                {
                  __typename: "StatusContext",
                  context: "security/trivy",
                  state: "SUCCESS",
                  targetUrl: "https://example.com/security",
                  createdAt: "2026-10-01T12:06:00Z",
                  description: "No vulnerabilities found",
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    ],
  },
  reviewRequests: {
    nodes: [
      {
        requestedReviewer: {
          __typename: "User",
          login: "reviewer1",
          name: "Reviewer One",
        },
      },
      {
        requestedReviewer: {
          __typename: "Team",
          name: "Core Team",
          slug: "core-team",
          organization: { login: "octocat" },
        },
      },
    ],
  },
  latestReviews: {
    nodes: [
      {
        author: { login: "reviewer1" },
        authorAssociation: "COLLABORATOR",
        submittedAt: "2026-10-01T13:00:00Z",
        body: "LGTM!",
        state: "APPROVED",
      },
    ],
  },
  reviews: {
    nodes: [
      {
        id: "PRR_kwDOABC1",
        author: { login: "reviewer1" },
        authorAssociation: "COLLABORATOR",
        submittedAt: "2026-10-01T13:00:00Z",
        body: "LGTM!",
        state: "APPROVED",
        commit: { oid: "1234567890abcdef1234567890abcdef12345678" },
        reactionGroups: [],
      },
    ],
    pageInfo: { hasNextPage: false, endCursor: null },
    totalCount: 1,
  },
  assignees: {
    nodes: [
      {
        id: "MDQ6VXNlcjE=",
        login: "octocat",
        name: "The Octocat",
        databaseId: 1,
      },
    ],
    totalCount: 1,
  },
  updatedAt: "2026-10-01T14:00:00Z",
  mergedAt: null,
  mergedBy: null,
  mergeCommit: null,
  closedAt: null,
  mergeStateStatus: "CLEAN",
  mergeable: "MERGEABLE",
});

const asEnvelope = (pr: RawPullRequest) => ({
  data: {
    repository: {
      pullRequest: pr,
    },
  },
});

void test("mapGhPullRequest: maps full PR shape reproducing gh pr view --json", () => {
  const raw = minimalRawPr();
  const exported = mapGhPullRequest(asEnvelope(raw));

  assert.equal(exported.id, "PR_kwDOABC123");
  assert.equal(exported.number, 42);
  assert.equal(exported.title, "Add feature X");
  assert.equal(exported.body, "This adds feature X for users.");
  assert.equal(exported.url, "https://github.com/octocat/hello-world/pull/42");
  assert.equal(exported.baseRefName, "main");
  assert.equal(exported.headRefName, "feature-x");
  assert.equal(exported.headRefOid, "1234567890abcdef1234567890abcdef12345678");
  assert.equal(exported.isDraft, false);
  assert.equal(exported.state, "OPEN");
  assert.equal(exported.additions, 10);
  assert.equal(exported.deletions, 2);
  assert.equal(exported.changedFiles, 1);
  assert.equal(exported.reviewDecision, "APPROVED");
  assert.equal(exported.updatedAt, "2026-10-01T14:00:00Z");
  assert.equal(exported.mergedAt, null);
  assert.equal(exported.mergedBy, null);
  assert.equal(exported.mergeCommit, null);
  assert.equal(exported.closedAt, null);

  // Author mapping: user with id (api/queries_issue.go:285-290)
  assert.deepEqual(exported.author, {
    id: "MDQ6VXNlcjE=",
    is_bot: false,
    login: "octocat",
    name: "The Octocat",
  });

  // Commits mapping
  assert.deepEqual(exported.commits, [
    {
      oid: "1234567890abcdef1234567890abcdef12345678",
    },
  ]);
  assert.equal(exported.totalCommits, 1);

  // statusCheckRollup flattening (api/export_pr.go:76-107)
  assert.deepEqual(exported.statusCheckRollup, [
    {
      __typename: "CheckRun",
      name: "ci/test",
      workflowName: "CI Workflow",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: "2026-10-01T12:05:00Z",
      completedAt: "2026-10-01T12:10:00Z",
      detailsUrl: "https://github.com/octocat/hello-world/actions/runs/1",
    },
    {
      __typename: "StatusContext",
      context: "security/trivy",
      state: "SUCCESS",
      targetUrl: "https://example.com/security",
      startedAt: "2026-10-01T12:06:00Z", // takes createdAt from GraphQL
    },
  ]);

  // reviewRequests union mapping (api/export_pr.go:200-218, api/queries_pr_review.go:142-147)
  assert.deepEqual(exported.reviewRequests, [
    {
      __typename: "User",
      login: "reviewer1",
    },
    {
      __typename: "Team",
      name: "Core Team",
      slug: "octocat/core-team",
    },
  ]);

  // latestReviews mapping: always empty id and commit: { oid: "" } (api/export_pr.go:195, api/queries_pr_review.go:37-48)
  assert.deepEqual(exported.latestReviews, [
    {
      id: "",
      author: { login: "reviewer1" },
      authorAssociation: "COLLABORATOR",
      submittedAt: "2026-10-01T13:00:00Z",
      body: "LGTM!",
      state: "APPROVED",
      commit: { oid: "" },
      reactionGroups: [],
      includesCreatedEdit: false,
    },
  ]);

  // reviews mapping (api/export_pr.go:193)
  assert.deepEqual(exported.reviews, [
    {
      id: "PRR_kwDOABC1",
      author: { login: "reviewer1" },
      authorAssociation: "COLLABORATOR",
      submittedAt: "2026-10-01T13:00:00Z",
      body: "LGTM!",
      state: "APPROVED",
      commit: { oid: "1234567890abcdef1234567890abcdef12345678" },
      reactionGroups: [],
      includesCreatedEdit: false,
    },
  ]);

  // assignees mapping (api/export_pr.go:182, api/queries_repo.go:129)
  assert.deepEqual(exported.assignees, [
    {
      id: "MDQ6VXNlcjE=",
      login: "octocat",
      name: "The Octocat",
      databaseId: 1,
    },
  ]);
});

void test("mapGhPullRequest: bot author without id gets is_bot: true and app/ prefix", () => {
  const raw = minimalRawPr();
  // Bot author in real GraphQL has no id because ... on User does not match (api/queries_issue.go:278-283)
  raw.author = { login: "dependabot" };
  const exported = mapGhPullRequest(asEnvelope(raw));
  assert.deepEqual(exported.author, {
    is_bot: true,
    login: "app/dependabot",
  });

  // Bot author that already had app/ prefix
  raw.author = { login: "app/copilot" };
  const exportedApp = mapGhPullRequest(asEnvelope(raw));
  assert.deepEqual(exportedApp.author, {
    is_bot: true,
    login: "app/copilot",
  });

  // Deleted / ghost author
  raw.author = null;
  const exportedNull = mapGhPullRequest(asEnvelope(raw));
  assert.equal(exportedNull.author, null);
});

void test("mapGhPullRequest: bot mergedBy without id gets is_bot: true and app/ prefix", () => {
  const raw = minimalRawPr();
  raw.state = "MERGED";
  raw.mergedAt = "2026-10-01T15:00:00Z";
  raw.closedAt = "2026-10-01T15:00:00Z";
  raw.mergedBy = { login: "bors" }; // Bot actor in GraphQL has no id
  raw.mergeCommit = { oid: "deadbeefcafebabe1234567890abcdef12345678" };

  const exported = mapGhPullRequest(asEnvelope(raw));
  assert.deepEqual(exported.mergedBy, {
    is_bot: true,
    login: "app/bors",
  });
});

void test("mapGhPullRequest: merged PR maps mergedAt, mergedBy, mergeCommit", () => {
  const raw = minimalRawPr();
  raw.state = "MERGED";
  raw.mergedAt = "2026-10-01T15:00:00Z";
  raw.closedAt = "2026-10-01T15:00:00Z";
  raw.mergedBy = { id: "U_MERGER", login: "merger", name: "Merger User" };
  raw.mergeCommit = { oid: "deadbeefcafebabe1234567890abcdef12345678" };

  const exported = mapGhPullRequest(asEnvelope(raw));
  assert.equal(exported.state, "MERGED");
  assert.equal(exported.mergedAt, "2026-10-01T15:00:00Z");
  assert.equal(exported.closedAt, "2026-10-01T15:00:00Z");
  assert.deepEqual(exported.mergedBy, {
    id: "U_MERGER",
    is_bot: false,
    login: "merger",
    name: "Merger User",
  });
  assert.deepEqual(exported.mergeCommit, {
    oid: "deadbeefcafebabe1234567890abcdef12345678",
  });
});

void test("mapGhPullRequest: in-progress check run with null completedAt maps to Go zero time 0001-01-01T00:00:00Z", () => {
  const raw = minimalRawPr();
  raw.statusCheckRollup = {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            contexts: {
              nodes: [
                {
                  __typename: "CheckRun",
                  name: "ci/build",
                  checkSuite: { workflowRun: { workflow: { name: "CI" } } },
                  status: "IN_PROGRESS",
                  conclusion: null,
                  startedAt: "2026-10-01T12:00:00Z",
                  completedAt: null, // in-progress: null
                  detailsUrl: "https://example.com/details",
                },
                {
                  __typename: "StatusContext",
                  context: "security/scan",
                  state: "PENDING",
                  targetUrl: null,
                  createdAt: null, // null createdAt
                  description: "Scanning",
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    ],
  };

  const exported = mapGhPullRequest(asEnvelope(raw));
  assert.deepEqual(exported.statusCheckRollup, [
    {
      __typename: "CheckRun",
      name: "ci/build",
      workflowName: "CI",
      status: "IN_PROGRESS",
      conclusion: "",
      startedAt: "2026-10-01T12:00:00Z",
      completedAt: "0001-01-01T00:00:00Z",
      detailsUrl: "https://example.com/details",
    },
    {
      __typename: "StatusContext",
      context: "security/scan",
      state: "PENDING",
      targetUrl: "",
      startedAt: "0001-01-01T00:00:00Z",
    },
  ]);
});

void test("mapGhPullRequest: review with null author and null commit maps to value zero-structs", () => {
  const raw = minimalRawPr();
  raw.reviews = {
    nodes: [
      {
        id: "PRR_nulls",
        author: null,
        authorAssociation: "NONE",
        submittedAt: "2026-10-01T13:00:00Z",
        body: "Review body",
        state: "COMMENTED",
        commit: null,
        reactionGroups: [],
      },
    ],
    pageInfo: { hasNextPage: false, endCursor: null },
    totalCount: 1,
  };
  raw.latestReviews = {
    nodes: [
      {
        author: null,
        authorAssociation: "NONE",
        submittedAt: "2026-10-01T13:00:00Z",
        body: "Review body",
        state: "COMMENTED",
        commit: null,
      },
    ],
  };

  const exported = mapGhPullRequest(asEnvelope(raw));
  assert.deepEqual(exported.reviews?.[0]?.author, { login: "" });
  assert.deepEqual(exported.reviews?.[0]?.commit, { oid: "" });
  assert.deepEqual(exported.latestReviews?.[0]?.author, { login: "" });
  assert.deepEqual(exported.latestReviews?.[0]?.commit, { oid: "" });
});

void test("PR queries ask for a latest review author's __typename", () => {
  for (const query of [PR_QUERY, PR_STATUS_QUERY]) {
    assert.match(
      query,
      /latestReviews\(first: 100\) \{\s*nodes \{\s*id\s*author \{\s*__typename\s*login/,
    );
  }
});

void test("mapGhPullRequest: a latest review by a Bot carries is_bot from its real __typename", () => {
  const raw = minimalRawPr();
  raw.latestReviews = {
    nodes: [
      {
        author: { __typename: "Bot", login: "copilot-pull-request-reviewer" },
        authorAssociation: "NONE",
        submittedAt: "2026-10-01T13:00:00Z",
        body: "",
        state: "COMMENTED",
        commit: null,
      },
      {
        author: { __typename: "User", login: "alice" },
        authorAssociation: "MEMBER",
        submittedAt: "2026-10-01T13:00:00Z",
        body: "",
        state: "APPROVED",
        commit: null,
      },
    ],
  };
  const exported = mapGhPullRequest(asEnvelope(raw));
  assert.deepEqual(exported.latestReviews?.[0]?.author, {
    login: "copilot-pull-request-reviewer",
    is_bot: true,
  });
  assert.deepEqual(exported.latestReviews?.[1]?.author, { login: "alice" });
});

void test("mapGhPullRequest: reviewDecision defaults to empty string when null", () => {
  const raw = minimalRawPr();
  raw.reviewDecision = null;
  const exported = mapGhPullRequest(asEnvelope(raw));
  assert.equal(exported.reviewDecision, "");
});

void test("mapGhPullRequest: omits totalCommits when commits.totalCount is absent", () => {
  const raw = minimalRawPr();
  raw.commits = {
    nodes: [{ commit: { oid: "1234567890abcdef1234567890abcdef12345678" } }],
  };
  const exported = mapGhPullRequest(asEnvelope(raw));
  assert.equal(exported.totalCommits, undefined);
  assert.equal("totalCommits" in exported, false);
});

void test("mapGhPullRequest: empty statusCheckRollup nodes maps to null", () => {
  const raw = minimalRawPr();
  raw.statusCheckRollup = { nodes: [] };
  const exported = mapGhPullRequest(asEnvelope(raw));
  assert.equal(exported.statusCheckRollup, null);
});

void test("mapGhPullRequestStatus: maps exact PR_STATUS_FIELDS shape", () => {
  const raw = minimalRawPr();
  const exported = mapGhPullRequestStatus(asEnvelope(raw));

  // Must have status fields
  assert.equal(exported.headRefOid, "1234567890abcdef1234567890abcdef12345678");
  assert.equal(exported.updatedAt, "2026-10-01T14:00:00Z");
  assert.equal(exported.state, "OPEN");
  assert.equal(exported.isDraft, false);
  assert.equal(exported.title, "Add feature X");
  assert.equal(exported.reviewDecision, "APPROVED");
  assert.equal(exported.baseRefName, "main");
  assert.equal(exported.mergeStateStatus, "CLEAN");
  assert.equal(exported.mergeable, "MERGEABLE");
  assert.equal(exported.mergedAt, null);
  assert.equal(exported.mergedBy, null);
  assert.equal(exported.mergeCommit, null);
  assert.equal(exported.closedAt, null);
  assert.ok(Array.isArray(exported.statusCheckRollup));
  assert.ok(Array.isArray(exported.reviewRequests));
  assert.ok(Array.isArray(exported.latestReviews));
  assert.ok(Array.isArray(exported.reviews));
  assert.ok(Array.isArray(exported.assignees));

  // Must NOT have full-PR only fields
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const anyExported = exported as unknown as Record<string, unknown>;
  assert.equal(anyExported["body"], undefined);
  assert.equal(anyExported["commits"], undefined);
  assert.equal(anyExported["files"], undefined);
  assert.equal(anyExported["additions"], undefined);
  assert.equal(anyExported["deletions"], undefined);
  assert.equal(anyExported["changedFiles"], undefined);
});

void test("PR_QUERY selects the PR author's url; PR_STATUS_QUERY has no author to select", () => {
  assert.match(PR_QUERY, /\n {6}author \{\s*login\s*url\s*\.\.\. on User/);
  assert.doesNotMatch(PR_STATUS_QUERY, /\n {6}author \{/);
});

void test("mapGhPullRequest keeps a bot author's url exactly as GitHub supplied it", () => {
  const raw = minimalRawPr();
  // On Enterprise an app's slug can differ from its display login.
  raw.author = { login: "ci", url: "https://ghe.example:8443/apps/acme-ci" };
  assert.deepEqual(mapGhPullRequest(asEnvelope(raw)).author, {
    is_bot: true,
    login: "app/ci",
    url: "https://ghe.example:8443/apps/acme-ci",
  });
  raw.author = { login: "ci" };
  assert.deepEqual(mapGhPullRequest(asEnvelope(raw)).author, { is_bot: true, login: "app/ci" });
});

void test("query strings and follow-up query helpers generate expected structures", () => {
  assert.ok(PR_QUERY.includes("commits(first: 100)"));
  assert.ok(PR_QUERY.includes("totalCount"));
  assert.ok(!PR_QUERY.includes("files(first: 100)"));
  assert.ok(PR_STATUS_QUERY.includes("mergeStateStatus"));
  assert.ok(PR_STATUS_QUERY.includes("mergeable"));

  const reviewsFollowUp = reviewsFollowUpQuery("PR_NODE", "CUR1");
  assert.equal(reviewsFollowUp.variables.id, "PR_NODE");
  assert.equal(reviewsFollowUp.variables.endCursor, "CUR1");
  assert.ok(reviewsFollowUp.query.includes("reviews(first: 100, after: $endCursor)"));

  const checksFollowUp = statusCheckRollupFollowUpQuery("PR_NODE", "CUR2");
  assert.equal(checksFollowUp.variables.id, "PR_NODE");
  assert.equal(checksFollowUp.variables.endCursor, "CUR2");
  assert.ok(checksFollowUp.query.includes("contexts(first: 100, after: $endCursor)"));
});

void test("normalizePullRequest and normalizePullRequestStatus operate cleanly on mapped output", () => {
  const raw = minimalRawPr();
  const mappedFull = mapGhPullRequest(asEnvelope(raw));
  const normalizedFull = normalizePullRequest(mappedFull);

  assert.equal(normalizedFull.id, "PR_kwDOABC123");
  assert.equal(normalizedFull.author?.login, "octocat");
  // Commits twin joined into latestReviews
  assert.deepEqual(normalizedFull.latestReviews[0]?.commit, {
    oid: "1234567890abcdef1234567890abcdef12345678",
  });
  // Raw reviews table stripped
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  assert.equal((normalizedFull as unknown as Record<string, unknown>)["reviews"], undefined);

  const mappedStatus = mapGhPullRequestStatus(asEnvelope(raw));
  const normalizedStatus = normalizePullRequestStatus(mappedStatus);
  assert.equal(normalizedStatus.headRefOid, "1234567890abcdef1234567890abcdef12345678");
  assert.deepEqual(normalizedStatus.latestReviews[0]?.commit, {
    oid: "1234567890abcdef1234567890abcdef12345678",
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  assert.equal((normalizedStatus as unknown as Record<string, unknown>)["reviews"], undefined);
});

// Step 3: Golden tests framework - one test per fixture (Item 7)
const FIXTURES = [
  "cli_cli_14679",
  "cli_cli_14722",
  "nodejs_node_64533",
  "pytorch_pytorch_200000",
] as const;

for (const name of FIXTURES) {
  void test(`golden parity fixture: ${name}`, () => {
    const fixtureDir = join(process.cwd(), "test/fixtures/prParity");
    const ghFullPath = join(fixtureDir, `${name}.gh.full.json`);
    const ghStatusPath = join(fixtureDir, `${name}.gh.status.json`);
    const rawFullPath = join(fixtureDir, `${name}.raw.full.json`);
    const rawStatusPath = join(fixtureDir, `${name}.raw.status.json`);

    assert.ok(existsSync(ghFullPath), `missing fixture ${ghFullPath}`);
    assert.ok(existsSync(ghStatusPath), `missing fixture ${ghStatusPath}`);
    assert.ok(existsSync(rawFullPath), `missing fixture ${rawFullPath}`);
    assert.ok(existsSync(rawStatusPath), `missing fixture ${rawStatusPath}`);

    const ghFull = JSON.parse(readFileSync(ghFullPath, "utf8"));
    const ghStatus = JSON.parse(readFileSync(ghStatusPath, "utf8"));
    const rawFull = JSON.parse(readFileSync(rawFullPath, "utf8"));
    const rawStatus = JSON.parse(readFileSync(rawStatusPath, "utf8"));

    const mappedFull = mapGhPullRequest(rawFull);
    const mappedStatus = mapGhPullRequestStatus(rawStatus);

    // The live base tip and commit totalCount are GraphQL-only additions, absent from gh's JSON.
    // Compare gh parity over the fields it actually supplies.
    const { baseTip, totalCommits, ...ghParity } = mappedFull;
    assert.equal(baseTip, rawFull.data.repository.pullRequest.baseRef?.target?.oid ?? null);
    assert.equal(totalCommits, rawFull.data.repository.pullRequest.commits?.totalCount ?? 0);
    assert.deepEqual(ghParity, ghFull, `mapGhPullRequest failed golden match on ${name}`);
    assert.deepEqual(
      mappedStatus,
      ghStatus,
      `mapGhPullRequestStatus failed golden match on ${name}`,
    );

    // If large PR (nodejs_node_64533), assert unconditionally raw changedFiles > 100, mapped commits.length === 100
    if (name === "nodejs_node_64533") {
      const rawPr = rawFull.data.repository.pullRequest;
      assert.ok(
        rawPr.changedFiles > 100,
        `expected nodejs PR changedFiles > 100, got ${rawPr.changedFiles}`,
      );
      assert.equal(mappedFull.commits.length, 100, "expected mapped commits truncated to 100");
    }

    // Normalized deep equality
    assert.deepEqual(
      normalizePullRequest(ghParity),
      normalizePullRequest(ghFull),
      `normalizePullRequest failed golden match on ${name}`,
    );
    assert.deepEqual(
      normalizePullRequestStatus(mappedStatus),
      normalizePullRequestStatus(ghStatus),
      `normalizePullRequestStatus failed golden match on ${name}`,
    );
  });
}
