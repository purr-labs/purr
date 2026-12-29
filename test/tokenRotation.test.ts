import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AccountChangedError,
  createAccount,
  SignedOutError,
  type AccountServe,
  type AppCredential,
  type Lease,
  type Principal,
  parseStoredCredential,
  serializeCredential,
  getAccessTokenUrl,
  validateRefreshDestination,
  sanitizeRefreshError,
} from "../src/account/account.ts";
import { GITHUB_ACCESS_TOKEN_URL, GITHUB_DEVICE_CODE_URL } from "@purr/constants";
import { createDeviceFlow } from "../src/account/deviceFlow.ts";
import {
  createInMemorySettingsStore,
  type SettingsStore,
  type StoredIdentityInput,
} from "../src/account/settings.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { createSecretStore, SecretStoreError, type SecretStore } from "../src/account/secrets.ts";
import { CredentialLockBusyError, inProcessRefreshing } from "../src/account/credentialLock.ts";
import { createGitHub } from "../src/github.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createConnectivity } from "../src/connectivity.ts";
import type { GitHubRequest, GitHubResponse } from "../src/githubTransport.ts";
import { hostProfile } from "../src/account/hostProfile.ts";
import {
  createAppCredential,
  CredentialNeedsSignIn,
  RefreshTransientError,
  RETRY_MS,
  SAVE_RETRY_MS,
  SettingsUnreadableError,
  type EntryNow,
} from "../src/account/appCredential.ts";
import { createVaultStore } from "../src/account/vaultStore.ts";
import { createIdentityContexts, UnknownIdentityError } from "../src/identityContexts.ts";
import { GitHubNetworkError, isUnauthorized } from "../src/githubErrors.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub, githubFor } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { POSIX_STORAGE, rekeyVault } from "./helpers/fakeBunSecrets.ts";
import {
  createFakeTimerController,
  createInMemoryFingerprintStore,
  createInMemorySecretStore,
} from "./helpers/accountFakes.ts";
import {
  refreshRoot,
  type RefreshChildOptions,
  type RefreshChildReport,
} from "./helpers/refreshChild.ts";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";
import { authOf } from "./helpers/serverReads.ts";

/** A PR's route prefix on github.com, named by its locator as the client names it. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

void test("parseStoredCredential & serializeCredential: round trip and legacy parsing", () => {
  const legacy = "ghu_classic_token_123";
  const parsedLegacy = parseStoredCredential(legacy);
  assert.equal(parsedLegacy.accessToken, legacy);
  assert.equal(parsedLegacy.refreshToken, undefined);
  assert.equal(parsedLegacy.expiresAt, undefined);
  assert.equal(serializeCredential(parsedLegacy), legacy);

  const full: AppCredential = {
    accessToken: "ghu_new_token_456",
    refreshToken: "r1.refresh_456",
    expiresAt: 2000000,
    refreshTokenExpiresAt: 30000000,
    clientId: "client_123",
  };
  const serialized = serializeCredential(full);
  assert.ok(serialized.startsWith("{"));
  const parsedFull = parseStoredCredential(serialized);
  assert.deepEqual(parsedFull, full);
});

void test("device flow with expiring tokens stores the full credential; without refresh_token it stores raw string", async () => {
  const timer = createFakeTimerController();
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_app_user", login: "app_user" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
  });
  await account.ready;

  let pollCount = 0;
  const customFetch = async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_code_1",
          user_code: "ABCD-EFGH",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      pollCount++;
      return new Response(
        JSON.stringify({
          access_token: "ghu_expiring_token_1",
          token_type: "bearer",
          scope: "repo read:org offline_access",
          expires_in: 28800,
          refresh_token: "r1.refresh_token_1",
          refresh_token_expires_in: 15811200,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const df = createDeviceFlow({
    account,
    clientId: "test_client_id_exp",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  await timer.advance(5000);

  assert.equal(df.snapshot()?.state, "done");
  assert.equal(pollCount, 1);
  assert.equal(account.state().kind, "signed-in");

  const stored = await secrets.get("github.com:U_app_user");
  assert.ok(stored !== null, "Credential should be saved");
  const parsed = parseStoredCredential(stored);
  assert.equal(parsed.accessToken, "ghu_expiring_token_1");
  assert.equal(parsed.refreshToken, "r1.refresh_token_1");
  assert.equal(parsed.expiresAt, 1_005_000 + 28800 * 1000);
  assert.equal(parsed.refreshTokenExpiresAt, 1_005_000 + 15811200 * 1000);
  assert.equal(parsed.clientId, "test_client_id_exp");

  // Second case: device flow without refresh_token (legacy app)
  const secretsLegacy = createInMemorySecretStore();
  const settingsLegacy = createInMemorySettingsStore({ mode: "auto" });
  const accountLegacy = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_legacy_user", login: "legacy_user" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets: secretsLegacy,
    settings: settingsLegacy,
  });
  await accountLegacy.ready;

  let legacyFetchCount = 0;
  const legacyFetch = async (input: RequestInfo | URL): Promise<Response> => {
    legacyFetchCount++;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_code_2",
          user_code: "IJKL-MNOP",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      return new Response(
        JSON.stringify({
          access_token: "ghu_legacy_plain_token",
          token_type: "bearer",
          scope: "repo read:org",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const dfLegacy = createDeviceFlow({
    account: accountLegacy,
    clientId: "test_client_id_legacy",
    fetch: legacyFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await dfLegacy.start();
  await timer.advance(5000);

  assert.equal(dfLegacy.snapshot()?.state, "done");
  assert.equal(legacyFetchCount, 2);
  const storedLegacy = await secretsLegacy.get("github.com:U_legacy_user");
  assert.equal(storedLegacy, "ghu_legacy_plain_token");
});

void test("a token near expiry is refreshed before the request; the request uses the new token", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialExpiresAt = 1_000_000 + 28800 * 1000;
  const initialCred: AppCredential = {
    accessToken: "tok_old_1",
    refreshToken: "ref_old_1",
    expiresAt: initialExpiresAt,
    refreshTokenExpiresAt: 1_000_000 + 15811200 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let refreshCallCount = 0;
  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      refreshCallCount++;
      const body = typeof init?.body === "string" ? init.body : "";
      const params = new URLSearchParams(body);
      assert.equal(params.get("grant_type"), "refresh_token");
      assert.equal(params.get("refresh_token"), "ref_old_1");
      assert.equal(params.get("client_id"), "client_purr");

      return new Response(
        JSON.stringify({
          access_token: "tok_new_2",
          refresh_token: "ref_new_2",
          expires_in: 28800,
          refresh_token_expires_in: 15811200,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await account.ready;

  // 1. Advance to 6 minutes before expiry (outside 5 min window)
  await timer.advance(initialExpiresAt - 6 * 60 * 1000 - 1_000_000);
  const leaseBefore = await account.lease();
  assert.equal(refreshCallCount, 0, "Should not refresh before 5 minute window");
  assert.equal(leaseBefore.authorize("https://api.github.com/rest"), "tok_old_1");

  // 2. Advance by 2 minutes (now 4 minutes before expiry, inside 5 min window)
  await timer.advance(2 * 60 * 1000);
  const leaseAfter = await account.lease();
  await timer.advance(0);
  assert.equal(refreshCallCount, 1, "Should refresh within 5 minutes of expiry");
  assert.equal(leaseAfter.authorize("https://api.github.com/rest"), "tok_new_2");
});

void test("the new pair is persisted, and the old refresh token is never sent again", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialExpiresAt = 1_000_000 + 28800 * 1000;
  const initialCred: AppCredential = {
    accessToken: "tok_1",
    refreshToken: "ref_1",
    expiresAt: initialExpiresAt,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  const refreshTokensSent: string[] = [];
  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      const body = typeof init?.body === "string" ? init.body : "";
      const params = new URLSearchParams(body);
      const sentRef = params.get("refresh_token") ?? "";
      refreshTokensSent.push(sentRef);

      const nextNum = refreshTokensSent.length + 1;
      return new Response(
        JSON.stringify({
          access_token: `tok_${nextNum}`,
          refresh_token: `ref_${nextNum}`,
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await account.ready;

  // Advance to expiry of tok_1
  await timer.advance(28800 * 1000);
  const lease1 = await account.lease();
  assert.equal(lease1.authorize("https://api.github.com/rest"), "tok_2");
  assert.deepEqual(refreshTokensSent, ["ref_1"]);

  // Verify persisted credential
  const stored1 = parseStoredCredential((await secrets.get("github.com:U_1"))!);
  assert.equal(stored1.accessToken, "tok_2");
  assert.equal(stored1.refreshToken, "ref_2");

  // Advance to expiry of tok_2
  await timer.advance(28800 * 1000);
  const lease2 = await account.lease();
  assert.equal(lease2.authorize("https://api.github.com/rest"), "tok_3");
  assert.deepEqual(refreshTokensSent, ["ref_1", "ref_2"]);
  assert.ok(
    !refreshTokensSent.slice(1).includes("ref_1"),
    "Old refresh token must never be sent again",
  );
});

void test("two concurrent requests trigger exactly one refresh", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialCred: AppCredential = {
    accessToken: "tok_exp_concurrent",
    refreshToken: "ref_concurrent",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let refreshCallCount = 0;
  const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      refreshCallCount++;
      // Yield microtasks to simulate async network roundtrip
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
      return new Response(
        JSON.stringify({
          access_token: "tok_refreshed_single",
          refresh_token: "ref_refreshed_single",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await account.ready;

  // Advance past expiry
  await timer.advance(3600 * 1000);

  // Dispatch two concurrent lease calls
  const [l1, l2] = await Promise.all([account.lease(), account.lease()]);
  assert.equal(refreshCallCount, 1, "Concurrent requests must trigger exactly one refresh");
  assert.equal(l1.authorize("https://api.github.com/rest"), "tok_refreshed_single");
  assert.equal(l2.authorize("https://api.github.com/rest"), "tok_refreshed_single");
});

void test("two concurrent requests receiving 401 trigger exactly one refresh and both retry successfully", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialCred: AppCredential = {
    accessToken: "tok_concurrent_401",
    refreshToken: "ref_concurrent_401",
    expiresAt: 1_000_000 + 28800 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let refreshCount = 0;
  const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      refreshCount++;
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
      return new Response(
        JSON.stringify({
          access_token: "tok_refreshed_from_concurrent_401",
          refresh_token: "ref_refreshed_from_concurrent_401",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await account.ready;

  const connectivity = createConnectivity();
  let callCount = 0;
  const mockHttp = async (lease: Lease, req: GitHubRequest): Promise<GitHubResponse> => {
    callCount++;
    const token = lease.authorize("https://api.github.com/rest");
    const authFingerprint = token ? fingerprint(token) : null;
    if (token === "tok_concurrent_401") {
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
      body: JSON.stringify({ ok: true, path: req.path }),
      generation: lease.generation,
      authFingerprint,
    };
  };

  const gh = createGitHub({ account, connectivity, http: mockHttp, scope: createDisposerScope() });
  const [leaseA, leaseB] = await Promise.all([account.lease(), account.lease()]);

  const [resA, resB] = await Promise.all([
    gh.rest<{ ok: boolean }>(leaseA, {
      method: "GET",
      endpoint: "rest",
      path: "/user/a",
      write: false,
    }),
    gh.rest<{ ok: boolean }>(leaseB, {
      method: "GET",
      endpoint: "rest",
      path: "/user/b",
      write: false,
    }),
  ]);

  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.equal(refreshCount, 1, "Two concurrent 401 requests must trigger exactly ONE refresh");
  assert.equal(callCount, 4, "Two initial 401s + two successful retries = 4 HTTP calls");
});

void test("a 401 with a current token triggers one refresh and one retry, never a loop", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialCred: AppCredential = {
    accessToken: "tok_current_401",
    refreshToken: "ref_for_401",
    expiresAt: 1_000_000 + 28800 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let refreshCount = 0;
  const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      refreshCount++;
      return new Response(
        JSON.stringify({
          access_token: "tok_after_401_refresh",
          refresh_token: "ref_after_401_refresh",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await account.ready;

  const connectivity = createConnectivity();
  let httpCallCount = 0;
  const httpTokensReceived: string[] = [];

  const mockHttp = async (lease: Lease, _req: GitHubRequest): Promise<GitHubResponse> => {
    httpCallCount++;
    const token = lease.authorize("https://api.github.com/rest");
    const authFingerprint = token ? fingerprint(token) : null;
    httpTokensReceived.push(token ?? "");

    if (token === "tok_current_401") {
      // First attempt with old token answers 401
      return {
        status: 401,
        headers: new Headers(),
        body: JSON.stringify({ message: "Bad credentials" }),
        generation: lease.generation,
        authFingerprint,
      };
    }

    // Second attempt with new token answers 200
    return {
      status: 200,
      headers: new Headers(),
      body: JSON.stringify({ ok: true }),
      generation: lease.generation,
      authFingerprint,
    };
  };

  const gh = createGitHub({
    scope: createDisposerScope(),
    account,
    connectivity,
    http: mockHttp,
  });

  const lease0 = await account.lease();
  const res = await gh.rest<{ ok: boolean }>(lease0, {
    method: "GET",
    endpoint: "rest",
    path: "/user",
    write: false,
  });

  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true });
  assert.equal(refreshCount, 1, "Exactly one refresh should be triggered");
  assert.equal(httpCallCount, 2, "Exactly one retry should be made");
  assert.deepEqual(httpTokensReceived, ["tok_current_401", "tok_after_401_refresh"]);
  assert.equal(account.state().kind, "signed-in");

  // Part 2: If the retry ALSO answers 401, it must never loop, and keeps the session and credential while viewer succeeds
  const secrets2 = createInMemorySecretStore();
  const settings2 = createInMemorySettingsStore({ mode: "auto" });
  await secrets2.set("github.com:U_1", serializeCredential(initialCred));
  settings2.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let refreshCount2 = 0;
  const mockFetch2 = async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      refreshCount2++;
      return new Response(
        JSON.stringify({
          access_token: "tok_new_persistent_401",
          refresh_token: "ref_new_persistent_401",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const account2 = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets: secrets2,
    settings: settings2,
    fetch: mockFetch2,
    clientId: "client_purr",
  });
  await account2.ready;

  let httpCallCount2 = 0;
  const mockHttpAlways401 = async (lease: Lease): Promise<GitHubResponse> => {
    httpCallCount2++;
    const token = lease.authorize("https://api.github.com/rest");
    return {
      status: 401,
      headers: new Headers(),
      body: JSON.stringify({ message: "Bad credentials" }),
      generation: lease.generation,
      authFingerprint: token ? fingerprint(token) : null,
    };
  };

  const gh2 = createGitHub({
    scope: createDisposerScope(),
    account: account2,
    connectivity,
    http: mockHttpAlways401,
  });

  const lease2 = await account2.lease();
  await assert.rejects(async () => {
    await gh2.rest(lease2, {
      method: "GET",
      endpoint: "rest",
      path: "/user",
      write: false,
    });
  });

  assert.equal(refreshCount2, 1, "Must not refresh more than once");
  assert.equal(httpCallCount2, 2, "Must make initial call + 1 retry only, never loop");
  assert.deepEqual(account2.state(), {
    kind: "signed-in",
    source: "app",
    principal: { host: "github.com", userId: "U_1", login: "user1" },
  });
  assert.equal(account2.generation(), lease2.generation);
  assert.equal(
    parseStoredCredential((await secrets2.get("github.com:U_1"))!).accessToken,
    "tok_new_persistent_401",
    "Rotated credential must be kept",
  );
});

void test("bad_refresh_token / expired refresh token → signed out, credential cleared, no further refresh attempts", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialCred: AppCredential = {
    accessToken: "tok_bad_ref",
    refreshToken: "ref_invalid",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let refreshAttempts = 0;
  const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      refreshAttempts++;
      return new Response(
        JSON.stringify({
          error: "bad_refresh_token",
          error_description: "The refresh token is invalid.",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await account.ready;

  await timer.advance(3600 * 1000);

  // Calling lease() should trigger refresh, get bad_refresh_token, clear credential, and throw SignedOutError
  await assert.rejects(async () => {
    await account.lease();
  }, SignedOutError);

  assert.equal(refreshAttempts, 1);
  assert.deepEqual(account.state(), {
    kind: "signed-out",
    reason: "rejected",
    error: "Your GitHub sign-in expired. Sign in again.",
  });
  assert.equal(await secrets.get("github.com:U_1"), null, "Secret store should be cleared");

  // Subsequent lease() call must reject immediately without further refresh attempts
  await assert.rejects(async () => {
    await account.lease();
  }, SignedOutError);
  assert.equal(refreshAttempts, 1, "No further refresh attempts after signed out");
});

void test("a refresh does not change the account generation/revision", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialCred: AppCredential = {
    accessToken: "tok_gen_test",
    refreshToken: "ref_gen_test",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let mockFetchCallCount = 0;
  const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
    mockFetchCallCount++;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      return new Response(
        JSON.stringify({
          access_token: "tok_gen_refreshed",
          refresh_token: "ref_gen_refreshed",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await account.ready;

  const initialGen = account.generation();
  const initialRev = account.revision();

  let onChangeFired = 0;
  account.onChange(() => {
    onChangeFired++;
  });

  await timer.advance(3600 * 1000);
  const lease = await account.lease();

  assert.equal(account.generation(), initialGen, "Generation must NOT change on token refresh");
  assert.equal(account.revision(), initialRev, "Revision must NOT change on token refresh");
  assert.equal(onChangeFired, 0, "onChange must NOT fire on token refresh");
  assert.equal(account.isCurrent(lease), true);
  assert.equal(lease.authorize("https://api.github.com/rest"), "tok_gen_refreshed");
  assert.equal(mockFetchCallCount, 1);
});

void test("the refresh request's URL is exactly the fixed access-token URL; redirects are not followed", async () => {
  const profile = hostProfile("github.com");
  assert.equal(getAccessTokenUrl(profile), GITHUB_ACCESS_TOKEN_URL);
  assert.doesNotThrow(() => {
    validateRefreshDestination(GITHUB_ACCESS_TOKEN_URL, profile);
  });

  assert.throws(() => {
    validateRefreshDestination("https://github.com/login/oauth/access_token?param=1", profile);
  });
  assert.throws(() => {
    validateRefreshDestination("https://evil.com/login/oauth/access_token", profile);
  });
  assert.throws(() => {
    validateRefreshDestination("http://github.com/login/oauth/access_token", profile);
  });

  // Redirect test
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialCred: AppCredential = {
    accessToken: "tok_redirect",
    refreshToken: "ref_redirect",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let redirectCount = 0;
  const redirectFetch = async (): Promise<Response> => {
    redirectCount++;
    return new Response(null, {
      status: 302,
      headers: { Location: "https://evil.com/leak" },
    });
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: redirectFetch,
    clientId: "client_purr",
  });
  await account.ready;

  await timer.advance(3600 * 1000);

  // lease() will fail because refresh throws unexpected redirect
  await assert.rejects(async () => {
    await account.lease();
  }, /redirect/i);

  // Credentials should still be the old pair, not mutated or deleted
  const stored = parseStoredCredential((await secrets.get("github.com:U_1"))!);
  assert.equal(stored.accessToken, "tok_redirect");
  assert.equal(redirectCount, 1);
});

void test("a legacy stored credential (access token only) loads and works", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  // Store plain string as today's code does
  await secrets.set("github.com:U_legacy", "ghu_classic_token_unchanged");
  settings.set({ mode: { source: "app" }, activeUserId: "U_legacy" });

  let refreshCalled = false;
  const mockFetch = async (): Promise<Response> => {
    refreshCalled = true;
    return new Response("", { status: 500 });
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_legacy", login: "legacy_user" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await account.ready;

  assert.equal(account.state().kind, "signed-in");

  // Advance time by 30 days
  await timer.advance(30 * 24 * 3600 * 1000);

  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/rest"), "ghu_classic_token_unchanged");
  assert.equal(refreshCalled, false, "Legacy credential must never trigger refresh");

  // When 401 occurs on legacy credential, it should sign out directly without refresh
  const canRetry = await account.reportUnauthorized(
    lease,
    fingerprint("ghu_classic_token_unchanged"),
  );
  assert.equal(canRetry, false);
  assert.equal(refreshCalled, false);
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "rejected" });
});

void test("401 write regression: Alice's POST gets 401 and gh switches to Bob → POST must NOT be sent as Bob", async () => {
  const timer = createFakeTimerController(1_000_000);
  const fingerprints = createInMemoryFingerprintStore();
  const alicePrincipal: Principal = { host: "github.com", userId: "U_alice", login: "alice" };
  const bobPrincipal: Principal = { host: "github.com", userId: "U_bob", login: "bob" };
  fingerprints.set(fingerprint("alice_token"), alicePrincipal);
  fingerprints.set(fingerprint("bob_token"), bobPrincipal);

  let currentCliToken: string | null = "alice_token";
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentCliToken,
    fetchViewer: async () => {
      throw new Error("not called since fingerprinted");
    },
    fingerprints,
    now: timer.now,
    settings,
  });
  await account.ready;

  assert.equal(account.state().kind, "signed-in");
  assert.equal(account.lastKnownPrincipal()?.login, "alice");
  const initialGen = account.generation();

  const dispatchedRequests: { token: string; path: string; write: boolean }[] = [];
  const mockHttp = async (lease: Lease, req: GitHubRequest): Promise<GitHubResponse> => {
    const token = lease.authorize("https://api.github.com/rest") ?? "";
    const authFingerprint = token ? fingerprint(token) : null;
    dispatchedRequests.push({ token, path: req.path, write: req.write });

    if (token === "alice_token") {
      // Simulate CLI token switching to Bob concurrent with Alice's 401
      currentCliToken = "bob_token";
      return {
        status: 401,
        headers: new Headers(),
        body: JSON.stringify({ message: "Bad credentials" }),
        generation: lease.generation,
        authFingerprint,
      };
    }

    return {
      status: 201,
      headers: new Headers(),
      body: JSON.stringify({ id: 123, body: "comment created" }),
      generation: lease.generation,
      authFingerprint,
    };
  };

  const connectivity = createConnectivity();
  const gh = createGitHub({
    scope: createDisposerScope(),
    account,
    connectivity,
    http: mockHttp,
  });

  const leaseAlice = await account.lease();
  assert.equal(leaseAlice.generation, initialGen);

  // Send Alice's comment POST
  await assert.rejects(
    async () => {
      await gh.rest(leaseAlice, {
        method: "POST",
        endpoint: "rest",
        path: "/repos/owner/repo/issues/1/comments",
        write: true,
        body: JSON.stringify({ body: "Alice's comment" }),
      });
    },
    (err: unknown) => {
      return isUnauthorized(err);
    },
  );

  // Verify: POST was ONLY dispatched with Alice's token, NEVER with Bob's token!
  assert.equal(dispatchedRequests.length, 1);
  assert.equal(dispatchedRequests[0]?.token, "alice_token");
  assert.equal(dispatchedRequests[0]?.path, "/repos/owner/repo/issues/1/comments");

  // gh now answers for Bob: the identity stays pinned to Alice and needs sign-in (spec §6)
  const state = account.state();
  assert.equal(state.kind === "signed-out" && state.reason, "mismatch");
  assert.ok(account.generation() > initialGen, "Generation changed upon the mismatch");
});

void test("boot: missing fingerprint + expired access token + valid refresh token + viewer 401 for old token → refreshes once and ends signed in", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  // Store expired access token with valid refresh token
  const storedCred: AppCredential = {
    accessToken: "tok_boot_expired",
    refreshToken: "ref_boot_valid",
    expiresAt: 500_000, // expired 500s ago relative to timer.now (1_000_000)
    refreshTokenExpiresAt: 10_000_000, // valid for long time
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_boot_user", serializeCredential(storedCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_boot_user" });

  // Empty fingerprint store (missing fingerprint)
  const fingerprints = createInMemoryFingerprintStore();

  let refreshCallCount = 0;
  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      refreshCallCount++;
      const body = typeof init?.body === "string" ? init.body : "";
      const params = new URLSearchParams(body);
      assert.equal(params.get("grant_type"), "refresh_token");
      assert.equal(params.get("refresh_token"), "ref_boot_valid");

      return new Response(
        JSON.stringify({
          access_token: "tok_boot_fresh",
          refresh_token: "ref_boot_new",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  let viewerCallCount = 0;
  const fetchViewer = async (lease: Lease): Promise<{ id: string; login: string }> => {
    viewerCallCount++;
    const token = lease.authorize("https://api.github.com/graphql");
    if (token === "tok_boot_expired") {
      const err = Object.assign(new Error("Bad credentials"), { status: 401 });
      throw err;
    }
    if (token === "tok_boot_fresh") {
      return { id: "U_boot_user", login: "boot_user" };
    }
    throw new Error("Unexpected token: " + String(token));
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer,
    fingerprints,
    now: timer.now,
    secrets,
    settings,
    fetch: mockFetch,
    clientId: "client_purr",
  });

  await account.ready;

  assert.equal(refreshCallCount, 1, "Must refresh once during boot before candidate verification");
  assert.equal(viewerCallCount, 1, "Must call viewer verification with fresh token");
  assert.equal(account.state().kind, "signed-in");
  assert.equal(account.lastKnownPrincipal()?.login, "boot_user");

  // Check secret store has the new pair
  const stored = parseStoredCredential((await secrets.get("github.com:U_boot_user"))!);
  assert.equal(stored.accessToken, "tok_boot_fresh");
  assert.equal(stored.refreshToken, "ref_boot_new");
});

void test("persistence failure after remote rotation keeps the rotated token, surfaces warning, and never sends the old refresh token again", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialCred: AppCredential = {
    accessToken: "tok_initial",
    refreshToken: "ref_initial",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  const usedRefreshTokens: string[] = [];
  let refreshAttempts = 0;

  const fakeRefreshEndpoint = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      refreshAttempts++;
      const body = typeof init?.body === "string" ? init.body : "";
      const params = new URLSearchParams(body);
      const ref = params.get("refresh_token") ?? "";

      if (usedRefreshTokens.includes(ref)) {
        return new Response(
          JSON.stringify({
            error: "bad_refresh_token",
            error_description: "Refresh token already used",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      usedRefreshTokens.push(ref);

      return new Response(
        JSON.stringify({
          access_token: `tok_rotated_v${refreshAttempts + 1}`,
          refresh_token: `ref_rotated_v${refreshAttempts + 1}`,
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: fakeRefreshEndpoint,
    clientId: "client_purr",
  });
  await account.ready;

  await timer.advance(3600 * 1000);

  secrets.set = async () => {
    throw new SecretStoreError("keychain error: storage locked");
  };

  const [lease1, lease2] = await Promise.all([account.lease(), account.lease()]);
  assert.equal(refreshAttempts, 1);
  assert.equal(lease1.authorize("https://api.github.com/rest"), "tok_rotated_v2");
  assert.equal(lease2.authorize("https://api.github.com/rest"), "tok_rotated_v2");
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "app",
    principal: { host: "github.com", userId: "U_1", login: "user1" },
    warning:
      "purr couldn't save your GitHub sign-in to the keychain. It works until purr quits. Choose Try again to save it.",
    keychainRetry: true,
  });

  // Advance to the next expiry and verify the old refresh token is never sent again
  await timer.advance(28800 * 1000);
  const lease3 = await account.lease();
  assert.equal(lease3.authorize("https://api.github.com/rest"), "tok_rotated_v3");
  assert.deepEqual(usedRefreshTokens, ["ref_initial", "ref_rotated_v2"]);
});

void test("refresh error responses map to fixed messages and never echo arbitrary json.error text", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialCred: AppCredential = {
    accessToken: "tok_err_test",
    refreshToken: "ref_err_test",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  const sensitivePayload = "server error: leaking-sensitive-token-ref_err_test";
  const mockFetch = async (): Promise<Response> => {
    return new Response(
      JSON.stringify({
        error: sensitivePayload,
        error_description: "Should not be echoed",
      }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await account.ready;

  await timer.advance(3600 * 1000);

  let caughtError: Error | null = null;
  try {
    await account.lease();
  } catch (err) {
    if (err instanceof Error) {
      caughtError = err;
    }
  }

  assert.ok(caughtError !== null);
  assert.equal(caughtError.message, "OAuth token refresh failed");
  assert.ok(!caughtError.message.includes(sensitivePayload));
  assert.ok(!caughtError.message.includes("leaking-sensitive-token"));
});

void test("boot retries a transient refresh failure on a later lease", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });
  await secrets.set(
    "github.com:U_1",
    serializeCredential({ accessToken: "old", refreshToken: "refresh", expiresAt: 1 }),
  );
  let calls = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "alice" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client",
    fetch: async () => {
      if (++calls === 1) throw new Error("offline");
      return new Response(
        JSON.stringify({ access_token: "new", refresh_token: "next", expires_in: 28800 }),
      );
    },
  });
  await account.ready;
  await timer.advance(31_000);
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com"), "new");
  assert.equal(account.state().kind, "signed-in");
  assert.equal(calls, 2);
});

void test("boot retries the first failed save on a later lease after SAVE_RETRY_MS", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });
  await secrets.set(
    "github.com:U_1",
    serializeCredential({ accessToken: "old", refreshToken: "refresh", expiresAt: 1 }),
  );
  const set = secrets.set.bind(secrets);
  let writes = 0;
  secrets.set = async (key, value) => {
    if (++writes === 1) throw new SecretStoreError("locked");
    await set(key, value);
  };
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "alice" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client",
    fetch: async () =>
      new Response(
        JSON.stringify({ access_token: "new", refresh_token: "next", expires_in: 28800 }),
      ),
  });
  await account.ready;
  assert.equal(writes, 1);
  assert.equal(account.state().kind, "signed-in");
  await timer.advance(61_000);
  assert.equal((await account.lease()).authorize("https://api.github.com"), "new");
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(writes, 2);
});

void test("switching to gh after failed app persistence keeps gh identity and credential", async () => {
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "alice" });
  await secrets.set(
    "github.com:alice",
    serializeCredential({ accessToken: "old", refreshToken: "refresh" }),
  );
  const fingerprints = createInMemoryFingerprintStore();
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => "gh-bob",
    fetchViewer: async (lease) =>
      lease.authorize("https://api.github.com") === "gh-bob"
        ? { id: "bob", login: "bob" }
        : { id: "alice", login: "alice" },
    fingerprints,
    now: () => 1_000_000,
    secrets,
    settings,
    clientId: "client",
    fetch: async () => new Response(JSON.stringify({ access_token: "new", refresh_token: "next" })),
  });
  await account.ready;
  const originalSet = secrets.set.bind(secrets);
  secrets.set = async () => {
    throw new SecretStoreError("locked");
  };
  const oldLease = await account.lease();
  assert.equal(await account.reportUnauthorized(oldLease, fingerprint("old")), true);
  secrets.set = originalSet;
  await account.useGh(null);
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com"), "gh-bob");
  assert.equal(lease.principal?.userId, "bob");
  assert.equal(await secrets.get("github.com:bob"), null);
  assert.equal(fingerprints.get(fingerprint("gh-bob"))?.userId, "bob");
});

void test("account switch between successful app refresh and retry lease prevents resending a write", async () => {
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "alice" });
  await secrets.set(
    "github.com:alice",
    serializeCredential({ accessToken: "old", refreshToken: "refresh" }),
  );
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => "gh-bob",
    fetchViewer: async (lease) =>
      lease.authorize("https://api.github.com") === "gh-bob"
        ? { id: "bob", login: "bob" }
        : { id: "alice", login: "alice" },
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000_000,
    secrets,
    settings,
    clientId: "client",
    fetch: async () => new Response(JSON.stringify({ access_token: "new", refresh_token: "next" })),
  });
  await account.ready;
  const originalReport = account.reportUnauthorized.bind(account);
  account.reportUnauthorized = async (lease, sentFingerprint, opts) => {
    const refreshed = await originalReport(lease, sentFingerprint, opts);
    await account.useGh(null);
    return refreshed;
  };
  let requests = 0;
  const gh = createGitHub({
    scope: createDisposerScope(),
    account,
    connectivity: createConnectivity(),
    http: async (lease) => {
      requests++;
      const token = lease.authorize("https://api.github.com");
      return {
        status: 401,
        headers: new Headers(),
        body: "{}",
        generation: lease.generation,
        authFingerprint: token ? fingerprint(token) : null,
      };
    },
  });
  const lease = await account.lease();
  await assert.rejects(
    gh.rest(lease, {
      method: "POST",
      endpoint: "rest",
      path: "/repos/o/r/issues/1/comments",
      write: true,
      body: "{}",
    }),
  );
  assert.equal(requests, 1);
  assert.equal(account.state().kind, "signed-in");
  assert.equal(account.lastKnownPrincipal()?.userId, "bob");
});

void test("credential shares a failed rotation and keeps the rotated pair unsaved", async () => {
  const store = createInMemorySecretStore();
  await store.set(
    "github.com:alice",
    serializeCredential({ accessToken: "old", refreshToken: "refresh" }),
  );
  let writes = 0;
  store.set = async () => {
    writes++;
    throw new SecretStoreError("locked");
  };
  let calls = 0;
  const credential = createAppCredential({
    key: "github.com:alice",
    initial: { accessToken: "old", refreshToken: "refresh" },
    store,
    profile: hostProfile("github.com"),
    entryNow: () => "same",
    credentialAt: "signed-in-1",
    now: () => 1_000_000,
    clientId: "client",
    fetch: async () => {
      calls++;
      await Promise.resolve();
      return new Response(JSON.stringify({ access_token: "new", refresh_token: "next" }));
    },
  });
  const results = await Promise.allSettled([
    credential.refresh(),
    credential.refresh(),
    credential.refresh(),
  ]);
  assert.equal(calls, 1);
  assert.equal(writes, 1);
  for (const result of results) {
    assert.equal(result.status, "fulfilled");
  }
  assert.equal(credential.current(), "new");
  assert.equal(credential.unsaved(), true);
});

void test("refresh errors reject inherited property names", () => {
  assert.equal(sanitizeRefreshError("toString"), "OAuth token refresh failed");
  assert.equal(sanitizeRefreshError("constructor"), "OAuth token refresh failed");
});

void test("boot storage failure allows the server to start signed in with warning and no store error text", async (t) => {
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "alice" });
  await secrets.set(
    "github.com:alice",
    serializeCredential({ accessToken: "old", refreshToken: "refresh", expiresAt: 1 }),
  );
  secrets.set = async () => {
    throw new SecretStoreError("locked");
  };
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => "gh-bob",
    fetchViewer: async (lease) =>
      lease.authorize("https://api.github.com") === "gh-bob"
        ? { id: "bob", login: "bob" }
        : { id: "alice", login: "alice" },
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000_000,
    secrets,
    settings,
    clientId: "client",
    fetch: async () => new Response(JSON.stringify({ access_token: "new", refresh_token: "next" })),
  });
  const gh = fakeGitHub(t);
  const server = await startServer({
    port: 0,
    account,
    github: githubFor(gh, account),
    connectivity: gh.connectivity,
  });
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const auth = await authOf(base);
  assert.equal(auth.state, "signed-in");
  assert.equal(
    auth.warning,
    "purr couldn't save your GitHub sign-in to the keychain. It works until purr quits. Choose Try again to save it.",
  );
  assert.equal("error" in auth, false);
  assert.ok(!JSON.stringify(auth).includes("locked"));
  const switchResponse = await fetch(`${base}/api/hosts/github.com/auth/gh`, {
    method: "POST",
    headers: { "X-Purr-Account": auth.revision },
  });
  assert.equal(switchResponse.status, 200);
  const switched: unknown = await switchResponse.json();
  assert.ok(switched && typeof switched === "object" && "state" in switched && "login" in switched);
  assert.equal(switched.state, "signed-in");
  assert.equal(switched.login, "bob");
  assert.equal("error" in switched, false);
  assert.equal("warning" in switched, false);
  assert.equal((await account.lease()).authorize("https://api.github.com"), "gh-bob");
});

void test("failed gh settings write preserves the app identity and refresh capability", async () => {
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "alice" });
  await secrets.set(
    "github.com:alice",
    serializeCredential({ accessToken: "old", refreshToken: "refresh" }),
  );
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => "gh-bob",
    fetchViewer: async (lease) =>
      lease.authorize("https://api.github.com") === "gh-bob"
        ? { id: "bob", login: "bob" }
        : { id: "alice", login: "alice" },
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000_000,
    secrets,
    settings,
    clientId: "client",
    fetch: async () => new Response(JSON.stringify({ access_token: "new", refresh_token: "next" })),
  });
  await account.ready;
  const lease = await account.lease();
  const revision = account.revision();
  settings.set = () => {
    throw new Error("settings failed");
  };
  await assert.rejects(account.useGh(null), /settings failed/);
  assert.equal(account.revision(), revision);
  assert.equal(account.lastKnownPrincipal()?.userId, "alice");
  assert.equal(await account.reportUnauthorized(lease, fingerprint("old")), true);
  assert.equal((await account.lease()).authorize("https://api.github.com"), "new");
  assert.equal(account.revision(), revision);
});

void test("failed sign-out settings write preserves the app credential on disk and in memory", async () => {
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "alice" });
  const stored = serializeCredential({ accessToken: "old", refreshToken: "refresh" });
  await secrets.set("github.com:alice", stored);
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "alice", login: "alice" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000_000,
    secrets,
    settings,
    clientId: "client",
    fetch: async () => new Response(JSON.stringify({ access_token: "new", refresh_token: "next" })),
  });
  await account.ready;
  const lease = await account.lease();
  const revision = account.revision();
  settings.set = () => {
    throw new Error("settings failed");
  };
  await assert.rejects(account.signOut(), /settings failed/);
  assert.equal(await secrets.get("github.com:alice"), stored);
  assert.equal(account.revision(), revision);
  assert.equal(await account.reportUnauthorized(lease, fingerprint("old")), true);
  assert.equal((await account.lease()).authorize("https://api.github.com"), "new");
});

void test("a hung refresh times out and keeps the pair", async () => {
  const store = createInMemorySecretStore();
  const initial: AppCredential = {
    accessToken: "tok_old_hung",
    refreshToken: "ref_old_hung",
    expiresAt: 1_000_000,
    clientId: "client_purr",
  };
  await store.set("github.com:U_1", serializeCredential(initial));

  const credential = createAppCredential({
    key: "github.com:U_1",
    initial,
    store,
    profile: hostProfile("github.com"),
    entryNow: () => "same",
    credentialAt: "signed-in-1",
    now: () => 1_000_000,
    clientId: "client_purr",
    timeoutMs: 50,
    fetch: (_input, init) =>
      new Promise<Response>((resolve) => {
        if (!init?.signal) {
          resolve(
            new Response(
              JSON.stringify({
                access_token: "tok_should_not_use",
                refresh_token: "ref_should_not_use",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
          return;
        }
        init.signal.addEventListener(
          "abort",
          () => {
            resolve(
              new Response(
                JSON.stringify({
                  access_token: "tok_should_not_use",
                  refresh_token: "ref_should_not_use",
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            );
          },
          { once: true },
        );
      }),
  });

  await assert.rejects(async () => {
    await credential.refresh();
  }, RefreshTransientError);

  assert.equal(credential.current(), "tok_old_hung");
  const stored = parseStoredCredential((await store.get("github.com:U_1"))!);
  assert.equal(stored.accessToken, "tok_old_hung");
  assert.equal(stored.refreshToken, "ref_old_hung");
});

void test("permanent refresh errors end the session with copy", async () => {
  const errorCodes = [
    "invalid_client",
    "unauthorized_client",
    "unsupported_grant_type",
    "invalid_request",
    "surprise",
  ];

  for (const errorCode of errorCodes) {
    const timer = createFakeTimerController(1_000_000);
    const secrets = createInMemorySecretStore();
    const settings = createInMemorySettingsStore({ mode: "auto" });

    const initialCred: AppCredential = {
      accessToken: "tok_perm_err",
      refreshToken: "ref_perm_err",
      expiresAt: 1_000_000 + 28800 * 1000,
      clientId: "client_purr",
    };
    await secrets.set("github.com:U_1", serializeCredential(initialCred));
    settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

    let refreshCount = 0;
    const account = createAccount({
      host: "github.com",
      hasPriorState: () => true,
      readGhToken: async () => null,
      fetchViewer: async () => ({ id: "U_1", login: "user1" }),
      fingerprints: createInMemoryFingerprintStore(),
      now: timer.now,
      secrets,
      settings,
      clientId: "client_purr",
      fetch: async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === GITHUB_ACCESS_TOKEN_URL) {
          refreshCount++;
          return new Response(
            JSON.stringify({
              error: errorCode,
              error_description: "Permanent refresh failure",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error("unexpected URL: " + url);
      },
    });
    await account.ready;

    const lease = await account.lease();
    const refreshed = await account.reportUnauthorized(
      lease,
      fingerprint(lease.authorize("https://api.github.com") ?? ""),
    );
    assert.equal(refreshed, false, `expected false for ${errorCode}`);
    assert.equal(refreshCount, 1, `expected exactly one refresh for ${errorCode}`);
    assert.deepEqual(account.state(), {
      kind: "signed-out",
      reason: "rejected",
      error: "purr's GitHub sign-in stopped working. Sign in again.",
    });
  }
});

// GitHub answers a used-up or unknown refresh token with incorrect_client_credentials
// (live check, 2026-10-28); bad_refresh_token is the documented code.
void test("a dead refresh token says the sign-in expired", async () => {
  for (const errorCode of ["bad_refresh_token", "incorrect_client_credentials"]) {
    const timer = createFakeTimerController(1_000_000);
    const secrets = createInMemorySecretStore();
    const settings = createInMemorySettingsStore({ mode: "auto" });

    const initialCred: AppCredential = {
      accessToken: "tok_401_bad_ref",
      refreshToken: "ref_401_bad_ref",
      expiresAt: 1_000_000 + 28800 * 1000,
      clientId: "client_purr",
    };
    await secrets.set("github.com:U_1", serializeCredential(initialCred));
    settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

    let refreshCount = 0;
    const account = createAccount({
      host: "github.com",
      hasPriorState: () => true,
      readGhToken: async () => null,
      fetchViewer: async () => ({ id: "U_1", login: "user1" }),
      fingerprints: createInMemoryFingerprintStore(),
      now: timer.now,
      secrets,
      settings,
      clientId: "client_purr",
      fetch: async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === GITHUB_ACCESS_TOKEN_URL) {
          refreshCount++;
          return new Response(
            JSON.stringify({
              error: errorCode,
              error_description: "The refresh token is invalid or expired.",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error("unexpected URL: " + url);
      },
    });
    await account.ready;

    const lease = await account.lease();
    const refreshed = await account.reportUnauthorized(
      lease,
      fingerprint(lease.authorize("https://api.github.com") ?? ""),
    );
    assert.equal(refreshed, false, errorCode);
    assert.equal(refreshCount, 1);
    assert.deepEqual(account.state(), {
      kind: "signed-out",
      reason: "rejected",
      error: "Your GitHub sign-in expired. Sign in again.",
    });
  }
});

void test("5xx, 429 and non-JSON are transient", async () => {
  const responses: (() => Response)[] = [
    () =>
      new Response(JSON.stringify({ error: "server_error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    () => new Response("Bad Gateway", { status: 502 }),
    () =>
      new Response(JSON.stringify({ message: "Too Many Requests" }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      }),
    () =>
      new Response("<html>not json</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    () =>
      new Response(JSON.stringify({ unexpected: "shape" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  ];

  for (const makeResponse of responses) {
    const timer = createFakeTimerController(1_000_000);
    const secrets = createInMemorySecretStore();
    const settings = createInMemorySettingsStore({ mode: "auto" });

    const initialCred: AppCredential = {
      accessToken: "tok_transient_keep",
      refreshToken: "ref_transient_keep",
      expiresAt: 1_000_000 + 3600 * 1000,
      clientId: "client_purr",
    };
    await secrets.set("github.com:U_1", serializeCredential(initialCred));
    settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

    const account = createAccount({
      host: "github.com",
      hasPriorState: () => true,
      readGhToken: async () => null,
      fetchViewer: async () => ({ id: "U_1", login: "user1" }),
      fingerprints: createInMemoryFingerprintStore(),
      now: timer.now,
      secrets,
      settings,
      clientId: "client_purr",
      fetch: async () => makeResponse(),
    });
    await account.ready;

    await timer.advance(3600 * 1000);

    await assert.rejects(
      async () => {
        await account.lease();
      },
      (err: unknown) => err instanceof RefreshTransientError && err instanceof GitHubNetworkError,
    );

    assert.equal(account.state().kind, "signed-in");
    const stored = parseStoredCredential((await secrets.get("github.com:U_1"))!);
    assert.equal(stored.accessToken, "tok_transient_keep");
    assert.equal(stored.refreshToken, "ref_transient_keep");
  }
});

void test("a local clock past refresh expiry still asks GitHub", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  // expiresAt is inside the 5-minute (300_000 ms) early window, and refreshTokenExpiresAt is in the past
  const initialCred: AppCredential = {
    accessToken: "tok_clock_skew",
    refreshToken: "ref_clock_skew",
    expiresAt: 1_000_000 + 60_000,
    refreshTokenExpiresAt: 1_000_000 - 10_000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let refreshCalls = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === GITHUB_ACCESS_TOKEN_URL) {
        refreshCalls++;
        return new Response(
          JSON.stringify({
            access_token: "tok_rotated_after_skew",
            refresh_token: "ref_rotated_after_skew",
            expires_in: 28800,
            refresh_token_expires_in: 15811200,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error("unexpected URL: " + url);
    },
  });
  await account.ready;

  const lease = await account.lease();
  await timer.advance(0);
  assert.equal(account.state().kind, "signed-in");
  assert.equal(lease.authorize("https://api.github.com/rest"), "tok_rotated_after_skew");
  assert.ok(refreshCalls >= 1);

  const stored = parseStoredCredential((await secrets.get("github.com:U_1"))!);
  assert.equal(stored.accessToken, "tok_rotated_after_skew");
  assert.equal(stored.refreshToken, "ref_rotated_after_skew");
});

void test("two processes across one expiry refresh once and both stay signed in", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settingsA = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });
  const settingsB = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  const initialCred: AppCredential = {
    accessToken: "tok_p0",
    refreshToken: "ref_p0",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));

  const usedRefreshTokens = new Set<string>();
  let refreshCount = 0;
  const strictEndpoint = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      refreshCount++;
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
      const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      const ref = params.get("refresh_token") ?? "";
      if (usedRefreshTokens.has(ref)) {
        return new Response(
          JSON.stringify({
            error: "bad_refresh_token",
            error_description: "The refresh token is invalid.",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      usedRefreshTokens.add(ref);
      return new Response(
        JSON.stringify({
          access_token: "tok_p1",
          refresh_token: "ref_p1",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const accountA = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: settingsA,
    fetch: strictEndpoint,
    clientId: "client_purr",
  });
  const accountB = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: settingsB,
    fetch: strictEndpoint,
    clientId: "client_purr",
  });
  await Promise.all([accountA.ready, accountB.ready]);

  // Advance into the 5-minute early window
  await timer.advance(3600 * 1000 - 60_000);

  const [leaseA, leaseB] = await Promise.all([accountA.lease(), accountB.lease()]);
  // Both background refreshes end: B's waits for A's, and each takes the vault's lock twice.
  await timer.advance(0);
  await timer.advance(0);
  assert.equal(refreshCount, 1, "Only one refresh request should be sent across both processes");
  assert.equal(leaseA.authorize("https://api.github.com/rest"), "tok_p1");
  assert.equal(leaseB.authorize("https://api.github.com/rest"), "tok_p1");
  assert.equal(accountA.state().kind, "signed-in");
  assert.equal(accountB.state().kind, "signed-in");

  const stored = parseStoredCredential((await secrets.get("github.com:U_1"))!);
  assert.equal(stored.accessToken, "tok_p1");
  assert.equal(stored.refreshToken, "ref_p1");
});

void test("a process holding a rotated-away pair adopts the stored one on 401", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settingsA = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });
  const settingsB = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  const initialCred: AppCredential = {
    accessToken: "tok_p0",
    refreshToken: "ref_p0",
    expiresAt: 1_000_000 + 28800 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));

  const usedRefreshTokens = new Set<string>();
  let refreshCount = 0;
  const strictEndpoint = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      refreshCount++;
      const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      const ref = params.get("refresh_token") ?? "";
      if (usedRefreshTokens.has(ref)) {
        return new Response(
          JSON.stringify({
            error: "bad_refresh_token",
            error_description: "The refresh token is invalid.",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      usedRefreshTokens.add(ref);
      return new Response(
        JSON.stringify({
          access_token: "tok_p1",
          refresh_token: "ref_p1",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const accountA = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: settingsA,
    fetch: strictEndpoint,
    clientId: "client_purr",
  });
  const accountB = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: settingsB,
    fetch: strictEndpoint,
    clientId: "client_purr",
  });
  await Promise.all([accountA.ready, accountB.ready]);

  const leaseA = await accountA.lease();
  const leaseB = await accountB.lease();

  // Process A rotates P0 -> P1
  const rotatedA = await accountA.reportUnauthorized(leaseA, fingerprint("tok_p0"));
  assert.equal(rotatedA, true);
  assert.equal(refreshCount, 1);

  // Process B's request with tok_p0 gets 401 -> B adopts P1 without sending a refresh -> retry succeeds
  let httpCallsB = 0;
  const ghB = createGitHub({
    account: accountB,
    connectivity: createConnectivity(),
    http: async (lease) => {
      httpCallsB++;
      const token = lease.authorize("https://api.github.com/rest");
      if (token === "tok_p0") {
        return {
          status: 401,
          headers: new Headers(),
          body: JSON.stringify({ message: "Bad credentials" }),
          generation: lease.generation,
          authFingerprint: fingerprint("tok_p0"),
        };
      }
      return {
        status: 200,
        headers: new Headers(),
        body: JSON.stringify({ ok: true, token }),
        generation: lease.generation,
        authFingerprint: token ? fingerprint(token) : null,
      };
    },
    scope: createDisposerScope(),
  });

  const resB = await ghB.rest<{ ok: boolean; token: string }>(leaseB, {
    method: "GET",
    endpoint: "rest",
    path: "/user",
    write: false,
  });
  assert.equal(resB.status, 200);
  assert.equal(resB.json?.token, "tok_p1");
  assert.equal(httpCallsB, 2);
  assert.equal(refreshCount, 1, "B must adopt stored pair without sending a second refresh");
  assert.equal(accountB.state().kind, "signed-in");
});

void test("an adopted pair that is itself expiring is refreshed in the same lock hold", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  let lockHolds = 0;
  const origRefreshing = secrets.refreshing.bind(secrets);
  secrets.refreshing = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    lockHolds++;
    return origRefreshing(key, run);
  };
  const settingsB = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  // B boots with P0
  const p0: AppCredential = {
    accessToken: "tok_p0",
    refreshToken: "ref_p0",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(p0));

  const refreshTokensSent: string[] = [];
  const accountB = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: settingsB,
    clientId: "client_purr",
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === GITHUB_ACCESS_TOKEN_URL) {
        const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
        const ref = params.get("refresh_token") ?? "";
        refreshTokensSent.push(ref);
        if (ref !== "ref_p1") {
          return new Response(JSON.stringify({ error: "bad_refresh_token" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            access_token: "tok_p2",
            refresh_token: "ref_p2",
            expires_in: 28800,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error("unexpected URL: " + url);
    },
  });
  await accountB.ready;

  // A rotated long ago and quit; at t = 1_000_000 + 3600_000, P1 is itself inside the early window (+60s)
  const p1: AppCredential = {
    accessToken: "tok_p1",
    refreshToken: "ref_p1",
    expiresAt: 1_000_000 + 3600 * 1000 + 60_000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(p1));

  await timer.advance(3600 * 1000);
  lockHolds = 0;

  const leaseB = await accountB.lease();
  assert.deepEqual(refreshTokensSent, ["ref_p1"]);
  assert.equal(lockHolds, 1, "Must adopt and refresh in the same lock hold");
  assert.equal(leaseB.authorize("https://api.github.com/rest"), "tok_p2");
  assert.equal(accountB.state().kind, "signed-in");

  const stored = parseStoredCredential((await secrets.get("github.com:U_1"))!);
  assert.equal(stored.accessToken, "tok_p2");
  assert.equal(stored.refreshToken, "ref_p2");
});

void test("bad_refresh_token never deletes another process's pair", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settingsB = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  const p0: AppCredential = {
    accessToken: "tok_p0",
    refreshToken: "ref_p0",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  const p1: AppCredential = {
    accessToken: "tok_p1_newer",
    refreshToken: "ref_p1_newer",
    expiresAt: 1_000_000 + 30000 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(p0));

  const accountB = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: settingsB,
    clientId: "client_purr",
    fetch: async () => {
      // Store holds A's newer pair when B's stale token gets bad_refresh_token
      secrets.data.set("github.com:U_1", serializeCredential(p1));
      return new Response(
        JSON.stringify({
          error: "bad_refresh_token",
          error_description: "The refresh token is invalid.",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    },
  });
  await accountB.ready;

  await timer.advance(3600 * 1000);

  const leaseB = await accountB.lease();
  assert.equal(accountB.state().kind, "signed-in");
  assert.equal(leaseB.authorize("https://api.github.com/rest"), "tok_p1_newer");

  const storedRaw = await secrets.get("github.com:U_1");
  assert.ok(storedRaw !== null, "A's newer pair must not be deleted");
  const stored = parseStoredCredential(storedRaw);
  assert.equal(stored.accessToken, "tok_p1_newer");
  assert.equal(stored.refreshToken, "ref_p1_newer");
});

void test("signed out elsewhere: a refresh finds the entry gone and does not resurrect it", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const sharedSettings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "U_1",
  });

  const p0: AppCredential = {
    accessToken: "tok_p0",
    refreshToken: "ref_p0",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(p0));

  let refreshRequests = 0;
  const mockFetch = async (): Promise<Response> => {
    refreshRequests++;
    return new Response(
      JSON.stringify({
        access_token: "tok_resurrected",
        refresh_token: "ref_resurrected",
        expires_in: 28800,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const accountA = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: sharedSettings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  const accountB = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: sharedSettings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await Promise.all([accountA.ready, accountB.ready]);

  // Process A signs out (settings say signed-out, store entry deleted)
  await accountA.signOut();
  assert.equal(sharedSettings.get().mode, "signed-out");
  assert.equal(await secrets.get("github.com:U_1"), null);

  // Process B reaches expiry
  await timer.advance(3600 * 1000);
  await assert.rejects(async () => {
    await accountB.lease();
  }, SignedOutError);

  assert.deepEqual(accountB.state(), { kind: "signed-out", reason: "none" });
  assert.equal(refreshRequests, 0, "Must not send any refresh request when signed out elsewhere");
  assert.equal(await secrets.get("github.com:U_1"), null, "Store must stay empty");
});

void test("a missing entry without a sign-out is restored, not treated as elsewhere", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const sharedSettings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "U_1",
  });

  const p0: AppCredential = {
    accessToken: "tok_p0",
    refreshToken: "ref_p0",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  const p1: AppCredential = {
    accessToken: "tok_p1",
    refreshToken: "ref_p1",
    expiresAt: 1_000_000 + 7200 * 1000,
    clientId: "client_purr",
  };

  // A boots with P1; store then holds P0 (simulating A's rotation save having failed)
  await secrets.set("github.com:U_1", serializeCredential(p1));
  const accountA = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: sharedSettings,
    clientId: "client_purr",
    fetch: async (_input, init) => {
      const restoredRaw = await secrets.get("github.com:U_1");
      assert.ok(restoredRaw !== null, "Missing entry must be restored to store before POST");
      assert.equal(parseStoredCredential(restoredRaw).accessToken, "tok_p1");
      const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      const ref = params.get("refresh_token") ?? "";
      if (ref === "ref_p1") {
        return new Response(
          JSON.stringify({
            access_token: "tok_p2",
            refresh_token: "ref_p2",
            expires_in: 28800,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "bad_refresh_token" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  await accountA.ready;

  // Store keeps P0 and B boots with P0
  await secrets.set("github.com:U_1", serializeCredential(p0));
  const accountB = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: sharedSettings,
    clientId: "client_purr",
    fetch: async () =>
      new Response(JSON.stringify({ error: "bad_refresh_token" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
  });
  await accountB.ready;

  // B refreshes P0 -> bad_refresh_token -> B deletes P0 and signs out "expired"
  await timer.advance(3600 * 1000);
  await assert.rejects(async () => {
    await accountB.lease();
  }, SignedOutError);
  assert.deepEqual(accountB.state(), {
    kind: "signed-out",
    reason: "rejected",
    error: "Your GitHub sign-in expired. Sign in again.",
  });
  assert.equal(await secrets.get("github.com:U_1"), null);
  assert.deepEqual(sharedSettings.get().mode, { source: "app" });

  // A's next refresh finds the store empty with settings still app -> A writes its pair and stays signed in
  await timer.advance(3600 * 1000);
  const leaseA = await accountA.lease();
  assert.equal(accountA.state().kind, "signed-in");
  assert.equal(leaseA.authorize("https://api.github.com/rest"), "tok_p2");
  assert.deepEqual(sharedSettings.get().mode, { source: "app" });

  const stored = parseStoredCredential((await secrets.get("github.com:U_1"))!);
  assert.equal(stored.accessToken, "tok_p2");
  assert.equal(stored.refreshToken, "ref_p2");
});

void test("clearAndSignOutRejected deletes nothing by settings' activeUserId", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const sharedSettings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "U_1",
  });

  await secrets.set("github.com:U_1", "legacy_tok_u1");
  await secrets.set(
    "github.com:U_2",
    serializeCredential({
      accessToken: "tok_u2",
      refreshToken: "ref_u2",
      expiresAt: 1_000_000 + 28800 * 1000,
      clientId: "client_purr",
    }),
  );

  // Account B boots as U_1 (unverified because viewer check hasn't resolved or signed-in)
  const accountB = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => {
      throw new Error("viewer offline at boot");
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: sharedSettings,
    clientId: "client_purr",
  });
  await accountB.ready;
  assert.equal(accountB.state().kind, "unverified");

  const leaseB = await accountB.lease();

  // Another process switches settings to U_2
  sharedSettings.set({ mode: { source: "app" }, activeUserId: "U_2" });

  // B's U_1 credential is refused (401): B follows the switch made elsewhere (no identity
  // entry names U_2, so it is signed out) and retries nothing.
  const retried = await accountB.reportUnauthorized(leaseB, fingerprint("legacy_tok_u1"));
  assert.equal(retried, false);
  assert.deepEqual(accountB.state(), { kind: "signed-out", reason: "none" });

  // U_2's entry (and U_1's entry) must be untouched
  assert.notEqual(await secrets.get("github.com:U_2"), null, "U_2 entry must be untouched");
  assert.equal(await secrets.get("github.com:U_1"), "legacy_tok_u1");
});

void test("activation while another purr holds the lock reports lock-busy copy", async (t) => {
  const busySecrets: SecretStore = {
    kind: "keychain",
    allowAgain(): void {},
    refreshing: inProcessRefreshing(),
    async get() {
      return null;
    },
    async set() {},
    async delete() {},
    async exclusive() {
      throw new CredentialLockBusyError();
    },
  };
  const gh = fakeGitHub(t, { secrets: busySecrets });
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
    body: JSON.stringify({ token: "ghp_valid_token" }),
  });
  assert.equal(res.ok, false);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.error, "Another purr is updating your sign-in. Try again.");
});

void test("an unsaved pair with the old pair still stored refreshes with its own token and overwrites the store", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  const p0: AppCredential = {
    accessToken: "tok_p0",
    refreshToken: "ref_p0",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(p0));

  const sentRefreshTokens: string[] = [];
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    fetch: async (_input, init) => {
      const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      const ref = params.get("refresh_token") ?? "";
      sentRefreshTokens.push(ref);
      const step = sentRefreshTokens.length;
      return new Response(
        JSON.stringify({
          access_token: `tok_p${step}`,
          refresh_token: `ref_p${step}`,
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });
  await account.ready;

  // First rotation: save fails, store keeps P0
  const origSet = secrets.set.bind(secrets);
  let failSave = true;
  secrets.set = async (key, val) => {
    if (failSave) throw new SecretStoreError("keychain locked");
    return origSet(key, val);
  };

  await timer.advance(3600 * 1000);
  const lease1 = await account.lease();
  assert.equal(lease1.authorize("https://api.github.com/rest"), "tok_p1");
  assert.equal(
    parseStoredCredential((await secrets.get("github.com:U_1"))!).refreshToken,
    "ref_p0",
  );

  // Next expiry: keychain now unlocked, refresh sends ref_p1 (NOT stored ref_p0) and overwrites store with P2
  failSave = false;
  await timer.advance(3600 * 1000);
  const lease2 = await account.lease();
  assert.equal(lease2.authorize("https://api.github.com/rest"), "tok_p2");
  assert.deepEqual(sentRefreshTokens, ["ref_p0", "ref_p1"]);

  const stored = parseStoredCredential((await secrets.get("github.com:U_1"))!);
  assert.equal(stored.accessToken, "tok_p2");
  assert.equal(stored.refreshToken, "ref_p2");
  assert.equal("warning" in account.state(), false);
});

void test("the save retries at most once a minute and clears the warning", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  const p0: AppCredential = {
    accessToken: "tok_p0",
    refreshToken: "ref_p0",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(p0));

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    fetch: async () =>
      new Response(
        JSON.stringify({
          access_token: "tok_p1",
          refresh_token: "ref_p1",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  await account.ready;

  const origSet = secrets.set.bind(secrets);
  let saveAttempts = 0;
  secrets.set = async (key, val) => {
    saveAttempts++;
    if (saveAttempts <= 2) {
      throw new SecretStoreError("keychain locked");
    }
    return origSet(key, val);
  };

  // Trigger rotation at t0: attempt 1 fails
  await timer.advance(3600 * 1000);
  await account.lease();
  assert.equal(saveAttempts, 1);
  const st1 = account.state();
  assert.equal(st1.kind, "signed-in");
  assert.equal(
    st1.warning,
    "purr couldn't save your GitHub sign-in to the keychain. It works until purr quits. Choose Try again to save it.",
  );

  // +30 s -> no attempt
  await timer.advance(30_000);
  await account.lease();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(saveAttempts, 1, "Must not retry save within 60s");

  // +61 s (31s more) -> attempt 2, fails
  await timer.advance(31_000);
  await account.lease();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(saveAttempts, 2, "Must retry save at +61s");
  const st2 = account.state();
  assert.equal(st2.kind, "signed-in");
  assert.ok(st2.warning);

  // +100 s (39s after attempt 2) -> no attempt
  await timer.advance(39_000);
  await account.lease();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(saveAttempts, 2, "Must not retry save at +100s (only 39s since attempt 2)");

  // +122 s (61s after attempt 2) -> attempt 3, succeeds -> warning absent, store holds rotated pair
  await timer.advance(22_000);
  await account.lease();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(saveAttempts, 3, "Must retry save at +122s");
  assert.equal("warning" in account.state(), false);
  const stored = parseStoredCredential((await secrets.get("github.com:U_1"))!);
  assert.equal(stored.accessToken, "tok_p1");
  assert.equal(stored.refreshToken, "ref_p1");
});

void test("an unsaved pair follows a sign-out elsewhere and survives while the old pair is stored", async () => {
  // Case 1: another purr signs out (store emptied, settings signed-out) while our pair is unsaved -> next refresh signs out "elsewhere"
  const timer1 = createFakeTimerController(1_000_000);
  const secrets1 = createInMemorySecretStore();
  const settings1 = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });
  const p0: AppCredential = {
    accessToken: "tok_p0",
    refreshToken: "ref_p0",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets1.set("github.com:U_1", serializeCredential(p0));

  const account1 = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer1.now,
    secrets: secrets1,
    settings: settings1,
    clientId: "client_purr",
    fetch: async () =>
      new Response(
        JSON.stringify({
          access_token: "tok_p1",
          refresh_token: "ref_p1",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  await account1.ready;

  secrets1.set = async () => {
    throw new SecretStoreError("locked");
  };
  await timer1.advance(3600 * 1000);
  await account1.lease();
  assert.equal(account1.state().kind, "signed-in");

  // Another purr signs out: store emptied, settings signed-out
  await secrets1.delete("github.com:U_1");
  settings1.set({ mode: "signed-out" });

  await timer1.advance(3600 * 1000);
  await assert.rejects(async () => {
    await account1.lease();
  }, SignedOutError);
  assert.deepEqual(account1.state(), { kind: "signed-out", reason: "none" });

  // Case 2: with the old pair still stored (even if settings were flipped), no sign-out
  const timer2 = createFakeTimerController(1_000_000);
  const secrets2 = createInMemorySecretStore();
  const settings2 = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });
  await secrets2.set("github.com:U_1", serializeCredential(p0));

  let step2 = 0;
  const account2 = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer2.now,
    secrets: secrets2,
    settings: settings2,
    clientId: "client_purr",
    fetch: async () => {
      step2++;
      return new Response(
        JSON.stringify({
          access_token: `tok_surv_${step2}`,
          refresh_token: `ref_surv_${step2}`,
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });
  await account2.ready;

  const origSet2 = secrets2.set.bind(secrets2);
  let failSave2 = true;
  secrets2.set = async (key, val) => {
    if (failSave2) throw new SecretStoreError("locked");
    return origSet2(key, val);
  };

  await timer2.advance(3600 * 1000);
  await account2.lease();
  assert.equal(account2.state().kind, "signed-in");

  // Old pair is still stored in secrets2 -> next refresh does NOT sign out
  failSave2 = false;
  await timer2.advance(3600 * 1000);
  const leaseSurv = await account2.lease();
  assert.equal(account2.state().kind, "signed-in");
  assert.equal(leaseSurv.authorize("https://api.github.com/rest"), "tok_surv_2");
});

void test("an early refresh never delays or fails a lease", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  const initialCred: AppCredential = {
    accessToken: "tok_early_ok",
    refreshToken: "ref_early_ok",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));

  const releaseHungFetch = Promise.withResolvers<Response>();
  let fetchCalled = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    fetch: () => {
      fetchCalled++;
      return releaseHungFetch.promise;
    },
  });
  await account.ready;

  // At expiresAt - 60 s (inside early window), endpoint hangs -> lease() resolves at once with current token
  await timer.advance(3600 * 1000 - 60_000);

  let leaseResolved = false;
  const leasePromise = account.lease().then((l) => {
    leaseResolved = true;
    return l;
  });
  await timer.advance(0);
  assert.equal(
    leaseResolved,
    true,
    "lease() must resolve at once without waiting for early refresh",
  );
  const lease = await leasePromise;
  assert.equal(lease.authorize("https://api.github.com/rest"), "tok_early_ok");
  assert.equal(fetchCalled, 1);

  releaseHungFetch.resolve(
    new Response(
      JSON.stringify({
        access_token: "tok_early_rotated",
        refresh_token: "ref_early_rotated",
        expires_in: 28800,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );
  await timer.advance(0);
  assert.equal(lease.authorize("https://api.github.com/rest"), "tok_early_rotated");
});

void test("an offline early refresh is retried at most every 30 s", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  const initialCred: AppCredential = {
    accessToken: "tok_early_offline",
    refreshToken: "ref_early_offline",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));

  let refreshRequests = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    fetch: async () => {
      refreshRequests++;
      throw new TypeError("Failed to fetch: network down");
    },
  });
  await account.ready;

  // Enter the early window (expiresAt - 120 s)
  await timer.advance(3600 * 1000 - 120_000);

  // 10 leases over 25 s -> one request, and all leases succeed with the current token
  for (let i = 0; i < 10; i++) {
    const l = await account.lease();
    assert.equal(l.authorize("https://api.github.com/rest"), "tok_early_offline");
    await timer.advance(2_500);
  }
  assert.equal(refreshRequests, 1, "Must send only 1 refresh request over 25s");

  // Advance to +31 s total (6s more) -> next lease triggers a second request
  await timer.advance(6_000);
  const lAfter = await account.lease();
  await timer.advance(0);
  assert.equal(lAfter.authorize("https://api.github.com/rest"), "tok_early_offline");
  assert.equal(refreshRequests, 2, "Must send a second refresh request after 30s");
});

void test("wakes past expiry offline, then reconnects", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  const initialCred: AppCredential = {
    accessToken: "tok_asleep",
    refreshToken: "ref_asleep",
    expiresAt: 1_000_000 + 28800 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));

  let isOffline = true;
  let refreshRequests = 0;
  const reportedNetworkErrors: RefreshTransientError[] = [];

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    onRefreshNetworkError: (err) => {
      reportedNetworkErrors.push(err);
    },
    fetch: async () => {
      refreshRequests++;
      if (isOffline) {
        throw new TypeError("Failed to fetch: offline");
      }
      return new Response(
        JSON.stringify({
          access_token: "tok_reconnected",
          refresh_token: "ref_reconnected",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });
  await account.ready;

  // Laptop wakes past the 8-hour expiry while offline
  await timer.advance(30000 * 1000);

  await assert.rejects(async () => {
    await account.lease();
  }, RefreshTransientError);

  assert.equal(refreshRequests, 1);
  assert.equal(reportedNetworkErrors.length, 1);
  assert.ok(reportedNetworkErrors[0] instanceof RefreshTransientError);
  assert.equal(account.state().kind, "signed-in");

  // At +31 s with the endpoint back, the next request succeeds with the rotated token
  isOffline = false;
  await timer.advance(31_000);

  const lease = await account.lease();
  assert.equal(refreshRequests, 2);
  assert.equal(account.state().kind, "signed-in");
  assert.equal(lease.authorize("https://api.github.com/rest"), "tok_reconnected");

  const stored = parseStoredCredential((await secrets.get("github.com:U_1"))!);
  assert.equal(stored.accessToken, "tok_reconnected");
  assert.equal(stored.refreshToken, "ref_reconnected");
});

void test("lock busy is not reported as offline", async (t) => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  const initialCred: AppCredential = {
    accessToken: "tok_exp_busy",
    refreshToken: "ref_exp_busy",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));

  let networkErrorCalled = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    onRefreshNetworkError: () => {
      networkErrorCalled++;
    },
  });
  await account.ready;

  // Another holder keeps the lock
  secrets.exclusive = async () => {
    throw new CredentialLockBusyError();
  };

  // Expire the token
  await timer.advance(3600 * 1000);

  await assert.rejects(async () => {
    await account.lease();
  }, CredentialLockBusyError);
  assert.equal(networkErrorCalled, 0, "onRefreshNetworkError must NOT be called for lock busy");

  // Start server and verify an API route that takes a lease answers 503 with the lock-busy copy (not offline)
  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    account,
    github: githubFor(gh, account),
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(`${base}${prRoute("octo", "widgets", 7)}/attachments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Purr-Account": account.revision(),
    },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 503);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.error, "Another purr is updating your sign-in. Try again.");
  assert.equal(body.offline, undefined);
});

void test("a refresh that resolves after a sign-out publishes nothing", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });
  const fingerprints = createInMemoryFingerprintStore();

  const initialCred: AppCredential = {
    accessToken: "tok_before_signout",
    refreshToken: "ref_before_signout",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));

  const fetchEntered = Promise.withResolvers<void>();
  const resolveRefreshFetch = Promise.withResolvers<Response>();

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints,
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    fetch: () => {
      fetchEntered.resolve();
      return resolveRefreshFetch.promise;
    },
  });
  await account.ready;

  // Advance past expiry and start lease() so refresh is in flight
  await timer.advance(3600 * 1000);
  const leasePromise = account.lease();
  await fetchEntered.promise;

  // Call signOut() while refresh is in flight
  const signOutPromise = account.signOut();
  for (let i = 0; i < 5; i++) await Promise.resolve();

  // GitHub answers the refresh only now
  resolveRefreshFetch.resolve(
    new Response(
      JSON.stringify({
        access_token: "tok_after_signout",
        refresh_token: "ref_after_signout",
        expires_in: 28800,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );

  await signOutPromise;
  await assert.rejects(leasePromise, SignedOutError);

  assert.deepEqual(account.state(), { kind: "signed-out", reason: "user" });
  assert.equal(await secrets.get("github.com:U_1"), null, "Store must stay empty after signOut");
  assert.equal(
    fingerprints.get(fingerprint("tok_after_signout")),
    null,
    "Refresh resolving after signOut must not publish fingerprint",
  );
});

void test("expired app credential with a refused store signs out with reason keychain", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  const initialCred: AppCredential = {
    accessToken: "tok_kc_locked",
    refreshToken: "ref_kc_locked",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    platform: "darwin",
    fetch: async () =>
      new Response(
        JSON.stringify({
          access_token: "tok_should_not_reach",
          refresh_token: "ref_should_not_reach",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  await account.ready;

  // Expire the token and make store.get throw SecretStoreError
  await timer.advance(3600 * 1000);
  let storeGets = 0;
  secrets.get = async () => {
    storeGets++;
    throw new SecretStoreError("Secret store read failed: keychain is locked");
  };

  // Lease rejects with SignedOutError, state is signed-out with reason keychain
  await assert.rejects(account.lease(), SignedOutError);
  assert.equal(storeGets, 1);
  const st = account.state();
  assert.equal(st.kind, "signed-out");
  assert.equal(st.reason, "keychain");

  // A second lease() rejects with SignedOutError and does not read the store
  await timer.advance(31_000);
  await assert.rejects(account.lease(), SignedOutError);
  assert.equal(storeGets, 1, "Must not call store.get on a second lease()");
});

void test("early background refresh with a refused store does not sign out while token is valid", async (t) => {
  const tmp = tmpDir(t, "purr-early-ref-");

  const timer = createFakeTimerController(1_000_000);
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });
  const initialCred: AppCredential = {
    accessToken: "tok_early_valid",
    refreshToken: "ref_early_valid",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  const secretData = new Map<string, string>();
  secretData.set("purr:github.com:U_1", serializeCredential(initialCred));

  let storeReads = 0;
  let refuseStore = false;
  const fakeBunSecrets = {
    async get(opts: { service: string; name: string }): Promise<string | null> {
      storeReads++;
      if (refuseStore) {
        throw new Error("User denied keychain read");
      }
      return secretData.get(`${opts.service}:${opts.name}`) ?? null;
    },
    async set(opts: { service: string; name: string; value: string }): Promise<void> {
      secretData.set(`${opts.service}:${opts.name}`, opts.value);
    },
    async delete(opts: { service: string; name: string }): Promise<void> {
      secretData.delete(`${opts.service}:${opts.name}`);
    },
  };

  const secrets = createSecretStore({
    secrets: fakeBunSecrets,
    fallbackPath: join(tmp, "credentials.json"),
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
    io: POSIX_STORAGE,
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    platform: "darwin",
    fetch: async () =>
      new Response(
        JSON.stringify({
          access_token: "tok_refreshed",
          refresh_token: "ref_refreshed",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  await account.ready;
  assert.equal(secretData.has("purr:github.com:U_1"), false, "the legacy item was migrated");
  const bootReads = storeReads;

  // At expiresAt - 60 s with the store refusing (the vault was re-keyed: a fresh key read):
  rekeyVault(tmp, secretData);
  refuseStore = true;
  await timer.advance(3540 * 1000); // 3600s - 60s: expiresSoon is true, expired is false

  // lease() resolves (still signed in)
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/rest"), "tok_early_valid");
  // Give background promise a turn
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(account.state().kind, "signed-in");
  assert.equal(storeReads, bootReads + 1, "store was read at most once during early refresh");

  // Advance past expiry: now expired() is true
  await timer.advance(61 * 1000);

  // Next lease rejects with SignedOutError and state reason is "keychain", with no further store reads beyond the one
  await assert.rejects(account.lease(), SignedOutError);
  const st2 = account.state();
  assert.equal(st2.kind, "signed-out");
  assert.equal(st2.reason, "keychain");
  assert.equal(storeReads, bootReads + 1, "no further store reads beyond the one");
});

void test("a forced Try again never joins a save attempt that started under the refusal", async () => {
  const timer = createFakeTimerController(1_000_000);
  const store = createInMemorySecretStore();
  const initial = {
    accessToken: "tok_p0",
    refreshToken: "ref_p0",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await store.set("github.com:U_1", serializeCredential(initial));
  const realSet = store.set.bind(store);
  const realExclusive = store.exclusive.bind(store);
  // The keychain refuses: the rotation's save, and the background attempt below, fail.
  let refusing = true;
  store.set = async (name, value) => {
    if (refusing) throw new SecretStoreError("Secret store write failed: keychain access refused");
    await realSet(name, value);
  };
  const credential = createAppCredential({
    key: "github.com:U_1",
    initial,
    store,
    profile: hostProfile("github.com"),
    entryNow: () => "same",
    credentialAt: "signed-in-1",
    now: timer.now,
    clientId: "client_purr",
    fetch: async () =>
      new Response(
        JSON.stringify({ access_token: "tok_p1", refresh_token: "ref_p1", expires_in: 28800 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  await credential.refresh();
  assert.equal(credential.unsaved(), true);

  // A background attempt (a lease's) is still waiting for the lock when Try again arrives.
  await timer.advance(61_000);
  let releaseLock!: () => void;
  const lockFree = new Promise<void>((resolve) => (releaseLock = resolve));
  let attempts = 0;
  const events: string[] = [];
  store.exclusive = async (fn) => {
    attempts++;
    if (attempts === 1) await lockFree;
    events.push(`attempt ${attempts}`);
    return await realExclusive(fn);
  };
  store.allowAgain = () => void events.push("allowAgain");
  const background = credential.retrySave();
  // Try again: the keychain allows now, but the background attempt reads and writes as it began.
  const tryAgain = credential.retrySave({ force: true });
  releaseLock();
  await background;
  refusing = false;
  await tryAgain;
  assert.equal(attempts, 2, "Try again made its own attempt");
  assert.deepEqual(
    events,
    ["attempt 1", "attempt 2", "allowAgain"],
    "the latch is cleared after the background attempt, inside Try again's own",
  );
  assert.equal(credential.unsaved(), false);
  assert.match((await store.get("github.com:U_1")) ?? "", /"refreshToken":"ref_p1"/);
});

void test("a forced save that cannot get the lock leaves the refusal latched", async () => {
  const timer = createFakeTimerController(1_000_000);
  const store = createInMemorySecretStore();
  const initial = {
    accessToken: "tok_p0",
    refreshToken: "ref_p0",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await store.set("github.com:U_1", serializeCredential(initial));
  store.set = async () => {
    throw new SecretStoreError("Secret store write failed: keychain access refused");
  };
  const credential = createAppCredential({
    key: "github.com:U_1",
    initial,
    store,
    profile: hostProfile("github.com"),
    entryNow: () => "same",
    credentialAt: "signed-in-1",
    now: timer.now,
    clientId: "client_purr",
    fetch: async () =>
      new Response(
        JSON.stringify({ access_token: "tok_p1", refresh_token: "ref_p1", expires_in: 28800 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  await credential.refresh();
  assert.equal(credential.unsaved(), true);
  let cleared = 0;
  store.allowAgain = () => void cleared++;
  store.exclusive = async () => {
    throw new CredentialLockBusyError();
  };
  // Try again never gets the lock: it never reached the keychain, so the latch stays set.
  await credential.retrySave({ force: true });
  assert.equal(cleared, 0, "the latch is cleared only by an attempt that holds the lock");
  assert.equal(credential.unsaved(), true);
});

void test("a save retry that cannot get the lock never rejects", async () => {
  const timer = createFakeTimerController(1_000_000);
  const store = createInMemorySecretStore();
  await store.set(
    "github.com:U_1",
    serializeCredential({
      accessToken: "tok_p0",
      refreshToken: "ref_p0",
      expiresAt: 1_000_000 + 3600 * 1000,
      clientId: "client_purr",
    }),
  );

  // Rotation save fails -> pair is unsaved
  store.set = async () => {
    throw new SecretStoreError("locked");
  };

  const credential = createAppCredential({
    key: "github.com:U_1",
    initial: {
      accessToken: "tok_p0",
      refreshToken: "ref_p0",
      expiresAt: 1_000_000 + 3600 * 1000,
      clientId: "client_purr",
    },
    store,
    profile: hostProfile("github.com"),
    entryNow: () => "same",
    credentialAt: "signed-in-1",
    now: timer.now,
    clientId: "client_purr",
    fetch: async () =>
      new Response(
        JSON.stringify({
          access_token: "tok_p1",
          refresh_token: "ref_p1",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });

  await credential.refresh();
  assert.equal(credential.unsaved(), true);

  // Advance past SAVE_RETRY_MS and make exclusive reject with CredentialLockBusyError
  await timer.advance(61_000);
  let exclusiveCalls = 0;
  store.exclusive = async () => {
    exclusiveCalls++;
    throw new CredentialLockBusyError();
  };

  // retrySave() must resolve without rejecting and throttle the next attempt
  await assert.doesNotReject(async () => {
    await credential.retrySave();
  });
  assert.equal(exclusiveCalls, 1);
  assert.equal(credential.unsaved(), true);

  // Within SAVE_RETRY_MS, retrySave() must not attempt exclusive again
  await timer.advance(30_000);
  await credential.retrySave();
  assert.equal(exclusiveCalls, 1, "Failed lock acquisition must still throttle retrySave");

  // Also verify via Account that lease() stays signed-in with warning
  const secretsAcct = createInMemorySecretStore();
  const settingsAcct = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "U_1",
  });
  await secretsAcct.set(
    "github.com:U_1",
    serializeCredential({
      accessToken: "tok_p0",
      refreshToken: "ref_p0",
      expiresAt: timer.now() + 3600 * 1000,
      clientId: "client_purr",
    }),
  );
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets: secretsAcct,
    settings: settingsAcct,
    clientId: "client_purr",
    fetch: async () =>
      new Response(
        JSON.stringify({
          access_token: "tok_p1",
          refresh_token: "ref_p1",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  await account.ready;

  secretsAcct.set = async () => {
    throw new SecretStoreError("locked");
  };
  await timer.advance(3600 * 1000);
  await account.lease();
  assert.equal(account.state().kind, "signed-in");

  secretsAcct.exclusive = async () => {
    throw new CredentialLockBusyError();
  };
  await timer.advance(61_000);
  await account.lease();
  await timer.advance(0);
  const st = account.state();
  assert.equal(st.kind, "signed-in");
  assert.equal(
    st.warning,
    "purr couldn't save your GitHub sign-in to the keychain. It works until purr quits. Choose Try again to save it.",
  );
});

void test("concurrent Try agains on one account make one keychain attempt; a later one makes another", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });
  await secrets.set(
    "github.com:U_1",
    serializeCredential({
      accessToken: "tok_p0",
      refreshToken: "ref_p0",
      expiresAt: timer.now() + 3600 * 1000,
      clientId: "client_purr",
    }),
  );
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    fetch: async () =>
      new Response(
        JSON.stringify({ access_token: "tok_p1", refresh_token: "ref_p1", expires_in: 28800 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  await account.ready;
  // The keychain refuses every save: each attempt is one keychain access (one prompt).
  let saves = 0;
  secrets.set = async () => {
    saves++;
    throw new SecretStoreError("Secret store write failed: keychain access refused");
  };
  await timer.advance(3600 * 1000);
  await account.lease();
  const st = account.state();
  assert.ok(st.kind === "signed-in" && st.keychainRetry === true);
  const before = saves;

  // A double click: two Try agains for the same revision share one attempt.
  await Promise.all([account.retryKeychain(), account.retryKeychain()]);
  assert.equal(saves - before, 1, "one keychain attempt for concurrent Try agains");

  // An explicit Try again after that one settled makes a new attempt.
  await account.retryKeychain();
  assert.equal(saves - before, 2);
});

void test("a sign-out then sign-in as another user elsewhere is not undone", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const sharedSettings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "U_1",
  });

  const credU1: AppCredential = {
    accessToken: "tok_u1",
    refreshToken: "ref_u1",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(credU1));

  let refreshRequests = 0;
  const mockFetch = async (): Promise<Response> => {
    refreshRequests++;
    return new Response(
      JSON.stringify({
        access_token: "tok_u1_resurrected",
        refresh_token: "ref_u1_resurrected",
        expires_in: 28800,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const accountA = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async (lease) => {
      if (lease.authorize("https://api.github.com/graphql") === "tok_u2") {
        return { id: "U_2", login: "user2" };
      }
      return { id: "U_1", login: "user1" };
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: sharedSettings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  const accountB = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async (lease) =>
      lease.authorize("https://api.github.com/graphql") === "tok_u2"
        ? { id: "U_2", login: "user2" }
        : { id: "U_1", login: "user1" },
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings: sharedSettings,
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await Promise.all([accountA.ready, accountB.ready]);

  // Process A signs out of U_1 and activates U_2
  await accountA.signOut();
  const credU2: AppCredential = {
    accessToken: "tok_u2",
    refreshToken: "ref_u2",
    expiresAt: 1_000_000 + 28800 * 1000,
    clientId: "client_purr",
  };
  await accountA.activate("app", credU2);
  const shared = sharedSettings.get();
  assert.deepEqual(shared.mode, { source: "app" });
  assert.equal(shared.activeUserId, "U_2");
  assert.deepEqual(
    shared.identities?.map((i) => i.userId),
    ["U_2"],
  );
  assert.equal(await secrets.get("github.com:U_1"), null);

  // Process B (still holding U_1) reaches expiry -> drops U_1 without a refresh and follows
  // the identity signed in elsewhere; U_1 stays absent, U_2 untouched
  await timer.advance(3600 * 1000);
  const lease = await accountB.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_u2");
  const followed = accountB.state();
  assert.equal(followed.kind === "signed-in" && followed.principal.userId, "U_2");
  assert.equal(refreshRequests, 0, "B must not send any refresh request");
  assert.equal(await secrets.get("github.com:U_1"), null, "U_1 entry must stay absent");
  const storedU2 = parseStoredCredential((await secrets.get("github.com:U_2"))!);
  assert.equal(storedU2.accessToken, "tok_u2");
  assert.equal(storedU2.refreshToken, "ref_u2");
});

const viewerByTokenUser = async (lease: Lease) =>
  lease.authorize("https://api.github.com/graphql")?.startsWith("tok_u1")
    ? { id: "U_1", login: "user1" }
    : { id: "U_2", login: "user2" };

void test("a process follows another process's switch; each user's credential stays in its own entry across a refresh", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const sharedSettings = createInMemorySettingsStore({ mode: "auto" });

  const refreshedWith: string[] = [];
  const mockFetch = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const sent = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    const refreshToken = sent.get("refresh_token") ?? "";
    refreshedWith.push(refreshToken);
    const user = refreshToken.startsWith("ref_u1") ? "u1" : "u2";
    return new Response(
      JSON.stringify({
        access_token: `tok_${user}_rotated`,
        refresh_token: `ref_${user}_rotated`,
        expires_in: 28800,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const makeProcess = () =>
    createAccount({
      host: "github.com",
      hasPriorState: () => true,
      readGhToken: async () => null,
      fetchViewer: viewerByTokenUser,
      fingerprints: createInMemoryFingerprintStore(),
      now: timer.now,
      secrets,
      settings: sharedSettings,
      fetch: mockFetch,
      clientId: "client_purr",
    });
  const accountA = makeProcess();
  const accountB = makeProcess();
  await Promise.all([accountA.ready, accountB.ready]);

  // A signs in as U_1, then B signs in as U_2 (B's sign-in is the last one, so settings name U_2).
  await accountA.activate("app", {
    accessToken: "tok_u1",
    refreshToken: "ref_u1",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  });
  await accountB.activate("app", {
    accessToken: "tok_u2",
    refreshToken: "ref_u2",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  });
  assert.equal(sharedSettings.get().activeUserId, "U_2");

  // One active identity per host: A follows B's switch with a transition, never serving
  // U_2's token as U_1's.
  const genA = accountA.generation();
  const followed = await accountA.lease();
  assert.notEqual(accountA.generation(), genA);
  assert.equal(followed.principal?.userId, "U_2");

  // Both reach expiry and refresh U_2's pair once between them; U_1's entry is untouched.
  await timer.advance(3600 * 1000);
  const [leaseA, leaseB] = await Promise.all([accountA.lease(), accountB.lease()]);
  assert.equal(leaseA.authorize("https://api.github.com/graphql"), "tok_u2_rotated");
  assert.equal(leaseB.authorize("https://api.github.com/graphql"), "tok_u2_rotated");
  assert.deepEqual(refreshedWith, ["ref_u2"]);
  assert.equal(accountA.state().kind, "signed-in");
  assert.equal(accountB.state().kind, "signed-in");
  assert.equal(
    parseStoredCredential((await secrets.get("github.com:U_1"))!).refreshToken,
    "ref_u1",
  );
  assert.equal(
    parseStoredCredential((await secrets.get("github.com:U_2"))!).refreshToken,
    "ref_u2_rotated",
  );
});

void test("a refused credential whose delete fails still signs out with copy", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });

  await secrets.set(
    "github.com:U_1",
    serializeCredential({
      accessToken: "tok_refused",
      refreshToken: "ref_refused",
      expiresAt: 1_000_000 + 3600 * 1000,
      clientId: "client_purr",
    }),
  );

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    fetch: async () =>
      new Response(
        JSON.stringify({
          error: "bad_refresh_token",
          error_description: "The refresh token is invalid.",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
  });
  await account.ready;

  // Make store.delete fail when bad_refresh_token tries to delete the refused entry
  secrets.delete = async () => {
    throw new SecretStoreError("Secret store delete failed: keychain is locked");
  };

  await timer.advance(3600 * 1000);
  await assert.rejects(async () => {
    await account.lease();
  }, SignedOutError);

  assert.deepEqual(account.state(), {
    kind: "signed-out",
    reason: "rejected",
    error: "Your GitHub sign-in expired. Sign in again.",
  });
});

// ---- A refresh and what happens elsewhere while GitHub is answering it ----

const U1_KEY = "github.com:U_1";
const pairOf = (name: string, expiresAt: number): AppCredential => ({
  accessToken: `tok_${name}`,
  refreshToken: `ref_${name}`,
  expiresAt,
  clientId: "client_purr",
});
const answerOf = (name: string): Record<string, unknown> => ({
  access_token: `tok_${name}`,
  refresh_token: `ref_${name}`,
  expires_in: 28800,
});
const REFUSED = { error: "bad_refresh_token" };
const NEVER = Number.MAX_SAFE_INTEGER;
const appIdentity = (user: string): StoredIdentityInput => ({
  userId: `U_${user}`,
  login: `user${user}`,
  source: "app",
  confirmed: true,
  addedAt: new Date(0).toISOString(),
  credentialAt: `signed-in-${user}`,
});
const sentRefreshToken = (init?: RequestInit): string | null =>
  new URLSearchParams(typeof init?.body === "string" ? init.body : "").get("refresh_token");
/** The refresh token the store holds for `key`. */
const heldIn = async (store: SecretStore, key = U1_KEY): Promise<string | null> => {
  const raw = await store.get(key);
  return raw === null ? null : (parseStoredCredential(raw).refreshToken ?? null);
};

/** A state directory whose users `1`… are signed in with a pair that expires at 1,000,000. */
const signedInRoot = async (t: TestContext, users: string[] = ["1"]) => {
  const root = tmpDir(t, "purr-refresh-");
  const files = refreshRoot(root);
  files.settings.set({
    mode: { source: "app" },
    activeUserId: `U_${users[0]}`,
    identities: users.map((user) => ({ ...appIdentity(user), color: "purple" })),
  });
  await files.secrets.exclusive(async () => {
    for (const user of users) {
      const pair = pairOf(user === "1" ? "p0" : `u${user}_p0`, 1_000_000);
      await files.secrets.set(`github.com:U_${user}`, serializeCredential(pair));
    }
  });
  const account = (opts: {
    now: () => number;
    serve?: AccountServe;
    fetch?: (init?: RequestInit) => Promise<Response>;
  }) =>
    createAccount({
      host: "github.com",
      readGhToken: async () => null,
      fetchViewer: async (lease) => {
        const token = lease.authorize("https://api.github.com/graphql") ?? "";
        const user = /^tok_u(\d)/.exec(token)?.[1] ?? "1";
        return { id: `U_${user}`, login: `user${user}` };
      },
      fingerprints: createInMemoryFingerprintStore(),
      now: opts.now,
      serve: opts.serve,
      settings: refreshRoot(root).settings,
      secrets: refreshRoot(root).secrets,
      clientId: "client_purr",
      fetch: async (_input, init) => {
        if (!opts.fetch) throw new Error("this account must not refresh");
        return await opts.fetch(init);
      },
    });
  return { root, ...files, account };
};

/** Starts `refreshChild.ts`; `report` is what it prints as it ends. */
const startChild = (t: TestContext, options: RefreshChildOptions) => {
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "helpers", "refreshChild.ts"), JSON.stringify(options)],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  const report = once(child, "close").then(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- refreshChild.ts prints it
    () => JSON.parse(out) as RefreshChildReport,
  );
  return { child, report };
};

/** Starts `refreshChild.ts` on `root`; resolves once it is stopped inside its refresh request. */
const refreshingChild = async (
  t: TestContext,
  root: string,
  answer: Record<string, unknown>,
): Promise<{ finish: () => Promise<RefreshChildReport> }> => {
  const { child, report } = startChild(t, { root, now: 2_000_000, answer });
  const { posted, release } = refreshRoot(root);
  while (!existsSync(posted)) {
    assert.equal(child.exitCode, null, "the child ended before it sent its refresh");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return {
    finish: async () => {
      writeFileSync(release, "");
      return await report;
    },
  };
};

/** One credential over an in-memory store, with what a test decides about each step. */
const rotating = (
  answers: (sent: string | null) => Promise<Response> | Response,
  signIn: { credentialAt?: string } = { credentialAt: "signed-in-1" },
) => {
  const store = createInMemorySecretStore();
  store.data.set(U1_KEY, serializeCredential(pairOf("p0", 1_000_000)));
  const world: {
    entry: EntryNow;
    now: number;
    sent: (string | null)[];
    /** Every refresh token a save was tried with. */
    saves: string[];
    refuseSaves: boolean;
    refuseReads: boolean;
  } = {
    entry: "same",
    now: 1_000_000,
    sent: [],
    saves: [],
    refuseSaves: false,
    refuseReads: false,
  };
  const get = store.get.bind(store);
  const set = store.set.bind(store);
  store.get = async (key) => {
    if (world.refuseReads) throw new SecretStoreError("read refused");
    return await get(key);
  };
  store.set = async (key, value) => {
    world.saves.push(parseStoredCredential(value).refreshToken ?? "");
    if (world.refuseSaves) throw new SecretStoreError("write refused");
    await set(key, value);
  };
  const credential = createAppCredential({
    key: U1_KEY,
    initial: pairOf("p0", 1_000_000),
    store,
    profile: hostProfile("github.com"),
    now: () => world.now,
    clientId: "client_purr",
    entryNow: () => world.entry,
    credentialAt: signIn.credentialAt,
    fetch: async (_input, init) => {
      const sent = sentRefreshToken(init);
      world.sent.push(sent);
      return await answers(sent);
    },
  });
  const isElsewhere = (err: unknown): boolean =>
    err instanceof CredentialNeedsSignIn && err.reason === "elsewhere";
  return { store, world, credential, isElsewhere };
};
/** An endpoint that rotates p0 → p1 → p2 …, each token once. */
const rotates = (sent: string | null): Response =>
  new Response(JSON.stringify(answerOf(`p${Number(sent?.slice("ref_p".length)) + 1}`)));

void test("a refresh that hangs does not delay another account's sign-in or refresh", async (t) => {
  const r = await signedInRoot(t, ["1", "2"]);
  const posted = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  const slow = r.account({
    now: () => 2_000_000,
    serve: { userId: "U_1" },
    fetch: () => {
      posted.resolve();
      return answer.promise;
    },
  });
  await posted.promise;

  const other = r.account({
    now: () => 2_000_000,
    serve: { userId: "U_2" },
    fetch: async () => new Response(JSON.stringify(answerOf("u2_p1"))),
  });
  const lease = await other.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_u2_p1");
  assert.equal(await heldIn(r.secrets, "github.com:U_2"), "ref_u2_p1");

  const active = r.account({ now: () => 0 });
  const { principal } = await active.activate("app", pairOf("u3_p0", NEVER));
  assert.equal(principal.userId, "U_3");
  assert.equal(await heldIn(r.secrets, "github.com:U_3"), "ref_u3_p0");

  answer.resolve(new Response(JSON.stringify(answerOf("p1"))));
  await slow.ready;
  assert.equal(await heldIn(r.secrets), "ref_p1");
});

void test("two processes: one refreshes while the other waits, and adopts the pair it saved", async (t) => {
  const r = await signedInRoot(t);
  const child = await refreshingChild(t, r.root, answerOf("p1"));
  let report: RefreshChildReport | null = null;
  // This process's locks, on the same files; its first wait for one lets the child go on.
  const locks = createVaultStore({
    secrets: null,
    vaultPath: join(r.root, "vault"),
    lockPath: join(r.root, "credentials.lock"),
    fallbackPath: join(r.root, "credentials.json"),
    isServiceUnavailable: () => true,
    lockOptions: {
      sleep: async () => {
        report ??= await child.finish();
      },
    },
  });
  let posts = 0;
  const credential = createAppCredential({
    key: U1_KEY,
    initial: pairOf("p0", 1_000_000),
    store: { ...r.secrets, refreshing: (key, run) => locks.refreshing(key, run) },
    profile: hostProfile("github.com"),
    now: () => 2_000_000,
    clientId: "client_purr",
    entryNow: () => "same",
    credentialAt: "signed-in-1",
    fetch: async () => {
      posts++;
      return new Response(JSON.stringify(REFUSED));
    },
  });
  assert.equal(await credential.refresh(), "adopted");
  assert.equal(posts, 0, "a refresh token works once: the second process sent none");
  assert.equal(credential.current(), "tok_p1");
  assert.deepEqual(report, { served: "tok_p1", state: "signed-in", posts: 1 });
});

void test("two processes: a sign-out during the refresh wins, and nothing is written back", async (t) => {
  const r = await signedInRoot(t);
  const account = r.account({ now: () => 0 });
  await account.ready;
  const child = await refreshingChild(t, r.root, answerOf("p1"));

  await account.signOut();
  assert.equal(existsSync(r.release), false, "the sign-out did not wait for the refresh");
  const report = await child.finish();
  assert.deepEqual(report, { served: null, state: "signed-out", posts: 1 });
  assert.equal(await r.secrets.get(U1_KEY), null, "nothing was written back");
});

void test("two processes: a new sign-in during the refresh wins, and is what the first one then serves", async (t) => {
  const r = await signedInRoot(t);
  const account = r.account({ now: () => 0 });
  await account.ready;
  const child = await refreshingChild(t, r.root, answerOf("p1"));

  await account.activate("app", pairOf("fresh", NEVER));
  const report = await child.finish();
  assert.deepEqual(report, { served: "tok_fresh", state: "signed-in", posts: 1 });
  assert.equal(await heldIn(r.secrets), "ref_fresh");
});

void test("two processes: a refused refresh does not delete the pair the other one saved", async (t) => {
  const r = await signedInRoot(t);
  const child = await refreshingChild(t, r.root, REFUSED);
  await r.secrets.exclusive(() =>
    r.secrets.set(U1_KEY, serializeCredential(pairOf("other", NEVER))),
  );
  const report = await child.finish();
  assert.deepEqual(report, { served: "tok_other", state: "signed-in", posts: 1 });
  assert.equal(await heldIn(r.secrets), "ref_other");
});

void test("choosing another account during a refresh does not drop the refreshed token", async (t) => {
  const r = await signedInRoot(t, ["1", "2"]);
  await r.secrets.exclusive(() =>
    r.secrets.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER))),
  );
  let now = 0;
  const posted = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  const account = r.account({
    now: () => now,
    fetch: () => {
      posted.resolve();
      return answer.promise;
    },
  });
  await account.ready;
  now = 2_000_000;
  const lease = account.lease();
  await posted.promise;

  await account.activateIdentity("U_2");
  answer.resolve(new Response(JSON.stringify(answerOf("p1"))));
  assert.equal((await lease).principal?.userId, "U_2");
  assert.equal(await heldIn(r.secrets), "ref_p1", "the pair of the user no longer active is saved");
  assert.equal(r.settings.get().activeUserId, "U_2", "and does not make it active again");
});

void test("a pair whose save failed is refreshed from memory, not replaced by the old one in the vault", async () => {
  const { store, world, credential } = rotating(rotates);
  world.refuseSaves = true;
  await credential.refresh();
  assert.equal(await heldIn(store), "ref_p0");
  await credential.refresh();
  assert.deepEqual(world.sent, ["ref_p0", "ref_p1"]);
  assert.equal(credential.current(), "tok_p2");
  assert.equal(credential.unsaved(), true);
});

void test("a second refresh while the first is still unsaved keeps the newest pair", async () => {
  const { store, world, credential } = rotating(rotates);
  world.refuseSaves = true;
  await credential.refresh();
  // The save before the next refresh reaches the vault, though the store reports a failure:
  // the vault then holds the token that refresh sends, which is used up afterwards.
  const set = store.set.bind(store);
  store.set = async (key, value) => {
    if (value.includes("ref_p1")) store.data.set(key, value);
    await set(key, value);
  };
  await credential.refresh();
  assert.equal(await heldIn(store), "ref_p1");
  assert.equal(credential.current(), "tok_p2");

  await credential.refresh();
  assert.deepEqual(world.sent, ["ref_p0", "ref_p1", "ref_p2"], "a used token is never sent again");
  assert.equal(credential.current(), "tok_p3");

  world.refuseSaves = false;
  await credential.retrySave({ force: true });
  assert.equal(await heldIn(store), "ref_p3");
  assert.equal(credential.unsaved(), false);
});

void test("Try again during a refresh waits for it and never saves an older pair", async () => {
  const posted = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  const { store, world, credential } = rotating((sent) => {
    if (sent === "ref_p0") return rotates(sent);
    posted.resolve();
    return answer.promise;
  });
  world.refuseSaves = true;
  await credential.refresh();
  const refresh = credential.refresh();
  await posted.promise;

  world.refuseSaves = false;
  world.saves = [];
  let retried = false;
  const tryAgain = credential.retrySave({ force: true }).then(() => (retried = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retried, false, "Try again waits for the refresh");
  answer.resolve(rotates("ref_p1"));
  await Promise.all([refresh, tryAgain]);
  assert.deepEqual(world.saves, ["ref_p2"], "only the newest pair is saved, once");
  assert.equal(await heldIn(store), "ref_p2");
  assert.equal(credential.unsaved(), false);
});

void test("Try again after a sign-out writes nothing", async () => {
  for (const entry of ["gone", "replaced"] as const) {
    const { store, world, credential } = rotating(rotates);
    world.refuseSaves = true;
    await credential.refresh();
    assert.equal(credential.unsaved(), true);

    store.data.clear();
    world.entry = entry;
    world.refuseSaves = false;
    world.saves = [];
    await credential.retrySave({ force: true });
    assert.deepEqual(world.saves, [], entry);
    assert.equal(store.data.size, 0, entry);
    assert.equal(credential.unsaved(), false, "nothing is left to save");
    assert.throws(() => credential.current(), CredentialNeedsSignIn);
  }
});

void test("a refresh refused because an older purr rotated first adopts that pair", async (t) => {
  // An older purr takes only the vault's lock for its refresh, so it can rotate during this one.
  const r = await signedInRoot(t);
  const older = refreshRoot(r.root).secrets;
  const account = r.account({
    now: () => 2_000_000,
    fetch: async () => {
      await older.exclusive(() => older.set(U1_KEY, serializeCredential(pairOf("older", NEVER))));
      return new Response(JSON.stringify(REFUSED));
    },
  });
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_older");
  assert.equal(await heldIn(r.secrets), "ref_older");
});

void test("a refreshed token is kept when the vault's lock or the settings can't be read afterwards", async () => {
  for (const failure of ["lock", "settings", "vault"] as const) {
    let failing = true;
    const { store, world, credential } = rotating((sent) => {
      if (failure === "settings") world.entry = "unknown";
      if (failure === "vault") world.refuseReads = true;
      if (failure === "lock") {
        const exclusive = store.exclusive.bind(store);
        store.exclusive = async (run) => {
          if (failing) throw new CredentialLockBusyError();
          return await exclusive(run);
        };
      }
      return rotates(sent);
    });
    assert.equal(await credential.refresh(), "refreshed", failure);
    assert.equal(credential.current(), "tok_p1", failure);
    assert.equal(credential.unsaved(), true, failure);
    assert.deepEqual(world.saves, [], failure);

    failing = false;
    world.entry = "same";
    world.refuseReads = false;
    await credential.retrySave({ force: true });
    assert.equal(credential.unsaved(), false, failure);
    assert.equal(await heldIn(store), "ref_p1", failure);
  }
});

void test("settings that can't be read right after a refresh don't end the session with the only copy of the pair", async () => {
  let now = 0;
  const saved = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "U_1",
    identities: [appIdentity("1")],
  });
  let readable = true;
  const settings: SettingsStore = {
    ...saved,
    get: () => (readable ? saved.get() : { mode: "auto" }),
    read: () => (readable ? saved.read() : { kind: "unreadable", data: { mode: "auto" } }),
  };
  const secrets = createInMemorySecretStore();
  secrets.data.set(U1_KEY, serializeCredential(pairOf("p0", 1_000_000)));
  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: () => now,
    settings,
    secrets,
    clientId: "client_purr",
    fetch: async () => {
      readable = false;
      return new Response(JSON.stringify(answerOf("p1")));
    },
  });
  await account.ready;
  now = 1_000_000;
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_p1");
  // A 401 is no reason to follow settings nobody can read, either.
  assert.equal(await account.reportUnauthorized(lease, fingerprint("tok_p1")), false);
  assert.equal(account.state().kind, "signed-in");

  readable = true;
  await account.retryKeychain();
  assert.equal(await heldIn(secrets), "ref_p1");
});

/**
 * An in-memory purr whose settings can stop being readable, and whose refreshes wait for the
 * test: `posted` resolves when the first is sent, `answer()` lets it end, refused when
 * `world.refuse` is set. A refresh token sent again is answered as GitHub answers a used-up one.
 */
const interruptible = (data: Parameters<typeof createInMemorySettingsStore>[0]) => {
  const saved = createInMemorySettingsStore(data);
  const secrets = createInMemorySecretStore();
  secrets.data.set(U1_KEY, serializeCredential(pairOf("p0", 1_000_000)));
  const world = {
    readable: true,
    now: 0,
    refuse: false,
    unreachable: false,
    sent: [] as (string | null)[],
    /** Every token GitHub was asked the user of. */
    viewed: [] as string[],
  };
  const settings: SettingsStore = {
    get: () => (world.readable ? saved.get() : { mode: "auto" }),
    read: () => (world.readable ? saved.read() : { kind: "unreadable", data: { mode: "auto" } }),
    set: (next) => saved.set(next),
  };
  const posted = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const account = (opts?: {
    serve?: AccountServe;
    beforeViewer?: () => Promise<void>;
    /** No token's user is remembered: GitHub is asked each time. */
    forgetful?: boolean;
  }) =>
    createAccount({
      host: "github.com",
      readGhToken: async () => null,
      fetchViewer: async (lease) => {
        const token = lease.authorize("https://api.github.com/graphql") ?? "";
        world.viewed.push(token);
        await opts?.beforeViewer?.();
        return token.startsWith("tok_u2")
          ? { id: "U_2", login: "user2" }
          : { id: "U_1", login: "user1" };
      },
      fingerprints: opts?.forgetful
        ? { get: () => null, set: () => {} }
        : createInMemoryFingerprintStore(),
      now: () => world.now,
      serve: opts?.serve,
      settings,
      secrets,
      clientId: "client_purr",
      fetch: async (_input, init) => {
        const token = sentRefreshToken(init);
        const again = world.sent.includes(token);
        world.sent.push(token);
        if (world.unreachable) throw new TypeError("fetch failed");
        if (again) return new Response(JSON.stringify(REFUSED));
        posted.resolve();
        await answered.promise;
        return world.refuse ? new Response(JSON.stringify(REFUSED)) : rotates(token);
      },
    });
  /** GitHub answers; resolves once what waited for it has run. */
  const answer = async (): Promise<void> => {
    answered.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { saved, secrets, world, account, posted: posted.promise, answer };
};
const TWO_USERS = {
  mode: { source: "app" as const },
  activeUserId: "U_1",
  identities: [appIdentity("1"), appIdentity("2")],
};

void test("a lease or a 401 during a refresh, while the settings can't be read, keeps the pair GitHub returns", async () => {
  for (const interruption of ["lease", "401"] as const) {
    const { world, secrets, account: make, posted, answer } = interruptible(TWO_USERS);
    const account = make();
    await account.ready;
    const before = await account.lease();
    // Close to expiry: a lease starts the refresh and does not wait for it.
    world.now = 900_000;
    await account.lease();
    await posted;

    world.readable = false;
    if (interruption === "lease") {
      const lease = await account.lease();
      assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_p0");
    } else {
      const retry = account.reportUnauthorized(before, fingerprint("tok_p0"));
      assert.equal(await retry, false);
    }
    assert.equal(account.state().kind, "signed-in", interruption);
    await answer();
    world.readable = true;

    world.now += SAVE_RETRY_MS;
    await account.lease();
    await new Promise((resolve) => setImmediate(resolve));
    const lease = await account.lease();
    assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_p1", interruption);
    assert.deepEqual(world.sent, ["ref_p0"], interruption);
    assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/, interruption);
  }
});

void test("a sign-in from before identities survives settings that can't be read during its refresh", async () => {
  const purr = interruptible({ mode: { source: "app" }, activeUserId: "U_1" });
  const { world, secrets, posted, answer } = purr;
  world.now = 900_000;
  // The user is checked while the refresh runs; recording their identity then reads the settings.
  let checks = 0;
  const account = purr.account({
    beforeViewer: async () => {
      await posted;
      if (++checks === 1) world.readable = false;
    },
  });
  await account.ready;
  assert.equal(account.state().kind, "signed-in");
  await answer();
  world.readable = true;

  world.now += SAVE_RETRY_MS;
  await account.lease();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(account.state().kind, "signed-in");
  assert.deepEqual(world.sent, ["ref_p0"]);
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/);
});

void test("an account pinned to one user is not retired during its refresh because the settings can't be read", async (t) => {
  const purr = interruptible({ ...TWO_USERS, activeUserId: "U_2" });
  const { world, secrets, posted, answer } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  world.now = 900_000;
  const parts = (account: ReturnType<typeof purr.account>) => {
    const scope = createDisposerScope();
    t.after(() => scope.dispose());
    const http = async (): Promise<GitHubResponse> => {
      throw new Error("no request expected");
    };
    const connectivity = createConnectivity();
    return { account, scope, github: createGitHub({ account, connectivity, http, scope }) };
  };
  const contexts = createIdentityContexts({
    default: parts(purr.account()),
    pinned: (userId) => parts(purr.account({ serve: { userId } })),
  });
  await contexts.default.account.ready;
  const pinned = contexts.contextFor({ userId: "U_1" });
  await posted;

  world.readable = false;
  assert.throws(() => contexts.contextFor({ userId: "U_1" }), UnknownIdentityError);
  assert.equal(contexts.liveFor({ userId: "U_1" }), null);
  assert.equal(contexts.isLive(pinned), false);
  contexts.live();
  await answer();
  world.readable = true;
  assert.equal(contexts.contextFor({ userId: "U_1" }), pinned, "the same context serves on");

  world.now += SAVE_RETRY_MS;
  await pinned.account.lease();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(world.sent, ["ref_p0"]);
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/);

  // A user really removed still is retired, refresh or not.
  purr.saved.set({ ...purr.saved.get(), identities: [] });
  assert.equal(contexts.isLive(pinned), false);
  await assert.rejects(pinned.account.lease(), SignedOutError);
});

void test("the pair of an account left during its refresh is saved once the settings can be read", async () => {
  const { world, secrets, saved, account: make, posted, answer } = interruptible(TWO_USERS);
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = make();
  await account.ready;
  world.now = 900_000;
  await account.lease();
  await posted;
  await account.activateIdentity("U_2");

  world.readable = false;
  await answer();
  world.readable = true;
  world.now += SAVE_RETRY_MS;
  const lease = await account.lease();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lease.principal?.userId, "U_2");
  assert.equal(saved.get().activeUserId, "U_2");
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/);
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a switch that fails because the settings can't be read keeps the pair it refreshed", async () => {
  const purr = interruptible({ ...TWO_USERS, activeUserId: "U_2" });
  const { world, secrets, posted, answer } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = purr.account();
  await account.ready;
  world.now = 1_000_000;
  const switching = account.activateIdentity("U_1");
  await posted;
  world.readable = false;
  await Promise.all([assert.rejects(switching, AccountChangedError), answer()]);
  world.readable = true;

  world.now += SAVE_RETRY_MS;
  await account.lease();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/);
  assert.deepEqual(world.sent, ["ref_p0"]);
});

/** user1's refresh succeeds in a switch from user2 that then fails: the settings can't be read. */
const failedSwitch = async () => {
  const purr = interruptible({ ...TWO_USERS, activeUserId: "U_2" });
  purr.secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = purr.account();
  await account.ready;
  purr.world.now = 1_000_000;
  const switching = account.activateIdentity("U_1");
  await purr.posted;
  purr.world.readable = false;
  await Promise.all([assert.rejects(switching, AccountChangedError), purr.answer()]);
  purr.world.readable = true;
  assert.match(purr.secrets.data.get(U1_KEY) ?? "", /"ref_p0"/, "the new pair is not saved");
  return { ...purr, account };
};

void test("switching again right after a failed switch uses the pair the failed one got", async () => {
  const { world, secrets, account } = await failedSwitch();
  assert.equal((await account.activateIdentity("U_1")).userId, "U_1");
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_p1");
  assert.deepEqual(world.sent, ["ref_p0"], "the used-up token is not sent again");
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/);
  assert.equal("warning" in account.state(), false, "it is saved before it is used");
});

void test("switching again while the pair still can't be saved serves it from memory", async () => {
  const { world, secrets, account } = await failedSwitch();
  const set = secrets.set.bind(secrets);
  secrets.set = async () => {
    throw new SecretStoreError("write refused");
  };
  assert.equal((await account.activateIdentity("U_1")).userId, "U_1");
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_p1");
  assert.deepEqual(world.sent, ["ref_p0"], "the used-up token is not sent again");
  assert.ok("warning" in account.state(), "the pair is shown as unsaved");

  secrets.set = set;
  await account.retryKeychain();
  assert.equal("warning" in account.state(), false);
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/);
});

void test("the current account is served while switching again waits to save the pair", async () => {
  const { secrets, account } = await failedSwitch();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held = secrets.refreshing(U1_KEY, async () => {
    reached.resolve();
    await release.promise;
  });
  await reached.promise;
  const switching = account.activateIdentity("U_1");
  const lease = await account.lease();
  assert.equal(lease.principal?.userId, "U_2");
  release.resolve();
  await held;
  assert.equal((await switching).userId, "U_1");
});

void test("switching back during a refresh whose pair can't be saved keeps that refresh's pair", async () => {
  // Sign-ins stored before `credentialAt` was: only their users tell them apart.
  const {
    world,
    secrets,
    account: make,
    posted,
    answer,
  } = interruptible({
    ...TWO_USERS,
    identities: TWO_USERS.identities.map((i) => ({ ...i, credentialAt: undefined })),
  });
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = make();
  await account.ready;
  // Close to expiry: a lease starts the refresh and does not wait for it.
  world.now = 900_000;
  await account.lease();
  await posted;
  await account.activateIdentity("U_2");
  const other = await account.lease();
  assert.equal(other.authorize("https://api.github.com/graphql"), "tok_u2_p0");
  await account.activateIdentity("U_1");
  world.readable = false;
  await answer();
  world.readable = true;

  world.now += RETRY_MS;
  await account.lease();
  await new Promise((resolve) => setImmediate(resolve));
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_p1");
  assert.deepEqual(world.sent, ["ref_p0"], "the used-up token is not sent again");
});

void test("switching back to a user who signed in again elsewhere uses the new sign-in, not the pair left", async () => {
  const { world, secrets, saved, account: make, posted, answer } = interruptible(TWO_USERS);
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = make();
  await account.ready;
  world.now = 900_000;
  await account.lease();
  await posted;
  await account.activateIdentity("U_2");
  // The refresh of the old sign-in is still under way.
  saved.set({
    ...saved.get(),
    identities: saved
      .get()
      .identities?.map((i) => (i.userId === "U_1" ? { ...i, credentialAt: "signed-in-again" } : i)),
  });
  secrets.data.set(U1_KEY, serializeCredential(pairOf("fresh", NEVER)));
  await account.activateIdentity("U_1");
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_fresh");
  await answer();
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_fresh"/);
});

void test("removing an account moves on to the next one even if its refresh can't start right then", async () => {
  for (const failure of ["settings", "lock"] as const) {
    const purr = interruptible({ ...TWO_USERS, activeUserId: "U_2" });
    const { world, secrets, saved, answer } = purr;
    secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
    const account = purr.account();
    await account.ready;
    await answer();
    world.now = 1_000_000;

    // Only the start of user1's refresh meets the failure.
    const refreshing = secrets.refreshing.bind(secrets);
    let met = 0;
    secrets.refreshing = async (key, run) => {
      if (met++ > 0) return await refreshing(key, run);
      if (failure === "lock") throw new CredentialLockBusyError();
      world.readable = false;
      try {
        return await refreshing(key, run);
      } finally {
        world.readable = true;
      }
    };
    await account.removeIdentity("U_2");
    assert.equal(met, 1, failure);
    assert.equal(saved.get().activeUserId, "U_1", failure);
    assert.notEqual(account.state().kind, "signed-out", failure);
    assert.deepEqual(world.sent, [], failure);

    world.now += RETRY_MS;
    const lease = await account.lease();
    assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_p1", failure);
    assert.equal(lease.principal?.userId, "U_1", failure);
    assert.deepEqual(world.sent, ["ref_p0"], failure);
  }
});

void test("settings that can't be read before a refresh: nothing is written to the vault or sent", async () => {
  // Signed out elsewhere: the vault is empty, and only the settings say why.
  const { store, world, credential, isElsewhere } = rotating(rotates);
  store.data.clear();
  world.entry = "unknown";
  await assert.rejects(credential.refresh(), (err: unknown) => {
    assert.ok(err instanceof SettingsUnreadableError);
    assert.equal(err instanceof GitHubNetworkError, false, "GitHub is not what failed");
    return true;
  });
  assert.deepEqual([world.sent, world.saves], [[], []]);
  assert.equal(credential.current(), "tok_p0", "the pair is kept");

  // It is tried again, and by then the settings can be read.
  world.now += RETRY_MS;
  world.entry = "gone";
  await assert.rejects(credential.refresh(), isElsewhere);
  assert.deepEqual([world.sent, world.saves], [[], []]);
});

void test("a sign-out counts also when the vault can't be read", async () => {
  for (const entry of ["gone", "replaced"] as const) {
    const before = rotating(rotates);
    before.world.entry = entry;
    before.world.refuseReads = true;
    await assert.rejects(before.credential.refresh(), before.isElsewhere);
    assert.deepEqual(before.world.sent, [], "nothing is sent for it");

    for (const failure of ["vault", "lock"] as const) {
      const during = rotating((sent) => {
        during.world.entry = entry;
        during.world.refuseReads = failure === "vault";
        if (failure === "lock") {
          during.store.exclusive = async () => {
            throw new CredentialLockBusyError();
          };
        }
        return rotates(sent);
      });
      await assert.rejects(during.credential.refresh(), during.isElsewhere, failure);
      assert.throws(() => during.credential.current(), CredentialNeedsSignIn);
      assert.deepEqual(during.world.saves, []);
    }
  }
});

void test("the same user signing in again elsewhere ends an unsaved pair, even while the vault can't be read", async () => {
  let now = 0;
  const settings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "U_1",
    identities: [appIdentity("1")],
  });
  const secrets = createInMemorySecretStore();
  secrets.data.set(U1_KEY, serializeCredential(pairOf("p0", 1_000_000)));
  const sent: (string | null)[] = [];
  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: () => now,
    settings,
    secrets,
    clientId: "client_purr",
    fetch: async (_input, init) => {
      const token = sentRefreshToken(init);
      sent.push(token);
      return rotates(token);
    },
  });
  await account.ready;
  const set = secrets.set.bind(secrets);
  secrets.set = async () => {
    throw new SecretStoreError("write refused");
  };
  now = 1_000_000;
  await account.lease();
  assert.ok("warning" in account.state(), "the new pair is unsaved");

  secrets.set = set;
  settings.set({
    ...settings.get(),
    identities: [{ ...appIdentity("1"), color: "purple", credentialAt: "signed-in-again" }],
  });
  secrets.data.set(U1_KEY, serializeCredential(pairOf("fresh", NEVER)));
  // The vault opens again only once the old sign-in is given up.
  const get = secrets.get.bind(secrets);
  secrets.get = async (key) => {
    if (account.state().kind !== "signed-out") throw new SecretStoreError("read refused");
    return await get(key);
  };
  now += 28_800_000;
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_fresh");
  assert.deepEqual(sent, ["ref_p0"], "the replaced pair is not refreshed");
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_fresh"/);
});

void test("a refused refresh deletes only what it can tell is the refused pair", async () => {
  const expired = (err: unknown): boolean =>
    err instanceof CredentialNeedsSignIn && err.reason === "expired";
  const refused = (then: (r: ReturnType<typeof rotating>) => void) => {
    const r = rotating(() => {
      then(r);
      return new Response(JSON.stringify(REFUSED));
    });
    return r;
  };

  const plain = refused(() => {});
  await assert.rejects(plain.credential.refresh(), expired);
  assert.equal(plain.store.data.size, 0, "the refused pair is deleted");

  for (const doubt of [
    (r: ReturnType<typeof rotating>) => (r.world.entry = "unknown"),
    (r: ReturnType<typeof rotating>) => (r.world.refuseReads = true),
    (r: ReturnType<typeof rotating>) => {
      r.store.exclusive = async () => {
        throw new CredentialLockBusyError();
      };
    },
  ]) {
    const r = refused(doubt);
    await assert.rejects(r.credential.refresh(), expired);
    assert.equal(r.store.data.size, 1, "nothing is deleted");
  }

  for (const entry of ["gone", "replaced"] as const) {
    const r = refused(() => (r.world.entry = entry));
    await assert.rejects(r.credential.refresh(), r.isElsewhere);
    assert.equal(r.store.data.size, 1, "nothing is deleted");
  }
});

void test("a pair received whole is kept even if the time limit passes as it arrives", async () => {
  const store = createInMemorySecretStore();
  store.data.set(U1_KEY, serializeCredential(pairOf("p0", 1_000_000)));
  const credential = createAppCredential({
    key: U1_KEY,
    initial: pairOf("p0", 1_000_000),
    store,
    profile: hostProfile("github.com"),
    now: () => 1_000_000,
    clientId: "client_purr",
    entryNow: () => "same",
    credentialAt: "signed-in-1",
    timeoutMs: 20,
    fetch: async (_input, init) => {
      const response = new Response();
      const { signal } = init ?? {};
      assert.ok(signal);
      response.json = async () => {
        if (!signal.aborted) await once(signal, "abort");
        return answerOf("p1");
      };
      return response;
    },
  });
  assert.equal(await credential.refresh(), "refreshed");
  assert.equal(await heldIn(store), "ref_p1");
});

void test("settings from before identities: a sign-out during the refresh wins, and staying signed in saves", async () => {
  for (const signedOut of [false, true]) {
    const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "U_1" });
    const secrets = createInMemorySecretStore();
    secrets.data.set(U1_KEY, serializeCredential(pairOf("p0", 1)));
    const account = createAccount({
      host: "github.com",
      readGhToken: async () => null,
      fetchViewer: async () => ({ id: "U_1", login: "user1" }),
      fingerprints: createInMemoryFingerprintStore(),
      now: () => 1_000_000,
      settings,
      secrets,
      clientId: "client_purr",
      fetch: async () => {
        assert.equal(settings.get().identities, undefined);
        if (signedOut) settings.set({ mode: "signed-out" });
        return new Response(JSON.stringify(answerOf("p1")));
      },
    });
    await account.ready;
    assert.equal(account.state().kind, signedOut ? "signed-out" : "signed-in");
    assert.equal(await heldIn(secrets), signedOut ? "ref_p0" : "ref_p1");
  }
});

// ---- A user made active again while a refresh of theirs is not settled ----

const GRAPHQL = "https://api.github.com/graphql";
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
type Interruptible = ReturnType<typeof interruptible>;
type MadeAccount = ReturnType<Interruptible["account"]>;

/**
 * Makes user1 active: chosen in this purr, which asks for no lease, or in another one, whose
 * change this one follows at its next lease.
 */
const BACK = {
  here: async (_purr: Interruptible, account: MadeAccount): Promise<void> => {
    await account.activateIdentity("U_1");
  },
  elsewhere: async ({ saved }: Interruptible, account: MadeAccount): Promise<void> => {
    saved.set({ ...saved.get(), activeUserId: "U_1" });
    const lease = await account.lease();
    assert.equal(lease.principal?.userId, "U_1");
    assert.equal(lease.authorize(GRAPHQL), "tok_p0", "served while it is valid");
  },
};
const WAYS_BACK = ["here", "elsewhere"] as const;

/**
 * user1's refresh is under way, close to expiry, and user2 was made active meanwhile.
 * `holdCheck()` stops the next question who a token's user is; with `slowRelease`, a refresh's
 * lock is released only at `release()`, as releasing its file takes a moment.
 */
const leftDuringRefresh = async (opts?: { forgetful?: boolean; slowRelease?: boolean }) => {
  const purr = interruptible(TWO_USERS);
  const { secrets } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const released = Promise.withResolvers<void>();
  if (opts?.slowRelease) releaseSlowly(secrets, released.promise);
  let hold: (() => Promise<void>) | null = null;
  const account = purr.account({ forgetful: opts?.forgetful, beforeViewer: async () => hold?.() });
  const holdCheck = () => {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    hold = async () => {
      reached.resolve();
      await release.promise;
    };
    return { reached: reached.promise, release: release.resolve };
  };
  await account.ready;
  purr.world.now = 900_000;
  await account.lease();
  await purr.posted;
  await account.activateIdentity("U_2");
  return { purr, account, holdCheck, release: released.resolve };
};
const releaseSlowly = (secrets: Interruptible["secrets"], released: Promise<void>): void => {
  const refreshing = secrets.refreshing.bind(secrets);
  secrets.refreshing = async (key, run) => {
    try {
      return await refreshing(key, run);
    } finally {
      await released;
    }
  };
};

const assertAsksForSignIn = async (account: MadeAccount, how: string): Promise<void> => {
  const state = account.state();
  assert.equal(state.kind, "signed-out", how);
  assert.equal(state.reason, "rejected", how);
  assert.equal(state.error, "Your GitHub sign-in expired. Sign in again.", how);
  await assert.rejects(account.lease(), SignedOutError, how);
};

void test("a refresh refused after its user is active again asks for a new sign-in", async () => {
  for (const way of WAYS_BACK) {
    const { purr, account } = await leftDuringRefresh();
    const { world, secrets, answer } = purr;
    await BACK[way](purr, account);
    world.refuse = true;
    await answer();
    await assertAsksForSignIn(account, way);
    world.now = 1_000_000;
    await assert.rejects(account.lease(), SignedOutError, way);
    assert.deepEqual(world.sent, ["ref_p0"], way);
    assert.equal(secrets.data.has(U1_KEY), false, way);
  }
});

void test("a refresh answered after its user is active again is served at once, asking GitHub nothing more", async () => {
  for (const way of WAYS_BACK) {
    const { purr, account } = await leftDuringRefresh();
    const { world, secrets, answer } = purr;
    await BACK[way](purr, account);
    world.viewed = [];
    await answer();
    assert.equal((await account.lease()).authorize(GRAPHQL), "tok_p1", way);
    assert.deepEqual(world.viewed, [], way);
    assert.deepEqual(world.sent, ["ref_p0"], way);
    assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/, way);
  }
});

void test("a lease past the expiry waits for the refresh under way when its user is active again", async () => {
  for (const way of WAYS_BACK) {
    for (const refuse of [false, true]) {
      const { purr, account } = await leftDuringRefresh();
      const { world, answer } = purr;
      await BACK[way](purr, account);
      world.now = 1_000_000;
      world.refuse = refuse;
      let served: string | null | undefined;
      const lease = account.lease().then(
        (l) => (served = l.authorize(GRAPHQL)),
        () => (served = null),
      );
      await settle();
      assert.equal(served, undefined, `${way}: it waits`);
      await answer();
      await lease;
      assert.equal(served, refuse ? null : "tok_p1", way);
      assert.deepEqual(world.sent, ["ref_p0"], way);
    }
  }
});

void test("following another purr to a user whose refresh hangs holds up no other switch", async () => {
  const { purr, account } = await leftDuringRefresh();
  const { world, saved, secrets, answer } = purr;
  world.now = 1_000_000;
  saved.set({ ...saved.get(), activeUserId: "U_1" });
  const lease = account.lease();
  await settle();
  assert.equal(account.state().kind, "signed-in");

  let vaultFree = false;
  void secrets.exclusive(async () => {
    vaultFree = true;
  });
  let switched = false;
  const switching = account.activateIdentity("U_2").then(() => (switched = true));
  await settle();
  assert.equal(vaultFree, true, "the vault is not held");
  assert.equal(switched, true, "the switch does not wait for GitHub");
  await switching;
  await answer();
  assert.equal((await lease).principal?.userId, "U_2");
  assert.equal(saved.get().activeUserId, "U_2");
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/);
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a user made active elsewhere before their new pair is saved is served that pair", async () => {
  const { purr, account } = await leftDuringRefresh();
  const { world, secrets, saved, answer } = purr;
  world.readable = false;
  await answer();
  world.readable = true;
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p0"/, "the save waits");
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_u2_p0");

  saved.set({ ...saved.get(), activeUserId: "U_1" });
  // What is in memory needs no vault.
  const get = secrets.get.bind(secrets);
  secrets.get = async () => {
    throw new SecretStoreError("read refused");
  };
  const lease = await account.lease();
  secrets.get = get;
  assert.equal(lease.principal?.userId, "U_1");
  assert.equal(lease.authorize(GRAPHQL), "tok_p1");
  assert.ok("warning" in account.state(), "the pair is shown as unsaved");

  world.now += SAVE_RETRY_MS;
  await account.lease();
  await settle();
  assert.equal("warning" in account.state(), false);
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/);
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a user made active elsewhere after their new pair was saved is served that pair", async () => {
  const { purr, account } = await leftDuringRefresh();
  const { world, secrets, saved, answer } = purr;
  world.readable = false;
  await answer();
  world.readable = true;
  world.now += SAVE_RETRY_MS;
  await account.lease();
  await settle();
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/);

  saved.set({ ...saved.get(), activeUserId: "U_1" });
  const lease = await account.lease();
  assert.equal(lease.authorize(GRAPHQL), "tok_p1");
  assert.equal("warning" in account.state(), false);
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("two processes: one follows the other to a user whose new pair only it has", async (t) => {
  const r = await signedInRoot(t, ["1", "2"]);
  await r.secrets.exclusive(() =>
    r.secrets.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER))),
  );
  let now = 0;
  const sent: (string | null)[] = [];
  const posted = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const account = r.account({
    now: () => now,
    fetch: async (init) => {
      sent.push(sentRefreshToken(init));
      posted.resolve();
      await answered.promise;
      return rotates(sentRefreshToken(init));
    },
  });
  await account.ready;
  now = 900_000;
  await account.lease();
  await posted.promise;
  await account.activateIdentity("U_2");

  // The settings can't be read when GitHub answers, so the new pair can't be saved.
  const path = join(r.root, "settings.json");
  const settings = readFileSync(path, "utf8");
  writeFileSync(path, "{");
  answered.resolve();
  // Its own lock is free again once the refresh is over.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await r.secrets.refreshing(U1_KEY, async () => {});
  writeFileSync(path, settings);
  assert.equal(await heldIn(r.secrets), "ref_p0");

  const { report } = startChild(t, { root: r.root, now: 0, answer: REFUSED, activate: "U_1" });
  assert.deepEqual(await report, { served: "tok_p0", state: "signed-in", posts: 0 });
  assert.equal(r.settings.get().activeUserId, "U_1");
  const lease = await account.lease();
  assert.equal(lease.principal?.userId, "U_1");
  assert.equal(lease.authorize(GRAPHQL), "tok_p1");

  now += SAVE_RETRY_MS;
  await account.lease();
  while ((await heldIn(r.secrets)) !== "ref_p1") {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(sent, ["ref_p0"]);
});

void test("a refused refresh token left in the vault is not used again", async () => {
  for (const way of WAYS_BACK) {
    const { purr, account } = await leftDuringRefresh();
    const { world, secrets, saved, answer } = purr;
    world.refuse = true;
    world.readable = false;
    await answer();
    world.readable = true;
    assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p0"/, "nothing is deleted");
    await account.lease();

    if (way === "here") {
      await assert.rejects(account.activateIdentity("U_1"), CredentialNeedsSignIn);
      assert.equal((await account.lease()).principal?.userId, "U_2", "the switch did not happen");
    } else {
      saved.set({ ...saved.get(), activeUserId: "U_1" });
      await assert.rejects(account.lease(), SignedOutError);
      await assertAsksForSignIn(account, way);
    }
    assert.deepEqual(world.sent, ["ref_p0"], way);

    // A pair stored since is another one, and is used.
    secrets.data.set(U1_KEY, serializeCredential(pairOf("fresh", NEVER)));
    if (way === "here") {
      await account.activateIdentity("U_1");
      assert.equal((await account.lease()).authorize(GRAPHQL), "tok_fresh");
    }
  }
});

void test("a user made active again just as their refresh was refused is told why", async () => {
  for (const way of WAYS_BACK) {
    const { purr, account, release } = await leftDuringRefresh({ slowRelease: true });
    const { world, secrets, saved, answer } = purr;
    world.refuse = true;
    await answer();
    assert.equal(secrets.data.has(U1_KEY), false, "the refusal was acted on");
    if (way === "here") {
      await assert.rejects(
        account.activateIdentity("U_1"),
        (err: unknown) => err instanceof CredentialNeedsSignIn && err.reason === "expired",
      );
      assert.equal(saved.get().activeUserId, "U_2");
    } else {
      saved.set({ ...saved.get(), activeUserId: "U_1" });
      await assert.rejects(account.lease(), SignedOutError);
      await assertAsksForSignIn(account, way);
    }
    release();
  }
});

void test("a sign-in replaced elsewhere while a switch back checks the user is what that switch serves", async () => {
  const { purr, account, holdCheck } = await leftDuringRefresh({ forgetful: true });
  const { world, secrets, saved, answer } = purr;
  const check = holdCheck();
  const switching = account.activateIdentity("U_1");
  await check.reached;
  saved.set({
    ...saved.get(),
    identities: saved
      .get()
      .identities?.map((i) => (i.userId === "U_1" ? { ...i, credentialAt: "signed-in-again" } : i)),
  });
  secrets.data.set(U1_KEY, serializeCredential(pairOf("fresh", NEVER)));
  await answer();
  check.release();
  assert.equal((await switching).userId, "U_1");
  const lease = await account.lease();
  assert.equal(lease.principal?.userId, "U_1");
  assert.equal(lease.authorize(GRAPHQL), "tok_fresh");
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a refresh refused while a switch back checks the user ends that switch", async () => {
  const { purr, account, holdCheck } = await leftDuringRefresh({ forgetful: true });
  const { world, saved, answer } = purr;
  const check = holdCheck();
  const switching = account.activateIdentity("U_1");
  await check.reached;
  world.refuse = true;
  await answer();
  check.release();
  await assert.rejects(switching, CredentialNeedsSignIn);
  assert.equal(saved.get().activeUserId, "U_2");
  assert.equal((await account.lease()).principal?.userId, "U_2");
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("removing an account moves on to a user whose refresh is refused meanwhile: signed out, not signed in", async () => {
  for (const refusedBefore of [true, false]) {
    const { purr, account, holdCheck } = await leftDuringRefresh({ forgetful: true });
    const { world, saved, answer } = purr;
    const check = holdCheck();
    const kinds: (string | undefined)[] = [];
    account.onChange(({ next }) => kinds.push(next?.userId));
    const removing = account.removeIdentity("U_2");
    await check.reached;
    world.refuse = true;
    if (refusedBefore) await answer();
    check.release();
    await removing;
    if (refusedBefore) assert.deepEqual(kinds, [undefined], "never published as signed in");
    else await answer();
    assert.equal(saved.get().activeUserId, "U_1");
    await assertAsksForSignIn(account, String(refusedBefore));
    assert.deepEqual(world.sent, ["ref_p0"]);
  }
});

void test("a refresh refused while the user's first check ends asks for a new sign-in", async () => {
  // One user, who never switches: the check moves the generation while the refresh is under way.
  const purr = interruptible({ ...TWO_USERS, identities: [appIdentity("1")] });
  const { world, posted, answer } = purr;
  world.now = 900_000;
  const account = purr.account({ beforeViewer: () => posted });
  await account.ready;
  assert.equal(account.state().kind, "signed-in");
  world.refuse = true;
  await answer();
  await assertAsksForSignIn(account, "one user");
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a lease asked for as a refused refresh ends does not carry the refused pair's token", async () => {
  const purr = interruptible(TWO_USERS);
  const { world, secrets, posted, answer } = purr;
  const release = Promise.withResolvers<void>();
  releaseSlowly(secrets, release.promise);
  const account = purr.account();
  await account.ready;
  world.now = 900_000;
  await account.lease();
  await posted;
  world.refuse = true;
  await answer();
  assert.equal(secrets.data.has(U1_KEY), false, "the refusal was acted on");
  const lease = account.lease();
  await settle();
  release.resolve();
  await assert.rejects(lease, SignedOutError);
  await assertAsksForSignIn(account, "after the lock");
});

void test("a pair given up while it was being saved is not leased", async () => {
  const purr = interruptible(TWO_USERS);
  const { world, secrets, saved, answer } = purr;
  const account = purr.account();
  await account.ready;
  const set = secrets.set.bind(secrets);
  secrets.set = async () => {
    throw new SecretStoreError("write refused");
  };
  world.now = 1_000_000;
  void answer();
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_p1");
  assert.ok("warning" in account.state(), "the new pair is unsaved");

  // Try again finds the user removed; they are listed again before the next request.
  secrets.set = set;
  const listed = saved.get();
  saved.set({ ...listed, identities: listed.identities?.slice(1), activeUserId: "U_2" });
  await account.retryKeychain();
  saved.set(listed);
  await assert.rejects(account.lease(), SignedOutError);
  assert.equal(account.state().kind, "signed-out");
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("following another purr uses a refresh that began while the vault was being read", async () => {
  const purr = interruptible({ ...TWO_USERS, activeUserId: "U_2" });
  const { world, secrets, saved, posted, answer } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = purr.account();
  await account.ready;
  world.now = 1_000_000;

  // The first read of user1's pair, by the lease that follows, is slow.
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const get = secrets.get.bind(secrets);
  secrets.get = async (key) => {
    secrets.get = get;
    const read = await get(key);
    reached.resolve();
    await release.promise;
    return read;
  };
  saved.set({ ...saved.get(), activeUserId: "U_1" });
  const lease = account.lease();
  await reached.promise;
  const switching = assert.rejects(account.activateIdentity("U_1"), AccountChangedError);
  await posted;
  world.readable = false;
  await answer();
  world.readable = true;
  release.resolve();
  assert.equal((await lease).authorize(GRAPHQL), "tok_p1");
  await switching;
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a switch and back with no refresh under way asks GitHub nothing", async () => {
  const purr = interruptible(TWO_USERS);
  const { world, secrets } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = purr.account();
  await account.ready;
  await account.activateIdentity("U_2");
  world.viewed = [];
  for (const way of WAYS_BACK) {
    await BACK[way](purr, account);
    assert.equal((await account.lease()).authorize(GRAPHQL), "tok_p0", way);
    await account.activateIdentity("U_2");
    assert.equal((await account.lease()).authorize(GRAPHQL), "tok_u2_p0", way);
  }
  assert.deepEqual([world.viewed, world.sent], [[], []]);
});

void test("a refresh GitHub can't be reached for is reported once when it began as purr started", async () => {
  const purr = interruptible(TWO_USERS);
  purr.world.now = 900_000;
  const fingerprints = createInMemoryFingerprintStore();
  const principal = { host: "github.com", userId: "U_1", login: "user1" };
  fingerprints.set(fingerprint("tok_p0"), principal);
  let reported = 0;
  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints,
    now: () => purr.world.now,
    settings: purr.saved,
    secrets: purr.secrets,
    clientId: "client_purr",
    onRefreshNetworkError: () => reported++,
    fetch: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await account.ready;
  await settle();
  assert.equal(account.state().kind, "signed-in");
  assert.equal(reported, 1);
});

void test("following another purr to a user whose expired token can't be refreshed now leases nothing", async () => {
  const purr = interruptible({ ...TWO_USERS, activeUserId: "U_2" });
  const { world, secrets, saved, answer } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = purr.account();
  await account.ready;
  world.now = 1_000_000;
  world.unreachable = true;
  saved.set({ ...saved.get(), activeUserId: "U_1" });
  await assert.rejects(account.lease(), RefreshTransientError);
  assert.deepEqual(world.sent, ["ref_p0"], "asked once");
  assert.notEqual(account.state().kind, "signed-out");

  world.unreachable = false;
  world.sent = [];
  world.now += RETRY_MS;
  void answer();
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_p1");
});

void test("a lease whose token expires while it queues waits for the new pair to be saved", async () => {
  const purr = interruptible(TWO_USERS);
  const { world, secrets, posted, answer } = purr;
  const account = purr.account();
  await account.ready;
  world.now = 900_000;
  await account.lease();
  await posted;

  // Another step is ahead of the lease's.
  const ahead = Promise.withResolvers<void>();
  const exclusive = secrets.exclusive.bind(secrets);
  secrets.exclusive = async (run) => {
    secrets.exclusive = exclusive;
    await ahead.promise;
    return await exclusive(run);
  };
  const confirming = account.confirm("U_1");
  await settle();
  let served: string | null | undefined;
  const lease = account.lease().then((l) => (served = l.authorize(GRAPHQL)));
  await settle();
  // The save doesn't wait for the lock the step ahead asked for.
  const saving = Promise.withResolvers<void>();
  const saveEnds = Promise.withResolvers<void>();
  const set = secrets.set.bind(secrets);
  secrets.set = async (key, value) => {
    saving.resolve();
    await saveEnds.promise;
    await set(key, value);
  };
  secrets.exclusive = async (run) => await run();
  world.now = 1_000_000;
  await answer();
  await saving.promise;
  secrets.exclusive = exclusive;
  ahead.resolve();
  await confirming;
  await settle();
  assert.equal(served, undefined, "the expired token is not leased");
  saveEnds.resolve();
  await lease;
  assert.equal(served, "tok_p1");
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a token refreshed during its user's first check is checked in its place", async () => {
  for (const old of ["accepted", "refused"] as const) {
    const purr = interruptible({ ...TWO_USERS, activeUserId: "U_2" });
    const { world, secrets, saved, posted, answer } = purr;
    secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
    const reached = Promise.withResolvers<void>();
    const check = Promise.withResolvers<void>();
    const account = purr.account({
      forgetful: true,
      beforeViewer: async () => {
        if (world.viewed.at(-1) !== "tok_p0") return;
        reached.resolve();
        await check.promise;
        if (old === "refused") throw Object.assign(new Error("Bad credentials"), { status: 401 });
      },
    });
    await account.ready;
    world.now = 900_000;
    world.viewed = [];
    saved.set({ ...saved.get(), activeUserId: "U_1" });
    const following = account.lease();
    await Promise.all([reached.promise, posted]);
    await answer();
    const during = account.lease();
    await settle();
    check.resolve();
    for (const lease of await Promise.all([following, during])) {
      assert.equal(lease.principal?.userId, "U_1", old);
      assert.equal(lease.authorize(GRAPHQL), "tok_p1", old);
    }
    assert.equal(account.state().kind, "signed-in", old);
    assert.deepEqual(world.viewed, ["tok_p0", "tok_p1"], old);
    assert.deepEqual(world.sent, ["ref_p0"], old);
  }
});

void test("a new token refused at its user's first check is refreshed once more", async () => {
  const purr = interruptible({ ...TWO_USERS, activeUserId: "U_2" });
  const { world, secrets, saved, posted, answer } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const check = Promise.withResolvers<void>();
  const account = purr.account({
    forgetful: true,
    beforeViewer: async () => {
      const token = world.viewed.at(-1);
      if (token === "tok_p0") await check.promise;
      if (token === "tok_p1") throw Object.assign(new Error("Bad credentials"), { status: 401 });
    },
  });
  await account.ready;
  world.now = 900_000;
  world.viewed = [];
  saved.set({ ...saved.get(), activeUserId: "U_1" });
  const following = account.lease();
  await posted;
  await answer();
  check.resolve();
  assert.equal((await following).authorize(GRAPHQL), "tok_p2");
  assert.equal(account.state().kind, "signed-in");
  assert.deepEqual(world.viewed, ["tok_p0", "tok_p1", "tok_p2"]);
  assert.deepEqual(world.sent, ["ref_p0", "ref_p1"]);
});

void test("an old token refused while its new pair is being saved does not sign its user out", async () => {
  const purr = interruptible(TWO_USERS);
  const { world, secrets, posted, answer } = purr;
  world.now = 900_000;
  const saving = Promise.withResolvers<void>();
  const saveEnds = Promise.withResolvers<void>();
  const set = secrets.set.bind(secrets);
  secrets.set = async (key, value) => {
    saving.resolve();
    await saveEnds.promise;
    await set(key, value);
  };
  const account = purr.account({
    beforeViewer: async () => {
      if (world.viewed.at(-1) !== "tok_p0") return;
      await posted;
      void answer();
      await saving.promise;
      setImmediate(saveEnds.resolve);
      throw Object.assign(new Error("Bad credentials"), { status: 401 });
    },
  });
  await account.ready;
  assert.equal(account.state().kind, "signed-in");
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_p1");
  assert.deepEqual(world.sent, ["ref_p0"]);
});

/** A purr with both users, and `activeUserId` active, in which no save succeeds from now on. */
const unsavable = async (
  activeUserId = "U_2",
  optsFor?: (purr: Interruptible) => Parameters<Interruptible["account"]>[0],
) => {
  const purr = interruptible({ ...TWO_USERS, activeUserId });
  purr.secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = purr.account(optsFor?.(purr));
  await account.ready;
  await account.lease();
  purr.secrets.set = async () => {
    throw new SecretStoreError("write refused");
  };
  return { purr, account };
};

void test("two switches to one user that both read the vault first send its refresh token once", async () => {
  const { purr, account } = await unsavable();
  const { world, secrets, answer } = purr;
  world.now = 1_000_000;
  let reads = 0;
  const both = Promise.withResolvers<void>();
  const get = secrets.get.bind(secrets);
  secrets.get = async (key) => {
    const read = await get(key);
    if (++reads === 2) both.resolve();
    if (reads <= 2) await both.promise;
    return read;
  };
  const switches = [account.activateIdentity("U_1"), account.activateIdentity("U_1")];
  const settled = Promise.allSettled(switches);
  await purr.posted;
  await answer();
  await settled;
  assert.deepEqual(world.sent, ["ref_p0"]);
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_p1");
  assert.equal(account.state().kind, "signed-in");
});

void test("a switch that is still checking its user shares its credential with the next one", async () => {
  const check = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const { purr, account } = await unsavable("U_2", ({ world: { viewed } }) => ({
    forgetful: true,
    beforeViewer: async () => {
      if (viewed.at(-1) !== "tok_p0") return;
      reached.resolve();
      await check.promise;
    },
  }));
  const { world, answer } = purr;
  const first = account.activateIdentity("U_1");
  await reached.promise;
  await account.lease();
  world.now = 1_000_000;
  const second = assert.rejects(account.activateIdentity("U_1"), AccountChangedError);
  await purr.posted;
  check.resolve();
  await first;
  await answer();
  await second;
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_p1");
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a switch back to the user still served here uses the credential that serves them", async () => {
  const { purr, account } = await unsavable("U_1");
  const { world, saved, answer } = purr;
  world.now = 1_000_000;
  saved.set({ ...saved.get(), activeUserId: "U_2" });
  const switching = account.activateIdentity("U_1");
  await purr.posted;
  const lease = account.lease();
  await answer();
  await Promise.allSettled([switching, lease]);
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a switch reads a pair another purr stored since for a user it still holds", async () => {
  const { purr, account } = await unsavable("U_1");
  const { secrets, saved } = purr;
  secrets.data.set(U1_KEY, serializeCredential(pairOf("other", NEVER)));
  saved.set({ ...saved.get(), activeUserId: "U_2" });
  await account.activateIdentity("U_1");
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_other");
});

void test("a switch that could not reach GitHub asks it again when tried again", async () => {
  const purr = interruptible({ ...TWO_USERS, activeUserId: "U_2" });
  const { world, secrets, answer } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = purr.account();
  await account.ready;
  world.now = 1_000_000;
  world.unreachable = true;
  await assert.rejects(account.activateIdentity("U_1"), RefreshTransientError);
  world.unreachable = false;
  world.sent = [];
  void answer();
  assert.equal((await account.activateIdentity("U_1")).userId, "U_1");
});

void test("a credential that ended is kept only while the vault may have a pair it used up", async () => {
  const refused = (): Response => new Response(JSON.stringify(REFUSED));
  const needsSignIn = CredentialNeedsSignIn;

  const deleted = rotating(refused);
  await assert.rejects(deleted.credential.refresh(), needsSignIn);
  assert.equal(deleted.credential.outdatesVault(), false, "deleted from the vault");

  const left = rotating(refused);
  left.store.delete = async () => {
    throw new SecretStoreError("delete refused");
  };
  await assert.rejects(left.credential.refresh(), needsSignIn);
  assert.equal(left.credential.outdatesVault(), true, "still in the vault");
  left.world.entry = "replaced";
  assert.equal(left.credential.outdatesVault(), false, "the user signed in again");

  const gone = rotating((sent) => {
    gone.world.entry = "gone";
    return rotates(sent);
  });
  await assert.rejects(gone.credential.refresh(), gone.isElsewhere);
  assert.equal(gone.credential.outdatesVault(), false, "it doesn't come back");

  const undated = rotating((sent) => {
    undated.world.entry = "gone";
    return rotates(sent);
  }, {});
  await assert.rejects(undated.credential.refresh(), undated.isElsewhere);
  assert.equal(undated.credential.outdatesVault(), true, "the next can look the same");
});

/** The next read of the vault answers with what it reads now, but only at `release()`. */
const slowRead = (secrets: Interruptible["secrets"]) => {
  const read = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const get = secrets.get.bind(secrets);
  secrets.get = async (key) => {
    secrets.get = get;
    const raw = await get(key);
    read.resolve();
    await release.promise;
    return raw;
  };
  return { read: read.promise, release: release.resolve };
};

void test("a slow vault read does not bring an older pair back to the user served meanwhile", async () => {
  const purr = interruptible({ ...TWO_USERS, activeUserId: "U_2" });
  const { world, secrets, answer } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = purr.account();
  await account.ready;
  const { read, release } = slowRead(secrets);
  const slow = assert.rejects(account.activateIdentity("U_1"), AccountChangedError);
  await read;
  await account.activateIdentity("U_1");
  void answer();
  const refused = await account.lease();
  assert.equal(await account.reportUnauthorized(refused, fingerprint("tok_p0")), true);
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_p1");
  release();
  await slow;
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_p1");
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a slow vault read does not bring back a pair refused and deleted meanwhile", async () => {
  const purr = interruptible({ ...TWO_USERS, activeUserId: "U_2" });
  const { world, secrets, answer } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = purr.account();
  await account.ready;
  world.now = 1_000_000;
  world.refuse = true;
  const { read, release } = slowRead(secrets);
  const slow = assert.rejects(account.activateIdentity("U_1"), CredentialNeedsSignIn);
  await read;
  void answer();
  await assert.rejects(account.activateIdentity("U_1"), CredentialNeedsSignIn);
  assert.equal(secrets.data.has(U1_KEY), false);
  release();
  await slow;
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a refresh refused in a switch back to the user still served here signs them out here", async () => {
  const purr = interruptible(TWO_USERS);
  const { world, secrets, saved, answer } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = purr.account();
  await account.ready;
  world.now = 1_000_000;
  world.refuse = true;
  saved.set({ ...saved.get(), activeUserId: "U_2" });
  void answer();
  await assert.rejects(account.activateIdentity("U_1"), CredentialNeedsSignIn);
  assert.equal(account.state().kind, "signed-out");
  assert.equal((await account.lease()).principal?.userId, "U_2");
  assert.deepEqual(world.sent, ["ref_p0"]);
});

void test("a lease waits for each account that becomes active while it waits", async () => {
  const users = ["1", "2", "3", "4"];
  const expiryOf = (user: string): number => 1_000_000 * Number(user);
  const settings = createInMemorySettingsStore({
    ...TWO_USERS,
    identities: users.map(appIdentity),
  });
  const secrets = createInMemorySecretStore();
  for (const user of users) {
    const pair = pairOf(`u${user}_p0`, expiryOf(user));
    secrets.data.set(`github.com:U_${user}`, serializeCredential(pair));
  }
  let now = 0;
  const answers = new Map(users.map((user) => [user, Promise.withResolvers<void>()]));
  let check: Promise<void> | null = null;
  const userOf = (token: string | null): string => /_u(\d)_/.exec(token ?? "")?.[1] ?? "";
  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async (lease) => {
      const user = userOf(lease.authorize(GRAPHQL));
      await check;
      return { id: `U_${user}`, login: `user${user}` };
    },
    fingerprints: { get: () => null, set: () => {} },
    now: () => now,
    settings,
    secrets,
    clientId: "client_purr",
    fetch: async (_input, init) => {
      const user = userOf(sentRefreshToken(init));
      await answers.get(user)?.promise;
      return new Response(JSON.stringify(answerOf(`u${user}_p1`)));
    },
  });
  await account.ready;

  /** Makes `user` active with a pair that expires while they are checked. */
  const switchTo = async (user: string): Promise<void> => {
    const checked = Promise.withResolvers<void>();
    check = checked.promise;
    const switching = account.activateIdentity(`U_${user}`);
    await settle();
    now = expiryOf(user);
    check = null;
    checked.resolve();
    await switching;
  };
  let served: string | null | undefined;
  now = expiryOf("1");
  const lease = account.lease().then((l) => (served = l.authorize(GRAPHQL)));
  await settle();
  for (const user of ["2", "3", "4"]) {
    await switchTo(user);
    answers.get(String(Number(user) - 1))?.resolve();
    await settle();
    assert.equal(served, undefined, `the token of user${user} has expired too`);
  }
  answers.get("4")?.resolve();
  await lease;
  assert.equal(served, "tok_u4_p1");
});

void test("a sign-out that fails leaves a pair not saved yet to be saved after a switch", async () => {
  // Signed in before identities were stored, and GitHub can't say as whom.
  const purr = interruptible({ ...TWO_USERS, identities: [appIdentity("2")] });
  const { world, secrets, saved, answer } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  let isOffline = true;
  const account = purr.account({
    beforeViewer: async () => {
      if (isOffline) throw new Error("network down");
    },
  });
  await account.ready;
  assert.equal(account.state().kind, "unverified");

  const reached = Promise.withResolvers<void>();
  const write = Promise.withResolvers<void>();
  const exclusive = secrets.exclusive.bind(secrets);
  const set = secrets.set.bind(secrets);
  secrets.exclusive = async () => {
    reached.resolve();
    await write.promise;
    throw new Error("settings failed");
  };
  const signingOut = assert.rejects(account.signOut(), /settings failed/);
  await reached.promise;
  const during = account.lease();
  await settle();
  secrets.exclusive = exclusive;
  write.resolve();
  await signingOut;
  await during;

  isOffline = false;
  world.now += RETRY_MS;
  await account.lease();
  await settle();
  assert.equal(account.state().kind, "signed-in");
  assert.ok(saved.get().identities?.some(({ userId }) => userId === "U_1"));
  secrets.set = async () => {
    throw new SecretStoreError("write refused");
  };
  world.now = 1_000_000;
  void answer();
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_p1");
  await account.activateIdentity("U_2");
  secrets.set = set;
  world.now += SAVE_RETRY_MS;
  await account.lease();
  await settle();
  assert.match(secrets.data.get(U1_KEY) ?? "", /"ref_p1"/);
});

void test("a pair another purr refreshed is adopted while a switch made here loads", async () => {
  const purr = interruptible(TWO_USERS);
  const { world, secrets } = purr;
  secrets.data.set("github.com:U_2", serializeCredential(pairOf("u2_p0", NEVER)));
  const account = purr.account();
  await account.ready;
  const prior = await account.lease();
  const { read, release } = slowRead(secrets);
  const switching = account.activateIdentity("U_2");
  await read;
  secrets.data.set(U1_KEY, serializeCredential(pairOf("other", NEVER)));
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_p0");
  world.now = 1_000_000;
  assert.equal((await account.lease()).authorize(GRAPHQL), "tok_other");
  assert.equal(account.isCurrent(prior), true);
  assert.deepEqual(world.sent, []);
  release();
  assert.equal((await switching).userId, "U_2");
});
