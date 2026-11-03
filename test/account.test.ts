import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import {
  createAccount,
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
import { readGhToken } from "../src/account/ghSource.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";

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
  assert.equal(lease.writable, true);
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
  assert.equal(recoveredLease.writable, true);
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

void test("after ttlMs, lease() re-reads gh; new token for different viewer → onChange with different userId, old lease isCurrent false", async () => {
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

  // After TTL, lease() re-reads gh token lazily
  clock += 60_000; // now > 60s elapsed
  const leaseAfterTtl = await account.lease();
  assert.equal(leaseAfterTtl.principal?.userId, "U_bob");
  assert.equal(account.isCurrent(initialLease), false, "initial lease must no longer be current");
  assert.equal(account.isCurrent(leaseAfterTtl), true);

  assert.equal(changes.length, 1);
  const change1 = changes[0];
  assert.ok(change1);
  assert.equal(change1.previous?.userId, "U_alice");
  assert.equal(change1.next?.userId, "U_bob");
  assert.notEqual(change1.previous?.userId, change1.next?.userId);
});

void test("same viewer, new token → onChange with equal userId (rotation)", async () => {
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
  assert.equal(account.isCurrent(lease1), false);
  assert.equal(account.isCurrent(lease2), true);

  assert.equal(changes.length, 1);
  const rotChange = changes[0];
  assert.ok(rotChange);
  assert.equal(rotChange.previous?.userId, "U_alice");
  assert.equal(rotChange.next?.userId, "U_alice");
  assert.equal(rotChange.previous?.userId, rotChange.next?.userId);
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

void test("signed-in → unverified emits onChange(next: null); pending whenWritable rejects with SignedOutError on sign-out", async () => {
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
  void account.lease().catch(() => {});

  // Wait for fetchViewer to be called
  await viewerCalledPromise;

  assert.equal(changes.length, 1);
  const ch = changes[0];
  assert.ok(ch);
  assert.equal(ch.previous?.userId, "U_init");
  assert.equal(ch.next, null);

  // Register whenWritable waiter while unverified
  let writableError: unknown = null;
  void account.whenWritable().catch((err: unknown) => {
    writableError = err;
  });

  // Verification rejects with 401 -> sign-out
  assert.ok(fetchReject);
  const rejectFn = fetchReject as (err: unknown) => void;
  rejectFn({ status: 401 });
  await new Promise((r) => setImmediate(r));

  assert.ok(writableError instanceof SignedOutError);
});

void test("remember rejected token fingerprint; don't re-verify rejected token on TTL until it changes", async () => {
  const store = createInMemoryFingerprintStore();
  const token = "gho_rejected_token";
  let clock = 1_000;
  let viewerCalls = 0;

  const account = createAccount({
    host: "github.com",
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

void test("A → 401 rejected; switch to known B → signed-in B; switch back to A → signed-out(rejected), isCurrent(oldB) false, lease() rejects SignedOutError", async () => {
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

  // Switch back to previously rejected token A
  currentGh = "gho_token_A";
  clock += 61_000;

  await assert.rejects(async () => {
    await account.lease();
  }, SignedOutError);

  assert.deepEqual(account.state(), { kind: "signed-out", reason: "rejected" });
  assert.equal(account.isCurrent(leaseB), false, "old lease for B must no longer be current");
  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.previous?.userId, "U_B");
  assert.equal(changes[0]?.next, null);
});

void test("whenWritable() waiters registered before ready reject with SignedOutError when initial load ends signed-out", async () => {
  const store = createInMemoryFingerprintStore();
  const account = createAccount({
    host: "github.com",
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

void test("readGhToken parses stdout or returns null on failure", async (t) => {
  const dir = tmpDir(t, "purr-stub-gh-");
  const stubGh = join(dir, "gh");
  const script = `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "token" ] && [ "$3" = "--hostname" ] && [ "$4" = "valid.host" ]; then
  printf 'gho_stub_token_123\\n'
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

  const token = await readGhToken("valid.host");
  assert.equal(token, "gho_stub_token_123");

  const nullToken = await readGhToken("invalid.host");
  assert.equal(nullToken, null);
});

void test("lease() awaiting verification that is superseded by sign-out rejects immediately with SignedOutError", async () => {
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
  assert.equal(account.state().kind, "unverified");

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

void test("lease() awaiting verification that is superseded by token change rejects immediately with AccountChangedError", async () => {
  const store = createInMemoryFingerprintStore();
  let currentToken: string | null = "gho_token_1";
  let clock = 1_000;
  let fetchViewerStarted: (() => void) | null = null;
  const fetchViewerPromise = new Promise<void>((resolve) => {
    fetchViewerStarted = resolve;
  });

  store.set(fingerprint("gho_token_1"), { host: "github.com", userId: "U1", login: "user1" });
  store.set(fingerprint("gho_token_3"), { host: "github.com", userId: "U3", login: "user3" });

  const account = createAccount({
    host: "github.com",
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
  assert.equal(account.state().kind, "unverified");

  clock += 70_000;
  currentToken = "gho_token_3";

  const lease2 = await account.lease();
  assert.equal(account.state().kind, "signed-in");
  assert.equal(lease2.principal?.login, "user3");

  const err1 = await Promise.race([
    lease1Promise.catch((err: unknown) => err),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("timed out waiting for lease1")), 1000),
    ),
  ]);
  assert.ok(
    err1 instanceof AccountChangedError,
    `expected AccountChangedError, got: ${String(err1)}`,
  );
});

void test("signed-in(U1) → unverified(T2) → T2 rejected fires onChange with previous:null, next:null at rejection", async () => {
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

  // Switch to unknown token T2
  currentGh = "gho_unknown_switch";
  clock += 61_000;
  void account.lease().catch(() => {});
  await viewerCalledPromise;

  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.previous?.userId, "U_init");
  assert.equal(changes[0]?.next, null);
  assert.equal(changes[0]?.generation, 2);

  // Verification of T2 rejects with 401 -> transition to signed-out(rejected)
  assert.ok(fetchReject);
  const rejectFn = fetchReject as (err: unknown) => void;
  rejectFn({ status: 401 });
  await new Promise((r) => setImmediate(r));

  // Must fire onChange once with { previous: null, next: null, generation: 3 }
  // This notification allows server-level listeners (and budget.resetForGeneration) to reset caches.
  assert.equal(
    changes.length,
    2,
    "onChange must fire upon transition from unverified to signed-out(rejected)",
  );
  assert.equal(changes[1]?.previous, null);
  assert.equal(changes[1]?.next, null);
  assert.equal(changes[1]?.generation, 3);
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
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U", login: "u" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
    secrets: (() => {
      let chain: Promise<void> = Promise.resolve();
      return {
        kind: "keychain" as const,
        allowAgain() {},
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
