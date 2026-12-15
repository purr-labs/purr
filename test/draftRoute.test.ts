// POST .../review/draft — marks the PR ready for review ({ draft: false }) or converts it to a
// draft ({ draft: true }), through GitHub's two GraphQL mutations, gated by `draftEdits`.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import type { CapabilitySource } from "../src/providers/capabilities.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { queryOf, startWith } from "./helpers/multiAccountServer.ts";
import { boxJson, openFixture } from "./helpers/mergeRouteFixture.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const start = async (t: TestContext, capabilities: CapabilitySource) => {
  const s = await startWith(t, "purr-draft-route-", {}, { capabilities });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  return s;
};

type Started = Awaited<ReturnType<typeof start>>;

const post = (s: Started, body: unknown): Promise<Response> =>
  fetch(`${s.pr}/review/draft`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    body: JSON.stringify(body),
  });

/** The recorded GraphQL request whose query names `mutation`. */
const mutationOf = (s: Started, mutation: string): FakeRecordedRequest | undefined =>
  s.gh.requests().find((r) => r.endpoint === "graphql" && queryOf(r).includes(`${mutation}(`));

const inputOf = (request: FakeRecordedRequest): unknown => {
  assert.ok(isRecord(request.body) && isRecord(request.body.variables));
  return request.body.variables.input;
};

const github: CapabilitySource = () => PROVIDER_COLUMNS.github;

for (const [draft, mutation, other] of [
  [false, "markPullRequestReadyForReview", "convertPullRequestToDraft"],
  [true, "convertPullRequestToDraft", "markPullRequestReadyForReview"],
] as const) {
  void test(`POST .../review/draft {draft:${draft}} calls ${mutation} with the PR's node id`, async (t) => {
    const s = await start(t, github);
    s.gh.respondWhen(
      `${mutation}(`,
      JSON.stringify({ data: { [mutation]: { clientMutationId: null } } }),
    );
    const res = await post(s, { draft });
    assert.equal(res.status, 200, await res.clone().text());
    const body: unknown = await res.json();
    assert.ok(isRecord(body) && isRecord(body.ackStamp), "answers a checks payload with ackStamp");
    const request = mutationOf(s, mutation);
    assert.ok(request, `${mutation} was sent`);
    assert.deepEqual(inputOf(request), { pullRequestId: "PR_smoke1" });
    assert.equal(mutationOf(s, other), undefined);
  });
}

void test("POST .../review/draft 400s a non-boolean draft without asking GitHub", async (t) => {
  const s = await start(t, github);
  const before = s.gh.requests().length;
  const res = await post(s, { draft: "yes" });
  assert.equal(res.status, 400);
  assert.equal(s.gh.requests().length, before);
});

void test("POST .../review/draft is unsupported without draftEdits", async (t) => {
  const s = await start(t, () => ({ ...PROVIDER_COLUMNS.github, draftEdits: false }));
  const before = s.gh.requests().length;
  const res = await post(s, { draft: false });
  assert.equal(res.status, 404);
  const body: unknown = await res.json();
  assert.ok(isRecord(body));
  assert.equal(body.code, "unsupported");
  assert.equal(s.gh.requests().length, before);
});

// The box offers a stage change only where the provider has `draftEdits`: narrowed off, GitHub's
// answer never reaches the client.
for (const [draftEdits, expected] of [
  [true, "mark-ready"],
  [false, null],
] as const) {
  void test(`GET .../merge offers draftAction ${String(expected)} with draftEdits ${draftEdits}`, async (t) => {
    const { pr, headOid, gh } = await openFixture(t, {
      capabilities: () => ({ ...PROVIDER_COLUMNS.github, draftEdits }),
    });
    gh.respondAlways(
      "viewerMergeHeadlineText",
      boxJson(headOid, { pr: { isDraft: true, viewerCanChangeDraft: true } }),
    );
    const res = await fetch(`${pr}/merge`);
    assert.equal(res.status, 200);
    const read: unknown = await res.json();
    assert.ok(isRecord(read) && isRecord(read.box));
    assert.equal(read.box.draftAction, expected);
  });
}
