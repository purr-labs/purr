// The credential vault's envelope and files: pure functions, no keychain.
//
// One random 256-bit key (kept in the OS keychain by the vault store) encrypts
// every stored credential into one AES-256-GCM file beside the credential lock.
// This module knows the file format, its validation and its durable
// publication; `vaultStore.ts` decides when to read the key and write the file.

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync as nodeFsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync as nodeRenameSync,
  rmSync,
  writeFileSync as nodeWriteFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/** The vault's file name, beside the credential lock. Never `credentials.json`, which selects plaintext mode. */
export const VAULT_FILE = "credential-vault.json";
export const VAULT_VERSION = 1;

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/**
 * The encrypted contents. `migrated` lists every name whose older per-identity keychain item
 * was examined, or that this build wrote or removed: such a name is never imported again.
 * `owed` lists names whose legacy item may still exist and is to be deleted.
 */
export interface VaultPayload {
  entries: Record<string, string>;
  migrated: string[];
  owed: string[];
}

export type DecodedVault =
  | { kind: "ok"; payload: VaultPayload }
  /** Corrupt, tampered, or the key does not open it. */
  | { kind: "unreadable" }
  /** Written by a newer purr: preserved, never overwritten. */
  | { kind: "newer" }
  /**
   * Well-formed for this version; decrypting it needs the key item named by `keyId`.
   * `cleanup`: legacy deletes can be done now, so a boot with no candidates must open it.
   */
  | { kind: "needs-key"; keyId: string; cleanup: boolean };

/** Test seams for the publish path; production uses `node:fs`. */
export interface VaultIo {
  platform?: NodeJS.Platform;
  fsyncSync?: (fd: number) => void;
  writeFileSync?: (fd: number, data: string) => void;
  renameSync?: (from: string, to: string) => void;
  readFileSync?: (path: string) => string;
  /**
   * Makes a rename in `dir` durable (throws when it cannot). Default: open the directory and
   * fsync it. A fixture injects it to pin the storage semantics instead of the host file system's.
   */
  syncDirectory?: (dir: string) => void;
}

export const emptyVault = (): VaultPayload => ({ entries: {}, migrated: [], owed: [] });

/**
 * The keychain name prefix of the keys for the vault at `vaultPath`: `vault-key/<h>`, `<h>` the
 * first 16 hex digits of the SHA-256 of the vault's real path. Two spellings of one directory
 * share it; two state roots never do. `/` never appears in a host, so no key item can collide
 * with a legacy `${host}:${userId}` item.
 */
export const vaultKeyScope = (vaultPath: string): string => {
  const dir = dirname(vaultPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const real = `${realpathSync(dir)}/${basename(vaultPath)}`;
  return `vault-key/${createHash("sha256").update(real, "utf8").digest("hex").slice(0, 16)}`;
};

const KEY_ID = /^[0-9a-f]{16}$/;

/**
 * A fresh key's id. Every key creation writes a new item, `vault-key/<h>/<keyId>`, never an
 * existing one, and the vault records which key opens it: a creator that loses the lock can
 * leave an orphan item behind, but never replaces the key of a successor's vault.
 */
export const generateKeyId = (): string => randomBytes(8).toString("hex");

/** The keychain item holding key `keyId` of the vault whose key scope is `scope`. */
export const vaultKeyItem = (scope: string, keyId: string): string => `${scope}/${keyId}`;

/** The AAD binds the version and everything written in the clear: the key id and the flag. */
export const aadFor = (version: number, keyId: string, cleanup: boolean): Buffer =>
  Buffer.from(`purr-credential-vault:v${version}:${keyId}:${cleanup ? 1 : 0}`, "utf8");

export const generateVaultKey = (): string => randomBytes(KEY_BYTES).toString("base64");

/** Strict base64: decoding then re-encoding gives back the same text. */
const decodeCanonicalBase64 = (value: unknown): Buffer | null => {
  if (typeof value !== "string") return null;
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : null;
};

/** The key from its keychain text: exactly 32 bytes of canonical base64, else null. */
export const parseVaultKey = (raw: string | null): Buffer | null => {
  const bytes = decodeCanonicalBase64(raw);
  return bytes !== null && bytes.length === KEY_BYTES ? bytes : null;
};

/**
 * `cleanup` is written in the clear (authenticated by the AAD): it tells a boot with no
 * candidates, without reading the key, that legacy deletes are owed and can be done now.
 */
export const encodeVault = (
  key: Buffer,
  keyId: string,
  payload: VaultPayload,
  cleanup = false,
  version = VAULT_VERSION,
): string => {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aadFor(version, keyId, cleanup));
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return JSON.stringify({
    v: version,
    kid: keyId,
    cleanup,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ct: ct.toString("base64"),
  });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNameList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((name) => typeof name === "string");

const parsePayload = (text: string): VaultPayload | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.entries)) return null;
  const { migrated, owed } = parsed;
  if (!isNameList(migrated) || !isNameList(owed)) return null;
  const entries: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed.entries)) {
    if (typeof value !== "string") return null;
    entries[name] = value;
  }
  return { entries, migrated: [...migrated], owed: [...owed] };
};

/**
 * Validates then decrypts a vault file. The version is checked first, before any key is
 * needed; then the key id and the cleanup flag; then canonical base64 and exact IV and tag lengths; then GCM with a 16-byte tag
 * length (two independent defences against a truncated tag).
 */
export const decodeVault = (key: Buffer | null, raw: string): DecodedVault => {
  let envelope: unknown;
  try {
    envelope = JSON.parse(raw);
  } catch {
    return { kind: "unreadable" };
  }
  if (!isRecord(envelope)) return { kind: "unreadable" };
  const { v } = envelope;
  if (typeof v === "number" && Number.isInteger(v) && v > VAULT_VERSION) return { kind: "newer" };
  if (v !== VAULT_VERSION) return { kind: "unreadable" };
  const { kid, cleanup } = envelope;
  if (typeof kid !== "string" || !KEY_ID.test(kid)) return { kind: "unreadable" };
  if (typeof cleanup !== "boolean") return { kind: "unreadable" };
  const iv = decodeCanonicalBase64(envelope.iv);
  const tag = decodeCanonicalBase64(envelope.tag);
  const ct = decodeCanonicalBase64(envelope.ct);
  if (iv === null || tag === null || ct === null) return { kind: "unreadable" };
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return { kind: "unreadable" };
  if (key === null) return { kind: "needs-key", keyId: kid, cleanup };
  let text: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aadFor(v, kid, cleanup));
    decipher.setAuthTag(tag);
    text = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    return { kind: "unreadable" };
  }
  const payload = parsePayload(text);
  return payload === null ? { kind: "unreadable" } : { kind: "ok", payload };
};

const isErrorWithCode = (err: unknown, code: string): boolean =>
  typeof err === "object" && err !== null && "code" in err && err.code === code;

/** The vault file's text, or null when there is none. */
export const readVaultFile = (path: string, io?: VaultIo): string | null => {
  try {
    return io?.readFileSync ? io.readFileSync(path) : readFileSync(path, "utf8");
  } catch (err: unknown) {
    if (isErrorWithCode(err, "ENOENT")) return null;
    throw err;
  }
};

/**
 * Replaces the file at `path` with `raw`: a `0600` temp file in the same (`0700`) directory,
 * written, fsynced, renamed over the target, then on POSIX the directory fsynced so the rename
 * survives power loss. `durable` is false on Windows, where Node cannot fsync a directory, and
 * when the directory fsync failed (the file is published either way). Synchronous on purpose:
 * the caller's fencing check runs in the same block, with no `await` before the rename.
 */
export const publishVaultFile = (path: string, raw: string, io?: VaultIo): { durable: boolean } => {
  const fsync = io?.fsyncSync ?? nodeFsyncSync;
  const write = io?.writeFileSync ?? ((fd: number, data: string) => nodeWriteFileSync(fd, data));
  const rename = io?.renameSync ?? nodeRenameSync;
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.${basename(path)}.tmp-${randomUUID()}`);
  try {
    const fd = openSync(tmpPath, "wx", 0o600);
    try {
      write(fd, raw);
      fsync(fd);
    } finally {
      closeSync(fd);
    }
    rename(tmpPath, path);
  } catch (err: unknown) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  return { durable: syncVaultDirectory(path, io) };
};

/**
 * Makes the latest rename in the vault's directory durable: on POSIX fsyncs the directory (or
 * the injected operation); false when that fails, and always on Windows, where Node cannot.
 */
export const syncVaultDirectory = (path: string, io?: VaultIo): boolean => {
  if ((io?.platform ?? process.platform) === "win32") return false;
  const fsync = io?.fsyncSync ?? nodeFsyncSync;
  const syncDirectory =
    io?.syncDirectory ??
    ((d: string) => {
      const dirFd = openSync(d, "r");
      try {
        fsync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    });
  try {
    syncDirectory(dirname(path));
    return true;
  } catch {
    return false;
  }
};
