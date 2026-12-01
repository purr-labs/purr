import { test } from "node:test";
import assert from "node:assert/strict";
import {
  captureCurrency,
  classifyRemoteError,
  classifyReservationDenial,
  createCache,
  createDisposerScope,
  createPartitionedCache,
  createWeakCache,
  createWeakOwnerMemo,
  DisposedError,
  isAccountError,
  ownerOf,
  parseResetAtMs,
  registerAccountScoped,
  type Answer,
  type Cache,
  type CacheAccount,
  type DisposerScope,
  type Invalidation,
  type SessionOwner,
} from "../src/cache.ts";
import {
  AccountChangedError,
  createAccount,
  SignedOutError,
  type AccountScoped,
} from "../src/account/account.ts";
import { AccountNotWritableError } from "../src/githubTransport.ts";
import { RateLimitedError } from "../src/github.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";

interface CacheHarness<K> {
  readonly cache: Cache<K, string>;
  readonly key: (id: string | number) => K;
}

type HarnessFactory<K> = (
  policy: {
    name: string;
    invalidation: Invalidation;
    okTtlMs: number;
    failureTtlMs: number;
    maxEntries?: number;
  },
  deps: { account?: CacheAccount; scope: DisposerScope; now?: () => number },
) => CacheHarness<K>;

function createStrongHarness(
  policy: {
    name: string;
    invalidation: Invalidation;
    okTtlMs: number;
    failureTtlMs: number;
    maxEntries?: number;
  },
  deps: { account?: CacheAccount; scope: DisposerScope; now?: () => number },
): CacheHarness<string> {
  const p = {
    name: policy.name,
    invalidation: policy.invalidation,
    okTtlMs: policy.okTtlMs,
    failureTtlMs: policy.failureTtlMs,
    maxEntries: policy.maxEntries ?? 100,
  };
  const cache =
    p.invalidation.on === "generation" || p.invalidation.on === "shared"
      ? createCache<string, string>(
          { ...p, invalidation: { on: p.invalidation.on } },
          { account: deps.account!, scope: deps.scope, now: deps.now },
          (k) => k,
        )
      : createCache<string, string>(
          { ...p, invalidation: p.invalidation },
          { scope: deps.scope, now: deps.now },
          (k) => k,
        );
  return { cache, key: (id) => `k_${id}` };
}

function createWeakHarness(
  policy: {
    name: string;
    invalidation: Invalidation;
    okTtlMs: number;
    failureTtlMs: number;
  },
  deps: { account?: CacheAccount; scope: DisposerScope; now?: () => number },
): CacheHarness<object> {
  const keyObjects = new Map<string | number, object>();
  const cache =
    policy.invalidation.on === "generation" || policy.invalidation.on === "shared"
      ? createWeakCache<object, string>(
          { ...policy, invalidation: { on: policy.invalidation.on } },
          { account: deps.account!, scope: deps.scope, now: deps.now },
        )
      : createWeakCache<object, string>(
          { ...policy, invalidation: policy.invalidation },
          { scope: deps.scope, now: deps.now },
        );
  return {
    cache,
    key: (id) => {
      let obj = keyObjects.get(id);
      if (!obj) {
        obj = { id };
        keyObjects.set(id, obj);
      }
      return obj;
    },
  };
}

function createPartitionedHarness(
  policy: {
    name: string;
    invalidation: Invalidation;
    okTtlMs: number;
    failureTtlMs: number;
    maxEntries?: number;
  },
  deps: { account?: CacheAccount; scope: DisposerScope; now?: () => number },
): CacheHarness<string> {
  const owner = { id: "harness-owner" };
  const p = {
    name: policy.name,
    invalidation: policy.invalidation,
    okTtlMs: policy.okTtlMs,
    failureTtlMs: policy.failureTtlMs,
    maxEntries: policy.maxEntries ?? 100,
  };
  const partCache =
    p.invalidation.on === "generation" || p.invalidation.on === "shared"
      ? createPartitionedCache<object, string, string>(
          { ...p, invalidation: { on: p.invalidation.on } },
          { account: deps.account!, scope: deps.scope, now: deps.now },
          (k) => k,
        )
      : createPartitionedCache<object, string, string>(
          { ...p, invalidation: p.invalidation },
          { scope: deps.scope, now: deps.now },
          (k) => k,
        );
  const cache: Cache<string, string> = {
    peek: (k) => partCache.peek(owner, k),
    peekStale: (k) => partCache.peekStale(owner, k),
    get: (k, load) => partCache.get(owner, k, load),
    put: (k, val) => partCache.put(owner, k, val),
    delete: (k) => partCache.delete(owner, k),
    clear: () => partCache.clear(),
    dispose: () => partCache.dispose(),
  };
  return { cache, key: (id) => `k_${id}` };
}

// -----------------------------------------------------------------------------
// Shared behavioral suite (exercised on strong Map, WeakMap, and Partitioned backends)
// -----------------------------------------------------------------------------

async function runOkTtlTest<K>(harnessFactory: HarnessFactory<K>, namePrefix: string) {
  let currentTime = 1000;
  const now = () => currentTime;
  const scope = createDisposerScope();

  let gen = 1;
  const stubAccount: CacheAccount = {
    generation: () => gen,
    registerScoped: () => () => {},
  };

  let loadCount = 0;
  const { cache, key } = harnessFactory(
    {
      name: `test-ok-ttl-${namePrefix}`,
      invalidation: { on: "generation" },
      okTtlMs: 1000,
      failureTtlMs: 200,
      maxEntries: 10,
    },
    { account: stubAccount, scope, now },
  );

  const k = key("k");
  const slowLoad = async () => {
    loadCount++;
    currentTime += 500; // load takes 500ms
    return { kind: "ok" as const, value: "hello" };
  };

  const answer1 = await cache.get(k, slowLoad);
  assert.equal(answer1.value, "hello");
  assert.equal(answer1.kind, "ok");
  assert.equal(loadCount, 1);
  // Settled at currentTime = 1500. TTL is 1000ms -> expires at 2500.

  currentTime = 2499;
  const peekHit = cache.peek(k);
  assert.ok(peekHit);
  assert.equal(peekHit.value, "hello");

  const answerHit = await cache.get(k, async () => {
    loadCount++;
    return { kind: "ok" as const, value: "new" };
  });
  assert.equal(answerHit.value, "hello");
  assert.equal(loadCount, 1);

  // Past 2500: expires
  currentTime = 2500;
  assert.equal(cache.peek(k), undefined);

  const answerMiss = await cache.get(k, async () => {
    loadCount++;
    return { kind: "ok" as const, value: "reloaded" };
  });
  assert.equal(answerMiss.value, "reloaded");
  assert.equal(loadCount, 2);
}

void test("ok answers are kept for okTtlMs from settlement", () =>
  runOkTtlTest(createStrongHarness, "strong"));
void test("weak: ok answers are kept for okTtlMs from settlement", () =>
  runOkTtlTest(createWeakHarness, "weak"));
void test("partitioned: ok answers are kept for okTtlMs from settlement", () =>
  runOkTtlTest(createPartitionedHarness, "partitioned"));

async function runFailureTtlTest<K>(harnessFactory: HarnessFactory<K>, namePrefix: string) {
  let currentTime = 1000;
  const now = () => currentTime;
  const scope = createDisposerScope();

  let gen = 1;
  const stubAccount: CacheAccount = {
    generation: () => gen,
    registerScoped: () => () => {},
  };

  const { cache, key } = harnessFactory(
    {
      name: `test-failure-ttl-${namePrefix}`,
      invalidation: { on: "generation" },
      okTtlMs: 5000,
      failureTtlMs: 2000,
      maxEntries: 10,
    },
    { account: stubAccount, scope, now },
  );

  // 1. Failure with explicit retryAt
  const explicitRetryAt = 4500;
  const kExplicit = key("with-retry-at");
  const ansExplicit = await cache.get(kExplicit, async () => ({
    kind: "failure" as const,
    value: "fail-explicit",
    retryAt: explicitRetryAt,
  }));
  assert.equal(ansExplicit.value, "fail-explicit");
  assert.equal(ansExplicit.kind, "failure");
  assert.equal(ansExplicit.retryAt, explicitRetryAt);

  currentTime = 4499;
  assert.equal(cache.peek(kExplicit)?.value, "fail-explicit");
  currentTime = 4500;
  assert.equal(cache.peek(kExplicit), undefined);

  // 2. Failure with default retryAt (settledAt + failureTtlMs = 4500 + 2000 = 6500)
  const kDefault = key("with-default-retry");
  const ansDefault = await cache.get(kDefault, async () => ({
    kind: "failure" as const,
    value: "fail-default",
  }));
  assert.equal(ansDefault.value, "fail-default");
  assert.equal(ansDefault.kind, "failure");
  assert.equal(ansDefault.retryAt, 6500);

  currentTime = 6499;
  assert.equal(cache.peek(kDefault)?.value, "fail-default");
  currentTime = 6500;
  assert.equal(cache.peek(kDefault), undefined);
}

void test("failure answers keep until retryAt, else failureTtlMs; Answer.retryAt is the effective expiry", () =>
  runFailureTtlTest(createStrongHarness, "strong"));
void test("weak: failure answers keep until retryAt, else failureTtlMs; Answer.retryAt is the effective expiry", () =>
  runFailureTtlTest(createWeakHarness, "weak"));
void test("partitioned: failure answers keep until retryAt, else failureTtlMs; Answer.retryAt is the effective expiry", () =>
  runFailureTtlTest(createPartitionedHarness, "partitioned"));

async function runDetachedFailureTest<K>(harnessFactory: HarnessFactory<K>, namePrefix: string) {
  let now = 100;
  const scope = createDisposerScope();
  const { cache, key } = harnessFactory(
    {
      name: `detached-${namePrefix}`,
      invalidation: { on: "never", why: "test" },
      okTtlMs: 1000,
      failureTtlMs: 200,
      maxEntries: 10,
    },
    { scope, now: () => now },
  );

  const k = key("detached");
  let settle!: (x: { kind: "failure"; value: string }) => void;
  const p = cache.get(
    k,
    () =>
      new Promise((resolve) => {
        settle = resolve;
      }),
  );
  cache.clear();
  now = 300;
  settle({ kind: "failure", value: "retry" });
  const a = await p;
  assert.equal(a.isCurrent(), true);
  assert.equal(a.retryAt, 500);
  assert.equal(cache.peek(k), undefined);
}

void test("detached failure still returns effective retryAt even when not stored", () =>
  runDetachedFailureTest(createStrongHarness, "strong"));
void test("weak: detached failure still returns effective retryAt even when not stored", () =>
  runDetachedFailureTest(createWeakHarness, "weak"));
void test("partitioned: detached failure still returns effective retryAt even when not stored", () =>
  runDetachedFailureTest(createPartitionedHarness, "partitioned"));

async function runAccountAnswersAndRejectionsTest<K>(
  harnessFactory: HarnessFactory<K>,
  namePrefix: string,
) {
  const scope = createDisposerScope();
  let gen = 1;
  const stubAccount: CacheAccount = {
    generation: () => gen,
    registerScoped: () => () => {},
  };

  const { cache, key } = harnessFactory(
    {
      name: `test-account-kind-${namePrefix}`,
      invalidation: { on: "generation" },
      okTtlMs: 10000,
      failureTtlMs: 2000,
      maxEntries: 10,
    },
    { account: stubAccount, scope },
  );

  let loadCount = 0;
  const kAccount = key("acct");
  const a1 = await cache.get(kAccount, async () => {
    loadCount++;
    return { kind: "account" as const, value: "signed-out" };
  });

  assert.equal(a1.value, "signed-out");
  assert.equal(a1.kind, "account");
  assert.equal(a1.isCurrent(), true);
  assert.equal(loadCount, 1);

  // Must NOT be kept in cache: peek returns undefined
  assert.equal(cache.peek(kAccount), undefined);

  // Subsequent get must load again
  const a2 = await cache.get(kAccount, async () => {
    loadCount++;
    return { kind: "account" as const, value: "signed-out-again" };
  });
  assert.equal(a2.value, "signed-out-again");
  assert.equal(loadCount, 2);

  // Rejected loads must not be kept
  const kFail = key("throws");
  let throwCount = 0;
  await assert.rejects(
    () =>
      cache.get(kFail, async () => {
        throwCount++;
        throw new Error("network explosion");
      }),
    /network explosion/,
  );
  assert.equal(throwCount, 1);
  assert.equal(cache.peek(kFail), undefined);

  // Subsequent get retries the load
  const recovered = await cache.get(kFail, async () => {
    throwCount++;
    return { kind: "ok" as const, value: "recovered" };
  });
  assert.equal(recovered.value, "recovered");
  assert.equal(throwCount, 2);
}

void test("account answers and rejected loads are never kept", () =>
  runAccountAnswersAndRejectionsTest(createStrongHarness, "strong"));
void test("weak: account answers and rejected loads are never kept", () =>
  runAccountAnswersAndRejectionsTest(createWeakHarness, "weak"));
void test("partitioned: account answers and rejected loads are never kept", () =>
  runAccountAnswersAndRejectionsTest(createPartitionedHarness, "partitioned"));

async function runSingleFlightTest<K>(harnessFactory: HarnessFactory<K>, namePrefix: string) {
  const scope = createDisposerScope();
  let gen = 1;
  const stubAccount: CacheAccount = {
    generation: () => gen,
    registerScoped: () => () => {},
  };

  const { cache, key } = harnessFactory(
    {
      name: `test-single-flight-${namePrefix}`,
      invalidation: { on: "generation" },
      okTtlMs: 10000,
      failureTtlMs: 2000,
      maxEntries: 10,
    },
    { account: stubAccount, scope },
  );

  let loadCount = 0;
  let resolveLoad!: (val: { kind: "ok"; value: string }) => void;
  const deferred = new Promise<{ kind: "ok"; value: string }>((res) => {
    resolveLoad = res;
  });

  const k = key("concurrent-key");
  const p1 = cache.get(k, async () => {
    loadCount++;
    return await deferred;
  });

  const p2 = cache.get(k, async () => {
    loadCount++;
    return await deferred;
  });

  const p3 = cache.get(k, async () => {
    loadCount++;
    return await deferred;
  });

  assert.equal(loadCount, 1);

  resolveLoad({ kind: "ok", value: "single-shared-result" });

  const [ans1, ans2, ans3] = await Promise.all([p1, p2, p3]);

  assert.equal(ans1.value, "single-shared-result");
  assert.equal(ans2.value, "single-shared-result");
  assert.equal(ans3.value, "single-shared-result");
  assert.equal(loadCount, 1);
}

void test("single-flight: concurrent gets share one load", () =>
  runSingleFlightTest(createStrongHarness, "strong"));
void test("weak: single-flight: concurrent gets share one load", () =>
  runSingleFlightTest(createWeakHarness, "weak"));
void test("partitioned: single-flight: concurrent gets share one load", () =>
  runSingleFlightTest(createPartitionedHarness, "partitioned"));

async function runReentrantJoinTest<K>(harnessFactory: HarnessFactory<K>, namePrefix: string) {
  const scope = createDisposerScope();
  const { cache, key } = harnessFactory(
    {
      name: `test-reentrant-${namePrefix}`,
      invalidation: { on: "never", why: "reentrancy test" },
      okTtlMs: 1000,
      failureTtlMs: 200,
      maxEntries: 10,
    },
    { scope },
  );

  const k = key("reentry");
  let joined: Promise<Answer<string>> | undefined;
  let loads = 0;
  const outer = await cache.get(k, () => {
    loads++;
    joined = cache.get(k, async () => {
      loads++;
      return { kind: "ok", value: "wrong" };
    });
    return Promise.resolve({ kind: "ok", value: "correct" });
  });

  assert.equal(loads, 1);
  assert.equal(outer.value, "correct");
  assert.equal((await joined)?.value, "correct");
}

void test("single-flight: loader-triggered reentrant join gets the same answer", () =>
  runReentrantJoinTest(createStrongHarness, "strong"));
void test("weak: single-flight: loader-triggered reentrant join gets the same answer", () =>
  runReentrantJoinTest(createWeakHarness, "weak"));
void test("partitioned: single-flight: loader-triggered reentrant join gets the same answer", () =>
  runReentrantJoinTest(createPartitionedHarness, "partitioned"));

async function runLazyValidityTest<K>(harnessFactory: HarnessFactory<K>, namePrefix: string) {
  const scope = createDisposerScope();
  let currentGen = 10;
  const stubAccount: CacheAccount = {
    generation: () => currentGen,
    registerScoped: () => () => {},
  };

  let loadCount = 0;
  const { cache, key } = harnessFactory(
    {
      name: `test-lazy-validity-${namePrefix}`,
      invalidation: { on: "generation" },
      okTtlMs: 60000,
      failureTtlMs: 5000,
      maxEntries: 10,
    },
    { account: stubAccount, scope },
  );

  const k = key("k");
  const a1 = await cache.get(k, async () => {
    loadCount++;
    return { kind: "ok" as const, value: "v10" };
  });
  assert.equal(a1.value, "v10");
  assert.equal(a1.isCurrent(), true);
  assert.equal(loadCount, 1);
  assert.equal(cache.peek(k)?.value, "v10");

  // Advance generation on the stub WITHOUT calling any reset
  currentGen = 11;

  // peek must lazily miss
  assert.equal(cache.peek(k), undefined);

  // get must reload under generation 11
  const a2 = await cache.get(k, async () => {
    loadCount++;
    return { kind: "ok" as const, value: "v11" };
  });
  assert.equal(a2.value, "v11");
  assert.equal(a2.isCurrent(), true);
  assert.equal(loadCount, 2);

  // a1's isCurrent() must now be false
  assert.equal(a1.isCurrent(), false);
  // a2's isCurrent() is true
  assert.equal(a2.isCurrent(), true);
}

void test("lazy validity (controlled stub): an entry from an older generation misses on get and peek although no reset ran", () =>
  runLazyValidityTest(createStrongHarness, "strong"));
void test("weak: lazy validity (controlled stub): an entry from an older generation misses on get and peek although no reset ran", () =>
  runLazyValidityTest(createWeakHarness, "weak"));
void test("partitioned: lazy validity (controlled stub): an entry from an older generation misses on get and peek although no reset ran", () =>
  runLazyValidityTest(createPartitionedHarness, "partitioned"));

async function runFenceTest<K>(harnessFactory: HarnessFactory<K>, namePrefix: string) {
  const scope = createDisposerScope();
  let currentGen = 1;
  const stubAccount: CacheAccount = {
    generation: () => currentGen,
    registerScoped: () => () => {},
  };

  const { cache, key } = harnessFactory(
    {
      name: `test-fence-${namePrefix}`,
      invalidation: { on: "generation" },
      okTtlMs: 60000,
      failureTtlMs: 5000,
      maxEntries: 10,
    },
    { account: stubAccount, scope },
  );

  let resolve1!: (val: { kind: "ok"; value: string }) => void;
  const def1 = new Promise<{ kind: "ok"; value: string }>((r) => {
    resolve1 = r;
  });

  const k = key("k");
  // Caller 1 starts load under generation 1
  const p1 = cache.get(k, async () => await def1);

  // Generation changes to 2 while load 1 is in flight
  currentGen = 2;

  // Caller 2 arrives AFTER generation change: must start a NEW load, not join caller 1
  let load2Count = 0;
  const p2 = cache.get(k, async () => {
    load2Count++;
    return { kind: "ok" as const, value: "gen2-val" };
  });

  const a2 = await p2;
  assert.equal(a2.value, "gen2-val");
  assert.equal(a2.isCurrent(), true);
  assert.equal(load2Count, 1);

  // Now settle Caller 1's load
  resolve1({ kind: "ok", value: "gen1-val" });
  const a1 = await p1;

  // Caller 1 receives its answer, but isCurrent() is false and it did not overwrite Caller 2's entry
  assert.equal(a1.value, "gen1-val");
  assert.equal(a1.isCurrent(), false);

  // Cache stores gen2-val, not gen1-val
  assert.equal(cache.peek(k)?.value, "gen2-val");

  // Also test fence when no intervening load happened:
  let resolveAlone!: (val: { kind: "ok"; value: string }) => void;
  const defAlone = new Promise<{ kind: "ok"; value: string }>((r) => {
    resolveAlone = r;
  });
  const kAlone = key("alone");
  const pAlone = cache.get(kAlone, async () => await defAlone);
  currentGen = 3;
  resolveAlone({ kind: "ok", value: "alone-val" });
  const aAlone = await pAlone;
  assert.equal(aAlone.isCurrent(), false);

  // Must not be stored: even if generation is restored to startGen (2), it must be gone
  currentGen = 2;
  assert.equal(
    cache.peek(kAlone),
    undefined,
    "entry settling under different generation must not be stored",
  );
}

void test("fence (controlled stub): a load settling after a generation change is not stored, its isCurrent() is false, and a caller after the change starts a new load", () =>
  runFenceTest(createStrongHarness, "strong"));
void test("weak: fence (controlled stub): a load settling after a generation change is not stored, its isCurrent() is false, and a caller after the change starts a new load", () =>
  runFenceTest(createWeakHarness, "weak"));
void test("partitioned: fence (controlled stub): a load settling after a generation change is not stored, its isCurrent() is false, and a caller after the change starts a new load", () =>
  runFenceTest(createPartitionedHarness, "partitioned"));

async function runIsCurrentTurnsFalseTest<K>(
  harnessFactory: HarnessFactory<K>,
  namePrefix: string,
) {
  const scope = createDisposerScope();
  let gen = 1;
  const stubAccount: CacheAccount = {
    generation: () => gen,
    registerScoped: () => () => {},
  };

  const { cache, key } = harnessFactory(
    {
      name: `test-is-current-${namePrefix}`,
      invalidation: { on: "generation" },
      okTtlMs: 10000,
      failureTtlMs: 2000,
      maxEntries: 10,
    },
    { account: stubAccount, scope },
  );

  const k = key("k");
  const a = await cache.get(k, async () => ({ kind: "ok" as const, value: "initial" }));
  assert.equal(a.isCurrent(), true);

  // Still generation 1: isCurrent is true
  assert.equal(a.isCurrent(), true);

  // Generation changes to 2: isCurrent turns false
  gen = 2;
  assert.equal(a.isCurrent(), false);
}

void test("isCurrent() turns false when the generation changes after the answer settled", () =>
  runIsCurrentTurnsFalseTest(createStrongHarness, "strong"));
void test("weak: isCurrent() turns false when the generation changes after the answer settled", () =>
  runIsCurrentTurnsFalseTest(createWeakHarness, "weak"));
void test("partitioned: isCurrent() turns false when the generation changes after the answer settled", () =>
  runIsCurrentTurnsFalseTest(createPartitionedHarness, "partitioned"));

async function runFlightFencingTest<K>(harnessFactory: HarnessFactory<K>, namePrefix: string) {
  const scope = createDisposerScope();
  let gen = 1;
  const stubAccount: CacheAccount = {
    generation: () => gen,
    registerScoped: () => () => {},
  };

  const { cache, key } = harnessFactory(
    {
      name: `test-flight-fencing-${namePrefix}`,
      invalidation: { on: "generation" },
      okTtlMs: 60000,
      failureTtlMs: 5000,
      maxEntries: 10,
    },
    { account: stubAccount, scope },
  );

  // 1. Delete during flight
  let resolveOld!: (val: { kind: "ok"; value: string }) => void;
  const defOld = new Promise<{ kind: "ok"; value: string }>((r) => {
    resolveOld = r;
  });

  const kDel = key("del-test");
  const pOld = cache.get(kDel, async () => await defOld);

  // Delete the key while load is in flight
  cache.delete(kDel);

  // Another load starts and finishes for the same key
  const aNew = await cache.get(kDel, async () => ({ kind: "ok" as const, value: "vNew" }));
  assert.equal(aNew.value, "vNew");
  assert.equal(cache.peek(kDel)?.value, "vNew");

  // Old load resolves now: it must NOT overwrite vNew
  resolveOld({ kind: "ok", value: "vOld" });
  const aOld = await pOld;
  assert.equal(aOld.value, "vOld");
  assert.equal(cache.peek(kDel)?.value, "vNew");

  // 2. Clear during flight
  let resolveClearOld!: (val: { kind: "ok"; value: string }) => void;
  const defClearOld = new Promise<{ kind: "ok"; value: string }>((r) => {
    resolveClearOld = r;
  });
  const kClear = key("clear-test");
  const pClearOld = cache.get(kClear, async () => await defClearOld);

  cache.clear();

  resolveClearOld({ kind: "ok", value: "vClearOld" });
  const aClearOld = await pClearOld;
  assert.equal(aClearOld.value, "vClearOld");
  // Old load must NOT have been stored in the cleared cache
  assert.equal(cache.peek(kClear), undefined);

  // 3. Old load that rejects after replacement
  let rejectOld!: (err: Error) => void;
  const defRejOld = new Promise<{ kind: "ok"; value: string }>((_, rej) => {
    rejectOld = rej;
  });
  const kRej = key("rej-test");
  const pRejOld = cache.get(kRej, async () => await defRejOld);

  cache.delete(kRej);
  await cache.get(kRej, async () => ({ kind: "ok" as const, value: "vNew" }));
  assert.equal(cache.peek(kRej)?.value, "vNew");

  rejectOld(new Error("old load exploded"));
  await assert.rejects(() => pRejOld, /old load exploded/);

  // The rejection of the old load must NOT delete the newer entry
  assert.equal(cache.peek(kRej)?.value, "vNew");
}

void test("delete during flight: the old load cannot remove or replace the newer entry", () =>
  runFlightFencingTest(createStrongHarness, "strong"));
void test("weak: delete during flight: the old load cannot remove or replace the newer entry", () =>
  runFlightFencingTest(createWeakHarness, "weak"));
void test("partitioned: delete during flight: the old load cannot remove or replace the newer entry", () =>
  runFlightFencingTest(createPartitionedHarness, "partitioned"));

async function runDisposalAndClearTest<K>(harnessFactory: HarnessFactory<K>, namePrefix: string) {
  const scope = createDisposerScope();
  let gen = 1;
  const registeredEntries = new Set<AccountScoped>();
  const instrumentedAccount: CacheAccount = {
    generation: () => gen,
    registerScoped(entry) {
      registeredEntries.add(entry);
      return () => {
        registeredEntries.delete(entry);
      };
    },
  };

  const { cache, key } = harnessFactory(
    {
      name: `test-disposal-${namePrefix}`,
      invalidation: { on: "generation" },
      okTtlMs: 10000,
      failureTtlMs: 2000,
    },
    { account: instrumentedAccount, scope },
  );

  assert.equal(registeredEntries.size, 1, `${namePrefix} registers with account on creation`);
  const scoped = Array.from(registeredEntries)[0]!;

  const k1 = key("disp1");
  const a1 = await cache.get(k1, async () => ({ kind: "ok" as const, value: "v1" }));
  assert.equal(a1.value, "v1");
  assert.equal(cache.peek(k1)?.value, "v1");

  // Reset through registered account entry clears storage
  scoped.reset(2);
  assert.equal(cache.peek(k1), undefined, `${namePrefix} reset clears storage`);

  // Repopulate
  await cache.get(k1, async () => ({ kind: "ok" as const, value: "v2" }));
  assert.equal(cache.peek(k1)?.value, "v2");

  // clear() clears storage directly
  cache.clear();
  assert.equal(cache.peek(k1), undefined, `${namePrefix} clear() clears storage`);

  // Repopulate again
  await cache.get(k1, async () => ({ kind: "ok" as const, value: "v3" }));
  assert.equal(cache.peek(k1)?.value, "v3");

  // dispose() unregisters from account
  cache.dispose();
  assert.equal(registeredEntries.size, 0, `${namePrefix} unregisters from account on dispose`);

  // Repeated dispose() is idempotent
  cache.dispose();
  assert.equal(registeredEntries.size, 0, `${namePrefix} repeated dispose() is idempotent`);

  // peek() returns undefined after dispose
  assert.equal(cache.peek(k1), undefined, `${namePrefix} peek() after dispose returns undefined`);

  // get() rejects after dispose
  await assert.rejects(
    () => cache.get(k1, async () => ({ kind: "ok" as const, value: "v4" })),
    /disposed/,
    `${namePrefix} get() after dispose rejects`,
  );
}

void test("disposal and clear: register, reset, clear, dispose unregisters, peek undefined, get rejects", () =>
  runDisposalAndClearTest(createStrongHarness, "strong"));
void test("weak: disposal and clear: register, reset, clear, dispose unregisters, peek undefined, get rejects", () =>
  runDisposalAndClearTest(createWeakHarness, "weak"));
void test("partitioned: disposal and clear: register, reset, clear, dispose unregisters, peek undefined, get rejects", () =>
  runDisposalAndClearTest(createPartitionedHarness, "partitioned"));

// -----------------------------------------------------------------------------
// Eviction and maxEntries tests (Map-backed Strong Cache only)
// -----------------------------------------------------------------------------

void test("eviction: maxEntries evicts the oldest settled entry; in-flight loads are not evicted", async () => {
  const scope = createDisposerScope();
  const stubAccount: CacheAccount = {
    generation: () => 1,
    registerScoped: () => () => {},
  };

  const cache = createCache<string, string>(
    {
      name: "test-eviction",
      invalidation: { on: "generation" },
      okTtlMs: 10000,
      failureTtlMs: 2000,
      maxEntries: 2,
    },
    { account: stubAccount, scope },
    (k) => k,
  );

  await cache.get("k1", async () => ({ kind: "ok" as const, value: "v1" }));
  await cache.get("k2", async () => ({ kind: "ok" as const, value: "v2" }));

  assert.equal(cache.peek("k1")?.value, "v1");
  assert.equal(cache.peek("k2")?.value, "v2");

  // Load 3 starts and is in flight (deferred)
  let resolve3!: (val: { kind: "ok"; value: string }) => void;
  const deferred3 = new Promise<{ kind: "ok"; value: string }>((res) => {
    resolve3 = res;
  });

  const p3 = cache.get("k3", async () => await deferred3);

  // Neither k1 nor k2 is evicted while k3 is in flight
  assert.equal(cache.peek("k1")?.value, "v1");
  assert.equal(cache.peek("k2")?.value, "v2");

  // When k3 settles, the oldest settled entry (k1) is evicted
  resolve3({ kind: "ok", value: "v3" });
  await p3;

  assert.equal(cache.peek("k1"), undefined);
  assert.equal(cache.peek("k2")?.value, "v2");
  assert.equal(cache.peek("k3")?.value, "v3");
});

void test("eviction while an older load is in flight: in-flight load is not evicted and new caller joins it", async () => {
  const scope = createDisposerScope();
  const cache = createCache<string, string>(
    {
      name: "eviction-inflight-join",
      invalidation: { on: "never", why: "test" },
      okTtlMs: 60000,
      failureTtlMs: 10000,
      maxEntries: 2,
    },
    { scope },
    (k) => k,
  );

  // 1. Start an old load that remains blocked in flight
  let resolveOld!: (val: { kind: "ok"; value: string }) => void;
  const defOld = new Promise<{ kind: "ok"; value: string }>((r) => {
    resolveOld = r;
  });
  let oldLoadCount = 0;
  const pOld1 = cache.get("kOld", async () => {
    oldLoadCount++;
    return await defOld;
  });
  assert.equal(oldLoadCount, 1);

  // 2. Settle 3 newer keys: k2, k3, k4.
  // Capacity is 2. When k3 settles, settledKeys = [k2, k3].
  // When k4 settles, settledKeys = [k2, k3, k4] -> exceeds 2 -> k2 evicted!
  await cache.get("k2", async () => ({ kind: "ok" as const, value: "v2" }));
  await cache.get("k3", async () => ({ kind: "ok" as const, value: "v3" }));
  await cache.get("k4", async () => ({ kind: "ok" as const, value: "v4" }));

  assert.equal(cache.peek("k2"), undefined, "k2 was evicted");
  assert.equal(cache.peek("k3")?.value, "v3");
  assert.equal(cache.peek("k4")?.value, "v4");

  // 3. kOld is STILL in flight. A second caller requests kOld:
  // It must JOIN the existing in-flight load, NOT start a new one!
  let secondCallerRan = false;
  const pOld2 = cache.get("kOld", async () => {
    secondCallerRan = true;
    return { kind: "ok" as const, value: "wrong-reloaded" };
  });

  assert.equal(secondCallerRan, false, "must join existing in-flight load, not load again");
  assert.equal(oldLoadCount, 1);

  // 4. Resolve the blocked load
  resolveOld({ kind: "ok", value: "vOld" });
  const [ans1, ans2] = await Promise.all([pOld1, pOld2]);
  assert.equal(ans1.value, "vOld");
  assert.equal(ans2.value, "vOld");

  // When kOld settled, settled count became 3 (k3, k4, kOld) -> exceeds 2 -> oldest settled (k3) evicted!
  assert.equal(cache.peek("k3"), undefined, "k3 was evicted on kOld settlement");
  assert.equal(cache.peek("k4")?.value, "v4");
  assert.equal(cache.peek("kOld")?.value, "vOld");
});

class CountingMap<K, V> extends Map<K, V> {
  traversals = 0;

  override values(): MapIterator<V> {
    this.traversals++;
    return super.values();
  }

  override entries(): MapIterator<[K, V]> {
    this.traversals++;
    return super.entries();
  }

  override keys(): MapIterator<K> {
    this.traversals++;
    return super.keys();
  }

  override [Symbol.iterator](): MapIterator<[K, V]> {
    this.traversals++;
    return super[Symbol.iterator]();
  }

  override forEach(
    callbackfn: (value: V, key: K, map: Map<K, V>) => void,
    thisArg?: unknown,
  ): void {
    this.traversals++;
    super.forEach(callbackfn, thisArg);
  }
}

void test("settlement and eviction do not perform quadratic scans over entries", async () => {
  const scope = createDisposerScope();
  let countingMap: CountingMap<string, unknown> | undefined;
  const cache = createCache<string, string>(
    {
      name: "perf-test",
      invalidation: { on: "never", why: "perf" },
      okTtlMs: 60000,
      failureTtlMs: 10000,
      maxEntries: 5000,
    },
    {
      scope,
      makeMap: <MK, MV>() => {
        const m = new CountingMap<MK, MV>();
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- capture typed map instance for test assertion
        countingMap = m as unknown as CountingMap<string, unknown>;
        return m;
      },
    },
    (k) => k,
  );

  const startCpu = process.cpuUsage();
  for (let i = 0; i < 7500; i++) {
    await cache.get(`k${i}`, async () => ({ kind: "ok" as const, value: `v${i}` }));
  }
  const cpuDiff = process.cpuUsage(startCpu);
  const totalCpuMs = (cpuDiff.user + cpuDiff.system) / 1000;

  // 1. Structural check: entries Map must never be scanned/iterated during settlement
  assert.ok(countingMap !== undefined);
  assert.equal(
    countingMap.traversals,
    0,
    `expected 0 traversals over entries Map during settlement, got ${countingMap.traversals}`,
  );

  // 2. Calibrated CPU budget check across the full 7,500 fills:
  // 7,500 O(1) operations take ~25-35ms in Bun; quadratic scans take >110ms.
  assert.ok(
    totalCpuMs < 75,
    `full 7,500 fills exceeded CPU budget: ${totalCpuMs.toFixed(2)}ms (expected < 75ms)`,
  );
});

void test("strong cache: serialized key is captured for the life of a load, including TTL", async () => {
  let now = 0;
  const scope = createDisposerScope();
  const c = createCache<{ id: string }, string>(
    {
      name: "mutated-key",
      invalidation: { on: "never", why: "test" },
      okTtlMs: 10,
      failureTtlMs: 0,
      maxEntries: 2,
    },
    { scope, now: () => now },
    (k) => k.id,
  );

  const input = { id: "a" };
  let resolve!: (v: { kind: "ok"; value: string }) => void;
  const p = c.get(
    input,
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  // Mutate the input object while load is in flight:
  input.id = "b";
  resolve({ kind: "ok", value: "old" });
  const oldAns = await p;
  assert.equal(oldAns.value, "old");

  // Advance time past TTL: subsequent get({ id: "a" }) must reload and not serve stale answer
  now = 100;
  let loaded = false;
  const answer = await c.get({ id: "a" }, async () => {
    loaded = true;
    return { kind: "ok", value: "fresh" };
  });
  assert.equal(
    loaded,
    true,
    "expired entry must reload even if key object was mutated during initial flight",
  );
  assert.equal(answer.value, "fresh");
});

for (const weak of [false, true]) {
  void test(`${weak ? "weak" : "strong"}: throwing clock at settlement rejects get, cleans up in-flight entry, and subsequent get reloads`, async () => {
    let clockShouldThrow = true;
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (err: unknown) => {
      unhandledRejections.push(err);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const scope = createDisposerScope();
      const policy = {
        name: "clock-throw-test",
        invalidation: { on: "never" as const, why: "test" },
        okTtlMs: 1000,
        failureTtlMs: 200,
        maxEntries: 10,
      };
      const options = {
        scope,
        now: () => {
          if (clockShouldThrow) {
            throw new Error("clock failed during settlement");
          }
          return 1000;
        },
      };

      const c = weak
        ? createWeakCache<object, string>(policy, options)
        : createCache<object, string>(policy, options, () => "k");

      const key = {};
      let loadCount = 0;

      // 1. Get rejects when clock throws at settlement
      await assert.rejects(
        () =>
          c.get(key, async () => {
            loadCount++;
            return { kind: "ok", value: "v1" };
          }),
        /clock failed during settlement/,
      );
      assert.equal(loadCount, 1);

      // 2. Leaves no in-flight entry in storage
      assert.equal(c.peek(key), undefined);

      // 3. No unhandled rejections occurred
      assert.deepEqual(unhandledRejections, []);

      // 4. Later get reloads after dependency recovers
      clockShouldThrow = false;
      const recovered = await c.get(key, async () => {
        loadCount++;
        return { kind: "ok", value: "v2" };
      });
      assert.equal(recovered.value, "v2");
      assert.equal(loadCount, 2);
      assert.equal(c.peek(key)?.value, "v2");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
}

void test("construction: maxEntries validation rejects negative, NaN, non-integer and non-numbers", () => {
  const scope = createDisposerScope();
  const invalidCaps: unknown[] = [-1, -100, -Infinity, NaN, 1.5, 0.5, "10", undefined, null];

  for (const cap of invalidCaps) {
    assert.throws(
      () =>
        createCache(
          {
            name: "test-invalid-cap",
            invalidation: { on: "never", why: "test" },
            okTtlMs: 1000,
            failureTtlMs: 200,
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- testing runtime type validation of invalid inputs
            maxEntries: cap as number,
          },
          { scope },
          (k: string) => k,
        ),
      { name: "TypeError" },
      `expected maxEntries: ${String(cap)} to throw TypeError`,
    );
  }

  // Allowed: 0 and Infinity
  assert.doesNotThrow(() =>
    createCache(
      {
        name: "test-zero-cap",
        invalidation: { on: "never", why: "test" },
        okTtlMs: 1000,
        failureTtlMs: 200,
        maxEntries: 0,
      },
      { scope },
      (k: string) => k,
    ),
  );

  assert.doesNotThrow(() =>
    createCache(
      {
        name: "test-infinity-cap",
        invalidation: { on: "never", why: "test" },
        okTtlMs: 1000,
        failureTtlMs: 200,
        maxEntries: Infinity,
      },
      { scope },
      (k: string) => k,
    ),
  );
});

void test("eviction: maxEntries = 0 evicts settled entries immediately while returning the answer", async () => {
  const scope = createDisposerScope();
  const cache = createCache<string, string>(
    {
      name: "test-zero-evict",
      invalidation: { on: "never", why: "test" },
      okTtlMs: 10000,
      failureTtlMs: 2000,
      maxEntries: 0,
    },
    { scope },
    (k) => k,
  );

  const ans = await cache.get("k", async () => ({ kind: "ok" as const, value: "zero-val" }));
  assert.equal(ans.value, "zero-val");
  assert.equal(cache.peek("k"), undefined, "maxEntries: 0 does not retain settled entries");
});

// -----------------------------------------------------------------------------
// Real account integration & Registry tests
// -----------------------------------------------------------------------------

void test("real account: a cached failure survives a same-user rotation (spec §6) and misses after a change of user", async () => {
  let currentTime = 1000;
  const now = () => currentTime;
  const scope = createDisposerScope();

  const account = fakeAccount({
    login: "alice",
    userId: "U_alice",
    token: "token_alice_1",
  });
  await account.ready;

  let loadCount = 0;
  const cache = createCache<string, string>(
    {
      name: "test-real-account-failure",
      invalidation: { on: "generation" },
      okTtlMs: 5000,
      failureTtlMs: 30000,
      maxEntries: 10,
    },
    { account, scope, now },
    (k) => k,
  );

  const a1 = await cache.get("query", async () => {
    loadCount++;
    return { kind: "failure" as const, value: "rate-limited" };
  });
  assert.equal(a1.value, "rate-limited");
  assert.equal(loadCount, 1);
  assert.equal(cache.peek("query")?.value, "rate-limited");

  // Same-user rotation: a rotation keeps caches (spec §6)
  account.switchTo("token_alice_rotated", { id: "U_alice", login: "alice" });
  account.advance(100_000);
  await account.lease();
  assert.equal(cache.peek("query")?.value, "rate-limited");

  // A change of user starts a new generation: the cached failure misses
  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  assert.equal(cache.peek("query"), undefined);

  const a2 = await cache.get("query", async () => {
    loadCount++;
    return { kind: "ok" as const, value: "success-after-rotation" };
  });
  assert.equal(a2.value, "success-after-rotation");
  assert.equal(loadCount, 2);
});

void test("real account: an ok answer under A is not served under B", async () => {
  const scope = createDisposerScope();

  const account = fakeAccount({
    login: "alice",
    userId: "U_alice",
    token: "token_alice",
  });
  await account.ready;

  let loadCount = 0;
  const cache = createCache<string, string>(
    {
      name: "test-real-account-switch",
      invalidation: { on: "generation" },
      okTtlMs: 60000,
      failureTtlMs: 5000,
      maxEntries: 10,
    },
    { account, scope },
    (k) => k,
  );

  const a1 = await cache.get("pr-info", async () => {
    loadCount++;
    return { kind: "ok" as const, value: "data-for-alice" };
  });
  assert.equal(a1.value, "data-for-alice");
  assert.equal(loadCount, 1);
  assert.equal(cache.peek("pr-info")?.value, "data-for-alice");

  // Switch account to Bob
  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  account.advance(100_000);
  await account.lease();

  assert.equal(cache.peek("pr-info"), undefined);

  const a2 = await cache.get("pr-info", async () => {
    loadCount++;
    return { kind: "ok" as const, value: "data-for-bob" };
  });
  assert.equal(a2.value, "data-for-bob");
  assert.equal(loadCount, 2);
});

void test("registry: every registered entry resets inside the transition, before onChange listeners run, including transitions that notify no listener (signed-out → unverified)", async () => {
  const events: string[] = [];

  const account = fakeAccount({
    login: "alice",
    userId: "U_alice",
    token: "token_alice",
  });
  await account.ready;

  account.registerScoped({
    name: "test-scoped",
    reset(generation) {
      events.push(`reset:${generation}`);
    },
  });

  account.onChange(({ generation }) => {
    events.push(`onChange:${generation}`);
  });

  // Switch account to trigger transition with notification
  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  account.advance(100_000);
  await account.lease();

  // reset MUST be called before onChange
  const resetIdx = events.findIndex((e) => e.startsWith("reset:"));
  const onChangeIdx = events.findIndex((e) => e.startsWith("onChange:"));
  assert.ok(resetIdx !== -1, "reset was called");
  assert.ok(onChangeIdx !== -1, "onChange was called");
  assert.ok(resetIdx < onChangeIdx, "reset must run before onChange");

  // Now test transition that notifies no listener:
  // Create an account starting signed-out with no previous principal
  const resetEvents: number[] = [];
  const onChangeEvents: number[] = [];

  let currentGhToken: string | null = null;
  let currentTime = 1_000_000;
  let allowViewer!: () => void;
  const viewerGate = new Promise<void>((r) => {
    allowViewer = r;
  });

  const signedOutAccount = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGhToken,
    fetchViewer: async () => {
      // Pause verification using a deterministic gate (no arbitrary sleep)
      await viewerGate;
      return { id: "U_new", login: "new_user" };
    },
    fingerprints: { get: () => null, set: () => {} },
    now: () => currentTime,
    ttlMs: 1_000,
  });
  await signedOutAccount.ready;
  assert.equal(signedOutAccount.state().kind, "signed-out");
  assert.equal(signedOutAccount.generation(), 1);

  signedOutAccount.registerScoped({
    name: "signed-out-test",
    reset(gen) {
      resetEvents.push(gen);
    },
  });

  signedOutAccount.onChange(({ generation }) => {
    onChangeEvents.push(generation);
  });

  // Advance time past ttlMs and provide a token
  currentGhToken = "token_from_gh";
  currentTime += 5_000;

  // Trigger TTL check by attempting lease
  const leasePromise = signedOutAccount.lease();
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }

  // Account is now unverified at generation 2
  assert.equal(signedOutAccount.state().kind, "unverified");
  assert.equal(signedOutAccount.generation(), 2);

  // reset MUST have run on generation 2
  assert.deepEqual(resetEvents, [2]);
  // onChange MUST NOT have been called (unverified from null emits nothing)
  assert.deepEqual(onChangeEvents, []);

  // Open gate to complete verification
  allowViewer();
  await leasePromise.catch(() => {});
});

void test("registry: registering before account.ready does not reset during boot, but resets on subsequent transitions", async () => {
  const resetGenerations: number[] = [];

  const account = fakeAccount({
    login: "alice",
    userId: "U_alice",
  });

  // Register BEFORE awaiting account.ready:
  account.registerScoped({
    name: "pre-boot-entry",
    reset(gen) {
      resetGenerations.push(gen);
    },
  });

  // Now await boot
  await account.ready;
  assert.equal(account.state().kind, "signed-in");
  assert.equal(account.generation(), 1);
  // Boot transition must NOT call reset:
  assert.deepEqual(resetGenerations, [], "boot transition must not call reset");

  // Subsequent transition MUST call reset (a change of user; a rotation is no transition):
  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });

  const gens: number[] = resetGenerations;
  assert.ok(gens.length > 0, "subsequent transition calls reset");
  assert.ok(!gens.includes(1), "boot transition at generation 1 must not call reset");
  assert.equal(gens[gens.length - 1], account.generation());
});

void test("registry: a throwing reset is logged and does not stop other resets or the transition", async () => {
  const account = fakeAccount({
    login: "alice",
    userId: "U_alice",
  });
  await account.ready;

  const originalConsoleError = console.error;
  const loggedErrors: string[] = [];
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args.map(String).join(" "));
  };

  try {
    let secondResetGen = 0;
    account.registerScoped({
      name: "thrower",
      reset() {
        throw new Error("reset failure!");
      },
    });
    account.registerScoped({
      name: "survivor",
      reset(gen) {
        secondResetGen = gen;
      },
    });

    await account.switchUser("token_bob", { id: "U_bob", login: "bob" });

    // Reset ran for survivor despite thrower throwing
    assert.equal(secondResetGen, account.generation());

    // Assert that console.error was called with the required purr logging format
    const hasExpectedLog = loggedErrors.some((log) =>
      log.includes("purr: account-scoped entry thrower threw in reset:"),
    );
    assert.ok(hasExpectedLog, `expected error log not found in: ${JSON.stringify(loggedErrors)}`);
  } finally {
    console.error = originalConsoleError;
  }
});

void test("disposer scope: disposing a scope disposes and unregisters all live strong and weak caches", async () => {
  const scope = createDisposerScope();
  let gen = 1;
  const registeredEntries = new Set<AccountScoped>();
  const instrumentedAccount: CacheAccount = {
    generation: () => gen,
    registerScoped(entry) {
      registeredEntries.add(entry);
      return () => {
        registeredEntries.delete(entry);
      };
    },
  };

  const strong1 = createCache<string, string>(
    {
      name: "s1",
      invalidation: { on: "generation" },
      okTtlMs: 10000,
      failureTtlMs: 2000,
      maxEntries: 10,
    },
    { account: instrumentedAccount, scope },
    (k) => k,
  );
  const strong2 = createCache<string, string>(
    {
      name: "s2",
      invalidation: { on: "generation" },
      okTtlMs: 10000,
      failureTtlMs: 2000,
      maxEntries: 10,
    },
    { account: instrumentedAccount, scope },
    (k) => k,
  );
  const weak1 = createWeakCache<object, string>(
    {
      name: "w1",
      invalidation: { on: "generation" },
      okTtlMs: 10000,
      failureTtlMs: 2000,
    },
    { account: instrumentedAccount, scope },
  );

  assert.equal(registeredEntries.size, 3);

  await strong1.get("k", async () => ({ kind: "ok" as const, value: "s1" }));
  await strong2.get("k", async () => ({ kind: "ok" as const, value: "s2" }));
  const wk = {};
  await weak1.get(wk, async () => ({ kind: "ok" as const, value: "w1" }));

  // Dispose the scope (without disposing any cache individually first)
  scope.dispose();

  // All 3 must be unregistered from account
  assert.equal(registeredEntries.size, 0, "all caches unregistered from account");

  // All 3 must reject further get() calls
  await assert.rejects(
    () => strong1.get("k", async () => ({ kind: "ok" as const, value: "s1" })),
    /disposed/,
  );
  await assert.rejects(
    () => strong2.get("k", async () => ({ kind: "ok" as const, value: "s2" })),
    /disposed/,
  );
  await assert.rejects(
    () => weak1.get(wk, async () => ({ kind: "ok" as const, value: "w1" })),
    /disposed/,
  );

  // All 3 peek() return undefined
  assert.equal(strong1.peek("k"), undefined);
  assert.equal(strong2.peek("k"), undefined);
  assert.equal(weak1.peek(wk), undefined);
});

void test("disposal semantics: get rejects, peek returns undefined, scope is idempotent, add-after-dispose runs immediately", async () => {
  const scope = createDisposerScope();
  let disposerRunCount = 0;
  scope.add(() => {
    disposerRunCount++;
  });

  // Scope dispose idempotency
  scope.dispose();
  assert.equal(disposerRunCount, 1);
  scope.dispose();
  assert.equal(disposerRunCount, 1, "scope.dispose() is idempotent");

  // add() after dispose() runs immediately
  let lateDisposerRan = false;
  scope.add(() => {
    lateDisposerRan = true;
  });
  assert.equal(lateDisposerRan, true, "disposer added after dispose() runs immediately");

  // Throwing disposer does not stop subsequent disposers
  const scope2 = createDisposerScope();
  let nextDisposerRan = false;
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    scope2.add(() => {
      throw new Error("disposer error");
    });
    scope2.add(() => {
      nextDisposerRan = true;
    });
    scope2.dispose();
    assert.equal(nextDisposerRan, true, "subsequent disposers run even if prior disposer threw");
  } finally {
    console.error = originalConsoleError;
  }
});

void test("dispose(): a disposed cache no longer resets; scope.dispose() disposes every member", async () => {
  const scope = createDisposerScope();
  const account = fakeAccount({ login: "alice", userId: "U_alice" });
  await account.ready;

  let resetCount = 0;
  const customScoped: AccountScoped = {
    name: "disposable-scoped",
    reset() {
      resetCount++;
    },
  };
  registerAccountScoped(account, scope, customScoped);

  let cacheResetCount = 0;
  const testScopedForCache: AccountScoped = {
    name: "cache-scoped",
    reset() {
      cacheResetCount++;
    },
  };
  const unregCacheScoped = account.registerScoped(testScopedForCache);

  const cache = createCache<string, string>(
    {
      name: "disposable-cache",
      invalidation: { on: "generation" },
      okTtlMs: 10000,
      failureTtlMs: 2000,
      maxEntries: 10,
    },
    { account, scope },
    (k) => k,
  );

  await cache.get("k", async () => ({ kind: "ok" as const, value: "v1" }));

  // Dispose the cache directly
  cache.dispose();
  unregCacheScoped();

  // Transition account
  await account.switchUser("token_bob", { id: "U_bob", login: "bob" });

  // customScoped was reset, but cache was disposed (cacheResetCount remains 0)
  assert.equal(cacheResetCount, 0);
  assert.ok(resetCount > 0, "customScoped was reset");

  const countBeforeScopeDispose = resetCount;

  // Now dispose the scope
  scope.dispose();

  // Transition account again
  await account.switchUser("token_carol", { id: "U_carol", login: "carol" });

  // customScoped was disposed by scope.dispose(), so resetCount does not increment
  assert.equal(resetCount, countBeforeScopeDispose);
});

void test("never caches ignore generation changes; isCurrent() is always true", async () => {
  const scope = createDisposerScope();

  let loadCount = 0;
  const cache = createCache<string, string>(
    {
      name: "immutable-git-blobs",
      invalidation: { on: "never", why: "content-addressed git objects" },
      okTtlMs: 10000,
      failureTtlMs: 2000,
      maxEntries: 10,
    },
    { scope },
    (k) => k,
  );

  const answer = await cache.get("oid:abc", async () => {
    loadCount++;
    return { kind: "ok" as const, value: "blob-content" };
  });

  assert.equal(answer.value, "blob-content");
  assert.equal(answer.isCurrent(), true);
  assert.equal(loadCount, 1);

  // isCurrent remains true always
  assert.equal(answer.isCurrent(), true);

  const hit = cache.peek("oid:abc");
  assert.ok(hit);
  assert.equal(hit.value, "blob-content");
  assert.equal(hit.isCurrent(), true);
});

void test("put: stores settled entry immediately, overwrites, respects generation and eviction", async () => {
  let gen = 1;
  const scope = createDisposerScope();
  const account: CacheAccount = {
    generation: () => gen,
    registerScoped: () => () => {},
  };

  const cache = createCache<string, string>(
    {
      name: "testPut",
      invalidation: { on: "generation" },
      okTtlMs: 60_000,
      failureTtlMs: 10_000,
      maxEntries: 2,
    },
    { account, scope },
    (k) => k,
  );

  // 1. put stores settled entry immediately
  cache.put("k1", { kind: "ok", value: "v1" });
  assert.equal(cache.peek("k1")?.value, "v1");
  assert.equal(cache.peek("k1")?.isCurrent(), true);

  // 2. put overwrites previous value
  cache.put("k1", { kind: "ok", value: "v1-updated" });
  assert.equal(cache.peek("k1")?.value, "v1-updated");

  // 3. eviction bound: maxEntries is 2
  cache.put("k2", { kind: "ok", value: "v2" });
  assert.equal(cache.peek("k1")?.value, "v1-updated");
  assert.equal(cache.peek("k2")?.value, "v2");

  cache.put("k3", { kind: "ok", value: "v3" });
  assert.equal(cache.peek("k1"), undefined, "oldest entry must be evicted by maxEntries");
  assert.equal(cache.peek("k2")?.value, "v2");
  assert.equal(cache.peek("k3")?.value, "v3");

  // 4. generation reset invalidates put entries
  gen = 2;
  assert.equal(cache.peek("k2"), undefined, "generation advance invalidates put entry");
  assert.equal(cache.peek("k3"), undefined);

  // 5. put during an in-flight load is identity-safe: in-flight load does not overwrite
  gen = 3;
  let resolveFlight!: (val: { kind: "ok"; value: string }) => void;
  const flightPromise = new Promise<{ kind: "ok"; value: string }>((res) => {
    resolveFlight = res;
  });

  const getPromise = cache.get("k-race", () => flightPromise);

  // While get is in-flight, put a value for the same key
  cache.put("k-race", { kind: "ok", value: "put-value" });
  assert.equal(cache.peek("k-race")?.value, "put-value");

  // The in-flight load resolves later
  resolveFlight({ kind: "ok", value: "in-flight-value" });
  await getPromise;

  // Cache must still hold the put-value, NOT overwritten by in-flight load!
  assert.equal(
    cache.peek("k-race")?.value,
    "put-value",
    "in-flight load settling after put must not overwrite put value",
  );

  scope.dispose();
});

for (const weak of [false, true]) {
  void test(`put parity weak=${weak}`, async () => {
    let gen = 1;
    let now = 10;
    const scope = createDisposerScope();
    const account = { generation: () => gen, registerScoped: () => () => {} };
    const policy = {
      name: "put-review",
      invalidation: { on: "generation" as const },
      okTtlMs: 20,
      failureTtlMs: 5,
      maxEntries: 2,
    };
    const c = weak
      ? createWeakCache<object, string>(policy, { account, scope, now: () => now })
      : createCache<object, string>(policy, { account, scope, now: () => now }, () => "key");
    const k = {};
    c.put(k, { kind: "ok", value: "ok" });
    assert.equal(
      (
        await c.get(k, async () => {
          throw new Error("unexpected load");
        })
      ).value,
      "ok",
    );
    const answer = c.peek(k)!;
    now = 30;
    assert.equal(c.peek(k), undefined);

    c.put(k, { kind: "failure", value: "bad" });
    assert.equal(c.peek(k)?.retryAt, 35);
    now = 35;
    assert.equal(c.peek(k), undefined);

    c.put(k, { kind: "failure", value: "rate", retryAt: 100 });
    now = 99;
    assert.equal(c.peek(k)?.value, "rate");
    now = 100;
    assert.equal(c.peek(k), undefined);

    let reject!: (e: Error) => void;
    const p = c.get(
      k,
      () =>
        new Promise((_, j) => {
          reject = j;
        }),
    );
    c.put(k, { kind: "ok", value: "new" });
    reject(new Error("old"));
    await assert.rejects(p);
    assert.equal(c.peek(k)?.value, "new");

    c.put(k, { kind: "account", value: "denied" });
    assert.equal(c.peek(k), undefined);
    c.put(k, { kind: "ok", value: "before-gen" });
    gen++;
    assert.equal(c.peek(k), undefined);
    assert.equal(answer.isCurrent(), false);

    scope.dispose();
    c.put(k, { kind: "ok", value: "disposed" });
    assert.equal(c.peek(k), undefined);
    await assert.rejects(c.get(k, async () => ({ kind: "ok", value: "x" })));
  });
}

void test("never put has no generation dependency", () => {
  const scope = createDisposerScope();
  const c = createCache(
    {
      name: "never",
      invalidation: { on: "never", why: "local" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1,
    },
    { scope },
    (k: string) => k,
  );
  c.put("x", { kind: "ok", value: 3 });
  assert.equal(c.peek("x")?.isCurrent(), true);
  c.put("x", { kind: "account", value: 4 });
  assert.equal(c.peek("x"), undefined);
  scope.dispose();
});

const turn = () => new Promise<void>((r) => setImmediate(r));

void test("partitioned cache: per-partition bound independently bounds each owner", async () => {
  const scope = createDisposerScope();
  const cache = createPartitionedCache<object, string, string>(
    {
      name: "test-partitioned-bounds",
      invalidation: { on: "never", why: "test" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 2,
    },
    { scope },
    (k) => k,
  );
  const owner1 = {};
  const owner2 = {};

  cache.put(owner1, "k1", { kind: "ok", value: "v1-1" });
  cache.put(owner1, "k2", { kind: "ok", value: "v1-2" });
  cache.put(owner1, "k3", { kind: "ok", value: "v1-3" }); // evicts k1 in owner1

  assert.equal(cache.peek(owner1, "k1"), undefined, "k1 evicted in owner1");
  assert.equal(cache.peek(owner1, "k2")?.value, "v1-2");
  assert.equal(cache.peek(owner1, "k3")?.value, "v1-3");

  // owner2 is unaffected by owner1's entries and has its own capacity:
  cache.put(owner2, "k1", { kind: "ok", value: "v2-1" });
  cache.put(owner2, "k2", { kind: "ok", value: "v2-2" });
  assert.equal(cache.peek(owner2, "k1")?.value, "v2-1", "owner2 partition keeps k1");
  assert.equal(cache.peek(owner2, "k2")?.value, "v2-2");

  scope.dispose();
});

void test("partitioned cache: owner GC collects partition after owner is dropped", async () => {
  const scope = createDisposerScope();
  const cache = createPartitionedCache<object, string, { data: string }>(
    {
      name: "test-partitioned-gc",
      invalidation: { on: "never", why: "test" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 10,
    },
    { scope },
    (k) => k,
  );

  let payloadRef!: WeakRef<object>;
  await (async () => {
    let owner: object | null = { id: "temporary-owner" };
    const payload = { data: "large-payload" };
    payloadRef = new WeakRef(payload);
    cache.put(owner, "k1", { kind: "ok", value: payload });
    assert.equal(cache.peek(owner, "k1")?.value, payload);
    owner = null;
  })();

  await turn();
  // @ts-expect-error Bun global gc in test runner
  Bun.gc(true);
  await turn();
  // @ts-expect-error Bun global gc in test runner
  Bun.gc(true);

  assert.equal(
    payloadRef.deref(),
    undefined,
    "payload collected after owner is dropped without explicit delete",
  );
  scope.dispose();
});

void test("partitioned cache: one lifetime registration regardless of owner partitions", () => {
  let registrations = 0;
  let disposers = 0;
  const c = createPartitionedCache(
    {
      name: "test-partitioned-lifetime",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 2,
    },
    {
      account: {
        generation: () => 1,
        registerScoped: () => {
          registrations++;
          return () => {};
        },
      },
      scope: {
        add: () => {
          disposers++;
        },
        dispose: () => {},
      },
    },
    (k: string) => k,
  );
  for (let n = 0; n < 100; n++) c.put({}, "k", { kind: "ok", value: n });
  assert.equal(registrations, 1, "exactly one account registration");
  assert.equal(disposers, 1, "exactly one scope disposer");
});

void test("partitioned cache: reset clears all partitions across owners", async () => {
  let gen = 1;
  const registered = new Set<{ name: string; reset: (gen: number) => void }>();
  const account: CacheAccount = {
    generation: () => gen,
    registerScoped: (entry) => {
      registered.add(entry);
      return () => registered.delete(entry);
    },
  };
  const scope = createDisposerScope();
  const cache = createPartitionedCache<object, string, string>(
    {
      name: "test-partitioned-reset",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 10,
    },
    { account, scope },
    (k) => k,
  );

  const owner1 = {};
  const owner2 = {};
  cache.put(owner1, "k1", { kind: "ok", value: "o1-val" });
  cache.put(owner2, "k1", { kind: "ok", value: "o2-val" });

  assert.equal(cache.peek(owner1, "k1")?.value, "o1-val");
  assert.equal(cache.peek(owner2, "k1")?.value, "o2-val");

  // Account reset clears all partitions:
  gen = 2;
  for (const entry of registered) {
    entry.reset(gen);
  }

  assert.equal(cache.peek(owner1, "k1"), undefined, "owner1 partition cleared on reset");
  assert.equal(cache.peek(owner2, "k1"), undefined, "owner2 partition cleared on reset");
  scope.dispose();
});

void test("partitioned cache: single-flight per (owner, key)", async () => {
  const scope = createDisposerScope();
  const cache = createPartitionedCache<object, string, string>(
    {
      name: "test-partitioned-single-flight",
      invalidation: { on: "never", why: "test" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 10,
    },
    { scope },
    (k) => k,
  );

  const owner1 = {};
  const owner2 = {};
  let loadsOwner1K1 = 0;
  let loadsOwner1K2 = 0;
  let loadsOwner2K1 = 0;

  const loadO1K1 = async () => {
    loadsOwner1K1++;
    await new Promise((r) => setTimeout(r, 20));
    return { kind: "ok" as const, value: "o1-k1" };
  };

  const loadO1K2 = async () => {
    loadsOwner1K2++;
    await new Promise((r) => setTimeout(r, 20));
    return { kind: "ok" as const, value: "o1-k2" };
  };

  const loadO2K1 = async () => {
    loadsOwner2K1++;
    await new Promise((r) => setTimeout(r, 20));
    return { kind: "ok" as const, value: "o2-k1" };
  };

  // Concurrent calls for same (owner1, "k1") share load:
  const [ans1, ans2, ans3, ans4] = await Promise.all([
    cache.get(owner1, "k1", loadO1K1),
    cache.get(owner1, "k1", loadO1K1),
    cache.get(owner1, "k2", loadO1K2),
    cache.get(owner2, "k1", loadO2K1),
  ]);

  assert.equal(loadsOwner1K1, 1, "concurrent calls for same (owner, key) join single-flight");
  assert.equal(loadsOwner1K2, 1, "different key on same owner runs own load");
  assert.equal(loadsOwner2K1, 1, "same key on different owner runs own load");

  assert.equal(ans1.value, "o1-k1");
  assert.equal(ans2.value, "o1-k1");
  assert.equal(ans3.value, "o1-k2");
  assert.equal(ans4.value, "o2-k1");

  scope.dispose();
});

void test("registerAccountScoped returns an idempotent dispose handle", () => {
  let unregisterCalls = 0;
  const account: CacheAccount = {
    generation: () => 1,
    registerScoped: () => () => {
      unregisterCalls++;
    },
  };
  const scope = createDisposerScope();

  const handle = registerAccountScoped(account, scope, {
    name: "test-scoped",
    reset: () => {},
  });

  assert.equal(typeof handle, "function");
  assert.equal(typeof handle.dispose, "function");

  // First call unregisters
  handle();
  assert.equal(unregisterCalls, 1);

  // Subsequent call is idempotent no-op
  handle();
  assert.equal(unregisterCalls, 1);
  handle.dispose();
  assert.equal(unregisterCalls, 1);

  // Disposing scope afterwards is safe and idempotent
  scope.dispose();
  assert.equal(unregisterCalls, 1);
});

void test("captureCurrency tracks controller resetEpoch, disposal, and account generation", () => {
  let resetEpoch = 0;
  let disposed = false;
  let generation = 1;

  const controller = {
    get resetEpoch() {
      return resetEpoch;
    },
    isDisposed() {
      return disposed;
    },
  };

  const account = {
    generation() {
      return generation;
    },
  };

  const currency = captureCurrency(controller, account);
  assert.equal(currency.resetEpoch, 0);
  assert.equal(currency.accountGeneration, 1);
  assert.equal(currency.check(), true);

  // Advancing resetEpoch invalidates currency
  resetEpoch++;
  assert.equal(currency.check(), false);

  // New capture with resetEpoch 1 is valid
  const currency2 = captureCurrency(controller, account);
  assert.equal(currency2.check(), true);

  // Advancing account generation invalidates currency
  generation++;
  assert.equal(currency2.check(), false);

  // Disposing controller invalidates currency
  generation = 2;
  const currency3 = captureCurrency(controller, account);
  assert.equal(currency3.check(), true);
  disposed = true;
  assert.equal(currency3.check(), false);

  // Works without account
  disposed = false;
  const currencyNoAccount = captureCurrency(controller, null);
  assert.equal(currencyNoAccount.check(), true);
  resetEpoch++;
  assert.equal(currencyNoAccount.check(), false);
});

void test("DisposedError has correct prototype and name", () => {
  const errDefault = new DisposedError();
  assert.ok(errDefault instanceof Error);
  assert.ok(errDefault instanceof DisposedError);
  assert.equal(errDefault.name, "DisposedError");
  assert.equal(errDefault.message, "disposed");

  const errCustom = new DisposedError("custom disposed reason");
  assert.equal(errCustom.message, "custom disposed reason");
  assert.match(errCustom.message, /disposed/);
});

void test("ownerOf extracts owner from owned session", () => {
  const scope = createDisposerScope();
  const account = fakeAccount();
  const owner: SessionOwner = { scope, account };

  const sessionWithOwner = { owner };
  assert.equal(ownerOf(sessionWithOwner), owner);
});

void test("createWeakOwnerMemo memoizes per owner instance", () => {
  let createdCount = 0;
  const memo = createWeakOwnerMemo<object, { id: number }>((_owner) => {
    createdCount++;
    return { id: createdCount };
  });

  const owner1 = {};
  const owner2 = {};

  const res1a = memo(owner1);
  const res1b = memo(owner1);
  assert.equal(res1a, res1b);
  assert.equal(res1a.id, 1);
  assert.equal(createdCount, 1);

  const res2 = memo(owner2);
  assert.notEqual(res1a, res2);
  assert.equal(res2.id, 2);
  assert.equal(createdCount, 2);
});

void test("isAccountError checks typed classes and rejects name strings", () => {
  assert.equal(isAccountError(new SignedOutError()), true);
  assert.equal(isAccountError(new AccountChangedError()), true);
  assert.equal(isAccountError(new AccountNotWritableError()), true);

  // Rejects fake errors with matching name string:
  const fakeNamed = new Error("signed out");
  fakeNamed.name = "SignedOutError";
  assert.equal(isAccountError(fakeNamed), false);

  assert.equal(isAccountError(new Error("generic error")), false);
  assert.equal(isAccountError(null), false);
  assert.equal(isAccountError(undefined), false);
  assert.equal(isAccountError("SignedOutError"), false);
});

void test("parseResetAtMs parses valid date strings and handles invalid or undefined", () => {
  const iso = "2026-10-21T12:00:00.000Z";
  const expected = Date.parse(iso);
  assert.equal(parseResetAtMs(iso), expected);
  assert.equal(parseResetAtMs(undefined), undefined);
  assert.equal(parseResetAtMs("not a date"), undefined);
  assert.equal(parseResetAtMs(""), undefined);
});

void test("classifyReservationDenial calculates retryAt under provider policies", () => {
  const fixedNow = 1_000_000;
  const resetIso = new Date(fixedNow + 50_000).toISOString();
  const resetMs = Date.parse(resetIso);

  // 1. Rate-limited with resetAt
  const r1 = classifyReservationDenial(
    { ok: false, reason: "rate-limited", resetAt: resetIso },
    { now: () => fixedNow, errorTtlMs: 10_000, budgetBackoffMs: 20_000 },
  );
  assert.equal(r1.reason, "rate-limited");
  assert.equal(r1.resetAt, resetIso);
  assert.equal(r1.retryAt, resetMs);

  // 2. Rate-limited without resetAt falls back to now + errorTtlMs
  const r2 = classifyReservationDenial(
    { ok: false, reason: "rate-limited" },
    { now: () => fixedNow, errorTtlMs: 10_000, budgetBackoffMs: 20_000 },
  );
  assert.equal(r2.retryAt, fixedNow + 10_000);

  // 3. Other reason (e.g. budget exhausted) with budgetBackoffMs
  const r3 = classifyReservationDenial(
    { ok: false, reason: "budget" },
    { now: () => fixedNow, errorTtlMs: 10_000, budgetBackoffMs: 20_000 },
  );
  assert.equal(r3.retryAt, fixedNow + 20_000);

  // 4. Search policy: treatBudgetAsRateLimit with stagger
  const r4 = classifyReservationDenial(
    { ok: false, reason: "budget", resetAt: resetIso },
    {
      now: () => fixedNow,
      errorTtlMs: 10_000,
      treatBudgetAsRateLimit: true,
      stagger: 500,
    },
  );
  assert.equal(r4.retryAt, resetMs + 500);
});

void test("classifyRemoteError classifies error types and protects budget writes by generation", () => {
  const fixedNow = 1_000_000;
  const resetIso = new Date(fixedNow + 30_000).toISOString();
  const resetMs = Date.parse(resetIso);

  let exhaustedCalled = 0;
  const mockBudget = {
    markExhausted: (_resource: "graphql" | "rest", resetAt: string) => {
      exhaustedCalled++;
      assert.equal(resetAt, resetIso);
    },
  };

  const accountGen1 = { generation: () => 1 };

  // 1. RateLimitedError with matching generation marks budget and calculates retryAt with stagger
  const c1 = classifyRemoteError(
    new RateLimitedError("rate limit exceeded", { resetAt: resetIso, secondary: false }),
    {
      now: () => fixedNow,
      errorTtlMs: 5_000,
      stagger: 250,
      startGen: 1,
      account: accountGen1,
      budget: mockBudget,
      resource: "graphql",
    },
  );
  assert.equal(c1.kind, "rate-limited");
  assert.equal(c1.retryAt, resetMs + 250);
  assert.equal(exhaustedCalled, 1);

  // 2. RateLimitedError with mismatched generation does NOT mark budget
  const c2 = classifyRemoteError(
    new RateLimitedError("rate limit exceeded", { resetAt: resetIso, secondary: false }),
    {
      now: () => fixedNow,
      errorTtlMs: 5_000,
      startGen: 0, // mismatched
      account: accountGen1,
      budget: mockBudget,
      resource: "graphql",
    },
  );
  assert.equal(c2.kind, "rate-limited");
  assert.equal(c2.retryAt, resetMs);
  assert.equal(exhaustedCalled, 1); // unchanged

  // 3. Account error
  const c3 = classifyRemoteError(new SignedOutError(), {
    now: () => fixedNow,
    errorTtlMs: 5_000,
  });
  assert.equal(c3.kind, "account");

  // 4. Offline / network error
  const c4 = classifyRemoteError(new GitHubNetworkError("network down"), {
    now: () => fixedNow,
    errorTtlMs: 5_000,
  });
  assert.equal(c4.kind, "offline");
  assert.equal(c4.retryAt, fixedNow + 5_000);

  // 5. Generic error
  const generic = new Error("something went wrong");
  const c5 = classifyRemoteError(generic, {
    now: () => fixedNow,
    errorTtlMs: 5_000,
  });
  assert.equal(c5.kind, "error");
  if (c5.kind === "error") {
    assert.equal(c5.error, generic);
    assert.equal(c5.retryAt, fixedNow + 5_000);
  }
});

void test("peekStale returns an expired ok answer, never a failure answer, and never across a generation bump", async () => {
  let clock = 1000;
  let gen = 1;
  const scopedEntries: { reset(g: number): void }[] = [];
  const account: CacheAccount = {
    generation: () => gen,
    registerScoped(entry) {
      scopedEntries.push(entry);
      return () => {
        const idx = scopedEntries.indexOf(entry);
        if (idx !== -1) scopedEntries.splice(idx, 1);
      };
    },
  };
  const scope = createDisposerScope();
  const cache = createCache<string, string>(
    {
      name: "peek-stale-test",
      invalidation: { on: "generation" },
      okTtlMs: 5_000,
      failureTtlMs: 2_000,
      maxEntries: 10,
    },
    { account, scope, now: () => clock },
    (k) => k,
  );

  // Absent key returns undefined
  assert.equal(cache.peekStale("ok-key"), undefined);

  // Fresh ok entry is returned by both peek and peekStale
  await cache.get("ok-key", async () => ({ kind: "ok", value: "v1" }));
  assert.equal(cache.peek("ok-key")?.value, "v1");
  assert.equal(cache.peekStale("ok-key")?.value, "v1");
  assert.equal(cache.peekStale("ok-key")?.kind, "ok");

  // Expired ok entry: peek is undefined, peekStale still returns it
  clock = 10_000;
  assert.equal(cache.peek("ok-key"), undefined);
  const stale = cache.peekStale("ok-key");
  assert.notEqual(stale, undefined);
  assert.equal(stale?.value, "v1");
  assert.equal(stale?.kind, "ok");
  assert.equal(stale?.isCurrent(), true);

  // Failure answer (both fresh and expired): peekStale returns undefined
  await cache.get("fail-key", async () => ({ kind: "failure", value: "err-val" }));
  assert.equal(cache.peek("fail-key")?.kind, "failure");
  assert.equal(cache.peekStale("fail-key"), undefined);
  clock = 20_000;
  assert.equal(cache.peek("fail-key"), undefined);
  assert.equal(cache.peekStale("fail-key"), undefined);

  // Generation bump: peekStale never serves an older generation's answer
  gen = 2;
  assert.equal(cache.peekStale("ok-key"), undefined);
  for (const entry of scopedEntries) entry.reset(gen);
  assert.equal(cache.peekStale("ok-key"), undefined);

  scope.dispose();
});

async function runSharedPublicationTest<K>(harnessFactory: HarnessFactory<K>, namePrefix: string) {
  let gen = 1;
  const account: CacheAccount = { generation: () => gen, registerScoped: () => () => {} };
  const scope = createDisposerScope();
  const { cache, key } = harnessFactory(
    {
      name: `shared-publication-${namePrefix}`,
      invalidation: { on: "shared" },
      okTtlMs: 60_000,
      failureTtlMs: 1_000,
      maxEntries: 10,
    },
    { account, scope },
  );

  const a = key("a");
  const b = key("b");
  let loads = 0;
  const load = (value: string) => async () => {
    loads++;
    return { kind: "ok" as const, value };
  };

  const first = await cache.get(a, load("A"));
  assert.equal(first.isCurrent(), true);
  gen = 2;
  assert.equal(first.isCurrent(), true);
  assert.equal(cache.peek(a)?.value, "A");
  const again = await cache.get(a, load("A2"));
  assert.equal(again.value, "A");
  assert.equal(loads, 1);

  let settle!: (x: { kind: "ok"; value: string }) => void;
  const inFlight = cache.get(
    b,
    () =>
      new Promise((resolve) => {
        settle = resolve;
      }),
  );
  gen = 3;
  settle({ kind: "ok", value: "B" });
  const late = await inFlight;
  assert.equal(late.value, "B");
  assert.equal(late.isCurrent(), false);
  assert.equal(cache.peek(b), undefined);
  const reloaded = await cache.get(b, load("B2"));
  assert.equal(reloaded.value, "B2");
  assert.equal(loads, 2);
  scope.dispose();
}

void test("shared: publishes only answers that settled in their generation, and keeps them across later changes", () =>
  runSharedPublicationTest(createStrongHarness, "strong"));
void test("weak: shared: publishes only answers that settled in their generation, and keeps them across later changes", () =>
  runSharedPublicationTest(createWeakHarness, "weak"));
void test("partitioned: shared: publishes only answers that settled in their generation, and keeps them across later changes", () =>
  runSharedPublicationTest(createPartitionedHarness, "partitioned"));

async function runSharedRequiresAccountTest<K>(
  harnessFactory: HarnessFactory<K>,
  namePrefix: string,
) {
  const scope = createDisposerScope();
  const policy = {
    name: `shared-requires-account-${namePrefix}`,
    invalidation: { on: "shared" } as const,
    okTtlMs: 1_000,
    failureTtlMs: 1_000,
    maxEntries: 10,
  };
  assert.throws(
    () => harnessFactory(policy, { scope }),
    /with invalidation \{ on: "shared" \} requires deps\.account/,
  );

  let registered = 0;
  const account: CacheAccount = {
    generation: () => 1,
    registerScoped: () => {
      registered++;
      return () => {};
    },
  };
  harnessFactory(policy, { account, scope });
  assert.equal(registered, 0);
  scope.dispose();
}

void test("shared: requires an account, and registers no account-scoped reset", () =>
  runSharedRequiresAccountTest(createStrongHarness, "strong"));
void test("weak: shared: requires an account, and registers no account-scoped reset", () =>
  runSharedRequiresAccountTest(createWeakHarness, "weak"));
void test("partitioned: shared: requires an account, and registers no account-scoped reset", () =>
  runSharedRequiresAccountTest(createPartitionedHarness, "partitioned"));

async function runSharedPeekStaleTest<K>(harnessFactory: HarnessFactory<K>, namePrefix: string) {
  let clock = 1_000;
  let gen = 1;
  const account: CacheAccount = { generation: () => gen, registerScoped: () => () => {} };
  const scope = createDisposerScope();
  const { cache, key } = harnessFactory(
    {
      name: `shared-peek-stale-${namePrefix}`,
      invalidation: { on: "shared" },
      okTtlMs: 100,
      failureTtlMs: 100,
      maxEntries: 10,
    },
    { account, scope, now: () => clock },
  );
  const k = key("k");
  await cache.get(k, async () => ({ kind: "ok", value: "v1" }));
  clock = 5_000;
  gen = 2;
  assert.equal(cache.peek(k), undefined);
  const stale = cache.peekStale(k);
  assert.equal(stale?.value, "v1");
  assert.equal(stale?.isCurrent(), true);

  // Still gated: an answer that settles after a change is not stored, so peekStale has nothing.
  const other = key("other");
  let settle!: (x: { kind: "ok"; value: string }) => void;
  const inFlight = cache.get(
    other,
    () =>
      new Promise((resolve) => {
        settle = resolve;
      }),
  );
  gen = 3;
  settle({ kind: "ok", value: "late" });
  await inFlight;
  assert.equal(cache.peekStale(other), undefined);

  // A reload of the same key that fails the gate or throws keeps the last good answer.
  clock = 10_000;
  const kept = key("kept");
  await cache.get(kept, async () => ({ kind: "ok", value: "good" }));
  clock = 20_000;
  let settleReload!: (x: { kind: "ok"; value: string }) => void;
  const reload = cache.get(
    kept,
    () =>
      new Promise((resolve) => {
        settleReload = resolve;
      }),
  );
  assert.equal(cache.peekStale(kept)?.value, "good");
  gen = 4;
  assert.equal(cache.peekStale(kept)?.value, "good");
  settleReload({ kind: "ok", value: "too-late" });
  assert.equal((await reload).isCurrent(), false);
  assert.equal(cache.peekStale(kept)?.value, "good");

  clock = 30_000;
  let rejectReload!: (e: unknown) => void;
  const failing = cache.get(
    kept,
    () =>
      new Promise((_, reject) => {
        rejectReload = reject;
      }),
  );
  gen = 5;
  rejectReload(new AccountChangedError());
  await assert.rejects(failing);
  assert.equal(cache.peekStale(kept)?.value, "good");
  scope.dispose();
}

void test("shared: peekStale keeps an expired ok answer across a generation change", () =>
  runSharedPeekStaleTest(createStrongHarness, "strong"));
void test("weak: shared: peekStale keeps an expired ok answer across a generation change", () =>
  runSharedPeekStaleTest(createWeakHarness, "weak"));
void test("partitioned: shared: peekStale keeps an expired ok answer across a generation change", () =>
  runSharedPeekStaleTest(createPartitionedHarness, "partitioned"));

const stubGenerationAccount = (): CacheAccount & { bump(): void } => {
  let gen = 1;
  return {
    generation: () => gen,
    registerScoped: () => () => {},
    bump: () => {
      gen++;
    },
  };
};

const sharedProbe = (account: CacheAccount, scope: DisposerScope): Cache<string, string> =>
  createCache<string, string>(
    {
      name: "shared-per-load",
      invalidation: { on: "shared" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 10,
    },
    { account, scope },
    (k) => k,
  );

const deferredLoad = () => {
  const settled = Promise.withResolvers<{ kind: "ok"; value: string }>();
  return {
    load: () => settled.promise,
    settle: (value: string) => settled.resolve({ kind: "ok", value }),
  };
};

void test("shared: a load fetched by another account is gated by that account's generation", async () => {
  const a = stubGenerationAccount();
  const b = stubGenerationAccount();
  const scope = createDisposerScope();
  const cache = sharedProbe(a, scope);

  const dropped = deferredLoad();
  const droppedCall = cache.get("b-moved", dropped.load, { account: b });
  b.bump();
  dropped.settle("late");
  const late = await droppedCall;
  assert.equal(late.value, "late");
  assert.equal(late.isCurrent(), false);
  assert.equal(cache.peek("b-moved"), undefined);

  const kept = deferredLoad();
  const keptCall = cache.get("a-moved", kept.load, { account: b });
  a.bump();
  kept.settle("kept");
  const answer = await keptCall;
  assert.equal(answer.isCurrent(), true);
  assert.equal(cache.peek("a-moved")?.value, "kept");
  scope.dispose();
});

void test("shared: a caller joins another account's in-flight load while that account is current, and starts its own after it moved", async () => {
  const a = stubGenerationAccount();
  const b = stubGenerationAccount();
  const scope = createDisposerScope();
  const cache = sharedProbe(a, scope);
  let loads = 0;
  const first = deferredLoad();
  const firstCall = cache.get(
    "k",
    () => {
      loads++;
      return first.load();
    },
    { account: b },
  );
  const other = async () => {
    loads++;
    return { kind: "ok" as const, value: "own" };
  };

  // The default account moving does not stop a caller joining B's load.
  a.bump();
  const joined = cache.get("k", other);
  assert.equal(loads, 1);

  b.bump();
  const own = await cache.get("k", other);
  assert.equal(loads, 2);
  assert.equal(own.value, "own");

  first.settle("first");
  const firstAns = await firstCall;
  assert.equal(firstAns.value, "first");
  assert.equal(firstAns.isCurrent(), false);
  // `joined` ran under `a` (which did not move after joining), so it must not inherit `b`'s
  // stale non-current answer: it re-reads and gets the current cached value `"own"`.
  const joinedAns = await joined;
  assert.equal(joinedAns.value, "own");
  assert.equal(joinedAns.isCurrent(), true);
  assert.equal(cache.peek("k")?.value, "own");
  scope.dispose();
});

void test("a generation cache refuses a per-load account", async () => {
  const a = stubGenerationAccount();
  const scope = createDisposerScope();
  const generation = createCache<string, string>(
    {
      name: "generation-per-load",
      invalidation: { on: "generation" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 10,
    },
    { account: a, scope },
    (k) => k,
  );
  const never = createCache<string, string>(
    {
      name: "never-per-load",
      invalidation: { on: "never", why: "test" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 10,
    },
    { scope },
    (k) => k,
  );
  let loads = 0;
  const load = async () => {
    loads++;
    return { kind: "ok" as const, value: "v" };
  };
  for (const cache of [generation, never]) {
    await assert.rejects(cache.get("k", load, { account: a }), {
      message: "per-load account needs a shared cache",
    });
  }
  assert.equal(loads, 0);
  scope.dispose();
});
