/* oxlint-disable typescript/no-unsafe-type-assertion */
import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { testLedger, withLedger } from "./helpers/ledger.ts";
import { createDisposerScope, type DisposerScope } from "../src/cache.ts";
import { createScopeDeps } from "../src/scopeResolver.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { setGitLauncherForTests } from "../src/git.ts";
import { AccountChangedError } from "../src/account/account.ts";
import { createAppDispatchState } from "../src/appDispatch.ts";
import { reviewPayload } from "../src/engine.ts";
import { splitReviewPayload } from "../src/prLayers.ts";
import type { Session } from "../src/review.ts";
import { scopeDiffLoad } from "../src/marks.ts";
import {
  commitShapes,
  invalidateCommitShapes,
  headShape,
  rereadLastReview,
  getRereadController,
  blameFor,
  lineMapFor,
  blobLinesFor,
  historyFor,
  resolveDiffPaths,
  shapeFor,
  unlistedGenerated,
} from "../src/review.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";

const turn = () => new Promise<void>((r) => setImmediate(r));

const isBlame = (l: string) => l.split(" ").includes("blame");

const recordLaunches = (t: TestContext): string[] => {
  const launches: string[] = [];
  const restore = setGitLauncherForTests((base) => ({
    spawn: (args, options) => {
      launches.push(args.join(" "));
      return base.spawn(args, options);
    },
    execFile: (args, options) => {
      launches.push(args.join(" "));
      return base.execFile(args, options);
    },
  }));
  t.after(restore);
  return launches;
};

const initRepo = (t: TestContext, prefix: string): string => {
  const dir = tmpDir(t, prefix);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.name", "tester"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "tester@example.com"]);
  return dir;
};

const commitFile = (
  dir: string,
  path: string,
  content: string,
  msg: string,
): { oid: string; blob: string } => {
  const full = join(dir, path);
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(full, content);
  execFileSync("git", ["-C", dir, "add", path]);
  execFileSync("git", ["-C", dir, "commit", "-qm", msg]);
  const [oid, blob] = execFileSync("git", ["-C", dir, "rev-parse", "HEAD", `HEAD:${path}`], {
    encoding: "utf8",
  })
    .trim()
    .split(/\s+/);
  return { oid: oid!, blob: blob! };
};

// commitShapes
void test("commitShapes: product path caches by session, joins in flight, and invalidates", async (t) => {
  const dir = initRepo(t, "purr-commit-shapes-");
  const c1 = commitFile(dir, "f.txt", "1\n", "c1");
  const c2 = commitFile(dir, "f.txt", "1\n2\n", "c2");
  const gh = fakeGitHub(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "pr_1",
      number: 1,
      commits: [{ oid: c1.oid }, { oid: c2.oid }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
    },
  };

  const launches = recordLaunches(t);

  // First call computes shapes
  const [s1, s2] = await Promise.all([commitShapes(session), commitShapes(session)]);
  assert.equal(s1.length, 2);
  assert.equal(s2.length, 2);
  const countAfterFirst = launches.length;
  assert.ok(countAfterFirst > 0, "underlying git work executed");

  // Second call is served from cache (no new git launches)
  const s3 = await commitShapes(session);
  assert.equal(s3.length, 2);
  assert.equal(
    launches.length,
    countAfterFirst,
    "second call served from cache with no new git launches",
  );

  // Invalidation drops cache
  await invalidateCommitShapes(session);
  const s4 = await commitShapes(session);
  assert.equal(s4.length, 2);
  assert.ok(launches.length > countAfterFirst, "recomputes after invalidateCommitShapes");
});

// headShape
void test("headShape: product path caches view shape between base and head", async (t) => {
  const dir = initRepo(t, "purr-head-shape-");
  const c1 = commitFile(dir, "a.txt", "base\n", "base");
  const c2 = commitFile(dir, "a.txt", "head\n", "head");
  const gh = fakeGitHub(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "pr_1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
    },
  };

  const launches = recordLaunches(t);
  const [res1, res2] = await Promise.all([headShape(session), headShape(session)]);
  assert.equal(res1.files.length, 1);
  assert.equal(res2.files.length, 1);
  const launchesFirst = launches.length;
  assert.ok(launchesFirst > 0);

  const res3 = await headShape(session);
  assert.equal(res3.files.length, 1);
  assert.equal(launches.length, launchesFirst, "subsequent headShape served from cache");
});

// rereads controller
void test("rereads: account switch abandons parked reread and starts fresh generation lookup", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const ledger = testLedger(
    { marks: [], acks: [], notes: [], collapsed: [] },
    { repo: "o/r", number: 1 },
  );
  // oxlint-disable-next-line no-unsafe-type-assertion
  const s: Session = {
    snapshotId: "snapshot-test",
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "b",
    head: "h",
    dir: "",
    ledger,
    state: ledger.state,
    owner: { scope, account: gh.account },
    account: gh.account,
    viewerLogin: "octocat",
    lastReview: null,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
      scopeDeps: createScopeDeps({ account: gh.account, scope, connectivity: gh.connectivity }),
    },
  };
  ledger.attach(s);

  let calls = 0;
  let firstResolve!: () => void;
  const firstPromise = new Promise<void>((r) => (firstResolve = r));
  let freshResolve!: () => void;
  const freshPromise = new Promise<void>((r) => (freshResolve = r));

  gh.github.viewerLastReview = async () => {
    const n = ++calls;
    if (n === 1) await firstPromise;
    if (n === 2) await freshPromise;
    return {
      login: "bob",
      review: null,
      reviewCommits: [],
      reviewCommitsBefore: null,
      baseChanges: [],
      baseTip: null,
    };
  };

  const old = rereadLastReview(s);
  await turn();
  const parked = rereadLastReview(s).catch(() => false);

  await gh.account.switchUser("tokenB", { id: "U_B", login: "bob" });
  gh.account.advance(60000);
  await gh.account.lease();
  const g2 = rereadLastReview(s);
  await turn();

  assert.equal(calls, 2, "G2 started before G1 was released");

  firstResolve();
  freshResolve();
  await Promise.all([old, parked, g2]);

  assert.equal(calls, 2, "G1 parked callback was abandoned; exactly 2 lookups occurred");
});

void test("rereads: reset settles parked reread before preceding remote completes", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const ledger = testLedger(
    { marks: [], acks: [], notes: [], collapsed: [] },
    { repo: "o/r", number: 1 },
  );
  // oxlint-disable-next-line no-unsafe-type-assertion
  const s: Session = {
    snapshotId: "snapshot-test",
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "b",
    head: "h",
    dir: "",
    ledger,
    state: ledger.state,
    owner: { scope, account: gh.account },
    account: gh.account,
    viewerLogin: "octocat",
    lastReview: null,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
      scopeDeps: createScopeDeps({ account: gh.account, scope, connectivity: gh.connectivity }),
    },
  };
  ledger.attach(s);

  const lookup = {
    login: "bob",
    review: null,
    reviewCommits: [],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: null,
  };

  const gate = Promise.withResolvers<void>();
  gh.github.viewerLastReview = async () => {
    await gate.promise;
    return lookup;
  };

  const active = rereadLastReview(s);
  await turn();
  let settled = false;
  let rejectedReason: unknown;
  const parked = rereadLastReview(s).then(
    () => {
      settled = true;
    },
    (err) => {
      settled = true;
      rejectedReason = err;
    },
  );

  await gh.account.switchUser("tokenB", { id: "U_B", login: "bob" });
  gh.account.advance(60000);
  await gh.account.lease();
  await turn();

  const observed = settled;
  gate.resolve();
  await Promise.allSettled([active, parked]);

  assert.equal(
    observed,
    true,
    "parked caller settles promptly before old remote completes after reset",
  );
  assert.ok(
    rejectedReason instanceof AccountChangedError,
    "parked caller rejected with AccountChangedError",
  );
});

void test("rereads: dispose settles parked reread before preceding remote completes", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const scope = createDisposerScope();
  const ledger = testLedger(
    { marks: [], acks: [], notes: [], collapsed: [] },
    { repo: "o/r", number: 1 },
  );
  // oxlint-disable-next-line no-unsafe-type-assertion
  const s: Session = {
    snapshotId: "snapshot-test",
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "b",
    head: "h",
    dir: "",
    ledger,
    state: ledger.state,
    owner: { scope, account: gh.account },
    account: gh.account,
    viewerLogin: "octocat",
    lastReview: null,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
      scopeDeps: createScopeDeps({ account: gh.account, scope, connectivity: gh.connectivity }),
    },
  };
  ledger.attach(s);

  const lookup = {
    login: "bob",
    review: null,
    reviewCommits: [],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: null,
  };

  const gate = Promise.withResolvers<void>();
  gh.github.viewerLastReview = async () => {
    await gate.promise;
    return lookup;
  };

  const active = rereadLastReview(s);
  await turn();
  let settled = false;
  let rejectedReason: unknown;
  const parked = rereadLastReview(s).then(
    () => {
      settled = true;
    },
    (err) => {
      settled = true;
      rejectedReason = err;
    },
  );

  scope.dispose();
  await turn();

  const observed = settled;
  gate.resolve();
  await Promise.allSettled([active, parked]);

  assert.equal(
    observed,
    true,
    "parked caller settles promptly before old remote completes after dispose",
  );
  assert.ok(
    rejectedReason instanceof Error && /disposed/i.test(rejectedReason.message),
    "parked caller rejected with disposed error",
  );
});

void test("rereads: disposing owner fences active reread publication", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const scope = createDisposerScope();
  const ledger = testLedger(
    { marks: [], acks: [], notes: [], collapsed: [] },
    { repo: "o/r", number: 1 },
  );
  // oxlint-disable-next-line no-unsafe-type-assertion
  const s: Session = {
    snapshotId: "snapshot-test",
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "b",
    head: "h",
    dir: "",
    ledger,
    state: ledger.state,
    owner: { scope, account: gh.account },
    account: gh.account,
    viewerLogin: "octocat",
    lastReview: null,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
      scopeDeps: createScopeDeps({ account: gh.account, scope, connectivity: gh.connectivity }),
    },
  };
  ledger.attach(s);

  const lookup = {
    login: "bob",
    review: null,
    reviewCommits: [],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: null,
  };

  const gate = Promise.withResolvers<void>();
  gh.github.viewerLastReview = async () => {
    await gate.promise;
    return lookup;
  };

  const active = rereadLastReview(s);
  await turn();
  scope.dispose();
  gate.resolve();
  await active;
  assert.equal(s.viewerLogin, "octocat", "disposed owner still installed new viewer data");
});

void test("rereads: reuse after scope A disposed under scope B still serializes", async (t) => {
  const gh = fakeGitHub(t);
  const scope1 = createDisposerScope();
  const scope2 = createDisposerScope();
  t.after(() => scope2.dispose());

  const controller1 = getRereadController(gh.account, scope1);
  scope1.dispose();
  assert.equal(controller1.isDisposed(), true, "scope1 controller disposed");

  const controller2 = getRereadController(gh.account, scope2);
  assert.equal(controller2.isDisposed(), false, "scope2 gets active controller");

  let runs = 0;
  // oxlint-disable-next-line no-unsafe-type-assertion
  const s: Session = {
    ...withLedger({ marks: [], acks: [], notes: [], collapsed: [] }),
    owner: { scope: scope2, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope: scope2,
      scopeDeps: createScopeDeps({
        account: gh.account,
        scope: scope2,
        connectivity: gh.connectivity,
      }),
    },
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "b",
    head: "h",
    dir: "",
  };

  const gate = Promise.withResolvers<void>();
  gh.github.viewerLastReview = async () => {
    if (++runs === 1) await gate.promise;
    return {
      login: "bob",
      review: null,
      reviewCommits: [],
      reviewCommitsBefore: null,
      baseChanges: [],
      baseTip: null,
    };
  };

  const first = controller2.reread(s);
  await turn();
  const second = controller2.reread(s);
  await turn();
  assert.equal(runs, 1, "second reread is queued behind the first");

  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(runs, 2, "second reread executed after first finished under scope2");
});

void test("rereads: new generation starts without waiting for hung old generation", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const ledger = testLedger(
    { marks: [], acks: [], notes: [], collapsed: [] },
    { repo: "o/r", number: 1 },
  );
  // oxlint-disable-next-line no-unsafe-type-assertion
  const s: Session = {
    snapshotId: "snapshot-test",
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "b",
    head: "h",
    dir: "",
    ledger,
    state: ledger.state,
    owner: { scope, account: gh.account },
    account: gh.account,
    viewerLogin: "octocat",
    lastReview: null,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
      scopeDeps: createScopeDeps({ account: gh.account, scope, connectivity: gh.connectivity }),
    },
  };
  ledger.attach(s);

  const lookup = {
    login: "bob",
    review: null,
    reviewCommits: [],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: null,
  };

  const oldGate = Promise.withResolvers<void>();
  let calls = 0;
  gh.github.viewerLastReview = async () => {
    if (++calls === 1) await oldGate.promise;
    return lookup;
  };

  const old = rereadLastReview(s);
  await turn();
  assert.equal(calls, 1, "G1 started");

  await gh.account.switchUser("tokenB", { id: "U_B", login: "bob" });
  gh.account.advance(60000);
  await gh.account.lease();

  const fresh = rereadLastReview(s);
  await turn();
  const observed = calls;
  oldGate.resolve();
  await Promise.allSettled([old, fresh]);

  assert.equal(observed, 2, "G2 starts before releasing hung G1");
  assert.equal(calls, 2);
});

void test("rereads: releasing old generation drain does not disturb new queue ordering", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const ledger = testLedger(
    { marks: [], acks: [], notes: [], collapsed: [] },
    { repo: "o/r", number: 1 },
  );
  // oxlint-disable-next-line no-unsafe-type-assertion
  const s: Session = {
    snapshotId: "snapshot-test",
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "b",
    head: "h",
    dir: "",
    ledger,
    state: ledger.state,
    owner: { scope, account: gh.account },
    account: gh.account,
    viewerLogin: "octocat",
    lastReview: null,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
      scopeDeps: createScopeDeps({ account: gh.account, scope, connectivity: gh.connectivity }),
    },
  };
  ledger.attach(s);

  const g1Gate = Promise.withResolvers<void>();
  const g2FirstGate = Promise.withResolvers<void>();
  const order: string[] = [];

  gh.github.viewerLastReview = async () => {
    const n = order.length + 1;
    if (n === 1) {
      order.push("g1-start");
      await g1Gate.promise;
      order.push("g1-finish");
      return {
        login: "alice",
        review: null,
        reviewCommits: [],
        reviewCommitsBefore: null,
        baseChanges: [],
        baseTip: null,
      };
    }
    if (n === 2) {
      order.push("g2-first-start");
      await g2FirstGate.promise;
      order.push("g2-first-finish");
      return {
        login: "bob",
        review: null,
        reviewCommits: [],
        reviewCommitsBefore: null,
        baseChanges: [],
        baseTip: null,
      };
    }
    order.push("g2-second-start");
    order.push("g2-second-finish");
    return {
      login: "carol",
      review: null,
      reviewCommits: [],
      reviewCommitsBefore: null,
      baseChanges: [],
      baseTip: null,
    };
  };

  const g1 = rereadLastReview(s);
  await turn();
  assert.deepEqual(order, ["g1-start"]);

  await gh.account.switchUser("tokenB", { id: "U_B", login: "bob" });
  gh.account.advance(60000);
  await gh.account.lease();

  const g2First = rereadLastReview(s);
  await turn();
  assert.deepEqual(order, ["g1-start", "g2-first-start"]);

  const g2Second = rereadLastReview(s);
  await turn();
  assert.deepEqual(order, ["g1-start", "g2-first-start"]);

  // Release G1: its finally/runNext runs, but must not start g2Second early
  g1Gate.resolve();
  await turn();
  await turn();

  assert.deepEqual(order, ["g1-start", "g2-first-start", "g1-finish"]);

  // Release g2First: now g2Second runs in proper order
  g2FirstGate.resolve();
  await Promise.all([g1, g2First, g2Second]);

  assert.deepEqual(order, [
    "g1-start",
    "g2-first-start",
    "g1-finish",
    "g2-first-finish",
    "g2-second-start",
    "g2-second-finish",
  ]);
  assert.equal(s.viewerLogin, "carol", "final viewer login reflects the last completed reread");
});

void test("rereads: disposing owner while reread publication waits at ledger gate abandons install", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const scope = createDisposerScope();
  const ledger = testLedger(
    { marks: [], acks: [], notes: [], collapsed: [] },
    { repo: "o/r", number: 1 },
  );
  // oxlint-disable-next-line no-unsafe-type-assertion
  const s: Session = {
    snapshotId: "snapshot-test",
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "b",
    head: "h",
    dir: "",
    ledger,
    state: ledger.state,
    owner: { scope, account: gh.account },
    account: gh.account,
    viewerLogin: "octocat",
    lastReview: null,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
      scopeDeps: createScopeDeps({ account: gh.account, scope, connectivity: gh.connectivity }),
    },
  };
  ledger.attach(s);

  const lookup = {
    login: "bob",
    review: null,
    reviewCommits: [],
    reviewCommitsBefore: null,
    baseChanges: [],
    baseTip: null,
  };

  gh.github.viewerLastReview = async () => lookup;

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let starts = 0;
  const reader = s.ledger.read(async () => {
    if (++starts <= 3) {
      await s.ledger.publish({ install: () => {} });
    } else {
      entered.resolve();
      await release.promise;
    }
  });

  await entered.promise;
  const at = s.ledger.revision;
  const orig = s.ledger.publish.bind(s.ledger);
  const waiting = Promise.withResolvers<void>();
  // oxlint-disable-next-line typescript/no-explicit-any
  s.ledger.publish = (c: any) => {
    waiting.resolve();
    return orig(c);
  };

  const work = rereadLastReview(s);
  await waiting.promise;
  scope.dispose();
  release.resolve();
  await Promise.all([reader, work]);

  assert.equal(s.viewerLogin, "octocat");
  assert.equal(s.ledger.revision, at);
});

// blameFor
void test("blameFor: product path caches by (history, path, rev, range)", async (t) => {
  const dir = initRepo(t, "purr-blame-");
  const c = commitFile(dir, "file.ts", "line1\nline2\n", "initial");
  const gh = fakeGitHub(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c.oid,
    head: c.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
    },
  };

  const launches = recordLaunches(t);
  const opt = { path: "file.ts", rev: c.oid, from: 1, to: 2, ignoreRevs: false };

  const b1 = await blameFor(session, opt);
  assert.equal(b1.lines.length, 2);
  const blameCount1 = launches.filter(isBlame).length;
  assert.equal(blameCount1, 1, "git blame ran once");

  const b2 = await blameFor(session, opt);
  assert.equal(b1, b2, "same session + key returns cached object");
  assert.equal(
    launches.filter(isBlame).length,
    blameCount1,
    "no new git blame launches on cache hit",
  );

  // Different range runs blame
  await blameFor(session, { path: "file.ts", rev: c.oid, from: 1, to: 1, ignoreRevs: false });
  assert.equal(launches.filter(isBlame).length, 2, "different range runs git blame");
});

// lineMapFor
void test("lineMapFor: product path caches mapping, missing object is uncached", async (t) => {
  const dir = initRepo(t, "purr-linemap-");
  const c1 = commitFile(dir, "f.txt", "1\n2\n", "c1");
  const c2 = commitFile(dir, "f.txt", "1\n2.5\n", "c2");
  const gh = fakeGitHub(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
    },
  };

  const launches = recordLaunches(t);
  const opt = { fromRev: c1.oid, fromPath: "f.txt", toRev: c2.oid, toPath: "f.txt" };

  const lm1 = await lineMapFor(session, opt);
  assert.equal(lm1.status, "mapped");
  const count1 = launches.length;
  assert.ok(count1 > 0);

  const lm2 = await lineMapFor(session, opt);
  assert.deepEqual(lm1, lm2);
  assert.equal(launches.length, count1, "second lineMapFor served from cache");
});

async function exerciseBlobLines(
  dir: string,
  rev: string,
  path: string,
  scope: DisposerScope,
  t: TestContext,
): Promise<WeakRef<object>> {
  const launches = recordLaunches(t);
  // oxlint-disable-next-line no-unsafe-type-assertion
  let sess: Session | null = {
    dir,
    owner: { scope, account: fakeAccount() },
  } as unknown as Session;

  const slice1 = await blobLinesFor(sess, { rev, path, from: 1, to: 2 });
  assert.deepEqual(slice1.lines, ["1", "2"]);
  const launchesFirst = launches.length;
  assert.ok(launchesFirst > 0);

  // Second slice of same blob uses cached content:
  const slice2 = await blobLinesFor(sess, { rev, path, from: 2, to: 3 });
  assert.deepEqual(slice2.lines, ["2", "3"]);
  assert.equal(launches.length, launchesFirst, "second slice served from cached blob content");

  const ref = new WeakRef(sess);
  sess = null;
  return ref;
}

function clobberStack(): number {
  const arr = Array.from({ length: 1024 }, () => 0);
  return arr.reduce((a, b) => a + b, 0);
}

// blobLinesFor & session retirement
void test("blobLinesFor: product path caches whole-blob and releases partition on session retirement", async (t) => {
  const dir = initRepo(t, "purr-bloblines-");
  const c = commitFile(dir, "doc.txt", "1\n2\n3\n", "doc");
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const ref = await exerciseBlobLines(dir, c.oid, "doc.txt", scope, t);

  for (let i = 0; i < 25 && ref.deref() !== undefined; i++) {
    clobberStack();
    await new Promise((r) => setTimeout(r, 20));
    clobberStack();
    // @ts-expect-error Bun test runner
    Bun.gc(true);
  }

  assert.equal(
    ref.deref(),
    undefined,
    "session collected after retirement without explicit delete",
  );
});

// historyFor
void test("historyFor: product path caches file commit history", async (t) => {
  const dir = initRepo(t, "purr-history-");
  const c = commitFile(dir, "h.txt", "initial\n", "first");
  const gh = fakeGitHub(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c.oid,
    head: c.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
    },
  };

  const launches = recordLaunches(t);
  const h1 = await historyFor(session, "h.txt", c.oid);
  assert.ok(h1.commits.length > 0);
  const logCount1 = launches.filter((l) => l.includes("log")).length;
  assert.ok(logCount1 > 0, "git log ran");

  const h2 = await historyFor(session, "h.txt", c.oid);
  assert.equal(h1, h2, "subsequent historyFor served from cache");
  assert.equal(
    launches.filter((l) => l.includes("log")).length,
    logCount1,
    "no new git log launches",
  );
});

// unlistedGenerated
void test("unlistedGenerated: product path caches attributes generated flag", async (t) => {
  const dir = initRepo(t, "purr-gen-");
  commitFile(dir, ".gitattributes", "*.min.js linguist-generated=true\n", "attrs");
  const c = commitFile(dir, "bundle.min.js", "var x=1;\n", "bundle");
  const gh = fakeGitHub(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c.oid,
    head: c.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
    },
  };

  const launches = recordLaunches(t);
  const res1 = await unlistedGenerated(session, ["bundle.min.js"]);
  assert.equal(res1.get("bundle.min.js"), true);
  const count1 = launches.length;
  assert.ok(count1 > 0);

  const res2 = await unlistedGenerated(session, ["bundle.min.js"]);
  assert.equal(res2.get("bundle.min.js"), true);
  assert.equal(launches.length, count1, "served from unlistedGeneratedCache");
});

// renameLookupFor / resolveDiffPaths
void test("resolveDiffPaths: product path caches rename lookup", async (t) => {
  const dir = initRepo(t, "purr-rename-");
  const c1 = commitFile(dir, "old.ts", "content\n", "add old");
  execFileSync("git", ["-C", dir, "mv", "old.ts", "new.ts"]);
  execFileSync("git", ["-C", dir, "commit", "-qm", "rename to new"]);
  const c2Oid = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  const gh = fakeGitHub(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c1.oid,
    head: c2Oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
    },
  };

  const launches = recordLaunches(t);
  const span: [string, string] = [c1.oid, c2Oid];

  const p1 = await resolveDiffPaths(session, span, "new.ts");
  assert.deepEqual(p1, ["old.ts", "new.ts"]);
  const count1 = launches.length;
  assert.ok(count1 > 0);

  const p2 = await resolveDiffPaths(session, span, "new.ts");
  assert.deepEqual(p2, ["old.ts", "new.ts"]);
  assert.equal(launches.length, count1, "subsequent resolveDiffPaths served from cache");
});

// scopeDiffLoad, hidden
void test("the hidden scope load caches its files and does not cache failure", async (t) => {
  const dir = initRepo(t, "purr-hidden-diff-");
  const c1 = commitFile(dir, "f.txt", "1\n", "c1");
  const c2 = commitFile(dir, "f.txt", "2\n", "c2");
  const gh = fakeGitHub(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
    },
  };

  const launches = recordLaunches(t);
  const r1 = await scopeDiffLoad(session, { base: c1.oid, head: c2.oid }, "hidden");
  assert.ok(r1.cached && r1.files.length > 0);
  const count1 = launches.length;
  assert.ok(count1 > 0);

  const r2 = await scopeDiffLoad(session, { base: c1.oid, head: c2.oid }, "hidden");
  assert.equal(r2.files, r1.files);
  assert.equal(launches.length, count1, "second hidden load served from cache");

  // Invalid revisions load nothing and do not cache
  const invalid = await scopeDiffLoad(session, { base: "bad1", head: "bad2" }, "hidden");
  assert.deepEqual(invalid, { files: [], cached: false }, "failure loads nothing");
  const countBefore = launches.length;
  const invalid2 = await scopeDiffLoad(session, { base: "bad1", head: "bad2" }, "hidden");
  assert.deepEqual(invalid2, { files: [], cached: false }, "repeated failure loads nothing");
  assert.ok(launches.length > countBefore, "uncached failure re-queries git");
});

// shapeFor
void test("shapeFor: product path caches diff change regions and joins in flight", async (t) => {
  const dir = initRepo(t, "purr-shape-");
  const c1 = commitFile(dir, "f.txt", "1\n", "c1");
  const c2 = commitFile(dir, "f.txt", "2\n", "c2");
  const gh = fakeGitHub(t);
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "p1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: c1.oid,
    head: c2.oid,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
    },
  };

  const launches = recordLaunches(t);
  // oxlint-disable-next-line no-unsafe-type-assertion
  const opt = {
    // oxlint-disable-next-line no-unsafe-type-assertion
    scope: {
      left: c1.oid,
      right: c2.oid,
    } as unknown as import("../src/scopeResolver.ts").ResolvedScope,
    ignoreWhitespace: false,
  };

  const [res1, res2] = await Promise.all([shapeFor(session, opt), shapeFor(session, opt)]);
  assert.ok(res1.files.length > 0);
  assert.equal(res1.files.length, res2.files.length);
  const count1 = launches.length;
  assert.ok(count1 > 0);

  const res3 = await shapeFor(session, opt);
  assert.equal(res3.files.length, res1.files.length);
  assert.equal(
    launches.length,
    count1,
    "subsequent shapeFor served from cache with no new launches",
  );
});

// review caches
const reviewWire = (key: string, nodes: unknown[]): string =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: { [key]: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
      },
    },
  });

const wireReviewComment = (id: string, state: "SUBMITTED" | "PENDING") => ({
  id,
  databaseId: 7,
  body: `body ${id}`,
  createdAt: "2026-09-01T00:00:00Z",
  url: `https://github.com/octo/smoke/pull/1#discussion_${id}`,
  state,
  viewerCanUpdate: true,
  viewerCanDelete: true,
  author: { login: "octocat", __typename: "User", url: "https://github.com/octocat" },
  originalCommit: null,
  commit: null,
  diffHunk: "@@ -1 +1 @@",
  reactionGroups: [{ content: "HEART", viewerHasReacted: true, reactors: { totalCount: 1 } }],
});

void test("principal change keeps the shared review and drops the viewer review", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondAlways(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_1", reviews: { nodes: [{ id: "PRR_1", body: "" }] } },
        },
      },
    }),
  );
  gh.respondAlways("comments(first:100,after:$endCursor)", reviewWire("comments", []));
  gh.respondAlways("timelineItems(first:100", reviewWire("timelineItems", []));
  gh.respondAlways(
    "reviewThreads(first:50",
    reviewWire("reviewThreads", [
      {
        id: "PRRT_1",
        isResolved: false,
        isOutdated: false,
        path: "f.txt",
        subjectType: "LINE",
        line: 1,
        startLine: null,
        originalLine: 1,
        originalStartLine: null,
        diffSide: "RIGHT",
        startDiffSide: null,
        viewerCanResolve: true,
        viewerCanUnresolve: false,
        comments: {
          nodes: [wireReviewComment("PRRC_1", "SUBMITTED"), wireReviewComment("PRRC_2", "PENDING")],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    ]),
  );
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const dispatch = createAppDispatchState({
    owns: () => true,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    scope,
  });
  t.after(() => dispatch.stop());

  // oxlint-disable-next-line no-unsafe-type-assertion
  const session: Session = {
    repo: "octo/smoke",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "PR_1", number: 1, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base: "0".repeat(40),
    head: "1".repeat(40),
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir: "/nonexistent",
    owner: { scope, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: gh.github,
      connectivity: gh.connectivity,
      scope,
    },
  };
  const payload = await reviewPayload(session, false, {
    pendingDiscards: new Map(),
    capabilities: PROVIDER_COLUMNS.github,
    github: gh.github,
    connectivity: gh.connectivity,
    mergeOutbox: false,
    signedIn: gh.identities.signedIn,
  });
  assert.equal(payload.threads[0]!.viewerCanResolve, true);
  assert.equal(payload.threads[0]!.comments[1]!.pending, true);

  const key = legacyKey({ owner: "octo", repo: "smoke", number: 1 });
  const { shared, viewer } = splitReviewPayload(payload);
  dispatch.sharedReviews.put(key, { kind: "ok", value: shared });
  dispatch.viewerReviews.put(key, { kind: "ok", value: viewer });

  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  const kept = dispatch.sharedReviews.peek(key)?.value;
  assert.ok(kept, "the shared review survives the principal change");
  assert.deepEqual(
    kept.threads[0]!.comments.map((c) => c.id),
    ["PRRC_1"],
    "the shared review holds no pending comment",
  );
  assert.equal(
    dispatch.viewerReviews.peek(key),
    undefined,
    "the viewer review is dropped on the principal change",
  );
});
