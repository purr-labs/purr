import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  fstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { tmpDir } from "./helpers/tmp.ts";
import {
  createFakeBunSecrets,
  keychainCalls,
  vaultKeyItemOf,
  type FakeBunSecrets,
} from "./helpers/fakeBunSecrets.ts";
import { createVaultStore, type VaultStore } from "../src/account/vaultStore.ts";
import { SecretStoreError } from "../src/account/secrets.ts";
import {
  CredentialLockLostError,
  type AcquireFileLockOptions,
} from "../src/account/credentialLock.ts";
import {
  createAppCredential,
  serializeCredential,
  type RefreshOutcome,
} from "../src/account/appCredential.ts";
import { hostProfile } from "../src/account/hostProfile.ts";
import {
  VAULT_FILE,
  decodeVault,
  emptyVault,
  encodeVault,
  generateKeyId,
  generateVaultKey,
  parseVaultKey,
  publishVaultFile,
  vaultKeyItem,
  vaultKeyScope,
  type VaultPayload,
} from "../src/account/vault.ts";

const KID = "0123456789abcdef";

const keyOf = (): Buffer => {
  const key = parseVaultKey(generateVaultKey());
  assert.ok(key);
  return key;
};

const samplePayload = (): VaultPayload => ({
  entries: { "github.com:U_1": "cred-1", "github.com:U_2": "cred-2" },
  migrated: ["github.com:U_1", "github.com:U_7"],
  owed: ["github.com:U_1"],
});

type Envelope = { v: number; kid: string; cleanup: boolean; iv: string; tag: string; ct: string };
const envelopeOf = (raw: string): Envelope => {
  const parsed: unknown = JSON.parse(raw);
  assert.ok(
    typeof parsed === "object" &&
      parsed !== null &&
      "v" in parsed &&
      typeof parsed.v === "number" &&
      "kid" in parsed &&
      typeof parsed.kid === "string" &&
      "cleanup" in parsed &&
      typeof parsed.cleanup === "boolean" &&
      "iv" in parsed &&
      typeof parsed.iv === "string" &&
      "tag" in parsed &&
      typeof parsed.tag === "string" &&
      "ct" in parsed &&
      typeof parsed.ct === "string",
  );
  return {
    v: parsed.v,
    kid: parsed.kid,
    cleanup: parsed.cleanup,
    iv: parsed.iv,
    tag: parsed.tag,
    ct: parsed.ct,
  };
};

void test("vault: a payload round-trips through encode and decode", () => {
  const key = keyOf();
  const payload = samplePayload();
  const decoded = decodeVault(key, encodeVault(key, KID, payload));
  assert.deepEqual(decoded, { kind: "ok", payload });
  assert.deepEqual(decodeVault(key, encodeVault(key, KID, emptyVault())), {
    kind: "ok",
    payload: { entries: {}, migrated: [], owed: [] },
  });
});

void test("vault: each encode uses a fresh 12-byte IV", () => {
  const key = keyOf();
  const a = envelopeOf(encodeVault(key, KID, samplePayload()));
  const b = envelopeOf(encodeVault(key, KID, samplePayload()));
  assert.equal(Buffer.from(a.iv, "base64").length, 12);
  assert.equal(Buffer.from(a.tag, "base64").length, 16);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ct, b.ct);
});

void test("vault: a flipped ciphertext byte is unreadable", () => {
  const key = keyOf();
  const env = envelopeOf(encodeVault(key, KID, samplePayload()));
  const ct = Buffer.from(env.ct, "base64");
  ct[0] = ct[0]! ^ 0x01;
  const raw = JSON.stringify({ ...env, ct: ct.toString("base64") });
  assert.deepEqual(decodeVault(key, raw), { kind: "unreadable" });
});

void test("vault: the version is bound by the AAD", () => {
  const key = keyOf();
  const env = envelopeOf(encodeVault(key, KID, samplePayload(), false, 2));
  assert.equal(env.v, 2);
  const relabelled = JSON.stringify({ ...env, v: 1 });
  assert.deepEqual(decodeVault(key, relabelled), { kind: "unreadable" });
});

void test("vault: an unknown version is reported as newer before any key is used", () => {
  const key = keyOf();
  const v1 = encodeVault(key, KID, samplePayload());
  const v2 = JSON.stringify({ ...envelopeOf(v1), v: 2 });
  assert.deepEqual(decodeVault(null, v2), { kind: "newer" });
  assert.deepEqual(decodeVault(key, v2), { kind: "newer" });
  assert.deepEqual(decodeVault(null, v1), { kind: "needs-key", keyId: KID, cleanup: false });
});

void test("vault: the cleanup flag is readable without the key and bound by the AAD", () => {
  const key = keyOf();
  const flagged = encodeVault(key, KID, samplePayload(), true);
  assert.deepEqual(decodeVault(null, flagged), { kind: "needs-key", keyId: KID, cleanup: true });
  assert.equal(decodeVault(key, flagged).kind, "ok");
  const env = envelopeOf(flagged);
  assert.deepEqual(decodeVault(key, JSON.stringify({ ...env, cleanup: false })), {
    kind: "unreadable",
  });
  for (const cleanup of [undefined, 1, "true", null]) {
    const bad = JSON.stringify({ ...env, cleanup });
    assert.deepEqual(decodeVault(null, bad), { kind: "unreadable" }, String(cleanup));
  }
});

void test("vault: the key id is bound by the AAD and must be well-formed", () => {
  const key = keyOf();
  const env = envelopeOf(encodeVault(key, KID, samplePayload()));
  const raw = encodeVault(key, KID, samplePayload());
  const relabelled = JSON.stringify({ ...JSON.parse(raw), kid: "fedcba9876543210" });
  assert.deepEqual(decodeVault(key, relabelled), { kind: "unreadable" });
  for (const kid of [undefined, "", "0123", "0123456789ABCDEF", "../../etc/passwd", 7]) {
    const bad = JSON.stringify({ ...env, kid });
    assert.deepEqual(decodeVault(null, bad), { kind: "unreadable" }, String(kid));
  }
});

void test("vault: a shortened valid tag prefix never authenticates", () => {
  const key = keyOf();
  const env = envelopeOf(encodeVault(key, KID, samplePayload()));
  const shortTag = Buffer.from(env.tag, "base64").subarray(0, 4).toString("base64");
  const raw = JSON.stringify({ ...env, tag: shortTag });
  assert.deepEqual(decodeVault(key, raw), { kind: "unreadable" });
  assert.deepEqual(decodeVault(null, raw), { kind: "unreadable" });
});

void test("vault: wrong IV or tag lengths and non-canonical base64 are rejected before decrypting", () => {
  const key = keyOf();
  const env = envelopeOf(encodeVault(key, KID, samplePayload()));
  const iv = Buffer.from(env.iv, "base64");
  const tag = Buffer.from(env.tag, "base64");
  const cases: Record<string, unknown>[] = [
    { ...env, iv: Buffer.concat([iv, Buffer.alloc(1)]).toString("base64") },
    { ...env, iv: iv.subarray(0, 11).toString("base64") },
    { ...env, tag: Buffer.concat([tag, Buffer.alloc(1)]).toString("base64") },
    // Non-canonical spellings of the same bytes.
    { ...env, iv: `${env.iv}=` },
    { ...env, tag: env.tag.replace(/=+$/, "") },
    { ...env, iv: `${env.iv}\n` },
    { ...env, ct: `${env.ct}\n` },
    { ...env, ct: env.ct.replaceAll("+", "-").replaceAll("/", "_") + "-_" },
    { ...env, iv: 12 },
    { ...env, tag: undefined },
    { ...env, ct: null },
    { iv: env.iv, tag: env.tag, ct: env.ct },
  ];
  for (const bad of cases) {
    const raw = JSON.stringify(bad);
    assert.deepEqual(decodeVault(null, raw), { kind: "unreadable" }, raw);
    assert.deepEqual(decodeVault(key, raw), { kind: "unreadable" }, raw);
  }
  for (const raw of ["", "null", "[]", "not json", '"x"', "1"]) {
    assert.deepEqual(decodeVault(key, raw), { kind: "unreadable" }, raw);
  }
});

void test("vault: a payload of the wrong shape is unreadable", () => {
  const key = keyOf();
  const shapes: unknown[] = [
    { entries: { a: 1 }, migrated: [], owed: [] },
    { entries: {}, migrated: [1], owed: [] },
    { entries: {}, migrated: [], owed: "a" },
    { entries: {}, migrated: {}, owed: [] },
    { entries: [], migrated: [], owed: [] },
    { entries: {}, migrated: [] },
    { entries: {} },
    null,
  ];
  for (const shape of shapes) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately malformed payloads
    const raw = encodeVault(key, KID, shape as VaultPayload);
    assert.deepEqual(decodeVault(key, raw), { kind: "unreadable" }, JSON.stringify(shape));
  }
});

void test("vault: a wrong key is unreadable", () => {
  const raw = encodeVault(keyOf(), KID, samplePayload());
  assert.deepEqual(decodeVault(keyOf(), raw), { kind: "unreadable" });
});

void test("vault: parseVaultKey accepts exactly 32 bytes of canonical base64", () => {
  const good = generateVaultKey();
  assert.equal(good.length, 44);
  assert.equal(parseVaultKey(good)?.length, 32);
  const bytes = Buffer.from(good, "base64");
  assert.equal(parseVaultKey(bytes.subarray(0, 31).toString("base64")), null);
  assert.equal(parseVaultKey(Buffer.concat([bytes, Buffer.alloc(1)]).toString("base64")), null);
  assert.equal(parseVaultKey(good.replace(/=$/, "")), null);
  assert.equal(parseVaultKey(`${good}\n`), null);
  assert.equal(parseVaultKey(""), null);
  assert.equal(parseVaultKey(null), null);
});

void test("vault: vaultKeyScope hashes the real path of the vault's directory", (t) => {
  const tmp = tmpDir(t, "purr-vault-keyname-");
  const rootA = join(tmp, "a");
  const rootB = join(tmp, "b");
  const nameA = vaultKeyScope(join(rootA, VAULT_FILE));
  const nameB = vaultKeyScope(join(rootB, VAULT_FILE));
  assert.match(nameA, /^vault-key\/[0-9a-f]{16}$/);
  assert.notEqual(nameA, nameB);
  assert.ok(existsSync(rootA), "the directory is created so realpath succeeds");
  assert.equal(vaultKeyScope(join(rootA, VAULT_FILE)), nameA);
  if (process.platform === "win32") return;
  const alias = join(tmp, "alias");
  symlinkSync(rootA, alias);
  assert.equal(vaultKeyScope(join(alias, VAULT_FILE)), nameA);
});

void test("vault: publishVaultFile writes 0600 in a 0700 dir, fsyncs the file and, on POSIX, the directory", (t) => {
  const origUmask = process.umask(0o022);
  t.after(() => void process.umask(origUmask));
  const tmp = tmpDir(t, "purr-vault-publish-");
  const dir = join(tmp, "state");
  const path = join(dir, VAULT_FILE);

  const synced: ("file" | "dir")[] = [];
  const fsyncSync = (fd: number): void => {
    synced.push(fstatSync(fd).isDirectory() ? "dir" : "file");
  };
  assert.deepEqual(publishVaultFile(path, "one", { fsyncSync, platform: "linux" }), {
    durable: true,
  });
  assert.equal(readFileSync(path, "utf8"), "one");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(synced, ["file", "dir"]);

  synced.length = 0;
  assert.deepEqual(publishVaultFile(path, "two", { fsyncSync, platform: "win32" }), {
    durable: false,
  });
  assert.equal(readFileSync(path, "utf8"), "two");
  assert.deepEqual(synced, ["file"], "no directory fsync on Windows");

  // A failed directory fsync leaves the file published but not durable.
  assert.deepEqual(
    publishVaultFile(path, "three", {
      platform: "linux",
      fsyncSync: (fd) => {
        if (fstatSync(fd).isDirectory()) throw new Error("EIO");
      },
    }),
    { durable: false },
  );
  assert.equal(readFileSync(path, "utf8"), "three");
  assert.deepEqual(readdirSync(dir), [VAULT_FILE]);
});

void test("vault: publishVaultFile's directory durability is an injectable operation", (t) => {
  const dir = tmpDir(t, "purr-vault-dirsync-");
  const path = join(dir, VAULT_FILE);
  const synced: string[] = [];
  // The injected operation alone decides: the host's directory fsync is never consulted.
  const hostDirFsyncFails = (fd: number): void => {
    if (fstatSync(fd).isDirectory()) throw new Error("EINVAL");
  };
  assert.deepEqual(
    publishVaultFile(path, "one", {
      platform: "linux",
      fsyncSync: hostDirFsyncFails,
      syncDirectory: (d) => void synced.push(d),
    }),
    { durable: true },
  );
  assert.deepEqual(synced, [dir]);
  assert.deepEqual(
    publishVaultFile(path, "two", {
      platform: "linux",
      syncDirectory: () => {
        throw new Error("EIO");
      },
    }),
    { durable: false },
  );
  assert.equal(readFileSync(path, "utf8"), "two");
});

void test("vault: publishVaultFile removes its temp file when rename fails", (t) => {
  const tmp = tmpDir(t, "purr-vault-rename-");
  const path = join(tmp, VAULT_FILE);
  publishVaultFile(path, "before");
  assert.throws(() =>
    publishVaultFile(path, "after", {
      renameSync: () => {
        throw new Error("EXDEV");
      },
    }),
  );
  assert.equal(readFileSync(path, "utf8"), "before");
  assert.deepEqual(readdirSync(tmp), [VAULT_FILE]);
});

// ---------------------------------------------------------------------------
// The vault store
// ---------------------------------------------------------------------------

const isDbus = (e: unknown): boolean => e instanceof Error && e.message.includes("D-Bus");
const DENIED = (): Error => new Error("User denied keychain access");

type StoreOpts = {
  lockOptions?: AcquireFileLockOptions;
  io?: Parameters<typeof createVaultStore>[0]["io"];
  secrets?: FakeBunSecrets | null;
};

/** One state root; `store()` builds a store on it ("a process" when given a fresh fake). */
const vaultRoot = (t: Parameters<typeof tmpDir>[0], dir?: string) => {
  const root = dir ?? tmpDir(t, "purr-vault-store-");
  const data = new Map<string, string>();
  const vaultPath = join(root, VAULT_FILE);
  const keyName = vaultKeyScope(vaultPath);
  /** The key item the vault on disk names. */
  const item = (): string => vaultKeyItemOf(vaultPath);
  const store = (secrets: FakeBunSecrets | null, opts?: StoreOpts): VaultStore =>
    createVaultStore({
      secrets,
      vaultPath,
      lockPath: join(root, "credentials.lock"),
      fallbackPath: join(root, "github.com", "credentials.json"),
      isServiceUnavailable: isDbus,
      lockOptions: opts?.lockOptions,
      io: opts?.io,
    });
  const fake = (): FakeBunSecrets => createFakeBunSecrets({ data });
  const vaultBytes = (): string | null =>
    existsSync(vaultPath) ? readFileSync(vaultPath, "utf8") : null;
  const keyItem = (): string | undefined => data.get(`purr:${item()}`);
  const payload = (): VaultPayload => {
    const key = parseVaultKey(keyItem() ?? null);
    assert.ok(key, "the key item holds a key");
    const raw = vaultBytes();
    assert.ok(raw !== null, "a vault exists");
    const decoded = decodeVault(key, raw);
    assert.equal(decoded.kind, "ok");
    return decoded.kind === "ok" ? decoded.payload : emptyVault();
  };
  /** Writes `entries` through a seeding store on its own fake. */
  const seed = async (entries: Record<string, string>): Promise<void> => {
    const s = store(fake());
    await s.exclusive(async () => {
      for (const [name, value] of Object.entries(entries)) await s.set(name, value);
    });
  };
  return { root, data, vaultPath, keyName, item, store, fake, vaultBytes, keyItem, payload, seed };
};

/** Reads of any key item under the scope `keyName`. */
const keyReads = (fake: FakeBunSecrets, keyName: string): number =>
  keychainCalls(fake).filter((c) => c.startsWith(`get ${keyName}/`)).length;

// Key cache (§7.1)

void test("vault store: two stores on one Bun.secrets and one root read the key once", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one" });
  const fake = r.fake();
  const a = r.store(fake);
  const b = r.store(fake);
  assert.equal(await a.get("github.com:U_1"), "one");
  assert.equal(await b.get("github.com:U_1"), "one");
  assert.equal(await a.get("github.com:U_1"), "one");
  assert.deepEqual(keychainCalls(fake), [`get ${r.item()}`]);
});

void test("vault store: two roots on one Bun.secrets keep two cache slots", async (t) => {
  const rA = vaultRoot(t);
  const rB = vaultRoot(t);
  await rA.seed({ "github.com:U_1": "a" });
  await rB.seed({ "github.com:U_1": "b" });
  assert.notEqual(rA.keyName, rB.keyName);
  const data = new Map([...rA.data, ...rB.data]);
  const fake = createFakeBunSecrets({ data });
  const a = rA.store(fake);
  const b = rB.store(fake);
  for (let i = 0; i < 3; i++) {
    assert.equal(await a.get("github.com:U_1"), "a");
    assert.equal(await b.get("github.com:U_1"), "b");
  }
  assert.deepEqual(keychainCalls(fake), [`get ${rA.item()}`, `get ${rB.item()}`]);
});

void test("vault store: two spellings of one root share one key item", async (t) => {
  if (process.platform === "win32") return;
  const tmp = tmpDir(t, "purr-vault-alias-");
  const real = join(tmp, "real");
  mkdirSync(real);
  const alias = join(tmp, "alias");
  symlinkSync(real, alias);
  const rReal = vaultRoot(t, real);
  await rReal.seed({ "github.com:U_1": "one" });
  const rAlias = vaultRoot(t, alias);
  assert.equal(rAlias.keyName, rReal.keyName);
  const fake = createFakeBunSecrets({ data: rReal.data });
  assert.equal(await rAlias.store(fake).get("github.com:U_1"), "one");
  assert.equal(await rReal.store(fake).get("github.com:U_1"), "one");
  assert.deepEqual(keychainCalls(fake), [`get ${rReal.item()}`]);
});

void test("vault store: concurrent first reads share one key read", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one", "github.com:U_2": "two" });
  const fake = r.fake();
  const a = r.store(fake);
  const b = r.store(fake);
  assert.deepEqual(
    await Promise.all([a.get("github.com:U_1"), a.get("github.com:U_2"), b.get("github.com:U_1")]),
    ["one", "two", "one"],
  );
  assert.equal(keyReads(fake, r.keyName), 1);
});

void test("vault store: an observed missing key is not cached", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one" });
  const fake = r.fake();
  fake.nullFor.add(r.keyName);
  const store = r.store(fake);
  await assert.rejects(store.get("github.com:U_1"), SecretStoreError);
  assert.deepEqual(keychainCalls(fake), [`get ${r.item()}`]);
  fake.nullFor.clear();
  store.allowAgain();
  assert.equal(await store.get("github.com:U_1"), "one");
  assert.deepEqual(keychainCalls(fake), [`get ${r.item()}`, `get ${r.item()}`]);
  assert.equal(
    keychainCalls(fake).some((c) => c.startsWith("set ")),
    false,
    "the key is never written while a vault exists",
  );
});

void test("vault store: a refused key read latches until allowAgain", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one" });
  const fake = r.fake();
  fake.failFor.set(r.keyName, DENIED());
  const store = r.store(fake);
  await assert.rejects(store.get("github.com:U_1"), SecretStoreError);
  await assert.rejects(store.get("github.com:U_1"), SecretStoreError);
  await assert.rejects(
    store.exclusive(() => store.set("github.com:U_1", "x")),
    SecretStoreError,
  );
  assert.equal(fake.calls.length, 1, "no keychain call while latched");
  fake.failFor.clear();
  store.allowAgain();
  assert.equal(await store.get("github.com:U_1"), "one");
  assert.equal(fake.calls.length, 2);
});

void test("vault store: no vault means get answers null with no keychain call", async (t) => {
  const r = vaultRoot(t);
  const fake = r.fake();
  const store = r.store(fake);
  assert.equal(await store.get("github.com:U_1"), null);
  assert.deepEqual(fake.calls, []);
});

// Transactions and key access (§7.2, §7.3)

const isPlainLockError = (err: unknown): boolean => {
  assert.ok(err instanceof Error);
  assert.equal(err instanceof SecretStoreError, false);
  assert.match(err.message, /outside the credential lock/);
  return true;
};

void test("vault store: set outside exclusive throws a plain Error", async (t) => {
  const r = vaultRoot(t);
  const fake = r.fake();
  const store = r.store(fake);
  await assert.rejects(store.set("github.com:U_1", "x"), isPlainLockError);
  await assert.rejects(store.delete("github.com:U_1"), isPlainLockError);
  assert.deepEqual(fake.calls, []);
  assert.equal(r.vaultBytes(), null);
});

void test("vault store: set inside exclusive does not deadlock", async (t) => {
  const r = vaultRoot(t);
  const store = r.store(r.fake(), { lockOptions: { waitMs: 100, sleep: async () => {} } });
  await store.exclusive(async () => {
    await store.set("github.com:U_1", "one");
    await store.delete("github.com:U_1");
    await store.set("github.com:U_2", "two");
  });
  assert.equal(await store.get("github.com:U_2"), "two");
  assert.equal(await store.get("github.com:U_1"), null);
});

void test("vault store: an unrelated caller is rejected while another transaction holds the lock", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one" });
  const fake = r.fake();
  const a = r.store(fake);
  const b = r.store(fake);
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  // A plain task started outside any transaction, resumed while A holds the lock.
  const plain = gate.then(() => a.set("github.com:U_1", "plain"));
  const other = gate.then(() => b.set("github.com:U_1", "other"));
  await a.exclusive(async () => {
    open();
    await assert.rejects(plain, isPlainLockError);
    await assert.rejects(other, isPlainLockError);
  });
  assert.equal(await a.get("github.com:U_1"), "one");
});

void test("vault store: a transaction is closed after release", async (t) => {
  const r = vaultRoot(t);
  const store = r.store(r.fake());
  let late: Promise<void> | null = null;
  await store.exclusive(async () => {
    late = new Promise<void>((resolve) => setTimeout(resolve, 10)).then(() =>
      store.set("github.com:U_1", "late"),
    );
  });
  assert.ok(late);
  await assert.rejects(late, isPlainLockError);
  assert.equal(r.vaultBytes(), null);
});

void test("vault store: exclusive alone never touches the keychain", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "ghe.example.com:U_9": "other host" });
  const fake = r.fake();
  const store = r.store(fake);
  let ran = false;
  await store.exclusive(async () => {
    ran = true;
  });
  assert.equal(ran, true);
  assert.deepEqual(fake.calls, []);
});

const ageLockFile = (path: string): void => {
  const old = new Date(Date.now() - 60_000);
  utimesSync(path, old, old);
};

void test("vault store: a paused, overtaken holder publishes nothing when it resumes", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one" });
  const fake = r.fake();
  const lockPath = join(r.root, "credentials.lock");
  const a = r.store(fake, {
    lockOptions: { setInterval: () => null, clearInterval: () => {} },
  });
  const b = r.store(fake, {
    lockOptions: { orphanMs: 200, waitMs: 150, isAlive: () => true, sleep: async () => {} },
  });
  assert.equal(await a.get("github.com:U_1"), "one"); // the key is cached
  const callsBefore = fake.calls.length;
  await a.exclusive(async () => {
    // A pauses past the orphan age (no heartbeat); B takes over and writes.
    ageLockFile(lockPath);
    await b.exclusive(() => b.set("github.com:U_1", "from B"));
    const bBytes = r.vaultBytes();
    // A resumes.
    await assert.rejects(a.set("github.com:U_1", "from A"), (err: unknown) => {
      assert.ok(err instanceof CredentialLockLostError);
      assert.equal(err instanceof SecretStoreError, false);
      return true;
    });
    await assert.rejects(a.delete("github.com:U_1"), CredentialLockLostError);
    assert.equal(r.vaultBytes(), bBytes, "B's vault bytes are unchanged");
  });
  assert.equal(await a.get("github.com:U_1"), "from B", "no latch: A still reads");
  assert.equal(fake.calls.length, callsBefore);
});

void test("vault store: a key whose read-back fails is deleted, so retries leave no items", async (t) => {
  const r = vaultRoot(t);
  const fake = r.fake();
  // The keychain accepts the new key and its deletion, but refuses to read it back.
  const get = fake.get.bind(fake);
  fake.get = async (options) => {
    if (options.name.startsWith(`${r.keyName}/`)) throw new Error("User canceled the operation.");
    return await get(options);
  };
  const store = r.store(fake);
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(
      store.exclusive(() => store.set("github.com:U_1", "cred")),
      SecretStoreError,
    );
    store.allowAgain();
  }
  assert.equal(r.vaultBytes(), null, "no vault");
  assert.deepEqual(
    [...r.data.keys()].filter((name) => name.startsWith(`purr:${r.keyName}/`)),
    [],
    "no key item left behind",
  );
});

void test("vault store: a stale key creator never replaces the key of a successor's vault", async (t) => {
  const r = vaultRoot(t);
  const lockPath = join(r.root, "credentials.lock");
  const fakeA = r.fake();
  const a = r.store(fakeA, {
    lockOptions: { setInterval: () => null, clearInterval: () => {} },
  });
  const b = r.store(r.fake(), {
    lockOptions: { orphanMs: 200, waitMs: 150, isAlive: () => true, sleep: async () => {} },
  });
  const realSet = fakeA.set.bind(fakeA);
  let paused = false;
  fakeA.set = async (o) => {
    if (!paused) {
      // A found no vault and pauses inside its key write; B takes over the aged lock,
      // creates its own key and publishes its vault; then A's write completes.
      paused = true;
      ageLockFile(lockPath);
      await b.exclusive(() => b.set("github.com:U_B", "from B"));
    }
    return realSet(o);
  };
  await assert.rejects(
    a.exclusive(() => a.set("github.com:U_A", "from A")),
    CredentialLockLostError,
  );
  // A fresh process still opens B's vault.
  const cold = r.store(r.fake());
  assert.equal(await cold.get("github.com:U_B"), "from B");
  assert.equal(await cold.get("github.com:U_A"), null);
  assert.deepEqual([...r.data.keys()], [`purr:${r.item()}`], "A's orphan key item is dropped");
});

void test("vault store: the fencing check runs in the same synchronous block as the publish", async (t) => {
  const r = vaultRoot(t);
  const events: string[] = [];
  let microtaskRan = false;
  let recording = false;
  const store = r.store(r.fake(), {
    io: {
      stillHeld: (check) => {
        if (recording) {
          events.push("stillHeld");
          microtaskRan = false;
          queueMicrotask(() => (microtaskRan = true));
        }
        return check();
      },
      writeFileSync: (fd, data) => {
        if (recording) events.push(`write${microtaskRan ? " after a microtask" : ""}`);
        writeFileSync(fd, data);
      },
      fsyncSync: (fd) => {
        if (recording)
          events.push(
            `fsync${fstatSync(fd).isDirectory() ? " dir" : ""}${microtaskRan ? " after a microtask" : ""}`,
          );
      },
      renameSync: (from, to) => {
        if (recording) events.push(`rename${microtaskRan ? " after a microtask" : ""}`);
        renameSync(from, to);
      },
    },
  });
  await store.exclusive(() => store.set("github.com:U_1", "one"));
  recording = true;
  await store.exclusive(() => store.set("github.com:U_1", "two"));
  assert.deepEqual(events.slice(0, 4), ["stillHeld", "write", "fsync", "rename"]);
  assert.equal(await store.get("github.com:U_1"), "two");
});

void test("vault store: a refresh locks its own credential, not the vault", async (t) => {
  const r = vaultRoot(t);
  const entered = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const events: string[] = [];
  const first = r.store(r.fake()).refreshing("github.com:U_1", async () => {
    entered.resolve();
    await answered.promise;
    events.push("first ends");
  });
  await entered.promise;
  // Named by the hash of the credential's name, 32 hex digits of it.
  const hash = createHash("sha256").update("github.com:U_1").digest("hex").slice(0, 32);
  const locks = (): string[] => readdirSync(r.root).filter((name) => name.endsWith(".lock"));
  assert.deepEqual(locks(), [`refresh-${hash}.lock`]);

  // Another store on the same files saves, and refreshes another credential, meanwhile.
  const waited = Promise.withResolvers<void>();
  const other = r.store(r.fake(), {
    lockOptions: {
      sleep: async () => {
        waited.resolve();
        await first;
      },
    },
  });
  await other.exclusive(() => other.set("github.com:U_2", "two"));
  assert.equal(await other.refreshing("github.com:U_2", async () => "ran"), "ran");
  // A refresh of the same credential waits its turn.
  const second = other.refreshing("github.com:U_1", async () => void events.push("second runs"));
  await waited.promise;
  answered.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["first ends", "second runs"]);
  assert.deepEqual(locks(), []);
});

void test("vault store: two concurrent refreshes on two processes adopt one rotation", async (t) => {
  const r = vaultRoot(t);
  const key = "github.com:U_1";
  const initial = { accessToken: "old", refreshToken: "r0", expiresAt: 1, clientId: "client" };
  await r.seed({ [key]: serializeCredential(initial) });
  let fetches = 0;
  const fetchStub = async (): Promise<Response> => {
    fetches++;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return new Response(
      JSON.stringify({ access_token: "new", refresh_token: "r1", expires_in: 28800 }),
    );
  };
  const credentialOn = (store: VaultStore) =>
    createAppCredential({
      key,
      initial,
      store,
      profile: hostProfile("github.com"),
      entryNow: () => "same",
      credentialAt: "signed-in-1",
      now: () => 1_000_000,
      fetch: fetchStub,
      clientId: "client",
    });
  const one = credentialOn(r.store(r.fake()));
  const two = credentialOn(r.store(r.fake()));
  const outcomes: RefreshOutcome[] = await Promise.all([one.refresh(), two.refresh()]);
  assert.deepEqual(outcomes.toSorted(), ["adopted", "refreshed"]);
  assert.equal(fetches, 1);
  assert.equal(one.current(), "new");
  assert.equal(two.current(), "new");
  assert.match(r.payload().entries[key] ?? "", /"refreshToken":"r1"/);
});

void test("vault store: an unsaved rotation survives an inaccessible vault and is saved once access returns", async (t) => {
  // chmod cannot take access away on Windows or from root.
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const r = vaultRoot(t);
  const key = "github.com:U_1";
  const initial = { accessToken: "tok_0", refreshToken: "ref_0", expiresAt: 1, clientId: "client" };
  await r.seed({ [key]: serializeCredential(initial) });
  const dir = dirname(r.vaultPath);
  const restore = (): void => {
    if (existsSync(dir)) chmodSync(dir, 0o700);
    if (existsSync(r.vaultPath)) chmodSync(r.vaultPath, 0o600);
  };
  t.after(restore);
  let now = 1_000_000;
  let rotation = 0;
  // The lock lives outside the vault's directory here, so taking write access away from the
  // directory fails the vault's publish rather than the lock.
  const store = createVaultStore({
    secrets: r.fake(),
    vaultPath: r.vaultPath,
    lockPath: join(tmpDir(t, "purr-vault-lock-"), "credentials.lock"),
    fallbackPath: join(r.root, "github.com", "credentials.json"),
    isServiceUnavailable: isDbus,
  });
  const credential = createAppCredential({
    key,
    initial,
    store,
    profile: hostProfile("github.com"),
    entryNow: () => "same",
    credentialAt: "signed-in-1",
    now: () => now,
    clientId: "client",
    fetch: async () => {
      rotation++;
      // GitHub rotates the pair; meanwhile the vault's directory stops taking writes.
      if (rotation === 1) chmodSync(dir, 0o500);
      return new Response(
        JSON.stringify({
          access_token: `tok_${rotation}`,
          refresh_token: `ref_${rotation}`,
          expires_in: 28800,
        }),
      );
    },
  });
  await credential.refresh();
  assert.equal(credential.current(), "tok_1");
  assert.equal(credential.unsaved(), true, "the save failed; the successor lives in memory");

  // Next expiry with the vault unreadable too: the refresh continues from memory.
  chmodSync(r.vaultPath, 0o000);
  now += 28800_000;
  await credential.refresh();
  assert.equal(credential.current(), "tok_2");
  assert.equal(credential.unsaved(), true);

  restore();
  await credential.retrySave({ force: true });
  assert.equal(credential.unsaved(), false);
  assert.match((await r.store(r.fake()).get(key)) ?? "", /"refreshToken":"ref_2"/);
});

// Writes and creation (§7.4, §9.1)

void test("vault store: set, get and delete round-trip with no per-name keychain item", async (t) => {
  const r = vaultRoot(t);
  const fake = r.fake();
  const store = r.store(fake);
  await store.exclusive(() => store.set("github.com:U_1", "one"));
  assert.equal(await store.get("github.com:U_1"), "one");
  await store.exclusive(() => store.delete("github.com:U_1"));
  assert.equal(await store.get("github.com:U_1"), null);
  assert.deepEqual([...r.data.keys()], [`purr:${r.item()}`]);
  assert.equal(
    keychainCalls(fake).some((c) => c.includes("github.com:")),
    false,
    "no keychain call names a credential",
  );
  assert.equal(statSync(r.vaultPath).mode & 0o777, 0o600);
});

void test("vault store: the first write creates the key with exactly two calls", async (t) => {
  const r = vaultRoot(t);
  const fake = r.fake();
  const store = r.store(fake);
  await store.exclusive(() => store.set("github.com:U_1", "one"));
  // A new item (never an existing one), then its read-back.
  assert.deepEqual(keychainCalls(fake), [`set ${r.item()}`, `get ${r.item()}`]);
  assert.match(r.item(), new RegExp(`^${r.keyName}/[0-9a-f]{16}$`));
  await store.exclusive(() => store.set("github.com:U_2", "two"));
  assert.equal(await store.get("github.com:U_1"), "one");
  assert.equal(fake.calls.length, 2, "later writes and reads use the cached key");
});

void test("vault store: a key the keychain did not keep is never used", async (t) => {
  const r = vaultRoot(t);
  const fake = r.fake();
  fake.dropSets = true;
  const store = r.store(fake);
  await assert.rejects(
    store.exclusive(() => store.set("github.com:U_1", "one")),
    SecretStoreError,
  );
  assert.equal(r.vaultBytes(), null, "no vault is written with an unkept key");
  assert.equal(r.data.size, 0, "no key item is left behind");
});

void test("vault store: set records a name as migrated; deleting a never-examined name deletes its legacy item", async (t) => {
  const r = vaultRoot(t);
  r.data.set("purr:github.com:U_7", "old-7");
  const fake = r.fake();
  const store = r.store(fake);
  await store.exclusive(async () => {
    await store.set("github.com:U_1", "one");
    await store.delete("github.com:U_7");
  });
  assert.equal(r.data.has("purr:github.com:U_7"), false, "the legacy item is deleted");
  assert.deepEqual(r.payload(), {
    entries: { "github.com:U_1": "one" },
    migrated: ["github.com:U_1", "github.com:U_7"],
    owed: [],
  });
  // A name this build wrote is known not to have a legacy item: removing it calls nothing.
  const before = keychainCalls(fake).length;
  await store.exclusive(() => store.delete("github.com:U_1"));
  assert.equal(keychainCalls(fake).length, before);
});

void test("vault store: a legacy delete that fails on removal stays owed and is retried at the next launch", async (t) => {
  const r = vaultRoot(t);
  r.data.set("purr:github.com:U_7", "old-7");
  const fake = r.fake();
  fake.failFor.set("github.com:U_7", new Error("User canceled the operation."));
  const store = r.store(fake);
  await store.exclusive(() => store.delete("github.com:U_7"));
  assert.deepEqual(r.payload().owed, ["github.com:U_7"]);
  assert.equal(r.data.get("purr:github.com:U_7"), "old-7");

  // Next launch, no candidates: the vault's clear flag says a delete is owed.
  await r.store(r.fake()).migrateLegacy(() => []);
  assert.equal(r.data.has("purr:github.com:U_7"), false);
  assert.deepEqual(r.payload().owed, []);
});

// Failure modes (§9.2 to §9.4)

void test("vault store: a temporarily invisible key preserves the vault and every entry", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one", "github.com:U_2": "two" });
  const bytes = r.vaultBytes();
  const keyBefore = r.keyItem();
  const fake = r.fake();
  fake.nullFor.add(r.keyName);
  const store = r.store(fake);
  await assert.rejects(store.get("github.com:U_1"), SecretStoreError);
  store.allowAgain();
  await assert.rejects(
    store.exclusive(() => store.set("github.com:U_3", "three")),
    SecretStoreError,
  );
  assert.equal(r.vaultBytes(), bytes);
  assert.equal(r.keyItem(), keyBefore);
  assert.equal(
    keychainCalls(fake).some((c) => c.startsWith("set ")),
    false,
    "no key is written",
  );
  fake.nullFor.clear();
  store.allowAgain();
  assert.equal(await store.get("github.com:U_1"), "one");
  assert.equal(await store.get("github.com:U_2"), "two");
});

void test("vault store: a malformed key is a storage error, never replaced", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one" });
  const bytes = r.vaultBytes();
  r.data.set(`purr:${r.item()}`, "not a key");
  const fake = r.fake();
  const store = r.store(fake);
  await assert.rejects(store.get("github.com:U_1"), SecretStoreError);
  store.allowAgain();
  await assert.rejects(
    store.exclusive(() => store.set("github.com:U_1", "x")),
    SecretStoreError,
  );
  assert.equal(r.keyItem(), "not a key");
  assert.equal(r.vaultBytes(), bytes);
  assert.equal(
    keychainCalls(fake).some((c) => c.startsWith("set ")),
    false,
  );
});

void test("vault store: a tampered vault is a storage error and is not rewritten", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one" });
  const env = envelopeOf(r.vaultBytes() ?? "");
  const ct = Buffer.from(env.ct, "base64");
  ct[0] = ct[0]! ^ 0x01;
  const tampered = JSON.stringify({ ...env, ct: ct.toString("base64") });
  writeFileSync(r.vaultPath, tampered);
  const store = r.store(r.fake());
  await assert.rejects(store.get("github.com:U_1"), SecretStoreError);
  store.allowAgain();
  await assert.rejects(
    store.exclusive(() => store.set("github.com:U_1", "x")),
    SecretStoreError,
  );
  assert.equal(r.vaultBytes(), tampered);
});

void test("vault store: a key rotated by another process is used after one fresh read", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one" });
  const fake = r.fake();
  const store = r.store(fake);
  assert.equal(await store.get("github.com:U_1"), "one");
  // Another process re-created the vault under a new key.
  const fresh = generateVaultKey();
  const freshKey = parseVaultKey(fresh);
  assert.ok(freshKey);
  const freshId = generateKeyId();
  r.data.set(`purr:${vaultKeyItem(r.keyName, freshId)}`, fresh);
  writeFileSync(
    r.vaultPath,
    encodeVault(freshKey, freshId, {
      entries: { "github.com:U_1": "rotated" },
      migrated: [],
      owed: [],
    }),
  );
  assert.equal(await store.get("github.com:U_1"), "rotated");
  assert.equal(keyReads(fake, r.keyName), 2);
  assert.equal(await store.get("github.com:U_1"), "rotated");
  assert.equal(keyReads(fake, r.keyName), 2);
});

void test("vault store: a vault from a newer purr is never overwritten and reads without latching", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one" });
  const v1 = r.vaultBytes() ?? "";
  const newer = JSON.stringify({ ...envelopeOf(v1), v: 2 });
  writeFileSync(r.vaultPath, newer);
  const fake = r.fake();
  const store = r.store(fake);
  await assert.rejects(store.get("github.com:U_1"), (err: unknown) => {
    assert.ok(err instanceof SecretStoreError);
    assert.match(err.message, /newer purr/);
    return true;
  });
  await assert.rejects(
    store.exclusive(() => store.set("github.com:U_1", "x")),
    SecretStoreError,
  );
  await assert.rejects(
    store.exclusive(() => store.delete("github.com:U_1")),
    SecretStoreError,
  );
  assert.equal(r.vaultBytes(), newer);
  assert.deepEqual(fake.calls, [], "no key is read for a newer vault");
  // Not latched: once the vault is readable again, the next read goes to the keychain.
  writeFileSync(r.vaultPath, v1);
  assert.equal(await store.get("github.com:U_1"), "one");
});

void test("vault store: service unavailable with a vault present is a latched refusal", async (t) => {
  const r = vaultRoot(t);
  await r.seed({ "github.com:U_1": "one" });
  const fake = r.fake();
  fake.failWith = new Error("Cannot autolaunch D-Bus without X11 $DISPLAY");
  const store = r.store(fake);
  await assert.rejects(store.get("github.com:U_1"), SecretStoreError);
  await assert.rejects(store.get("github.com:U_1"), SecretStoreError);
  assert.equal(fake.calls.length, 1);
  assert.equal(existsSync(join(r.root, "github.com", "credentials.json")), false);
  fake.failWith = undefined;
  store.allowAgain();
  assert.equal(await store.get("github.com:U_1"), "one");
});

// Redaction (§9.6)

const SENTINEL_KEY = "SENTINEL-KEY-c2VjcmV0LWtleQ";
const SENTINEL_CRED = "SENTINEL-CRED-ghu_s3cr3t";

const leakyError = (kind: "denied" | "dbus"): Error => {
  const inner = new Error(`inner ${SENTINEL_KEY} ${SENTINEL_CRED}`);
  const middle = new Error(`middle ${SENTINEL_CRED}`, { cause: inner });
  return new Error(
    `${kind === "dbus" ? "Cannot autolaunch D-Bus" : "User denied"} ${SENTINEL_KEY} ${SENTINEL_CRED}`,
    { cause: middle },
  );
};

const assertRedacted = (err: unknown): true => {
  assert.ok(err instanceof Error);
  assert.equal(err.cause, undefined, "no cause leaves the store");
  assert.match(err.message, /^Secret store (read|write|delete) failed: /);
  for (const text of [
    JSON.stringify(err),
    String(err),
    inspect(err, { depth: 10 }),
    err.stack ?? "",
  ]) {
    assert.equal(text.includes(SENTINEL_KEY), false, text);
    assert.equal(text.includes(SENTINEL_CRED), false, text);
  }
  return true;
};

void test("vault store: no backend error, message or cause leaves the store", async (t) => {
  const logged: string[] = [];
  const origError = console.error;
  const origWarn = console.warn;
  console.error = (...args: unknown[]) => void logged.push(inspect(args, { depth: 10 }));
  console.warn = (...args: unknown[]) => void logged.push(inspect(args, { depth: 10 }));
  t.after(() => {
    console.error = origError;
    console.warn = origWarn;
  });

  for (const kind of ["denied", "dbus"] as const) {
    // A vault exists: the key read fails.
    const r = vaultRoot(t);
    await r.seed({ "github.com:U_1": "one" });
    const fake = r.fake();
    fake.failWith = leakyError(kind);
    const store = r.store(fake);
    await assert.rejects(store.get("github.com:U_1"), assertRedacted);
    store.allowAgain();
    await assert.rejects(
      store.exclusive(() => store.set("github.com:U_1", SENTINEL_CRED)),
      assertRedacted,
    );
    store.allowAgain();
    await assert.rejects(
      store.exclusive(() => store.delete("github.com:U_1")),
      assertRedacted,
    );

    // No vault: key creation fails.
    const fresh = vaultRoot(t);
    const freshFake = fresh.fake();
    freshFake.failWith = leakyError(kind);
    const freshStore = fresh.store(freshFake);
    await assert.rejects(
      freshStore.exclusive(() => freshStore.set("github.com:U_1", SENTINEL_CRED)),
      assertRedacted,
    );
  }
  for (const line of logged) {
    assert.equal(line.includes(SENTINEL_KEY), false, line);
    assert.equal(line.includes(SENTINEL_CRED), false, line);
  }
});
