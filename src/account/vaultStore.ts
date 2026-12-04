// The credential vault store: every stored credential in one AES-256-GCM file
// (`vault.ts`), opened with one random key kept in the OS keychain.
//
// Why: on macOS every `Bun.secrets` call is its own keychain access check, and
// with one item per identity a single "Use" switch asked for the password up to
// five times. With one key item read at most once per process, identity
// operations in a warm process make no keychain call at all.
//
// Rules:
// - Writes belong to the lock holder. `set` and `delete` run only inside this
//   store's `exclusive` (an `AsyncLocalStorage` transaction bound to the lock),
//   and every publish is fenced: it re-checks the lock's owner token in the same
//   synchronous block as the temp write, fsync and rename.
// - `exclusive` itself never touches the keychain, so settings-only sections
//   never prompt. The keychain calls that can still run while the lock is held:
//   the process's first key read when its first vault operation is inside a
//   transaction, key creation (fresh read, set, read-back of a new item), and a
//   pending legacy read from a `get` inside a transaction.
// - While a vault exists its key is never created or overwritten, and the vault
//   is never replaced or moved: a missing, malformed or wrong key is a latched
//   `SecretStoreError` (a locked collection can answer as empty).
// - No backend error leaves the store: one boundary classifies each keychain
//   failure, then throws a fixed message with no `cause`.

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  acquireFileLockHandle,
  CredentialLockLostError,
  type AcquireFileLockOptions,
} from "./credentialLock.ts";
import { SecretStoreError, type BunSecrets, type SecretStore } from "./secrets.ts";
import {
  decodeVault,
  emptyVault,
  encodeVault,
  generateVaultKey,
  parseVaultKey,
  publishVaultFile,
  readVaultFile,
  vaultKeyName,
  writeCleanupMarker,
  type VaultIo,
  type VaultPayload,
} from "./vault.ts";

const SERVICE_NAME = "purr";

type Op = "read" | "write" | "delete";

/** The secret service itself is missing (no D-Bus, no libsecret): the backing may fall back to a file. */
export class SecretServiceUnavailableError extends SecretStoreError {
  constructor(op: Op) {
    super(`Secret store ${op} failed: secret service unavailable`);
    this.name = "SecretServiceUnavailableError";
  }
}

const refusedError = (op: Op): SecretStoreError =>
  new SecretStoreError(`Secret store ${op} failed: keychain access refused`);
const keyMissingError = (op: Op): SecretStoreError =>
  new SecretStoreError(
    `Secret store ${op} failed: the keychain did not return the key for saved sign-ins`,
  );
const unreadableError = (op: Op): SecretStoreError =>
  new SecretStoreError(`Secret store ${op} failed: saved sign-ins could not be read`);
const newerError = (op: Op): SecretStoreError =>
  new SecretStoreError(`Secret store ${op} failed: saved sign-ins were written by a newer purr`);
const keyNotKeptError = (): SecretStoreError =>
  new SecretStoreError(
    "Secret store write failed: the keychain did not keep the key for saved sign-ins",
  );

/** Test seams: the publish path's file operations, and a wrapper observing the fencing check. */
export interface VaultStoreIo extends VaultIo {
  stillHeld?: (check: () => boolean) => boolean;
}

/** The vault half of a `SecretStore` (`kind` is always `"keychain"`), plus its backing rule. */
export interface VaultStore extends SecretStore {
  /** The host's backing from the files on disk (spec §4.1). */
  backing(): "file" | "vault";
}

interface Transaction {
  lockPath: string;
  open: boolean;
  stillHeld: () => boolean;
}

/**
 * The current transaction, bound to the async call chain that holds the lock.
 *
 * Written reason (AGENTS.md §7): the lock is not re-entrant, so `set`/`delete` must know
 * whether their caller holds it. A process-wide "held" count would let any concurrent task
 * write between a holder's read and its write (during `refreshPair`'s network call, say);
 * `AsyncLocalStorage` is Node's standard way to bind state to an async call chain.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- context: the credential lock transaction of the current async chain
const transactions = new AsyncLocalStorage<Transaction>();

/**
 * Obtained vault keys, by backend object and then key item name. Holds only keys that were
 * read, never an absence, never a credential.
 *
 * Written reason (AGENTS.md §7): no library cache applies: the standard feature is
 * `Bun.secrets` itself, and on macOS each call is a user-visible password prompt. Keys only,
 * so it cannot go stale against another process's credential writes; a key that stops
 * opening the vault is evicted and read once more.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- cache: vault keys only; each keychain read can be a password prompt
const keyCache = new WeakMap<BunSecrets, Map<string, Promise<Buffer>>>();

export const createVaultStore = (deps: {
  secrets: BunSecrets | null | undefined;
  vaultPath: string;
  lockPath: string;
  fallbackPath: string;
  isServiceUnavailable: (err: unknown) => boolean;
  lockOptions?: AcquireFileLockOptions;
  io?: VaultStoreIo;
}): VaultStore => {
  const { vaultPath, lockPath } = deps;
  const vaultDir = dirname(vaultPath);
  const io = deps.io;
  const secrets =
    deps.secrets &&
    typeof deps.secrets.get === "function" &&
    typeof deps.secrets.set === "function" &&
    typeof deps.secrets.delete === "function"
      ? deps.secrets
      : null;
  let keyNameMemo: string | null = null;
  const keyName = (): string => (keyNameMemo ??= vaultKeyName(vaultPath));
  let refused = false;

  /**
   * The only place a `Bun.secrets` call happens. Refusal latches; the raw error is
   * classified and discarded, never wrapped.
   */
  async function keychainCall<T>(op: Op, fn: (backend: BunSecrets) => Promise<T>): Promise<T> {
    if (refused) throw refusedError(op);
    if (secrets === null) throw new SecretServiceUnavailableError(op);
    try {
      return await fn(secrets);
    } catch (err: unknown) {
      if (deps.isServiceUnavailable(err)) throw new SecretServiceUnavailableError(op);
      refused = true;
      throw refusedError(op);
    }
  }

  const readKeyItem = (op: Op): Promise<string | null> =>
    keychainCall(op, (backend) => backend.get({ service: SERVICE_NAME, name: keyName() }));

  const slots = (): Map<string, Promise<Buffer>> | null => {
    if (secrets === null) return null;
    let map = keyCache.get(secrets);
    if (!map) {
      map = new Map();
      keyCache.set(secrets, map);
    }
    return map;
  };

  /** Drops a cached key only if the slot still holds this same promise. */
  const evict = (read: Promise<Buffer>): void => {
    const map = slots();
    if (map?.get(keyName()) === read) map.delete(keyName());
  };

  class KeyAbsent extends Error {}

  /** The cached key, or one shared keychain read; a read that finds no key is not cached. */
  const cachedKey = (op: Op): { read: Promise<Buffer>; hit: boolean } => {
    const map = slots();
    const hit = map?.get(keyName());
    if (hit) return { read: hit, hit: true };
    const read = readKeyItem(op).then((raw) => {
      const key = parseVaultKey(raw);
      if (key === null) throw new KeyAbsent();
      return key;
    });
    map?.set(keyName(), read);
    read.catch(() => evict(read));
    return { read, hit: false };
  };

  /** A failed key read as the store's error: a keychain error as is, an absent key latched. */
  const keyFailure = (op: Op, err: unknown): SecretStoreError => {
    refused = true;
    if (err instanceof SecretServiceUnavailableError) {
      // With a vault present an unavailable service is a refusal, never a file fallback.
      return new SecretStoreError(`Secret store ${op} failed: secret service unavailable`);
    }
    if (err instanceof SecretStoreError) return refusedError(op);
    return keyMissingError(op);
  };

  /**
   * A key that opens the vault text `raw` (already validated as needing a key). A cached key
   * that fails is evicted and the key read once more (another process may have re-created
   * the vault). Never creates or writes a key.
   */
  async function keyForVault(op: Op, raw: string): Promise<{ key: Buffer; payload: VaultPayload }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const { read, hit } = cachedKey(op);
      let key: Buffer;
      try {
        key = await read;
      } catch (err: unknown) {
        throw keyFailure(op, err);
      }
      const decoded = decodeVault(key, raw);
      if (decoded.kind === "ok") return { key, payload: decoded.payload };
      evict(read);
      if (!hit) break;
    }
    refused = true;
    throw keyMissingError(op);
  }

  /** The vault on disk: none, or validated without a key (a newer or malformed file throws). */
  const vaultText = (op: Op): string | null => {
    const raw = readVaultFile(vaultPath, io);
    if (raw === null) return null;
    const pre = decodeVault(null, raw);
    if (pre.kind === "newer") throw newerError(op);
    if (pre.kind !== "needs-key") {
      refused = true;
      throw unreadableError(op);
    }
    return raw;
  };

  /**
   * No vault exists (checked under the lock): the key from a fresh keychain read, else a new
   * one, written and read back. Only here is a key ever created.
   */
  async function keyForNewVault(op: Op): Promise<Buffer> {
    const existing = parseVaultKey(await readKeyItem(op));
    const key =
      existing ??
      (await (async () => {
        const fresh = generateVaultKey();
        await keychainCall(op, (backend) =>
          backend.set({ service: SERVICE_NAME, name: keyName(), value: fresh }),
        );
        const back = await readKeyItem(op);
        if (back !== fresh) throw keyNotKeptError();
        const parsed = parseVaultKey(fresh);
        if (parsed === null) throw keyNotKeptError();
        return parsed;
      })());
    slots()?.set(keyName(), Promise.resolve(key));
    return key;
  }

  const requireTransaction = (): Transaction => {
    const tx = transactions.getStore();
    if (!tx || !tx.open || tx.lockPath !== lockPath) {
      throw new Error("credential vault written outside the credential lock");
    }
    return tx;
  };

  const owedNames = (payload: VaultPayload): string[] =>
    Object.entries(payload.legacy)
      .filter(([, record]) => record.state === "moved" || record.state === "superseded")
      .map(([name]) => name)
      .toSorted();

  /**
   * The synchronous read-modify-write of a commit: re-read the vault, apply `mutate`, then,
   * with no `await` in between, check the lock is still ours, publish durably and keep the
   * cleanup marker covering every owed name (widened before the publish, exact after).
   */
  const commitSync = (
    op: Op,
    tx: Transaction,
    key: Buffer,
    mutate: (payload: VaultPayload) => void,
  ): { durable: boolean; written: string; payload: VaultPayload } => {
    const raw = vaultText(op);
    let payload: VaultPayload;
    if (raw === null) {
      payload = emptyVault();
    } else {
      const decoded = decodeVault(key, raw);
      if (decoded.kind !== "ok") throw unreadableError(op);
      payload = decoded.payload;
    }
    const before = owedNames(payload);
    mutate(payload);
    const after = owedNames(payload);
    const written = encodeVault(key, payload);
    const check = tx.stillHeld;
    const held = io?.stillHeld ? io.stillHeld(check) : check();
    if (!held) throw new CredentialLockLostError();
    const widened = [...new Set([...before, ...after])].toSorted();
    if (widened.length !== before.length) writeCleanupMarker(vaultDir, widened, io);
    const { durable } = publishVaultFile(vaultPath, written, io);
    if (after.join("\n") !== widened.join("\n")) {
      writeCleanupMarker(vaultDir, after, io);
    }
    return { durable, written, payload };
  };

  /** The key for a write inside a transaction: the vault's key, or a new vault's. */
  async function keyForWrite(op: Op): Promise<Buffer> {
    const raw = vaultText(op);
    if (raw !== null) return (await keyForVault(op, raw)).key;
    return await keyForNewVault(op);
  }

  const supersede = (payload: VaultPayload, name: string): void => {
    const state = payload.legacy[name]?.state;
    if (state !== "done" && state !== "retained") payload.legacy[name] = { state: "superseded" };
  };

  return {
    kind: "keychain",
    backing(): "file" | "vault" {
      if (existsSync(deps.fallbackPath)) return "file";
      if (existsSync(vaultPath)) return "vault";
      return secrets === null ? "file" : "vault";
    },
    allowAgain(): void {
      refused = false;
    },
    async get(name: string): Promise<string | null> {
      const raw = vaultText("read");
      if (raw === null) return null;
      const { payload } = await keyForVault("read", raw);
      return payload.entries[name] ?? null;
    },
    async set(name: string, value: string): Promise<void> {
      const tx = requireTransaction();
      const key = await keyForWrite("write");
      commitSync("write", tx, key, (payload) => {
        payload.entries[name] = value;
        supersede(payload, name);
      });
    },
    async delete(name: string): Promise<void> {
      const tx = requireTransaction();
      const key = await keyForWrite("delete");
      commitSync("delete", tx, key, (payload) => {
        delete payload.entries[name];
        supersede(payload, name);
      });
    },
    async exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const handle = await acquireFileLockHandle(lockPath, deps.lockOptions);
      const tx: Transaction = { lockPath, open: true, stillHeld: () => handle.stillHeld() };
      try {
        return await transactions.run(tx, fn);
      } finally {
        tx.open = false;
        await handle.release();
      }
    },
  };
};
