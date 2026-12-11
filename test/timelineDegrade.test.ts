// The timeline is decorative: a GraphQL/API failure of `listTimeline` alone
// must degrade to an empty timeline, NOT take `/review` (pending review,
// threads, conversation) down with it. Run against the real server with a
// content-matched fake `gh`, same scratch-repo harness as checksRoute.test.ts.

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
import {
  defaultConnectivity,
  resetForTests as resetConnectivity,
  isOnline,
} from "../src/connectivity.ts";
import { prApiPath, type ReviewPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { builtLocator } from "./helpers/builtKeys.ts";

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

void test("a failed timeline fetch degrades to [] and keeps the rest of /review", async (t) => {
  const root = tmpDir(t, "purr-timeline-degrade-");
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
  gh.respond(prJson(headOid)); // the session build's `gh pr view`
  // Every GraphQL read of the review payload answers by content, so the four
  // concurrent calls can't be mismatched by scheduling.
  gh.respondWhen(
    "reviews(last:100",
    JSON.stringify({
      data: { viewer: { login: "smoke" }, repository: { pullRequest: { reviews: { nodes: [] } } } },
    }),
  );
  gh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  gh.respondWhen(
    "reviewThreads(",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: "PRRT_1",
                  isResolved: false,
                  isOutdated: false,
                  viewerCanResolve: true,
                  viewerCanUnresolve: false,
                  path: "file.txt",
                  line: 1,
                  startLine: null,
                  originalLine: 1,
                  originalStartLine: null,
                  diffSide: "RIGHT",
                  subjectType: "LINE",
                  comments: {
                    nodes: [
                      {
                        id: "PRRC_1",
                        databaseId: 1,
                        author: { login: "reviewer1" },
                        body: "a real thread that must survive",
                        createdAt: "2026-09-01T00:00:00Z",
                        state: "SUBMITTED",
                        url: "https://github.com/octo/smoke/pull/1#discussion_r1",
                        viewerCanUpdate: false,
                        viewerCanDelete: false,
                        reactionGroups: [],
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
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
            comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      },
    }),
  );
  // The timeline query alone fails, with an API-shaped (non-network) error —
  // exactly what a GraphQL validation error or an unknown itemType on an older
  // GHES looks like.
  gh.respondWhen("timelineItems(", {
    status: 200,
    body: {
      errors: [
        {
          message: "Field 'nope' doesn't exist on type 'X'",
          type: "GRAPHQL_VALIDATION_ERROR",
        },
      ],
    },
  });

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
  const base = `http://127.0.0.1:${address.port}${prApiPath({
    locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "smoke", number: 1 }),
  })}`;

  const response = await fetch(`${base}/review`);
  assert.equal(response.status, 200, "the whole read must not fail with it");
  const payload = await json<ReviewPayload>(response);
  assert.deepEqual(payload.timeline, [], "the timeline degrades to empty");
  assert.equal(payload.threads.length, 1, "threads still served");
  assert.equal(payload.threads[0]?.comments[0]?.body, "a real thread that must survive");
  assert.notEqual(payload.offline, true, "an API error is not offline");
  assert.equal(isOnline(), true);
});
