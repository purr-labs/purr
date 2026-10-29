import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  DescriptionConflictPayload,
  DescriptionPatchResult,
  DescriptionPayload,
  SessionPayload,
} from "@purr/api-types";
import { commitFile, initRepo, lastPrServerAccount, startPrServer } from "./helpers/prServer.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const jsonOf = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const patchDescription = (url: string, body: Record<string, unknown>): Promise<Response> => {
  const headers = new Headers({
    "content-type": "application/json",
  });
  if (lastPrServerAccount) {
    headers.set("x-purr-account", lastPrServerAccount.revision());
  }
  return fetch(url, {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
};

void test("the GET returns GitHub's current body and updates the session", async (t) => {
  const root = initRepo(t, "purr-desc-get-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");

  const { pr, gh, answerOpen } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });
  answerOpen();

  gh.respondWhen(
    "PullRequestBody",
    JSON.stringify({
      data: { node: { body: "fresh body from GitHub" } },
    }),
  );

  const res = await fetch(`${pr}/review/description`);
  assert.equal(res.status, 200);
  const data = await jsonOf<DescriptionPayload>(res);
  assert.equal(data.body, "fresh body from GitHub");

  const sessionRes = await fetch(`${pr}/session`);
  assert.equal(sessionRes.status, 200);
  const session = await jsonOf<SessionPayload>(sessionRes);
  assert.equal(session.pr.body, "fresh body from GitHub");
});

void test("PATCH with a matching base writes", async (t) => {
  const root = initRepo(t, "purr-desc-patch-match-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");

  const { pr, gh, answerOpen } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });
  answerOpen();
  const before = await jsonOf<SessionPayload>(await fetch(`${pr}/session`));

  gh.respondWhen(
    "PullRequestBody",
    JSON.stringify({
      data: { node: { body: "initial base description" } },
    }),
  );
  gh.respondWhen(
    "updatePullRequest",
    JSON.stringify({
      data: { updatePullRequest: { pullRequest: { id: "PR_smoke1", body: "new updated body" } } },
    }),
  );

  const res = await patchDescription(`${pr}/review/description`, {
    body: "new updated body",
    base: "initial base description",
  });
  assert.equal(res.status, 200);
  const data = await jsonOf<
    DescriptionPatchResult & { stamp: { epoch: number; revision: number } }
  >(res);
  assert.equal(data.stamp.epoch, before.stamp.epoch);
  assert.ok(data.stamp.revision > before.stamp.revision);
  assert.equal(data.ok, true);
  assert.equal(data.body, "new updated body");

  const updateReq = gh
    .requests()
    .find(
      (r) =>
        r.endpoint === "graphql" &&
        typeof r.body === "object" &&
        r.body !== null &&
        "query" in r.body &&
        String(r.body.query).includes("updatePullRequest"),
    );
  assert.ok(updateReq, "updatePullRequest mutation must be dispatched");

  const sessionRes = await fetch(`${pr}/session`);
  const session = await jsonOf<SessionPayload>(sessionRes);
  assert.equal(session.pr.body, "new updated body");
  assert.equal(session.stamp.epoch, data.stamp.epoch);
  assert.ok(session.stamp.revision >= data.stamp.revision);
});

void test("PATCH with a stale base answers 409 description-changed with current and does NOT call the update mutation", async (t) => {
  const root = initRepo(t, "purr-desc-patch-stale-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");

  const { pr, gh, answerOpen } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });
  answerOpen();

  gh.respondWhen(
    "PullRequestBody",
    JSON.stringify({
      data: { node: { body: "concurrent edit from someone else" } },
    }),
  );

  const initialRequestsCount = gh.requests().length;

  const res = await patchDescription(`${pr}/review/description`, {
    body: "my typed text",
    base: "stale base text",
  });
  assert.equal(res.status, 409);
  const data = await jsonOf<DescriptionConflictPayload>(res);
  assert.equal(data.code, "description-changed");
  assert.equal(data.current, "concurrent edit from someone else");
  assert.ok(data.stamp);
  assert.ok(Number.isSafeInteger(data.stamp.revision));

  const newRequests = gh.requests().slice(initialRequestsCount);
  const updateReq = newRequests.find(
    (r) =>
      r.endpoint === "graphql" &&
      typeof r.body === "object" &&
      r.body !== null &&
      "query" in r.body &&
      String(r.body.query).includes("updatePullRequest"),
  );
  assert.equal(
    updateReq,
    undefined,
    "updatePullRequest mutation must NOT be dispatched on stale base",
  );

  const sessionRes = await fetch(`${pr}/session`);
  const session = await jsonOf<SessionPayload>(sessionRes);
  assert.equal(session.pr.body, "concurrent edit from someone else");
});

void test("CRLF-only differences count as matching", async (t) => {
  const root = initRepo(t, "purr-desc-patch-crlf-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");

  const { pr, gh, answerOpen } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });
  answerOpen();

  gh.respondWhen(
    "PullRequestBody",
    JSON.stringify({
      data: { node: { body: "line1\r\nline2\r\n" } },
    }),
  );
  gh.respondWhen(
    "updatePullRequest",
    JSON.stringify({
      data: {
        updatePullRequest: {
          pullRequest: { id: "PR_smoke1", body: "new body with crlf matching" },
        },
      },
    }),
  );

  const res = await patchDescription(`${pr}/review/description`, {
    body: "new body with crlf matching",
    base: "line1\nline2\n",
  });
  assert.equal(res.status, 200);
  const data = await jsonOf<DescriptionPatchResult>(res);
  assert.equal(data.ok, true);

  const updateReq = gh
    .requests()
    .find(
      (r) =>
        r.endpoint === "graphql" &&
        typeof r.body === "object" &&
        r.body !== null &&
        "query" in r.body &&
        String(r.body.query).includes("updatePullRequest"),
    );
  assert.ok(
    updateReq,
    "updatePullRequest mutation must be dispatched when differences are CRLF only",
  );
});

void test("PATCH with no base writes unconditionally (older clients)", async (t) => {
  const root = initRepo(t, "purr-desc-no-base-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");

  const { pr, gh, answerOpen } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });
  answerOpen();

  gh.respondWhen(
    "PullRequestBody",
    JSON.stringify({
      data: { node: { body: "different body on GitHub" } },
    }),
  );
  gh.respondWhen(
    "updatePullRequest",
    JSON.stringify({
      data: {
        updatePullRequest: {
          pullRequest: { id: "PR_smoke1", body: "new body from old client" },
        },
      },
    }),
  );

  const res = await patchDescription(`${pr}/review/description`, {
    body: "new body from old client",
  });
  assert.equal(res.status, 200);
  const data = await jsonOf<DescriptionPatchResult>(res);
  assert.equal(data.ok, true);
  assert.equal(data.body, "new body from old client");

  const updateReq = gh
    .requests()
    .find(
      (r) =>
        r.endpoint === "graphql" &&
        typeof r.body === "object" &&
        r.body !== null &&
        "query" in r.body &&
        String(r.body.query).includes("updatePullRequest"),
    );
  assert.ok(updateReq, "updatePullRequest mutation must be dispatched when base is omitted");

  const sessionRes = await fetch(`${pr}/session`);
  const session = await jsonOf<SessionPayload>(sessionRes);
  assert.equal(session.pr.body, "new body from old client");
});

void test("PATCH with a non-string base answers 400", async (t) => {
  const root = initRepo(t, "purr-desc-bad-base-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");

  const { pr, gh, answerOpen } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });
  answerOpen();

  const res = await patchDescription(`${pr}/review/description`, {
    body: "new body",
    base: 12345,
  });
  assert.equal(res.status, 400);

  const updateReq = gh
    .requests()
    .find(
      (r) =>
        r.endpoint === "graphql" &&
        typeof r.body === "object" &&
        r.body !== null &&
        "query" in r.body &&
        String(r.body.query).includes("updatePullRequest"),
    );
  assert.equal(updateReq, undefined, "update mutation must not be called on 400");
});

void test("when the pre-save read of the current body fails (fake GitHub error), the route fails and the update mutation is never called", async (t) => {
  const root = initRepo(t, "purr-desc-read-fail-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");

  const { pr, gh, answerOpen } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });
  answerOpen();

  gh.respondWhen("PullRequestBody", "!error");

  const res = await patchDescription(`${pr}/review/description`, {
    body: "new body",
    base: "some base",
  });
  assert.notEqual(res.status, 200);

  const updateReq = gh
    .requests()
    .find(
      (r) =>
        r.endpoint === "graphql" &&
        typeof r.body === "object" &&
        r.body !== null &&
        "query" in r.body &&
        String(r.body.query).includes("updatePullRequest"),
    );
  assert.equal(updateReq, undefined, "update mutation must not be called when pre-save read fails");
});

void test("a description read started before a save cannot revert the saved body", async (t) => {
  const root = initRepo(t, "purr-desc-read-write-race-");
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const { pr, gh, answerOpen } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });
  answerOpen();
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  const gate = gh.respondWhenGated(
    "PullRequestBody",
    JSON.stringify({ data: { node: { body: "old" } } }),
  );
  const oldRead = fetch(`${pr}/review/description`);
  await gate.reached();
  gh.respondWhen("PullRequestBody", JSON.stringify({ data: { node: { body: "old" } } }));
  gh.respondWhen(
    "updatePullRequest",
    JSON.stringify({
      data: { updatePullRequest: { pullRequest: { id: "PR_smoke1", body: "new" } } },
    }),
  );
  const saved = await patchDescription(`${pr}/review/description`, { body: "new", base: "old" });
  assert.equal(saved.status, 200);
  gate.release();
  assert.equal((await oldRead).status, 200);
  const current = await jsonOf<SessionPayload>(await fetch(`${pr}/session`));
  assert.equal(current.pr.body, "new");
});
