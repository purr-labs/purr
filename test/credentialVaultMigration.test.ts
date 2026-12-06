import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import {
  createFakeBunSecrets,
  keychainCalls,
  POSIX_STORAGE,
  rekeyVault,
  vaultKeyItemOf,
  type FakeBunSecrets,
} from "./helpers/fakeBunSecrets.ts";
import { createVaultStore, type VaultStore, type VaultStoreIo } from "../src/account/vaultStore.ts";
import { createSecretStore, SecretStoreError } from "../src/account/secrets.ts";
import {
  acquireFileLockHandle,
  type AcquireFileLockOptions,
} from "../src/account/credentialLock.ts";
import {
  VAULT_FILE,
  decodeVault,
  emptyVault,
  encodeVault,
  generateKeyId,
  generateVaultKey,
  parseVaultKey,
  vaultKeyItem,
  vaultKeyScope,
  type VaultPayload,
} from "../src/account/vault.ts";

const isDbus = (e: unknown): boolean => e instanceof Error && e.message.includes("D-Bus");
const DENIED = (): Error => new Error("User denied keychain access");
const U1 = "github.com:U_1";
const U2 = "github.com:U_2";
const U7 = "github.com:U_7";
const OTHER_HOST = "ghe.example.com:U_9";

/** One state root and its shared keychain `data`; each `fake()` is "a process". */
const migrationRoot = (t: TestContext) => {
  const root = tmpDir(t, "purr-vault-migration-");
  const data = new Map<string, string>();
  const vaultPath = join(root, VAULT_FILE);
  const lockPath = join(root, "credentials.lock");
  const fallbackPath = join(root, "github.com", "credentials.json");
  const keyName = vaultKeyScope(vaultPath);
  const fake = (): FakeBunSecrets => createFakeBunSecrets({ data });
  const store = (
    secrets: FakeBunSecrets,
    opts?: { io?: VaultStoreIo; lockOptions?: AcquireFileLockOptions },
  ): VaultStore =>
    createVaultStore({
      secrets,
      vaultPath,
      lockPath,
      fallbackPath,
      isServiceUnavailable: isDbus,
      io: { ...POSIX_STORAGE, ...opts?.io },
      lockOptions: opts?.lockOptions,
    });
  const legacy = (name: string): string | undefined => data.get(`purr:${name}`);
  const seedLegacy = (name: string, value: string): void => void data.set(`purr:${name}`, value);
  /** The key item the vault on disk names. */
  const item = (): string => vaultKeyItemOf(vaultPath);
  /** Writes a vault directly, as an earlier run would have left it (POSIX semantics). */
  const writePayload = (payload: VaultPayload): void => {
    const keyId = generateKeyId();
    const raw = generateVaultKey();
    data.set(`purr:${vaultKeyItem(keyName, keyId)}`, raw);
    const key = parseVaultKey(raw);
    assert.ok(key);
    writeFileSync(vaultPath, encodeVault(key, keyId, payload, payload.owed.length > 0), {
      mode: 0o600,
    });
  };
  const payload = (): VaultPayload => {
    const key = parseVaultKey(data.get(`purr:${item()}`) ?? null);
    assert.ok(key);
    const decoded = decodeVault(key, readFileSync(vaultPath, "utf8"));
    assert.equal(decoded.kind, "ok");
    return decoded.kind === "ok" ? decoded.payload : emptyVault();
  };
  const vaultBytes = (): string | null =>
    existsSync(vaultPath) ? readFileSync(vaultPath, "utf8") : null;
  return {
    root,
    data,
    vaultPath,
    lockPath,
    fallbackPath,
    keyName,
    item,
    fake,
    store,
    legacy,
    seedLegacy,
    writePayload,
    payload,
    vaultBytes,
  };
};

const onlyLegacyCalls = (fake: FakeBunSecrets, keyName: string): string[] =>
  keychainCalls(fake).filter((c) => !c.includes(`${keyName}/`));

// The boot run

void test("migration: no candidates and no vault opens nothing", async (t) => {
  const r = migrationRoot(t);
  const fake = r.fake();
  await r.store(fake).migrateLegacy(() => []);
  assert.deepEqual(fake.calls, []);
});

void test("migration: no candidates beside a vault that owes nothing opens nothing", async (t) => {
  const r = migrationRoot(t);
  r.writePayload({ entries: { [OTHER_HOST]: "x" }, migrated: [OTHER_HOST], owed: [] });
  const fake = r.fake();
  await r.store(fake).migrateLegacy(() => []);
  assert.deepEqual(fake.calls, [], "a gh-only host makes no keychain call");
});

void test("migration: no candidates beside a vault that owes a delete cleans up", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U7, "old");
  r.writePayload({ entries: {}, migrated: [U7], owed: [U7] });
  await r.store(r.fake()).migrateLegacy(() => []);
  assert.equal(r.legacy(U7), undefined, "the legacy item is deleted");
  assert.deepEqual(r.payload(), { entries: {}, migrated: [U7], owed: [] });
  assert.equal(decodeVault(null, r.vaultBytes() ?? "").kind, "needs-key");
  assert.deepEqual(decodeVault(null, r.vaultBytes() ?? ""), {
    kind: "needs-key",
    keyId: vaultKeyItemOf(r.vaultPath).split("/").at(-1),
    cleanup: false,
  });
});

void test("migration: a legacy item is moved, durably published, read back, then deleted in the same run", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const events: string[] = [];
  const fake = r.fake();
  const store = r.store(fake, {
    io: {
      renameSync: (from, to) => {
        if (to === r.vaultPath) events.push("vault write");
        renameSync(from, to);
      },
    },
  });
  const realGet = fake.get.bind(fake);
  const realDelete = fake.delete.bind(fake);
  fake.get = async (o) => {
    if (o.name === U1) events.push("legacy get");
    return realGet(o);
  };
  fake.delete = async (o) => {
    if (o.name === U1) events.push("legacy delete");
    return realDelete(o);
  };
  await store.migrateLegacy(() => [U1]);
  assert.deepEqual(events.slice(0, 3), ["legacy get", "vault write", "legacy delete"]);
  assert.equal(r.legacy(U1), undefined);
  assert.deepEqual(r.payload(), { entries: { [U1]: "cred-1" }, migrated: [U1], owed: [] });
  assert.equal(await store.get(U1), "cred-1");
});

void test("migration: no delete when the directory fsync fails; the next launch deletes", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const store = r.store(r.fake(), {
    io: {
      syncDirectory: () => {
        throw new Error("EIO");
      },
    },
  });
  await store.migrateLegacy(() => [U1]);
  assert.equal(r.legacy(U1), "cred-1", "the legacy item is kept");
  assert.deepEqual(r.payload().owed, [U1]);
  assert.equal(await store.get(U1), "cred-1");

  await r.store(r.fake()).migrateLegacy(() => [U1]);
  assert.equal(r.legacy(U1), undefined);
  assert.deepEqual(r.payload(), { entries: { [U1]: "cred-1" }, migrated: [U1], owed: [] });
});

void test("migration: no delete when the read-back differs after a successful publish", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  let armed = false;
  let spoiled = false;
  const store = r.store(r.fake(), {
    io: {
      renameSync: (from, to) => {
        renameSync(from, to);
        if (to === r.vaultPath && !spoiled) armed = true;
      },
      readFileSync: (path) => {
        const real = readFileSync(path, "utf8");
        if (armed && path === r.vaultPath) {
          armed = false;
          spoiled = true;
          return encodeVault(
            parseVaultKey(generateVaultKey()) ?? Buffer.alloc(32),
            generateKeyId(),
            emptyVault(),
          );
        }
        return real;
      },
    },
  });
  await store.migrateLegacy(() => [U1]);
  assert.equal(spoiled, true);
  assert.equal(r.legacy(U1), "cred-1", "the legacy item is kept");
  assert.deepEqual(r.payload().owed, [U1]);
});

void test("migration: an absent legacy item is recorded and never read again", async (t) => {
  const r = migrationRoot(t);
  r.writePayload({ entries: {}, migrated: [], owed: [] });
  const fake = r.fake();
  await r.store(fake).migrateLegacy(() => [U1]);
  assert.deepEqual(onlyLegacyCalls(fake, r.keyName), [`get ${U1}`]);
  assert.deepEqual(r.payload(), { entries: {}, migrated: [U1], owed: [] });

  const later = r.fake();
  const laterStore = r.store(later);
  await laterStore.migrateLegacy(() => [U1]);
  assert.equal(await laterStore.get(U1), null);
  assert.deepEqual(keychainCalls(later), [`get ${r.item()}`], "only the key is read");
});

void test("migration: a name this build wrote is never imported over", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "old");
  const store = r.store(r.fake());
  await store.exclusive(() => store.set(U1, "new"));
  const fake = r.fake();
  await r.store(fake).migrateLegacy(() => [U1]);
  assert.deepEqual(onlyLegacyCalls(fake, r.keyName), [], "never read");
  assert.equal(r.payload().entries[U1], "new");
});

// On Windows

void test("migration: on Windows a moved item is kept until the name is removed", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const win = { io: { platform: "win32" as const } };
  const fake = r.fake();
  const store = r.store(fake, win);
  await store.migrateLegacy(() => [U1]);
  assert.equal(r.legacy(U1), "cred-1");
  assert.deepEqual(r.payload(), { entries: { [U1]: "cred-1" }, migrated: [U1], owed: [U1] });
  assert.equal(keychainCalls(fake).includes(`delete ${U1}`), false);

  // A later boot neither reads nor deletes it, and a host with no candidates opens nothing.
  const later = r.fake();
  await r.store(later, win).migrateLegacy(() => [U1]);
  assert.deepEqual(keychainCalls(later), [`get ${r.item()}`]);
  const ghOnly = r.fake();
  await r.store(ghOnly, win).migrateLegacy(() => []);
  assert.deepEqual(ghOnly.calls, []);

  // Signing out removes the entry, and with it the kept legacy copy.
  await store.exclusive(() => store.delete(U1));
  assert.equal(r.legacy(U1), undefined, "the legacy credential is gone");
  assert.deepEqual(r.payload(), { entries: {}, migrated: [U1], owed: [] });
});

// A run that cannot complete

void test("migration: a refused vault-key read fails reads, and Try again finishes the run", async (t) => {
  const r = migrationRoot(t);
  r.writePayload({ entries: { [OTHER_HOST]: "x" }, migrated: [OTHER_HOST], owed: [] });
  r.seedLegacy(U1, "cred-1");
  const fake = r.fake();
  fake.failFor.set(r.keyName, DENIED());
  const store = r.store(fake);
  await assert.rejects(
    store.migrateLegacy(() => [U1]),
    SecretStoreError,
  );
  fake.failFor.clear();
  // The latch holds until Try again: a read never answers "no sign-in".
  await assert.rejects(store.get(U1), SecretStoreError);
  store.allowAgain();
  assert.equal(await store.get(U1), "cred-1");
  assert.equal(r.legacy(U1), undefined, "moved and deleted by that run");
});

void test("migration: a refused legacy item fails reads until Try again re-runs the migration", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  r.seedLegacy(U2, "cred-2");
  const fake = r.fake();
  fake.failFor.set(U1, DENIED());
  const store = r.store(fake);
  await assert.rejects(
    store.migrateLegacy(() => [U1, U2]),
    SecretStoreError,
  );
  assert.equal(r.vaultBytes(), null, "nothing recorded from a partial run");
  await assert.rejects(store.get(U2), SecretStoreError);
  fake.failFor.clear();
  store.allowAgain();
  assert.equal(await store.get(U2), "cred-2");
  assert.equal(await store.get(U1), "cred-1");
  assert.deepEqual(r.payload().owed, []);
});

void test("migration: a secret service outage fails reads until it returns", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const fake = r.fake();
  fake.failFor.set(U1, new Error("Cannot autolaunch D-Bus without X11 $DISPLAY"));
  const store = r.store(fake);
  await assert.rejects(
    store.migrateLegacy(() => [U1]),
    SecretStoreError,
  );
  await assert.rejects(store.get(U1), SecretStoreError, "an outage, not a missing sign-in");
  fake.failFor.clear();
  store.allowAgain();
  assert.equal(await store.get(U1), "cred-1");
});

void test("migration: a busy lock fails reads until Try again", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const other = await acquireFileLockHandle(r.lockPath);
  const store = r.store(r.fake(), { lockOptions: { waitMs: 0, sleep: async () => undefined } });
  await assert.rejects(
    store.migrateLegacy(() => [U1]),
    SecretStoreError,
  );
  assert.equal(r.legacy(U1), "cred-1");
  await other.release();
  await assert.rejects(store.get(U1), SecretStoreError);
  store.allowAgain();
  assert.equal(await store.get(U1), "cred-1");
});

void test("migration: a lost lock publishes nothing and keeps the legacy item", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const store = r.store(r.fake(), {
    io: {
      stillHeld: (check) => {
        // A successor takes over the lock before the commit publishes.
        writeFileSync(
          r.lockPath,
          JSON.stringify({ pid: process.pid, at: Date.now(), token: "successor" }),
        );
        return check();
      },
    },
  });
  await assert.rejects(
    store.migrateLegacy(() => [U1]),
    SecretStoreError,
  );
  assert.equal(r.vaultBytes(), null, "nothing published");
  assert.equal(r.legacy(U1), "cred-1");
  rmSync(r.lockPath, { force: true });
});

void test("migration: readers during the boot run wait for it instead of answering null", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const store = r.store(r.fake());
  const boot = store.migrateLegacy(() => [U1]);
  const reads = await Promise.all([store.get(U1), store.get(U1)]);
  await boot;
  assert.deepEqual(reads, ["cred-1", "cred-1"]);
});

void test("migration: concurrent reads after Try again share one re-run", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const fake = r.fake();
  fake.failFor.set(U1, DENIED());
  const store = r.store(fake);
  await assert.rejects(
    store.migrateLegacy(() => [U1]),
    SecretStoreError,
  );
  await assert.rejects(store.get(U1), SecretStoreError);
  fake.failFor.clear();
  store.allowAgain();
  const before = onlyLegacyCalls(fake, r.keyName).filter((c) => c === `get ${U1}`).length;
  const reads = await Promise.all([store.get(U1), store.get(U1), store.get(U1)]);
  assert.deepEqual(reads, ["cred-1", "cred-1", "cred-1"]);
  const after = onlyLegacyCalls(fake, r.keyName).filter((c) => c === `get ${U1}`).length;
  assert.equal(after - before, 1, "one run read the legacy item once");
});

void test("migration: a reader inside the lock during the boot run does not deadlock", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const store = r.store(r.fake());
  let inside!: () => void;
  const entered = new Promise<void>((resolve) => (inside = resolve));
  let bootStarted!: () => void;
  const started = new Promise<void>((resolve) => (bootStarted = resolve));
  // A reader holds the lock (as `refreshPair` does) when the boot run starts and needs it.
  const reader = store.exclusive(async () => {
    inside();
    await started;
    return await store.get(U1);
  });
  await entered;
  const boot = store.migrateLegacy(() => [U1]);
  bootStarted();
  assert.equal(await reader, "cred-1");
  await boot;
  assert.equal(await store.get(U1), "cred-1");
});

void test("migration: an obsolete boot run that fails after a reader completed the migration does not latch", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const fake = r.fake();
  const get = fake.get.bind(fake);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let paused!: () => void;
  const bootReading = new Promise<void>((resolve) => (paused = resolve));
  let legacyReads = 0;
  fake.get = async (options) => {
    if (options.name === U1 && ++legacyReads === 1) {
      // The boot run's read waits, then is refused.
      paused();
      await gate;
      throw DENIED();
    }
    return await get(options);
  };
  const store = r.store(fake);
  const boot = store.migrateLegacy(() => [U1]);
  await bootReading;
  // A reader holding the lock runs its own migration meanwhile, and it completes.
  assert.equal(await store.exclusive(() => store.get(U1)), "cred-1");
  release();
  await boot.catch(() => undefined);
  assert.equal(await store.get(U1), "cred-1", "the completed migration is not latched over");
  await store.exclusive(() => store.set(U2, "cred-2"));
  assert.equal(await store.get(U2), "cred-2");
  // Not latched: a read that needs the keychain (the vault re-keyed elsewhere) still asks it.
  rekeyVault(r.root, r.data);
  assert.equal(await store.get(U1), "cred-1");
});

void test("migration: a failed run with no candidates proves completion without the keychain", async (t) => {
  const r = migrationRoot(t);
  r.writePayload({ entries: { [OTHER_HOST]: "x" }, migrated: [OTHER_HOST], owed: [] });
  const fake = r.fake();
  let failOnce = true;
  const store = r.store(fake, {
    io: {
      readFileSync: (path) => {
        if (failOnce && path === r.vaultPath) {
          failOnce = false;
          throw Object.assign(new Error("EIO"), { code: "EIO" });
        }
        return readFileSync(path, "utf8");
      },
    },
  });
  // The vault read fails once; a host with no candidates has nothing to migrate.
  await store.migrateLegacy(() => []);
  assert.deepEqual(fake.calls, [], "no keychain call on the failure path");
});

void test("migration: a failed run with candidates and no cached key proves nothing and asks nothing", async (t) => {
  const r = migrationRoot(t);
  r.writePayload({ entries: { [U1]: "cred-1" }, migrated: [U1], owed: [] });
  const fake = r.fake();
  let failOnce = true;
  const store = r.store(fake, {
    io: {
      readFileSync: (path) => {
        if (failOnce && path === r.vaultPath) {
          failOnce = false;
          throw Object.assign(new Error("EIO"), { code: "EIO" });
        }
        return readFileSync(path, "utf8");
      },
    },
  });
  await assert.rejects(
    store.migrateLegacy(() => [U1]),
    SecretStoreError,
  );
  assert.deepEqual(fake.calls, [], "the completion check never reads the key");
});

void test("migration: an obsolete run never clears a refusal another operation raised meanwhile", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const fake = r.fake();
  const get = fake.get.bind(fake);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let paused!: () => void;
  const bootReading = new Promise<void>((resolve) => (paused = resolve));
  let legacyReads = 0;
  fake.get = async (options) => {
    if (options.name === U1 && ++legacyReads === 1) {
      paused();
      await gate;
      throw DENIED();
    }
    return await get(options);
  };
  let spoilNextRead = false;
  const store = r.store(fake, {
    io: {
      readFileSync: (path) => {
        if (spoilNextRead && path === r.vaultPath) {
          spoilNextRead = false;
          return "not a vault";
        }
        return readFileSync(path, "utf8");
      },
    },
  });
  const boot = store.migrateLegacy(() => [U1]);
  await bootReading;
  // A reader holding the lock completes the migration.
  assert.equal(await store.exclusive(() => store.get(U1)), "cred-1");
  // A separate write finds the vault unreadable and latches its own refusal.
  spoilNextRead = true;
  await assert.rejects(
    store.exclusive(() => store.set(U2, "x")),
    SecretStoreError,
  );
  // The obsolete boot run now fails; it must not clear that refusal.
  release();
  await boot.catch(() => undefined);
  // Another process re-keys the vault: reading it now needs a keychain call, which the
  // latch refuses without asking.
  rekeyVault(r.root, r.data);
  const calls = keychainCalls(fake).length;
  await assert.rejects(store.get(U1), SecretStoreError, "the separate refusal still holds");
  assert.equal(keychainCalls(fake).length, calls, "no keychain call while latched");
  store.allowAgain();
  assert.equal(await store.get(U1), "cred-1");
});

// Races with other stores

void test("migration: a removal by another store while the legacy item is read is not undone", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  r.writePayload({ entries: { [OTHER_HOST]: "x" }, migrated: [OTHER_HOST], owed: [] });
  const fake = r.fake();
  const get = fake.get.bind(fake);
  fake.get = async (options) => {
    const value = await get(options);
    if (options.name === U1) {
      const other = r.store(r.fake());
      await other.exclusive(() => other.delete(U1));
    }
    return value;
  };
  const store = r.store(fake);
  await store.migrateLegacy(() => [U1]);
  assert.equal(await store.get(U1), null, "the removal wins over the value read before it");
  assert.equal(r.payload().entries[U1], undefined);
  assert.equal(r.legacy(U1), undefined, "the removal deleted the legacy item");
});

/** A fake whose legacy read of `name` lets another store switch the host to plaintext. */
const plaintextDuringRead = (
  r: ReturnType<typeof migrationRoot>,
  name: string,
  file: Record<string, string> = {},
): FakeBunSecrets => {
  const fake = r.fake();
  const get = fake.get.bind(fake);
  fake.get = async (options) => {
    const value = await get(options);
    if (options.name === name && value !== null) {
      mkdirSync(dirname(r.fallbackPath), { recursive: true });
      writeFileSync(r.fallbackPath, JSON.stringify(file), { mode: 0o600 });
    }
    return value;
  };
  return fake;
};

void test("migration: the boot run keeps a legacy item when the host switched to plaintext meanwhile", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const fake = plaintextDuringRead(r, U1);
  await r.store(fake).migrateLegacy(() => [U1]);
  assert.equal(r.legacy(U1), "cred-1", "the legacy credential survives");
  assert.equal(r.vaultBytes(), null, "no vault beside the plaintext file");
  assert.equal(
    keychainCalls(fake).some((call) => call.includes(r.keyName)),
    false,
    "no key is created",
  );
});

void test("migration: a read that re-runs the migration answers from the plaintext file when the host switched to it", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  // Another store saves a replacement for the same identity in the new plaintext file while
  // this store's re-run reads the legacy item.
  const fake = plaintextDuringRead(r, U1, { [U1]: "cred-new" });
  const store = createSecretStore({
    secrets: fake,
    fallbackPath: r.fallbackPath,
    keychainLockPath: r.lockPath,
    isServiceUnavailable: isDbus,
    io: POSIX_STORAGE,
  });
  fake.failFor.set(U1, DENIED());
  await assert.rejects(store.migrateLegacy?.(() => [U1]) ?? Promise.resolve());
  fake.failFor.clear();
  store.allowAgain();
  assert.equal(await store.get(U1), "cred-new", "the plaintext file is authoritative");
  assert.equal(store.kind, "file");
  assert.equal(r.legacy(U1), "cred-1", "the legacy credential survives");
  assert.equal(r.vaultBytes(), null);
});
