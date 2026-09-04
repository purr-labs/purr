// The per-clone fetch queue (design §6, tests 8–10): foreground FIFO,
// background admitted only when no foreground caller is queued, a background
// section never pre-empted, and a rejecting section still releasing the lock.
//
// Pure: no git, no fs, no timers of its own.

import { test } from "node:test";
import assert from "node:assert/strict";

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createFetchQueue } from "../src/fetchQueue.ts";
import { fetchPullRequest } from "../src/git.ts";
import { initShallowClone, makeScratchRemote, scratchGitResult } from "./helpers/scratchRemote.ts";
import { tmpDir } from "./helpers/tmp.ts";

/**
 * Flushes the microtask queue. Admission is deliberately one microtask behind
 * the previous section's settle (see `runExclusive`'s own comment), so a test
 * that asserts "and then the next one started" has to let that tick happen.
 */
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A promise plus its own resolve — the handle a test uses to hold a section open. */
const gate = (): { promise: Promise<void>; open: () => void } => {
  let release: (() => void) | null = null;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, open: () => release?.() };
};

/* ------------------------------------------------------------------ test 8 */

void test("two foreground callers run strictly in order; different dirs run concurrently", async () => {
  const queue = createFetchQueue();
  const order: string[] = [];
  let inFlight = 0;
  let peak = 0;

  const section = (dir: string, label: string, hold: Promise<void>): Promise<string> =>
    queue.runExclusive(dir, {}, async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      order.push(`${label}:start`);
      await hold;
      order.push(`${label}:end`);
      inFlight -= 1;
      return label;
    });

  const first = gate();
  const second = gate();
  const a1 = section("/clone/a", "a1", first.promise);
  const a2 = section("/clone/a", "a2", second.promise);

  // a2 has not started: same dir, and a1 holds the lock.
  await tick();
  assert.deepEqual(order, ["a1:start"]);
  assert.equal(queue.waiting("/clone/a"), 1);

  // A DIFFERENT dir is not blocked by either.
  const other = gate();
  const b1 = section("/clone/b", "b1", other.promise);
  await tick();
  assert.deepEqual(order, ["a1:start", "b1:start"]);
  assert.equal(peak, 2, "two dirs really do overlap");

  first.open();
  assert.equal(await a1, "a1");
  await tick();
  assert.deepEqual(order.slice(0, 4), ["a1:start", "b1:start", "a1:end", "a2:start"]);
  second.open();
  other.open();
  assert.deepEqual(await Promise.all([a2, b1]), ["a2", "b1"]);
  // Never two sections of the SAME dir at once.
  const perDir = order.filter((entry) => entry.startsWith("a"));
  assert.deepEqual(perDir, ["a1:start", "a1:end", "a2:start", "a2:end"]);
});

/* ------------------------------------------------------------------ test 9 */

void test("a background caller yields to a waiting foreground one, and is never pre-empted once running", async () => {
  const queue = createFetchQueue();
  const dir = "/clone/deep";
  const order: string[] = [];

  const section = (label: string, background: boolean, hold: Promise<void>): Promise<void> =>
    queue.runExclusive(dir, { background }, async () => {
      order.push(`${label}:start`);
      await hold;
      order.push(`${label}:end`);
    });

  // (a) A foreground caller is RUNNING, a background step is enqueued NEXT,
  // and only then a second foreground caller arrives — which must still be
  // admitted BEFORE the background step. Enqueue order alone (plain FIFO)
  // would put the step second; priority is what puts it last.
  const holdFg1 = gate();
  const holdFg2 = gate();
  const holdBg = gate();
  const fg1 = section("fg1", false, holdFg1.promise);
  const bg = section("bg", true, holdBg.promise);
  const fg2 = section("fg2", false, holdFg2.promise);
  await tick();
  assert.deepEqual(order, ["fg1:start"]);

  holdFg1.open();
  await fg1;
  await tick();
  assert.deepEqual(
    order,
    ["fg1:start", "fg1:end", "fg2:start"],
    "the waiting foreground goes next",
  );
  holdFg2.open();
  await fg2;
  await tick();
  assert.deepEqual(
    order.slice(-1),
    ["bg:start"],
    "the background step only runs once nothing else is queued",
  );
  holdBg.open();
  await bg;

  // (b) A foreground arrival DURING a background section waits for exactly
  // that section — not for a whole job (the next background step, enqueued
  // while the foreground caller is waiting, goes after it).
  order.length = 0;
  const holdStep1 = gate();
  const holdStep2 = gate();
  const holdLate = gate();
  const step1 = section("step1", true, holdStep1.promise);
  await tick();
  assert.deepEqual(order, ["step1:start"]);
  const late = section("late", false, holdLate.promise);
  const step2 = section("step2", true, holdStep2.promise);
  holdStep1.open();
  await step1;
  await tick();
  assert.deepEqual(order, ["step1:start", "step1:end", "late:start"]);
  holdLate.open();
  await late;
  await tick();
  holdStep2.open();
  await step2;
  await tick();
  assert.deepEqual(order, [
    "step1:start",
    "step1:end",
    "late:start",
    "late:end",
    "step2:start",
    "step2:end",
  ]);
});

/* ----------------------------------------------------------------- test 10 */

void test("a rejecting section releases the lock and propagates its error", async () => {
  const queue = createFetchQueue();
  const dir = "/clone/boom";
  const ran: string[] = [];

  const failing = queue.runExclusive(dir, {}, () => {
    ran.push("failing");
    throw new Error("shallow.lock': File exists.");
  });
  const next = queue.runExclusive(dir, {}, () => {
    ran.push("next");
    return "ok";
  });

  await assert.rejects(failing, /shallow\.lock/);
  assert.equal(await next, "ok");
  assert.deepEqual(ran, ["failing", "next"]);
  // The lane is fully drained — nothing left holding the dir.
  assert.equal(queue.waiting(dir), 0);
  assert.equal(await queue.runExclusive(dir, {}, () => "after"), "after");
});

/* --------------------------------------- the contention the queue exists for */

/**
 * The shape without a queue, pinned against real git: while a `shallow.lock`
 * exists in a clone, a fetch does not WAIT — it fails, exit 128. The queue is
 * what keeps purr's own two writers from ever producing that, and this test is
 * the evidence that the failure mode is real rather than theoretical.
 */
void test("git's own shallow.lock makes a concurrent fetch FAIL, and the queue serialises purr's two writers past it", async (t) => {
  const root = tmpDir(t, "purr-lock-contention-");
  const fixture = makeScratchRemote(root, { baseCommits: 15, prCommits: 3 });
  const dir = initShallowClone(fixture, join(root, "cache"));
  const pr = {
    number: fixture.number,
    baseRefName: "main",
    commits: fixture.prCommits.map((oid) => ({ oid })),
    baseRefOid: fixture.mergeBase,
  };
  await fetchPullRequest(pr, dir);

  // Hold git's own lock and watch a deepen step lose.
  const lock = join(dir, "shallow.lock");
  writeFileSync(lock, "");
  const blocked = scratchGitResult(
    dir,
    "fetch",
    "--deepen=5",
    "origin",
    "+refs/heads/*:refs/heads/*",
  );
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /shallow\.lock': File exists/);
  rmSync(lock);

  // Through the queue, the same two writers are ordered and both succeed —
  // the background step only starts once the foreground fetch has finished.
  const queue = createFetchQueue();
  const order: string[] = [];
  const foreground = fetchPullRequest(pr, dir, undefined, queue).then(() => order.push("fetch"));
  const step = queue.runExclusive(dir, { background: true }, () => {
    order.push("deepen");
    return scratchGitResult(dir, "fetch", "--deepen=5", "origin", "+refs/heads/*:refs/heads/*");
  });
  await foreground;
  const result = await step;
  assert.deepEqual(order, ["fetch", "deepen"]);
  assert.equal(result.status, 0, result.stderr);
});
