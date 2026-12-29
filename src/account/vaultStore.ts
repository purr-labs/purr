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
//   transaction, key creation (set and read-back of a new item), and the delete
//   of a removed name's legacy item.
// - Key items are immutable: every creation writes a new `vault-key/<h>/<keyId>`
//   and the vault names its key. While a vault exists no key is created for it,
//   and a missing, malformed or wrong key is a latched `SecretStoreError` (a
//   locked collection can answer as empty).
// - No backend error leaves the store: keychain and file failures become fixed
//   messages with no `cause`.
// - Migration (`migrateLegacy`, at boot) moves the old per-identity keychain
//   items into the vault, all at once: until it has completed, reads fail with
//   the latched refusal (the account offers Try again, which re-runs it), so a
//   sign-in never looks absent because its item was not moved yet. A legacy item
//   is deleted only after its value was published durably and read back
//   exactly, in the same run; a failed delete is retried at the next launch. On
//   Windows, where a directory cannot be fsynced, an item whose value is in the
//   vault is kept until the name is removed; Credential Manager does not prompt.

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import {
  acquireFileLock,
  acquireFileLockHandle,
  CredentialLockBusyError,
  CredentialLockLostError,
  refreshLockPath,
  type AcquireFileLockOptions,
} from "./credentialLock.ts";
import { SecretStoreError, type BunSecrets, type SecretStore } from "./secretStoreTypes.ts";
import {
  decodeVault,
  emptyVault,
  encodeVault,
  generateVaultKey,
  parseVaultKey,
  publishVaultFile,
  readVaultFile,
  generateKeyId,
  vaultKeyItem,
  vaultKeyScope,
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
const notMigratedError = (): SecretStoreError =>
  new SecretStoreError("Secret store read failed: saved sign-ins could not be moved to the vault");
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
  cleanup: boolean;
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
 * write between a holder's read and its write (while the holder waits for the keychain, say);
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
  const io = deps.io;
  const windows = (io?.platform ?? process.platform) === "win32";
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
   * A migration run keeps its refusal local until it knows whether the run was obsolete (another
   * run completed the migration meanwhile, §8.2): only then is it latched. A refusal raised by
   * any other operation latches at once and is never touched by a migration.
   */
  const migrationRefusal = new AsyncLocalStorage<{ refused: boolean }>();
  const latch = (): void => {
    const run = migrationRefusal.getStore();
    if (run) run.refused = true;
    else refused = true;
  };
  const isRefused = (): boolean => refused || (migrationRefusal.getStore()?.refused ?? false);

  /**
   * The only place a `Bun.secrets` call happens. Refusal latches; the raw error is
   * classified and discarded, never wrapped.
   */
  async function keychainCall<T>(op: Op, fn: (backend: BunSecrets) => Promise<T>): Promise<T> {
    if (isRefused()) throw refusedError(op);
    if (secrets === null) throw new SecretServiceUnavailableError(op);
    try {
      return await fn(secrets);
    } catch (err: unknown) {
      if (deps.isServiceUnavailable(err)) throw new SecretServiceUnavailableError(op);
      latch();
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
    latch();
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
    latch();
    throw keyMissingError(op);
  }

  /** The vault on disk: none, or validated without a key (a newer or malformed file throws). */
  const vaultText = (op: Op): VaultText | null => {
    const raw = fileAccess(op, () => readVaultFile(vaultPath, io));
    if (raw === null) return null;
    const pre = decodeVault(null, raw);
    if (pre.kind === "newer") throw newerError(op);
    if (pre.kind !== "needs-key") {
      latch();
      throw unreadableError(op);
    }
    return { raw, keyId: pre.keyId, cleanup: pre.cleanup };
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

  /**
   * Owed legacy deletes that may run now. On Windows a value in the vault may not be durable
   * (no directory fsync), so its legacy item waits until the name is removed.
   */
  const deletable = (payload: VaultPayload): string[] =>
    payload.owed.filter((name) => !windows || payload.entries[name] === undefined);

  /**
   * The synchronous read-modify-write of a commit: re-read the vault, apply `mutate`, then,
   * with no `await` in between, check the lock is still ours and publish durably.
   */
  const commitSync = (
    op: Op,
    tx: Transaction,
    { key, keyId, created }: WriteKey,
    mutate: (payload: VaultPayload) => void,
  ): { durable: boolean; payload: VaultPayload } => {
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
    mutate(payload);
    const written = encodeVault(key, keyId, payload, deletable(payload).length > 0);
    const check = tx.stillHeld;
    const held = io?.stillHeld ? io.stillHeld(check) : check();
    if (!held) throw new CredentialLockLostError();
    const { durable } = fileAccess(op, () => publishVaultFile(vaultPath, written, io));
    return { durable, payload };
  };

  /** One fenced commit: in the caller's transaction, or in one of its own. */
  const commit = (op: Op, mutate: (payload: VaultPayload) => void) =>
    locked(async () => {
      const tx = requireTransaction();
      return await withWriteKey(op, (write) => ({
        key: write.key,
        ...commitSync(op, tx, write, mutate),
      }));
    });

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

  async function refreshing<T>(key: string, run: () => Promise<T>): Promise<T> {
    const release = await acquireFileLock(refreshLockPath(lockPath, key), deps.lockOptions);
    try {
      return await run();
    } finally {
      await release();
    }
  }

  const inTransaction = (): boolean => {
    const tx = transactions.getStore();
    return tx !== undefined && tx.open && tx.lockPath === lockPath;
  };

  /** Runs `fn` holding the lock: the caller's transaction (a re-run from a read inside one,
   * since the lock is not re-entrant), or a new one. */
  function locked<T>(fn: () => Promise<T>): Promise<T> {
    return inTransaction() ? fn() : exclusive(fn);
  }

  // ---- Migration of legacy per-identity items (spec §8) ----

  /** Set by the boot run; re-read by every run, so a name added later is included. */
  let candidates: () => readonly string[] = () => [];
  /** A run did not complete: reads fail until a run (after `allowAgain`) does. */
  let migrationOwed = false;
  /** The run in progress, shared by every reader outside the lock that arrives meanwhile. */
  let flight: Promise<void> | null = null;

  const readLegacy = (name: string): Promise<string | null> =>
    keychainCall("read", (backend) => backend.get({ service: SERVICE_NAME, name }));

  /** Best effort, never latched: a failed delete stays owed for the next launch. */
  async function deleteLegacy(name: string): Promise<boolean> {
    if (secrets === null) return false;
    try {
      await secrets.delete({ service: SERVICE_NAME, name });
      return true;
    } catch {
      return false;
    }
  }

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
    return names.every((name) => decoded.payload.entries[name] === committed.entries[name]);
  };

  /** Deletes the legacy items of `names` and stops owing the ones that went. */
  async function settleOwed(names: readonly string[]): Promise<void> {
    const deleted: string[] = [];
    for (const name of names) if (await deleteLegacy(name)) deleted.push(name);
    if (deleted.length === 0) return;
    const drop = (vault: VaultPayload): void => {
      vault.owed = vault.owed.filter((name) => !deleted.includes(name));
    };
    try {
      await commit("delete", drop);
    } catch {
      // The items are gone; the names stay owed and the next delete of each is a no-op.
    }
  }

  /**
   * One migration run (spec §8.2): read the unexamined candidates' legacy items outside the
   * lock, record them in one fenced commit, then delete what is owed. Opens nothing when there
   * are no candidates and the vault's clear flag says no delete can run.
   */
  async function migrate(): Promise<void> {
    const names = candidates();
    const text = vaultText("read");
    if (names.length === 0 && !(text?.cleanup ?? false)) return;
    const before = text === null ? emptyVault() : (await keyForVault("read", text)).payload;
    const fresh = names.filter((name) => !before.migrated.includes(name));
    if (fresh.length === 0 && deletable(before).length === 0) return;
    const found = new Map<string, string | null>();
    for (const name of fresh) found.set(name, await readLegacy(name));
    // The switch to plaintext happens only under the lock: checked there, it holds until the
    // deletes, since a vault that exists by then keeps the host off the file.
    const first = await locked(async () => {
      if (existsSync(deps.fallbackPath)) return null;
      return await commit("write", (vault) => {
        for (const [name, value] of found) {
          // Recorded meanwhile (moved by another process, or written or removed by this
          // build): never imported over.
          if (vault.migrated.includes(name)) continue;
          vault.migrated.push(name);
          if (value === null) continue;
          vault.entries[name] = value;
          vault.owed.push(name);
        }
      });
    });
    if (first === null) return;
    const { key, durable, payload } = first;
    const owed = deletable(payload);
    const held = owed.filter((name) => payload.entries[name] !== undefined);
    const verified = held.length === 0 || (durable && readBack(key, payload, held));
    await settleOwed(verified ? owed : owed.filter((name) => !held.includes(name)));
  }

  /** The shared run: the one in progress, or a new one. */
  const migration = (): Promise<void> =>
    (flight ??= runMigration().finally(() => {
      flight = null;
    }));

  async function runMigration(): Promise<void> {
    const run = { refused: false };
    try {
      await migrationRefusal.run(run, migrate);
      if (run.refused) refused = true;
      migrationOwed = false;
    } catch (err: unknown) {
      // Another run (a reader's, inside the lock) may have completed meanwhile: a failure of
      // this obsolete run is then moot and latches nothing.
      if (await migrationComplete()) {
        migrationOwed = false;
        return;
      }
      migrationOwed = true;
      refused = true;
      throw err instanceof SecretStoreError ? err : notMigratedError();
    }
  }

  /**
   * The committed vault provably records every candidate. Never touches the keychain: with no
   * candidates there is nothing reads depend on; otherwise only a key already cached can prove
   * it, and a cache miss proves nothing.
   */
  async function migrationComplete(): Promise<boolean> {
    const names = candidates();
    if (names.length === 0) return true;
    try {
      const raw = readVaultFile(vaultPath, io);
      if (raw === null) return false;
      const pre = decodeVault(null, raw);
      if (pre.kind !== "needs-key") return false;
      const cached = slots()?.get(keyItem(pre.keyId));
      if (cached === undefined) return false;
      const decoded = decodeVault(await cached, raw);
      return (
        decoded.kind === "ok" && names.every((name) => decoded.payload.migrated.includes(name))
      );
    } catch {
      return false;
    }
  }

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
      if (flight !== null || migrationOwed) {
        if (flight === null && refused) throw refusedError("read");
        // A reader holding the lock cannot wait for a run that needs it: it runs one itself
        // in its transaction (a second run finds the names recorded and does nothing).
        await (inTransaction() ? runMigration() : migration());
      }
      const text = vaultText("read");
      if (text === null) return null;
      return (await keyForVault("read", text)).payload.entries[name] ?? null;
    },
    /**
     * A failed directory fsync does not fail a write: the file itself was fsynced and renamed.
     * Durability is required only where it gates a legacy delete (the migration).
     */
    async set(name: string, value: string): Promise<void> {
      requireTransaction();
      await commit("write", (vault) => {
        vault.entries[name] = value;
        if (!vault.migrated.includes(name)) vault.migrated.push(name);
      });
    },
    /**
     * Removes the entry; a legacy item that may still exist (never examined, or its delete
     * still owed) is owed and deleted now, best effort.
     */
    async delete(name: string): Promise<void> {
      requireTransaction();
      const { payload } = await commit("delete", (vault) => {
        delete vault.entries[name];
        if (vault.migrated.includes(name)) return;
        vault.migrated.push(name);
        vault.owed.push(name);
      });
      if (payload.owed.includes(name)) await settleOwed([name]);
    },
    exclusive,
    refreshing,
    async migrateLegacy(names: () => readonly string[]): Promise<void> {
      candidates = names;
      await migration();
    },
  };
};
