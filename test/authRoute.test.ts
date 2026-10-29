import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../src/server.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { startPrServer, initRepo, commitFile } from "./helpers/prServer.ts";

const startTestServer = async (fake: FakeGitHub) => {
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: fake.github,
    connectivity: fake.connectivity,
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return { server, base: `http://127.0.0.1:${address.port}` };
};

void test("server sets X-Purr-Account on a GET", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const res = await fetch(`${base}/api/boot`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-purr-account"), gh.account.revision());
});

void test("GET /api/auth returns account revision and status payload", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const res = await fetch(`${base}/api/auth`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-purr-account"), gh.account.revision());

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.revision, gh.account.revision());
  assert.equal(body.state, "signed-in");
  assert.equal(body.reason, null);
  assert.equal(body.source, "gh");
  assert.equal(body.host, "github.com");
  assert.equal(body.login, "octocat");
  assert.equal(body.ghAvailable, true);
  assert.equal(body.credentialStorage, null);
});

void test("a switch discovered during boot's awaits yields body revision === header revision", async (t) => {
  const gh = fakeGitHub(t);
  const revA = gh.account.revision();

  const origViewerLogin = gh.github.getViewerLogin.bind(gh.github);
  gh.github.getViewerLogin = async () => {
    gh.account.switchTo("token_user2", { id: "U_user2", login: "user2" });
    gh.account.advance(65_000);
    return origViewerLogin();
  };

  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const res = await fetch(`${base}/api/boot`);
  assert.equal(res.status, 200);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  const headerRev = res.headers.get("x-purr-account");
  const revB = gh.account.revision();

  assert.notEqual(revB, revA);
  assert.equal(body.revision, revB);
  assert.equal(headerRev, revB);
  assert.equal(body.revision, headerRev);
});

void test("stale header on a Set-gated route (POST .../review/comments) answers 409 account-changed", async (t) => {
  const repoDir = initRepo(t, "purr-auth-stale-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  const { server, answerOpen, pr } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  const res = await fetch(`${pr}/review/comments`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": "stale-revision-123.0",
    },
    body: JSON.stringify({
      path: "file.txt",
      line: 2,
      side: "RIGHT",
      body: "comment text",
    }),
  });

  assert.equal(res.status, 409);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as { code?: string };
  assert.equal(body.code, "account-changed");
});

void test("missing header on a Set-gated route (POST .../review/comments) answers 400 account-revision-required", async (t) => {
  const repoDir = initRepo(t, "purr-auth-missing-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  const { server, answerOpen, pr } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  const res = await fetch(`${pr}/review/comments`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      path: "file.txt",
      line: 2,
      side: "RIGHT",
      body: "comment text",
    }),
  });

  assert.equal(res.status, 400);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as { code?: string };
  assert.equal(body.code, "account-revision-required");
});

void test("server sets X-Purr-Account on a 404 response", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const res = await fetch(`${base}/api/nonexistent-route-404`);
  assert.equal(res.status, 404);
  assert.equal(res.headers.get("x-purr-account"), gh.account.revision());
});

void test("server sets X-Purr-Account on a 500 response", async (t) => {
  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    openFn: () => {
      throw new Error("simulated 500 error in openFn");
    },
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const res = await fetch(`http://127.0.0.1:${addr.port}/api/pr/octo/smoke/1/session`);
  assert.equal(res.status, 500);
  assert.equal(res.headers.get("x-purr-account"), gh.account.revision());
});

void test("server sets X-Purr-Account on /api/events SSE response", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const controller = new AbortController();
  const res = await fetch(`${base}/api/events`, { signal: controller.signal });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(res.headers.get("x-purr-account"), gh.account.revision());
  controller.abort();
});
