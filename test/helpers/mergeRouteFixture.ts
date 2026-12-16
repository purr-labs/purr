// Shared fixture for the merge route tests (test/mergeRoute.*.test.ts):
// the merge routes (GET/POST .../merge, POST .../merge/delete-branch) — a real
// server against a recording fake `gh`, same scratch-origin shape as
// reviewersAssigneesRoute.test.ts.
//
// THE RULE THIS FILE ENFORCES: no test in it may ever merge a real PR. Every
// fixture installs `fakeGitHub(t, { defaultDeny: true })`, which exits 1 on
// ANY GraphQL body containing `mutation` unless a `respondWhen` rule was
// registered for it, and on any unanswered call at all. So a test that forgets a
// rule fails loudly rather than silently receiving `{}`, and a mutation can only
// ever reach the fake. Tests that must NOT merge assert the negative out loud
// (`noMergeMutation`) rather than inferring it from a 4xx.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { fakeGitHub, type FakeGitHub } from "./fakeGitHub.ts";
import type { FakeGh } from "./fakeGitHubEngine.ts";
export type { FakeGh } from "./fakeGitHubEngine.ts";
import { rawPrResponse } from "./rawPrFixture.ts";
import { tmpDir } from "./tmp.ts";
import { writeStateFile } from "./stateFile.ts";
import { startServer, type PurrServer } from "../../src/server.ts";
import { resetForTests as resetConnectivity, defaultConnectivity } from "../../src/connectivity.ts";
import { deriveMergeBox, stackRebasePin } from "../../src/mergeBox.ts";
import type { MergeBoxWire } from "../../src/github.ts";
import type { CapabilitySource } from "../../src/providers/capabilities.ts";
import type { MergeStartAction } from "@purr/api-types";
import type { PolledChecks } from "../../src/poller/types.ts";
import type { Account } from "../../src/account/account.ts";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./builtKeys.ts";
import { http } from "./asyncMergeHttp.ts";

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
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
  });

export let lastBox: MergeBoxWire = {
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
    pullRequest: {
      id: "PR_smoke1",
      number: 1,
      state: "OPEN",
      isDraft: false,
      headRefOid: "a".repeat(40),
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
    },
  },
};

const EMPTY_CHECKS_PAYLOAD: PolledChecks = {
  checks: { overall: "none", checks: [] },
  review: {
    decision: "none",
    githubDecision: null,
    reviewRequired: false,
    approvedBy: [],
    changesRequestedBy: [],
    commentedBy: [],
    dismissed: [],
    awaiting: [],
    latest: null,
    reviewers: [],
  },
  lifecycle: { merged: null, closedAt: null },
};

export const pinFor = (wire: MergeBoxWire, action: MergeStartAction): string => {
  const box = deriveMergeBox(wire, EMPTY_CHECKS_PAYLOAD, { mergeDisabled: false });
  const offer = box.startActions.find((start) => start.action === action);
  return offer?.pin ?? "pin-fallback";
};

/** The `mergeBoxFor` GraphQL response, with per-test overrides on either level. */
export const boxJson = (
  headOid: string,
  over: { repository?: Record<string, unknown>; pr?: Record<string, unknown> } = {},
): string => {
  const data = {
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
      // oxlint-disable-next-line no-unsafe-type-assertion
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
      } as unknown as NonNullable<MergeBoxWire["repository"]>["pullRequest"],
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  lastBox = data as unknown as MergeBoxWire;
  return JSON.stringify({ data });
};

/** A three-layer stack whose bottom layer (this PR) is one behind trunk. */
export const stackLayers = (head1: string) =>
  [1, 2, 3].map((n) => ({
    position: n,
    pullRequest: {
      id: n === 1 ? "PR_smoke1" : `PR_smoke${n}`,
      number: n,
      state: "OPEN",
      isCrossRepository: false,
      isDraft: false,
      mergeStateStatus: "CLEAN",
      headRefOid: n === 1 ? head1 : String(n).repeat(40),
      headRefName: `b${n}`,
      baseRefName: n === 1 ? "main" : `b${n - 1}`,
      headRef: { id: `REF_${n}`, name: `b${n}` },
      mergeQueueEntry: null,
    },
  }));

/** The merge box of `stackLayers`' bottom layer. */
export const stackBox = (head1: string): string =>
  boxJson(head1, {
    pr: {
      stackEntry: { position: 1 },
      stack: { number: 99, size: 3, baseRefName: "main", entries: { nodes: stackLayers(head1) } },
    },
  });

/** The rebase-stack pin of `stackLayers`. */
export const stackPin = (head1: string): string =>
  stackRebasePin(
    stackLayers(head1).map(({ pullRequest: p }) => ({
      number: p.number,
      headRefOid: p.headRefOid,
      headRefName: p.headRefName,
      baseRefName: p.baseRefName,
    })),
  );

/** The `StackLinearity` answer for `stackLayers`: only the bottom layer is behind. */
export const STACK_ONE_BEHIND = JSON.stringify({
  data: {
    repository: {
      l0: { compare: { aheadBy: 1, behindBy: 1 } },
      l1: { compare: { aheadBy: 1, behindBy: 0 } },
      l2: { compare: { aheadBy: 1, behindBy: 0 } },
    },
  },
});

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
export const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

export interface Fixture {
  pr: string;
  headOid: string;
  gh: FakeGitHub;
  server: PurrServer;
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
  {
    sleep,
    now,
    ackTimeoutMs,
    capabilities,
  }: {
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    ackTimeoutMs?: number;
    capabilities?: CapabilitySource;
  } = {},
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
  lastFixtureAccount = gh.account;
  t.after(() => {
    lastFixtureAccount = null;
  });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    // As production builds them: a PR whose user the default stops serving has a pinned one.
    identities: gh.identities,
    sleep: sleep ?? (async () => {}),
    ...(now !== undefined && { now }),
    ...(ackTimeoutMs !== undefined && { mergeAckTimeoutMs: ackTimeoutMs }),
    ...(capabilities !== undefined && { capabilities }),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prApiPath({
    locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "smoke", number: 1 }),
  })}`;

  gh.respond(prJson(headOid), "{}", "{}");
  assert.equal((await fetch(`${pr}/session`)).status, 200);

  gh.reset({ defaultDeny: true });
  gh.respondAlways(
    "node(id:",
    JSON.stringify({
      data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } },
    }),
  );
  return { pr, headOid, gh, server };
};

/**
 * The negative every refusal test states out loud (§4.5): not one recorded call
 * carried a merge mutation. `defaultDeny` would have exited 1 on such a body
 * anyway, but a 4xx alone does not PROVE the mutation never went out — this does.
 */
export const noMergeMutation = (gh: FakeGh): void => {
  for (const req of gh.requests?.() ?? []) {
    if (
      req.endpoint === "graphql" &&
      typeof req.body === "object" &&
      req.body !== null &&
      "query" in req.body
    ) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const query = (req.body as Record<string, unknown>).query;
      const q = typeof query === "string" ? query : "";
      assert.ok(!q.includes("mergePullRequest"), "a merge mutation reached gh — it must not have");
      assert.ok(!q.includes("deleteRef"), "a deleteRef reached gh — it must not have");
    }
  }
};

/** No merge, auto-merge, enqueue or branch deletion of any kind reached gh. */
export const noSubmission = (gh: FakeGh): void => {
  for (const req of gh.requests?.() ?? []) {
    assert.ok(
      !(req.method === "PUT" && req.path.endsWith("/merge-async")),
      "a merge-async PUT reached gh — it must not have",
    );
    if (
      req.endpoint === "graphql" &&
      typeof req.body === "object" &&
      req.body !== null &&
      "query" in req.body
    ) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const query = (req.body as Record<string, unknown>).query;
      const q = typeof query === "string" ? query : "";
      for (const name of [
        "mergePullRequest",
        "enablePullRequestAutoMerge",
        "enqueuePullRequest",
        "deleteRef",
        "updatePullRequestBranch",
      ]) {
        assert.ok(!q.includes(name), `${name} reached gh — it must not have`);
      }
    }
  }
};

/** The legacy GraphQL merge never reached gh (the async path must not fall back to it). */
export const noLegacyMerge = (gh: FakeGh): void => {
  for (const req of gh.requests?.() ?? []) {
    if (
      req.endpoint === "graphql" &&
      typeof req.body === "object" &&
      req.body !== null &&
      "query" in req.body
    ) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const query = (req.body as Record<string, unknown>).query;
      const q = typeof query === "string" ? query : "";
      assert.ok(!q.includes("mergePullRequest"), "mergePullRequest reached gh — it must not have");
    }
  }
};

/** A well-formed merge body — the baseline every gate test perturbs one field of. */
export const mergeBody = (headOid: string, over: Record<string, unknown> = {}): unknown => {
  const action = typeof over.action === "string" ? over.action : "merge";
  return {
    action,
    // oxlint-disable-next-line no-unsafe-type-assertion -- test bodies name real actions
    pin: pinFor(lastBox, action as MergeStartAction),
    clientToken: "tok-1",
    method: "SQUASH",
    expectedHeadOid: headOid,
    commitHeadline: "pr change (#1)",
    commitBody: "",
    deleteBranch: false,
    ...over,
  };
};

export const autoMergeBody = (headOid: string, over: Record<string, unknown> = {}): unknown => ({
  action: "enable_auto_merge",
  pin: pinFor(lastBox, "enable_auto_merge"),
  method: "SQUASH",
  expectedHeadOid: headOid,
  commitHeadline: "pr change (#1)",
  commitBody: "",
  ...over,
});

import { createMergeOpStore } from "../../src/mergeOps.ts";

export const fixtureStore = () =>
  createMergeOpStore(join(process.env.PURR_STATE_DIR ?? "", "merge-ops"));

export const MERGE_PUT = "--method PUT repos/octo/smoke/pulls/1/merge-async";
export const MERGE_UUID = "u-merge";

export const respondStatusRefetches = (gh: FakeGh, headOid: string, times = 4): void => {
  for (let i = 0; i < times; i++) {
    gh.respondWhen("PurrPullRequestStatus", rawPrResponse(mergedStatus(headOid)));
  }
};

export const respondAsyncMerged = (gh: FakeGh, headOid: string, sha = "f".repeat(40)): void => {
  gh.respondWhen(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  for (let i = 0; i < 3; i++) {
    gh.respondWhen(
      `merge-async/${MERGE_UUID}`,
      http("200 OK", { status: "merged", details: { sha } }),
    );
  }
  respondStatusRefetches(gh, headOid);
};

export const asyncMergeJson = (
  status: string,
  details: Record<string, unknown> = {},
  httpStatus = status === "pending"
    ? "202 Accepted"
    : status === "failed"
      ? "400 Bad Request"
      : "200 OK",
): string => http(httpStatus, { status, details });

export const asyncSubmitBody = (gh: FakeGh): Record<string, unknown> | null => {
  const req = gh.requests?.().find((r) => r.method === "PUT" && r.path.endsWith("/merge-async"));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  if (req?.body && typeof req.body === "object") return req.body as Record<string, unknown>;
  return null;
};

export const stackedPrOverride = {
  stackEntry: { position: 1 },
  stack: {
    number: 9,
    size: 1,
    baseRefName: "main",
    entries: {
      nodes: [
        {
          position: 1,
          pullRequest: {
            id: "PR_smoke1",
            number: 1,
            state: "OPEN",
            isDraft: false,
            mergeStateStatus: "CLEAN",
            headRefOid: "0".repeat(40),
          },
        },
      ],
    },
  },
};

export const unrelatedGitHubErrorBody = (message: string): string =>
  http("403 Forbidden", {
    message,
    documentation_url: "https://docs.github.com/rest",
    errors: [{ message }],
  });

export let lastFixtureAccount: Account | null = null;

export const postJson = (
  url: string,
  body: unknown,
  customHeaders?: Record<string, string>,
): Promise<Response> =>
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(lastFixtureAccount &&
      !customHeaders?.["x-purr-account"] &&
      !customHeaders?.["X-Purr-Account"]
        ? { "x-purr-account": lastFixtureAccount.revision() }
        : {}),
      ...customHeaders,
    },
    body: JSON.stringify(body),
  });

/** The `input` variable of whichever recorded call carried `mutationName`. */
export const mutationInput = (gh: FakeGh, mutationName: string): Record<string, unknown> | null => {
  const req = gh.requests?.().find((r) => {
    if (r.endpoint !== "graphql") return false;
    const body = r.body;
    if (typeof body === "object" && body !== null && "query" in body) {
      return typeof body.query === "string" && body.query.includes(mutationName);
    }
    return false;
  });
  if (req && typeof req.body === "object" && req.body !== null && "variables" in req.body) {
    // oxlint-disable-next-line no-unsafe-type-assertion -- parsed GraphQL body variables
    const parsed = req.body as { variables?: { input?: Record<string, unknown> } };
    return parsed.variables?.input ?? null;
  }
  return null;
};

/** The status refetch `acknowledgeOwnUpdate` makes after a merge lands. */
export const mergedStatus = (headOid: string): string =>
  JSON.stringify({
    id: "PR_smoke1",
    number: 1,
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
