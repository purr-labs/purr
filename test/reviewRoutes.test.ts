// Request validation for the native-review routes: each body parser rejects
// malformed input with a 400-mapped BadRequest and normalizes valid input.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  asCommentDeleteBody,
  asCommentEditBody,
  asConversationBody,
  asReactionBody,
  asReviewBodyBody,
  asReviewCommentBody,
  asSubmitBody,
  asThreadBody,
  asThreadReplyBody,
} from "../src/server.ts";

void test("asReviewCommentBody accepts a single-line comment", () => {
  assert.deepEqual(asReviewCommentBody({ path: "src/a.ts", line: 3, side: "RIGHT", body: "hi" }), {
    path: "src/a.ts",
    line: 3,
    side: "RIGHT",
    startSide: undefined,
    body: "hi",
  });
});

void test("asReviewCommentBody accepts a multi-line range with startLine < line", () => {
  const parsed = asReviewCommentBody({
    path: "src/a.ts",
    line: 9,
    startLine: 4,
    side: "RIGHT",
    startSide: "RIGHT",
    body: "range",
  });
  assert.equal(parsed.startLine, 4);
  assert.equal(parsed.line, 9);
});

void test("asReviewCommentBody rejects a range that does not increase", () => {
  const body = { path: "a", line: 4, startLine: 4, body: "x" };
  assert.throws(() => asReviewCommentBody(body), /startLine must be less than line/);
  assert.throws(
    () => asReviewCommentBody({ ...body, startLine: 9 }),
    /startLine must be less than line/,
  );
});

void test("asReviewCommentBody rejects missing or malformed fields", () => {
  assert.throws(() => asReviewCommentBody(null), /object body/);
  assert.throws(() => asReviewCommentBody({ line: 3, body: "x" }), /path must be a string/);
  assert.throws(() => asReviewCommentBody({ path: "a", line: 0, body: "x" }), /positive integer/);
  assert.throws(() => asReviewCommentBody({ path: "a", line: 1.5, body: "x" }), /positive integer/);
  assert.throws(() => asReviewCommentBody({ path: "a", line: 3 }), /body must be a string/);
  assert.throws(
    () => asReviewCommentBody({ path: "a", line: 3, side: "UP", body: "x" }),
    /LEFT or RIGHT/,
  );
});

void test("asCommentEditBody and asCommentDeleteBody require node-id strings", () => {
  assert.deepEqual(asCommentEditBody({ id: "PRRC_1", body: "b" }), { id: "PRRC_1", body: "b" });
  assert.throws(() => asCommentEditBody({ id: 4, body: "b" }), /id must be a string/);
  assert.throws(() => asCommentEditBody({ id: "PRRC_1" }), /body must be a string/);
  assert.deepEqual(asCommentDeleteBody({ id: "PRRC_1" }), { id: "PRRC_1" });
  assert.throws(() => asCommentDeleteBody({}), /id must be a string/);
});

void test("asThreadReplyBody and asThreadBody require a threadId", () => {
  assert.deepEqual(asThreadReplyBody({ threadId: "T", body: "b" }), { threadId: "T", body: "b" });
  assert.throws(() => asThreadReplyBody({ body: "b" }), /threadId must be a string/);
  assert.deepEqual(asThreadBody({ threadId: "T" }), { threadId: "T" });
  assert.throws(() => asThreadBody({}), /threadId must be a string/);
});

void test("asReactionBody accepts only GitHub's eight reactions", () => {
  assert.deepEqual(asReactionBody({ subjectId: "C", content: "ROCKET" }), {
    subjectId: "C",
    content: "ROCKET",
    remove: false,
  });
  assert.equal(asReactionBody({ subjectId: "C", content: "EYES", remove: true }).remove, true);
  assert.throws(() => asReactionBody({ subjectId: "C", content: "SPARKLES" }), /must be one of/);
  assert.throws(() => asReactionBody({ content: "EYES" }), /subjectId must be a string/);
  assert.throws(
    () => asReactionBody({ subjectId: "C", content: "EYES", remove: "yes" }),
    /remove must be a boolean/,
  );
});

void test("asSubmitBody accepts the three review events and nothing else", () => {
  assert.deepEqual(asSubmitBody({ event: "APPROVE" }), { event: "APPROVE", body: undefined });
  assert.deepEqual(asSubmitBody({ event: "REQUEST_CHANGES", body: "no" }), {
    event: "REQUEST_CHANGES",
    body: "no",
  });
  assert.throws(() => asSubmitBody({ event: "MERGE" }), /COMMENT, APPROVE, REQUEST_CHANGES/);
});

void test("asReviewBodyBody and asConversationBody validate their body fields", () => {
  assert.deepEqual(asReviewBodyBody({}), { body: undefined });
  assert.deepEqual(asReviewBodyBody({ body: "text" }), { body: "text" });
  assert.throws(() => asReviewBodyBody({ body: 4 }), /body must be a string/);
  assert.deepEqual(asConversationBody({ body: "hello" }), { body: "hello" });
  assert.throws(() => asConversationBody({}), /body must be a string/);
});

void test("dropStalePendingComments removes pending comments when no pending review exists", async () => {
  const { dropStalePendingComments } = await import("../src/server.ts");
  const thread = {
    id: "T1",
    path: "a.ts",
    line: 3,
    startLine: null,
    originalLine: 3,
    side: "RIGHT" as const,
    startSide: null,
    isResolved: false,
    isOutdated: false,
    viewerCanResolve: true,
    viewerCanUnresolve: true,
    commentsTruncated: false,
    comments: [
      {
        id: "c1",
        databaseId: 1,
        body: "published",
        createdAt: "t",
        pending: false,
        viewerCanUpdate: false,
        viewerCanDelete: false,
        url: null,
        reactions: [],
      },
      {
        id: "c2",
        databaseId: 2,
        body: "stale pending",
        createdAt: "t",
        pending: true,
        viewerCanUpdate: true,
        viewerCanDelete: true,
        url: null,
        reactions: [],
      },
    ],
  };
  const stale = { ...thread, id: "T2", comments: [thread.comments[1]!] };

  // No pending review: the lagging pending comment (and the thread it left
  // empty) disappear; published comments stay.
  const cleaned = dropStalePendingComments({
    pending: null,
    threads: [thread, stale],
    conversation: [],
  });
  assert.deepEqual(
    cleaned.threads.map((entry) => [entry.id, entry.comments.map((comment) => comment.id)]),
    [["T1", ["c1"]]],
  );

  // With a pending review the payload passes through untouched.
  const kept = dropStalePendingComments({
    pending: { id: "PRR_1", body: "" },
    threads: [thread, stale],
    conversation: [],
  });
  assert.equal(kept.threads.length, 2);
});
