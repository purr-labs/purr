// End-to-end coverage for the checks-status layer's two new routes, run
// against the REAL server (startServer) with a recording fake `gh` — same
// shape as offlineRefresh.test.ts's scratch-repo smoke test: `GET .../session`
// carries the checks rollup and reviewer strip computed off the PR's own
// `gh pr view` fields, `GET .../checks` serves the poller's (here,
// just-seeded) view of the same data, and `POST .../review/reviewers/request`
// drives the real `requestReview` mutation shape and refreshes both. Also
// `GET .../status`'s first answer after an open, which waits on the poller's
// first-seen check rather than answering from the session's snapshot.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { startServer } from "../src/server.ts";
import { PR_STATUS_FIELDS } from "../src/github.ts";
import { resetForTests as resetConnectivity, defaultConnectivity } from "../src/connectivity.ts";
import { checkKeyOf } from "../src/checks.ts";
import type { PrChecksPayload, PrStatusPayload, SessionPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";

/** A PR's API path, named by its locator on the fake GitHub's host. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

/** Same scratch-origin shape as offlineRefresh.test.ts's `makeScratchRepos`. */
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

/** `gh pr view --json <PR_FIELDS>` for the scratch PR — one failing check, one
 * stale approval (submitted at a commit that is no longer head). */
const flatPrJson = (headOid: string): string =>
  JSON.stringify({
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
    reviewDecision: "CHANGES_REQUESTED",
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "lint",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: "https://github.com/octo/smoke/actions/runs/1",
        startedAt: "2026-09-01T00:00:00Z",
        completedAt: "2026-09-01T00:00:30Z",
      },
    ],
    reviewRequests: [],
    // gh's real shape: `latestReviews` never carries the commit (always
    // `{ oid: "" }`); the matching `reviews` entry does.
    latestReviews: [
      {
        id: "",
        author: { login: "reviewer1" },
        state: "CHANGES_REQUESTED",
        submittedAt: "2026-08-31T00:00:00Z",
        commit: { oid: "" },
      },
    ],
    reviews: [
      {
        id: "PRR_1",
        author: { login: "reviewer1" },
        state: "CHANGES_REQUESTED",
        submittedAt: "2026-08-31T00:00:00Z",
        commit: { oid: "not-the-head" },
      },
    ],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
  });

const prJson = (headOid: string): string => rawPrResponse(flatPrJson(headOid));

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses, mirroring the client's `api<T>`
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("GET session/checks carry the rollup and stale reviewer; re-requesting refreshes both", async (t) => {
  const root = tmpDir(t, "purr-checks-route-");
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
  writeStateFile(stateDir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  // The fake answers its FIFO queue by GLOBAL call index, and every session
  // build now also asks GraphQL for the viewer's last review (two calls: the
  // viewer's login, then the review itself) — best-effort, so answering
  // both with "{}" is fine. `queueNext` pads up to whatever's already been
  // claimed before appending the payload THIS step actually cares about
  // (same convention as offlineRefresh.test.ts).
  let queued = 0;
  const queueNext = (payload: string): void => {
    const padding = Array.from({ length: Math.max(0, gh.requests().length - queued) }, () => "{}");
    gh.respond(...padding, payload);
    queued += padding.length + 1;
  };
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
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prRoute("octo", "smoke", 1)}`;

  // 1. Open the session: one gh call (pr view) seeds checks/review/lifecycle,
  //    plus the best-effort last-review lookup's two calls. The poller's
  //    first-seen status check finds the PR unchanged.
  gh.respondWhen("PurrPullRequestStatus", prJson(headOid));
  gh.respondWhen(`--json ${PR_STATUS_FIELDS}`, prJson(headOid));
  queueNext(prJson(headOid));
  const session = await fetch(`${pr}/session`);
  assert.equal(session.status, 200);
  const sessionBody = await json<SessionPayload>(session);
  assert.deepEqual(sessionBody.pr.checks, {
    overall: "failure",
    checks: [
      {
        name: "lint",
        checkKey: checkKeyOf("", "lint"),
        workflowName: "",
        status: "COMPLETED",
        conclusion: "FAILURE",
        url: "https://github.com/octo/smoke/actions/runs/1",
        startedAt: "2026-09-01T00:00:00Z",
        completedAt: "2026-09-01T00:00:30Z",
      },
    ],
  });
  assert.equal(sessionBody.pr.review.decision, "changes_requested");
  assert.deepEqual(sessionBody.pr.review.changesRequestedBy, ["reviewer1"]);
  assert.deepEqual(sessionBody.pr.review.reviewers, [
    {
      login: "reviewer1",
      state: "CHANGES_REQUESTED",
      reviewedCommitOid: "not-the-head",
      stale: true,
      submittedAt: "2026-08-31T00:00:00Z",
    },
  ]);
  assert.deepEqual(sessionBody.pr.lifecycle, { merged: null, closedAt: null });

  // 2. GET checks (poller's own view) matches the session-seeded rollup,
  //    without any further gh call — opening the session already tracked it.
  const checks = await fetch(`${pr}/checks`);
  assert.equal(checks.status, 200);
  const checksBody = await json<PrChecksPayload>(checks);
  const { stamp: beforeStamp, ...checksData } = checksBody;
  assert.ok(beforeStamp);
  assert.deepEqual(checksData, {
    // Which head that rollup was observed on (the session's, before any push).
    headOid,
    checks: sessionBody.pr.checks,
    review: sessionBody.pr.review,
    lifecycle: sessionBody.pr.lifecycle,
    // The PR's own state rides the same poll — what the header's status
    // chip reads to notice a merge/close without a session refresh.
    prState: "OPEN",
    isDraft: false,
    assignees: sessionBody.pr.assignees,
    // What the state badge offers, decided from the state above.
    stateActions: ["convert-to-draft", "close"],
  });

  // 3. Re-requesting a review from the stale reviewer: user-id lookup, the
  //    requestReviews mutation, then acknowledgeOwnUpdate's refetch (now
  //    reporting the ask as pending again, no longer a stale approval).
  queueNext(JSON.stringify({ data: { user: { id: "U_reviewer1" } } }));
  queueNext(JSON.stringify({ data: { requestReviews: { pullRequest: { id: "PR_smoke1" } } } }));
  queueNext(
    rawPrResponse({
      headRefOid: headOid,
      updatedAt: "2026-09-01T00:05:00Z",
      statusCheckRollup: [],
      reviewRequests: [{ __typename: "User", login: "reviewer1" }],
      latestReviews: [],
      state: "OPEN",
      isDraft: false,
      assignees: [],
      reviewDecision: null,
      baseRefName: "main",
      mergedAt: null,
      mergedBy: null,
      mergeCommit: null,
      closedAt: null,
    }),
  );
  const requested = await fetch(`${pr}/review/reviewers/request`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ login: "reviewer1" }),
  });
  assert.equal(requested.status, 200);
  const requestedBody = await json<PrChecksPayload>(requested);
  const { stamp: observedStamp, ackStamp, ...requestedData } = requestedBody;
  assert.ok(ackStamp);
  assert.ok(observedStamp);
  assert.equal(observedStamp.epoch, ackStamp.epoch);
  assert.ok(observedStamp.revision >= ackStamp.revision);
  assert.deepEqual(requestedData, {
    headOid,
    checks: { overall: "none", checks: [] },
    review: {
      decision: "requested",
      githubDecision: null,
      reviewRequired: false,
      approvedBy: [],
      changesRequestedBy: [],
      commentedBy: [],
      dismissed: [],
      awaiting: ["reviewer1"],
      latest: null,
      reviewers: [
        {
          login: "reviewer1",
          state: "REQUESTED",
          reviewedCommitOid: null,
          stale: false,
          submittedAt: null,
        },
      ],
    },
    lifecycle: { merged: null, closedAt: null },
    prState: "OPEN",
    isDraft: false,
    assignees: [],
    stateActions: ["convert-to-draft", "close"],
  });

  // 4. GET checks now reflects the same fresh view without another gh call.
  const checksAfter = await fetch(`${pr}/checks`);
  assert.deepEqual(await json<PrChecksPayload>(checksAfter), {
    ...requestedData,
    stamp: observedStamp,
  });
});

void test("POST review/reviewers/request 503s offline, without calling requestReview", async (t) => {
  const root = tmpDir(t, "purr-checks-route-offline-");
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
  writeStateFile(stateDir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: defaultConnectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prRoute("octo", "smoke", 1)}`;

  // Session build's own calls (pr view + the best-effort last-review lookup's
  // two calls) all answer generically — none of them matter to this test.
  gh.respond(prJson(headOid), "{}", "{}");
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const callsAfterOpen = gh.requests().length;

  // A prior, unrelated failure has already flipped connectivity offline
  // (mirrors offlineRefresh.test.ts's mechanism, minus the refresh step).
  const { reportGitHubFailure } = await import("../src/connectivity.ts");
  const { GitHubNetworkError } = await import("../src/githubErrors.ts");
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));

  const requested = await fetch(`${pr}/review/reviewers/request`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ login: "reviewer1" }),
  });
  assert.equal(requested.status, 503);
  // No NEW gh call happened — requestReview never ran.
  assert.equal(gh.requests().length, callsAfterOpen);
});

/**
 * The session an open builds can be a snapshot (the session cache restores
 * it from disk), so the poller checks GitHub at once, and the first
 * `GET status` waits for that check: a PR that moved since the snapshot shows
 * its refresh dot on open, not one poll interval later.
 */
void test("GET status after an open answers from the poller's first check, not the snapshot", async (t) => {
  const root = tmpDir(t, "purr-status-first-check-");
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
  writeStateFile(stateDir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });
  const gh = fakeGitHub(t);
  // GitHub has moved on since the session's view of the PR.
  const moved = rawPrResponse({
    ...JSON.parse(flatPrJson(headOid)),
    headRefOid: "f".repeat(40),
    updatedAt: "2026-09-02T00:00:00Z",
  });
  const firstCheck = gh.respondWhenGated("PurrPullRequestStatus", moved);
  gh.respondWhenGated(`--json ${PR_STATUS_FIELDS}`, moved);
  gh.respond(prJson(headOid), "{}", "{}");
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
  const pr = `http://127.0.0.1:${address.port}${prRoute("octo", "smoke", 1)}`;

  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await firstCheck.reached();
  const status = fetch(`${pr}/status`);
  firstCheck.release();
  const response = await status;
  assert.equal(response.status, 200);
  assert.deepEqual(await json<PrStatusPayload>(response), {
    changed: true,
    headMoved: true,
    baseMoved: false,
    updatedAt: "2026-09-02T00:00:00Z",
  });
});
