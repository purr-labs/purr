import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, stat, utimes, writeFile } from "node:fs/promises";
import {
  chmodSync,
  existsSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import {
  acquireFileLock,
  acquireFileLockHandle,
  CredentialLockBusyError,
  LOCK_ORPHAN_MS,
  LOCK_WAIT_MS,
} from "../src/account/credentialLock.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";

const readLockPid = async (path: string): Promise<number | undefined> => {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "pid" in parsed &&
    typeof parsed.pid === "number"
  ) {
    return parsed.pid;
  }
  return undefined;
};

void test("two acquirers serialize", async (t) => {
  const origUmask = process.umask(0o022);
  t.after(() => void process.umask(origUmask));

  const dir = tmpDir(t, "purr-cred-lock-serial-");
  const lockDir = join(dir, "nested");
  const lockPath = join(lockDir, "credentials.lock");

  const release1 = await acquireFileLock(lockPath);
  const dirStat = await stat(lockDir);
  assert.equal(dirStat.mode & 0o777, 0o700, "lock directory must be created with mode 0700");

  const events: string[] = ["acquired-1"];
  let secondResolved = false;

  const secondPromise = acquireFileLock(lockPath, {
    sleep: async () => {
      await new Promise((r) => setTimeout(r, 10));
    },
  }).then((release) => {
    secondResolved = true;
    events.push("acquired-2");
    return release;
  });

  await new Promise((r) => setTimeout(r, 35));
  assert.equal(secondResolved, false, "second acquirer must not resolve before first releases");

  events.push("releasing-1");
  await release1();

  const release2 = await secondPromise;
  assert.equal(secondResolved, true);
  assert.deepEqual(events, ["acquired-1", "releasing-1", "acquired-2"]);

  await release2();
  assert.equal(existsSync(lockPath), false, "release unlinks the lock file when pid matches");
});

void test("a lock whose holder is dead is taken over by exactly one waiter", async (t) => {
  const dir = tmpDir(t, "purr-cred-lock-dead-");
  const lockPath = join(dir, "credentials.lock");
  const deadPid = 999_999;

  await writeFile(lockPath, JSON.stringify({ pid: deadPid, at: Date.now() }), "utf8");

  const opts = {
    waitMs: 100,
    isAlive: (pid: number) => pid !== deadPid,
    sleep: async () => {
      await new Promise((r) => setTimeout(r, 10));
    },
  };

  const results = await Promise.allSettled([
    acquireFileLock(lockPath, opts),
    acquireFileLock(lockPath, opts),
  ]);

  const fulfilled = results.filter(
    (r): r is PromiseFulfilledResult<() => Promise<void>> => r.status === "fulfilled",
  );
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");

  assert.equal(fulfilled.length, 1, "exactly one waiter must win the takeover");
  assert.equal(rejected.length, 1, "the other waiter must not also win the takeover");
  assert.ok(rejected[0]!.reason instanceof CredentialLockBusyError);
  assert.equal(rejected[0]!.reason instanceof GitHubNetworkError, false);

  assert.equal(await readLockPid(lockPath), process.pid);

  await fulfilled[0]!.value();
});

void test("a live holder is never taken over before the orphan age", async (t) => {
  assert.equal(LOCK_WAIT_MS, 20_000);
  assert.equal(LOCK_ORPHAN_MS, 600_000);

  const dir = tmpDir(t, "purr-cred-lock-live-");
  const lockPath = join(dir, "credentials.lock");
  const livePid = 42_424;
  const fiveMinAgoMs = Date.now() - 5 * 60_000;

  await writeFile(lockPath, JSON.stringify({ pid: livePid, at: fiveMinAgoMs }), "utf8");
  const fiveMinAgo = new Date(fiveMinAgoMs);
  await utimes(lockPath, fiveMinAgo, fiveMinAgo);

  await assert.rejects(
    acquireFileLock(lockPath, {
      waitMs: 150,
      orphanMs: LOCK_ORPHAN_MS,
      isAlive: () => true,
      sleep: async () => {},
    }),
    CredentialLockBusyError,
  );

  assert.equal(await readLockPid(lockPath), livePid, "live holder lock file must remain untouched");
});

void test("an empty or unparsable lock file counts as live until the orphan age", async (t) => {
  const dir = tmpDir(t, "purr-cred-lock-corrupt-");
  const lockPath = join(dir, "credentials.lock");

  for (const content of ["", "{not-json", JSON.stringify({ nope: true })]) {
    await writeFile(lockPath, content, "utf8");
    const recent = new Date(Date.now() - 60_000);
    await utimes(lockPath, recent, recent);

    await assert.rejects(
      acquireFileLock(lockPath, {
        waitMs: 150,
        orphanMs: LOCK_ORPHAN_MS,
        isAlive: () => false,
        sleep: async () => {},
      }),
      CredentialLockBusyError,
    );

    const orphanDate = new Date(Date.now() - LOCK_ORPHAN_MS - 5_000);
    await utimes(lockPath, orphanDate, orphanDate);

    const release = await acquireFileLock(lockPath, {
      waitMs: 150,
      orphanMs: LOCK_ORPHAN_MS,
      isAlive: () => false,
      sleep: async () => {},
    });
    await release();
  }
});

void test("a live-looking lock older than the orphan age is taken over", async (t) => {
  const dir = tmpDir(t, "purr-cred-lock-orphan-");
  const lockPath = join(dir, "credentials.lock");
  const reusedPid = 55_555;
  const oldMs = Date.now() - LOCK_ORPHAN_MS - 60_000;

  await writeFile(lockPath, JSON.stringify({ pid: reusedPid, at: oldMs }), "utf8");
  const oldDate = new Date(oldMs);
  await utimes(lockPath, oldDate, oldDate);

  const release = await acquireFileLock(lockPath, {
    waitMs: 150,
    orphanMs: LOCK_ORPHAN_MS,
    isAlive: () => true,
    sleep: async () => {},
  });

  assert.equal(
    await readLockPid(lockPath),
    process.pid,
    "orphan lock must be replaced with current pid",
  );

  // If another process takes over the lock file, our release must not unlink it.
  await writeFile(lockPath, JSON.stringify({ pid: reusedPid, at: Date.now() }), "utf8");
  await release();
  assert.equal(existsSync(lockPath), true, "release must not unlink another holder's lock");
});

void test("a waiter that loses the takeover race does not steal the winner's lock", async (t) => {
  const dir = tmpDir(t, "purr-cred-lock-race-");
  const lockPath = join(dir, "credentials.lock");
  const deadPid = 999_999;
  const winnerPid = 777_777;
  const winnerContent = JSON.stringify({ pid: winnerPid, at: Date.now() });

  await writeFile(lockPath, JSON.stringify({ pid: deadPid, at: Date.now() - 1_000 }), "utf8");

  let firstDeadCheck = true;
  await assert.rejects(
    acquireFileLock(lockPath, {
      waitMs: 150,
      sleep: async () => {},
      isAlive: (pid: number) => {
        if (pid === deadPid && firstDeadCheck) {
          firstDeadCheck = false;
          const p1Stale = `${lockPath}.stale-${winnerPid}`;
          renameSync(lockPath, p1Stale);
          writeFileSync(lockPath, winnerContent, { mode: 0o600 });
          unlinkSync(p1Stale);
          return false;
        }
        return pid === winnerPid;
      },
    }),
    CredentialLockBusyError,
  );

  assert.equal(await readFile(lockPath, "utf8"), winnerContent);
});

/** Timer seams: the heartbeat never fires unless the test ticks it. */
const manualHeartbeat = (): {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  tick: () => void;
  cleared: () => boolean;
} => {
  let fn: (() => void) | null = null;
  let cleared = false;
  return {
    setInterval: (cb) => {
      fn = cb;
      return { manual: true };
    },
    clearInterval: () => {
      cleared = true;
    },
    tick: () => fn?.(),
    cleared: () => cleared,
  };
};

const ageLock = (path: string, ms: number): void => {
  const old = new Date(Date.now() - ms);
  utimesSync(path, old, old);
};

void test("a paused holder is overtaken and its resumed publish is rejected", async (t) => {
  const dir = tmpDir(t, "purr-cred-lock-paused-");
  const lockPath = join(dir, "credentials.lock");

  const timers = manualHeartbeat();
  const a = await acquireFileLockHandle(lockPath, timers);
  assert.equal(a.stillHeld(), true);

  // A pauses past the orphan age: no heartbeat runs, its mtime goes stale.
  ageLock(lockPath, 1_000);
  const b = await acquireFileLockHandle(lockPath, {
    orphanMs: 200,
    waitMs: 150,
    isAlive: () => true,
    sleep: async () => {},
  });
  t.after(() => b.release());
  assert.equal(b.stillHeld(), true);

  // A resumes: it no longer holds the lock, and releasing leaves B's lock alone.
  assert.equal(a.stillHeld(), false);
  await a.release();
  assert.equal(existsSync(lockPath), true);
  assert.equal(b.stillHeld(), true);
  assert.equal(timers.cleared(), true, "release stops the heartbeat");
});

void test("a running holder's heartbeat keeps the lock past the orphan age", async (t) => {
  const dir = tmpDir(t, "purr-cred-lock-heartbeat-");
  const lockPath = join(dir, "credentials.lock");

  const timers = manualHeartbeat();
  const a = await acquireFileLockHandle(lockPath, timers);
  t.after(() => a.release());

  ageLock(lockPath, 1_000);
  const before = statSync(lockPath).mtimeMs;
  timers.tick();
  assert.ok(statSync(lockPath).mtimeMs > before, "the heartbeat refreshes the mtime");

  await assert.rejects(
    acquireFileLockHandle(lockPath, {
      orphanMs: 200,
      waitMs: 150,
      isAlive: () => true,
      sleep: async () => {},
    }),
    CredentialLockBusyError,
  );
  assert.equal(a.stillHeld(), true);
});

void test("the heartbeat beats through the held descriptor, not by reopening the path", async (t) => {
  // chmod cannot take access away on Windows or from root.
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const dir = tmpDir(t, "purr-cred-lock-heldfd-");
  const lockPath = join(dir, "credentials.lock");
  const timers = manualHeartbeat();
  const a = await acquireFileLockHandle(lockPath, timers);
  t.after(async () => {
    if (existsSync(lockPath)) chmodSync(lockPath, 0o600);
    await a.release();
  });
  ageLock(lockPath, 60_000);
  // The path can no longer be opened; the descriptor held since creation still can beat.
  chmodSync(lockPath, 0o000);
  const before = statSync(lockPath).mtimeMs;
  timers.tick();
  assert.ok(statSync(lockPath).mtimeMs > before, "the heartbeat refreshed the mtime");
});

void test("the heartbeat never touches a successor's file", async (t) => {
  const dir = tmpDir(t, "purr-cred-lock-successor-");
  const lockPath = join(dir, "credentials.lock");

  const timers = manualHeartbeat();
  const a = await acquireFileLockHandle(lockPath, timers);

  const successor = join(dir, "successor");
  writeFileSync(successor, JSON.stringify({ pid: process.pid, at: Date.now(), token: "other" }));
  renameSync(successor, lockPath);
  ageLock(lockPath, 60_000);
  const before = statSync(lockPath).mtimeMs;

  timers.tick();
  assert.equal(statSync(lockPath).mtimeMs, before, "the successor's mtime is unchanged");
  assert.equal(a.stillHeld(), false);
  await a.release();
});

void test("release unlinks only a lock that still holds the owner token", async (t) => {
  const dir = tmpDir(t, "purr-cred-lock-token-release-");
  const lockPath = join(dir, "credentials.lock");

  const a = await acquireFileLockHandle(lockPath, manualHeartbeat());
  // Same process id, another holder's token (another store or context in this process).
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), token: "other" }));
  await a.release();
  assert.equal(existsSync(lockPath), true, "another token's lock is not unlinked");

  unlinkSync(lockPath);
  const b = await acquireFileLockHandle(lockPath, manualHeartbeat());
  await b.release();
  assert.equal(existsSync(lockPath), false, "the owner's own lock is unlinked");
  assert.equal(b.stillHeld(), false);
});

void test("release never unlinks a successor's lock swapped in after its token check", async (t) => {
  const dir = tmpDir(t, "purr-cred-lock-release-swap-");
  const lockPath = join(dir, "credentials.lock");
  const successor = JSON.stringify({ pid: process.pid, at: Date.now(), token: "successor" });
  const a = await acquireFileLockHandle(lockPath, {
    ...manualHeartbeat(),
    // A pauses after reading its own token; B takes over and writes its own lock file.
    beforeReleaseUnlink: () => {
      const next = join(dir, "next");
      writeFileSync(next, successor);
      renameSync(next, lockPath);
    },
  });
  await a.release();
  assert.equal(existsSync(lockPath), true, "the successor's lock file stays");
  assert.equal(await readFile(lockPath, "utf8"), successor);
});
