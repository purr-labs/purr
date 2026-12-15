import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  ConversationCommentPayload,
  ReviewCommentPayload,
  ReviewPayload,
  ReviewThreadPayload,
  TimelineEventPayload,
  TimelineReviewEvent,
} from "@purr/api-types";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { composeReviewPayload, splitReviewPayload } from "../src/prLayers.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

function comment(id: string, extra: Partial<ReviewCommentPayload> = {}): ReviewCommentPayload {
  return {
    id,
    databaseId: 1,
    author: "ann",
    body: `body ${id}`,
    createdAt: "2026-01-01T00:00:00Z",
    pending: false,
    viewerCanUpdate: true,
    viewerCanDelete: false,
    url: `https://example.test/${id}`,
    reactions: [
      { content: "THUMBS_UP", count: 2, viewerHasReacted: true },
      { content: "HEART", count: 1, viewerHasReacted: false },
    ],
    ...extra,
  };
}

function thread(id: string, comments: ReviewCommentPayload[]): ReviewThreadPayload {
  return {
    id,
    path: "a.ts",
    subjectType: "LINE",
    line: 3,
    startLine: null,
    originalLine: 3,
    originalStartLine: null,
    originalCommit: "abc",
    commit: "abc",
    diffHunk: "@@",
    side: "RIGHT",
    startSide: null,
    isResolved: false,
    isOutdated: false,
    viewerCanResolve: true,
    viewerCanUnresolve: false,
    comments,
    commentsTruncated: false,
  };
}

function conversation(id: string, extra: Partial<ConversationCommentPayload> = {}) {
  return {
    id,
    databaseId: 9,
    author: "bob",
    body: "hi",
    createdAt: "2026-01-02T00:00:00Z",
    url: null,
    viewerCanUpdate: false,
    viewerCanDelete: true,
    reactions: [{ content: "EYES", count: 3, viewerHasReacted: true }],
    ...extra,
  } satisfies ConversationCommentPayload;
}

/** A timeline review event in the producer's key order (`viewerCanUpdate` last, optional). */
function review(id: string, extra: Partial<TimelineReviewEvent> = {}): TimelineReviewEvent {
  return {
    type: "review",
    id,
    at: "2026-01-03T00:00:00Z",
    actor: "ann",
    actorIsBot: false,
    actorUrl: "https://github.com/ann",
    state: "COMMENTED",
    body: `review ${id}`,
    url: null,
    commentCount: 1,
    ...extra,
  };
}

function timeline(): TimelineEventPayload[] {
  return [
    review("PRR_A", { viewerCanUpdate: true }),
    { type: "closed", id: "CE_1", at: "2026-01-04T00:00:00Z", actor: "bob" },
    review("PRR_B"),
    review("PRR_C", { viewerCanUpdate: false }),
  ];
}

function payload(overrides: Partial<ReviewPayload> = {}): ReviewPayload {
  return {
    pending: null,
    threads: [thread("T1", [comment("A")])],
    conversation: [conversation("C1")],
    timeline: timeline(),
    ...overrides,
  };
}

function roundTrip(input: ReviewPayload) {
  const { shared, viewer } = splitReviewPayload(input);
  const out = composeReviewPayload(shared, viewer);
  assert.deepStrictEqual(out, input);
  assert.equal(JSON.stringify(out), JSON.stringify(input));
  return { shared, viewer, out };
}

void test("round-trips a payload with no viewer-only content", () => {
  const { shared } = roundTrip(payload());
  const text = JSON.stringify(shared);
  assert.ok(!text.includes("viewerCan"));
  assert.ok(!text.includes("viewerHasReacted"));
});

void test("pending comments keep their position", () => {
  const input = payload({
    threads: [
      thread("T1", [
        comment("A"),
        comment("P1", { pending: true }),
        comment("B"),
        comment("P2", { pending: true }),
      ]),
    ],
  });
  const { shared, out } = roundTrip(input);
  assert.deepStrictEqual(
    shared.threads[0]!.comments.map((c) => c.id),
    ["A", "B"],
  );
  assert.deepStrictEqual(
    out.threads[0]!.comments.map((c) => c.id),
    ["A", "P1", "B", "P2"],
  );
});

void test("a pending-only thread is viewer-only", () => {
  const input = payload({
    threads: [
      thread("T1", [comment("A")]),
      thread("Tpending", [comment("P", { pending: true })]),
      thread("T2", [comment("B")]),
    ],
  });
  const { shared, out } = roundTrip(input);
  assert.deepStrictEqual(
    shared.threads.map((t) => t.id),
    ["T1", "T2"],
  );
  assert.deepStrictEqual(
    out.threads.map((t) => t.id),
    ["T1", "Tpending", "T2"],
  );
});

void test("local outbox comments are viewer-only", () => {
  const input = payload({
    threads: [thread("T1", [comment("A"), comment("local:1", { local: true, syncError: "x" })])],
    conversation: [conversation("C1"), conversation("local:2", { local: true })],
  });
  const { shared } = roundTrip(input);
  const text = JSON.stringify(shared);
  assert.ok(!text.includes("local:1"));
  assert.ok(!text.includes("local:2"));
});

void test("timeline review events keep viewerCanUpdate in the viewer layer only", () => {
  const { shared, viewer, out } = roundTrip(payload());
  assert.ok(!JSON.stringify(shared.timeline).includes("viewerCan"));
  assert.equal(viewer.facts["PRR_A"]?.viewerCanUpdate, true);
  assert.equal(viewer.facts["PRR_C"]?.viewerCanUpdate, false);
  assert.ok(!("PRR_B" in viewer.facts), "an absent field leaves no fact");
  assert.ok(!("viewerCanUpdate" in out.timeline[2]!), "absent stays absent");
});

void test("meta keys stay absent", () => {
  const input = payload();
  const { out } = roundTrip(input);
  assert.deepStrictEqual(Object.keys(out), Object.keys(input));
});

void test("meta keys are carried through", () => {
  const base = payload();
  roundTrip({
    stamp: { epoch: 1, revision: 2 },
    receipt: { committed: 3, ack: { epoch: 1, revision: 1 }, queued: true },
    pending: base.pending,
    threads: base.threads,
    conversation: base.conversation,
    timeline: base.timeline,
    offline: true,
    timelineError: "boom",
    heldOutbox: [{ owner: null, count: 1, entryIds: ["x"] }],
  });
});

void test("keeps the top-level key order of an adopted read", () => {
  // `readAndAdoptReviewPayload` in src/server.ts stores `{ ...read, stamp }`:
  // the stamp follows the read's own keys.
  const read = payload({ timelineError: "boom" });
  roundTrip({ ...read, stamp: { epoch: 1, revision: 2 } });
});

void test("pending review is viewer-only", () => {
  const { shared, viewer } = roundTrip(payload({ pending: { id: "PRR_1", body: "b" } }));
  assert.ok(!("pending" in shared));
  assert.deepStrictEqual(viewer.pending, { id: "PRR_1", body: "b" });
});

void test("shared part is the same for two viewers", () => {
  const first = payload();
  const second = payload({
    pending: { id: "PRR_2", body: "other" },
    threads: [
      thread("T1", [
        comment("A", {
          viewerCanUpdate: false,
          viewerCanDelete: true,
          reactions: [
            { content: "THUMBS_UP", count: 2, viewerHasReacted: false },
            { content: "HEART", count: 1, viewerHasReacted: true },
          ],
        }),
        comment("P", { pending: true }),
      ]),
    ],
    conversation: [conversation("C1", { viewerCanUpdate: true, viewerCanDelete: false })],
  });
  second.threads[0]!.viewerCanResolve = false;
  second.timeline = [
    review("PRR_A", { viewerCanUpdate: false }),
    { type: "closed", id: "CE_1", at: "2026-01-04T00:00:00Z", actor: "bob" },
    review("PRR_B", { viewerCanUpdate: true }),
    review("PRR_C"),
  ];
  assert.deepStrictEqual(splitReviewPayload(first).shared, splitReviewPayload(second).shared);
});

const wireReviewComment = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  databaseId: 7,
  body: `body ${id}`,
  createdAt: "2026-08-31T00:00:00Z",
  url: `https://github.com/octo/widgets/pull/7#discussion_${id}`,
  state: "SUBMITTED",
  viewerCanUpdate: true,
  viewerCanDelete: false,
  author: { login: "ann", __typename: "User", url: "https://github.com/ann" },
  originalCommit: { oid: "9869df6000000000000000000000000000000000" },
  commit: { oid: "a1b2c3d000000000000000000000000000000000" },
  diffHunk: "@@ -1 +1 @@",
  reactionGroups: [
    { content: "ROCKET", viewerHasReacted: true, reactors: { totalCount: 2 } },
    { content: "HEART", viewerHasReacted: false, reactors: { totalCount: 1 } },
  ],
  ...extra,
});

const wireThread = (id: string, comments: Record<string, unknown>[]) => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "src/a.ts",
  subjectType: "LINE",
  line: 14,
  startLine: 10,
  originalLine: 14,
  originalStartLine: 10,
  diffSide: "RIGHT",
  startDiffSide: "RIGHT",
  viewerCanResolve: true,
  viewerCanUnresolve: false,
  comments: { nodes: comments, pageInfo: { hasNextPage: false, endCursor: null } },
});

const pageOf = (key: string, nodes: unknown[]) =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: { [key]: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
      },
    },
  });

void test("round-trips real producer output byte for byte", async (t) => {
  const gh = fakeGitHub(t);
  const bot = { login: "copilot", __typename: "Bot", url: "https://github.com/apps/copilot" };
  gh.respond(
    pageOf("reviewThreads", [
      wireThread("PRRT_1", [
        wireReviewComment("PRRC_1", { author: bot, copilotCodeReviewSeverity: "HIGH" }),
        wireReviewComment("PRRC_2", { state: "PENDING", viewerCanDelete: true }),
        wireReviewComment("PRRC_3", { reactionGroups: [] }),
      ]),
      wireThread("PRRT_2", [wireReviewComment("PRRC_4", { state: "PENDING" })]),
    ]),
    pageOf("comments", [
      {
        id: "IC_1",
        databaseId: 5,
        body: "hello",
        createdAt: "2026-08-31T00:00:00Z",
        url: "https://github.com/octo/widgets/pull/7#issuecomment-5",
        viewerCanUpdate: false,
        viewerCanDelete: true,
        author: bot,
        reactionGroups: [{ content: "EYES", viewerHasReacted: true, reactors: { totalCount: 3 } }],
      },
      {
        id: "IC_2",
        databaseId: 6,
        body: "again",
        createdAt: "2026-08-31T00:00:00Z",
        url: null,
        viewerCanUpdate: true,
        viewerCanDelete: false,
        author: { login: "ann", __typename: "User", url: "https://github.com/ann" },
        reactionGroups: [
          { content: "HEART", viewerHasReacted: false, reactors: { totalCount: 1 } },
        ],
      },
    ]),
  );
  const ann = { login: "ann", __typename: "User", url: "https://github.com/ann" };
  const wireReview = (id: string, extra: Record<string, unknown> = {}) => ({
    __typename: "PullRequestReview",
    id,
    state: "COMMENTED",
    body: `review ${id}`,
    url: `https://github.com/octo/widgets/pull/7#pullrequestreview-${id}`,
    submittedAt: "2026-08-31T00:00:00Z",
    author: ann,
    comments: { totalCount: 2 },
    ...extra,
  });
  gh.respond(
    pageOf("timelineItems", [
      wireReview("PRR_1", { viewerCanUpdate: true }),
      { __typename: "ClosedEvent", id: "CE_1", createdAt: "2026-08-31T00:00:01Z", actor: ann },
      wireReview("PRR_2"),
      wireReview("PRR_3", { viewerCanUpdate: false, author: bot }),
    ]),
  );
  const threads = await gh.github.listReviewThreads("octo/widgets", 7, PROVIDER_COLUMNS.github);
  const comments = await gh.github.listConversationComments(
    "octo/widgets",
    7,
    PROVIDER_COLUMNS.github,
  );
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.equal(events.length, 4, "producer mapped every timeline node");
  assert.ok(
    events.some((event) => "viewerCanUpdate" in event),
    "producer set viewerCanUpdate",
  );
  assert.ok(threads[0]!.comments[0]!.authorIsBot === true, "producer set authorIsBot");
  assert.equal(threads[0]!.comments[0]!.severity, "high", "producer set severity");
  assert.ok(comments[0]!.authorUrl !== undefined, "producer set authorUrl");
  // Top-level key order of `reviewPayload` in src/server.ts.
  const input: ReviewPayload = {
    pending: { id: "PRR_1", body: "wip" },
    threads,
    conversation: comments,
    timeline: events,
    timelineError: "boom",
  };
  const { shared } = roundTrip(input);
  assert.ok(!JSON.stringify(shared).includes("viewerCan"));
});
