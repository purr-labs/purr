// The narrowing safety net, the whole class at once. The guarantee is the adapter contract: a
// provider sends no data for a capability its column declares false. Behind it, the server
// narrows every raw read, and this test exercises that net: a fake provider answers every
// capability-bearing field with all it has (drafts, queue entries, auto-merge requests,
// multi-layer stacks, reactions the viewer gave, draft timeline events, a pending review) to a
// server whose column declares nothing. Every read route and payload is driven, each answer is
// deep-scanned against what each capability may not leave behind (the list below is this
// test's own), readiness must be what a server declaring only what the data fills reads from
// the same data with those fields empty, and not one provider request is made for a disabled
// read.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PROVIDER_CAPABILITY_NAMES, type ProviderCapability } from "@purr/api-types";
import { defaultConnectivity, resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { NO_CAPABILITIES, type CapabilitySource } from "../src/providers/capabilities.ts";
import { pollerOf, startServer, type PurrServer } from "../src/server.ts";
import { resetForTests as resetViewedSync } from "../src/viewedSync.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { makeScratchRepos } from "./helpers/mergeRouteFixture.ts";
import { queryOf } from "./helpers/multiAccountServer.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { openEvents } from "./helpers/sseClient.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** The swept PR's locator, and its PR-scoped route. */
const SMOKE_1 = builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 });
const SMOKE_PATH = `/api/pr/${encodeURIComponent(SMOKE_1)}`;

/** The capabilities whose fields the provider's answers fill. */
type Fills = ReadonlySet<ProviderCapability>;
const EVERY_FIELD: Fills = new Set(PROVIDER_CAPABILITY_NAMES);
const NO_FIELD: Fills = new Set();

const NOTHING: CapabilitySource = () => NO_CAPABILITIES;

/* ---------------------------------------------------------------- provider data
 *
 * Each capability in `fills` has its fields filled, each with a value no other field carries;
 * the rest are empty, as a provider without them sends them.
 */

const AUTO_MERGE_LOGIN = "automerge-forbidden";
const QUEUE_ENTRY_ID = "MQE_FORBIDDEN";
const QUEUE_ID = "MQ_FORBIDDEN";
const STACK_TRUNK = "stack-trunk-forbidden";
const STACK_NUMBER = 7777;
const REACTION_COUNT = 4242;
const PENDING_REVIEW_ID = "PRR_PENDING_FORBIDDEN";
const PENDING_BODY = "pending-forbidden";

const reactionGroups = (fills: Fills) =>
  fills.has("reactions")
    ? [{ content: "HEART", viewerHasReacted: true, reactors: { totalCount: REACTION_COUNT } }]
    : [];

const autoMergeRequest = (fills: Fills) =>
  fills.has("autoMerge")
    ? {
        enabledAt: "2001-01-01T00:00:01Z",
        mergeMethod: "SQUASH",
        enabledBy: { login: AUTO_MERGE_LOGIN },
        commitHeadline: null,
        commitBody: null,
      }
    : null;

const mergeQueueEntry = (fills: Fills) =>
  fills.has("mergeQueue")
    ? {
        id: QUEUE_ENTRY_ID,
        position: 3,
        state: "QUEUED",
        enqueuedAt: "2001-01-01T00:00:02Z",
        estimatedTimeToMerge: 600,
      }
    : null;

/**
 * A four-layer stack with PR 1 on top: the three below it (PRs 2 to 4) are drafts, queued and
 * auto-merging, so each blocks PR 1's merge where its capability's data is read.
 */
const stackLayers = (headOid: string, fills: Fills) =>
  [1, 2, 3, 4].map((n) => ({
    position: n,
    pullRequest: {
      id: `PR_smoke${n === 4 ? 1 : n + 1}`,
      number: n === 4 ? 1 : n + 1,
      title: `layer ${n}`,
      state: "OPEN",
      isDraft: fills.has("draftState"),
      mergeStateStatus: "CLEAN",
      headRefOid: n === 4 ? headOid : String(n).repeat(40),
      headRefName: `b${n}`,
      isCrossRepository: false,
      baseRefName: n === 1 ? STACK_TRUNK : `b${n - 1}`,
      headRef: { id: `REF_${n}`, name: `b${n}` },
      mergeQueueEntry: mergeQueueEntry(fills),
      autoMergeRequest: autoMergeRequest(fills),
    },
  }));

/** Every capability's own fields on one PR node. */
const prFields = (headOid: string, fills: Fills, pagedStack = false) => ({
  isDraft: fills.has("draftState"),
  mergeQueueEntry: mergeQueueEntry(fills),
  isInMergeQueue: fills.has("mergeQueue"),
  autoMergeRequest: autoMergeRequest(fills),
  viewerCanUpdateBranch: fills.has("updateFromBase"),
  reactionGroups: reactionGroups(fills),
  stackEntry: fills.has("nativeStacks") ? { position: 4 } : null,
  stack: fills.has("nativeStacks")
    ? {
        number: STACK_NUMBER,
        size: 4,
        baseRefName: STACK_TRUNK,
        entries: {
          // A paged read gets the two bottom layers first, the third and PR 1 on the next page.
          nodes: pagedStack ? stackLayers(headOid, fills).slice(0, 2) : stackLayers(headOid, fills),
          pageInfo: pagedStack
            ? { hasNextPage: true, endCursor: "E_2" }
            : { hasNextPage: false, endCursor: null },
        },
      }
    : null,
});

/** `rawPrResponse(input)` with `fields` set on its PR node. */
const withFields = (answer: string, fields: Record<string, unknown>): string => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fixture's own JSON
  const parsed = JSON.parse(answer) as { data: { repository: { pullRequest: object } } };
  Object.assign(parsed.data.repository.pullRequest, fields);
  return JSON.stringify(parsed);
};

const page = { hasNextPage: false, endCursor: null };

const comment = (id: string, fills: Fills, state = "SUBMITTED") => ({
  id,
  databaseId: 11,
  body: id,
  createdAt: "2026-09-01T00:00:00Z",
  url: null,
  state,
  viewerCanUpdate: true,
  viewerCanDelete: true,
  author: { login: "smoke", __typename: "User", url: "https://github.com/smoke" },
  originalCommit: null,
  commit: null,
  diffHunk: "",
  reactionGroups: reactionGroups(fills),
});

const pullRequest = (fields: Record<string, unknown>): string =>
  JSON.stringify({ data: { repository: { pullRequest: fields } } });

/** Every answer the server's reads get, by the needle in their request. */
const providerData = (headOid: string, fills: Fills): [string, string][] => {
  const pr = rawPrResponse({
    id: "PR_smoke1",
    number: 1,
    title: "Smoke PR",
    body: "",
    url: "https://github.com/octo/smoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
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
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "build",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        detailsUrl: null,
        startedAt: "2026-09-01T00:00:00Z",
        completedAt: "2026-09-01T00:03:00Z",
      },
    ],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
  });
  const review = {
    id: "PRR_1",
    author: { login: "reviewer", __typename: "User" },
    authorAssociation: "MEMBER",
    submittedAt: "2026-09-01T00:05:00Z",
    body: "looks good",
    state: "APPROVED",
    commit: { oid: headOid },
    reactionGroups: reactionGroups(fills),
  };
  const prRead = withFields(pr, {
    ...prFields(headOid, fills),
    reviews: { nodes: [review], pageInfo: page },
    latestReviews: { nodes: [review] },
  });
  const searchNode = {
    __typename: "PullRequest",
    number: 1,
    title: "Smoke PR",
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-01T00:00:00Z",
    headRefName: "feature",
    baseRefName: "main",
    state: "OPEN",
    closedAt: null,
    mergedAt: null,
    mergedBy: null,
    reviewDecision: "APPROVED",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    author: { __typename: "User", login: "smoke" },
    repository: { nameWithOwner: "octo/smoke" },
    comments: { totalCount: 0 },
    labels: { nodes: [] },
    reviewRequests: { nodes: [] },
    latestReviews: {
      nodes: [{ state: "APPROVED", submittedAt: "2026-09-01T00:05:00Z", author: { login: "r" } }],
    },
    commits: {
      nodes: [
        {
          commit: {
            committedDate: "2026-09-01T00:00:00Z",
            statusCheckRollup: { state: "SUCCESS" },
          },
        },
      ],
    },
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    ...prFields(headOid, fills),
  };
  const identity = {
    title: "Smoke PR",
    headRefOid: headOid,
    state: "OPEN",
    updatedAt: "2026-09-01T00:00:00Z",
    headRefName: "feature",
    baseRefName: "main",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    reviewDecision: "APPROVED",
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    author: { login: "smoke", __typename: "User" },
    latestReviews: { nodes: [{ state: "APPROVED" }] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    ...prFields(headOid, fills),
  };
  const box = {
    data: {
      repository: {
        id: "R_smoke",
        viewerPermission: "WRITE",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: "SQUASH",
        deleteBranchOnMerge: false,
        autoMergeAllowed: fills.has("autoMerge"),
        defaultBranchRef: { name: "main" },
        mergeQueue: fills.has("mergeQueue") ? { id: QUEUE_ID } : null,
        pullRequest: {
          id: "PR_smoke1",
          number: 1,
          state: "OPEN",
          headRefOid: headOid,
          baseRefName: "main",
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          headRef: { id: "REF_feature", name: "feature" },
          headRepository: { id: "R_smoke" },
          baseRepository: { id: "R_smoke" },
          viewerCanMergeAsAdmin: false,
          reviewDecision: null,
          baseRef: null,
          mergeHeadline: "Merge pull request #1 from octo/feature",
          mergeBody: "the body",
          squashHeadline: "pr change (#1)",
          squashBody: "",
          ...prFields(headOid, fills, true),
        },
      },
    },
  };
  const timeline = {
    timelineItems: {
      pageInfo: page,
      nodes: fills.has("draftState")
        ? [
            {
              __typename: "ConvertToDraftEvent",
              id: "E_draft",
              createdAt: "2026-09-01T00:01:00Z",
              actor: { login: "smoke", __typename: "User", url: "https://github.com/smoke" },
            },
            {
              __typename: "ReadyForReviewEvent",
              id: "E_ready",
              createdAt: "2026-09-01T00:02:00Z",
              actor: { login: "smoke", __typename: "User", url: "https://github.com/smoke" },
            },
          ]
        : [],
    },
  };
  return [
    ["PurrPullRequest", prRead],
    ["PurrPullRequestStatus", prRead],
    ["viewerMergeHeadlineText", JSON.stringify(box)],
    [
      "MergeBoxStackPage",
      pullRequest({
        stack: {
          entries: {
            nodes: fills.has("nativeStacks") ? stackLayers(headOid, fills).slice(2) : [],
            pageInfo: page,
          },
        },
      }),
    ],
    [
      "MergeBoxQueue",
      JSON.stringify({
        data: { repository: { mergeQueue: fills.has("mergeQueue") ? { id: QUEUE_ID } : null } },
      }),
    ],
    // Before the threads: their query asks for each thread's `comments(first:100` too, and
    // the later rule wins.
    [
      "comments(first:100",
      pullRequest({
        comments: {
          pageInfo: page,
          nodes: [
            {
              id: "IC_1",
              databaseId: 12,
              body: "conversation",
              createdAt: "2026-09-01T00:03:00Z",
              url: "https://github.com/octo/smoke/pull/1#issuecomment-12",
              viewerCanUpdate: true,
              viewerCanDelete: true,
              author: { login: "smoke", __typename: "User", url: "https://github.com/smoke" },
              reactionGroups: reactionGroups(fills),
            },
          ],
        },
      }),
    ],
    [
      "reviewThreads(first:50",
      pullRequest({
        reviewThreads: {
          pageInfo: page,
          nodes: [
            {
              id: "T_1",
              isResolved: false,
              isOutdated: false,
              path: "file.txt",
              subjectType: "LINE",
              line: 1,
              startLine: null,
              originalLine: 1,
              originalStartLine: null,
              diffSide: "RIGHT",
              startDiffSide: null,
              viewerCanResolve: true,
              viewerCanUnresolve: false,
              comments: {
                nodes: [
                  comment("C_published", fills),
                  ...(fills.has("batchedReview")
                    ? [{ ...comment("C_pending", fills, "PENDING"), body: PENDING_BODY }]
                    : []),
                ],
                pageInfo: page,
              },
            },
          ],
        },
      }),
    ],
    ["timelineItems(first:100", pullRequest(timeline)],
    [
      "reviews(states:[PENDING]",
      pullRequest({
        id: "PR_smoke1",
        reviews: {
          nodes: fills.has("batchedReview") ? [{ id: PENDING_REVIEW_ID, body: PENDING_BODY }] : [],
        },
      }),
    ],
    [
      "PrIdentityFields",
      JSON.stringify({
        data: {
          p0: { pullRequest: identity },
          rateLimit: { cost: 1, remaining: 4996, resetAt: "2099-01-01T01:00:00Z" },
        },
      }),
    ],
    [
      "isInMergeQueue",
      JSON.stringify({
        data: {
          q0: {
            pullRequest: {
              baseRefName: "main",
              stack: fills.has("nativeStacks") ? { baseRefName: STACK_TRUNK } : null,
              isInMergeQueue: fills.has("mergeQueue"),
              mergeQueueEntry: mergeQueueEntry(fills),
              autoMergeRequest: autoMergeRequest(fills),
            },
          },
        },
      }),
    ],
    [
      "search(query:$q",
      JSON.stringify({
        data: {
          search: { issueCount: 1, pageInfo: page, nodes: [searchNode] },
          rateLimit: { cost: 1, remaining: 4900, resetAt: "2099-01-01T01:00:00Z" },
        },
      }),
    ],
    [
      "PurrPullRequestList",
      JSON.stringify({
        data: {
          repository: {
            pullRequests: {
              nodes: [
                {
                  number: 1,
                  title: "Smoke PR",
                  url: "https://github.com/octo/smoke/pull/1",
                  headRefName: "feature",
                  isDraft: fills.has("draftState"),
                  author: { login: "smoke" },
                  updatedAt: "2026-09-01T00:00:00Z",
                },
              ],
              pageInfo: page,
            },
          },
        },
      }),
    ],
    [
      "viewerViewedState",
      pullRequest({
        files: { nodes: [{ path: "file.txt", viewerViewedState: "VIEWED" }], pageInfo: page },
      }),
    ],
    [
      "checkSuites(",
      JSON.stringify({
        data: { repository: { object: { checkSuites: { pageInfo: page, nodes: [] } } } },
      }),
    ],
    [
      "query ViewerLastReview",
      JSON.stringify({
        data: {
          viewer: { login: "smoke" },
          repository: { pullRequest: { id: "PR_smoke1", reviews: { nodes: [] } } },
        },
      }),
    ],
    // Only the bottom layer is one behind its base: the stack can be rebased.
    [
      "StackLinearity",
      JSON.stringify({
        data: {
          repository: {
            l0: { compare: { aheadBy: 1, behindBy: 1 } },
            l1: { compare: { aheadBy: 1, behindBy: 0 } },
            l2: { compare: { aheadBy: 1, behindBy: 0 } },
            l3: { compare: { aheadBy: 1, behindBy: 0 } },
          },
        },
      }),
    ],
    [
      "node(id:",
      JSON.stringify({
        data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } },
      }),
    ],
  ];
};

/* ---------------------------------------------------------------- what may not remain
 *
 * For each capability, what a disabled one may not leave in any answer, at any depth: its
 * marker values, the flags that announce it, and the values it alone produces.
 */

type Leaf = { path: string; key: string; value: unknown };

const FORBIDDEN: Partial<Record<ProviderCapability, (leaf: Leaf) => boolean>> = {
  draftState: ({ key, value }) =>
    (key === "isDraft" && value === true) ||
    value === "convert_to_draft" ||
    value === "ready_for_review" ||
    value === "draft",
  mergeQueue: ({ key, value }) =>
    value === QUEUE_ENTRY_ID ||
    value === QUEUE_ID ||
    value === "enqueue" ||
    ((key === "inMergeQueue" || key === "queueTarget") && value === true) ||
    (key === "inQueue" && value !== null),
  autoMerge: ({ key, value }) =>
    value === AUTO_MERGE_LOGIN ||
    value === "enable_auto_merge" ||
    value === "merge_when_ready" ||
    ((key === "autoMergeEnabled" || key === "autoMergeAllowed") && value === true) ||
    (key === "autoMerge" && value !== null),
  nativeStacks: ({ key, value }) =>
    value === STACK_TRUNK ||
    value === STACK_NUMBER ||
    key === "stackLayers" ||
    ((key === "stack" || key === "stackRebase") && value !== null),
  updateFromBase: ({ key, value }) =>
    (key === "updateBranchOffered" || key === "viewerCanUpdateBranch") && value === true,
  reactions: ({ key, value }) =>
    value === REACTION_COUNT || (key === "viewerHasReacted" && value === true),
  batchedReview: ({ path, value }) =>
    value === PENDING_REVIEW_ID ||
    value === PENDING_BODY ||
    (path === "$.pending" && value !== null),
};

/** Every leaf (and every keyed value, leaf or not) of a JSON value. */
const leavesOf = (value: unknown, path = "$", key = ""): Leaf[] => {
  const own: Leaf = { path, key, value };
  if (Array.isArray(value)) {
    return [own, ...value.flatMap((item, i) => leavesOf(item, `${path}[${i}]`, key))];
  }
  if (typeof value === "object" && value !== null) {
    return [own, ...Object.entries(value).flatMap(([k, v]) => leavesOf(v, `${path}.${k}`, k))];
  }
  return [own];
};

/** What in `answers` a disabled capability left behind, as `capability: route path = value`. */
const tracesIn = (
  answers: Record<string, unknown>,
  disabled: readonly string[] = Object.keys(FORBIDDEN),
): string[] =>
  Object.entries(answers).flatMap(([route, answer]) =>
    leavesOf(answer)
      // The capability descriptors themselves name every capability.
      .filter((leaf) => !leaf.path.includes(".capabilities"))
      .flatMap((leaf) =>
        Object.entries(FORBIDDEN)
          .filter(([capability, forbidden]) => disabled.includes(capability) && forbidden(leaf))
          .map(
            ([capability]) =>
              `${capability}: ${route} ${leaf.path} = ${JSON.stringify(leaf.value)}`,
          ),
      ),
  );

/** The readiness every answer derives (who may merge, what blocks it), by route and path. */
const READINESS_KEYS = new Set([
  "readyToMerge",
  "selfReady",
  "canMerge",
  "gate",
  "blocked",
  "blockedBy",
  "startActions",
  "court",
  "stackRebase",
  "updateBranchOffered",
  "queueTarget",
]);
const readinessOf = (answers: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(answers).flatMap(([route, answer]) =>
      // A start action's pin also covers the head commit, which each run's scratch repo has
      // its own of; everything else the pin covers is compared here in its own right.
      leavesOf(
        JSON.parse(
          JSON.stringify(answer, (key, value: unknown) => (key === "pin" ? undefined : value)),
        ),
      )
        .filter((leaf) => READINESS_KEYS.has(leaf.key))
        .map((leaf) => [`${route} ${leaf.path}`, leaf.value]),
    ),
  );

/** Provider reads a disabled capability would make. */
const DISABLED_READS = [
  "reviews(states:[PENDING]",
  "viewerViewedState",
  "checkSuites(",
  "MergeBoxStackPage",
  "MergeBoxQueue",
  "isInMergeQueue",
];

/* ---------------------------------------------------------------- one run */

interface Run {
  answers: Record<string, unknown>;
  requests: string[];
}

const settle = (ms = 150): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const jsonOf = async (res: Response, route: string): Promise<unknown> => {
  const text = await res.text();
  assert.equal(res.status, 200, `${route}: ${text}`);
  return JSON.parse(text);
};

const listen = async (
  t: TestContext,
  gh: FakeGitHub,
  capabilities: CapabilitySource,
): Promise<{ server: PurrServer; origin: string }> => {
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    sessionCache: true,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    identities: gh.identities,
    sleep: async () => {},
    capabilities,
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, origin: `http://127.0.0.1:${address.port}` };
};

/**
 * Every read route and payload of a server reading `capabilities` over provider data filling
 * `fills`, starting from a saved session that a server declaring `fills` wrote.
 */
const sweep = async (
  t: TestContext,
  capabilities: CapabilitySource,
  fills: Fills,
): Promise<Run> => {
  const root = tmpDir(t, "purr-cap-sweep-");
  const stateDir = join(root, "state");
  const cacheDir = join(root, "cache");
  mkdirSync(stateDir);
  mkdirSync(cacheDir);
  const prior = {
    state: process.env.PURR_STATE_DIR,
    cache: process.env.PURR_CACHE_DIR,
    noMerge: process.env.PURR_NO_MERGE,
  };
  process.env.PURR_STATE_DIR = stateDir;
  process.env.PURR_CACHE_DIR = cacheDir;
  delete process.env.PURR_NO_MERGE;
  resetConnectivity();
  resetViewedSync();
  t.after(() => {
    for (const [name, value] of [
      ["PURR_STATE_DIR", prior.state],
      ["PURR_CACHE_DIR", prior.cache],
      ["PURR_NO_MERGE", prior.noMerge],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetConnectivity();
    resetViewedSync();
  });
  const { cloneDir, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/smoke", 1, { collapsed: [], notes: [], repoPath: cloneDir });

  const answer = (gh: FakeGitHub, data: [string, string][]): void => {
    for (const [needle, body] of data) gh.respondAlways(needle, body);
  };

  // The saved copy a later launch restores: written by a launch declaring what the data fills.
  const saving = fakeGitHub(t, { connectivity: defaultConnectivity });
  answer(saving, providerData(headOid, fills));
  const first = await listen(t, saving, declaring(fills));
  await jsonOf(await fetch(`${first.origin}${SMOKE_PATH}/session`), "save session");
  await jsonOf(await fetch(`${first.origin}${SMOKE_PATH}/review`), "save review");
  await settle();
  await saving.idle();
  await new Promise<void>((resolve) => first.server.close(() => resolve()));

  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  answer(gh, providerData(headOid, fills));
  const { server, origin } = await listen(t, gh, capabilities);
  const pr = `${origin}${SMOKE_PATH}`;
  const events = await openEvents(origin);
  t.after(() => events.close());
  const answers: Record<string, unknown> = {};
  const read = async (route: string, url: string, init?: RequestInit): Promise<void> => {
    answers[route] = await jsonOf(await fetch(url, init), route);
  };
  const keys = encodeURIComponent(SMOKE_1);

  await read("auth", `${origin}/api/auth`);
  // The restored session, then its review read (served from the saved copy, then refreshed).
  await read("session (restored)", `${pr}/session`);
  await read("review", `${pr}/review`);
  // The merge box: served only where the provider merges, so its answer is kept only there.
  const merge = await fetch(`${pr}/merge`);
  if (merge.status === 200) answers.merge = await merge.json();
  else assert.equal(merge.status, 404);
  await read("status", `${pr}/status`);
  const poller = pollerOf(server);
  assert.ok(poller);
  await poller.pollNow({ owner: "octo", repo: "smoke", number: 1 });
  await settle();
  await gh.idle();
  await read("activity", `${origin}/api/activity?prs=${keys}`);
  await read("identity", `${origin}/api/prs/identity?prs=${keys}`);
  await read("browse", `${origin}/api/prs/browse`);
  await read("search", `${origin}/api/prs/search?q=smoke`);
  await read("recent", `${origin}/api/prs/recent`);
  // Annotations: a route the provider may not have (404 there), so its answer is kept only
  // where it is served.
  const annotations = await fetch(`${pr}/annotations?scope=head`);
  if (annotations.status === 200) answers.annotations = await annotations.json();
  else assert.equal(annotations.status, 404);
  await read("refresh", `${pr}/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: "{}",
  });
  await read("review (refreshed)", `${pr}/review`);
  await read("session (rebuilt)", `${pr}/session`);
  await settle();
  await gh.idle();
  answers.events = events.events.map((event) => ({ name: event.name, data: event.data }));
  return {
    answers,
    requests: gh
      .requests()
      .map((request) => `${request.method} ${request.path} ${queryOf(request)}`),
  };
};

/**
 * A test column declaring exactly `on` true, for every host: the controls, independent of what
 * any provider's own column declares.
 */
const declaring =
  (on: Iterable<ProviderCapability>): CapabilitySource =>
  () => ({
    ...NO_CAPABILITIES,
    ...Object.fromEntries([...on].map((name) => [name, true])),
  });

/** A test column declaring every capability the sweep fills true, except `off`. */
const allBut = (...off: ProviderCapability[]): CapabilitySource =>
  declaring([...EVERY_FIELD].filter((name) => !off.includes(name)));

void test(
  "with nothing supported, no answer carries a capability's data, readiness is the empty data's, and no disabled read is made",
  { timeout: 60_000 },
  async (t) => {
    const off = await sweep(t, NOTHING, EVERY_FIELD);
    assert.deepEqual(tracesIn(off.answers), []);
    const control = await sweep(t, declaring(NO_FIELD), NO_FIELD);
    assert.deepEqual(readinessOf(off.answers), readinessOf(control.answers));
    assert.deepEqual(
      off.requests.filter((request) => DISABLED_READS.some((needle) => request.includes(needle))),
      [],
    );
  },
);

void test(
  "the sweep sees each capability's data where it is supported",
  { timeout: 60_000 },
  async (t) => {
    const on = await sweep(t, declaring(EVERY_FIELD), EVERY_FIELD);
    const capabilityOf = (trace: string): string => trace.slice(0, trace.indexOf(":"));
    const traced = new Set(tracesIn(on.answers).map(capabilityOf));
    // Update branch is offered only to a PR neither queued nor stacked: its own run, in the
    // merge box it refines.
    const updatable = await sweep(
      t,
      declaring(["merge", "updateFromBase"]),
      new Set(["updateFromBase"]),
    );
    for (const trace of tracesIn(updatable.answers)) traced.add(capabilityOf(trace));
    assert.deepEqual(
      [...traced].toSorted((a, b) => a.localeCompare(b)),
      Object.keys(FORBIDDEN).toSorted((a, b) => a.localeCompare(b)),
    );
    // Every disabled read is one the same server makes where its capability is on.
    const made = DISABLED_READS.filter((needle) =>
      on.requests.some((request) => request.includes(needle)),
    );
    assert.deepEqual(made, DISABLED_READS);
  },
);

// One capability off at a time, the rest on: each disabled family is narrowed in the data the
// enabled ones read too (a stack's layers, a row's readiness, a thread's comments).
for (const capability of Object.keys(FORBIDDEN)) {
  void test(
    `with only ${capability} unsupported, no answer carries its data and readiness is its empty data's`,
    { timeout: 60_000 },
    async (t) => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- FORBIDDEN's own keys
      const off = await sweep(t, allBut(capability as ProviderCapability), EVERY_FIELD);
      assert.deepEqual(tracesIn(off.answers, [capability]), []);
      const rest = new Set([...EVERY_FIELD].filter((name) => name !== capability));
      const control = await sweep(t, declaring(rest), rest);
      assert.deepEqual(readinessOf(off.answers), readinessOf(control.answers));
    },
  );
}

/* ---------------------------------------------------------------- one finding each */

// oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-unsafe-member-access -- the server's own JSON, read by path

void test(
  "a draft PR the provider cannot mark draft is ready to merge in the dashboard and the poll",
  { timeout: 60_000 },
  async (t) => {
    const { answers } = await sweep(t, allBut("draftState"), new Set(["draftState"]));
    const browse = answers.browse as { rows: { isDraft: boolean; readyToMerge?: boolean }[] };
    assert.deepEqual(
      browse.rows.map((row) => [row.isDraft, row.readyToMerge]),
      [[false, true]],
    );
    const activity = answers.activity as Record<
      string,
      { isDraft?: boolean; readyToMerge?: boolean }
    >;
    assert.deepEqual([activity[SMOKE_1]?.isDraft, activity[SMOKE_1]?.readyToMerge], [false, true]);
    const identity = answers.identity as { identities: Record<string, { isDraft?: boolean }> };
    assert.equal(identity.identities[SMOKE_1]?.isDraft, false);
  },
);

void test(
  "a stack's layers are read without drafts or queue entries where the provider has neither",
  { timeout: 60_000 },
  async (t) => {
    const { answers } = await sweep(
      t,
      allBut("draftState", "mergeQueue"),
      new Set(["nativeStacks", "draftState", "mergeQueue"]),
    );
    const { box } = answers.merge as {
      box: { stack: { blockedBy: unknown[] } | null; stackRebase: unknown };
    };
    // No layer below blocks as a draft (the last of them on the stack's second page), and no
    // layer's queue entry keeps the stack from being rebased.
    assert.deepEqual(box.stack?.blockedBy, []);
    assert.notEqual(box.stackRebase, null);
    const identity = answers.identity as {
      identities: Record<string, { stack?: { layers?: { isDraft?: boolean }[] } }>;
    };
    assert.deepEqual(
      identity.identities[SMOKE_1]?.stack?.layers?.map((layer) => layer.isDraft),
      [false, false, false, false],
    );
  },
);

void test(
  "a restored session's PR is read as the provider supports it now",
  { timeout: 60_000 },
  async (t) => {
    const { answers } = await sweep(t, allBut("draftState"), new Set(["draftState"]));
    const restored = answers["session (restored)"] as { pr: { isDraft: boolean } };
    assert.equal(restored.pr.isDraft, false);
    // The poll's baseline is the restored PR: no draft-to-ready change is announced.
    const events = answers.events as { name: string; data: unknown }[];
    assert.deepEqual(
      events.filter((event) => JSON.stringify(event.data).includes("draft")),
      [],
    );
  },
);

void test(
  "the review read carries no reactions or draft events where the provider has neither",
  { timeout: 60_000 },
  async (t) => {
    const { answers } = await sweep(
      t,
      allBut("reactions", "draftState"),
      new Set(["reactions", "draftState"]),
    );
    for (const route of ["review", "review (refreshed)"]) {
      const review = answers[route] as {
        threads: { comments: { reactions: unknown[] }[] }[];
        conversation: { reactions: unknown[] }[];
        timeline: { type: string }[];
      };
      assert.deepEqual(
        review.threads.flatMap((thread) => thread.comments.map((entry) => entry.reactions)),
        [[]],
        route,
      );
      assert.deepEqual(
        review.conversation.map((entry) => entry.reactions),
        [[]],
        route,
      );
      assert.deepEqual(
        review.timeline.map((event) => event.type),
        [],
        route,
      );
    }
  },
);
