// Per-PR keys at their consumers, through the real server: a PR opened in another spelling
// shares its mention cache entry and its pending-review lock with the canonical spelling.
// Another spelling enters only as text (`POST /api/pr/open`), which answers the PR's locator;
// routes are named by that locator, so these hold whichever case rule the key's formatter keeps; the formatters' own outputs are pinned by prKeys.test.ts and
// prKeysGolden.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";

import { prApiPath, type PrRefPayload } from "@purr/api-types";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";

const queryOf = (request: FakeRecordedRequest): string => JSON.stringify(request.body ?? "");

const start = async (t: Parameters<typeof initRepo>[0], prefix: string) => {
  const gh: FakeGitHub = fakeGitHub(t);
  const root = initRepo(t, prefix);
  const base = commitFile(root, "a", "a", "base");
  const head = commitFile(root, "a", "b", "head");
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });
  t.after(() => s.close());
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.text());
  const origin = new URL(s.pr).origin;
  const resolved = await fetch(`${origin}/api/pr/open`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ref: "Octo/Smoke#1" }),
  });
  assert.equal(resolved.status, 200, await resolved.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const { ref } = (await resolved.json()) as { ref: PrRefPayload };
  const mixed = `${origin}${prApiPath(ref)}`;
  assert.equal(mixed, s.pr, "the other spelling names the PR by the same locator");
  return { gh, pr: s.pr, mixed };
};

void test("a PR read in another spelling hits the same mention cache entry", async (t) => {
  const { gh, pr, mixed } = await start(t, "pr-keys-mentions-");
  gh.respondAlways(
    "mentionableUsers(",
    JSON.stringify({
      data: {
        repository: {
          mentionableUsers: { nodes: [{ login: "alice", name: null, avatarUrl: "" }] },
        },
      },
    }),
  );
  const mentionReads = (): number =>
    gh.requests().filter((r) => queryOf(r).includes("mentionableUsers(")).length;
  for (const url of [mixed, mixed, pr]) {
    const res = await fetch(`${url}/mentionable?q=al`);
    assert.equal(res.status, 200, await res.text());
  }
  assert.equal(mentionReads(), 1, "one remote read serves every spelling");
});

void test("two writes to one PR in two spellings take the same pending-review lock", async (t) => {
  const { gh, pr, mixed } = await start(t, "pr-keys-pending-lock-");
  const pending = JSON.stringify({
    data: {
      repository: {
        pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "REVIEW", body: "" }] } },
      },
    },
  });
  const gate = gh.respondWhenGated("reviews(states:[PENDING]", pending);
  const lookups = (): number =>
    gh.requests().filter((r) => queryOf(r).includes("reviews(states:[PENDING]")).length;
  const post = (url: string) =>
    fetch(`${url}/review/comments`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify({ subjectType: "FILE", path: "a", body: "draft", mode: "review" }),
    });

  const first = post(mixed);
  await gate.reached();
  const second = post(pr);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(lookups(), 1, "the second write waits on the first one's lock");

  gh.respondAlways("reviews(states:[PENDING]", pending);
  gh.respondAlways(
    "addPullRequestReviewThread",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "T" } } } }),
  );
  gate.release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 200, await a.text());
  assert.equal(b.status, 200, await b.text());
});
