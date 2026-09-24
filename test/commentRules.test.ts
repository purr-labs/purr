// `commentModes`: the ONE rule set for which composer buttons can post a
// comment, shared by the composer, the client action and the server.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MULTI_LINE_AT_COMMIT_REFUSAL,
  SINGLE_WHILE_PENDING_REFUSAL,
  commentModes,
} from "@purr/api-types";

void test("with no review pending, everything posts — head or earlier commit, line or range", () => {
  for (const atCommit of [false, true]) {
    for (const range of [false, true]) {
      assert.deepEqual(commentModes({ atCommit, range, pendingReview: false }), {
        review: null,
        single: null,
      });
    }
  }
});

void test("with a review pending, a single comment is refused (GitHub 422s it, at head too)", () => {
  assert.deepEqual(commentModes({ atCommit: false, range: false, pendingReview: true }), {
    review: null,
    single: SINGLE_WHILE_PENDING_REFUSAL,
  });
  assert.equal(commentModes({ atCommit: true, range: false, pendingReview: true }).review, null);
});

void test("a range at an earlier commit cannot join a pending review — and single is no way out", () => {
  assert.deepEqual(commentModes({ atCommit: true, range: true, pendingReview: true }), {
    review: MULTI_LINE_AT_COMMIT_REFUSAL,
    single: SINGLE_WHILE_PENDING_REFUSAL,
  });
  // A range at head joins fine.
  assert.equal(commentModes({ atCommit: false, range: true, pendingReview: true }).review, null);
});
