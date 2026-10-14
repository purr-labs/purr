// Two processes claiming one PR get exactly one owner
// (review-revision spec §2.5, §5 item 5).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { tmpDir } from "./helpers/tmp.ts";

const worker = new URL("./helpers/ownerWorker.ts", import.meta.url).pathname;

interface Claim {
  child: ChildProcess;
  held: boolean;
  epoch?: number;
}

const claim = async (t: TestContext, dir: string, number = 1): Promise<Claim> => {
  const args = [worker, dir, "octo/smoke", String(number)];
  const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  const lines: unknown[] = await once(child.stdout, "data");
  const report: unknown = JSON.parse(String(lines[0]));
  assert.ok(typeof report === "object" && report !== null && "held" in report);
  return {
    child,
    held: report.held === true,
    ...("epoch" in report && typeof report.epoch === "number" ? { epoch: report.epoch } : {}),
  };
};

void test("one owner, and the next claim after a kill raises the epoch", async (t) => {
  const dir = tmpDir(t, "purr-own-proc-");
  const owner = await claim(t, dir);
  assert.equal(owner.held, true);
  const refused = await claim(t, dir);
  assert.equal(refused.held, false, "a second process is refused");
  owner.child.kill("SIGKILL");
  await once(owner.child, "exit");
  const next = await claim(t, dir);
  assert.equal(next.held, true, "the kernel let the killed owner's lock go");
  assert.equal(next.epoch, (owner.epoch ?? 0) + 1);
});

void test("two processes on different PRs both own theirs", async (t) => {
  const dir = tmpDir(t, "purr-own-proc-");
  const one = await claim(t, dir, 1);
  const two = await claim(t, dir, 2);
  assert.equal(one.held, true);
  assert.equal(two.held, true);
});

void test("racing processes get exactly one owner", async (t) => {
  const dir = tmpDir(t, "purr-own-proc-");
  const claims = await Promise.all([1, 2, 3, 4].map(() => claim(t, dir)));
  assert.equal(claims.filter((c) => c.held).length, 1);
});
