import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { acquireFileLock } from "./credentialLock.ts";

export interface BunSecrets {
  get(options: { service: string; name: string }): Promise<string | null>;
  set(options: { service: string; name: string; value: string }): Promise<void>;
  delete(options: { service: string; name: string }): Promise<void>;
}

declare const Bun: {
  secrets: BunSecrets;
};

export interface SecretStore {
  readonly kind: "keychain" | "file";
  get(n: string): Promise<string | null>;
  set(n: string, v: string): Promise<void>;
  delete(n: string): Promise<void>;
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  allowAgain(): void;
}

export class SecretStoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SecretStoreError";
  }
}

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

const SERVICE_NAME = "purr";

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

function sanitizeErrorMessage(err: unknown, secretValue?: string): string {
  let msg = err instanceof Error ? err.message : String(err);
  if (secretValue && secretValue.length > 0) {
    msg = msg.replaceAll(secretValue, "[REDACTED]");
  }
  return msg;
}

export const createSecretStore = (deps: {
  secrets?: typeof Bun.secrets | null;
  fallbackPath: string;
  keychainLockPath: string;
  isServiceUnavailable: (e: unknown) => boolean;
}): SecretStore => {
  const hasSecrets = Boolean(
    deps.secrets &&
    typeof deps.secrets.get === "function" &&
    typeof deps.secrets.set === "function" &&
    typeof deps.secrets.delete === "function",
  );
  // Once the fallback file exists, stick with "file" to avoid silent migration of a stored token
  // between the file store and keychain across restarts.
  let kind: "keychain" | "file" =
    !hasSecrets || existsSync(deps.fallbackPath) ? "file" : "keychain";
  let refused = false;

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

  return {
    get kind(): "keychain" | "file" {
      return kind;
    },
    allowAgain(): void {
      refused = false;
    },
    async get(n: string): Promise<string | null> {
      if (kind === "file" || !hasSecrets || !deps.secrets) {
        return fileStore.get(n);
      }
      if (refused) {
        throw new SecretStoreError("Secret store read failed: keychain access refused");
      }
      try {
        return await deps.secrets.get({ service: SERVICE_NAME, name: n });
      } catch (err: unknown) {
        if (deps.isServiceUnavailable(err)) {
          kind = "file";
          return fileStore.get(n);
        }
        refused = true;
        throw new SecretStoreError(`Secret store read failed: ${sanitizeErrorMessage(err)}`, {
          cause: err,
        });
      }
    },
    async set(n: string, v: string): Promise<void> {
      if (kind === "file" || !hasSecrets || !deps.secrets) {
        return fileStore.set(n, v);
      }
      if (refused) {
        throw new SecretStoreError("Secret store write failed: keychain access refused");
      }
      try {
        await deps.secrets.set({ service: SERVICE_NAME, name: n, value: v });
      } catch (err: unknown) {
        if (deps.isServiceUnavailable(err)) {
          kind = "file";
          return fileStore.set(n, v);
        }
        refused = true;
        throw new SecretStoreError(`Secret store write failed: ${sanitizeErrorMessage(err, v)}`, {
          cause: err,
        });
      }
    },
    async delete(n: string): Promise<void> {
      if (kind === "file" || !hasSecrets || !deps.secrets) {
        return fileStore.delete(n);
      }
      if (refused) {
        throw new SecretStoreError("Secret store delete failed: keychain access refused");
      }
      try {
        await deps.secrets.delete({ service: SERVICE_NAME, name: n });
      } catch (err: unknown) {
        if (deps.isServiceUnavailable(err)) {
          kind = "file";
          return fileStore.delete(n);
        }
        refused = true;
        throw new SecretStoreError(`Secret store delete failed: ${sanitizeErrorMessage(err)}`, {
          cause: err,
        });
      }
    },
    async exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const lockPath = kind === "keychain" ? deps.keychainLockPath : `${deps.fallbackPath}.lock`;
      const release = await acquireFileLock(lockPath);
      try {
        return await fn();
      } finally {
        await release();
      }
    },
  };
};
