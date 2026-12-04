// The credential vault's envelope and files: pure functions, no keychain.
//
// One random 256-bit key (kept in the OS keychain by the vault store) encrypts
// every stored credential into one AES-256-GCM file beside the credential lock.
// This module knows the file format, its validation and its durable
// publication; `vaultStore.ts` decides when to read the key and write the file.

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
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
/** Names whose legacy keychain item is still to be deleted, readable without the key. */
export const CLEANUP_FILE = "credential-vault.cleanup";
export const VAULT_VERSION = 1;

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/**
 * The durable state of one name's legacy per-identity keychain item. A name absent from
 * `legacy` has never been examined.
 * - `moved`: copied into `entries` (`hash` of the copied value); the legacy delete is owed.
 * - `superseded`: this build wrote or removed the name; the legacy copy is obsolete, never
 *   read, and still to be deleted.
 * - `retained`: Windows only: copied, and the legacy item kept on purpose; never read again.
 * - `done`: no legacy item remains.
 */
export type LegacyState =
  | { state: "moved"; hash: string }
  | { state: "superseded" | "retained" | "done" };

export interface VaultPayload {
  entries: Record<string, string>;
  legacy: Record<string, LegacyState>;
}

export type DecodedVault =
  | { kind: "ok"; payload: VaultPayload }
  /** Corrupt, tampered, or the key does not open it. */
  | { kind: "unreadable" }
  /** Written by a newer purr: preserved, never overwritten. */
  | { kind: "newer" }
  /** Well-formed for this version; decrypting it needs the key item named by `keyId`. */
  | { kind: "needs-key"; keyId: string };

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

export const emptyVault = (): VaultPayload => ({ entries: {}, legacy: {} });

export const hashValue = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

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

/** The AAD binds the version and the key id written in the clear. */
export const aadFor = (version: number, keyId: string): Buffer =>
  Buffer.from(`purr-credential-vault:v${version}:${keyId}`, "utf8");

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

export const encodeVault = (
  key: Buffer,
  keyId: string,
  payload: VaultPayload,
  version = VAULT_VERSION,
): string => {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aadFor(version, keyId));
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return JSON.stringify({
    v: version,
    kid: keyId,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ct: ct.toString("base64"),
  });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isLegacyState = (value: unknown): value is LegacyState => {
  if (!isRecord(value)) return false;
  if (value.state === "moved")
    return typeof value.hash === "string" && /^[0-9a-f]{64}$/.test(value.hash);
  return value.state === "superseded" || value.state === "retained" || value.state === "done";
};

const parsePayload = (text: string): VaultPayload | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.entries) || !isRecord(parsed.legacy)) return null;
  const entries: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed.entries)) {
    if (typeof value !== "string") return null;
    entries[name] = value;
  }
  const legacy: Record<string, LegacyState> = {};
  for (const [name, value] of Object.entries(parsed.legacy)) {
    if (!isLegacyState(value)) return null;
    legacy[name] =
      value.state === "moved" ? { state: "moved", hash: value.hash } : { state: value.state };
  }
  return { entries, legacy };
};

/**
 * Validates then decrypts a vault file. The version is checked first, before any key is
 * needed; then the key id; then canonical base64 and exact IV and tag lengths; then GCM with a 16-byte tag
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
  const { kid } = envelope;
  if (typeof kid !== "string" || !KEY_ID.test(kid)) return { kind: "unreadable" };
  const iv = decodeCanonicalBase64(envelope.iv);
  const tag = decodeCanonicalBase64(envelope.tag);
  const ct = decodeCanonicalBase64(envelope.ct);
  if (iv === null || tag === null || ct === null) return { kind: "unreadable" };
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return { kind: "unreadable" };
  if (key === null) return { kind: "needs-key", keyId: kid };
  let text: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aadFor(v, kid));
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
  const platform = io?.platform ?? process.platform;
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
  if (platform === "win32") return { durable: false };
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
    syncDirectory(dir);
  } catch {
    return { durable: false };
  }
  return { durable: true };
};

/**
 * Rewrites the cleanup marker (`{ "owed": [...] }`, names only, no secret) beside the vault,
 * or removes it when nothing is owed. Its only use is knowing at boot that cleanup is owed
 * without opening the vault.
 */
export const writeCleanupMarker = (dir: string, owed: readonly string[], io?: VaultIo): void => {
  const path = join(dir, CLEANUP_FILE);
  if (owed.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  publishVaultFile(path, JSON.stringify({ owed: owed.toSorted() }), io);
};

export const hasCleanupMarker = (dir: string): boolean => existsSync(join(dir, CLEANUP_FILE));
