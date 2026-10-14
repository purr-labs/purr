// The PR lock between processes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { tryLock } from "../src/prLock.ts";

const worker = new URL("./helpers/lockWorker.ts", import.meta.url).pathname;

const runOnce = (path: string): boolean => {
  const args = [worker, path, "once"];
  const out: unknown = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" }));
  return typeof out === "object" && out !== null && "held" in out && out.held === true;
};

const holder = async (path: string): Promise<ChildProcess> => {
  const args = [worker, path, "hold"];
  const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "inherit"] });
  const lines: unknown[] = await once(child.stdout, "data");
  assert.match(String(lines[0]), /"held":true/);
  return child;
};

void test("a second lock on the same file in the same process is refused", async (t) => {
  const path = join(tmpDir(t, "purr-lock-"), "pr.lock");
  const first = await tryLock(path);
  assert.ok(first);
  assert.equal(await tryLock(path), null);
  first.close();
  first.close();
  const again = await tryLock(path);
  assert.ok(again, "closing the handle frees the lock");
  again.close();
});

void test("another process is refused while this one holds the lock", async (t) => {
  const path = join(tmpDir(t, "purr-lock-"), "pr.lock");
  const lock = await tryLock(path);
  assert.ok(lock);
  assert.equal(runOnce(path), false);
  lock.close();
  assert.equal(runOnce(path), true);
});

void test("a lock held by a killed process is free at once", async (t) => {
  const path = join(tmpDir(t, "purr-lock-"), "pr.lock");
  const child = await holder(path);
  t.after(() => child.kill("SIGKILL"));
  assert.equal(await tryLock(path), null);
  child.kill("SIGKILL");
  await once(child, "exit");
  const lock = await tryLock(path);
  assert.ok(lock, "the kernel released the killed holder's lock");
  lock.close();
});

void test("a holder that closes its handle lets another process take the lock while it keeps running", async (t) => {
  const path = join(tmpDir(t, "purr-lock-"), "pr.lock");
  const child = await holder(path);
  t.after(() => child.kill("SIGKILL"));
  const released = once(child.stdout!, "data");
  child.stdin!.write("release\n");
  await released;
  assert.equal(child.exitCode, null);
  const lock = await tryLock(path);
  assert.ok(lock);
  lock.close();
});
