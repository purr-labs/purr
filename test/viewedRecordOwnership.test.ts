// Owed-Viewed records (`<pr>.viewed.json`) follow the state file's ownership rule: only the
// process holding the PR's lock creates, rewrites or removes one. No age ends a record; the
// storage sweep removes only a record whose PR state file is gone.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createViewedSync } from "../src/viewedSync.ts";
import { createPrOwners, OwnedElsewhereError } from "../src/prOwners.ts";
import { createStorageJanitor } from "../src/storage.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { viewedTarget } from "./helpers/viewedTarget.ts";
import { githubKey } from "./helpers/changeKeys.ts";

const worker = new URL("./helpers/ownerWorker.ts", import.meta.url).pathname;
const KEY = "o/r#1";
const DAY_MS = 24 * 60 * 60 * 1000;

/** A throwaway state and cache dir for this test. */
const useDirs = (t: TestContext): string => {
  const state = tmpDir(t, "purr-viewed-own-state-");
  const cache = tmpDir(t, "purr-viewed-own-cache-");
  const prior = { state: process.env.PURR_STATE_DIR, cache: process.env.PURR_CACHE_DIR };
  process.env.PURR_STATE_DIR = state;
  process.env.PURR_CACHE_DIR = cache;
  t.after(() => {
    if (prior.state === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prior.state;
    if (prior.cache === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = prior.cache;
  });
  return state;
};

const spawnOwner = (stateDir: string) =>
  spawn(process.execPath, [worker, stateDir, "o/r", "1"], { stdio: ["pipe", "pipe", "inherit"] });
type OwnerProcess = ReturnType<typeof spawnOwner>;

/** Another purr process holding `o/r#1`'s ownership lock until it is told to release. */
const otherProcessOwns = async (t: TestContext, stateDir: string): Promise<OwnerProcess> => {
  const child = spawnOwner(stateDir);
  t.after(() => child.kill("SIGKILL"));
  const lines: unknown[] = await once(child.stdout, "data");
  const report: unknown = JSON.parse(String(lines[0]));
  assert.ok(typeof report === "object" && report !== null && "held" in report && report.held);
  return child;
};

const release = async (child: OwnerProcess): Promise<void> => {
  child.stdin.write("release\n");
  await once(child.stdout, "data");
};

/** A controller writing as a confirmed @octocat, its records gated on `owners`. */
const controller = async (t: TestContext, owners: ReturnType<typeof createPrOwners>) => {
  const gh = fakeGitHub(t, {
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat")],
    }),
  });
  await gh.account.ready;
  const sync = createViewedSync({ github: gh.github, owns: (key) => owners.holds(githubKey(key)) });
  t.after(() => sync.resetForTests());
  return sync;
};

/** A push that fails: the path's local decision is owed to GitHub, so a record is written. */
const failPush = (sync: ReturnType<typeof createViewedSync>, path: string) =>
  sync.pushViewedChanges(KEY, viewedTarget("PR_1"), [{ path, reviewed: false }], async () => {
    throw new Error("offline");
  });

const recordOf = (stateDir: string): string => join(stateDir, "o__r__1.viewed.json");

const writeRecord = (stateDir: string, owner: string, paths: string[]): string => {
  const body = JSON.stringify({ version: 2, owner, paths });
  writeFileSync(recordOf(stateDir), body);
  return body;
};

void test("a process without the PR's lock neither writes nor removes its owed-Viewed record", async (t) => {
  const stateDir = useDirs(t);
  const other = await otherProcessOwns(t, stateDir);
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  await assert.rejects(owners.forHost("github.com").acquire("o/r", 1), OwnedElsewhereError);
  const sync = await controller(t, owners);

  // Create: nothing lands on disk.
  await failPush(sync, "a.ts");
  assert.equal(existsSync(recordOf(stateDir)), false, "no record created without the lock");

  // The owner's record: neither rewritten nor removed from here.
  const body = writeRecord(stateDir, "U_octocat", ["b.ts"]);
  const later = await controller(t, owners);
  await failPush(later, "c.ts");
  assert.equal(readFileSync(recordOf(stateDir), "utf8"), body, "not rewritten");
  later.forget(KEY);
  assert.equal(readFileSync(recordOf(stateDir), "utf8"), body, "not removed by forget");
  const gone = writeRecord(stateDir, "U_removed", ["b.ts"]);
  (await controller(t, owners)).loadOwed(KEY);
  assert.equal(readFileSync(recordOf(stateDir), "utf8"), gone, "a stale owner's is not removed");

  // Once this process owns the PR, the same controller writes and removes it.
  await release(other);
  await owners.forHost("github.com").acquire("o/r", 1);
  const owner = await controller(t, owners);
  await failPush(owner, "d.ts");
  assert.deepEqual(JSON.parse(readFileSync(recordOf(stateDir), "utf8")).paths, ["d.ts"]);
  owner.forget(KEY);
  assert.equal(existsSync(recordOf(stateDir)), false, "the owner removes it");
});

void test("an owed-Viewed record survives 60 days offline and the storage sweep", async (t) => {
  const stateDir = useDirs(t);
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  await owners.forHost("github.com").acquire("o/r", 1);
  const sync = await controller(t, owners);
  await failPush(sync, "a.ts");
  assert.equal(existsSync(recordOf(stateDir)), true);
  // purr quits; nobody owns the PR while the sweep runs.
  await owners.closeAll();

  const janitor = createStorageJanitor({
    now: () => Date.now() + 60 * DAY_MS,
    scope: createDisposerScope(),
  });
  t.after(() => janitor.dispose());
  await janitor.sweep();

  assert.equal(existsSync(recordOf(stateDir)), true, "60 days on, the record stays");
  const next = createPrOwners();
  t.after(() => next.closeAll());
  await next.forHost("github.com").acquire("o/r", 1);
  const restarted = await controller(t, next);
  restarted.loadOwed(KEY);
  assert.equal(restarted.keepsLocalDecision(KEY, "a.ts"), true, "the local unmark still stands");
});

void test("the storage sweep removes an owed-Viewed record whose PR state file is gone", async (t) => {
  const stateDir = useDirs(t);
  const janitor = createStorageJanitor({ scope: createDisposerScope() });
  t.after(() => janitor.dispose());

  // Owned elsewhere: left to that process, even with its state file gone.
  const other = await otherProcessOwns(t, stateDir);
  writeRecord(stateDir, "U_octocat", ["a.ts"]);
  rmSync(join(stateDir, "o__r__1.json"));
  await janitor.sweep();
  assert.equal(existsSync(recordOf(stateDir)), true, "another process's PR is left alone");

  // Nobody owns it and its progress was cleared: swept.
  await release(other);
  await janitor.sweep();
  assert.equal(existsSync(recordOf(stateDir)), false, "the orphaned record is swept");

  // A record whose state file exists stays.
  writeFileSync(join(stateDir, "o__r__2.json"), "{}");
  writeFileSync(
    join(stateDir, "o__r__2.viewed.json"),
    JSON.stringify({ version: 2, owner: "U_octocat", paths: ["a.ts"] }),
  );
  await janitor.sweep();
  assert.equal(existsSync(join(stateDir, "o__r__2.viewed.json")), true);
});

void test("a pending Viewed push keeps the PR owned until its failure is owed on disk", async (t) => {
  const stateDir = useDirs(t);
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  const ledger = await owners.forHost("github.com").acquire("o/r", 1);
  const sync = await controller(t, owners);
  // The server's release hook.
  owners.onRelease(() => sync.released(KEY));

  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  void sync.queueViewedChanges(KEY, viewedTarget("PR_1"), [{ path: "a.ts", reviewed: false }], {
    sessionHeadOid: "head",
    fetchHeadOid: async () => "head",
    debounceMs: 0,
    admit: () => ledger.admit(),
    push: async () => {
      started.resolve();
      await answer.promise;
      throw new Error("offline");
    },
  });
  await started.promise;

  // The tab closes and the PR is let go (budget pressure) while the push is out.
  let released = false;
  const releasing = owners.release(githubKey(KEY)).then(() => {
    released = true;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(released, false, "the PR stays owned while its push is pending");

  answer.resolve();
  await releasing;
  assert.deepEqual(
    JSON.parse(readFileSync(recordOf(stateDir), "utf8")).paths,
    ["a.ts"],
    "the failed unmark is owed on disk for the next owner",
  );
});

void test("a process that owns the PR again reads the record another owner wrote meanwhile", async (t) => {
  const stateDir = useDirs(t);
  const a = createPrOwners();
  t.after(() => a.closeAll());
  const syncA = await controller(t, a);
  a.onRelease(() => syncA.released(KEY));

  await a.forHost("github.com").acquire("o/r", 1);
  syncA.loadOwed(KEY);
  assert.equal(existsSync(recordOf(stateDir)), false, "nothing owed yet");
  await a.release(githubKey(KEY));

  // Another process owns the PR and owes a sync for b.ts.
  const b = createPrOwners();
  t.after(() => b.closeAll());
  await b.forHost("github.com").acquire("o/r", 1);
  await failPush(await controller(t, b), "b.ts");
  await b.release(githubKey(KEY));

  await a.forHost("github.com").acquire("o/r", 1);
  syncA.loadOwed(KEY);
  assert.equal(syncA.keepsLocalDecision(KEY, "b.ts"), true, "b.ts's unmark is protected");
  await failPush(syncA, "c.ts");
  assert.deepEqual(
    JSON.parse(readFileSync(recordOf(stateDir), "utf8")).paths.toSorted(),
    ["b.ts", "c.ts"],
    "the next whole-record write keeps b.ts",
  );
});

void test("a reconciliation begun under an earlier ownership settles nothing under a later one", async (t) => {
  const stateDir = useDirs(t);
  writeRecord(stateDir, "U_octocat", ["x.ts"]);
  const a = createPrOwners();
  t.after(() => a.closeAll());
  const syncA = await controller(t, a);
  a.onRelease(() => syncA.released(KEY));
  await a.forHost("github.com").acquire("o/r", 1);
  syncA.loadOwed(KEY);

  const answer = Promise.withResolvers<void>();
  const reconciling = syncA.reconcileAfterRefresh(KEY, () => answer.promise);
  await a.release(githubKey(KEY));

  // Another owner owes x.ts again, then A owns the PR again.
  const b = createPrOwners();
  t.after(() => b.closeAll());
  await b.forHost("github.com").acquire("o/r", 1);
  await failPush(await controller(t, b), "x.ts");
  await b.release(githubKey(KEY));
  await a.forHost("github.com").acquire("o/r", 1);
  syncA.loadOwed(KEY);

  answer.resolve();
  await reconciling;
  assert.deepEqual(
    JSON.parse(readFileSync(recordOf(stateDir), "utf8")).paths,
    ["x.ts"],
    "the earlier reconciliation did not settle the later owner's x.ts",
  );
});

void test("owning the PR again resends only what the reloaded record owes, not an earlier owner's retries", async (t) => {
  useDirs(t);
  const a = createPrOwners();
  t.after(() => a.closeAll());
  const syncA = await controller(t, a);
  a.onRelease(() => syncA.released(KEY));

  // A fails to unmark a.ts, then lets the PR go.
  await a.forHost("github.com").acquire("o/r", 1);
  await failPush(syncA, "a.ts");
  await a.release(githubKey(KEY));

  // B marks a.ts viewed, which settles the owed sync and clears the record.
  const b = createPrOwners();
  t.after(() => b.closeAll());
  await b.forHost("github.com").acquire("o/r", 1);
  const syncB = await controller(t, b);
  syncB.loadOwed(KEY);
  await syncB.pushViewedChanges(
    KEY,
    viewedTarget("PR_1"),
    [{ path: "a.ts", reviewed: true }],
    async () => {},
  );
  await b.release(githubKey(KEY));

  // A owns the PR again and unmarks c.ts: only c.ts goes out.
  await a.forHost("github.com").acquire("o/r", 1);
  syncA.loadOwed(KEY);
  const sent: [string, boolean][] = [];
  await syncA.pushViewedChanges(
    KEY,
    viewedTarget("PR_1"),
    [{ path: "c.ts", reviewed: false }],
    async (_id, p, v) => {
      sent.push([p, v]);
    },
  );
  assert.deepEqual(sent, [["c.ts", false]], "the stale a.ts unmark is not resent");
});

for (const cancel of ["stop", "forget"] as const) {
  void test(`${cancel} ends a dispatched push's ledger admission at once, and its late answer writes nothing`, async (t) => {
    const stateDir = useDirs(t);
    const owners = createPrOwners();
    // Not awaited: a held admission must fail the test, not hang its teardown.
    t.after(() => void owners.closeAll());
    const ledger = await owners.forHost("github.com").acquire("o/r", 1);
    const sync = await controller(t, owners);
    const started = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    void sync.queueViewedChanges(KEY, viewedTarget("PR_1"), [{ path: "a.ts", reviewed: false }], {
      sessionHeadOid: "head",
      fetchHeadOid: async () => "head",
      debounceMs: 0,
      admit: () => ledger.admit(),
      push: async () => {
        started.resolve();
        await answer.promise;
        throw new Error("offline");
      },
    });
    await started.promise;
    assert.equal(ledger.admitted, 1, "the dispatched push holds the PR");

    if (cancel === "stop") sync.stop();
    else sync.forget(KEY);
    assert.equal(ledger.admitted, 0, "admission ended at once");

    answer.resolve();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(existsSync(recordOf(stateDir)), false, "the late failure wrote nothing");
  });
}
