// The macOS regression: "Use" on a stored GitHub App identity asked for the Mac
// password four or five times, one keychain access check per call (each
// identity was its own item; a switch did get, get, set). With the credential
// vault a migrated process reads one key item at boot and nothing after.
//
// Fixture: an old install. Two per-identity App items, U_2's access token
// expired, settings listing both with U_1 active. Process 1 boots and migrates
// (moving and deleting the legacy items); process 2 is the steady state. Each
// process is a fresh fake keychain on the shared `data`, a fresh store and a
// fresh account.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAccount, serializeCredential, type Lease } from "../src/account/account.ts";
import { createInMemorySettingsStore, type StoredIdentity } from "../src/account/settings.ts";
import { createSecretStore } from "../src/account/secrets.ts";
import { VAULT_FILE, decodeVault, parseVaultKey } from "../src/account/vault.ts";
import { createInMemoryFingerprintStore } from "./helpers/accountFakes.ts";
import {
  createFakeBunSecrets,
  keychainCalls,
  POSIX_STORAGE,
  vaultKeyItemOf,
} from "./helpers/fakeBunSecrets.ts";
import type { VaultStoreIo } from "../src/account/vaultStore.ts";
import { tmpDir } from "./helpers/tmp.ts";

const NOW = 1_000_000;
const appIdentity = (login: string): StoredIdentity => ({
  userId: `U_${login.slice(-1)}`,
  login,
  source: "app",
  confirmed: true,
  addedAt: new Date(1).toISOString(),
  color: "teal",
});

const oldInstall = (t: TestContext, io: VaultStoreIo = POSIX_STORAGE) => {
  const dir = tmpDir(t, "purr-prompt-count-");
  const data = new Map<string, string>();
  data.set(
    "purr:github.com:U_1",
    serializeCredential({
      accessToken: "tok_1",
      refreshToken: "ref_1",
      expiresAt: NOW + 3600_000,
      clientId: "client_purr",
    }),
  );
  data.set(
    "purr:github.com:U_2",
    serializeCredential({
      accessToken: "tok_2_expired",
      refreshToken: "ref_2",
      expiresAt: NOW - 1,
      clientId: "client_purr",
    }),
  );
  const settings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "U_1",
    identities: [appIdentity("user1"), appIdentity("user2")],
  });
  const refreshes: string[] = [];
  const viewers = new Map([
    ["tok_1", { id: "U_1", login: "user1" }],
    ["tok_2_expired", { id: "U_2", login: "user2" }],
    ["tok_2_rotated", { id: "U_2", login: "user2" }],
  ]);
  const vaultPath = join(dir, VAULT_FILE);
  const keyName = (): string => vaultKeyItemOf(vaultPath);

  /** One purr process: its own keychain client, store and account. */
  const boot = async () => {
    const fake = createFakeBunSecrets({ data });
    const account = createAccount({
      host: "github.com",
      readGhToken: async () => null,
      fetchViewer: async (lease: Lease) => {
        const viewer = viewers.get(lease.authorize("https://api.github.com/graphql") ?? "");
        if (!viewer) throw Object.assign(new Error("Bad credentials"), { status: 401 });
        return viewer;
      },
      fingerprints: createInMemoryFingerprintStore(),
      now: () => NOW,
      settings,
      secrets: createSecretStore({
        secrets: fake,
        fallbackPath: join(dir, "github.com", "credentials.json"),
        keychainLockPath: join(dir, "credentials.lock"),
        isServiceUnavailable: () => false,
        io,
      }),
      clientId: "client_purr",
      platform: "darwin",
      fetch: async (_url, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        const refreshToken = new URLSearchParams(body).get("refresh_token") ?? "";
        refreshes.push(refreshToken);
        assert.equal(refreshToken, "ref_2", "only U_2's expired pair is refreshed");
        return new Response(
          JSON.stringify({
            access_token: "tok_2_rotated",
            refresh_token: "ref_2_rotated",
            expires_in: 28800,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    await account.ready;
    return { account, fake };
  };

  const vaultEntry = (name: string): string | undefined => {
    const key = parseVaultKey(data.get(`purr:${keyName()}`) ?? null);
    assert.ok(key);
    const decoded = decodeVault(key, readFileSync(vaultPath, "utf8"));
    assert.equal(decoded.kind, "ok");
    return decoded.kind === "ok" ? decoded.payload.entries[name] : undefined;
  };

  return { data, keyName, refreshes, boot, vaultEntry };
};

/** Process 1 migrates; process 2 boots on the migrated install. */
const steadyState = async (t: TestContext, io?: VaultStoreIo) => {
  const install = oldInstall(t, io);
  const first = await install.boot();
  assert.equal(first.account.state().kind, "signed-in");
  const second = await install.boot();
  return { ...install, ...second };
};

void test("after migration, boot makes exactly one keychain call", async (t) => {
  const { account, fake, keyName, data } = await steadyState(t);
  assert.deepEqual(keychainCalls(fake), [`get ${keyName()}`]);
  const state = account.state();
  assert.equal(state.kind === "signed-in" && state.principal.userId, "U_1");
  assert.equal(data.has("purr:github.com:U_1"), false, "process 1 moved U_1");
  assert.equal(data.has("purr:github.com:U_2"), false, "process 1 moved U_2");
});

void test("Use on an expired app identity makes zero keychain calls", async (t) => {
  // The host's own storage semantics: the zero-call claim holds on every platform.
  const { account, fake, refreshes, vaultEntry } = await steadyState(t, {});
  const afterBoot = keychainCalls(fake);

  const principal = await account.activateIdentity("U_2");
  assert.deepEqual(keychainCalls(fake), afterBoot, "no keychain call for the switch");
  assert.equal(principal.userId, "U_2");
  const state = account.state();
  assert.equal(state.kind === "signed-in" && state.principal.userId, "U_2");
  assert.deepEqual(refreshes, ["ref_2"], "the expired pair was refreshed once");
  assert.match(vaultEntry("github.com:U_2") ?? "", /"refreshToken":"ref_2_rotated"/);
});
