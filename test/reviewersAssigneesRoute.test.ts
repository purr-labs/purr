// The reviewer/assignee add-remove routes (POST/DELETE .../review/reviewers,
// POST/DELETE .../review/assignees) — the sanctioned mutations the design
// doc's v2.6 addendum was revised for (see its scope paragraph). Same
// scratch-origin end-to-end shape as checksRoute.test.ts: a real server
// (startServer) against a recording fake `gh`, asserting validation ordering
// (400 before 503), the exact mutation each route drives, and the poller
// refresh each leaves behind.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";
import { writeStateFile } from "./helpers/stateFile.ts";
import { pollerOf, startServer } from "../src/server.ts";
import {
  resetForTests as resetConnectivity,
  reportGitHubFailure,
  defaultConnectivity,
} from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import type { PrChecksPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const makeScratchRepos = (root: string): { cloneDir: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  writeFileSync(join(cloneDir, "file.txt"), "base\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");
  writeFileSync(join(cloneDir, "file.txt"), "changed\n");
  git(cloneDir, "commit", "-aqm", "pr change");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, headOid };
};

const prJson = (headOid: string): string =>
  rawPrResponse({
    id: "PR_smoke1",
    number: 1,
    title: "Smoke PR",
    body: "",
    url: "https://github.com/octo/smoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    commits: [
      {
        oid: headOid,
        messageHeadline: "pr change",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [{ path: "file.txt", additions: 1, deletions: 1 }],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

interface Fixture {
  pr: string;
  server: Server;
  gh: FakeGitHub;
}

/** Opens the scratch PR's session against a fresh server, one gh call answered generically. */
const openFixture = async (t: import("node:test").TestContext): Promise<Fixture> => {
  const root = tmpDir(t, "purr-reviewers-assignees-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, { collapsed: [], notes: [], repoPath: cloneDir });

  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  lastGh = gh;
  t.after(() => {
    lastGh = null;
  });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "smoke", number: 1 }) })}`;

  gh.respondWhen("PurrPullRequest", prJson(headOid));
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  gh.reset();

  gh.respondAlways(
    "node(id:",
    JSON.stringify({ data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } } }),
  );
  return { pr, server, gh };
};

let lastGh: FakeGitHub | null = null;

const postJson = (
  url: string,
  body: unknown,
  method: "POST" | "DELETE" = "POST",
): Promise<Response> =>
  fetch(url, {
    method,
    headers: {
      "content-type": "application/json",
      ...(lastGh ? { "x-purr-account": lastGh.account.revision() } : {}),
    },
    body: JSON.stringify(body),
  });

for (const [method, path] of [
  ["POST", "review/reviewers"],
  ["DELETE", "review/reviewers"],
  ["POST", "review/assignees"],
  ["DELETE", "review/assignees"],
  // The older re-request route — `asReviewerRequestBody` skipped
  // `isValidLogin` (unlike `asLoginBody`, used by the four routes above),
  // so a malformed login reached `gh` instead of 400ing here. Same fixture,
  // same two assertions: validated before requireOnline, and no gh call at
  // all when offline.
  ["POST", "review/reviewers/request"],
] as const) {
  void test(`${method} .../${path} 400s a malformed login BEFORE checking connectivity`, async (t) => {
    const { pr } = await openFixture(t);
    // Connectivity is offline, so a 503 would ALSO be a valid-looking
    // response for this route — proving the 400 fires means validation ran
    // first, not that offline-guarding is broken.
    reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
    const res = await postJson(`${pr}/${path}`, { login: "not a login!" }, method);
    assert.equal(res.status, 400);
    const body = await json<{ error: string }>(res);
    assert.match(body.error, /valid GitHub username/);
  });

  void test(`${method} .../${path} 503s offline for a validly-formed login, without mutating`, async (t) => {
    const { pr, gh } = await openFixture(t);
    const callsBefore = gh.requests().length;
    reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
    const res = await postJson(`${pr}/${path}`, { login: "alice" }, method);
    assert.equal(res.status, 503);
    assert.equal(gh.requests().length, callsBefore, "no gh call happened — the mutation never ran");
  });
}

void test("POST .../review/reviewers adds via requestReviews(union:true) and refreshes checks/reviewers/assignees", async (t) => {
  const { pr, gh } = await openFixture(t);
  gh.respond(
    JSON.stringify({ data: { user: { id: "U_alice" } } }),
    JSON.stringify({ data: { requestReviews: { pullRequest: { id: "PR_smoke1" } } } }),
    rawPrResponse({
      headRefOid: "deadbeef",
      updatedAt: "2026-09-01T00:05:00Z",
      statusCheckRollup: [],
      reviewRequests: [{ __typename: "User", login: "alice" }],
      latestReviews: [],
      state: "OPEN",
      isDraft: false,
      assignees: [],
    }),
  );
  const res = await postJson(`${pr}/review/reviewers`, { login: "alice" });
  assert.equal(res.status, 200);
  const body = await json<PrChecksPayload>(res);
  assert.deepEqual(body.review.reviewers, [
    {
      login: "alice",
      state: "REQUESTED",
      reviewedCommitOid: null,
      stale: false,
      submittedAt: null,
    },
  ]);
  const mutate = gh
    .requests()
    .find(
      (r) =>
        r.endpoint === "graphql" &&
        isRecord(r.body) &&
        typeof r.body.query === "string" &&
        r.body.query.includes("requestReviews"),
    )!;
  assert.ok(mutate);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const mutateBody = mutate.body as {
    variables: { input: { pullRequestId: string; userIds: string[]; union: boolean } };
  };
  assert.deepEqual(mutateBody.variables.input, {
    pullRequestId: "PR_smoke1",
    userIds: ["U_alice"],
    union: true,
  });
});

void test("DELETE .../review/reviewers removes via REST, never requestReviews(union:false)", async (t) => {
  const { pr, gh } = await openFixture(t);
  gh.respond(
    "{}",
    JSON.stringify({
      headRefOid: "deadbeef",
      updatedAt: "2026-09-01T00:05:00Z",
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      state: "OPEN",
      isDraft: false,
      assignees: [],
    }),
  );
  const res = await postJson(`${pr}/review/reviewers`, { login: "alice" }, "DELETE");
  assert.equal(res.status, 200);
  const body = await json<PrChecksPayload>(res);
  assert.deepEqual(body.review.reviewers, []);
  assert.equal(gh.requests().length, 3);
  const remove = gh.requests().find((r) => r.endpoint === "rest")!;
  assert.ok(remove);
  assert.equal(remove.method, "DELETE");
  assert.equal(remove.path, "/repos/octo/smoke/pulls/1/requested_reviewers");
  assert.deepEqual(remove.body, { reviewers: ["alice"] });
});

void test("POST .../review/assignees assigns via GraphQL and refreshes the assignees pill", async (t) => {
  const { pr, gh } = await openFixture(t);
  gh.respond(
    JSON.stringify({ data: { user: { id: "U_bob" } } }),
    JSON.stringify({ data: { addAssigneesToAssignable: { clientMutationId: null } } }),
    rawPrResponse({
      headRefOid: "deadbeef",
      updatedAt: "2026-09-01T00:05:00Z",
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      state: "OPEN",
      isDraft: false,
      assignees: [{ login: "bob" }],
    }),
  );
  const res = await postJson(`${pr}/review/assignees`, { login: "bob" });
  assert.equal(res.status, 200);
  const body = await json<PrChecksPayload>(res);
  assert.deepEqual(body.assignees, [{ login: "bob" }]);
  const mutate = gh
    .requests()
    .find(
      (r) =>
        r.endpoint === "graphql" &&
        isRecord(r.body) &&
        typeof r.body.query === "string" &&
        r.body.query.includes("addAssigneesToAssignable"),
    )!;
  assert.ok(mutate);
});

void test("DELETE .../review/assignees unassigns via GraphQL and refreshes the assignees pill", async (t) => {
  const { pr, gh } = await openFixture(t);
  gh.respond(
    JSON.stringify({ data: { user: { id: "U_bob" } } }),
    JSON.stringify({ data: { removeAssigneesFromAssignable: { clientMutationId: null } } }),
    JSON.stringify({
      headRefOid: "deadbeef",
      updatedAt: "2026-09-01T00:05:00Z",
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      state: "OPEN",
      isDraft: false,
      assignees: [],
    }),
  );
  const res = await postJson(`${pr}/review/assignees`, { login: "bob" }, "DELETE");
  assert.equal(res.status, 200);
  const body = await json<PrChecksPayload>(res);
  assert.deepEqual(body.assignees, []);
  const mutate = gh
    .requests()
    .find(
      (r) =>
        r.endpoint === "graphql" &&
        isRecord(r.body) &&
        typeof r.body.query === "string" &&
        r.body.query.includes("removeAssigneesFromAssignable"),
    )!;
  assert.ok(mutate);
});

void test("reviewer write acknowledges its sequence when the follow-up observation fails", async (t) => {
  const { pr, server, gh } = await openFixture(t);
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const poller = pollerOf(server);
  assert.ok(poller);
  const before = await json<PrChecksPayload>(await fetch(`${pr}/checks`));
  assert.ok(before.stamp);
  gh.respond(
    JSON.stringify({ data: { user: { id: "U_alice" } } }),
    JSON.stringify({ data: { requestReviews: { pullRequest: { id: "PR_smoke1" } } } }),
    JSON.stringify({ errors: [{ message: "status unavailable" }] }),
  );
  const response = await postJson(`${pr}/review/reviewers`, { login: "alice" });
  assert.equal(response.status, 200);
  const answer = await json<PrChecksPayload & { ackStamp: { epoch: number; revision: number } }>(
    response,
  );
  assert.equal(answer.ackStamp.epoch, before.stamp.epoch);
  assert.ok(answer.ackStamp.revision > before.stamp.revision);
  assert.deepEqual(answer.stamp, before.stamp);
  const status = poller.statusRecord(ref)?.value;
  assert.ok(status);
  const read = poller.beginObservation(ref);
  poller.observe(read, "status", { kind: "ok", value: status });
  const later = await json<PrChecksPayload>(await fetch(`${pr}/checks`));
  assert.ok(later.stamp);
  assert.equal(later.stamp.epoch, answer.ackStamp.epoch);
  assert.ok(later.stamp.revision > answer.ackStamp.revision);
});
