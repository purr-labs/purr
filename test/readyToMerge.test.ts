import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReviewStatePayload } from "@purr/api-types";

import { createPoller } from "../src/poller.ts";
import type { PrStatus } from "../src/poller/types.ts";
import {
  areLowerStackLayersReady,
  isSinglePrReadyToMerge,
  type ReadyToMergeFacts,
} from "../src/readyToMerge.ts";
import { pollObservationFrom } from "../src/providers/github/status.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { signedInAccount } from "./helpers/signedInAccount.ts";

const readyFacts = (overrides: Partial<ReadyToMergeFacts> = {}): ReadyToMergeFacts => ({
  state: "OPEN",
  isDraft: false,
  inMergeQueue: false,
  autoMergeEnabled: false,
  mergeStateStatus: "CLEAN",
  mergeable: "MERGEABLE",
  reviewDecision: "APPROVED",
  hasChangesRequestedReview: false,
  checks: "success",
  ...overrides,
});

const makeReview = (overrides: Partial<ReviewStatePayload> = {}): ReviewStatePayload => ({
  decision: "approved",
  githubDecision: "APPROVED",
  reviewRequired: false,
  approvedBy: ["alice"],
  changesRequestedBy: [],
  commentedBy: [],
  dismissed: [],
  awaiting: [],
  latest: {
    login: "alice",
    state: "APPROVED",
    submittedAt: "2026-11-01T00:00:00Z",
    stale: false,
  },
  reviewers: [
    {
      login: "alice",
      state: "APPROVED",
      reviewedCommitOid: "head-1",
      stale: false,
      submittedAt: "2026-11-01T00:00:00Z",
    },
  ],
  ...overrides,
});

const readyStatus = (overrides: Partial<PrStatus> = {}): PrStatus => ({
  headOid: "head-1",
  updatedAt: "2026-11-01T00:00:00Z",
  prState: "OPEN",
  isDraft: false,
  checks: { overall: "success", checks: [] },
  review: makeReview(),
  mergeStateStatus: "CLEAN",
  mergeable: "MERGEABLE",
  baseRefName: "main",
  ...overrides,
});

const makeSearchNode = (
  number: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  __typename: "PullRequest",
  number,
  title: `PR ${number}`,
  isDraft: false,
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  headRefName: `feat-${number}`,
  baseRefName: "main",
  reviewDecision: null,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  mergeQueueEntry: null,
  autoMergeRequest: null,
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  author: { login: "octo" },
  repository: { nameWithOwner: "octo/purr" },
  comments: { totalCount: 0 },
  labels: { nodes: [] },
  reviewRequests: { nodes: [] },
  latestReviews: { nodes: [] },
  commits: {
    nodes: [
      {
        commit: {
          committedDate: "2026-11-01T00:00:00Z",
          statusCheckRollup: { state: "SUCCESS" },
        },
      },
    ],
  },
  stackEntry: null,
  stack: null,
  ...overrides,
});

void test("isSinglePrReadyToMerge follows repo rules across draft, standalone, protected, unprotected, queue, and auto-merge PRs", () => {
  // Protected clean PR (CLEAN or HAS_HOOKS) -> ready
  assert.equal(isSinglePrReadyToMerge(readyFacts()), true);
  assert.equal(isSinglePrReadyToMerge(readyFacts({ mergeStateStatus: "HAS_HOOKS" })), true);

  // Unprotected or 0-required-approval ruleset PR (reviewDecision: null, 0 reviews, CLEAN, checks success/none) -> ready
  assert.equal(
    isSinglePrReadyToMerge(readyFacts({ reviewDecision: null, checks: "success" })),
    true,
  );
  assert.equal(isSinglePrReadyToMerge(readyFacts({ reviewDecision: null, checks: "none" })), true);

  // Unprotected repo with active CHANGES_REQUESTED review -> blocked even if mergeStateStatus is CLEAN
  assert.equal(
    isSinglePrReadyToMerge(readyFacts({ reviewDecision: null, hasChangesRequestedReview: true })),
    false,
  );

  // Protected repo with REVIEW_REQUIRED or CHANGES_REQUESTED -> blocked
  assert.equal(isSinglePrReadyToMerge(readyFacts({ reviewDecision: "REVIEW_REQUIRED" })), false);
  assert.equal(isSinglePrReadyToMerge(readyFacts({ reviewDecision: "CHANGES_REQUESTED" })), false);

  // Running or failing checks -> blocked even if mergeStateStatus is CLEAN (non-required pending CI)
  assert.equal(isSinglePrReadyToMerge(readyFacts({ checks: "running" })), false);
  assert.equal(isSinglePrReadyToMerge(readyFacts({ checks: "failure" })), false);

  // Merge queue or auto-merge already active -> not waiting for manual merge
  assert.equal(isSinglePrReadyToMerge(readyFacts({ inMergeQueue: true })), false);
  assert.equal(isSinglePrReadyToMerge(readyFacts({ autoMergeEnabled: true })), false);

  // Non-clean mergeStateStatus (including UNSTABLE, BLOCKED, BEHIND, DIRTY, UNKNOWN, null, undefined) -> false
  for (const mergeStateStatus of [
    "UNSTABLE",
    "BLOCKED",
    "BEHIND",
    "DIRTY",
    "UNKNOWN",
    null,
    undefined,
  ] as const) {
    assert.equal(isSinglePrReadyToMerge(readyFacts({ mergeStateStatus })), false);
  }
  assert.equal(isSinglePrReadyToMerge(readyFacts({ mergeable: "CONFLICTING" })), false);

  // Draft (even when unprotected branch reports CLEAN), closed, or merged -> false
  assert.equal(isSinglePrReadyToMerge(readyFacts({ isDraft: true })), false);
  assert.equal(isSinglePrReadyToMerge(readyFacts({ state: "CLOSED" })), false);
  assert.equal(isSinglePrReadyToMerge(readyFacts({ state: "MERGED" })), false);
});

void test("areLowerStackLayersReady fails closed on unknown lower layers and checks merged, clean, queued, and live sibling overrides", () => {
  const stackPos2 = { number: 1, size: 2, position: 2, baseRefName: "main" };

  // Header-only PrStackSummary at position > 1 with unknown lower layers (still targeting layer-1) -> fails closed!
  assert.equal(
    areLowerStackLayersReady({
      stack: stackPos2,
      baseRefName: "feat/layer-1",
    }),
    false,
  );

  // Header-only PrStackSummary already retargeted onto trunk (all lower layers merged) -> ready!
  assert.equal(
    areLowerStackLayersReady({
      stack: stackPos2,
      baseRefName: "main",
    }),
    true,
  );

  // Explicit stackLayers with missing/hidden lower layer (length < position - 1) -> fails closed!
  assert.equal(
    areLowerStackLayersReady({
      stack: { ...stackPos2, size: 3, position: 3 },
      stackLayers: [
        {
          number: 10,
          position: 1,
          state: "OPEN",
          isDraft: false,
          mergeStateStatus: "CLEAN",
        },
      ],
    }),
    false,
  );

  // Merged lower layer or clean open lower layer -> ready
  assert.equal(
    areLowerStackLayersReady({
      stack: stackPos2,
      stackLayers: [
        {
          number: 10,
          position: 1,
          state: "MERGED",
          isDraft: false,
          mergeStateStatus: null,
        },
      ],
    }),
    true,
  );
  assert.equal(
    areLowerStackLayersReady({
      stack: stackPos2,
      stackLayers: [
        {
          number: 10,
          position: 1,
          state: "OPEN",
          isDraft: false,
          mergeStateStatus: "CLEAN",
        },
      ],
    }),
    true,
  );

  // Lower layer blocked, draft, closed, in merge queue, or auto-merge enabled -> blocked
  for (const mergeStateStatus of ["BLOCKED", "BEHIND", "DIRTY", "UNSTABLE", null] as const) {
    assert.equal(
      areLowerStackLayersReady({
        stack: stackPos2,
        stackLayers: [
          {
            number: 10,
            position: 1,
            state: "OPEN",
            isDraft: false,
            mergeStateStatus,
          },
        ],
      }),
      false,
    );
  }
  assert.equal(
    areLowerStackLayersReady({
      stack: stackPos2,
      stackLayers: [
        {
          number: 10,
          position: 1,
          state: "OPEN",
          isDraft: false,
          mergeStateStatus: "CLEAN",
          inMergeQueue: true,
        },
      ],
    }),
    false,
  );
});

void test("poller synchronizes readyToMerge across status, identity, stacks, and live queueObserver snapshots", async () => {
  const solo = { owner: "octo", repo: "purr", number: 5 };
  const layer1 = { owner: "octo", repo: "purr", number: 10 };
  const layer2 = { owner: "octo", repo: "purr", number: 11 };
  const bgTab = { owner: "octo", repo: "purr", number: 99 };

  let nowMs = 1_000_000;
  let queuedEntry: {
    entryId: string;
    position: number | null;
    state: string | null;
    enqueuedAt: string | null;
    estimatedTimeToMerge: number | null;
  } | null = null;

  const poller = createPoller({
    account: signedInAccount,
    now: () => nowMs,
    fetchStatus: async () => readyStatus(),
    fetchIdentitiesDetailed: async () => ({
      byKey: {
        "octo/purr#99": {
          kind: "ok",
          identity: {
            title: "Background PR",
            headRefOid: "bg-head",
            state: "OPEN",
            isDraft: false,
            selfReady: true,
            asOf: "2026-11-01T00:00:00Z",
          },
        },
      },
    }),
    fetchQueueStatus: async (refs) => {
      const map = new Map();
      for (const r of refs) {
        if (r.number === 5) {
          map.set("octo/purr#5", {
            baseRefName: "main",
            stackBaseRefName: null,
            queue: queuedEntry,
            autoMerge: null,
          });
        }
      }
      return map;
    },
    intervalMs: 60_000,
  });

  try {
    // 1. Never-opened background tab observed via identityTier gets readyToMerge: true
    await poller.identityTier.ensure([bgTab], "route");
    assert.equal(poller.activity(bgTab).readyToMerge, true);

    // 2. Two-reviewer PR (1 stale approval + 1 fresh approval + remaining CODEOWNERS request) is ready when GitHub says CLEAN
    poller.track(
      solo,
      readyStatus({
        review: makeReview({
          awaiting: ["team:codeowners"],
          reviewers: [
            {
              login: "bob",
              state: "APPROVED",
              reviewedCommitOid: "old-head",
              stale: true,
              submittedAt: "2026-10-31T00:00:00Z",
            },
            {
              login: "alice",
              state: "APPROVED",
              reviewedCommitOid: "head-1",
              stale: false,
              submittedAt: "2026-11-01T00:00:00Z",
            },
          ],
        }),
      }),
    );
    assert.equal(poller.activity(solo).readyToMerge, true);
    assert.equal(poller.checks(solo).readyToMerge, true);

    // 3. Enqueueing via queueObserver immediately clears readyToMerge before next status poll
    nowMs += 1_000;
    queuedEntry = {
      entryId: "MQE_1",
      position: 1,
      state: "QUEUED",
      enqueuedAt: "2026-11-01T00:00:01Z",
      estimatedTimeToMerge: 60,
    };
    poller.noteActivity(solo);
    poller.touch({ owner: "octo", repo: "purr", number: 6 }, readyStatus());
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(poller.activity(solo).readyToMerge, undefined);
    assert.equal(poller.checks(solo).readyToMerge, undefined);

    // 4. Stack blind spot guard: tracking layer 2 alone with header-only PrStackSummary (targeting layer-1) fails closed
    poller.track(
      layer2,
      readyStatus({
        baseRefName: "feat/layer-1",
        stack: { number: 1, size: 2, position: 2, baseRefName: "main" },
      }),
    );
    assert.equal(poller.activity(layer2).readyToMerge, undefined);
    assert.equal(poller.checks(layer2).readyToMerge, undefined);

    // 5. Tracking layer 1 failing still blocks layer 2; fixing layer 1 unblocks both!
    poller.track(
      layer1,
      readyStatus({
        checks: { overall: "failure", checks: [] },
        stack: { number: 1, size: 2, position: 1, baseRefName: "main" },
      }),
    );
    assert.equal(poller.activity(layer1).readyToMerge, undefined);
    assert.equal(poller.activity(layer2).readyToMerge, undefined);

    nowMs += 1_000;
    const obs = poller.beginObservation(layer1);
    await poller.acknowledgeOwnUpdate(
      obs,
      readyStatus({
        updatedAt: "2026-11-01T00:01:00Z",
        stack: { number: 1, size: 2, position: 1, baseRefName: "main" },
      }),
    );
    assert.equal(poller.activity(layer1).readyToMerge, true);
    assert.equal(poller.activity(layer2).readyToMerge, true);
    assert.equal(poller.checks(layer2).readyToMerge, true);

    // 6. Newer identity observation on layer 2 with stale stackLayers (layer 1 BLOCKED at t2),
    // followed by live status update on layer 1 at t3 -> layer 2 reflects layer 1's live readiness immediately!
    nowMs += 1_000;
    const idL2 = poller.beginObservation(layer2);
    poller.observe(idL2, "identity", {
      kind: "ok",
      value: {
        title: "Layer 2",
        headRefOid: "head-l2",
        baseRefName: "feat/layer-1",
        state: "OPEN",
        isDraft: false,
        selfReady: true,
        stack: {
          number: 1,
          size: 2,
          position: 2,
          baseRefName: "main",
          layers: [
            {
              number: 10,
              position: 1,
              title: "Layer 1",
              state: "OPEN",
              isDraft: false,
              headRefName: "feat/layer-1",
            },
          ],
        },
        stackLayers: [
          {
            number: 10,
            position: 1,
            state: "OPEN",
            isDraft: false,
            mergeStateStatus: "BLOCKED",
          },
        ],
        asOf: "2026-11-01T00:02:00Z",
      },
    });
    assert.equal(poller.activity(layer2).readyToMerge, undefined);

    nowMs += 1_000;
    const obsL1Clean = poller.beginObservation(layer1);
    await poller.acknowledgeOwnUpdate(
      obsL1Clean,
      readyStatus({
        updatedAt: "2026-11-01T00:03:00Z",
        stack: { number: 1, size: 2, position: 1, baseRefName: "main" },
      }),
    );
    assert.equal(poller.activity(layer2).readyToMerge, true);
  } finally {
    poller.stop();
  }
});

void test("wire mappers (pullRequestIdentitiesDetailed, pullRequestStatusFor, and searchPrs) derive readyToMerge consistently across PR types", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  const headOid = "1111111111111111111111111111111111111111";
  const baseIdentityAlias = {
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    updatedAt: "2026-11-01T00:00:00Z",
    headRefName: "feat/ready",
    baseRefName: "main",
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    mergeQueueEntry: null,
    autoMergeRequest: null,
    reviewDecision: null,
    author: { login: "octo", __typename: "User" },
    latestReviews: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    stackEntry: null,
    stack: null,
  };

  gh.respondWhen(
    "PrIdentityFields",
    JSON.stringify({
      data: {
        // p0: solo unprotected PR (0 reviews, CLEAN, SUCCESS) -> selfReady: true
        p0: { pullRequest: { ...baseIdentityAlias, title: "Solo clean PR" } },
        // p1: unprotected PR with CHANGES_REQUESTED -> selfReady absent
        p1: {
          pullRequest: {
            ...baseIdentityAlias,
            title: "Changes requested PR",
            latestReviews: { nodes: [{ state: "CHANGES_REQUESTED" }] },
          },
        },
        // p2: already in merge queue -> selfReady absent
        p2: {
          pullRequest: {
            ...baseIdentityAlias,
            title: "Queued PR",
            mergeQueueEntry: { id: "MQE_1" },
          },
        },
        // p3: stack layer 2 whose unopened layer 1 is BLOCKED -> stackLayers blocks in poller
        p3: {
          pullRequest: {
            ...baseIdentityAlias,
            title: "Stacked PR blocked below",
            baseRefName: "l1",
            stackEntry: { position: 2 },
            stack: {
              number: 42,
              size: 2,
              baseRefName: "main",
              entries: {
                nodes: [
                  {
                    position: 1,
                    pullRequest: {
                      number: 10,
                      title: "Layer 1",
                      state: "OPEN",
                      isDraft: false,
                      headRefName: "l1",
                      mergeStateStatus: "BLOCKED",
                      mergeQueueEntry: null,
                      autoMergeRequest: null,
                    },
                  },
                  {
                    position: 2,
                    pullRequest: {
                      number: 11,
                      title: "Layer 2",
                      state: "OPEN",
                      isDraft: false,
                      headRefName: "l2",
                      mergeStateStatus: "CLEAN",
                      mergeQueueEntry: null,
                      autoMergeRequest: null,
                    },
                  },
                ],
              },
            },
          },
        },
        rateLimit: { cost: 1, remaining: 4990, resetAt: "2026-11-01T01:00:00Z" },
      },
    }),
  );

  const idRes = await gh.github.pullRequestIdentitiesDetailed(
    [
      { owner: "octo", repo: "purr", number: 1 },
      { owner: "octo", repo: "purr", number: 2 },
      { owner: "octo", repo: "purr", number: 3 },
      { owner: "octo", repo: "purr", number: 11 },
    ],
    PROVIDER_COLUMNS.github,
  );

  const p0 = idRes.byKey["octo/purr#1"];
  const p1 = idRes.byKey["octo/purr#2"];
  const p2 = idRes.byKey["octo/purr#3"];
  const p3 = idRes.byKey["octo/purr#11"];
  assert.equal(p0?.kind === "ok" ? p0.identity.selfReady : undefined, true);
  assert.equal(p1?.kind === "ok" ? p1.identity.selfReady : undefined, undefined);
  assert.equal(p2?.kind === "ok" ? p2.identity.selfReady : undefined, undefined);
  assert.equal(p3?.kind === "ok" ? p3.identity.selfReady : undefined, true);
  assert.equal(
    p3?.kind === "ok"
      ? areLowerStackLayersReady({
          stack: p3.identity.stack,
          stackLayers: p3.identity.stackLayers,
        })
      : true,
    false,
  );

  // pullRequestStatusFor -> pollObservationFrom carries stackLayers + inMergeQueue cleanly
  gh.respondWhen(
    "PurrPullRequestStatus",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_20",
            number: 20,
            headRefOid: headOid,
            updatedAt: "2026-11-01T00:00:00Z",
            title: "Stack top",
            state: "OPEN",
            isDraft: false,
            baseRefName: "l1",
            reviewDecision: "APPROVED",
            mergeStateStatus: "CLEAN",
            mergeable: "MERGEABLE",
            isInMergeQueue: false,
            autoMergeRequest: null,
            stackEntry: { position: 2 },
            stack: {
              number: 7,
              size: 2,
              baseRefName: "main",
              entries: {
                nodes: [
                  {
                    position: 1,
                    pullRequest: {
                      number: 19,
                      title: "Draft base",
                      state: "OPEN",
                      isDraft: true,
                      headRefName: "l1",
                      mergeStateStatus: "CLEAN",
                      isInMergeQueue: false,
                      autoMergeRequest: null,
                    },
                  },
                ],
              },
            },
          },
        },
      },
    }),
  );
  const rawStatus = await gh.github.pullRequestStatusFor("octo/purr", 20, {
    capabilities: PROVIDER_COLUMNS.github,
  });
  const mappedObs = pollObservationFrom(rawStatus, PROVIDER_COLUMNS.github);
  assert.equal(
    areLowerStackLayersReady({
      stack: mappedObs.stack,
      stackLayers: mappedObs.stackLayers,
      baseRefName: mappedObs.baseRefName,
    }),
    false,
  );

  // searchPrs -> BrowsePrRow.readyToMerge across standalone, queued, and stacked rows
  gh.respondWhen(
    "search(query:$q",
    JSON.stringify({
      data: {
        search: {
          issueCount: 6,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            // #1: Solo unprotected clean PR -> readyToMerge: true
            makeSearchNode(1),
            // #2: Already in merge queue -> readyToMerge: undefined
            makeSearchNode(2, { mergeQueueEntry: { id: "MQE_2" } }),
            // #3: Stack #50 layer 1 (draft) + #4: Stack #50 layer 2 (clean against l1) -> both blocked!
            makeSearchNode(3, {
              isDraft: true,
              headRefName: "s50-l1",
              baseRefName: "main",
              stackEntry: { position: 1 },
              stack: { number: 50, size: 2, baseRefName: "main" },
            }),
            makeSearchNode(4, {
              headRefName: "s50-l2",
              baseRefName: "s50-l1",
              stackEntry: { position: 2 },
              stack: { number: 50, size: 2, baseRefName: "main" },
            }),
            // #5: Stack #60 layer 2 already retargeted onto main (layer 1 merged) -> readyToMerge: true!
            makeSearchNode(5, {
              headRefName: "s60-l2",
              baseRefName: "main",
              stackEntry: { position: 2 },
              stack: { number: 60, size: 2, baseRefName: "main" },
            }),
            // #6: Stack #70 layer 1 (clean) + #7: Stack #70 layer 2 (clean against s70-l1) -> both ready!
            makeSearchNode(6, {
              headRefName: "s70-l1",
              baseRefName: "main",
              stackEntry: { position: 1 },
              stack: { number: 70, size: 2, baseRefName: "main" },
            }),
            makeSearchNode(7, {
              headRefName: "s70-l2",
              baseRefName: "s70-l1",
              stackEntry: { position: 2 },
              stack: { number: 70, size: 2, baseRefName: "main" },
            }),
            // #8: Auto-merge enabled -> readyToMerge absent, autoMergeEnabled: true
            makeSearchNode(8, { autoMergeRequest: { enabledAt: "2026-11-01T00:00:00Z" } }),
          ],
        },
        rateLimit: { cost: 1, remaining: 4989, resetAt: "2026-11-01T01:00:00Z" },
      },
    }),
  );

  const searchRes = await gh.github.searchPrs(
    { scope: { kind: "global" } },
    PROVIDER_COLUMNS.github,
  );
  const rowMap = new Map(searchRes.rows.map((r) => [r.number, r]));
  const byNumber = new Map(searchRes.rows.map((r) => [r.number, r.readyToMerge]));
  assert.equal(byNumber.get(1), true);
  assert.equal(byNumber.get(2), undefined);
  assert.equal(rowMap.get(2)?.inMergeQueue, true);
  assert.equal(byNumber.get(3), undefined);
  assert.equal(byNumber.get(4), undefined);
  assert.equal(byNumber.get(5), true);
  assert.equal(byNumber.get(6), true);
  assert.equal(byNumber.get(7), true);
  assert.equal(byNumber.get(8), undefined);
  assert.equal(rowMap.get(8)?.autoMergeEnabled, true);
});
