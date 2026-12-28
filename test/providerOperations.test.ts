// The review workflow's operations (`src/providers/operations.ts`), run against every adapter:
// GitHub's through the real client over the fake engine, and the test local provider over a
// local repository. Each adapter must open a change, read its diff and threads, write a
// comment, a reply and a conversation comment and read them back on that change and no other,
// and send no data for a capability its column declares false.

import { test } from "node:test";
import type { PolledChecks } from "../src/poller/types.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import type {
  ConversationCommentPayload,
  PendingReviewPayload,
  ProviderCapabilities,
  ProviderCapability,
  ReviewThreadPayload,
  Side,
} from "@purr/api-types";
import { PROVIDER_CAPABILITY_NAMES } from "@purr/api-types";
import {
  NO_CAPABILITIES,
  PROVIDER_COLUMNS,
  UnsupportedCapabilityError,
} from "../src/providers/capabilities.ts";
import {
  githubChangeOperations,
  githubRestoredChange,
  githubSessionChange,
} from "../src/providers/github/operations.ts";
import { pollObservationFrom } from "../src/providers/github/status.ts";
import { normalizePullRequest } from "../src/github.ts";
import { mapGhPullRequest } from "../src/prQueries.ts";
import { rawPr } from "./helpers/rawPrFixture.ts";
import {
  CommentMisplacedError,
  EmptyReviewError,
  LineOutsideDiffError,
  ReviewAlreadyPendingError,
  ReviewBodyRefusedError,
  ThreadNotOnChangeError,
  mergeFailureOf,
  MergeWriteRefusedError,
  type Change,
  type ChangeOperations,
} from "../src/providers/operations.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { type FakeGitHubChange, serveGitHubChanges } from "./helpers/fakeGitHubChange.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import {
  createLocalProvider,
  LOCAL_TEST_COLUMN,
  localGit,
  testChangeId,
  TEST_PROVIDER,
} from "./helpers/localProvider.ts";
import { localGitEnv } from "../src/git.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { withEnv } from "./helpers/env.ts";
import { localChangeDir, localOriginDir } from "../src/providers/local/namespace.ts";
import { emptyReviewState, testLedger } from "./helpers/ledger.ts";
import {
  attachCommitChecks,
  importViewedStates,
  buildLocalSession,
  migrateLocalDrafts,
  prepareRemoteLastReview,
  syncViewed,
} from "../src/review.ts";
import { prInfo } from "../src/sessionPayload.ts";
import { computeChecksRollup } from "../src/checks.ts";
import {
  createScopeDeps,
  ensureScope,
  FETCH_RETRY_MS,
  recoverReviewed,
} from "../src/scopeResolver.ts";

/**
 * A repository with `main` and a two-commit `feature` branch off it: the first commit changes
 * line 1 of the twenty-line a.ts, the second adds the one-line b.ts.
 */
interface Repo {
  dir: string;
  base: string;
  commits: [string, string];
}

const repo = (t: TestContext, dir = tmpDir(t, "purr-provider-ops-")): Repo => {
  const git = (...args: string[]) => builderGit("-C", dir, ...args);
  git("init", "-q", "-b", "main");
  const commit = (path: string, text: string, message: string): string => {
    writeFileSync(join(dir, path), text);
    git("add", path);
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  // Twenty lines, so most of a.ts is outside the diff of a change to its first line.
  const rest = Array.from({ length: 19 }, (_, i) => `// ${i + 2}\n`).join("");
  const base = commit("a.ts", `export const a = 1;\n${rest}`, "base");
  git("checkout", "-qb", "feature");
  const first = commit("a.ts", `export const a = 2;\n${rest}`, "change a");
  const second = commit("b.ts", "export const b = 1;\n", "add b");
  return { dir, base, commits: [first, second] };
};

const VIEWER = "mona";
/** Another of the viewer's logins. */
const OTHER_LOGIN = "mona-work";

/** Every capability on: a test column for GitHub data with every slice feature present. */
const ALL_ON: ProviderCapabilities = {
  reviewedFiles: true,
  merge: true,
  batchedReview: true,
  mergeQueue: true,
  autoMerge: true,
  nativeStacks: true,
  ciAnnotations: true,
  reactions: true,
  updateFromBase: true,
  draftState: true,
  draftEdits: true,
  closeReopen: true,
  attachments: true,
  reviewRequests: true,
  assignees: true,
  reviewEdits: true,
  commitChecks: true,
  people: true,
  artifacts: true,
};

/**
 * One provider holding two changes on `fixture`'s branches. Change 1 is plain; on GitHub,
 * change 2 also carries data for every slice capability (a draft flag, a reaction, and the
 * viewer's pending review holding a reply to a published comment).
 */
interface World {
  change: (number: 1 | 2) => ChangeOperations;
  /** Someone pushes a commit onto change `number`'s head branch; answers the new head. */
  push: (number: 1 | 2) => string;
}

/** Commits a new file onto the fixture's checked-out `feature` branch, as a push would land. */
const pushOnto = (fixture: Repo): string => {
  const git = (...args: string[]) => builderGit("-C", fixture.dir, ...args);
  writeFileSync(join(fixture.dir, "pushed.ts"), "export const pushed = 1;\n");
  git("add", "pushed.ts");
  git("commit", "-qm", "pushed");
  return git("rev-parse", "HEAD");
};

interface Adapter {
  name: string;
  /** The provider's own column. */
  ownColumn: ProviderCapabilities;
  /** The provider under `column`: every test names the column it needs. */
  world: (t: TestContext, fixture: Repo, column: ProviderCapabilities) => World;
}

const githubPr = (fixture: Repo, number: 1 | 2): FakeGitHubChange => ({
  owner: "octo",
  name: "widgets",
  number,
  id: `PR_${number}`,
  title: "Change a, add b",
  body: "Two commits.",
  author: "hubot",
  baseRefName: "main",
  headRefName: "feature",
  headRefOid: fixture.commits[1],
  commits: [...fixture.commits],
  mergeBase: fixture.base,
  isDraft: number === 2,
  // What the PR's diff shows: a.ts's changed first line with three lines of context, and b.ts.
  diffLines: [
    ...[1, 2, 3, 4].flatMap((line) =>
      (["LEFT", "RIGHT"] as const).map((side) => ({ path: "a.ts", side, line })),
    ),
    { path: "b.ts", side: "RIGHT", line: 1 },
  ],
  ...(number === 2
    ? {
        viewerPendingReview: true,
        seededThread: { path: "a.ts", line: 1, body: "published", pendingReply: "pending reply" },
        reviewsByOthers: [{ login: OTHER_LOGIN, at: fixture.commits[0], state: "APPROVED" }],
        olderReviewCommits: [fixture.base],
      }
    : {}),
});

const github: Adapter = {
  name: "github",
  ownColumn: PROVIDER_COLUMNS.github,
  world: (t, fixture, column) => {
    const gh = fakeGitHub(t, { login: VIEWER });
    const served = serveGitHubChanges(gh, VIEWER, [githubPr(fixture, 1), githubPr(fixture, 2)]);
    return {
      change: (number) =>
        githubChangeOperations(gh.github, { repo: "octo/widgets", number }, column),
      push: (number) => {
        const oid = pushOnto(fixture);
        served.push(number, oid);
        return oid;
      },
    };
  },
};

const local: Adapter = {
  name: "local",
  ownColumn: LOCAL_TEST_COLUMN,
  world: (_t, fixture, column) => {
    const provider = createLocalProvider({
      repo: fixture.dir,
      viewer: VIEWER,
      now: () => "2026-12-01T00:00:00Z",
      capabilities: column,
    });
    const changes = new Map(
      ([1, 2] as const).map((number) => [
        number,
        provider.change({
          number,
          title: "Change a, add b",
          body: "Two commits.",
          author: "hubot",
          baseBranch: "main",
          headBranch: "feature",
          // Change 2 holds the same slice data as GitHub's change 2.
          ...(number === 2
            ? {
                draft: true,
                viewerPendingReview: true,
                seededThread: {
                  at: fixture.commits[1],
                  path: "a.ts",
                  line: 1,
                  body: "published",
                  pendingReply: "pending reply",
                },
                reviewsByOthers: [
                  { login: OTHER_LOGIN, at: fixture.commits[0], state: "APPROVED" },
                ],
                olderReviewCommits: [fixture.base],
              }
            : {}),
        }),
      ]),
    );
    return { change: (number) => changes.get(number)!, push: () => pushOnto(fixture) };
  },
};

/** Every adapter the operation contract runs over. */
const ADAPTERS: readonly Adapter[] = [github, local];

/** No checks and no reviews: the merge box with nothing in its way. */
const NO_CHECKS: PolledChecks = {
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

/** What one adapter answered across the slice: everything the contract check reads. */
interface Answers {
  opened: Change;
  threads: ReviewThreadPayload[];
  conversation: ConversationCommentPayload[];
  pending: PendingReviewPayload | null;
}

/**
 * The capabilities `column` declares false that `answers` still carries data for. The
 * adapter contract: this is always empty.
 */
const dataForAbsent = (column: ProviderCapabilities, answers: Answers): ProviderCapability[] => {
  const comments = [
    ...answers.threads.flatMap((thread) => thread.comments),
    ...answers.conversation,
  ];
  const carries: readonly (readonly [ProviderCapability, boolean])[] = [
    ["draftState", "draft" in answers.opened],
    ["reactions", comments.some((comment) => comment.reactions.length > 0)],
    [
      "batchedReview",
      answers.pending !== null ||
        answers.threads.some((thread) => thread.comments.some((comment) => comment.pending)),
    ],
  ];
  return carries
    .filter(([capability, present]) => present && !column[capability])
    .map(([capability]) => capability);
};

/** Opens, posts one comment of each kind, replies to the first thread, and reads it all back. */
const exercise = async (ops: ChangeOperations): Promise<Answers> => {
  const opened = await ops.open();
  const [first] = await ops.threads();
  if (first) await ops.reply(first.id, "a reply");
  await ops.postComment(opened.head, {
    path: "b.ts",
    subjectType: "LINE",
    line: 1,
    side: "RIGHT",
    body: "why b?",
  });
  await ops.postConversationComment("looks fine");
  return {
    opened,
    threads: await ops.threads(),
    conversation: await ops.conversation(),
    pending: await ops.pendingReview(),
  };
};

/** Each thread's comments, as `[body, pending]`, keyed by its root's body. */
const commentsByRoot = (threads: ReviewThreadPayload[]): Record<string, [string, boolean][]> =>
  Object.fromEntries(
    threads.map((thread) => [
      thread.comments[0]?.body ?? "",
      thread.comments.map((comment): [string, boolean] => [comment.body, comment.pending]),
    ]),
  );

for (const adapter of ADAPTERS) {
  void test(`${adapter.name}: open answers the change's facts`, async (t) => {
    const fixture = repo(t);
    const opened = await adapter.world(t, fixture, NO_CAPABILITIES).change(1).open();
    assert.equal(opened.number, 1);
    assert.equal(opened.title, "Change a, add b");
    assert.equal(opened.body, "Two commits.");
    assert.equal(opened.author?.login, "hubot");
    assert.equal(opened.state, "open");
    assert.equal(opened.baseBranch, "main");
    assert.equal(opened.headBranch, "feature");
    assert.equal(opened.head, fixture.commits[1]);
    assert.deepEqual(
      opened.commits.map((commit) => commit.oid),
      fixture.commits,
    );
    assert.equal(opened.commitsCursor, undefined);
    assert.ok(opened.id.length > 0);
  });

  void test(`${adapter.name}: the diff reads from diffBase to head`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, NO_CAPABILITIES).change(1);
    const opened = await ops.open();
    assert.equal(await ops.diffBase(opened), fixture.base);
    const changed = builderGit("-C", fixture.dir, "diff", "--name-only", fixture.base, opened.head);
    assert.deepEqual(changed.split("\n"), ["a.ts", "b.ts"]);
  });

  void test(`${adapter.name}: a comment at an earlier commit reads back anchored there, and a reply joins it`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, NO_CAPABILITIES).change(1);
    await ops.open();
    const id = await ops.postComment(fixture.commits[0], {
      path: "a.ts",
      subjectType: "LINE",
      line: 1,
      side: "RIGHT",
      body: "why 2?",
    });
    const posted = (await ops.threads()).find((thread) => thread.comments[0]?.id === id);
    assert.ok(posted, "the posted comment roots a thread");
    assert.equal(posted.path, "a.ts");
    assert.equal(posted.subjectType, "LINE");
    assert.equal(posted.side, "RIGHT");
    assert.equal(posted.originalCommit, fixture.commits[0]);
    assert.equal(posted.originalLine, 1);
    assert.equal(posted.comments[0]?.author, VIEWER);
    assert.equal(posted.comments[0]?.body, "why 2?");
    assert.equal(posted.comments[0]?.pending, false);

    await ops.reply(posted.id, "because");
    const replied = (await ops.threads()).find((thread) => thread.id === posted.id);
    assert.deepEqual(
      replied?.comments.map((comment) => [comment.author, comment.body]),
      [
        [VIEWER, "why 2?"],
        [VIEWER, "because"],
      ],
    );
  });

  void test(`${adapter.name}: a line outside the diff is refused, and a context line is not`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, NO_CAPABILITIES).change(1);
    const opened = await ops.open();
    const on = (side: Side, line: number) =>
      ops.postComment(opened.head, { path: "a.ts", subjectType: "LINE", line, side, body: "x" });
    for (const side of ["LEFT", "RIGHT"] as const) {
      await assert.rejects(
        on(side, 10),
        (error: unknown) =>
          error instanceof LineOutsideDiffError && error.side === side && error.line === 10,
      );
    }
    assert.deepEqual(await ops.threads(), [], "a refused comment leaves no thread");
    // Context around the change is in the diff.
    await on("RIGHT", 4);
    assert.equal((await ops.threads()).length, 1);
  });

  void test(`${adapter.name}: a review comment is edited and deleted, and an empty thread goes`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, NO_CAPABILITIES).change(1);
    const rootId = await ops.postComment(fixture.commits[1], {
      path: "b.ts",
      subjectType: "FILE",
      body: "root",
    });
    const [thread] = await ops.threads();
    await ops.reply(thread!.id, "reply");
    await ops.editComment(rootId, "root, edited");
    const replyId = (await ops.threads())[0]!.comments[1]!.id;
    await ops.deleteComment(replyId);
    assert.deepEqual(
      (await ops.threads()).map((read) => read.comments.map((comment) => comment.body)),
      [["root, edited"]],
    );
    await ops.deleteComment(rootId);
    assert.deepEqual(await ops.threads(), []);
  });

  void test(`${adapter.name}: a thread is resolved and opened again`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, NO_CAPABILITIES).change(1);
    await ops.postComment(fixture.commits[1], { path: "b.ts", subjectType: "FILE", body: "x" });
    const [thread] = await ops.threads();
    const state = async () => {
      const [read] = await ops.threads();
      return [read!.isResolved, read!.viewerCanResolve, read!.viewerCanUnresolve];
    };
    await ops.resolveThread(thread!.id);
    assert.deepEqual(await state(), [true, false, true]);
    await ops.unresolveThread(thread!.id);
    assert.deepEqual(await state(), [false, true, false]);
  });

  void test(`${adapter.name}: reactions come and go where the column has them, and are refused where not`, async (t) => {
    const fixture = repo(t);
    const world = adapter.world(t, fixture, { ...NO_CAPABILITIES, reactions: true });
    const ops = world.change(1);
    const reviewId = await ops.postComment(fixture.commits[1], {
      path: "b.ts",
      subjectType: "FILE",
      body: "x",
    });
    await ops.postConversationComment("y");
    const [conversationComment] = await ops.conversation();
    const reactions = async () => [
      (await ops.threads())[0]!.comments[0]!.reactions,
      (await ops.conversation())[0]!.reactions,
    ];
    await ops.react(reviewId, "HEART", true);
    await ops.react(conversationComment!.id, "ROCKET", true);
    assert.deepEqual(await reactions(), [
      [{ content: "HEART", count: 1, viewerHasReacted: true }],
      [{ content: "ROCKET", count: 1, viewerHasReacted: true }],
    ]);
    await ops.react(reviewId, "HEART", false);
    await ops.react(conversationComment!.id, "ROCKET", false);
    assert.deepEqual(await reactions(), [[], []]);

    const without = adapter.world(t, repo(t), NO_CAPABILITIES).change(1);
    await assert.rejects(without.react(reviewId, "HEART", true), UnsupportedCapabilityError);
  });

  void test(`${adapter.name}: submitting the pending review publishes its comments, with the verdict on the timeline`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(2);
    const pending = await ops.pendingReview();
    assert.ok(pending, "change 2 holds the viewer's pending review");
    const [seeded] = await ops.threads();
    await ops.reply(seeded!.id, "joins it");
    const submitted = await ops.submitReview(pending.id, "APPROVE", "lgtm");
    assert.equal(submitted.state, "APPROVED");
    assert.equal(await ops.pendingReview(), null);
    assert.deepEqual(commentsByRoot(await ops.threads()), {
      published: [
        ["published", false],
        ["pending reply", false],
        ["joins it", false],
      ],
    });
    const reviews = (await ops.timeline()).filter((event) => event.type === "review");
    assert.deepEqual(
      reviews.map((event) => [event.actor, event.state, event.body, event.commentCount]),
      [[VIEWER, "APPROVED", "lgtm", 2]],
    );

    // A submitted review's overall comment is edited in place.
    await ops.setReviewBody(reviews[0]!.id, "lgtm, edited");
    const edited = (await ops.timeline()).filter((event) => event.type === "review");
    assert.deepEqual(
      edited.map((event) => event.body),
      ["lgtm, edited"],
    );
    // Its comments now stand published: a reply is published at once.
    await ops.reply(seeded!.id, "after");
    assert.equal((await ops.threads())[0]!.comments.at(-1)!.pending, false);
  });

  void test(`${adapter.name}: a review started with a comment holds it pending, and comments added join it`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, ALL_ON).change(1);
    assert.equal(await ops.pendingReview(), null);
    const id = await ops.startReview({
      comments: [{ path: "b.ts", subjectType: "LINE", line: 1, side: "RIGHT", body: "why b?" }],
    });
    assert.equal((await ops.pendingReview())?.id, id);
    await ops.addToReview(id, { path: "a.ts", subjectType: "FILE", body: "and a" });
    await ops.addToReview(id, {
      path: "a.ts",
      subjectType: "LINE",
      line: 4,
      side: "RIGHT",
      startLine: 1,
      body: "these lines",
    });
    const read = await ops.threads();
    assert.deepEqual(
      read.map((thread) => [
        thread.path,
        thread.subjectType,
        thread.startLine,
        thread.comments.map((comment) => [comment.body, comment.pending]),
      ]),
      [
        ["b.ts", "LINE", null, [["why b?", true]]],
        ["a.ts", "FILE", null, [["and a", true]]],
        ["a.ts", "LINE", 1, [["these lines", true]]],
      ],
    );
    await ops.submitReview(id, "COMMENT");
    assert.ok((await ops.threads()).every((thread) => !thread.comments[0]!.pending));
  });

  void test(`${adapter.name}: a review starts with its overall comment and several comments at once`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(1);
    const id = await ops.startReview({
      body: "overall",
      comments: [
        { path: "a.ts", subjectType: "LINE", line: 1, side: "RIGHT", body: "one" },
        { path: "b.ts", subjectType: "LINE", line: 1, side: "RIGHT", body: "two" },
      ],
    });
    assert.deepEqual(await ops.pendingReview(), { id, body: "overall" });
    assert.deepEqual(commentsByRoot(await ops.threads()), {
      one: [["one", true]],
      two: [["two", true]],
    });
  });

  void test(`${adapter.name}: a review is not started twice, and a refused line starts none`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(1);
    await assert.rejects(
      ops.startReview({
        comments: [{ path: "a.ts", subjectType: "LINE", line: 10, side: "RIGHT", body: "x" }],
      }),
      LineOutsideDiffError,
    );
    assert.equal(await ops.pendingReview(), null, "a refused line leaves no review behind");
    const id = await ops.startReview({ body: "first" });
    await assert.rejects(ops.startReview({ body: "second" }), ReviewAlreadyPendingError);
    await assert.rejects(
      ops.startReviewAt((await ops.open()).commits[0]!.oid, {
        path: "a.ts",
        subjectType: "LINE",
        line: 1,
        side: "RIGHT",
        body: "x",
      }),
      ReviewAlreadyPendingError,
    );
    assert.deepEqual(await ops.pendingReview(), { id, body: "first" });
  });

  void test(`${adapter.name}: a review started at an earlier commit anchors its comment there`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, ALL_ON).change(1);
    const id = await ops.startReviewAt(fixture.commits[0], {
      path: "a.ts",
      subjectType: "LINE",
      line: 1,
      side: "RIGHT",
      body: "at the first commit",
    });
    assert.equal((await ops.pendingReview())?.id, id);
    const [started] = await ops.threads();
    assert.equal(started?.originalCommit, fixture.commits[0]);
    assert.deepEqual(
      started?.comments.map((comment) => [comment.body, comment.pending]),
      [["at the first commit", true]],
    );
  });

  void test(`${adapter.name}: discarding the pending review drops its comments and nothing else`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(2);
    const pending = await ops.pendingReview();
    await ops.discardReview(pending!.id);
    assert.equal(await ops.pendingReview(), null);
    assert.deepEqual(commentsByRoot(await ops.threads()), { published: [["published", false]] });
    assert.deepEqual(await ops.timeline(), []);
  });

  void test(`${adapter.name}: an empty review is refused, and stays pending`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(2);
    const pending = await ops.pendingReview();
    const [seeded] = await ops.threads();
    await ops.deleteComment(seeded!.comments[1]!.id);
    await assert.rejects(ops.submitReview(pending!.id, "COMMENT", ""), EmptyReviewError);
    assert.equal((await ops.pendingReview())?.id, pending!.id);
  });

  void test(`${adapter.name}: without batchedReview there is no pending review, and review writes are refused`, async (t) => {
    const ops = adapter.world(t, repo(t), { ...ALL_ON, batchedReview: false }).change(2);
    assert.equal(await ops.pendingReview(), null);
    await assert.rejects(ops.submitReview("any", "APPROVE", "lgtm"), UnsupportedCapabilityError);
    await assert.rejects(ops.discardReview("any"), UnsupportedCapabilityError);
    const comment = {
      path: "b.ts",
      subjectType: "LINE",
      line: 1,
      side: "RIGHT",
      body: "x",
    } as const;
    await assert.rejects(ops.startReview({ body: "overall" }), UnsupportedCapabilityError);
    await assert.rejects(ops.startReviewAt("any", comment), UnsupportedCapabilityError);
    await assert.rejects(ops.addToReview("any", comment), UnsupportedCapabilityError);
    await assert.rejects(ops.addToReviewAt("any", "any", comment), UnsupportedCapabilityError);
  });

  void test(`${adapter.name}: a reviewer is asked and withdrawn, and an assignee added and removed`, async (t) => {
    const ops = adapter.world(t, repo(t), adapter.ownColumn).change(1);
    await ops.requestReview("octocat");
    await ops.assign("hubot");
    const asked = await ops.open();
    assert.deepEqual(asked.review.awaiting, ["octocat"]);
    assert.deepEqual(asked.assignees, [{ login: "hubot" }]);
    await ops.withdrawReviewRequest("octocat");
    await ops.unassign("hubot");
    const withdrawn = await ops.open();
    assert.deepEqual(withdrawn.review.awaiting, []);
    assert.deepEqual(withdrawn.assignees, []);
  });

  void test(`${adapter.name}: the viewer's last review is the one they submitted, at the commit they read`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, ALL_ON).change(1);
    assert.deepEqual(await ops.lastReview([]), {
      login: VIEWER,
      review: null,
      reviewCommits: [],
      reviewCommitsBefore: null,
      baseChanges: [],
      baseTip: fixture.base,
    });
    await ops.submitReview(await ops.startReview({ body: "first look" }), "APPROVE");
    const after = await ops.lastReview([]);
    assert.deepEqual(after.review, {
      oid: fixture.commits[1],
      submittedAt: "2026-12-01T00:00:00Z",
      state: "APPROVED",
    });
    assert.deepEqual(after.reviewCommits, [fixture.commits[1]]);
    assert.deepEqual(await ops.olderReviewCommits("any"), { commits: [], before: null });
  });

  void test(`${adapter.name}: a file is marked viewed and unmarked, and both are refused without reviewedFiles`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(1);
    await ops.markViewed("b.ts", true);
    assert.equal((await ops.viewedFiles())["b.ts"], "VIEWED");
    await ops.markViewed("b.ts", false);
    assert.notEqual((await ops.viewedFiles())["b.ts"], "VIEWED");
    const without = adapter.world(t, repo(t), { ...ALL_ON, reviewedFiles: false }).change(1);
    await assert.rejects(without.viewedFiles(), UnsupportedCapabilityError);
    await assert.rejects(without.markViewed("b.ts", true), UnsupportedCapabilityError);
  });

  void test(`${adapter.name}: the status the poller reads agrees with the change's open`, async (t) => {
    const ops = adapter.world(t, repo(t), adapter.ownColumn).change(1);
    await ops.requestReview("octocat");
    await ops.assign("hubot");
    const opened = await ops.open();
    const status = await ops.status();
    assert.equal(status.headOid, opened.head);
    assert.equal(status.title, opened.title);
    assert.equal(status.baseRefName, opened.baseBranch);
    assert.equal(status.prState, "OPEN");
    assert.deepEqual(status.assignees, opened.assignees);
    assert.deepEqual(status.review?.awaiting, ["octocat"]);
    assert.deepEqual(status.lifecycle, opened.lifecycle);
  });

  void test(`${adapter.name}: two submits of one review: one lands, one is refused`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(2);
    const pending = await ops.pendingReview();
    const outcomes = await Promise.allSettled([
      ops.submitReview(pending!.id, "COMMENT", "first"),
      ops.submitReview(pending!.id, "COMMENT", "second"),
    ]);
    assert.deepEqual(outcomes.map((outcome) => outcome.status).toSorted(), [
      "fulfilled",
      "rejected",
    ]);
    assert.equal((await ops.timeline()).filter((event) => event.type === "review").length, 1);
  });

  void test(`${adapter.name}: a comment added while its review is discarded leaves nothing pending`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(2);
    const pending = await ops.pendingReview();
    await Promise.allSettled([
      ops.addToReview(pending!.id, { path: "b.ts", subjectType: "FILE", body: "racing" }),
      ops.discardReview(pending!.id),
    ]);
    assert.equal(await ops.pendingReview(), null);
    const bodies = (await ops.threads()).flatMap((thread) =>
      thread.comments.map((comment) => comment.body),
    );
    assert.ok(
      !bodies.includes("racing"),
      "the added comment went with its review, or never landed",
    );
  });

  void test(`${adapter.name}: a batch with one line outside the diff starts no review, and names the refusal`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(1);
    await assert.rejects(
      ops.startReview({
        body: "overall",
        comments: [
          { path: "a.ts", subjectType: "LINE", line: 1, side: "RIGHT", body: "shown" },
          { path: "a.ts", subjectType: "LINE", line: 10, side: "RIGHT", body: "not shown" },
        ],
      }),
      LineOutsideDiffError,
    );
    assert.equal(await ops.pendingReview(), null);
  });

  void test(`${adapter.name}: a line outside the diff starts no review, with or without a body`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(1);
    const outside = {
      path: "a.ts",
      subjectType: "LINE",
      line: 10,
      side: "RIGHT",
      body: "x",
    } as const;
    for (const body of [undefined, "overall"]) {
      await assert.rejects(
        ops.startReview({ ...(body === undefined ? {} : { body }), comments: [outside] }),
        LineOutsideDiffError,
      );
      assert.equal(await ops.pendingReview(), null);
    }
  });

  void test(`${adapter.name}: a review answers its request, and a new request supersedes the verdict`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(1);
    const verdict = async () => {
      const [{ review: opened }, { review: polled }] = [await ops.open(), await ops.status()];
      return [opened.decision, opened.awaiting, polled?.decision, polled?.awaiting];
    };
    await ops.requestReview(VIEWER);
    assert.deepEqual(await verdict(), ["requested", [VIEWER], "requested", [VIEWER]]);
    await ops.submitReview(await ops.startReview({}), "APPROVE");
    assert.deepEqual(await verdict(), ["approved", [], "approved", []]);
    await ops.requestReview(VIEWER);
    assert.deepEqual(await verdict(), ["requested", [VIEWER], "requested", [VIEWER]]);
  });

  void test(`${adapter.name}: a plain approval lands, and reads back as the verdict everywhere`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, ALL_ON).change(1);
    const submitted = await ops.submitReview(await ops.startReview({}), "APPROVE");
    assert.equal(submitted.state, "APPROVED");
    const { review } = await ops.open();
    assert.equal(review.decision, "approved");
    assert.deepEqual(review.approvedBy, [VIEWER]);
    const [event] = (await ops.timeline()).filter((item) => item.type === "review");
    assert.deepEqual([event?.state, event?.body], ["APPROVED", ""]);
    assert.equal((await ops.lastReview([])).review?.state, "APPROVED");
  });

  void test(`${adapter.name}: another of the viewer's logins' review counts, and older review commits page in`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, ALL_ON).change(2);
    assert.equal((await ops.lastReview([])).review, null, "not counted unless it is one of yours");
    const found = await ops.lastReview([OTHER_LOGIN]);
    assert.deepEqual(found.review, {
      oid: fixture.commits[0],
      submittedAt: "2026-12-01T00:00:00Z",
      state: "APPROVED",
      by: OTHER_LOGIN,
    });
    assert.ok(found.reviewCommitsBefore !== null, "a page remains before the first");
    assert.deepEqual(await ops.olderReviewCommits(found.reviewCommitsBefore), {
      commits: [fixture.base],
      before: null,
    });
  });

  void test(`${adapter.name}: the change's author can be mentioned`, async (t) => {
    const ops = adapter.world(t, repo(t), adapter.ownColumn).change(1);
    assert.deepEqual(
      (await ops.mentionable("HUB")).map((user) => user.login),
      ["hubot"],
    );
  });

  void test(`${adapter.name}: a conversation comment is edited and deleted`, async (t) => {
    const ops = adapter.world(t, repo(t), NO_CAPABILITIES).change(1);
    await ops.postConversationComment("first");
    await ops.postConversationComment("second");
    const [first, second] = await ops.conversation();
    await ops.editConversationComment(first!.id, "first, edited");
    await ops.deleteConversationComment(second!.id);
    assert.deepEqual(
      (await ops.conversation()).map((comment) => comment.body),
      ["first, edited"],
    );
  });

  void test(`${adapter.name}: the description is read and replaced, on its own change only`, async (t) => {
    const world = adapter.world(t, repo(t), NO_CAPABILITIES);
    const [one, two] = [world.change(1), world.change(2)];
    assert.equal(await one.description(), "Two commits.");
    await one.setDescription("Rewritten.");
    assert.equal(await one.description(), "Rewritten.");
    assert.equal((await one.open()).body, "Rewritten.");
    assert.equal(await two.description(), "Two commits.");
  });

  void test(`${adapter.name}: a whole-file comment reads back as a file thread`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, NO_CAPABILITIES).change(1);
    const opened = await ops.open();
    const id = await ops.postComment(opened.head, {
      path: "b.ts",
      subjectType: "FILE",
      body: "new file",
    });
    const posted = (await ops.threads()).find((thread) => thread.comments[0]?.id === id);
    assert.equal(posted?.subjectType, "FILE");
    assert.equal(posted?.path, "b.ts");
  });

  void test(`${adapter.name}: writes land on their own change and no other`, async (t) => {
    const fixture = repo(t);
    const world = adapter.world(t, fixture, NO_CAPABILITIES);
    const [one, two] = [world.change(1), world.change(2)];
    const [threadsOne, threadsTwo] = [(await one.threads()).length, (await two.threads()).length];
    await two.postConversationComment("on two");
    const id = await two.postComment(fixture.commits[1], {
      path: "b.ts",
      subjectType: "FILE",
      body: "on two",
    });
    const root = (await two.threads()).find((thread) => thread.comments[0]?.id === id)!;
    await two.reply(root.id, "reply on two");
    assert.deepEqual(
      (await two.conversation()).map((comment) => comment.body),
      ["on two"],
    );
    assert.equal((await two.threads()).length, threadsTwo + 1);
    assert.deepEqual(await one.conversation(), []);
    assert.equal((await one.threads()).length, threadsOne);
  });

  void test(`${adapter.name}: a reply to another change's thread is refused, and nothing is posted`, async (t) => {
    const fixture = repo(t);
    const world = adapter.world(t, fixture, NO_CAPABILITIES);
    const [one, two] = [world.change(1), world.change(2)];
    const id = await two.postComment(fixture.commits[1], {
      path: "b.ts",
      subjectType: "FILE",
      body: "on two",
    });
    const root = (await two.threads()).find((thread) => thread.comments[0]?.id === id)!;
    await assert.rejects(one.reply(root.id, "meant for one"), ThreadNotOnChangeError);
    assert.deepEqual(
      (await two.threads())
        .find((thread) => thread.id === root.id)
        ?.comments.map((comment) => comment.body),
      ["on two"],
    );
  });

  void test(`${adapter.name}: a conversation comment reads back`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, NO_CAPABILITIES).change(1);
    assert.deepEqual(await ops.conversation(), []);
    await ops.postConversationComment("looks fine");
    assert.deepEqual(
      (await ops.conversation()).map((comment) => [comment.author, comment.body]),
      [[VIEWER, "looks fine"]],
    );
  });

  void test(`${adapter.name}: a merge at the head lands; its result names the commit, and the change reads merged`, async (t) => {
    const world = adapter.world(t, repo(t), adapter.ownColumn);
    const ops = world.change(1);
    const opened = await ops.open();
    const read = await ops.mergeGate("main");
    assert.equal(read.headBranch === null, false);
    assert.equal(read.target, "main");
    assert.deepEqual(read.stackLayers, []);
    const box = read.boxFor(NO_CHECKS, { mergeDisabled: false });
    assert.equal(box.headRefOid, opened.head);
    assert.equal(box.prState, "OPEN");
    assert.equal(box.canMerge, true);
    assert.ok(box.methods.includes("MERGE"));
    assert.ok(box.startActions.some((offer) => offer.action === "merge"));
    // Merging switched off offers nothing to start.
    assert.deepEqual(read.boxFor(NO_CHECKS, { mergeDisabled: true }).startActions, []);

    const submission = await ops.merge(
      { action: "direct_merge", method: "MERGE", sha: opened.head, bypass: false },
      { timeoutMs: 10_000 },
    );
    assert.equal(submission.outcome, "accepted");
    assert.equal(submission.origin, "ours");
    const result = await ops.mergeResult(submission.uuid!, { timeoutMs: 10_000 });
    assert.equal(result.kind === "status" && result.status, "merged");
    const sha = result.kind === "status" ? result.sha : undefined;
    assert.equal(typeof sha, "string");
    const after = await ops.open();
    assert.equal(after.state, "merged");
    assert.equal(after.lifecycle.merged?.commitOid, sha);
    // A push after the merge leaves the change at the head that merged.
    world.push(1);
    assert.equal((await ops.open()).head, opened.head);
    assert.equal((await ops.status()).prState, "MERGED");
    const again = await ops.mergeGate("main");
    assert.equal(again.boxFor(NO_CHECKS, { mergeDisabled: false }).prState, "MERGED");
    assert.deepEqual(await ops.mergeSetLayers([read.changeId!], { timeoutMs: 10_000 }), [
      { number: 1, outcome: "merged" },
    ]);
  });

  void test(`${adapter.name}: a merge of a head that moved is refused as such, and merges nothing`, async (t) => {
    const fixture = repo(t);
    const ops = adapter.world(t, fixture, adapter.ownColumn).change(1);
    const submission = await ops.merge(
      { action: "direct_merge", method: "MERGE", sha: fixture.commits[0], bypass: false },
      { timeoutMs: 10_000 },
    );
    assert.equal(submission.outcome, "rejected");
    assert.equal(submission.details?.code, "head_moved");
    assert.equal((await ops.open()).state, "open");
  });

  void test(`${adapter.name}: a merge of the head read before a push is refused, and merges nothing`, async (t) => {
    const world = adapter.world(t, repo(t), adapter.ownColumn);
    const ops = world.change(1);
    const read = await ops.mergeGate("main");
    const { headRefOid } = read.boxFor(NO_CHECKS, { mergeDisabled: false });
    const pushed = world.push(1);
    const submission = await ops.merge(
      { action: "direct_merge", method: "MERGE", sha: headRefOid, bypass: false },
      { timeoutMs: 10_000 },
    );
    assert.equal(submission.outcome, "rejected");
    assert.equal(submission.details?.code, "head_moved");
    const after = await ops.open();
    assert.equal(after.state, "open");
    assert.equal(after.head, pushed);
  });

  void test(`${adapter.name}: a draft is not merged: the merge refuses what its gate refuses`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(2);
    const { head } = await ops.open();
    const box = (await ops.mergeGate("main")).boxFor(NO_CHECKS, { mergeDisabled: false });
    assert.equal(box.isDraft, true);
    assert.equal(
      box.startActions.some((offer) => offer.action === "merge"),
      false,
    );
    const submission = await ops.merge(
      { action: "direct_merge", method: "MERGE", sha: head, bypass: false },
      { timeoutMs: 10_000 },
    );
    assert.equal(submission.outcome, "rejected");
    assert.equal(submission.details?.code, "not_mergeable");
    assert.equal((await ops.open()).state, "open");
  });

  void test(`${adapter.name}: a second merge finds the first, at its commit`, async (t) => {
    const ops = adapter.world(t, repo(t), adapter.ownColumn).change(1);
    const { head } = await ops.open();
    const request = { action: "direct_merge", method: "SQUASH", sha: head, bypass: false } as const;
    const first = await ops.merge(request, { timeoutMs: 10_000 });
    const result = await ops.mergeResult(first.uuid!, { timeoutMs: 10_000 });
    const second = await ops.merge(request, { timeoutMs: 10_000 });
    assert.equal(second.outcome, "already");
    assert.equal(second.status, "merged");
    assert.equal(second.details?.sha, result.kind === "status" ? result.sha : null);
  });

  void test(`${adapter.name}: a merge the provider never took has no result`, async (t) => {
    const ops = adapter.world(t, repo(t), adapter.ownColumn).change(1);
    assert.deepEqual(await ops.mergeResult("no-such-merge", { timeoutMs: 10_000 }), {
      kind: "not_found",
    });
  });

  void test(`${adapter.name}: the head branch is read and deleted, and then reads as gone`, async (t) => {
    const ops = adapter.world(t, repo(t), adapter.ownColumn).change(1);
    const { head } = await ops.open();
    const read = await ops.mergeGate("main");
    const branch = read.headBranch!;
    assert.equal(read.boxFor(NO_CHECKS, { mergeDisabled: false }).branchDeletion.offered, true);
    assert.equal(await ops.branchHead(branch), head);
    await ops.deleteBranch(branch);
    assert.equal(await ops.branchHead(branch), null);
    const after = await ops.mergeGate("main");
    assert.equal(after.headBranch, null);
    assert.equal(
      after.boxFor(NO_CHECKS, { mergeDisabled: false }).branchDeletion.headRefDeleted,
      true,
    );
    // The change keeps its head without its branch.
    assert.equal((await ops.open()).head, head);
  });

  void test(`${adapter.name}: merge writes a column lacks are refused`, async (t) => {
    const ops = adapter.world(t, repo(t), NO_CAPABILITIES).change(1);
    const { head } = await ops.open();
    const refusals: [string, () => Promise<unknown>][] = [
      ["enableAutoMerge", () => ops.enableAutoMerge({ expectedHeadOid: head })],
      ["disableAutoMerge", () => ops.disableAutoMerge()],
      ["dequeue", () => ops.dequeue()],
      ["updateBranch", () => ops.updateBranch({ expectedHeadOid: head, method: "MERGE" })],
      [
        "rebaseStack",
        () =>
          ops.rebaseStack({ layers: [], requireLiveWriter: () => {}, beforePush: async () => {} }),
      ],
      ["queueExists", () => ops.queueExists("main")],
      [
        "merge through a queue",
        () => ops.merge({ action: "merge_queue", sha: head }, { timeoutMs: 10_000 }),
      ],
    ];
    for (const [name, write] of refusals) {
      await assert.rejects(write, UnsupportedCapabilityError, name);
    }
    assert.equal((await ops.open()).state, "open");
  });

  void test(`${adapter.name}: a base with no merge queue reads as none`, async (t) => {
    const ops = adapter.world(t, repo(t), ALL_ON).change(1);
    assert.equal(await ops.queueExists("main"), false);
  });

  void test(`${adapter.name}: every commit of the change has its checks entry, and a whole first page has no more`, async (t) => {
    const ops = adapter.world(t, repo(t), adapter.ownColumn).change(1);
    const { commits } = await ops.open();
    const all = await ops.commitChecks();
    assert.deepEqual(
      [...all.keys()],
      commits.map((commit) => commit.oid),
    );
    const first = await ops.commitChecksFirstPage();
    assert.equal(first.cursor, null);
    assert.deepEqual(first.checks, all);
  });

  void test(`${adapter.name}: annotations are refused without ciAnnotations, and a commit with no runs annotates nothing`, async (t) => {
    const fixture = repo(t);
    const without = adapter.world(t, fixture, NO_CAPABILITIES).change(1);
    await assert.rejects(without.checkAnnotations(fixture.commits[1]), UnsupportedCapabilityError);
    const ops = adapter.world(t, fixture, ALL_ON).change(1);
    const read = await ops.checkAnnotations(fixture.commits[1]);
    assert.equal(read.commit, fixture.commits[1]);
    assert.deepEqual([read.annotations, read.runs, read.drain], [[], [], undefined]);
  });

  void test(`${adapter.name}: the viewer is who acts on the change`, async (t) => {
    const ops = adapter.world(t, repo(t), adapter.ownColumn).change(1);
    assert.equal(await ops.viewer(), VIEWER);
  });

  void test(`${adapter.name}: no data for a capability its own column declares false`, async (t) => {
    const ops = adapter.world(t, repo(t), adapter.ownColumn).change(2);
    assert.deepEqual(dataForAbsent(adapter.ownColumn, await exercise(ops)), []);
  });
}

void test("the contract check finds data for an absent capability (positive control)", async (t) => {
  const answers = await exercise(github.world(t, repo(t), ALL_ON).change(2));
  assert.deepEqual(dataForAbsent(NO_CAPABILITIES, answers).toSorted(), [
    "batchedReview",
    "draftState",
    "reactions",
  ]);
});

// Every slice capability, on and off, on every adapter: data for it only where it is on.
for (const adapter of ADAPTERS) {
  for (const capability of ["draftState", "reactions", "batchedReview"] as const) {
    void test(`${adapter.name}: data for ${capability} under a column with only it`, async (t) => {
      const ops = adapter.world(t, repo(t), { ...NO_CAPABILITIES, [capability]: true }).change(2);
      assert.deepEqual(dataForAbsent(NO_CAPABILITIES, await exercise(ops)), [capability]);
    });
    void test(`${adapter.name}: no data for ${capability} under a column that declares it false`, async (t) => {
      const column = { ...ALL_ON, [capability]: false };
      const ops = adapter.world(t, repo(t), column).change(2);
      assert.deepEqual(dataForAbsent(column, await exercise(ops)), []);
    });
  }
}

void test("github: without batchedReview the published comments stay and only pending ones go", async (t) => {
  const fixture = repo(t);
  const on = github.world(t, fixture, ALL_ON).change(2);
  assert.deepEqual(commentsByRoot(await on.threads()), {
    published: [
      ["published", false],
      ["pending reply", true],
    ],
  });
  const off = github.world(t, fixture, { ...ALL_ON, batchedReview: false }).change(2);
  const [seeded] = await off.threads();
  await off.reply(seeded!.id, "joins the pending review");
  assert.deepEqual(commentsByRoot(await off.threads()), { published: [["published", false]] });
});

void test("local: without batchedReview every comment and reply is published and stays", async (t) => {
  const fixture = repo(t);
  const ops = local.world(t, fixture, LOCAL_TEST_COLUMN).change(1);
  assert.equal(ops.capabilities.batchedReview, false);
  const id = await ops.postComment(fixture.commits[1], {
    path: "b.ts",
    subjectType: "FILE",
    body: "root",
  });
  await ops.reply((await ops.threads()).find((thread) => thread.comments[0]?.id === id)!.id, "re");
  assert.deepEqual(commentsByRoot(await ops.threads()), {
    root: [
      ["root", false],
      ["re", false],
    ],
  });
});

void test("github: a single comment GitHub refuses while a review is pending is named as such", async (t) => {
  const fixture = repo(t);
  const gh = fakeGitHub(t, { login: VIEWER });
  serveGitHubChanges(gh, VIEWER, [githubPr(fixture, 1)]);
  gh.respondWhen("/comments", {
    status: 422,
    body: { message: "user_id can only have one pending review per pull request" },
  });
  const ops = githubChangeOperations(gh.github, { repo: "octo/widgets", number: 1 }, ALL_ON);
  await assert.rejects(
    ops.postComment(fixture.commits[1], { path: "b.ts", subjectType: "FILE", body: "x" }),
    ReviewAlreadyPendingError,
  );
});

void test("github: a merge write refused for single sign-on names the org on the account's own host", async (t) => {
  const host = "ghe.example";
  const gh = fakeGitHub(t, {
    host,
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat")],
    }),
  });
  await gh.account.ready;
  gh.respondWhen("deleteRef(", {
    status: 403,
    headers: { "x-github-sso": `required; url=https://${host}/orgs/my-org/sso` },
    body: { message: "Resource protected by organization SAML enforcement" },
  });
  const ops = githubChangeOperations(gh.github, { repo: "octo/widgets", number: 1 }, ALL_ON);
  await assert.rejects(ops.deleteBranch("REF_1"), {
    name: "MergeWriteRefusedError",
    message: "Authorize purr for my-org's single sign-on.",
  });
});

void test("github: a comment joining a review at an earlier commit is checked against where GitHub put it", async (t) => {
  const fixture = repo(t);
  const gh = fakeGitHub(t, { login: VIEWER });
  serveGitHubChanges(gh, VIEWER, [githubPr(fixture, 1)]);
  const row = { type: "add" as const, text: "export const a = 2;", oldNumber: null, newNumber: 1 };
  const ops = githubChangeOperations(
    gh.github,
    { repo: "octo/widgets", number: 1 },
    ALL_ON,
    async (_commit, _path, _side, line) => (line === 1 ? { position: 2, row } : null),
  );
  const id = await ops.startReview({ body: "overall" });
  const comment = { path: "a.ts", subjectType: "LINE", line: 1, side: "RIGHT", body: "x" } as const;
  const placedAt = (diffHunk: string) =>
    JSON.stringify({
      data: { addPullRequestReviewComment: { comment: { id: "PRRC_at", diffHunk } } },
    });

  gh.respondWhen(
    "addPullRequestReviewComment(",
    placedAt("@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;"),
  );
  await ops.addToReviewAt(id, fixture.commits[0], comment);

  gh.respondWhen("addPullRequestReviewComment(", placedAt("@@ -1 +1 @@\n-export const a = 1;"));
  gh.respondWhen("deletePullRequestReviewComment(", JSON.stringify({ data: {} }));
  await assert.rejects(
    ops.addToReviewAt(id, fixture.commits[0], comment),
    (error: unknown) => error instanceof CommentMisplacedError && error.withdrawn,
  );

  await assert.rejects(
    ops.addToReviewAt(id, fixture.commits[0], { ...comment, line: 10 }),
    LineOutsideDiffError,
  );
});

void test("local: a comment joins the pending review at an earlier commit", async (t) => {
  const fixture = repo(t);
  const ops = local.world(t, fixture, ALL_ON).change(1);
  const id = await ops.startReview({ body: "overall" });
  await ops.addToReviewAt(id, fixture.commits[0], {
    path: "a.ts",
    subjectType: "LINE",
    line: 1,
    side: "RIGHT",
    body: "x",
  });
  const [joined] = await ops.threads();
  assert.equal(joined?.originalCommit, fixture.commits[0]);
  assert.equal(joined?.comments[0]?.pending, true);
});

void test("github: a pending review started without an overall comment refuses one, as such", async (t) => {
  const ops = github.world(t, repo(t), ALL_ON).change(2);
  const pending = await ops.pendingReview();
  await assert.rejects(ops.setReviewBody(pending!.id, "overall"), ReviewBodyRefusedError);
});

void test("local: a pending review's overall comment is set, and submitted with it", async (t) => {
  const ops = local.world(t, repo(t), ALL_ON).change(2);
  const pending = await ops.pendingReview();
  await ops.setReviewBody(pending!.id, "overall");
  assert.equal((await ops.pendingReview())?.body, "overall");
  await ops.submitReview(pending!.id, "COMMENT");
  const [review] = (await ops.timeline()).filter((event) => event.type === "review");
  assert.equal(review?.body, "overall");
});

void test("github: once an open finds the change at its new location, reads follow it", async (t) => {
  const fixture = repo(t);
  const gh = fakeGitHub(t, { login: VIEWER });
  serveGitHubChanges(gh, VIEWER, [
    { ...githubPr(fixture, 1), movedFrom: { owner: "octo", name: "old" } },
  ]);
  const ops = githubChangeOperations(
    gh.github,
    { repo: "octo/old", number: 1, id: "PR_1" },
    PROVIDER_COLUMNS.github,
  );
  assert.equal((await ops.open()).id, "PR_1");
  await ops.postConversationComment("after the move");
  const id = await ops.postComment(fixture.commits[1], {
    path: "b.ts",
    subjectType: "FILE",
    body: "after the move",
  });
  assert.deepEqual(
    (await ops.conversation()).map((comment) => comment.body),
    ["after the move"],
  );
  assert.ok((await ops.threads()).some((thread) => thread.comments[0]?.id === id));
});

void test("local: the change's update time moves with a write, never with a read", async (t) => {
  const fixture = repo(t);
  let tick = 0;
  const ops = createLocalProvider({
    repo: fixture.dir,
    viewer: VIEWER,
    now: () => new Date(Date.UTC(2026, 11, 1, 0, 0, ++tick)).toISOString(),
  }).change({
    number: 1,
    title: "Change a, add b",
    body: "Two commits.",
    author: "hubot",
    baseBranch: "main",
    headBranch: "feature",
  });
  const first = (await ops.status()).updatedAt;
  assert.equal((await ops.status()).updatedAt, first, "a second read is no activity");
  assert.equal((await ops.open()).updatedAt, first);
  await ops.postConversationComment("hello");
  const written = (await ops.status()).updatedAt;
  assert.ok(written > first, "a comment is activity");
  assert.equal((await ops.status()).updatedAt, written);
});

void test("github: a status read bound to its pull request follows it when the address names another", async (t) => {
  const fixture = repo(t);
  const gh = fakeGitHub(t, { login: VIEWER });
  serveGitHubChanges(gh, VIEWER, [
    { ...githubPr(fixture, 1), movedFrom: { owner: "octo", name: "old" } },
  ]);
  const ops = githubChangeOperations(
    gh.github,
    { repo: "octo/old", number: 1, id: "PR_1" },
    ALL_ON,
  );
  assert.equal((await ops.status()).headOid, fixture.commits[1]);
});

// A commit status as each provider reports it: a status, read by its context and state alone.
const statusAt = (fixture: Repo) => ({
  [fixture.commits[1]]: [{ context: "build", state: "SUCCESS" }],
});
for (const [name, checksOf] of [
  [
    "github",
    async (t: TestContext, fixture: Repo) => {
      const gh = fakeGitHub(t, { login: VIEWER });
      serveGitHubChanges(gh, VIEWER, [{ ...githubPr(fixture, 1), statuses: statusAt(fixture) }]);
      return githubChangeOperations(gh.github, { repo: "octo/widgets", number: 1 }, ALL_ON);
    },
  ],
  [
    "local",
    async (_t: TestContext, fixture: Repo) =>
      createLocalProvider({
        repo: fixture.dir,
        viewer: VIEWER,
        now: () => "2026-12-01T00:00:00Z",
      }).change({
        number: 1,
        title: "Change a, add b",
        body: "Two commits.",
        author: "hubot",
        baseBranch: "main",
        headBranch: "feature",
        statuses: statusAt(fixture),
      }),
  ],
] as const) {
  void test(`${name}: a commit status reads as a completed, successful check named by its context`, async (t) => {
    const fixture = repo(t);
    const ops = await checksOf(t, fixture);
    const checks = await ops.commitChecks();
    assert.equal(checks.get(fixture.commits[0]), null);
    assert.deepEqual(
      computeChecksRollup(checks.get(fixture.commits[1]) ?? []).checks.map(
        ({ name: check, status, conclusion }) => [check, status, conclusion],
      ),
      [["build", "COMPLETED", "SUCCESS"]],
    );
  });
}

void test("github: a commit's checks and the lines its completed runs annotate read back", async (t) => {
  const fixture = repo(t);
  const gh = fakeGitHub(t, { login: VIEWER });
  serveGitHubChanges(gh, VIEWER, [
    {
      ...githubPr(fixture, 1),
      checkRuns: {
        [fixture.commits[1]]: [{ name: "lint", conclusion: "FAILURE", path: "b.ts", line: 1 }],
      },
    },
  ]);
  const ops = githubChangeOperations(gh.github, { repo: "octo/widgets", number: 1 }, ALL_ON);
  const checks = await ops.commitChecks();
  assert.equal(checks.get(fixture.commits[0]), null);
  assert.deepEqual(
    checks.get(fixture.commits[1])?.map(({ name, conclusion }) => [name, conclusion]),
    [["lint", "FAILURE"]],
  );
  const read = await ops.checkAnnotations(fixture.commits[1]);
  assert.deepEqual(
    read.annotations.map(({ path, message }) => [path, message]),
    [["b.ts", "lint failed here"]],
  );
  assert.deepEqual(
    read.runs.map(({ checkName }) => checkName),
    ["lint"],
  );
});

void test("local: a push while merging moves nothing: the merge is refused as a moved head", async (t) => {
  const fixture = repo(t);
  let pushed: string | null = null;
  const provider = createLocalProvider({
    repo: fixture.dir,
    viewer: VIEWER,
    now: () => "2026-12-01T00:00:00Z",
    beforeMergeWrite: async () => {
      pushed = pushOnto(fixture);
    },
  });
  const ops = provider.change({
    number: 1,
    title: "Change a, add b",
    body: "",
    author: "hubot",
    baseBranch: "main",
    headBranch: "feature",
  });
  const { head } = await ops.open();
  const submission = await ops.merge(
    { action: "direct_merge", method: "MERGE", sha: head, bypass: false },
    { timeoutMs: 10_000 },
  );
  assert.equal(submission.outcome, "rejected");
  assert.equal(submission.details?.code, "head_moved");
  // The base never moved, and the change is open at the pushed head.
  assert.equal(await localGit(fixture.dir)(["rev-parse", "main"]), fixture.base);
  const after = await ops.open();
  assert.equal(after.state, "open");
  assert.equal(after.head, pushed);
});

void test("github: a merge result read for a pull request no id finds is gone, whoever reads", async (t) => {
  const fixture = repo(t);
  const gh = fakeGitHub(t, { login: VIEWER });
  serveGitHubChanges(gh, VIEWER, [githubPr(fixture, 1)]);
  const ops = githubChangeOperations(
    gh.github,
    { repo: "octo/widgets", number: 1, id: "PR_deleted" },
    PROVIDER_COLUMNS.github,
  );
  assert.deepEqual(await ops.mergeResult("u-1", { timeoutMs: 10_000 }), {
    kind: "not_found",
    gone: true,
  });
});

void test("a failed merge read or write means its named code and words, and nothing else's", () => {
  assert.deepEqual(
    mergeFailureOf(
      new MergeWriteRefusedError("already_up_to_date", "head sha didn't match", {
        httpStatus: 422,
      }),
    ),
    { code: "already_up_to_date", message: "head sha didn't match" },
  );
  // Words a provider's table would name are not read here.
  assert.deepEqual(mergeFailureOf(new Error("Head branch was modified")), {
    code: "unknown",
    message: "Head branch was modified",
  });
});

void test("the merge workflow reads no provider's wording: only GitHub's adapter classifies it", () => {
  const root = join(import.meta.dirname, "..", "src");
  const readers = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts"))
    .filter((path) =>
      /from "[./]*(?:providers\/github\/)?mergeErrors\.ts"/.test(
        readFileSync(join(root, path), "utf8"),
      ),
    )
    .map((path) => path.split(sep).join("/"));
  assert.deepEqual(readers, ["providers/github/operations.ts"]);
  const service = readFileSync(join(root, "mergeService.ts"), "utf8");
  assert.doesNotMatch(service, /githubErrors\.ts|GitHubApiError/);
});

void test("local: a ref write git refuses with neither branch moved is git's failure, not a moved branch", async (t) => {
  const fixture = repo(t);
  const lock = join(fixture.dir, ".git", "refs", "heads", "feature.lock");
  const provider = createLocalProvider({
    repo: fixture.dir,
    viewer: VIEWER,
    now: () => "2026-12-01T00:00:00Z",
    // Another git process holds the head branch's lock while the merge moves its refs.
    beforeMergeWrite: async () => {
      writeFileSync(lock, "");
    },
  });
  const ops = provider.change({
    number: 1,
    title: "Change a, add b",
    body: "",
    author: "hubot",
    baseBranch: "main",
    headBranch: "feature",
  });
  const { head } = await ops.open();
  await assert.rejects(
    ops.merge(
      { action: "direct_merge", method: "MERGE", sha: head, bypass: false },
      { timeoutMs: 10_000 },
    ),
    /feature\.lock/,
  );
  assert.equal(await localGit(fixture.dir)(["rev-parse", "main"]), fixture.base);
  assert.equal((await ops.open()).state, "open");
});

void test("github: a first page with a next page is not the whole commit list", async (t) => {
  const fixture = repo(t);
  const gh = fakeGitHub(t, { login: VIEWER });
  // GitHub's count can lag its pages; a named next page still means more commits.
  serveGitHubChanges(gh, VIEWER, [
    {
      ...githubPr(fixture, 1),
      commits: [fixture.commits[0]],
      totalCommits: 1,
      commitsEndCursor: "cursor-1",
    },
  ]);
  const ops = githubChangeOperations(
    gh.github,
    { repo: "octo/widgets", number: 1 },
    PROVIDER_COLUMNS.github,
  );
  const opened = await ops.open();
  assert.deepEqual(
    opened.commits.map((commit) => commit.oid),
    [fixture.commits[0]],
  );
  assert.equal(opened.commitsCursor, "cursor-1");
});

void test("every provider's column declares every capability, true or false, and every production provider runs the contract", () => {
  const columns: (readonly [string, ProviderCapabilities])[] = [
    ...ADAPTERS.map((adapter) => [`${adapter.name} (contract)`, adapter.ownColumn] as const),
    ...Object.entries(PROVIDER_COLUMNS),
    ["none", NO_CAPABILITIES],
  ];
  for (const [name, column] of columns) {
    assert.deepEqual(
      Object.keys(column).toSorted(),
      [...PROVIDER_CAPABILITY_NAMES].toSorted(),
      `${name} names every capability and nothing else`,
    );
    for (const capability of PROVIDER_CAPABILITY_NAMES) {
      assert.equal(typeof column[capability], "boolean", `${name}.${capability}`);
    }
  }
  // A production provider is held to the operation contract, under its own column.
  for (const [provider, column] of Object.entries(PROVIDER_COLUMNS)) {
    assert.equal(
      ADAPTERS.find((adapter) => adapter.name === provider)?.ownColumn,
      column,
      provider,
    );
  }
});

void test("local: a comment is anchored only at a commit of the change", async (t) => {
  const fixture = repo(t);
  const ops = local.world(t, fixture, LOCAL_TEST_COLUMN).change(1);
  await assert.rejects(
    ops.postComment(fixture.base, { path: "a.ts", subjectType: "FILE", body: "x" }),
    /is not a commit of change 1/,
  );
  assert.deepEqual(await ops.threads(), []);
});

void test("local: a thread is outdated only once its file changes after the commit it was written at", async (t) => {
  const fixture = repo(t);
  const ops = local.world(t, fixture, LOCAL_TEST_COLUMN).change(1);
  await ops.postComment(fixture.commits[0], {
    path: "a.ts",
    subjectType: "LINE",
    line: 1,
    side: "RIGHT",
    body: "on a",
  });
  // The second commit added b.ts only: a.ts's line is unchanged at head.
  assert.equal((await ops.threads())[0]?.isOutdated, false);
  writeFileSync(join(fixture.dir, "a.ts"), "export const a = 3;\n");
  builderGit("-C", fixture.dir, "commit", "-qam", "change a again");
  assert.equal((await ops.threads())[0]?.isOutdated, true);
});

void test("local: git runs with the allowlisted environment, never the parent's credentials", async (t) => {
  const fixture = repo(t);
  const sentinel = "sentinel-token-value";
  const saved = { GH_TOKEN: process.env.GH_TOKEN, PURR_GIT_TOKEN: process.env.PURR_GIT_TOKEN };
  process.env.GH_TOKEN = sentinel;
  process.env.PURR_GIT_TOKEN = sentinel;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  assert.deepEqual(Object.keys(localGitEnv()).toSorted(), [
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_PROTOCOL_FROM_USER",
    "GIT_TERMINAL_PROMPT",
    "LANG",
    "LC_ALL",
    "PATH",
  ]);
  // What a git child actually receives, printed by a shell alias git runs.
  const childEnv = await localGit(fixture.dir)(["-c", "alias.env-dump=!env", "env-dump"]);
  assert.ok(!childEnv.includes(sentinel), "no credential variable reaches the git child");
  assert.ok(!/^HOME=/m.test(childEnv), "no HOME reaches the git child");
});

void test("only GitHub's adapter calls the client's thread and comment operations", () => {
  const root = join(import.meta.dirname, "..", "src");
  // A client's call, not the outbox's own callbacks of the same names (`deps.replyToThread`).
  const calls =
    /(?<!deps)\.(listReviewThreads|listConversationComments|createSingleComment|replyToThread|addConversationComment|listTimeline|getPendingReview|createPendingReview|createPendingReviewWithThreads?|createPendingReviewAtCommit|addReviewThread|addReviewCommentAtCommit|updatePendingReviewBody|submitPendingReview|deletePendingReview|removeReviewRequest|addAssignee|removeAssignee|listMentionableUsers|viewerLastReview|viewedStates|setViewed|pullRequestStatusFor|pullRequestObservationFor|commitChecksRollups|drainCommitChecksRollups|checkAnnotationsFor)\(/;
  const callers = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts") && path !== "github.ts")
    .filter((path) => calls.test(readFileSync(join(root, path), "utf8")))
    .map((path) => path.split(sep).join("/"));
  assert.deepEqual(callers, ["providers/github/operations.ts"]);
});

void test("a pending review is no reviewer's state where the provider has no pending reviews", () => {
  const pr = normalizePullRequest(
    mapGhPullRequest(
      rawPr({
        latestReviews: [
          {
            author: { login: "viewer" },
            state: "PENDING",
            commit: { oid: "a".repeat(40) },
            submittedAt: null,
          },
          {
            author: { login: "bob" },
            state: "APPROVED",
            commit: { oid: "a".repeat(40) },
            submittedAt: null,
          },
        ],
      }),
    ),
  );
  const batched = { ...NO_CAPABILITIES, batchedReview: true };
  const states = (change: Change) =>
    new Map(change.review.reviewers.map((reviewer) => [reviewer.login, reviewer.state]));
  // Built from a live answer, and restored from a saved one.
  for (const mapped of [
    (caps: typeof NO_CAPABILITIES) => githubSessionChange(pr, caps).pr,
    (caps: typeof NO_CAPABILITIES) => githubRestoredChange({ provider: "github", pr }, caps).pr,
  ]) {
    assert.deepEqual(states(mapped(NO_CAPABILITIES)), new Map([["bob", "APPROVED"]]));
    assert.deepEqual(
      states(mapped(batched)),
      new Map([
        ["bob", "APPROVED"],
        ["viewer", "PENDING"],
      ]),
    );
  }
});

/**
 * A local provider's storage for one test: its origin (the `repo` fixture) and change 1's
 * repository, both in the local provider namespace under the test's own state and cache dirs,
 * where a local provider's git runs.
 */
const localChangeStorage = (t: TestContext): { fixture: Repo; clone: string } => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-local-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-local-cache-"),
  });
  const origin = localOriginDir(TEST_PROVIDER, "sandbox");
  mkdirSync(origin, { recursive: true });
  return { fixture: repo(t, origin), clone: localChangeDir("repos", TEST_PROVIDER, "sandbox", 1) };
};

/** A change of the local provider over `fixture`, as a session's source, and the change opened. */
const localSessionSource = async (fixture: Repo, column: ProviderCapabilities) => {
  const source = createLocalProvider({
    repo: fixture.dir,
    viewer: VIEWER,
    now: () => "2026-12-01T00:00:00Z",
    capabilities: column,
  }).source({
    number: 1,
    title: "Change a, add b",
    body: "Two commits.",
    author: "hubot",
    baseBranch: "main",
    headBranch: "feature",
  });
  return { source, opened: await source.operations.open() };
};

void test("a local change builds with its provider's fetch, and its session never uses a GitHub client or lease", async (t) => {
  const { fixture, clone } = localChangeStorage(t);
  // Every capability on, so what keeps GitHub out is the dispatch on the provider, not a column.
  const { source } = await localSessionSource(fixture, ALL_ON);
  // A GitHub client, account and owner scope in the session's deps, as the server gives them:
  // recorded, never used.
  const gh = fakeGitHub(t, { login: VIEWER });
  await gh.account.ready;
  let leases = 0;
  const lease = gh.account.lease.bind(gh.account);
  gh.account.lease = (...args) => {
    leases += 1;
    return lease(...args);
  };

  const session = await buildLocalSession(await testChangeId(), source, {
    ledger: testLedger(emptyReviewState()),
    dir: clone,
    scope: gh.github.scope,
  });
  // Every GitHub read and write a session makes after its build.
  await prepareRemoteLastReview(session);
  await attachCommitChecks(session);
  await importViewedStates(session);
  assert.deepEqual(await syncViewed(session), { pushed: 0, total: 0, skipped: true });
  await migrateLocalDrafts(session);

  assert.equal(session.source.provider, "local");
  assert.equal(session.head, fixture.commits[1]);
  assert.deepEqual(
    session.pr.commits.map((commit) => commit.oid),
    fixture.commits,
  );
  assert.equal(
    builderGit("-C", clone, "cat-file", "-t", fixture.commits[1]).trim(),
    "commit",
    "the provider fetched the change into the clone",
  );
  assert.equal(prInfo(session).review.githubDecision, null);
  // The provider has no page for the change: the client is told there is nowhere to link.
  assert.equal(prInfo(session).url, null);
  assert.deepEqual(gh.requests(), []);
  assert.equal(leases, 0);
});

void test("where a change opens outside purr is its provider's answer: GitHub's page, or none", async (t) => {
  const fixture = repo(t);
  assert.equal(
    (await github.world(t, fixture, ALL_ON).change(1).open()).url,
    "https://github.com/octo/widgets/pull/1",
  );
  assert.equal((await local.world(t, fixture, ALL_ON).change(1).open()).url, null);
});

/**
 * A local change's session, served beside a GitHub client and account that count every lease,
 * with the scope deps a server gives every session (they fetch as the serving GitHub account),
 * GitHub unreachable, and a clock the test moves.
 */
const localSessionBesideGitHub = async (t: TestContext, fixture: Repo, clone: string) => {
  const { source } = await localSessionSource(fixture, ALL_ON);
  const gh = fakeGitHub(t, { login: VIEWER });
  await gh.account.ready;
  const counted = { leases: 0, now: Date.now() };
  const lease = gh.account.lease.bind(gh.account);
  gh.account.lease = (...args) => {
    counted.leases += 1;
    return lease(...args);
  };
  const session = await buildLocalSession(await testChangeId(), source, {
    ledger: testLedger(emptyReviewState()),
    dir: clone,
    scope: gh.github.scope,
  });
  const deps = {
    ...createScopeDeps({
      account: gh.account,
      scope: gh.github.scope,
      connectivity: gh.connectivity,
    }),
    isOnline: () => false,
    now: () => counted.now,
  };
  const present = (oid: string): boolean =>
    builderGit("-C", clone, "rev-list", "--all").split("\n").includes(oid);
  return { gh, counted, session, deps, present };
};

void test("a local change fetches a commit its clone misses from its provider, holding no account", async (t) => {
  const { fixture, clone } = localChangeStorage(t);
  const { gh, counted, session, deps, present } = await localSessionBesideGitHub(t, fixture, clone);

  // A commit that lands in the provider's repository after the clone was filled.
  const reviewed = pushOnto(fixture);
  assert.equal(present(reviewed), false);
  assert.deepEqual(await recoverReviewed(session, reviewed, deps), {
    fetched: true,
    offline: false,
  });
  assert.equal(present(reviewed), true);

  // Another, after that fetch.
  writeFileSync(join(fixture.dir, "later.ts"), "export const later = 1;\n");
  builderGit("-C", fixture.dir, "add", "later.ts");
  builderGit("-C", fixture.dir, "commit", "-qm", "later");
  const since = builderGit("-C", fixture.dir, "rev-parse", "HEAD");
  assert.equal(present(since), false);
  // A review the provider reported at a commit the clone has not seen yet.
  session.reviewCommits = [since];
  await ensureScope(session, { kind: "since", oid: since }, deps);
  assert.equal(present(since), true, "the since scope fetched its reviewed commit");
  assert.deepEqual(gh.requests(), []);
  assert.equal(counted.leases, 0);
});

void test("a local change retries a commit its provider lacked, with GitHub unreachable", async (t) => {
  const { fixture, clone } = localChangeStorage(t);
  const { gh, counted, session, deps, present } = await localSessionBesideGitHub(t, fixture, clone);
  // A commit the provider's repository holds on no branch yet: no fetch can bring it.
  const git = (...args: string[]) => builderGit("-C", fixture.dir, ...args);
  git("checkout", "-qb", "later");
  writeFileSync(join(fixture.dir, "later.ts"), "export const later = 1;\n");
  git("add", "later.ts");
  git("commit", "-qm", "later");
  const since = git("rev-parse", "HEAD");
  git("checkout", "-q", "feature");
  git("branch", "-D", "later");
  session.reviewCommits = [since];

  const missed = await ensureScope(session, { kind: "since", oid: since }, deps);
  assert.equal(missed.baseline, "unavailable");
  assert.equal(present(since), false);

  // The provider gains it; once the retry interval has passed, the scope asks again.
  git("branch", "later", since);
  counted.now += FETCH_RETRY_MS;
  const found = await ensureScope(session, { kind: "since", oid: since }, deps);
  assert.notEqual(found.baseline, "unavailable");
  assert.equal(present(since), true);
  assert.deepEqual(gh.requests(), []);
  assert.equal(counted.leases, 0);
});

void test("a polled status leaves out a pending reviewer by the same rule as an opened change", () => {
  const review = (state: string, login: string) => ({
    author: { login },
    state,
    commit: { oid: "a".repeat(40) },
    submittedAt: null,
  });
  const status = {
    headRefOid: "a".repeat(40),
    updatedAt: "2026-01-01T00:00:00Z",
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [review("PENDING", "viewer"), review("APPROVED", "bob")],
    state: "OPEN" as const,
    isDraft: false,
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
    mergeStateStatus: null,
    mergeable: null,
  };
  const logins = (capabilities: ProviderCapabilities) =>
    pollObservationFrom(status, capabilities).review?.reviewers.map((reviewer) => reviewer.login);
  assert.deepEqual(logins(NO_CAPABILITIES), ["bob"]);
  assert.deepEqual(logins({ ...NO_CAPABILITIES, batchedReview: true })?.toSorted(), [
    "bob",
    "viewer",
  ]);
});

void test("review state is derived in one place: GitHub's status module, under a column", () => {
  const root = join(import.meta.dirname, "..", "src");
  const derivers = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts") && path !== "reviewState.ts")
    .filter((path) => /\bderiveReviewState\(/.test(readFileSync(join(root, path), "utf8")))
    .map((path) => path.split(sep).join("/"));
  assert.deepEqual(derivers, ["providers/github/status.ts"]);
});
