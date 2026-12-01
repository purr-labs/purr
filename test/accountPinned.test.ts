import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createAccount,
  PinnedAccountError,
  serializeCredential,
  SignedOutError,
  type Lease,
  type Principal,
} from "../src/account/account.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { SecretStoreError } from "../src/account/secrets.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import {
  createInMemoryFingerprintStore,
  createInMemorySecretStore,
} from "./helpers/accountFakes.ts";
import {
  createFakeGitHubEngine,
  type FakeAccount,
  type FakeAccountOptions,
} from "./helpers/fakeGitHubEngine.ts";

const rest = "https://api.github.com";
const hubot = { id: "U_hubot", login: "hubot" };
const hubotPrincipal: Principal = { host: "github.com", userId: "U_hubot", login: "hubot" };
type Change = { previous: Principal | null; next: Principal | null; generation: number };

/** The default fake (octocat, gh) with hubot stored as a second identity. */
const defaultWith = async (opts?: FakeAccountOptions): Promise<FakeAccount> => {
  const a = createFakeGitHubEngine().fakeAccount({
    others: [{ login: "hubot", userId: "U_hubot" }],
    ...opts,
  });
  await a.ready;
  return a;
};

const recordingSecrets = () => {
  const inner = createInMemorySecretStore();
  const gets: string[] = [];
  return Object.assign(inner, {
    gets,
    async get(name: string): Promise<string | null> {
      gets.push(name);
      return inner.data.get(name) ?? null;
    },
  });
};

const watch = (account: FakeAccount): Change[] => {
  const changes: Change[] = [];
  account.onChange((c) => changes.push(c));
  return changes;
};

void test("a pinned account serves its stored identity while another is active", async () => {
  const a = await defaultWith();
  const b = a.pinned("U_hubot");
  await b.ready;
  const state = b.state();
  assert.equal(state.kind, "signed-in");
  assert.equal(state.kind === "signed-in" ? state.principal.login : null, "hubot");
  assert.equal((await b.lease()).authorize(rest), "token_hubot");
  assert.deepEqual(b.serves(), { userId: "U_hubot" });
  const aLease = await a.lease();
  assert.equal(aLease.authorize(rest), "token_octocat");
  assert.equal(aLease.principal?.login, "octocat");
  assert.equal(a.serves(), "active");
});

void test("a pinned account asks gh for its own account name first", async () => {
  const a = await defaultWith();
  const b = a.pinned("U_hubot");
  await b.ready;
  assert.deepEqual(b.ghReads, ["hubot"]);
  b.advance(60_001); // the TTL re-read
  await b.lease();
  assert.deepEqual(b.ghReads, ["hubot", "hubot"]);
});

void test("a pinned account never uses another user's fallback token", async () => {
  const a = await defaultWith();
  const b = a.pinned("U_hubot");
  await b.ready;
  const leases: Lease[] = [await b.lease()];
  // gh loses hubot; its active account (octocat) answers the unpinned read.
  b.ghLogout("hubot");
  for (let i = 0; i < 3; i++) {
    b.advance(60_001);
    try {
      leases.push(await b.lease());
    } catch (err) {
      assert.ok(err instanceof SignedOutError);
    }
  }
  assert.deepEqual(b.ghReads.slice(0, 3), ["hubot", "hubot", null]);
  const state = b.state();
  assert.equal(state.kind, "signed-out");
  assert.equal(state.kind === "signed-out" ? state.reason : null, "mismatch");
  for (const lease of leases) assert.notEqual(lease.authorize(rest), "token_octocat");
  assert.equal(leases.length, 1);
});

void test("activating another identity on the default account leaves a pinned account's generation", async () => {
  const a = await defaultWith();
  const b = a.pinned("U_hubot");
  await b.ready;
  const before = await b.lease();
  await a.activateIdentity("U_hubot");
  assert.equal(a.generation(), 2);
  await b.lease();
  assert.equal(b.generation(), 1);
  assert.equal(b.isCurrent(before), true);
});

void test("a pinned account signs out when its identity is removed", async () => {
  const a = await defaultWith();
  const b = a.pinned("U_hubot");
  await b.ready;
  const changes = watch(b);
  await a.removeIdentity("U_hubot");
  await assert.rejects(b.lease(), SignedOutError);
  assert.equal(b.generation(), 2);
  assert.deepEqual(changes, [{ previous: hubotPrincipal, next: null, generation: 2 }]);
  assert.equal(b.confirmed(), false, "no stored identity, nothing confirmed");
});

void test("a pinned account drops a pending fallback check when its identity is removed", async () => {
  const viewers = new Map([
    ["token_octocat", { id: "U_octocat", login: "octocat" }],
    ["token_hubot", hubot],
    ["token_alt", { id: "U_hubot", login: "hubot-alt" }],
  ]);
  const held = Promise.withResolvers<void>();
  const a = await defaultWith({
    fetchViewer: async (lease) => {
      const token = lease.authorize(rest);
      if (token === "token_alt") await held.promise;
      const viewer = token === null ? undefined : viewers.get(token);
      if (!viewer) throw Object.assign(new Error("Bad credentials"), { status: 401 });
      return viewer;
    },
  });
  const b = a.pinned("U_hubot");
  await b.ready;
  // gh loses hubot: the fallback (octocat) signs b out as a mismatch.
  b.ghLogout("hubot");
  b.advance(60_001);
  await assert.rejects(b.lease(), SignedOutError);
  // gh's active account is now another gh login for hubot's user, not yet verified.
  b.switchTo("token_alt", { id: "U_hubot", login: "hubot-alt" });
  b.advance(60_001);
  // Starts the fallback check, held at the viewer.
  const waiting = assert.rejects(b.lease(), SignedOutError);
  await new Promise((r) => setTimeout(r, 0));

  await a.removeIdentity("U_hubot");
  const after = assert.rejects(b.lease(), SignedOutError); // follows the removal
  await new Promise((r) => setTimeout(r, 0));
  held.resolve();

  await waiting;
  await after;
  assert.equal(b.state().kind, "signed-out");
});

void test("a pinned app identity revives after re-sign-in through the default account", async () => {
  const a = await defaultWith({ others: [{ login: "hubot", userId: "U_hubot", source: "app" }] });
  const b = a.pinned("U_hubot");
  await b.ready;
  const lease = await b.lease();
  assert.equal(lease.authorize(rest), "token_hubot");
  // GitHub refuses hubot's stored credential (no refresh token): b signs out.
  assert.equal(await b.reportUnauthorized(lease, fingerprint("token_hubot")), false);
  assert.equal(b.state().kind, "signed-out");
  const generation = b.generation();
  const changes = watch(b);

  a.switchTo("token_hubot2", hubot); // GitHub knows the new token as hubot's
  await a.activate("token", "token_hubot2");

  const revived = await b.lease();
  assert.equal(revived.authorize(rest), "token_hubot2");
  assert.ok(b.generation() > generation);
  assert.ok(changes.some((c) => c.next?.login === "hubot"));
});

void test("a pinned identity follows a re-sign-in through the same source", async () => {
  const a = await defaultWith({ others: [{ login: "hubot", userId: "U_hubot", source: "app" }] });
  const b = a.pinned("U_hubot");
  await b.ready;
  const lease = await b.lease();
  assert.equal(await b.reportUnauthorized(lease, fingerprint("token_hubot")), false);
  assert.equal(b.state().kind, "signed-out");

  a.switchTo("token_hubot2", hubot);
  await a.activate("app", "token_hubot2"); // same source: only credentialAt tells it apart

  assert.equal((await b.lease()).authorize(rest), "token_hubot2");
});

void test("credentialAt changes with every stored credential, and only then", async () => {
  const a = await defaultWith();
  const credentialAt = (userId: string): string | undefined =>
    a.settings.get().identities?.find((i) => i.userId === userId)?.credentialAt;
  assert.equal(credentialAt("U_hubot"), undefined);

  await a.useGh("hubot");
  const first = credentialAt("U_hubot");
  assert.equal(typeof first, "string");
  await a.useGh("hubot"); // a re-sign-in in the same millisecond of the fake clock
  const second = credentialAt("U_hubot");
  assert.equal(typeof second, "string");
  assert.notEqual(second, first);

  await a.activateIdentity("U_octocat"); // a switch stores no credential
  assert.equal(credentialAt("U_hubot"), second);
  assert.equal(credentialAt("U_octocat"), undefined);

  await a.activate("token", "token_octocat");
  assert.equal(typeof credentialAt("U_octocat"), "string");
  assert.equal(credentialAt("U_hubot"), second);
});

void test("a pinned identity whose keychain key is missing at boot revives after sign-in", async () => {
  const secrets = createInMemorySecretStore();
  const a = await defaultWith({
    secrets,
    others: [{ login: "hubot", userId: "U_hubot", source: "app" }],
  });
  secrets.data.delete("github.com:U_hubot");
  const b = a.pinned("U_hubot");
  const changes = watch(b);
  await b.ready;
  assert.deepEqual(b.state(), { kind: "signed-out", reason: "none" });
  assert.equal(b.generation(), 1);
  assert.deepEqual(changes, []);

  a.switchTo("token_hubot2", hubot);
  await a.activate("token", "token_hubot2");

  assert.equal((await b.lease()).authorize(rest), "token_hubot2");
  // Already signed out: the reload is the only transition.
  assert.deepEqual(changes, [{ previous: null, next: hubotPrincipal, generation: 2 }]);
});

void test("a pinned reload that finds no stored credential is a real transition", async () => {
  const secrets = createInMemorySecretStore();
  const a = await defaultWith({
    secrets,
    others: [{ login: "hubot", userId: "U_hubot", source: "app" }],
  });
  const b = a.pinned("U_hubot");
  await b.ready;
  const lease = await b.lease();
  assert.equal(await b.reportUnauthorized(lease, fingerprint("token_hubot")), false);
  assert.equal(b.state().kind, "signed-out");
  const generation = b.generation();
  const changes = watch(b);

  // Another process replaced the credential, and this process cannot find it.
  const saved = a.settings.get();
  a.settings.set({
    ...saved,
    identities: (saved.identities ?? []).map((i) =>
      i.userId === "U_hubot" ? { ...i, credentialAt: "elsewhere" } : i,
    ),
  });
  secrets.data.delete("github.com:U_hubot");

  await assert.rejects(b.lease(), SignedOutError);
  assert.deepEqual(b.state(), { kind: "signed-out", reason: "none" });
  assert.equal(b.generation(), generation + 1);
  assert.deepEqual(changes, [{ previous: null, next: null, generation: generation + 1 }]);
});

void test("a signed-out pinned account reads the keychain only when its entry changes", async () => {
  const secrets = recordingSecrets();
  const a = await defaultWith({
    secrets,
    others: [{ login: "hubot", userId: "U_hubot", source: "app" }],
  });
  secrets.data.delete("github.com:U_hubot");
  const b = a.pinned("U_hubot");
  await b.ready;
  assert.equal(b.state().kind, "signed-out");
  const reads = secrets.gets.length;
  for (let i = 0; i < 10; i++) {
    b.advance(60_001);
    await assert.rejects(b.lease(), SignedOutError);
  }
  assert.equal(secrets.gets.length, reads);
});

void test("a pinned account refuses identity operations", async () => {
  const a = await defaultWith();
  const b = a.pinned("U_hubot");
  await b.ready;
  const before = structuredClone(a.settings.get());
  await assert.rejects(b.activate("token", "token_other"), PinnedAccountError);
  await assert.rejects(b.useGh("hubot"), PinnedAccountError);
  await assert.rejects(b.activateIdentity("U_hubot"), PinnedAccountError);
  await assert.rejects(b.removeIdentity("U_hubot"), PinnedAccountError);
  await assert.rejects(b.signOut(), PinnedAccountError);
  await assert.rejects(b.confirm("U_hubot"), PinnedAccountError);
  assert.deepEqual(a.settings.get(), before);
  assert.equal(b.state().kind, "signed-in");
});

void test("a pinned account is writable only while its identity is confirmed", async () => {
  const a = await defaultWith();
  const setHubotConfirmed = (confirmed: boolean): void => {
    const saved = a.settings.get();
    a.settings.set({
      ...saved,
      identities: (saved.identities ?? []).map((i) =>
        i.userId === "U_hubot" ? { ...i, confirmed } : i,
      ),
    });
  };
  setHubotConfirmed(false);
  const b = a.pinned("U_hubot");
  await b.ready;
  assert.equal((await b.lease()).writable, false);
  assert.equal(b.confirmed(), false);
  assert.equal(a.confirmed(), true);

  let resolved = false;
  const confirmed = b.whenConfirmed().then(() => {
    resolved = true;
  });
  setHubotConfirmed(true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(resolved, false, "seen on the next lease");
  const lease = await b.lease();
  await confirmed;
  assert.equal(lease.writable, true);
});

void test("a pinned app identity loads only its own keychain key", async () => {
  const secrets = recordingSecrets();
  const a = await defaultWith({
    secrets,
    others: [{ login: "hubot", userId: "U_hubot", source: "app" }],
  });
  const before = secrets.gets.length;
  const b = a.pinned("U_hubot");
  await b.ready;
  assert.deepEqual(secrets.gets.slice(before), ["github.com:U_hubot"]);
  assert.equal(b.state().kind, "signed-in");
});

void test("a gh rotation for the pinned identity keeps its generation", async () => {
  const a = await defaultWith();
  const b = a.pinned("U_hubot");
  await b.ready;
  const generation = b.generation();
  b.switchTo("token_hubot2", hubot);
  b.advance(60_001);
  const lease = await b.lease();
  assert.equal(lease.authorize(rest), "token_hubot2");
  assert.equal(b.generation(), generation);
});

void test("a pinned app identity and the default account serving the same user refresh one keychain entry without signing either out", async () => {
  const secrets = createInMemorySecretStore();
  const seen: string[] = [];
  let issued = 1;
  const refreshFetch = async (_url: string | URL | Request, init?: RequestInit) => {
    await Promise.resolve();
    const body = typeof init?.body === "string" ? init.body : "";
    const token = new URLSearchParams(body).get("refresh_token") ?? "";
    const used = seen.includes(token);
    seen.push(token);
    if (used) return Response.json({ error: "incorrect_client_credentials" });
    issued++;
    return Response.json({
      access_token: `access_${issued}`,
      refresh_token: `refresh_${issued}`,
      expires_in: 28_800,
    });
  };
  const a = await defaultWith({
    secrets,
    clientId: "client_purr",
    fetch: refreshFetch,
    others: [{ login: "hubot", userId: "U_hubot", token: "access_1", source: "app" }],
  });
  const expiresAt = 1_000_000 + 3_600_000;
  await secrets.set(
    "github.com:U_hubot",
    serializeCredential({
      accessToken: "access_1",
      refreshToken: "refresh_1",
      expiresAt,
      clientId: "client_purr",
    }),
  );
  const b = a.pinned("U_hubot");
  await b.ready;
  await a.activateIdentity("U_hubot");
  assert.equal((await a.lease()).authorize(rest), "access_1");

  a.switchTo("access_2", hubot); // GitHub answers the refreshed token as hubot's
  a.advance(3_600_001); // shared clock: both copies of the pair have expired
  const [la, lb] = await Promise.all([a.lease(), b.lease()]);

  assert.deepEqual(seen, ["refresh_1"]);
  assert.equal(a.state().kind, "signed-in");
  assert.equal(b.state().kind, "signed-in");
  assert.equal(la.authorize(rest), "access_2");
  assert.equal(lb.authorize(rest), "access_2");
});

void test("a keychain refusal while following a changed entry stays retryable, and a later lease reads the entry again", async () => {
  const secrets = createInMemorySecretStore();
  const a = await defaultWith({
    secrets,
    others: [{ login: "hubot", userId: "U_hubot", source: "app" }],
  });
  const b = a.pinned("U_hubot");
  await b.ready;
  assert.equal((await b.lease()).authorize(rest), "token_hubot");

  // Another process signs hubot in again: a new credential under a new credentialAt.
  const saved = a.settings.get();
  a.settings.set({
    ...saved,
    identities: (saved.identities ?? []).map((i) =>
      i.userId === "U_hubot" ? { ...i, credentialAt: "elsewhere" } : i,
    ),
  });
  secrets.data.set("github.com:U_hubot", "token_hubot2");
  a.switchTo("token_hubot2", hubot); // GitHub knows the new token as hubot's
  const keychain = { refusing: true };
  const get = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (keychain.refusing && name === "github.com:U_hubot") {
      throw new SecretStoreError("keychain is locked");
    }
    return get(name);
  };

  await assert.rejects(b.lease(), SignedOutError);
  const refused = b.state();
  assert.equal(refused.kind === "signed-out" ? refused.reason : null, "keychain");
  assert.equal("keychainRetry" in refused && refused.keychainRetry, true, "Try again is offered");

  keychain.refusing = false; // unlocked
  assert.equal((await b.lease()).authorize(rest), "token_hubot2");
  assert.equal(b.state().kind, "signed-in");
});

void test("a pinned account whose expired token's replacement cannot be checked follows a credential stored since", async () => {
  const HOUR = 3_600_000;
  let now = 1_000_000;
  const settings = createInMemorySettingsStore({
    mode: { source: "token" },
    activeUserId: "U_bob",
    identities: [
      {
        userId: "U_bob",
        login: "bob",
        source: "token",
        confirmed: true,
        addedAt: "2026-01-01T00:00:00Z",
      },
      {
        userId: "U_alice",
        login: "alice",
        source: "app",
        confirmed: true,
        addedAt: "2026-01-01T00:00:00Z",
        credentialAt: "before",
      },
    ],
  });
  const secrets = createInMemorySecretStore();
  const fingerprints = createInMemoryFingerprintStore();
  const alice = { host: "github.com", userId: "U_alice", login: "alice" };
  fingerprints.set(fingerprint("old"), alice);
  fingerprints.set(fingerprint("resigned"), alice);
  secrets.data.set(
    "github.com:U_alice",
    serializeCredential({
      accessToken: "old",
      refreshToken: "old-ref",
      expiresAt: now + HOUR,
      clientId: "client_purr",
    }),
  );
  const checked: string[] = [];
  const account = createAccount({
    host: "github.com",
    serve: { userId: "U_alice" },
    settings,
    secrets,
    fingerprints,
    now: () => now,
    readGhToken: async () => null,
    fetch: async () =>
      Response.json({ access_token: "pending", refresh_token: "pending-ref", expires_in: 28_800 }),
    fetchViewer: async (lease) => {
      checked.push(lease.authorize("https://api.github.com/graphql") ?? "none");
      throw new Error("offline");
    },
  });
  await account.ready;
  // Another process rotated the pair; the verified token has expired and the stored
  // replacement cannot be checked.
  secrets.data.set(
    "github.com:U_alice",
    serializeCredential({
      accessToken: "pending",
      refreshToken: "pending-ref",
      expiresAt: now + 8 * HOUR,
      clientId: "client_purr",
    }),
  );
  now += HOUR + 1;
  await assert.rejects(account.lease(), /offline/);

  // Another instance signs alice in again: a verified credential under a new credentialAt.
  secrets.data.set(
    "github.com:U_alice",
    serializeCredential({
      accessToken: "resigned",
      refreshToken: "resigned-ref",
      expiresAt: now + 8 * HOUR,
      clientId: "client_purr",
    }),
  );
  const saved = settings.get();
  settings.set({
    ...saved,
    identities: (saved.identities ?? []).map((i) =>
      i.userId === "U_alice" ? { ...i, credentialAt: "after" } : i,
    ),
  });

  const lease = await account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "resigned");
  assert.ok(!checked.includes("old"), "the expired token is never sent");
  assert.equal(account.state().kind, "signed-in");
});
