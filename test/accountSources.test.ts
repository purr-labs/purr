import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import {
  createAccount,
  AccountChangedError,
  SignedOutError,
  type Lease,
  type Principal,
  type Viewer,
} from "../src/account/account.ts";
import {
  createSecretStore,
  defaultIsServiceUnavailable,
  SecretStoreError,
  type BunSecrets,
} from "../src/account/secrets.ts";
import {
  fileSettingsStore,
  createInMemorySettingsStore,
  type SettingsStore,
} from "../src/account/settings.ts";
import { fingerprint, type FingerprintStore } from "../src/account/fingerprints.ts";
import { storageRoot, stateDir, userStateDir } from "../src/hostStorage.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  createFakeBunSecrets as createSharedFakeBunSecrets,
  keychainCalls,
  POSIX_STORAGE,
  vaultKeyItemOf,
} from "./helpers/fakeBunSecrets.ts";
import { VAULT_FILE } from "../src/account/vault.ts";

const isDbusServiceUnavailable = (e: unknown): boolean =>
  e instanceof Error && e.message.includes("D-Bus");

function createInMemoryFingerprintStore(): FingerprintStore {
  const store = new Map<string, Principal>();
  return {
    get(fp: string): Principal | null {
      return store.get(fp) ?? null;
    },
    set(fp: string, p: Principal): void {
      store.set(fp, p);
    },
  };
}

function createFakeBunSecrets(): BunSecrets & {
  data: Map<string, string>;
  calls: { op: string; service: string; name: string; value?: string }[];
  failWith?: Error;
} {
  const data = new Map<string, string>();
  const calls: { op: string; service: string; name: string; value?: string }[] = [];
  return {
    data,
    calls,
    failWith: undefined,
    async get(options: { service: string; name: string }): Promise<string | null> {
      calls.push({ op: "get", ...options });
      if (this.failWith) throw this.failWith;
      return data.get(`${options.service}:${options.name}`) ?? null;
    },
    async set(options: { service: string; name: string; value: string }): Promise<void> {
      calls.push({ op: "set", ...options });
      if (this.failWith) throw this.failWith;
      data.set(`${options.service}:${options.name}`, options.value);
    },
    async delete(options: { service: string; name: string }): Promise<void> {
      calls.push({ op: "delete", ...options });
      if (this.failWith) throw this.failWith;
      data.delete(`${options.service}:${options.name}`);
    },
  };
}

void test("createSecretStore: stores in keychain when Bun.secrets succeeds", async (t) => {
  const tmp = tmpDir(t, "purr-sec-keychain-");
  const fallbackPath = join(tmp, "credentials.json");
  const fakeSecrets = createFakeBunSecrets();

  const store = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });

  assert.equal(store.kind, "keychain");
  await store.exclusive(() => store.set("github.com:U_123", "secret_tok_1"));
  assert.equal(await store.get("github.com:U_123"), "secret_tok_1");
  assert.equal(
    existsSync(fallbackPath),
    false,
    "fallback file must not be written when keychain succeeds",
  );
  assert.equal(existsSync(join(tmp, VAULT_FILE)), true, "the credential is in the vault");
  assert.deepEqual(
    [...fakeSecrets.data.keys()],
    [`purr:${vaultKeyItemOf(join(tmp, VAULT_FILE))}`],
    "the keychain holds the vault key only, no per-name item",
  );

  await store.exclusive(() => store.delete("github.com:U_123"));
  assert.equal(await store.get("github.com:U_123"), null);
});

void test("createSecretStore: secret service unavailable falls back to file store with mode 0600", async (t) => {
  const origUmask = process.umask(0o022);
  t.after(() => void process.umask(origUmask));

  const tmp = tmpDir(t, "purr-sec-file-");
  const fallbackPath = join(tmp, "credentials.json");
  const fakeSecrets = createFakeBunSecrets();
  const dbusError = new Error("Cannot autolaunch D-Bus without X11 $DISPLAY");
  fakeSecrets.failWith = dbusError;

  const store = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: isDbusServiceUnavailable,
  });

  await store.exclusive(() => store.set("github.com:U_456", "secret_tok_fallback"));
  assert.equal(store.kind, "file", "kind transitions to file when service unavailable");
  assert.equal(existsSync(fallbackPath), true, "fallback file exists");

  const stat = statSync(fallbackPath);
  assert.equal(stat.mode & 0o777, 0o600, "file mode must be 0600");

  const retrieved = await store.get("github.com:U_456");
  assert.equal(retrieved, "secret_tok_fallback");

  await store.delete("github.com:U_456");
  assert.equal(await store.get("github.com:U_456"), null);
});

void test("createSecretStore: any other Bun.secrets error (locked, denied) throws SecretStoreError without falling back", async (t) => {
  const tmp = tmpDir(t, "purr-sec-err-");
  const fallbackPath = join(tmp, "credentials.json");
  const fakeSecrets = createFakeBunSecrets();
  const deniedError = new Error("User denied keychain access");
  fakeSecrets.failWith = deniedError;

  const store = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: isDbusServiceUnavailable,
  });

  const secretValue = "super_secret_token_never_log_me";
  await assert.rejects(
    async () => {
      await store.exclusive(() => store.set("github.com:U_789", secretValue));
    },
    (err: unknown) => {
      assert.ok(err instanceof SecretStoreError, "must be SecretStoreError");
      assert.ok(!err.message.includes(secretValue), "error message must not contain secret value");
      return true;
    },
  );

  assert.equal(
    existsSync(fallbackPath),
    false,
    "fallback file must not be written on denied error",
  );
  assert.equal(store.kind, "keychain", "store kind remains keychain");
});

void test("createSecretStore: refusal latch prevents subsequent Bun.secrets calls until allowAgain, while service unavailable does not latch", async (t) => {
  const tmp = tmpDir(t, "purr-sec-latch-");
  const fallbackPath = join(tmp, "credentials.json");
  const keychainLockPath = join(tmp, "credentials.lock");
  const data = new Map<string, string>();
  // An earlier process saved a sign-in: the vault and its key exist.
  const seeder = createSharedFakeBunSecrets({ data });
  const seedStore = createSecretStore({
    secrets: seeder,
    fallbackPath,
    keychainLockPath,
    isServiceUnavailable: isDbusServiceUnavailable,
  });
  await seedStore.exclusive(() => seedStore.set("github.com:U_1", "tok"));
  const keyName = vaultKeyItemOf(join(tmp, VAULT_FILE));

  const fakeSecrets = createSharedFakeBunSecrets({ data });
  fakeSecrets.failWith = new Error("User denied keychain access");
  const store = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath,
    isServiceUnavailable: isDbusServiceUnavailable,
  });

  // A refused key read sets the latch
  await assert.rejects(async () => {
    await store.get("github.com:U_1");
  }, SecretStoreError);
  assert.deepEqual(keychainCalls(fakeSecrets), [`get ${keyName}`]);

  // Subsequent get, set, delete throw SecretStoreError WITHOUT calling fake Bun secrets
  await assert.rejects(async () => {
    await store.get("github.com:U_1");
  }, SecretStoreError);
  await assert.rejects(async () => {
    await store.exclusive(() => store.set("github.com:U_1", "tok"));
  }, SecretStoreError);
  await assert.rejects(async () => {
    await store.exclusive(() => store.delete("github.com:U_1"));
  }, SecretStoreError);
  assert.equal(fakeSecrets.calls.length, 1, "Bun.secrets must not be called while latched");

  // allowAgain lets the next call through
  fakeSecrets.failWith = undefined;
  store.allowAgain();
  assert.equal(await store.get("github.com:U_1"), "tok");
  assert.deepEqual(
    keychainCalls(fakeSecrets),
    [`get ${keyName}`, `get ${keyName}`],
    "allowAgain allows the next key read",
  );

  // Service unavailable does NOT latch (falls back to file as today)
  const tmp2 = tmpDir(t, "purr-sec-avail-");
  const fallbackPath2 = join(tmp2, "credentials.json");
  const fakeSecrets2 = createFakeBunSecrets();
  fakeSecrets2.failWith = new Error("cannot autolaunch D-Bus");

  const store2 = createSecretStore({
    secrets: fakeSecrets2,
    fallbackPath: fallbackPath2,
    keychainLockPath: join(tmp2, "credentials.lock"),
    isServiceUnavailable: isDbusServiceUnavailable,
  });

  // With nothing saved yet a read answers without the keychain; the first save falls back
  assert.equal(await store2.get("github.com:U_2"), null);
  assert.equal(fakeSecrets2.calls.length, 0);
  await store2.exclusive(() => store2.set("github.com:U_2", "saved_to_file"));
  assert.equal(store2.kind, "file");
  // Subsequent calls use file store, no SecretStoreError thrown
  await store2.set("github.com:U_2", "saved_again");
  assert.equal(await store2.get("github.com:U_2"), "saved_again");
});

const DBUS = (): Error => new Error("Cannot autolaunch D-Bus without X11 $DISPLAY");

void test("createSecretStore: two stores for one host with different service outcomes never split it", async (t) => {
  const pair = (dir: string) => {
    const fallbackPath = join(dir, "github.com", "credentials.json");
    const make = (secrets: BunSecrets) =>
      createSecretStore({
        secrets,
        fallbackPath,
        keychainLockPath: join(dir, "credentials.lock"),
        isServiceUnavailable: isDbusServiceUnavailable,
      });
    const unavailable = createSharedFakeBunSecrets();
    unavailable.failWith = DBUS();
    // Both built before any file exists.
    return { fallbackPath, make, a: make(unavailable), b: make(createSharedFakeBunSecrets()) };
  };

  // Order 1: A (no secret service) writes first and starts credentials.json; B follows the file.
  const one = pair(tmpDir(t, "purr-sec-split-1-"));
  await one.a.exclusive(() => one.a.set("github.com:U_A", "tok_a"));
  assert.equal(existsSync(one.fallbackPath), true);
  await one.b.exclusive(() => one.b.set("github.com:U_B", "tok_b"));
  assert.equal(one.b.kind, "file");
  assert.equal(existsSync(join(dirname(one.fallbackPath), "..", VAULT_FILE)), false);
  const fresh = one.make(createSharedFakeBunSecrets());
  assert.equal(fresh.kind, "file");
  assert.equal(await fresh.get("github.com:U_A"), "tok_a");
  assert.equal(await fresh.get("github.com:U_B"), "tok_b");

  // Order 2: B writes the vault first; A's write is a storage error, never a plaintext file.
  const two = pair(tmpDir(t, "purr-sec-split-2-"));
  await two.b.exclusive(() => two.b.set("github.com:U_B", "tok_b"));
  await assert.rejects(
    two.a.exclusive(() => two.a.set("github.com:U_A", "tok_a")),
    SecretStoreError,
  );
  assert.equal(existsSync(two.fallbackPath), false);
  assert.equal(two.a.kind, "keychain");
});

void test("createSecretStore: a plaintext host stays on its file beside a vaulted host", async (t) => {
  const dir = tmpDir(t, "purr-sec-mixed-");
  const keychainLockPath = join(dir, "credentials.lock");
  const data = new Map<string, string>();
  const storeFor = (host: string) =>
    createSecretStore({
      secrets: createSharedFakeBunSecrets({ data }),
      fallbackPath: join(dir, host, "credentials.json"),
      keychainLockPath,
      isServiceUnavailable: isDbusServiceUnavailable,
    });
  // ghe.corp signed in when there was no secret service: it has a plaintext file.
  mkdirSync(join(dir, "ghe.corp"), { recursive: true });
  writeFileSync(
    join(dir, "ghe.corp", "credentials.json"),
    JSON.stringify({ "ghe.corp:U_1": "old" }),
  );
  const vaulted = storeFor("github.com");
  await vaulted.exclusive(() => vaulted.set("github.com:U_2", "tok_2"));
  assert.equal(existsSync(join(dir, VAULT_FILE)), true);

  const plain = storeFor("ghe.corp");
  assert.equal(plain.kind, "file");
  assert.equal(await plain.get("ghe.corp:U_1"), "old");
  await plain.exclusive(() => plain.set("ghe.corp:U_1", "new"));
  assert.equal(plain.kind, "file");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "ghe.corp", "credentials.json"), "utf8")), {
    "ghe.corp:U_1": "new",
  });
  assert.equal(
    await vaulted.get("ghe.corp:U_1"),
    null,
    "the plaintext host's credential is not in the vault",
  );
  assert.equal(await vaulted.get("github.com:U_2"), "tok_2");
});

void test("createSecretStore: an existing vault without Bun.secrets is a storage error, and a sign-in writes no credentials.json", async (t) => {
  const dir = tmpDir(t, "purr-sec-no-bun-");
  const fallbackPath = join(dir, "github.com", "credentials.json");
  const keychainLockPath = join(dir, "credentials.lock");
  const seeded = createSecretStore({
    secrets: createSharedFakeBunSecrets(),
    fallbackPath,
    keychainLockPath,
    isServiceUnavailable: isDbusServiceUnavailable,
  });
  await seeded.exclusive(() => seeded.set("github.com:U_1", "tok"));

  const store = createSecretStore({
    secrets: null,
    fallbackPath,
    keychainLockPath,
    isServiceUnavailable: isDbusServiceUnavailable,
  });
  assert.equal(store.kind, "keychain");
  await assert.rejects(store.get("github.com:U_1"), SecretStoreError);
  store.allowAgain();
  await assert.rejects(
    store.exclusive(() => store.set("github.com:U_2", "tok_2")),
    SecretStoreError,
  );

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_2", login: "two" }),
    fingerprints: createInMemoryFingerprintStore(),
    settings: createInMemorySettingsStore({ mode: "auto" }),
    secrets: store,
    now: () => 1_000,
  });
  await account.ready;
  await assert.rejects(account.activate("token", "tok_2"), SecretStoreError);
  assert.equal(existsSync(fallbackPath), false, "no plaintext file hides the vault");
});

void test("createSecretStore: two hosts falling back to files write concurrently under one lock", async (t) => {
  const dir = tmpDir(t, "purr-sec-two-files-");
  const keychainLockPath = join(dir, "credentials.lock");
  const storeFor = (host: string) => {
    const fake = createSharedFakeBunSecrets();
    fake.failWith = DBUS();
    return createSecretStore({
      secrets: fake,
      fallbackPath: join(dir, host, "credentials.json"),
      keychainLockPath,
      isServiceUnavailable: isDbusServiceUnavailable,
    });
  };
  const x = storeFor("github.com");
  const y = storeFor("ghe.corp");
  await Promise.all([
    x.exclusive(() => x.set("github.com:U_1", "tok_x")),
    y.exclusive(() => y.set("ghe.corp:U_2", "tok_y")),
    x.exclusive(() => x.set("github.com:U_3", "tok_x3")),
  ]);
  assert.equal(x.kind, "file");
  assert.equal(y.kind, "file");
  assert.equal(await x.get("github.com:U_1"), "tok_x");
  assert.equal(await x.get("github.com:U_3"), "tok_x3");
  assert.equal(await y.get("ghe.corp:U_2"), "tok_y");
  assert.equal(existsSync(join(dir, VAULT_FILE)), false);
  assert.equal(existsSync(keychainLockPath), false);
});

void test("activate('token', T) validates with a candidate lease while other requests keep the old lease", async (t) => {
  const tmp = tmpDir(t, "purr-act-lease-");
  const fallbackPath = join(tmp, "credentials.json");
  const fakeSecrets = createFakeBunSecrets();
  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });
  const settingsStore = createInMemorySettingsStore({ mode: "auto" });
  const fingerprints = createInMemoryFingerprintStore();
  fingerprints.set(fingerprint("old_gh_token"), {
    host: "github.com",
    userId: "U_old",
    login: "old_user",
  });

  let resolveViewer: ((v: Viewer) => void) | null = null;
  const viewerPromise = new Promise<Viewer>((resolve) => {
    resolveViewer = resolve;
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => "old_gh_token",
    fetchViewer: async (lease: Lease) => {
      if (lease.kind === "candidate") {
        assert.equal(lease.principal, null);
        assert.equal(lease.writable, false);
        assert.equal(account.isCurrent(lease), false, "candidate lease is never current");
        assert.equal(lease.authorize("https://api.github.com/graphql"), "new_personal_token");
        return viewerPromise;
      }
      return { id: "U_old", login: "old_user" };
    },
    fingerprints,
    settings: settingsStore,
    secrets: secretStore,
    now: () => 1_000,
  });

  await account.ready;
  assert.equal(account.state().kind, "signed-in");
  const oldLease = await account.lease();
  assert.equal(oldLease.principal?.login, "old_user");
  assert.equal(account.isCurrent(oldLease), true);

  // Start activate with candidate token
  const activatePromise = account.activate("token", "new_personal_token");

  // While activate is in flight (awaiting viewer query), concurrent requests still get old lease
  const concurrentLease = await account.lease();
  assert.equal(concurrentLease.principal?.login, "old_user");
  assert.equal(account.isCurrent(concurrentLease), true);
  assert.equal(account.isCurrent(oldLease), true);
  assert.equal(account.state().kind, "signed-in");
  assert.deepEqual(
    settingsStore.get().mode,
    { source: "gh" },
    "the legacy install migrated to its gh identity",
  );

  // Resolve viewer query for the candidate
  resolveViewer!({ id: "U_new", login: "new_user" });
  const { principal } = await activatePromise;

  assert.equal(principal.userId, "U_new");
  assert.equal(principal.login, "new_user");
  assert.equal(principal.host, "github.com");

  // Now old lease is no longer current
  assert.equal(account.isCurrent(oldLease), false);
  assert.equal(account.isCurrent(concurrentLease), false);

  // New state and lease reflect activation
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "token",
    principal,
  });
  assert.deepEqual(settingsStore.get().mode, { source: "token" });

  const newLease = await account.lease();
  assert.equal(newLease.principal?.login, "new_user");
  assert.equal(account.isCurrent(newLease), true);

  // Verify secret stored in keychain
  const storedToken = await secretStore.get("github.com:U_new");
  assert.equal(storedToken, "new_personal_token");
});

void test("activate: failure leaves the account untouched (state, generation, revision, stored secret)", async (t) => {
  const tmp = tmpDir(t, "purr-act-fail-");
  const fallbackPath = join(tmp, "credentials.json");
  const fakeSecrets = createFakeBunSecrets();
  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });
  const settingsStore = createInMemorySettingsStore({ mode: "auto" });
  const fingerprints = createInMemoryFingerprintStore();

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => "old_gh_token",
    fetchViewer: async (lease: Lease) => {
      if (lease.kind === "candidate") {
        throw new Error("401 Unauthorized candidate token");
      }
      return { id: "U_existing", login: "existing_user" };
    },
    fingerprints,
    settings: settingsStore,
    secrets: secretStore,
    now: () => 1_000,
  });

  await account.ready;
  const stateBefore = account.state();
  const genBefore = account.generation();
  const revBefore = account.revision();

  await assert.rejects(async () => {
    await account.activate("token", "bad_token");
  }, /401 Unauthorized/);

  assert.deepEqual(account.state(), stateBefore, "state untouched");
  assert.equal(account.generation(), genBefore, "generation untouched");
  assert.equal(account.revision(), revBefore, "revision untouched");
  assert.deepEqual(settingsStore.get().mode, "auto", "mode untouched");
  assert.equal(fakeSecrets.data.size, 0, "nothing stored in secrets");
});

void test("activate: Bun.secrets failure leaves account untouched and rethrows SecretStoreError", async (t) => {
  const tmp = tmpDir(t, "purr-act-sec-fail-");
  const fallbackPath = join(tmp, "credentials.json");
  const fakeSecrets = createFakeBunSecrets();
  fakeSecrets.failWith = new Error("Keychain locked");

  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });
  const settingsStore = createInMemorySettingsStore({ mode: "auto" });
  const fingerprints = createInMemoryFingerprintStore();

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => "old_gh_token",
    fetchViewer: async () => ({ id: "U_cand", login: "cand_user" }),
    fingerprints,
    settings: settingsStore,
    secrets: secretStore,
    now: () => 1_000,
  });

  await account.ready;
  const stateBefore = account.state();
  const genBefore = account.generation();
  const revBefore = account.revision();

  await assert.rejects(async () => {
    await account.activate("token", "token_value");
  }, SecretStoreError);

  assert.deepEqual(account.state(), stateBefore, "state untouched");
  assert.equal(account.generation(), genBefore, "generation untouched");
  assert.equal(account.revision(), revBefore, "revision untouched");
  assert.equal(existsSync(fallbackPath), false, "nothing written to fallback file");
  assert.equal(existsSync(join(tmp, VAULT_FILE)), false, "no vault entry written");
  assert.equal(fakeSecrets.data.size, 0, "no per-name keychain item written");
});

void test("activate() after a latched refusal calls the store (latch cleared)", async (t) => {
  const tmp = tmpDir(t, "purr-act-latch-");
  const fallbackPath = join(tmp, "credentials.json");
  const fakeSecrets = createFakeBunSecrets();
  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });
  const settingsStore = createInMemorySettingsStore({
    mode: { source: "token" },
    activeUserId: "U_init",
  });
  const fingerprints = createInMemoryFingerprintStore();

  // Make the first Bun.secrets call fail so the refusal latch engages
  fakeSecrets.failWith = new Error("User denied keychain access");

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_new", login: "new_user" }),
    fingerprints,
    settings: settingsStore,
    secrets: secretStore,
    now: () => 1_000,
  });
  await account.ready;

  // Boot read failed and latched
  const bootState = account.state();
  assert.equal(bootState.kind, "signed-out");
  assert.equal(bootState.reason, "keychain");
  assert.equal(fakeSecrets.calls.length, 1);

  // Directly calling secretStore.get throws SecretStoreError WITHOUT calling fakeSecrets
  await assert.rejects(secretStore.get("github.com:U_init"), SecretStoreError);
  assert.equal(fakeSecrets.calls.length, 1);

  // Now user-initiated activate() occurs; Bun.secrets now works
  fakeSecrets.failWith = undefined;
  await account.activate("token", "activated_pat");

  // activate called secretStore.allowAgain() at start, so store call succeeded
  const activeState = account.state();
  assert.equal(activeState.kind, "signed-in");
  assert.equal(activeState.source, "token");
  assert.ok(fakeSecrets.calls.length > 1, "Bun.secrets was called because latch was cleared");
});

void test("signOut() → signed-out(user) and startup does not pick gh until useGh()", async (t) => {
  const tmp = tmpDir(t, "purr-signout-");
  const settingsFile = join(tmp, "settings.json");
  const settingsStore1 = fileSettingsStore(settingsFile);
  const fakeSecrets = createFakeBunSecrets();
  const fallbackPath = join(tmp, "credentials.json");
  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });
  const fingerprints = createInMemoryFingerprintStore();

  const account1 = createAccount({
    host: "github.com",
    readGhToken: async () => "gh_user_token",
    fetchViewer: async () => ({ id: "U_alice", login: "alice" }),
    fingerprints,
    settings: settingsStore1,
    secrets: secretStore,
    now: () => 1_000,
  });

  await account1.ready;
  await account1.activate("token", "alice_token");
  assert.equal(account1.state().kind, "signed-in");
  assert.equal(await secretStore.get("github.com:U_alice"), "alice_token");

  // Call signOut()
  await account1.signOut();
  assert.deepEqual(account1.state(), { kind: "signed-out", reason: "user" });
  assert.equal(settingsStore1.get().mode, "signed-out");
  assert.equal(await secretStore.get("github.com:U_alice"), null, "purr credential deleted");

  // Startup 2: new account pointing to same settings file
  const settingsStore2 = fileSettingsStore(settingsFile);
  let ghReadCount = 0;
  const account2 = createAccount({
    host: "github.com",
    readGhToken: async () => {
      ghReadCount++;
      return "gh_user_token";
    },
    fetchViewer: async () => ({ id: "U_alice", login: "alice" }),
    fingerprints,
    settings: settingsStore2,
    secrets: secretStore,
    now: () => 2_000,
  });

  await account2.ready;
  assert.equal(ghReadCount, 0, "boot reads nothing from gh after a sign-out");
  assert.deepEqual(account2.state(), { kind: "signed-out", reason: "user" });
  assert.equal(settingsStore2.get().mode, "signed-out");
  await assert.rejects(async () => {
    await account2.lease();
  }, SignedOutError);

  // Now explicitly call useGh()
  const { principal: ghPrincipal } = await account2.useGh(null);
  assert.equal(ghPrincipal.login, "alice");
  assert.deepEqual(account2.state(), {
    kind: "signed-in",
    source: "gh",
    principal: ghPrincipal,
  });
  assert.deepEqual(settingsStore2.get().mode, { source: "gh" });

  // Startup 3: startup now honors gh
  const settingsStore3 = fileSettingsStore(settingsFile);
  const account3 = createAccount({
    host: "github.com",
    readGhToken: async () => "gh_user_token",
    fetchViewer: async () => ({ id: "U_alice", login: "alice" }),
    fingerprints,
    settings: settingsStore3,
    secrets: secretStore,
    now: () => 3_000,
  });

  await account3.ready;
  assert.equal(account3.state().kind, "signed-in");
  assert.deepEqual(settingsStore3.get().mode, { source: "gh" });
});

void test("secret service unavailable → file store mode 0600, credentialStorage:'file'", async (t) => {
  const origUmask = process.umask(0o022);
  t.after(() => void process.umask(origUmask));

  const tmp = tmpDir(t, "purr-svc-unavail-");
  const fallbackPath = join(tmp, "credentials.json");
  const fakeSecrets = createFakeBunSecrets();
  fakeSecrets.failWith = new Error("Cannot autolaunch D-Bus without X11 $DISPLAY");

  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: isDbusServiceUnavailable,
  });
  const settingsStore = createInMemorySettingsStore({ mode: "auto" });
  const fingerprints = createInMemoryFingerprintStore();

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_bob", login: "bob" }),
    fingerprints,
    settings: settingsStore,
    secrets: secretStore,
    now: () => 1_000,
  });

  await account.ready;
  assert.equal(account.credentialStorage(), null);

  await account.activate("token", "bob_secret_token");
  assert.equal(account.credentialStorage(), "file");
  assert.equal(secretStore.kind, "file");

  assert.equal(existsSync(fallbackPath), true);
  assert.equal(statSync(fallbackPath).mode & 0o777, 0o600);
});

void test("useGh() when readGhToken returns null throws SignedOutError without changing account", async () => {
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_none", login: "none" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000,
  });

  await account.ready;
  assert.equal(account.state().kind, "signed-out");

  await assert.rejects(async () => {
    await account.useGh(null);
  }, SignedOutError);

  assert.equal(account.state().kind, "signed-out");
});

void test("GET /api/auth exposes credentialStorage across keychain, file, gh, and signed-out states", async (t) => {
  // Test A: Keychain storage
  const fakeSecretsKeychain = createFakeBunSecrets();
  const fallbackPathA = join(tmpDir(t, "purr-auth-route-kc-"), "credentials.json");
  const secretStoreKeychain = createSecretStore({
    secrets: fakeSecretsKeychain,
    fallbackPath: fallbackPathA,
    keychainLockPath: `${fallbackPathA}.kc.lock`,
    isServiceUnavailable: () => false,
  });

  const ghA = fakeGitHub(t, { secrets: secretStoreKeychain });
  const serverA = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: ghA.github,
    connectivity: ghA.connectivity,
  });
  t.after(() => void serverA.close());
  const addrA = serverA.address();
  assert.ok(addrA && typeof addrA !== "string");
  const baseA = `http://127.0.0.1:${addrA.port}`;

  // 1. Signed-in via gh -> credentialStorage: null
  let res = await fetch(`${baseA}/api/auth`);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  let body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.source, "gh");
  assert.equal(body.credentialStorage, null);

  // 2. Activate token with keychain -> credentialStorage: "keychain"
  await ghA.account.activate("token", "tok_user_keychain");

  res = await fetch(`${baseA}/api/auth`);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.source, "token");
  assert.equal(body.credentialStorage, "keychain");

  // 3. Sign out -> credentialStorage: null
  await ghA.account.signOut();
  res = await fetch(`${baseA}/api/auth`);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.state, "signed-out");
  assert.equal(body.credentialStorage, null);

  // Test B: Fallback file storage
  const fakeSecretsFile = createFakeBunSecrets();
  fakeSecretsFile.failWith = new Error("Cannot autolaunch D-Bus without X11 $DISPLAY");
  const fallbackPathB = join(tmpDir(t, "purr-auth-route-file-"), "credentials.json");
  const secretStoreFile = createSecretStore({
    secrets: fakeSecretsFile,
    fallbackPath: fallbackPathB,
    keychainLockPath: `${fallbackPathB}.kc.lock`,
    isServiceUnavailable: isDbusServiceUnavailable,
  });

  const ghB = fakeGitHub(t, { secrets: secretStoreFile });
  const serverB = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: ghB.github,
    connectivity: ghB.connectivity,
  });
  t.after(() => void serverB.close());
  const addrB = serverB.address();
  assert.ok(addrB && typeof addrB !== "string");
  const baseB = `http://127.0.0.1:${addrB.port}`;

  // Activate token with fallback file -> credentialStorage: "file"
  await ghB.account.activate("token", "tok_user_file");
  res = await fetch(`${baseB}/api/auth`);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.source, "token");
  assert.equal(body.credentialStorage, "file");
});

void test("SecretStore handles multi-key storage and deletion with fallback file", async (t) => {
  const tmp = tmpDir(t, "purr-multikey-");
  const fallbackPath = join(tmp, "credentials.json");
  const fakeSecrets = createFakeBunSecrets();
  fakeSecrets.failWith = new Error("No secret service on platform (D-Bus)");

  const store = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => true,
  });

  await store.exclusive(async () => {
    await store.set("github.com:U_1", "tok1");
    await store.set("github.com:U_2", "tok2");
    await store.set("ghe.corp:U_3", "tok3");
  });

  assert.equal(await store.get("github.com:U_1"), "tok1");
  assert.equal(await store.get("github.com:U_2"), "tok2");
  assert.equal(await store.get("ghe.corp:U_3"), "tok3");
  assert.equal(await store.get("github.com:U_4"), null);

  await store.delete("github.com:U_2");
  assert.equal(await store.get("github.com:U_2"), null);
  assert.equal(await store.get("github.com:U_1"), "tok1");
  assert.equal(await store.get("ghe.corp:U_3"), "tok3");
});

void test("defaultIsServiceUnavailable classifies truly unavailable vs auth/locked errors", () => {
  // Truly unavailable:
  assert.equal(
    defaultIsServiceUnavailable(new Error("Cannot autolaunch D-Bus without X11 $DISPLAY")),
    true,
  );
  assert.equal(
    defaultIsServiceUnavailable(
      new Error("The name org.freedesktop.secrets was not provided by any .service files"),
    ),
    true,
  );
  assert.equal(
    defaultIsServiceUnavailable(new Error("No secret service on platform (D-Bus)")),
    true,
  );
  assert.equal(defaultIsServiceUnavailable(new Error("libsecret not present on system")), true);
  assert.equal(defaultIsServiceUnavailable(new Error("libsecret missing")), true);
  assert.equal(defaultIsServiceUnavailable(new Error("Cannot load libsecret library")), true);

  // NOT unavailable (locked, denied, auth failed, or missing collection path):
  assert.equal(
    defaultIsServiceUnavailable(
      new Error("The user name or passphrase you entered is not correct"),
    ),
    false,
  );
  assert.equal(defaultIsServiceUnavailable(new Error("User interaction is not allowed")), false);
  assert.equal(defaultIsServiceUnavailable(new Error("Cannot unlock collection")), false);
  assert.equal(defaultIsServiceUnavailable(new Error("Access denied")), false);
  assert.equal(defaultIsServiceUnavailable(new Error("User denied keychain access")), false);
  assert.equal(defaultIsServiceUnavailable(new Error("Keychain is locked")), false);
  assert.equal(defaultIsServiceUnavailable(new Error("Operation canceled")), false);
  assert.equal(defaultIsServiceUnavailable("not an error"), false);

  // N4(a): coded error with platform error code must still be classified as NOT unavailable if locked
  const lockedCodedError = Object.assign(new Error("Keychain is locked"), {
    code: "ERR_SECRETS_PLATFORM_ERROR",
  });
  assert.equal(defaultIsServiceUnavailable(lockedCodedError), false);

  // N6: libsecret collection path error must NOT be classified as unavailable
  const libsecretPathError = new Error(
    "libsecret: Object does not exist at path /org/freedesktop/secrets/collection/login",
  );
  assert.equal(defaultIsServiceUnavailable(libsecretPathError), false);
  assert.equal(defaultIsServiceUnavailable(new Error("libsecret: Cannot open collection")), false);
});

void test("persisted mode {source: 'token'} does not fall back to gh after TTL: unverified offline startup", async (t) => {
  const tmp = tmpDir(t, "purr-c1-unverified-");
  const settingsFile = join(tmp, "settings.json");
  const settingsStore = fileSettingsStore(settingsFile);
  settingsStore.set({ mode: { source: "token" }, activeUserId: "U_offline" });

  const fakeSecrets = createFakeBunSecrets();
  fakeSecrets.data.set("purr:github.com:U_offline", "purr_token_offline");
  const fallbackPath = join(tmp, "credentials.json");
  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
    io: POSIX_STORAGE,
  });

  let currentTime = 1_000;
  let ghReadCount = 0;
  const account = createAccount({
    host: "github.com",
    readGhToken: async () => {
      ghReadCount++;
      return "gh_token_should_never_be_picked";
    },
    fetchViewer: async () => {
      throw new Error("Network error: offline");
    },
    fingerprints: createInMemoryFingerprintStore(),
    settings: settingsStore,
    secrets: secretStore,
    now: () => currentTime,
    ttlMs: 60_000,
  });

  await account.ready;
  assert.deepEqual(account.state(), { kind: "unverified", source: "token" });
  assert.deepEqual(settingsStore.get().mode, { source: "token" });
  assert.equal(
    fakeSecrets.data.has("purr:github.com:U_offline"),
    false,
    "boot moved the legacy item into the vault",
  );
  assert.equal(existsSync(join(tmp, VAULT_FILE)), true);

  // Advance time past TTL
  currentTime += 70_000;

  // lease() triggers TTL check — under { source: "token" }, it MUST NOT adopt gh
  const lease = await account.lease();
  assert.deepEqual(account.state(), { kind: "unverified", source: "token" });
  assert.deepEqual(settingsStore.get().mode, { source: "token" });
  assert.equal(
    lease.authorize("https://api.github.com/graphql"),
    "purr_token_offline",
    "must return the purr token, never the gh token",
  );
  assert.equal(ghReadCount, 0, "a token identity never reads gh, at boot or on TTL");
});

void test("persisted mode {source: 'token'} does not fall back to gh after TTL: token 401 rejected", async (t) => {
  const tmp = tmpDir(t, "purr-c1-rejected-");
  const settingsFile = join(tmp, "settings.json");
  const settingsStore = fileSettingsStore(settingsFile);
  const fakeSecrets = createFakeBunSecrets();
  const fallbackPath = join(tmp, "credentials.json");
  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });

  let currentTime = 1_000;
  let ghReadCount = 0;
  const account = createAccount({
    host: "github.com",
    readGhToken: async () => {
      ghReadCount++;
      return "gh_token_should_never_be_picked";
    },
    fetchViewer: async () => ({ id: "U_alice", login: "alice" }),
    fingerprints: createInMemoryFingerprintStore(),
    settings: settingsStore,
    secrets: secretStore,
    now: () => currentTime,
    ttlMs: 60_000,
  });

  await account.ready;
  await account.activate("token", "alice_purr_token");
  assert.equal(account.state().kind, "signed-in");

  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "alice_purr_token");

  // Report 401 Unauthorized on the current lease
  await account.reportUnauthorized(lease, fingerprint("alice_purr_token"));
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "rejected" });
  assert.deepEqual(settingsStore.get().mode, { source: "token" });

  // Advance time past TTL
  currentTime += 70_000;

  // lease() triggers TTL check — under { source: "token" }, it MUST NOT adopt gh
  await assert.rejects(async () => {
    await account.lease();
  }, SignedOutError);

  assert.deepEqual(account.state(), { kind: "signed-out", reason: "rejected" });
  assert.deepEqual(settingsStore.get().mode, { source: "token" });
  assert.equal(ghReadCount, 0, "a token identity never reads gh, at boot or on TTL");
});

void test("activate race: signOut during activate aborts activation with AccountChangedError and stores nothing", async (t) => {
  const tmp = tmpDir(t, "purr-race-signout-");
  const fakeSecrets = createFakeBunSecrets();
  const fallbackPath = join(tmp, "credentials.json");
  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });
  const settingsStore = createInMemorySettingsStore({ mode: "auto" });
  const fingerprints = createInMemoryFingerprintStore();
  fingerprints.set(fingerprint("old_gh_token"), {
    host: "github.com",
    userId: "U_old",
    login: "old_user",
  });

  let resolveViewer: ((v: Viewer) => void) | null = null;
  const viewerPromise = new Promise<Viewer>((resolve) => {
    resolveViewer = resolve;
  });

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => "old_gh_token",
    fetchViewer: async (lease: Lease) => {
      if (lease.kind === "candidate") {
        return viewerPromise;
      }
      return { id: "U_old", login: "old_user" };
    },
    fingerprints,
    settings: settingsStore,
    secrets: secretStore,
    now: () => 1_000,
  });

  await account.ready;

  // Start activate with candidate token
  const activatePromise = account.activate("token", "candidate_token_stale");

  // While activate is awaiting viewer, signOut runs
  await account.signOut();
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "user" });
  assert.equal(settingsStore.get().mode, "signed-out");

  // Now viewer query resolves
  resolveViewer!({ id: "U_cand", login: "cand_user" });

  // activate must reject with AccountChangedError
  await assert.rejects(async () => {
    await activatePromise;
  }, AccountChangedError);

  // Candidate secret must NOT be stored
  assert.equal(await secretStore.get("github.com:U_cand"), null);
  // Account must remain signed-out
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "user" });
  assert.equal(settingsStore.get().mode, "signed-out");
});

void test("activate race: two concurrent activates resolve sequentially and second aborts with AccountChangedError", async (t) => {
  const tmp = tmpDir(t, "purr-race-concurrent-");
  const fakeSecrets = createFakeBunSecrets();
  const fallbackPath = join(tmp, "credentials.json");
  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });
  const settingsStore = createInMemorySettingsStore({ mode: "auto" });
  const fingerprints = createInMemoryFingerprintStore();

  let resolveViewerA: ((v: Viewer) => void) | null = null;
  const viewerPromiseA = new Promise<Viewer>((resolve) => {
    resolveViewerA = resolve;
  });

  let resolveViewerB: ((v: Viewer) => void) | null = null;
  const viewerPromiseB = new Promise<Viewer>((resolve) => {
    resolveViewerB = resolve;
  });

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async (lease: Lease) => {
      const auth = lease.authorize("https://api.github.com/graphql");
      if (auth === "token_A") return viewerPromiseA;
      if (auth === "token_B") return viewerPromiseB;
      throw new Error("unexpected lease");
    },
    fingerprints,
    settings: settingsStore,
    secrets: secretStore,
    now: () => 1_000,
  });

  await account.ready;

  // Both start with candidateGen = 1
  const actA = account.activate("token", "token_A");
  const actB = account.activate("token", "token_B");

  // Resolve A first -> generation bumps to 2
  resolveViewerA!({ id: "U_A", login: "user_A" });
  const { principal: princA } = await actA;
  assert.equal(princA.login, "user_A");
  assert.equal(await secretStore.get("github.com:U_A"), "token_A");

  // Now resolve B -> B captures generation 1, which is now stale!
  resolveViewerB!({ id: "U_B", login: "user_B" });
  await assert.rejects(async () => {
    await actB;
  }, AccountChangedError);

  // B's secret was NOT stored
  assert.equal(await secretStore.get("github.com:U_B"), null);
  // Account remains signed-in as A
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "token",
    principal: princA,
  });
});

void test("activate race: a gh TTL mismatch during activate aborts activation with AccountChangedError", async (t) => {
  const tmp = tmpDir(t, "purr-race-ttl-");
  const fakeSecrets = createFakeBunSecrets();
  const fallbackPath = join(tmp, "credentials.json");
  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });
  const settingsStore = createInMemorySettingsStore({ mode: "auto" });
  const fingerprints = createInMemoryFingerprintStore();

  let resolveViewerCand: ((v: Viewer) => void) | null = null;
  const viewerPromiseCand = new Promise<Viewer>((resolve) => {
    resolveViewerCand = resolve;
  });

  let currentTime = 1_000;
  let ghToken = "gh_token_1";

  fingerprints.set(fingerprint("gh_token_1"), {
    host: "github.com",
    userId: "U_gh1",
    login: "gh1",
  });
  fingerprints.set(fingerprint("gh_token_2"), {
    host: "github.com",
    userId: "U_gh2",
    login: "gh2",
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => ghToken,
    fetchViewer: async (lease: Lease) => {
      if (lease.kind === "candidate") {
        return viewerPromiseCand;
      }
      return { id: "U_gh1", login: "gh1" };
    },
    fingerprints,
    settings: settingsStore,
    secrets: secretStore,
    now: () => currentTime,
    ttlMs: 60_000,
  });

  await account.ready;
  assert.equal(account.state().kind, "signed-in");

  // Start activate with candidate token
  const activatePromise = account.activate("token", "cand_token");

  // Advance time past TTL and gh token rotates to gh_token_2
  currentTime += 70_000;
  ghToken = "gh_token_2";

  // lease() triggers TTL check: gh now answers for another user → mismatch, generation bumps
  await assert.rejects(account.lease(), SignedOutError);

  // Now resolve candidate viewer
  resolveViewerCand!({ id: "U_cand", login: "cand_user" });

  // activate must reject with AccountChangedError
  await assert.rejects(async () => {
    await activatePromise;
  }, AccountChangedError);

  // Candidate secret must NOT be stored
  assert.equal(await secretStore.get("github.com:U_cand"), null);
  // Account remains signed out with the mismatch
  const finalState = account.state();
  assert.equal(finalState.kind === "signed-out" && finalState.reason, "mismatch");
});

void test("createSecretStore falls back to file store when Bun.secrets is absent without TypeError", async (t) => {
  const tmp = tmpDir(t, "purr-sec-absent-");
  const fallbackPath = join(tmp, "credentials.json");

  const store = createSecretStore({
    secrets: null,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });

  assert.equal(store.kind, "file");
  await store.set("github.com:U_absent", "absent_val");
  assert.equal(await store.get("github.com:U_absent"), "absent_val");
  await store.delete("github.com:U_absent");
  assert.equal(await store.get("github.com:U_absent"), null);
});

void test("storageRoot state path for github.com matches stateDir exactly (zero data loss)", () => {
  assert.equal(
    join(storageRoot("state", "github.com"), "fingerprints.json"),
    join(stateDir(), "fingerprints.json"),
  );
});

void test("saveFallback and fileSettingsStore remove temp file if renameSync fails", async (t) => {
  const tmp = tmpDir(t, "purr-rename-fail-");
  // Point to a directory as the destination file so renameSync throws EISDIR / EPERM
  const destDir = join(tmp, "cant-overwrite-dir");
  mkdirSync(destDir, { recursive: true });

  const store = createSecretStore({
    secrets: null,
    fallbackPath: destDir,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });

  await assert.rejects(async () => {
    await store.set("k", "v");
  });

  const settingsStore = fileSettingsStore(destDir);
  assert.throws(() => {
    settingsStore.set({ mode: "signed-out" });
  });

  // Verify no leftover .tmp-* files remain in tmp
  const files = readdirSync(tmp);
  const tmpFiles = files.filter((f) => f.startsWith(".tmp-"));
  assert.equal(tmpFiles.length, 0, "temporary file must be removed on rename failure");
});

void test("activate: settingsStore.set error deletes just-stored secret and leaves account unchanged", async (t) => {
  const tmp = tmpDir(t, "purr-act-set-fail-");
  const fallbackPath = join(tmp, "credentials.json");
  const fakeSecrets = createFakeBunSecrets();
  const secretStore = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath: join(tmp, "credentials.lock"),
    isServiceUnavailable: () => false,
  });

  const throwingSettings: SettingsStore = {
    get: () => ({ mode: "auto" }),
    read: () => ({ kind: "ok", data: { mode: "auto" } }),
    set: () => {
      throw new Error("Disk full or settings write error");
    },
  };
  const fingerprints = createInMemoryFingerprintStore();

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_fail", login: "fail_user" }),
    fingerprints,
    settings: throwingSettings,
    secrets: secretStore,
    now: () => 1_000,
  });

  await account.ready;
  const stateBefore = account.state();
  const genBefore = account.generation();

  await assert.rejects(async () => {
    await account.activate("token", "my_token_should_be_deleted");
  }, /Disk full/);

  // The secret must NOT be stored
  assert.equal(await secretStore.get("github.com:U_fail"), null);
  // Account state and generation must be untouched
  assert.deepEqual(account.state(), stateBefore);
  assert.equal(account.generation(), genBefore);
});

void test("useGh race: signOut during useGh aborts with AccountChangedError and leaves account signed-out", async () => {
  const settingsStore = createInMemorySettingsStore({ mode: "auto" });
  const fingerprints = createInMemoryFingerprintStore();
  fingerprints.set(fingerprint("gh_user_token"), {
    host: "github.com",
    userId: "U_init",
    login: "init_user",
  });

  let resolveViewer: ((v: Viewer) => void) | null = null;
  const viewerPromise = new Promise<Viewer>((resolve) => {
    resolveViewer = resolve;
  });

  let isInitial = true;
  const account = createAccount({
    host: "github.com",
    readGhToken: async () => "gh_user_token",
    fetchViewer: async (lease: Lease) => {
      if (lease.kind === "candidate" && !isInitial) {
        return viewerPromise;
      }
      return { id: "U_init", login: "init_user" };
    },
    fingerprints,
    settings: settingsStore,
    now: () => 1_000,
  });

  await account.ready;
  isInitial = false;

  // Start useGh
  const useGhPromise = account.useGh(null);

  // While useGh is awaiting viewer, signOut runs
  await account.signOut();
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "user" });
  assert.equal(settingsStore.get().mode, "signed-out");

  // Now viewer query resolves
  resolveViewer!({ id: "U_gh", login: "gh_user" });

  // useGh must reject with AccountChangedError
  await assert.rejects(async () => {
    await useGhPromise;
  }, AccountChangedError);

  // Account remains signed out
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "user" });
  assert.equal(settingsStore.get().mode, "signed-out");
});

void test("createSecretStore.exclusive locks credentials.lock for both kinds and userStateDir ignores PURR_STATE_DIR", async (t) => {
  const tmp = tmpDir(t, "purr-sec-excl-");
  const fallbackPath = join(tmp, "state", "credentials.json");
  const keychainLockPath = join(tmp, "user-state", "credentials.lock");
  const fakeSecrets = createFakeBunSecrets();

  const store = createSecretStore({
    secrets: fakeSecrets,
    fallbackPath,
    keychainLockPath,
    isServiceUnavailable: isDbusServiceUnavailable,
  });

  assert.equal(store.kind, "keychain");
  await store.exclusive(async () => {
    assert.equal(existsSync(keychainLockPath), true, "keychain store must hold keychainLockPath");
    assert.equal(existsSync(`${fallbackPath}.lock`), false);
  });
  assert.equal(existsSync(keychainLockPath), false, "keychainLockPath released after exclusive");

  // Flip store kind to "file" at runtime
  fakeSecrets.failWith = new Error("Cannot autolaunch D-Bus without X11 $DISPLAY");
  await store.exclusive(() => store.set("github.com:U_flip", "tok"));
  assert.equal(store.kind, "file");

  await store.exclusive(async () => {
    assert.equal(existsSync(keychainLockPath), true, "file store must hold keychainLockPath too");
    assert.equal(existsSync(`${fallbackPath}.lock`), false, "no per-host lock any more");
  });
  assert.equal(existsSync(keychainLockPath), false, "keychainLockPath released after exclusive");

  // userStateDir ignores PURR_STATE_DIR while stateDir delegates when PURR_STATE_DIR is unset
  const prevStateDir = process.env.PURR_STATE_DIR;
  const prevXdg = process.env.XDG_STATE_HOME;
  t.after(() => {
    if (prevStateDir === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prevStateDir;
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
  });

  const customXdg = join(tmp, "custom-xdg");
  process.env.XDG_STATE_HOME = customXdg;
  process.env.PURR_STATE_DIR = join(tmp, "override-state");
  assert.equal(userStateDir(), join(customXdg, "purr"));
  assert.equal(stateDir(), join(tmp, "override-state"));

  delete process.env.PURR_STATE_DIR;
  assert.equal(stateDir(), userStateDir());
});
