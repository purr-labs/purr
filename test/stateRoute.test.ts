// POST .../review/state — closes ({ action: "close" }) or reopens ({ action: "reopen" }) the PR
// through GitHub's two GraphQL mutations, gated by `closeReopen`. GET .../checks carries what
// the state badge offers (`stateActions`).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import type { CapabilitySource } from "../src/providers/capabilities.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { queryOf, startWith } from "./helpers/multiAccountServer.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const start = async (t: TestContext, capabilities: CapabilitySource) => {
  const s = await startWith(t, "purr-state-route-", {}, { capabilities });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  return s;
};

type Started = Awaited<ReturnType<typeof start>>;

const post = (s: Started, body: unknown): Promise<Response> =>
  fetch(`${s.pr}/review/state`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    body: JSON.stringify(body),
  });

const mutationOf = (s: Started, mutation: string): FakeRecordedRequest | undefined =>
  s.gh.requests().find((r) => r.endpoint === "graphql" && queryOf(r).includes(`${mutation}(`));

const github: CapabilitySource = () => PROVIDER_COLUMNS.github;

for (const [action, mutation, other] of [
  ["close", "closePullRequest", "reopenPullRequest"],
  ["reopen", "reopenPullRequest", "closePullRequest"],
] as const) {
  void test(`POST .../review/state {action:${action}} calls ${mutation} with the PR's node id`, async (t) => {
    const s = await start(t, github);
    s.gh.respondWhen(
      `${mutation}(`,
      JSON.stringify({ data: { [mutation]: { clientMutationId: null } } }),
    );
    const res = await post(s, { action });
    assert.equal(res.status, 200, await res.clone().text());
    const body: unknown = await res.json();
    assert.ok(isRecord(body) && isRecord(body.ackStamp), "answers a checks payload with ackStamp");
    const request = mutationOf(s, mutation);
    assert.ok(request && isRecord(request.body) && isRecord(request.body.variables));
    assert.deepEqual(request.body.variables.input, { pullRequestId: "PR_smoke1" });
    assert.equal(mutationOf(s, other), undefined);
  });
}

void test("POST .../review/state 400s an unknown action without asking GitHub", async (t) => {
  const s = await start(t, github);
  const before = s.gh.requests().length;
  const res = await post(s, { action: "merge" });
  assert.equal(res.status, 400);
  assert.equal(s.gh.requests().length, before);
});

void test("POST .../review/state is unsupported without closeReopen", async (t) => {
  const s = await start(t, () => ({ ...PROVIDER_COLUMNS.github, closeReopen: false }));
  const before = s.gh.requests().length;
  const res = await post(s, { action: "close" });
  assert.equal(res.status, 404);
  const body: unknown = await res.json();
  assert.ok(isRecord(body));
  assert.equal(body.code, "unsupported");
  assert.equal(s.gh.requests().length, before);
});

void test("GET .../checks carries what the state badge offers", async (t) => {
  const s = await start(t, github);
  const checks: unknown = await (await fetch(`${s.pr}/checks`)).json();
  assert.ok(isRecord(checks));
  assert.deepEqual(checks.stateActions, ["convert-to-draft", "close"]);
});

void test("GET .../checks offers no stage change the provider lacks", async (t) => {
  const s = await start(t, () => ({ ...PROVIDER_COLUMNS.github, draftEdits: false }));
  const checks: unknown = await (await fetch(`${s.pr}/checks`)).json();
  assert.ok(isRecord(checks));
  assert.deepEqual(checks.stateActions, ["close"]);
});
