import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  createAccount,
  SignedOutError,
  type AppCredential,
  serializeCredential,
  keychainRefusalCopy,
} from "../src/account/account.ts";
import { UNSAVED_REFUSED_AGAIN_WARNING } from "../src/account/appCredential.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { createSecretStore, SecretStoreError } from "../src/account/secrets.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub, githubFor } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { POSIX_STORAGE, rekeyVault } from "./helpers/fakeBunSecrets.ts";
import {
  createFakeTimerController,
  createInMemoryFingerprintStore,
  createInMemorySecretStore,
} from "./helpers/accountFakes.ts";

const DARWIN_COPY = keychainRefusalCopy("darwin");
const OTHER_COPY = keychainRefusalCopy("linux");
const DARWIN_AGAIN_COPY = keychainRefusalCopy("darwin", { again: true });

const isKeyItem = (name: string): boolean => name.startsWith("vault-key/");

/** The stored value for `name`, read through a fresh store (a new process) on `data`. */
const readThroughStore = async (
  dir: string,
  data: Map<string, string>,
  name: string,
): Promise<string | null> =>
  createSecretStore({
    secrets: {
      get: async (o) => data.get(`${o.service}:${o.name}`) ?? null,
      set: async (o) => void data.set(`${o.service}:${o.name}`, o.value),
      delete: async (o) => void data.delete(`${o.service}:${o.name}`),
    },
    fallbackPath: join(dir, "credentials.json"),
    keychainLockPath: join(dir, "credentials.lock"),
    isServiceUnavailable: () => false,
    io: POSIX_STORAGE,
  }).get(name);

void test("boot read refused for source 'app' does not retry until manual retry", async (t) => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "alice",
  });
  const storedPair: AppCredential = {
    accessToken: "tok_alice",
    refreshToken: "ref_alice",
    expiresAt: 1_000_000 + 3_600_000,
    clientId: "client_purr",
  };
  secrets.data.set("github.com:alice", serializeCredential(storedPair));

  let reads = 0;
  let failRead = true;
  secrets.get = async (name: string): Promise<string | null> => {
    reads++;
    if (failRead) {
      throw new SecretStoreError("keychain is locked");
    }
    return secrets.data.get(name) ?? null;
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "alice", login: "alice" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    platform: "darwin",
  });

  const gh = fakeGitHub(t);
  const server = await startServer({
    port: 0,
    open: false,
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

  // After boot: signed-out, reason: "keychain", darwin copy, no retryAfterMs
  assert.equal(reads, 1);
  assert.deepEqual(account.state(), {
    kind: "signed-out",
    reason: "keychain",
    error: DARWIN_COPY,
    keychainRetry: true,
  });

  const bootRes = await fetch(`${base}/api/boot`);
  assert.equal(bootRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const bootPayload = (await bootRes.json()) as Record<string, unknown>;
  assert.equal(bootPayload.state, "signed-out");
  assert.equal(bootPayload.reason, "keychain");
  assert.equal(bootPayload.error, DARWIN_COPY);
  assert.equal(bootPayload.keychainRetry, true);
  assert.equal("retryAfterMs" in bootPayload, false);
  const bootRevision = typeof bootPayload.revision === "string" ? bootPayload.revision : "";
  assert.notEqual(bootRevision, "");

  // GET /api/auth and account.lease() at +31 s, +62 s, +120 s do NOT read the store again (reads stays 1)
  await timer.advance(31_000);
  const res31 = await fetch(`${base}/api/auth`);
  assert.equal(res31.status, 200);
  await assert.rejects(account.lease(), SignedOutError);
  assert.equal(reads, 1);

  await timer.advance(31_000);
  const res62 = await fetch(`${base}/api/auth`);
  assert.equal(res62.status, 200);
  await assert.rejects(account.lease(), SignedOutError);
  assert.equal(reads, 1);

  await timer.advance(58_000);
  const res120 = await fetch(`${base}/api/auth`);
  assert.equal(res120.status, 200);
  await assert.rejects(account.lease(), SignedOutError);
  assert.equal(reads, 1);

  // A stale revision is rejected with 409
  const staleRes = await fetch(`${base}/api/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": "stale-revision" },
  });
  assert.equal(staleRes.status, 409);
  assert.equal(reads, 1);

  // A retry that fails again stays reason keychain and does not read again on later GET /api/auth
  const failRetryRes = await fetch(`${base}/api/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": bootRevision },
  });
  assert.equal(failRetryRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const failRetryPayload = (await failRetryRes.json()) as Record<string, unknown>;
  const failRetryRevision =
    typeof failRetryPayload.revision === "string" ? failRetryPayload.revision : "";
  assert.notEqual(failRetryRevision, "");
  assert.equal(reads, 2);
  assert.equal(failRetryPayload.state, "signed-out");
  assert.equal(failRetryPayload.reason, "keychain");
  assert.equal(failRetryPayload.error, DARWIN_AGAIN_COPY, "says the retry was refused too");
  assert.equal("retryAfterMs" in failRetryPayload, false);
  assert.equal(failRetryPayload.revision, bootRevision);

  await timer.advance(60_000);
  await fetch(`${base}/api/auth`);
  assert.equal(reads, 2);

  // POST /api/auth/keychain-retry with the current revision reads once and signs in when the store now works
  failRead = false;
  const okRetryRes = await fetch(`${base}/api/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": failRetryRevision },
  });
  assert.equal(okRetryRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const okRetryPayload = (await okRetryRes.json()) as Record<string, unknown>;
  assert.equal(reads, 3);
  assert.equal(okRetryPayload.state, "signed-in");
  assert.equal(okRetryPayload.login, "alice");
  assert.equal(okRetryPayload.source, "app");
  assert.equal("retryAfterMs" in okRetryPayload, false);
  assert.equal("error" in okRetryPayload, false);
  assert.notEqual(okRetryPayload.revision, failRetryPayload.revision);
  assert.equal(okRetryRes.headers.get("x-purr-account"), okRetryPayload.revision);

  // Subsequent calls do not read the store again
  await timer.advance(60_000);
  await fetch(`${base}/api/auth`);
  assert.equal(reads, 3);
});

void test("no stored entry stays signed out with no error and no retries", async (t) => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "alice",
  });

  let reads = 0;
  secrets.get = async (name: string): Promise<string | null> => {
    reads++;
    return secrets.data.get(name) ?? null;
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "alice", login: "alice" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
  });

  const gh = fakeGitHub(t);
  const server = await startServer({
    port: 0,
    open: false,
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

  assert.equal(reads, 1);
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "none" });

  const res1 = await fetch(`${base}/api/auth`);
  assert.equal(res1.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const auth1 = (await res1.json()) as Record<string, unknown>;
  assert.equal(auth1.state, "signed-out");
  assert.equal(auth1.reason, "none");
  assert.equal("error" in auth1, false);
  assert.equal("retryAfterMs" in auth1, false);

  await timer.advance(31_000);
  const res2 = await fetch(`${base}/api/auth`);
  assert.equal(res2.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const auth2 = (await res2.json()) as Record<string, unknown>;
  assert.equal(reads, 1);
  assert.equal(auth2.state, "signed-out");
  assert.equal("error" in auth2, false);
  assert.equal("retryAfterMs" in auth2, false);

  await assert.rejects(account.lease(), SignedOutError);
  assert.equal(reads, 1);
});

void test("same boot-refusal test for source 'token'", async (t) => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({
    mode: { source: "token" },
    activeUserId: "alice",
  });
  secrets.data.set("github.com:alice", "ghp_alice_pat_token");

  let reads = 0;
  let failRead = true;
  secrets.get = async (name: string): Promise<string | null> => {
    reads++;
    if (failRead) {
      throw new SecretStoreError("keychain is locked");
    }
    return secrets.data.get(name) ?? null;
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "alice", login: "alice" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    platform: "darwin",
  });

  const gh = fakeGitHub(t);
  const server = await startServer({
    port: 0,
    open: false,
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

  assert.equal(reads, 1);
  assert.deepEqual(account.state(), {
    kind: "signed-out",
    reason: "keychain",
    error: DARWIN_COPY,
    keychainRetry: true,
  });

  const bootRes = await fetch(`${base}/api/boot`);
  assert.equal(bootRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const bootPayload = (await bootRes.json()) as Record<string, unknown>;
  assert.equal(bootPayload.state, "signed-out");
  assert.equal(bootPayload.reason, "keychain");
  assert.equal(bootPayload.error, DARWIN_COPY);
  assert.equal(bootPayload.keychainRetry, true);
  assert.equal("retryAfterMs" in bootPayload, false);

  await timer.advance(31_000);
  await fetch(`${base}/api/auth`);
  await assert.rejects(account.lease(), SignedOutError);
  assert.equal(reads, 1);

  await timer.advance(31_000);
  await fetch(`${base}/api/auth`);
  await assert.rejects(account.lease(), SignedOutError);
  assert.equal(reads, 1);

  failRead = false;
  const tokenBootRevision = typeof bootPayload.revision === "string" ? bootPayload.revision : "";
  assert.notEqual(tokenBootRevision, "");
  const retryRes = await fetch(`${base}/api/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": tokenBootRevision },
  });
  assert.equal(retryRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const retryPayload = (await retryRes.json()) as Record<string, unknown>;
  assert.equal(reads, 2);
  assert.equal(retryPayload.state, "signed-in");
  assert.equal(retryPayload.source, "token");
  assert.equal(retryPayload.login, "alice");
});

void test("non-darwin platform copy", async () => {
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "alice",
  });
  secrets.get = async (): Promise<string | null> => {
    throw new SecretStoreError("keychain is locked");
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "alice", login: "alice" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000_000,
    secrets,
    settings,
    clientId: "client_purr",
    platform: "linux",
  });

  await account.ready;
  assert.deepEqual(account.state(), {
    kind: "signed-out",
    reason: "keychain",
    error: OTHER_COPY,
    keychainRetry: true,
  });
  const st = account.state();
  assert.equal(st.kind, "signed-out");
  assert.ok(
    st.error?.startsWith("The system keychain didn't let purr open your saved GitHub sign-in."),
  );
});

void test("denied save during rotation latches and is resolved by POST /api/auth/keychain-retry", async (t) => {
  const tmp = tmpDir(t, "purr-save-retry-");

  const timer = createFakeTimerController(1_000_000);
  const settings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "alice",
  });
  const initialPair: AppCredential = {
    accessToken: "tok_v1",
    refreshToken: "ref_v1",
    expiresAt: 1_000_000 + 3600 * 1000,
    clientId: "client_purr",
  };
  // An older purr's per-identity item: the boot migrates it into the vault.
  const secretData = new Map<string, string>();
  secretData.set("purr:github.com:alice", serializeCredential(initialPair));

  let keyReads = 0;
  let failKeyRead = false;
  let rekeyOnRefresh = false;
  const fakeSecrets = {
    async get(opts: { service: string; name: string }): Promise<string | null> {
      if (isKeyItem(opts.name)) {
        keyReads++;
        if (failKeyRead) throw new Error("User denied keychain access");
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
    secrets: fakeSecrets,
    fallbackPath: join(tmp, "credentials.json"),
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
    io: POSIX_STORAGE,
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "alice", login: "alice" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    platform: "darwin",
    fetch: async () => {
      if (rekeyOnRefresh) {
        // While GitHub rotates the pair, the vault is re-keyed and the keychain starts refusing.
        rekeyOnRefresh = false;
        rekeyVault(tmp, secretData);
        failKeyRead = true;
      }
      return new Response(
        JSON.stringify({
          access_token: "tok_rotated_v2",
          refresh_token: "ref_rotated_v2",
          expires_in: 28800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  const gh = fakeGitHub(t);
  const server = await startServer({
    port: 0,
    open: false,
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

  await account.ready;
  assert.equal(account.state().kind, "signed-in");
  assert.equal(secretData.has("purr:github.com:alice"), false, "the legacy item was migrated");
  const bootKeyReads = keyReads;

  // Advance to expiry and fail the save attempt on rotation (its key read is refused)
  rekeyOnRefresh = true;
  await timer.advance(3600 * 1000);
  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/rest"), "tok_rotated_v2");
  assert.equal(keyReads, bootKeyReads + 1);

  // State has warning and keychainRetry
  const authRes1 = await fetch(`${base}/api/auth`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const authPayload1 = (await authRes1.json()) as Record<string, unknown>;
  assert.equal(authPayload1.state, "signed-in");
  assert.equal(authPayload1.keychainRetry, true);
  assert.ok(typeof authPayload1.warning === "string");

  // Advance time past SAVE_RETRY_MS: retrySave attempts under latch and makes no Bun.secrets call
  await timer.advance(70_000);
  await account.lease();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(keyReads, bootKeyReads + 1, "retrySave under latch makes no Bun.secrets call");

  // A Try again that the keychain refuses too says so, keeping the revision
  const retryRevision = typeof authPayload1.revision === "string" ? authPayload1.revision : "";
  assert.notEqual(retryRevision, "");
  const refusedRes = await fetch(`${base}/api/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": retryRevision },
  });
  assert.equal(refusedRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const refusedPayload = (await refusedRes.json()) as Record<string, unknown>;
  assert.equal(keyReads, bootKeyReads + 2);
  assert.equal(refusedPayload.revision, retryRevision);
  assert.equal(refusedPayload.warning, UNSAVED_REFUSED_AGAIN_WARNING);
  assert.equal(refusedPayload.keychainRetry, true);

  // Now POST /api/auth/keychain-retry saves it
  failKeyRead = false;
  const retryRes = await fetch(`${base}/api/auth/keychain-retry`, {
    method: "POST",
    headers: { "x-purr-account": retryRevision },
  });
  assert.equal(retryRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const retryPayload = (await retryRes.json()) as Record<string, unknown>;
  assert.equal(keyReads, bootKeyReads + 3);
  assert.equal(retryPayload.state, "signed-in");
  assert.equal("warning" in retryPayload, false);
  assert.equal("keychainRetry" in retryPayload, false);

  // Store holds the rotated pair; the legacy item is gone
  const saved = await readThroughStore(tmp, secretData, "github.com:alice");
  assert.ok(saved && saved.includes("tok_rotated_v2") && saved.includes("ref_rotated_v2"));
  assert.equal(secretData.has("purr:github.com:alice"), false);
});

const refusal = (): Error => new Error("User canceled the operation.");

/**
 * An app sign-in whose rotated pair could not be saved: the first expiry's
 * refresh succeeds at GitHub, the keychain refuses the save, and the store
 * latches. `respond` answers each later refresh request.
 */
const unsavedUnderLatch = async (t: TestContext, respond: (rotation: number) => Response) => {
  const tmp = tmpDir(t, "purr-unsaved-");
  const timer = createFakeTimerController(1_000_000);
  const settings = createInMemorySettingsStore({ mode: { source: "app" }, activeUserId: "alice" });
  const secretData = new Map<string, string>();
  secretData.set(
    "purr:github.com:alice",
    serializeCredential({
      accessToken: "tok_v1",
      refreshToken: "ref_v1",
      expiresAt: 1_000_000 + 3600 * 1000,
      clientId: "client_purr",
    }),
  );
  const calls = { keychain: 0 };
  let refuse = false;
  const fakeSecrets = {
    async get(opts: { service: string; name: string }): Promise<string | null> {
      calls.keychain++;
      if (refuse) throw refusal();
      return secretData.get(`${opts.service}:${opts.name}`) ?? null;
    },
    async set(opts: { service: string; name: string; value: string }): Promise<void> {
      calls.keychain++;
      if (refuse) throw refusal();
      secretData.set(`${opts.service}:${opts.name}`, opts.value);
    },
    async delete(opts: { service: string; name: string }): Promise<void> {
      calls.keychain++;
      if (refuse) throw refusal();
      secretData.delete(`${opts.service}:${opts.name}`);
    },
  };
  const secrets = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath: join(tmp, "credentials.json"),
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
    io: POSIX_STORAGE,
  });
  const sentRefreshTokens: string[] = [];
  let rotation = 1;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "alice", login: "alice" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
    platform: "darwin",
    fetch: async (_url, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      sentRefreshTokens.push(new URLSearchParams(body).get("refresh_token") ?? "");
      rotation++;
      if (rotation === 2) {
        // While GitHub rotates the pair, the vault is re-keyed and the keychain starts refusing.
        rekeyVault(tmp, secretData);
        refuse = true;
      }
      return rotation === 2 ? rotated(2) : respond(rotation);
    },
  });
  await account.ready;
  assert.equal(account.state().kind, "signed-in");
  assert.equal(secretData.has("purr:github.com:alice"), false, "the legacy item was migrated");

  // First expiry: the store read works, the save of the rotated pair is refused (its key read).
  await timer.advance(3600 * 1000);
  const first = await account.lease();
  assert.equal(first.authorize("https://api.github.com/rest"), "tok_v2");
  return { account, settings, timer, calls, sentRefreshTokens, afterFirst: calls.keychain };
};

const rotated = (n: number): Response =>
  new Response(
    JSON.stringify({ access_token: `tok_v${n}`, refresh_token: `ref_v${n}`, expires_in: 28800 }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

void test("an unsaved rotated sign-in survives the next expiry under a refused keychain", async (t) => {
  const { account, timer, calls, sentRefreshTokens, afterFirst } = await unsavedUnderLatch(
    t,
    rotated,
  );

  // Second expiry: the latch keeps the keychain closed, and the in-memory pair refreshes.
  await timer.advance(28800 * 1000);
  const second = await account.lease();
  assert.equal(second.authorize("https://api.github.com/rest"), "tok_v3");
  assert.deepEqual(sentRefreshTokens, ["ref_v1", "ref_v2"]);
  assert.equal(calls.keychain, afterFirst, "no keychain call while latched");
  const st = account.state();
  assert.equal(st.kind, "signed-in");
  assert.ok(st.kind === "signed-in" && st.warning !== undefined && st.keychainRetry === true);
});

void test("a dead unsaved sign-in under a refused keychain says it expired, not the keychain", async (t) => {
  const { account, timer, calls, afterFirst } = await unsavedUnderLatch(
    t,
    () =>
      new Response(JSON.stringify({ error: "incorrect_client_credentials" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );

  await timer.advance(28800 * 1000);
  await assert.rejects(account.lease(), SignedOutError);
  const st = account.state();
  assert.equal(st.kind, "signed-out");
  assert.ok(st.kind === "signed-out" && st.reason === "rejected");
  assert.equal(st.error, "Your GitHub sign-in expired. Sign in again.");
  assert.equal(calls.keychain, afterFirst, "no keychain call while latched");
});

void test("an unsaved sign-in under a refused keychain follows a sign-out elsewhere", async (t) => {
  const { account, settings, timer, calls, sentRefreshTokens, afterFirst } =
    await unsavedUnderLatch(t, rotated);

  // Another purr signs out: settings say signed-out.
  settings.set({ mode: "signed-out" });
  await timer.advance(28800 * 1000);
  await assert.rejects(account.lease(), SignedOutError);
  assert.equal(account.state().kind, "signed-out");
  assert.deepEqual(sentRefreshTokens, ["ref_v1"], "no refresh after the sign-out elsewhere");
  assert.equal(calls.keychain, afterFirst, "no keychain call while latched");
});
