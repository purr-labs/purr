import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createAccount,
  SignedOutError,
  type AppCredential,
  serializeCredential,
} from "../src/account/account.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { SecretStoreError } from "../src/account/secrets.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  createFakeTimerController,
  createInMemoryFingerprintStore,
  createInMemorySecretStore,
} from "./helpers/accountFakes.ts";

const UNREADABLE_KEYCHAIN_COPY =
  "purr can't read your GitHub sign-in from the keychain. Unlock it and purr will try again.";

void test("a locked keychain at boot signs in once it unlocks", async (t) => {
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
  secrets.get = async (name: string): Promise<string | null> => {
    reads++;
    if (reads <= 2) {
      throw new SecretStoreError("keychain is locked");
    }
    return secrets.data.get(name) ?? null;
  };

  const account = createAccount({
    host: "github.com",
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
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  // After boot: signed-out, reason: "none", unreadable-at-boot copy, retryAfterMs === 30_000
  assert.equal(reads, 1);
  assert.deepEqual(account.state(), {
    kind: "signed-out",
    reason: "none",
    error: UNREADABLE_KEYCHAIN_COPY,
    retryAfterMs: 30_000,
  });

  const bootRes = await fetch(`${base}/api/boot`);
  assert.equal(bootRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const bootPayload = (await bootRes.json()) as Record<string, unknown>;
  assert.equal(bootPayload.state, "signed-out");
  assert.equal(bootPayload.reason, "none");
  assert.equal(bootPayload.error, UNREADABLE_KEYCHAIN_COPY);
  assert.equal(bootPayload.retryAfterMs, 30_000);
  const bootRevision = bootPayload.revision;
  assert.equal(typeof bootRevision, "string");

  // GET /api/auth within 30 s does not read the store
  await timer.advance(20_000);
  const withinRes = await fetch(`${base}/api/auth`);
  assert.equal(withinRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const withinPayload = (await withinRes.json()) as Record<string, unknown>;
  assert.equal(reads, 1);
  assert.equal(withinPayload.state, "signed-out");
  assert.equal(withinPayload.reason, "none");
  assert.equal(withinPayload.error, UNREADABLE_KEYCHAIN_COPY);
  assert.equal(withinPayload.retryAfterMs, 30_000);
  assert.equal(withinPayload.revision, bootRevision);

  // At +31 s it reads the store (fails the 2nd time)
  await timer.advance(11_000);
  const failRetryRes = await fetch(`${base}/api/auth`);
  assert.equal(failRetryRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const failRetryPayload = (await failRetryRes.json()) as Record<string, unknown>;
  assert.equal(reads, 2);
  assert.equal(failRetryPayload.state, "signed-out");
  assert.equal(failRetryPayload.reason, "none");
  assert.equal(failRetryPayload.error, UNREADABLE_KEYCHAIN_COPY);
  assert.equal(failRetryPayload.retryAfterMs, 30_000);
  assert.equal(failRetryPayload.revision, bootRevision);

  // At +62 s it reads the store and succeeds
  await timer.advance(31_000);
  const okRetryRes = await fetch(`${base}/api/auth`);
  assert.equal(okRetryRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const okRetryPayload = (await okRetryRes.json()) as Record<string, unknown>;
  assert.equal(reads, 3);
  assert.equal(okRetryPayload.state, "signed-in");
  assert.equal(okRetryPayload.login, "alice");
  assert.equal(okRetryPayload.source, "app");
  assert.equal("retryAfterMs" in okRetryPayload, false);
  assert.equal("error" in okRetryPayload, false);
  assert.notEqual(okRetryPayload.revision, bootRevision);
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
    github: gh.github,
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

void test("lease() retries an unreadable keychain after RETRY_MS and signs in", async () => {
  const timer = createFakeTimerController(1_000_000);
  const secrets = createInMemorySecretStore();
  const settings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "alice",
  });
  secrets.data.set(
    "github.com:alice",
    serializeCredential({
      accessToken: "tok_alice",
      refreshToken: "ref_alice",
      expiresAt: 1_000_000 + 3_600_000,
      clientId: "client_purr",
    }),
  );

  let reads = 0;
  secrets.get = async (name: string): Promise<string | null> => {
    reads++;
    if (reads === 1) {
      throw new SecretStoreError("keychain is locked");
    }
    return secrets.data.get(name) ?? null;
  };

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "alice", login: "alice" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
    secrets,
    settings,
    clientId: "client_purr",
  });

  await account.ready;
  assert.equal(reads, 1);
  const bootRevision = account.revision();

  await timer.advance(20_000);
  await assert.rejects(account.lease(), SignedOutError);
  assert.equal(reads, 1);

  await timer.advance(11_000);
  const lease = await account.lease();
  assert.equal(reads, 2);
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_alice");
  assert.equal(account.state().kind, "signed-in");
  assert.notEqual(account.revision(), bootRevision);
});
