import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { AccountChangedError } from "../src/account/account.ts";
import { SecretStoreError, type SecretStore } from "../src/account/secrets.ts";
import { responseError } from "../src/responseErrors.ts";
import { GitHubApiError } from "../src/githubErrors.ts";

void test("POST /api/auth/gh selects gh source", async (t) => {
  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(`${base}/api/auth/gh`, { method: "POST" });
  assert.equal(res.status, 200);
  const headerRev = res.headers.get("x-purr-account");
  assert.ok(headerRev && headerRev.length > 0);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.state, "signed-in");
  assert.equal(body.source, "gh");
  assert.equal(body.revision, headerRev, "response body revision must match header revision");
  assert.equal(gh.account.state().kind, "signed-in");
  assert.deepEqual(gh.account.mode(), { source: "gh" });
});

void test("POST /api/auth/token activates personal access token and never echoes it", async (t) => {
  const secretToken = "ghp_SECRET_TOKEN_DO_NOT_ECHO_12345";
  const capturedLogs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => {
    capturedLogs.push(args.map(String).join(" "));
    origLog(...args);
  };
  console.error = (...args: unknown[]) => {
    capturedLogs.push(args.map(String).join(" "));
    origErr(...args);
  };
  t.after(() => {
    console.log = origLog;
    console.error = origErr;
  });

  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // Call POST /api/auth/token
  const res = await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: secretToken }),
  });
  assert.equal(res.status, 200);
  const headerRev = res.headers.get("x-purr-account");
  assert.ok(headerRev && headerRev.length > 0);
  const text = await res.text();
  assert.ok(!text.includes(secretToken), "response must not echo token");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = JSON.parse(text) as Record<string, unknown>;
  assert.equal(body.state, "signed-in");
  assert.equal(body.source, "token");
  assert.equal(body.revision, headerRev, "response body revision must match header revision");

  const allLogs = capturedLogs.join("\n");
  assert.ok(!allLogs.includes(secretToken), "logs must not echo token");
  assert.equal(gh.account.state().kind, "signed-in");
  assert.deepEqual(gh.account.mode(), { source: "token" });
});

void test("POST /api/auth/token returns 400 GitHub didn't accept that token on 401", async (t) => {
  const secretToken = "ghp_INVALID_TOKEN_401";
  const gh = fakeGitHub(t, {
    fetchViewer: async (lease) => {
      const auth = lease.authorize("https://api.github.com/graphql");
      if (auth === secretToken) {
        throw new GitHubApiError("Bad credentials", {
          status: 401,
          headers: new Headers(),
          body: { message: "Bad credentials" },
        });
      }
      return { id: "U_init", login: "init_user" };
    },
  });

  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: secretToken }),
  });
  assert.equal(res.status, 400);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.error, "GitHub didn't accept that token.");
  assert.equal(body.code, "bad-credentials");
  assert.ok(!JSON.stringify(body).includes(secretToken));
});

void test("POST /api/auth/token returns 400 on SecretStoreError without secret", async (t) => {
  const secretToken = "ghp_SECRET_KEYCHAIN_FAIL";
  let lockChain: Promise<void> = Promise.resolve();
  const failingSecrets: SecretStore = {
    kind: "keychain",
    allowAgain(): void {},
    async get() {
      return null;
    },
    async set() {
      throw new SecretStoreError("keychain is locked");
    },
    async delete() {},
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const next = lockChain.then(fn, fn);
      lockChain = next.then(
        () => {},
        () => {},
      );
      return next;
    },
  };
  const gh = fakeGitHub(t, { secrets: failingSecrets });

  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: secretToken }),
  });
  assert.equal(res.status, 400);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.error, "The system keychain refused to store the credential.");
  assert.equal(body.code, "keychain-refused");
  assert.ok(!JSON.stringify(body).includes(secretToken));
});

void test("POST /api/auth/sign-out calls signOut() and sets signed-out mode", async (t) => {
  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(`${base}/api/auth/sign-out`, { method: "POST" });
  assert.equal(res.status, 200);
  const headerRev = res.headers.get("x-purr-account");
  assert.ok(headerRev && headerRev.length > 0);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.state, "signed-out");
  assert.equal(body.revision, headerRev, "response body revision must match header revision");
  assert.deepEqual(gh.account.state(), { kind: "signed-out", reason: "user" });
  assert.equal(gh.account.mode(), "signed-out");
});

void test("POST /api/auth/token returns 409 account-changed when account changed during activation", async (t) => {
  const secretToken = "ghp_RACED_TOKEN";
  const gh = fakeGitHub(t, {
    fetchViewer: async () => {
      // While candidate viewer query runs, advance account generation
      await gh.account.signOut();
      return { id: "U_raced", login: "raced_user" };
    },
  });

  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: secretToken }),
  });
  assert.equal(res.status, 409);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.code, "account-changed");
  assert.equal(body.error, "Your GitHub account changed while signing in — try again.");
});

void test("org-restricted error includes approval request URL when oauthClientId is present and omits it when empty", () => {
  const error = new GitHubApiError(
    "Although you are authenticated as octocat, your OAuth App access restrictions by the my-org organization prevent us from completing your request.",
    {
      status: 403,
      headers: new Headers(),
      body: {
        message:
          "Although you are authenticated as octocat, your OAuth App access restrictions by the my-org organization prevent us from completing your request.",
      },
    },
  );

  // 1. With client ID -> includes url
  const respWithId = responseError(error, { oauthClientId: "test_client_123" });
  assert.equal(respWithId.status, 403);
  assert.equal(respWithId.code, "org-restricted");
  assert.equal(respWithId.org, "my-org");
  assert.equal(
    respWithId.url,
    "https://github.com/settings/connections/applications/test_client_123",
  );

  // 2. Without client ID -> omits url
  const respWithoutId = responseError(error, { oauthClientId: "" });
  assert.equal(respWithoutId.url, undefined);
});

void test("AccountChangedError on unrelated routes still gets the generic 'account changed' copy", () => {
  const resp = responseError(new AccountChangedError("some internal detail"));
  assert.equal(resp.status, 409);
  assert.equal(resp.code, "account-changed");
  assert.equal(resp.message, "account changed");
});
