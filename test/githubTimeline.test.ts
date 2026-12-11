// `listTimeline` (src/github.ts): the GraphQL query shape, pagination, and
// the wire-to-payload mapping for every timeline event type, against an
// args-recording fake `gh` — same pattern as test/githubReviews.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

/** Wraps pages of `timelineItems.nodes` in the wire shapes returned over HTTP. */
const timelinePages = (...pagesOfNodes: unknown[][]): string[] =>
  pagesOfNodes.map((nodes, index) => {
    const hasNextPage = index < pagesOfNodes.length - 1;
    return JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            timelineItems: {
              pageInfo: { hasNextPage, endCursor: hasNextPage ? `cur_${index}` : null },
              nodes,
            },
          },
        },
      },
    });
  });

void test("listTimeline sends the paginated query with every item type and pageInfo before nodes", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(...timelinePages([]));
  await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  const requests = gh.requests();
  assert.equal(requests.length, 1, "exactly one GraphQL request");
  const req = requests[0]!;
  assert.equal(req.endpoint, "graphql");
  assert.equal(req.method, "POST");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = req.body as { query: string; variables: Record<string, unknown> };
  const query = body.query;
  assert.match(query, /timelineItems\(first:100,after:\$endCursor,itemTypes:\[/);
  for (const itemType of [
    "PULL_REQUEST_REVIEW",
    "REVIEW_DISMISSED_EVENT",
    "REVIEW_REQUESTED_EVENT",
    "REVIEW_REQUEST_REMOVED_EVENT",
    "PULL_REQUEST_COMMIT",
    "HEAD_REF_FORCE_PUSHED_EVENT",
    "READY_FOR_REVIEW_EVENT",
    "CONVERT_TO_DRAFT_EVENT",
    "MERGED_EVENT",
    "CLOSED_EVENT",
    "REOPENED_EVENT",
    "RENAMED_TITLE_EVENT",
  ]) {
    assert.ok(query.includes(itemType), `query asks for ${itemType}`);
  }
  const pageInfoIndex = query.indexOf("pageInfo{hasNextPage endCursor}");
  const nodesIndex = query.indexOf("nodes{");
  assert.ok(
    pageInfoIndex >= 0 && pageInfoIndex < nodesIndex,
    "pageInfo must be selected before nodes for graphqlPages to follow the outer cursor",
  );
  assert.deepEqual(body.variables, { owner: "octo", name: "widgets", number: 7 });
});

void test("listTimeline flattens multiple --slurp pages in order", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages(
      [
        {
          __typename: "ClosedEvent",
          id: "E1",
          createdAt: "2026-01-01T00:00:00Z",
          actor: { login: "octocat" },
        },
      ],
      [
        {
          __typename: "ReopenedEvent",
          id: "E2",
          createdAt: "2026-01-02T00:00:00Z",
          actor: { login: "octocat" },
        },
      ],
    ),
  );
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(
    events.map((event) => event.id),
    ["E1", "E2"],
  );
});

void test("listTimeline maps a submitted PullRequestReview with its comment count", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "PullRequestReview",
        id: "PRR_1",
        state: "CHANGES_REQUESTED",
        body: "please fix the thing",
        url: "https://github.com/octo/widgets/pull/7#pullrequestreview-1",
        submittedAt: "2026-01-01T00:00:00Z",
        author: { login: "reviewer1", __typename: "User", url: "https://github.com/reviewer1" },
        comments: { totalCount: 3 },
      },
    ]),
  );
  const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(event, {
    type: "review",
    id: "PRR_1",
    at: "2026-01-01T00:00:00Z",
    actor: "reviewer1",
    actorIsBot: false,
    state: "CHANGES_REQUESTED",
    body: "please fix the thing",
    url: "https://github.com/octo/widgets/pull/7#pullrequestreview-1",
    commentCount: 3,
  });
});

void test("listTimeline tags a Bot reviewer's actorIsBot/actorUrl from its real __typename/url, not the login string", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "PullRequestReview",
        id: "PRR_3",
        state: "COMMENTED",
        body: "",
        url: null,
        submittedAt: "2026-01-01T00:00:00Z",
        author: {
          login: "copilot-pull-request-reviewer",
          __typename: "Bot",
          url: "https://github.com/apps/copilot-pull-request-reviewer",
        },
        comments: { totalCount: 0 },
      },
    ]),
  );
  const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  if (event?.type !== "review") throw new Error("expected a review event");
  assert.equal(event.actorIsBot, true);
  assert.equal(event.actorUrl, "https://github.com/apps/copilot-pull-request-reviewer");
});

void test("listTimeline tags a Bot force-push and title-change actor from its real __typename/url", async (t) => {
  const gh = fakeGitHub(t);
  const bot = {
    login: "renovate",
    __typename: "Bot",
    url: "https://github.com/apps/renovate",
  };
  gh.respond(
    ...timelinePages([
      {
        __typename: "HeadRefForcePushedEvent",
        id: "HRFPE_9",
        createdAt: "2026-01-01T00:00:00Z",
        actor: bot,
        beforeCommit: { oid: "a".repeat(40), abbreviatedOid: "aaaaaaa" },
        afterCommit: { oid: "b".repeat(40), abbreviatedOid: "bbbbbbb" },
      },
      {
        __typename: "RenamedTitleEvent",
        id: "RTE_9",
        createdAt: "2026-01-02T00:00:00Z",
        actor: bot,
        previousTitle: "old",
        currentTitle: "new",
      },
    ]),
  );
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  // The query asks for the actor's type: without it a Bot reads as unknown.
  const query = JSON.stringify(gh.requests()[0]?.body ?? "");
  assert.match(query, /HeadRefForcePushedEvent\{[^}]*actor\{login __typename url\}/);
  assert.match(query, /RenamedTitleEvent\{[^}]*actor\{login __typename url\}/);
  for (const type of ["force_pushed", "renamed_title"]) {
    const event = events.find((e) => e.type === type);
    assert.equal(event?.actorIsBot, true, type);
    assert.equal(event?.actorUrl, "https://github.com/apps/renovate", type);
  }
});

void test("listTimeline sanitizes a review's url to the github.com trust boundary", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "PullRequestReview",
        id: "PRR_2",
        state: "APPROVED",
        body: "",
        url: "https://evil.example/pull/7#pullrequestreview-2",
        submittedAt: "2026-01-01T00:00:00Z",
        author: { login: "reviewer1" },
        comments: { totalCount: 0 },
      },
    ]),
  );
  const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  if (event?.type !== "review") throw new Error("expected a review event");
  assert.equal(event.url, null);
});

void test("listTimeline keeps a review permalink on an Enterprise origin and drops a github.com one", async (t) => {
  for (const [url, kept] of [
    ["https://ghe.example:8443/octo/widgets/pull/7#pullrequestreview-3", true],
    ["https://github.com/octo/widgets/pull/7#pullrequestreview-3", false],
  ] as const) {
    const gh = fakeGitHub(t, { host: "ghe.example:8443" });
    gh.respond(
      ...timelinePages([
        {
          __typename: "PullRequestReview",
          id: "PRR_3",
          state: "APPROVED",
          body: "",
          url,
          submittedAt: "2026-01-01T00:00:00Z",
          author: { login: "reviewer1" },
          comments: { totalCount: 0 },
        },
      ]),
    );
    const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
    if (event?.type !== "review") throw new Error("expected a review event");
    assert.equal(event.url, kept ? url : null, url);
  }
});

void test("listTimeline maps ReviewDismissedEvent", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "ReviewDismissedEvent",
        id: "RDE_1",
        createdAt: "2026-01-02T00:00:00Z",
        actor: { login: "maintainer" },
        dismissalMessage: "no longer relevant",
      },
    ]),
  );
  const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(event, {
    type: "review_dismissed",
    id: "RDE_1",
    at: "2026-01-02T00:00:00Z",
    actor: "maintainer",
    actorIsBot: false,
    dismissalMessage: "no longer relevant",
  });
});

void test("listTimeline maps ReviewRequestedEvent for a user and a team", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "ReviewRequestedEvent",
        id: "RRE_1",
        createdAt: "2026-01-03T00:00:00Z",
        actor: { login: "pr-author" },
        requestedReviewer: { login: "reviewer2" },
      },
      {
        __typename: "ReviewRequestedEvent",
        id: "RRE_2",
        createdAt: "2026-01-03T00:01:00Z",
        actor: { login: "pr-author" },
        requestedReviewer: { name: "core-team" },
      },
    ]),
  );
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(events, [
    {
      type: "review_requested",
      id: "RRE_1",
      at: "2026-01-03T00:00:00Z",
      actor: "pr-author",
      actorIsBot: false,
      requestedReviewer: "reviewer2",
    },
    {
      type: "review_requested",
      id: "RRE_2",
      at: "2026-01-03T00:01:00Z",
      actor: "pr-author",
      actorIsBot: false,
      requestedReviewer: "core-team",
    },
  ]);
});

void test("listTimeline maps ReviewRequestRemovedEvent", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "ReviewRequestRemovedEvent",
        id: "RRR_1",
        createdAt: "2026-01-03T00:02:00Z",
        actor: { login: "pr-author" },
        requestedReviewer: { login: "reviewer2" },
      },
    ]),
  );
  const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(event, {
    type: "review_request_removed",
    id: "RRR_1",
    at: "2026-01-03T00:02:00Z",
    actor: "pr-author",
    actorIsBot: false,
    requestedReviewer: "reviewer2",
  });
});

/** One `PullRequestCommit` wire node. */
const commitNode = (
  oid: string,
  committedDate: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  __typename: "PullRequestCommit",
  id: `PRC_${oid}`,
  commit: {
    oid,
    abbreviatedOid: oid.slice(0, 7),
    messageHeadline: `commit ${oid}`,
    committedDate,
    author: { user: { login: "committer1" }, name: "Committer One" },
    ...overrides,
  },
});

void test("listTimeline groups a run of consecutive PullRequestCommit nodes into one commits_pushed event", async (t) => {
  const gh = fakeGitHub(t);
  const commits = Array.from({ length: 30 }, (_, index) =>
    commitNode(`c${index}`, `2026-01-04T00:${String(index).padStart(2, "0")}:00Z`),
  );
  gh.respond(...timelinePages(commits));
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.equal(events.length, 1, "thirty pushed commits collapse to one row");
  const event = events[0]!;
  assert.equal(event.type, "commits_pushed");
  if (event.type !== "commits_pushed") throw new Error("unreachable");
  assert.equal(event.commits.length, 30);
  assert.deepEqual(
    event.commits.map((commit) => commit.oid),
    commits.map((_, index) => `c${index}`),
    "GitHub's own (oldest-first) order is preserved",
  );
  assert.equal(event.at, "2026-01-04T00:29:00Z", "the run's `at` is its LAST commit's date");
  assert.equal(
    event.id,
    "commits:0:c0",
    "synthesized from the run's ordinal + first commit's oid, so two runs of the same commit can't collide",
  );
  assert.equal(event.commits[0]!.short, "c0");
  assert.equal(event.commits[0]!.author, "committer1");
});

void test("listTimeline breaks a commit run at a non-commit event, then starts a fresh run", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      commitNode("a1", "2026-01-05T00:00:00Z"),
      commitNode("a2", "2026-01-05T00:01:00Z"),
      {
        __typename: "ClosedEvent",
        id: "CE_1",
        createdAt: "2026-01-05T00:02:00Z",
        actor: { login: "octocat" },
      },
      commitNode("b1", "2026-01-05T00:03:00Z"),
    ]),
  );
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.equal(events.length, 3);
  assert.equal(events[0]!.type, "commits_pushed");
  assert.equal(events[1]!.type, "closed");
  assert.equal(events[2]!.type, "commits_pushed");
  if (events[0]!.type !== "commits_pushed" || events[2]!.type !== "commits_pushed") {
    throw new Error("unreachable");
  }
  assert.deepEqual(
    events[0]!.commits.map((c) => c.oid),
    ["a1", "a2"],
  );
  assert.deepEqual(
    events[2]!.commits.map((c) => c.oid),
    ["b1"],
  );
});

void test("two runs headed by the same commit get distinct ids (React keys can't collide)", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      commitNode("same", "2026-01-05T00:00:00Z"),
      {
        __typename: "ClosedEvent",
        id: "CE_1",
        createdAt: "2026-01-05T00:02:00Z",
        actor: { login: "octocat" },
      },
      // The same oid heads a second run (a revert-and-re-push).
      commitNode("same", "2026-01-05T00:03:00Z"),
    ]),
  );
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  const ids = events.filter((event) => event.type === "commits_pushed").map((event) => event.id);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
});

void test("a run's author-controlled committedDate is clamped to its neighbours", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "ClosedEvent",
        id: "CE_before",
        createdAt: "2026-01-05T00:00:00Z",
        actor: { login: "octocat" },
      },
      // GIT_COMMITTER_DATE is fully author-controlled: this run claims 2099,
      // which would otherwise sort it past every later event in the client's
      // chronological merge. GitHub's own timeline order is the authority.
      commitNode("bogus", "2099-01-01T00:00:00Z"),
      {
        __typename: "ReopenedEvent",
        id: "RE_after",
        createdAt: "2026-01-05T00:05:00Z",
        actor: { login: "octocat" },
      },
    ]),
  );
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.equal(events[1]!.at, "2026-01-05T00:05:00Z", "clamped to the next event");
  // And a backdated run can't jump behind the event it followed.
  gh.respond(
    ...timelinePages([
      {
        __typename: "ClosedEvent",
        id: "CE_before",
        createdAt: "2026-01-05T00:00:00Z",
        actor: { login: "octocat" },
      },
      commitNode("backdated", "1970-01-01T00:00:00Z"),
    ]),
  );
  const backdated = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.equal(backdated[1]!.at, "2026-01-05T00:00:00Z", "clamped to the previous event");
});

void test("listTimeline falls back to the commit author's name when there's no linked user", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "PullRequestCommit",
        id: "PRC_x1",
        commit: {
          oid: "x1",
          abbreviatedOid: "x1abcde",
          messageHeadline: "no linked github user",
          committedDate: "2026-01-06T00:00:00Z",
          author: { user: null, name: "External Committer" },
        },
      },
    ]),
  );
  const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  if (event!.type !== "commits_pushed") throw new Error("unreachable");
  assert.equal(event.commits[0]!.author, "External Committer");
});

void test("listTimeline maps a force-push with before/after commits", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "HeadRefForcePushedEvent",
        id: "HRFP_1",
        createdAt: "2026-01-07T00:00:00Z",
        actor: { login: "pr-author" },
        beforeCommit: { oid: "beforeoid1234", abbreviatedOid: "beforeo" },
        afterCommit: { oid: "afteroid1234", abbreviatedOid: "afteroi" },
      },
    ]),
  );
  const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(event, {
    type: "force_pushed",
    id: "HRFP_1",
    at: "2026-01-07T00:00:00Z",
    actor: "pr-author",
    actorIsBot: false,
    beforeCommit: { oid: "beforeoid1234", short: "beforeo" },
    afterCommit: { oid: "afteroid1234", short: "afteroi" },
  });
});

void test("listTimeline tolerates a force-push with a null beforeCommit (first push)", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "HeadRefForcePushedEvent",
        id: "HRFP_2",
        createdAt: "2026-01-07T00:01:00Z",
        actor: { login: "pr-author" },
        beforeCommit: null,
        afterCommit: { oid: "afteroid1234", abbreviatedOid: "afteroi" },
      },
    ]),
  );
  const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  if (event!.type !== "force_pushed") throw new Error("unreachable");
  assert.equal(event.beforeCommit, null);
});

void test("listTimeline maps ReadyForReviewEvent and ConvertToDraftEvent", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      { __typename: "ReadyForReviewEvent", id: "R4RE_1", createdAt: "t1", actor: { login: "a" } },
      { __typename: "ConvertToDraftEvent", id: "CTDE_1", createdAt: "t2", actor: { login: "a" } },
    ]),
  );
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(events, [
    { type: "ready_for_review", id: "R4RE_1", at: "t1", actor: "a", actorIsBot: false },
    { type: "convert_to_draft", id: "CTDE_1", at: "t2", actor: "a", actorIsBot: false },
  ]);
});

void test("listTimeline maps MergedEvent (with its merge commit), ClosedEvent, ReopenedEvent", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "MergedEvent",
        id: "ME_1",
        createdAt: "t1",
        actor: { login: "a" },
        mergeRefName: "main",
        mergeCommit: { oid: "66fbcf378682285ca51c75a55563974792db53cf", abbreviatedOid: "66fbcf3" },
      },
      { __typename: "ClosedEvent", id: "CE_1", createdAt: "t2", actor: { login: "a" } },
      { __typename: "ReopenedEvent", id: "ROE_1", createdAt: "t3", actor: { login: "a" } },
    ]),
  );
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(events, [
    {
      type: "merged",
      id: "ME_1",
      at: "t1",
      actor: "a",
      actorIsBot: false,
      mergeRefName: "main",
      commit: { oid: "66fbcf378682285ca51c75a55563974792db53cf", short: "66fbcf3" },
    },
    { type: "closed", id: "CE_1", at: "t2", actor: "a", actorIsBot: false },
    { type: "reopened", id: "ROE_1", at: "t3", actor: "a", actorIsBot: false },
  ]);
});

void test("listTimeline maps a MergedEvent with no commit (edge case) to commit: null", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "MergedEvent",
        id: "ME_1",
        createdAt: "t1",
        actor: { login: "a" },
        mergeRefName: "main",
      },
    ]),
  );
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(events, [
    {
      type: "merged",
      id: "ME_1",
      at: "t1",
      actor: "a",
      actorIsBot: false,
      mergeRefName: "main",
      commit: null,
    },
  ]);
});

// Closes the gap flagged in review: `TIMELINE_QUERY` used to request
// `__typename`/`url` on `PullRequestReview.author` alone — every other
// event type's `actor{login}` stayed bot-unaware. A merge-queue app (or
// any other bot) merging a PR is exactly the "actor is a Bot" case those
// OTHER event types now also cover.
void test("listTimeline tags a bot MergedEvent actor's actorIsBot/actorUrl too, not just PullRequestReview's", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "MergedEvent",
        id: "ME_2",
        createdAt: "t1",
        actor: {
          login: "merge-queue-bot",
          __typename: "Bot",
          url: "https://github.com/apps/merge-queue-bot",
        },
        mergeRefName: "main",
      },
    ]),
  );
  const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  if (event?.type !== "merged") throw new Error("expected a merged event");
  assert.equal(event.actorIsBot, true);
  assert.equal(event.actorUrl, "https://github.com/apps/merge-queue-bot");
});

void test("listTimeline maps RenamedTitleEvent", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "RenamedTitleEvent",
        id: "RTE_1",
        createdAt: "t1",
        actor: { login: "a" },
        previousTitle: "old title",
        currentTitle: "new title",
      },
    ]),
  );
  const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(event, {
    type: "renamed_title",
    id: "RTE_1",
    at: "t1",
    actor: "a",
    actorIsBot: false,
    previousTitle: "old title",
    currentTitle: "new title",
  });
});

void test("listTimeline skips an unrecognized __typename rather than throwing", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      { __typename: "SomeFutureEventType", id: "X1", createdAt: "t1" },
      { __typename: "ClosedEvent", id: "CE_2", createdAt: "t2", actor: { login: "a" } },
    ]),
  );
  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(
    events.map((event) => event.id),
    ["CE_2"],
  );
});

void test("listTimeline paginates 2 pages in order over HTTP", async (t) => {
  const gh = fakeGitHub(t);
  // Outer page 1 & 2 via respond() FIFO
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            timelineItems: {
              pageInfo: { hasNextPage: true, endCursor: "time_cur1" },
              nodes: [
                {
                  __typename: "ClosedEvent",
                  id: "E1",
                  createdAt: "2026-01-01T00:00:00Z",
                  actor: { login: "octocat" },
                },
              ],
            },
          },
        },
      },
    }),
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            timelineItems: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  __typename: "ReopenedEvent",
                  id: "E2",
                  createdAt: "2026-01-02T00:00:00Z",
                  actor: { login: "octocat" },
                },
              ],
            },
          },
        },
      },
    }),
  );

  const events = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  assert.deepEqual(
    events.map((event) => event.id),
    ["E1", "E2"],
    "timeline 2 pages flatten in order",
  );
  const requests = gh.requests();
  assert.equal(requests.length, 2, "exactly 2 HTTP requests");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const req1 = requests[0]!.body as { query: string; variables: Record<string, unknown> };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const req2 = requests[1]!.body as { query: string; variables: Record<string, unknown> };
  assert.match(req1.query, /timelineItems\(first:100,after:\$endCursor/);
  assert.match(req2.query, /timelineItems\(first:100,after:\$endCursor/);
  assert.equal(req1.variables.endCursor, undefined);
  assert.equal(req2.variables.endCursor, "time_cur1");
});

void test("listTimeline requests and maps viewerCanUpdate on PullRequestReview", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    ...timelinePages([
      {
        __typename: "PullRequestReview",
        id: "PRR_own",
        state: "COMMENTED",
        body: "my summary",
        url: "https://github.com/octo/widgets/pull/7#pullrequestreview-99",
        submittedAt: "2026-01-01T00:00:00Z",
        viewerCanUpdate: true,
        author: { login: "octo", __typename: "User", url: "https://github.com/octo" },
        comments: { totalCount: 0 },
      },
    ]),
  );
  const [event] = await gh.github.listTimeline("octo/widgets", 7, PROVIDER_COLUMNS.github);
  if (event?.type !== "review") throw new Error("expected a review event");
  assert.equal(event.viewerCanUpdate, true);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const req = gh.requests()[0]!.body as { query: string };
  assert.match(req.query, /\.\.\. on PullRequestReview\{[^}]*\bviewerCanUpdate\b/);
});
