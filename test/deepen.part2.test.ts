// The deepen job (design §6, tests 11–18): the progress grammar, the failure
// classifier, the stepped loop against a real path remote, single-flight,
// resume, retry/backoff, `stopAll`, and the adaptive step controller.
//
// The loop tests that need timing or a specific failure inject `spawn`, `now`
// and `sleep`; the one end-to-end test drives real `git fetch --deepen` against
// the scratch fixture. No network, no `gh` (`commitsTotal` is injected).

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

import { tmpDir } from "./helpers/tmp.ts";

import { createDeepener, MAX_DEEPEN_STEPS, reapTempPacks, spawnDeepenStep } from "../src/deepen.ts";
import type { Deepener, DeepenerOptions, DeepenSpawn } from "../src/deepen.ts";
import { createFetchQueue } from "../src/fetchQueue.ts";
import { fetchPullRequest, isShallowRepository } from "../src/git.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { createDisposerScope } from "../src/cache.ts";
import { sizeOfDir } from "../src/storage.ts";
import { withEnv } from "./helpers/env.ts";
import {
  initEmptyClone,
  initShallowClone,
  makeScratchRemote,
  scratchGit,
  type ScratchRemote,
} from "./helpers/scratchRemote.ts";

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** What a step resolves with — the shape `StepHandle.done` carries. */
type StepResult = { status: number | null; signal: string | null; stderr: string };

/** Real git, so these tests genuinely deepen a real clone. */
const realSpawn: DeepenSpawn = spawnDeepenStep;

/** Spins the event loop until `predicate` holds, or fails the test. */
/**
 * Waits on the CLOCK, not on an iteration count. An iteration budget only
 * looked like it worked because each poll used to do real work (a `du`-shaped
 * walk of the clone and a git spawn); once `state()` gained a short read cache
 * the same 20,000 iterations flew past in about a second and every job-completes
 * assertion started timing out. Real elapsed time is what these tests actually
 * mean.
 */
const until = async (
  predicate: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 30_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for: ${what}`);
};

/* ----------------------------- the fixture the loop tests run against */

/**
 * Every deepener created since the current test's fixture was built.
 *
 * `shallowFixture` registers a hook that stops all of them BEFORE that fixture's
 * scratch directory is removed, and that ordering is the entire point: `t.after`
 * hooks run in REGISTRATION order, so a `stopAll` registered at creation time —
 * necessarily after the fixture exists — would run AFTER the `rmSync`, leaving a
 * real `git fetch` child writing into a directory being deleted underneath it.
 * That race is what `tmpDir`'s `rmSync` retries were papering over, and a test
 * that fails or times out (so its assertions never get to stop the job) is
 * exactly when it bites.
 */
let liveDeepeners: Deepener[] = [];
const defaultGh = fakeGitHub();

/** `createDeepener`, tracked for the hook above. */
const newDeepener = (options: Partial<DeepenerOptions> = {}): Deepener => {
  const scope = options.scope ?? createDisposerScope();
  const deepener = createDeepener({ github: defaultGh.github, scope, ...options });
  liveDeepeners.push(deepener);
  return deepener;
};

const shallowFixture = (
  t: TestContext,
  label: string,
): Promise<{ fixture: ScratchRemote; dir: string; repo: string }> => {
  // Registered BEFORE `tmpDir`, so it runs before the removal it protects.
  const tracked: Deepener[] = [];
  liveDeepeners = tracked;
  t.after(() => {
    for (const deepener of tracked) deepener.stopAll();
  });
  const root = tmpDir(t, `purr-${label}-`);
  const fixture = makeScratchRemote(root, { baseCommits: 40, prCommits: 3 });
  const dir = initShallowClone(fixture, join(root, "cache"));
  const repo = `${fixture.owner}/${fixture.repo}`;
  return fetchPullRequest(
    {
      number: fixture.number,
      baseRefName: "main",
      commits: fixture.prCommits.map((oid) => ({ oid })),
    },
    { dir, managed: true, mergeBase: fixture.mergeBase, account: defaultGh.account },
  ).then(async () => {
    assert.equal(await isShallowRepository(dir), true, "the fixture clone must start shallow");
    return { fixture, dir, repo };
  });
};

void test("a step reaps the tmp_pack debris a killed fetch left, and the inventory never counted it", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-tmppack");
  const packDir = join(dir, "objects", "pack");
  mkdirSync(packDir, { recursive: true });
  const debris = ["tmp_pack_abc123", "tmp_idx_abc123"];
  for (const name of debris) writeFileSync(join(packDir, name), "x".repeat(4096));
  const realPack = join(packDir, "keep-me.pack");
  writeFileSync(realPack, "y".repeat(4096));

  // Never inventory: git's own prune waits two weeks, and counting the debris
  // made a SIGKILLed download look like permanent disk usage, which then drove
  // the size cap to evict OTHER repos.
  const withDebris = sizeOfDir(dir);
  rmSync(join(packDir, "tmp_pack_abc123"));
  rmSync(join(packDir, "tmp_idx_abc123"));
  assert.equal(withDebris, sizeOfDir(dir), "tmp packs must not count toward the cache's size");
  for (const name of debris) writeFileSync(join(packDir, name), "x".repeat(4096));

  // Directly, and then through a real step.
  assert.equal(reapTempPacks(dir), 2);
  assert.ok(existsSync(realPack), "a real pack must survive");
  for (const name of debris) writeFileSync(join(packDir, name), "x".repeat(4096));
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: realSpawn,
  });
  await deepener.ensure(dir, repo);
  await until(async () => (await deepener.state(dir, repo)).state === "full", "the job to finish");
  for (const name of debris) {
    assert.ok(!existsSync(join(packDir, name)), `${name} must be gone`);
  }
  assert.ok(existsSync(realPack));
});

void test("a record whose first read failed is not kept: the next call reads again", async () => {
  let reads = 0;
  const deepener = newDeepener({
    exists: () => true,
    sizeOf: () => 0,
    isShallow: () => {
      reads++;
      if (reads === 1) return Promise.reject(new Error("first read"));
      return false;
    },
  });
  await assert.rejects(deepener.state("/unused", "o/r"), /first read/);
  assert.equal((await deepener.state("/unused", "o/r")).state, "full");
});

for (const stop of ["cancel", "stopAll"] as const) {
  void test(`an ensure still reading when ${stop} runs never starts a job after it`, async (t) => {
    const dir = tmpDir(t, "purr-deepen-pending-");
    initEmptyClone(dir, "o/r");
    const read: { entered: () => void; release: (n: number) => void } = {
      entered: () => {},
      release: () => {},
    };
    const reading = new Promise<void>((resolve) => {
      read.entered = resolve;
    });
    let reads = 0;
    let spawns = 0;
    const deepener = newDeepener({
      queue: createFetchQueue(),
      exists: () => true,
      isShallow: () => true,
      shallowRoots: () => new Set(),
      sizeOf: () => 0,
      commitsTotal: () => Promise.resolve(100),
      commitsLocal: () => {
        reads++;
        if (reads > 1) return 5;
        read.entered();
        return new Promise<number>((resolve) => {
          read.release = resolve;
        });
      },
      spawn: () => {
        spawns++;
        const step: { finish: (result: StepResult) => void } = { finish: () => {} };
        return {
          done: new Promise<StepResult>((resolve) => {
            step.finish = resolve;
          }),
          kill: () => step.finish({ status: null, signal: "SIGTERM", stderr: "" }),
        };
      },
    });
    // An automatic ensure waits on its first read...
    const older = deepener.ensure(dir, "o/r");
    await reading;
    // ...while an explicit one starts the job, which is then stopped.
    await deepener.ensure(dir, "o/r", { consented: true });
    await until(() => spawns === 1, "the started job's first step");
    if (stop === "cancel") await deepener.cancel(dir, "o/r");
    else deepener.stopAll();
    read.release(5);
    await older;
    await tick();
    await tick();
    assert.equal(spawns, 1, "the older ensure must not restart the stopped download");
    assert.deepEqual(deepener.activeDirs(), new Set());
  });
}

void test("a clone is in use while its download is being started, and no longer when none starts", async () => {
  const dir = "/unused";
  const ended: string[] = [];
  /** What the next read does; null answers at once. */
  let gate: PromiseWithResolvers<boolean> | null = null;
  const deepener = newDeepener({
    queue: createFetchQueue(),
    exists: () => true,
    sizeOf: () => 0,
    isShallow: () => gate?.promise ?? false,
    onTransition: (at) => ended.push(at),
  });
  const active = (): string[] => [...deepener.activeDirs()];

  // The very first read, which makes the record, throws.
  gate = Promise.withResolvers<boolean>();
  const first = deepener.ensure(dir, "o/r");
  assert.deepEqual(active(), [dir], "from the call on");
  gate.reject(new Error("first read"));
  await assert.rejects(first, /first read/);
  assert.deepEqual(active(), []);

  // A later one throws, while a second start still reads.
  gate = null;
  await deepener.state(dir, "o/r");
  gate = Promise.withResolvers<boolean>();
  const failing = deepener.ensure(dir, "o/r");
  await tick();
  const failed = gate;
  gate = Promise.withResolvers<boolean>();
  const complete = deepener.ensure(dir, "o/r");
  await tick();
  failed.reject(new Error("a later read"));
  await assert.rejects(failing, /a later read/);
  assert.deepEqual(active(), [dir], "the second start still reads");

  // It finds a complete clone: nothing to download.
  ended.length = 0;
  gate.resolve(false);
  assert.equal((await complete).state, "full");
  assert.deepEqual(active(), []);
  assert.deepEqual(ended, [dir], "a listing made meanwhile says it is in use, and is dropped");
});

void test("a step queued when stopAll runs never spawns, and ensure afterwards starts exactly one loop", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-race");
  const spawns: string[] = [];
  const gate: { release: (() => void) | null } = { release: null };
  const queue = createFetchQueue();
  const deepener = newDeepener({
    queue,
    commitsTotal: () => Promise.resolve(41),
    spawn: (args) => {
      spawns.push(args.find((arg) => arg.startsWith("--deepen=")) ?? "");
      return {
        done: new Promise<StepResult>((resolve) => {
          gate.release = () => resolve({ status: 0, signal: null, stderr: "" });
        }),
        kill: () => gate.release?.(),
      };
    },
  });

  await deepener.ensure(dir, repo);
  await until(() => spawns.length === 1, "the first step to spawn");
  // Occupy the lane with a FOREGROUND section, so the job's next step queues
  // behind it — the window in which `stopAll` used to leave a step that would
  // spawn afterwards with nothing holding its handle.
  const foregroundGate: { release: (() => void) | null } = { release: null };
  const foreground = queue.runExclusive(
    dir,
    {},
    () =>
      new Promise<void>((resolve) => {
        foregroundGate.release = resolve;
      }),
  );
  gate.release?.();
  // The step's own git reads finish before it frees the lane.
  await until(() => foregroundGate.release !== null, "the foreground section to start");
  await tick();

  deepener.stopAll();
  const afterStop = spawns.length;

  // A Retry racing shutdown, BEFORE the stopped loop has unwound: its step is
  // still queued behind the foreground section, so both loops are alive at
  // once. This is the window the generation counter exists for — the stale
  // loop's own cleanup must not report the LIVE job as finished on its way out,
  // and its queued step must not spawn.
  await deepener.ensure(dir, repo);
  foregroundGate.release?.();
  await foreground;
  await until(() => spawns.length === afterStop + 1, "the retried job's first step");
  await tick();
  await tick();
  assert.equal(spawns.length, afterStop + 1, "exactly one loop is running");
  // WHICH step spawned, not just how many: the stale loop's queued step is the
  // NEXT one (`--deepen=200`, the adaptive controller having doubled after a fast
  // first step) and the live loop's is a fresh `--deepen=100`. A count alone
  // cannot tell them apart — and the stale one satisfies it just as well, which
  // is what made the token check in `runStep` unpinned.
  assert.equal(
    spawns[afterStop],
    "--deepen=100",
    `the live loop's first step must be what ran: ${spawns.join(" ")}`,
  );
  assert.ok(
    !spawns.slice(afterStop).includes("--deepen=200"),
    `a step queued before stopAll must never spawn: ${spawns.join(" ")}`,
  );
  assert.deepEqual(
    deepener.activeDirs(),
    new Set([dir]),
    "the previous generation's unwind must not clear the new job's `running`",
  );
  assert.equal((await deepener.state(dir, repo)).state, "deepening");
  deepener.stopAll();
});

void test("cancel stops a running job, leaves it resumable, and is a no-op when nothing runs", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-cancel");
  const signals: string[] = [];
  let started = false;
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: () => {
      started = true;
      let settle: ((result: StepResult) => void) | null = null;
      const done = new Promise<StepResult>((resolve) => {
        settle = resolve;
      });
      return {
        done,
        kill: (signal) => {
          signals.push(signal);
          settle?.({ status: null, signal, stderr: "" });
        },
      };
    },
  });

  // Nothing running: reports the clone, changes nothing.
  const idle = await deepener.cancel(dir, repo);
  assert.equal(idle.state, "shallow");
  assert.deepEqual(signals, []);

  await deepener.ensure(dir, repo);
  await until(() => started, "the step to start");
  const cancelled = await deepener.cancel(dir, repo);
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(
    cancelled.state,
    "shallow",
    "cancelled, not failed — every finished step is committed",
  );
  assert.equal(cancelled.progress, null);
  assert.equal(cancelled.error, null);
  assert.deepEqual(deepener.activeDirs(), new Set());
  assert.equal(await isShallowRepository(dir), true);
  // Resumable: asking again starts a new job from where the clone is.
  const resumed = await deepener.ensure(dir, repo);
  assert.equal(resumed.state, "deepening");
  deepener.stopAll();
});

/* ---------------------- C8: consent before a multi-gigabyte finish */

void test("the finishing unshallow stops for consent above the size cap, and proceeds below it", async (t) => {
  const big = await shallowFixture(t, "deepen-large");
  const flags: string[] = [];
  const stepping = (args: string[], onStderr: (chunk: string) => void): ReturnType<DeepenSpawn> => {
    const flag = args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "";
    flags.push(flag);
    // Every deepen succeeds while removing no root, so the job reaches the
    // finishing fetch immediately.
    if (flag !== "--unshallow") {
      return { done: Promise.resolve({ status: 0, signal: null, stderr: "" }), kill: () => {} };
    }
    return realSpawn(args, onStderr);
  };
  const deepener = newDeepener({
    queue: createFetchQueue(),
    scale: () => Promise.resolve({ commits: 41, bytes: 900 * 1024 * 1024 }),
    autoMaxBytes: () => 500 * 1024 * 1024,
    spawn: stepping,
  });
  await deepener.ensure(big.dir, big.repo);
  await until(
    async () => (await deepener.state(big.dir, big.repo)).state === "large",
    "the consent stop",
  );
  const large = await deepener.state(big.dir, big.repo);
  assert.ok(!flags.includes("--unshallow"), `it must not have started: ${flags.join(" ")}`);
  assert.equal(large.remoteBytes, 900 * 1024 * 1024, "the size the UI puts in front of the user");
  assert.match(large.error ?? "", /900 MB/);
  assert.equal(await isShallowRepository(big.dir), true, "and the clone is untouched and usable");

  // An AUTOMATIC trigger must not restart it — that is what `large` means.
  const again = await deepener.ensure(big.dir, big.repo);
  assert.equal(again.state, "large");
  await tick();
  assert.ok(!flags.includes("--unshallow"));

  // An explicit request does, and finishes.
  await deepener.ensure(big.dir, big.repo, { consented: true });
  await until(
    async () => (await deepener.state(big.dir, big.repo)).state === "full",
    "the consented download",
  );
  assert.ok(flags.includes("--unshallow"));

  // Under the cap, nothing changes: no consent, no stop.
  const small = await shallowFixture(t, "deepen-small");
  const smallFlags: string[] = [];
  const smallDeepener = newDeepener({
    queue: createFetchQueue(),
    scale: () => Promise.resolve({ commits: 41, bytes: 10 * 1024 * 1024 }),
    autoMaxBytes: () => 500 * 1024 * 1024,
    spawn: (args, onStderr) => {
      smallFlags.push(
        args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "",
      );
      return stepping(args, onStderr);
    },
  });
  await smallDeepener.ensure(small.dir, small.repo);
  await until(
    async () => (await smallDeepener.state(small.dir, small.repo)).state === "full",
    "the small repo",
  );
  assert.ok(smallFlags.includes("--unshallow"));
});

void test("`eager` is exempt from the size cap, and a job that is finishing reports no percentage", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-eager");
  const states: { finishing: boolean; percent: number | null }[] = [];
  const deepener = newDeepener({
    queue: createFetchQueue(),
    scale: () => Promise.resolve({ commits: 41, bytes: 5 * 1024 * 1024 * 1024 }),
    autoMaxBytes: () => 1024,
    // `eager` means "clone the whole thing up front" — consent by configuration.
    eager: () => true,
    spawn: (args, onStderr) => {
      const flag = args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "";
      if (flag !== "--unshallow") {
        return { done: Promise.resolve({ status: 0, signal: null, stderr: "" }), kill: () => {} };
      }
      return realSpawn(args, onStderr);
    },
  });
  await deepener.ensure(dir, repo);
  await until(async () => {
    const now = await deepener.state(dir, repo);
    if (now.progress) states.push({ finishing: now.finishing, percent: now.progress.percent });
    return now.state === "full";
  }, "the exempt job to finish");
  assert.notEqual(
    (await deepener.state(dir, repo)).state,
    "large",
    "eager must never stop for consent",
  );
  const finishing = states.filter((entry) => entry.finishing);
  assert.ok(finishing.length > 0, "the finishing phase must be visible");
  assert.ok(
    finishing.every((entry) => entry.percent === null),
    "a whole-job percentage means nothing once there are no more steps",
  );
});

/* -------------------- N2: consent, and what a cancel remembers */

void test("Download now on an already-running automatic job is consent, not a no-op", async (t) => {
  // The click arrives while the automatic job is still stepping — which is
  // exactly when a user reaches for it. Dropped (`if (job.running) return`), it
  // did nothing at all: the job ran on to the size gate, stopped `large` again,
  // and the only way through was to Stop it and ask twice.
  const { dir, repo } = await shallowFixture(t, "deepen-consent-running");
  const flags: string[] = [];
  const firstStep: { release: (() => void) | null } = { release: null };
  const deepener = newDeepener({
    queue: createFetchQueue(),
    scale: () => Promise.resolve({ commits: 41, bytes: 900 * 1024 * 1024 }),
    autoMaxBytes: () => 500 * 1024 * 1024,
    spawn: (args, onStderr) => {
      const flag = args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "";
      flags.push(flag);
      if (flag === "--unshallow") return realSpawn(args, onStderr);
      // The first step is held open, so the consent below really does land on a
      // RUNNING job; it then succeeds while removing no root, so the job
      // escalates straight to the finishing fetch and meets the size gate.
      return {
        done: new Promise<StepResult>((resolve) => {
          firstStep.release = () => resolve({ status: 0, signal: null, stderr: "" });
        }),
        kill: () => firstStep.release?.(),
      };
    },
  });
  t.after(() => deepener.stopAll());

  await deepener.ensure(dir, repo);
  await until(() => flags.length === 1, "the automatic job's first step");
  const consented = await deepener.ensure(dir, repo, { consented: true });
  assert.equal(consented.state, "deepening", "the running job is what answers");

  firstStep.release?.();
  await until(
    async () => (await deepener.state(dir, repo)).state === "full",
    "the consented download to finish",
  );
  assert.ok(flags.includes("--unshallow"), `the finishing fetch must have run: ${flags.join(" ")}`);
  assert.notEqual((await deepener.state(dir, repo)).state, "large");
});

void test("a cancel remembers the size gate: the next automatic trigger stops without a fetch", async (t) => {
  // `cancel` re-derives `shallow` from the clone, as it must — the clone really
  // is a valid shallow clone. But that erased the `large` DECISION, so the next
  // open's automatic trigger spent a step (and a `repositoryScale` call) to
  // rediscover a size cap this process had already applied.
  const { dir, repo } = await shallowFixture(t, "deepen-large-cancel");
  const flags: string[] = [];
  let scaleCalls = 0;
  const held: { release: (() => void) | null } = { release: null };
  const deepener = newDeepener({
    queue: createFetchQueue(),
    scale: () => {
      scaleCalls += 1;
      return Promise.resolve({ commits: 41, bytes: 900 * 1024 * 1024 });
    },
    autoMaxBytes: () => 500 * 1024 * 1024,
    spawn: (args) => {
      flags.push(args.find((arg) => arg.startsWith("--deepen=") || arg === "--unshallow") ?? "");
      // Succeeds while changing nothing: straight to the size gate.
      if (!args.includes("--unshallow")) {
        return { done: Promise.resolve({ status: 0, signal: null, stderr: "" }), kill: () => {} };
      }
      return {
        done: new Promise<StepResult>((resolve) => {
          held.release = () => resolve({ status: null, signal: "SIGTERM", stderr: "" });
        }),
        kill: () => held.release?.(),
      };
    },
  });
  t.after(() => deepener.stopAll());

  await deepener.ensure(dir, repo);
  await until(async () => (await deepener.state(dir, repo)).state === "large", "the size gate");
  // Consented, then stopped half way — the shape a user who changes their mind
  // produces.
  await deepener.ensure(dir, repo, { consented: true });
  await until(() => flags.includes("--unshallow"), "the consented finishing fetch");
  const cancelled = await deepener.cancel(dir, repo);
  assert.equal(cancelled.state, "large", "still the answer for what purr does UNPROMPTED");

  const fetchesBefore = flags.length;
  const scaleBefore = scaleCalls;
  const automatic = await deepener.ensure(dir, repo);
  assert.equal(automatic.state, "large");
  await tick();
  await tick();
  assert.equal(flags.length, fetchesBefore, "no step may run to rediscover a decided cap");
  assert.equal(scaleCalls, scaleBefore, "and no GraphQL call either");
  // An explicit ask still overrides it.
  assert.equal((await deepener.ensure(dir, repo, { consented: true })).state, "deepening");
  deepener.stopAll();
});

/* ------------- N4: the loop's own hard bound on how many fetches it may run */

void test("a job that keeps stepping past the hard cap fails cleanly instead of looping", async (t) => {
  // `MAX_DEEPEN_STEPS` + the escalation rule is what normally stops the loop.
  // This raises the escalation cap out of the way, so what stops it is the hard
  // guard — the backstop for a bug in that rule, whose failure mode is otherwise
  // a job that fetches against the network forever (and a test run that never
  // ends).
  const { dir, repo } = await shallowFixture(t, "deepen-runaway");
  let fetches = 0;
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    maxSteps: 1000,
    // Every step succeeds, leaves the clone shallow, and removes a root — so
    // neither the shrinkage rule nor the (raised) cap can stop it.
    isShallow: () => true,
    shallowRoots: () => new Set([`root-${fetches}`]),
    commitsLocal: () => 1,
    ungraft: () => {},
    spawn: () => {
      fetches += 1;
      return { done: Promise.resolve({ status: 0, signal: null, stderr: "" }), kill: () => {} };
    },
  });
  t.after(() => deepener.stopAll());

  await deepener.ensure(dir, repo);
  await until(
    async () => (await deepener.state(dir, repo)).state === "failed",
    "the runaway job to give up",
  );
  const failed = await deepener.state(dir, repo);
  assert.equal(failed.failure, "unknown");
  assert.match(failed.error ?? "", /stopped making progress after \d+ fetches/);
  assert.ok(
    fetches <= MAX_DEEPEN_STEPS + 2,
    `the guard must bite within one fetch of the cap, ran ${fetches}`,
  );
  assert.deepEqual(deepener.activeDirs(), new Set());
});

/* ------------------- P5: what the very first progress report can say */

void test("commitsLocal counts the PR fetch's FETCH_HEAD, so a job never starts at 0 commits", async (t) => {
  // `rev-list --count --all` answers 0 for the whole of the first step: the depth
  // fetch that opened the PR writes no ref, only `FETCH_HEAD`. So the only thing
  // the UI could say about a clone that already held the PR's commits was
  // "0 commits".
  const { dir, repo } = await shallowFixture(t, "deepen-seed");
  assert.equal(
    scratchGit(dir, "rev-list", "--count", "--all"),
    "0",
    "the fixture really has no refs/heads/* yet",
  );
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    // Held open, so the assertion below reads the job's OPENING progress.
    spawn: () => ({ done: new Promise<StepResult>(() => {}), kill: () => {} }),
  });
  t.after(() => deepener.stopAll());
  const started = await deepener.ensure(dir, repo);
  assert.equal(started.progress?.step, 0, "no step has run yet");
  assert.ok(
    (started.progress?.commitsLocal ?? 0) > 0,
    `the PR's own commits are local and must be counted: ${started.progress?.commitsLocal}`,
  );
  deepener.stopAll();
});

void test("a completed job reports `full` at once, even with a long read cache", async (t) => {
  const { dir, repo } = await shallowFixture(t, "deepen-readcache");
  // A deliberately long TTL: the poll route's size/shallow reads are cached so
  // a 1 Hz poll does not walk the whole clone every tick, but every place the
  // JOB changes the clone must drop that cache. Without it a finished download
  // kept reporting `shallow` until the TTL expired — a flicker in the UI, and a
  // poll that never observes completion.
  const deepener = newDeepener({
    queue: createFetchQueue(),
    commitsTotal: () => Promise.resolve(41),
    spawn: realSpawn,
    readCacheTtlMs: 60_000,
  });
  // Warm the cache while the clone is still shallow, so a stale read has
  // something wrong to report.
  assert.equal((await deepener.state(dir, repo)).state, "shallow");
  await deepener.ensure(dir, repo);
  await until(
    async () => (await deepener.state(dir, repo)).state === "full",
    "the completed job to report `full` without waiting out the read cache",
    10_000,
  );
  assert.equal(await isShallowRepository(dir), false);
  // And the reported size is the post-download one, not the warmed read.
  assert.ok((await deepener.state(dir, repo)).bytes > 0);
});

void test("deepen runs while unconfirmed", async (t) => {
  const deepenDir = tmpDir(t, "purr-deepen-unconfirmed-");
  initEmptyClone(deepenDir, "octo/smoke");
  // A gh install from before identities: signed in, its source not yet confirmed.
  const gh = fakeGitHub(t, { legacyAuto: true });
  await gh.account.ready;
  assert.equal(gh.account.state().kind, "signed-in");
  assert.equal(gh.account.confirmed(), false);

  let spawned = 0;
  const spawn: DeepenSpawn = () => {
    spawned++;
    return { done: Promise.resolve({ status: 0, signal: null, stderr: "" }), kill: () => {} };
  };
  const deepener = createDeepener({
    github: gh.github,
    scope: createDisposerScope(),
    spawn,
    isShallow: () => true,
    commitsLocal: () => 1,
    shallowRoots: () => new Set(["root1"]),
    scale: async () => ({ commits: 10, bytes: 1000 }),
  });
  t.after(() => deepener.stopAll());

  void deepener.ensure(deepenDir, "octo/smoke");
  for (let i = 0; i < 50; i++) {
    if (spawned > 0) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(spawned > 0, "reading a clone deeper is a read: it does not wait for confirmation");
});

/** Runs a whole download of `dir`, the scratch repository answering for `github`; what it named. */
const downloaded = async (
  fixture: ScratchRemote,
  dir: string,
  repo: string,
  github: string,
): Promise<{ state: string; error: string | null; targets: string[] }> => {
  const targets = new Set<string>();
  const deepener = newDeepener({
    commitsTotal: () => Promise.resolve(41),
    spawn: (args, onStderr) => {
      targets.add(args.at(-2) ?? "");
      return realSpawn(
        args.map((arg) => (arg === github ? fixture.originDir : arg)),
        onStderr,
      );
    },
  });
  await deepener.ensure(dir, repo, { consented: true });
  await until(() => deepener.activeDirs().size === 0, "the job ends");
  const { state, error } = await deepener.state(dir, repo);
  return { state, error, targets: [...targets] };
};

void test("a clone purr made of a github.com repository downloads its history, behind a mirror too", async (t) => {
  for (const mirrored of [false, true]) {
    const { fixture, dir, repo } = await shallowFixture(t, "deepen-origin");
    const origin = `https://github.com/${repo}.git`;
    scratchGit(dir, "config", "remote.origin.url", origin);
    const config = join(fixture.originDir, "..", "gitconfig");
    writeFileSync(
      config,
      mirrored ? '[url "https://git-cache.example/"]\n\tinsteadOf = https://github.com/\n' : "",
    );
    withEnv(t, { GIT_CONFIG_GLOBAL: config });
    assert.deepEqual(await downloaded(fixture, dir, repo, origin), {
      state: "full",
      error: null,
      targets: [origin],
    });
  }
});

void test("a clone made before its repository was renamed downloads from the name its origin has", async (t) => {
  const { fixture, dir } = await shallowFixture(t, "deepen-renamed");
  const origin = "https://github.com/octo/old-name.git";
  scratchGit(dir, "config", "remote.origin.url", origin);
  assert.deepEqual(await downloaded(fixture, dir, "octo/new-name", origin), {
    state: "full",
    error: null,
    targets: [origin],
  });
});

void test("a clone whose origin is a path downloads from it, whatever the path is", async (t) => {
  const { fixture, dir, repo } = await shallowFixture(t, "deepen-path");
  const elsewhere = join(fixture.originDir, "..", "elsewhere");
  symlinkSync(fixture.originDir, elsewhere);
  scratchGit(dir, "config", "remote.origin.url", elsewhere);
  assert.deepEqual(await downloaded(fixture, dir, repo, ""), {
    state: "full",
    error: null,
    targets: ["origin"],
  });
});

void test("a clone whose origin is no repository of the host downloads nothing, and says so", async (t) => {
  const { fixture, dir, repo } = await shallowFixture(t, "deepen-other-origin");
  for (const origin of [`https://ghe.example/${repo}.git`, "https://github.com/", null]) {
    if (origin === null) scratchGit(dir, "remote", "remove", "origin");
    else scratchGit(dir, "config", "remote.origin.url", origin);
    assert.deepEqual(
      await downloaded(fixture, dir, repo, ""),
      {
        state: "failed",
        error:
          "Couldn't download the full history — the clone's origin is no repository of github.com. Retry.",
        targets: [],
      },
      String(origin),
    );
  }
});
