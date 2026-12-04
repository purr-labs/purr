// A call-recording fake of `Bun.secrets`. Values are stored under
// `${service}:${name}`, the spelling the older local fakes use, so a seeded
// legacy item reads `purr:github.com:U_1`.
//
// Two fakes built on one `data` map model two processes sharing one OS
// keychain: each fake is its own `BunSecrets` object, so a store's per-backend
// key cache gives each "process" its own slot.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BunSecrets } from "../../src/account/secrets.ts";
import {
  VAULT_FILE,
  decodeVault,
  encodeVault,
  generateVaultKey,
  parseVaultKey,
  vaultKeyName,
} from "../../src/account/vault.ts";

export interface FakeBunSecretsCall {
  op: "get" | "set" | "delete";
  name: string;
}

export type FakeBunSecrets = BunSecrets & {
  data: Map<string, string>;
  calls: FakeBunSecretsCall[];
  /** Every call throws this, after being recorded. */
  failWith?: Error;
  /** Calls for one item name throw its error, after being recorded. */
  failFor: Map<string, Error>;
  /** `get` answers `null` for these names even when the item exists (a locked collection). */
  nullFor: Set<string>;
  /** `set` resolves without storing anything. */
  dropSets: boolean;
};

export const createFakeBunSecrets = (opts?: { data?: Map<string, string> }): FakeBunSecrets => {
  const data = opts?.data ?? new Map<string, string>();
  const fake: FakeBunSecrets = {
    data,
    calls: [],
    failWith: undefined,
    failFor: new Map(),
    nullFor: new Set(),
    dropSets: false,
    async get(options) {
      fake.calls.push({ op: "get", name: options.name });
      fail(options.name);
      if (fake.nullFor.has(options.name)) return null;
      return data.get(`${options.service}:${options.name}`) ?? null;
    },
    async set(options) {
      fake.calls.push({ op: "set", name: options.name });
      fail(options.name);
      if (fake.dropSets) return;
      data.set(`${options.service}:${options.name}`, options.value);
    },
    async delete(options) {
      fake.calls.push({ op: "delete", name: options.name });
      fail(options.name);
      data.delete(`${options.service}:${options.name}`);
    },
  };
  const fail = (name: string): void => {
    const err = fake.failFor.get(name) ?? fake.failWith;
    if (err) throw err;
  };
  return fake;
};

/** The recorded calls as `"get vault-key/…"`, `"set github.com:U_1"`. */
export const keychainCalls = (fake: FakeBunSecrets): string[] =>
  fake.calls.map((call) => `${call.op} ${call.name}`);

/**
 * Another purr re-created the credential vault under a new key (its key item rewritten, the
 * vault re-encrypted): this process's cached key no longer opens it, so its next vault
 * operation reads the key from the keychain once more. With the vault, that fresh key read is
 * the only way the keychain can still refuse a save in a running process.
 */
export const rekeyVault = (dir: string, data: Map<string, string>): void => {
  const vaultPath = join(dir, VAULT_FILE);
  const itemKey = `purr:${vaultKeyName(vaultPath)}`;
  const oldKey = parseVaultKey(data.get(itemKey) ?? null);
  assert.ok(oldKey);
  const decoded = decodeVault(oldKey, readFileSync(vaultPath, "utf8"));
  assert.equal(decoded.kind, "ok");
  if (decoded.kind !== "ok") return;
  const fresh = generateVaultKey();
  const freshKey = parseVaultKey(fresh);
  assert.ok(freshKey);
  data.set(itemKey, fresh);
  writeFileSync(vaultPath, encodeVault(freshKey, decoded.payload));
};
