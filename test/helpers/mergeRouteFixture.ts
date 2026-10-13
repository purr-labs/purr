// Shared fixture for the merge route tests (test/mergeRoute.*.test.ts):
// the merge routes (GET/POST .../merge, POST .../merge/delete-branch) — a real
// server against a recording fake `gh`, same scratch-origin shape as
// reviewersAssigneesRoute.test.ts.
//
// THE RULE THIS FILE ENFORCES: no test in it may ever merge a real PR. Every
// fixture installs `installFakeGh(t, { defaultDeny: true })`, which exits 1 on
// ANY GraphQL body containing `mutation` unless a `respondWhen` rule was
// registered for it, and on any unanswered call at all. So a test that forgets a
// rule fails loudly rather than silently receiving `{}`, and a mutation can only
// ever reach the fake. Tests that must NOT merge assert the negative out loud
// (`noMergeMutation`) rather than inferring it from a 4xx.
//
// See §4.5 of `docs/superpowers/specs/2026-09-02-merge-design.md`.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub, type FakeGitHub } from "./fakeGitHub.ts";
import type { FakeGh } from "./fakeGhEngine.ts";
export type { FakeGh } from "./fakeGhEngine.ts";
import { tmpDir } from "./tmp.ts";
import { writeStateFile } from "./stateFile.ts";
import { startServer } from "../../src/server.ts";
import { resetForTests as resetConnectivity, defaultConnectivity } from "../../src/connectivity.ts";

export const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

export const makeScratchRepos = (root: string): { cloneDir: string; headOid: string } => {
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

export const prJson = (headOid: string): string =>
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
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });

/** The `mergeBoxFor` GraphQL response, with per-test overrides on either level. */
export const boxJson = (
  headOid: string,
  over: { repository?: Record<string, unknown>; pr?: Record<string, unknown> } = {},
): string =>
  JSON.stringify({
    data: {
      repository: {
        id: "R_smoke",
        viewerPermission: "WRITE",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: "SQUASH",
        deleteBranchOnMerge: false,
        autoMergeAllowed: true,
        defaultBranchRef: { name: "main" },
        mergeQueue: null,
        ...over.repository,
        pullRequest: {
          id: "PR_smoke1",
          number: 1,
          state: "OPEN",
          isDraft: false,
          headRefOid: headOid,
          baseRefName: "main",
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          headRef: { id: "REF_feature", name: "feature" },
          headRepository: { id: "R_smoke" },
          baseRepository: { id: "R_smoke" },
          autoMergeRequest: null,
          mergeQueueEntry: null,
          viewerCanUpdateBranch: false,
          viewerCanMergeAsAdmin: false,
          reviewDecision: null,
          baseRef: null,
          mergeHeadline: "Merge pull request #1 from octo/feature",
          mergeBody: "the body",
          squashHeadline: "pr change (#1)",
          squashBody: "",
          stackEntry: null,
          stack: null,
          ...over.pr,
        },
      },
    },
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
export const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

export interface Fixture {
  pr: string;
  headOid: string;
  gh: FakeGitHub;
  server: Server;
}

/**
 * Opens the scratch PR's session, using an in-process DEFAULT-DENY fake `gh`
 * for the test itself: the session build needs three generic answers, but
 * everything the merge routes then do must be explicitly registered or fail loudly.
 *
 * `sleep`/`now`, when given, replace the stacked-PR async merge poll loop's
 * real 1s-interval clock and wall-clock deadline (§5.4) with test stand-ins,
 * so a test exercising several poll iterations — or exhausting the whole 90s
 * budget — does not actually wait 90 real seconds.
 */
export const openFixture = async (
  t: import("node:test").TestContext,
  { sleep, now }: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<Fixture> => {
  const root = tmpDir(t, "purr-merge-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  const previousNoMerge = process.env.PURR_NO_MERGE;
  process.env.PURR_STATE_DIR = stateDir;
  delete process.env.PURR_NO_MERGE;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    if (previousNoMerge === undefined) delete process.env.PURR_NO_MERGE;
    else process.env.PURR_NO_MERGE = previousNoMerge;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    ...(sleep !== undefined && { sleep }),
    ...(now !== undefined && { now }),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}/api/pr/octo/smoke/1`;

  gh.respond(prJson(headOid), "{}", "{}");
  assert.equal((await fetch(`${pr}/session`)).status, 200);

  gh.reset({ defaultDeny: true });
  return { pr, headOid, gh, server };
};

/**
 * The negative every refusal test states out loud (§4.5): not one recorded call
 * carried a merge mutation. `defaultDeny` would have exited 1 on such a body
 * anyway, but a 4xx alone does not PROVE the mutation never went out — this does.
 */
export const noMergeMutation = (gh: FakeGh): void => {
  for (const call of gh.recorded()) {
    assert.ok(
      !(call.stdin ?? "").includes("mergePullRequest"),
      "a merge mutation reached gh — it must not have",
    );
    assert.ok(
      !(call.stdin ?? "").includes("deleteRef"),
      "a deleteRef reached gh — it must not have",
    );
  }
};

/** A well-formed merge body — the baseline every gate test perturbs one field of. */
export const mergeBody = (headOid: string, over: Record<string, unknown> = {}): unknown => ({
  method: "SQUASH",
  expectedHeadOid: headOid,
  commitHeadline: "pr change (#1)",
  commitBody: "",
  deleteBranch: false,
  ...over,
});

export const postJson = (url: string, body: unknown): Promise<Response> =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** The `input` variable of whichever recorded call carried `mutationName`. */
export const mutationInput = (gh: FakeGh, mutationName: string): Record<string, unknown> | null => {
  const call = gh.recorded().find((recorded) => (recorded.stdin ?? "").includes(mutationName));
  if (!call?.stdin) return null;
  // oxlint-disable-next-line no-unsafe-type-assertion -- the fake recorded what purr itself sent
  const parsed = JSON.parse(call.stdin) as { variables?: { input?: Record<string, unknown> } };
  return parsed.variables?.input ?? null;
};

/** The status refetch `acknowledgeOwnUpdate` makes after a merge lands. */
export const mergedStatus = (headOid: string): string =>
  JSON.stringify({
    headRefOid: headOid,
    updatedAt: "2026-09-01T00:10:00Z",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    state: "MERGED",
    isDraft: false,
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: "2026-09-01T00:10:00Z",
    mergedBy: { login: "smoke" },
    mergeCommit: { oid: "f".repeat(40) },
    closedAt: "2026-09-01T00:10:00Z",
    mergeStateStatus: null,
    mergeable: null,
  });
