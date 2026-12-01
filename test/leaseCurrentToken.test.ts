import { createDisposerScope } from "../src/cache.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createAccount,
  type AppCredential,
  type Lease,
  serializeCredential,
} from "../src/account/account.ts";
import { GITHUB_ACCESS_TOKEN_URL } from "@purr/constants";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { createGitHub } from "../src/github.ts";
import { createConnectivity } from "../src/connectivity.ts";
import { fetchGitHubTransport } from "../src/githubTransport.ts";
import {
  createFakeTimerController,
  createInMemoryFingerprintStore,
  createInMemorySecretStore,
} from "./helpers/accountFakes.ts";

void test("a lease taken before a rotation authorizes the rotated token", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialExpiresAt = 1_000_000 + 28800 * 1000;
  const initialCred: AppCredential = {
    accessToken: "tok_before_rot",
    refreshToken: "ref_before_rot",
    expiresAt: initialExpiresAt,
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
    fetch: async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === GITHUB_ACCESS_TOKEN_URL) {
        return new Response(
          JSON.stringify({
            access_token: "tok_after_rot",
            refresh_token: "ref_after_rot",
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

  const leaseBefore = await account.lease();
  assert.equal(leaseBefore.authorize("https://api.github.com/rest"), "tok_before_rot");

  // Advance into the refresh window and trigger rotation
  await timer.advance(28800 * 1000);
  await account.lease();

  // The lease taken BEFORE rotation must now authorize the rotated token
  assert.equal(leaseBefore.authorize("https://api.github.com/rest"), "tok_after_rot");
  assert.equal(leaseBefore.authorize("https://github.com/owner/repo.git"), "tok_after_rot");
});

void test("a candidate lease keeps its token across a rotation", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialExpiresAt = 1_000_000 + 28800 * 1000;
  const initialCred: AppCredential = {
    accessToken: "tok_app_initial",
    refreshToken: "ref_app_initial",
    expiresAt: initialExpiresAt,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let bootCandidateLease: Lease | null = null;
  let activateCandidateLease: Lease | null = null;
  let resolveActivateViewer: ((v: { id: string; login: string }) => void) | null = null;
  let signalActivateReached: (() => void) | null = null;
  const activateReachedPromise = new Promise<void>((resolve) => {
    signalActivateReached = resolve;
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async (lease) => {
      if (!bootCandidateLease) {
        bootCandidateLease = lease;
        return { id: "U_1", login: "user1" };
      }
      // The rotated token is checked before it is served: the same user.
      if (lease.authorize("https://api.github.com/graphql") === "tok_app_rotated") {
        return { id: "U_1", login: "user1" };
      }
      activateCandidateLease = lease;
      signalActivateReached?.();
      return await new Promise<{ id: string; login: string }>((resolve) => {
        resolveActivateViewer = resolve;
      });
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    fetch: async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === GITHUB_ACCESS_TOKEN_URL) {
        return new Response(
          JSON.stringify({
            access_token: "tok_app_rotated",
            refresh_token: "ref_app_rotated",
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

  assert.ok(bootCandidateLease);
  const candidateFromBoot = bootCandidateLease as Lease;
  assert.equal(candidateFromBoot.kind, "candidate");
  assert.equal(candidateFromBoot.authorize("https://api.github.com/graphql"), "tok_app_initial");

  const currentLease = await account.lease();
  assert.equal(currentLease.authorize("https://api.github.com/graphql"), "tok_app_initial");

  // Start activating a second credential while rotation of the current account occurs
  const activatePromise = account.activate("token", "tok_candidate_fixed");
  await activateReachedPromise;
  assert.ok(activateCandidateLease);
  const candidateFromActivate = activateCandidateLease as Lease;
  assert.equal(candidateFromActivate.kind, "candidate");
  assert.equal(
    candidateFromActivate.authorize("https://api.github.com/graphql"),
    "tok_candidate_fixed",
  );

  // Rotate the active app credential
  await timer.advance(28800 * 1000);
  await account.lease();

  // Current lease authorizes the rotated token, while both candidate leases keep their captured tokens
  assert.equal(currentLease.authorize("https://api.github.com/graphql"), "tok_app_rotated");
  assert.equal(candidateFromBoot.authorize("https://api.github.com/graphql"), "tok_app_initial");
  assert.equal(
    candidateFromActivate.authorize("https://api.github.com/graphql"),
    "tok_candidate_fixed",
  );

  const finishActivate = resolveActivateViewer as
    | ((v: { id: string; login: string }) => void)
    | null;
  finishActivate?.({ id: "U_2", login: "user2" });
  await activatePromise;
});

void test("a lease from before a sign-out authorizes nothing", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialCred: AppCredential = {
    accessToken: "tok_before_signout",
    refreshToken: "ref_before_signout",
    expiresAt: 1_000_000 + 28800 * 1000,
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
  });
  await account.ready;

  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/rest"), "tok_before_signout");

  await account.signOut();

  assert.equal(lease.authorize("https://api.github.com/rest"), null);
  assert.equal(lease.authorize("https://github.com/owner/repo.git"), null);

  // Even if signed back in later (new generation), the old lease still authorizes nothing
  await account.activate("token", "tok_re_signed_in");
  assert.equal(lease.authorize("https://api.github.com/rest"), null);
});

void test("a stale 401 retries without a second refresh", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({ mode: "auto" });

  const initialCred: AppCredential = {
    accessToken: "tok_stale_401_old",
    refreshToken: "ref_stale_401_old",
    expiresAt: 1_000_000 + 28800 * 1000,
    clientId: "client_purr",
  };
  await secrets.set("github.com:U_1", serializeCredential(initialCred));
  settings.set({ mode: { source: "app" }, activeUserId: "U_1" });

  let refreshCount = 0;
  let releaseSecond401: (() => void) | null = null;
  let signalSecondDispatched: (() => void) | null = null;
  const secondDispatched = new Promise<void>((resolve) => {
    signalSecondDispatched = resolve;
  });

  let oldTokenCalls = 0;
  const sentTokensByPath: { path: string; token: string }[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      refreshCount++;
      return new Response(
        JSON.stringify({
          access_token: `tok_stale_401_new_${refreshCount}`,
          refresh_token: `ref_stale_401_new_${refreshCount}`,
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    const parsed = new URL(url);
    const authHeader = new Headers(init?.headers).get("Authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    sentTokensByPath.push({ path: parsed.pathname, token });

    if (token === "tok_stale_401_old") {
      oldTokenCalls++;
      if (oldTokenCalls === 2) {
        signalSecondDispatched?.();
        await new Promise<void>((resolve) => {
          releaseSecond401 = resolve;
        });
      }
      return new Response(JSON.stringify({ message: "Bad credentials" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ ok: true, path: parsed.pathname }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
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
    fetch: mockFetch,
    clientId: "client_purr",
  });
  await account.ready;

  const http = fetchGitHubTransport({
    isCurrent: (l) => account.isCurrent(l),
    fetch: mockFetch,
    version: "0.2.0",
  });
  const gh = createGitHub({
    account,
    connectivity: createConnectivity(),
    http,
    scope: createDisposerScope(),
  });

  const lease1 = await account.lease();
  const lease2 = await account.lease();

  // Start request 1 and request 2 concurrently; both send tok_stale_401_old.
  // Request 2's 401 response is held until request 1 finishes refreshing and retrying.
  const req1Promise = gh.rest<{ ok: boolean }>(lease1, {
    method: "GET",
    endpoint: "rest",
    path: "/user/one",
    write: false,
  });
  const req2Promise = gh.rest<{ ok: boolean }>(lease2, {
    method: "GET",
    endpoint: "rest",
    path: "/user/two",
    write: false,
  });

  await secondDispatched;
  const res1 = await req1Promise;
  assert.equal(res1.status, 200);
  assert.equal(refreshCount, 1, "First 401 triggered one refresh");

  // Now request 2's 401 arrives AFTER rotation already completed
  const release = releaseSecond401 as (() => void) | null;
  release?.();
  const res2 = await req2Promise;
  assert.equal(res2.status, 200);
  assert.equal(refreshCount, 1, "Stale 401 must NOT trigger a second refresh");
  assert.deepEqual(sentTokensByPath, [
    { path: "/user/one", token: "tok_stale_401_old" },
    { path: "/user/two", token: "tok_stale_401_old" },
    { path: "/user/one", token: "tok_stale_401_new_1" },
    { path: "/user/two", token: "tok_stale_401_new_1" },
  ]);
});

void test("no GitHubResponse carries a token", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secretToken = "ghu_super_secret_raw_token_value_999";

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => secretToken,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const transport = fetchGitHubTransport({
    isCurrent: (l) => account.isCurrent(l),
    fetch: async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    version: "0.2.0",
  });

  const lease = await account.lease();
  const res = await transport(lease, {
    method: "GET",
    endpoint: "rest",
    path: "/user",
    write: false,
  });

  assert.equal(JSON.stringify(res).includes(secretToken), false);
  for (const [key, value] of Object.entries(res)) {
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    assert.equal(
      serialized.includes(secretToken),
      false,
      `response property ${key} must not contain raw token`,
    );
  }
  assert.equal(res.authFingerprint, fingerprint(secretToken));
});
