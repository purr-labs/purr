import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import {
  createAccount,
  SignedOutError,
  type AccountServe,
  type Lease,
  type Viewer,
} from "../src/account/account.ts";
import {
  createInMemorySettingsStore,
  type AccountSettingsData,
  type StoredIdentity,
} from "../src/account/settings.ts";
import {
  createSecretStore,
  defaultIsServiceUnavailable,
  type SecretStore,
} from "../src/account/secrets.ts";
import { VAULT_FILE, decodeVault, parseVaultKey, vaultKeyScope } from "../src/account/vault.ts";
import {
  createFakeBunSecrets,
  keychainCalls,
  POSIX_STORAGE,
  vaultKeyItemOf,
  type FakeBunSecrets,
} from "./helpers/fakeBunSecrets.ts";
import type { VaultStoreIo } from "../src/account/vaultStore.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createConnectivity } from "../src/connectivity.ts";
import { createGitHub } from "../src/github.ts";
import { AccountUnconfirmedError } from "../src/githubTransport.ts";
import { addEntry, loadOutbox, replayOutbox, type ReplayDeps } from "../src/outbox.ts";
import { withWriteLease } from "../src/writeLease.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import {
  createInMemoryFingerprintStore,
  createInMemorySecretStore,
  ghIdentity,
  identityHarness,
} from "./helpers/accountFakes.ts";
import { createFakeGitHubEngine } from "./helpers/fakeGitHubEngine.ts";
import { tmpDir } from "./helpers/tmp.ts";

// Boot and migration rows (spec §13): what each settings shape loads, and
// which identity entry it leaves behind.

const viewerOf = (login: string): Viewer => ({ id: `U_${login}`, login });
const tokenIdentity = (login: string): StoredIdentity => ({
  userId: `U_${login}`,
  login,
  source: "token",
  confirmed: true,
  addedAt: new Date(1).toISOString(),
  color: "teal",
});

void test("settings with identities load the active identity's credential", async () => {
  const token = identityHarness({
    settings: {
      mode: { source: "token" },
      activeUserId: "U_bob",
      identities: [ghIdentity("octocat"), tokenIdentity("bob")],
    },
    seed: (f) => {
      f.secrets.data.set("github.com:U_bob", "tok_bob");
      f.know("tok_bob", "bob");
    },
  });
  await token.account.ready;
  const state = token.account.state();
  assert.equal(state.kind === "signed-in" && state.principal.login, "bob");
  assert.equal(state.kind === "signed-in" && state.source, "token");
  assert.deepEqual(token.ghReads, [], "gh is not read for a token identity");

  const gh = identityHarness({
    settings: {
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat"), tokenIdentity("bob")],
    },
    seed: (f) => {
      f.gh.set("octocat", "tok_octo");
      f.gh.set("bob", "tok_bob_gh");
      f.ghActive.name = "bob";
      f.know("tok_octo", "octocat");
    },
  });
  await gh.account.ready;
  assert.equal((await gh.account.lease()).principal?.login, "octocat");
  assert.deepEqual(gh.ghReads, ["octocat"], "the gh read is pinned to the identity");
});

void test("a legacy app or token file with activeUserId loads from the keychain and records a confirmed identity from the fingerprint principal", async () => {
  const h = identityHarness({
    settings: { mode: { source: "token" }, activeUserId: "U_jane" },
    seed: (f) => {
      f.secrets.data.set("github.com:U_jane", "tok_jane");
      f.know("tok_jane", "jane");
    },
  });
  await h.account.ready;

  assert.equal(h.account.state().kind, "signed-in");
  assert.deepEqual(h.viewerCalls, [], "the login comes from the fingerprint principal");
  assert.deepEqual(
    h.account.identities().map((i) => [i.userId, i.login, i.source, i.confirmed]),
    [["U_jane", "jane", "token", true]],
  );
  assert.equal(h.settings.get().activeUserId, "U_jane");
  assert.equal(h.account.confirmed(), true, "an explicit sign-in starts confirmed");
});

void test("a legacy token with an unknown fingerprint is verified and takes its login from GitHub", async () => {
  const h = identityHarness({
    settings: { mode: { source: "token" }, activeUserId: "U_jane" },
    seed: (f) => {
      f.secrets.data.set("github.com:U_jane", "tok_jane");
      f.viewers.set("tok_jane", viewerOf("jane"));
    },
  });
  await h.account.ready;

  assert.deepEqual(h.viewerCalls, ["tok_jane"]);
  assert.deepEqual(
    h.account.identities().map((i) => [i.userId, i.login, i.confirmed]),
    [["U_jane", "jane", true]],
  );
  assert.equal((await h.account.lease()).writable, true);
});

void test("activeUserId without its identity entry (a filtered entry) loads from the keychain and records it", async () => {
  const h = identityHarness({
    settings: { mode: { source: "token" }, activeUserId: "U_jane", identities: [] },
    seed: (f) => {
      f.secrets.data.set("github.com:U_jane", "tok_jane");
      f.know("tok_jane", "jane");
    },
  });
  await h.account.ready;

  assert.equal(h.account.state().kind, "signed-in");
  assert.deepEqual(
    h.account.identities().map((i) => i.userId),
    ["U_jane"],
  );
});

void test('a legacy {source:"gh"} file reads gh unpinned once, records an unconfirmed identity pinned to the verified login, and reads pinned from then on', async () => {
  const h = identityHarness({
    settings: { mode: { source: "gh" } },
    seed: (f) => {
      f.gh.set("jane", "tok_jane");
      f.ghActive.name = "jane";
      f.viewers.set("tok_jane", viewerOf("jane"));
    },
  });
  await h.account.ready;

  assert.equal(h.account.state().kind, "signed-in");
  assert.deepEqual(h.ghReads, [null], "the legacy read is unpinned");
  assert.deepEqual(h.account.identities(), [
    {
      userId: "U_jane",
      login: "jane",
      ghAccount: "jane",
      source: "gh",
      confirmed: false,
      addedAt: new Date(1_000_000).toISOString(),
      color: "purple",
    },
  ]);
  assert.equal(h.settings.get().activeUserId, "U_jane");
  assert.equal(h.account.confirmed(), false);

  h.advance(60_000);
  await h.account.lease();
  assert.deepEqual(h.ghReads, [null, "jane"], "after migration, reads are pinned");
});

void test("legacy auto boots offline from the fingerprint principal", async () => {
  const h = identityHarness({
    settings: { mode: "auto" },
    hasPriorState: true,
    seed: (f) => {
      f.gh.set("jane", "tok_jane");
      f.ghActive.name = "jane";
      f.know("tok_jane", "jane");
      f.viewerHook.fn = async () => {
        throw new Error("network down: dial tcp: i/o timeout");
      };
    },
  });
  await h.account.ready;

  const lease = await h.account.lease();
  assert.equal(lease.principal?.login, "jane");
  assert.equal(lease.writable, false, "unconfirmed: reads work, writes wait");
  assert.deepEqual(h.viewerCalls, [], "offline: no viewer fetch was needed");
  assert.deepEqual(
    h.account.identities().map((i) => [i.login, i.ghAccount, i.source, i.confirmed]),
    [["jane", "jane", "gh", false]],
  );
});

void test("a known-fingerprint legacy gh boot whose login names gh's account lists no gh accounts", async () => {
  let lists = 0;
  const h = identityHarness({
    settings: { mode: "auto" },
    hasPriorState: true,
    listGhAccounts: async () => {
      lists++; // `gh auth status` checks every token with GitHub
      return { supported: true, installed: true, accounts: [{ name: "jane", active: true }] };
    },
    seed: (f) => {
      f.gh.set("jane", "tok_jane");
      f.ghActive.name = "jane";
      f.know("tok_jane", "jane");
    },
  });
  await h.account.ready;
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

  assert.deepEqual(h.ghReads, [null], "one unpinned read, no other credential read");
  assert.equal((await h.account.lease()).principal?.login, "jane");
  assert.deepEqual(
    h.account.identities().map((i) => [i.login, i.ghAccount]),
    [["jane", "jane"]],
  );
  assert.deepEqual(h.viewerCalls, []);
  assert.deepEqual({ lists }, { lists: 0 });

  // Choosing an account still asks gh for its list.
  await h.account.ghAccounts();
  assert.deepEqual({ lists }, { lists: 1 });
});

void test("legacy auto with an unknown fingerprint verifies, and names the gh account by the login when gh does not list it", async () => {
  const h = identityHarness({
    settings: { mode: "auto" },
    hasPriorState: true,
    seed: (f) => {
      f.gh.set("work", "tok_jane"); // e.g. GH_TOKEN: gh lists no account named jane
      f.ghActive.name = "work";
      f.viewers.set("tok_jane", viewerOf("jane"));
    },
  });
  await h.account.ready;

  assert.deepEqual(h.viewerCalls, ["tok_jane"]);
  assert.deepEqual(
    h.account.identities().map((i) => [i.login, i.ghAccount, i.confirmed]),
    [["jane", "jane", false]],
  );
  assert.equal(h.account.confirmed(), false);
});

void test("a fresh install reads nothing from gh, even after the TTL", async () => {
  const h = identityHarness({
    settings: { mode: "auto" },
    hasPriorState: false,
    seed: (f) => {
      f.gh.set("jane", "tok_jane");
      f.ghActive.name = "jane";
      f.know("tok_jane", "jane");
    },
  });
  await h.account.ready;
  assert.deepEqual(h.account.state(), { kind: "signed-out", reason: "none" });

  h.advance(120_000);
  await assert.rejects(h.account.lease(), SignedOutError);
  assert.deepEqual(h.ghReads, [], "purr never picks a source silently");
  assert.deepEqual(h.account.identities(), []);
  assert.equal(h.account.confirmed(), true, "nothing is waiting for a confirmation");
});

void test("a signed-out file has no identities and reads nothing", async () => {
  const h = identityHarness({
    settings: { mode: "signed-out" },
    hasPriorState: true,
    seed: (f) => {
      f.gh.set("jane", "tok_jane");
      f.ghActive.name = "jane";
    },
  });
  await h.account.ready;

  assert.deepEqual(h.account.state(), { kind: "signed-out", reason: "user" });
  assert.deepEqual(h.account.identities(), []);
  assert.deepEqual(h.ghReads, []);
});

void test("a legacy boot with an unknown fingerprint sends no queued outbox entry before confirm", async (t) => {
  const dir = tmpDir(t, "purr-migration-outbox-");
  const h = identityHarness({
    settings: { mode: "auto" },
    hasPriorState: true,
    seed: (f) => {
      f.gh.set("jane", "tok_jane");
      f.ghActive.name = "jane";
      f.viewers.set("tok_jane", viewerOf("jane"));
    },
  });
  await h.account.ready;
  assert.equal(h.account.state().kind, "signed-in");

  const engine = createFakeGitHubEngine();
  t.after(() => engine.dispose());
  engine.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C1" } } } } }),
  );
  const github = createGitHub({
    http: engine.httpTransport({ account: h.account }),
    account: h.account,
    connectivity: createConnectivity(),
    scope: createDisposerScope(),
  });
  const jane = { host: "github.com", userId: "U_jane", login: "jane" };
  addEntry(
    "octo/smoke",
    1,
    "PR_smoke1",
    { kind: "conversation", body: "queued offline" },
    jane,
    dir,
  );

  const sent = (): number =>
    engine.requests().filter((r) => JSON.stringify(r.body ?? "").includes("addComment(")).length;
  // The server's reconnect replay, as `runReplay` does it.
  const replay = async (): Promise<void> => {
    await withWriteLease(h.account, github, null, async (gh, lease) => {
      const deps: ReplayDeps = {
        addReviewComment: async () => {
          throw new Error("unexpected");
        },
        addSingleComment: async () => {
          throw new Error("unexpected");
        },
        replyToThread: async () => {
          throw new Error("unexpected");
        },
        addConversationComment: (target, body) =>
          gh.addConversationComment(target.pullRequestId, body),
      };
      const box = loadOutbox("octo/smoke", 1, dir);
      assert.ok(box);
      await replayOutbox(box, deps, lease.principal, dir);
    });
  };

  // Background writes wait for confirmation rather than fail.
  const waiting = replay();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent(), 0, "nothing posts on an unconfirmed credential");
  assert.equal(loadOutbox("octo/smoke", 1, dir)?.entries.length, 1);

  // A write that bypasses admission is refused by the transport, as unconfirmed.
  const direct = github.withLease(await h.account.lease());
  await assert.rejects(direct.addConversationComment("PR_1", "bypass"), AccountUnconfirmedError);
  assert.equal(sent(), 0);

  await h.account.confirm("U_jane");
  await waiting;
  assert.equal(sent(), 1, "after confirm the waiting replay sends the queued entry");
  assert.equal(loadOutbox("octo/smoke", 1, dir)?.entries.length ?? 0, 0);
});

void test("a legacy gh install is unconfirmed from construction, before boot finishes", async () => {
  const auto = identityHarness({
    settings: { mode: "auto" },
    hasPriorState: true,
    seed: (f) => {
      f.gh.set("jane", "tok_jane");
      f.ghActive.name = "jane";
      f.know("tok_jane", "jane");
    },
  });
  assert.equal(
    auto.account.confirmed(),
    false,
    "no window where a legacy install reads as confirmed",
  );
  const explicitGh = identityHarness({ settings: { mode: { source: "gh" } } });
  assert.equal(explicitGh.account.confirmed(), false);
  const fresh = identityHarness({ settings: { mode: "auto" }, hasPriorState: false });
  assert.equal(fresh.account.confirmed(), true);
  await Promise.all([auto.account.ready, explicitGh.account.ready, fresh.account.ready]);
  assert.equal(auto.account.confirmed(), false);
});

void test("a legacy entry is not written for a principal the state left while it waited for the lock", async () => {
  const h = identityHarness({
    settings: { mode: "auto" },
    hasPriorState: true,
    seed: (f) => {
      f.gh.set("jane", "tok_jane");
      f.ghActive.name = "jane";
      f.viewerHook.fn = async () => {
        throw new Error("network down: dial tcp: i/o timeout");
      };
    },
  });
  await h.account.ready;
  assert.equal(h.account.state().kind, "unverified");

  // Another purr holds the credential lock.
  const lock = Promise.withResolvers<void>();
  const exclusive = h.secrets.exclusive.bind(h.secrets);
  h.secrets.exclusive = <T>(fn: () => Promise<T>): Promise<T> =>
    exclusive(async () => {
      await lock.promise;
      return await fn();
    });

  // GitHub answers: jane is verified, and her entry waits for the lock.
  h.viewerHook.fn = null;
  h.viewers.set("tok_jane", viewerOf("jane"));
  h.advance(5_000);
  const lease = await h.account.lease();
  assert.equal(lease.principal?.login, "jane");

  // Meanwhile gh switches to bob, and a 401 makes purr follow it.
  h.gh.set("bob", "tok_bob");
  h.ghActive.name = "bob";
  h.know("tok_bob", "bob");
  const report = h.account.reportUnauthorized(lease, fingerprint("tok_jane"));
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  const moved = h.account.state();
  assert.equal(moved.kind === "signed-in" && moved.principal.login, "bob");

  lock.resolve();
  await report;
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

  assert.equal(h.settings.get().activeUserId, "U_bob", "the entry follows the state");
  assert.deepEqual(
    h.account.identities().map((i) => i.login),
    ["bob"],
  );
});

void test("a viewer-verified legacy gh migration lists no gh accounts and keeps the verified login", async () => {
  let lists = 0;
  const h = identityHarness({
    settings: { mode: { source: "gh" } },
    listGhAccounts: async () => {
      lists++;
      return { supported: true, installed: true, accounts: [{ name: "Jane", active: true }] };
    },
    seed: (f) => {
      f.gh.set("Jane", "tok_jane"); // gh spelling the name differently: the failure path's case
      f.ghActive.name = "Jane";
      f.viewers.set("tok_jane", viewerOf("jane"));
    },
  });
  await h.account.ready;
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

  assert.deepEqual(h.viewerCalls, ["tok_jane"]);
  assert.deepEqual(h.ghReads, [null]);
  assert.deepEqual({ lists }, { lists: 0 });
  assert.deepEqual(
    h.account.identities().map((i) => [i.login, i.ghAccount, i.confirmed]),
    [["jane", "jane", false]],
  );

  // gh's active account moves to bob; the next refresh's pinned read misses "jane".
  h.gh.set("bob", "tok_bob");
  h.ghActive.name = "bob";
  h.viewers.set("tok_bob", viewerOf("bob"));
  h.advance(60_000);
  assert.equal((await h.account.lease()).principal?.login, "jane", "still jane, not bob");
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(h.account.state().kind, "signed-in");
  assert.deepEqual({ lists }, { lists: 1 }, "gh listed once, at the miss");
  assert.deepEqual(h.ghReads, [null, "jane", "Jane"], "read again under gh's spelling");
  assert.deepEqual(
    h.account.identities().map((i) => [i.login, i.ghAccount]),
    [["jane", "Jane"]],
    "gh's spelling is saved",
  );

  h.advance(60_000);
  assert.equal((await h.account.lease()).principal?.login, "jane");
  assert.deepEqual({ lists }, { lists: 1 }, "later refreshes list nothing");
  assert.deepEqual(h.ghReads, [null, "jane", "Jane", "Jane"]);
});

for (const source of ["token", "gh"] as const) {
  void test(`a legacy ${source} migration that reaches the lock after a sign-out elsewhere writes nothing and leaves the account signed out`, async () => {
    // Two purr processes over one legacy install: shared settings and keychain.
    const settings = createInMemorySettingsStore(
      source === "gh"
        ? { mode: { source: "gh" } }
        : { mode: { source: "token" }, activeUserId: "U_jane" },
    );
    const secrets = createInMemorySecretStore();
    if (source === "token") secrets.data.set("github.com:U_jane", "tok_jane");
    const purr = (fetchViewer: () => Promise<Viewer>, secretStore: typeof secrets) => {
      const fingerprints = createInMemoryFingerprintStore();
      return createAccount({
        host: "github.com",
        readGhToken: async () => (source === "gh" ? "tok_jane" : null),
        fetchViewer,
        fingerprints,
        settings,
        secrets: secretStore,
        now: () => 1_000_000,
      });
    };
    // A's migration asks for the lock; the test decides when it gets in line.
    const asked = Promise.withResolvers<void>();
    const admit = Promise.withResolvers<void>();
    const viewer = Promise.withResolvers<Viewer>();
    const a = purr(() => viewer.promise, {
      ...secrets,
      exclusive: async <T>(fn: () => Promise<T>): Promise<T> => {
        asked.resolve();
        await admit.promise;
        return await secrets.exclusive(fn);
      },
    });
    let aReady = false;
    void a.ready.then(() => {
      aReady = true;
    });
    const b = purr(async () => viewerOf("jane"), secrets);
    await b.ready;
    assert.equal(a.state().kind, "unverified");

    // A verifies jane and decides to record her; its write waits for the lock.
    viewer.resolve(viewerOf("jane"));
    await asked.promise;
    // B signs out before A's write gets the lock.
    await b.signOut();
    assert.equal(settings.get().mode, "signed-out");
    assert.equal(secrets.data.size, 0);
    assert.equal(aReady, false, "ready waits for the pending legacy write");

    admit.resolve();
    await a.ready;
    assert.equal(settings.get().mode, "signed-out", "the stale migration wrote nothing");
    assert.equal(settings.get().activeUserId, undefined);
    assert.equal(a.state().kind, "signed-out");
    await assert.rejects(a.lease(), SignedOutError);
  });
}

void test("a legacy entry written while boot and verification both finish takes the lock once, and ready waits for it", async () => {
  const lock = Promise.withResolvers<void>();
  let requests = 0;
  const h = identityHarness({
    settings: { mode: { source: "token" }, activeUserId: "U_jane" },
    seed: (f) => {
      f.secrets.data.set("github.com:U_jane", "tok_jane");
      f.viewers.set("tok_jane", viewerOf("jane"));
      const exclusive = f.secrets.exclusive.bind(f.secrets);
      f.secrets.exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
        requests++;
        return exclusive(async () => {
          await lock.promise;
          return await fn();
        });
      };
    },
  });
  let ready = false;
  void h.account.ready.then(() => {
    ready = true;
  });
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(h.account.state().kind, "signed-in");
  assert.equal(ready, false, "ready waits for the entry");

  lock.resolve();
  await h.account.ready;
  assert.equal(requests, 1, "one write for one legacy identity");
  assert.deepEqual(
    h.account.identities().map((i) => [i.login, i.source]),
    [["jane", "token"]],
  );
});

// ---------------------------------------------------------------------------
// The credential vault at boot (spec §8): createAccount over a real secret store
// on a fake keychain.
// ---------------------------------------------------------------------------

const appIdentity = (login: string): StoredIdentity => ({ ...tokenIdentity(login), source: "app" });

/** One state root and its keychain `data`; `account()` boots "a process" on a fresh fake. */
const vaultHarness = (t: TestContext) => {
  const dir = tmpDir(t, "purr-vault-account-");
  const data = new Map<string, string>();
  const vaultPath = join(dir, VAULT_FILE);
  const keyName = vaultKeyScope(vaultPath);
  const storeOn = (
    secrets: FakeBunSecrets,
    host = "github.com",
    io: VaultStoreIo = POSIX_STORAGE,
  ): SecretStore =>
    createSecretStore({
      secrets,
      fallbackPath: join(dir, host, "credentials.json"),
      keychainLockPath: join(dir, "credentials.lock"),
      isServiceUnavailable: defaultIsServiceUnavailable,
      io,
    });
  const viewers = new Map<string, Viewer>();
  const account = (opts: {
    settings: AccountSettingsData;
    fake?: FakeBunSecrets;
    secrets?: SecretStore;
    serve?: AccountServe;
    gh?: string;
  }) => {
    const fake = opts.fake ?? createFakeBunSecrets({ data });
    const settings = createInMemorySettingsStore(opts.settings);
    const secrets = opts.secrets ?? storeOn(fake);
    const created = createAccount({
      host: "github.com",
      readGhToken: async () => opts.gh ?? null,
      listGhAccounts: async () => ({ accounts: [], supported: false, installed: true }),
      fetchViewer: async (lease: Lease) => {
        const token = lease.authorize("https://api.github.com/graphql");
        const viewer = token === null ? undefined : viewers.get(token);
        if (!viewer) throw Object.assign(new Error("Bad credentials"), { status: 401 });
        return viewer;
      },
      fingerprints: createInMemoryFingerprintStore(),
      now: () => 1_000_000,
      settings,
      secrets,
      platform: "darwin",
      ...(opts.serve ? { serve: opts.serve } : {}),
    });
    return { account: created, fake, settings, secrets };
  };
  const vaultEntries = (): Record<string, string> => {
    const key = parseVaultKey(data.get(`purr:${vaultKeyItemOf(vaultPath)}`) ?? null);
    assert.ok(key);
    assert.ok(existsSync(vaultPath));
    const decoded = decodeVault(key, readFileSync(vaultPath, "utf8"));
    assert.equal(decoded.kind, "ok");
    return decoded.kind === "ok" ? decoded.payload.entries : {};
  };
  /**
   * Another host's sign-in, saved through the vault on this state root, with its cleanup done
   * (its process booted since): no legacy delete is owed.
   */
  const seedOtherHost = async (): Promise<void> => {
    const other = storeOn(createFakeBunSecrets({ data }), "ghe.example.com");
    await other.exclusive(() => other.set("ghe.example.com:U_9", "other-host"));
    await other.migrateLegacy?.(() => []);
    assert.equal(existsSync(join(dir, "credential-vault.cleanup")), false);
  };
  return { dir, data, keyName, vaultPath, viewers, account, storeOn, vaultEntries, seedOtherHost };
};

void test("boot migrates every listed app and token identity, not gh ones", async (t) => {
  const h = vaultHarness(t);
  h.data.set("purr:github.com:U_alice", "tok_alice");
  h.data.set("purr:github.com:U_bob", "tok_bob");
  h.data.set("purr:github.com:U_octocat", "not-a-purr-item");
  h.viewers.set("tok_alice", viewerOf("alice"));
  const { account, fake } = h.account({
    settings: {
      mode: { source: "app" },
      activeUserId: "U_alice",
      identities: [appIdentity("alice"), tokenIdentity("bob"), ghIdentity("octocat")],
    },
  });
  await account.ready;
  const state = account.state();
  assert.equal(state.kind === "signed-in" && state.principal.login, "alice");
  assert.equal(h.data.has("purr:github.com:U_alice"), false);
  assert.equal(h.data.has("purr:github.com:U_bob"), false);
  assert.equal(
    h.data.get("purr:github.com:U_octocat"),
    "not-a-purr-item",
    "a gh identity's name is untouched",
  );
  assert.equal(
    keychainCalls(fake).some((c) => c.endsWith("github.com:U_octocat")),
    false,
    "gh identities are never candidates",
  );
  assert.deepEqual(h.vaultEntries(), {
    "github.com:U_alice": "tok_alice",
    "github.com:U_bob": "tok_bob",
  });
});

void test("boot migrates a legacy explicit sign-in with no identities list", async (t) => {
  const h = vaultHarness(t);
  h.data.set("purr:github.com:U_bob", "tok_bob");
  h.viewers.set("tok_bob", viewerOf("bob"));
  const { account } = h.account({ settings: { mode: { source: "token" }, activeUserId: "U_bob" } });
  await account.ready;
  const state = account.state();
  assert.equal(state.kind === "signed-in" && state.principal.login, "bob");
  assert.equal(h.data.has("purr:github.com:U_bob"), false);
  assert.deepEqual(h.vaultEntries(), { "github.com:U_bob": "tok_bob" });
});

void test("boot runs the migration once, from the default account only", async (t) => {
  const h = vaultHarness(t);
  const inner = createInMemorySecretStore();
  inner.data.set("github.com:U_bob", "tok_bob");
  h.viewers.set("tok_bob", viewerOf("bob"));
  let migrations = 0;
  const spy: SecretStore = {
    get kind() {
      return inner.kind;
    },
    get: (n) => inner.get(n),
    set: (n, v) => inner.set(n, v),
    delete: (n) => inner.delete(n),
    exclusive: (fn) => inner.exclusive(fn),
    refreshing: (key, run) => inner.refreshing(key, run),
    allowAgain: () => inner.allowAgain(),
    async migrateLegacy(): Promise<void> {
      migrations++;
    },
  };
  const settings: AccountSettingsData = {
    mode: { source: "token" },
    activeUserId: "U_bob",
    identities: [tokenIdentity("bob")],
  };
  const { account } = h.account({ settings, secrets: spy });
  await account.ready;
  assert.equal(migrations, 1);
  const pinned = h.account({ settings, secrets: spy, serve: { userId: "U_bob" } });
  await pinned.account.ready;
  assert.equal(migrations, 1, "a pinned account never runs the migration");
});

void test("a refused vault key at boot shows the keychain state, and Try again signs in from the legacy item", async (t) => {
  const h = vaultHarness(t);
  await h.seedOtherHost();
  h.data.set("purr:github.com:U_bob", "tok_bob");
  h.viewers.set("tok_bob", viewerOf("bob"));
  const fake = createFakeBunSecrets({ data: h.data });
  fake.failFor.set(h.keyName, new Error("User canceled the operation."));
  const { account } = h.account({
    settings: {
      mode: { source: "token" },
      activeUserId: "U_bob",
      identities: [tokenIdentity("bob")],
    },
    fake,
  });
  const logged: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  t.after(() => {
    console.error = origError;
  });
  await account.ready;
  const st = account.state();
  assert.equal(st.kind, "signed-out");
  assert.ok(st.kind === "signed-out" && st.reason === "keychain" && st.keychainRetry === true);
  assert.equal(h.data.get("purr:github.com:U_bob"), "tok_bob", "nothing lost");

  fake.failFor.clear();
  await account.retryKeychain();
  const after = account.state();
  assert.equal(after.kind === "signed-in" && after.principal.login, "bob");
  assert.equal(h.data.has("purr:github.com:U_bob"), false, "migrated on that read");
  assert.equal(h.vaultEntries()["github.com:U_bob"], "tok_bob");
});

void test("a secret service outage on a legacy item shows the keychain state, and Try again signs in once it returns", async (t) => {
  const h = vaultHarness(t);
  await h.seedOtherHost();
  h.data.set("purr:github.com:U_bob", "tok_bob");
  h.viewers.set("tok_bob", viewerOf("bob"));
  const fake = createFakeBunSecrets({ data: h.data });
  // The vault key reads fine; the secret service holding the legacy item is down.
  fake.failFor.set("github.com:U_bob", new Error("Cannot autolaunch D-Bus without X11 $DISPLAY"));
  const { account, settings } = h.account({
    settings: {
      mode: { source: "token" },
      activeUserId: "U_bob",
      identities: [tokenIdentity("bob")],
    },
    fake,
  });
  const origError = console.error;
  console.error = () => undefined;
  t.after(() => {
    console.error = origError;
  });
  await account.ready;
  const st = account.state();
  assert.ok(
    st.kind === "signed-out" && st.reason === "keychain" && st.keychainRetry === true,
    "an outage, not a missing sign-in",
  );
  assert.equal(settings.get().identities?.length, 1, "the identity is kept");
  assert.equal(h.data.get("purr:github.com:U_bob"), "tok_bob", "nothing lost");

  fake.failFor.clear();
  await account.retryKeychain();
  const after = account.state();
  assert.equal(after.kind === "signed-in" && after.principal.login, "bob");
  assert.equal(h.vaultEntries()["github.com:U_bob"], "tok_bob", "migrated on that read");
  assert.equal(h.data.has("purr:github.com:U_bob"), false);
});

void test("useGh on a gh-only host beside another host's vault makes no keychain call", async (t) => {
  const h = vaultHarness(t);
  await h.seedOtherHost();
  h.viewers.set("tok_octo", viewerOf("octocat"));
  // The host's own storage semantics: the zero-call claim holds on every platform.
  const fake = createFakeBunSecrets({ data: h.data });
  const { account } = h.account({
    settings: { mode: "auto" },
    gh: "tok_octo",
    fake,
    secrets: h.storeOn(fake, "github.com", {}),
  });
  await account.ready;
  await account.useGh(null);
  const state = account.state();
  assert.equal(state.kind === "signed-in" && state.principal.login, "octocat");
  assert.deepEqual(fake.calls, []);
});

void test("an account path that logs a store error prints no sentinel", async (t) => {
  const SENTINEL = "SENTINEL-ghu_l34ky-v4ult-k3y";
  const leaky = (): Error =>
    new Error(`User denied ${SENTINEL}`, {
      cause: new Error(`middle ${SENTINEL}`, { cause: new Error(`inner ${SENTINEL}`) }),
    });
  const printed: string[] = [];
  const orig = { error: console.error, warn: console.warn, log: console.log };
  const capture = (...args: unknown[]): void => void printed.push(inspect(args, { depth: 10 }));
  console.error = capture;
  console.warn = capture;
  console.log = capture;
  t.after(() => {
    console.error = orig.error;
    console.warn = orig.warn;
    console.log = orig.log;
  });

  const h = vaultHarness(t);
  await h.seedOtherHost();
  h.data.set("purr:github.com:U_bob", "tok_bob");
  h.viewers.set("tok_bob", viewerOf("bob"));
  h.viewers.set("tok_new", viewerOf("carol"));
  const fake = createFakeBunSecrets({ data: h.data });
  fake.failWith = leaky();
  const { account } = h.account({
    settings: {
      mode: { source: "token" },
      activeUserId: "U_bob",
      identities: [tokenIdentity("bob")],
    },
    fake,
  });
  await account.ready; // the boot migration and the boot read both fail and are logged/shown
  const thrown: unknown[] = [];
  await account.activate("token", "tok_new").catch((e: unknown) => thrown.push(e));
  await account.removeIdentity("U_bob").catch((e: unknown) => thrown.push(e));
  await account.retryKeychain().catch((e: unknown) => thrown.push(e));
  assert.ok(printed.some((line) => line.includes("credential vault migration failed")));
  for (const text of [
    ...printed,
    ...thrown.map((e) => inspect(e, { depth: 10 })),
    JSON.stringify(account.state()),
  ]) {
    assert.equal(text.includes(SENTINEL), false, text);
  }
});
