// The comment and review-body edits refuse a write made from a stale body, as the description
// edit does: with `base`, the server reads the comment's current body first and answers 409
// `comment-changed` with it when they differ, writing nothing.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { queryOf, startWith } from "./helpers/multiAccountServer.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const start = async (t: TestContext) => {
  const s = await startWith(t, "purr-comment-base-", {});
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  return s;
};

type Started = Awaited<ReturnType<typeof start>>;

const patch = (s: Started, tail: string, body: unknown): Promise<Response> =>
  fetch(`${s.pr}/${tail}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    body: JSON.stringify(body),
  });

const sent = (s: Started, needle: string): FakeRecordedRequest[] =>
  s.gh.requests().filter((r) => r.endpoint === "graphql" && queryOf(r).includes(needle));

const answerBody = (s: Started, body: string): void =>
  s.gh.respondAlways("PurrCommentBody", JSON.stringify({ data: { node: { body } } }));

for (const [tail, id, mutation] of [
  ["review/conversation", "IC_1", "updateIssueComment("],
  ["review/comments", "PRRC_1", "updatePullRequestReviewComment("],
  ["review/reviews", "PRR_1", "updatePullRequestReview("],
] as const) {
  void test(`PATCH ${tail} with a stale base answers 409 comment-changed and writes nothing`, async (t) => {
    const s = await start(t);
    answerBody(s, "- [x] a\r\n");
    const res = await patch(s, tail, { id, body: "- [x] b", base: "- [ ] a" });
    assert.equal(res.status, 409, await res.clone().text());
    const answer: unknown = await res.json();
    assert.ok(isRecord(answer));
    assert.equal(answer.code, "comment-changed");
    assert.equal(answer.current, "- [x] a\r\n");
    assert.equal(sent(s, mutation).length, 0);
  });

  void test(`PATCH ${tail} with a matching base writes`, async (t) => {
    const s = await start(t);
    answerBody(s, "- [ ] a\r\n");
    s.gh.respondWhen(mutation, JSON.stringify({ data: {} }));
    await patch(s, tail, { id, body: "- [x] a", base: "- [ ] a\n" });
    assert.equal(sent(s, "PurrCommentBody").length, 1);
    assert.equal(sent(s, mutation).length, 1);
  });

  void test(`PATCH ${tail} without a base reads nothing first`, async (t) => {
    const s = await start(t);
    s.gh.respondWhen(mutation, JSON.stringify({ data: {} }));
    await patch(s, tail, { id, body: "x" });
    assert.equal(sent(s, "PurrCommentBody").length, 0);
    assert.equal(sent(s, mutation).length, 1);
  });
}
