// POST review/comments with `commit`: a comment on content that no longer
// exists at head, posted at the earlier PR commit that has it (see
// src/commitAnchor.ts). Runs the REAL server against a scratch origin/clone
// and the recording fake gh, like offlineRefresh.test.ts.
//
// History: base (f.txt = line 1..line 10) → c1 adds "added-in-c1" after
// line 5 → c2 deletes it again → c3 appends "line 11" (head). So the added
// line exists only at c1, as line 6 — base...c1's `+added-in-c1`, diff
// position 4 (verified live against GitHub with this exact history).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeGh } from "./helpers/fakeGitHubEngine.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import {
  MULTI_LINE_AT_COMMIT_REFUSAL,
  prApiPath,
  SINGLE_WHILE_PENDING_REFUSAL,
} from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";
import { startServer } from "../src/server.ts";
import * as connectivity from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import type { ReviewPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const lines = (...extra: string[]): string =>
  [...Array.from({ length: 10 }, (_, i) => `line ${i + 1}`), ...extra].join("\n") + "\n";

interface Repo {
  cloneDir: string;
  base: string;
  c1: string;
  c2: string;
  c3: string;
}

const makeRepos = (root: string): Repo => {
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  const file = join(cloneDir, "f.txt");
  writeFileSync(file, lines());
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const base = git(cloneDir, "rev-parse", "HEAD");
  const withAdded = lines().replace("line 5\n", "line 5\nadded-in-c1\n");
  writeFileSync(file, withAdded);
  git(cloneDir, "commit", "-aqm", "c1: add line");
  const c1 = git(cloneDir, "rev-parse", "HEAD");
  writeFileSync(file, lines());
  git(cloneDir, "commit", "-aqm", "c2: remove it");
  const c2 = git(cloneDir, "rev-parse", "HEAD");
  writeFileSync(file, lines("line 11"));
  git(cloneDir, "commit", "-aqm", "c3: append");
  const c3 = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${base}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${c3}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", base);
  return { cloneDir, base, c1, c2, c3 };
};

const prJson = (repo: Repo): string =>
  rawPrResponse({
    id: "PR_smoke1",
    number: 1,
    title: "Smoke PR",
    body: "",
    url: "https://github.com/octo/smoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: repo.c3,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    commits: [repo.c1, repo.c2, repo.c3].map((oid, i) => ({
      oid,
      messageHeadline: `c${i + 1}`,
      messageBody: "",
      authoredDate: "2026-09-01T00:00:00Z",
      committedDate: "2026-09-01T00:00:00Z",
      authors: [{ login: "smoke" }],
    })),
    files: [{ path: "f.txt", additions: 1, deletions: 0 }],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });

const pendingAnswer = (id: string | null): string =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: { id: "PR_smoke1", reviews: { nodes: id === null ? [] : [{ id, body: "" }] } },
      },
    },
  });

/** Answers the review-payload re-read every successful post ends with. */
const answerReviewRead = (gh: FakeGh, pendingId: string | null): void => {
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer(pendingId));
  gh.respondWhen(
    "reviewThreads(first:50",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );
  gh.respondWhen(
    "comments(first:100,after:$endCursor)",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    }),
  );
};

const setup = async (
  t: TestContext,
): Promise<{
  gh: FakeGitHub;
  repo: Repo;
  prUrl: string;
  post: (body: object, op?: string) => Promise<Response>;
  lookup: (op: string) => Promise<unknown>;
}> => {
  const root = tmpDir(t, "purr-commit-anchor-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  connectivity.resetForTests();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    connectivity.resetForTests();
  });
  const repo = makeRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    repoPath: repo.cloneDir,
  });
  const gh = fakeGitHub(t, { connectivity: connectivity.defaultConnectivity });
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const pr = `http://127.0.0.1:${address.port}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "smoke", number: 1 }) })}`;
  gh.respondWhen("PurrPullRequest", prJson(repo));
  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());
  const { stamp } = await json<{ stamp: { epoch: number } }>(opened.clone());
  gh.reset();
  gh.respondAlways(
    "node(id:",
    JSON.stringify({ data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } } }),
  );
  const post = (body: object, op?: string): Promise<Response> =>
    fetch(`${pr}/review/comments${op === undefined ? "" : `?op=${op}&epoch=${stamp.epoch}`}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify(body),
    });
  const lookup = async (op: string): Promise<unknown> =>
    (await json<{ status: string }>(await fetch(`${pr}/review/ops/${op}?epoch=${stamp.epoch}`)))
      .status;
  return { gh, repo, prUrl: pr, post, lookup };
};

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses, mirroring the client's `api<T>`
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const callMatching = (gh: FakeGh, needle: string) => {
  const req = gh.requests().find((r) => {
    if (r.endpoint === "graphql") {
      const q =
        typeof r.body === "object" &&
        r.body !== null &&
        "query" in r.body &&
        typeof (r.body as Record<string, unknown>).query === "string"
          ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            ((r.body as Record<string, unknown>).query as string)
          : "";
      return q.includes(needle);
    }
    return r.path.includes(needle);
  });
  if (!req) return undefined;
  if (req.endpoint === "rest") {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const bodyRecord = (req.body ?? {}) as Record<string, unknown>;
    const args = [
      "api",
      req.path,
      ...Object.entries(bodyRecord).map(([k, v]) => `${k}=${String(v)}`),
    ];
    return { args, stdin: JSON.stringify(req.body) };
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const gBody = (req.body ?? {}) as { query?: string; variables?: Record<string, unknown> };
  const vars = gBody.variables ?? {};
  const args = [
    "api",
    "graphql",
    gBody.query ?? "",
    ...Object.entries(vars).map(([k, v]) => {
      const s =
        typeof v === "object" ? JSON.stringify(v) : typeof v === "string" ? v : JSON.stringify(v);
      return `${k}=${s}`;
    }),
  ];
  return { args, stdin: JSON.stringify(req.body) };
};

void test("single comment at an earlier commit: REST create-comment with commit_id = that commit", async (t) => {
  const { gh, repo, post } = await setup(t);
  gh.respondWhen("pulls/1/comments", JSON.stringify({ node_id: "PRRC_1" }));
  answerReviewRead(gh, null);
  const response = await post({
    path: "f.txt",
    line: 6,
    side: "RIGHT",
    body: "on the c1-only line",
    mode: "single",
    commit: repo.c1,
  });
  assert.equal(response.status, 200, await response.clone().text());
  const call = callMatching(gh, "pulls/1/comments");
  assert.ok(call);
  assert.ok(call.args.includes(`commit_id=${repo.c1}`), call.args.join(" "));
  assert.ok(call.args.includes("line=6"));
});

void test("`<oid>^` resolves to the parent commit (a LEFT row of c2 is c1's line)", async (t) => {
  const { gh, repo, post } = await setup(t);
  gh.respondWhen("pulls/1/comments", JSON.stringify({ node_id: "PRRC_1" }));
  answerReviewRead(gh, null);
  const response = await post({
    path: "f.txt",
    line: 6,
    side: "RIGHT",
    body: "x",
    mode: "single",
    commit: `${repo.c2}^`,
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(callMatching(gh, "pulls/1/comments")?.args.includes(`commit_id=${repo.c1}`));
});

void test("review comment with no pending review: REST create-review AT the commit, ranges included", async (t) => {
  const { gh, repo, post } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer(null));
  gh.respondWhen("pulls/1/reviews", JSON.stringify({ node_id: "PRR_new", state: "PENDING" }));
  answerReviewRead(gh, "PRR_new");
  const response = await post({
    path: "f.txt",
    startLine: 5,
    line: 6,
    side: "RIGHT",
    body: "range at c1",
    commit: repo.c1,
  });
  assert.equal(response.status, 200, await response.clone().text());
  const call = callMatching(gh, "pulls/1/reviews");
  assert.ok(call?.stdin);
  assert.deepEqual(JSON.parse(call.stdin), {
    commit_id: repo.c1,
    comments: [
      {
        path: "f.txt",
        body: "range at c1",
        line: 6,
        side: "RIGHT",
        start_line: 5,
        start_side: "RIGHT",
      },
    ],
  });
});

void test("review comment joining a pending review: position in base...commit, checked against GitHub's hunk", async (t) => {
  const { gh, repo, post } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer("PRR_1"));
  gh.respondWhen(
    "addPullRequestReviewComment",
    JSON.stringify({
      data: {
        addPullRequestReviewComment: {
          comment: {
            id: "PRRC_9",
            diffHunk: "@@ -3,6 +3,7 @@ line 2\n line 3\n line 4\n line 5\n+added-in-c1",
          },
        },
      },
    }),
  );
  answerReviewRead(gh, "PRR_1");
  const response = await post({
    path: "f.txt",
    line: 6,
    side: "RIGHT",
    body: "joins the review",
    commit: repo.c1,
  });
  assert.equal(response.status, 200, await response.clone().text());
  const call = callMatching(gh, "addPullRequestReviewComment");
  assert.ok(call);
  assert.ok(call.args.includes("position=4"), call.args.join(" "));
  assert.ok(call.args.includes(`commitId=${repo.c1}`));
  assert.ok(call.args.includes("reviewId=PRR_1"));
  assert.equal(callMatching(gh, "deletePullRequestReviewComment"), undefined);
});

void test("a hunk that does not end on the intended line: the comment is withdrawn and the post fails", async (t) => {
  const { gh, repo, post } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer("PRR_1"));
  gh.respondWhen(
    "addPullRequestReviewComment",
    JSON.stringify({
      data: {
        addPullRequestReviewComment: {
          comment: { id: "PRRC_9", diffHunk: "@@ -3,6 +3,7 @@ line 2\n line 3\n line 4\n line 5" },
        },
      },
    }),
  );
  gh.respondWhen(
    "deletePullRequestReviewComment",
    JSON.stringify({ data: { deletePullRequestReviewComment: { clientMutationId: null } } }),
  );
  const response = await post({
    path: "f.txt",
    line: 6,
    side: "RIGHT",
    body: "x",
    commit: repo.c1,
  });
  assert.equal(response.status, 500);
  const text = await response.text();
  assert.match(text, /different line/);
  // Taken back, nothing of it stands: never answered as committed.
  const answered: unknown = JSON.parse(text);
  assert.ok(typeof answered === "object" && answered !== null);
  assert.equal("committed" in answered ? answered.committed : undefined, undefined);
  assert.ok(callMatching(gh, "deletePullRequestReviewComment")?.args.includes("commentId=PRRC_9"));
});

void test("a multi-line review comment joining a pending review at an earlier commit is refused", async (t) => {
  const { gh, repo, post } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer("PRR_1"));
  const response = await post({
    path: "f.txt",
    startLine: 5,
    line: 6,
    side: "RIGHT",
    body: "x",
    commit: repo.c1,
  });
  assert.equal(response.status, 400);
  assert.match(await response.text(), new RegExp(MULTI_LINE_AT_COMMIT_REFUSAL.slice(0, 40)));
  assert.equal(callMatching(gh, "addPullRequestReview"), undefined);
});

void test("the PR base, or a commit outside the PR, is not an anchor", async (t) => {
  const { repo, post } = await setup(t);
  for (const commit of [repo.base, "base", "0123456789012345678901234567890123456789"]) {
    const response = await post({ path: "f.txt", line: 6, side: "RIGHT", body: "x", commit });
    assert.equal(response.status, 400, commit);
  }
});

void test("offline: a single comment at an earlier commit queues with that commit; a review one is refused", async (t) => {
  const { repo, post } = await setup(t);
  connectivity.reportGitHubFailure(
    new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"),
  );
  assert.equal(connectivity.isOnline(), false);
  const queued = await post({
    path: "f.txt",
    line: 6,
    side: "RIGHT",
    body: "later",
    mode: "single",
    commit: repo.c1,
  });
  assert.equal(queued.status, 200, await queued.clone().text());
  const payload = await json<ReviewPayload>(queued);
  assert.equal(payload.offline, true);
  // The synthetic thread is numbered at c1, so the client places it there.
  assert.equal(payload.threads[0]?.commit, repo.c1);
  const refused = await post({ path: "f.txt", line: 6, side: "RIGHT", body: "x", commit: repo.c1 });
  assert.equal(refused.status, 503);
});

const commentAnswer = (diffHunk: string): string =>
  JSON.stringify({
    data: { addPullRequestReviewComment: { comment: { id: "PRRC_9", diffHunk } } },
  });

void test("the same text on a different line (per the hunk's own numbering) is withdrawn too", async (t) => {
  const { gh, repo, post } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer("PRR_1"));
  // Ends on "+added-in-c1" — but numbered as new line 5, not the intended 6.
  gh.respondWhen(
    "addPullRequestReviewComment",
    commentAnswer("@@ -3,6 +3,7 @@ line 2\n line 3\n line 4\n+added-in-c1"),
  );
  gh.respondWhen(
    "deletePullRequestReviewComment",
    JSON.stringify({ data: { deletePullRequestReviewComment: { clientMutationId: null } } }),
  );
  const response = await post({
    path: "f.txt",
    line: 6,
    side: "RIGHT",
    body: "x",
    commit: repo.c1,
  });
  assert.equal(response.status, 500);
  assert.ok(callMatching(gh, "deletePullRequestReviewComment"));
});

void test("a withdrawal GitHub refuses leaves the write unknown, never refused, and says the comment is still in the review", async (t) => {
  const { gh, repo, post, lookup } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer("PRR_1"));
  gh.respondWhen("addPullRequestReviewComment", commentAnswer("@@ -3,6 +3,7 @@ line 2\n line 3"));
  gh.respondWhen("deletePullRequestReviewComment", "!error:gh: something broke");
  const response = await post(
    { path: "f.txt", line: 6, side: "RIGHT", body: "x", commit: repo.c1 },
    "op-misplaced",
  );
  assert.equal(response.status, 502);
  const answer = await json<{ code?: string; error?: string }>(response);
  assert.equal(answer.code, "outcome-unknown");
  assert.match(answer.error ?? "", /couldn't take it back/);
  // The posted comment stands, so the write is not a refusal.
  assert.equal(await lookup("op-misplaced"), "unknown");
});

void test("a review started elsewhere in the meantime: the create's 422 falls back to joining it", async (t) => {
  const { gh, repo, post } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer(null));
  gh.respondWhen("pulls/1/reviews", {
    status: 422,
    body: {
      message: "Validation Failed",
      errors: [{ message: "user_id can only have one pending review per pull request" }],
    },
  });
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer("PRR_other"));
  gh.respondWhen(
    "addPullRequestReviewComment",
    commentAnswer("@@ -3,6 +3,7 @@ line 2\n line 3\n line 4\n line 5\n+added-in-c1"),
  );
  answerReviewRead(gh, "PRR_other");
  const response = await post({
    path: "f.txt",
    line: 6,
    side: "RIGHT",
    body: "x",
    commit: repo.c1,
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(callMatching(gh, "addPullRequestReviewComment")?.args.includes("reviewId=PRR_other"));
});

void test("a review create refused as already pending, with none to join: GitHub's 422 in its words", async (t) => {
  const { gh, repo, post } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer(null));
  gh.respondWhen("pulls/1/reviews", {
    status: 422,
    body: {
      message: "Validation Failed",
      errors: [{ message: "user_id can only have one pending review per pull request" }],
    },
  });
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer(null));
  const response = await post({
    path: "f.txt",
    line: 6,
    side: "RIGHT",
    body: "x",
    commit: repo.c1,
  });
  assert.equal(response.status, 422);
  assert.match(await response.text(), /one pending review per pull request/);
});

const ONE_PENDING = JSON.stringify({
  data: null,
  errors: [{ message: "user_id can only have one pending review per pull request" }],
});

void test("an ordinary head comment whose review create loses a race joins the review that won", async (t) => {
  const { gh, post } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer(null));
  gh.respondWhen("addPullRequestReview(input", ONE_PENDING);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer("PRR_won"));
  gh.respondWhen(
    "addPullRequestReviewThread",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_1" } } } }),
  );
  answerReviewRead(gh, "PRR_won");
  const response = await post({ path: "f.txt", line: 11, side: "RIGHT", body: "at head" });
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(callMatching(gh, "addPullRequestReviewThread")?.args.includes("reviewId=PRR_won"));
});

void test("a review body saved while another client starts the review sets the body on that review", async (t) => {
  const { gh, prUrl } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer(null));
  gh.respondWhen("addPullRequestReview(input", ONE_PENDING);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer("PRR_won"));
  gh.respondWhen(
    "updatePullRequestReview(input",
    JSON.stringify({ data: { updatePullRequestReview: { pullRequestReview: { id: "PRR_won" } } } }),
  );
  answerReviewRead(gh, "PRR_won");
  const response = await fetch(`${prUrl}/review/body`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ body: "overall" }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(callMatching(gh, "updatePullRequestReview(input")?.args.includes("reviewId=PRR_won"));
});

void test("a review body GitHub refuses on a review started without one is left to the submit", async (t) => {
  const { gh, prUrl } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer("PRR_bodyless"));
  gh.respondWhen(
    "updatePullRequestReview(input",
    JSON.stringify({
      data: null,
      errors: [{ message: "Could not edit a review with a missing body" }],
    }),
  );
  answerReviewRead(gh, "PRR_bodyless");
  const response = await fetch(`${prUrl}/review/body`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ body: "overall" }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(callMatching(gh, "updatePullRequestReview(input"));
});

void test("a submitted review's body GitHub refuses as missing answers GitHub's error as it stands", async (t) => {
  const { gh, prUrl } = await setup(t);
  gh.respondWhen(
    "updatePullRequestReview(input",
    JSON.stringify({
      data: null,
      errors: [{ message: "Could not edit a review with a missing body" }],
    }),
  );
  const response = await fetch(`${prUrl}/review/reviews`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ id: "PRR_sub", body: "edited" }),
  });
  assert.equal(response.status, 500);
  assert.match(await response.text(), /Could not edit a review with a missing body/);
});

void test("a single comment GitHub refuses because a review is pending says so in the shared words", async (t) => {
  const { gh, post } = await setup(t);
  gh.respondWhen("pulls/1/comments", {
    status: 422,
    body: {
      message: "user_id can only have one pending review per pull request",
    },
  });
  const response = await post({
    path: "f.txt",
    line: 11,
    side: "RIGHT",
    body: "x",
    mode: "single",
  });
  assert.equal(response.status, 400);
  assert.match(await response.text(), new RegExp(SINGLE_WHILE_PENDING_REFUSAL.slice(0, 30)));
});

/* ------------------------------------------- head lines GitHub won't take */
// GitHub's API only takes review comments inside its diff hunks (see
// `github.LineOutsideDiffError`). purr asks anyway and reports GitHub's answer.

void test("a head comment with no pending review creates the review AND its thread in one mutation", async (t) => {
  const { gh, post } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer(null));
  gh.respondWhen(
    "addPullRequestReview(input",
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_new", body: "" } } },
    }),
  );
  answerReviewRead(gh, "PRR_new");
  const response = await post({ path: "f.txt", line: 11, side: "RIGHT", body: "at head" });
  assert.equal(response.status, 200, await response.clone().text());
  const create = callMatching(gh, "addPullRequestReview(input");
  assert.ok(create?.stdin);
  assert.deepEqual(JSON.parse(create.stdin).variables.input.threads, [
    { path: "f.txt", line: 11, side: "RIGHT", body: "at head" },
  ]);
  assert.equal(callMatching(gh, "addPullRequestReviewThread"), undefined);
});

void test("the first comment of a review on a line outside GitHub's diff: 400 naming it, no review left behind", async (t) => {
  const { gh, post } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer(null));
  gh.respondWhen(
    "addPullRequestReview(input",
    JSON.stringify({ data: null, errors: [{ message: "Line could not be resolved" }] }),
  );
  const response = await post({ path: "f.txt", line: 2, side: "RIGHT", body: "unchanged line" });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /R2: it only/);
  // The failed atomic create is the only write: no bare review was opened.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const fake = gh as unknown as { requests: () => { endpoint: string; body?: unknown }[] };
  const writes = fake
    .requests()
    .filter((r) => r.endpoint === "graphql" && JSON.stringify(r.body).includes("mutation"));
  assert.equal(writes.length, 1);
});

void test("joining a pending review on a line outside GitHub's diff (null thread): 400 naming it", async (t) => {
  const { gh, post } = await setup(t);
  gh.respondWhen("reviews(states:[PENDING]", pendingAnswer("PRR_1"));
  gh.respondWhen(
    "addPullRequestReviewThread",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: null } } }),
  );
  const response = await post({ path: "f.txt", line: 2, side: "RIGHT", body: "unchanged line" });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /R2: it only/);
});

void test("a single comment on a line outside GitHub's diff: 400 naming it", async (t) => {
  const { gh, post } = await setup(t);
  gh.respondWhen("pulls/1/comments", {
    status: 422,
    body: {
      message: "Validation Failed",
      errors: [{ field: "pull_request_review_thread.line", message: "could not be resolved" }],
    },
  });
  const response = await post({
    path: "f.txt",
    line: 2,
    side: "RIGHT",
    body: "x",
    mode: "single",
  });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /R2: it only/);
});
