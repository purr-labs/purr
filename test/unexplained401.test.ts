import { createDisposerScope } from "../src/cache.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createAccount,
  type AppCredential,
  type Lease,
  type Principal,
  parseStoredCredential,
  serializeCredential,
} from "../src/account/account.ts";
import { GITHUB_ACCESS_TOKEN_URL } from "../src/account/deviceFlow.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { createGitHub } from "../src/github.ts";
import { createConnectivity } from "../src/connectivity.ts";
import type { GitHubRequest, GitHubResponse } from "../src/githubTransport.ts";
import {
  createFakeTimerController,
  createInMemoryFingerprintStore,
  createInMemorySecretStore,
} from "./helpers/accountFakes.ts";

void test("a 401 on the retry after a refresh keeps the session and its generation", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });
  const fingerprints = createInMemoryFingerprintStore();

  const initialCred: AppCredential = {
    accessToken: "tok_init_1",
    refreshToken: "ref_init_1",
    expiresAt: 1_000_000 + 28800 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });
  fingerprints.set(fingerprint("tok_init_1"), {
    host: "github.com",
    userId: "U_1",
    login: "user1",
  });

  let refreshCount = 0;
  let viewerRecheckCount = 0;
  let signalViewerChecked: (() => void) | null = null;
  const viewerChecked = new Promise<void>((resolve) => {
    signalViewerChecked = resolve;
  });

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async (lease) => {
      viewerRecheckCount++;
      assert.equal(lease.authorize("https://api.github.com/graphql"), `tok_rot_${refreshCount}`);
      signalViewerChecked?.();
      return { id: "U_1", login: "user1" };
    },
    fingerprints,
    now: timer.now,
    secrets,
    settings,
    fetch: async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === GITHUB_ACCESS_TOKEN_URL) {
        refreshCount++;
        return new Response(
          JSON.stringify({
            access_token: `tok_rot_${refreshCount}`,
            refresh_token: `ref_rot_${refreshCount}`,
            expires_in: 28800,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error("unexpected URL: " + url);
    },
    clientId: "client_purr",
  });
  await account.ready;

  const initialGen = account.generation();
  const changes: { previous: Principal | null; next: Principal | null; generation: number }[] = [];
  account.onChange((c) => {
    changes.push(c);
  });

  let rotatedRefusedOnce = false;
  let refuseRotatedAgain = false;
  const mockHttp = async (lease: Lease, _req: GitHubRequest): Promise<GitHubResponse> => {
    const token = lease.authorize("https://api.github.com/rest");
    const authFingerprint = token ? fingerprint(token) : null;
    if (token === "tok_init_1") {
      return {
        status: 401,
        headers: new Headers(),
        body: JSON.stringify({ message: "Bad credentials" }),
        generation: lease.generation,
        authFingerprint,
      };
    }
    if (token === "tok_rot_1" && (!rotatedRefusedOnce || refuseRotatedAgain)) {
      rotatedRefusedOnce = true;
      return {
        status: 401,
        headers: new Headers(),
        body: JSON.stringify({ message: "Bad credentials" }),
        generation: lease.generation,
        authFingerprint,
      };
    }
    return {
      status: 200,
      headers: new Headers(),
      body: JSON.stringify({ ok: true }),
      generation: lease.generation,
      authFingerprint,
    };
  };

  const gh = createGitHub({
    account,
    connectivity: createConnectivity(),
    http: mockHttp,
    scope: createDisposerScope(),
  });

  const lease = await account.lease();
  await assert.rejects(async () => {
    await gh.rest(lease, {
      method: "GET",
      endpoint: "rest",
      path: "/user",
      write: false,
    });
  });

  // Generation and state are unchanged, no onChange notification fired, store holds rotated pair
  assert.equal(refreshCount, 1);
  assert.equal(account.generation(), initialGen);
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "app",
    principal: { host: "github.com", userId: "U_1", login: "user1" },
  });
  assert.equal(changes.length, 0);
  assert.equal(viewerRecheckCount, 1, "Background viewer re-check must be triggered");

  await viewerChecked;
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }

  const stored = parseStoredCredential((await secrets.get("github.com:U_1"))!);
  assert.equal(stored.accessToken, "tok_rot_1");
  assert.equal(stored.refreshToken, "ref_rot_1");

  // Subsequent request with the same lease succeeds
  const okRes = await gh.rest<{ ok: boolean }>(lease, {
    method: "GET",
    endpoint: "rest",
    path: "/user",
    write: false,
  });
  assert.equal(okRes.status, 200);

  // Because the viewer re-check passed and cleared the mark, a later 401 on tok_rot_1 can refresh again
  refuseRotatedAgain = true;
  const okAfterSecondRefresh = await gh.rest<{ ok: boolean }>(lease, {
    method: "GET",
    endpoint: "rest",
    path: "/user",
    write: false,
  });
  assert.equal(okAfterSecondRefresh.status, 200);
  assert.equal(refreshCount, 2);
});

void test("a persistent 401 after a refresh signs out without deleting", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });
  const fingerprints = createInMemoryFingerprintStore();

  const initialCred: AppCredential = {
    accessToken: "tok_persist_1",
    refreshToken: "ref_persist_1",
    expiresAt: 1_000_000 + 28800 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });
  fingerprints.set(fingerprint("tok_persist_1"), {
    host: "github.com",
    userId: "U_1",
    login: "user1",
  });

  let refreshCount = 0;
  let viewerRecheckCalls = 0;
  let rejectViewerRecheck: ((err: unknown) => void) | null = null;

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => {
      viewerRecheckCalls++;
      return await new Promise((_resolve, reject) => {
        rejectViewerRecheck = reject;
      });
    },
    fingerprints,
    now: timer.now,
    secrets,
    settings,
    fetch: async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === GITHUB_ACCESS_TOKEN_URL) {
        refreshCount++;
        return new Response(
          JSON.stringify({
            access_token: `tok_persist_${refreshCount + 1}`,
            refresh_token: `ref_persist_${refreshCount + 1}`,
            expires_in: 28800,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error("unexpected URL: " + url);
    },
    clientId: "client_purr",
  });
  await account.ready;

  const gh = createGitHub({
    account,
    connectivity: createConnectivity(),
    http: async (lease: Lease): Promise<GitHubResponse> => {
      const token = lease.authorize("https://api.github.com/rest");
      return {
        status: 401,
        headers: new Headers(),
        body: JSON.stringify({ message: "Bad credentials" }),
        generation: lease.generation,
        authFingerprint: token ? fingerprint(token) : null,
      };
    },
    scope: createDisposerScope(),
  });

  const lease = await account.lease();

  // First request: 401 -> refresh -> retry 401 -> starts background viewer re-check
  await assert.rejects(async () => {
    await gh.rest(lease, {
      method: "GET",
      endpoint: "rest",
      path: "/user",
      write: false,
    });
  });

  assert.equal(refreshCount, 1);
  assert.equal(account.state().kind, "signed-in");
  assert.equal(viewerRecheckCalls, 1, "Background viewer re-check must be in flight");

  // Second request with the same token 401s while viewer re-check is pending -> no second refresh
  await assert.rejects(async () => {
    await gh.rest(lease, {
      method: "GET",
      endpoint: "rest",
      path: "/user/second",
      write: false,
    });
  });
  assert.equal(refreshCount, 1, "Must not refresh while token is marked refreshed-then-refused");

  // Now the viewer re-check fails with 401
  const rejectRecheck = rejectViewerRecheck as ((err: unknown) => void) | null;
  rejectRecheck?.({ status: 401, message: "Bad credentials" });
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }

  assert.deepEqual(account.state(), {
    kind: "signed-out",
    reason: "rejected",
    error: "purr's GitHub sign-in stopped working. Sign in again.",
  });

  // Keychain still holds the rotated pair
  const rawStored = await secrets.get("github.com:U_1");
  assert.notEqual(rawStored, null, "Keychain entry must not be deleted");
  const stored = parseStoredCredential(rawStored!);
  assert.equal(stored.accessToken, "tok_persist_2");
  assert.equal(stored.refreshToken, "ref_persist_2");
});

void test("a viewer 401 at verification tries one refresh first", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  // expiresAt is 4 hours away (well outside the 5-minute early refresh window)
  const initialCred: AppCredential = {
    accessToken: "tok_boot_refused",
    refreshToken: "ref_boot_valid",
    expiresAt: 1_000_000 + 4 * 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let refreshCount = 0;
  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async (lease) => {
      const tok = lease.authorize("https://api.github.com/graphql");
      if (tok === "tok_boot_refused") {
        throw { status: 401, message: "Bad credentials" };
      }
      if (tok === "tok_boot_refreshed") {
        return { id: "U_1", login: "user1" };
      }
      throw new Error("unexpected token in fetchViewer: " + String(tok));
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === GITHUB_ACCESS_TOKEN_URL) {
        refreshCount++;
        return new Response(
          JSON.stringify({
            access_token: "tok_boot_refreshed",
            refresh_token: "ref_boot_refreshed",
            expires_in: 28800,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error("unexpected URL: " + url);
    },
    clientId: "client_purr",
  });

  await account.ready;

  assert.equal(refreshCount, 1, "Should try exactly one refresh on viewer 401");
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "app",
    principal: { host: "github.com", userId: "U_1", login: "user1" },
  });
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_boot_refreshed");
  const stored = parseStoredCredential((await secrets.get("github.com:U_1"))!);
  assert.equal(stored.accessToken, "tok_boot_refreshed");
  assert.equal(stored.refreshToken, "ref_boot_refreshed");

  // If the refreshed token ALSO gets a viewer 401, sign out rejected with "stopped working" copy and keep the entry
  const secrets2 = createInMemorySecretStore();
  const settings2 = createInMemorySettingsStore({ mode: "auto" });
  await secrets2.set("github.com:U_1", serializeCredential(initialCred));
  settings2.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let refreshCount2 = 0;
  const account2 = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => {
      throw { status: 401, message: "Bad credentials" };
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets: secrets2,
    settings: settings2,
    fetch: async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === GITHUB_ACCESS_TOKEN_URL) {
        refreshCount2++;
        return new Response(
          JSON.stringify({
            access_token: "tok_boot_refreshed_still_401",
            refresh_token: "ref_boot_refreshed_still_401",
            expires_in: 28800,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error("unexpected URL: " + url);
    },
    clientId: "client_purr",
  });

  await account2.ready;
  assert.equal(refreshCount2, 1, "Must not refresh more than once during verification");
  assert.deepEqual(account2.state(), {
    kind: "signed-out",
    reason: "rejected",
    error: "purr's GitHub sign-in stopped working. Sign in again.",
  });
  const stored2 = await secrets2.get("github.com:U_1");
  assert.notEqual(stored2, null, "Keychain entry must be kept when viewer refuses after refresh");
  assert.equal(parseStoredCredential(stored2!).accessToken, "tok_boot_refreshed_still_401");
});

void test("a re-check that fails on the network re-arms on the next 401", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });
  const fingerprints = createInMemoryFingerprintStore();

  const initialCred: AppCredential = {
    accessToken: "tok_init",
    refreshToken: "ref_init",
    expiresAt: 1_000_000 + 28800 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  fingerprints.set(fingerprint("tok_init"), {
    host: "github.com",
    userId: "U_1",
    login: "user1",
  });

  let viewerAttempts = 0;

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => {
      viewerAttempts++;
      if (viewerAttempts === 1) {
        throw new Error("network down during viewer re-check");
      }
      throw { status: 401, message: "Bad credentials" };
    },
    fingerprints,
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    fetch: async () =>
      new Response(
        JSON.stringify({
          access_token: "tok_rotated",
          refresh_token: "ref_rotated",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  await account.ready;

  const gh = createGitHub({
    account,
    connectivity: createConnectivity(),
    http: async (lease): Promise<GitHubResponse> => {
      const token = lease.authorize("https://api.github.com/rest");
      return {
        status: 401,
        headers: new Headers(),
        body: JSON.stringify({ message: "Bad credentials" }),
        generation: lease.generation,
        authFingerprint: token ? fingerprint(token) : null,
      };
    },
    scope: createDisposerScope(),
  });

  // First request: 401 -> refresh -> retry 401 -> viewer re-check 1 fails on network
  const lease1 = await account.lease();
  await assert.rejects(
    gh.rest(lease1, { method: "GET", endpoint: "rest", path: "/user", write: false }),
  );
  await timer.advance(0);
  assert.equal(viewerAttempts, 1);
  assert.equal(account.state().kind, "signed-in");

  // Second request with the same rotated token: 401 -> must trigger a new viewer re-check (which 401s -> signed out with copy)
  const lease2 = await account.lease();
  await assert.rejects(
    gh.rest(lease2, { method: "GET", endpoint: "rest", path: "/user", write: false }),
  );
  await timer.advance(0);
  assert.equal(
    viewerAttempts,
    2,
    "Must re-arm and run a second viewer re-check after network failure",
  );
  assert.deepEqual(account.state(), {
    kind: "signed-out",
    reason: "rejected",
    error: "purr's GitHub sign-in stopped working. Sign in again.",
  });
});
