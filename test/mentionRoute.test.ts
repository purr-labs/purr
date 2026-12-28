import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
// `mentionParticipants` (src/engine.ts): the PR author plus every
// thread/conversation comment's author, derived from the same gh calls the
// review payload already makes — this is the "participants" half of the
// `GET .../mentionable` route (the repo-wide half is `github.listMentionableUsers`,
// tested in test/githubReviews.test.ts; the merge/cache/degrade behavior is
// tested in isolation in test/mentions.test.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionChangeOf } from "./helpers/sessionChange.ts";

import type { PrInfo } from "@purr/api-types";
import { prInfo } from "../src/sessionPayload.ts";
import { mentionParticipants, reviewPayload } from "../src/engine.ts";
import { normalizePullRequest } from "../src/github.ts";
import { mapGhPullRequest } from "../src/prQueries.ts";
import { rawPr, type RawPrInput } from "./helpers/rawPrFixture.ts";
import { onlySignedIn } from "./helpers/accountFakes.ts";
import type { GitHubSession } from "../src/review.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";

const noReactions = { reactionGroups: [] };

/** A session double carrying only the fields `mentionParticipants` and the review-payload calls read. */
/** `author` overridable per test — e.g. a bot-authored PR (`is_bot`/`url`, see `github.ts#normalizeGhAuthor`). */
const fakeSession = (
  gh: FakeGitHub,
  author: { login: string; is_bot?: boolean; url?: string } | null = { login: "pr-author" },
): GitHubSession =>
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double, only repo/pr.id/pr.number/pr.author are read
  ({
    repo: "octo/widgets",
    pr: {
      id: "PR_7",
      number: 7,
      author: author && {
        login: author.login,
        ...(author.is_bot === undefined ? {} : { isBot: author.is_bot }),
        ...(author.url === undefined ? {} : { url: author.url }),
      },
    },
    head: "abc",
    base: "base",
    state: { collapsed: [], notes: [] },
    dir: "/tmp/does-not-matter",
    deps: { github: gh.github, connectivity: gh.connectivity },
  }) as unknown as GitHubSession;

/** The review read a mention list needs without a server: no outbox rows (no set of owners). */
const reviewOf = (session: GitHubSession) =>
  reviewPayload(session, false, {
    pendingDiscards: new Map(),
    capabilities: PROVIDER_COLUMNS.github,
    github: session.deps!.github!,
    connectivity: session.deps!.connectivity!,
    mergeOutbox: false,
    signedIn: onlySignedIn(null),
  });

/**
 * `{login}` for a `User` author, `{login, __typename: "Bot", url}` for a
 * `Bot` — mirrors exactly what `REVIEW_COMMENT_FIELDS`/`CONVERSATION_QUERY`/
 * the timeline's `PullRequestReview` node now request (src/github.ts).
 */
const wireAuthor = (login: string, botLogins: ReadonlySet<string>): Record<string, unknown> =>
  botLogins.has(login)
    ? { login, __typename: "Bot", url: `https://github.com/apps/${login}` }
    : { login, __typename: "User", url: `https://github.com/${login}` };

/**
 * `reviewPayload` fires its three gh calls concurrently (`Promise.all`), so
 * which physical process the OS schedules first is not deterministic —
 * FIFO-queued responses could land on the wrong call. `respondWhen` pins each
 * response to its query by content instead, so this is safe regardless of
 * scheduling order.
 */
const respondReviewPayload = (
  gh: FakeGitHub,
  {
    threadAuthors = [] as string[],
    conversationAuthors = [] as string[],
    reviewAuthors = [] as string[],
    botLogins = new Set<string>(),
  }: {
    threadAuthors?: string[];
    conversationAuthors?: string[];
    /** Submitted (non-PENDING) top-level reviews, `timelineItems`-shaped — a
     * summary-only review (no inline comments) never appears in `threadAuthors`. */
    reviewAuthors?: string[];
    /** Which of the above logins are real GraphQL `Bot` actors — everyone else is a `User`. */
    botLogins?: ReadonlySet<string>;
  } = {},
): void => {
  gh.respondWhen(
    "reviews(states:[PENDING]",
    JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }),
  );
  gh.respondWhen(
    "reviewThreads(first:50,after:$endCursor)",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: threadAuthors.map((login, i) => ({
                id: `T${i}`,
                isResolved: false,
                isOutdated: false,
                path: "a.ts",
                line: 1,
                startLine: null,
                originalLine: 1,
                diffSide: "RIGHT",
                startDiffSide: null,
                viewerCanResolve: true,
                viewerCanUnresolve: false,
                comments: {
                  nodes: [
                    {
                      id: `C${i}`,
                      databaseId: i,
                      body: "hi",
                      createdAt: "2026-01-01T00:00:00Z",
                      url: null,
                      state: "COMMENTED",
                      viewerCanUpdate: false,
                      viewerCanDelete: false,
                      author: wireAuthor(login, botLogins),
                      ...noReactions,
                    },
                  ],
                },
              })),
            },
          },
        },
      },
    }),
  );
  gh.respondWhen(
    "timelineItems(first:100,after:$endCursor",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            timelineItems: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: reviewAuthors.map((login, i) => ({
                __typename: "PullRequestReview",
                id: `PRR${i}`,
                state: "COMMENTED",
                body: "looks good",
                url: null,
                submittedAt: "2026-01-01T00:00:00Z",
                author: wireAuthor(login, botLogins),
                comments: { totalCount: 0 },
              })),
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
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: conversationAuthors.map((login, i) => ({
                id: `IC${i}`,
                databaseId: i,
                body: "hey",
                createdAt: "2026-01-01T00:00:00Z",
                viewerCanUpdate: false,
                viewerCanDelete: false,
                author: wireAuthor(login, botLogins),
                ...noReactions,
              })),
            },
          },
        },
      },
    }),
  );
};

void test("mentionParticipants returns just the author when there is no other activity", async (t) => {
  const gh = fakeGitHub(t);
  respondReviewPayload(gh);
  assert.deepEqual(await mentionParticipants(fakeSession(gh), reviewOf), {
    kind: "ok",
    value: [{ login: "pr-author" }],
  });
});

void test("mentionParticipants adds thread and conversation commenters, deduped and author-excluded", async (t) => {
  const gh = fakeGitHub(t);
  respondReviewPayload(gh, {
    threadAuthors: ["alice", "bob", "alice"],
    conversationAuthors: ["bob", "pr-author"],
  });
  const res = await mentionParticipants(fakeSession(gh), reviewOf);
  assert.deepEqual(res, {
    kind: "ok",
    value: [{ login: "pr-author" }, { login: "alice" }, { login: "bob" }],
  });
});

void test("mentionParticipants adds a timeline review's author even with no inline comments, tagged kind/url from its real __typename", async (t) => {
  const gh = fakeGitHub(t);
  // Copilot's PR-review bot commonly submits a summary-only review with zero
  // inline comments — it would never appear in `threadAuthors`, so without
  // scanning the timeline it wouldn't be offered as a mention candidate at
  // all, despite having visibly reviewed the PR. It's a REAL GraphQL `Bot`
  // (verified live), so its `kind`/`url` come from that, not from matching
  // the login against the well-known-bots list.
  respondReviewPayload(gh, {
    reviewAuthors: ["copilot-pull-request-reviewer"],
    botLogins: new Set(["copilot-pull-request-reviewer"]),
  });
  const res = await mentionParticipants(fakeSession(gh), reviewOf);
  assert.deepEqual(res, {
    kind: "ok",
    value: [
      { login: "pr-author" },
      {
        login: "copilot-pull-request-reviewer",
        kind: "bot",
        url: "https://github.com/apps/copilot-pull-request-reviewer",
      },
    ],
  });
});

void test("mentionParticipants dedupes a reviewer who ALSO left inline comments — one row, not two", async (t) => {
  const gh = fakeGitHub(t);
  respondReviewPayload(gh, {
    threadAuthors: ["alice"],
    reviewAuthors: ["alice"],
  });
  const res = await mentionParticipants(fakeSession(gh), reviewOf);
  assert.deepEqual(res, {
    kind: "ok",
    value: [{ login: "pr-author" }, { login: "alice" }],
  });
});

void test("mentionParticipants leaves a REAL User un-badged even when her login collides with a well-known bot's", async (t) => {
  const gh = fakeGitHub(t);
  // `claude` is a real, distinct human account today (verified live) IN
  // ADDITION to being a well-known bot login. GraphQL's own `__typename` on
  // her comment says `User` — `mentionParticipants` must take that at face
  // value and never infer "bot" from the login string alone.
  respondReviewPayload(gh, { conversationAuthors: ["claude"] });
  const res = await mentionParticipants(fakeSession(gh), reviewOf);
  assert.deepEqual(res, {
    kind: "ok",
    value: [{ login: "pr-author" }, { login: "claude" }],
  });
});

void test("mentionParticipants badges/links a bot-authored PR's own author (e.g. Dependabot-opened)", async (t) => {
  const gh = fakeGitHub(t);
  respondReviewPayload(gh);
  const session = fakeSession(gh, {
    login: "dependabot",
    is_bot: true,
    url: "https://github.com/apps/dependabot",
  });
  const res = await mentionParticipants(session, reviewOf);
  assert.deepEqual(res, {
    kind: "ok",
    value: [{ login: "dependabot", kind: "bot", url: "https://github.com/apps/dependabot" }],
  });
});

void test("mentionParticipants leaves a human PR author exactly as before (no kind/url)", async (t) => {
  const gh = fakeGitHub(t);
  respondReviewPayload(gh);
  const session = fakeSession(gh, { login: "pr-author", is_bot: false });
  const res = await mentionParticipants(session, reviewOf);
  assert.deepEqual(res, {
    kind: "ok",
    value: [{ login: "pr-author" }],
  });
});

void test("mentionParticipants returns no author candidate for a deleted/ghost account (author: null), without throwing", async (t) => {
  // Verified live: `gh pr view --json author` returns `{"author":null}` for
  // a PR whose author's account no longer exists — `normalizeGhAuthor`
  // (github.ts) used to dereference `.is_bot` unconditionally in this exact
  // path, a real TypeError that failed opening the PR outright.
  const gh = fakeGitHub(t);
  respondReviewPayload(gh, { conversationAuthors: ["alice"] });
  const res = await mentionParticipants(fakeSession(gh, null), reviewOf);
  assert.deepEqual(res, {
    kind: "ok",
    value: [{ login: "alice" }],
  });
});

void test("mentionParticipants degrades to just the author when the review payload fetch fails", async (t) => {
  const gh = fakeGitHub(t);
  // All three of `reviewPayload`'s concurrent calls fail — whichever one gets
  // scheduled first, the outcome (degrade to author-only) must be the same.
  gh.respond(
    { status: 500, body: { message: "API error" } },
    { status: 500, body: { message: "API error" } },
    { status: 500, body: { message: "API error" } },
  );
  const res = await mentionParticipants(fakeSession(gh), reviewOf);
  assert.deepEqual(res, {
    kind: "failure",
    value: [{ login: "pr-author" }],
  });
});

/** The client-facing PR info of a session whose PR has `author`, as the session route sends it. */
const prInfoWithAuthor = (author: RawPrInput["author"]): PrInfo =>
  prInfo(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- prInfo reads `pr` only
    sessionChangeOf(
      normalizePullRequest(mapGhPullRequest(rawPr({ author }))),
    ) as unknown as GitHubSession,
  );

void test("prInfo sends the PR author's known kind: a person's false too, a bot's own URL", () => {
  const person = prInfoWithAuthor({ login: "copilot", id: "U_copilot", name: "A person" });
  assert.equal(person.author, "copilot");
  assert.equal(person.authorIsBot, false);
  assert.ok(!("authorUrl" in person));
  const bot = prInfoWithAuthor({
    login: "app/ci",
    is_bot: true,
    url: "https://ghe.example:8443/apps/acme-ci",
  });
  assert.equal(bot.authorIsBot, true);
  assert.equal(bot.authorUrl, "https://ghe.example:8443/apps/acme-ci");
});

void test("prInfo spells the change's state and draft the way the wire does", () => {
  const infoOf = (input: RawPrInput) =>
    prInfo(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- prInfo reads `pr` only
      sessionChangeOf(
        normalizePullRequest(mapGhPullRequest(rawPr(input))),
      ) as unknown as GitHubSession,
    );
  assert.deepEqual(
    ["OPEN", "CLOSED", "MERGED"].map((state) => infoOf({ state }).state),
    ["OPEN", "CLOSED", "MERGED"],
  );
  assert.equal(infoOf({ isDraft: true }).isDraft, true);
  assert.equal(infoOf({ isDraft: false }).isDraft, false);
});

void test("prInfo spells the host's own review decision in its wire field", () => {
  const wireReviewOf = (reviewDecision: string) =>
    prInfo(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- prInfo reads `pr` only
      sessionChangeOf(
        normalizePullRequest(mapGhPullRequest(rawPr({ reviewDecision }))),
      ) as unknown as GitHubSession,
    ).review;
  assert.deepEqual(
    ["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED", ""].map((decision) => {
      const { githubDecision, reviewRequired } = wireReviewOf(decision);
      return [githubDecision, reviewRequired];
    }),
    [
      ["APPROVED", false],
      ["CHANGES_REQUESTED", false],
      ["REVIEW_REQUIRED", true],
      [null, false],
    ],
  );
});
