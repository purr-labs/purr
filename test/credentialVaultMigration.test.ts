import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import {
  createFakeBunSecrets,
  keychainCalls,
  POSIX_STORAGE,
  vaultKeyItemOf,
  type FakeBunSecrets,
} from "./helpers/fakeBunSecrets.ts";
import { createVaultStore, type VaultStore, type VaultStoreIo } from "../src/account/vaultStore.ts";
import { createSecretStore, SecretStoreError } from "../src/account/secrets.ts";
import {
  acquireFileLockHandle,
  CredentialLockBusyError,
  type AcquireFileLockOptions,
} from "../src/account/credentialLock.ts";
import {
  CLEANUP_FILE,
  VAULT_FILE,
  decodeVault,
  emptyVault,
  encodeVault,
  generateKeyId,
  generateVaultKey,
  hashValue,
  parseVaultKey,
  vaultKeyItem,
  vaultKeyScope,
  writeCleanupMarker,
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
      fallbackPath: join(root, "github.com", "credentials.json"),
      isServiceUnavailable: isDbus,
      io: { ...POSIX_STORAGE, ...opts?.io },
      lockOptions: opts?.lockOptions,
    });
  const legacy = (name: string): string | undefined => data.get(`purr:${name}`);
  const seedLegacy = (name: string, value: string): void => void data.set(`purr:${name}`, value);
  /** The key item the vault on disk names. */
  const item = (): string => vaultKeyItemOf(vaultPath);
  /** The key a directly written vault uses (one per root, created on first use). */
  const seedKeyId = generateKeyId();
  const seedKey = (): Buffer => {
    const name = `purr:${vaultKeyItem(keyName, seedKeyId)}`;
    let raw = data.get(name);
    if (raw === undefined) {
      raw = generateVaultKey();
      data.set(name, raw);
    }
    const parsed = parseVaultKey(raw);
    assert.ok(parsed);
    return parsed;
  };
  /** Writes a vault (and its marker) directly, as an earlier run would have left it. */
  const writePayload = (payload: VaultPayload): void => {
    writeFileSync(vaultPath, encodeVault(seedKey(), seedKeyId, payload), { mode: 0o600 });
    writeCleanupMarker(
      root,
      Object.entries(payload.legacy)
        .filter(([, r]) => r.state === "moved" || r.state === "superseded")
        .map(([n]) => n),
    );
  };
  const payload = (): VaultPayload => {
    const raw = readFileSync(vaultPath, "utf8");
    const key = parseVaultKey(data.get(`purr:${item()}`) ?? null);
    assert.ok(key);
    const decoded = decodeVault(key, raw);
    assert.equal(decoded.kind, "ok");
    return decoded.kind === "ok" ? decoded.payload : emptyVault();
  };
  const vaultBytes = (): string | null =>
    existsSync(vaultPath) ? readFileSync(vaultPath, "utf8") : null;
  const marker = (): boolean => existsSync(join(root, CLEANUP_FILE));
  const fallbackPath = join(root, "github.com", "credentials.json");
  return {
    fallbackPath,
    root,
    data,
    vaultPath,
    lockPath,
    keyName,
    item,
    fake,
    store,
    legacy,
    seedLegacy,
    writePayload,
    payload,
    vaultBytes,
    marker,
  };
};

const onlyLegacyCalls = (fake: FakeBunSecrets, keyName: string): string[] =>
  keychainCalls(fake).filter((c) => !c.includes(`${keyName}/`));

// Boot run

void test("migration: an empty candidate list with no marker opens nothing", async (t) => {
  const r = migrationRoot(t);
  r.writePayload({ entries: { [OTHER_HOST]: "x" }, legacy: { [OTHER_HOST]: { state: "done" } } });
  const fake = r.fake();
  await r.store(fake).migrateLegacy(() => []);
  assert.deepEqual(fake.calls, []);
});

void test("migration: an empty candidate list with a marker cleans up", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U7, "old");
  r.writePayload({ entries: {}, legacy: { [U7]: { state: "superseded" } } });
  assert.equal(r.marker(), true);
  const fake = r.fake();
  await r.store(fake).migrateLegacy(() => []);
  assert.equal(r.legacy(U7), undefined, "the legacy item is deleted");
  assert.deepEqual(r.payload().legacy, { [U7]: { state: "done" } });
  assert.equal(r.marker(), false, "the marker is removed");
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
  assert.deepEqual(r.payload(), {
    entries: { [U1]: "cred-1" },
    legacy: { [U1]: { state: "done" } },
  });
  assert.equal(await store.get(U1), "cred-1");
  assert.equal(r.marker(), false);
});

void test("migration: no delete when the directory fsync fails", async (t) => {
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
  assert.deepEqual(r.payload().legacy, { [U1]: { state: "moved", hash: hashValue("cred-1") } });
  assert.equal(r.marker(), true);

  // A later process retries and deletes.
  await r.store(r.fake()).migrateLegacy(() => [U1]);
  assert.equal(r.legacy(U1), undefined);
  assert.deepEqual(r.payload().legacy, { [U1]: { state: "done" } });
  assert.equal(r.payload().entries[U1], "cred-1");
  assert.equal(r.marker(), false);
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
  assert.equal(r.payload().legacy[U1]?.state, "moved");
});

void test("migration: on Windows a moved item is retained, never deleted", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const fake = r.fake();
  await r.store(fake, { io: { platform: "win32" } }).migrateLegacy(() => [U1]);
  assert.equal(r.legacy(U1), "cred-1");
  assert.deepEqual(r.payload(), {
    entries: { [U1]: "cred-1" },
    legacy: { [U1]: { state: "retained" } },
  });
  assert.equal(keychainCalls(fake).includes(`delete ${U1}`), false);
  assert.equal(r.marker(), false);

  const later = r.fake();
  const laterStore = r.store(later, { io: { platform: "win32" } });
  await laterStore.migrateLegacy(() => [U1]);
  assert.equal(await laterStore.get(U1), "cred-1");
  assert.deepEqual(keychainCalls(later), [`get ${r.item()}`], "never read again");
});

void test("migration: on Windows removing a retained sign-in deletes its legacy item", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const win = { io: { platform: "win32" as const } };
  const store = r.store(r.fake(), win);
  await store.migrateLegacy(() => [U1]);
  assert.equal(r.payload().legacy[U1]?.state, "retained");

  // Signing out removes the name: the kept legacy copy is now obsolete and owed a delete.
  await store.exclusive(() => store.delete(U1));
  assert.deepEqual(r.payload().legacy, { [U1]: { state: "superseded" } });
  assert.equal(r.marker(), true);

  // A cold boot with no candidates still sweeps it.
  const later = r.fake();
  await r.store(later, win).migrateLegacy(() => []);
  assert.equal(r.legacy(U1), undefined, "the legacy credential is gone");
  assert.deepEqual(r.payload(), { entries: {}, legacy: { [U1]: { state: "done" } } });
  assert.equal(r.marker(), false);
});

void test("migration: an absent legacy item is recorded and never read again", async (t) => {
  const r = migrationRoot(t);
  r.writePayload({ entries: {}, legacy: {} });
  const fake = r.fake();
  await r.store(fake).migrateLegacy(() => [U1]);
  assert.deepEqual(onlyLegacyCalls(fake, r.keyName), [`get ${U1}`]);
  assert.deepEqual(r.payload().legacy, { [U1]: { state: "done" } });

  const later = r.fake();
  const laterStore = r.store(later);
  await laterStore.migrateLegacy(() => [U1]);
  assert.equal(await laterStore.get(U1), null);
  assert.deepEqual(keychainCalls(later), [`get ${r.item()}`]);
});

void test("migration: a refused vault-key read leaves every candidate pending, and Try again finds the active legacy item", async (t) => {
  const r = migrationRoot(t);
  r.writePayload({ entries: { [OTHER_HOST]: "x" }, legacy: { [OTHER_HOST]: { state: "done" } } });
  r.seedLegacy(U1, "cred-1");
  r.seedLegacy(U2, "cred-2");
  const fake = r.fake();
  fake.failFor.set(r.keyName, DENIED());
  const store = r.store(fake);
  await assert.rejects(
    store.migrateLegacy(() => [U1, U2]),
    SecretStoreError,
  );
  await assert.rejects(store.get(U1), SecretStoreError);

  fake.failFor.clear();
  store.allowAgain();
  assert.equal(await store.get(U1), "cred-1");
  assert.equal(r.legacy(U1), undefined, "migrated on that read");
  assert.equal(r.payload().entries[U1], "cred-1");
  assert.deepEqual(r.payload().legacy[U1], { state: "done" });
  assert.equal(r.legacy(U2), "cred-2", "the other candidate waits for its own read");
  assert.equal(await store.get(U2), "cred-2");
});

void test("migration: a refused legacy item stops the run and leaves the rest pending", async (t) => {
  const r = migrationRoot(t);
  r.writePayload({ entries: { [OTHER_HOST]: "x" }, legacy: { [OTHER_HOST]: { state: "done" } } });
  r.seedLegacy(U1, "cred-1");
  r.seedLegacy(U2, "cred-2");
  const fake = r.fake();
  fake.failFor.set(U1, DENIED());
  const store = r.store(fake);
  const bytes = r.vaultBytes();
  await assert.rejects(
    store.migrateLegacy(() => [U1, U2]),
    SecretStoreError,
  );
  assert.equal(keychainCalls(fake).includes(`get ${U2}`), false, "the run stopped");
  assert.equal(r.vaultBytes(), bytes, "nothing committed");

  fake.failFor.clear();
  store.allowAgain();
  assert.equal(await store.get(U2), "cred-2");
  assert.equal(await store.get(U1), "cred-1");
  assert.equal(r.legacy(U1), undefined);
  assert.equal(r.legacy(U2), undefined);
});

void test("migration: candidates are re-evaluated under the lock", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  r.seedLegacy(U2, "cred-2");
  let calls = 0;
  // The first evaluation lists both; under the lock U_1 has been removed.
  await r.store(r.fake()).migrateLegacy(() => (calls++ === 0 ? [U1, U2] : [U2]));
  assert.ok(calls >= 2);
  const payload = r.payload();
  assert.equal(payload.entries[U1], undefined);
  assert.equal(payload.legacy[U1], undefined);
  assert.equal(r.legacy(U1), "cred-1", "not moved, not deleted");
  assert.equal(payload.entries[U2], "cred-2");
});

void test("migration: a busy lock leaves every examined name pending", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const holder = await acquireFileLockHandle(r.lockPath);
  const store = r.store(r.fake(), { lockOptions: { waitMs: 50, sleep: async () => {} } });
  await assert.rejects(
    store.migrateLegacy(() => [U1]),
    CredentialLockBusyError,
  );
  assert.equal(r.vaultBytes(), null);
  assert.equal(r.legacy(U1), "cred-1");
  // Still pending: a read with the lock still busy answers the value without migrating.
  assert.equal(await store.get(U1), "cred-1");
  assert.equal(r.legacy(U1), "cred-1");
  await holder.release();
  assert.equal(await store.get(U1), "cred-1");
  assert.equal(r.legacy(U1), undefined);
});

void test("migration: runs once per store after completing", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const fake = r.fake();
  const store = r.store(fake);
  let evaluations = 0;
  const candidates = (): string[] => {
    evaluations++;
    return [U1];
  };
  await store.migrateLegacy(candidates);
  const callsAfterFirst = fake.calls.length;
  const evaluationsAfterFirst = evaluations;
  await store.migrateLegacy(candidates);
  assert.equal(fake.calls.length, callsAfterFirst);
  assert.equal(evaluations, evaluationsAfterFirst);
});

// Cleanup with conditional commits

/** A vault where U_1 was moved earlier but its delete failed; the legacy item now holds `legacyNow`. */
const movedEarlier = (r: ReturnType<typeof migrationRoot>, legacyNow: string): void => {
  r.writePayload({
    entries: { [U1]: "pair-1" },
    legacy: { [U1]: { state: "moved", hash: hashValue("pair-1") } },
  });
  r.seedLegacy(U1, legacyNow);
};

void test("migration: a changed legacy value replaces an unrotated entry only after a durable publish and exact read-back, then is deleted", async (t) => {
  const r = migrationRoot(t);
  movedEarlier(r, "pair-2");
  const events: string[] = [];
  const fake = r.fake();
  const realDelete = fake.delete.bind(fake);
  fake.delete = async (o) => {
    events.push(`delete with vault ${r.payload().entries[U1]}`);
    return realDelete(o);
  };
  await r.store(fake).migrateLegacy(() => [U1]);
  assert.deepEqual(events, ["delete with vault pair-2"]);
  assert.equal(r.legacy(U1), undefined);
  assert.deepEqual(r.payload(), {
    entries: { [U1]: "pair-2" },
    legacy: { [U1]: { state: "done" } },
  });
});

void test("migration: a changed legacy value is not deleted when its publish is not durable", async (t) => {
  const r = migrationRoot(t);
  movedEarlier(r, "pair-2");
  await r
    .store(r.fake(), {
      io: {
        syncDirectory: () => {
          throw new Error("EIO");
        },
      },
    })
    .migrateLegacy(() => [U1]);
  assert.equal(r.legacy(U1), "pair-2", "legacy kept");
  assert.equal(r.payload().entries[U1], "pair-2");
  assert.deepEqual(r.payload().legacy[U1], { state: "moved", hash: hashValue("pair-2") });
});

void test("migration: a rotation during cleanup wins over the changed legacy value", async (t) => {
  const r = migrationRoot(t);
  movedEarlier(r, "pair-2");
  const other = r.store(r.fake());
  const fake = r.fake();
  const realGet = fake.get.bind(fake);
  fake.get = async (o) => {
    const value = await realGet(o);
    if (o.name === U1) await other.exclusive(() => other.set(U1, "rotated"));
    return value;
  };
  await r.store(fake).migrateLegacy(() => [U1]);
  assert.equal(r.payload().entries[U1], "rotated");
  assert.equal(r.legacy(U1), undefined, "legacy deleted without adoption");
  assert.deepEqual(r.payload().legacy[U1], { state: "done" });
});

void test("migration: a rotation during cleanup wins even when it left the moved record in place", async (t) => {
  // The entry-hash check on its own: a writer that changed the entry but not its record.
  const r = migrationRoot(t);
  movedEarlier(r, "pair-2");
  const fake = r.fake();
  const realGet = fake.get.bind(fake);
  fake.get = async (o) => {
    const value = await realGet(o);
    if (o.name === U1) {
      r.writePayload({
        entries: { [U1]: "rotated" },
        legacy: { [U1]: { state: "moved", hash: hashValue("pair-1") } },
      });
    }
    return value;
  };
  await r.store(fake).migrateLegacy(() => [U1]);
  assert.equal(r.payload().entries[U1], "rotated", "the changed legacy value is not adopted");
  assert.equal(r.legacy(U1), undefined, "legacy deleted without adoption");
  assert.deepEqual(r.payload().legacy[U1], { state: "done" });
});

void test("migration: a removal during cleanup is not undone", async (t) => {
  const r = migrationRoot(t);
  movedEarlier(r, "pair-2");
  const other = r.store(r.fake());
  const fake = r.fake();
  const realGet = fake.get.bind(fake);
  fake.get = async (o) => {
    const value = await realGet(o);
    if (o.name === U1) await other.exclusive(() => other.delete(U1));
    return value;
  };
  await r.store(fake).migrateLegacy(() => [U1]);
  assert.equal(r.payload().entries[U1], undefined, "no entry restored");
  assert.equal(r.legacy(U1), undefined);
});

void test("migration: completion after an outside-lock delete is recorded only against the state it was authorised by", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const other = r.store(r.fake());
  const fake = r.fake();
  const realDelete = fake.delete.bind(fake);
  fake.delete = async (o) => {
    await realDelete(o);
    if (o.name === U1) await other.exclusive(() => other.set(U1, "newer"));
  };
  await r.store(fake).migrateLegacy(() => [U1]);
  assert.equal(r.payload().entries[U1], "newer");
  assert.deepEqual(r.payload().legacy[U1], { state: "superseded" }, "not marked done");
  assert.equal(r.marker(), true);
});

void test("migration: a cleanup commit after a lost lock publishes nothing", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  let deleted = false;
  const fake = r.fake();
  const realDelete = fake.delete.bind(fake);
  fake.delete = async (o) => {
    await realDelete(o);
    deleted = true;
  };
  let bytesBeforeCommit: string | null = null;
  const store = r.store(fake, {
    io: {
      stillHeld: (check) => {
        if (deleted) {
          // A successor overtook the lock between the legacy delete and the done commit.
          bytesBeforeCommit = r.vaultBytes();
          writeFileSync(
            r.lockPath,
            JSON.stringify({ pid: process.pid, at: Date.now(), token: "successor" }),
          );
        }
        return check();
      },
    },
  });
  await assert.rejects(store.migrateLegacy(() => [U1]));
  assert.equal(r.vaultBytes(), bytesBeforeCommit, "the commit published nothing");
  assert.equal(r.payload().legacy[U1]?.state, "moved");

  // The successor releases; the next run finds no legacy item and records done.
  rmSync(r.lockPath, { force: true });
  await r.store(r.fake()).migrateLegacy(() => [U1]);
  assert.deepEqual(r.payload().legacy[U1], { state: "done" });
  assert.equal(r.payload().entries[U1], "cred-1");
});

void test("migration: on Windows a superseded item is deleted only when the vault has no entry", async (t) => {
  const r = migrationRoot(t);
  r.writePayload({
    entries: { [U1]: "kept" },
    legacy: { [U1]: { state: "superseded" }, [U7]: { state: "superseded" } },
  });
  r.seedLegacy(U1, "old-1");
  r.seedLegacy(U7, "old-7");
  await r.store(r.fake(), { io: { platform: "win32" } }).migrateLegacy(() => []);
  assert.equal(r.legacy(U1), "old-1", "an item whose value is in the vault is kept");
  assert.equal(r.legacy(U7), undefined, "a removal's item is deleted");
  assert.deepEqual(r.payload().legacy, { [U1]: { state: "retained" }, [U7]: { state: "done" } });
  assert.equal(r.marker(), false);
});

// Pending names

/** A store whose boot run stopped at a refused key read, so `names` are pending. */
const pendingStore = async (
  r: ReturnType<typeof migrationRoot>,
  names: string[],
  fake: FakeBunSecrets = r.fake(),
): Promise<VaultStore> => {
  if (r.vaultBytes() === null) {
    r.writePayload({ entries: { [OTHER_HOST]: "x" }, legacy: { [OTHER_HOST]: { state: "done" } } });
  }
  fake.failFor.set(r.keyName, DENIED());
  const store = r.store(fake);
  await assert.rejects(store.migrateLegacy(() => names));
  fake.failFor.clear();
  store.allowAgain();
  return store;
};

void test("migration: a pending read outside a transaction migrates the name", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const store = await pendingStore(r, [U1]);
  assert.equal(await store.get(U1), "cred-1");
  assert.equal(r.legacy(U1), undefined);
  assert.equal(r.payload().entries[U1], "cred-1");
});

/** A fake whose legacy read of `name` lets another store switch the host to plaintext meanwhile. */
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

void test("migration: a pending read answers from the plaintext file when the host switched to it meanwhile", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  // Another store saves a replacement for the same identity in the new plaintext file while
  // this store reads the legacy item.
  const fake = plaintextDuringRead(r, U1, { [U1]: "cred-new" });
  const store = createSecretStore({
    secrets: fake,
    fallbackPath: r.fallbackPath,
    keychainLockPath: r.lockPath,
    isServiceUnavailable: isDbus,
    io: POSIX_STORAGE,
  });
  // The boot run's legacy read fails, so the name stays pending with no vault.
  fake.failFor.set(U1, DENIED());
  await assert.rejects(store.migrateLegacy?.(() => [U1]) ?? Promise.resolve());
  fake.failFor.clear();
  store.allowAgain();
  assert.equal(await store.get(U1), "cred-new", "the plaintext file is authoritative");
  assert.equal(await store.get(U1), "cred-new");
  assert.equal(store.kind, "file");
  assert.equal(r.legacy(U1), "cred-1", "the legacy credential survives");
  assert.equal(r.vaultBytes(), null);
});

void test("migration: a pending read inside a transaction answers read-only", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const store = await pendingStore(r, [U1]);
  const bytes = r.vaultBytes();
  const value = await store.exclusive(() => store.get(U1));
  assert.equal(value, "cred-1");
  assert.equal(r.vaultBytes(), bytes);
  assert.equal(r.legacy(U1), "cred-1");
});

void test("migration: a non-pending miss never touches the keychain", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U2, "cred-2");
  const fake = r.fake();
  const store = await pendingStore(r, [U1], fake);
  assert.equal(await store.get(OTHER_HOST), "x");
  const before = fake.calls.length;
  assert.equal(await store.get(U2), null);
  assert.equal(fake.calls.length, before);
});

void test("migration: a pending name another store removed is not resurrected", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const fake = r.fake();
  const store = await pendingStore(r, [U1], fake);
  const other = r.store(r.fake());
  await other.exclusive(() => other.delete(U1));
  assert.equal(await store.get(U1), null);
  assert.equal(await store.get(U1), null);
  assert.equal(r.payload().entries[U1], undefined);
  assert.equal(keychainCalls(fake).includes(`get ${U1}`), false, "the legacy item is never read");
});

void test("migration: a pending read that loses the lock honors a removal made meanwhile", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  r.writePayload({ entries: { [OTHER_HOST]: "x" }, legacy: { [OTHER_HOST]: { state: "done" } } });
  const fake = r.fake();
  fake.failFor.set(r.keyName, DENIED());
  let removed = false;
  const store = r.store(fake, {
    io: {
      stillHeld: (check) => {
        // A successor takes over the lock before this store's commit publishes.
        if (removed) {
          writeFileSync(
            r.lockPath,
            JSON.stringify({ pid: process.pid, at: Date.now(), token: "successor" }),
          );
        }
        return check();
      },
    },
  });
  await assert.rejects(store.migrateLegacy(() => [U1]));
  fake.failFor.clear();
  store.allowAgain();
  // While the pending read awaits the legacy item, another store signs the name out.
  const get = fake.get.bind(fake);
  fake.get = async (options) => {
    const value = await get(options);
    if (options.name === U1 && !removed) {
      const other = r.store(r.fake());
      await other.exclusive(() => other.delete(U1));
      removed = true;
    }
    return value;
  };
  t.after(() => rmSync(r.lockPath, { force: true }));
  assert.equal(await store.get(U1), null, "the removal wins over the legacy value");
  rmSync(r.lockPath, { force: true });
  assert.equal(await store.get(U1), null, "and the name is no longer pending");
  assert.equal(r.payload().entries[U1], undefined);
});

void test("migration: a pending name another store replaced answers the vault value", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const store = await pendingStore(r, [U1]);
  const other = r.store(r.fake());
  await other.exclusive(() => other.set(U1, "replaced"));
  assert.equal(await store.get(U1), "replaced");
  assert.equal(await store.exclusive(() => store.get(U1)), "replaced");
});

void test("migration: a pending name whose legacy item vanished reads the vault again", async (t) => {
  const r = migrationRoot(t);
  r.seedLegacy(U1, "cred-1");
  const fake = r.fake();
  const store = await pendingStore(r, [U1], fake);
  // Another process moves it between this store's vault read and its legacy read.
  const other = r.store(r.fake());
  const realGet = fake.get.bind(fake);
  fake.get = async (o) => {
    if (o.name === U1) await other.migrateLegacy(() => [U1]);
    return realGet(o);
  };
  assert.equal(await store.get(U1), "cred-1");
  assert.equal(r.legacy(U1), undefined);
});
