// A purr server serving two identities (multi-account core, spec §5): PR 1 bound to the
// default identity (octocat) and PR 2 bound to hubot, through the test hook (production
// binds every PR to "default").

import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { commitFile, initRepo, startPrServer } from "./prServer.ts";
import { fakeGitHub, type FakeGitHub } from "./fakeGitHub.ts";
import type { FakeRecordedRequest } from "./fakeGitHubEngine.ts";
import { rawPrResponse } from "./rawPrFixture.ts";
import { writeStateFile } from "./stateFile.ts";
import { storageRoot } from "../../src/hostStorage.ts";
import { fingerprint } from "../../src/account/fingerprints.ts";
import type { PrRef } from "../../src/sessions.ts";
import {
  identitiesOf,
  serverControllersOf,
  sessionIdentitiesOf,
  sessionsOf,
} from "../../src/server.ts";

export const hubot = { login: "hubot", userId: "U_hubot" };
export const asHubot = { userId: hubot.userId };
export const ref2: PrRef = { owner: "octo", repo: "smoke", number: 2 };

export const queryOf = (request: FakeRecordedRequest): string => JSON.stringify(request.body ?? "");

const emptyPage = { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] };

export const pullRequest = (fields: Record<string, unknown>): string =>
  JSON.stringify({ data: { repository: { pullRequest: fields } } });

/** Answers every review read (as whoever asks), so `GET review` composes an empty review. */
export const answerReviews = (gh: FakeGitHub): void => {
  gh.respondAlways(
    "viewer{login}",
    JSON.stringify({
      data: {
        viewer: { login: "author" },
        repository: {
          pullRequest: { baseRef: null, reviews: emptyPage, timelineItems: { nodes: [] } },
        },
      },
    }),
  );
  gh.respondAlways("reviews(states:[PENDING]", pullRequest({ reviews: { nodes: [] } }));
  gh.respondAlways("reviewThreads(first:50", pullRequest({ reviewThreads: emptyPage }));
  gh.respondAlways("comments(first:100", pullRequest({ comments: emptyPage }));
  gh.respondAlways("timelineItems(first:100", pullRequest({ timelineItems: emptyPage }));
  gh.respondAlways(
    "viewerViewedState",
    pullRequest({ files: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } }),
  );
};

/** PR `number`'s status read at `headOid`, with no checks of its own. */
export const statusAnswer = (
  number: number,
  headOid: string,
  updatedAt = "2026-09-01T00:09:00Z",
): string =>
  rawPrResponse({
    id: `PR_smoke${number}`,
    number,
    headRefOid: headOid,
    updatedAt,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    reviews: [],
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    state: "OPEN",
    isDraft: false,
  });

/** Answers one session build of PR `number` at `headOid`, for requests sent as `login`. */
export const answerBuildAs = (
  gh: FakeGitHub,
  number: number,
  headOid: string,
  login: string,
): void => {
  const as = { as: login };
  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({
      data: {
        viewer: { login: "author" },
        repository: { pullRequest: { reviews: { nodes: [] } } },
      },
    }),
    as,
  );
  gh.respondWhen("PurrPullRequestStatus", statusAnswer(number, headOid), as);
  gh.respondWhen(
    "query PurrPullRequest(",
    rawPrResponse({
      id: `PR_smoke${number}`,
      number,
      title: `PR ${number}`,
      body: "",
      url: `https://github.com/octo/smoke/pull/${number}`,
      author: { login: "author" },
      baseRefName: "main",
      headRefName: `feature-${number}`,
      headRefOid: headOid,
      isDraft: false,
      state: "OPEN",
      additions: 0,
      deletions: 0,
      changedFiles: 0,
      commits: [
        {
          oid: headOid,
          messageHeadline: "head",
          authoredDate: "2026-09-01T00:00:00Z",
          committedDate: "2026-09-01T00:00:00Z",
          authors: [{ login: "author" }],
        },
      ],
      files: [],
      reviewDecision: null,
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      updatedAt: "2026-09-01T00:09:00Z",
    }),
    as,
  );
};

/** A server with PR 1 open as the default identity and PR 2 open as hubot, both with a review read. */
export const startTwoIdentities = async (t: TestContext, prefix: string) => {
  const root = initRepo(t, prefix);
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const gh: FakeGitHub = fakeGitHub(t, { others: [hubot] });
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });
  answerReviews(gh);
  const hook = sessionIdentitiesOf(started.server);
  const identities = identitiesOf(started.server);
  const sessions = sessionsOf(started.server);
  const controllers = serverControllersOf(started.server);
  assert.ok(hook && identities && sessions && controllers, "the server registers its test hooks");
  const pr1 = started.pr;
  const pr2 = pr1.replace(/\/1$/, "/2");
  assert.equal((await fetch(`${pr1}/session`)).status, 200);
  assert.equal((await fetch(`${pr1}/review`)).status, 200);
  await gh.idle();

  execFileSync("git", ["-C", root, "push", "-qf", "origin", `${head.oid}:refs/pull/2/head`]);
  writeStateFile(storageRoot("state", "github.com"), "octo/smoke", 2, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: root,
  });
  await hook.rebind(ref2, asHubot);
  const hubotCtx = identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  answerBuildAs(gh, 2, head.oid, hubot.login);
  const opened = await fetch(`${pr2}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());
  assert.equal((await fetch(`${pr2}/review`)).status, 200);
  await gh.idle();
  return {
    ...started,
    root,
    base,
    head,
    hook,
    identities,
    sessions,
    controllers,
    hubotCtx,
    pr1,
    pr2,
    ref1: started.ref,
  };
};

export type TwoIdentities = Awaited<ReturnType<typeof startTwoIdentities>>;

/** Moves hubot's generation: its token is reported unauthorized. */
export const moveHubot = async (s: TwoIdentities): Promise<void> => {
  const before = s.hubotCtx.account.generation();
  const lease = await s.hubotCtx.account.lease();
  await s.hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.ok(s.hubotCtx.account.generation() > before, "hubot's generation moved");
};

/** Moves the default identity's generation: it switches to another user. */
export const moveDefault = async (gh: FakeGitHub, login: string): Promise<void> => {
  const before = gh.account.generation();
  await gh.account.switchUser(`token_${login}`, { id: `U_${login}`, login });
  assert.ok(gh.account.generation() > before, "the default generation moved");
};

/** Waits until `check` holds, or fails after ~3 s. */
export const eventually = async (check: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
};
