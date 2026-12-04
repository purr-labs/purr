import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  fstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import {
  CLEANUP_FILE,
  VAULT_FILE,
  decodeVault,
  emptyVault,
  encodeVault,
  generateVaultKey,
  hasCleanupMarker,
  hashValue,
  parseVaultKey,
  publishVaultFile,
  vaultKeyName,
  writeCleanupMarker,
  type VaultPayload,
} from "../src/account/vault.ts";

const keyOf = (): Buffer => {
  const key = parseVaultKey(generateVaultKey());
  assert.ok(key);
  return key;
};

const samplePayload = (): VaultPayload => ({
  entries: { "github.com:U_1": "cred-1", "github.com:U_2": "cred-2" },
  legacy: {
    "github.com:U_1": { state: "moved", hash: hashValue("cred-1") },
    "github.com:U_7": { state: "superseded" },
    "github.com:U_8": { state: "retained" },
    "github.com:U_9": { state: "done" },
  },
});

type Envelope = { v: number; iv: string; tag: string; ct: string };
const envelopeOf = (raw: string): Envelope => {
  const parsed: unknown = JSON.parse(raw);
  assert.ok(
    typeof parsed === "object" &&
      parsed !== null &&
      "v" in parsed &&
      typeof parsed.v === "number" &&
      "iv" in parsed &&
      typeof parsed.iv === "string" &&
      "tag" in parsed &&
      typeof parsed.tag === "string" &&
      "ct" in parsed &&
      typeof parsed.ct === "string",
  );
  return { v: parsed.v, iv: parsed.iv, tag: parsed.tag, ct: parsed.ct };
};

void test("vault: a payload round-trips through encode and decode", () => {
  const key = keyOf();
  const payload = samplePayload();
  const decoded = decodeVault(key, encodeVault(key, payload));
  assert.deepEqual(decoded, { kind: "ok", payload });
  assert.deepEqual(decodeVault(key, encodeVault(key, emptyVault())), {
    kind: "ok",
    payload: { entries: {}, legacy: {} },
  });
});

void test("vault: each encode uses a fresh 12-byte IV", () => {
  const key = keyOf();
  const a = envelopeOf(encodeVault(key, samplePayload()));
  const b = envelopeOf(encodeVault(key, samplePayload()));
  assert.equal(Buffer.from(a.iv, "base64").length, 12);
  assert.equal(Buffer.from(a.tag, "base64").length, 16);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ct, b.ct);
});

void test("vault: a flipped ciphertext byte is unreadable", () => {
  const key = keyOf();
  const env = envelopeOf(encodeVault(key, samplePayload()));
  const ct = Buffer.from(env.ct, "base64");
  ct[0] = ct[0]! ^ 0x01;
  const raw = JSON.stringify({ ...env, ct: ct.toString("base64") });
  assert.deepEqual(decodeVault(key, raw), { kind: "unreadable" });
});

void test("vault: the version is bound by the AAD", () => {
  const key = keyOf();
  const env = envelopeOf(encodeVault(key, samplePayload(), 2));
  assert.equal(env.v, 2);
  const relabelled = JSON.stringify({ ...env, v: 1 });
  assert.deepEqual(decodeVault(key, relabelled), { kind: "unreadable" });
});

void test("vault: an unknown version is reported as newer before any key is used", () => {
  const key = keyOf();
  const v1 = encodeVault(key, samplePayload());
  const v2 = JSON.stringify({ ...envelopeOf(v1), v: 2 });
  assert.deepEqual(decodeVault(null, v2), { kind: "newer" });
  assert.deepEqual(decodeVault(key, v2), { kind: "newer" });
  assert.deepEqual(decodeVault(null, v1), { kind: "needs-key" });
});

void test("vault: a shortened valid tag prefix never authenticates", () => {
  const key = keyOf();
  const env = envelopeOf(encodeVault(key, samplePayload()));
  const shortTag = Buffer.from(env.tag, "base64").subarray(0, 4).toString("base64");
  const raw = JSON.stringify({ ...env, tag: shortTag });
  assert.deepEqual(decodeVault(key, raw), { kind: "unreadable" });
  assert.deepEqual(decodeVault(null, raw), { kind: "unreadable" });
});

void test("vault: wrong IV or tag lengths and non-canonical base64 are rejected before decrypting", () => {
  const key = keyOf();
  const env = envelopeOf(encodeVault(key, samplePayload()));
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
    { entries: { a: 1 }, legacy: {} },
    { entries: {}, legacy: { a: { state: "gone" } } },
    { entries: {}, legacy: { a: { state: "moved" } } },
    { entries: {}, legacy: { a: "done" } },
    { entries: [], legacy: {} },
    { entries: {} },
    null,
  ];
  for (const shape of shapes) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately malformed payloads
    const raw = encodeVault(key, shape as VaultPayload);
    assert.deepEqual(decodeVault(key, raw), { kind: "unreadable" }, JSON.stringify(shape));
  }
});

void test("vault: a wrong key is unreadable", () => {
  const raw = encodeVault(keyOf(), samplePayload());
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

void test("vault: vaultKeyName hashes the real path of the vault's directory", (t) => {
  const tmp = tmpDir(t, "purr-vault-keyname-");
  const rootA = join(tmp, "a");
  const rootB = join(tmp, "b");
  const nameA = vaultKeyName(join(rootA, VAULT_FILE));
  const nameB = vaultKeyName(join(rootB, VAULT_FILE));
  assert.match(nameA, /^vault-key\/[0-9a-f]{16}$/);
  assert.notEqual(nameA, nameB);
  assert.ok(existsSync(rootA), "the directory is created so realpath succeeds");
  assert.equal(vaultKeyName(join(rootA, VAULT_FILE)), nameA);
  if (process.platform === "win32") return;
  const alias = join(tmp, "alias");
  symlinkSync(rootA, alias);
  assert.equal(vaultKeyName(join(alias, VAULT_FILE)), nameA);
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

void test("vault: the cleanup marker is written with the owed names and removed when none are owed", (t) => {
  const tmp = tmpDir(t, "purr-vault-marker-");
  const dir = join(tmp, "state");
  mkdirSync(dir);
  assert.equal(hasCleanupMarker(dir), false);
  writeCleanupMarker(dir, ["github.com:U_7", "github.com:U_1"]);
  assert.equal(hasCleanupMarker(dir), true);
  const path = join(dir, CLEANUP_FILE);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    owed: ["github.com:U_1", "github.com:U_7"],
  });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  writeCleanupMarker(dir, []);
  assert.equal(hasCleanupMarker(dir), false);
  writeCleanupMarker(dir, []);
  assert.equal(hasCleanupMarker(dir), false);
});
