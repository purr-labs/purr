import { test } from "node:test";
import assert from "node:assert/strict";

import { defaultCaptureRunner } from "../../scripts/capturePrParity.ts";
import { asReviewCommentBody } from "../../src/writeBodies.ts";

interface GraphQLResult<T> {
  data?: T;
  errors?: { message: string }[];
}

const runGraphql = async <T>(query: string, variables: Record<string, unknown>): Promise<T> => {
  const raw = await defaultCaptureRunner.runGhGraphql(query, variables);
  const parsed: GraphQLResult<T> = JSON.parse(raw);
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((e) => e.message).join("; "));
  }
  if (!parsed.data) {
    throw new Error("Missing data in GraphQL response");
  }
  return parsed.data;
};

/**
 * Env-gated live check for cross-side LEFT -> RIGHT review comment ranges
 * (spec "Edited lines in Unified"): posts a real LEFT -> RIGHT range comment
 * to a PR specified by PURR_LIVE_MD_PR=owner/repo#number, reads the thread
 * back via GraphQL, asserts startDiffSide/diffSide/startLine/line, and deletes
 * the comment and pending review.
 */
void test("live GitHub check for LEFT -> RIGHT markdown comment ranges", async (t) => {
  const rawPr = process.env.PURR_LIVE_MD_PR;
  if (!rawPr || rawPr.trim() === "") {
    t.skip("PURR_LIVE_MD_PR not set");
    return;
  }

  const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(rawPr.trim());
  assert.ok(match, `Invalid PURR_LIVE_MD_PR=${rawPr}; expected owner/repo#number`);
  const owner = match[1]!;
  const repo = match[2]!;
  const number = Number.parseInt(match[3]!, 10);

  const path = process.env.PURR_LIVE_MD_PATH ?? "README.md";
  const startLine = Number.parseInt(process.env.PURR_LIVE_MD_START_LINE ?? "10", 10);
  const line = Number.parseInt(process.env.PURR_LIVE_MD_LINE ?? "12", 10);
  const body = `purr live check: LEFT ${startLine} -> RIGHT ${line}`;

  const validated = asReviewCommentBody({
    path,
    side: "RIGHT",
    line,
    startLine,
    startSide: "LEFT",
    body,
    mode: "review",
  });
  assert.equal(validated.subjectType, "LINE");
  assert.equal(validated.subjectType === "LINE" && validated.startSide, "LEFT");
  assert.equal(validated.subjectType === "LINE" && validated.startLine, startLine);
  assert.equal(validated.subjectType === "LINE" && validated.side, "RIGHT");
  assert.equal(validated.subjectType === "LINE" && validated.line, line);

  const prLookup = await runGraphql<{
    repository: { pullRequest: { id: string } | null } | null;
  }>(
    `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          id
        }
      }
    }`,
    { owner, repo, number },
  );
  const pullRequestId = prLookup.repository?.pullRequest?.id;
  assert.ok(pullRequestId, `Pull request ${rawPr} not found`);

  const createdReview = await runGraphql<{
    addPullRequestReview: { pullRequestReview: { id: string } };
  }>(
    `mutation($pullRequestId: ID!) {
      addPullRequestReview(input: { pullRequestId: $pullRequestId }) {
        pullRequestReview {
          id
        }
      }
    }`,
    { pullRequestId },
  );
  const reviewId = createdReview.addPullRequestReview.pullRequestReview.id;
  let commentId: string | null = null;

  try {
    const addedThread = await runGraphql<{
      addPullRequestReviewThread: {
        thread: {
          id: string;
          comments: { nodes: { id: string }[] };
        } | null;
      };
    }>(
      `mutation(
        $reviewId: ID!
        $path: String!
        $startSide: DiffSide!
        $startLine: Int!
        $side: DiffSide!
        $line: Int!
        $body: String!
      ) {
        addPullRequestReviewThread(
          input: {
            pullRequestReviewId: $reviewId
            path: $path
            startSide: $startSide
            startLine: $startLine
            side: $side
            line: $line
            subjectType: LINE
            body: $body
          }
        ) {
          thread {
            id
            comments(first: 1) {
              nodes {
                id
              }
            }
          }
        }
      }`,
      {
        reviewId,
        path,
        startSide: "LEFT",
        startLine,
        side: "RIGHT",
        line,
        body,
      },
    );

    const threadId = addedThread.addPullRequestReviewThread.thread?.id;
    assert.ok(threadId, "Expected GitHub to return a created review thread");
    commentId = addedThread.addPullRequestReviewThread.thread?.comments.nodes[0]?.id ?? null;

    const readBack = await runGraphql<{
      node: {
        path: string;
        startDiffSide: string | null;
        diffSide: string;
        startLine: number | null;
        line: number | null;
        originalStartLine: number | null;
        originalLine: number | null;
      } | null;
    }>(
      `query($threadId: ID!) {
        node(id: $threadId) {
          ... on PullRequestReviewThread {
            path
            startDiffSide
            diffSide
            startLine
            line
            originalStartLine
            originalLine
          }
        }
      }`,
      { threadId },
    );

    assert.ok(readBack.node, "Expected thread node to be readable via GraphQL");
    assert.equal(readBack.node.path, path);
    assert.equal(readBack.node.startDiffSide, "LEFT");
    assert.equal(readBack.node.diffSide, "RIGHT");
    assert.equal(readBack.node.startLine ?? readBack.node.originalStartLine, startLine);
    assert.equal(readBack.node.line ?? readBack.node.originalLine, line);
  } finally {
    if (commentId) {
      await runGraphql(
        `mutation($commentId: ID!) {
          deletePullRequestReviewComment(input: { id: $commentId }) {
            clientMutationId
          }
        }`,
        { commentId },
      ).catch(() => undefined);
    }
    await runGraphql(
      `mutation($reviewId: ID!) {
        deletePullRequestReview(input: { pullRequestReviewId: $reviewId }) {
          clientMutationId
        }
      }`,
      { reviewId },
    ).catch(() => undefined);
  }
});
