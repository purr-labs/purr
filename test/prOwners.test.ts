import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ensureLocalProvidersRoot,
  localChangeDir,
  localChangeFiles,
} from "../src/providers/local/namespace.ts";
import { testChangeId } from "./helpers/localProvider.ts";
import { tmpDir } from "./helpers/tmp.ts";
import * as store from "../src/state.ts";
import { tryLock } from "../src/prLock.ts";
import {
  createPrOwners,
  OwnedElsewhereError,
  OwnerBudgetError,
  type PrOwnersOptions,
} from "../src/prOwners.ts";
import { NotOwnerError } from "../src/ledger.ts";
import { githubChangeRef, locatorOf } from "../src/providers/dispatch.ts";
import { githubKey } from "./helpers/changeKeys.ts";

const withStateDir = (t: TestContext): string => {
  const dir = tmpDir(t, "purr-owners-");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  return dir;
};

/** A lock table shared by registries standing in for separate processes. */
const fakeLocks = () => {
  const taken = new Set<string>();
  return {
    taken,
    tryLock: (path: string) => {
      if (taken.has(path)) return Promise.resolve(null);
      taken.add(path);
      return Promise.resolve({ close: () => void taken.delete(path) });
    },
  };
};

void test("acquiring raises the stored epoch and serves the state read under the lock", async (t) => {
  withStateDir(t);
  store.save(
    "octo/smoke",
    1,
    { ...store.load("octo/smoke", 1, "github.com"), epoch: 6, title: "on disk" },
    "github.com",
  );
  const owners = createPrOwners({
    tryLock: fakeLocks().tryLock,
    info: () => ({ port: 4100, cwd: "/w" }),
  });
  const ledger = await owners.forHost("github.com").acquire("octo/smoke", 1);
  assert.equal(ledger.epoch, 7);
  assert.equal(ledger.state.title, "on disk");
  assert.equal(store.load("octo/smoke", 1, "github.com").epoch, 7, "persisted before serving");
  assert.equal(
    await owners.forHost("github.com").acquire("octo/smoke", 1),
    ledger,
    "a held PR answers its ledger",
  );
  const owner: unknown = JSON.parse(
    readFileSync(store.ownerFileFor("octo/smoke", 1, "github.com"), "utf8"),
  );
  assert.ok(typeof owner === "object" && owner !== null);
  assert.equal("port" in owner && owner.port, 4100);
  assert.equal("cwd" in owner && owner.cwd, "/w");
});

void test("a PR another process holds is refused, naming that owner", async (t) => {
  withStateDir(t);
  const locks = fakeLocks();
  const a = createPrOwners({ tryLock: locks.tryLock, info: () => ({ port: 4100, cwd: "/a" }) });
  const b = createPrOwners({ tryLock: locks.tryLock, info: () => ({ port: 4200, cwd: "/b" }) });
  await a.forHost("github.com").acquire("octo/smoke", 1);
  await assert.rejects(b.forHost("github.com").acquire("octo/smoke", 1), (error: unknown) => {
    assert.ok(error instanceof OwnedElsewhereError);
    assert.equal(error.owner?.port, 4100);
    assert.match(error.message, /port 4100, in \/a/);
    return true;
  });
  assert.ok(await b.forHost("github.com").acquire("octo/smoke", 2), "another PR opens as today");
});

void test("past the budget the least recently used PR without a lease is released, and reopening raises its epoch", async (t) => {
  withStateDir(t);
  const released: string[] = [];
  let clock = 0;
  const owners = createPrOwners({
    budget: 2,
    now: () => clock,
    tryLock: fakeLocks().tryLock,
    onRelease: (ledger) => released.push(ledger.name),
  });
  const one = await owners.forHost("github.com").acquire("o/r", 1);
  clock = 1;
  await owners.forHost("github.com").acquire("o/r", 2);
  clock = 2;
  one.admit()(); // PR 1 used last
  clock = 3;
  await owners.forHost("github.com").acquire("o/r", 3);
  assert.deepEqual(released, ["o/r#2"]);
  assert.deepEqual(owners.held().toSorted(), ["o/r#1", "o/r#3"]);
  const two = await owners.forHost("github.com").acquire("o/r", 2);
  assert.deepEqual(released, ["o/r#2", "o/r#1"]);
  assert.equal(two.epoch, 2, "reopening raises the epoch");
  assert.throws(() => one.persist(), NotOwnerError, "a save by the released owner is refused");
  assert.equal(store.load("o/r", 1, "github.com").epoch, 1);
});

void test("a leased PR is never released; with no idle PR the open is refused", async (t) => {
  withStateDir(t);
  let clock = 0;
  const owners = createPrOwners({ budget: 1, now: () => clock, tryLock: fakeLocks().tryLock });
  await owners.forHost("github.com").acquire("o/r", 1);
  const disconnect = owners.connect("w1");
  owners.lease("w1", 1, [githubKey("O/R#1")]);
  await assert.rejects(owners.forHost("github.com").acquire("o/r", 2), OwnerBudgetError);
  disconnect();
  clock = 59_999;
  await assert.rejects(owners.forHost("github.com").acquire("o/r", 2), OwnerBudgetError);
  clock = 60_000;
  assert.ok(
    await owners.forHost("github.com").acquire("o/r", 2),
    "the lease lapsed a minute after the stream dropped",
  );
  assert.deepEqual(owners.held(), ["o/r#2"]);
});

void test("a reload keeps the lease, and a reconnect within the minute keeps it too", (t) => {
  withStateDir(t);
  let clock = 0;
  const owners = createPrOwners({ now: () => clock, tryLock: fakeLocks().tryLock });
  const first = owners.connect("w1");
  owners.lease("w1", 1, [githubKey("o/r#1")]);
  const second = owners.connect("w1"); // the new stream opens before the old one closes
  first();
  clock = 120_000;
  assert.ok(owners.leased(githubKey("o/r#1")), "one stream is still open");
  second();
  clock = 150_000;
  assert.ok(owners.leased(githubKey("o/r#1")));
  const third = owners.connect("w1");
  clock = 500_000;
  assert.ok(owners.leased(githubKey("o/r#1")), "reconnected within the minute");
  third();
  assert.deepEqual(owners.leasedKeys(), new Set([githubKey("o/r#1")]));
  clock = 560_001;
  assert.equal(owners.leased(githubKey("o/r#1")), false);
  assert.deepEqual(owners.leasedKeys(), new Set());
});

void test("an older lease update never replaces a newer one, and other windows still protect a PR", (t) => {
  withStateDir(t);
  const owners = createPrOwners({ tryLock: fakeLocks().tryLock });
  owners.connect("a");
  owners.connect("b");
  owners.lease("a", 2, [githubKey("o/r#2")]);
  owners.lease("a", 1, [githubKey("o/r#1")]);
  assert.equal(owners.leased(githubKey("o/r#1")), false);
  assert.ok(owners.leased(githubKey("o/r#2")));
  owners.lease("b", 1, [githubKey("o/r#2")]);
  owners.lease("a", 3, []);
  assert.ok(owners.leased(githubKey("o/r#2")));
});

void test("two opens at the budget release two different PRs and never hold more than the budget", async (t) => {
  withStateDir(t);
  const locks = fakeLocks();
  let clock = 0;
  let most = 0;
  const owners = createPrOwners({
    budget: 3,
    now: () => ++clock,
    tryLock: async (path) => {
      const lock = await locks.tryLock(path);
      most = Math.max(most, locks.taken.size);
      return lock;
    },
  });
  for (const n of [1, 2, 3]) await owners.forHost("github.com").acquire("o/r", n);
  const [a, b] = await Promise.all([
    owners.forHost("github.com").acquire("o/r", 4),
    owners.forHost("github.com").acquire("o/r", 5),
  ]);
  assert.ok(a && b);
  assert.deepEqual(owners.held().toSorted(), ["o/r#3", "o/r#4", "o/r#5"]);
  assert.ok(most <= 3, `held at most ${most} locks`);
});

void test("release waits for admitted requests; a request arriving meanwhile is refused", async (t) => {
  withStateDir(t);
  const owners = createPrOwners({ tryLock: fakeLocks().tryLock });
  const ledger = await owners.forHost("github.com").acquire("o/r", 1);
  const end = ledger.admit();
  const releasing = owners.release(githubKey("o/r#1"));
  assert.throws(() => ledger.admit(), NotOwnerError);
  assert.equal(owners.forHost("github.com").get("o/r", 1), undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(owners.held(), ["o/r#1"], "the lock is held until the request ends");
  end();
  await releasing;
  assert.deepEqual(owners.held(), []);
});

void test("acquiring a PR that is being released waits for the release, then acquires it fresh", async (t) => {
  withStateDir(t);
  const owners = createPrOwners({ tryLock: fakeLocks().tryLock });
  const first = await owners.forHost("github.com").acquire("o/r", 1);
  const end = first.admit();
  const releasing = owners.release(githubKey("o/r#1"));
  const reopening = owners.forHost("github.com").acquire("o/r", 1);
  end();
  await releasing;
  const second = await reopening;
  assert.notEqual(second, first);
  assert.equal(second.epoch, first.epoch + 1);
});

void test("with the real lock, two registries in one process get exactly one owner", async (t) => {
  withStateDir(t);
  const a = createPrOwners({ tryLock });
  const b = createPrOwners({ tryLock });
  const results = await Promise.allSettled([
    a.forHost("github.com").acquire("o/r", 1),
    b.forHost("github.com").acquire("o/r", 1),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  await a.closeAll();
  await b.closeAll();
  assert.ok(
    await createPrOwners({ tryLock }).forHost("github.com").acquire("o/r", 1),
    "closing released the lock",
  );
});

void test("what fails once a PR is held never leaves it with two owners", async (suite) => {
  const failure = new Error("failed for the test");
  const fail = (): never => {
    throw failure;
  };
  const inPlaceOfOwnerFile = (): string => store.ownerFileFor("octo/smoke", 1, "github.com");
  const cases: { what: string; options?: PrOwnersOptions; logged: RegExp; logs?: boolean }[] = [
    { what: "what its owner file says", options: { info: fail }, logged: /failed for the test/ },
    { what: "its owner file", logged: /EISDIR|directory/ },
    { what: "the first listener", options: { onAcquire: fail }, logged: /failed for the test/ },
    { what: "a later listener", logged: /failed for the test/ },
    {
      what: "a listener, and the log",
      options: { onAcquire: fail },
      logged: /failed/,
      logs: false,
    },
  ];
  for (const { what, options = {}, logged, logs = true } of cases) {
    // oxlint-disable-next-line no-await-in-loop -- one at a time: the state directory is the environment's
    await suite.test(what, async (t) => {
      withStateDir(t);
      const errors = t.mock.method(console, "error", () => {
        if (!logs) throw new Error("no log either");
      });
      const told: string[] = [];
      const a = createPrOwners(options);
      const b = createPrOwners();
      if (what === "its owner file") mkdirSync(inPlaceOfOwnerFile(), { recursive: true });
      if (what === "a later listener") a.onAcquire(fail);
      a.onAcquire((ledger) => told.push(ledger.name));

      const ledger = await a.forHost("github.com").acquire("octo/smoke", 1);
      assert.deepEqual(told, ["octo/smoke#1"], "the other listeners hear of it");
      assert.equal(errors.mock.callCount(), 1);
      assert.match(String(errors.mock.calls[0]?.arguments[0]), /octo\/smoke#1/);
      assert.match(String(errors.mock.calls[0]?.arguments.at(-1)), logged);
      await assert.rejects(b.forHost("github.com").acquire("octo/smoke", 1), OwnedElsewhereError);
      assert.equal(await a.forHost("github.com").acquire("octo/smoke", 1), ledger);

      if (what === "its owner file") rmSync(inPlaceOfOwnerFile(), { recursive: true });
      await a.closeAll();
      const next = await b.forHost("github.com").acquire("octo/smoke", 1);
      assert.equal(next.epoch, ledger.epoch + 1);
      assert.throws(() => ledger.persist(), NotOwnerError);
      await b.closeAll();
    });
  }
});

void test("what fails before a PR is held leaves nothing held", async (t) => {
  withStateDir(t);
  const a = createPrOwners();
  const b = createPrOwners();
  const change = githubChangeRef("github.com", { owner: "octo", repo: "smoke", number: 1 });
  const prepare = () => Promise.reject(new Error("not ready"));
  await assert.rejects(a.acquireChange(change, { prepare }), /not ready/);
  assert.deepEqual(a.held(), []);
  assert.ok(await b.acquireChange(change), "its lock is free");
  await b.closeAll();
});

void test("the port reaches every held PR's owner file, also after one that fails", async (t) => {
  withStateDir(t);
  const errors = t.mock.method(console, "error", () => {});
  let failing = false;
  const owners = createPrOwners({
    info: () => {
      if (!failing) return { port: null, cwd: "/w" };
      failing = false;
      throw new Error("failed for the test");
    },
  });
  await owners.forHost("github.com").acquire("octo/smoke", 1);
  await owners.forHost("github.com").acquire("octo/smoke", 2);
  failing = true;
  owners.setPort(4100);
  assert.equal(errors.mock.callCount(), 1);
  const second = readFileSync(store.ownerFileFor("octo/smoke", 2, "github.com"), "utf8");
  assert.match(second, /"port":4100/);
  await owners.closeAll();
});

void test("a PR with a request running is never released to make room; with no idle PR the open is refused", async (t) => {
  withStateDir(t);
  const owners = createPrOwners({ budget: 1, tryLock: fakeLocks().tryLock });
  const busy = await owners.forHost("github.com").acquire("o/r", 1);
  const end = busy.admit();
  await assert.rejects(owners.forHost("github.com").acquire("o/r", 2), OwnerBudgetError);
  assert.equal(busy.closing, false);
  end();
  assert.ok(await owners.forHost("github.com").acquire("o/r", 2), "idle once its request ended");
});

void test("closeAll covers an acquisition still waiting for its lock", async (t) => {
  withStateDir(t);
  const locks = fakeLocks();
  let letLock: (() => void) | undefined;
  const owners = createPrOwners({
    tryLock: async (path) => {
      await new Promise<void>((resolve) => (letLock = resolve));
      return locks.tryLock(path);
    },
  });
  const pending = owners.forHost("github.com").acquire("o/r", 1);
  await new Promise((resolve) => setImmediate(resolve));
  const closing = owners.closeAll();
  letLock?.();
  await assert.rejects(pending, NotOwnerError);
  await closing;
  assert.deepEqual(owners.held(), []);
  assert.equal(locks.taken.size, 0, "the late lock was let go");
  await assert.rejects(owners.forHost("github.com").acquire("o/r", 2), NotOwnerError);
});

void test("closeAll waits for every PR, also when one cannot be let go", async (t) => {
  withStateDir(t);
  const logged = t.mock.method(console, "error", () => {});
  const owners = createPrOwners({ tryLock: fakeLocks().tryLock });
  const github = owners.forHost("github.com");
  await github.acquire("o/r", 1);
  const served = (await github.acquire("o/r", 2)).admit();
  // PR 1's owner file is a directory now: the release that removes it fails.
  const owner = store.ownerFileFor("o/r", 1, "github.com");
  rmSync(owner);
  mkdirSync(owner);

  let settled = false;
  const closing = owners.closeAll().finally(() => {
    settled = true;
  });
  closing.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false, "PR 2's request still runs");
  served();
  await closing;
  assert.ok(!owners.held().includes("o/r#2"));
  assert.deepEqual(
    logged.mock.calls.map(({ arguments: [line] }) => line),
    ["purr: releasing o/r#1 failed"],
  );
});

void test("a PR that can't be let go stays among its own host's being released", async (t) => {
  withStateDir(t);
  const owners = createPrOwners({ tryLock: fakeLocks().tryLock });
  const github = owners.forHost("github.com");
  const ghe = owners.forHost("ghe.example.com");
  for (const host of [github, ghe]) await host.acquire("o/r", 1);
  assert.deepEqual(github.releasing(), []);
  const owner = store.ownerFileFor("o/r", 1, "github.com");
  rmSync(owner);
  mkdirSync(owner);
  const ref = { owner: "o", repo: "r", number: 1 };

  const stuck = github.release(ref);
  assert.deepEqual(github.releasing(), [ref]);
  await assert.rejects(stuck);
  assert.deepEqual(github.releasing(), [ref]);
  assert.deepEqual(ghe.releasing(), []);
  await ghe.release(ref);
  assert.deepEqual(ghe.releasing(), []);
});

void test("a PR that can't be let go takes its slot, and stops no other host's PR from opening", async (t) => {
  withStateDir(t);
  const logged = t.mock.method(console, "error", () => {});
  const owners = createPrOwners({ budget: 2, tryLock: fakeLocks().tryLock });
  const github = owners.forHost("github.com");
  await owners.forHost("ghe.example.com").acquire("o/r", 1);
  await github.acquire("o/r", 1);
  const owner = store.ownerFileFor("o/r", 1, "ghe.example.com");
  rmSync(owner);
  mkdirSync(owner);

  for (const number of [2, 3]) {
    await github.acquire("o/r", number);
    assert.deepEqual(owners.held(), ["o/r#1", `o/r#${number}`]);
  }
  assert.deepEqual(
    logged.mock.calls.map(({ arguments: [line] }): unknown => line),
    ["purr: releasing o/r#1 failed"],
  );
});

void test("a presence update renews the leases of a window whose stream is not open", (t) => {
  withStateDir(t);
  let clock = 0;
  const owners = createPrOwners({ now: () => clock, tryLock: fakeLocks().tryLock });
  owners.lease("w1", 1, [githubKey("o/r#1")]);
  clock = 50_000;
  owners.lease("w1", 2, [githubKey("o/r#1")]);
  clock = 70_000;
  assert.ok(owners.leased(githubKey("o/r#1")));
  clock = 110_001;
  assert.equal(owners.leased(githubKey("o/r#1")), false);
});

void test("acquiring a state file from before lastInteractionAt keeps its recents position", async (t) => {
  const dir = withStateDir(t);
  const file = `${dir}/o__r__1.json`;
  writeFileSync(file, JSON.stringify({ title: "old" }));
  const then = new Date("2025-01-01T00:00:00Z");
  utimesSync(file, then, then);
  await createPrOwners({ tryLock: fakeLocks().tryLock }).forHost("github.com").acquire("o/r", 1);
  assert.equal(store.listSessions("github.com")[0]?.lastInteractionAt, then.toISOString());
});

void test("opens racing at the budget fill it, and never more than it", async (t) => {
  withStateDir(t);
  const one = createPrOwners({ budget: 1, tryLock: fakeLocks().tryLock });
  const pair = await Promise.allSettled([
    one.forHost("github.com").acquire("o/r", 1),
    one.forHost("github.com").acquire("o/r", 2),
  ]);
  assert.equal(pair.filter((r) => r.status === "fulfilled").length, 1);
  const owners = createPrOwners({ budget: 32, tryLock: fakeLocks().tryLock });
  const results = await Promise.allSettled(
    Array.from({ length: 33 }, (_, i) => owners.forHost("github.com").acquire("o/r", i + 1)),
  );
  // The 33rd takes the place of an idle one, or is refused when none is idle
  // yet; either way the 32 earlier opens all succeed and no more are held.
  assert.ok(results.slice(0, 32).every((r) => r.status === "fulfilled"));
  assert.equal(owners.held().length, 32);
});

void test("a held PR's lock file, owner file, and state file are protected from deletion and owner file is deleted only on release", async (t) => {
  const dir = withStateDir(t);
  const owners = createPrOwners({ tryLock });
  await owners.forHost("github.com").acquire("octo/smoke", 1);
  const lockPath = store.lockFileFor("octo/smoke", 1, "github.com");
  const ownerPath = store.ownerFileFor("octo/smoke", 1, "github.com");
  const statePath = join(dir, "octo__smoke__1.json");

  assert.ok(existsSync(lockPath), "lock file must exist while owned");
  assert.ok(existsSync(ownerPath), "owner file must exist while owned");
  assert.ok(existsSync(statePath), "state file must exist while owned");

  // Releasing the PR deletes the owner file, but leaves lock and state files intact
  await owners.release(githubKey("octo/smoke#1"));
  assert.ok(!existsSync(ownerPath), "owner file must be deleted on release");
  assert.ok(existsSync(lockPath), "lock file must remain on release");
  assert.ok(existsSync(statePath), "state file must remain on release");
});

void test("a local change whose state directory is planted as a link is refused before its lock is taken", async (t) => {
  withStateDir(t);
  ensureLocalProvidersRoot("state");
  const change = await testChangeId();
  const dir = localChangeDir("state", change.provider, change.name, change.number);
  const elsewhere = tmpDir(t, "purr-owners-elsewhere-");
  mkdirSync(dirname(dir), { recursive: true });
  symlinkSync(elsewhere, dir);
  const locked: string[] = [];
  const owners = createPrOwners({
    tryLock: (path) => {
      locked.push(path);
      return fakeLocks().tryLock(path);
    },
  });
  await assert.rejects(owners.acquireChange(change), /does not lead where expected/);
  assert.deepEqual(locked, []);
  assert.deepEqual(readdirSync(elsewhere), []);
});

void test("a local change's lock, owner and state live in its own namespace directory", async (t) => {
  withStateDir(t);
  const change = await testChangeId();
  const files = localChangeFiles(change.provider, change.name, change.number);
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  const ledger = await owners.acquireChange(change);
  assert.equal(ledger.key, change.locator);
  assert.equal(existsSync(files.owner), true);
  assert.equal(JSON.parse(readFileSync(files.state, "utf8")).epoch, 1);
});

void test("a link planted at the owner file's temporary path is not written through", async (t) => {
  withStateDir(t);
  ensureLocalProvidersRoot("state");
  const change = await testChangeId();
  const files = localChangeFiles(change.provider, change.name, change.number);
  mkdirSync(files.dir, { recursive: true });
  const outside = join(tmpDir(t, "purr-owners-outside-"), "kept.json");
  writeFileSync(outside, "kept");
  const temp = `${files.owner}.${process.pid}.tmp`;
  symlinkSync(outside, temp);
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  await owners.acquireChange(change);
  // The republish a port change makes is refused the same way.
  owners.setPort(4321);
  assert.equal(readFileSync(outside, "utf8"), "kept");
  assert.equal(lstatSync(temp).isSymbolicLink(), true);
});

const GHE = "ghe.example";

void test("the same PR on two hosts is two locks, two files and two leases", async (t) => {
  withStateDir(t);
  const locks = fakeLocks();
  const owners = createPrOwners({ tryLock: locks.tryLock });
  const [dotcom, ghe] = [owners.forHost("github.com"), owners.forHost(GHE)];
  store.save("o/r", 1, { ...store.load("o/r", 1, GHE), title: "on ghe" }, GHE);

  const one = await dotcom.acquire("o/r", 1);
  assert.equal(ghe.holds({ owner: "o", repo: "r", number: 1 }), false);
  assert.equal(ghe.get("o/r", 1), undefined);
  const two = await ghe.acquire("O/R", 1);
  assert.notEqual(one, two);
  assert.equal(dotcom.get("O/R", 1), one, "a name in another case is the same PR");
  assert.equal(ghe.get("o/r", 1), two);
  assert.deepEqual([one.state.title, two.state.title], [undefined, "on ghe"]);
  assert.deepEqual(
    [...locks.taken].toSorted(),
    [store.lockFileFor("o/r", 1, "github.com"), store.lockFileFor("o/r", 1, GHE)].toSorted(),
  );
  assert.ok(existsSync(store.ownerFileFor("o/r", 1, "github.com")));
  assert.ok(existsSync(store.ownerFileFor("o/r", 1, GHE)));

  owners.lease("w1", 1, [githubKey("o/r#1", GHE)]);
  assert.equal(ghe.leased({ owner: "O", repo: "R", number: 1 }), true);
  assert.equal(dotcom.leased({ owner: "o", repo: "r", number: 1 }), false);

  await dotcom.release({ owner: "O", repo: "R", number: 1 });
  assert.equal(owners.holds(githubKey("o/r#1")), false);
  assert.equal(owners.holds(githubKey("o/r#1", GHE)), true);
  assert.equal(ghe.get("o/r", 1), two);
  assert.ok(!existsSync(store.ownerFileFor("o/r", 1, "github.com")));
  assert.ok(existsSync(store.ownerFileFor("o/r", 1, GHE)));
});

void test("one host's listeners never hear of another host's PR", async (t) => {
  withStateDir(t);
  const owners = createPrOwners({ tryLock: fakeLocks().tryLock });
  const heard: string[] = [];
  const listen = (host: string): (() => void) => {
    const view = owners.forHost(host);
    const stops = [
      view.onAcquire((_ledger, { owner, repo, number }) => {
        heard.push(`${host} acquired ${owner}/${repo}#${number}`);
      }),
      view.onRelease((_ledger, { owner, repo, number }) => {
        heard.push(`${host} released ${owner}/${repo}#${number}`);
      }),
    ];
    return () => stops.forEach((stop) => stop());
  };
  const stopDotcom = listen("github.com");
  // A host is the same however it is spelled.
  listen("GHE.example");
  ensureLocalProvidersRoot("state");
  await owners.acquireChange(await testChangeId());
  assert.deepEqual(heard, [], "a local change is on no host");

  await owners.forHost(GHE).acquire("O/R", 1);
  await owners.forHost("github.com").acquire("o/r", 2);
  await owners.forHost(GHE).release({ owner: "o", repo: "r", number: 1 });
  assert.deepEqual(heard, [
    "GHE.example acquired o/r#1",
    "github.com acquired o/r#2",
    "GHE.example released o/r#1",
  ]);
  stopDotcom();
  await owners.closeAll();
  assert.equal(heard.length, 3, "a stopped listener hears nothing more");
});

void test("two hosts share one budget: the oldest idle PR goes, whichever host it is on", async (t) => {
  withStateDir(t);
  let clock = 0;
  const owners = createPrOwners({
    budget: 2,
    now: () => ++clock,
    tryLock: fakeLocks().tryLock,
  });
  const [dotcom, ghe] = [owners.forHost("github.com"), owners.forHost(GHE)];
  await dotcom.acquire("o/r", 1);
  await ghe.acquire("o/r", 1);
  await ghe.acquire("o/r", 2);
  assert.equal(dotcom.get("o/r", 1), undefined, "github.com's was the oldest");
  assert.ok(ghe.get("o/r", 1));
  await dotcom.acquire("o/r", 3);
  assert.equal(ghe.get("o/r", 1), undefined, "then the other host's");
  assert.ok(ghe.get("o/r", 2));
  assert.equal(owners.held().length, 2);
});

void test("with every PR stuck, an open is refused at once, on either host", async (t) => {
  withStateDir(t);
  const logged = t.mock.method(console, "error", () => {});
  const owners = createPrOwners({ budget: 2, tryLock: fakeLocks().tryLock });
  const hosts = ["github.com", GHE];
  for (const host of hosts) {
    await owners.forHost(host).acquire("o/r", 1);
    const owner = store.ownerFileFor("o/r", 1, host);
    rmSync(owner);
    mkdirSync(owner);
  }
  const lines = (): unknown[] => logged.mock.calls.map(({ arguments: [line] }) => line);
  const failed = ["purr: releasing o/r#1 failed", "purr: releasing o/r#1 failed"];
  // The first open tries to let both go; the later ones ask nothing of either again.
  for (const host of [...hosts, ...hosts]) {
    await assert.rejects(owners.forHost(host).acquire("o/r", 2), OwnerBudgetError);
    assert.deepEqual(lines(), failed);
  }
  assert.deepEqual(owners.held(), ["o/r#1", "o/r#1"]);
});

void test("opens racing on two hosts at the budget never hold more than it", async (t) => {
  withStateDir(t);
  const locks = fakeLocks();
  let most = 0;
  const owners = createPrOwners({
    budget: 2,
    tryLock: async (path) => {
      const lock = await locks.tryLock(path);
      most = Math.max(most, locks.taken.size);
      return lock;
    },
  });
  const views = [owners.forHost("github.com"), owners.forHost(GHE)];
  const race = async (number: number) =>
    await Promise.allSettled(views.map((view) => view.acquire("o/r", number)));
  const served = (results: readonly PromiseSettledResult<unknown>[]): boolean[] =>
    results.map(({ status }) => status === "fulfilled");

  assert.deepEqual(served(await race(1)), [true, true]);
  assert.deepEqual(served(await race(2)), [true, true], "both idle PRs make room");
  // One of the two is in use now, which leaves one slot: whoever finds none is told so.
  const inUse = views[0]!.get("o/r", 2)?.admit();
  assert.ok(inUse);
  const results = await race(3);
  assert.ok(served(results).includes(true));
  for (const result of results) {
    if (result.status === "rejected") assert.ok(result.reason instanceof OwnerBudgetError);
  }
  assert.equal(owners.held().length, 2);
  assert.equal(most, 2);
  inUse();
});

const SMOKE = "github:github.com:octo/smoke#1";

void test("a release says so at once, then waits for its steps before the lock goes", async (t) => {
  withStateDir(t);
  const locks = fakeLocks();
  const owners = createPrOwners({ tryLock: locks.tryLock });
  const other = createPrOwners({ tryLock: locks.tryLock });
  const ledger = await owners.forHost("github.com").acquire("octo/Smoke", 1);
  const end = ledger.admit();
  const told: string[] = [];
  const saved = Promise.withResolvers<void>();
  owners.onReleasing((change) => {
    told.push(`releasing ${locatorOf(change)}`);
    // What it admitted gives up on this, or it would wait for itself.
    queueMicrotask(end);
  });
  owners.beforeUnlock(async (change) => {
    told.push(`step ${locatorOf(change)}`);
    await saved.promise;
  });
  owners.onRelease(() => told.push("released"));
  const releasing = owners.release(githubKey("octo/smoke#1"));
  assert.deepEqual(told, [`releasing ${SMOKE}`]);
  await new Promise(setImmediate);
  assert.deepEqual(told.slice(1), [`step ${SMOKE}`]);
  await assert.rejects(other.forHost("github.com").acquire("octo/smoke", 1), OwnedElsewhereError);
  saved.resolve();
  await releasing;
  assert.deepEqual(told.slice(2), ["released"]);
  await other.forHost("github.com").acquire("octo/smoke", 1);
});

void test("a step that fails is logged and keeps no lock; one taken back is not run", async (t) => {
  withStateDir(t);
  const logged = t.mock.method(console, "error", () => {});
  const locks = fakeLocks();
  const owners = createPrOwners({ tryLock: locks.tryLock });
  const unsubscribe = owners.beforeUnlock(() => Promise.reject(new Error("full")));
  await owners.forHost("github.com").acquire("octo/smoke", 1);
  await owners.release(githubKey("octo/smoke#1"));
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(locks.taken.size, 0);
  unsubscribe();
  await owners.forHost("github.com").acquire("octo/smoke", 1);
  await owners.release(githubKey("octo/smoke#1"));
  assert.equal(logged.mock.callCount(), 1);
});

void test("whichever listener fails in a release, the rest of it is done, and its lock goes", async (t) => {
  withStateDir(t);
  const logged = t.mock.method(console, "error", () => {});
  const locks = fakeLocks();
  const owners = createPrOwners({
    tryLock: locks.tryLock,
    onRelease: () => {
      throw new Error("the first");
    },
  });
  const told: string[] = [];
  const failing = (what: string) => () => {
    told.push(what);
    throw new Error(what);
  };
  owners.onReleasing(failing("releasing"));
  owners.onReleasing(() => void told.push("releasing too"));
  owners.beforeUnlock(failing("step"));
  owners.beforeUnlock(async () => void told.push("step too"));
  owners.onRelease(failing("released"));
  owners.onRelease(() => void told.push("released too"));
  const github = owners.forHost("github.com");
  await github.acquire("octo/smoke", 1);
  await owners.release(githubKey("octo/smoke#1"));
  assert.deepEqual(told, [
    "releasing",
    "releasing too",
    "step",
    "step too",
    "released",
    "released too",
  ]);
  assert.equal(logged.mock.callCount(), 4);
  assert.equal(locks.taken.size, 0);
  assert.deepEqual(owners.held(), []);
  await github.acquire("octo/smoke", 1);
});

void test("a change is used alone: under its lock here, or one taken for that, never another's", async (t) => {
  withStateDir(t);
  const locks = fakeLocks();
  const owners = createPrOwners({ tryLock: locks.tryLock });
  const other = createPrOwners({ tryLock: locks.tryLock });
  const go = Promise.withResolvers<void>();
  let uses = 0;
  const using = async (): Promise<void> => {
    uses += 1;
    await go.promise;
  };
  // Nobody has it: another purr is kept out, and an open here waits rather than being refused.
  const borrowed = owners.exclusively(SMOKE, using);
  await new Promise(setImmediate);
  assert.equal(uses, 1);
  assert.equal(await other.exclusively(SMOKE, using), false);
  await assert.rejects(other.forHost("github.com").acquire("octo/smoke", 1), OwnedElsewhereError);
  let opened = false;
  const opening = owners
    .forHost("github.com")
    .acquire("octo/smoke", 1)
    .then((ledger) => {
      opened = true;
      return ledger;
    });
  await new Promise(setImmediate);
  assert.equal(opened, false);
  go.resolve();
  assert.equal(await borrowed, true);
  await opening;
  // Held here, it is used as it is, and not let go meanwhile.
  const more = Promise.withResolvers<void>();
  const held = owners.exclusively(SMOKE, () => more.promise);
  let released = false;
  const releasing = owners.release(githubKey("octo/smoke#1")).then(() => (released = true));
  await new Promise(setImmediate);
  assert.equal(released, false);
  more.resolve();
  assert.equal(await held, true);
  await releasing;
  // One that fails lets go too.
  await assert.rejects(
    owners.exclusively(SMOKE, () => Promise.reject(new Error("no"))),
    /no/,
  );
  assert.equal(locks.taken.size, 0);
  // The same pull request on another host is another change, with a lock of its own.
  await owners.forHost("github.com").acquire("octo/smoke", 1);
  const elsewhere = "github:ghe.example.com:octo/smoke#1";
  mkdirSync(dirname(store.lockFileFor("octo/smoke", 1, "ghe.example.com")), { recursive: true });
  assert.equal(
    await owners.exclusively(elsewhere, async () => {
      assert.equal(locks.taken.size, 2);
    }),
    true,
  );
  assert.equal(await owners.exclusively("nonsense", using), false);
  await owners.closeAll();
  assert.equal(await owners.exclusively(SMOKE, using), false);
  assert.equal(uses, 1);
});

void test("a change that can't be let go is refused at once, not waited for", async (t) => {
  withStateDir(t);
  const owners = createPrOwners({ tryLock: fakeLocks().tryLock });
  await owners.forHost("github.com").acquire("octo/smoke", 1);
  const owner = store.ownerFileFor("octo/smoke", 1, "github.com");
  rmSync(owner);
  mkdirSync(owner);
  await assert.rejects(owners.release(githubKey("octo/smoke#1")));
  assert.equal(await owners.exclusively(SMOKE, () => assert.fail("it was used")), false);
});

void test("a local change nobody opened is used alone without making its folder", async (t) => {
  const state = withStateDir(t);
  const owners = createPrOwners({ tryLock: fakeLocks().tryLock });
  let used = false;
  const run = async (): Promise<void> => void (used = true);
  assert.equal(await owners.exclusively("testlocal:local:sandbox#1", run), true);
  assert.equal(used, true);
  assert.deepEqual(readdirSync(state), []);
});

void test("listeners hear of accepted lease updates, and of leases that lapse with nothing asked", async (t) => {
  withStateDir(t);
  const owners = createPrOwners({ leaseGraceMs: 40, tryLock: fakeLocks().tryLock });
  const heard: string[][] = [];
  const stop = owners.onLeases(() => heard.push([...owners.leasedKeys()]));
  const first = owners.connect("a");
  owners.lease("a", 2, [githubKey("O/r#1"), githubKey("o/r#2")]);
  owners.lease("a", 1, []);
  assert.deepEqual(heard, [[githubKey("o/r#1"), githubKey("o/r#2")]]);
  first();
  const second = owners.connect("a");
  await sleep(80);
  assert.equal(heard.length, 1, "it came back within its time");
  second();
  await sleep(80);
  assert.deepEqual(heard.slice(1), [[]]);
  // One whose stream never connects keeps its leases by each update.
  owners.lease("b", 1, [githubKey("o/r#3")]);
  await sleep(25);
  owners.lease("b", 2, [githubKey("o/r#3")]);
  await sleep(25);
  assert.deepEqual(heard.slice(2), [[githubKey("o/r#3")], [githubKey("o/r#3")]]);
  await sleep(60);
  assert.deepEqual(heard.slice(4), [[]]);
  stop();
  owners.lease("b", 3, [githubKey("o/r#3")]);
  assert.equal(heard.length, 5);
});
