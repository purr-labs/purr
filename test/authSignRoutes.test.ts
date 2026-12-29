import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { AccountChangedError } from "../src/account/account.ts";
import { inProcessRefreshing } from "../src/account/credentialLock.ts";
import { SecretStoreError, type SecretStore } from "../src/account/secrets.ts";
import { responseError } from "../src/responseErrors.ts";
import { GitHubApiError } from "../src/githubErrors.ts";
import type { GhAccountsPayload, SignInPayload } from "@purr/api-types";

void test("POST /api/hosts/<host>/auth/gh selects gh source", async (t) => {
  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(`${base}/api/hosts/github.com/auth/gh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ghAccount: "octocat" }),
  });
  assert.equal(res.status, 200);
  const headerRev = res.headers.get("x-purr-account");
  assert.ok(headerRev && headerRev.length > 0);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.state, "signed-in");
  assert.equal(body.source, "gh");
  assert.equal(body.revision, headerRev, "response body revision must match header revision");
  assert.equal(gh.account.state().kind, "signed-in");
  assert.deepEqual(gh.account.settings.get().mode, { source: "gh" });
});

const startAuthServer = async (t: TestContext, gh: ReturnType<typeof fakeGitHub>) => {
  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return `http://127.0.0.1:${addr.port}`;
};

const postGh = (base: string, body: unknown) =>
  fetch(`${base}/api/hosts/github.com/auth/gh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("POST /api/hosts/<host>/auth/gh pins a listed account and rejects an unlisted name", async (t) => {
  const gh = fakeGitHub(t);
  // gh holds B too, but octocat is gh's active account: only the pin can reach B.
  gh.account.switchTo("token_B", { id: "U_B", login: "B" });
  gh.account.switchTo("token_octocat", { id: "U_octocat", login: "octocat" });
  const base = await startAuthServer(t, gh);

  const listed = await fetch(`${base}/api/hosts/github.com/auth/gh-accounts`);
  assert.equal(listed.status, 200);
  assert.deepEqual(await json<GhAccountsPayload>(listed), {
    supported: true,
    installed: true,
    accounts: [
      { name: "octocat", active: true },
      { name: "B", active: false },
    ],
  });

  const unknown = await postGh(base, { ghAccount: "nobody" });
  assert.equal(unknown.status, 400);
  assert.equal((await json<{ code?: string }>(unknown)).code, "gh-account-unknown");
  const omitted = await postGh(base, {});
  assert.equal(omitted.status, 400);
  assert.equal(
    (await json<{ code?: string }>(omitted)).code,
    "gh-account-unknown",
    "a gh that lists its accounts must be told which one",
  );
  const still = gh.account.state();
  assert.equal(still.kind === "signed-in" ? still.principal.login : null, "octocat");

  const res = await postGh(base, { ghAccount: "B" });
  assert.equal(res.status, 200);
  const body = await json<SignInPayload>(res);
  assert.equal(body.login, "B");
  assert.equal(body.replaced, null);
  assert.equal(gh.account.identities().find((i) => i.userId === "U_B")?.ghAccount, "B");
});

void test("POST /api/hosts/<host>/auth/gh without an account uses gh's active account when gh cannot list", async (t) => {
  const gh = fakeGitHub(t, { ghListingSupported: false });
  const base = await startAuthServer(t, gh);

  assert.deepEqual(
    await json<GhAccountsPayload>(await fetch(`${base}/api/hosts/github.com/auth/gh-accounts`)),
    {
      supported: false,
      installed: true,
      accounts: [],
    },
  );
  const res = await fetch(`${base}/api/hosts/github.com/auth/gh`, { method: "POST" });
  assert.equal(res.status, 200);
  assert.equal((await json<SignInPayload>(res)).login, "octocat");

  gh.account.ghLogout("octocat");
  const none = await fetch(`${base}/api/hosts/github.com/auth/gh`, { method: "POST" });
  assert.equal(none.status, 400);
  assert.equal((await json<{ code?: string }>(none)).code, "gh-unavailable");
});

void test("GET /api/hosts/<host>/auth/gh-accounts says when gh is not installed, and POST /api/hosts/<host>/auth/gh says so too", async (t) => {
  const gh = fakeGitHub(t, { ghInstalled: false });
  const base = await startAuthServer(t, gh);

  assert.deepEqual(
    await json<GhAccountsPayload>(await fetch(`${base}/api/hosts/github.com/auth/gh-accounts`)),
    {
      supported: true,
      installed: false,
      accounts: [],
    },
  );
  const res = await postGh(base, {});
  assert.equal(res.status, 400);
  const body = await json<{ code?: string; error?: string }>(res);
  assert.equal(body.code, "gh-unavailable");
  assert.equal(body.error, "GitHub CLI is not installed");
});

void test("POST /api/hosts/<host>/auth/token activates personal access token and never echoes it", async (t) => {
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
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // Call POST /api/hosts/<host>/auth/token
  const res = await fetch(`${base}/api/hosts/github.com/auth/token`, {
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
  assert.deepEqual(gh.account.settings.get().mode, { source: "token" });
});

void test("POST /api/hosts/<host>/auth/token returns 400 GitHub didn't accept that token on 401", async (t) => {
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
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(`${base}/api/hosts/github.com/auth/token`, {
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

void test("POST /api/hosts/<host>/auth/token returns 400 on SecretStoreError without secret", async (t) => {
  const secretToken = "ghp_SECRET_KEYCHAIN_FAIL";
  let lockChain: Promise<void> = Promise.resolve();
  const failingSecrets: SecretStore = {
    kind: "keychain",
    allowAgain(): void {},
    refreshing: inProcessRefreshing(),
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
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(`${base}/api/hosts/github.com/auth/token`, {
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

void test("POST /api/hosts/<host>/auth/sign-out calls signOut() and sets signed-out mode", async (t) => {
  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(`${base}/api/hosts/github.com/auth/sign-out`, { method: "POST" });
  assert.equal(res.status, 200);
  const headerRev = res.headers.get("x-purr-account");
  assert.ok(headerRev && headerRev.length > 0);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.state, "signed-out");
  assert.equal(body.revision, headerRev, "response body revision must match header revision");
  assert.deepEqual(gh.account.state(), { kind: "signed-out", reason: "user" });
  assert.equal(gh.account.settings.get().mode, "signed-out");
});

void test("POST /api/hosts/<host>/auth/token returns 409 account-changed when account changed during activation", async (t) => {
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
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(`${base}/api/hosts/github.com/auth/token`, {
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
  const respWithId = responseError(error, { accountHost: null, oauthClientId: "test_client_123" });
  assert.equal(respWithId.status, 403);
  assert.equal(respWithId.code, "org-restricted");
  assert.equal(respWithId.org, "my-org");
  assert.equal(
    respWithId.url,
    "https://github.com/settings/connections/applications/test_client_123",
  );

  // 2. Without client ID -> omits url
  const respWithoutId = responseError(error, { accountHost: null, oauthClientId: "" });
  assert.equal(respWithoutId.url, undefined);
});

void test("AccountChangedError on unrelated routes still gets the generic 'account changed' copy", () => {
  const resp = responseError(new AccountChangedError("some internal detail"));
  assert.equal(resp.status, 409);
  assert.equal(resp.code, "account-changed");
  assert.equal(resp.message, "account changed");
});
