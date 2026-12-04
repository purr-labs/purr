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
// - Migration (`migrateLegacy`, once per process at boot) moves the old
//   per-identity keychain items into the vault. A legacy item is deleted only
//   after its value was published durably and read back exactly, in the same
//   run; every completion is a conditional, fenced commit. On Windows, where a
//   directory cannot be fsynced, an item whose value is in the vault is never
//   deleted (`retained`); Credential Manager does not prompt, so it costs nothing.

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  acquireFileLockHandle,
  CredentialLockBusyError,
  CredentialLockLostError,
  type AcquireFileLockOptions,
} from "./credentialLock.ts";
import { SecretStoreError, type BunSecrets, type SecretStore } from "./secretStoreTypes.ts";
import {
  decodeVault,
  emptyVault,
  encodeVault,
  generateVaultKey,
  hashValue,
  hasCleanupMarker,
  parseVaultKey,
  publishVaultFile,
  readVaultFile,
  generateKeyId,
  vaultKeyItem,
  vaultKeyScope,
  writeCleanupMarker,
  type LegacyState,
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

/**
 * A read found that the host switched to the plaintext file while it ran (another store created
 * `credentials.json` under the lock): the file now answers it. Not a `SecretStoreError`: the
 * owning `createSecretStore` resolves the read from the file and never shows it to a caller.
 */
export class BackingChangedError extends Error {
  constructor() {
    super("Secret store read: the backing changed to the plaintext file");
    this.name = "BackingChangedError";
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
const inaccessibleError = (op: Op): SecretStoreError =>
  new SecretStoreError(`Secret store ${op} failed: saved sign-ins could not be accessed`);

/**
 * The store boundary for the vault's files: a storage failure (`EACCES`, `ENOSPC`, `EIO`...)
 * becomes a fixed `SecretStoreError` with no cause, so callers keep an unsaved credential in
 * memory and retry, and no path or system message reaches them. Store errors and lock errors
 * (lost, busy: retried, never latched) pass through unchanged. Never latches: access can return.
 */
const fileAccess = <T>(op: Op, fn: () => T): T => {
  try {
    return fn();
  } catch (err: unknown) {
    if (
      err instanceof SecretStoreError ||
      err instanceof CredentialLockLostError ||
      err instanceof CredentialLockBusyError
    )
      throw err;
    throw inaccessibleError(op);
  }
};
const legacyUnavailableError = (): SecretStoreError =>
  new SecretStoreError("Secret store read failed: secret service unavailable");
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
  migrateLegacy(candidates: () => readonly string[]): Promise<void>;
}

interface VaultText {
  raw: string;
  keyId: string;
}

interface WriteKey {
  key: Buffer;
  keyId: string;
  /** Created for this write: no vault named it yet. */
  created: boolean;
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
// oxlint-disable-next-line purr/no-adhoc-state -- registry: obtained vault keys only; not createCache (account-scoped data), each keychain read can be a password prompt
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
  let keyScopeMemo: string | null = null;
  const keyItem = (keyId: string): string =>
    vaultKeyItem((keyScopeMemo ??= vaultKeyScope(vaultPath)), keyId);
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

  const readKeyItem = (op: Op, item: string): Promise<string | null> =>
    keychainCall(op, (backend) => backend.get({ service: SERVICE_NAME, name: item }));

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
  const evict = (item: string, read: Promise<Buffer>): void => {
    const map = slots();
    if (map?.get(item) === read) map.delete(item);
  };

  class KeyAbsent extends Error {}

  /** The cached key, or one shared keychain read; a read that finds no key is not cached. */
  const cachedKey = (op: Op, item: string): { read: Promise<Buffer>; hit: boolean } => {
    const map = slots();
    const hit = map?.get(item);
    if (hit) return { read: hit, hit: true };
    const read = readKeyItem(op, item).then((raw) => {
      const key = parseVaultKey(raw);
      if (key === null) throw new KeyAbsent();
      return key;
    });
    map?.set(item, read);
    read.catch(() => evict(item, read));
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
  async function keyForVault(
    op: Op,
    { raw, keyId }: VaultText,
  ): Promise<{ key: Buffer; payload: VaultPayload }> {
    const item = keyItem(keyId);
    for (let attempt = 0; attempt < 2; attempt++) {
      const { read, hit } = cachedKey(op, item);
      let key: Buffer;
      try {
        key = await read;
      } catch (err: unknown) {
        throw keyFailure(op, err);
      }
      const decoded = decodeVault(key, raw);
      if (decoded.kind === "ok") return { key, payload: decoded.payload };
      evict(item, read);
      if (!hit) break;
    }
    refused = true;
    throw keyMissingError(op);
  }

  /** The vault on disk: none, or validated without a key (a newer or malformed file throws). */
  const vaultText = (op: Op): VaultText | null => {
    const raw = fileAccess(op, () => readVaultFile(vaultPath, io));
    if (raw === null) return null;
    const pre = decodeVault(null, raw);
    if (pre.kind === "newer") throw newerError(op);
    if (pre.kind !== "needs-key") {
      refused = true;
      throw unreadableError(op);
    }
    return { raw, keyId: pre.keyId };
  };

  /**
   * No vault exists (checked under the lock): a new key in a new item (`vault-key/<h>/<keyId>`,
   * never an existing one), written and read back. Only here is a key ever created; the vault
   * that names it is published under the fence afterwards, and a creator that does not get to
   * publish drops its orphan item (`dropOrphanKey`).
   */
  async function keyForNewVault(op: Op): Promise<WriteKey> {
    const keyId = generateKeyId();
    const item = keyItem(keyId);
    const fresh = generateVaultKey();
    let key: Buffer | null;
    try {
      await keychainCall(op, (backend) =>
        backend.set({ service: SERVICE_NAME, name: item, value: fresh }),
      );
      const back = await readKeyItem(op, item);
      key = back === fresh ? parseVaultKey(fresh) : null;
    } catch (err: unknown) {
      // The write may have landed before the failure (a refused read-back): this creation's
      // item is never returned to a caller, so it is dropped here or never.
      await dropOrphanKey(keyId);
      throw err;
    }
    if (key === null) {
      await dropOrphanKey(keyId);
      throw keyNotKeptError();
    }
    slots()?.set(item, Promise.resolve(key));
    return { key, keyId, created: true };
  }

  /**
   * Best effort: removes a key item this store created whose vault was never published. A key
   * the vault on disk names is never removed. Errors are discarded and never latch.
   */
  async function dropOrphanKey(keyId: string): Promise<void> {
    try {
      if (vaultText("write")?.keyId === keyId) return;
    } catch {
      return;
    }
    const item = keyItem(keyId);
    slots()?.delete(item);
    try {
      await secrets?.delete({ service: SERVICE_NAME, name: item });
    } catch {
      // best effort: an orphan item costs nothing but its keychain entry
    }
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
    { key, keyId, created }: WriteKey,
    mutate: (payload: VaultPayload) => void,
  ): { durable: boolean; written: string; payload: VaultPayload } => {
    const text = vaultText(op);
    let payload: VaultPayload;
    if (text === null) {
      payload = emptyVault();
    } else {
      // A vault that appeared, or changed keys, since the key was chosen was written by
      // another holder of the lock: this holder lost it.
      if (created || text.keyId !== keyId) throw new CredentialLockLostError();
      const decoded = decodeVault(key, text.raw);
      if (decoded.kind !== "ok") throw unreadableError(op);
      payload = decoded.payload;
    }
    const before = owedNames(payload);
    mutate(payload);
    const after = owedNames(payload);
    const written = encodeVault(key, keyId, payload);
    const check = tx.stillHeld;
    const held = io?.stillHeld ? io.stillHeld(check) : check();
    if (!held) throw new CredentialLockLostError();
    const widened = [...new Set([...before, ...after])].toSorted();
    const { durable } = fileAccess(op, () => {
      if (widened.length !== before.length) writeCleanupMarker(vaultDir, widened, io);
      const published = publishVaultFile(vaultPath, written, io);
      if (after.join("\n") !== widened.join("\n")) writeCleanupMarker(vaultDir, after, io);
      return published;
    });
    return { durable, written, payload };
  };

  /** The key for a write inside a transaction: the vault's key, or a new vault's. */
  async function keyForWrite(op: Op): Promise<WriteKey> {
    const text = vaultText(op);
    if (text === null) return await keyForNewVault(op);
    const { key } = await keyForVault(op, text);
    return { key, keyId: text.keyId, created: false };
  }

  /** Runs a commit with the write key; a key created for it is dropped if the commit fails. */
  async function withWriteKey<T>(op: Op, fn: (write: WriteKey) => T): Promise<T> {
    const write = await keyForWrite(op);
    try {
      return fn(write);
    } catch (err: unknown) {
      if (write.created) await dropOrphanKey(write.keyId);
      throw err;
    }
  }

  /**
   * This build wrote (`set`) or removed (`delete`) `name`: its legacy copy is obsolete and owed
   * a delete. A Windows `retained` copy is kept only while the name is signed in: a write keeps
   * it, a removal supersedes it, so signing out leaves no credential behind.
   */
  const supersede = (payload: VaultPayload, name: string, removal: boolean): void => {
    const state = payload.legacy[name]?.state;
    if (state === "done" || (state === "retained" && !removal)) return;
    payload.legacy[name] = { state: "superseded" };
  };

  async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const handle = await acquireFileLockHandle(lockPath, deps.lockOptions);
    const tx: Transaction = { lockPath, open: true, stillHeld: () => handle.stillHeld() };
    try {
      return await transactions.run(tx, fn);
    } finally {
      tx.open = false;
      await handle.release();
    }
  }

  const inTransaction = (): boolean => {
    const tx = transactions.getStore();
    return tx !== undefined && tx.open && tx.lockPath === lockPath;
  };

  /** The vault's payload now, or null when there is none (the key from the cache or one read). */
  async function currentPayload(op: Op): Promise<VaultPayload | null> {
    const raw = vaultText(op);
    return raw === null ? null : (await keyForVault(op, raw)).payload;
  }

  // ---- Migration of legacy per-identity items (spec §8) ----

  const windows = (io?.platform ?? process.platform) === "win32";
  /** Boot candidates not yet authoritatively recorded: a vault miss may still find their legacy item. */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: boot candidates whose legacy item may hold their only copy
  const pending = new Set<string>();
  let migrationDone = false;

  const readLegacy = (name: string): Promise<string | null> =>
    keychainCall("read", (backend) => backend.get({ service: SERVICE_NAME, name }));
  const deleteLegacy = (name: string): Promise<void> =>
    keychainCall("delete", (backend) => backend.delete({ service: SERVICE_NAME, name }));

  /** The vault read back from disk holds exactly the committed entries of `names`. */
  const readBack = (key: Buffer, committed: VaultPayload, names: readonly string[]): boolean => {
    let raw: string | null;
    try {
      raw = readVaultFile(vaultPath, io);
    } catch {
      return false;
    }
    if (raw === null) return false;
    const decoded = decodeVault(key, raw);
    if (decoded.kind !== "ok") return false;
    return names.every((name) => {
      const value = decoded.payload.entries[name];
      return value !== undefined && value === committed.entries[name];
    });
  };

  interface Observations {
    /** Legacy values read outside the lock for names that had no `legacy` record. */
    fresh: Map<string, string | null>;
    /** Legacy values read outside the lock for names recorded `moved` with `hash`. */
    retry: Map<string, { hash: string; legacy: string | null }>;
  }

  /** A legacy delete and the state that authorised it; completion is recorded only against it. */
  interface Deletion {
    name: string;
    authorisedBy: LegacyState;
  }

  /**
   * Steps 4 and 5 (spec §8.2, §8.3): one conditional commit under the lock of what was read
   * outside it, then the legacy deletes outside the lock, then one conditional commit of the
   * completions. A `moved` item is deleted only after a durable publish and exact read-back.
   * Returns the payload of the first commit; a failure after it is returned, not thrown.
   * Returns null, having written and deleted nothing, when the host switched to the plaintext
   * file while the legacy items were read: the file is the backing now, and a legacy item may
   * hold the only copy of a sign-in.
   */
  async function settle(
    observed: Observations,
    candidates: (() => readonly string[]) | null,
    sweepSuperseded: boolean,
  ): Promise<{ payload: VaultPayload; failure: unknown } | null> {
    const first = await exclusive(async () => {
      // The switch to plaintext happens only under this lock: checked here, it holds until
      // the deletes, since a vault that exists by then keeps the host off the file.
      if (existsSync(deps.fallbackPath)) return null;
      const tx = requireTransaction();
      const still = candidates === null ? null : new Set(candidates());
      const touched = new Set<string>();
      let key: Buffer = Buffer.alloc(0);
      const { durable, payload } = await withWriteKey("write", (write) => {
        key = write.key;
        return commitSync("write", tx, write, (vault) => {
          for (const [name, legacy] of observed.fresh) {
            if ((still !== null && !still.has(name)) || vault.legacy[name] !== undefined) continue;
            touched.add(name);
            if (legacy === null) {
              vault.legacy[name] = { state: "done" };
              continue;
            }
            // An entry without a record would be this build's own, newer write: keep it.
            if (vault.entries[name] === undefined) vault.entries[name] = legacy;
            vault.legacy[name] = windows
              ? { state: "retained" }
              : { state: "moved", hash: hashValue(legacy) };
          }
          for (const [name, { hash, legacy }] of observed.retry) {
            const record = vault.legacy[name];
            // The state moved on (rotated or removed by this build): leave it alone.
            if (record?.state !== "moved" || record.hash !== hash) continue;
            touched.add(name);
            if (windows) {
              vault.legacy[name] = { state: "retained" };
            } else if (legacy === null) {
              vault.legacy[name] = { state: "done" };
            } else if (hashValue(legacy) !== hash) {
              // An older build wrote a newer value; adopt it only over an unrotated entry.
              const entry = vault.entries[name];
              if (entry !== undefined && hashValue(entry) === hash) {
                vault.entries[name] = legacy;
                vault.legacy[name] = { state: "moved", hash: hashValue(legacy) };
              } else {
                vault.legacy[name] = { state: "superseded" };
              }
            }
          }
          if (windows) {
            for (const [name, record] of Object.entries(vault.legacy)) {
              // Only a removal's item may go: a value in the vault may not be durable.
              if (record.state === "superseded" && vault.entries[name] !== undefined) {
                vault.legacy[name] = { state: "retained" };
              }
            }
          }
        });
      });
      const moved = [...touched].filter((name) => payload.legacy[name]?.state === "moved");
      const verified = moved.length > 0 && durable && readBack(key, payload, moved);
      const deletions: Deletion[] = [];
      for (const [name, record] of Object.entries(payload.legacy)) {
        if (record.state === "moved" && verified && moved.includes(name)) {
          deletions.push({ name, authorisedBy: record });
        } else if (record.state === "superseded" && (sweepSuperseded || touched.has(name))) {
          deletions.push({ name, authorisedBy: record });
        }
      }
      return { payload, deletions };
    });
    if (first === null) return null;

    const deleted: Deletion[] = [];
    let failure: unknown = null;
    for (const deletion of first.deletions) {
      try {
        await deleteLegacy(deletion.name);
        deleted.push(deletion);
      } catch (err: unknown) {
        failure = err;
        break;
      }
    }
    if (deleted.length > 0) {
      try {
        await exclusive(async () => {
          const tx = requireTransaction();
          await withWriteKey("write", (write) =>
            commitSync("write", tx, write, (vault) => {
              for (const { name, authorisedBy } of deleted) {
                const record = vault.legacy[name];
                const unchanged =
                  authorisedBy.state === "moved"
                    ? record?.state === "moved" && record.hash === authorisedBy.hash
                    : record?.state === authorisedBy.state;
                if (unchanged) vault.legacy[name] = { state: "done" };
              }
            }),
          );
        });
      } catch (err: unknown) {
        failure ??= err;
      }
    }
    return { payload: first.payload, failure };
  }

  /** Retires the pending names the vault now records authoritatively. */
  const retirePending = (payload: VaultPayload): void => {
    for (const name of pending) if (payload.legacy[name] !== undefined) pending.delete(name);
  };

  /**
   * A pending name missed the vault (spec §8.4). Outside a transaction its legacy item is
   * migrated on the spot; inside one it is answered read-only.
   */
  async function pendingRead(name: string, vault: VaultPayload | null): Promise<string | null> {
    if (vault?.legacy[name] !== undefined) {
      // Any record, by any store or process, ends the fallback: never undo a removal.
      pending.delete(name);
      return vault.entries[name] ?? null;
    }
    let legacy: string | null;
    try {
      legacy = await readLegacy(name);
    } catch (err: unknown) {
      // The service holding the legacy item is down: an outage, never a missing sign-in. A
      // plain store error (not the fallback's), unlatched: Try again reads it once it returns.
      if (err instanceof SecretServiceUnavailableError) throw legacyUnavailableError();
      throw err;
    }
    if (legacy === null) {
      // Another process may have just moved it.
      const again = await currentPayload("read");
      if (again !== null) retirePending(again);
      return again?.entries[name] ?? null;
    }
    if (inTransaction()) return legacy;
    try {
      const settled = await settle(
        { fresh: new Map([[name, legacy]]), retry: new Map() },
        null,
        false,
      );
      // The host is on the plaintext file now: it answers, and the legacy item stays.
      if (settled === null) throw new BackingChangedError();
      const { payload, failure } = settled;
      retirePending(payload);
      if (failure !== null) logMigrationFailure(failure);
      return payload.entries[name] ?? null;
    } catch (err: unknown) {
      // A busy lock: answer the value read-only, the name stays pending.
      if (err instanceof CredentialLockBusyError) {
        logMigrationFailure(err);
        return legacy;
      }
      // A lost lock: another holder may have recorded the name meanwhile (a removal, a newer
      // value). The vault is authoritative over the legacy value read before.
      if (err instanceof CredentialLockLostError) {
        logMigrationFailure(err);
        const again = await currentPayload("read");
        if (again?.legacy[name] !== undefined) {
          retirePending(again);
          return again.entries[name] ?? null;
        }
        return legacy;
      }
      throw err;
    }
  }

  const logMigrationFailure = (err: unknown): void => {
    const kind = err instanceof Error ? err.name : typeof err;
    console.error(`purr: credential vault migration failed (${kind})`);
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
      // No vault and nothing pending: answer without touching the keychain.
      if (raw === null && !pending.has(name)) return null;
      const vault = raw === null ? null : (await keyForVault("read", raw)).payload;
      const value = vault?.entries[name];
      if (value !== undefined) return value;
      if (!pending.has(name)) return null;
      return await pendingRead(name, vault);
    },
    async set(name: string, value: string): Promise<void> {
      const tx = requireTransaction();
      await withWriteKey("write", (write) =>
        commitSync("write", tx, write, (payload) => {
          payload.entries[name] = value;
          supersede(payload, name, false);
        }),
      );
    },
    async delete(name: string): Promise<void> {
      const tx = requireTransaction();
      await withWriteKey("delete", (write) =>
        commitSync("delete", tx, write, (payload) => {
          delete payload.entries[name];
          supersede(payload, name, true);
        }),
      );
    },
    exclusive,
    /**
     * The boot run (spec §8.2): register every candidate as pending before anything can fail;
     * open nothing when there are no candidates and no cleanup is owed; otherwise open the
     * vault, read the unexamined legacy items outside the lock, and settle them. Memoised once
     * it completes; a run that stopped leaves its names pending.
     */
    async migrateLegacy(candidates: () => readonly string[]): Promise<void> {
      if (migrationDone) return;
      const names = candidates();
      for (const name of names) pending.add(name);
      if (names.length === 0 && !hasCleanupMarker(vaultDir)) {
        migrationDone = true;
        return;
      }
      const vault = (await currentPayload("read")) ?? emptyVault();
      retirePending(vault);
      const fresh = names.filter((name) => vault.legacy[name] === undefined);
      const moved = Object.entries(vault.legacy).flatMap(([name, record]) =>
        record.state === "moved" ? [{ name, hash: record.hash }] : [],
      );
      const superseded = Object.values(vault.legacy).some((r) => r.state === "superseded");
      if (fresh.length === 0 && moved.length === 0 && !superseded) {
        migrationDone = true;
        return;
      }
      const observed: Observations = { fresh: new Map(), retry: new Map() };
      for (const name of fresh) observed.fresh.set(name, await readLegacy(name));
      for (const { name, hash } of moved) {
        observed.retry.set(name, { hash, legacy: windows ? null : await readLegacy(name) });
      }
      const settled = await settle(observed, candidates, true);
      // The host is on the plaintext file now: the legacy items stay, and so do the names.
      if (settled === null) return;
      const { payload, failure } = settled;
      retirePending(payload);
      if (failure !== null) throw failure;
      migrationDone = true;
    },
  };
};
