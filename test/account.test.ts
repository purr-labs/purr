import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import {
  createAccount,
  serializeCredential,
  AccountChangedError,
  SignedOutError,
  type Account,
  type Lease,
  type Principal,
  type Viewer,
} from "../src/account/account.ts";
import {
  fingerprint,
  fileFingerprintStore,
  type FingerprintStore,
} from "../src/account/fingerprints.ts";
import { SAVE_RETRY_MS } from "../src/account/appCredential.ts";
import { inProcessRefreshing } from "../src/account/credentialLock.ts";
import { listGhAccounts, readGhToken } from "../src/account/ghSource.ts";
import {
  createInMemorySettingsStore,
  type AccountSettingsData,
  type StoredIdentity,
} from "../src/account/settings.ts";
import { isUnauthorized } from "../src/githubErrors.ts";
import {
  createInMemorySecretStore,
  ghIdentity,
  identityHarness,
  type IdentityHarness,
} from "./helpers/accountFakes.ts";

function createInMemoryFingerprintStore(): FingerprintStore {
  const store = new Map<string, Principal>();
  return {
    get(fp: string): Principal | null {
      return store.get(fp) ?? null;
    },
    set(fp: string, p: Principal): void {
      store.set(fp, p);
    },
  };
}

void test("no gh token → signed-out(none); lease() rejects SignedOutError", async () => {
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => {
      throw new Error("should not be called");
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000,
  });

  await account.ready;
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "none" });
  assert.equal(account.canWrite(), false);
  await assert.rejects(async () => {
    await account.lease();
  }, SignedOutError);
});

void test("while signed-out(none), a TTL re-read that still returns null is a no-op (no generation bump, no onChange)", async () => {
  let currentTime = 1_000;
  let readCount = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => {
      readCount++;
      return null;
    },
    fetchViewer: async () => {
      throw new Error("should not be called");
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: () => currentTime,
    ttlMs: 60_000,
  });

  await account.ready;
  assert.equal(readCount, 1);
  const genBefore = account.generation();
  let onChangeCalls = 0;
  account.onChange(() => {
    onChangeCalls++;
  });

  // Advance time past TTL
  currentTime += 70_000;

  // lease() triggers TTL check
  await assert.rejects(async () => {
    await account.lease();
  }, SignedOutError);

  assert.equal(readCount, 2, "TTL re-read occurred");
  assert.equal(account.generation(), genBefore, "generation must not bump");
  assert.equal(onChangeCalls, 0, "onChange must not fire");
});

void test("seeded fingerprints file makes createAccount start signed-in with fixture token and zero network fetches", async (t) => {
  const tmp = tmpDir(t, "purr-seeded-fp-");
  const fpFile = join(tmp, "fingerprints.json");
  const token = "smoke_token_octocat";
  const fp = fingerprint(token);
  writeFileSync(
    fpFile,
    JSON.stringify({
      [fp]: { host: "github.com", userId: "U_octocat", login: "octocat" },
    }),
  );

  let fetchViewerCalls = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => token,
    fetchViewer: async () => {
      fetchViewerCalls++;
      throw new Error("unexpected network call");
    },
    fingerprints: fileFingerprintStore(fpFile),
    now: () => 1_000,
  });

  await account.ready;
  assert.equal(fetchViewerCalls, 0, "no network fetch made during startup");
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "gh",
    principal: { host: "github.com", userId: "U_octocat", login: "octocat" },
  });
  assert.equal(account.canWrite(), true);
});

void test("known fingerprint → signed-in after ready, fetchViewer never called (Review Focus 3)", async () => {
  const store = createInMemoryFingerprintStore();
  const token = "gho_known_secret_token";
  const fp = fingerprint(token);
  const knownPrincipal: Principal = {
    host: "github.com",
    userId: "U_12345",
    login: "octocat",
  };
  store.set(fp, knownPrincipal);

  let fetchViewerCalls = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => token,
    fetchViewer: async () => {
      fetchViewerCalls++;
      return { id: "U_different", login: "someone_else" };
    },
    fingerprints: store,
    now: () => 1_000,
  });

  await account.ready;
  assert.equal(fetchViewerCalls, 0, "fetchViewer must never be called for known fingerprint");
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "gh",
    principal: knownPrincipal,
  });
  assert.equal(account.canWrite(), true);

  const lease = await account.lease();
  assert.equal(lease.kind, "current");
  assert.equal(lease.writable, false, "a legacy gh install starts unconfirmed (spec §13)");
  assert.deepEqual(lease.principal, knownPrincipal);
  assert.equal(account.isCurrent(lease), true);
});

void test("unknown fingerprint → unverified, fetchViewer called once with candidate lease whose isCurrent is false; on success signed-in, store written, generation +1", async () => {
  const store = createInMemoryFingerprintStore();
  const token = "gho_new_secret_token";
  const fp = fingerprint(token);

  let viewerCalls = 0;
  let receivedLease: Lease | null = null;
  let leaseWasCurrentDuringCall: boolean | null = null;
  let capturedGenDuringCall: number | null = null;

  let accountRef: Account | null = null;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => token,
    fetchViewer: async (lease) => {
      viewerCalls++;
      receivedLease = lease;
      capturedGenDuringCall = lease.generation;
      leaseWasCurrentDuringCall = accountRef?.isCurrent(lease) ?? false;
      return { id: "U_99999", login: "newuser" };
    },
    fingerprints: store,
    now: () => 1_000,
  });
  accountRef = account;

  const initialGen = account.generation();
  await account.ready;

  assert.equal(viewerCalls, 1);
  assert.equal(capturedGenDuringCall, initialGen);
  assert.ok(receivedLease);
  const candLease: Lease = receivedLease;
  assert.equal(candLease.kind, "candidate");
  assert.equal(candLease.writable, false);
  assert.equal(candLease.principal, null);
  assert.equal(leaseWasCurrentDuringCall, false);
  assert.equal(account.isCurrent(candLease), false);

  assert.equal(account.generation(), initialGen + 1);
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "gh",
    principal: { host: "github.com", userId: "U_99999", login: "newuser" },
  });

  const stored = store.get(fp);
  assert.deepEqual(stored, { host: "github.com", userId: "U_99999", login: "newuser" });
});

void test("fetchViewer network error → unverified, canWrite() false; a lease() 5 s later retries", async () => {
  const store = createInMemoryFingerprintStore();
  const token = "gho_flaky_token";
  let clock = 1_000;
  let fetchAttempts = 0;

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => token,
    fetchViewer: async () => {
      fetchAttempts++;
      if (fetchAttempts === 1) {
        throw new Error("network down: dial tcp 140.82.121.4:443: i/o timeout");
      }
      return { id: "U_recovered", login: "recovered_user" };
    },
    fingerprints: store,
    now: () => clock,
  });

  await account.ready;
  assert.equal(fetchAttempts, 1);
  assert.deepEqual(account.state(), { kind: "unverified", source: "gh" });
  assert.equal(account.canWrite(), false);

  // Calling lease() before 5s does not retry verification
  clock += 2_000; // only 2s elapsed
  const unverifiedLease = await account.lease();
  assert.equal(fetchAttempts, 1, "should not retry before 5s elapsed");
  assert.equal(unverifiedLease.kind, "current");
  assert.equal(unverifiedLease.writable, false);
  assert.equal(unverifiedLease.principal, null);

  // Calling lease() after 5s retries verification
  clock += 3_500; // now > 5s since first attempt
  const recoveredLease = await account.lease();
  assert.equal(fetchAttempts, 2, "should retry when >= 5s elapsed");
  assert.equal(account.canWrite(), true);
  assert.equal(recoveredLease.kind, "current");
  assert.equal(recoveredLease.writable, false, "a legacy gh install starts unconfirmed (spec §13)");
  assert.deepEqual(recoveredLease.principal, {
    host: "github.com",
    userId: "U_recovered",
    login: "recovered_user",
  });
});

void test("authorize: token for https://api.github.com/repos/o/r; null for evil and mismatched URLs", async () => {
  const store = createInMemoryFingerprintStore();
  const token = "gho_auth_test_token";
  store.set(fingerprint(token), {
    host: "github.com",
    userId: "U_1",
    login: "alice",
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => token,
    fetchViewer: async () => ({ id: "U_1", login: "alice" }),
    fingerprints: store,
    now: () => 1_000,
  });

  await account.ready;
  const lease = await account.lease();

  // Valid API endpoint
  assert.equal(lease.authorize("https://api.github.com/repos/o/r"), token);

  // Subdomain / evil suffixes
  assert.equal(lease.authorize("https://api.github.com.evil/x"), null);
  assert.equal(lease.authorize("https://uploads.github.com.evil/"), null);

  // Non-HTTPS
  assert.equal(lease.authorize("http://api.github.com/x"), null);

  // Userinfo
  assert.equal(lease.authorize("https://u:p@api.github.com/x"), null);

  // Non-default port
  assert.equal(lease.authorize("https://api.github.com:444/x"), null);
});

void test("unverified lease vs signed-in lease vs candidate lease writable and kind properties", async () => {
  const store = createInMemoryFingerprintStore();
  const token = "gho_token_matrix";
  let capturedCandidateLease: Lease | null = null;

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => token,
    fetchViewer: async (lease) => {
      capturedCandidateLease = lease;
      throw new Error("network error");
    },
    fingerprints: store,
    now: () => 1_000,
  });

  await account.ready;
  assert.ok(capturedCandidateLease);
  const cand: Lease = capturedCandidateLease;
  assert.equal(cand.kind, "candidate");
  assert.equal(cand.writable, false);

  const unverifiedLease = await account.lease();
  assert.equal(unverifiedLease.kind, "current");
  assert.equal(unverifiedLease.writable, false);
});

void test("after ttlMs, lease() re-reads gh; a known token of a different user → signed-out(mismatch), onChange(next: null), old lease isCurrent false (spec §6)", async () => {
  const store = createInMemoryFingerprintStore();
  let currentGhToken = "gho_alice_token";
  let clock = 1_000;

  store.set(fingerprint("gho_alice_token"), {
    host: "github.com",
    userId: "U_alice",
    login: "alice",
  });
  store.set(fingerprint("gho_bob_token"), {
    host: "github.com",
    userId: "U_bob",
    login: "bob",
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGhToken,
    fetchViewer: async () => ({ id: "U_unknown", login: "unknown" }),
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  const initialLease = await account.lease();
  assert.equal(account.isCurrent(initialLease), true);
  assert.equal(initialLease.principal?.userId, "U_alice");

  const changes: {
    previous: Principal | null;
    next: Principal | null;
    generation: number;
  }[] = [];
  account.onChange((c) => {
    changes.push(c);
  });

  // Switch gh token
  currentGhToken = "gho_bob_token";

  // Before TTL, calling lease() uses cached token
  clock += 10_000; // 10s < 60s
  const leaseBeforeTtl = await account.lease();
  assert.equal(leaseBeforeTtl.principal?.userId, "U_alice");
  assert.equal(changes.length, 0);

  // After TTL, lease() re-reads gh token lazily; the identity is pinned to alice.
  clock += 60_000; // now > 60s elapsed
  await assert.rejects(account.lease(), SignedOutError);
  const state = account.state();
  assert.equal(state.kind === "signed-out" && state.reason, "mismatch");
  assert.equal(account.isCurrent(initialLease), false, "initial lease must no longer be current");

  assert.equal(changes.length, 1);
  const change1 = changes[0];
  assert.ok(change1);
  assert.equal(change1.previous?.userId, "U_alice");
  assert.equal(change1.next, null);
});

void test("same viewer, new token → rotation: the lease stays current and no onChange fires (spec §6)", async () => {
  const store = createInMemoryFingerprintStore();
  let currentGhToken = "gho_alice_v1";
  let clock = 1_000;

  store.set(fingerprint("gho_alice_v1"), {
    host: "github.com",
    userId: "U_alice",
    login: "alice",
  });
  store.set(fingerprint("gho_alice_v2"), {
    host: "github.com",
    userId: "U_alice",
    login: "alice",
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGhToken,
    fetchViewer: async () => ({ id: "U_alice", login: "alice" }),
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  const lease1 = await account.lease();

  const changes: {
    previous: Principal | null;
    next: Principal | null;
    generation: number;
  }[] = [];
  account.onChange((c) => {
    changes.push(c);
  });

  // Rotate token for same user
  currentGhToken = "gho_alice_v2";
  clock += 61_000;

  const lease2 = await account.lease();
  assert.equal(account.isCurrent(lease1), true, "a rotation keeps leases in flight");
  assert.equal(account.isCurrent(lease2), true);
  assert.equal(lease2.generation, lease1.generation);
  assert.equal(lease1.authorize("https://api.github.com/graphql"), "gho_alice_v2");

  assert.equal(changes.length, 0);
});

void test("reportUnauthorized(stale) no-op; reportUnauthorized(current) re-reads once; unchanged token → signed-out(rejected)", async () => {
  const store = createInMemoryFingerprintStore();
  const token = "gho_alice_reject";
  let ghTokenReadCalls = 0;

  store.set(fingerprint(token), {
    host: "github.com",
    userId: "U_alice",
    login: "alice",
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => {
      ghTokenReadCalls++;
      return token;
    },
    fetchViewer: async () => ({ id: "U_alice", login: "alice" }),
    fingerprints: store,
    now: () => 1_000,
  });

  await account.ready;
  const currentLease = await account.lease();
  const readsAtStart = ghTokenReadCalls;

  // Stale lease (fake older generation)
  const staleLease: Lease = {
    ...currentLease,
    generation: currentLease.generation - 1,
  };

  await account.reportUnauthorized(staleLease, fingerprint(token));
  assert.equal(ghTokenReadCalls, readsAtStart, "stale lease must be a no-op");
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "gh",
    principal: { host: "github.com", userId: "U_alice", login: "alice" },
  });

  // Reporting current lease
  await account.reportUnauthorized(currentLease, fingerprint(token));
  assert.equal(ghTokenReadCalls, readsAtStart + 1, "current lease re-reads gh token once");
  assert.deepEqual(account.state(), {
    kind: "signed-out",
    reason: "rejected",
  });
  assert.equal(account.isCurrent(currentLease), false);
  await assert.rejects(async () => {
    await account.lease();
  }, SignedOutError);
});

void test("whenWritable resolves when signed-in; revision changes iff generation changes", async () => {
  const store = createInMemoryFingerprintStore();
  let viewerResolver: ((v: Viewer) => void) | null = null;
  let signalViewerCalled: (() => void) | null = null;
  const viewerCalled = new Promise<void>((resolve) => {
    signalViewerCalled = resolve;
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => "gho_deferred_token",
    fetchViewer: async () => {
      signalViewerCalled?.();
      return new Promise<Viewer>((resolve) => {
        viewerResolver = resolve;
      });
    },
    fingerprints: store,
    now: () => 1_000,
  });

  let writableResolved = false;
  void account.whenWritable().then(() => {
    writableResolved = true;
  });

  assert.equal(writableResolved, false);
  const rev1 = account.revision();
  const gen1 = account.generation();
  assert.equal(rev1.endsWith(`.${gen1}`), true);

  await viewerCalled;
  const resolveFn = viewerResolver as ((v: Viewer) => void) | null;
  assert.ok(resolveFn);
  resolveFn({ id: "U_deferred", login: "deferred_login" });
  await account.ready;
  await Promise.resolve(); // microtask

  assert.equal(writableResolved, true);
  const rev2 = account.revision();
  const gen2 = account.generation();
  assert.notEqual(gen1, gen2);
  assert.notEqual(rev1, rev2);
  assert.equal(rev2.endsWith(`.${gen2}`), true);
});

void test("retry verification for token A in flight, TTL re-read switches to B, A's viewer resolves → account is never signed-in as A with token B (ends signed-in as B's viewer)", async () => {
  const store = createInMemoryFingerprintStore();
  let currentGh = "gho_token_A";
  let clock = 1_000;

  let resolveViewerA: ((v: Viewer) => void) | null = null;
  let resolveViewerB: ((v: Viewer) => void) | null = null;
  let viewerACalled: (() => void) | null = null;
  const viewerAPromise = new Promise<void>((r) => {
    viewerACalled = r;
  });
  let viewerBCalled: (() => void) | null = null;
  const viewerBPromise = new Promise<void>((r) => {
    viewerBCalled = r;
  });

  let attempt = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGh,
    fetchViewer: async (lease) => {
      attempt++;
      if (attempt === 1) {
        throw new Error("initial network error");
      }
      if (lease.authorize("https://api.github.com/repos/o/r") === "gho_token_A") {
        viewerACalled?.();
        return new Promise<Viewer>((r) => {
          resolveViewerA = r;
        });
      }
      if (lease.authorize("https://api.github.com/repos/o/r") === "gho_token_B") {
        viewerBCalled?.();
        return new Promise<Viewer>((r) => {
          resolveViewerB = r;
        });
      }
      throw new Error("unexpected lease token");
    },
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  assert.equal(account.state().kind, "unverified");

  // 5s later, retry verification for token A starts in flight
  clock += 5_000;
  const leaseAInProgress = account.lease();
  const leaseAError = leaseAInProgress.catch((err: unknown) => err);
  await viewerAPromise; // Viewer A is now in flight

  // TTL re-read switches to token B
  currentGh = "gho_token_B";
  clock += 61_000;
  const leaseBInProgress = account.lease();
  await viewerBPromise; // Viewer B is now in flight

  // Now resolve Viewer A
  assert.ok(resolveViewerA);
  const resolveA = resolveViewerA as (v: Viewer) => void;
  resolveA({ id: "U_A", login: "user_a" });
  await Promise.resolve();

  // Account must NOT be signed-in as A
  const currentState = account.state();
  if (currentState.kind === "signed-in") {
    assert.notEqual(currentState.principal.userId, "U_A");
  }

  // Now resolve Viewer B
  assert.ok(resolveViewerB);
  const resolveB = resolveViewerB as (v: Viewer) => void;
  resolveB({ id: "U_B", login: "user_b" });

  const finalLease = await leaseBInProgress;
  assert.ok((await leaseAError) instanceof AccountChangedError);
  assert.equal(account.state().kind, "signed-in");
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "gh",
    principal: { host: "github.com", userId: "U_B", login: "user_b" },
  });
  assert.equal(finalLease.principal?.userId, "U_B");
});

void test("retry verification for token A in flight, TTL re-read returns null → ends signed-out(none), canWrite false", async () => {
  const store = createInMemoryFingerprintStore();
  let currentGh: string | null = "gho_token_A";
  let clock = 1_000;

  let resolveViewerA: ((v: Viewer) => void) | null = null;
  let viewerACalled: (() => void) | null = null;
  const viewerAPromise = new Promise<void>((r) => {
    viewerACalled = r;
  });

  let attempt = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGh,
    fetchViewer: async () => {
      attempt++;
      if (attempt === 1) {
        throw new Error("initial network error");
      }
      viewerACalled?.();
      return new Promise<Viewer>((r) => {
        resolveViewerA = r;
      });
    },
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  assert.equal(account.state().kind, "unverified");

  // 5s later, retry verification for token A starts in flight
  clock += 5_000;
  void account.lease().catch(() => {});
  await viewerAPromise; // Viewer A is in flight

  // TTL re-read returns null (gh auth logout)
  currentGh = null;
  clock += 61_000;
  await assert.rejects(async () => {
    await account.lease();
  }, SignedOutError);

  // Now resolve Viewer A
  assert.ok(resolveViewerA);
  const resolveA = resolveViewerA as (v: Viewer) => void;
  resolveA({ id: "U_A", login: "user_a" });
  await Promise.resolve();

  assert.deepEqual(account.state(), { kind: "signed-out", reason: "none" });
  assert.equal(account.canWrite(), false);
});

void test("A's viewer answers 401 after the switch to B → B stays", async () => {
  const store = createInMemoryFingerprintStore();
  let currentGh = "gho_token_A";
  let clock = 1_000;

  let rejectViewerA: ((err: unknown) => void) | null = null;
  let resolveViewerB: ((v: Viewer) => void) | null = null;
  let viewerACalled: (() => void) | null = null;
  const viewerAPromise = new Promise<void>((r) => {
    viewerACalled = r;
  });
  let viewerBCalled: (() => void) | null = null;
  const viewerBPromise = new Promise<void>((r) => {
    viewerBCalled = r;
  });

  let attempt = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGh,
    fetchViewer: async (lease) => {
      attempt++;
      if (attempt === 1) {
        throw new Error("initial network error");
      }
      if (lease.authorize("https://api.github.com/repos/o/r") === "gho_token_A") {
        viewerACalled?.();
        return new Promise<Viewer>((_r, rej) => {
          rejectViewerA = rej;
        });
      }
      if (lease.authorize("https://api.github.com/repos/o/r") === "gho_token_B") {
        viewerBCalled?.();
        return new Promise<Viewer>((r) => {
          resolveViewerB = r;
        });
      }
      throw new Error("unexpected lease token");
    },
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;

  // 5s later, retry verification for token A starts in flight
  clock += 5_000;
  void account.lease().catch(() => {});
  await viewerAPromise; // Viewer A is in flight

  // TTL re-read switches to token B
  currentGh = "gho_token_B";
  clock += 61_000;
  const leaseBPromise = account.lease();
  await viewerBPromise; // Viewer B is in flight

  // A's viewer answers 401
  assert.ok(rejectViewerA);
  const rejectA = rejectViewerA as (err: unknown) => void;
  rejectA({ status: 401 });
  await Promise.resolve();

  // B must not be signed-out
  assert.notEqual(account.state().kind, "signed-out");

  // Now resolve Viewer B
  assert.ok(resolveViewerB);
  const resolveB = resolveViewerB as (v: Viewer) => void;
  resolveB({ id: "U_B", login: "user_b" });

  const finalLease = await leaseBPromise;
  assert.equal(account.state().kind, "signed-in");
  assert.equal(finalLease.principal?.userId, "U_B");
});

void test("fingerprints.set failure is non-fatal: store whose set throws still ends signed-in", async () => {
  const store: FingerprintStore = {
    get: () => null,
    set: () => {
      throw new Error("disk full / EIO");
    },
  };
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => "gho_throwing_store_token",
    fetchViewer: async () => ({ id: "U_throw", login: "throw_user" }),
    fingerprints: store,
    now: () => 1_000,
  });

  await account.ready;
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "gh",
    principal: { host: "github.com", userId: "U_throw", login: "throw_user" },
  });
  assert.equal(account.canWrite(), true);
});

void test("two concurrent reportUnauthorized(sameLease) → generation bumped exactly once, onChange fired once", async () => {
  const store = createInMemoryFingerprintStore();
  const token = "gho_unauthorized_token";
  store.set(fingerprint(token), { host: "github.com", userId: "U_alice", login: "alice" });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => token,
    fetchViewer: async () => ({ id: "U_alice", login: "alice" }),
    fingerprints: store,
    now: () => 1_000,
  });

  await account.ready;
  const currentLease = await account.lease();
  const initialGen = account.generation();

  let onChangeCalls = 0;
  account.onChange(() => {
    onChangeCalls++;
  });

  await Promise.all([
    account.reportUnauthorized(currentLease, fingerprint(token)),
    account.reportUnauthorized(currentLease, fingerprint(token)),
  ]);

  assert.equal(account.generation(), initialGen + 1);
  assert.equal(onChangeCalls, 1);
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "rejected" });
});

void test("401 contract: {status:401} → signed-out(rejected); message containing 401 without status stays unverified", async () => {
  const store = createInMemoryFingerprintStore();

  // Case 1: numeric status === 401
  const account1 = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => "token_401",
    fetchViewer: async () => {
      throw { status: 401, message: "Unauthorized" };
    },
    fingerprints: store,
    now: () => 1_000,
  });
  await account1.ready;
  assert.deepEqual(account1.state(), { kind: "signed-out", reason: "rejected" });

  // Case 2: Error whose message contains "401" but has no numeric status property
  const account2 = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => "token_not_status_401",
    fetchViewer: async () => {
      throw new Error("Received HTTP 401 from reverse proxy");
    },
    fingerprints: store,
    now: () => 1_000,
  });
  await account2.ready;
  assert.deepEqual(account2.state(), { kind: "unverified", source: "gh" });
});

void test("authorize: profiles acme.ghe.com and git.corp.example accept valid endpoints and refuse invalid", async () => {
  const store = createInMemoryFingerprintStore();
  const tokenGhe = "token_ghe";
  store.set(fingerprint(tokenGhe), { host: "acme.ghe.com", userId: "U_ghe", login: "ghe_user" });

  const accountGhe = createAccount({
    host: "acme.ghe.com",
    hasPriorState: () => true,
    readGhToken: async () => tokenGhe,
    fetchViewer: async () => ({ id: "U_ghe", login: "ghe_user" }),
    fingerprints: store,
    now: () => 1_000,
  });
  await accountGhe.ready;
  const leaseGhe = await accountGhe.lease();

  assert.equal(leaseGhe.authorize("https://api.acme.ghe.com/repos/o/r"), tokenGhe);
  assert.equal(leaseGhe.authorize("https://api.acme.ghe.com/graphql"), tokenGhe);
  assert.equal(
    leaseGhe.authorize("https://uploads.acme.ghe.com/user-attachments/assets/1"),
    tokenGhe,
  );
  assert.equal(leaseGhe.authorize("https://acme.ghe.com/owner/repo.git"), tokenGhe);
  assert.equal(leaseGhe.authorize("https://other.acme.ghe.com/x"), null);
  assert.equal(leaseGhe.authorize("https://api.acme.ghe.com:444/x"), null);
  assert.equal(leaseGhe.authorize("https://u:p@api.acme.ghe.com/x"), null);

  const tokenGhes = "token_ghes";
  store.set(fingerprint(tokenGhes), {
    host: "git.corp.example",
    userId: "U_ghes",
    login: "ghes_user",
  });

  const accountGhes = createAccount({
    host: "git.corp.example",
    hasPriorState: () => true,
    readGhToken: async () => tokenGhes,
    fetchViewer: async () => ({ id: "U_ghes", login: "ghes_user" }),
    fingerprints: store,
    now: () => 1_000,
  });
  await accountGhes.ready;
  const leaseGhes = await accountGhes.lease();

  assert.equal(leaseGhes.authorize("https://git.corp.example/api/v3/repos/o/r"), tokenGhes);
  assert.equal(leaseGhes.authorize("https://git.corp.example/api/graphql"), tokenGhes);
  assert.equal(leaseGhes.authorize("https://git.corp.example/owner/repo.git"), tokenGhes);
  assert.equal(leaseGhes.authorize("https://git.corp.evil/x"), null);
  assert.equal(leaseGhes.authorize("https://git.corp.example:444/x"), null);
  assert.equal(leaseGhes.authorize("https://u:p@git.corp.example/x"), null);
});

void test("an unknown gh token while signed in is a candidate: no onChange, and its 401 keeps the current token (spec §6)", async () => {
  const store = createInMemoryFingerprintStore();
  let currentGh = "gho_initial_token";
  let clock = 1_000;
  store.set(fingerprint("gho_initial_token"), {
    host: "github.com",
    userId: "U_init",
    login: "init_user",
  });

  let fetchReject: ((err: unknown) => void) | null = null;
  let viewerCalled: (() => void) | null = null;
  const viewerCalledPromise = new Promise<void>((r) => {
    viewerCalled = r;
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGh,
    fetchViewer: async () => {
      viewerCalled?.();
      return new Promise<Viewer>((_res, rej) => {
        fetchReject = rej;
      });
    },
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  assert.equal(account.state().kind, "signed-in");

  const changes: {
    previous: Principal | null;
    next: Principal | null;
    generation: number;
  }[] = [];
  account.onChange((c) => {
    changes.push(c);
  });

  // Switch to unknown token
  currentGh = "gho_unknown_switch";
  clock += 61_000;
  const pending = account.lease();

  // Wait for fetchViewer to be called
  await viewerCalledPromise;
  assert.equal(account.state().kind, "signed-in", "state is unchanged while the candidate runs");
  assert.equal(changes.length, 0);

  // The candidate answers 401: it is rejected; the current token was not, so it stays.
  assert.ok(fetchReject);
  const rejectFn = fetchReject as (err: unknown) => void;
  rejectFn({ status: 401 });
  const lease = await pending;

  assert.equal(lease.authorize("https://api.github.com/graphql"), "gho_initial_token");
  assert.equal(account.state().kind, "signed-in");
  assert.equal(changes.length, 0);
  assert.equal(account.generation(), 1);
});

void test("remember rejected token fingerprint; don't re-verify rejected token on TTL until it changes", async () => {
  const store = createInMemoryFingerprintStore();
  const token = "gho_rejected_token";
  let clock = 1_000;
  let viewerCalls = 0;

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => token,
    fetchViewer: async () => {
      viewerCalls++;
      throw { status: 401 };
    },
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  assert.equal(viewerCalls, 1);
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "rejected" });

  // After TTL, calling lease() must not call fetchViewer again for the same rejected token
  clock += 61_000;
  await assert.rejects(async () => {
    await account.lease();
  }, SignedOutError);
  assert.equal(viewerCalls, 1);
});

void test("gh auth logout: TTL re-read returns null → signed-out(none), generation bumped; revision stable across no-op lease", async () => {
  const store = createInMemoryFingerprintStore();
  let currentGh: string | null = "gho_active";
  let clock = 1_000;
  store.set(fingerprint("gho_active"), { host: "github.com", userId: "U_1", login: "user1" });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGh,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  const rev1 = account.revision();
  await account.lease();
  const rev2 = account.revision();
  assert.equal(rev1, rev2, "revision must be stable across a no-op lease()");

  const initialGen = account.generation();

  // Simulate gh auth logout
  currentGh = null;
  clock += 61_000;

  await assert.rejects(async () => {
    await account.lease();
  }, SignedOutError);

  assert.deepEqual(account.state(), { kind: "signed-out", reason: "none" });
  assert.equal(account.generation(), initialGen + 1);
});

void test("fileFingerprintStore: validates plain object, writes atomically with 0600, tightens existing 0644 file", (t) => {
  const dir = tmpDir(t, "purr-test-fp-");
  const filePath = join(dir, "fingerprints.json");

  // Create an existing file with mode 0644
  writeFileSync(filePath, "{}", { mode: 0o644 });
  chmodSync(filePath, 0o644);
  const beforeStat = statSync(filePath);
  assert.equal(beforeStat.mode & 0o777, 0o644);

  const store = fileFingerprintStore(filePath);
  const principal: Principal = {
    host: "github.com",
    userId: "U_tighten",
    login: "tighten_login",
  };
  const fp = fingerprint("tighten_token");
  store.set(fp, principal);

  // Verify permissions tightened to 0600
  const afterStat = statSync(filePath);
  assert.equal(afterStat.mode & 0o777, 0o600);
  assert.deepEqual(store.get(fp), principal);

  // Corrupted non-object JSON (array or primitive) parses as empty object
  writeFileSync(filePath, "[1, 2, 3]", { mode: 0o600 });
  assert.equal(store.get(fp), null);
});

void test("A's viewer call hangs forever; switch to known B; lease() resolves promptly with B", async () => {
  const store = createInMemoryFingerprintStore();
  let currentGh = "gho_token_A";
  let clock = 1_000;
  store.set(fingerprint("gho_token_B"), {
    host: "github.com",
    userId: "U_B",
    login: "user_b",
  });

  let viewerACalled: (() => void) | null = null;
  const viewerAPromise = new Promise<void>((r) => {
    viewerACalled = r;
  });

  let attempt = 0;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGh,
    fetchViewer: async () => {
      attempt++;
      if (attempt === 1) {
        throw new Error("initial network error");
      }
      viewerACalled?.();
      // Hang forever
      return new Promise<Viewer>(() => {});
    },
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  assert.equal(account.state().kind, "unverified");

  // 5s later, retry starts A in flight (which hangs forever)
  clock += 5_000;
  void account.lease().catch(() => {});
  await viewerAPromise; // Viewer A is in flight and hung

  // Switch to known token B
  currentGh = "gho_token_B";
  clock += 61_000;

  // lease() must resolve promptly with B without hanging
  const leaseB = await account.lease();
  assert.equal(account.state().kind, "signed-in");
  assert.equal(leaseB.principal?.userId, "U_B");
  assert.equal(account.canWrite(), true);
});

void test("A → 401 rejected; switch to known B → signed-in B (and pinned to B); switch back to rejected A → B stays", async () => {
  const store = createInMemoryFingerprintStore();
  let currentGh = "gho_token_A";
  let clock = 1_000;
  store.set(fingerprint("gho_token_B"), {
    host: "github.com",
    userId: "U_B",
    login: "user_b",
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGh,
    fetchViewer: async () => {
      throw { status: 401 };
    },
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  // A is 401 rejected
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "rejected" });

  // Switch to known B
  currentGh = "gho_token_B";
  clock += 61_000;
  const leaseB = await account.lease();
  assert.equal(account.state().kind, "signed-in");
  assert.equal(account.isCurrent(leaseB), true);
  assert.equal(leaseB.principal?.userId, "U_B");

  const changes: {
    previous: Principal | null;
    next: Principal | null;
    generation: number;
  }[] = [];
  account.onChange((c) => {
    changes.push(c);
  });

  // Switch back to previously rejected token A: B's identity keeps its own token.
  currentGh = "gho_token_A";
  clock += 61_000;

  const again = await account.lease();
  assert.equal(again.authorize("https://api.github.com/graphql"), "gho_token_B");
  assert.equal(account.isCurrent(leaseB), true);
  assert.equal(changes.length, 0);
});

void test("whenWritable() waiters registered before ready reject with SignedOutError when initial load ends signed-out", async () => {
  const store = createInMemoryFingerprintStore();
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => {
      throw new Error("should not be called");
    },
    fingerprints: store,
    now: () => 1_000,
  });

  let capturedError: unknown = null;
  void account.whenWritable().catch((err: unknown) => {
    capturedError = err;
  });

  await account.ready;
  await new Promise((r) => setImmediate(r));

  assert.ok(capturedError instanceof SignedOutError);
});

void test("readGhToken parses stdout, pins with --user, or returns null on failure", async (t) => {
  const dir = tmpDir(t, "purr-stub-gh-");
  const stubGh = join(dir, "gh");
  const script = `#!/bin/sh
if [ "$*" = "auth token --hostname valid.host" ]; then
  printf 'gho_stub_token_123\\n'
  exit 0
fi
if [ "$*" = "auth token --hostname valid.host --user alice" ]; then
  printf 'gho_alice_token\\n'
  exit 0
fi
exit 1
`;
  writeFileSync(stubGh, script, { mode: 0o755 });
  chmodSync(stubGh, 0o755);

  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}:${prevPath ?? ""}`;
  t.after(() => {
    process.env.PATH = prevPath;
  });

  assert.equal(await readGhToken("valid.host", null), "gho_stub_token_123");
  assert.equal(await readGhToken("valid.host", "alice"), "gho_alice_token");
  assert.equal(await readGhToken("valid.host", "bob"), null);
  assert.equal(await readGhToken("invalid.host", null), null);
});

void test("listGhAccounts reads gh's accounts for the host, and says when gh is too old to list", async (t) => {
  const dir = tmpDir(t, "purr-stub-gh-status-");
  const stubGh = join(dir, "gh");
  const script = `#!/bin/sh
if [ "$*" = "auth status --hostname two.host --json hosts" ]; then
  printf '%s' '{"hosts":{"two.host":[{"login":"alice","active":false},{"login":"bob","active":true}]}}'
  exit 0
fi
if [ "$*" = "auth status --hostname none.host --json hosts" ]; then
  printf '%s' '{"hosts":{}}'
  exit 0
fi
if [ "$*" = "auth status --hostname old.host --json hosts" ]; then
  echo 'unknown flag: --json' >&2
  exit 1
fi
exit 1
`;
  writeFileSync(stubGh, script, { mode: 0o755 });
  chmodSync(stubGh, 0o755);

  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}:${prevPath ?? ""}`;
  t.after(() => {
    process.env.PATH = prevPath;
  });

  assert.deepEqual(await listGhAccounts("two.host"), {
    accounts: [
      { name: "alice", active: false },
      { name: "bob", active: true },
    ],
    supported: true,
    installed: true,
  });
  assert.deepEqual(await listGhAccounts("none.host"), {
    accounts: [],
    supported: true,
    installed: true,
  });
  assert.deepEqual(await listGhAccounts("old.host"), {
    accounts: [],
    supported: false,
    installed: true,
  });
});

void test("listGhAccounts says when gh is not installed at all", async (t) => {
  const empty = tmpDir(t, "purr-no-gh-");
  const prevPath = process.env.PATH;
  process.env.PATH = empty;
  t.after(() => {
    process.env.PATH = prevPath;
  });

  assert.deepEqual(await listGhAccounts("github.com"), {
    accounts: [],
    supported: true,
    installed: false,
  });
});

void test("listGhAccounts gives up on a gh that does not answer", async (t) => {
  const dir = tmpDir(t, "purr-stub-gh-hang-");
  const stubGh = join(dir, "gh");
  writeFileSync(stubGh, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  chmodSync(stubGh, 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}:${prevPath ?? ""}`;
  t.after(() => {
    process.env.PATH = prevPath;
  });

  const started = Date.now();
  assert.deepEqual(await listGhAccounts("hang.host", { timeoutMs: 200 }), {
    accounts: [],
    supported: true,
    installed: true,
  });
  assert.ok(Date.now() - started < 10_000, "bounded by the timeout");
});

void test("lease() awaiting a candidate that is superseded by sign-out rejects immediately with SignedOutError", async () => {
  const store = createInMemoryFingerprintStore();
  let currentToken: string | null = "gho_token_1";
  let clock = 1_000;
  let fetchViewerStarted: (() => void) | null = null;
  const fetchViewerPromise = new Promise<void>((resolve) => {
    fetchViewerStarted = resolve;
  });

  store.set(fingerprint("gho_token_1"), { host: "github.com", userId: "U1", login: "user1" });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentToken,
    fetchViewer: async () => {
      fetchViewerStarted?.();
      return new Promise<Viewer>(() => {});
    },
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  assert.equal(account.state().kind, "signed-in");

  clock += 70_000;
  currentToken = "gho_token_2";

  const lease1Promise = account.lease();
  await fetchViewerPromise;
  assert.equal(account.state().kind, "signed-in", "a candidate leaves the state as it is");

  clock += 70_000;
  currentToken = null;

  const lease2Promise = account.lease().catch((err: unknown) => err);

  const err1 = await Promise.race([
    lease1Promise.catch((err: unknown) => err),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("timed out waiting for lease1")), 1000),
    ),
  ]);
  assert.ok(err1 instanceof SignedOutError, `expected SignedOutError, got: ${String(err1)}`);

  const err2 = await lease2Promise;
  assert.ok(
    err2 instanceof SignedOutError,
    `expected SignedOutError for lease2, got: ${String(err2)}`,
  );
});

void test("lease() awaiting a candidate that a known rotation supersedes resolves at once with the newer token", async () => {
  const store = createInMemoryFingerprintStore();
  let currentToken: string | null = "gho_token_1";
  let clock = 1_000;
  let fetchViewerStarted: (() => void) | null = null;
  const fetchViewerPromise = new Promise<void>((resolve) => {
    fetchViewerStarted = resolve;
  });

  store.set(fingerprint("gho_token_1"), { host: "github.com", userId: "U1", login: "user1" });
  store.set(fingerprint("gho_token_3"), { host: "github.com", userId: "U1", login: "user1" });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentToken,
    fetchViewer: async () => {
      fetchViewerStarted?.();
      return new Promise<Viewer>(() => {});
    },
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  assert.equal(account.state().kind, "signed-in");

  clock += 70_000;
  currentToken = "gho_token_2";

  const lease1Promise = account.lease();
  await fetchViewerPromise;
  assert.equal(account.state().kind, "signed-in");

  clock += 70_000;
  currentToken = "gho_token_3";

  const lease2 = await account.lease();
  assert.equal(account.state().kind, "signed-in");
  assert.equal(lease2.authorize("https://api.github.com/graphql"), "gho_token_3");

  const lease1 = await Promise.race([
    lease1Promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timed out waiting for lease1")), 1000),
    ),
  ]);
  assert.equal(lease1.authorize("https://api.github.com/graphql"), "gho_token_3");
  assert.equal(lease1.generation, lease2.generation);
});

void test("a 401 for the current gh token, then a candidate that answers 401 too → signed-out(rejected) with onChange(previous: U1, next: null)", async () => {
  const store = createInMemoryFingerprintStore();
  let currentGh = "gho_initial_token";
  let clock = 1_000;
  store.set(fingerprint("gho_initial_token"), {
    host: "github.com",
    userId: "U_init",
    login: "init_user",
  });

  let fetchReject: ((err: unknown) => void) | null = null;
  let viewerCalled: (() => void) | null = null;
  const viewerCalledPromise = new Promise<void>((r) => {
    viewerCalled = r;
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGh,
    fetchViewer: async () => {
      viewerCalled?.();
      return new Promise<Viewer>((_res, rej) => {
        fetchReject = rej;
      });
    },
    fingerprints: store,
    now: () => clock,
    ttlMs: 60_000,
  });

  await account.ready;
  assert.equal(account.state().kind, "signed-in");

  const changes: {
    previous: Principal | null;
    next: Principal | null;
    generation: number;
  }[] = [];
  account.onChange((c) => {
    changes.push(c);
  });

  // GitHub refuses the current token; gh now holds an unknown T2.
  const lease = await account.lease();
  currentGh = "gho_unknown_switch";
  const report = account.reportUnauthorized(lease, fingerprint("gho_initial_token"));
  await viewerCalledPromise;
  assert.equal(changes.length, 0, "nothing changes while the candidate runs");

  // T2 answers 401 too: the current token was refused as well, so purr signs out.
  assert.ok(fetchReject);
  const rejectFn = fetchReject as (err: unknown) => void;
  rejectFn({ status: 401 });
  assert.equal(await report, false);

  // This notification allows server-level listeners (and budget.resetForGeneration) to reset caches.
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "rejected" });
  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.previous?.userId, "U_init");
  assert.equal(changes[0]?.next, null);
  assert.equal(changes[0]?.generation, 2);
});

void test("activate: cancellation scheduled between persistence and caller continuation leaves settings and secret unchanged", async () => {
  const ctl = new AbortController();
  const map = new Map([["github.com:U", "old"]]);
  const settings = createInMemorySettingsStore();

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U", login: "u" }),
    fingerprints: createInMemoryFingerprintStore(),
    settings,
    now: Date.now,
    secrets: (() => {
      let chain: Promise<void> = Promise.resolve();
      return {
        kind: "keychain" as const,
        allowAgain() {},
        refreshing: inProcessRefreshing(),
        get: async (k: string) => map.get(k) ?? null,
        set: async (k: string, v: string) => {
          map.set(k, v);
          if (v === "cancelled") {
            await new Promise<void>((resolve) => {
              queueMicrotask(() => {
                ctl.abort();
                resolve();
              });
            });
          }
        },
        delete: async (k: string) => {
          map.delete(k);
        },
        exclusive<T>(fn: () => Promise<T>): Promise<T> {
          const next = chain.then(fn, fn);
          chain = next.then(
            () => {},
            () => {},
          );
          return next;
        },
      };
    })(),
  });
  await account.ready;

  await assert.rejects(
    account.activate("app", "cancelled", { signal: ctl.signal }),
    AccountChangedError,
  );
  assert.equal(account.state().kind, "signed-out");
  assert.deepEqual(settings.get(), { mode: "auto", activeUserId: undefined });
  assert.equal(map.get("github.com:U"), "old");
});

void test("activate: snapshot read failure rejects activation before writing and preserves existing secret on cancel", async () => {
  const ctl = new AbortController();
  let secret = "old";
  let writeAttempted = false;

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U", login: "u" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
    secrets: (() => {
      let chain: Promise<void> = Promise.resolve();
      return {
        kind: "keychain" as const,
        allowAgain() {},
        refreshing: inProcessRefreshing(),
        get: async () => {
          throw new Error("read denied");
        },
        set: async (_k: string, v: string) => {
          writeAttempted = true;
          secret = v;
          ctl.abort();
        },
        delete: async () => {
          secret = "DELETED";
        },
        exclusive<T>(fn: () => Promise<T>): Promise<T> {
          const next = chain.then(fn, fn);
          chain = next.then(
            () => {},
            () => {},
          );
          return next;
        },
      };
    })(),
  });
  await account.ready;

  await assert.rejects(account.activate("app", "cancelled", { signal: ctl.signal }), /read denied/);
  assert.equal(writeAttempted, false, "must not attempt secret write when snapshot read fails");
  assert.equal(secret, "old", "original secret must be preserved untouched");
  assert.equal(account.state().kind, "signed-out");
});

void test("activate: snapshot read failure rejects activation before writing and preserves existing secret on settings failure", async () => {
  let secret = "old";
  let writeAttempted = false;
  const settings = createInMemorySettingsStore();
  settings.set = () => {
    throw new Error("settings write failed");
  };

  const account = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U", login: "u" }),
    fingerprints: createInMemoryFingerprintStore(),
    settings,
    now: Date.now,
    secrets: (() => {
      let chain: Promise<void> = Promise.resolve();
      return {
        kind: "keychain" as const,
        allowAgain() {},
        refreshing: inProcessRefreshing(),
        get: async () => {
          throw new Error("read denied");
        },
        set: async (_k: string, v: string) => {
          writeAttempted = true;
          secret = v;
        },
        delete: async () => {
          secret = "DELETED";
        },
        exclusive<T>(fn: () => Promise<T>): Promise<T> {
          const next = chain.then(fn, fn);
          chain = next.then(
            () => {},
            () => {},
          );
          return next;
        },
      };
    })(),
  });
  await account.ready;

  await assert.rejects(account.activate("app", "candidate"), /read denied/);
  assert.equal(writeAttempted, false, "must not attempt secret write when snapshot read fails");
  assert.equal(secret, "old", "original secret must be preserved untouched");
  assert.equal(account.state().kind, "signed-out");
});

// ── Several identities, pinned sources, rotation for every source (spec §6) ──

const API = "https://api.github.com/graphql";
const viewerOf = (login: string): Viewer => ({ id: `U_${login}`, login });
const activeFirst = (...ids: StoredIdentity[]): AccountSettingsData => ({
  mode: { source: ids[0]!.source },
  activeUserId: ids[0]!.userId,
  identities: ids,
});
const tokenIdentity = (login: string, at = 1): StoredIdentity => ({
  userId: `U_${login}`,
  login,
  source: "token",
  confirmed: true,
  addedAt: new Date(at).toISOString(),
  color: "teal",
});
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const octocatOnGh = (f: Omit<IdentityHarness, "account">): void => {
  f.gh.set("octocat", "tok_1");
  f.ghActive.name = "octocat";
  f.know("tok_1", "octocat");
  f.viewers.set("tok_1", viewerOf("octocat"));
};

void test("gh rotation for the same user keeps the generation", async () => {
  const h = identityHarness({ settings: activeFirst(ghIdentity("octocat")), seed: octocatOnGh });
  await h.account.ready;
  const gen = h.account.generation();
  const changes: unknown[] = [];
  h.account.onChange((c) => changes.push(c));

  h.viewers.set("tok_2", viewerOf("octocat"));
  h.gh.set("octocat", "tok_2");
  h.advance(60_000);
  const lease = await h.account.lease();

  assert.equal(lease.authorize(API), "tok_2");
  assert.equal(h.account.generation(), gen, "a rotation is not an account change");
  assert.deepEqual(changes, []);
  assert.equal(h.account.state().kind, "signed-in");
});

void test("rotation while the old token is revoked uses the new token", async () => {
  const h = identityHarness({ settings: activeFirst(ghIdentity("octocat")), seed: octocatOnGh });
  await h.account.ready;
  h.viewers.delete("tok_1"); // revoked: the old token answers 401
  h.viewers.set("tok_2", viewerOf("octocat"));
  const gate = Promise.withResolvers<void>();
  h.viewerHook.fn = async (token) => {
    if (token === "tok_2") await gate.promise;
  };

  h.gh.set("octocat", "tok_2");
  h.advance(60_000);
  let settled = false;
  const pending = h.account.lease().then((l) => {
    settled = true;
    return l;
  });
  await settle();
  assert.equal(settled, false, "lease() waits for the candidate");

  gate.resolve();
  const lease = await pending;
  assert.equal(lease.authorize(API), "tok_2", "the request carries the new token");
  assert.equal(lease.generation, 1);
});

void test("a late 401 for the pre-rotation token is ignored", async () => {
  const h = identityHarness({ settings: activeFirst(ghIdentity("octocat")), seed: octocatOnGh });
  await h.account.ready;
  const oldLease = await h.account.lease();
  h.viewers.set("tok_2", viewerOf("octocat"));
  h.gh.set("octocat", "tok_2");
  h.advance(60_000);
  await h.account.lease();
  const reads = h.ghReads.length;

  const retry = await h.account.reportUnauthorized(oldLease, fingerprint("tok_1"));

  assert.equal(retry, false);
  assert.equal(h.account.state().kind, "signed-in");
  assert.equal(h.account.generation(), 1);
  assert.equal(h.ghReads.length, reads, "no re-read for a token that is no longer current");
  assert.equal((await h.account.lease()).authorize(API), "tok_2");
});

void test("gh token for another user signs out with mismatch", async () => {
  const h = identityHarness({ settings: activeFirst(ghIdentity("octocat")), seed: octocatOnGh });
  await h.account.ready;
  const changes: { next: Principal | null }[] = [];
  h.account.onChange((c) => changes.push(c));

  // e.g. GH_TOKEN now holds bob's token, which gh returns for any --user
  h.viewers.set("tok_bob", viewerOf("bob"));
  h.gh.set("octocat", "tok_bob");
  h.advance(60_000);
  await assert.rejects(h.account.lease(), SignedOutError);

  const state = h.account.state();
  assert.equal(state.kind, "signed-out");
  assert.equal(state.kind === "signed-out" && state.reason, "mismatch");
  assert.match(state.kind === "signed-out" ? (state.error ?? "") : "", /@octocat/);
  assert.match(state.kind === "signed-out" ? (state.error ?? "") : "", /@bob/);
  assert.equal(h.account.generation(), 2);
  assert.deepEqual(
    changes.map((c) => c.next),
    [null],
  );
  assert.equal(h.account.identityStatus("U_octocat"), "needs-sign-in");

  // The other user's token is remembered: no re-verification on the next TTL.
  h.advance(60_000);
  await assert.rejects(h.account.lease(), SignedOutError);
  assert.equal(h.viewerCalls.filter((t) => t === "tok_bob").length, 1);
  assert.equal(h.account.generation(), 2);
});

void test("gh switch no longer changes the pinned identity", async () => {
  const h = identityHarness({
    settings: activeFirst(ghIdentity("octocat")),
    seed: (f) => {
      octocatOnGh(f);
      f.gh.set("bob", "tok_bob");
      f.know("tok_bob", "bob");
    },
  });
  await h.account.ready;

  h.ghActive.name = "bob"; // gh auth switch
  h.advance(60_000);
  const lease = await h.account.lease();

  assert.equal(lease.authorize(API), "tok_1");
  assert.equal(lease.principal?.login, "octocat");
  assert.equal(h.account.generation(), 1);
  assert.equal(h.ghReads.at(-1), "octocat", "reads are pinned to the identity's gh account");
});

void test("pinned read falls back to an unpinned token of the same user only", async () => {
  const same = identityHarness({ settings: activeFirst(ghIdentity("octocat")), seed: octocatOnGh });
  await same.account.ready;
  same.ghPinning.supported = false; // an old gh: --user fails
  same.viewers.set("tok_2", viewerOf("octocat"));
  same.gh.set("octocat", "tok_2");
  same.advance(60_000);
  const lease = await same.account.lease();
  assert.equal(lease.authorize(API), "tok_2", "the fallback token of the same user is used");
  assert.deepEqual(same.ghReads.slice(-2), ["octocat", null]);
  assert.equal(same.account.generation(), 1);

  const other = identityHarness({
    settings: activeFirst(ghIdentity("octocat")),
    seed: (f) => {
      octocatOnGh(f);
      f.gh.set("bob", "tok_bob");
      f.viewers.set("tok_bob", viewerOf("bob"));
    },
  });
  await other.account.ready;
  other.ghPinning.supported = false;
  other.ghActive.name = "bob";
  other.advance(60_000);
  await assert.rejects(other.account.lease(), SignedOutError);
  const state = other.account.state();
  assert.equal(state.kind === "signed-out" && state.reason, "mismatch");
});

void test("activate adds a second identity and keeps the first", async () => {
  const h = identityHarness({
    settings: activeFirst(ghIdentity("octocat")),
    seed: (f) => {
      octocatOnGh(f);
      f.viewers.set("tok_bob_pat", viewerOf("bob"));
    },
  });
  await h.account.ready;

  const { principal, replaced } = await h.account.activate("token", "tok_bob_pat");

  assert.equal(principal.login, "bob");
  assert.equal(replaced, null);
  assert.deepEqual(
    h.account.identities().map((i) => [i.login, i.source, i.confirmed]),
    [
      ["octocat", "gh", true],
      ["bob", "token", true],
    ],
  );
  assert.equal(h.settings.get().activeUserId, "U_bob");
  assert.equal(h.secrets.data.get("github.com:U_bob"), "tok_bob_pat");
  assert.equal(h.account.identityStatus("U_bob"), "active");
  assert.equal(h.account.identityStatus("U_octocat"), "available");
});

void test("activateIdentity switches with one transition, and a failed activateIdentity stays on the current identity", async () => {
  const bob: StoredIdentity = {
    userId: "U_bob",
    login: "bob",
    source: "token",
    confirmed: true,
    addedAt: new Date(1).toISOString(),
    color: "teal",
  };
  const h = identityHarness({
    settings: activeFirst(ghIdentity("octocat"), bob),
    seed: (f) => {
      octocatOnGh(f);
      f.secrets.data.set("github.com:U_bob", "tok_bob_pat");
      f.viewers.set("tok_bob_pat", viewerOf("bob"));
    },
  });
  await h.account.ready;
  const changes: { previous: Principal | null; next: Principal | null }[] = [];
  h.account.onChange((c) => changes.push(c));

  const principal = await h.account.activateIdentity("U_bob");
  assert.equal(principal.login, "bob");
  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.previous?.login, "octocat");
  assert.equal(changes[0]?.next?.login, "bob");
  assert.equal(h.account.generation(), 2);
  assert.equal((await h.account.lease()).authorize(API), "tok_bob_pat");

  // octocat's gh token was revoked meanwhile: verification fails, nothing changes.
  h.gh.set("octocat", "tok_dead");
  await assert.rejects(h.account.activateIdentity("U_octocat"), (err: unknown) =>
    isUnauthorized(err),
  );
  assert.equal(h.account.generation(), 2);
  assert.equal(changes.length, 1);
  assert.equal(h.settings.get().activeUserId, "U_bob");
  assert.equal((await h.account.lease()).principal?.login, "bob");
});

void test("removeIdentity of the active one activates the next; when that fails verification purr signs out and lists it as needs-sign-in", async () => {
  const h = identityHarness({
    settings: activeFirst(
      ghIdentity("octocat"),
      tokenIdentity("carol", 1),
      tokenIdentity("bob", 2),
    ),
    seed: (f) => {
      octocatOnGh(f);
      f.secrets.data.set("github.com:U_bob", "tok_bob");
      f.viewers.set("tok_bob", viewerOf("bob"));
      f.secrets.data.set("github.com:U_carol", "tok_carol"); // revoked: answers 401
    },
  });
  await h.account.ready;

  await h.account.removeIdentity("U_octocat");
  assert.equal(h.account.state().kind, "signed-in");
  assert.equal((await h.account.lease()).principal?.login, "bob", "the most recently added");
  assert.deepEqual(
    h.account.identities().map((i) => i.login),
    ["carol", "bob"],
  );

  await h.account.removeIdentity("U_bob");
  const state = h.account.state();
  assert.equal(state.kind, "signed-out");
  assert.equal(state.kind === "signed-out" && state.reason, "rejected");
  assert.deepEqual(
    h.account.identities().map((i) => i.login),
    ["carol"],
  );
  assert.equal(h.account.identityStatus("U_carol"), "needs-sign-in");
  assert.equal(h.settings.get().activeUserId, "U_carol");
});

void test("removeIdentity deletes only the removed keychain entry", async () => {
  const h = identityHarness({
    settings: activeFirst(ghIdentity("octocat"), tokenIdentity("bob"), tokenIdentity("carol")),
    seed: (f) => {
      octocatOnGh(f);
      f.secrets.data.set("github.com:U_bob", "tok_bob");
      f.secrets.data.set("github.com:U_carol", "tok_carol");
    },
  });
  await h.account.ready;

  await h.account.removeIdentity("U_bob");

  assert.deepEqual([...h.secrets.data.keys()], ["github.com:U_carol"]);
  assert.deepEqual(
    h.account.identities().map((i) => i.login),
    ["octocat", "carol"],
  );
  assert.equal(h.account.generation(), 1, "removing an inactive identity changes nothing else");
  assert.equal(h.account.state().kind, "signed-in");
});

void test("same user through another source is one identity and reports the replaced source", async () => {
  const h = identityHarness({
    settings: activeFirst(ghIdentity("octocat")),
    seed: (f) => {
      octocatOnGh(f);
      f.viewers.set("tok_pat", viewerOf("octocat"));
    },
  });
  await h.account.ready;

  const { replaced } = await h.account.activate("token", "tok_pat");

  assert.equal(replaced?.source, "gh");
  assert.deepEqual(
    h.account.identities().map((i) => [i.userId, i.source]),
    [["U_octocat", "token"]],
  );
});

void test("confirm takes any stored identity, active or not, and refuses one not stored", async () => {
  const bob: StoredIdentity = {
    userId: "U_bob",
    login: "bob",
    source: "token",
    confirmed: false,
    addedAt: new Date(1).toISOString(),
    color: "teal",
  };
  const h = identityHarness({
    settings: activeFirst(ghIdentity("octocat", { confirmed: false }), bob),
    seed: octocatOnGh,
  });
  await h.account.ready;
  assert.equal(h.account.confirmed(), false);

  await assert.rejects(h.account.confirm("U_ghost"), AccountChangedError);
  // A non-active identity is confirmed in settings, for its pinned account; the active one is not.
  await h.account.confirm("U_bob");
  assert.equal(h.account.identities()[1]?.confirmed, true);
  assert.equal(h.account.confirmed(), false);
  assert.equal(h.account.generation(), 1, "confirming another identity is not an account change");

  await h.account.confirm("U_octocat");
  assert.equal(h.account.confirmed(), true);
  assert.equal(h.account.generation(), 1, "confirming is not an account change");
  assert.equal(h.account.identities()[0]?.confirmed, true);
});

void test("whenConfirmed resolves on confirm and rejects on a principal change", async () => {
  const bob: StoredIdentity = {
    userId: "U_bob",
    login: "bob",
    source: "token",
    confirmed: true,
    addedAt: new Date(1).toISOString(),
    color: "teal",
  };
  const setup = () =>
    identityHarness({
      settings: activeFirst(ghIdentity("octocat", { confirmed: false }), bob),
      seed: (f) => {
        octocatOnGh(f);
        f.secrets.data.set("github.com:U_bob", "tok_bob");
        f.viewers.set("tok_bob", viewerOf("bob"));
      },
    });

  const a = setup();
  await a.account.ready;
  const waiting = a.account.whenConfirmed();
  await a.account.confirm("U_octocat");
  await waiting;

  const b = setup();
  await b.account.ready;
  const rejected = assert.rejects(b.account.whenConfirmed(), AccountChangedError);
  await b.account.activateIdentity("U_bob");
  await rejected;
});

void test("canWrite stays true while unconfirmed", async () => {
  const h = identityHarness({
    settings: activeFirst(ghIdentity("octocat", { confirmed: false })),
    seed: octocatOnGh,
  });
  await h.account.ready;

  assert.equal(h.account.canWrite(), true, "the read path's contract: signed in");
  await h.account.whenWritable();
  assert.equal(h.account.confirmed(), false);
  const lease = await h.account.lease();
  assert.equal(lease.principal?.login, "octocat");
  assert.equal(lease.writable, false, "writes wait for confirmation");
});

// ── Fix round 1 ──

void test("an unknown fallback token is not served before it is verified (boot, offline)", async () => {
  const h = identityHarness({
    settings: activeFirst(ghIdentity("octocat")),
    seed: (f) => {
      f.ghPinning.supported = false; // --user fails: the read falls back to gh's active account
      f.gh.set("bob", "tok_unknown");
      f.ghActive.name = "bob";
      f.viewerHook.fn = async () => {
        throw new Error("network down: dial tcp: i/o timeout");
      };
    },
  });
  await h.account.ready;

  await assert.rejects(h.account.lease(), SignedOutError);
  assert.notEqual(h.account.state().kind, "unverified");
  assert.equal(h.account.state().kind, "signed-out");

  // Still offline 5 s later: retried, still not served.
  h.advance(5_000);
  await assert.rejects(h.account.lease(), SignedOutError);
  assert.ok(h.viewerCalls.length >= 2, "the verification is retried on a later lease");

  // Online: it turns out to be octocat's token, so it is used.
  h.viewerHook.fn = null;
  h.viewers.set("tok_unknown", viewerOf("octocat"));
  h.advance(5_000);
  const lease = await h.account.lease();
  assert.equal(lease.authorize(API), "tok_unknown");
  assert.equal(lease.principal?.login, "octocat");
});

void test("an unknown fallback token for the next identity is not served when removal happens offline", async () => {
  const h = identityHarness({
    settings: activeFirst(tokenIdentity("bob", 2), ghIdentity("octocat")),
    seed: (f) => {
      f.secrets.data.set("github.com:U_bob", "tok_bob");
      f.know("tok_bob", "bob");
      f.ghPinning.supported = false;
      f.gh.set("carol", "tok_unknown");
      f.ghActive.name = "carol";
      f.viewerHook.fn = async (token) => {
        if (token === "tok_unknown") throw new Error("network down: dial tcp: i/o timeout");
      };
    },
  });
  await h.account.ready;
  assert.equal(h.account.state().kind, "signed-in");

  await h.account.removeIdentity("U_bob");

  assert.equal(h.account.state().kind, "signed-out");
  await assert.rejects(h.account.lease(), SignedOutError);
  assert.equal(h.settings.get().activeUserId, "U_octocat");
  assert.equal(h.account.identityStatus("U_octocat"), "needs-sign-in");
});

void test("offline removal falls back to an expired app identity unverified, not rejected", async () => {
  const app: StoredIdentity = {
    userId: "U_carol",
    login: "carol",
    source: "app",
    confirmed: true,
    addedAt: new Date(1).toISOString(),
    color: "pink",
  };
  const h = identityHarness({
    settings: activeFirst(tokenIdentity("bob", 2), app),
    seed: (f) => {
      f.secrets.data.set("github.com:U_bob", "tok_bob");
      f.know("tok_bob", "bob");
      f.secrets.data.set(
        "github.com:U_carol",
        serializeCredential({
          accessToken: "tok_carol_expired",
          refreshToken: "ref_carol",
          expiresAt: 1, // long expired: activating it needs a refresh
          clientId: "client_purr",
        }),
      );
    },
    fetch: async () => {
      throw new TypeError("fetch failed"); // offline: the refresh cannot reach GitHub
    },
  });
  await h.account.ready;

  await h.account.removeIdentity("U_bob");

  const state = h.account.state();
  assert.notEqual(state.kind === "signed-out" && state.reason, "rejected");
  assert.equal(state.kind, "unverified");
  assert.equal(h.settings.get().activeUserId, "U_carol");
});

void test("activateIdentity drops a pending candidate, so its mismatch cannot fail the switch", async () => {
  const bob = tokenIdentity("bob");
  const h = identityHarness({
    settings: activeFirst(ghIdentity("octocat"), bob),
    seed: (f) => {
      octocatOnGh(f);
      f.secrets.data.set("github.com:U_bob", "tok_bob");
      f.viewers.set("tok_bob", viewerOf("bob"));
      f.viewers.set("tok_other", viewerOf("mallory"));
    },
  });
  await h.account.ready;

  // A TTL re-read makes a candidate that will turn out to be another user.
  const candidateGate = Promise.withResolvers<void>();
  h.viewerHook.fn = async (token) => {
    if (token === "tok_other") await candidateGate.promise;
    if (token === "tok_bob") {
      // The candidate answers while the switch is verifying bob.
      candidateGate.resolve();
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    }
  };
  h.gh.set("octocat", "tok_other");
  h.advance(60_000);
  const pendingLease = h.account.lease().catch(() => null);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));

  const principal = await h.account.activateIdentity("U_bob");
  assert.equal(principal.login, "bob");
  await pendingLease;
  assert.equal(h.account.state().kind, "signed-in");
  assert.equal((await h.account.lease()).principal?.login, "bob");
});

// ── Fix round 2 ──

void test("an online boot waits for an unknown fallback token's check before ready", async () => {
  const answer = Promise.withResolvers<void>();
  const h = identityHarness({
    settings: activeFirst(ghIdentity("octocat")),
    seed: (f) => {
      f.ghPinning.supported = false; // the read falls back to gh's active account
      f.gh.set("work", "tok_unknown");
      f.ghActive.name = "work";
      f.viewers.set("tok_unknown", viewerOf("octocat"));
      f.viewerHook.fn = async () => {
        await answer.promise; // slow but reachable GitHub
      };
    },
  });
  let ready = false;
  void h.account.ready.then(() => {
    ready = true;
  });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(ready, false, "ready does not resolve as signed out before GitHub answers");

  answer.resolve();
  await h.account.ready;
  const state = h.account.state();
  assert.equal(state.kind === "signed-in" && state.principal.login, "octocat");
  assert.equal(h.account.generation(), 1, "the boot check is part of boot: no new generation");
  assert.equal(h.account.identityStatus("U_octocat"), "active");
});

void test("a failed activateIdentity keeps a signed-out identity's fallback check alive", async () => {
  const bob = tokenIdentity("bob");
  const h = identityHarness({
    settings: activeFirst(ghIdentity("octocat"), bob),
    seed: (f) => {
      f.ghPinning.supported = false;
      f.gh.set("work", "tok_unknown");
      f.ghActive.name = "work";
      f.viewerHook.fn = async () => {
        throw new Error("network down: dial tcp: i/o timeout");
      };
      // bob has no saved credential: activating bob fails.
    },
  });
  await h.account.ready;
  assert.equal(h.account.state().kind, "signed-out");

  await assert.rejects(h.account.activateIdentity("U_bob"));

  // GitHub comes back: the next lease re-checks the fallback token at once, without
  // waiting for a TTL re-read.
  h.viewerHook.fn = null;
  h.viewers.set("tok_unknown", viewerOf("octocat"));
  h.advance(5_000);
  const reads = h.ghReads.length;
  const lease = await h.account.lease();
  assert.equal(lease.principal?.login, "octocat");
  assert.equal(h.ghReads.length, reads, "no gh re-read was needed");
});

// ── Two purr processes, one settings store (final review C1) ──

/**
 * Two accounts over one settings file, one keychain and one fingerprint file, as two purr
 * processes share them. gh holds a token per account name.
 */
const twoProcesses = () => {
  let time = 1_000_000;
  const settings = createInMemorySettingsStore({ mode: "signed-out" });
  const secrets = createInMemorySecretStore();
  const fingerprints = createInMemoryFingerprintStore();
  const gh = new Map<string, string>([
    ["u1", "T1"],
    ["u2", "T2"],
  ]);
  const viewers = new Map<string, Viewer>([
    ["T1", viewerOf("u1")],
    ["T2", viewerOf("u2")],
  ]);
  const make = (): Account =>
    createAccount({
      host: "github.com",
      readGhToken: async (_host, name) => gh.get(name ?? "u1") ?? null,
      listGhAccounts: async () => ({
        supported: true,
        installed: true,
        accounts: [
          { name: "u1", active: true },
          { name: "u2", active: false },
        ],
      }),
      fetchViewer: async (lease) => {
        const viewer = viewers.get(lease.authorize(API) ?? "");
        if (!viewer) throw Object.assign(new Error("Bad credentials"), { status: 401 });
        return viewer;
      },
      fingerprints,
      now: () => time,
      settings,
      secrets,
    });
  return {
    settings,
    secrets,
    make,
    advance: (ms: number) => {
      time += ms;
    },
  };
};

/** Marks every stored identity unconfirmed, as a migrated legacy install leaves them. */
const unconfirmAll = (settings: ReturnType<typeof twoProcesses>["settings"]): void => {
  const saved = settings.get();
  settings.set({
    ...saved,
    identities: (saved.identities ?? []).map((i) => ({ ...i, confirmed: false })),
  });
};

for (const first of ["gh", "token"] as const) {
  void test(`another process switching to another user is an account change here, never a rotation (${first})`, async () => {
    const p = twoProcesses();
    const a = p.make();
    await a.ready;
    if (first === "gh") await a.useGh("u1");
    else await a.activate("token", "T1");
    unconfirmAll(p.settings);
    const before = await a.lease();
    assert.equal(before.authorize(API), "T1");
    assert.equal(before.writable, false);
    const gen = a.generation();
    const changes: { previous: Principal | null; next: Principal | null }[] = [];
    a.onChange((c) => changes.push(c));

    const b = p.make();
    await b.ready;
    await b.useGh("u2");
    p.advance(61_000);

    // Until this process follows, nothing of u2's is read as u1's.
    assert.equal(a.confirmed(), false, "u2's confirmed flag is not u1's");

    const after = await a.lease();
    assert.notEqual(a.generation(), gen, "a new generation");
    assert.equal(a.isCurrent(before), false, "the old lease is fenced");
    assert.equal(before.authorize(API), null, "the old lease never carries u2's token");
    assert.equal(after.principal?.login, "u2", "the lease names the user its token is for");
    assert.equal(after.authorize(API), "T2");
    const state = a.state();
    assert.equal(state.kind === "signed-in" && state.principal.login, "u2");
    assert.equal(changes[0]?.previous?.login, "u1");
    assert.equal(changes.at(-1)?.next?.login, "u2");
  });
}

void test("another process switching to a token identity is followed here too (non-gh entry)", async () => {
  const p = twoProcesses();
  const a = p.make();
  await a.ready;
  await a.useGh("u1");
  const before = await a.lease();

  const b = p.make();
  await b.ready;
  await b.activate("token", "T2");

  const after = await a.lease();
  assert.equal(a.isCurrent(before), false);
  assert.equal(before.authorize(API), null);
  assert.equal(after.principal?.login, "u2");
  assert.equal(after.authorize(API), "T2");
});

void test("another process signing out signs this one out with reason none", async () => {
  const p = twoProcesses();
  const a = p.make();
  await a.ready;
  await a.activate("token", "T1");
  const before = await a.lease();

  const b = p.make();
  await b.ready;
  await b.signOut();

  await assert.rejects(a.lease(), SignedOutError);
  assert.deepEqual(a.state(), { kind: "signed-out", reason: "none" });
  assert.equal(a.isCurrent(before), false);
  assert.equal(before.authorize(API), null);
});

void test("a 401 after another process switched follows the switch: no retry, no mismatch", async () => {
  const p = twoProcesses();
  const a = p.make();
  await a.ready;
  await a.useGh("u1");
  const before = await a.lease();

  const b = p.make();
  await b.ready;
  await b.useGh("u2");

  const retry = await a.reportUnauthorized(before, fingerprint("T1"));
  assert.equal(retry, false, "never retried across generations");
  assert.equal(a.isCurrent(before), false);
  const state = a.state();
  assert.equal(state.kind === "signed-in" && state.principal.login, "u2");
});

for (const observe of ["lease", "confirmed"] as const) {
  void test(`a confirmation made in another process wakes this process's waiters (${observe})`, async () => {
    const p = twoProcesses();
    const a = p.make();
    await a.ready;
    await a.useGh("u1");
    unconfirmAll(p.settings);
    let woken = false;
    const waiting = a.whenConfirmed().then(() => {
      woken = true;
    });

    const b = p.make();
    await b.ready;
    await b.confirm("U_u1");

    if (observe === "lease") await a.lease();
    else assert.equal(a.confirmed(), true);
    await settle();
    assert.equal(woken, true, "the parked waiter resolves once the confirmation is seen");
    await waiting;
  });
}

// ── A new app token answers for the signed-in user before it is served ──

const HOUR = 3_600_000;
const appIdentity = (login: string): StoredIdentity => ({ ...tokenIdentity(login), source: "app" });
const pairOf = (accessToken: string, refreshToken: string, expiresAt: number): string =>
  serializeCredential({ accessToken, refreshToken, expiresAt, clientId: "client_purr" });

/** alice signed in through purr's app; her token expires in an hour, a refresh answers `access`. */
const appAlice = (access: string) => {
  const refreshes: string[] = [];
  const h = identityHarness({
    settings: activeFirst(appIdentity("alice")),
    fetch: async () => {
      refreshes.push(access);
      return Response.json({
        access_token: access,
        refresh_token: `ref_${access}`,
        expires_in: 28_800,
      });
    },
    seed: (f) => {
      f.secrets.data.set("github.com:U_alice", pairOf("tok_alice", "ref_alice", 1_000_000 + HOUR));
      f.know("tok_alice", "alice");
      f.viewers.set("tok_alice", viewerOf("alice"));
      f.viewers.set("tok_alice_2", viewerOf("alice"));
      f.viewers.set("tok_bob", viewerOf("bob"));
    },
  });
  return { h, refreshes };
};

const reasonOf = (account: Account): string | null => {
  const state = account.state();
  return state.kind === "signed-out" ? state.reason : null;
};

void test("an app token this account refreshed is served at once with no viewer request, while a pair another process stored is checked", async () => {
  const { h, refreshes } = appAlice("tok_alice_2");
  await h.account.ready;
  // GraphQL is down: the refresh's answer must not depend on it.
  h.viewerHook.fn = async () => {
    throw Object.assign(new Error("graphql unavailable"), { status: 502 });
  };
  h.advance(HOUR + 1);

  const lease = await h.account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_alice_2");
  assert.deepEqual(refreshes, ["tok_alice_2"]);
  assert.deepEqual(h.viewerCalls, [], "the account's own refresh asks GitHub nothing more");
  assert.equal(h.fingerprints.get(fingerprint("tok_alice_2"))?.userId, "U_alice");

  // Another process stores a newer pair: its owner is not known until GitHub answers.
  h.viewerHook.fn = null;
  h.secrets.data.set("github.com:U_alice", pairOf("tok_bob", "ref_bob", 1_000_000 + 30 * HOUR));
  h.advance(9 * HOUR);
  await assert.rejects(h.account.lease(), SignedOutError);
  assert.deepEqual(h.viewerCalls, ["tok_bob"]);
  assert.equal(reasonOf(h.account), "mismatch");
});

void test("a stored app pair holding another user's token signs out with mismatch and is never recorded as the signed-in user's", async () => {
  const { h, refreshes } = appAlice("unused");
  await h.account.ready;
  // The keychain entry now holds bob's pair; alice's token has expired.
  h.secrets.data.set("github.com:U_alice", pairOf("tok_bob", "ref_bob", 1_000_000 + 10 * HOUR));
  h.advance(HOUR + 1);

  await assert.rejects(h.account.lease(), SignedOutError);
  assert.deepEqual(refreshes, [], "the stored pair was adopted without a refresh");
  assert.equal(reasonOf(h.account), "mismatch");
  assert.equal(h.fingerprints.get(fingerprint("tok_bob"))?.userId, "U_bob");
});

void test("an app rotation this account refreshed keeps the generation and is not checked", async () => {
  const { h } = appAlice("tok_alice_2");
  await h.account.ready;
  const generation = h.account.generation();
  h.advance(HOUR + 1);

  const lease = await h.account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_alice_2");
  assert.equal(h.account.generation(), generation);
  await h.account.lease();
  assert.deepEqual(h.viewerCalls, []);
});

void test("concurrent leases after one app rotation share a single refresh", async () => {
  const { h, refreshes } = appAlice("tok_alice_2");
  await h.account.ready;
  h.advance(HOUR + 1);

  const leases = Array.from({ length: 20 }, () => h.account.lease());
  for (const lease of await Promise.all(leases)) {
    assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_alice_2");
  }
  assert.deepEqual(refreshes, ["tok_alice_2"]);
  assert.deepEqual(h.viewerCalls, []);
});

void test("a lease arriving while this account's own refresh is still saving its new pair joins it, with no viewer request", async () => {
  const { h, refreshes } = appAlice("tok_alice_2");
  await h.account.ready;
  const old = await h.account.lease();
  h.viewerHook.fn = async () => {
    throw Object.assign(new Error("graphql unavailable"), { status: 502 });
  };
  const saving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const set = h.secrets.set.bind(h.secrets);
  h.secrets.set = async (key, value) => {
    if (value.includes("tok_alice_2")) {
      saving.resolve();
      await release.promise;
    }
    await set(key, value);
  };
  h.advance(HOUR + 1);

  const first = h.account.lease();
  // The credential holds the new pair; its save has not finished.
  await saving.promise;
  const second = h.account.lease().then(
    (lease) => lease.authorize("https://api.github.com/graphql"),
    (error: unknown) => `rejected: ${String(error)}`,
  );
  // A 401 for the old token asks for a refresh: it joins the running one too.
  const retry = h.account.reportUnauthorized(old, fingerprint("tok_alice")).then(
    (again) => again,
    (error: unknown) => `rejected: ${String(error)}`,
  );
  for (let i = 0; i < 20; i++) await Promise.resolve();
  release.resolve();

  assert.equal((await first).authorize("https://api.github.com/graphql"), "tok_alice_2");
  assert.equal(await second, "tok_alice_2");
  assert.equal(await retry, true, "the request is retried with the new token");
  assert.deepEqual(refreshes, ["tok_alice_2"]);
  assert.deepEqual(h.viewerCalls, [], "the account's own refresh asks GitHub nothing more");
});

void test("concurrent leases adopting a pair another process stored share a single check", async () => {
  const { h, refreshes } = appAlice("unused");
  await h.account.ready;
  const gate = Promise.withResolvers<void>();
  h.viewerHook.fn = () => gate.promise;
  h.secrets.data.set(
    "github.com:U_alice",
    pairOf("tok_alice_2", "ref_alice_2", 1_000_000 + 10 * HOUR),
  );
  h.advance(HOUR + 1);

  const leases = Array.from({ length: 20 }, () => h.account.lease());
  await settle();
  gate.resolve();
  for (const lease of await Promise.all(leases)) {
    assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_alice_2");
  }
  assert.deepEqual(refreshes, []);
  assert.deepEqual(h.viewerCalls, ["tok_alice_2"]);
});

void test("a stored pair's check GitHub cannot answer waits out a backoff and never serves the expired token", async () => {
  const { h } = appAlice("unused");
  await h.account.ready;
  h.secrets.data.set(
    "github.com:U_alice",
    pairOf("tok_alice_2", "ref_alice_2", 1_000_000 + 10 * HOUR),
  );
  h.viewerHook.fn = async () => {
    throw Object.assign(new Error("rate limited"), { status: 403 });
  };
  h.advance(HOUR + 1);

  await assert.rejects(h.account.lease());
  assert.equal(h.viewerCalls.length, 1);
  const later = await Promise.allSettled(Array.from({ length: 20 }, () => h.account.lease()));
  assert.ok(
    later.every((r) => r.status === "rejected" && !(r.reason instanceof SignedOutError)),
    "the expired token is not served, and the account is not signed out",
  );
  assert.equal(h.viewerCalls.length, 1, "no new check before the backoff passes");
  assert.equal(h.account.state().kind, "signed-in");

  h.viewerHook.fn = null;
  h.advance(5_001);
  const lease = await h.account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_alice_2");
  assert.equal(h.viewerCalls.length, 2);
});

void test("a refresh of a nearly expired pair another process stored is checked: another user's signs out with mismatch", async () => {
  const { h, refreshes } = appAlice("tok_bob");
  await h.account.ready;
  // The keychain holds bob's pair, about to expire: reading it leads straight to its refresh.
  h.secrets.data.set("github.com:U_alice", pairOf("tok_bob_old", "ref_bob", 1_000_000 + HOUR));
  h.advance(HOUR + 1);

  await assert.rejects(h.account.lease(), SignedOutError);
  assert.deepEqual(refreshes, ["tok_bob"]);
  assert.deepEqual(h.viewerCalls, ["tok_bob"]);
  assert.equal(reasonOf(h.account), "mismatch");
});

void test("a refresh of a stored pair still awaiting its check is checked too", async () => {
  const { h } = appAlice("tok_unchecked");
  await h.account.ready;
  const first = await h.account.lease();
  h.secrets.data.set(
    "github.com:U_alice",
    pairOf("tok_alice_2", "ref_alice_2", 1_000_000 + 10 * HOUR),
  );
  h.viewerHook.fn = async () => {
    throw Object.assign(new Error("rate limited"), { status: 403 });
  };
  // An early refresh picks up the stored pair; GitHub cannot check it yet.
  h.advance(HOUR - 60_000);
  await h.account.lease();
  await settle();
  assert.deepEqual(h.viewerCalls, ["tok_alice_2"]);

  // A 401 refreshes the held, never-checked pair: its answer is checked as well.
  await h.account.reportUnauthorized(first, fingerprint("tok_alice")).catch(() => false);
  assert.deepEqual(h.viewerCalls, ["tok_alice_2", "tok_unchecked"]);
  assert.equal(h.account.state().kind, "signed-in");
});

void test("a stored pair a save retry adopts is checked first: another user's signs out with mismatch", async () => {
  const { h } = appAlice("tok_alice_2");
  await h.account.ready;
  const oldLease = await h.account.lease();
  // The refresh's pair cannot be saved; it serves from memory after its check.
  const set = h.secrets.set.bind(h.secrets);
  h.secrets.set = async () => {
    throw new Error("keychain refused");
  };
  h.advance(HOUR + 1);
  assert.equal(
    (await h.account.lease()).authorize("https://api.github.com/graphql"),
    "tok_alice_2",
  );
  // Another process stored bob's newer pair; the save retry adopts it.
  h.secrets.set = set;
  h.secrets.data.set("github.com:U_alice", pairOf("tok_bob", "ref_bob", 1_000_000 + 10 * HOUR));
  h.advance(SAVE_RETRY_MS + 1);
  const during = await h.account.lease();
  assert.notEqual(during.authorize("https://api.github.com/graphql"), "tok_bob");
  await settle();

  await assert.rejects(h.account.lease(), SignedOutError);
  assert.equal(reasonOf(h.account), "mismatch");
  assert.equal(oldLease.authorize("https://api.github.com/graphql"), null);
  assert.equal(during.authorize("https://api.github.com/graphql"), null);
  assert.equal(h.fingerprints.get(fingerprint("tok_bob"))?.userId, "U_bob");
});

void test("clearing an identity's label persists no label", async () => {
  const h = identityHarness({
    settings: activeFirst({ ...tokenIdentity("alice"), label: "Work" }),
    seed: (f) => {
      f.secrets.data.set("github.com:U_alice", "tok_alice");
      f.know("tok_alice", "alice");
    },
  });
  await h.account.ready;

  assert.equal(await h.account.updateIdentityProfile("U_alice", { label: null }), true);
  const entry = h.settings.get().identities?.find((i) => i.userId === "U_alice");
  assert.equal(entry?.label, undefined);
  assert.equal(entry !== undefined && "label" in entry, false);
});

// ── Removal decides on the settings as they are when it runs ──

const aliceAndBob = () =>
  identityHarness({
    settings: activeFirst(tokenIdentity("alice"), tokenIdentity("bob")),
    seed: (f) => {
      f.secrets.data.set("github.com:U_alice", "tok_alice");
      f.secrets.data.set("github.com:U_bob", "tok_bob_old");
      f.know("tok_alice", "alice");
      f.viewers.set("tok_alice", viewerOf("alice"));
      f.viewers.set("tok_bob", viewerOf("bob"));
    },
  });

void test("a removal queued behind an activation of the same user is refused, and the activation stands", async () => {
  const h = aliceAndBob();
  await h.account.ready;
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const set = h.secrets.set.bind(h.secrets);
  h.secrets.set = async (name, value) => {
    writing.resolve();
    await release.promise;
    await set(name, value);
  };

  const activation = h.account.activate("token", "tok_bob");
  await writing.promise; // bob's credential is being written inside the step queue
  const removal = h.account.removeIdentity("U_bob"); // bob is not active yet
  await settle();
  release.resolve();
  await activation;

  await assert.rejects(removal, AccountChangedError);
  const saved = h.settings.get();
  assert.equal(saved.activeUserId, "U_bob");
  assert.ok(saved.identities?.some((i) => i.userId === "U_bob"));
  assert.equal(h.secrets.data.get("github.com:U_bob"), "tok_bob");
  const state = h.account.state();
  assert.equal(state.kind === "signed-in" ? state.principal.userId : null, "U_bob");
});

/** Another purr process sharing `h`'s settings and keychain; GitHub answers `login` for any token. */
const otherProcess = async (h: IdentityHarness, login: string): Promise<Account> => {
  const other = createAccount({
    host: "github.com",
    readGhToken: async () => null,
    fetchViewer: async () => viewerOf(login),
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000_000,
    settings: h.settings,
    secrets: h.secrets,
  });
  await other.ready;
  return other;
};

const aliceAlone = () =>
  identityHarness({
    settings: activeFirst({ ...tokenIdentity("alice"), credentialAt: "first" }),
    seed: (f) => {
      f.secrets.data.set("github.com:U_alice", "tok_alice");
      f.know("tok_alice", "alice");
      f.viewers.set("tok_alice", viewerOf("alice"));
      f.viewers.set("tok_alice_new", viewerOf("alice"));
    },
  });

void test("a rejected default account follows a sign-in of the same identity another process saved, and never rereads an unchanged one", async () => {
  const h = aliceAlone();
  await h.account.ready;
  await h.account.reportUnauthorized(await h.account.lease(), fingerprint("tok_alice"));
  assert.equal(reasonOf(h.account), "rejected");
  const reads: string[] = [];
  const get = h.secrets.get.bind(h.secrets);
  h.secrets.get = async (name) => {
    reads.push(name);
    return await get(name);
  };
  await assert.rejects(h.account.lease(), SignedOutError);
  assert.deepEqual(reads, [], "the unchanged refused credential is not read again");

  const other = await otherProcess(h, "alice");
  await other.activate("token", "tok_alice_new");

  const lease = await h.account.lease();
  assert.equal(lease.authorize(API), "tok_alice_new");
  assert.equal(h.account.state().kind, "signed-in");
});

void test("a signed-in default account follows a new sign-in of the same identity another process saved", async () => {
  const h = aliceAlone();
  await h.account.ready;
  assert.equal((await h.account.lease()).authorize(API), "tok_alice");

  const other = await otherProcess(h, "alice");
  await other.activate("token", "tok_alice_new");

  assert.equal((await h.account.lease()).authorize(API), "tok_alice_new");
  const state = h.account.state();
  assert.equal(state.kind === "signed-in" && state.principal.userId, "U_alice");
});

void test("a default account's own sign-in is not taken for a change made elsewhere", async () => {
  const h = aliceAlone();
  await h.account.ready;
  await h.account.activate("token", "tok_alice_new");
  const generation = h.account.generation();

  assert.equal((await h.account.lease()).authorize(API), "tok_alice_new");
  assert.equal(h.account.generation(), generation);
});

/** Runs `then` once, as soon as the next critical section under `h`'s keychain lock ends. */
const afterNextSection = (h: IdentityHarness, then: () => Promise<unknown>): void => {
  let armed = true;
  const exclusive = h.secrets.exclusive.bind(h.secrets);
  h.secrets.exclusive = async <T>(fn: () => Promise<T>): Promise<T> => {
    const result = await exclusive(fn);
    if (armed) {
      armed = false;
      await then();
    }
    return result;
  };
};

void test("removing a non-active identity keeps the credential another process saved for it right after", async () => {
  const h = aliceAndBob();
  await h.account.ready;
  const other = await otherProcess(h, "bob");
  afterNextSection(h, () => other.activate("token", "tok_bob_new"));

  await h.account.removeIdentity("U_bob");

  assert.equal(h.secrets.data.get("github.com:U_bob"), "tok_bob_new");
  assert.equal(h.settings.get().activeUserId, "U_bob");
});

void test("removing the active identity keeps the credential another process saved for it right after", async () => {
  const h = aliceAndBob();
  await h.account.ready;
  const other = await otherProcess(h, "alice");
  afterNextSection(h, () => other.activate("token", "tok_alice_new"));

  await h.account.removeIdentity("U_alice");

  assert.equal(h.secrets.data.get("github.com:U_alice"), "tok_alice_new");
  assert.ok(h.settings.get().identities?.some((i) => i.userId === "U_alice"));
});
