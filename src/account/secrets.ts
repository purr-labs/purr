// The secret store for one host's stored credentials.
//
// Where the keychain works, every credential lives in one encrypted file, the
// credential vault, opened with one random key kept in the OS keychain
// (`vaultStore.ts`): the key is read at most once per process, so identity
// operations make no keychain call and, on macOS, ask for no password. Hosts
// whose `credentials.json` exists (no secret service when they first signed
// in) keep that plaintext file.
//
// The backing (spec §4.1) is decided from the files on disk and re-evaluated
// on every operation: the host's `credentials.json` → file; else the vault →
// vault, even without a working keychain (an inaccessible vault is a storage
// error, never a reason to start a plaintext file that would hide it); else no
// `Bun.secrets` → file; else vault. The only transition to file, when the
// secret service is unavailable at key creation, happens under the lock after
// re-checking that neither file exists, so two stores for one host never split
// it. `exclusive` takes one lock, `credentials.lock`, for both backings; while
// the vault backs the host, `set` and `delete` run only inside it.
//
// `vaultStore.ts` holds the rest: the transaction rule, the keychain calls
// that may still run under the lock, the boot migration of older per-identity
// keychain items, and why Windows retains those items instead of deleting them.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { SecretStoreError, type BunSecrets, type SecretStore } from "./secretStoreTypes.ts";
import { VAULT_FILE } from "./vault.ts";
import {
  BackingChangedError,
  createVaultStore,
  SecretServiceUnavailableError,
  type VaultStoreIo,
} from "./vaultStore.ts";

export { SecretStoreError, type BunSecrets, type SecretStore } from "./secretStoreTypes.ts";

declare const Bun: {
  secrets: BunSecrets;
};

export const defaultIsServiceUnavailable = (err: unknown): boolean => {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();

  // If the error indicates authentication failure, locked keychain, collection path missing,
  // or user cancellation/denial, it is NOT "service unavailable".
  if (
    msg.includes("passphrase") ||
    msg.includes("user interaction is not allowed") ||
    msg.includes("cannot unlock") ||
    msg.includes("unlock collection") ||
    msg.includes("access denied") ||
    msg.includes("denied") ||
    msg.includes("locked") ||
    msg.includes("canceled") ||
    msg.includes("cancelled") ||
    msg.includes("object does not exist at path")
  ) {
    return false;
  }

  // Only "no secret service at all" (no D-Bus session / org.freedesktop.secrets not provided / cannot autolaunch D-Bus / libsecret missing)
  return (
    msg.includes("cannot autolaunch d-bus") ||
    msg.includes("org.freedesktop.secrets was not provided") ||
    msg.includes("no secret service") ||
    msg.includes("libsecret missing") ||
    msg.includes("cannot load libsecret") ||
    msg.includes("libsecret not present") ||
    msg.includes("libsecret library not found") ||
    msg.includes("cannot find libsecret") ||
    msg.includes("cannot connect to d-bus") ||
    msg.includes("d-bus not present")
  );
};

function loadFallback(path: string): Record<string, string> {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const result: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") {
          result[k] = v;
        }
      }
      return result;
    }
    return {};
  } catch {
    return {};
  }
}

function saveFallback(path: string, data: Record<string, string>): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.tmp-${randomUUID()}`);
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
  try {
    renameSync(tmpPath, path);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

export const createSecretStore = (deps: {
  secrets?: typeof Bun.secrets | null;
  fallbackPath: string;
  keychainLockPath: string;
  isServiceUnavailable: (e: unknown) => boolean;
  /** Test seam: the vault's storage semantics (e.g. `platform`); production uses the host's. */
  io?: VaultStoreIo;
}): SecretStore => {
  const vaultPath = join(dirname(deps.keychainLockPath), VAULT_FILE);
  const vault = createVaultStore({
    secrets: deps.secrets,
    vaultPath,
    lockPath: deps.keychainLockPath,
    fallbackPath: deps.fallbackPath,
    isServiceUnavailable: deps.isServiceUnavailable,
    io: deps.io,
  });
  let kind: "keychain" | "file" = vault.backing() === "file" ? "file" : "keychain";
  /** Re-applies the backing rule from the files on disk; `kind` follows it. */
  const follow = (): "keychain" | "file" => {
    kind = vault.backing() === "file" ? "file" : "keychain";
    return kind;
  };

  const fileStore = {
    async get(n: string): Promise<string | null> {
      const data = loadFallback(deps.fallbackPath);
      return data[n] ?? null;
    },
    async set(n: string, v: string): Promise<void> {
      const data = loadFallback(deps.fallbackPath);
      data[n] = v;
      saveFallback(deps.fallbackPath, data);
    },
    async delete(n: string): Promise<void> {
      const data = loadFallback(deps.fallbackPath);
      if (n in data) {
        delete data[n];
        saveFallback(deps.fallbackPath, data);
      }
    },
  };

  /**
   * A vault write, or, when the secret service turned out unavailable at key creation, the
   * transition to the plaintext file. Runs inside the transaction `vault` requires, so the
   * re-check that neither file exists and the file's first write are under the lock.
   */
  async function write(
    op: "write" | "delete",
    vaultWrite: () => Promise<void>,
    fileWrite: () => Promise<void>,
  ): Promise<void> {
    if (follow() === "file") return fileWrite();
    try {
      await vaultWrite();
    } catch (err: unknown) {
      if (!(err instanceof SecretServiceUnavailableError)) throw err;
      if (existsSync(vaultPath)) {
        throw new SecretStoreError(`Secret store ${op} failed: secret service unavailable`);
      }
      kind = "file";
      await fileWrite();
    }
  }

  return {
    get kind(): "keychain" | "file" {
      return kind;
    },
    allowAgain(): void {
      vault.allowAgain();
    },
    async get(n: string): Promise<string | null> {
      if (follow() === "file") return fileStore.get(n);
      try {
        return await vault.get(n);
      } catch (err: unknown) {
        // The host switched to the plaintext file during the read: the file answers it.
        if (err instanceof BackingChangedError && follow() === "file") return fileStore.get(n);
        if (err instanceof BackingChangedError) {
          throw new SecretStoreError("Secret store read failed: saved sign-ins could not be read");
        }
        throw err;
      }
    },
    async set(n: string, v: string): Promise<void> {
      await write(
        "write",
        () => vault.set(n, v),
        () => fileStore.set(n, v),
      );
    },
    async delete(n: string): Promise<void> {
      await write(
        "delete",
        () => vault.delete(n),
        () => fileStore.delete(n),
      );
    },
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
      return vault.exclusive(fn);
    },
    async migrateLegacy(candidates: () => readonly string[]): Promise<void> {
      if (follow() === "file") return;
      await vault.migrateLegacy(candidates);
    },
  };
};
